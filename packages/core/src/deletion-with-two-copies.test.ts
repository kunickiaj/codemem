/*
 * What a deletion removes on a device that stores two copies of the memory. The table has the result
 * of each case as a change and in a merged snapshot, and says why they differ where they do.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordProjectBoundaryMigration } from "./project-boundary-migration-records.js";
import {
	AUTHOR,
	at,
	type Copy,
	type Db,
	ELSEWHERE,
	hold as holdIn,
	type Item,
	KEY,
	left as leftIn,
	NAMED,
	OTHER_PERSON,
	OWN,
	openSharingStore,
	SNAPSHOTS as SNAPSHOT_KINDS,
	sendChange,
	THIRD,
	UUID,
} from "./two-copies-test-fixtures.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("./coordinator-settings.js", () => ({ coordinatorGap: () => null }));

const DELETED_REV = 5;

let db: Db;
beforeEach(async () => {
	db = await openSharingStore();
});
afterEach(() => db.close());

const hold = (copy: Copy, key?: string) => holdIn(db, copy, key);
const left = () => leftIn(db);

interface Deletion {
	writer?: string;
	sender?: string;
}

function change(
	{ writer = AUTHOR, sender = writer }: Deletion,
	{ key = KEY, opId = "deletion" } = {},
): void {
	sendChange(db, sender, {
		op_id: opId,
		entity_id: key,
		op_type: "delete",
		clock_rev: DELETED_REV,
		clock_updated_at: at(DELETED_REV),
		clock_device_id: writer,
	});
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

type Send = (deletion: Deletion, items?: Item[]) => void;
const SNAPSHOTS = SNAPSHOT_KINDS.map(([how, send]): [string, Send] => [
	how,
	({ writer = AUTHOR, sender = writer }, items = [deletedItem(writer)]) => send(db, sender, items),
]);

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
	/** Set when a replacing snapshot does something else. It removes newer copies too, until 0.57. */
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
	["the author", { writer: AUTHOR }, BY_AUTHOR],
	["another device of the same person", { writer: OWN }, BY_OWN_DEVICE],
	["the author, passed on by that device", { writer: AUTHOR, sender: OWN }, PASSED_ON],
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

const mergedSnapshot = (deletion: Deletion, items?: Item[]) =>
	SNAPSHOT_KINDS[0][1](db, AUTHOR, items ?? [deletedItem(deletion.writer)]);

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
	sendChange(db, AUTHOR, {
		op_id: "older-text",
		entity_id: KEY,
		op_type: "upsert",
		payload_json: JSON.stringify(payload),
		clock_rev: 3,
		clock_updated_at: at(3),
		clock_device_id: AUTHOR,
		scope_id: ELSEWHERE,
	});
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

it.each<[string, Send]>([["change", (deletion) => change(deletion)], ...SNAPSHOTS])(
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
