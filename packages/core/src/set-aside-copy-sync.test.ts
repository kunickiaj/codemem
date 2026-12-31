/*
 * What arrives on a device that stores two copies of a memory, once the person set one of them aside:
 * as a change, in a merged snapshot and in a replacing one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAsideCopyIds, setCopyAside } from "./copies-set-aside.js";
import { getMaintenanceJob } from "./maintenance-jobs.js";
import { recordProjectBoundaryMigration } from "./project-boundary-migration-records.js";
import { getSyncResetState, loadMemorySnapshotPageForPeer } from "./sync-replication.js";
import {
	AUTHOR,
	at,
	type Copy,
	type Db,
	ELSEWHERE,
	hold,
	type Item,
	KEY,
	left,
	NAMED,
	OTHER_PERSON,
	OWN,
	openSharingStore,
	SNAPSHOTS,
	sendChange,
	THIRD,
	UUID,
} from "./two-copies-test-fixtures.js";
import { VECTOR_MODEL_MIGRATION_JOB } from "./vector-migration.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("./coordinator-settings.js", () => ({ coordinatorGap: () => null }));

let db: Db;
beforeEach(async () => {
	db = await openSharingStore();
});
afterEach(() => db.close());

const REV = 5;
const ARRIVALS: Array<[how: string, send: (sender: string, item: Item) => void]> = [
	[
		"as a change",
		(sender, item) => {
			const { payload_json, ...rest } = item;
			sendChange(db, sender, item.op_type === "delete" ? rest : { ...rest, payload_json });
		},
	],
	...SNAPSHOTS.map(([how, send]): (typeof ARRIVALS)[number] => [
		`in a ${how} snapshot`,
		(sender, item) => send(db, sender, [item]),
	]),
];

const text = (writer = AUTHOR, more: Record<string, unknown> = {}): Item => ({
	entity_id: KEY,
	op_type: "upsert",
	payload_json: JSON.stringify({
		kind: "discovery",
		title: "sent text",
		body_text: "text",
		visibility: "shared",
		scope_id: NAMED,
		origin_device_id: AUTHOR,
		...more,
	}),
	clock_rev: REV,
	clock_updated_at: at(REV),
	clock_device_id: writer,
});
const placedText = () => text(AUTHOR, { placement_id: UUID });
const deletion = (writer = AUTHOR): Item => ({
	...text(writer),
	op_type: "delete",
	payload_json: JSON.stringify({
		scope_id: NAMED,
		origin_device_id: AUTHOR,
		active: 0,
		deleted_at: at(REV),
		inactive_kind: "deleted",
	}),
});

/** The copy in use and the one that was set aside. */
type Layout = [used: Copy, aside: Copy];
const used: Copy = { title: "used" };
const aside: Copy = { title: "aside" };
const elsewhere = { space: ELSEWHERE };
const isNewer = { rev: 7 };
const isPlaced = { placement: UUID };
const isPrivate = { private: true };

const LAYOUTS = {
	"used one there, other elsewhere": [used, { ...aside, ...elsewhere }],
	"used one elsewhere, other there": [{ ...used, ...elsewhere }, aside],
	"both there": [used, aside],
	"both there, used one newer": [{ ...used, ...isNewer }, aside],
	"both there, other newer": [used, { ...aside, ...isNewer }],
	"both there, used one placed": [{ ...used, ...isPlaced }, aside],
	"both there, other placed": [used, { ...aside, ...isPlaced }],
	"both there, used one private": [{ ...used, ...isPrivate }, aside],
	"both there, other private": [used, { ...aside, ...isPrivate }],
	"both elsewhere": [
		{ ...used, ...elsewhere },
		{ ...aside, ...elsewhere },
	],
} satisfies Record<string, Layout>;
type LayoutName = keyof typeof LAYOUTS;

function holdTwo([first, second]: Layout, { choose = true } = {}): void {
	hold(db, first);
	const id = hold(db, second);
	if (choose) setCopyAside(db, id, at(4));
}

/** Stores what a move to another Space left in the change's Space, and gives a way to read it. */
function holdLeftBehind(): () => unknown {
	const id = hold(db, { title: "left behind" });
	const move = {
		side: "old",
		memory_id: KEY,
		old_scope_id: NAMED,
		new_scope_id: ELSEWHERE,
		revision: 2,
	};
	db.prepare(
		"UPDATE memory_items SET active = 0, deleted_at = ?, metadata_json = ? WHERE id = ?",
	).run(at(2), JSON.stringify({ clock_device_id: AUTHOR, last_scope_reassignment: move }), id);
	return () => db.prepare("SELECT * FROM memory_items WHERE id = ?").get(id);
}

/** The titles that this device shows, and in brackets the ones that were set aside. */
function shown(): string {
	const setAside = setAsideCopyIds(db, KEY);
	const live = db.prepare("SELECT id, title FROM memory_items WHERE active = 1 ORDER BY title");
	const rows = live.all() as Array<{ id: number; title: string }>;
	const titles = rows.map(({ id, title }) => (setAside.includes(id) ? `(${title})` : title));
	const listed = db.prepare("SELECT reason FROM unapplied_changes").pluck().all();
	return [titles.join(" + ") || "nothing", ...listed].join(", ");
}

describe.each(ARRIVALS)("the author's text, %s", (how, send) => {
	it.each<[LayoutName, string]>([
		["used one there, other elsewhere", "(aside) + sent text"],
		["used one elsewhere, other there", "(sent text) + used"],
		["both there", "(aside) + sent text"],
		["both there, used one newer", "(aside) + used"],
		["both there, other newer", "(aside) + sent text"],
		["both there, other placed", "(aside) + sent text"],
	])("goes to one copy and leaves the other: %s", (layout, result) => {
		holdTwo(LAYOUTS[layout]);
		send(AUTHOR, text());
		expect(shown()).toBe(result);
	});

	it.each<[LayoutName, string]>([
		["both there", "(aside) + sent text"],
		["both there, used one placed", "(aside) + sent text"],
	])("with a placement ID goes to the used copy: %s", (layout, result) => {
		holdTwo(LAYOUTS[layout]);
		send(AUTHOR, placedText());
		expect(shown()).toBe(result);
	});

	it("isn't stored when its placement ID is the other copy's", () => {
		holdTwo(LAYOUTS["both there, other placed"]);
		send(AUTHOR, placedText());
		expect(shown()).toMatch(/^\(aside\) \+ used, (copies_not_settled|unclear_placement)$/);
	});

	it("isn't stored in place of a used copy that has a placement ID and the text none", () => {
		holdTwo(LAYOUTS["both there, used one placed"]);
		send(AUTHOR, text());
		expect(shown()).toMatch(/^\(aside\) \+ used, (copies_not_settled|unclear_placement)$/);
	});

	it("waits as before while another copy isn't set aside", () => {
		hold(db, { title: "third", space: THIRD });
		holdTwo(LAYOUTS["used one there, other elsewhere"]);
		send(AUTHOR, text());
		// Only a replacing snapshot doesn't ask which copy is meant.
		expect(shown()).toBe(
			how === "in a replacing snapshot"
				? "(aside) + sent text + third"
				: "(aside) + third + used, two_copies",
		);
	});
});

describe.each(ARRIVALS)("the author's deletion, %s", (how, send) => {
	it.each<[LayoutName, string]>([
		["used one there, other elsewhere", "(aside)"],
		["used one elsewhere, other there", "used"],
		["both there", "nothing"],
		["both there, used one placed", "nothing"],
		["both there, other placed", "nothing"],
		["both there, used one private", "used"],
		["both there, other private", "(aside)"],
	])("removes every copy in its Space: %s", (layout, result) => {
		holdTwo(LAYOUTS[layout]);
		send(AUTHOR, deletion());
		expect(shown()).toBe(result);
	});

	it("as a change removes only the copies that it is newer than", () => {
		holdTwo(LAYOUTS["both there, other newer"]);
		send(AUTHOR, deletion());
		const expected: Record<string, string> = {
			"as a change": "(aside)",
			"in a merged snapshot": "(aside) + used",
			"in a replacing snapshot": "nothing",
		};
		expect(shown()).toBe(expected[how]);
	});
});

describe("a deletion beside what a move left behind there, as a change", () => {
	const remove = (choose: boolean, layout: LayoutName, sender = AUTHOR) => {
		holdTwo(LAYOUTS[layout], { choose });
		const row = holdLeftBehind();
		const before = row();
		sendChange(db, sender, { ...deletion(), payload_json: undefined } as never);
		expect(row()).toEqual(before);
		return shown();
	};

	it.each<[LayoutName, string]>([
		["both there", "nothing"],
		["both there, used one newer", "used"],
		["used one there, other elsewhere", "(aside)"],
		["used one elsewhere, other there", "used"],
	])("removes the author's copies once one was picked: %s", (layout, result) => {
		expect(remove(true, layout)).toBe(result);
	});

	it.each<LayoutName>(["both there", "used one there, other elsewhere"])(
		"waits as before without a choice: %s",
		(layout) => {
			expect(remove(false, layout)).toBe("aside + used, two_copies");
		},
	);

	it("waits with a choice when someone else sent it", () => {
		expect(remove(true, "both there", OTHER_PERSON)).toMatch(/^\(aside\) \+ used, /);
	});
});

const FROM: Array<[who: string, writer: string, sender: string]> = [
	["the author", AUTHOR, AUTHOR],
	["another device of the same person", OWN, OWN],
	["another person", OTHER_PERSON, OTHER_PERSON],
	["the author, passed on", AUTHOR, OWN],
];
const LAYOUT_NAMES = Object.keys(LAYOUTS) as LayoutName[];

/** What is left of the same copies with and without the choice. */
async function withAndWithout(layout: LayoutName, arrives: () => void) {
	const results: string[][] = [];
	for (const choose of [true, false]) {
		db.close();
		db = await openSharingStore();
		holdTwo(LAYOUTS[layout], { choose });
		arrives();
		results.push(left(db).split(", ")[0]?.split(" + ") ?? []);
	}
	const [chosen = [], unchosen = []] = results;
	return { chosen, unchosen };
}

describe.each(ARRIVALS)("whoever sends it %s", (_how, send) => {
	it.each(FROM)("a choice keeps no copy from a deletion by %s", async (_who, writer, sender) => {
		for (const layout of LAYOUT_NAMES) {
			const result = await withAndWithout(layout, () => send(sender, deletion(writer)));
			for (const title of result.chosen.filter((title) => title !== "nothing"))
				expect(result.unchosen, layout).toContain(title);
		}
	});

	it.each(FROM.slice(1))("a choice lets in no text by %s", async (_who, writer, sender) => {
		for (const layout of LAYOUT_NAMES) {
			const result = await withAndWithout(layout, () => send(sender, text(writer)));
			expect(result.chosen.includes("sent text"), layout).toBe(
				result.unchosen.includes("sent text"),
			);
		}
	});
});

describe("a text that isn't written and sent by the author", () => {
	it.each(ARRIVALS.slice(0, 2))("replaces the used copy only, %s", (_how, send) => {
		holdTwo([used, { ...aside, rev: 3 }]);
		send(OWN, text(OWN));
		expect(shown()).toBe("(aside) + sent text");
	});

	it.each<[LayoutName, string]>([
		["used one elsewhere, other there", "(sent text) + used"],
		["both there", "sent text"],
		["both there, used one private", "(sent text) + used"],
	])("in a replacing snapshot, with the %s", (layout, result) => {
		holdTwo(LAYOUTS[layout]);
		SNAPSHOTS[1][1](db, OWN, [text()]);
		expect(shown()).toBe(result);
	});
});

it("a replacing snapshot that names the memory twice stores the newer version", () => {
	holdTwo(LAYOUTS["both there"]);
	const later = { ...text(), clock_rev: 6, clock_updated_at: at(6) };
	SNAPSHOTS[1][1](db, AUTHOR, [deletion(), later]);
	expect(shown()).toBe("sent text");
});

describe.each(ARRIVALS)("copies that the author's change isn't for, %s", (how, send) => {
	it("a used copy that names another device as its writer", () => {
		holdTwo([
			{ ...used, origin: OTHER_PERSON },
			{ ...aside, ...elsewhere },
		]);
		send(AUTHOR, text());
		expect(shown()).toBe(
			how === "in a replacing snapshot"
				? "(aside) + sent text"
				: "(aside) + used, copies_not_settled",
		);
	});

	it("a text that names another Project than the used copy", () => {
		holdTwo(LAYOUTS["both there, other placed"]);
		send(AUTHOR, text(AUTHOR, { project: "another-project" }));
		expect(shown()).toMatch(/^\(aside\) \+ used, /);
	});

	// The choice lets nothing in that waits without it. Whether the sender may send at all is
	// checked before.
	it("when the author may not write to the Space any more", () => {
		holdTwo(LAYOUTS["both there, other placed"]);
		db.prepare("DELETE FROM scope_memberships WHERE device_id = ? AND scope_id = ?").run(
			AUTHOR,
			NAMED,
		);
		send(AUTHOR, text());
		expect(shown()).toMatch(/^\(aside\) \+ used, /);
		if (how !== "as a change") return;
		send(AUTHOR, deletion());
		expect(shown()).toMatch(/^\(aside\) \+ used, /);
	});

	it("one that a move left behind there", () => {
		holdTwo(LAYOUTS["used one elsewhere, other there"]);
		const row = holdLeftBehind();
		const before = row();
		send(AUTHOR, text());
		expect([shown(), row()]).toEqual(["(sent text) + used", before]);
		if (how !== "as a change") return;
		send(AUTHOR, { ...deletion(), clock_rev: 6, clock_updated_at: at(6) });
		expect([shown(), row()]).toEqual(["used", before]);
	});
});

// The memory's key says who wrote it. A row that names another device as its origin is still a copy
// of the author's memory, and a single one like that takes the author's changes too.
describe.each(ARRIVALS)("a copy that names another device as its origin, %s", (_how, send) => {
	const foreign = { origin: OTHER_PERSON };
	it("takes the author's text and deletion when it is the only one", () => {
		hold(db, { ...used, ...foreign });
		send(AUTHOR, text());
		expect(shown()).toBe("sent text");
		send(AUTHOR, { ...deletion(), clock_rev: 6, clock_updated_at: at(6) });
		expect(shown()).toBe("nothing");
	});

	it("stays when it was set aside and the text goes to the used one", () => {
		holdTwo([used, { ...aside, ...foreign }]);
		send(AUTHOR, text());
		expect(shown()).toBe("(aside) + sent text");
	});

	it.each<[string, Layout]>([
		["used one", [{ ...used, ...foreign }, aside]],
		["other one", [used, { ...aside, ...foreign }]],
	])("goes with the author's deletion: the %s", (_which, layout) => {
		holdTwo(layout);
		send(AUTHOR, deletion());
		expect(shown()).toBe("nothing");
	});
});

describe.each(ARRIVALS)("someone who isn't proven to be the author, %s", (_how, send) => {
	const foreign = { origin: OTHER_PERSON };
	const layouts: Layout[] = [
		[used, aside],
		[{ ...used, ...foreign }, aside],
		[used, { ...aside, ...foreign }],
		[{ ...used, ...isPlaced }, aside],
		[used, { ...aside, ...isPlaced }],
		[used, { ...aside, ...elsewhere }],
		[{ ...used, ...elsewhere }, aside],
	];
	/** The stored copies that are still as they were after the item arrived. */
	const kept = async (layout: Layout, item: Item, choose: boolean): Promise<number[]> => {
		db.close();
		db = await openSharingStore();
		holdTwo(layout, { choose });
		send(OTHER_PERSON, item);
		return db
			.prepare("SELECT id FROM memory_items WHERE active = 1 AND title IN ('used', 'aside')")
			.pluck()
			.all() as number[];
	};

	it.each([
		["their own text", text(OTHER_PERSON)],
		["the author's text", text()],
		["their own deletion", deletion(OTHER_PERSON)],
		["the author's deletion", deletion()],
	])("changes no copy that they couldn't change without the choice: %s", async (_what, item) => {
		for (const layout of layouts) {
			const without = await kept(layout, item, false);
			expect(await kept(layout, item, true)).toEqual(expect.arrayContaining(without));
		}
	});
});

/** An earlier kind of move record, with several old Spaces, that only snapshots follow. */
const recordOldMove = (boundaryScopeId: string) =>
	recordProjectBoundaryMigration(db, {
		sourceScopeId: ELSEWHERE,
		boundaryScopeId,
		state: "committed",
		generation: 1,
		additionalSourceScopeIds: ["space-other"],
	});

describe.each(ARRIVALS.slice(1))("after an earlier kind of move, %s", (how, send) => {
	const third = { space: THIRD };
	it.each<[string, Array<Copy & { isAside?: boolean }>, string]>([
		[
			"the used one moves in",
			[
				{ ...used, ...elsewhere },
				{ ...aside, isAside: true },
			],
			"sent text",
		],
		["the used one is there", [used, { ...aside, ...elsewhere, isAside: true }], "sent text"],
		[
			"the other one moves in, and stays set aside",
			[
				{ ...used, ...third },
				{ ...aside, ...elsewhere, isAside: true },
			],
			"(sent text) + used",
		],
		[
			"the used one is there with the other, and a third moves in",
			[used, { ...aside, isAside: true }, { title: "third", ...elsewhere }],
			// A replacing snapshot clears the Space first.
			how === "in a replacing snapshot" ? "sent text" : "(aside) + sent text",
		],
		[
			"the used one moves in beside two others",
			[
				{ ...used, ...elsewhere },
				{ ...aside, isAside: true },
				{ title: "aside too", isAside: true },
			],
			"sent text",
		],
	])("%s", (_what, copies, result) => {
		recordOldMove(NAMED);
		for (const { isAside, ...copy } of copies) {
			const id = hold(db, copy);
			if (isAside) setCopyAside(db, id, at(4));
		}
		send(AUTHOR, text());
		expect(shown()).toBe(result);
	});
});

/** The memory's Project moved from the change's Space, so the move planner decides. */
const recordMove = (boundaryScopeId: string) =>
	recordProjectBoundaryMigration(db, {
		sourceScopeId: NAMED,
		boundaryScopeId,
		state: "committed",
		generation: 1,
		additionalSourceScopeIds: [],
	});

describe.each(ARRIVALS)("after a recorded move, %s", (how, send) => {
	beforeEach(() => {
		recordMove(ELSEWHERE);
	});

	it.each<[LayoutName, string]>([
		["used one there, other elsewhere", "(aside) + sent text"],
		["used one elsewhere, other there", "(sent text) + used"],
		["both there", "(aside) + sent text"],
	])("the author's text goes to one copy: %s", (layout, result) => {
		holdTwo(LAYOUTS[layout]);
		send(AUTHOR, text());
		expect(shown()).toBe(result);
	});

	// The planner isn't told who sent a snapshot, and any member can put a removal in one.
	it("the author's deletion removes both copies only as a change", () => {
		holdTwo(LAYOUTS["both there"]);
		send(AUTHOR, deletion());
		expect(shown()).toBe(how === "as a change" ? "nothing" : "(aside) + used, copies_not_settled");
	});
});

// Such a deletion doesn't say which copy it means, and a choice doesn't change that.
describe.each(ARRIVALS.slice(0, 2))(
	"a deletion for a Space without a shared copy, %s",
	(how, send) => {
		const listed = ", copies_not_settled";
		// A snapshot stores the deletion as a row beside a private copy, so it has nothing to list.
		const listedAsChange = how === "as a change" ? listed : "";

		it.each<[string, Layout, string]>([
			["both elsewhere", LAYOUTS["both elsewhere"], listed],
			[
				"in two other Spaces",
				[
					{ ...used, ...elsewhere },
					{ ...aside, space: THIRD },
				],
				listed,
			],
			[
				"used one private there",
				[
					{ ...used, ...isPrivate },
					{ ...aside, ...elsewhere },
				],
				listedAsChange,
			],
			[
				"other one private there",
				[
					{ ...used, ...elsewhere },
					{ ...aside, ...isPrivate },
				],
				listedAsChange,
			],
		])("leaves the used copy and the other: %s", async (_where, layout, reason) => {
			for (const writer of [AUTHOR, OWN]) {
				db.close();
				db = await openSharingStore();
				holdTwo(layout);
				send(writer, deletion(writer));
				expect(shown(), writer).toBe(`(aside) + used${reason}`);
			}
		});

		it.each([
			["used copy", used, "sent text"],
			["copy that was set aside", aside, "(sent text)"],
		])(
			"removes the %s when it is the only one, and a newer text keeps the choice",
			(_which, copy, later) => {
				holdTwo(LAYOUTS["both elsewhere"]);
				db.prepare("DELETE FROM memory_items WHERE title != ?").run(copy.title);
				send(AUTHOR, deletion());
				expect(shown()).toBe("nothing");
				const isLive = text(AUTHOR, { active: 1, deleted_at: null });
				send(AUTHOR, { ...isLive, clock_rev: 6, clock_updated_at: at(6) });
				expect(shown()).toBe(later);
			},
		);
	},
);

describe("search vectors when the author's text goes to the used copy", () => {
	it("stay for the copy that was set aside, with a change", () => {
		holdTwo(LAYOUTS["both there"]);
		const { vectorWork } = sendChange(db, AUTHOR, text());
		expect(vectorWork).toEqual({ upsertMemoryIds: [1], deleteMemoryIds: [] });
	});

	it.each(SNAPSHOTS)("stay for the copy that was set aside, with a %s snapshot", (_how, send) => {
		holdTwo(LAYOUTS["both there"]);
		send(db, AUTHOR, [text()]);
		expect(getMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB)?.metadata).toMatchObject({
			pending_upsert_memory_ids: [1],
			pending_delete_memory_ids: [],
		});
	});
});

describe("what this device sends", () => {
	const page = (scopeId: string) => {
		const state = getSyncResetState(db, scopeId);
		return loadMemorySnapshotPageForPeer(db, {
			limit: 10,
			scopeId,
			peerDeviceId: OWN,
			generation: state.generation,
			snapshotId: state.snapshot_id,
			baselineCursor: state.baseline_cursor,
		});
	};

	it.each(LAYOUT_NAMES)("is the same with a choice: %s", (layout) => {
		holdTwo(LAYOUTS[layout], { choose: false });
		const pages = () => [NAMED, ELSEWHERE].map(page);
		const before = pages();
		if (layout === "used one there, other elsewhere")
			expect(before.map(({ items }) => items.length)).toEqual([1, 1]);
		setCopyAside(db, 2, at(4));
		expect(pages()).toEqual(before);
	});
});
