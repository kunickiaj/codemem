import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { noteExchangeWaiting } from "./exchange-waiting.js";
import { initTestSchema, insertTestPeer, insertTestSession } from "./test-utils.js";
import { listedChangeToken } from "./unapplied-changes.js";
import {
	dismissUnappliedChange,
	dismissUnlistedChanges,
	isIncomplete,
	readUnappliedChanges,
	unappliedLines,
} from "./unapplied-changes-status.js";

const FIRST = "2026-11-01T10:00:00.000Z";
const LATER = "2026-11-02T10:00:00.000Z";
const PEER = "peer-a";
const WILL_NOT_ARRIVE = "They will not arrive by themselves, and this version cannot fix that yet.";

let db: InstanceType<typeof Database>;
let changes = 0;

beforeEach(() => {
	db = new Database(":memory:");
	initTestSchema(db);
	insertTestPeer(db, PEER);
	db.prepare("UPDATE sync_peers SET name = 'Work laptop', pairing_instance_id = 'now'").run();
	for (const [id, label] of [
		["team", "Team notes"],
		["secret", "Secret Space"],
	])
		db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type,
			membership_epoch, status, created_at, updated_at)
			VALUES (?, ?, 'team', 'local', 0, 'active', ?, ?)`).run(id, label, FIRST, FIRST);
	changes = 0;
});

afterEach(() => db.close());

function copy(scope: string, title = "Release checklist"): number {
	return Number(
		db
			.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at,
				updated_at, visibility, active, metadata_json, import_key, scope_id, rev)
				VALUES (?, 'discovery', ?, 'body', ?, ?, 'shared', 1, '{}', 'key', ?, 1)`)
			.run(insertTestSession(db), title, FIRST, FIRST, scope).lastInsertRowid,
	);
}

function record({
	stream = "team",
	copies = [copy("team"), copy("team")],
	reason = "two_copies",
	pairing = "now",
	peer = PEER,
	since = FIRST,
	kind = "content",
} = {}): string {
	changes += 1;
	db.prepare(`INSERT INTO unapplied_changes (peer_device_id, pairing_instance, stream,
				change_token, kind, reason, path, copy_ids, first_seen_at, last_seen_at)
				VALUES (?, ?, ?, ?, ?, ?, 'pull', ?, ?, ?)`).run(
		peer,
		pairing,
		stream,
		`change-${changes}`,
		kind,
		reason,
		JSON.stringify(copies),
		since,
		since,
	);
	return everything().entries.at(-1)?.id ?? "";
}

const mark = (peer: string, since = new Date().toISOString()) =>
	db
		.prepare(`INSERT INTO unapplied_change_marks(peer_device_id, since) VALUES (?, ?)
			ON CONFLICT (peer_device_id) DO UPDATE SET since = excluded.since`)
		.run(peer, since);

const visible = (...scopes: string[]) => ({ visibleScopeIds: () => ["", ...scopes] });
const read = (...scopes: string[]) => readUnappliedChanges(db, visible(...scopes));
const everything = () => read("team", "secret");

it("says per device and Space what will not arrive, and since when", () => {
	record({ since: LATER });
	record({ since: FIRST });

	const report = everything();

	expect(report.devices).toEqual([
		{
			peer_device_id: PEER,
			name: "Work laptop",
			state: "incomplete",
			open: 2,
			seen: 0,
			more: false,
			spaces: [{ space_id: "team", label: "Team notes", open: 2, seen: 0, since: FIRST }],
			label: "Incomplete",
			message: `2 changes from Work laptop were not applied, because this device has two copies of the same memory. They will not arrive by themselves.`,
		},
	]);
	expect(isIncomplete(report)).toBe(true);
	expect(unappliedLines(report)).toEqual([
		report.devices[0]?.message,
		`  Team notes: 2 changes since ${FIRST}`,
	]);
});

it.each(["two_copies", "several_copies", "copies_not_settled", "unclear_move"])(
	"words one change that has two copies here: %s",
	(reason) => {
		record({ reason });

		// No promise that choosing a copy settles it, and none that nothing does.
		expect(everything().devices[0]?.message).toBe(
			"1 change from Work laptop was not applied, because this device has two copies of the same memory. It will not arrive by itself.",
		);
	},
);

it.each([
	["unclear_placement", "because this device can't tell which stored copy it was for"],
	["unreadable", "because this device could not read it"],
])("words one change that was %s", (reason, why) => {
	record({ reason });

	expect(everything().devices[0]?.message).toBe(
		`1 change from Work laptop was not applied, ${why}. It will not arrive by itself, and this version cannot fix that yet.`,
	);
});

it("says when a move that this device can't place goes through", () => {
	const oneCopy = () => record({ reason: "unclear_move", copies: [copy("team")] });
	oneCopy();
	expect(everything().devices[0]?.message).toBe(
		"1 change from Work laptop was not applied, because this device can't tell which stored copy it was for. It goes through once Work laptop sends a newer version.",
	);
	oneCopy();
	expect(everything().devices[0]?.message).toBe(
		"2 changes from Work laptop were not applied, because this device can't tell which stored copy they were for. They go through once Work laptop sends newer versions.",
	);
});

describe("a deletion", () => {
	const deletion = (reason: string, copies?: number[]) =>
		record({ kind: "deletion", reason, ...(copies && { copies }) });
	const message = () => everything().devices[0]?.message;

	it.each([
		["two_copies", "because this device has two copies of the same memory"],
		["several_copies", "because this device has two copies of the same memory"],
		["copies_not_settled", "because this device has two copies of the same memory"],
		["unclear_placement", "because this device can't tell which stored copy it was for"],
		["author_not_checked", "because this device could not check who wrote it"],
		["unreadable", "because this device could not read it"],
	])("has a sentence of its own when it was %s", (reason, why) => {
		deletion(reason);
		expect(message()).toBe(
			`1 deletion from Work laptop was not applied, ${why}. The memory is still on this device.`,
		);
		expect(everything().entries[0]?.kind).toBe("deletion");
	});

	it("doesn't say that a memory is here when no copy of it is in use", () => {
		const ids = [copy("team"), copy("team")];
		db.exec("UPDATE memory_items SET active = 0");
		deletion("two_copies", ids);
		expect(message()).toBe(
			"1 deletion from Work laptop was not applied, because this device has two copies of the same memory.",
		);
	});

	it("is told apart from other changes of the same device", () => {
		deletion("two_copies");
		deletion("copies_not_settled");
		record({ reason: "unreadable" });
		expect(message()).toBe(
			"1 change from Work laptop was not applied, because this device could not read it. It will not arrive by itself, and this version cannot fix that yet. 2 deletions from Work laptop were not applied, because this device has two copies of the same memory. The memories are still on this device.",
		);
		mark(PEER);
		expect(message()).toMatch(/^At least 1 change from .* 2 deletions from/);
	});

	it("says that there are more when only deletions are listed", () => {
		deletion("two_copies");
		mark(PEER);
		expect(message()).toBe(
			"At least 1 deletion from Work laptop was not applied, because this device has two copies of the same memory. The memories are still on this device.",
		);
	});
});

it("names the two copies once, however a change ran into them", () => {
	record({ reason: "two_copies" });
	record({ reason: "several_copies" });
	expect(everything().devices[0]?.message).toContain(
		"2 changes from Work laptop were not applied, because this device has two copies of the same memory.",
	);
});

it("doesn't say that a change whose author could not be checked stays away", () => {
	record({ reason: "author_not_checked" });
	expect(everything().devices[0]?.message).toBe(
		"1 change from Work laptop was not applied, because this device could not check who wrote it.",
	);
});

it("doesn't say that a memory that came without its text stays away", () => {
	record({ reason: "without_text" });
	expect(everything().devices[0]?.message).toBe(
		"1 change from Work laptop was not applied, because it arrived without a title or text.",
	);
});

it.each(["author_not_checked", "without_text"])(
	"names no single cause for a device whose changes have several (%s)",
	(reason) => {
		record({ reason });
		record({ reason: "unclear_move" });
		expect(everything().devices[0]?.message).toBe(
			"2 changes from Work laptop were not applied, for more than one reason.",
		);
	},
);

it("names a change by the title of a copy that the caller can read", () => {
	const ids = [copy("team", "Unreadable"), copy("team", "Release \u001b[2Jchecklist")];
	record({ copies: ids, kind: "deletion" });

	const report = readUnappliedChanges(db, {
		...visible("team"),
		titleOf: (id) => (id === ids[0] ? null : "Release \u001b[2Jchecklist"),
	});

	expect(report.entries).toMatchObject([
		{ space_label: "Team notes", kind: "deletion", title: "Release [2Jchecklist" },
	]);
	expect(everything().entries[0]?.title).toBeNull();
});

it.each([
	["the Space the change named", { stream: "secret" }, ["team"]],
	["the Space of one stored copy", { stream: "team" }, ["team"]],
	["every Space of a change that named none", { stream: "" }, []],
])("gives only one number when access ends to %s", (_case, { stream }, stillVisible) => {
	const id = record({ stream, copies: [copy("secret", "Hidden title"), copy("secret")] });
	expect(everything().entries).toHaveLength(1);

	const report = read(...stillVisible);

	expect(report).toEqual({
		devices: [],
		earlier: [],
		entries: [],
		hidden: { count: 1, more: false },
		more: false,
	});
	expect(isIncomplete(report)).toBe(true);
	expect(unappliedLines(report)).toEqual([
		"1 change was not applied in Spaces not available on this device. It will not arrive by itself, and this version cannot fix that yet.",
	]);
	expect(JSON.stringify(report)).not.toMatch(/secret|Hidden title|deletion|two_copies|2026-/i);
	expect(dismissUnappliedChange(db, id, visible(...stillVisible))).toBe(false);
	expect(everything().entries[0]?.dismissed_at).toBeNull();
});

it("hides a change whose request named a Space that is hidden now", () => {
	record({ stream: "secret", copies: [copy("team"), copy("team")] });

	expect(read("team")).toMatchObject({ devices: [], entries: [], hidden: { count: 1 } });
});

it("places a change that named no Space by its copies", () => {
	record({ stream: "", copies: [copy("team"), copy("team")] });
	record({ stream: "", copies: [copy("team"), copy("secret")] });

	expect(everything().devices[0]?.spaces).toMatchObject([
		{ space_id: "team", label: "Team notes", open: 1 },
		{ space_id: null, label: null, open: 1 },
	]);
	expect(unappliedLines(everything())).toContain(`  More than one Space: 1 change since ${FIRST}`);
});

it("hides a change that named no Space once a copy it involved is gone", () => {
	const ids = [copy("team"), copy("team")];
	record({ stream: "", copies: ids });

	db.prepare("DELETE FROM memory_items WHERE id = ?").run(ids[0]);

	expect(everything()).toMatchObject({ entries: [], hidden: { count: 1 } });
});

it("keeps changes from an earlier pairing apart from the current one", () => {
	record({ pairing: "before" });
	record({ peer: "removed-peer" });

	const report = everything();

	expect(report.devices).toEqual([]);
	expect(isIncomplete(report)).toBe(false);
	expect(report.earlier.map((device) => device.name)).toEqual(["Work laptop", "removed-peer"]);
	expect(unappliedLines(report)[0]).toMatch(/^From an earlier pairing: 1 change from Work laptop/);
	expect(report.entries.map((entry) => entry.earlier_pairing)).toEqual([true, true]);
});

it("ends the warning for changes marked as seen, without calling the device synced", () => {
	const ids = [record(), record()];

	expect(dismissUnappliedChange(db, ids[0] as string, visible("team"))).toBe(true);
	expect(everything().devices[0]).toMatchObject({ state: "incomplete", open: 1, seen: 1 });
	expect(dismissUnappliedChange(db, ids[1] as string, visible("team"))).toBe(true);

	const report = everything();
	expect(isIncomplete(report)).toBe(false);
	expect(report.devices[0]).toMatchObject({
		state: "seen",
		label: "Last sync worked, 2 changes were never applied",
		message: "2 changes from Work laptop were never applied.",
	});
	expect(unappliedLines(report)[1]).toBe(`  Team notes: 2 changes since ${FIRST}, marked as seen`);
	expect(dismissUnappliedChange(db, "000000000000", visible("team"))).toBe(false);
});

it("shows the same for a device whatever it has in Spaces hidden now", () => {
	const shown = record();
	const alone = everything().devices;
	const hidden = record({ stream: "secret", copies: [copy("secret")], reason: "unclear_move" });

	expect(read("team").devices).toEqual(alone);
	expect(read("team").hidden.count).toBe(1);

	for (const id of [shown, hidden]) dismissUnappliedChange(db, id, visible("team", "secret"));
	const report = read("team");
	expect(report.hidden.count).toBe(0);
	expect(report.devices[0]?.label).toBe("Last sync worked, 1 change was never applied");
});

it("says there may be more hidden changes than it counts", () => {
	record({ stream: "secret", copies: [copy("secret")] });
	mark("another-peer");

	expect(read("team").hidden).toEqual({ count: 1, more: true });
});

it("warns about changes that are not listed until that is marked as seen", () => {
	mark(PEER);

	expect(everything().devices[0]).toMatchObject({
		state: "incomplete",
		more: true,
		message: `Some changes from Work laptop were not applied, and are not listed. ${WILL_NOT_ARRIVE}`,
	});
	const listed = record();
	expect(everything().devices[0]?.message).toMatch(/^At least 1 change from Work laptop was not/);

	const all = visible("team");
	expect(dismissUnlistedChanges(db, "another-peer", all)).toBe(false);
	expect(dismissUnlistedChanges(db, "", all)).toBe(false);
	expect(dismissUnlistedChanges(db, PEER, all)).toBe(true);
	expect(dismissUnlistedChanges(db, PEER, all)).toBe(false);
	expect(everything().devices[0]).toMatchObject({ more: false, state: "incomplete", open: 1 });
	dismissUnappliedChange(db, listed, visible("team"));
	expect(everything().devices[0]?.label).toBe("Last sync worked, some changes were never applied");
});

it("says when more devices had changes than the record keeps", () => {
	db.prepare("UPDATE unapplied_change_marks SET since = ? WHERE peer_device_id = ''").run(FIRST);

	const report = everything();

	expect(report.more).toBe(true);
	expect(isIncomplete(report)).toBe(true);
	expect(unappliedLines(report)).toEqual([
		"More devices had changes that were not applied than the record keeps.",
	]);
	expect(dismissUnlistedChanges(db, "", visible("team"))).toBe(true);
	expect(isIncomplete(everything())).toBe(false);
});

it("reports nothing for a store without changes", () => {
	const report = everything();

	expect(report).toEqual({
		devices: [],
		earlier: [],
		entries: [],
		hidden: { count: 0, more: false },
		more: false,
	});
	expect(unappliedLines(report)).toEqual([]);
});

it("names entries without showing where hidden rows fall between them", () => {
	record();
	const hidden = record({ stream: "secret", copies: [copy("secret")] });
	record();

	const ids = read("team").entries.map((entry) => entry.id);

	expect(ids).toHaveLength(2);
	for (const id of ids) expect(id).toMatch(/^[0-9a-f]{12}$/);
	expect(ids).not.toContain(hidden);
	expect(dismissUnappliedChange(db, hidden, visible("team"))).toBe(false);
});

it("asks for access inside the transaction that reads and dismisses", () => {
	const id = record();
	const during: boolean[] = [];
	const options = {
		visibleScopeIds: () => {
			during.push(db.inTransaction);
			return ["team"];
		},
	};

	readUnappliedChanges(db, options);
	dismissUnappliedChange(db, id, options);

	expect(during).toEqual([true, true]);
});

it("asks for no access while no change is listed", () => {
	mark(PEER);
	const visibleScopeIds = () => {
		throw new Error("not needed");
	};

	expect(readUnappliedChanges(db, { visibleScopeIds }).devices).toHaveLength(1);
});

it("keeps a warning from an earlier pairing off the current one", () => {
	mark(PEER, "2020-01-01T00:00:00.000Z");

	const report = everything();

	expect(report.devices).toEqual([]);
	expect(report.earlier).toMatchObject([{ name: "Work laptop", more: true }]);
	expect(isIncomplete(report)).toBe(false);
});

it("hides a change once a recorded copy is gone, whatever Space its request named", () => {
	const ids = [copy("team"), copy("secret")];
	record({ copies: ids });

	db.prepare("DELETE FROM memory_items WHERE id = ?").run(ids[1]);

	expect(read("team")).toMatchObject({ entries: [], devices: [], hidden: { count: 1 } });
});

it("doesn't name a device by its warning when its changes are all in hidden Spaces", () => {
	const id = record({ stream: "secret", copies: [copy("secret")] });
	mark(PEER);

	const report = read("team");

	expect(report).toMatchObject({ devices: [], earlier: [], hidden: { count: 1, more: true } });
	expect(dismissUnlistedChanges(db, PEER, visible("team"))).toBe(false);

	dismissUnappliedChange(db, id, visible("team", "secret"));
	expect(isIncomplete(read("team"))).toBe(true);
	expect(unappliedLines(read("team"))).toEqual([
		"More changes were not applied and are not listed. They will not arrive by themselves, and this version cannot fix that yet.",
	]);
});

it("keeps counting a change that was marked as seen in its Space's total", () => {
	const first = record();
	record();

	dismissUnappliedChange(db, first, visible("team"));

	expect(unappliedLines(everything())[1]).toBe(
		`  Team notes: 2 changes since ${FIRST}, 1 marked as seen`,
	);
});

describe("a listed removal that the exchange still tries again", () => {
	const waits = ({ opId = "op-1", peerDeviceId = PEER } = {}) =>
		noteExchangeWaiting(db, {
			peerDeviceId,
			stream: "space:team",
			memoryKey: "key",
			opId,
			opType: "delete",
			reason: "two_copies",
		});
	/** Lists a removal with this ID the way sync does. */
	function list(opId: string, options: Parameters<typeof record>[0] = {}) {
		record({ kind: "deletion", ...options });
		db.prepare("UPDATE unapplied_changes SET change_token = ? WHERE change_token = ?").run(
			listedChangeToken(opId),
			`change-${changes}`,
		);
	}

	it("counts only as waiting, and is listed again once nothing tries it", () => {
		list("op-1");
		list("op-2");
		waits();

		expect(everything()).toMatchObject({ devices: [{ open: 1 }], hidden: { count: 0 } });

		db.prepare("DELETE FROM exchange_waiting").run();
		expect(everything()).toMatchObject({ devices: [{ open: 2 }] });
	});

	it.each([
		["another change waits", {}, { opId: "op-2" }],
		["the change waits from another device", {}, { peerDeviceId: "peer-b" }],
		["it was listed under an earlier pairing", { pairing: "before" }, {}],
	])("stays listed when %s", (_when, listed, waiting) => {
		insertTestPeer(db, "peer-b");
		list("op-1", listed);
		waits(waiting);

		expect(everything().entries).toHaveLength(1);
	});

	it("isn't counted among the hidden ones, and its device isn't named by a warning", () => {
		list("op-1", { stream: "secret", copies: [copy("secret")] });
		waits();
		mark(PEER);

		expect(read("team")).toMatchObject({ devices: [], hidden: { count: 0, more: true } });
	});

	it("keeps its device's own warning", () => {
		list("op-1");
		waits();
		mark(PEER);

		expect(everything()).toMatchObject({ devices: [{ peer_device_id: PEER, more: true }] });
	});

	it("is listed in a store from before changes could wait", () => {
		list("op-1");
		db.exec("DROP TABLE exchange_waiting");

		expect(everything().entries).toHaveLength(1);
	});
});
