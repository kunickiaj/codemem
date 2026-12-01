import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it } from "vitest";
import { BetterSqliteCoordinatorStore } from "./better-sqlite-coordinator-store.js";
import type { DeviceRemovalBackend } from "./coordinator-device-removal.js";
import { preview, seed } from "./coordinator-source-attachment-attempt-test-harness.js";
import { ATTEMPTS } from "./coordinator-source-attachment-sql.js";
import type { LegacySourceHistory, LegacySourceHistoryEntry } from "./legacy-source-history.js";
import {
	type DeviceLegacySourceHistoryState,
	holdLegacySourcesWithoutFreshHistory,
	installAuthoritativeLegacySourceHistory,
	LEGACY_SOURCE_HISTORY_SCHEMA_SQL,
	readLegacySourceHistoryState,
	stageLegacySourceHistoryRefresh,
	stageLegacySourceWithoutHistory,
} from "./legacy-source-history-store.js";

const request = { groupId: "group", sourceScopeId: "legacy", nonce: "current-request" };
const { sourceScopeId } = request;
let directory: string;
let db: Database.Database;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "legacy-source-history-"));
	db = new Database(join(directory, "device.sqlite"));
	db.pragma("journal_mode = WAL");
});

afterEach(() => {
	db.close();
	rmSync(directory, { recursive: true, force: true });
});

function entry(
	generation: number,
	state: LegacySourceHistoryEntry["state"],
): LegacySourceHistoryEntry {
	return {
		key: {
			groupId: request.groupId,
			sourceScopeId: request.sourceScopeId,
			attemptId: `attempt-${generation}`,
			assignmentId: `assignment-${generation}`,
			destinationScopeId: `destination-${generation}`,
		},
		sourceGeneration: generation,
		state,
		initiatorDeviceId: "admin",
		initiatorKeyId: "a".repeat(64),
		participantDeviceIds: ["sender-b", "sender-a"],
	};
}

function response(entries: LegacySourceHistoryEntry[], nonce = request.nonce) {
	return {
		version: 2,
		complete: true,
		groupId: request.groupId,
		sourceScopeId: request.sourceScopeId,
		sourceGeneration: entries.length,
		entries,
		request_nonce: nonce,
	} satisfies LegacySourceHistory & { request_nonce: string };
}

function install(...entries: LegacySourceHistoryEntry[]) {
	installAuthoritativeLegacySourceHistory(db, response(entries), request);
}

function state() {
	return readLegacySourceHistoryState(db, sourceScopeId);
}

function stateInChild(): DeviceLegacySourceHistoryState {
	const moduleUrl = new URL("./legacy-source-history-store.ts", import.meta.url).href;
	const script = `
		import Database from 'better-sqlite3';
		import { readLegacySourceHistoryState } from ${JSON.stringify(moduleUrl)};
		const db = new Database(process.argv[1], { readonly: true, fileMustExist: true });
		try { process.stdout.write(JSON.stringify(readLegacySourceHistoryState(db, process.argv[2]))); }
		finally { db.close(); }
	`;
	return JSON.parse(
		execFileSync(
			process.execPath,
			["--import", "tsx", "--input-type=module", "--eval", script, db.name, sourceScopeId],
			{ cwd: import.meta.dirname, encoding: "utf8", timeout: 3000 },
		),
	) as DeviceLegacySourceHistoryState;
}

it("does not install schema implicitly or let coordinator history track the local-only lane", () => {
	expect(state()).toEqual({ kind: "untracked" });
	expect(() => install()).toThrow("no such table");
	expect(state()).toEqual({ kind: "untracked" });
	db.exec(LEGACY_SOURCE_HISTORY_SCHEMA_SQL);
	const local = { ...request, sourceScopeId: "local-default" };
	expect(() => stageLegacySourceWithoutHistory(db, local.sourceScopeId)).toThrow(
		"legacy_source_history_invalid_source",
	);
	expect(() =>
		installAuthoritativeLegacySourceHistory(db, { ...response([]), ...local }, local),
	).toThrow("legacy_source_history_invalid_source");
});

it("durably installs complete history and clears a missing-history hold only after a bound refresh", () => {
	db.exec(LEGACY_SOURCE_HISTORY_SCHEMA_SQL);
	stageLegacySourceWithoutHistory(db, sourceScopeId);
	expect(state()).toEqual({ kind: "history_required" });

	const first = entry(1, "committed");
	const second = entry(2, "cancelled");
	install(first, second);
	install(first, second);
	expect(state()).toEqual({ kind: "installed", generation: 2 });

	holdLegacySourcesWithoutFreshHistory(db, [sourceScopeId, "untracked"]);
	const filename = db.name;
	db.close();
	db = new Database(filename, { fileMustExist: true });
	expect(state()).toEqual({ kind: "history_required" });
	expect(readLegacySourceHistoryState(db, "untracked")).toEqual({ kind: "untracked" });
	expect(() =>
		installAuthoritativeLegacySourceHistory(
			db,
			response([first, second], "previous-request"),
			request,
		),
	).toThrow("legacy_source_history_unbound");
	expect(() => install(first)).toThrow("legacy_source_history_stale");
	expect(state()).toEqual({ kind: "history_required" });
	install(first, second);
	expect(state()).toEqual({ kind: "installed", generation: 2 });
});

it("publishes the prepared hold and terminal generation across processes only after SQLite commits", () => {
	db.exec(LEGACY_SOURCE_HISTORY_SCHEMA_SQL);
	stageLegacySourceWithoutHistory(db, sourceScopeId);
	const pending = entry(1, "prepared");
	const paused = { kind: "prepared", generation: 1, attemptId: pending.key.attemptId };
	db.transaction(() => {
		install(pending);
		expect(stateInChild()).toEqual({ kind: "history_required" });
	}).immediate();
	expect(stateInChild()).toEqual(paused);

	const terminal = { ...pending, state: "cancelled" } as const;
	install(terminal);
	expect(stateInChild()).toEqual({ kind: "installed", generation: 1 });
	expect(() => install(pending)).toThrow("legacy_source_history_attempt_conflict");
	expect(state()).toEqual({ kind: "installed", generation: 1 });
});

it("rejects incomplete, wrong-target and unbound responses without initializing the source", () => {
	db.exec(LEGACY_SOURCE_HISTORY_SCHEMA_SQL);
	stageLegacySourceWithoutHistory(db, sourceScopeId);
	const valid = response([entry(1, "prepared")]);
	for (const invalid of [
		{ ...valid, entries: [] },
		{ ...valid, complete: false },
		{ ...valid, groupId: "another-group" },
		{ ...valid, sourceScopeId: "another-source" },
	]) {
		expect(() => installAuthoritativeLegacySourceHistory(db, invalid, request)).toThrow(
			"legacy_source_history_incomplete",
		);
	}
	expect(() =>
		installAuthoritativeLegacySourceHistory(db, { ...valid, request_nonce: undefined }, request),
	).toThrow("legacy_source_history_unbound");
	expect(() =>
		installAuthoritativeLegacySourceHistory(
			db,
			{ ...valid, groupId: "" },
			{ ...request, groupId: "" },
		),
	).toThrow("legacy_source_history_invalid_group");
	expect(state()).toEqual({ kind: "history_required" });
});

it("binds even an empty history to its group", () => {
	db.exec(LEGACY_SOURCE_HISTORY_SCHEMA_SQL);
	install();
	const other = { ...request, groupId: "other" };
	expect(() =>
		installAuthoritativeLegacySourceHistory(db, { ...response([]), groupId: other.groupId }, other),
	).toThrow("legacy_source_history_authority_conflict");
	expect(state()).toEqual({ kind: "installed", generation: 0 });
});

it("reserves the selected group before history and rolls back a conflicting selection", () => {
	stageLegacySourceHistoryRefresh(db, request.groupId, new Set([sourceScopeId]));
	const other = { ...request, groupId: "other" };
	expect(() =>
		stageLegacySourceHistoryRefresh(db, other.groupId, new Set(["also-selected", sourceScopeId])),
	).toThrow("legacy_source_history_authority_conflict");
	expect(readLegacySourceHistoryState(db, "also-selected")).toEqual({ kind: "untracked" });
	expect(state()).toEqual({ kind: "history_required" });
	install();
	expect(state()).toEqual({ kind: "installed", generation: 0 });
});

it("keeps the exact prior attempt and cohort when a newer response contradicts them", () => {
	db.exec(LEGACY_SOURCE_HISTORY_SCHEMA_SQL);
	const committed = { ...entry(1, "committed"), createsDestination: true } as const;
	install(committed);
	const changed: LegacySourceHistoryEntry[] = [
		{ ...committed, key: { ...committed.key, attemptId: "replacement" } },
		{ ...committed, key: { ...committed.key, assignmentId: "different-assignment" } },
		{ ...committed, key: { ...committed.key, destinationScopeId: "different-destination" } },
		{ ...committed, participantDeviceIds: ["another"] },
		{ ...committed, state: "cancelled" },
		{ ...committed, initiatorKeyId: "b".repeat(64) },
		{ ...committed, createsDestination: undefined },
	];
	for (const contradiction of changed) {
		expect(() => install(contradiction, entry(2, "cancelled"))).toThrow(
			/legacy_source_history_.*_conflict/u,
		);
		expect(state()).toEqual({ kind: "installed", generation: 1 });
	}
	// Sorting the cohort during validation makes membership ordering irrelevant to replay.
	install({ ...committed, participantDeviceIds: ["sender-a", "sender-b"] }, entry(2, "cancelled"));
	expect(state()).toEqual({ kind: "installed", generation: 2 });
});

it("rolls back a cleared pause when a later attempt in the response conflicts", () => {
	db.exec(LEGACY_SOURCE_HISTORY_SCHEMA_SQL);
	const pending = entry(1, "prepared");
	const colliding = entry(2, "cancelled");
	const other = { ...request, sourceScopeId: "another-source", nonce: "other-request" };
	const elsewhere = {
		...entry(1, "cancelled"),
		key: { ...colliding.key, sourceScopeId: other.sourceScopeId },
	};
	installAuthoritativeLegacySourceHistory(
		db,
		{
			...response([elsewhere], other.nonce),
			sourceScopeId: other.sourceScopeId,
		},
		other,
	);
	install(pending);
	expect(() => install({ ...pending, state: "cancelled" }, colliding)).toThrow(
		"legacy_source_history_attempt_conflict",
	);
	expect(state()).toEqual({ kind: "prepared", generation: 1, attemptId: pending.key.attemptId });
	expect(readLegacySourceHistoryState(db, other.sourceScopeId)).toEqual({
		kind: "installed",
		generation: 1,
	});
});

function coordinatorTestBackend(db: Database.Database): DeviceRemovalBackend {
	const run = ({ sql, values, read }: Parameters<DeviceRemovalBackend["all"]>[0]) => {
		const statement = db.prepare(sql);
		return read ? { results: statement.all(...values) } : { meta: statement.run(...values) };
	};
	return {
		all: async (statement) => run(statement),
		batch: async (statements) => db.transaction(() => statements.map(run)).immediate(),
	};
}

it("keeps an expired coordinator attempt paused until the coordinator records cancellation", async () => {
	db.exec(LEGACY_SOURCE_HISTORY_SCHEMA_SQL);
	const coordinator = new BetterSqliteCoordinatorStore(":memory:");
	try {
		const backend = coordinatorTestBackend(coordinator.db);
		const { ops, key } = await seed(backend, "expired");
		const bound = {
			groupId: key.groupId,
			sourceScopeId: key.sourceScopeId,
			nonce: "fresh-request",
		};
		const approval = await preview(ops, key);
		expect(
			await ops.prepareApproved(approval, {
				adminDeviceId: "admin",
				expiresAtMs: Date.UTC(2099, 0),
			}),
		).toEqual({ kind: "prepared" });
		coordinator.db
			.prepare(`UPDATE ${ATTEMPTS} SET expires_at_ms = 0 WHERE attempt_id = ?`)
			.run(key.attemptId);
		expect(await ops.findPreparedForSource({ ...bound, adminDeviceId: "admin" })).toMatchObject({
			kind: "expired",
			expiresAtMs: 0,
		});
		const expired = await ops.readSourceHistory(bound.groupId, bound.sourceScopeId);
		installAuthoritativeLegacySourceHistory(db, { ...expired, request_nonce: bound.nonce }, bound);
		expect(readLegacySourceHistoryState(db, bound.sourceScopeId)).toEqual({
			kind: "prepared",
			generation: 1,
			attemptId: key.attemptId,
		});
		expect(await ops.cancelExpired(key)).toEqual({ kind: "cancelled" });
		const terminal = await ops.readSourceHistory(bound.groupId, bound.sourceScopeId);
		const next = { ...bound, nonce: "new-request" };
		installAuthoritativeLegacySourceHistory(db, { ...terminal, request_nonce: next.nonce }, next);
		expect(readLegacySourceHistoryState(db, bound.sourceScopeId)).toEqual({
			kind: "installed",
			generation: 1,
		});
	} finally {
		await coordinator.close();
	}
});
