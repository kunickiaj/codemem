import { generateKeyPairSync } from "node:crypto";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { backfillScopeIds, ensureScopeBackfillScopes } from "./scope-backfill.js";
import type { RequestJsonExecutor } from "./sync-http-client.js";
import * as syncIdentity from "./sync-identity.js";
import { syncOnce, syncPassPreflight } from "./sync-pass.js";
import {
	applyReplicationOps,
	diagnoseStalePeerReceivedRows,
	filterReplicationOpsForSyncWithStatus,
	hasUnsyncedSharedMemoryChanges,
	type ReconcileStalePeerReceivedRowsOptions,
	reconcileStalePeerReceivedRows,
} from "./sync-replication.js";
import { initTestSchemaWithPeers, insertTestSession, pairedSender } from "./test-utils.js";
import type { ReplicationOp } from "./types.js";

/*
 * Cleanup deletes received copies this device lost access to. A shared copy from before Spaces
 * waits in the legacy review, which has no members, so a missing membership there proves nothing.
 */

const NOW = "2026-01-01T00:00:00.000Z";
const LOCAL = "device-local";
const PEER = "device-peer";
const OTHER_PEER = "device-other";
const REVIEW = "legacy-shared-review";

type CleanupOptions = Omit<ReconcileStalePeerReceivedRowsOptions, "localDeviceId">;

const PASSES: Array<{ pass: string; options: CleanupOptions }> = [
	{ pass: "a full pass", options: {} },
	{ pass: "a pass over one peer", options: { peerDeviceId: PEER } },
	{
		pass: "the narrowed pass that sync runs",
		options: { peerDeviceId: PEER, onlyDeletableScopes: true },
	},
];

let db: InstanceType<typeof Database>;
let sessionId: number;

beforeEach(() => {
	db = new Database(":memory:");
	initTestSchemaWithPeers(db, [PEER, OTHER_PEER]);
	sessionId = insertTestSession(db);
});

afterEach(() => {
	vi.restoreAllMocks();
	db.close();
});

interface CopyFields {
	visibility?: string | null;
	workspace_kind?: string;
	workspace_id?: string;
	import_key?: string | null;
	origin_device_id?: string | null;
}

/** A copy received from the peer, whose title and import key are its label. */
function receive(label: string, scopeId: string | null, fields: CopyFields = {}): number {
	const row = { visibility: "shared", import_key: label, origin_device_id: PEER, ...fields };
	const columns = Object.keys(row);
	const id = Number(
		db
			.prepare(
				`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
				 metadata_json, scope_id, rev, active, ${columns.join(", ")})
				 VALUES (?, 'discovery', ?, 'Body', ?, ?, '{}', ?, 1, 1, ${columns.map(() => "?").join(", ")})`,
			)
			.run(sessionId, label, NOW, NOW, scopeId, ...Object.values(row)).lastInsertRowid,
	);
	db.prepare(
		"INSERT INTO memory_file_refs(memory_id, file_path, relation) VALUES (?, ?, 'read')",
	).run(id, `src/${label}.ts`);
	return id;
}

const labels = () => db.prepare("SELECT title FROM memory_items ORDER BY id").pluck().all();

function stored() {
	return ["memory_items", "memory_file_refs", "replication_ops", "replication_cursors_v2"].map(
		(table) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
	);
}

/** Cleans up. The diagnosis just before has to predict the result without changing anything. */
function cleanUp(options: CleanupOptions = {}) {
	const input = { localDeviceId: LOCAL, ...options };
	const before = stored();
	const diagnosis = diagnoseStalePeerReceivedRows(db, input);
	expect(stored()).toEqual(before);
	const { deleted, deleted_memory_ids, ...rest } = reconcileStalePeerReceivedRows(db, input);
	expect(diagnosis).toEqual({
		...rest,
		would_delete: deleted,
		would_delete_memory_ids: deleted_memory_ids,
	});
	return { deleted, ...rest };
}

function addSpace(
	scopeId: string,
	membership: "active" | "revoked" | null,
	authority = "coordinator",
) {
	db.prepare(
		`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, membership_epoch,
		 status, created_at, updated_at) VALUES (?, ?, 'team', ?, 1, 'active', ?, ?)`,
	).run(scopeId, scopeId, authority, NOW, NOW);
	if (membership) db.exec(membershipSql(scopeId, membership, 1));
}

function membershipSql(scopeId: string, status: string, epoch: number): string {
	return `INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch, updated_at)
		VALUES ('${scopeId}', '${LOCAL}', 'member', '${status}', ${epoch}, '${NOW}');`;
}

const REFUSE_REVIEW = `INSERT INTO recipient_policy_deny_overlays(canonical_project_identity, scope_id,
	device_id, generation, reason_code, created_at, updated_at)
	VALUES ('project', '${REVIEW}', '${LOCAL}', 1, 'denied', '${NOW}', '${NOW}');`;

function changeReview(assignment: string): string {
	return `UPDATE replication_scopes SET ${assignment} WHERE scope_id = '${REVIEW}';`;
}

describe.each(PASSES)("$pass", ({ options }) => {
	it.each([
		{ when: "before the backfill records the review", recorded: false },
		{ when: "once the review is recorded", recorded: true },
	])("keeps shared copies waiting in or for the legacy review $when", ({ recorded }) => {
		if (recorded) ensureScopeBackfillScopes(db, NOW);
		receive("filed", REVIEW);
		receive("unsorted", null);
		receive("empty", "");
		receive("unlabelled", null, { visibility: null });
		receive("default workspace", null, { workspace_id: "shared:default" });
		const before = stored();

		expect(cleanUp(options)).toMatchObject({ deleted: 0, ambiguous: [] });
		expect(stored()).toEqual(before);

		// Sorting files the rest in the review, and a later sync keeps them there too.
		backfillScopeIds(db);
		const sorted = stored();
		expect(cleanUp(options)).toMatchObject({ deleted: 0, ambiguous: [] });
		expect(stored()).toEqual(sorted);
		expect(db.prepare("SELECT DISTINCT scope_id FROM memory_items").pluck().all()).toEqual([
			REVIEW,
		]);
	});

	it("still deletes every other copy this device has no access to", () => {
		ensureScopeBackfillScopes(db, NOW);
		addSpace("space-active", "active");
		addSpace("space-revoked", "revoked");
		addSpace("space-not-a-member", null);
		addSpace("space-on-this-device", null, "local");
		receive("kept in review", REVIEW);
		receive("local only", "local-default");
		receive("only spaces", "  ");
		receive("private", null, { visibility: "private" });
		receive("personal", "", { visibility: "personal" });
		receive("personal workspace", null, { workspace_kind: "personal" });
		receive("personal workspace id", null, { workspace_id: "personal:actor-1" });
		receive("private in review", REVIEW, { visibility: "private" });
		receive("revoked", "space-revoked");
		receive("not a member", "space-not-a-member");
		receive("not a member of a local Space", "space-on-this-device");
		receive("kept in Space", "space-active");

		expect(cleanUp(options)).toMatchObject({ deleted: 10, ambiguous: [] });
		expect(labels()).toEqual(["kept in review", "kept in Space"]);
	});

	it.each([
		["this device's membership in it was revoked", membershipSql(REVIEW, "revoked", 0)],
		[
			"this device's membership in it is out of date",
			changeReview("membership_epoch = 2") + membershipSql(REVIEW, "active", 1),
		],
		["a policy refuses it to this device", REFUSE_REVIEW],
		["it was archived", changeReview("status = 'archived'")],
		["a coordinator manages it", changeReview("authority_type = 'coordinator'")],
	])("deletes copies in or for the review when %s", (_reason, change) => {
		ensureScopeBackfillScopes(db, NOW);
		db.exec(change);
		receive("filed", REVIEW);
		receive("unsorted", null);
		receive("empty", "");

		expect(cleanUp(options)).toMatchObject({ deleted: 3, ambiguous: [] });
		expect(labels()).toEqual([]);
	});

	it.each([
		{ when: "a membership in it is undecided", recorded: true, change: "pending" },
		{ when: "it is refused but not recorded", recorded: false, change: "refused" },
	])("reports copies in or for the review where each is stored when $when", (state) => {
		if (state.recorded) ensureScopeBackfillScopes(db, NOW);
		db.exec(state.change === "pending" ? membershipSql(REVIEW, "pending", 0) : REFUSE_REVIEW);
		const filed = receive("filed", REVIEW);
		const unsorted = receive("unsorted", null);

		const { deleted, ambiguous } = cleanUp(options);

		expect(deleted).toBe(0);
		expect(ambiguous).toMatchObject([
			{ memory_id: filed, scope_id: REVIEW, reason: "authorization_unknown" },
			{ memory_id: unsorted, scope_id: null, reason: "authorization_unknown" },
		]);
	});

	it.each([
		{ scope: "filed", scopeId: REVIEW, key: "no", importKey: null },
		{ scope: "filed", scopeId: REVIEW, key: "a blank", importKey: "  " },
		{ scope: "unsorted", scopeId: null, key: "no", importKey: null },
		{ scope: "unsorted", scopeId: null, key: "a blank", importKey: "  " },
		{ scope: "empty-scope", scopeId: "", key: "no", importKey: null },
		{ scope: "empty-scope", scopeId: "", key: "a blank", importKey: "  " },
	])("keeps and reports a shared $scope copy with $key import key", ({ scopeId, importKey }) => {
		ensureScopeBackfillScopes(db, NOW);
		receive("identified", scopeId);
		const keyless = receive("keyless", scopeId, { import_key: importKey });
		const before = stored();

		const { deleted, ambiguous } = cleanUp(options);

		expect(deleted).toBe(0);
		expect(ambiguous).toEqual([
			{
				import_key: null,
				memory_id: keyless,
				origin_device_id: PEER,
				reason: "missing_import_key",
				scope_id: scopeId || null,
			},
		]);
		expect(stored()).toEqual(before);
	});
});

it("counts kept copies as retained and reports the ones it can't identify", () => {
	ensureScopeBackfillScopes(db, NOW);
	receive("filed", REVIEW);
	receive("unsorted", null);
	const keyless = receive("keyless", null, { import_key: null });
	const unattributed = receive("unattributed", null, { origin_device_id: null });

	expect(cleanUp()).toMatchObject({
		checked: 4,
		deleted: 0,
		retained: 2,
		ambiguous: [
			{ memory_id: keyless, scope_id: null, reason: "missing_import_key" },
			{ memory_id: unattributed, scope_id: null, reason: "missing_origin_device" },
		],
	});
});

it("spends none of the narrowed pass on kept copies, however many wait", () => {
	ensureScopeBackfillScopes(db, NOW);
	addSpace("space-revoked", "revoked");
	for (const label of ["one", "two", "three"]) receive(label, REVIEW);
	receive("four", null);
	receive("revoked", "space-revoked");

	const result = cleanUp({ peerDeviceId: PEER, onlyDeletableScopes: true, maxRows: 1 });

	expect(result).toMatchObject({ checked: 1, deleted: 1, retained: 0 });
	expect(labels()).toEqual(["one", "two", "three", "four"]);
});

it("reaches a copy it has to report past the kept ones within the narrowed pass's limit", () => {
	ensureScopeBackfillScopes(db, NOW);
	receive("filed", REVIEW);
	receive("unsorted", null);
	const keyless = receive("keyless", REVIEW, { import_key: null });

	const result = cleanUp({ peerDeviceId: PEER, onlyDeletableScopes: true, maxRows: 1 });

	expect(result).toMatchObject({
		checked: 1,
		deleted: 0,
		retained: 0,
		ambiguous: [{ memory_id: keyless, reason: "missing_import_key" }],
	});
});

it("keeps shared copies through a sync this device starts and its retry, and sends none", async () => {
	const { privateKey } = generateKeyPairSync("ed25519");
	vi.spyOn(syncIdentity, "ensureDeviceIdentity").mockReturnValue([LOCAL, "ed25519 fixture"]);
	vi.spyOn(syncIdentity, "loadPrivateKey").mockReturnValue(
		Buffer.from(privateKey.export({ format: "pem", type: "pkcs8" })),
	);
	receive("filed", REVIEW);
	receive("unsorted", null);
	receive("local only", "local-default");
	const position = { generation: 1, snapshot_id: "snapshot", baseline_cursor: null };
	const boundary = { ...position, retained_floor_cursor: null };
	const fingerprint = syncIdentity.fingerprintPublicKey(CANONICAL_PUBLIC_KEY);
	const requestExecutor = vi.fn<RequestJsonExecutor>(async (_method, url) => {
		if (url.endsWith("/v1/status"))
			return [200, { fingerprint, protocol_version: "2", sync_reset: boundary }];
		return [200, { ...boundary, reset_required: false, ops: [], next_cursor: null, skipped: 0 }];
	});

	for (const attempt of ["sync", "retry"]) {
		const result = await syncOnce(db, PEER, ["http://peer.example.test:47337"], {
			requestExecutor,
			directNoise: { active: false },
		});

		expect(result, `${attempt}: ${result.error}`).toMatchObject({ ok: true, opsOut: 0 });
		expect(labels()).toEqual(["filed", "unsorted"]);
	}
	const pushed = requestExecutor.mock.calls.filter(([method]) => method === "POST");
	expect(pushed.length).toBeGreaterThan(0);
	for (const [, , request] of pushed) expect(request?.body).toMatchObject({ ops: [] });
});

describe("a kept copy", () => {
	function removal(opType: "delete" | "access_cleanup", sender: string): ReplicationOp {
		const content = opType === "delete" ? null : { cleanup_scope_id: REVIEW, reason: "revoked" };
		return {
			op_id: `${opType}-${sender}`,
			entity_type: "memory_item",
			entity_id: "filed",
			op_type: opType,
			payload_json: content && JSON.stringify(content),
			clock_rev: 2,
			clock_updated_at: "2026-01-02T00:00:00.000Z",
			clock_device_id: sender,
			device_id: sender,
			created_at: "2026-01-02T00:00:00.000Z",
			scope_id: opType === "delete" ? REVIEW : "local-default",
		};
	}

	const receiveFrom = (sender: string, opType: "delete" | "access_cleanup") =>
		applyReplicationOps(db, [removal(opType, sender)], LOCAL, undefined, pairedSender(db, sender));

	beforeEach(() => {
		ensureScopeBackfillScopes(db, NOW);
		receive("filed", REVIEW);
		cleanUp({ peerDeviceId: PEER, onlyDeletableScopes: true });
		expect(labels()).toEqual(["filed"]);
	});

	it.each(["delete", "access_cleanup"] as const)("goes when its author sends a %s", (opType) => {
		expect(receiveFrom(PEER, opType)).toMatchObject({ applied: 1 });

		expect(db.prepare("SELECT title FROM memory_items WHERE active = 1").all()).toEqual([]);
	});

	it("stays when another device sends an access cleanup for it", () => {
		receiveFrom(OTHER_PEER, "access_cleanup");

		expect(labels()).toEqual(["filed"]);
	});

	it("is offered to no peer and doesn't count as an unsynced change that blocks a reset", () => {
		db.prepare(
			"INSERT INTO sync_device(device_id, public_key, fingerprint, created_at) VALUES (?, 'key', 'fp', ?)",
		).run(LOCAL, NOW);
		receive("unsorted", null);

		syncPassPreflight(db, { maxRuntimeMs: 60_000 });

		const ops = db.prepare("SELECT * FROM replication_ops").all() as ReplicationOp[];
		expect(ops.map((op) => [op.entity_id, op.scope_id])).toEqual([
			["filed", REVIEW],
			["unsorted", REVIEW],
		]);
		for (const peer of [PEER, OTHER_PEER]) {
			const [offered] = filterReplicationOpsForSyncWithStatus(db, ops, peer, {
				localDeviceId: LOCAL,
				supportsReassignScope: true,
			});
			expect(offered).toEqual([]);
		}
		expect(hasUnsyncedSharedMemoryChanges(db)).toEqual({ dirty: false, count: 0 });
	});
});
