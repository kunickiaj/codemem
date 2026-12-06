import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TestNamedAttachmentSelection } from "./coordinator-sync-config.js";
import { verifiedLocalKeyId } from "./device-retirement.js";
import type { LegacySourceHistoryEntry } from "./legacy-source-history.js";
import {
	clearLegacySourceTransportPins,
	installAuthoritativeLegacySourceHistory,
	LEGACY_SOURCE_HISTORY_SCHEMA_SQL,
	pinLegacySourceTransport,
	pinnedLegacySourceTransports,
	stagedLegacySourceIds,
	stageLegacySourceHistoryRefresh,
} from "./legacy-source-history-store.js";
import {
	getOrCreateOpaqueProjectAssignment,
	readPrivateProjectAssignment,
} from "./opaque-project-assignment.js";
import {
	markSpaceMigrationParticipation,
	readSpaceMigrationSelection,
	spaceMigrationActive,
} from "./space-migration-selection.js";
import { mergeBootstrapSnapshot } from "./sync-bootstrap.js";
import { holdSelectedSpaces } from "./sync-daemon.js";
import type { RequestJsonExecutor } from "./sync-http-client.js";
import { ensureDeviceIdentity } from "./sync-identity.js";
import { getSyncResetState } from "./sync-replication.js";
import { advanceTestNamedAttachmentDevice } from "./test-named-attachment-device.js";
import { initTestSchema } from "./test-utils.js";

const groupId = "fixture-group";
const coordinatorUrl = "https://coordinator.example.test";
const source = "fixture-space";
let directory: string;
let db: Database.Database;
let deviceId: string;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "space-migration-device-"));
	db = new Database(join(directory, "device.sqlite"));
	initTestSchema(db);
	db.exec(LEGACY_SOURCE_HISTORY_SCHEMA_SQL);
	[deviceId] = ensureDeviceIdentity(db, { keysDir: join(directory, "keys") });
});

afterEach(() => {
	db.close();
	rmSync(directory, { recursive: true, force: true });
});

function addScope(
	scopeId: string,
	{
		kind = "team",
		group = groupId,
		coordinator = coordinatorUrl,
		member = true,
	}: { kind?: string; group?: string; coordinator?: string; member?: boolean } = {},
) {
	db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, coordinator_id,
		group_id, membership_epoch, status, created_at, updated_at)
		VALUES (?, ?, ?, 'coordinator', ?, ?, 1, 'active', 'seed', 'seed')`).run(
		scopeId,
		scopeId,
		kind,
		coordinator,
		group,
	);
	if (member)
		db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch, updated_at)
			VALUES (?, ?, 'member', 'active', 1, 'seed')`).run(scopeId, deviceId);
}

const enabled = {
	syncSpaceMigrationEnabled: true,
	syncCoordinatorUrl: coordinatorUrl,
	syncCoordinatorGroups: [groupId],
};

it("selects only the older Spaces this device belongs to on its coordinator and group", () => {
	addScope(source);
	addScope("second-space", { coordinator: `${coordinatorUrl}/` });
	addScope("managed-project:project", { kind: "managed_project" });
	addScope("personal:me", { kind: "personal" });
	addScope("not-a-member", { member: false });
	addScope("other-group", { group: "other-group" });
	addScope("other-coordinator", { coordinator: "https://elsewhere.example.test" });

	expect(readSpaceMigrationSelection(db, enabled)).toEqual({
		groupId,
		coordinatorUrl,
		sourceScopeIds: new Set([source, "second-space"]),
		spaceMigration: true,
	});
});

it.each([
	["the setting is off", { syncSpaceMigrationEnabled: false }],
	["the coordinator is plain HTTP", { syncCoordinatorUrl: "http://coordinator.example.test" }],
	["more than one group is configured", { syncCoordinatorGroups: [groupId, "other"] }],
])("selects nothing when %s", (_case, change) => {
	addScope(source, change.syncCoordinatorUrl ? { coordinator: change.syncCoordinatorUrl } : {});
	expect(readSpaceMigrationSelection(db, { ...enabled, ...change })).toBeUndefined();
});

it("keeps one pin for equivalent spellings of the coordinator URL", () => {
	addScope(source);
	pinLegacySourceTransport(db, coordinatorUrl, groupId, new Set([source]));
	expect(() =>
		pinLegacySourceTransport(db, `${coordinatorUrl}/`, groupId, new Set([source])),
	).not.toThrow();
	expect(() =>
		pinLegacySourceTransport(db, "https://elsewhere.example.test", groupId, new Set([source])),
	).toThrow("legacy_source_history_authority_conflict");
});

it("stages a Space migration's Spaces without pinning them, and pins only a test fixture", () => {
	addScope(source);
	const migration = readSpaceMigrationSelection(db, enabled);
	if (!migration) throw new Error("fixture selection missing");

	// History an earlier run staged doesn't mean this process takes part.
	stageLegacySourceHistoryRefresh(db, groupId, new Set([source]));
	expect(spaceMigrationActive(db, enabled)).toBe(false);

	holdSelectedSpaces(db, migration);
	expect(pinnedLegacySourceTransports(db)).toEqual([]);
	expect(stagedLegacySourceIds(db, groupId)).toEqual(new Set([source]));
	expect(spaceMigrationActive(db, enabled)).toBe(true);
	markSpaceMigrationParticipation();

	holdSelectedSpaces(db, selection(false));
	expect(pinnedLegacySourceTransports(db).map((pin) => pin.source_scope_id)).toEqual([source]);
});

it("clears the pins an earlier release left, so a Space snapshot applies again", () => {
	addScope(source);
	// What 0.50.4-rc.1 wrote when the setting was on.
	pinLegacySourceTransport(db, coordinatorUrl, groupId, new Set([source]));
	installAuthoritativeLegacySourceHistory(
		db,
		{
			groupId,
			sourceScopeId: source,
			request_nonce: "n",
			version: 2,
			complete: true,
			sourceGeneration: 0,
			entries: [],
		},
		{ groupId, sourceScopeId: source, nonce: "n" },
	);
	const reset = {
		...getSyncResetState(db, source),
		scope_id: source,
		baseline_cursor: "2026-12-06T00:00:00.000Z|fixture",
		reset_required: true as const,
		reason: "generation_mismatch" as const,
	};
	const apply = () => mergeBootstrapSnapshot(db, "fixture-peer", [], reset);
	expect(apply).toThrow("transfer_paused");

	expect(clearLegacySourceTransportPins(db)).toBe(1);
	expect(apply().ok).toBe(true);
});

function preparedMove() {
	const keyId = verifiedLocalKeyId(db, deviceId);
	if (!keyId) throw new Error("fixture key missing");
	const request = { groupId, sourceScopeId: source, nonce: "fixture-history" };
	const install = (entries: LegacySourceHistoryEntry[]) =>
		installAuthoritativeLegacySourceHistory(
			db,
			{
				...request,
				request_nonce: request.nonce,
				version: 2,
				complete: true,
				sourceGeneration: entries.length,
				entries,
			},
			request,
		);
	install([]);
	const { key } = getOrCreateOpaqueProjectAssignment(db, {
		...request,
		projectName: "Garden Plans",
	});
	install([
		{
			key,
			sourceGeneration: 1,
			state: "prepared",
			initiatorDeviceId: deviceId,
			initiatorKeyId: keyId,
			participantDeviceIds: [deviceId],
			createsDestination: true,
		},
	]);
	return key;
}

function selection(spaceMigration: boolean): TestNamedAttachmentSelection {
	return {
		groupId,
		coordinatorUrl,
		sourceScopeIds: new Set([source]),
		...(spaceMigration && { spaceMigration: true as const }),
	};
}

it("acknowledges a prepared Space move once it holds the Project name and its own pause", async () => {
	const key = preparedMove();
	const ackRequestExecutor = vi.fn<RequestJsonExecutor>(async (_method, url, opts) => {
		expect(new URL(url).pathname).toBe("/v1/project-moves/ack");
		expect(Buffer.from(opts?.bodyBytes ?? []).toString()).not.toContain("Garden Plans");
		const nonce = new Headers(opts?.headers).get("X-Opencode-Nonce");
		return [200, { kind: "acknowledged", request_nonce: nonce }];
	});
	const context = { db, dbPath: db.name, keysDir: join(directory, "keys"), ackRequestExecutor };

	expect(await advanceTestNamedAttachmentDevice(context, selection(true))).toMatchObject({
		acknowledged: 1,
		waitingForAssignment: 0,
	});
	expect(readPrivateProjectAssignment(db, key)?.projectName).toBe("Garden Plans");
	expect(ackRequestExecutor).toHaveBeenCalledOnce();
});

it("leaves acknowledgment to a test fixture's explicit step", async () => {
	preparedMove();
	const ackRequestExecutor = vi.fn<RequestJsonExecutor>(async () => [503, null]);
	const context = { db, dbPath: db.name, keysDir: join(directory, "keys"), ackRequestExecutor };

	expect(await advanceTestNamedAttachmentDevice(context, selection(false))).toMatchObject({
		acknowledged: 0,
		waitingForVerifiedDrain: 1,
	});
	expect(ackRequestExecutor).not.toHaveBeenCalled();
});

it("does not count a refused acknowledgment", async () => {
	preparedMove();
	const ackRequestExecutor = vi.fn<RequestJsonExecutor>(async () => [409, { error: "refused" }]);
	const context = { db, dbPath: db.name, keysDir: join(directory, "keys"), ackRequestExecutor };

	expect(await advanceTestNamedAttachmentDevice(context, selection(true))).toMatchObject({
		acknowledged: 0,
	});
	expect(ackRequestExecutor).toHaveBeenCalledOnce();
});
