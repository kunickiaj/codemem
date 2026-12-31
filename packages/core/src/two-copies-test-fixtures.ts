/** A device that stores two copies of a memory, and what another device sends it about that memory. */
import Database from "better-sqlite3";
import { expect } from "vitest";
import { confirmedOwnSender } from "./memory-author-test-fixtures.js";
import { storePlacementId } from "./memory-placement.js";
import { refreshScopeMembershipCache } from "./scope-membership-cache.js";
import {
	cacheMember,
	cacheScope,
	cacheWireSnapshot,
	recordTestLocalIdentity,
} from "./scope-membership-cache-test-fixtures.js";
import { applyBootstrapSnapshot, mergeBootstrapSnapshot } from "./sync-bootstrap.js";
import { applyReplicationOps, getSyncResetState } from "./sync-replication.js";
import {
	initTestSchemaWithPeers,
	insertTestSession,
	pairedSender,
	pairedSnapshotSender,
} from "./test-utils.js";
import type { ReplicationOp } from "./types.js";

export type Db = InstanceType<typeof Database>;

export const LOCAL = "device-local";
/** Another device of this person, which wrote the memory, and a third one of theirs. */
export const AUTHOR = "device-author";
export const OWN = "device-own";
export const OTHER_PERSON = "device-other-person";
const SENDERS = [AUTHOR, OWN, OTHER_PERSON];
const GROUP = "group-a";
const COORDINATOR = "https://coordinator.example.test";
/** The Space that the change is for, and others. */
export const NAMED = "space-named";
export const ELSEWHERE = "space-elsewhere";
export const THIRD = "space-third";
export const UUID = "00000000-0000-4000-8000-000000000001";
export const KEY = `memory-source-v1:${Buffer.from(AUTHOR).toString("base64url")}:${UUID}`;

export const at = (rev: number) => `2026-11-28T12:0${rev}:00.000Z`;

/** A store of a device that shares the three Spaces with the three others. */
export async function openSharingStore(path = ":memory:"): Promise<Db> {
	const db = new Database(path);
	initTestSchemaWithPeers(db, SENDERS);
	recordTestLocalIdentity(db, LOCAL);
	for (const device of [AUTHOR, OWN]) confirmedOwnSender({ db, actorId: `local:${LOCAL}` }, device);
	const scopes = [NAMED, ELSEWHERE, THIRD].map((scope_id) =>
		cacheScope({
			scope_id,
			group_id: GROUP,
			coordinator_id: COORDINATOR,
			membership_epoch: 1,
			...(scope_id === NAMED ? {} : { kind: "managed_project" }),
		}),
	);
	const refreshed = await refreshScopeMembershipCache(db, {
		groupIds: [GROUP],
		coordinatorId: COORDINATOR,
		fetchers: {
			listScopes: async () => ({ version: 1, items: scopes }),
			getScopeSnapshot: async (_group, id) => {
				const scope = scopes.find(({ scope_id }) => scope_id === id);
				if (!scope) throw new Error("no scope");
				const wire = cacheWireSnapshot(
					scope,
					[LOCAL, ...SENDERS].map((device) => cacheMember(scope, device)),
				);
				for (const { enrollment } of wire.items)
					enrollment.identity_id =
						enrollment.device_id === OTHER_PERSON ? "other-person" : "this-person";
				return wire;
			},
		},
	});
	expect(refreshed.status).toBe("refreshed");
	return db;
}

export interface Copy {
	space?: string;
	title: string;
	rev?: number;
	private?: boolean;
	/** Edited on this device, which doesn't make it another person's. */
	editedHere?: boolean;
	placement?: string;
	/** The device that the copy names as its origin. */
	origin?: string;
}

/** Stores a copy, and gives its row ID. */
export function hold(db: Db, { space = NAMED, title, rev = 2, ...copy }: Copy, key = KEY): number {
	const { lastInsertRowid } = db
		.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
			import_key, rev, active, visibility, scope_id, origin_device_id, metadata_json)
			VALUES (?, 'discovery', ?, 'text', ?, ?, ?, ?, 1, ?, ?, ?, ?)`)
		.run(
			insertTestSession(db),
			title,
			at(1),
			at(rev),
			key,
			rev,
			copy.private ? "private" : "shared",
			space,
			copy.origin ?? AUTHOR,
			JSON.stringify({ clock_device_id: copy.editedHere ? LOCAL : AUTHOR }),
		);
	if (copy.placement) storePlacementId(db, Number(lastInsertRowid), copy.placement);
	return Number(lastInsertRowid);
}

/** What a snapshot says about the memory. A change says the same. */
export type Item = {
	entity_id: string;
	op_type: "upsert" | "delete";
	payload_json: string;
	clock_rev: number;
	clock_updated_at: string;
	clock_device_id: string;
};

export function sendChange(
	db: Db,
	sender: string,
	change: Partial<ReplicationOp> & Omit<Item, "payload_json">,
) {
	const op: ReplicationOp = {
		op_id: "change",
		entity_type: "memory_item",
		device_id: change.clock_device_id,
		created_at: change.clock_updated_at,
		scope_id: NAMED,
		payload_json: null,
		...change,
	};
	const result = applyReplicationOps(db, [op], LOCAL, undefined, pairedSender(db, sender));
	expect(result.errors).toEqual([]);
	return result;
}

const sendSnapshot =
	(apply: typeof mergeBootstrapSnapshot) =>
	(db: Db, sender: string, items: Item[]): void => {
		const reset = {
			...getSyncResetState(db, NAMED),
			scope_id: NAMED,
			reset_required: true,
			reason: "missing_baseline",
		};
		const sentBy = pairedSnapshotSender(db, LOCAL, sender);
		apply(db, sender, items, reset as never, undefined, sentBy);
	};
export const SNAPSHOTS = [
	["merged", sendSnapshot(mergeBootstrapSnapshot)],
	["replacing", sendSnapshot(applyBootstrapSnapshot)],
] as const;

/** The titles of the copies that are left, and why the change is listed if it is. */
export function left(db: Db): string {
	const titles = db
		.prepare("SELECT title FROM memory_items WHERE active = 1 ORDER BY title")
		.pluck()
		.all();
	const listed = db.prepare("SELECT reason FROM unapplied_changes").pluck().all();
	return [titles.join(" + ") || "nothing", ...listed].join(", ");
}
