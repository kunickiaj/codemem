import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { HeldPullWaits } from "./held-pull-waits.js";
import { refreshTestScopeRows } from "./scope-membership-cache-test-fixtures.js";
import { SecretScanner } from "./secret-scanner.js";
import * as syncAuth from "./sync-auth.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import type { RequestJsonExecutor } from "./sync-http-client.js";
import * as http from "./sync-http-client.js";
import * as identity from "./sync-identity.js";
import { syncOnce } from "./sync-pass.js";
import * as replication from "./sync-replication.js";
import { getReplicationCursor, setReplicationCursor } from "./sync-replication.js";
import { initTestSchema } from "./test-utils.js";
import type { ReplicationOp } from "./types.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("./coordinator-settings.js", () => ({ coordinatorGap: () => null }));

/* Where a pull leaves the saved read position when it cannot apply everything it received. */

const LOCAL = "position-local";
const PEER = "position-peer";
const FINGERPRINT = fingerprintPublicKey(CANONICAL_PUBLIC_KEY);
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
function peerOp(n: number, key: string, content = {}): ReplicationOp {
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
			origin_device_id: PEER,
			...content,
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

function pull(path: Path, stream: ReplicationOp[], limit?: number) {
	return syncOnce(db, PEER, ["http://position.example.test:47337"], {
		requestExecutor: peer(path, stream),
		scanner: new SecretScanner(),
		limit,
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

describe.each<Path>(["scoped", "default"])(
	"a list entry that isn't text on the %s path",
	(path) => {
		it("holds back neither its memory nor the pages after it", async () => {
			const lists = { concepts: [{ toString: null }, "Sync"], files_read: [{ toString: 1 }] };
			const stream = [
				...[peerOp(1, "a"), peerOp(2, "b", lists), peerOp(3, "c")],
				...[peerOp(4, "d"), peerOp(5, "e")],
			];

			expect(await pull(path, stream, 3)).toMatchObject({ ok: true });
			expect(liveTitles()).toEqual(["Peer a", "Peer b", "Peer c"]);
			expect(position(path)).toBe(cursorOf(stream[2] as ReplicationOp));
			expect(await pull(path, stream, 3)).toMatchObject({ ok: true });
			expect(liveTitles()).toHaveLength(5);

			const stored = db.prepare(
				"SELECT tags_text, concepts FROM memory_items WHERE import_key = 'b'",
			);
			expect(stored.get()).toEqual({
				tags_text: "discovery sync",
				concepts: JSON.stringify(lists.concepts),
			});
		});
	},
);

describe.each<Path>(["scoped", "default"])("an op that always throws on the %s path", (path) => {
	const HELD = "inbound apply incomplete: 1 op(s) failed; cursor held for retry";
	const stream = [peerOp(1, "first"), peerOp(2, "broken"), peerOp(3, "last")];
	let waits: HeldPullWaits;
	/** The streams asked for ops since the last look, by scope ID, with null for the default one. */
	let asked: Array<string | null>;

	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date", "performance"] });
		waits = new HeldPullWaits();
		asked = [];
		db.exec(`CREATE TRIGGER broken_op BEFORE INSERT ON memory_items WHEN NEW.title = 'Peer broken'
			BEGIN SELECT RAISE(ABORT, 'broken for good'); END`);
	});
	afterEach(() => vi.useRealTimers());

	const watched: RequestJsonExecutor = async (method, url, options) => {
		const { pathname, searchParams } = new URL(url);
		if (method === "GET" && pathname === "/v1/ops") asked.push(searchParams.get("scope_id"));
		return peer(path, stream)(method, url, options);
	};
	const sync = (heldPulls?: HeldPullWaits) =>
		syncOnce(db, PEER, ["http://position.example.test:47337"], {
			requestExecutor: watched,
			scanner: new SecretScanner(),
			heldPulls,
		});
	const askedHeldStream = () => asked.includes(path === "scoped" ? SHARED : null);
	const minutesLater = (minutes: number) => vi.advanceTimersByTime(minutes * 60_000);

	it("is asked for less and less often, while every tick reports it and keeps the position", async () => {
		const pulledAt: number[] = [];
		for (let minute = 0; minute <= 40; minute += 2) {
			asked = [];
			const result = await sync(waits);
			if (askedHeldStream()) pulledAt.push(minute);
			expect(result, `minute ${minute}`).toMatchObject({
				ok: false,
				receiveFailureCode: "apply_failed",
				error: expect.stringContaining(HELD),
			});
			const attempt = db.prepare("SELECT ok, error FROM sync_attempts ORDER BY id DESC LIMIT 1");
			expect(attempt.get()).toEqual({ ok: 0, error: expect.stringContaining(HELD) });
			expect(position(path)).toBe(BASELINE);
			minutesLater(2);
		}
		expect(pulledAt).toEqual([0, 2, 4, 8, 16, 26, 36]);
		expect(liveTitles()).toEqual(["Peer first", "Peer last"]);
		const recorded = db.prepare("SELECT 1 FROM replication_ops WHERE op_id = 'op-2'").get();
		expect(recorded).toBeUndefined();
	});

	async function holdUntilItWaits() {
		for (let tick = 0; tick < 3; tick += 1) {
			await sync(waits);
			minutesLater(2);
		}
		asked = [];
		await sync(waits);
		expect(askedHeldStream()).toBe(false);
	}

	it("is pulled at once by a sync that a person starts, and then the daemon goes on", async () => {
		await holdUntilItWaits();
		db.exec("DROP TRIGGER broken_op");
		const result = await sync();
		expect(result.ok, JSON.stringify(result)).toBe(true);
		expect(liveTitles()).toEqual(["Peer broken", "Peer first", "Peer last"]);

		asked = [];
		expect((await sync(waits)).ok).toBe(true);
		expect(askedHeldStream()).toBe(true);
	});

	it("still removes copies that lost their access while the stream waits", async () => {
		await holdUntilItWaits();
		const reconcile = vi.spyOn(replication, "reconcileStalePeerReceivedRows");
		asked = [];
		await sync(waits);
		expect(askedHeldStream()).toBe(false);
		expect(reconcile).toHaveBeenCalled();
	});

	it("does not count a skipped pull as a successful one", async () => {
		await holdUntilItWaits();
		const apply = vi.spyOn(replication, "applyReplicationOps");
		const lastSuccess = db
			.prepare(`SELECT MAX(last_success_at) FROM sync_transfer_observations
				WHERE peer_device_id = ? AND direction = 'receive'`)
			.pluck();
		const before = lastSuccess.get(PEER);
		minutesLater(1);
		await sync(waits);
		// The default stream is still pulled while a Space waits, and that pull succeeds.
		expect(apply).toHaveBeenCalledTimes(path === "scoped" ? 1 : 0);
		if (path === "default") expect(lastSuccess.get(PEER)).toBe(before);
	});

	it("does not stop a push or another stream while the stream waits", async () => {
		await holdUntilItWaits();
		const session = db
			.prepare("INSERT INTO sessions(started_at, user, tool_version) VALUES (?, 'u', 't')")
			.run(T).lastInsertRowid;
		const own = db
			.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
				import_key, rev, active, visibility, scope_id, origin_device_id)
				VALUES (?, 'discovery', 'own', 'body', ?, ?, 'key:own', 1, 1, 'shared', ?, ?)`)
			.run(session, T, T, SHARED, LOCAL);
		const op = { memoryId: Number(own.lastInsertRowid), opType: "upsert" as const };
		replication.recordReplicationOp(db, { ...op, deviceId: LOCAL });
		asked = [];
		expect((await sync(waits)).opsOut).toBe(1);
		expect(asked).toEqual(path === "scoped" ? [null] : []);
	});
});
