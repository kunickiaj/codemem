import Database from "better-sqlite3";
import {
	CANONICAL_PUBLIC_KEY,
	publicKeyFromWire,
	wireBytes,
} from "./coordinator-ed25519-key-id-test-fixtures.js";
import { type Database as CoreDatabase, toJson } from "./db.js";
import { recordProjectScopeWithdrawal } from "./project-scope-withdrawal.js";
import { putRecipientPolicyDenyOverlay } from "./recipient-policy-reconciliation.js";
import {
	cacheTime,
	recordTestLocalIdentity,
	refreshTestScopeRows,
} from "./scope-membership-cache-test-fixtures.js";
import { prepareScopeServingStore } from "./scope-serving-proof-store.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import { initTestSchema } from "./test-utils.js";

/*
 * One store, one Space and two devices, put into the access states that the
 * delivery gates are compared across. Each state changes what this device has
 * cached about one device's access. The characterization tests then ask every
 * gate about the same state and pin the answers side by side.
 */

/** This device. */
export const GATE_LOCAL = "gate-local";
/** The paired device this device exchanges the Space with. */
export const GATE_PEER = "gate-peer";
export const GATE_SPACE = "gate-space";
export const GATE_AUTHORITY = { coordinatorId: "gate-coordinator", groupId: "gate-group" };
export const GATE_KEY = CANONICAL_PUBLIC_KEY;
export const GATE_PEER_FINGERPRINT = fingerprintPublicKey(GATE_KEY);
/** When the store's membership cache and proofs were last confirmed. */
export const GATE_CONFIRMED_AT = cacheTime;

const SERVING_GENERATION = "ddc460b1-6dd8-4489-ab5c-799c2319af62";

/** A valid key that no retained proof in the store names. */
export function unprovenKey(): string {
	const wire = wireBytes();
	wire[wire.length - 1] = (wire[wire.length - 1] ?? 0) ^ 1;
	return publicKeyFromWire(wire);
}

/** A time that many milliseconds after the store's last confirmation. */
export function afterConfirmation(ms: number): Date {
	return new Date(Date.parse(GATE_CONFIRMED_AT) + ms);
}

/** Records the Space with these devices as current members, before any proof is retained. */
export function insertGateSpace(
	db: CoreDatabase,
	deviceIds: readonly string[] = [GATE_LOCAL, GATE_PEER],
): void {
	db.prepare(
		`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, coordinator_id,
			group_id, membership_epoch, status, created_at, updated_at)
		 VALUES (?, 'Gate Space', 'team', 'coordinator', ?, ?, 3, 'active', ?, ?)`,
	).run(
		GATE_SPACE,
		GATE_AUTHORITY.coordinatorId,
		GATE_AUTHORITY.groupId,
		GATE_CONFIRMED_AT,
		GATE_CONFIRMED_AT,
	);
	for (const deviceId of deviceIds) {
		db.prepare(
			`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch,
				coordinator_id, group_id, updated_at)
			 VALUES (?, ?, 'member', 'active', 3, ?, ?, ?)`,
		).run(
			GATE_SPACE,
			deviceId,
			GATE_AUTHORITY.coordinatorId,
			GATE_AUTHORITY.groupId,
			GATE_CONFIRMED_AT,
		);
	}
}

/**
 * A store where this device and its paired peer are both current, proven members
 * of one coordinator Space, confirmed at `GATE_CONFIRMED_AT`. A `transitioned` store's
 * group moved to per-Project serving first, so its transfers also need an open window,
 * which the confirmation opens.
 */
export async function gateStore({ transitioned = false } = {}): Promise<CoreDatabase> {
	const db = new Database(":memory:");
	initTestSchema(db);
	recordTestLocalIdentity(db, GATE_LOCAL, GATE_KEY);
	db.prepare(
		`INSERT INTO sync_peers(peer_device_id, public_key, pinned_fingerprint, created_at)
		 VALUES (?, ?, ?, ?)`,
	).run(GATE_PEER, GATE_KEY, GATE_PEER_FINGERPRINT, GATE_CONFIRMED_AT);
	insertGateSpace(db);
	if (transitioned)
		prepareScopeServingStore(db, { ...GATE_AUTHORITY, generation: SERVING_GENERATION }, []);
	await refreshTestScopeRows(db);
	return db;
}

/** What one access state changes: the cached rows, and the key the device presents. */
export interface GateState {
	/** The key the device in question signs with. Defaults to the proven key. */
	key?: string;
	/** Changes this device's cached rows about `deviceId`. */
	arrange?(db: CoreDatabase, deviceId: string): void;
}

const setSpace = (db: CoreDatabase, column: "status" | "authority_type", value: string) =>
	db
		.prepare(`UPDATE replication_scopes SET ${column} = ? WHERE scope_id = ?`)
		.run(value, GATE_SPACE);

const setAuthority = (value: string) => (db: CoreDatabase) => setSpace(db, "authority_type", value);

/** Keeps the state names as a type while each state is checked as a `GateState`. */
const namedStates = <Name extends string>(states: Record<Name, GateState>) => states;

/**
 * The access states the gates are compared across, by what a person would call
 * them. Every state starts from `gateStore` and changes one thing.
 */
const GATE_STATES = namedStates({
	"a current, proven member": {},
	"a member whose proof is missing": {
		arrange: (db, deviceId) =>
			db
				.prepare(
					"DELETE FROM scope_membership_authorization_evidence WHERE scope_id = ? AND device_id = ?",
				)
				.run(GATE_SPACE, deviceId),
	},
	"a member whose cached membership changed since the proof": {
		arrange: (db, deviceId) =>
			db
				.prepare("UPDATE scope_memberships SET role = 'admin' WHERE scope_id = ? AND device_id = ?")
				.run(GATE_SPACE, deviceId),
	},
	"a member signing with a key the proof does not name": { key: unprovenKey() },
	"a member with no key": { key: "" },
	"a member whose last refresh failed": {
		arrange: (db) =>
			db
				.prepare("UPDATE scope_membership_cache_state SET last_error = 'coordinator_offline'")
				.run(),
	},
	"a device with no membership": {
		arrange: (db, deviceId) =>
			db
				.prepare("DELETE FROM scope_memberships WHERE scope_id = ? AND device_id = ?")
				.run(GATE_SPACE, deviceId),
	},
	"a revoked member": {
		arrange: (db, deviceId) =>
			db
				.prepare(
					"UPDATE scope_memberships SET status = 'revoked' WHERE scope_id = ? AND device_id = ?",
				)
				.run(GATE_SPACE, deviceId),
	},
	"a member at an older epoch than the Space": {
		arrange: (db, deviceId) =>
			db
				.prepare(
					"UPDATE scope_memberships SET membership_epoch = 2 WHERE scope_id = ? AND device_id = ?",
				)
				.run(GATE_SPACE, deviceId),
	},
	"a member of an archived Space": { arrange: (db) => setSpace(db, "status", "archived") },
	"a member of a Space this device has no record of": {
		arrange: (db) =>
			db.prepare("DELETE FROM replication_scopes WHERE scope_id = ?").run(GATE_SPACE),
	},
	"a member this device's sharing rules refuse": {
		arrange: (db, deviceId) =>
			putRecipientPolicyDenyOverlay(db, {
				scopeId: GATE_SPACE,
				deviceId,
				canonicalProjectIdentity: "project:gate",
				generation: 1,
				reasonCode: "recipient_removed",
				now: GATE_CONFIRMED_AT,
			}),
	},
	"a member of a Space no coordinator manages (manual)": { arrange: setAuthority("manual") },
	"a member of a Space no coordinator manages (invite)": { arrange: setAuthority("invite") },
	"a member of a Space kept on this device only": { arrange: setAuthority("local") },
	"a member of a Space with an authority this version does not know": {
		arrange: setAuthority("future"),
	},
	"a member of a Space this device left locally": {
		arrange: (db) =>
			recordProjectScopeWithdrawal(db, {
				scopeId: GATE_SPACE,
				canonicalProjectIdentity: "project:gate",
				groupId: GATE_AUTHORITY.groupId,
				now: GATE_CONFIRMED_AT,
			}),
	},
});

export type GateStateName = keyof typeof GATE_STATES;
export const GATE_STATE_NAMES = Object.keys(GATE_STATES) as GateStateName[];

/** A store in the named state for `deviceId`, and the key that device presents. */
export async function gateStoreIn(
	name: GateStateName,
	deviceId: string = GATE_PEER,
	options: { transitioned?: boolean } = {},
): Promise<{ db: CoreDatabase; key: string }> {
	const db = await gateStore(options);
	arrangeGateState(db, name, deviceId);
	return { db, key: GATE_STATES[name].key ?? GATE_KEY };
}

/** Changes a store's cached rows about `deviceId` into the named state. */
export function arrangeGateState(db: CoreDatabase, name: GateStateName, deviceId: string): void {
	GATE_STATES[name].arrange?.(db, deviceId);
}

/**
 * Records a device's key where sync passes read it: the pairing's pin for the peer, or
 * this device's own identity. An empty key leaves the row naming no key at all.
 */
export function storeGateKey(db: CoreDatabase, deviceId: string, key: string): void {
	const fingerprint = key ? fingerprintPublicKey(key) : "";
	db.prepare(
		"UPDATE sync_peers SET public_key = ?, pinned_fingerprint = ? WHERE peer_device_id = ?",
	).run(key, fingerprint, deviceId);
	db.prepare("UPDATE sync_device SET public_key = ?, fingerprint = ? WHERE device_id = ?").run(
		key,
		fingerprint,
		deviceId,
	);
}

export interface GateMemory {
	key?: string;
	/** The device that wrote it. This device, unless named. */
	deviceId?: string;
	project?: string | null;
	/** Its session's Project, the same one unless named. */
	sessionProject?: string | null;
	sessionMetadata?: Record<string, unknown>;
	deleted?: boolean;
}

/** Stores one shared memory in the Space, for the `garden` Project unless named. */
export function insertGateMemory(db: CoreDatabase, memory: GateMemory = {}): number {
	const { deviceId = GATE_LOCAL, project = "garden", sessionProject = project } = memory;
	const session = db
		.prepare(
			"INSERT INTO sessions(started_at, project, tool_version, metadata_json) VALUES (?, ?, 'test', ?)",
		)
		.run(GATE_CONFIRMED_AT, sessionProject, toJson(memory.sessionMetadata ?? {})).lastInsertRowid;
	const deletion = memory.deleted ? GATE_CONFIRMED_AT : null;
	return Number(
		db
			.prepare(
				`INSERT INTO memory_items(session_id, kind, title, body_text, project, scope_id, visibility,
					origin_device_id, import_key, active, deleted_at, rev, metadata_json, created_at, updated_at)
				 VALUES (?, 'discovery', 'Note', 'Body', ?, ?, 'shared', ?, ?, ?, ?, 1, '{}', ?, ?)`,
			)
			.run(
				session,
				project,
				GATE_SPACE,
				deviceId,
				memory.key ?? "gate-own",
				deletion ? 0 : 1,
				deletion,
				GATE_CONFIRMED_AT,
				GATE_CONFIRMED_AT,
			).lastInsertRowid,
	);
}
