import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { connect } from "./db.js";
import { collectOperationalStatus } from "./operational-status.js";
import {
	recordTestLocalIdentity,
	refreshTestScopeRows,
} from "./scope-membership-cache-test-fixtures.js";
import { MemoryStore } from "./store.js";
import * as syncAuth from "./sync-auth.js";
import { runTickOnce, setSyncDaemonPhase } from "./sync-daemon.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import type { RequestJsonExecutor } from "./sync-http-client.js";
import * as http from "./sync-http-client.js";
import * as identity from "./sync-identity.js";
import * as orchestration from "./sync-orchestration.js";
import { syncOnce } from "./sync-pass.js";
import {
	applyReplicationOps,
	getReplicationCursor,
	SCOPED_NULL_BASELINE_BOOTSTRAP_CURSOR_MARKER,
	setReplicationCursor,
} from "./sync-replication.js";
import { insertTestPeer, pairedSender } from "./test-utils.js";
import type { ReplicationOp } from "./types.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("./coordinator-settings.js", () => ({ coordinatorGap: () => null }));

/*
 * A device's first pull of an empty Space replaces the rows stored there with the peer's snapshot.
 * Another process can commit a memory to that Space at any moment. These tests commit one from a
 * second connection at chosen points and check that neither it nor the peer's memories are lost.
 */

const LOCAL = "first-pull-local";
const PEER_A = "first-pull-peer-a";
const PEER_B = "first-pull-peer-b";
const SPACE = "first-pull-space";
const OTHER_SPACE = "first-pull-other-space";
const T = "2026-01-01T00:00:00Z";
const BASELINE = `${T}|baseline`;
const SNAPSHOT_ID = "first-pull-snapshot";
const BASE_URL = "http://first-pull.example.test:47337";
const FINGERPRINT = fingerprintPublicKey(CANONICAL_PUBLIC_KEY);
const NEEDS_ATTENTION = "needs_attention:shared_memories_appeared_during_bootstrap";
const ARRIVED = "arrived during the pull";
const FROM_A = "from peer A";
const NO_PROGRESS = { cursor: [null, null], snapshotId: null };

const projectPath = (spaceId: string) => `/fixture/${spaceId}`;

let dir: string;
let dbPath: string;
/** The other process: every arrival commits through this connection, never the pulling one. */
let other: MemoryStore;

function seedSpace(db: ReturnType<typeof connect>, spaceId: string) {
	db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, coordinator_id,
		group_id, membership_epoch, status, created_at, updated_at)
		VALUES (?, ?, 'team', 'coordinator', 'coordinator-1', 'group-1', 1, 'active', ?, ?)`).run(
		spaceId,
		spaceId,
		T,
		T,
	);
	for (const deviceId of [LOCAL, PEER_A, PEER_B])
		db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch,
			updated_at) VALUES (?, ?, 'member', 'active', 1, ?)`).run(spaceId, deviceId, T);
	db.prepare(`INSERT INTO project_scope_mappings(workspace_identity, project_pattern, scope_id,
		priority, source, created_at, updated_at) VALUES (?, ?, ?, 100, 'user', ?, ?)`).run(
		projectPath(spaceId),
		projectPath(spaceId),
		spaceId,
		T,
		T,
	);
}

beforeEach(async () => {
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	vi.spyOn(identity, "ensureDeviceIdentity").mockReturnValue([LOCAL, "ed25519 fixture"]);
	vi.spyOn(syncAuth, "buildDirectPeerAuthHeaders").mockReturnValue({});
	vi.spyOn(http, "requestJson").mockRejectedValue(new Error("unexpected_default_http"));
	dir = mkdtempSync(join(tmpdir(), "codemem-first-pull-"));
	dbPath = join(dir, "device.sqlite");
	const db = connect(dbPath);
	recordTestLocalIdentity(db, LOCAL);
	for (const peerId of [PEER_A, PEER_B]) insertTestPeer(db, peerId);
	for (const spaceId of [SPACE, OTHER_SPACE]) seedSpace(db, spaceId);
	await refreshTestScopeRows(db, {}, { keysDir: join(dir, "keys") });
	// The default stream already has progress, so only the Spaces take a first snapshot.
	setReplicationCursor(db, PEER_A, { lastApplied: BASELINE });
	db.close();
	other = new MemoryStore(dbPath, {
		runtimeSigningKey: { deviceId: LOCAL, publicKey: CANONICAL_PUBLIC_KEY },
	});
});

afterEach(() => {
	other.close();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	rmSync(dir, { recursive: true, force: true });
});

const memoryPayload = (title: string, spaceId: string, origin: string) =>
	JSON.stringify({
		kind: "discovery",
		title,
		body_text: `${title} body`,
		active: 1,
		created_at: T,
		updated_at: T,
		scope_id: spaceId,
		visibility: "shared",
		origin_device_id: origin,
	});

const captureLocally = (spaceId = SPACE, title = ARRIVED) => {
	const sessionId = other.startSession({ cwd: projectPath(spaceId), project: spaceId });
	other.rememberForUser(sessionId, "discovery", title, "Local body");
};

/** Delivers one op from peer B with the sender checks that a pull from B runs. */
function applyFromPeerB() {
	const op: ReplicationOp = {
		op_id: "peer-b-op",
		entity_type: "memory_item",
		entity_id: "peer-b-memory",
		op_type: "upsert",
		payload_json: memoryPayload(ARRIVED, SPACE, PEER_B),
		clock_rev: 1,
		clock_updated_at: T,
		clock_device_id: PEER_B,
		device_id: PEER_B,
		created_at: T,
		scope_id: SPACE,
	};
	return applyReplicationOps(other.db, [op], LOCAL, other.scanner, {
		...pairedSender(other.db, PEER_B),
		inboundScopeValidation: { peerDeviceId: PEER_B, pinnedFingerprint: FINGERPRINT },
	});
}

/** Reads through a connection opened for it, so only committed rows count. */
function readStore<T>(read: (db: InstanceType<typeof Database>) => T): T {
	const db = new Database(dbPath, { readonly: true });
	try {
		return read(db);
	} finally {
		db.close();
	}
}

const storedTitles = (spaceId = SPACE) =>
	readStore((db) =>
		db
			.prepare("SELECT title FROM memory_items WHERE scope_id = ? ORDER BY title")
			.pluck()
			.all(spaceId),
	);

const progress = (spaceId = SPACE) =>
	readStore((db) => ({
		cursor: getReplicationCursor(db, PEER_A, spaceId),
		snapshotId:
			db
				.prepare("SELECT snapshot_id FROM sync_reset_state_v2 WHERE scope_id = ?")
				.pluck()
				.get(spaceId) ?? null,
	}));

interface PullOptions {
	spaces?: string[];
	baseline?: string | null;
	/** The boundary in peer A's status names this Space instead of the default stream. */
	statusSpace?: string;
	/** Runs while peer A serves the first snapshot. */
	duringSnapshot?: () => void;
	/** Runs after every check that precedes the replacement, right before it locks the store. */
	beforeLock?: () => void;
}

interface PeerSaw {
	pushedTitles: string[];
	snapshotSpaces: (string | null)[];
}

/** What peer A answers. It records what it was sent and asked for in `seen`. */
function peerA(
	options: Pick<PullOptions, "spaces" | "baseline" | "statusSpace" | "duringSnapshot">,
	seen: PeerSaw,
): RequestJsonExecutor {
	const { spaces = [SPACE], baseline = BASELINE, statusSpace, duringSnapshot } = options;
	const { pushedTitles, snapshotSpaces } = seen;
	const boundary = {
		generation: 1,
		snapshot_id: SNAPSHOT_ID,
		baseline_cursor: baseline,
		retained_floor_cursor: null,
	};
	return async (method, url, request) => {
		const { pathname, searchParams } = new URL(url);
		const spaceId = searchParams.get("scope_id");
		if (pathname === "/v1/status")
			return [
				200,
				{
					fingerprint: FINGERPRINT,
					protocol_version: "2",
					sync_capability: "scoped",
					sync_reset: { ...boundary, baseline_cursor: BASELINE, scope_id: statusSpace ?? null },
					authorized_scopes: spaces.map((id) => ({
						scope_id: id,
						label: id,
						membership_epoch: 1,
						authority_type: "coordinator",
						sync_reset: { ...boundary, scope_id: id },
					})),
				},
			];
		if (method === "POST") {
			for (const op of (request?.body?.ops ?? []) as ReplicationOp[])
				pushedTitles.push(JSON.parse(op.payload_json ?? "{}").title);
			return [200, { applied: 0, skipped: 0, errors: [] }];
		}
		if (pathname !== "/v1/snapshot")
			return [200, { ...boundary, reset_required: false, ops: [], next_cursor: null, skipped: 0 }];
		if (!snapshotSpaces.length) duringSnapshot?.();
		snapshotSpaces.push(spaceId);
		const item = {
			entity_id: `peer-a-memory-${spaceId}`,
			op_type: "upsert",
			payload_json: memoryPayload(FROM_A, spaceId ?? "", PEER_A),
			clock_rev: 1,
			clock_updated_at: T,
			clock_device_id: PEER_A,
		};
		return [
			200,
			{ ...boundary, scope_id: spaceId, items: [item], has_more: false, next_page_token: null },
		];
	};
}

/** One pass with peer A on a connection opened for it, as a restarted process would run it. */
async function pull(options: PullOptions = {}) {
	const {
		spaces = [SPACE],
		baseline = BASELINE,
		statusSpace,
		duringSnapshot,
		beforeLock,
	} = options;
	const seen: PeerSaw = { pushedTitles: [], snapshotSpaces: [] };
	const { pushedTitles, snapshotSpaces } = seen;
	let atLock: { stored: unknown[]; inTransaction: boolean } | undefined;
	const db = new Database(dbPath, {
		// Called before each statement runs. The replacement is the first write after a snapshot.
		verbose: (sql) => {
			if (sql !== "BEGIN IMMEDIATE" || !snapshotSpaces.length || atLock || !beforeLock) return;
			atLock = { stored: [], inTransaction: db.inTransaction };
			beforeLock();
			atLock.stored = storedTitles();
		},
	});
	const requestExecutor = peerA({ spaces, baseline, statusSpace, duringSnapshot }, seen);
	try {
		const result = await syncOnce(db, PEER_A, [BASE_URL], {
			requestExecutor,
			scanner: other.scanner,
		});
		const { ok, error, perScopeResults } = result;
		return { ok, error, spaces: perScopeResults, pushedTitles, snapshotSpaces, atLock };
	} finally {
		db.close();
	}
}

/** What the first pull reports when it stops because a memory arrived. */
const stoppedForArrival = {
	scope_id: SPACE,
	label: SPACE,
	ok: false,
	failureCategory: "other",
	opsIn: 0,
	opsOut: 0,
	error: NEEDS_ATTENTION,
	bootstrapped: true,
};

describe.each([
	{ writer: "a local capture", write: () => captureLocally(), delivered: [ARRIVED] },
	{ writer: "another peer's memory", write: () => void applyFromPeerB(), delivered: [] },
])("the first pull of a Space while $writer is committed", ({ write, delivered }) => {
	it.each(["duringSnapshot", "beforeLock"] as const)(
		"stops without progress and merges both on the next pass (%s)",
		async (moment) => {
			// Act
			const first = await pull({ [moment]: write });

			// Assert: the committed memory is all that is stored, and nothing says A was received.
			if (moment === "beforeLock")
				expect(first.atLock).toEqual({ stored: [ARRIVED], inTransaction: false });
			expect(first.ok).toBe(false);
			expect(first.spaces).toEqual([stoppedForArrival]);
			expect(storedTitles()).toEqual([ARRIVED]);
			expect(progress()).toEqual(NO_PROGRESS);

			// Act
			const next = await pull();

			// Assert
			expect(next.spaces).toMatchObject([{ ok: true, bootstrapped: true, opsIn: 1 }]);
			expect(next.pushedTitles).toEqual(delivered);
			expect(storedTitles()).toEqual([ARRIVED, FROM_A]);
			expect(progress()).toEqual({ cursor: [BASELINE, null], snapshotId: SNAPSHOT_ID });
		},
	);

	it("keeps both when it is committed after the replacement", async () => {
		const first = await pull();
		write();
		const next = await pull();

		expect(first.spaces).toMatchObject([{ ok: true, bootstrapped: true, opsIn: 1 }]);
		expect(next.spaces).toMatchObject([{ ok: true, bootstrapped: false }]);
		expect(next.pushedTitles).toEqual(delivered);
		expect(storedTitles()).toEqual([ARRIVED, FROM_A]);
	});
});

describe("a memory committed right before the first pull locks the store", () => {
	it("keeps another peer's memory when that peer sends it again", async () => {
		await pull({ beforeLock: () => void applyFromPeerB() });

		// The op is already recorded, so a repeat would not bring back a deleted row.
		expect(applyFromPeerB()).toMatchObject({ applied: 0, skipped: 1, errors: [] });
		await pull();
		expect(applyFromPeerB()).toMatchObject({ applied: 0, skipped: 1, errors: [] });
		expect(storedTitles()).toEqual([ARRIVED, FROM_A]);
	});

	it("does not mark a snapshot without a baseline as received", async () => {
		const first = await pull({ baseline: null, beforeLock: captureLocally });

		expect(first.spaces).toEqual([stoppedForArrival]);
		expect(progress()).toEqual(NO_PROGRESS);

		const next = await pull({ baseline: null });

		expect(next.snapshotSpaces).toEqual([SPACE]);
		expect(storedTitles()).toEqual([ARRIVED, FROM_A]);
		expect(progress().cursor).toEqual([null, SCOPED_NULL_BASELINE_BOOTSTRAP_CURSOR_MARKER]);
	});

	it("stops only the Space it was committed to", async () => {
		const spaces = [SPACE, OTHER_SPACE];
		const first = await pull({ spaces, beforeLock: captureLocally });

		expect(first.spaces).toMatchObject([
			stoppedForArrival,
			{ scope_id: OTHER_SPACE, ok: true, bootstrapped: true, opsIn: 1 },
		]);
		expect(storedTitles(OTHER_SPACE)).toEqual([FROM_A]);
		expect(progress(OTHER_SPACE).cursor).toEqual([BASELINE, null]);
	});

	it("does not stop the pull of a different Space", async () => {
		const first = await pull({ beforeLock: () => captureLocally(OTHER_SPACE) });

		expect(first.spaces).toMatchObject([{ scope_id: SPACE, ok: true, opsIn: 1 }]);
		expect(storedTitles()).toEqual([FROM_A]);
		expect(storedTitles(OTHER_SPACE)).toEqual([ARRIVED]);
	});
});

/** One daemon tick in which peer A answers and peer B has nothing to say. */
async function daemonTick(duringSpaceSnapshot?: () => void) {
	const answer = peerA({}, { pushedTitles: [], snapshotSpaces: [] });
	const requestExecutor: RequestJsonExecutor = async (method, url, request) => {
		const { pathname, searchParams } = new URL(url);
		const [status, body] = await answer(method, url, request);
		if (pathname !== "/v1/snapshot") return [status, body];
		// The default stream's snapshot comes first. It names no Space and holds nothing here.
		if (searchParams.get("scope_id") !== SPACE) return [status, { ...body, items: [] }];
		duringSpaceSnapshot?.();
		return [status, body];
	};
	vi.spyOn(orchestration, "runSyncPass").mockImplementation(async (db, peerDeviceId) =>
		peerDeviceId === PEER_A
			? syncOnce(db, PEER_A, [BASE_URL], { requestExecutor, scanner: other.scanner })
			: { ok: true, opsIn: 0, opsOut: 0, addressErrors: [] },
	);
	await runTickOnce(dbPath, join(dir, "keys"));
}

const daemonPhase = () =>
	other.db.prepare("SELECT phase FROM sync_daemon_state WHERE id = 1").pluck().get();

describe("a push during the daemon's first copy from a peer", () => {
	it("blocks no shared save, keeps both, and lets the next pass complete", async () => {
		// A device with no progress with the peer is making its first copy from it.
		for (const table of ["replication_cursors", "replication_cursors_v2"])
			other.db.prepare(`DELETE FROM ${table} WHERE peer_device_id = ?`).run(PEER_A);

		await daemonTick(() => void applyFromPeerB());

		const failed = other.db.prepare("SELECT error FROM sync_attempts WHERE ok = 0").pluck().all();
		expect(failed).toEqual([`scoped sync incomplete: ${SPACE}=${NEEDS_ATTENTION}`]);
		expect(storedTitles()).toEqual([ARRIVED]);
		captureLocally(SPACE, "saved after the failed pass");
		expect(daemonPhase() ?? null).toBeNull();

		await daemonTick();

		expect(progress()).toEqual({ cursor: [BASELINE, null], snapshotId: SNAPSHOT_ID });
		expect(storedTitles()).toEqual([ARRIVED, FROM_A, "saved after the failed pass"]);
	});
});

describe("a later pass that copies a new Space while a memory arrives", () => {
	it("blocks no shared save and keeps everything with the next pass", async () => {
		await daemonTick(() => void applyFromPeerB());

		expect(daemonPhase()).toBe("space_copy_incomplete");
		captureLocally(SPACE, "saved during the copy");
		expect(collectOperationalStatus(other.db).sync.needs_attention).toBe(true);

		await daemonTick();

		expect(storedTitles()).toEqual([ARRIVED, FROM_A, "saved during the copy"]);
		expect(daemonPhase()).toBeNull();
	});

	it("keeps a block on saves that an earlier tick set for another reason", async () => {
		setSyncDaemonPhase(other.db, "needs_attention");

		await daemonTick(() => void applyFromPeerB());

		expect(daemonPhase()).toBe("needs_attention");
		expect(() => captureLocally()).toThrow("sync_rebootstrap_in_progress");
	});

	it("still blocks saves when the same tick failed for another reason that does", async () => {
		const error = `scoped sync incomplete: ${SPACE}=${NEEDS_ATTENTION}; ${OTHER_SPACE}=needs_attention:local_unsynced_shared_memory:1`;
		vi.spyOn(orchestration, "runSyncPass").mockResolvedValue({ ok: false, error } as never);

		await runTickOnce(dbPath, join(dir, "keys"));

		expect(daemonPhase()).toBe("needs_attention");
		expect(() => captureLocally()).toThrow("sync_rebootstrap_in_progress");
	});
});

describe("a memory committed right before a snapshot that the status names locks the store", () => {
	it.each([
		{ writer: "a local capture", write: () => captureLocally() },
		{ writer: "another peer's memory", write: () => void applyFromPeerB() },
	])("stops the pass and keeps $writer", async ({ write }) => {
		// Only a device with no progress with the peer takes the snapshot its status names.
		for (const table of ["replication_cursors", "replication_cursors_v2"])
			other.db.prepare(`DELETE FROM ${table} WHERE peer_device_id = ?`).run(PEER_A);

		const first = await pull({ statusSpace: SPACE, beforeLock: write });

		// The pass counted no memories before the lock, and the other process then committed one.
		expect(first.atLock).toEqual({ stored: [ARRIVED], inTransaction: false });
		expect(storedTitles()).toEqual([ARRIVED]);
		expect(progress()).toEqual(NO_PROGRESS);
		expect(first).toMatchObject({ ok: false, spaces: undefined, snapshotSpaces: [SPACE] });
		expect(first.error).toContain("1 shared memory change(s) appeared");
		const attempts = other.db.prepare("SELECT ok, error FROM sync_attempts").all();
		expect(attempts).toEqual([{ ok: 0, error: NEEDS_ATTENTION }]);

		// The next pass merges the snapshot beside it.
		await pull({ statusSpace: SPACE });
		expect(storedTitles()).toEqual([ARRIVED, FROM_A]);
	});
});

describe("access that ends together with an arrival", () => {
	const accessChanges = {
		"this device withdrew": () =>
			other.db
				.prepare(`INSERT INTO project_scope_withdrawals(scope_id, canonical_project_identity,
					group_id, withdrawn_at) VALUES (?, 'git:acme/internal', 'group-1', ?)`)
				.run(SPACE, T),
		"the peer's membership was revoked": () =>
			other.db
				.prepare(
					"UPDATE scope_memberships SET status = 'revoked' WHERE scope_id = ? AND device_id = ?",
				)
				.run(SPACE, PEER_A),
	};

	it.each([
		{ change: "this device withdrew", outcome: { error: "bootstrap apply failed" } },
		{ change: "the peer's membership was revoked", outcome: { error: "bootstrap apply failed" } },
	] as const)("is reported ahead of the arrival when $change", async ({ change, outcome }) => {
		const first = await pull({
			beforeLock: () => {
				captureLocally();
				accessChanges[change]();
			},
		});

		expect(first.atLock?.stored).toEqual([ARRIVED]);
		expect(first.spaces).toMatchObject([{ scope_id: SPACE, ok: false, opsIn: 0, ...outcome }]);
		expect(storedTitles()).toEqual([ARRIVED]);
		expect(progress()).toEqual(NO_PROGRESS);
	});

	it("takes nothing from the peer on later passes after a withdrawal", async () => {
		await pull({
			beforeLock: () => {
				captureLocally();
				accessChanges["this device withdrew"]();
			},
		});
		const next = await pull();

		expect(next.snapshotSpaces).toEqual([]);
		expect(next.pushedTitles).toEqual([]);
		expect(storedTitles()).toEqual([ARRIVED]);
	});
});
