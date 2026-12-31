/*
 * What a deletion removes on a device that stores two copies of the memory, or one that isn't a
 * shared copy in the deletion's Space. The table has the result
 * of each case as a change and in a merged snapshot, and says why they differ where they do.
 */
import { readFileSync } from "node:fs";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getMaintenanceJob } from "./maintenance-jobs.js";
import { confirmedOwnSender } from "./memory-author-test-fixtures.js";
import { storePlacementId } from "./memory-placement.js";
import { recordProjectBoundaryMigration } from "./project-boundary-migration-records.js";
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
import { VECTOR_MODEL_MIGRATION_JOB } from "./vector-migration.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("./coordinator-settings.js", () => ({ coordinatorGap: () => null }));

const LOCAL = "device-local";
/** Another device of this person, which wrote the memory, and a third one of theirs. */
const AUTHOR = "device-author";
const OWN = "device-own";
const OTHER_PERSON = "device-other-person";
const SENDERS = [AUTHOR, OWN, OTHER_PERSON];
const GROUP = "group-a";
const COORDINATOR = "https://coordinator.example.test";
/** The Space that the deletion is for, and others. */
const NAMED = "space-named";
const ELSEWHERE = "space-elsewhere";
const THIRD = "space-third";
const UUID = "00000000-0000-4000-8000-000000000001";
const KEY = `memory-source-v1:${Buffer.from(AUTHOR).toString("base64url")}:${UUID}`;
const DELETED_REV = 5;

let db: InstanceType<typeof Database>;

const at = (rev: number) => `2026-11-28T12:0${rev}:00.000Z`;

beforeEach(async () => {
	db = new Database(":memory:");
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
});
afterEach(() => db.close());

interface Copy {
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

function hold({ space = NAMED, title, rev = 2, ...copy }: Copy, key = KEY): void {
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
}

interface Deletion {
	writer?: string;
	sender?: string;
}

function change(
	{ writer = AUTHOR, sender = writer }: Deletion,
	{ key = KEY, opId = "deletion" } = {},
): void {
	const op: ReplicationOp = {
		op_id: opId,
		entity_type: "memory_item",
		entity_id: key,
		op_type: "delete",
		payload_json: null,
		clock_rev: DELETED_REV,
		clock_updated_at: at(DELETED_REV),
		clock_device_id: writer,
		device_id: writer,
		created_at: at(DELETED_REV),
		scope_id: NAMED,
	};
	const result = applyReplicationOps(db, [op], LOCAL, undefined, pairedSender(db, sender));
	expect(result.errors).toEqual([]);
}

const deletedItem = (writer = AUTHOR, rev = DELETED_REV) => ({
	entity_id: KEY,
	op_type: "delete" as const,
	payload_json: JSON.stringify({
		scope_id: NAMED,
		origin_device_id: AUTHOR,
		active: 0,
		deleted_at: at(rev),
		inactive_kind: "deleted",
	}),
	clock_rev: rev,
	clock_updated_at: at(rev),
	clock_device_id: writer,
});

const textItem = (rev: number) => ({
	entity_id: KEY,
	op_type: "upsert" as const,
	payload_json: JSON.stringify({
		kind: "discovery",
		title: "sent text",
		body_text: "text",
		visibility: "shared",
		scope_id: NAMED,
		origin_device_id: AUTHOR,
	}),
	clock_rev: rev,
	clock_updated_at: at(rev),
	clock_device_id: AUTHOR,
});

const snapshot =
	(apply: typeof mergeBootstrapSnapshot) =>
	(
		{ writer = AUTHOR, sender = writer }: Deletion,
		items: Array<ReturnType<typeof deletedItem | typeof textItem>> = [deletedItem(writer)],
	): void => {
		const reset = {
			...getSyncResetState(db, NAMED),
			scope_id: NAMED,
			reset_required: true,
			reason: "missing_baseline",
		};
		const sentBy = pairedSnapshotSender(db, LOCAL, sender);
		apply(db, sender, items, reset as never, undefined, sentBy);
	};
const SNAPSHOTS = [
	["merged", snapshot(mergeBootstrapSnapshot)],
	["replacing", snapshot(applyBootstrapSnapshot)],
] as const;

/** The titles of the copies that are left, and why the deletion is listed if it is. */
function left(): string {
	const titles = db
		.prepare("SELECT title FROM memory_items WHERE active = 1 ORDER BY title")
		.pluck()
		.all();
	const listed = db.prepare("SELECT reason FROM unapplied_changes").pluck().all();
	return [titles.join(" + ") || "nothing", ...listed].join(", ");
}

const there: Copy = { title: "there" };
const second: Copy = { title: "second" };
const elsewhere: Copy = { title: "elsewhere", space: ELSEWHERE };
const isPrivate = { private: true };
const isNewer = { rev: 7 };
const isEditedHere = { rev: 3, editedHere: true };
const hasPlacement = { placement: UUID };

interface Case {
	copies: Copy[];
	change: string;
	snapshot: string;
	/** Set when a replacing snapshot does something else. It only replaces shared copies in its Space, newer ones too, until 0.57. */
	replacing?: string;
	/** Why a change and a snapshot differ. */
	why?: string;
}

/** Someone who forgets one of two copies there sends the same change as someone who forgets the only one. */
const ONE_OF_TWO =
	"a device leaves a memory that it stores twice out of a snapshot, but not out of a change";
const STILL_WORKS = "a Forget that works in a snapshot today keeps working";
const NOT_PASSED_ON =
	"a device sends only its own changes, and a snapshot has everything that it stores";
const CHECKED_FIRST =
	"a snapshot checks each item's author first, so only the listed reason differs";

const PLACEMENT = "a snapshot also has to know which copy keeps the placement ID";

const RECORDED =
	"a snapshot stores the deletion as a row beside the private copy, which keeps older text out";

const NOT_FOR_IT =
	"a snapshot removes a copy elsewhere only in a Space that the sender may write to";

/** The memory has no shared copy in the deletion's Space. Each of the person's devices does the same. */
const NONE_THERE: Record<string, Case> = {
	"nothing stored": { copies: [], change: "nothing", snapshot: "nothing" },
	"one private copy, there": {
		copies: [{ ...there, ...isPrivate }],
		change: "nothing",
		snapshot: "nothing",
		replacing: "there",
	},
	"one private copy there, edited on this device": {
		copies: [{ ...there, ...isPrivate, ...isEditedHere }],
		change: "nothing",
		snapshot: "nothing",
		replacing: "there",
	},
	"one newer private copy, there": {
		copies: [{ ...there, ...isPrivate, ...isNewer }],
		change: "there",
		snapshot: "there",
	},
	"one copy, elsewhere": {
		copies: [elsewhere],
		change: "nothing",
		snapshot: "nothing",
		replacing: "elsewhere",
	},
	"one private copy, elsewhere": {
		copies: [{ ...elsewhere, ...isPrivate }],
		change: "nothing",
		snapshot: "nothing",
		replacing: "elsewhere",
	},
	"one newer copy, elsewhere": {
		copies: [{ ...elsewhere, ...isNewer }],
		change: "elsewhere",
		snapshot: "elsewhere",
	},
	"one copy, in a Space that the sender isn't in": {
		copies: [{ title: "unshared", space: "space-unshared" }],
		change: "nothing",
		snapshot: "unshared",
		why: NOT_FOR_IT,
	},
	"copies in two other Spaces": {
		copies: [elsewhere, { title: "third", space: THIRD }],
		change: "elsewhere + third, copies_not_settled",
		snapshot: "elsewhere + third, copies_not_settled",
		replacing: "elsewhere + third",
	},
	"two private copies there": {
		copies: [
			{ ...there, ...isPrivate },
			{ ...second, ...isPrivate },
		],
		change: "second + there, copies_not_settled",
		snapshot: "second + there",
		why: RECORDED,
	},
};

const BY_AUTHOR: Record<string, Case> = {
	"one copy there": { copies: [there, elsewhere], change: "elsewhere", snapshot: "elsewhere" },
	"both there": {
		copies: [there, second],
		change: "second + there, two_copies",
		snapshot: "nothing",
		why: ONE_OF_TWO,
	},
	"only a private copy there": {
		copies: [{ ...there, ...isPrivate }, elsewhere],
		change: "elsewhere + there, copies_not_settled",
		snapshot: "elsewhere + there",
		why: RECORDED,
	},
	"a private and a shared copy there": {
		copies: [{ ...there, ...isPrivate }, second],
		change: "second + there, two_copies",
		snapshot: "there",
		why: ONE_OF_TWO,
	},
	"a private copy elsewhere": {
		copies: [there, { ...elsewhere, ...isPrivate }],
		change: "elsewhere",
		snapshot: "elsewhere",
	},
	"an older copy there, edited on this device": {
		copies: [{ ...there, ...isEditedHere }, elsewhere],
		change: "elsewhere",
		snapshot: "elsewhere",
	},
	"a newer copy there": {
		copies: [{ ...there, ...isNewer }, elsewhere],
		change: "elsewhere + there",
		snapshot: "elsewhere + there",
		replacing: "elsewhere",
	},
	"a newer copy elsewhere": {
		copies: [there, { ...elsewhere, ...isNewer }],
		change: "elsewhere",
		snapshot: "elsewhere",
	},
	"both there, one newer": {
		copies: [{ ...there, ...isNewer }, second],
		change: "second + there, two_copies",
		snapshot: "second + there",
		replacing: "nothing",
		why: "the snapshot's version lost, and a change waits before versions are compared",
	},
	"both there, one with a placement ID": {
		copies: [{ ...there, ...hasPlacement }, second],
		change: "second + there, two_copies",
		snapshot: "nothing",
		why: ONE_OF_TWO,
	},
	"both there, one newer and one with a placement ID": {
		copies: [
			{ ...there, ...hasPlacement },
			{ ...second, ...isNewer },
		],
		change: "second + there, two_copies",
		snapshot: "second + there, unclear_placement",
		why: PLACEMENT,
	},
};

const BY_OWN_DEVICE: Record<string, Case> = {
	"one copy there": { copies: [there, elsewhere], change: "elsewhere", snapshot: "elsewhere" },
	"a newer copy there": {
		copies: [{ ...there, ...isNewer }, elsewhere],
		change: "elsewhere + there",
		snapshot: "elsewhere + there",
		replacing: "elsewhere",
	},
	"both there": {
		copies: [there, second],
		change: "second + there, copies_not_settled",
		snapshot: "nothing",
		why: STILL_WORKS,
	},
	"a private and a shared copy there": {
		copies: [{ ...there, ...isPrivate }, second],
		change: "second + there, copies_not_settled",
		snapshot: "there",
		why: STILL_WORKS,
	},
	"only a private copy there": {
		copies: [{ ...there, ...isPrivate }, elsewhere],
		change: "elsewhere + there, copies_not_settled",
		snapshot: "elsewhere + there",
		why: RECORDED,
	},
	"both there, one with a placement ID": {
		copies: [{ ...there, ...hasPlacement }, second],
		change: "second + there, copies_not_settled",
		snapshot: "second + there, unclear_placement",
		why: PLACEMENT,
	},
};

const PASSED_ON: Record<string, Case> = {
	"one copy there": {
		copies: [there, elsewhere],
		change: "elsewhere + there, copies_not_settled",
		snapshot: "elsewhere",
		why: NOT_PASSED_ON,
	},
	"both there": {
		copies: [there, second],
		change: "second + there, copies_not_settled",
		snapshot: "nothing",
		why: NOT_PASSED_ON,
	},
};

const BY_ANOTHER_PERSON: Record<string, Case> = {
	"one copy there": {
		copies: [there, elsewhere],
		change: "elsewhere + there, copies_not_settled",
		snapshot: "elsewhere + there, author_not_checked",
		why: CHECKED_FIRST,
	},
	"both there": {
		copies: [there, second],
		change: "second + there, copies_not_settled",
		snapshot: "second + there, author_not_checked",
		why: CHECKED_FIRST,
	},
};

const FROM: Array<[who: string, deletion: Deletion, table: Record<string, Case>]> = [
	["the author", { writer: AUTHOR }, { ...BY_AUTHOR, ...NONE_THERE }],
	["another device of the same person", { writer: OWN }, { ...BY_OWN_DEVICE, ...NONE_THERE }],
	[
		"the author, passed on by that device",
		{ writer: AUTHOR, sender: OWN },
		{ ...PASSED_ON, ...NONE_THERE },
	],
	["another person's device", { writer: OTHER_PERSON }, BY_ANOTHER_PERSON],
];

describe.each(FROM)("a deletion by %s", (_who, deletion, table) => {
	it.each(Object.entries(table))("as a change, with %s", (_what, { copies, ...expected }) => {
		for (const copy of copies) hold(copy);
		change(deletion);
		expect(left()).toBe(expected.change);
	});

	describe.each(SNAPSHOTS)("in a %s snapshot", (how, arrives) => {
		it.each(Object.entries(table))("with %s", (_what, { copies, snapshot: merged, replacing }) => {
			for (const copy of copies) hold(copy);
			arrives(deletion);
			expect(left()).toBe(how === "replacing" ? (replacing ?? merged) : merged);
		});
	});

	it("gives a reason for each case in which a change and a snapshot differ", () => {
		for (const { change: changed, snapshot: merged, why } of Object.values(table))
			expect(Boolean(why)).toBe(changed !== merged);
	});
});

it("a change removes neither copy when only the sender says who wrote the memory", () => {
	const key = "memory-without-a-creator";
	for (const copy of [there, elsewhere]) hold(copy, key);
	change({}, { key });
	expect(left()).toBe("elsewhere + there, copies_not_settled");
});

const mergedSnapshot = snapshot(mergeBootstrapSnapshot);

describe.each(SNAPSHOTS)("a %s snapshot", (how, arrives) => {
	it.each([AUTHOR, OWN])("keeps older text out beside a private copy, deleted by %s", (writer) => {
		for (const copy of [{ ...there, ...isPrivate }, elsewhere]) hold(copy);
		arrives({ writer });
		mergedSnapshot({}, [textItem(3)]);
		expect(left()).toBe("elsewhere + there");
	});

	// Before 0.50 a device sent both of its copies, and only one of them may be deleted.
	it("removes neither copy when it also has a text of the memory", () => {
		for (const copy of [{ ...there, ...hasPlacement }, second]) hold(copy);
		arrives({}, [deletedItem(), textItem(3)]);
		expect(left()).toBe("second + there, unclear_placement, unclear_placement");
	});

	it("leaves at most one deleted row when it has two deletions of the memory", () => {
		for (const copy of [{ ...there, ...hasPlacement }, second]) hold(copy);
		arrives({}, [deletedItem(), deletedItem(AUTHOR, 6)]);
		const deleted = db.prepare("SELECT COUNT(*) FROM memory_items WHERE active = 0").pluck();
		expect([left(), deleted.get()]).toEqual(
			how === "merged"
				? ["nothing", 1]
				: ["second + there, unclear_placement, unclear_placement", 0],
		);
	});
});

it("stores a newer text after a deletion removed both copies", () => {
	for (const copy of [{ ...there, ...hasPlacement }, second]) hold(copy);
	mergedSnapshot({});
	mergedSnapshot({}, [textItem(8)]);
	expect(left()).toBe("sent text");
});

interface Row {
	title: string;
	space: string;
	active: number;
}
const rows = () =>
	db
		.prepare("SELECT title, scope_id AS space, active FROM memory_items ORDER BY id")
		.all() as Row[];

/** The deletions that this device sends to others in a snapshot of the deletion's Space. */
function passedOn() {
	const { generation, snapshot_id: snapshotId, baseline_cursor } = getSyncResetState(db, NAMED);
	const boundary = { scopeId: NAMED, generation, snapshotId, baselineCursor: baseline_cursor };
	const { items } = loadMemorySnapshotPageForPeer(db, { ...boundary, peerDeviceId: OWN });
	return items.map(({ op_type, clock_rev }) => `${op_type} ${clock_rev}`);
}

describe("a merged snapshot's deletion of at most one copy", () => {
	const removed = { space: NAMED, active: 0 };

	it.each<[what: string, copies: Copy[], after: Row[]]>([
		["nothing is stored", [], [{ title: "", ...removed }]],
		["the copy is shared", [there], [{ title: "there", ...removed }]],
		["the copy is private", [{ ...there, ...isPrivate }], [{ title: "", ...removed }]],
		["the copy is elsewhere", [elsewhere], [{ title: "", ...removed }]],
		[
			"the copy elsewhere is private",
			[{ ...elsewhere, ...isPrivate }],
			[{ title: "", ...removed }],
		],
	])("leaves one deleted row in that Space, which is passed on, when %s", (_, copies, after) => {
		for (const copy of copies) hold(copy);
		mergedSnapshot({});
		expect(rows()).toEqual(after);
		expect(passedOn()).toEqual([`delete ${DELETED_REV}`]);
	});

	it("passes the deletion on to a peer that excludes the Project of the removed copy", () => {
		hold(elsewhere);
		db.prepare("UPDATE sync_peers SET projects_exclude_json = ? WHERE peer_device_id = ?").run(
			JSON.stringify([db.prepare("SELECT project FROM sessions").pluck().get()]),
			OWN,
		);
		mergedSnapshot({});
		expect(left()).toBe("nothing");
		expect(passedOn()).toEqual([`delete ${DELETED_REV}`]);
	});

	it("queues the search vectors of the removed copy for deletion", () => {
		hold({ ...there, ...isPrivate });
		const id = db.prepare("SELECT id FROM memory_items").pluck().get();
		mergedSnapshot({});
		const queued = getMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB)?.metadata;
		expect(queued).toMatchObject({ pending_delete_memory_ids: [id] });
	});

	it("removes the last copy once the others are gone, and ends the entry", () => {
		for (const copy of [elsewhere, { title: "third", space: THIRD }]) hold(copy);
		mergedSnapshot({});
		mergedSnapshot({});
		expect(left()).toBe("elsewhere + third, copies_not_settled");
		expect(passedOn()).toEqual([`delete ${DELETED_REV}`]);
		db.prepare("DELETE FROM memory_items WHERE title = 'third'").run();
		mergedSnapshot({});
		expect(left()).toBe("nothing");
		expect(rows()).toEqual([{ title: "", ...removed }]);
	});

	it("removes a private copy that an earlier version left beside a deleted row", () => {
		mergedSnapshot({});
		hold({ ...there, ...isPrivate });
		mergedSnapshot({});
		expect(rows()).toEqual([{ title: "", ...removed }]);
	});

	it("leaves the copy elsewhere when a newer deletion is stored", () => {
		mergedSnapshot({}, [deletedItem(AUTHOR, 6)]);
		hold(elsewhere);
		mergedSnapshot({});
		expect(left()).toBe("elsewhere");
	});

	it("leaves a copy that is only in Local only, which a change removes", () => {
		hold({ title: "kept", space: "local-default" });
		mergedSnapshot({});
		expect(left()).toBe("kept");
	});

	it("leaves the copy elsewhere when the memory doesn't prove who wrote it", () => {
		const key = "memory-without-a-creator";
		hold(elsewhere, key);
		mergedSnapshot({}, [{ ...deletedItem(), entity_id: key }]);
		expect(left()).toBe("elsewhere");
	});
});

/*
 * What a device on 0.51.0 sends for the old Space after it received the author's change there. The
 * published package made these items.
 */
const FROM_0_51 = JSON.parse(
	readFileSync(new URL("./fixtures/snapshot-deletions-v0.51.json", import.meta.url), "utf8"),
) as Record<string, ReturnType<typeof deletedItem>>;

it.each([
	["forgotten", "nothing"],
	["moved with a deletion and a text", "elsewhere"],
	["moved with a move record", "elsewhere"],
])("0.51.0 passes on a memory that was %s", (what, result) => {
	hold(elsewhere);
	mergedSnapshot({ writer: AUTHOR, sender: OWN }, [FROM_0_51[what] as never]);
	expect(left()).toBe(result);
});

it.each([
	["change", change],
	["merged snapshot", mergedSnapshot],
] as const)(
	"a deletion older than the stored copy, in a %s, still keeps out older text later",
	(_how, arrives) => {
		hold({ ...there, ...isNewer });
		arrives({});
		expect(left()).toBe("there");
		db.exec("DELETE FROM memory_items");
		mergedSnapshot({}, [textItem(3)]);
		expect(left()).toBe("nothing");
	},
);

/** The Project of the memory moved from the deletion's Space, so the move planner decides. */
const recordMove = (boundaryScopeId: string) =>
	recordProjectBoundaryMigration(db, {
		sourceScopeId: NAMED,
		boundaryScopeId,
		state: "committed",
		generation: 1,
		additionalSourceScopeIds: [],
	});

/** The author's text, older than the deletion, arrives in the other Space. */
function olderTextArrives(): void {
	const payload = {
		kind: "discovery",
		title: "older text",
		body_text: "text",
		visibility: "shared",
		scope_id: ELSEWHERE,
		origin_device_id: AUTHOR,
	};
	const op: ReplicationOp = {
		op_id: "older-text",
		entity_type: "memory_item",
		entity_id: KEY,
		op_type: "upsert",
		payload_json: JSON.stringify(payload),
		clock_rev: 3,
		clock_updated_at: at(3),
		clock_device_id: AUTHOR,
		device_id: AUTHOR,
		created_at: at(3),
		scope_id: ELSEWHERE,
	};
	const result = applyReplicationOps(db, [op], LOCAL, undefined, pairedSender(db, AUTHOR));
	expect(result.errors).toEqual([]);
}

describe("after a move between the Spaces", () => {
	beforeEach(() => {
		recordMove(ELSEWHERE);
	});

	it.each<[what: string, copies: Copy[], deletion: Deletion, result: string]>([
		["the author's removes both copies of the move", [there, elsewhere], {}, "nothing"],
		[
			"is listed when a private copy is there too",
			[{ ...there, ...isPrivate }, second, { ...elsewhere, origin: OWN }],
			{ writer: OWN },
			"elsewhere + second + there, copies_not_settled",
		],
		[
			"the person's other device's is listed",
			[there, elsewhere],
			{ writer: OWN },
			"elsewhere + there, copies_not_settled",
		],
		["another person's", [there, elsewhere], { writer: OTHER_PERSON }, "elsewhere + there"],
	])("as a change: %s", (_what, copies, deletion, result) => {
		for (const copy of copies) hold(copy);
		change(deletion);
		expect(left()).toBe(result);
	});

	// The planner isn't told who sent a snapshot, and any member can put a removal in one.
	it.each(SNAPSHOTS)("the author's in a %s snapshot is listed", (_how, arrives) => {
		for (const copy of [there, elsewhere]) hold(copy);
		arrives({});
		expect(left()).toBe("elsewhere + there, several_copies");
	});

	it.each(["deletion", "backfill:deletion"])(
		"with a copy in a third Space, %s removes none, also when older text follows",
		(opId) => {
			recordMove(THIRD);
			for (const copy of [there, elsewhere, { title: "third", space: THIRD }]) hold(copy);
			change({}, { opId });
			expect(left()).toBe("elsewhere + there + third, several_copies");
			olderTextArrives();
			expect(left()).toBe("older text + there + third, several_copies");
		},
	);
});

it.each([["change", change], ...SNAPSHOTS] as const)(
	"the author's deletion covers older text once a move is known, after a %s",
	(_how, arrives) => {
		for (const copy of [there, elsewhere]) hold(copy);
		arrives({});
		expect(left()).toBe("elsewhere");
		recordMove(ELSEWHERE);
		olderTextArrives();
		expect(left()).toBe("nothing");
	},
);
