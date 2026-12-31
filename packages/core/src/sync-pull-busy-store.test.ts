import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { refreshTestScopeRows } from "./scope-membership-cache-test-fixtures.js";
import { SecretScanner } from "./secret-scanner.js";
import * as syncAuth from "./sync-auth.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import type { RequestJsonExecutor } from "./sync-http-client.js";
import * as identity from "./sync-identity.js";
import { syncOnce } from "./sync-pass.js";
import {
	applyReplicationOps,
	getReplicationCursor,
	reconcileStalePeerReceivedRows,
	setReplicationCursor,
} from "./sync-replication.js";
import { initTestSchema, insertTestSession, pairedSender } from "./test-utils.js";
import type { ReplicationOp } from "./types.js";
import { recordingUnapplied } from "./unapplied-changes.js";

/*
 * The viewer, its maintenance worker and the CLI write to one store. In a transaction that reads
 * first, SQLite refuses the later write at once when another process has written in between. The
 * busy timeout does not apply there, so the whole pull fails with "database is locked".
 */

const LOCAL = "busy-local";
const PEER = "busy-peer";
const FINGERPRINT = fingerprintPublicKey(CANONICAL_PUBLIC_KEY);
const SHARED = "busy-shared";
const T = "2026-01-01T00:00:00Z";
const BASELINE = `${T}|baseline`;
const BOUNDARY = {
	generation: 1,
	snapshot_id: "busy-snapshot",
	baseline_cursor: BASELINE,
	retained_floor_cursor: null,
};

let dir: string;
let db: InstanceType<typeof Database>;
let other: InstanceType<typeof Database>;
/** Runs before each statement of the store under test. */
let beforeStatement: ((sql: string) => void) | null;

function addSpace(scopeId: string, members: string[]) {
	db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, coordinator_id,
		group_id, membership_epoch, status, created_at, updated_at)
		VALUES (?, ?, 'team', 'coordinator', 'coordinator-1', 'group-1', 1, 'active', ?, ?)`).run(
		scopeId,
		scopeId,
		T,
		T,
	);
	for (const deviceId of members)
		db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch,
			updated_at) VALUES (?, ?, 'member', 'active', 1, ?)`).run(scopeId, deviceId, T);
}

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-busy-store-"));
	beforeStatement = null;
	db = new Database(join(dir, "mem.sqlite"), {
		verbose: (sql) => beforeStatement?.(String(sql)),
	});
	db.pragma("journal_mode = WAL");
	initTestSchema(db);
	db.exec("CREATE TABLE other_writes(id INTEGER PRIMARY KEY)");
	other = new Database(join(dir, "mem.sqlite"), { timeout: 0 });
	vi.spyOn(identity, "ensureDeviceIdentity").mockReturnValue([LOCAL, "ed25519 fixture"]);
	vi.spyOn(syncAuth, "buildDirectPeerAuthHeaders").mockReturnValue({});
	db.prepare(
		"INSERT INTO sync_device(device_id, public_key, fingerprint, created_at) VALUES (?, ?, 'fp-local', ?)",
	).run(LOCAL, CANONICAL_PUBLIC_KEY, T);
	db.prepare(
		"INSERT INTO sync_peers(peer_device_id, public_key, pinned_fingerprint, created_at) VALUES (?, ?, ?, ?)",
	).run(PEER, CANONICAL_PUBLIC_KEY, FINGERPRINT, T);
	addSpace(SHARED, [LOCAL, PEER]);
	setReplicationCursor(db, PEER, { lastApplied: BASELINE, lastAcked: BASELINE });
	setReplicationCursor(db, PEER, { lastApplied: BASELINE, lastAcked: BASELINE }, SHARED);
	await refreshTestScopeRows(db, {}, { now: new Date() });
});

afterEach(() => {
	beforeStatement = null;
	vi.restoreAllMocks();
	other.close();
	db.close();
	rmSync(dir, { recursive: true, force: true });
});

function peerOp(changes: Partial<ReplicationOp> = {}): ReplicationOp {
	const content = { kind: "discovery", title: "From peer", body_text: "body" };
	const payload = { ...content, origin_device_id: PEER };
	return {
		op_id: "op-1",
		entity_type: "memory_item",
		entity_id: "peer-memory",
		op_type: "upsert",
		payload_json: JSON.stringify({ ...payload, visibility: "shared", scope_id: SHARED }),
		clock_rev: 5,
		clock_updated_at: "2026-01-02T00:00:00Z",
		clock_device_id: PEER,
		device_id: PEER,
		created_at: "2026-01-02T00:00:00Z",
		scope_id: SHARED,
		...changes,
	};
}

/** A peer that serves `ops` in one stream: the shared Space's, or the default one. */
function peer(stream: "scoped" | "default", ops: ReplicationOp[]): RequestJsonExecutor {
	const servedScope = stream === "scoped" ? SHARED : null;
	const scope = { scope_id: SHARED, label: SHARED, authority_type: "coordinator" };
	const status = {
		fingerprint: FINGERPRINT,
		protocol_version: "2",
		sync_capability: "scoped",
		sync_reset: { ...BOUNDARY, scope_id: null },
		authorized_scopes: servedScope
			? [{ ...scope, membership_epoch: 1, sync_reset: { ...BOUNDARY, scope_id: SHARED } }]
			: [],
	};
	return async (method, url) => {
		const { pathname, searchParams } = new URL(url);
		if (pathname === "/v1/status") return [200, status];
		if (method === "POST") return [200, { applied: 0, skipped: 0, errors: [] }];
		const scopeId = searchParams.get("scope_id");
		const served = scopeId === servedScope ? ops : [];
		const last = served.at(-1);
		const next_cursor = last ? `${last.created_at}|${last.op_id}` : null;
		const page = { ...BOUNDARY, scope_id: scopeId, reset_required: false, skipped: 0 };
		return [200, { ...page, ops: served, next_cursor }];
	};
}

/** Another process that writes whenever it can, as often as the pass runs a statement. */
function writeFromAnotherProcess(): { count: number } {
	const written = { count: 0 };
	const insert = other.prepare("INSERT INTO other_writes DEFAULT VALUES");
	beforeStatement = () => {
		try {
			insert.run();
			written.count++;
		} catch (error) {
			// The pass holds the write lock, so this write has to wait for its turn.
			if ((error as { code?: string }).code !== "SQLITE_BUSY") throw error;
		}
	};
	return written;
}

function pull(stream: "scoped" | "default", ops: ReplicationOp[]) {
	return syncOnce(db, PEER, ["http://busy.example.test:47337"], {
		requestExecutor: peer(stream, ops),
		scanner: new SecretScanner(),
	});
}

it.each([
	{ stream: "scoped", receives: "nothing", ops: [] },
	{ stream: "scoped", receives: "a memory", ops: [peerOp()] },
	{ stream: "scoped", receives: "a deletion", ops: [peerOp({ op_type: "delete" })] },
	{ stream: "default", receives: "nothing", ops: [] },
	{ stream: "default", receives: "a memory", ops: [peerOp()] },
] as const)(
	"a $stream pull that receives $receives succeeds while another process writes",
	async ({ stream, ops }) => {
		const written = writeFromAnotherProcess();
		const result = await pull(stream, [...ops]);
		beforeStatement = null;

		expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
		expect(written.count).toBeGreaterThan(0);
		const last = ops.at(-1);
		const expected = last ? `${last.created_at}|${last.op_id}` : BASELINE;
		const scopeId = stream === "scoped" ? SHARED : undefined;
		expect(getReplicationCursor(db, PEER, scopeId)[0]).toBe(expected);
	},
);

function holdRow(scopeId: string) {
	db.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
		import_key, rev, visibility, scope_id, origin_device_id, metadata_json)
		VALUES (?, 'discovery', 'Left behind', 'body', ?, ?, 'left-behind', 1, 'shared', ?, ?, '{}')`).run(
		insertTestSession(db),
		T,
		T,
		scopeId,
		PEER,
	);
}

/** A memory received from the peer in a Space that this device is no longer a member of. */
function holdRowOfSpaceLeft() {
	addSpace("busy-left", [PEER]);
	holdRow("busy-left");
}

function recordStatements(): string[] {
	const statements: string[] = [];
	beforeStatement = (sql) => statements.push(sql);
	return statements;
}

/** What a failed apply must leave as it was. */
const stored = () =>
	["memory_items", "replication_ops", "replication_cursors_v2", "sync_transfer_receipts"].map(
		(table) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
	);

const titles = () => db.prepare("SELECT title FROM memory_items").pluck().all();

it("a pull removes memories of a Space this device left while another process writes", async () => {
	holdRowOfSpaceLeft();
	writeFromAnotherProcess();
	const result = await pull("scoped", []);
	beforeStatement = null;

	expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
	expect(titles()).toEqual([]);
});

it("keeps a memory whose Space access returned while cleanup waited for the write lock", () => {
	holdRowOfSpaceLeft();
	const rejoin = other.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status,
		membership_epoch, updated_at) VALUES ('busy-left', ?, 'member', 'active', 1, ?)`);
	beforeStatement = (sql) => {
		if (!/^BEGIN IMMEDIATE/i.test(sql)) return;
		beforeStatement = null;
		rejoin.run(LOCAL, T);
	};
	const result = reconcileStalePeerReceivedRows(db, { localDeviceId: LOCAL, peerDeviceId: PEER });

	expect(beforeStatement).toBeNull();
	expect(result.deleted).toBe(0);
	expect(titles()).toEqual(["Left behind"]);
});

it("applies pushed changes while another process writes", () => {
	const sender = pairedSender(db, PEER);
	writeFromAnotherProcess();
	const result = applyReplicationOps(db, [peerOp()], LOCAL, undefined, sender);
	beforeStatement = null;

	expect(result).toMatchObject({ applied: 1, errors: [] });
});

it("cleanup with nothing to delete leaves the write lock alone", () => {
	addSpace("busy-left", [LOCAL, PEER]);
	holdRow("busy-left");
	const statements = recordStatements();
	const result = reconcileStalePeerReceivedRows(db, { localDeviceId: LOCAL, peerDeviceId: PEER });

	expect(result).toMatchObject({ deleted: 0, retained: 1 });
	expect(statements.filter((sql) => /^BEGIN IMMEDIATE/i.test(sql))).toEqual([]);
});

/** Copies in two Spaces of the memory the peer's ops name, so a change to it has no clear target. */
function storeTwice() {
	for (const [title, scope] of [
		["First", "another-space"],
		["Second", SHARED],
	])
		db.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
			import_key, rev, visibility, scope_id, origin_device_id, metadata_json)
			VALUES (?, 'discovery', ?, 'body', ?, ?, 'peer-memory', 1, 'shared', ?, ?, '{}')`).run(
			insertTestSession(db),
			title,
			T,
			T,
			scope,
			PEER,
		);
}

const recordedOps = () => db.prepare("SELECT op_id FROM replication_ops").pluck().all();
const recordedPairings = () =>
	db.prepare("SELECT pairing_instance FROM unapplied_changes").pluck().all();

it("drops the record at once, not waiting, when another process holds the database", () => {
	storeTwice();
	db.pragma("busy_timeout = 5000");
	const started = performance.now();

	const sender = pairedSender(db, PEER);

	const result = recordingUnapplied(db, () => {
		const applied = applyReplicationOps(db, [peerOp()], LOCAL, undefined, sender);
		other.exec("BEGIN IMMEDIATE");
		return applied;
	});

	expect(performance.now() - started).toBeLessThan(2_000);
	other.exec("ROLLBACK");
	expect(result).toMatchObject({ skipped: 1, errors: [] });
	expect(recordedPairings()).toEqual([]);
	expect(db.pragma("busy_timeout", { simple: true })).toBe(5000);
});

it.each(["scoped", "default"] as const)(
	"applies and lists nothing of a %s pull when the device is paired again during it",
	async (stream) => {
		storeTwice();
		const pairAs = db.prepare("UPDATE sync_peers SET pairing_instance_id = ?");
		pairAs.run("first-pairing");
		const serve = peer(stream, [peerOp()]);

		const before = [titles(), recordedOps()];

		const result = await syncOnce(db, PEER, ["http://busy.example.test:47337"], {
			requestExecutor: async (method, url, options) => {
				// The device is unpaired and paired again while this request is out.
				const { pathname, searchParams } = new URL(url);
				const underTest = searchParams.get("scope_id") === (stream === "scoped" ? SHARED : null);
				if (method === "GET" && pathname === "/v1/ops" && underTest) pairAs.run("second-pairing");
				return serve(method, url, options);
			},
			scanner: new SecretScanner(),
		});

		// Nobody can say anymore who sent the batch, so the next pull reads it again.
		expect(result.ok).toBe(false);
		expect([titles(), recordedOps()]).toEqual(before);
		expect(recordedPairings()).toEqual([]);
	},
);

it("does not wait a second time to record that applying timed out", () => {
	db.pragma("busy_timeout = 50");
	const apply = () =>
		applyReplicationOps(db, [peerOp()], LOCAL, undefined, { activityPeerDeviceId: PEER });
	apply();
	const before = stored();
	other.exec("BEGIN IMMEDIATE");
	const statements = recordStatements();
	expect(() => apply()).toThrow("database is locked");
	beforeStatement = null;
	other.exec("ROLLBACK");

	const recorded = statements.findIndex((sql) => sql.includes("INTO sync_transfer_observations"));
	const limits = statements
		.slice(0, recorded)
		.filter((sql) => /^PRAGMA busy_timeout = /i.test(sql));
	expect(limits.at(-1)).toMatch(/= 0$/);
	expect(db.pragma("busy_timeout", { simple: true })).toBe(50);
	expect(stored()).toEqual(before);
});
