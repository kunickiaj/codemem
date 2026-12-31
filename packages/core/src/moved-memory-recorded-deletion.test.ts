/*
 * A memory whose Project moved to its own Space can arrive in the old or the new one, as a change
 * or in a snapshot. Its creator's recorded deletion decides about it in the same way each time.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordCopyRemovedHere } from "./memory-copy-provenance.js";
import { retainedMemoryTombstones, storeTombstone } from "./memory-tombstones.js";
import { recordProjectBoundaryMigration } from "./project-boundary-migration-records.js";
import type { MoveClock } from "./project-move-arrival-plan.js";
import {
	recordDeletionBeforeRemoval,
	retainPersonMoveDelete,
} from "./project-move-deletion-evidence.js";
import { recordOwnMemoryScopeMove } from "./project-scope-settings.js";
import { refreshScopeMembershipCache } from "./scope-membership-cache.js";
import {
	cacheMember,
	cacheScope,
	cacheWireSnapshot,
	recordTestLocalIdentity,
} from "./scope-membership-cache-test-fixtures.js";
import { MemoryStore } from "./store.js";
import { applyBootstrapSnapshot, mergeBootstrapSnapshot } from "./sync-bootstrap.js";
import {
	applyReplicationOps,
	DEFAULT_SYNC_SCOPE_ID,
	getSyncResetState,
	loadMemorySnapshotPageForPeer,
	recordScopeReassignment,
} from "./sync-replication.js";
import {
	initTestSchemaWithPeers,
	insertTestSession,
	pairedSender,
	pairedSnapshotSender,
} from "./test-utils.js";
import type { ReplicationOp } from "./types.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("./coordinator-settings.js", () => ({ coordinatorGap: () => null }));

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

const PERSON_OF: Record<string, string> = {
	[CREATOR]: "person-creator",
	[LAPTOP]: "person-creator",
	[PHONE]: "person-creator",
	[MEMBER]: "person-member",
};

/** This device is in the Spaces, and an earlier release recorded that the Project moved. */
async function moveProject(
	boundaries = [MOVED_TO],
	{ personKnownIn }: { personKnownIn?: string } = {},
): Promise<void> {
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
					enrollment.identity_id =
						!personKnownIn || personKnownIn === id
							? (PERSON_OF[enrollment.device_id] ?? null)
							: null;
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

/** The creator's own changes when its memory leaves a Space (first two) and comes back (last). */
function thereAndBack(release: string): [ReplicationOp, ReplicationOp, ReplicationOp] {
	const receiver = db;
	db = new Database(":memory:");
	try {
		initTestSchemaWithPeers(db, []);
		recordTestLocalIdentity(db, CREATOR);
		holdCopy(MOVED_TO, 2);
		const move = (oldScopeId: string, newScopeId: string, now: string) => {
			const row = db.prepare("SELECT * FROM memory_items").get() as {
				id: number;
				import_key: string;
				rev: number;
				metadata_json: string;
			};
			const places = { deviceId: CREATOR, oldScopeId, newScopeId };
			if (release === "a current release")
				recordOwnMemoryScopeMove(db, row, { ...places, now, reason: { key: "moved", value: {} } });
			else
				recordScopeReassignment(db, {
					...places,
					memoryId: row.id,
					operationId: now,
					createdAt: now,
				});
		};
		move(MOVED_TO, SOURCE, at(3));
		move(SOURCE, MOVED_TO, at(4));
		const sent = db
			.prepare("SELECT * FROM replication_ops WHERE op_type <> 'access_cleanup' ORDER BY rowid")
			.all() as ReplicationOp[];
		const [left, away, , back] = sent;
		if (!left || !away || !back) throw new Error("no moves");
		expect([left, away, back].map(({ scope_id }) => scope_id)).toEqual([
			MOVED_TO,
			SOURCE,
			MOVED_TO,
		]);
		return [left, away, back];
	} finally {
		db.close();
		db = receiver;
	}
}

interface Version {
	key?: string;
	origin?: string;
	writer?: string;
	sender?: string;
	/** What a snapshot says about a removed copy. */
	removed?: "deleted" | "inactive";
	updatedAt?: string;
	/** Replaces the usual text. */
	text?: "missing" | "" | null;
	withoutTitle?: boolean;
	/** The key of another memory that arrives after it in the same batch. */
	followedBy?: string;
}

/** The delete's record from a current release, which says that a person deleted the memory. */
function recordDeletion(
	scopeId: string,
	rev: number,
	{ key = KEY, writer = CREATOR, updatedAt = at(rev) }: Version = {},
) {
	const clock: MoveClock = [rev, updatedAt, writer];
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

const rows = () => db.prepare("SELECT * FROM memory_items ORDER BY id").all() as { id: number }[];

/** The Space and revision of each copy that isn't deleted. */
const live = () =>
	db
		.prepare(`SELECT scope_id, rev FROM memory_items
			WHERE active = 1 AND deleted_at IS NULL ORDER BY scope_id, rev`)
		.raw()
		.all();

const payload = (
	rev: number,
	scopeId: string,
	origin: string,
	{ removed, withoutTitle, text = `Revision ${rev}` }: Version = {},
) =>
	JSON.stringify({
		kind: "discovery",
		title: withoutTitle ? undefined : "Title",
		body_text: text === "missing" ? undefined : text,
		visibility: "shared",
		scope_id: scopeId,
		origin_device_id: origin,
		inactive_kind: removed,
	});

function change(scopeId: string, rev: number, version: Version = {}): ReplicationOp {
	const { key = KEY, origin = CREATOR, writer = CREATOR, updatedAt = at(rev) } = version;
	return {
		op_id: `upsert-${key}-${rev}-${scopeId}`,
		entity_type: "memory_item",
		entity_id: key,
		op_type: "upsert",
		payload_json: payload(rev, scopeId, origin, version),
		clock_rev: rev,
		clock_updated_at: updatedAt,
		clock_device_id: writer,
		device_id: writer,
		created_at: at(rev),
		scope_id: scopeId,
	};
}

const DELETED = { removed: "deleted" } as const;

type Arrives = (scopeId: string, rev: number, version?: Version) => void;

const batch = (version: Version): Version[] =>
	version.followedBy ? [version, { key: version.followedBy }] : [version];

const bySnapshot =
	(apply: typeof applyBootstrapSnapshot, type: "upsert" | "delete" = "upsert"): Arrives =>
	(scopeId, rev, version = {}) => {
		const { sender = CREATOR } = version;
		const reset = getSyncResetState(db, scopeId);
		const result = apply(
			db,
			sender,
			batch(version).map((each) => ({
				entity_id: each.key ?? KEY,
				op_type: type,
				payload_json: payload(rev, scopeId, each.origin ?? CREATOR, each),
				clock_rev: rev,
				clock_updated_at: each.updatedAt ?? at(rev),
				clock_device_id: each.writer ?? CREATOR,
			})),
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
			const ops = batch(version).map((each) => change(scopeId, rev, each));
			applyReplicationOps(db, ops, LOCAL, undefined, pairedSender(db, sender));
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
		describe.each([SOURCE, MOVED_TO])("in %s", (where) => {
			it.each([3, 4])("doesn't arrive naming the member after revision %i", async (rev) => {
				await moveProject();
				recordDeletion(where, rev, { writer: MEMBER });
				arrives(MOVED_TO, 3, { origin: MEMBER, writer: MEMBER });
				expect(rows()).toEqual([]);
			});

			it.each([
				[SOURCE, MEMBER],
				[MOVED_TO, MEMBER],
				[SOURCE, CREATOR],
			])("leaves the copy in %s that names %s as it is", async (held, origin) => {
				await moveProject();
				holdCopy(held, 2, { origin });
				recordDeletion(where, 4, { writer: MEMBER });
				const before = rows();
				arrives(MOVED_TO, 3, { origin: MEMBER });
				expect(rows()).toEqual(before);
			});

			it("arrives when the version is newer", async () => {
				await moveProject();
				holdCopy(SOURCE, 2, { origin: MEMBER });
				recordDeletion(where, 4, { writer: MEMBER });
				arrives(MOVED_TO, 5, { origin: MEMBER });
				expect(live()).toEqual([[MOVED_TO, 5]]);
			});

			it("arrives when the version names the creator", async () => {
				await moveProject();
				recordDeletion(where, 4, { writer: MEMBER });
				arrives(MOVED_TO, 3);
				expect(live()).toEqual([[MOVED_TO, 3]]);
			});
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

		it.each([
			{ also: "nothing else", key: KEY, stays: false },
			{ also: "the creator's recorded deletion", key: KEY, stays: true },
			{ also: "nothing else, for an older key", key: OLD_KEY, stays: false },
			{ also: "a recorded deletion, for an older key", key: OLD_KEY, stays: true },
		])("beside the record of a dropped row and $also, stays: $stays", async ({ key, stays }) => {
			await moveProject();
			holdCopy(MOVED_TO, 5, { key });
			db.prepare("UPDATE memory_items SET active = 0, deleted_at = ?").run(at(5));
			for (const { id } of rows()) recordDeletionBeforeRemoval(db, id);
			db.exec("DELETE FROM memory_items");
			expect(retainedMemoryTombstones(db, key, MOVED_TO)).toHaveLength(1);
			if (stays) recordDeletion(MOVED_TO, 4, { key });
			holdCopy(SOURCE, 4, { key });
			arrives(MOVED_TO, 3, { key });
			expect(live()).toEqual([[stays ? SOURCE : MOVED_TO, 4]]);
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

		it.each(["a current release", "an earlier release"])(
			"is stored when it comes back to the Space that has the record, by %s",
			async (release) => {
				const [left, away, back] = thereAndBack(release);
				await moveProject();
				recordOldRemoval(MOVED_TO, left.clock_rev);
				arrives(SOURCE, away.clock_rev, { updatedAt: away.clock_updated_at });
				expect(live()).toEqual([[SOURCE, away.clock_rev]]);

				arrives(MOVED_TO, back.clock_rev, { updatedAt: back.clock_updated_at });
				expect(live()).toEqual([[MOVED_TO, back.clock_rev]]);
			},
		);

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

		it.each([CREATOR, MEMBER, ""])(
			"adds no copy when both moves fit (naming '%s')",
			async (origin) => {
				await moveProject([MOVED_TO, SECOND]);
				holdCopy(MOVED_TO, 2);
				holdCopy(SECOND, 2);
				arrives(SOURCE, 3, { origin });
				expect(live()).toEqual([
					[MOVED_TO, 2],
					[SECOND, 2],
				]);
				const listed = db.prepare("SELECT reason FROM unapplied_changes").pluck();
				// Neither is in the text's Space, so picking one wouldn't settle it.
				expect(listed.all()).toEqual(["copies_not_settled"]);
			},
		);
	});
});

describe("a version without an origin when both moves fit", () => {
	const arrives = bySnapshot(applyBootstrapSnapshot);

	it("changes nothing in a merged snapshot, because several copies could be meant", async () => {
		await moveProject([MOVED_TO, SECOND]);
		const copies = [MOVED_TO, SECOND, SOURCE].map((scopeId) => [scopeId, 2]);
		for (const scopeId of [SOURCE, MOVED_TO, SECOND]) holdCopy(scopeId, 2);
		bySnapshot(mergeBootstrapSnapshot)(SOURCE, 3, { origin: "" });
		expect(live()).toEqual(copies);
		expect(db.prepare("SELECT reason FROM unapplied_changes").pluck().all()).toEqual([
			"two_copies",
		]);
	});

	it("still updates the copy in its own Space in a replacing snapshot", async () => {
		await moveProject([MOVED_TO, SECOND]);
		for (const scopeId of [SOURCE, MOVED_TO, SECOND]) holdCopy(scopeId, 2);
		arrives(SOURCE, 3, { origin: "" });
		expect(live()).toEqual([
			[MOVED_TO, 2],
			[SECOND, 2],
			[SOURCE, 3],
		]);
	});

	it.each([
		["merged", mergeBootstrapSnapshot],
		["replacing", applyBootstrapSnapshot],
	])("is no longer listed once a %s snapshot brings the next version", async (_what, apply) => {
		const arrives = bySnapshot(apply);
		await moveProject([MOVED_TO, SECOND]);
		for (const scopeId of [MOVED_TO, SECOND]) holdCopy(scopeId, 2);
		arrives(SOURCE, 3);
		const listed = db.prepare("SELECT reason, stream FROM unapplied_changes").raw();
		expect(listed.all()).toEqual([["copies_not_settled", SOURCE]]);

		db.exec("DELETE FROM memory_items");
		arrives(SOURCE, 4);
		expect(live()).toEqual([[SOURCE, 4]]);
		expect(listed.all()).toEqual([]);
	});

	it("is stored by a replacing snapshot when nothing proves the creator", async () => {
		const key = "memory-without-a-creator";
		await moveProject([MOVED_TO, SECOND]);
		for (const scopeId of [MOVED_TO, SECOND]) holdCopy(scopeId, 2, { key });
		arrives(SOURCE, 3, { key, origin: "" });
		expect(live()).toHaveLength(3);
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

describe.each(PATHS)(
	"a deletion that is older than the member's copy, then in %s",
	(_path, arrives) => {
		const deletions = [
			[CREATOR, SOURCE],
			[CREATOR, MOVED_TO],
			[MEMBER, SOURCE],
			[MEMBER, MOVED_TO],
		] as const;

		it.each(deletions)(
			"keeps the version that %s deleted in %s from coming back",
			async (writer, scopeId) => {
				await moveProject();
				holdCopy(SOURCE, 4, { origin: MEMBER });
				const before = rows();
				deletionArrives(scopeId, 3, writer);
				expect(rows()).toEqual(before);

				arrives(MOVED_TO, 3, { origin: MEMBER });
				expect(live()).toEqual([[SOURCE, 4]]);
			},
		);

		it("keeps the creator's version from coming back", async () => {
			await moveProject();
			holdCopy(SOURCE, 4, { origin: MEMBER });
			deletionArrives(SOURCE, 3);
			arrives(MOVED_TO, 3);
			expect(live()).toEqual([[SOURCE, 4]]);

			arrives(MOVED_TO, 5);
			expect(live()).toEqual([
				[MOVED_TO, 5],
				[SOURCE, 4],
			]);
		});

		it.each([SOURCE, MOVED_TO])(
			"stores the creator's version after only the member deleted theirs in %s",
			async (where) => {
				await moveProject();
				holdCopy(SOURCE, 4, { origin: MEMBER });
				deletionArrives(where, 3, MEMBER);
				arrives(MOVED_TO, 3);
				expect(live()).toEqual([
					[MOVED_TO, 3],
					[SOURCE, 4],
				]);
			},
		);
	},
);

it("records the creator's older deletion as proven when their own copy stays", async () => {
	await moveProject();
	holdCopy(SOURCE, 4);
	deletionArrives(SOURCE, 3);
	expect(live()).toEqual([[SOURCE, 4]]);
	expect(db.prepare("SELECT verified FROM memory_tombstones").pluck().all()).toEqual([1]);
});

describe("a removal without a text", () => {
	const withoutText = (op: ReplicationOp): ReplicationOp => {
		const cut = { ...JSON.parse(op.payload_json ?? "{}"), title: undefined, body_text: undefined };
		return { ...op, payload_json: JSON.stringify(cut) };
	};
	const changeArrives = (op: ReplicationOp) => {
		const sender = pairedSender(db, CREATOR);
		const result = applyReplicationOps(db, [op], LOCAL, undefined, sender);
		expect(result.errors).toEqual([]);
	};
	const nothingListed = () =>
		expect(db.prepare("SELECT reason FROM unapplied_changes").all()).toEqual([]);

	it.each([
		["without", withoutText],
		["with", (op: ReplicationOp) => op],
	])(
		"takes the copy to the new Space as the old side of a move, %s a text",
		async (_what, sent) => {
			await moveProject();
			holdCopy(SOURCE, 2);
			const op = change(SOURCE, 3);
			const move = {
				...JSON.parse(op.payload_json ?? "{}"),
				side: "old",
				memory_id: KEY,
				revision: 3,
				operation_id: "one",
				old_scope_id: SOURCE,
				new_scope_id: MOVED_TO,
			};
			changeArrives(sent({ ...op, op_type: "reassign_scope", payload_json: JSON.stringify(move) }));
			expect(live()).toEqual([[MOVED_TO, 2]]);
			nothingListed();
			PATHS[0]?.[1](MOVED_TO, 3);
			expect(live()).toEqual([[MOVED_TO, 3]]);
		},
	);

	it.each([SOURCE, MOVED_TO])(
		"removes the copy as a deletion in %s, in a change",
		async (scopeId) => {
			await moveProject();
			holdCopy(scopeId, 2);
			changeArrives(withoutText({ ...change(scopeId, 3), op_type: "delete" }));
			expect(live()).toEqual([]);
			nothingListed();
		},
	);

	it.each([
		["merged", mergeBootstrapSnapshot, SOURCE],
		["merged", mergeBootstrapSnapshot, MOVED_TO],
		["replacing", applyBootstrapSnapshot, SOURCE],
		["replacing", applyBootstrapSnapshot, MOVED_TO],
	])("removes the copy as a deletion, in a %s snapshot", async (_what, apply, scopeId) => {
		await moveProject();
		holdCopy(scopeId, 2);
		bySnapshot(apply, "delete")(scopeId, 3, { text: "missing", removed: "deleted" });
		expect(live()).toEqual([]);
		nothingListed();
	});

	it.each([
		["merged", mergeBootstrapSnapshot],
		["replacing", applyBootstrapSnapshot],
	])(
		"removes the copy in the old Space for a deletion in the new one, in a %s snapshot",
		async (_what, apply) => {
			await moveProject();
			holdCopy(SOURCE, 2);
			bySnapshot(apply, "delete")(MOVED_TO, 3, { text: "missing", removed: "deleted" });
			expect(live()).toEqual([]);
			nothingListed();
		},
	);
});

describe.each(PATHS)("a version without a text, in %s", (path, arrives) => {
	const listed = () => db.prepare("SELECT reason FROM unapplied_changes").pluck().all();
	const textsIn = (scopeId: string) =>
		db.prepare("SELECT body_text FROM memory_items WHERE scope_id = ?").pluck().all(scopeId);

	it.each([
		[MEMBER, 2, 3, MEMBER],
		[MEMBER, 2, 2, MEMBER],
		[MEMBER, 2, 3, CREATOR],
		[MEMBER, 2, 2, CREATOR],
		[CREATOR, 2, 3, MEMBER],
		[CREATOR, 2, 3, CREATOR],
		[CREATOR, 2, 2, CREATOR],
		[CREATOR, 4, 3, CREATOR],
		[CREATOR, 4, 3, MEMBER],
		["", 2, 3, ""],
	])(
		"leaves the copy in the old Space that names '%s' at revision %i (revision %i, naming '%s')",
		async (held, heldRev, rev, origin) => {
			await moveProject();
			holdCopy(SOURCE, heldRev, { origin: held });
			const before = rows();
			arrives(MOVED_TO, rev, { origin, text: "missing" });
			expect(rows()).toEqual(before);
			expect(listed()).toEqual(["without_text"]);

			arrives(MOVED_TO, 5, { origin });
			expect(textsIn(MOVED_TO)).toEqual(["Revision 5"]);
		},
	);

	it.each<[string, Version]>([
		["no text", { text: "missing" }],
		["a null as its text", { text: null }],
		["no text and no origin", { text: "missing", origin: "" }],
		["no title", { withoutTitle: true }],
	])("adds no memory (%s)", async (_what, version) => {
		await moveProject();
		arrives(MOVED_TO, 3, version);
		expect(rows()).toEqual([]);
		expect(listed()).toEqual(["without_text"]);

		arrives(MOVED_TO, 4);
		expect(live()).toEqual([[MOVED_TO, 4]]);
	});

	it("brings an empty text, and none from the copy in the old Space", async () => {
		await moveProject();
		holdCopy(SOURCE, 2, { origin: MEMBER });
		arrives(MOVED_TO, 3, { origin: MEMBER, text: "" });
		expect(live()).toEqual([[MOVED_TO, 3]]);
		expect(textsIn(MOVED_TO)).toEqual([""]);
	});

	it.each<[string, string, Version]>([
		["no text", CREATOR, { text: "missing" }],
		["a null as its text", CREATOR, { text: null }],
		["no title", CREATOR, { withoutTitle: true }],
		["no text, naming a member", MEMBER, { text: "missing", origin: MEMBER }],
		["no text, naming the creator, for a member's copy", MEMBER, { text: "missing" }],
	])(
		"leaves the copy in the new Space when it arrives in the old one (%s)",
		async (_what, held, version) => {
			await moveProject();
			holdCopy(MOVED_TO, 2, { origin: held });
			const before = rows();
			arrives(SOURCE, 3, version);
			expect(rows()).toEqual(before);
			expect(textsIn(MOVED_TO)).toEqual(["Revision 2"]);
			expect(listed()).toEqual(["without_text"]);

			arrives(SOURCE, 4);
			expect(live()).toEqual([[MOVED_TO, 4]]);
			expect(textsIn(MOVED_TO)).toEqual(["Revision 4"]);
		},
	);

	it("leaves a copy in the same Space as it is", async () => {
		await moveProject();
		holdCopy(MOVED_TO, 2);
		arrives(MOVED_TO, 3, { text: "missing" });
		expect(live()).toEqual([[MOVED_TO, 2]]);
		expect(textsIn(MOVED_TO)).toEqual(["Revision 2"]);
		expect(listed()).toEqual(["without_text"]);
	});

	it.each([MOVED_TO, SOURCE])(
		"updates the copy in %s, and adds none, once a text comes",
		async (held) => {
			await moveProject();
			holdCopy(held, 2);
			const [copy] = rows();
			arrives(MOVED_TO, 3);
			expect(live()).toEqual([[MOVED_TO, 3]]);
			expect(rows()).toMatchObject([{ id: copy?.id }]);
		},
	);

	it("leaves a copy in another Space as it is when no Project moved", () => {
		holdCopy(SOURCE, 2);
		arrives(MOVED_TO, 3, { text: "missing" });
		expect(textsIn(SOURCE)).toEqual(["Revision 2"]);
		// A snapshot still adds a copy beside one in another Space.
		expect(textsIn(MOVED_TO)).toEqual(path === "a change" ? [] : [""]);
		expect(listed()).toEqual(path === "a change" ? ["without_text"] : []);
	});

	it("doesn't hold up the next memory", async () => {
		await moveProject();
		holdCopy(SOURCE, 2, { origin: MEMBER });
		arrives(MOVED_TO, 3, { text: "missing", followedBy: "another-memory" });
		expect(live()).toEqual([
			[MOVED_TO, 3],
			[SOURCE, 2],
		]);
		expect(textsIn(MOVED_TO)).toEqual(["Revision 3"]);
		expect(listed()).toEqual(["without_text"]);
	});
});

describe.each(PATHS)("a memory whose Project moved, in %s", (_path, arrives) => {
	it.each([MEMBER, LOCAL])("leaves a copy in the other Space that names %s", async (origin) => {
		await moveProject();
		holdCopy(SOURCE, 2, { origin });
		const [before] = rows();
		arrives(MOVED_TO, 3);
		expect(rows()[0]).toEqual(before);
		expect(live()).toEqual([
			[MOVED_TO, 3],
			[SOURCE, 2],
		]);

		// No more copies appear after that.
		arrives(MOVED_TO, 4);
		expect(rows()[0]).toEqual(before);
		expect(live()).toEqual([
			[MOVED_TO, 4],
			[SOURCE, 2],
		]);
	});

	it("is stored beside a newer copy in the old Space that names another device", async () => {
		await moveProject();
		holdCopy(SOURCE, 4, { origin: MEMBER });
		const [before] = rows();
		arrives(MOVED_TO, 3);
		expect(rows()[0]).toEqual(before);
		expect(live()).toEqual([
			[MOVED_TO, 3],
			[SOURCE, 4],
		]);
	});

	it.each([
		["", at(5)],
		[" and a cleanup went over", null],
	])("doesn't come back beside a copy that the user removed here%s", async (_what, deletedAt) => {
		await moveProject();
		holdCopy(SOURCE, 4, { origin: MEMBER });
		const id = db.prepare("SELECT id FROM memory_items").pluck().get() as number;
		db.transaction(() => {
			db.prepare("UPDATE memory_items SET active = 0, rev = 5, updated_at = ?, deleted_at = ?").run(
				at(5),
				deletedAt,
			);
			recordCopyRemovedHere(db, id);
		})();
		const before = rows();
		arrives(MOVED_TO, 3);
		expect(rows()).toEqual(before);
	});
});

describe.each(PATHS)("a memory whose Project moved, in %s", (_path, arrives) => {
	describe("beside a copy in the old Space that names the same member", () => {
		it.each([3, 4])("is stored at revision %i, and the copy with revision 4 stays", async (rev) => {
			await moveProject();
			holdCopy(SOURCE, 4, { origin: MEMBER });
			const before = { rows: rows(), offers: offers() };
			arrives(MOVED_TO, rev, { origin: MEMBER });
			expect(rows()[0]).toEqual(before.rows[0]);
			const texts = db.prepare("SELECT scope_id, rev, body_text FROM memory_items ORDER BY id");
			expect(texts.raw().all()).toEqual([
				[SOURCE, 4, "Revision 4"],
				[MOVED_TO, rev, `Revision ${rev}`],
			]);
			expect(offers().filter((_, i) => i % 2 === 0)).toEqual(
				before.offers.filter((_, i) => i % 2 === 0),
			);

			// Later versions change the new copy only, and add none.
			arrives(MOVED_TO, 5, { origin: MEMBER });
			expect(rows()[0]).toEqual(before.rows[0]);
			expect(live()).toEqual([
				[MOVED_TO, 5],
				[SOURCE, 4],
			]);
		});

		it.each([
			[CREATOR, 3],
			[CREATOR, 4],
			[LAPTOP, 5],
			[MEMBER, 3],
			[MEMBER, 5],
		])("isn't stored after %s deleted revision %i", async (writer, rev) => {
			for (const where of [SOURCE, MOVED_TO]) {
				db.exec("DELETE FROM memory_items; DELETE FROM memory_tombstones");
				await moveProject();
				holdCopy(SOURCE, 4, { origin: MEMBER });
				recordDeletion(where, rev, { writer });
				arrives(MOVED_TO, 3, { origin: MEMBER });
				expect(live()).not.toContainEqual([MOVED_TO, 3]);
			}
		});

		it.each([3, 4, 5])("is still there at revision %i once the old Space is lost", async (rev) => {
			await moveProject();
			holdCopy(SOURCE, 4, { origin: MEMBER });
			arrives(MOVED_TO, rev, { origin: MEMBER });
			endAccess(SOURCE);
			expect(live()).toEqual([[MOVED_TO, rev]]);
		});

		it.each([SOURCE, MOVED_TO])("goes with it when the creator deletes it in %s", async (where) => {
			await moveProject();
			holdCopy(SOURCE, 4, { origin: MEMBER });
			arrives(MOVED_TO, 3, { origin: MEMBER });
			deletionArrives(where, 6);
			expect(live()).toEqual([]);

			for (const [, again] of PATHS) again(MOVED_TO, 5, { origin: MEMBER });
			expect(live()).toEqual([]);
		});
	});
});

describe.each(PATHS)("a memory whose Project moved, in %s", (_path, arrives) => {
	it("doesn't count a device whose person only a third Space knows", async () => {
		await moveProject([MOVED_TO, SECOND], { personKnownIn: SECOND });
		holdCopy(MOVED_TO, 2);
		recordDeletion(SOURCE, 4, { writer: LAPTOP });
		arrives(SOURCE, 3);
		expect(live()).toEqual([[MOVED_TO, 3]]);
	});

	it("counts it when a Space of the move knows the person", async () => {
		await moveProject([MOVED_TO, SECOND], { personKnownIn: MOVED_TO });
		holdCopy(MOVED_TO, 2);
		recordDeletion(SOURCE, 4, { writer: LAPTOP });
		arrives(SOURCE, 3);
		expect(live()).toEqual([]);
	});

	it("arrives after a deletion that names no writer", async () => {
		await moveProject();
		holdCopy(SOURCE, 2);
		const cleared = JSON.stringify({
			clock_device_id: "",
			project_move_delete_clock: [2, at(2), ""],
		});
		db.prepare("UPDATE memory_items SET active = 0, deleted_at = ?, metadata_json = ?").run(
			at(2),
			cleared,
		);
		arrives(MOVED_TO, 3);
		expect(live()).toEqual([[MOVED_TO, 3]]);
	});
});

describe.each(PATHS)("a memory whose Project moved, in %s", (_path, arrives) => {
	it("isn't written into a Space where the device it names deleted it", async () => {
		await moveProject([MOVED_TO, SECOND]);
		holdCopy(SECOND, 2);
		recordDeletion(SECOND, 4, { writer: MEMBER });
		const before = rows();
		arrives(SOURCE, 3, { origin: MEMBER });
		expect(rows()).toEqual(before);
	});

	it.each([
		[SOURCE, MOVED_TO, SOURCE],
		[MOVED_TO, SECOND, SOURCE],
		[MOVED_TO, SECOND, SECOND],
	])(
		"their deletion removes their copy beside the creator's (%s, %s)",
		async (own, theirs, where) => {
			await moveProject([MOVED_TO, SECOND]);
			holdCopy(own, 2);
			holdCopy(theirs, 2, { origin: LAPTOP });
			recordDeletion(where, 4, { writer: LAPTOP });
			arrives(SOURCE, 3, { origin: LAPTOP });
			const left = db.prepare("SELECT origin_device_id FROM memory_items WHERE active = 1").pluck();
			expect(left.all()).not.toContain(LAPTOP);
		},
	);
});

it.each([
	["merged", mergeBootstrapSnapshot],
	["replacing", applyBootstrapSnapshot],
])("a removal in a %s snapshot goes by the Space of the copy it names", async (_what, apply) => {
	await moveProject([MOVED_TO, SECOND]);
	holdCopy(MOVED_TO, 2);
	holdCopy(SECOND, 2, { origin: LAPTOP });
	recordDeletion(SECOND, 4, { writer: LAPTOP });
	bySnapshot(apply, "delete")(SOURCE, 3, { origin: LAPTOP, writer: LAPTOP });
	expect(live()).toEqual([[MOVED_TO, 2]]);
});

describe.each(PATHS)("a memory whose Project moved, in %s", (_path, arrives) => {
	describe.each([
		["a version that names no origin", "", null],
		["a version that names no origin, with such a copy stored", "", ""],
		["the creator's version, with a copy stored that names no origin", CREATOR, ""],
	])("%s", (_what, origin, held) => {
		it.each([
			[CREATOR, 3],
			[CREATOR, 4],
			[LAPTOP, 4],
		])("isn't stored after %s deleted revision %i in the old Space", async (writer, rev) => {
			await moveProject();
			if (held !== null) holdCopy(SOURCE, 2, { origin: held });
			recordDeletion(SOURCE, rev, { writer });
			const before = rows();
			arrives(MOVED_TO, 3, { origin });
			expect(rows()).toEqual(before);
		});

		it.each([
			[CREATOR, 2],
			[MEMBER, 4],
		])("is stored after %s deleted revision %i", async (writer, rev) => {
			await moveProject();
			recordDeletion(SOURCE, rev, { writer });
			arrives(MOVED_TO, 3, { origin });
			expect(live()).toEqual([[MOVED_TO, 3]]);
		});
	});
});

/** Forgets these copies on this device. None may be left, then and after the later arrivals. */
function forgetHere(ids: readonly number[], arriveLater: () => void): void {
	const directory = mkdtempSync(join(tmpdir(), "codemem-moved-memory-"));
	writeFileSync(join(directory, "mem.sqlite"), db.serialize());
	db.close();
	vi.stubEnv("CODEMEM_DEVICE_ID", LOCAL);
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	const store = new MemoryStore(join(directory, "mem.sqlite"));
	try {
		db = store.db as typeof db;
		for (const id of ids) store.forget(id);
		expect(live()).toEqual([]);
		arriveLater();
		expect(live()).toEqual([]);
	} finally {
		vi.unstubAllEnvs();
		rmSync(directory, { recursive: true, force: true });
	}
}

describe("a copy that names another device of the creator's person, which nothing here proves", () => {
	beforeEach(async () => {
		await moveProject([MOVED_TO], { personKnownIn: "no Space" });
	});

	describe.each([SOURCE, MOVED_TO])("in %s", (where) => {
		it.each([LAPTOP, CREATOR])("goes when %s deletes the memory, and stays away", (from) => {
			holdCopy(where, 2, { origin: LAPTOP });
			deletionArrives(SOURCE, 5, from);
			expect(live()).toEqual([]);

			for (const [, arrives] of PATHS) arrives(MOVED_TO, 3, { origin: LAPTOP });
			expect(live()).toEqual([]);
		});

		it("goes when this device forgets the memory, and stays away", () => {
			holdCopy(where, 2, { origin: LAPTOP });
			forgetHere(
				rows().map(({ id }) => id),
				() => {
					for (const [, arrives] of PATHS) arrives(MOVED_TO, 3, { origin: LAPTOP });
				},
			);
		});
	});

	it("stays when the creator deletes the memory in one of two new Spaces that have a copy", async () => {
		await moveProject([MOVED_TO, SECOND], { personKnownIn: "no Space" });
		holdCopy(MOVED_TO, 2);
		holdCopy(SECOND, 2, { origin: LAPTOP });
		const before = rows();
		deletionArrives(SECOND, 5);
		expect(rows()).toEqual(before);
	});

	it("stays when the creator deletes the memory in the old Space of two moves", async () => {
		await moveProject([MOVED_TO, SECOND], { personKnownIn: "no Space" });
		holdCopy(MOVED_TO, 2);
		holdCopy(SECOND, 2, { origin: LAPTOP });
		deletionArrives(SOURCE, 5);
		expect(live()).toEqual([[SECOND, 2]]);
	});

	it("stays when a device deletes the memory that is neither the creator nor named", () => {
		holdCopy(SOURCE, 2, { origin: LAPTOP });
		deletionArrives(SOURCE, 5, MEMBER);
		expect(live()).toEqual([[SOURCE, 2]]);
	});

	it.each([SOURCE, MOVED_TO])(
		"goes with the creator's own copy when the creator deletes the memory in %s",
		(where) => {
			holdCopy(SOURCE, 2);
			holdCopy(MOVED_TO, 2, { origin: LAPTOP });
			deletionArrives(where, 5);
			expect(live()).toEqual([]);
		},
	);

	it("stays when it's newer than the creator's deletion of their own copy", () => {
		holdCopy(SOURCE, 6, { origin: LAPTOP });
		holdCopy(MOVED_TO, 2);
		deletionArrives(MOVED_TO, 5);
		expect(live()).toEqual([[SOURCE, 6]]);
	});

	it("goes with the creator's own copy when this device forgets both", () => {
		holdCopy(SOURCE, 4, { origin: LAPTOP });
		holdCopy(MOVED_TO, 3);
		forgetHere(
			rows().map(({ id }) => id),
			() => {
				for (const [, arrives] of PATHS) arrives(MOVED_TO, 3, { origin: LAPTOP });
			},
		);
	});
});

describe("an older deletion that arrives in the new Space", () => {
	it.each([CREATOR, MEMBER])(
		"from %s doesn't take a copy that names a member along",
		async (from) => {
			await moveProject();
			holdCopy(SOURCE, 4, { origin: MEMBER });
			const before = { rows: rows(), offers: offers() };
			deletionArrives(MOVED_TO, 3, from);
			expect({ rows: rows(), offers: offers() }).toEqual(before);
		},
	);

	it("neither does the creator's move out of the new Space, from an earlier release", async () => {
		await moveProject();
		holdCopy(SOURCE, 4, { origin: MEMBER });
		const before = { rows: rows(), offers: offers() };
		const version = change(MOVED_TO, 5);
		const op: ReplicationOp = { ...version, op_type: "delete", op_id: "~scope-reassign:one" };
		applyReplicationOps(db, [op], LOCAL, undefined, pairedSender(db, CREATOR));
		expect({ rows: rows(), offers: offers() }).toEqual(before);
	});

	it.each([
		["merged", mergeBootstrapSnapshot, "deleted"],
		["merged", mergeBootstrapSnapshot, "inactive"],
		["replacing", applyBootstrapSnapshot, "deleted"],
		["replacing", applyBootstrapSnapshot, "inactive"],
	] as const)("doesn't do so in a %s snapshot (%s, %s)", async (_what, apply, removed) => {
		for (const deletedAlready of [false, true]) {
			db.exec("DELETE FROM memory_items");
			await moveProject();
			holdCopy(SOURCE, 4, { origin: MEMBER });
			if (deletedAlready) recordDeletion(SOURCE, 6, { writer: MEMBER });
			const before = { rows: rows(), offers: offers() };
			const version = { origin: MEMBER, writer: MEMBER, removed };
			bySnapshot(apply, "delete")(MOVED_TO, 3, version);
			expect({ rows: rows(), offers: offers() }).toEqual(before);
		}
	});
});

it.each<[string, () => void]>([
	["a change", () => deletionArrives(MOVED_TO, 3)],
	["a merged snapshot", () => bySnapshot(mergeBootstrapSnapshot, "delete")(MOVED_TO, 3, DELETED)],
	[
		"a replacing snapshot",
		() => bySnapshot(applyBootstrapSnapshot, "delete")(MOVED_TO, 3, DELETED),
	],
])(
	"a deletion that loses to the creator's newer copy changes nothing, as %s",
	async (_how, lose) => {
		await moveProject();
		holdCopy(SOURCE, 4);
		const before = { rows: rows(), offers: offers() };
		lose();
		expect({ rows: rows(), offers: offers() }).toEqual(before);
	},
);

it.each([
	["merged", mergeBootstrapSnapshot],
	["replacing", applyBootstrapSnapshot],
])("a member's newer deletion in a %s snapshot removes their copy", async (_what, apply) => {
	await moveProject();
	holdCopy(SOURCE, 2, { origin: MEMBER });
	recordDeletion(SOURCE, 5, { writer: MEMBER });
	const version = { origin: MEMBER, writer: MEMBER, removed: "deleted" } as const;
	bySnapshot(apply, "delete")(SOURCE, 3, version);
	expect(live()).toEqual([]);
});

it.each([
	["an earlier moment", "2026-11-28T13:00:00.000+02:00"],
	["the same moment", "2026-11-28T14:03:00.000+02:00"],
])(
	"a creator's deletion at %s in another offset leaves the member's copy",
	async (_what, updatedAt) => {
		await moveProject();
		holdCopy(SOURCE, 3, { origin: MEMBER });
		const before = rows();
		const op = { ...change(SOURCE, 3, { updatedAt }), op_type: "delete" as const, op_id: "delete" };
		applyReplicationOps(db, [op], LOCAL, undefined, pairedSender(db, CREATOR));
		expect(rows()).toEqual(before);
	},
);

describe.each(PATHS)("a memory whose Project moved, in %s", (_path, arrives) => {
	it.each([
		[SOURCE, CREATOR, CREATOR],
		[MOVED_TO, CREATOR, CREATOR],
		[SOURCE, CREATOR, MEMBER],
		[MOVED_TO, CREATOR, MEMBER],
		[SOURCE, MEMBER, MEMBER],
		[MOVED_TO, MEMBER, MEMBER],
		[SOURCE, CREATOR, ""],
	])(
		"isn't newer because its time has another offset (deleted in %s by %s, naming %s)",
		async (where, writer, origin) => {
			await moveProject();
			recordDeletion(where, 3, { writer });
			// Two hours ahead of UTC: as text these sort after the deletion. The first is an earlier
			// moment, and the second is the same one.
			for (const time of ["13:00", "14:03"])
				arrives(MOVED_TO, 3, { origin, updatedAt: `2026-11-28T${time}:00.000+02:00` });
			expect(live()).toEqual([]);
		},
	);

	it("leaves a copy that is later than the deletion, whatever offset they have", async () => {
		await moveProject();
		holdCopy(SOURCE, 3);
		recordDeletion(SOURCE, 3, { updatedAt: "2026-11-28T13:00:00.000+02:00" });
		arrives(SOURCE, 2);
		expect(live()).toEqual([[SOURCE, 3]]);
	});

	it("is compared with the later of two deletions, whatever offset they have", async () => {
		await moveProject();
		recordDeletion(SOURCE, 3);
		recordDeletion(MOVED_TO, 3, { updatedAt: "2026-11-28T13:00:00.000+02:00" });
		arrives(MOVED_TO, 3, { updatedAt: "2026-11-28T13:30:00.000+02:00" });
		expect(live()).toEqual([]);
	});

	it.each([SOURCE, MOVED_TO])(
		"isn't stored at the revision that its creator deleted in %s, and an older copy stays",
		async (where) => {
			await moveProject();
			holdCopy(SOURCE, 2, { origin: MEMBER });
			recordDeletion(where, 3);
			const before = rows();
			arrives(MOVED_TO, 3, { origin: MEMBER });
			expect(rows()).toEqual(before);
		},
	);

	it("arrives when the member it names has an older record in the Space it left", async () => {
		await moveProject();
		recordOldRemoval(SOURCE, 4, { writer: MEMBER });
		arrives(MOVED_TO, 3, { origin: MEMBER });
		expect(live()).toEqual([[MOVED_TO, 3]]);
	});

	it.each([SOURCE, MOVED_TO])(
		"arrives when a stored record proves the creator and the member it names deleted it in %s",
		async (where) => {
			await moveProject();
			db.prepare(`INSERT INTO memory_source_bindings
				(entity_id, source_device_id, evidence, created_at)
				VALUES (?, ?, 'authenticated_namespace', ?)`).run(KEY, CREATOR, at(1));
			recordDeletion(where, 4, { writer: MEMBER });
			arrives(MOVED_TO, 3, { origin: MEMBER });
			expect(live()).toEqual([[MOVED_TO, 3]]);
		},
	);

	it("counts a person only by the coordinator that manages the Space", async () => {
		await moveProject();
		db.exec("CREATE TEMP TABLE known AS SELECT * FROM scope_membership_authorization_evidence");
		await moveProject([MOVED_TO], { personKnownIn: "no Space" });
		db.exec("UPDATE known SET coordinator_id = 'https://other.example.test'");
		db.exec("INSERT INTO scope_membership_authorization_evidence SELECT * FROM known");
		recordDeletion(SOURCE, 4, { writer: LAPTOP });
		arrives(MOVED_TO, 3);
		expect(live()).toEqual([[MOVED_TO, 3]]);
	});

	it("updates the creator's copy when another new Space has one that names a member", async () => {
		await moveProject([MOVED_TO, SECOND]);
		holdCopy(MOVED_TO, 2);
		holdCopy(SECOND, 2, { origin: MEMBER });
		arrives(SOURCE, 3);
		expect(live()).toEqual([
			[MOVED_TO, 3],
			[SECOND, 2],
		]);
	});

	it("ends with one copy in the new Space after an update that named a member", async () => {
		await moveProject();
		holdCopy(SOURCE, 2);
		arrives(SOURCE, 3, { origin: MEMBER });
		arrives(MOVED_TO, 4);
		const copies = db.prepare("SELECT scope_id, rev, origin_device_id FROM memory_items").raw();
		expect(copies.all()).toEqual([[MOVED_TO, 4, CREATOR]]);
	});
});

/** A move from an earlier release ended the copy in the old Space. It shares the new copy's revision. */
const endedByMove: [string, () => void, string[]][] = [
	["a record that names no reason", () => recordOldRemoval(SOURCE, 3), ["", CREATOR, MEMBER]],
	[
		"the change that an earlier release sent",
		() => {
			recordOldRemoval(SOURCE, 3);
			db.prepare(`INSERT INTO replication_ops (op_id, entity_type, entity_id, op_type, clock_rev,
				clock_updated_at, clock_device_id, device_id, created_at, scope_id)
				VALUES ('~scope-reassign:one', 'memory_item', ?, 'delete', 3, ?, ?, ?, ?, ?)`).run(
				KEY,
				at(3),
				CREATOR,
				CREATOR,
				at(3),
				SOURCE,
			);
		},
		["", CREATOR, MEMBER],
	],
	[
		"the copy that was left behind",
		() => {
			holdCopy(SOURCE, 3);
			const last_scope_reassignment = {
				side: "old",
				memory_id: KEY,
				revision: 3,
				operation_id: "one",
				old_scope_id: SOURCE,
				new_scope_id: MOVED_TO,
			};
			db.prepare("UPDATE memory_items SET active = 0, deleted_at = ?, metadata_json = ?").run(
				at(3),
				JSON.stringify({ clock_device_id: CREATOR, last_scope_reassignment }),
			);
		},
		[CREATOR, MEMBER],
	],
];

describe.each(PATHS)("a memory whose Project moved, in %s", (_path, arrives) => {
	it.each(
		// A change that names no origin follows the usual rules once a copy is stored, as before.
		endedByMove.flatMap(([what, end, origins]) =>
			origins.map((origin) => [origin, what, end] as const),
		),
	)("a move is no deletion (naming '%s', by %s)", async (origin, _what, end) => {
		await moveProject();
		end();
		arrives(MOVED_TO, 3, { origin });
		expect(live()).toEqual([[MOVED_TO, 3]]);
	});
});

it.each([
	["merged", mergeBootstrapSnapshot],
	["replacing", applyBootstrapSnapshot],
])("a deletion that names no writer doesn't stop a later page (%s)", async (_what, apply) => {
	await moveProject();
	holdCopy(SOURCE, 2);
	const cleared = JSON.stringify({
		clock_device_id: "",
		project_move_delete_clock: [2, at(2), ""],
	});
	db.prepare("UPDATE memory_items SET active = 0, deleted_at = ?, metadata_json = ?").run(
		at(2),
		cleared,
	);
	const other = KEY.replace(UUID, "00000000-0000-4000-8000-000000000002");
	const items = [KEY, other].map((key) => ({
		entity_id: key,
		op_type: "upsert",
		payload_json: payload(3, MOVED_TO, CREATOR),
		clock_rev: 3,
		clock_updated_at: at(3),
		clock_device_id: CREATOR,
	}));
	const reset = getSyncResetState(db, MOVED_TO);
	const boundary = {
		...reset,
		scope_id: MOVED_TO,
		reset_required: true,
		reason: "missing_baseline",
	};
	const sender = pairedSnapshotSender(db, LOCAL, CREATOR);
	const result = apply(db, CREATOR, items as never, boundary as never, undefined, sender);
	expect(result.ok).toBe(true);
	const stored = db.prepare("SELECT import_key FROM memory_items WHERE active = 1").pluck().all();
	expect(stored.sort()).toEqual([KEY, other]);
});
