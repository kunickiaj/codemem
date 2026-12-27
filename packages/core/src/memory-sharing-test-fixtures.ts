/* One person's two devices in one Space, and another member who has not synced yet. The second
 * device holds the first one's memory as it arrived over ordinary replication. */
import { vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { confirmOwnDevice } from "./own-device-grants.js";
import { refreshScopeMembershipCache } from "./scope-membership-cache.js";
import {
	cacheMember,
	cacheScope,
	cacheTime,
	cacheWireSnapshot,
	recordTestLocalIdentity,
} from "./scope-membership-cache-test-fixtures.js";
import { MemoryStore } from "./store.js";
import { applyBootstrapSnapshot, mergeBootstrapSnapshot } from "./sync-bootstrap.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import {
	applyReplicationOps,
	filterReplicationOpsForSync,
	getReplicationCursor,
	getSyncResetState,
	loadMemorySnapshotPageForPeer,
	loadReplicationOpsSince,
	recordReplicationOp,
} from "./sync-replication.js";
import { pairedSender, pairedSnapshotSender } from "./test-utils.js";
import type { SyncMemorySnapshotItem } from "./types.js";

const scope = cacheScope();
const AUTHOR = "device-author";
const SECOND = "device-second";
const NEWCOMER = "device-newcomer";
const MEMBERS = [AUTHOR, SECOND, NEWCOMER];
/** The author's personal Space, and the one peer with a grant for it. */
export const PERSONAL_SPACE = `personal:local:${AUTHOR}`;
const personalScope = cacheScope({ scope_id: PERSONAL_SPACE, kind: "personal" });
const GRANTEE = "device-grantee";
/** Another Space with the same members. */
export const OTHER_SPACE = "other-space";
const otherScope = cacheScope({ scope_id: OTHER_SPACE });

export const SHARED_TEXT = "Use oldtool.";
export const SHARING_REFUSAL =
	"Sharing didn't change. This device can't verify that it created this copy. If you still have the original, try sharing it on the device where you saved it.";

export const METHODS = ["updateMemoryVisibilityForUser", "updateMemoryVisibility"] as const;
/** Each named case, once for each method. */
export const perMethod = <Value>(cases: Record<string, Value>) =>
	Object.entries(cases).flatMap(([name, value]) =>
		METHODS.map((method) => ({ name, value, method })),
	);

export interface SamePersonDevices {
	author: MemoryStore;
	/** The memory's id in the author's store. */
	authoredId: number;
	second: MemoryStore;
	/** The received copy's id in the second device's store. */
	copyId: number;
	close(): void;
}

export async function openSamePersonDevices({
	oneActorId = false,
}: {
	/** As after an add-device invitation: both devices run as one actor, and the second confirmed the author. */
	oneActorId?: boolean;
} = {}): Promise<SamePersonDevices> {
	vi.stubEnv("CODEMEM_ACTOR_ID", oneActorId ? `local:${AUTHOR}` : "");
	const author = await openMember(AUTHOR);
	const second = await openMember(SECOND);
	vi.stubEnv("CODEMEM_DEVICE_ID", "");
	if (oneActorId) confirmAsOwnDevice(second, AUTHOR);
	else assignToSamePerson(second, AUTHOR);
	const session = author.startSession({ cwd: "/fixture", project: "fixture" });
	const authoredId = author.remember(session, "discovery", "Build", SHARED_TEXT, 0.8, [], {
		visibility: "shared",
	});
	const close = () => {
		author.close();
		second.close();
	};
	return { author, authoredId, second, copyId: receive(second, author), close };
}

async function openMember(deviceId: string): Promise<MemoryStore> {
	vi.stubEnv("CODEMEM_DEVICE_ID", deviceId);
	const store = new MemoryStore(":memory:", {
		runtimeSigningKey: { deviceId, publicKey: CANONICAL_PUBLIC_KEY },
	});
	recordTestLocalIdentity(store.db, deviceId);
	const addPeer = store.db.prepare(`INSERT INTO sync_peers
		(peer_device_id, public_key, pinned_fingerprint, claimed_local_actor, created_at)
		VALUES (?, ?, ?, 0, ?)`);
	for (const peer of [...MEMBERS, GRANTEE].filter((member) => member !== deviceId))
		addPeer.run(peer, CANONICAL_PUBLIC_KEY, fingerprintPublicKey(CANONICAL_PUBLIC_KEY), cacheTime);
	const result = await refreshScopeMembershipCache(store.db, {
		coordinatorId: "server-a",
		groupIds: ["group-a"],
		now: new Date(),
		fetchers: {
			listScopes: async () => ({ version: 1, items: [scope, otherScope, personalScope] }),
			getScopeSnapshot: async (_group, id) => {
				const space = [otherScope, personalScope].find(({ scope_id }) => scope_id === id) ?? scope;
				const members = id === PERSONAL_SPACE ? [AUTHOR, GRANTEE] : MEMBERS;
				return cacheWireSnapshot(
					space,
					members.map((member) => cacheMember(space, member)),
				);
			},
		},
	});
	if (result.status !== "refreshed") throw new Error(`Fixture refresh: ${JSON.stringify(result)}`);
	store.db
		.prepare(`INSERT INTO project_scope_mappings(workspace_identity, project_pattern, scope_id,
			priority, source, created_at, updated_at) VALUES ('/fixture', '/fixture', ?, 100, 'user', ?, ?)`)
		.run(scope.scope_id, cacheTime, cacheTime);
	return store;
}

/** Records the other device as this person's, as Identity setup does. */
function assignToSamePerson(store: MemoryStore, deviceId: string): void {
	store.db
		.prepare(`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
			VALUES (?, 'Local', 1, 'active', ?, ?)`)
		.run(store.actorId, cacheTime, cacheTime);
	store.db
		.prepare(`INSERT INTO identity_devices(device_id, identity_id, display_name, status, provenance,
			revision, migration_state, idempotency_key, created_at, updated_at) VALUES
			(?, ?, 'Other', 'active', 'user_confirmed_identity_setup', 'one', 'user_managed', 'one', ?, ?)`)
		.run(deviceId, store.actorId, cacheTime, cacheTime);
}

/** What a person does in Devices, so that this device takes what that one passes on as theirs. */
export function confirmAsOwnDevice(store: MemoryStore, deviceId: string): void {
	store.db
		.prepare(`INSERT OR IGNORE INTO actors(actor_id, display_name, is_local, status, created_at,
			updated_at) VALUES (?, ?, 1, 'active', ?, ?)`)
		.run(store.actorId, store.actorDisplayName, cacheTime, cacheTime);
	store.db
		.prepare(`INSERT OR IGNORE INTO identity_devices(device_id, identity_id, display_name, status,
			provenance, revision, migration_state, idempotency_key, created_at, updated_at) VALUES
			(?, ?, 'Other', 'active', 'user_confirmed_identity_setup', 'one', 'user_managed', ?, ?, ?)`)
		.run(deviceId, store.actorId, `own-${deviceId}`, cacheTime, cacheTime);
	const shownFingerprint = fingerprintPublicKey(CANONICAL_PUBLIC_KEY);
	const input = { deviceId, localActorId: store.actorId, shownFingerprint };
	if (!confirmOwnDevice(store.db, input)) throw new Error("Fixture confirmation failed");
}

/** The person has confirmed their second device where they created the memory. */
function confirmSecondOnAuthor(from: MemoryStore, to: MemoryStore): void {
	if (from.deviceId === SECOND && to.deviceId === AUTHOR) confirmAsOwnDevice(to, SECOND);
}

function receive(store: MemoryStore, from: MemoryStore): number {
	deliver(from, store);
	return store.db.prepare("SELECT id FROM memory_items").pluck().get() as number;
}

/** Sends the one op a store wrote in the shared Space to another, which must take it. */
export function deliver(from: MemoryStore, to: MemoryStore): void {
	const localDeviceId = from.deviceId;
	const [stored] = loadReplicationOpsSince(from.db, null, 100, localDeviceId, scope.scope_id);
	const [ops] = filterReplicationOpsForSync(from.db, stored, to.deviceId, { localDeviceId });
	confirmSecondOnAuthor(from, to);
	const result = applyReplicationOps(to.db, ops, to.deviceId, to.scanner, {
		...pairedSender(to.db, localDeviceId),
		inboundScopeValidation: { peerDeviceId: localDeviceId },
	});
	if (ops.length !== 1 || result.applied !== 1)
		throw new Error(`Fixture delivery: ${JSON.stringify(result)}`);
}

/** Sends the second device's copy back at revision 3, as rc.5 did after Only me and Share. */
export function returnCopy({ author, second, copyId }: SamePersonDevices): void {
	second.db
		.prepare(`UPDATE memory_items SET rev = 3, updated_at = ?,
			metadata_json = json_set(metadata_json, '$.clock_device_id', ?) WHERE id = ?`)
		.run(new Date().toISOString(), SECOND, copyId);
	recordReplicationOp(second.db, { memoryId: copyId, opType: "upsert", deviceId: SECOND });
	deliver(second, author);
}

/**
 * Replaces what the author's Space shares with the second device's snapshot, or an empty one. The
 * item is a later version than a private copy of the author, so it is stored beside that.
 */
export function replaceFromSecond(
	{ author, second }: SamePersonDevices,
	holds: "copy" | "nothing",
) {
	if (holds === "copy")
		return replaceSnapshot(second, author, (item) => ({ ...item, clock_rev: 3 }));
	const { boundary } = snapshotPage(second, AUTHOR, scope.scope_id);
	confirmSecondOnAuthor(second, author);
	const sender = pairedSnapshotSender(author.db, author.deviceId, SECOND);
	const reset = replacing(boundary);
	const result = applyBootstrapSnapshot(author.db, SECOND, [], reset, undefined, sender);
	if (!result.ok) throw new Error(`Fixture snapshot: ${JSON.stringify(result)}`);
	return result;
}

const replacing = (boundary: ReturnType<typeof getSyncResetState>) => ({
	...boundary,
	scope_id: scope.scope_id,
	reset_required: true as const,
	reason: "initial_bootstrap" as const,
});

/** The member who had not synced, once it received the author's memory over ordinary replication. */
export async function openHolder(
	author: MemoryStore,
): Promise<{ holder: MemoryStore; id: number }> {
	const holder = await openMember(NEWCOMER);
	vi.stubEnv("CODEMEM_DEVICE_ID", "");
	const id = receive(holder, author);
	// Tests count the receipts of what arrives after this.
	holder.db.exec("DELETE FROM sync_transfer_receipts");
	return { holder, id };
}

/** Merges one store's snapshot of the shared Space into another that already holds rows there. */
export function mergeSnapshot(
	from: MemoryStore,
	to: MemoryStore,
	change: (item: SyncMemorySnapshotItem) => SyncMemorySnapshotItem = (item) => item,
) {
	const { items, boundary } = snapshotPage(from, to.deviceId, scope.scope_id);
	if (items.length !== 1) throw new Error(`Fixture snapshot: ${JSON.stringify(items)}`);
	const baseline_cursor = "2026-01-02T00:00:00.000Z|baseline-op";
	confirmSecondOnAuthor(from, to);
	const result = mergeBootstrapSnapshot(
		to.db,
		from.deviceId,
		items.map(change),
		{
			...boundary,
			baseline_cursor,
			scope_id: scope.scope_id,
			reset_required: true,
			reason: "initial_bootstrap",
		},
		undefined,
		pairedSnapshotSender(to.db, to.deviceId, from.deviceId),
	);
	const [cursor] = getReplicationCursor(to.db, from.deviceId, scope.scope_id);
	if (!result.ok || cursor !== baseline_cursor)
		throw new Error(`Fixture merge: ${JSON.stringify({ result, cursor })}`);
	return result;
}

/** The same snapshot as the first that the other store reads of the shared Space. */
export function replaceSnapshot(
	from: MemoryStore,
	to: MemoryStore,
	change: (item: SyncMemorySnapshotItem) => SyncMemorySnapshotItem = (item) => item,
) {
	const { items, boundary } = snapshotPage(from, to.deviceId, scope.scope_id);
	const checked = items.map(change);
	confirmSecondOnAuthor(from, to);
	const sender = pairedSnapshotSender(to.db, to.deviceId, from.deviceId);
	const reset = replacing(boundary);
	const result = applyBootstrapSnapshot(to.db, from.deviceId, checked, reset, undefined, sender);
	if (!result.ok || items.length !== 1)
		throw new Error(`Fixture snapshot: ${JSON.stringify(result)}`);
	return result;
}

/** Every item this store would now send the member who has not synced, over ops and a snapshot. */
export const offeredToNewcomer = (store: MemoryStore) => offered(store, NEWCOMER, scope.scope_id);
/** The same for the peer with a grant for the author's personal Space. */
export const offeredToGrantee = (store: MemoryStore) => offered(store, GRANTEE, PERSONAL_SPACE);

function offered({ db, deviceId }: MemoryStore, peerDeviceId: string, scopeId: string): string[] {
	const [stored] = loadReplicationOpsSince(db, null, 100, deviceId, scopeId);
	const [ops] = filterReplicationOpsForSync(db, stored, peerDeviceId, { localDeviceId: deviceId });
	const { items } = snapshotPage({ db, deviceId }, peerDeviceId, scopeId);
	return [...ops, ...items].map(({ clock_rev, payload_json }) => `${clock_rev} ${payload_json}`);
}

function snapshotPage(
	{ db, deviceId }: Pick<MemoryStore, "db" | "deviceId">,
	peerDeviceId: string,
	scopeId: string,
) {
	const boundary = getSyncResetState(db, scopeId);
	const { items } = loadMemorySnapshotPageForPeer(db, {
		peerDeviceId,
		localDeviceId: deviceId,
		scopeId,
		generation: boundary.generation,
		snapshotId: boundary.snapshot_id,
		baselineCursor: boundary.baseline_cursor,
		projectMoveEvidence: true,
	});
	return { items, boundary };
}

/** The whole database and a count of every row written, which a rolled back write still raises. */
export function storedState({ db }: MemoryStore): { bytes: string; written: unknown } {
	return {
		bytes: db.serialize().toString("base64"),
		written: db.prepare("SELECT total_changes()").pluck().get(),
	};
}
