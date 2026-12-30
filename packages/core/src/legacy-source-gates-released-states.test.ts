/*
 * The gates that pause, withhold or skip for a moved Space act only on Spaces this device has
 * pinned or selected. For every state a release could leave, startup leaves none of either, so
 * each gate answers as it does on a store with no such state.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import {
	legacySourceTransportScopes,
	pinnedLegacySourceTransports,
} from "./legacy-source-history-store.js";
import {
	RELEASED_SOURCE_STATES,
	type ReleasedSourceIds,
	type ReleasedSourceState,
	writeReleasedSourceState,
} from "./legacy-source-released-state-fixtures.js";
import {
	ensureMemorySourceIdentitySchema,
	verifyAuthenticatedMemorySource,
} from "./memory-source-identity.js";
import {
	recordTestLocalIdentity,
	refreshTestScopeRows,
} from "./scope-membership-cache-test-fixtures.js";
import { SecretScanner } from "./secret-scanner.js";
import { MemoryStore } from "./store.js";
import * as syncAuth from "./sync-auth.js";
import { applyBootstrapSnapshot } from "./sync-bootstrap.js";
import { releaseSpaceMovePauses } from "./sync-daemon.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import type { RequestJsonExecutor } from "./sync-http-client.js";
import * as identity from "./sync-identity.js";
import { syncOnce } from "./sync-pass.js";
import {
	applyReplicationOps,
	filterReplicationOpsForSyncWithStatus,
	loadMemorySnapshotPageForPeer,
	opsStillSendableToPeer,
	reconcileStalePeerReceivedRows,
	recordReplicationOp,
	setReplicationCursor,
	setSyncResetState,
} from "./sync-replication.js";
import { COORDINATOR_ID, GROUP_ID, insertScope } from "./team-recovery-test-fixtures.js";
import { insertTestPeer, insertTestSession } from "./test-utils.js";
import type { ReplicationOp } from "./types.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("./coordinator-settings.js", () => ({ coordinatorGap: () => null }));

vi.unmock("./schema-bootstrap.js");

// The schema a v0.51.0 store had, so each state passes through the real upgrade.
const v051 = JSON.parse(
	readFileSync(new URL("./fixtures/device-store-v0.51.schema.json", import.meta.url), "utf8"),
) as { userVersion: number; statements: string[] };

const IDS: ReleasedSourceIds = {
	sourceScopeId: "scope-source",
	groupId: GROUP_ID,
	coordinatorId: COORDINATOR_ID,
	localDeviceId: "local-device",
	peerDeviceId: "peer-device",
};
const { sourceScopeId: SOURCE, localDeviceId: LOCAL, peerDeviceId: PEER } = IDS;
const T = "2026-01-01T00:00:00.000Z";
const CURSOR = `${T}|before`;
const BOUNDARY = {
	generation: 2,
	snapshot_id: "released-snapshot",
	baseline_cursor: CURSOR,
	retained_floor_cursor: null,
};

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

function entityId(author: string, suffix: number) {
	const encoded = Buffer.from(author).toString("base64url");
	return `memory-source-v1:${encoded}:00000000-0000-4000-8000-${String(suffix).padStart(12, "0")}`;
}

function seedCopy(db: MemoryStore["db"], session: number, author: string, suffix: number) {
	const importKey = entityId(author, suffix);
	verifyAuthenticatedMemorySource(db, { entityId: importKey, verifiedPeerDeviceId: author });
	const memory = db
		.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
			visibility, origin_device_id, scope_id, import_key, rev)
			VALUES (?, 'discovery', ?, 'body', ?, ?, 'shared', ?, ?, ?, 1)`)
		.run(session, `from ${author}`, T, T, author, SOURCE, importKey);
	recordReplicationOp(db, {
		memoryId: Number(memory.lastInsertRowid),
		scopeId: SOURCE,
		opId: `op-${author}`,
		deviceId: LOCAL,
		opType: "upsert",
		createdAt: T,
	});
}

async function openStore(state: ReleasedSourceState | null) {
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	const directory = mkdtempSync(join(tmpdir(), "released-source-"));
	const path = join(directory, "device.sqlite");
	const released = new Database(path);
	released.pragma("journal_mode = wal");
	released.exec([...v051.statements, `PRAGMA user_version = ${v051.userVersion}`].join(";\n"));
	// The fixture holds no rows. A store that had run has its identity.
	released
		.prepare("INSERT INTO store_identity(id, store_id, created_at) VALUES (1, 'released-store', ?)")
		.run(T);
	if (state) writeReleasedSourceState(released, state, IDS);
	released.close();

	const store = new MemoryStore(path, { keysDir: join(directory, "keys") });
	cleanups.push(() => {
		store.close();
		rmSync(directory, { recursive: true, force: true });
	});
	const { db } = store;
	recordTestLocalIdentity(db, LOCAL);
	insertTestPeer(db, PEER);
	ensureMemorySourceIdentitySchema(db);
	insertScope(db, SOURCE, GROUP_ID);
	for (const deviceId of [LOCAL, PEER])
		db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch,
			updated_at) VALUES (?, ?, 'member', 'active', 1, ?)`).run(SOURCE, deviceId, T);
	const session = insertTestSession(db);
	db.transaction(() => {
		seedCopy(db, session, LOCAL, 1);
		seedCopy(db, session, PEER, 2);
	})();
	setSyncResetState(db, BOUNDARY, SOURCE);
	setReplicationCursor(db, PEER, { lastApplied: CURSOR, lastAcked: CURSOR }, SOURCE);
	await refreshTestScopeRows(db);
	return store;
}

function outcome<T>(run: () => T): T | { threw: string } {
	try {
		return run();
	} catch (error) {
		return { threw: error instanceof Error ? error.name : String(error) };
	}
}

function incomingCopy(opId: string) {
	return {
		entity_id: entityId(PEER, 9),
		op_type: "upsert",
		payload_json: JSON.stringify({
			scope_id: SOURCE,
			kind: "discovery",
			title: opId,
			body_text: "incoming body",
			visibility: "shared",
			origin_device_id: PEER,
			created_at: T,
			updated_at: T,
			active: 1,
		}),
		clock_rev: 3,
		clock_updated_at: T,
		clock_device_id: PEER,
	};
}

/** A peer that lists the Space and has nothing new, recording each request. */
function quietPeer(requests: string[]): RequestJsonExecutor {
	return async (method, url) => {
		const { pathname, searchParams } = new URL(url);
		requests.push(`${method} ${pathname}?${searchParams}`);
		if (pathname === "/v1/status")
			return [
				200,
				{
					fingerprint: fingerprintPublicKey(CANONICAL_PUBLIC_KEY),
					protocol_version: "2",
					sync_capability: "scoped",
					sync_reset: { ...BOUNDARY, scope_id: null },
					authorized_scopes: [
						{
							scope_id: SOURCE,
							label: SOURCE,
							authority_type: "coordinator",
							membership_epoch: 1,
							sync_reset: { ...BOUNDARY, scope_id: SOURCE },
						},
					],
				},
			];
		if (method === "POST") return [200, { applied: 1, skipped: 0, errors: [] }];
		return [
			200,
			{
				...BOUNDARY,
				scope_id: searchParams.get("scope_id"),
				reset_required: false,
				skipped: 0,
				ops: [],
				next_cursor: null,
			},
		];
	};
}

async function directPass(db: MemoryStore["db"]) {
	vi.spyOn(identity, "ensureDeviceIdentity").mockReturnValue([LOCAL, "ed25519 fixture"]);
	vi.spyOn(syncAuth, "buildDirectPeerAuthHeaders").mockReturnValue({});
	const requests: string[] = [];
	const result = await syncOnce(db, PEER, ["http://peer.example.test:47337"], {
		requestExecutor: quietPeer(requests),
		scanner: new SecretScanner(),
	});
	return { ok: result.ok, error: result.error, opsOut: result.opsOut, requests };
}

/** What each gate answers, in an order where the reads come before the writes. */
async function observeGates({ db }: MemoryStore) {
	const ops = db.prepare("SELECT * FROM replication_ops ORDER BY op_id").all() as ReplicationOp[];
	const sent = outcome(() =>
		filterReplicationOpsForSyncWithStatus(db, ops, PEER, {
			localDeviceId: LOCAL,
			supportsReassignScope: true,
		})[0].map((op) => op.op_id),
	);
	const sentAtSerialization = outcome(() =>
		opsStillSendableToPeer(db, ops, PEER, LOCAL).map((op) => op.op_id),
	);
	const snapshotServed = outcome(() =>
		loadMemorySnapshotPageForPeer(db, {
			scopeId: SOURCE,
			peerDeviceId: PEER,
			localDeviceId: LOCAL,
			generation: BOUNDARY.generation,
			snapshotId: BOUNDARY.snapshot_id,
			baselineCursor: BOUNDARY.baseline_cursor,
		}).items.map((item) => item.entity_id),
	);
	const pass = await directPass(db);
	const applied = outcome(() => {
		const op = {
			...incomingCopy("incoming op"),
			op_id: "incoming-op",
			entity_type: "memory_item",
			scope_id: SOURCE,
			device_id: PEER,
			created_at: T,
		} as ReplicationOp;
		const result = applyReplicationOps(db, [op], LOCAL, undefined, {
			activityPeerDeviceId: PEER,
			inboundScopeValidation: { peerDeviceId: PEER, enabled: true },
		});
		return { applied: result.applied, rejected: result.rejected, errors: result.errors };
	});
	const snapshotApplied = outcome(() => {
		const result = applyBootstrapSnapshot(db, PEER, [incomingCopy("incoming snapshot")], {
			...BOUNDARY,
			reset_required: true,
			reason: "generation_mismatch",
			scope_id: SOURCE,
		});
		return { ok: result.ok, applied: result.applied, error: result.error };
	});
	db.prepare("UPDATE scope_memberships SET status = 'revoked' WHERE device_id = ?").run(LOCAL);
	const cleanedUp = outcome(
		() => reconcileStalePeerReceivedRows(db, { localDeviceId: LOCAL }).deleted,
	);
	return { sent, sentAtSerialization, snapshotServed, pass, applied, snapshotApplied, cleanedUp };
}

let ungated: Awaited<ReturnType<typeof observeGates>>;
beforeAll(async () => {
	ungated = await observeGates(await openStore(null));
	for (const cleanup of cleanups.splice(0)) cleanup();
	vi.restoreAllMocks();
});

it.each(RELEASED_SOURCE_STATES)(
	"leaves every gate as it is without the state, after startup: $name",
	async (state) => {
		const store = await openStore(state);

		releaseSpaceMovePauses(store.db);

		expect(pinnedLegacySourceTransports(store.db)).toEqual([]);
		expect(legacySourceTransportScopes(store.db)).toBeUndefined();
		expect(await observeGates(store)).toEqual(ungated);
	},
);

// Shows the probes reach the gates: before startup has released its pin, each one differs.
it("sees every gate act on a pinned interrupted move that startup has not released", async () => {
	const pinned = RELEASED_SOURCE_STATES.find(({ name }) => name === "an interrupted move, pinned");
	if (!pinned) throw new Error("missing released state");

	const observed = await observeGates(await openStore(pinned));

	for (const [gate, result] of Object.entries(observed))
		expect(result, gate).not.toEqual(ungated[gate as keyof typeof ungated]);
});

it("sees a pinned committed move with no Project name withhold copies before startup", async () => {
	const pinned = RELEASED_SOURCE_STATES.find(({ name }) => name === "a committed move, pinned");
	if (!pinned) throw new Error("missing released state");

	const observed = await observeGates(await openStore(pinned));

	expect(observed.sent).toEqual([]);
	expect(observed.sentAtSerialization).toEqual([]);
	expect(observed.snapshotServed).toEqual({ threw: "TransferPausedError" });
});
