import Database from "better-sqlite3";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { unprovenKey } from "./delivery-gate-test-fixtures.js";
import { writeReleasedSourceState } from "./legacy-source-released-state-fixtures.js";
import { readPairingInstanceId } from "./pairing-instance.js";
import { recordProjectBoundaryMigration } from "./project-boundary-migration-records.js";
import { type ReceivedEvidence, receivedEvidence } from "./received-memory-evidence.js";
import {
	recordTestLocalIdentity,
	refreshTestScopeRows,
} from "./scope-membership-cache-test-fixtures.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import { type ApplyReplicationOpsOptions, applyReplicationOps } from "./sync-replication.js";
import { ensureSyncTransferActivitySchema } from "./sync-transfer-activity.js";
import { initTestSchema, insertTestPeer, insertTestSession } from "./test-utils.js";
import type { ReplicationOp } from "./types.js";

export type Db = InstanceType<typeof Database>;

/** This device, and two paired devices of other people. All three are in every Space. */
export const SELF = "device-self";
export const MIA = "device-mia";
export const TOM = "device-tom";
export const SPACE = "space-old";
/** Where a committed Project move sends the memories of SPACE, once `recordPair` ran. */
export const BOUNDARY = "space-new";
export const SELF_KEY = unprovenKey();
/** Of the key that both other devices use. */
export const FINGERPRINT = fingerprintPublicKey(CANONICAL_PUBLIC_KEY);
export const START = "2026-12-01T00:00:00.000Z";

/** An ID that names the device that created the memory. */
export const idFrom = (device: string, digit = 1) =>
	`memory-source-v1:${Buffer.from(device).toString("base64url")}:${String(digit).repeat(8)}-1111-4111-8111-111111111111`;

/** `miaIsIn` names the Spaces that Mia is a member of, both unless given. */
export async function openCheckedStore({ miaIsIn = [SPACE, BOUNDARY] } = {}): Promise<Db> {
	const db = new Database(":memory:");
	initTestSchema(db);
	recordTestLocalIdentity(db, SELF, SELF_KEY);
	for (const peer of [MIA, TOM]) insertTestPeer(db, peer);
	for (const scopeId of [SPACE, BOUNDARY]) {
		db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, coordinator_id,
				group_id, membership_epoch, status, created_at, updated_at)
			VALUES (?, ?, 'team', 'coordinator', 'coordinator-1', 'group-1', 1, 'active', ?, ?)`).run(
			scopeId,
			scopeId,
			START,
			START,
		);
		for (const member of [SELF, TOM, ...(miaIsIn.includes(scopeId) ? [MIA] : [])])
			db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch,
				updated_at) VALUES (?, ?, 'member', 'active', 1, ?)`).run(scopeId, member, START);
	}
	await refreshTestScopeRows(db, { [SELF]: SELF_KEY });
	ensureSyncTransferActivitySchema(db);
	return db;
}

export function recordPair(db: Db): void {
	recordProjectBoundaryMigration(db, {
		sourceScopeId: SPACE,
		boundaryScopeId: BOUNDARY,
		state: "committed",
		generation: 1,
		additionalSourceScopeIds: [],
	});
}

/** SPACE has a history with no move, as a device needs before it reads it as a selected source. */
export function recordUnmovedSource(db: Db): void {
	writeReleasedSourceState(
		db,
		{ name: "a history with no move", generation: 0 },
		{
			sourceScopeId: SPACE,
			groupId: "group-1",
			coordinatorId: "coordinator-1",
			localDeviceId: SELF,
			peerDeviceId: MIA,
		},
	);
}

/** Stores a copy at revision 3. */
export function hold(db: Db, id: string, changes: Record<string, unknown> = {}): number {
	const row = {
		session_id: insertTestSession(db),
		kind: "discovery",
		title: "Held title",
		body_text: "Held body",
		created_at: START,
		updated_at: "2026-12-03T00:00:00.000Z",
		import_key: id,
		rev: 3,
		active: 1,
		visibility: "shared",
		scope_id: SPACE,
		origin_device_id: TOM,
		metadata_json: JSON.stringify({ clock_device_id: TOM, note: "held" }),
		...changes,
	};
	const names = Object.keys(row);
	return Number(
		db
			.prepare(`INSERT INTO memory_items(${names}) VALUES (${names.map((name) => `@${name}`)})`)
			.run(row).lastInsertRowid,
	);
}

let sequence = 0;

/** A change as `from` would send it. Revision 5 beats the held copy, revision 2 loses to it. */
export function change(
	from: string,
	id: string,
	{ payload, ...changes }: Partial<ReplicationOp> & { payload?: unknown } = {},
): ReplicationOp {
	const rev = changes.clock_rev ?? 5;
	const at = `2026-12-0${rev}T00:00:00.000Z`;
	return {
		op_id: `op-${++sequence}`,
		entity_type: "memory_item",
		entity_id: id,
		op_type: "upsert",
		payload_json: payload === undefined ? null : JSON.stringify(payload),
		clock_rev: rev,
		clock_updated_at: at,
		clock_device_id: from,
		device_id: from,
		created_at: at,
		scope_id: SPACE,
		...changes,
	};
}

export const text = (origin: string, changes: Record<string, unknown> = {}) => ({
	kind: "discovery",
	title: "New title",
	body_text: "New body",
	visibility: "shared",
	active: 1,
	scope_id: SPACE,
	origin_device_id: origin,
	...changes,
});

export function moveSide(
	from: string,
	id: string,
	side: "old" | "new",
	{ payload, ...changes }: Partial<ReplicationOp> & { payload?: object } = {},
): ReplicationOp {
	const scopeId = side === "old" ? SPACE : BOUNDARY;
	const move = { operation_id: "move-1", memory_id: id, old_scope_id: SPACE, side };
	const content = side === "new" ? text(TOM, { scope_id: BOUNDARY }) : {};
	return change(from, id, {
		op_type: "reassign_scope",
		scope_id: scopeId,
		payload: {
			...content,
			...move,
			new_scope_id: BOUNDARY,
			revision: changes.clock_rev ?? 5,
			...payload,
		},
		...changes,
	});
}

export const pairingOf = (db: Db, peer: string) => readPairingInstanceId(db, peer);

export function receive(
	db: Db,
	from: string,
	ops: ReplicationOp[],
	options: ApplyReplicationOpsOptions = {},
) {
	return applyReplicationOps(db, ops, SELF, undefined, {
		activityPeerDeviceId: from,
		inboundScopeValidation: { peerDeviceId: from, pinnedFingerprint: FINGERPRINT },
		admittedPairing: pairingOf(db, from),
		unappliedStream: SPACE,
		...options,
	});
}

/** What a refusal writes, and the bookkeeping of every receive. */
const NOT_COMPARED =
	/^(refused_memory_text|unapplied_|sync_transfer_observations|sync_transfer_scope_pulls|sqlite_|.*_fts)/;

/** Every row this device stores, so that a write nobody thought of shows up too. */
export function everything(db: Db): Record<string, unknown[]> {
	const tables = db
		.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'
			AND sql NOT LIKE 'CREATE VIRTUAL%' ORDER BY name`)
		.pluck()
		.all() as string[];
	return Object.fromEntries(
		tables
			.filter((name) => !NOT_COMPARED.test(name))
			.map((name) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]),
	);
}

/** Who vouched for the one live copy of a memory, as far as that still holds. */
export function evidenceFor(db: Db, id: string): ReceivedEvidence | null {
	const copies = db
		.prepare("SELECT id FROM memory_items WHERE import_key = ? AND active = 1")
		.pluck()
		.all(id) as number[];
	if (copies.length !== 1) throw new Error(`expected one live copy, found ${copies.length}`);
	return receivedEvidence(db, Number(copies[0]));
}

export const refusals = (db: Db) =>
	db
		.prepare(`SELECT peer_device_id AS peer, entity_id AS id, reason, refusals AS times
			FROM refused_memory_text WHERE entity_id <> '' ORDER BY entity_id, clock_rev`)
		.all() as Array<{ peer: string; id: string; reason: string; times: number }>;
