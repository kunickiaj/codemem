import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setCopyAside } from "./copies-set-aside.js";
import type { ExchangeStream } from "./exchange-positions.js";
import { noteExchangeWaiting } from "./exchange-waiting.js";
import {
	isWaiting,
	memoriesWaitingForAccess,
	readCopiesOfWaitingChoices,
	readWaitingChanges,
	waitingLines,
} from "./exchange-waiting-status.js";
import { storePlacementId } from "./memory-placement.js";
import { initTestSchema, insertTestPeer, insertTestSession } from "./test-utils.js";

const STAMP = "2026-11-01T10:00:00.000Z";
const PEER = "peer-a";
const HELD_UP = "Newer updates from Sam's laptop in Work team are waiting too.";

let db: InstanceType<typeof Database>;

beforeEach(() => {
	db = new Database(":memory:");
	initTestSchema(db);
	insertTestPeer(db, PEER);
	db.prepare("UPDATE sync_peers SET name = 'Sam''s laptop'").run();
	for (const [id, label] of [
		["work", "Work team"],
		["old", "Old team"],
		["secret", "Secret Space"],
	])
		db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type,
			membership_epoch, status, created_at, updated_at)
			VALUES (?, ?, 'team', 'local', 0, 'active', ?, ?)`).run(id, label, STAMP, STAMP);
});
afterEach(() => db.close());

/** Stores one copy of a memory in each Space. */
function copies(key: string, spaces: readonly string[], { active = 1 } = {}) {
	for (const space of spaces)
		db.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at,
			updated_at, visibility, active, metadata_json, import_key, scope_id, rev)
			VALUES (?, 'discovery', ?, 'body', ?, ?, 'shared', ?, '{}', ?, ?, 1)`).run(
			insertTestSession(db),
			`Title of ${key}`,
			STAMP,
			STAMP,
			active,
			key,
			space,
		);
}

function waits({
	key = "key",
	stream = "space:work" as ExchangeStream,
	opType = "upsert",
	reason = "two_copies",
	peerDeviceId = PEER,
} = {}) {
	const change = { peerDeviceId, stream, memoryKey: key, opId: `op-${key}`, opType, reason };
	expect(noteExchangeWaiting(db, change)).toBe("noted");
}

interface Read {
	visible?: string[];
	maxTitles?: number;
	titles?: boolean;
	canChoose?: (copyIds: readonly number[]) => boolean;
}
const DEVICE = "this-device";
/** Until then, this device doesn't know its access to a Space that it can't see. */
const endAccess = () =>
	db.prepare("UPDATE replication_scopes SET status = 'archived' WHERE scope_id = 'secret'").run();
const read = ({ visible = ["work", "old"], maxTitles = 10, titles = true, canChoose }: Read = {}) =>
	readWaitingChanges(db, {
		visibleScopeIds: () => visible,
		deviceId: DEVICE,
		maxTitles,
		canChoose,
		...(titles && {
			titleOf: (id) =>
				db.prepare("SELECT title FROM memory_items WHERE id = ?").pluck().get(id) as string,
		}),
	});

const ENDED = "This device should no longer have the memory, because access to it ended.";

it("says nothing when nothing waits", () => {
	expect(read()).toEqual({ devices: [], hidden: 0 });
	expect(isWaiting(read())).toBe(false);
	expect(waitingLines(read())).toEqual([]);
});

describe("what waits", () => {
	it.each([
		["upsert", "two_copies", 'An update to "Title of key"', "two copies of this memory."],
		["delete", "two_copies", 'The deletion of "Title of key"', "two copies of this memory."],
	])("names one %s that could mean two copies", (opType, reason, what, why) => {
		copies("key", ["work", "old"]);
		waits({ opType, reason });
		const others = opType === "delete" ? "Other deletions" : "Deletions";
		expect(waitingLines(read())).toEqual([
			`${what} from Sam's laptop is waiting, because this device has ${why}`,
			`${HELD_UP} ${others} still arrive.`,
		]);
		expect(read().devices).toMatchObject([{ label: "Waiting for your choice", count: 1 }]);
	});

	it("says that a change with any other reason is tried again", () => {
		waits({ reason: "apply_failed" });
		expect(waitingLines(read())[0]).toBe(
			"An update to a memory from Sam's laptop is waiting. This device tries again on each sync.",
		);
		expect(read().devices[0]?.label).toBe("Incomplete");
	});

	it("puts several changes with the same cause together, and lists their titles", () => {
		for (const key of ["a", "b", "c"]) {
			copies(key, ["work", "old"]);
			waits({ key });
		}
		copies("d", ["old"]);
		waits({ key: "d", reason: "apply_failed" });
		expect(waitingLines(read({ maxTitles: 2 }))).toEqual([
			"3 changes from Sam's laptop in Work team are waiting, because this device has two copies of each memory.",
			"  Title of a",
			"  Title of b",
			"  and 1 more",
			`An update to "Title of d" from Sam's laptop is waiting. This device tries again on each sync.`,
			`${HELD_UP} Deletions still arrive.`,
		]);
		expect(read().devices).toMatchObject([{ label: "Waiting for your choice", count: 4 }]);
	});

	it("doesn't say that a removal outside the Spaces holds up a Space", () => {
		copies("key", ["work", "work"]);
		waits({ stream: "notices", opType: "access_cleanup" });
		expect(waitingLines(read())).toEqual([
			`The removal of "Title of key" from Sam's laptop is waiting, because this device has two copies of this memory. ${ENDED}`,
		]);
		// Picking a copy settles an update or a deletion, not a removal outside the Spaces.
		expect(read().devices[0]?.label).toBe("Incomplete");
	});

	it.each([
		["one copy in each of two Spaces", ["work", "old"], []],
		["two copies in one Space, one of them placed", ["work", "work"], [1]],
		["two copies in one Space, both placed", ["work", "work"], [1, 2]],
	])("no longer names two copies for a removal with %s", (_what, spaces, placed) => {
		copies("key", spaces);
		for (const id of placed) storePlacementId(db, id, `placement-${id}`);
		waits({ stream: "notices", opType: "access_cleanup" });
		expect(waitingLines(read())).toEqual([
			`The removal of "Title of key" from Sam's laptop is waiting. ${ENDED} This device tries again on each sync.`,
		]);
		expect(read().devices[0]?.label).toBe("Incomplete");
	});

	it("says so of several removals", () => {
		for (const key of ["a", "b"]) {
			copies(key, ["work", "work"]);
			waits({ key, stream: "notices", opType: "access_cleanup" });
		}
		expect(waitingLines(read({ titles: false }))).toEqual([
			"2 changes from Sam's laptop in Work team are waiting, because this device has two copies of each memory. This device should no longer have the memories, because access to them ended.",
		]);
	});

	it("doesn't say that access ended when a memory only moved out of Local only", () => {
		copies("a", ["work", "work"]);
		copies("b", ["work", "work"]);
		waits({
			key: "a",
			stream: "notices",
			opType: "reassign_scope",
			reason: "copies_not_settled",
		});
		waits({ key: "b", stream: "notices", opType: "access_cleanup" });
		const why = "is waiting, because this device has two copies of this memory.";
		expect(waitingLines(read())).toEqual([
			`The removal of "Title of a" from Sam's laptop ${why}`,
			`The removal of "Title of b" from Sam's laptop ${why} ${ENDED}`,
		]);
	});
});

describe("a choice between copies", () => {
	it("no longer asks for a choice once one copy was picked", () => {
		copies("key", ["work", "old", "work"]);
		waits();
		setCopyAside(db, 2, STAMP);
		expect(read().devices[0]?.label).toBe("Waiting for your choice");
		setCopyAside(db, 3, STAMP);
		expect(read().devices[0]?.label).toBe("Incomplete");
		expect(waitingLines(read())[0]).toBe(
			`An update to "Title of key" from Sam's laptop is waiting. This device tries again on each sync.`,
		);
	});

	it("doesn't ask for a choice that would be refused, unless another one is possible", () => {
		copies("a", ["work", "old"]);
		copies("b", ["work", "old"]);
		waits({ key: "a" });
		const canChoose = (ids: readonly number[]) => ids.includes(3) && ids.length === 2;
		expect(read({ canChoose }).devices).toMatchObject([
			{ label: "Incomplete", needs_choice: false },
		]);
		waits({ key: "b" });
		expect(read({ canChoose }).devices).toMatchObject([
			{ label: "Waiting for your choice", needs_choice: true },
		]);
	});

	it("asks for a choice when an update waits beside a removal", () => {
		copies("key", ["work", "work"]);
		waits({ stream: "notices", opType: "access_cleanup" });
		waits();
		expect(read().devices).toMatchObject([{ label: "Waiting for your choice", count: 2 }]);
	});

	it("no longer asks for a choice once there is only one copy", () => {
		copies("key", ["work"]);
		waits();
		expect(read().devices[0]).toMatchObject({
			label: "Incomplete",
			spaces: [{ changes: [{ cause: "retry" }] }],
		});
	});
});

describe("what this device may not show", () => {
	const HIDDEN = { devices: [], hidden: 1 };

	it.each([
		["the Space that it is for", { stream: "space:secret" as ExchangeStream }, ["work", "old"]],
		["the Space of one of the copies", {}, ["work", "secret"]],
		["the Space of a removal's copy", { stream: "notices" as const }, ["secret"]],
		["one Space of a removal", { stream: "notices" as const }, ["work", "old", "secret"]],
		["the Space of a removal without a copy", { stream: "notices" as const }, []],
	])("only counts a change when it can't see %s", (_what, change, spaces) => {
		copies("key", spaces);
		waits(change);
		expect(read()).toEqual(HIDDEN);
		expect(isWaiting(read())).toBe(true);
		expect(waitingLines(read())).toEqual([
			"1 change is waiting in a Space not available on this device.",
		]);
	});

	it.each([
		["an update, once access ended", "upsert", endAccess],
		["a deletion, once access ended", "delete", endAccess],
		["a deletion, while access isn't known", "delete", () => {}],
		["an update, once the hidden copy was set aside", "upsert", () => setCopyAside(db, 3, STAMP)],
	])("shows a choice as if the hidden copy weren't there: %s", (_what, opType, settle) => {
		copies("key", ["work", "old"]);
		waits({ opType });
		const without = read();
		expect(without.devices[0]?.needs_choice).toBe(true);
		copies("key", ["secret"]);
		settle();

		const asked: Array<readonly number[]> = [];
		const canChoose = (ids: readonly number[]) => asked.push(ids) > 0;
		expect(read({ canChoose })).toEqual(without);
		expect(asked).toEqual([[1, 2]]);
		const visibleScopeIds = () => ["work", "old"];
		const options = { visibleScopeIds, deviceId: DEVICE };
		expect(readCopiesOfWaitingChoices(db, options)).toEqual([{ peer: PEER, ids: [1, 2] }]);
		expect(memoriesWaitingForAccess(db, options)).toEqual(new Set());
	});

	it("only counts an update while access to the Space of a third copy isn't known", () => {
		copies("key", ["work", "old", "secret"]);
		waits();
		waits({ key: "other", stream: "notices", opType: "access_cleanup" });
		copies("other", ["work", "old", "secret"]);
		copies("failed", ["work", "old", "secret"]);
		waits({ key: "failed", reason: "apply_failed" });
		const options = { visibleScopeIds: () => ["work", "old"], deviceId: DEVICE };
		expect(read()).toEqual({ devices: [], hidden: 3 });
		expect(readCopiesOfWaitingChoices(db, options)).toEqual([]);
		expect(memoriesWaitingForAccess(db, options)).toEqual(new Set(["key"]));

		endAccess();
		expect(read()).toMatchObject({ devices: [{ needs_choice: true }], hidden: 1 });
		// Without this device's ID, nothing shows that the access ended.
		expect(memoriesWaitingForAccess(db, { ...options, deviceId: undefined }).size).toBe(1);
	});

	it("doesn't show the title of a copy that is no longer in use", () => {
		copies("key", ["work", "old"], { active: 0 });
		waits();
		expect(waitingLines(read())[0]).toMatch(/^An update to a memory from /);
	});

	it("shows no titles unless the caller reads them", () => {
		copies("key", ["work", "old"]);
		waits();
		expect(waitingLines(read({ titles: false }))[0]).toMatch(/^An update to a memory from /);
	});

	it("leaves out a change from a device that is no longer paired", () => {
		copies("key", ["work", "old"]);
		waits({ peerDeviceId: "gone" });
		expect(read()).toEqual({ devices: [], hidden: 0 });
	});

	it("keeps control characters out of names and titles", () => {
		copies("key", ["work", "old"]);
		waits();
		db.prepare("UPDATE sync_peers SET name = ?").run("Sam\u001b[2J");
		db.prepare("UPDATE replication_scopes SET label = ?").run("Team\u0007");
		db.prepare("UPDATE memory_items SET title = ?").run("Title\u202e");
		expect(JSON.stringify(read())).not.toMatch(/\\u001b|\\u0007|\u202e/);
	});
});
