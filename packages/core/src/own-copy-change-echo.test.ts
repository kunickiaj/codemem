/* The user's other device still holds the version of a memory from before Only me. Its snapshot
 * must neither share the memory again nor add a copy, however that device stored the author. */
import { afterEach, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { openSamePersonDevices } from "./memory-sharing-test-fixtures.js";
import { confirmOwnDevice } from "./own-device-grants.js";
import { readPairingInstanceId } from "./pairing-instance.js";
import { cacheScope, cacheTime } from "./scope-membership-cache-test-fixtures.js";
import type { MemoryStore } from "./store.js";
import { mergeBootstrapSnapshot } from "./sync-bootstrap.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import {
	applyReplicationOps,
	filterReplicationOpsForSync,
	getSyncResetState,
	loadMemorySnapshotPageForPeer,
	loadReplicationOpsSince,
} from "./sync-replication.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("./coordinator-settings.js", () => ({ coordinatorGap: () => null }));

// The two devices are set up while the check is still off.
const check = vi.hoisted(() => ({ on: false }));
vi.mock("./memory-author-switch.js", () => ({
	get MEMORY_AUTHOR_CHECK_ENABLED() {
		return check.on;
	},
}));
vi.mock("./project.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./project.js")>()),
	resolveGitRepositoryIdentity: () => null,
}));
vi.mock("./vectors.js", () => ({ storeVectors: vi.fn(async () => {}) }));

const SPACE = cacheScope().scope_id;
const FINGERPRINT = fingerprintPublicKey(CANONICAL_PUBLIC_KEY);

afterEach(() => {
	check.on = false;
	vi.unstubAllEnvs();
});

const pin = ({ db }: MemoryStore) =>
	db.prepare("UPDATE sync_peers SET pinned_fingerprint = ?").run(FINGERPRINT);

/** Makes a store run as this actor, and records the other device as that person's. */
function assign(store: MemoryStore, other: string, actorId: string, name: string): void {
	store.db.prepare("DELETE FROM identity_devices").run();
	store.db.prepare("DELETE FROM actors WHERE is_local = 1").run();
	store.db
		.prepare(`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
			VALUES (?, ?, 1, 'active', ?, ?)`)
		.run(actorId, name, cacheTime, cacheTime);
	store.db
		.prepare(`INSERT INTO identity_devices(device_id, identity_id, display_name, status, provenance,
			revision, migration_state, idempotency_key, created_at, updated_at) VALUES
			(?, ?, 'Other', 'active', 'user_confirmed_identity_setup', 'one', 'user_managed', 'one', ?, ?)`)
		.run(other, actorId, cacheTime, cacheTime);
}

function confirm(store: MemoryStore, deviceId: string, localActorId: string): void {
	const input = { deviceId, localActorId, shownFingerprint: FINGERPRINT };
	expect(confirmOwnDevice(store.db, input)).toBe(true);
}

const sender = ({ db }: MemoryStore, from: string) => ({
	deviceId: from,
	fingerprint: FINGERPRINT,
	pairingInstanceId: readPairingInstanceId(db, from),
});

/** Sends the author's memory to the second device again, as an authenticated pull does. */
function receiveAgain(to: MemoryStore, from: MemoryStore): void {
	to.db.exec(`DELETE FROM memory_items; DELETE FROM replication_ops;
		DELETE FROM replication_op_copies; DELETE FROM replication_cursors`);
	const localDeviceId = from.deviceId;
	const [stored] = loadReplicationOpsSince(from.db, null, 100, localDeviceId, SPACE);
	const [ops] = filterReplicationOpsForSync(from.db, stored, to.deviceId, { localDeviceId });
	const { pairingInstanceId } = sender(to, localDeviceId);
	const result = applyReplicationOps(to.db, ops, to.deviceId, to.scanner, {
		activityPeerDeviceId: localDeviceId,
		admittedFingerprint: FINGERPRINT,
		admittedPairing: pairingInstanceId,
		inboundScopeValidation: { peerDeviceId: localDeviceId },
	});
	expect(result).toMatchObject({ applied: 1, errors: [] });
}

/** The author merges the second device's snapshot, as on its first pull of the Space from it. */
function pullSnapshot(to: MemoryStore, from: MemoryStore) {
	const boundary = getSyncResetState(from.db, SPACE);
	const { items } = loadMemorySnapshotPageForPeer(from.db, {
		peerDeviceId: to.deviceId,
		localDeviceId: from.deviceId,
		scopeId: SPACE,
		generation: boundary.generation,
		snapshotId: boundary.snapshot_id,
		baselineCursor: boundary.baseline_cursor,
		projectMoveEvidence: true,
	});
	expect(items).toHaveLength(1);
	return mergeBootstrapSnapshot(
		to.db,
		from.deviceId,
		items,
		{ ...boundary, scope_id: SPACE, reset_required: true, reason: "initial_bootstrap" },
		undefined,
		{ authorCheck: { localDeviceId: to.deviceId, sender: sender(to, from.deviceId) } },
	);
}

/** How the second device is set up. `oneActor` is what an add-device invitation writes. */
const setups = [
	{ setup: "one actor ID, confirmed", oneActor: true, confirmed: true },
	{ setup: "one actor ID, not confirmed", oneActor: true, confirmed: false },
	{ setup: "own actor ID, only assigned", oneActor: false, confirmed: false },
	{ setup: "own actor ID, confirmed", oneActor: false, confirmed: true },
	{ setup: "one actor ID, confirmed, another name", oneActor: true, confirmed: true, name: "Sam" },
];

it.each(setups)(
	"keeps one Only me memory that can be shared again: $setup",
	async ({ oneActor, confirmed, name }) => {
		const { author, authoredId, second, close } = await openSamePersonDevices();
		check.on = true;
		pin(author);
		pin(second);
		const secondActor = oneActor ? author.actorId : second.actorId;
		assign(author, second.deviceId, author.actorId, author.actorDisplayName);
		assign(second, author.deviceId, secondActor, name ?? author.actorDisplayName);
		confirm(author, second.deviceId, author.actorId);
		if (confirmed) confirm(second, author.deviceId, secondActor);
		receiveAgain(second, author);
		const who = () =>
			second.db.prepare("SELECT actor_id, actor_display_name FROM memory_items").get();
		const known = confirmed
			? { actor_id: secondActor, actor_display_name: name ?? author.actorDisplayName }
			: { actor_id: null, actor_display_name: null };
		expect(who()).toEqual(known);
		author.updateMemoryVisibility(authoredId, "private");

		const result = pullSnapshot(author, second);

		const rows = () => author.db.prepare("SELECT id, visibility, active FROM memory_items").all();
		expect(result).toMatchObject({ ok: true, applied: 0 });
		expect(rows()).toEqual([{ id: authoredId, visibility: "private", active: 1 }]);
		author.updateMemoryVisibility(authoredId, "shared");
		expect(rows()).toEqual([{ id: authoredId, visibility: "shared", active: 1 }]);
		close();
	},
);
