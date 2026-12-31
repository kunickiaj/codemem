/*
 * A memory whose Project moved to its own Space can arrive in the old or the new one, as a change
 * or in a snapshot. Its creator's recorded deletion decides about it in the same way each time.
 */
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { storeTombstone } from "./memory-tombstones.js";
import { recordProjectBoundaryMigration } from "./project-boundary-migration-records.js";
import type { MoveClock } from "./project-move-arrival-plan.js";
import { retainPersonMoveDelete } from "./project-move-deletion-evidence.js";
import { refreshScopeMembershipCache } from "./scope-membership-cache.js";
import {
	cacheMember,
	cacheScope,
	cacheWireSnapshot,
	recordTestLocalIdentity,
} from "./scope-membership-cache-test-fixtures.js";
import { applyBootstrapSnapshot, mergeBootstrapSnapshot } from "./sync-bootstrap.js";
import {
	applyReplicationOps,
	DEFAULT_SYNC_SCOPE_ID,
	getSyncResetState,
	loadMemorySnapshotPageForPeer,
} from "./sync-replication.js";
import {
	initTestSchemaWithPeers,
	insertTestSession,
	pairedSender,
	pairedSnapshotSender,
} from "./test-utils.js";
import type { ReplicationOp } from "./types.js";

const LOCAL = "device-local";
const CREATOR = "device-creator";
const MEMBER = "device-member";
/** Two more devices of the creator's person, by the coordinator's enrollment. */
const LAPTOP = "device-laptop";
const PHONE = "device-phone";
/** Paired with this device, and in none of the Spaces. The sync routes refuse it both of them. */
const OUTSIDER = "device-outsider";
const GROUP = "group-a";
const COORDINATOR = "https://coordinator.example.test";
const SOURCE = "team:group-a:default";
const MOVED_TO = "managed-project:one";
const SECOND = "managed-project:two";
const UUID = "00000000-0000-4000-8000-000000000001";
/** The key names the device that created the memory. */
const KEY = `memory-source-v1:${Buffer.from(CREATOR).toString("base64url")}:${UUID}`;
/** A key from before keys named their creator. */
const OLD_KEY = "key:old";

let db: InstanceType<typeof Database>;

beforeEach(() => {
	db = new Database(":memory:");
	initTestSchemaWithPeers(db, [CREATOR, LAPTOP, PHONE, MEMBER, OUTSIDER]);
	recordTestLocalIdentity(db, LOCAL);
});
afterEach(() => db.close());

const at = (rev: number) => `2026-11-28T12:0${rev}:00.000Z`;
const clockOf = (rev: number, device = CREATOR): MoveClock => [rev, at(rev), device];

const PERSON_OF: Record<string, string> = {
	[CREATOR]: "person-creator",
	[LAPTOP]: "person-creator",
	[PHONE]: "person-creator",
	[MEMBER]: "person-member",
};

/** This device is in the Spaces, and an earlier release recorded that the Project moved. */
async function moveProject(boundaries = [MOVED_TO]): Promise<void> {
	const scopes = [SOURCE, ...boundaries].map((scope_id) =>
		cacheScope({
			scope_id,
			group_id: GROUP,
			coordinator_id: COORDINATOR,
			membership_epoch: 1,
			...(scope_id === SOURCE ? {} : { kind: "managed_project" }),
		}),
	);
	const refreshed = await refreshScopeMembershipCache(db, {
		groupIds: [GROUP],
		coordinatorId: COORDINATOR,
		fetchers: {
			listScopes: async () => ({ version: 1, items: scopes }),
			getScopeSnapshot: async (_group, id) => {
				const scope = scopes.find(({ scope_id }) => scope_id === id) ?? scopes[0];
				if (!scope) throw new Error("no scope");
				const snapshot = cacheWireSnapshot(
					scope,
					[LOCAL, CREATOR, LAPTOP, PHONE, MEMBER].map((device) => cacheMember(scope, device)),
				);
				for (const { enrollment } of snapshot.items)
					enrollment.identity_id = PERSON_OF[enrollment.device_id] ?? null;
				return snapshot;
			},
		},
	});
	expect(refreshed.status).toBe("refreshed");
	for (const boundaryScopeId of boundaries)
		recordProjectBoundaryMigration(db, {
			sourceScopeId: SOURCE,
			boundaryScopeId,
			state: "committed",
			generation: 1,
			additionalSourceScopeIds: [],
		});
}

/** The coordinator's record says that the move was undone. */
function undoMove(): void {
	recordProjectBoundaryMigration(db, {
		sourceScopeId: SOURCE,
		boundaryScopeId: MOVED_TO,
		state: "rolled_back",
		generation: 2,
		additionalSourceScopeIds: [],
	});
}

interface Version {
	key?: string;
	origin?: string;
	writer?: string;
	sender?: string;
}

/** The delete's record from a current release, which says that a person deleted the memory. */
function recordDeletion(
	scopeId: string,
	rev: number,
	{ key = KEY, writer = CREATOR }: Version = {},
) {
	const clock = clockOf(rev, writer);
	retainPersonMoveDelete(db, { key, scopeId, author: writer, clock, verified: writer === CREATOR });
}

/** A record from an earlier release. It can also come from a move, and nothing says which. */
function recordOldRemoval(
	scopeId: string,
	rev: number,
	{ key = KEY, writer = CREATOR }: Version = {},
) {
	storeTombstone(
		db,
		{
			import_key: key,
			scope_id: scopeId,
			author_device_id: writer,
			clock_rev: rev,
			clock_updated_at: at(rev),
			clock_device_id: writer,
			verified: true,
		},
		{ replaceClock: true },
	);
}

function holdCopy(scopeId: string, rev: number, { key = KEY, origin = CREATOR }: Version = {}) {
	db.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
		import_key, rev, active, visibility, scope_id, origin_device_id, metadata_json)
		VALUES (?, 'discovery', 'Title', ?, ?, ?, ?, ?, 1, 'shared', ?, ?, ?)`).run(
		insertTestSession(db),
		`Revision ${rev}`,
		at(rev),
		at(rev),
		key,
		rev,
		scopeId,
		origin,
		JSON.stringify({ clock_device_id: origin }),
	);
}

const rows = () => db.prepare("SELECT * FROM memory_items ORDER BY id").all();

/** The Space and revision of each copy that isn't deleted. */
const live = () =>
	db
		.prepare(`SELECT scope_id, rev FROM memory_items
			WHERE active = 1 AND deleted_at IS NULL ORDER BY scope_id, rev`)
		.raw()
		.all();

const payload = (rev: number, scopeId: string, origin: string) =>
	JSON.stringify({
		kind: "discovery",
		title: "Title",
		body_text: `Revision ${rev}`,
		visibility: "shared",
		scope_id: scopeId,
		origin_device_id: origin,
	});

function change(scopeId: string, rev: number, version: Version = {}): ReplicationOp {
	const { key = KEY, origin = CREATOR, writer = CREATOR } = version;
	return {
		op_id: `upsert-${rev}-${scopeId}`,
		entity_type: "memory_item",
		entity_id: key,
		op_type: "upsert",
		payload_json: payload(rev, scopeId, origin),
		clock_rev: rev,
		clock_updated_at: at(rev),
		clock_device_id: writer,
		device_id: writer,
		created_at: at(rev),
		scope_id: scopeId,
	};
}

type Arrives = (scopeId: string, rev: number, version?: Version) => void;

const bySnapshot =
	(apply: typeof applyBootstrapSnapshot, type: "upsert" | "delete" = "upsert"): Arrives =>
	(scopeId, rev, version = {}) => {
		const { key = KEY, origin = CREATOR, writer = CREATOR, sender = CREATOR } = version;
		const reset = getSyncResetState(db, scopeId);
		const result = apply(
			db,
			sender,
			[
				{
					entity_id: key,
					op_type: type,
					payload_json: payload(rev, scopeId, origin),
					clock_rev: rev,
					clock_updated_at: at(rev),
					clock_device_id: writer,
				},
			],
			{ ...reset, scope_id: scopeId, reset_required: true, reason: "missing_baseline" } as never,
			undefined,
			pairedSnapshotSender(db, LOCAL, sender),
		);
		expect(result.ok).toBe(true);
	};

const PATHS: [string, Arrives][] = [
	[
		"a change",
		(scopeId, rev, version = {}) => {
			const { sender = CREATOR } = version;
			applyReplicationOps(
				db,
				[change(scopeId, rev, version)],
				LOCAL,
				undefined,
				pairedSender(db, sender),
			);
		},
	],
	["a merged snapshot", bySnapshot(mergeBootstrapSnapshot)],
	["a replacing snapshot", bySnapshot(applyBootstrapSnapshot)],
];

/** A device's own deletion, as a change. */
function deletionArrives(scopeId: string, rev: number, writer = CREATOR): void {
	const version = change(scopeId, rev, { origin: writer, writer });
	const op: ReplicationOp = { ...version, op_type: "delete", op_id: `delete-${rev}` };
	const result = applyReplicationOps(db, [op], LOCAL, undefined, pairedSender(db, writer));
	expect(result.errors).toEqual([]);
}

/** What a snapshot of the Space would offer this device. */
const offered = (peerDeviceId: string, scopeId: string) => {
	const { generation, snapshot_id: snapshotId, baseline_cursor } = getSyncResetState(db, scopeId);
	return loadMemorySnapshotPageForPeer(db, {
		peerDeviceId,
		scopeId,
		generation,
		snapshotId,
		baselineCursor: baseline_cursor,
	}).items.map(({ entity_id }) => entity_id);
};

/** What each device would find in each Space, once a sync route let it ask. */
const offers = () =>
	[CREATOR, MEMBER, OUTSIDER].flatMap((peer) => [offered(peer, SOURCE), offered(peer, MOVED_TO)]);

/** The changes that this device would send. */
const changes = () =>
	db.prepare("SELECT * FROM replication_ops WHERE device_id = ? ORDER BY op_id").all(LOCAL);

/** The creator says that this device may no longer have its memory from the Space. */
function endAccess(scopeId: string): void {
	const op: ReplicationOp = {
		...change(scopeId, 9),
		op_id: `cleanup-${scopeId}`,
		op_type: "access_cleanup",
		payload_json: JSON.stringify({ cleanup_scope_id: scopeId, reason: "scope_revoked" }),
		scope_id: DEFAULT_SYNC_SCOPE_ID,
	};
	const result = applyReplicationOps(db, [op], LOCAL, undefined, pairedSender(db, CREATOR));
	expect(result.errors).toEqual([]);
}

describe.each(PATHS)("a memory whose Project moved, in %s", (_path, arrives) => {
	it("is stored when nobody deleted it", async () => {
		await moveProject();
		arrives(MOVED_TO, 3);
		expect(live()).toEqual([[MOVED_TO, 3]]);
	});
});

describe.each(PATHS)("a memory whose Project moved, in %s", (_path, arrives) => {
	describe.each([SOURCE, MOVED_TO])("after its creator deleted it in %s", (where) => {
		it("doesn't come back", async () => {
			await moveProject();
			recordDeletion(where, 4);
			arrives(MOVED_TO, 3);
			expect(live()).toEqual([]);
		});

		it("doesn't come back when the version names another origin", async () => {
			await moveProject();
			recordDeletion(where, 4);
			arrives(MOVED_TO, 3, { origin: MEMBER });
			expect(live()).toEqual([]);
		});

		it("is stored again when the creator wrote a newer version", async () => {
			await moveProject();
			recordDeletion(where, 4);
			arrives(MOVED_TO, 5, { origin: MEMBER });
			expect(live()).toEqual([[MOVED_TO, 5]]);
		});
	});
});

describe.each(PATHS)("a memory whose Project moved, in %s", (_path, arrives) => {
	describe("that another member sent a deletion for", () => {
		it("is stored", async () => {
			await moveProject();
			recordDeletion(SOURCE, 9, { writer: MEMBER });
			arrives(MOVED_TO, 3, { origin: MEMBER });
			expect(live()).toEqual([[MOVED_TO, 3]]);
		});

		it("replaces an older copy that names the member", async () => {
			await moveProject();
			holdCopy(SOURCE, 2, { origin: MEMBER });
			recordDeletion(SOURCE, 9, { writer: MEMBER });
			arrives(MOVED_TO, 3, { origin: MEMBER });
			expect(live()).toEqual([[MOVED_TO, 3]]);
		});

		it("leaves a newer copy as it is, for the same devices as before", async () => {
			await moveProject();
			holdCopy(SOURCE, 4, { origin: MEMBER });
			recordDeletion(SOURCE, 9, { writer: MEMBER });
			const before = { rows: rows(), changes: changes(), offers: offers() };
			expect(before.offers).toEqual([CREATOR, MEMBER, OUTSIDER].flatMap(() => [[KEY], []]));

			arrives(MOVED_TO, 3, { origin: MEMBER });

			expect({ rows: rows(), changes: changes(), offers: offers() }).toEqual(before);
		});

		it("still goes when this device's access ends", async () => {
			await moveProject();
			holdCopy(SOURCE, 4, { origin: MEMBER });
			recordDeletion(SOURCE, 9, { writer: MEMBER });
			arrives(MOVED_TO, 3, { origin: MEMBER });
			expect(live()).toEqual([[SOURCE, 4]]);

			endAccess(SOURCE);

			expect(rows()).toEqual([]);
		});
	});
});

describe.each(PATHS)("a memory whose Project moved, in %s", (_path, arrives) => {
	describe("with a stored copy that would move along", () => {
		it("moves it when nobody deleted it", async () => {
			await moveProject();
			holdCopy(SOURCE, 4);
			arrives(MOVED_TO, 3);
			expect(live()).toEqual([[MOVED_TO, 4]]);
		});

		it.each([
			["a deletion of that version", recordDeletion, 4],
			["an older record that may be a deletion", recordOldRemoval, 5],
		])("leaves it where it is when the new Space has %s", async (_what, record, rev) => {
			await moveProject();
			holdCopy(SOURCE, 4);
			record(MOVED_TO, rev);
			arrives(MOVED_TO, 3);
			expect(live()).toEqual([[SOURCE, 4]]);
		});

		it("leaves it where it is when its own Space has a deletion of that version", async () => {
			await moveProject();
			holdCopy(SOURCE, 4);
			recordDeletion(SOURCE, 4);
			arrives(MOVED_TO, 3);
			expect(live()).toEqual([[SOURCE, 4]]);
		});
	});
});

describe.each(PATHS)("a memory whose Project moved, in %s", (_path, arrives) => {
	describe("with a record that doesn't say whether it was a deletion or a move", () => {
		it.each([KEY, OLD_KEY])("is stopped by one in the Space it's written to (%s)", async (key) => {
			await moveProject();
			recordOldRemoval(MOVED_TO, 4, { key });
			arrives(MOVED_TO, 3, { key });
			expect(live()).toEqual([]);
		});

		it("isn't stopped by one in the Space it left", async () => {
			await moveProject();
			recordOldRemoval(SOURCE, 4);
			arrives(MOVED_TO, 3);
			expect(live()).toEqual([[MOVED_TO, 3]]);
		});

		it("is stopped by it on the way into the Space it left", async () => {
			await moveProject();
			recordOldRemoval(SOURCE, 4);
			arrives(SOURCE, 3);
			expect(live()).toEqual([]);
		});

		it("follows the Project there and back", async () => {
			await moveProject();
			// It left the first Space at revision 2 and arrives in the second.
			recordOldRemoval(SOURCE, 2);
			arrives(MOVED_TO, 2);
			expect(live()).toEqual([[MOVED_TO, 2]]);

			// The move was undone: it left the second Space at revision 3.
			undoMove();
			db.exec("DELETE FROM memory_items");
			recordOldRemoval(MOVED_TO, 3);
			arrives(SOURCE, 3);
			expect(live()).toEqual([[SOURCE, 3]]);

			db.exec("DELETE FROM memory_items");
			arrives(SOURCE, 1);
			arrives(MOVED_TO, 2);
			expect(live()).toEqual([]);
		});

		it("is stopped by it in the same way without a move", async () => {
			recordOldRemoval(MOVED_TO, 4);
			arrives(MOVED_TO, 3);
			expect(live()).toEqual([]);
		});
	});
});

describe.each(PATHS)("a memory whose Project moved, in %s", (_path, arrives) => {
	describe("when two Projects moved out of the Space", () => {
		it("is judged in its own Space when no copy shows which move it belongs to", async () => {
			await moveProject([MOVED_TO, SECOND]);
			recordDeletion(SECOND, 4);
			arrives(SOURCE, 3);
			expect(live()).toEqual([[SOURCE, 3]]);
		});

		it.each([CREATOR, MEMBER])(
			"uses the move that a stored copy shows (naming %s)",
			async (origin) => {
				await moveProject([MOVED_TO, SECOND]);
				holdCopy(SECOND, 2);
				recordDeletion(SECOND, 4);
				arrives(SOURCE, 3, { origin });
				expect(live()).toEqual([]);
			},
		);

		it.each([CREATOR, MEMBER])(
			"doesn't add a copy beside the stored one (naming %s)",
			async (origin) => {
				await moveProject([MOVED_TO, SECOND]);
				holdCopy(SECOND, 2);
				arrives(SOURCE, 3, { origin });
				expect(live()).toEqual([[SECOND, 3]]);
			},
		);

		it.each([CREATOR, MEMBER])("adds no copy when both moves fit (naming %s)", async (origin) => {
			await moveProject([MOVED_TO, SECOND]);
			holdCopy(MOVED_TO, 2);
			holdCopy(SECOND, 2);
			arrives(SOURCE, 3, { origin });
			expect(live()).toEqual([
				[MOVED_TO, 2],
				[SECOND, 2],
			]);
		});
	});
});

it.each([
	["a deletion of that version", recordDeletion, 4],
	["an older record that may be a deletion", recordOldRemoval, 5],
])("an older deletion doesn't move a stored copy past %s", async (_what, record, rev) => {
	await moveProject();
	holdCopy(SOURCE, 4);
	record(MOVED_TO, rev);
	deletionArrives(MOVED_TO, 3);
	expect(live()).toEqual([[SOURCE, 4]]);
});

it.each([
	["merged", mergeBootstrapSnapshot],
	["replacing", applyBootstrapSnapshot],
])("another member's deletion in a %s snapshot removes nothing", async (_what, apply) => {
	await moveProject();
	holdCopy(SOURCE, 2, { origin: MEMBER });
	recordDeletion(SOURCE, 5, { writer: MEMBER });
	bySnapshot(apply, "delete")(SOURCE, 3, { origin: MEMBER, writer: MEMBER });
	expect(live()).toEqual([[SOURCE, 2]]);
});

describe.each(PATHS)("a memory whose Project moved, in %s", (_path, arrives) => {
	describe("deleted on another device of the creator's person", () => {
		it.each([CREATOR, LAPTOP, PHONE])("goes when the stored copy names %s", async (origin) => {
			await moveProject();
			holdCopy(SOURCE, 2, { origin });
			recordDeletion(SOURCE, 4, { writer: LAPTOP });
			arrives(MOVED_TO, 3, { origin });
			expect(live()).toEqual([]);
		});

		it.each([SOURCE, MOVED_TO])("doesn't come back after a deletion in %s", async (where) => {
			await moveProject();
			recordDeletion(where, 4, { writer: LAPTOP });
			arrives(MOVED_TO, 3);
			expect(live()).toEqual([]);
		});

		it("is stored again when the creator wrote a newer version", async () => {
			await moveProject();
			recordDeletion(SOURCE, 4, { writer: LAPTOP });
			arrives(MOVED_TO, 5);
			expect(live()).toEqual([[MOVED_TO, 5]]);
		});

		it("doesn't come back past an older record in the Space it's written to", async () => {
			await moveProject();
			recordOldRemoval(MOVED_TO, 4, { writer: LAPTOP });
			arrives(MOVED_TO, 3);
			expect(live()).toEqual([]);
		});

		it("doesn't come back past the stored copy that they deleted", async () => {
			await moveProject();
			holdCopy(SOURCE, 2, { origin: LAPTOP });
			deletionArrives(SOURCE, 4, LAPTOP);
			arrives(MOVED_TO, 3);
			expect(live()).toEqual([]);
		});
	});

	it("doesn't come back past their deleted copy when only its change is left", async () => {
		await moveProject();
		holdCopy(SOURCE, 2, { origin: LAPTOP });
		deletionArrives(SOURCE, 4, LAPTOP);
		db.exec("DELETE FROM memory_tombstones");
		arrives(MOVED_TO, 3);
		expect(live()).toEqual([]);
	});

	it("is stored after another member deleted only the copy that names them", async () => {
		await moveProject();
		holdCopy(SOURCE, 2, { origin: MEMBER });
		deletionArrives(SOURCE, 4, MEMBER);
		expect(live()).toEqual([]);
		arrives(MOVED_TO, 3);
		expect(live()).toEqual([[MOVED_TO, 3]]);
	});

	describe("that arrives in one new Space while a copy is in another", () => {
		it("is stored beside it, and the copy stays as it is", async () => {
			await moveProject([MOVED_TO, SECOND]);
			holdCopy(SECOND, 2);
			const [before] = rows();
			const offer = [CREATOR, MEMBER, OUTSIDER].map((peer) => offered(peer, SECOND));
			arrives(MOVED_TO, 3);
			expect(live()).toEqual([
				[MOVED_TO, 3],
				[SECOND, 2],
			]);
			expect(rows()[0]).toEqual(before);
			expect([CREATOR, MEMBER, OUTSIDER].map((peer) => offered(peer, SECOND))).toEqual(offer);
		});

		it.each([3, 5])("isn't stored after its creator deleted revision %i", async (rev) => {
			await moveProject([MOVED_TO, SECOND]);
			holdCopy(SECOND, 2);
			const before = rows();
			recordDeletion(MOVED_TO, rev);
			arrives(MOVED_TO, 3, { origin: MEMBER });
			expect(rows()).toEqual(before);
		});
	});
});

it.each([
	["merged", mergeBootstrapSnapshot],
	["replacing", applyBootstrapSnapshot],
])("their other device's deletion in a %s snapshot removes its copy", async (_what, apply) => {
	await moveProject();
	holdCopy(SOURCE, 2, { origin: LAPTOP });
	recordDeletion(SOURCE, 5, { writer: LAPTOP });
	bySnapshot(apply, "delete")(SOURCE, 3, { origin: LAPTOP, writer: LAPTOP });
	expect(live()).toEqual([]);
});

it("a change without a text doesn't take another device's text into the new Space", async () => {
	await moveProject();
	holdCopy(SOURCE, 2, { origin: MEMBER });
	const op = change(MOVED_TO, 3);
	const { body_text: _omitted, ...partial } = JSON.parse(op.payload_json ?? "{}");
	const arrived = { ...op, payload_json: JSON.stringify(partial) };
	applyReplicationOps(db, [arrived], LOCAL, undefined, pairedSender(db, CREATOR));
	const texts = db.prepare("SELECT scope_id, body_text, origin_device_id FROM memory_items");
	expect(texts.raw().all()).toEqual([[MOVED_TO, "", CREATOR]]);
});

it("a move from a third Space leaves a copy that names another device, and is listed", async () => {
	await moveProject();
	holdCopy(SOURCE, 2, { origin: MEMBER });
	const before = rows();
	const op = change(MOVED_TO, 3);
	const move = {
		...JSON.parse(op.payload_json ?? "{}"),
		operation_id: "operation",
		memory_id: KEY,
		old_scope_id: SECOND,
		new_scope_id: MOVED_TO,
		side: "new",
		revision: 3,
	};
	const arrived = { ...op, op_type: "reassign_scope", payload_json: JSON.stringify(move) };
	applyReplicationOps(db, [arrived], LOCAL, undefined, pairedSender(db, CREATOR));
	expect(rows()).toEqual(before);
	const reasons = db.prepare("SELECT reason FROM unapplied_changes").pluck();
	expect(reasons.all()).toEqual(["unclear_move"]);
});
