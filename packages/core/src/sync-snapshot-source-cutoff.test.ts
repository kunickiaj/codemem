import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { captureLegacySourceGeneration } from "./legacy-source-cutoff.js";
import type { LegacySourceHistoryEntry } from "./legacy-source-history.js";
import {
	holdLegacySourcesWithoutFreshHistory,
	installAuthoritativeLegacySourceHistory,
	LEGACY_SOURCE_HISTORY_SCHEMA_SQL,
	stageLegacySourceWithoutHistory,
} from "./legacy-source-history-store.js";
import {
	applyBootstrapSnapshot,
	type BootstrapApplicationOptions,
	mergeBootstrapSnapshot,
} from "./sync-bootstrap.js";
import {
	getReplicationCursor,
	getSyncResetState,
	setReplicationCursor,
	setSyncResetState,
} from "./sync-replication.js";
import { initTestSchemaWithPeers, insertTestSession, pairedSnapshotSender } from "./test-utils.js";
import type { SyncMemorySnapshotItem, SyncResetRequired } from "./types.js";

const source = "legacy-source";
const unrelated = "other-scope";
const groupId = "group";
const peer = "peer-device";
const time = "2026-11-27T12:00:00.000Z";
const oldCursor = `${time}|old`;
const nextCursor = `${time}|next`;
const oldBoundary = { generation: 1, snapshot_id: "old-snapshot", baseline_cursor: oldCursor };
let directory: string;
let db: Database.Database;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "snapshot-source-cutoff-"));
	db = new Database(join(directory, "device.sqlite"));
	db.pragma("journal_mode = WAL");
	initTestSchemaWithPeers(db, [peer]);
	db.exec(LEGACY_SOURCE_HISTORY_SCHEMA_SQL);
	const session = insertTestSession(db);
	for (const scope of [source, unrelated]) {
		setSyncResetState(db, oldBoundary, scope);
		setReplicationCursor(db, peer, { lastApplied: oldCursor }, scope);
		db.prepare(`INSERT INTO memory_items (
			session_id, kind, title, body_text, created_at, updated_at, import_key, origin_device_id, visibility, scope_id, rev
		) VALUES (?, 'discovery', 'old title', 'old body', ?, ?, ?, ?, 'shared', ?, 1)`).run(
			session,
			time,
			time,
			`old-${scope}`,
			peer,
			scope,
		);
	}
});

afterEach(() => {
	db.close();
	rmSync(directory, { recursive: true, force: true });
});

function attempt(
	sourceGeneration: number,
	state: LegacySourceHistoryEntry["state"],
): LegacySourceHistoryEntry {
	return {
		key: {
			attemptId: `attempt-${sourceGeneration}`,
			assignmentId: `assignment-${sourceGeneration}`,
			groupId,
			sourceScopeId: source,
			destinationScopeId: `destination-${sourceGeneration}`,
		},
		sourceGeneration,
		state,
		initiatorDeviceId: peer,
		initiatorKeyId: "a".repeat(64),
		participantDeviceIds: [peer],
	};
}

function install(database: Database.Database, ...entries: LegacySourceHistoryEntry[]) {
	const request = { groupId, sourceScopeId: source, nonce: "fixture-request" };
	installAuthoritativeLegacySourceHistory(
		database,
		{
			...request,
			request_nonce: request.nonce,
			sourceGeneration: entries.length,
			version: 2,
			complete: true,
			entries,
		},
		request,
	);
}

function opts(generation?: number, admittedScopeId = source): BootstrapApplicationOptions {
	return {
		legacySourceInbound: {
			scopeIds: new Set([source]),
			admission:
				generation === undefined ? undefined : { sourceScopeId: admittedScopeId, generation },
		},
	};
}

function reset(scopeId?: string): SyncResetRequired {
	return {
		reset_required: true,
		reason: "generation_mismatch",
		generation: 2,
		snapshot_id: "new-snapshot",
		baseline_cursor: nextCursor,
		retained_floor_cursor: null,
		scope_id: scopeId,
	};
}

function snapshotItem(scopeId: string): SyncMemorySnapshotItem {
	return {
		entity_id: `new-${scopeId}`,
		op_type: "upsert",
		payload_json: JSON.stringify({
			scope_id: scopeId,
			kind: "discovery",
			title: "new title",
			body_text: "new body",
			visibility: "shared",
			origin_device_id: peer,
			created_at: time,
			active: 1,
		}),
		clock_rev: 2,
		clock_updated_at: time,
		clock_device_id: peer,
	};
}

function digest() {
	return createHash("sha256").update(db.serialize()).digest("hex");
}

function expectPaused(run: () => unknown) {
	const before = digest();
	expect(run).toThrow(expect.objectContaining({ name: "TransferPausedError", scopeId: source }));
	expect(digest()).toBe(before);
	expect(getReplicationCursor(db, peer, source)).toEqual([oldCursor, null]);
	expect(getSyncResetState(db, source)).toMatchObject(oldBoundary);
}

function storedKeys(database: Database.Database, scopeId: string) {
	return database
		.prepare("SELECT import_key FROM memory_items WHERE scope_id = ? ORDER BY import_key")
		.pluck()
		.all(scopeId);
}

describe.each([
	{ mode: "replace", apply: applyBootstrapSnapshot, keptOld: false },
	{ mode: "merge", apply: mergeBootstrapSnapshot, keptOld: true },
])("scoped snapshot ($mode)", ({ apply, keptOld }) => {
	function receive(
		items: SyncMemorySnapshotItem[],
		options?: BootstrapApplicationOptions,
		scope = source,
	) {
		const sender = pairedSnapshotSender(db, "local", peer);
		return apply(db, peer, items, reset(scope), undefined, { ...options, ...sender });
	}

	it("requires a current admission before touching content, receipts, cursor, or reset state", () => {
		const items = [snapshotItem(source)];
		stageLegacySourceWithoutHistory(db, source);
		expectPaused(() => receive(items, opts(0)));
		install(db, attempt(1, "cancelled"));
		for (const context of [opts(), opts(0), opts(2), opts(1, unrelated)])
			expectPaused(() => receive(items, context));
		holdLegacySourcesWithoutFreshHistory(db, [source]);
		expectPaused(() => receive(items, opts(1)));
	});

	it("commits current matching content and new cursor/reset together", () => {
		install(db, attempt(1, "cancelled"));
		const reader = new Database(db.name, { fileMustExist: true, readonly: true });
		try {
			const cursor = () =>
				reader
					.prepare(
						"SELECT last_applied_cursor FROM replication_cursors_v2 WHERE peer_device_id = ? AND scope_id = ?",
					)
					.pluck()
					.get(peer, source);
			db.transaction(() => {
				expect(receive([snapshotItem(source)], opts(1))).toMatchObject({ ok: true, applied: 1 });
				expect(storedKeys(reader, source)).toEqual([`old-${source}`]);
				expect(cursor()).toBe(oldCursor);
			}).immediate();
			expect(storedKeys(reader, source)).toEqual(
				keptOld ? [`new-${source}`, `old-${source}`] : [`new-${source}`],
			);
			expect(cursor()).toBe(nextCursor);
			expect(getSyncResetState(db, source)).toMatchObject({
				generation: 2,
				snapshot_id: "new-snapshot",
				baseline_cursor: nextCursor,
			});
			expect(storedKeys(reader, unrelated)).toEqual([`old-${unrelated}`]);
			expect(getReplicationCursor(db, peer, unrelated)).toEqual([oldCursor, null]);
		} finally {
			reader.close();
		}
	});

	it("rejects an empty snapshot after another writer prepares a new generation, including after restart", () => {
		const first = attempt(1, "cancelled");
		install(db, first);
		const inFlight = opts(captureLegacySourceGeneration(db, source) ?? undefined);
		const pending = attempt(2, "prepared");
		const filename = db.name;
		const writer = new Database(filename, { fileMustExist: true });
		try {
			install(writer, first, pending);
		} finally {
			writer.close();
		}
		expectPaused(() => receive([], inFlight));
		db.close();
		db = new Database(filename, { fileMustExist: true });
		expectPaused(() => receive([], opts(2)));
		install(db, first, { ...pending, state: "cancelled" });
		expectPaused(() => receive([], inFlight));
		expect(receive([], opts(2))).toMatchObject({ ok: true, applied: 0 });
		expect(getReplicationCursor(db, peer, source)).toEqual([nextCursor, null]);
	});

	it("does not opt unrelated scopes or ordinary v1 snapshots into the fence", () => {
		install(db, attempt(1, "prepared"));
		expect(receive([snapshotItem(unrelated)], opts(), unrelated)).toMatchObject({
			ok: true,
			applied: 1,
		});
		expect(getReplicationCursor(db, peer, source)).toEqual([oldCursor, null]);
		expect(getReplicationCursor(db, peer, unrelated)).toEqual([nextCursor, null]);
		const before = digest();
		expect(
			apply(db, peer, [], reset(), undefined, {
				...opts(),
				...pairedSnapshotSender(db, "local", peer),
			}),
		).toMatchObject({
			ok: false,
			error: "transfer_paused",
		});
		expect(digest()).toBe(before);
		expect(receive([snapshotItem(source)])).toMatchObject({ ok: true, applied: 1 });
	});
});
