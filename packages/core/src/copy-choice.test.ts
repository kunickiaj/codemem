/* A person's choice of the copy that this device uses, its undo, and what sync tries again after it. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { setAsideCopyIds } from "./copies-set-aside.js";
import {
	type CopyChoice,
	canChooseOneOf,
	chooseCopy,
	compareCopies,
	listSetAsideCopies,
	newestSetAsideCopies,
	previewCopyChoice,
	showCopyAgain,
} from "./copy-choice.js";
import { readDeviceAnswers } from "./device-answers.js";
import { spaceStream } from "./exchange-positions.js";
import { readableCopiesOf } from "./memory-reads.js";
import { MemoryStore } from "./store.js";
import { getReplicationCursor, setReplicationCursor } from "./sync-replication.js";
import { insertTestSession } from "./test-utils.js";
import {
	AUTHOR,
	at,
	type Copy,
	ELSEWHERE,
	hold,
	type Item,
	KEY,
	LOCAL,
	left,
	NAMED,
	OWN,
	openSharingStore,
	SNAPSHOTS,
	sendChange,
	UUID,
} from "./two-copies-test-fixtures.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("./coordinator-settings.js", () => ({ coordinatorGap: () => null }));

const NOW = "2026-12-31T12:00:00.000Z";
let directory: string;
let store: MemoryStore;

beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "codemem-copy-choice-"));
	vi.stubEnv("CODEMEM_CONFIG", join(directory, "config.json"));
	const path = join(directory, "mem.sqlite");
	(await openSharingStore(path)).close();
	store = new MemoryStore(path, {
		runtimeSigningKey: { deviceId: LOCAL, publicKey: CANONICAL_PUBLIC_KEY },
	});
});
afterEach(() => {
	store.close();
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

const add = (copy: Copy) => hold(store.db, copy);
const two = () => [add({ title: "one" }), add({ title: "two", space: ELSEWHERE })] as const;
const setAside = () => setAsideCopyIds(store.db, KEY);

/** Everything the choice could change, to show that a refusal changes nothing. */
const stored = () =>
	JSON.stringify([
		store.db.prepare("SELECT * FROM memory_items ORDER BY id").all(),
		store.db.prepare("SELECT * FROM memory_copies_set_aside").all(),
		readDeviceAnswers(store.db),
	]);

function preview(id: number): CopyChoice {
	const found = previewCopyChoice(store, id);
	if (found.status !== "choice") throw new Error(found.status);
	return found.choice;
}

const choose = (keepId: number, shown = preview(keepId).shown) =>
	chooseCopy(store, { keepId, shown, now: NOW });

/** Puts a copy into a Space that this device isn't in. */
const hide = (id: number) =>
	store.db.prepare("UPDATE memory_items SET scope_id = 'space-secret' WHERE id = ?").run(id);

const forget = (id: number) =>
	store.db
		.prepare("UPDATE memory_items SET active = 0, deleted_at = ? WHERE id = ?")
		.run(at(3), id);

/** A copy that was written here, and a received one of the same memory. */
function writtenHere() {
	const here = store.remember(insertTestSession(store.db), "discovery", "written here", "text");
	const keyOf = store.db.prepare("SELECT import_key FROM memory_items WHERE id = ?").pluck();
	const key = keyOf.get(here) as string;
	return { here, key, received: hold(store.db, { title: "other" }, key) };
}

describe("what a person is shown", () => {
	it("is each copy with its text, and that the texts differ", () => {
		const [one, other] = two();

		const choice = preview(one);

		expect(choice.keep).toMatchObject({ id: one, title: "one", text: { body_text: "text" } });
		expect(choice.others).toMatchObject([{ id: other, title: "two", space: { id: ELSEWHERE } }]);
		expect(choice.texts_differ).toBe(true);
	});

	it.each(["subtitle", "body_text", "narrative", "facts", "concepts", "tags_text"])(
		"says that the texts differ when only %s does",
		(field) => {
			const one = add({ title: "same" });
			const other = add({ title: "same" });
			expect(preview(one).texts_differ).toBe(false);
			store.db.prepare(`UPDATE memory_items SET ${field} = '["x"]' WHERE id = ?`).run(other);
			expect(preview(one).texts_differ).toBe(true);
		},
	);

	it("is neither the title nor the text of a forgotten copy", () => {
		const [one, other] = two();
		forget(other);

		const choice = preview(one);

		expect(choice.others).toMatchObject([{ id: other, title: "", text: null }]);
		expect(JSON.stringify(choice)).not.toContain("two");
	});

	it("names the copy that the author's text can be for", () => {
		const one = add({ title: "one" });
		const placed = add({ title: "two", placement: UUID });
		expect(preview(one).better_for_sync).toBe(placed);
		expect(preview(placed).better_for_sync).toBeNull();
	});
});

describe("copies that can't be read here", () => {
	it("gives the answer of a memory with one copy when the other one can't be read", () => {
		const [one, other] = two();
		hide(other);
		const alone = hold(store.db, { title: "alone" }, "other:key");
		expect(previewCopyChoice(store, one)).toEqual(previewCopyChoice(store, alone));
	});

	it("gives no copy of a memory for the ID of one that can't be read", () => {
		const [one, other] = two();
		hide(other);
		expect(readableCopiesOf(store, one).map(({ id }) => id)).toEqual([one]);
		expect(readableCopiesOf(store, other)).toEqual([]);
	});

	it("neither names nor changes a third copy that can't be read", () => {
		const [one, other] = two();
		const without = preview(one);
		const secret = add({ title: "secret" });
		hide(secret);

		expect(preview(one)).toEqual(without);
		expect(choose(one)).toEqual({ status: "chosen", set_aside: [other], reads_again: false });
		expect(setAside()).toEqual([other]);
	});
});

describe("whether one of the copies can be chosen", () => {
	const idsWrittenHere = (): readonly [number, number] => {
		const { here, received } = writtenHere();
		return [here, received];
	};
	function after(ids: readonly [number, number], change: (ids: readonly [number, number]) => void) {
		change(ids);
		return ids;
	}

	it.each<[string, boolean, () => readonly number[]]>([
		["two copies in use", true, two],
		["one forgotten copy", true, () => after(two(), ([one]) => forget(one))],
		["only forgotten copies", false, () => after(two(), (ids) => ids.forEach(forget))],
		["a second copy that can't be read", false, () => after(two(), ([one]) => hide(one))],
		["a copy that was written here", true, () => idsWrittenHere()],
		[
			"a forgotten copy that was written here",
			false,
			() => after(idsWrittenHere(), ([here]) => forget(here)),
		],
	])("is possible or not with %s: %s", (_case, possible, idsOf) => {
		expect(canChooseOneOf(store, idsOf())).toBe(possible);
	});
});

describe("choosing a copy", () => {
	it("sets every other copy aside, a forgotten one too, and changes no copy", () => {
		const [one, other] = two();
		const forgotten = add({ title: "three" });
		forget(forgotten);
		const rows = () => store.db.prepare("SELECT * FROM memory_items ORDER BY id").all();
		const before = rows();

		expect(choose(one)).toEqual({
			status: "chosen",
			set_aside: [other, forgotten],
			reads_again: false,
		});

		expect(setAside()).toEqual([other, forgotten]);
		expect(rows()).toEqual(before);
		expect(previewCopyChoice(store, one)).toEqual({ status: "already_chosen" });
	});

	it("can be changed to a copy that was set aside", () => {
		const [one, other] = two();
		choose(one);
		choose(other);
		expect(setAside()).toEqual([one]);
	});

	it.each<[string, (ids: readonly [number, number]) => number, string]>([
		["an ID that doesn't exist", () => 999, "not_found"],
		[
			"a copy that can't be read here",
			([one]) => {
				hide(one);
				return one;
			},
			"not_found",
		],
		[
			"a forgotten copy",
			([one]) => {
				forget(one);
				return one;
			},
			"not_in_use",
		],
		[
			"a memory with one copy",
			() => hold(store.db, { title: "alone" }, "other:key"),
			"nothing_to_choose",
		],
	])("is refused for %s", (_case, idOf, status) => {
		const id = idOf(two());
		const before = stored();
		expect(previewCopyChoice(store, id)).toEqual({ status });
		expect(chooseCopy(store, { keepId: id, shown: "", now: NOW })).toEqual({ status });
		expect(stored()).toBe(before);
	});

	it("is refused when another copy was written here, and names that copy", () => {
		const { here, received } = writtenHere();
		const refused = { status: "written_here", use_instead: here };
		const before = stored();
		expect(previewCopyChoice(store, received)).toEqual(refused);
		expect(chooseCopy(store, { keepId: received, shown: "", now: NOW })).toEqual(refused);
		expect(stored()).toBe(before);
		expect(previewCopyChoice(store, here)).toMatchObject({ status: "choice" });
	});

	it("names no copy that couldn't be chosen either", () => {
		const { here, key, received } = writtenHere();
		const refused = { status: "written_here", use_instead: null };
		const second = store.remember(insertTestSession(store.db), "discovery", "also here", "text");
		store.db.prepare("UPDATE memory_items SET import_key = ? WHERE id = ?").run(key, second);
		expect(previewCopyChoice(store, received)).toEqual(refused);
		expect(previewCopyChoice(store, second)).toEqual(refused);

		store.db.prepare("DELETE FROM memory_items WHERE id = ?").run(second);
		forget(here);
		expect(previewCopyChoice(store, received)).toEqual(refused);
	});

	it.each<[string, (ids: readonly [number, number]) => void]>([
		[
			"a text changed",
			([one]) => store.db.prepare("UPDATE memory_items SET body_text = 'x' WHERE id = ?").run(one),
		],
		["another copy arrived", () => add({ title: "three" })],
		["another copy was forgotten", ([, other]) => forget(other)],
		[
			"a copy moved to another Space",
			([one]) =>
				store.db.prepare("UPDATE memory_items SET scope_id = ? WHERE id = ?").run(ELSEWHERE, one),
		],
	])("stores nothing when %s since it was shown", (_case, change) => {
		const ids = two();
		const { shown } = preview(ids[0]);
		change(ids);
		const before = stored();
		expect(choose(ids[0], shown)).toEqual({ status: "changed" });
		expect(stored()).toBe(before);
	});

	it("stores nothing when the access to the other copy ended since", () => {
		const [one] = two();
		const { shown } = preview(one);
		store.db
			.prepare(
				"UPDATE scope_memberships SET status = 'revoked' WHERE scope_id = ? AND device_id = ?",
			)
			.run(ELSEWHERE, LOCAL);
		expect(choose(one, shown)).toEqual({ status: "nothing_to_choose" });
		expect(setAside()).toEqual([]);
	});
});

const text: Item = {
	entity_id: KEY,
	op_type: "upsert",
	payload_json: JSON.stringify({
		kind: "discovery",
		title: "sent text",
		body_text: "text",
		visibility: "shared",
		scope_id: NAMED,
		origin_device_id: AUTHOR,
	}),
	clock_rev: 5,
	clock_updated_at: at(5),
	clock_device_id: AUTHOR,
};
const [[, sendMerged]] = SNAPSHOTS;

describe("what sync tries again after the choice", () => {
	const POSITION = `${at(5)}|change`;
	const positionOf = (peer: string, space = NAMED) =>
		getReplicationCursor(store.db, peer, space)[0];

	function readUpTo(...places: Array<[peer: string, space: string]>): void {
		for (const [peer, space] of places)
			setReplicationCursor(store.db, peer, { lastApplied: POSITION }, space);
	}

	const inSpaces = () => [positionOf(AUTHOR), positionOf(AUTHOR, ELSEWHERE), positionOf(OWN)];

	it("reads the Space of a listed change again, and no other", () => {
		const [one] = two();
		sendMerged(store.db, AUTHOR, [text]);
		readUpTo([AUTHOR, NAMED], [AUTHOR, ELSEWHERE], [OWN, NAMED]);
		expect(left(store.db)).toBe("one + two, two_copies");
		expect(choose(one)).toMatchObject({ reads_again: true });
		expect(inSpaces()).toEqual([null, POSITION, POSITION]);
	});

	it("reads every Space of the sender again for a change that was listed without one", () => {
		const [one] = two();
		readUpTo([AUTHOR, NAMED], [AUTHOR, ELSEWHERE], [OWN, NAMED]);
		sendChange(store.db, AUTHOR, text);
		expect(store.db.prepare("SELECT stream FROM unapplied_changes").pluck().get()).toBe("");
		expect(choose(one)).toMatchObject({ reads_again: true });
		expect(inSpaces()).toEqual([null, null, POSITION]);
	});

	it("reads nothing again for a change from an earlier pairing", () => {
		const [one] = two();
		sendMerged(store.db, AUTHOR, [text]);
		readUpTo([AUTHOR, NAMED]);
		store.db.exec("UPDATE unapplied_changes SET pairing_instance = 'earlier'");
		expect(choose(one)).toMatchObject({ reads_again: false });
		expect(positionOf(AUTHOR)).toBe(POSITION);
	});

	it("reads nothing again for another memory's listed change", () => {
		const [one] = two();
		readUpTo([AUTHOR, NAMED]);
		for (const title of ["three", "four"]) hold(store.db, { title }, `${KEY.slice(0, -1)}2`);
		sendChange(store.db, AUTHOR, { ...text, entity_id: `${KEY.slice(0, -1)}2` });
		expect(choose(one)).toMatchObject({ reads_again: false });
		expect(positionOf(AUTHOR)).toBe(POSITION);
	});

	it("the same snapshot then applies the author's text and ends the entry", () => {
		const [one] = two();
		sendMerged(store.db, AUTHOR, [text]);
		expect(left(store.db)).toBe("one + two, two_copies");
		choose(one);
		sendMerged(store.db, AUTHOR, [text]);
		expect(left(store.db)).toBe("sent text + two");
	});

	it("a snapshot that was refused because the list is full is then applied", () => {
		const titles = store.db.prepare("SELECT title FROM memory_items ORDER BY title").pluck();
		const [one] = two();
		store.db
			.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000)
				INSERT INTO unapplied_changes (peer_device_id, pairing_instance, stream, change_token, kind,
					reason, path, copy_ids, first_seen_at, last_seen_at)
				SELECT ?, '', '', i, 'content', 'unreadable', 'pull', '[]', '', '' FROM n`)
			.run(AUTHOR);
		sendMerged(store.db, AUTHOR, [text]);
		expect(titles.all()).toEqual(["one", "two"]);

		choose(one);
		sendMerged(store.db, AUTHOR, [text]);

		expect(titles.all()).toEqual(["sent text", "two"]);
	});

	it("goes back to a change that waits, without reading its Space again", () => {
		const [one] = two();
		const stream = spaceStream(NAMED);
		store.db
			.prepare(`INSERT INTO exchange_positions(peer_device_id, stream, pairing_instance_id,
				writer_log_id, accept_filter_hash, continues_older, position)
				VALUES (?, ?, 'p', 'log', 'filter', 0, 'here')`)
			.run(AUTHOR, stream);
		store.db
			.prepare(`INSERT INTO exchange_waiting(peer_device_id, stream, memory_key, op_id, op_type,
				reason, tried_at) VALUES (?, ?, ?, 'change', 'upsert', 'two_copies', ?)`)
			.run(AUTHOR, stream, KEY, NOW);

		expect(choose(one)).toMatchObject({ reads_again: false });

		const saved = store.db.prepare("SELECT position, go_back FROM exchange_positions").get();
		expect(saved).toEqual({ position: "here", go_back: 1 });
	});

	it("stops a pass that runs now from saving a position", () => {
		const [one, other] = two();
		const before = readDeviceAnswers(store.db);
		choose(one);
		const chosen = readDeviceAnswers(store.db);
		showCopyAgain(store, other);
		expect(new Set([before, chosen, readDeviceAnswers(store.db)]).size).toBe(3);
	});
});

describe("comparing the copies", () => {
	const answers = (id: number) => {
		const compared = compareCopies(store, id);
		if (compared.status !== "copies") throw new Error(compared.status);
		return Object.fromEntries(compared.copies.map(({ id, answer }) => [id, answer]));
	};

	it("gives for every copy the answer that choosing it gives", () => {
		const [one, other] = two();
		const third = add({ title: "three" });
		forget(third);
		const expected = { [one]: "choice", [other]: "choice", [third]: "not_in_use" };
		for (const id of [one, other, third]) {
			expect(answers(id)).toEqual(expected);
			expect(expected[id]).toBe(previewCopyChoice(store, id).status);
		}
		choose(one);
		expect(answers(other)).toEqual({ ...expected, [one]: "already_chosen" });
	});

	it("gives what fits each choice, whichever copy it was asked with", () => {
		const [one, other] = two();
		const compared = compareCopies(store, one);
		expect(compared).toMatchObject({ texts_differ: true, shown: preview(other).shown });
		expect(compared).toEqual(compareCopies(store, other));
		store.db.prepare("UPDATE memory_items SET title = 'same'").run();
		expect(compareCopies(store, one)).toMatchObject({ texts_differ: false });
	});

	it("names no copy that can't be read", () => {
		const [one, other] = two();
		hide(other);
		expect(compareCopies(store, one)).toEqual({ status: "nothing_to_choose" });
		expect(compareCopies(store, other)).toEqual({ status: "not_found" });
		expect(compareCopies(store, 999)).toEqual({ status: "not_found" });
	});
});

describe("showing a copy again", () => {
	it("takes the choice back and says which copy is newer", () => {
		const one = add({ title: "one", rev: 3 });
		const other = add({ title: "two" });
		choose(one);
		expect(showCopyAgain(store, other)).toEqual({ status: "shown", newer_copy: one });
		expect(setAside()).toEqual([]);
	});

	it("doesn't bring back a copy that was forgotten in between", () => {
		const [one, other] = two();
		choose(one);
		forget(other);
		showCopyAgain(store, other);
		expect(left(store.db)).toBe("one");
	});

	it("is refused for a copy that wasn't set aside, and for one that can't be read", () => {
		const [one, other] = two();
		expect(showCopyAgain(store, one)).toEqual({ status: "not_set_aside" });
		choose(one);
		hide(other);
		expect(showCopyAgain(store, other)).toEqual(showCopyAgain(store, 999));
		expect(setAside()).toEqual([other]);
	});
});

describe("the copies that were set aside", () => {
	it("are listed with their time, also when only that one is left", () => {
		const [one, other] = two();
		choose(one);
		expect(listSetAsideCopies(store)).toMatchObject([
			{ id: other, title: "two", set_aside_at: NOW, only_one_left: false },
		]);
		store.db.prepare("DELETE FROM memory_items WHERE id = ?").run(one);
		expect(listSetAsideCopies(store)).toMatchObject([{ id: other, only_one_left: true }]);
	});

	it("say which one has a newer text than the copy in use", () => {
		const one = add({ title: "one" });
		add({ title: "two", rev: 3 });
		add({ title: "three" });
		choose(one);
		const newer = listSetAsideCopies(store).map((copy) => [copy.title, copy.newer_than_used]);
		expect(newer).toEqual([
			["two", true],
			["three", false],
		]);
	});

	it.each([
		["the time", at(2), "device-a"],
		["the device that wrote it", at(1), "device-b"],
	])("order two texts with the same revision as sync does, by %s", (_, time, writer) => {
		const [one, other] = two();
		const stamp = store.db.prepare(
			"UPDATE memory_items SET rev = 2, updated_at = ?, metadata_json = ? WHERE id = ?",
		);
		stamp.run(at(1), JSON.stringify({ clock_device_id: "device-a" }), one);
		stamp.run(time, JSON.stringify({ clock_device_id: writer }), other);

		choose(one);
		expect(listSetAsideCopies(store)).toMatchObject([{ id: other, newer_than_used: true }]);
		expect(showCopyAgain(store, other)).toEqual({ status: "shown", newer_copy: null });

		choose(other);
		expect(listSetAsideCopies(store)).toMatchObject([{ id: one, newer_than_used: false }]);
		expect(showCopyAgain(store, one)).toEqual({ status: "shown", newer_copy: other });
	});

	it("can be cut off after the latest ones, with their number", () => {
		const [first, second, third, last] = ["one", "two", "three", "four"].map((title) =>
			add({ title }),
		) as [number, number, number, number];
		choose(last);
		showCopyAgain(store, second);
		const { shown } = preview(last);
		chooseCopy(store, { keepId: last, shown, now: "2027-01-01T00:00:00.000Z" });
		const { copies, total } = newestSetAsideCopies(store, 2);
		expect([copies.map(({ id }) => id), total]).toEqual([[second, first], 3]);
		expect(listSetAsideCopies(store).map(({ id }) => id)).toEqual([second, first, third]);
		hide(second);
		expect(newestSetAsideCopies(store, 2)).toMatchObject({ copies: [{}, {}], total: 2 });
	});

	it("leave out one that can't be read, and one that was forgotten", () => {
		const [one, other] = two();
		const third = add({ title: "three" });
		choose(one);
		hide(other);
		forget(third);
		expect(listSetAsideCopies(store)).toEqual([]);
	});
});
