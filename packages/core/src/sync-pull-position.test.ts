import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { refreshTestScopeRows } from "./scope-membership-cache-test-fixtures.js";
import { SecretScanner } from "./secret-scanner.js";
import * as syncAuth from "./sync-auth.js";
import type { RequestJsonExecutor } from "./sync-http-client.js";
import * as http from "./sync-http-client.js";
import * as identity from "./sync-identity.js";
import { syncOnce } from "./sync-pass.js";
import { getReplicationCursor, setReplicationCursor } from "./sync-replication.js";
import { initTestSchema } from "./test-utils.js";
import type { ReplicationOp } from "./types.js";

/* Where a pull leaves the saved read position when it cannot apply everything it received. */

const LOCAL = "position-local";
const PEER = "position-peer";
const FINGERPRINT = "position-fingerprint";
const SHARED = "position-shared";
const T = "2026-01-01T00:00:00Z";
const BASELINE = `${T}|baseline`;
const BOUNDARY = {
	generation: 1,
	snapshot_id: "position-snapshot",
	baseline_cursor: BASELINE,
	retained_floor_cursor: null,
};

/** Which stream of the peer a test pulls from. */
type Path = "scoped" | "default";

let db: InstanceType<typeof Database>;

function grant(scopeId: string) {
	db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, coordinator_id,
		group_id, membership_epoch, status, created_at, updated_at)
		VALUES (?, ?, 'team', 'coordinator', 'coordinator-1', 'group-1', 1, 'active', ?, ?)`).run(
		scopeId,
		scopeId,
		T,
		T,
	);
	for (const deviceId of [LOCAL, PEER])
		db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch,
			updated_at) VALUES (?, ?, 'member', 'active', 1, ?)`).run(scopeId, deviceId, T);
}

beforeEach(async () => {
	db = new Database(":memory:");
	initTestSchema(db);
	vi.spyOn(identity, "ensureDeviceIdentity").mockReturnValue([LOCAL, "ed25519 fixture"]);
	vi.spyOn(syncAuth, "buildDirectPeerAuthHeaders").mockReturnValue({});
	vi.spyOn(http, "requestJson").mockImplementation(async () => {
		throw new Error("unexpected_default_http");
	});
	db.prepare(
		"INSERT INTO sync_device(device_id, public_key, fingerprint, created_at) VALUES (?, ?, 'fp-local', ?)",
	).run(LOCAL, CANONICAL_PUBLIC_KEY, T);
	db.prepare(
		"INSERT INTO sync_peers(peer_device_id, public_key, pinned_fingerprint, created_at) VALUES (?, ?, ?, ?)",
	).run(PEER, CANONICAL_PUBLIC_KEY, FINGERPRINT, T);
	grant(SHARED);
	setReplicationCursor(db, PEER, { lastApplied: BASELINE, lastAcked: BASELINE });
	setReplicationCursor(db, PEER, { lastApplied: BASELINE, lastAcked: BASELINE }, SHARED);
	await refreshTestScopeRows(db, {}, { now: new Date() });
});

afterEach(() => {
	vi.restoreAllMocks();
	db.close();
});

/** The nth op of the peer's stream, an upsert of the memory `key`. */
function peerOp(n: number, key: string): ReplicationOp {
	const createdAt = `2026-01-02T00:00:0${n}Z`;
	return {
		op_id: `op-${n}`,
		entity_type: "memory_item",
		entity_id: key,
		op_type: "upsert",
		payload_json: JSON.stringify({
			kind: "discovery",
			title: `Peer ${key}`,
			body_text: "Peer content",
			visibility: "shared",
			scope_id: SHARED,
		}),
		clock_rev: 5,
		clock_updated_at: createdAt,
		clock_device_id: PEER,
		device_id: PEER,
		created_at: createdAt,
		scope_id: SHARED,
	};
}

const cursorOf = (op: ReplicationOp) => `${op.created_at}|${op.op_id}`;

function statusPayload(path: Path) {
	const scopes = path === "scoped" ? [SHARED] : [];
	return {
		fingerprint: FINGERPRINT,
		protocol_version: "2",
		sync_capability: "scoped",
		sync_reset: { ...BOUNDARY, scope_id: null },
		authorized_scopes: scopes.map((id) => ({
			scope_id: id,
			label: id,
			authority_type: "coordinator",
			membership_epoch: 1,
			sync_reset: { ...BOUNDARY, scope_id: id },
		})),
	};
}

/** A peer serving `stream` on one path, one page of at most `limit` ops after `since`. */
function peer(path: Path, stream: ReplicationOp[]): RequestJsonExecutor {
	return async (method, url) => {
		const { pathname, searchParams } = new URL(url);
		if (pathname === "/v1/status") return [200, statusPayload(path)];
		if (method === "POST") return [200, { applied: 0, skipped: 0, errors: [] }];
		const scopeId = searchParams.get("scope_id");
		const served = scopeId === (path === "scoped" ? SHARED : null) ? stream : [];
		const since = searchParams.get("since") ?? "";
		const ops = served
			.filter((op) => cursorOf(op) > since)
			.slice(0, Number(searchParams.get("limit")));
		const last = ops.at(-1);
		const next_cursor = last ? cursorOf(last) : null;
		const page = { ...BOUNDARY, scope_id: scopeId, reset_required: false, skipped: 0 };
		return [200, { ...page, ops, next_cursor }];
	};
}

function pull(path: Path, stream: ReplicationOp[]) {
	return syncOnce(db, PEER, ["http://position.example.test:47337"], {
		requestExecutor: peer(path, stream),
		scanner: new SecretScanner(),
	});
}

const position = (path: Path) =>
	getReplicationCursor(db, PEER, path === "scoped" ? SHARED : undefined)[0];

const liveTitles = () =>
	db.prepare("SELECT title FROM memory_items WHERE active = 1 ORDER BY title").pluck().all();

describe.each<Path>(["scoped", "default"])("a malformed op on the %s path", (path) => {
	it("fails the pull and keeps the read position", async () => {
		const broken: Partial<ReplicationOp> = peerOp(2, "broken");
		delete broken.entity_type;

		const result = await pull(path, [
			peerOp(1, "first"),
			broken as ReplicationOp,
			peerOp(3, "last"),
		]);

		expect(result.ok, JSON.stringify(result)).toBe(false);
		expect(result.error).toContain("malformed ops");
		expect(position(path)).toBe(BASELINE);
		expect(liveTitles()).toEqual([]);
	});

	it("advances past a well-formed window", async () => {
		const stream = [peerOp(1, "first"), peerOp(2, "second")];

		const result = await pull(path, stream);

		expect(result.ok, JSON.stringify(result)).toBe(true);
		expect(liveTitles()).toEqual(["Peer first", "Peer second"]);
		expect(position(path)).toBe(cursorOf(stream[1] as ReplicationOp));
	});
});
