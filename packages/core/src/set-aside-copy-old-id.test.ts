/**
 * Copies of a memory whose ID doesn't say who wrote it. The device that the copies name as their
 * origin may write to them, but nothing proves that it is the author. A choice between the copies
 * counts for what it sends only where its text would be stored without the choice too.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAsideCopyIds, setCopyAside } from "./copies-set-aside.js";
import {
	at,
	type Copy,
	type Db,
	ELSEWHERE,
	hold,
	type Item,
	NAMED,
	OTHER_PERSON,
	OWN,
	openSharingStore,
	SNAPSHOTS,
	sendChange,
} from "./two-copies-test-fixtures.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("./coordinator-settings.js", () => ({ coordinatorGap: () => null }));

let db: Db;
beforeEach(async () => {
	db = await openSharingStore();
});
afterEach(() => db.close());

const OLD_ID = "memory-1";
const SENDER = OTHER_PERSON;
const sent = {
	entity_id: OLD_ID,
	clock_rev: 5,
	clock_updated_at: at(5),
	clock_device_id: SENDER,
};
const inNamedSpace = { scope_id: NAMED, origin_device_id: SENDER };
const TEXT: Item = {
	...sent,
	op_type: "upsert",
	payload_json: JSON.stringify({
		...inNamedSpace,
		kind: "discovery",
		title: "sent text",
		body_text: "text",
		visibility: "shared",
	}),
};
const DELETION: Item = {
	...sent,
	op_type: "delete",
	payload_json: JSON.stringify({
		...inNamedSpace,
		active: 0,
		deleted_at: at(5),
		inactive_kind: "deleted",
	}),
};

const ARRIVALS: Array<[how: string, send: (item: Item) => void]> = [
	[
		"as a change",
		({ payload_json, ...rest }) => {
			sendChange(db, SENDER, rest.op_type === "delete" ? rest : { ...rest, payload_json });
		},
	],
	...SNAPSHOTS.map(([how, send]): (typeof ARRIVALS)[number] => [
		`in a ${how} snapshot`,
		(item) => send(db, SENDER, [item]),
	]),
];

type More = Partial<Copy>;
function holdBoth(used: More, aside: More, { choose }: { choose: boolean }): void {
	hold(db, { title: "used", origin: SENDER, ...used }, OLD_ID);
	const id = hold(db, { title: "aside", origin: SENDER, ...aside }, OLD_ID);
	if (choose) setCopyAside(db, id, at(4));
}

/** Everything stored of the memory, and why something is listed. */
function stored() {
	const copies = db
		.prepare("SELECT title, rev, active, scope_id, origin_device_id FROM memory_items ORDER BY id")
		.all();
	return { copies, listed: db.prepare("SELECT reason FROM unapplied_changes").pluck().all() };
}

function shownTitles(): unknown[] {
	const setAside = setAsideCopyIds(db, OLD_ID);
	const rows = db.prepare("SELECT id, title FROM memory_items WHERE active = 1").all();
	return (rows as Array<{ id: number; title: string }>)
		.filter(({ id }) => !setAside.includes(id))
		.map(({ title }) => title);
}

const newer = { rev: 7 };
const elsewhere = { space: ELSEWHERE };
const otherOrigin = { origin: OWN };
const OUTSIDE: Array<[string, used: More, aside: More]> = [
	["the used one is newer", newer, {}],
	["the other one is newer", {}, newer],
	["the used one is in another Space", elsewhere, {}],
	["the other one is in another Space", {}, elsewhere],
	["the used one names another origin", otherOrigin, {}],
	["the other one names another origin", {}, otherOrigin],
];

describe.each(ARRIVALS)("what the origin of both copies sends, %s", (how, send) => {
	it.each<[string, used: More, aside: More]>([
		["older", { rev: 3 }, { rev: 2 }],
		["newer", { rev: 2 }, { rev: 3 }],
	])("shows its text, also when the copy set aside is the %s one", (_which, used, aside) => {
		holdBoth(used, aside, { choose: true });
		send(TEXT);
		expect(shownTitles()).toEqual(["sent text"]);
		// Only a snapshot that replaces the whole Space doesn't keep the copy that was set aside.
		const kept = how === "in a replacing snapshot" ? [] : [expect.objectContaining(aside)];
		const taken = expect.objectContaining({ title: "sent text", rev: 5 });
		expect(stored()).toEqual({ copies: [taken, ...kept], listed: [] });
	});

	describe.each([
		["text", TEXT],
		["deletion", DELETION],
	])("the choice changes nothing for its %s", (_what, item) => {
		it.each(OUTSIDE)("when %s", async (_case, used, aside) => {
			holdBoth(used, aside, { choose: false });
			send(item);
			const without = stored();
			db.close();
			db = await openSharingStore();
			holdBoth(used, aside, { choose: true });
			send(item);
			expect(stored()).toEqual(without);
			if (how !== "as a change") return;
			expect(without.copies).toHaveLength(2);
			expect(without.listed).toHaveLength(1);
		});
	});

	it("the choice changes nothing for its deletion of two older copies", async () => {
		holdBoth({}, {}, { choose: false });
		send(DELETION);
		const without = stored();
		db.close();
		db = await openSharingStore();
		holdBoth({}, {}, { choose: true });
		send(DELETION);
		expect(stored()).toEqual(without);
	});
});
