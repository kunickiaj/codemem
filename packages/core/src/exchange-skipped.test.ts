/* What is stored with a change that the copies here leave out, and whether they still block it. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setCopyAside } from "./copies-set-aside.js";
import { readDeviceAnswers } from "./device-answers.js";
import { applySpacePage, newApplyPace } from "./exchange-apply.js";
import { startExchange } from "./exchange-log.js";
import {
	type ExchangeReading,
	forgetExchangePositions,
	isReadAgain,
	markReadAgain,
	openExchangeStream,
	spaceStream,
} from "./exchange-positions.js";
import { addReadAgainSchema } from "./exchange-schema.js";
import { noteReadAgain, skippedChangeIsFree } from "./exchange-skipped.js";
import { applyRowsPage } from "./exchange-start-apply.js";
import { countStart, nextStartOverStep, saveStart } from "./exchange-start-reading.js";
import { readPairingInstanceId } from "./pairing-instance.js";
import { recordProjectBoundaryMigration } from "./project-boundary-migration-records.js";
import { applyReplicationOps } from "./sync-replication.js";
import { pairedSender, pairedSnapshotSender } from "./test-utils.js";
import {
	AUTHOR,
	at,
	type Db,
	ELSEWHERE,
	hold,
	KEY,
	LOCAL,
	left,
	NAMED,
	OWN,
	openSharingStore,
} from "./two-copies-test-fixtures.js";
import type { SyncMemorySnapshotItem } from "./types.js";
import {
	memoryToken,
	noteUnappliedOp,
	noteUnappliedSnapshotItem,
	recordingUnappliedWithin,
} from "./unapplied-changes.js";

/** An ID that names no creator, as early releases made them. */
const OLD_ID = "an-old-id";
/** A Space that only this device is in. */
const MINE = "space-mine";

let db: Db;
let made = 0;

beforeEach(async () => {
	db = await openSharingStore();
	startExchange(db);
});
afterEach(() => db.close());

function open(sender = AUTHOR): ExchangeReading {
	const pairingInstanceId = readPairingInstanceId(db, sender) ?? "";
	const of = { peerDeviceId: sender, stream: spaceStream(NAMED), pairingInstanceId };
	const opened = openExchangeStream(db, of, {
		writerLogId: "log",
		acceptFilterHash: "a".repeat(64),
	});
	return { ...of, ...opened, deviceAnswers: readDeviceAnswers(db) };
}

const inbound = (sender = AUTHOR) => ({
	peerDeviceId: sender,
	pinnedFingerprint: pairedSender(db, sender).admittedFingerprint,
});

function change(key: string, type: "upsert" | "delete", rev = 4) {
	return {
		op_id: `op-${++made}`,
		entity_type: "memory_item" as const,
		entity_id: key,
		op_type: type,
		payload_json: JSON.stringify({
			kind: "discovery",
			title: "from the peer",
			body_text: "text",
			visibility: "shared",
			scope_id: NAMED,
			origin_device_id: AUTHOR,
			active: type === "upsert" ? 1 : 0,
			deleted_at: type === "upsert" ? null : at(rev),
			...(type === "delete" && { inactive_kind: "deleted" }),
		}),
		clock_rev: rev,
		clock_updated_at: at(rev),
		clock_device_id: AUTHOR,
		device_id: AUTHOR,
		created_at: at(rev),
		scope_id: NAMED,
	};
}

function send(op: ReturnType<typeof change>, sender = AUTHOR) {
	const applied = applySpacePage(db, {
		reading: open(sender),
		page: { ops: [op], positions: [{ after: 1, kind: "position", value: op.op_id }] },
		localDeviceId: LOCAL,
		options: { ...pairedSender(db, sender), inboundScopeValidation: inbound(sender) },
		pace: newApplyPace(),
	});
	return applied;
}

const sendRow = (op: ReturnType<typeof change>, { others = false } = {}) =>
	applyRowsPage(db, {
		reading: open(),
		localDeviceId: LOCAL,
		direct: true,
		step: { others, mark: "mark" },
		answer: {
			items: [op as unknown as SyncMemorySnapshotItem],
			next: null,
		},
		options: pairedSnapshotSender(db, LOCAL, AUTHOR),
	});

const isFree = (sender = AUTHOR) =>
	skippedChangeIsFree(db, { reading: open(sender), sender: inbound(sender) });
const remove = (id: number) => db.prepare("DELETE FROM memory_items WHERE id = ?").run(id);
const row = () =>
	db
		.prepare("SELECT reason, copies_state AS state, copy_ids AS copies FROM unapplied_changes")
		.all() as Array<{ reason: string; state: string | null; copies: string }>;

/** An entry of the list, as one that was left out for two copies. */
const list = (key: string, copy: number, sender = AUTHOR) =>
	db
		.prepare(`INSERT INTO unapplied_changes(peer_device_id, pairing_instance, stream,
				change_token, key_token, kind, reason, path, copy_ids, first_seen_at, last_seen_at)
			VALUES (?, ?, ?, 'change', ?, 'update', 'two_copies', 'incremental', ?, ?, ?)`)
		.run(
			sender,
			readPairingInstanceId(db, sender),
			NAMED,
			memoryToken(key),
			JSON.stringify([copy]),
			at(1),
			at(1),
		);

describe("schema step 59", () => {
	it("adds its columns to an earlier store, keeps its rows and can run again", () => {
		hold(db, { title: "stale", space: MINE }, OLD_ID);
		send(change(OLD_ID, "upsert"));
		db.exec("ALTER TABLE unapplied_changes DROP COLUMN copies_state");
		db.exec("ALTER TABLE unapplied_changes DROP COLUMN version_token");
		db.exec("ALTER TABLE exchange_positions DROP COLUMN start_kind");
		db.exec("ALTER TABLE exchange_starts DROP COLUMN read_again_at");
		addReadAgainSchema(db);
		addReadAgainSchema(db);

		expect(row()).toEqual([
			{ reason: "copy_in_unshared_space", state: null, copies: expect.any(String) },
		]);
		expect(isReadAgain(db, open(), { others: false })).toBe(false);
	});
});

describe("a change left out for a copy in a Space that isn't shared", () => {
	it("is free once the copy is gone, and not before", () => {
		const blocking = hold(db, { title: "stale", space: MINE }, OLD_ID);
		send(change(OLD_ID, "upsert"));
		expect(row()).toEqual([
			{
				reason: "copy_in_unshared_space",
				state: expect.stringMatching(/^[0-9a-f]{64}$/),
				copies: JSON.stringify([blocking]),
			},
		]);
		expect(isFree()).toBe(false);

		remove(blocking);
		expect(isFree()).toBe(true);
	});

	it("is free once the copy is in a Space that the sender may write", () => {
		const blocking = hold(db, { title: "stale", space: MINE }, OLD_ID);
		send(change(OLD_ID, "upsert"));
		db.prepare("UPDATE memory_items SET scope_id = ? WHERE id = ?").run(ELSEWHERE, blocking);

		expect(isFree()).toBe(true);
	});

	it("isn't free while one of two such copies is left", () => {
		const first = hold(db, { title: "stale", space: MINE }, OLD_ID);
		hold(db, { title: "stale too", space: MINE }, OLD_ID);
		send(change(OLD_ID, "upsert"));
		remove(first);

		expect(isFree()).toBe(false);
	});

	it("counts for its own peer and pairing only", () => {
		const blocking = hold(db, { title: "stale", space: MINE }, OLD_ID);
		send(change(OLD_ID, "upsert"));
		remove(blocking);
		expect(isFree(OWN)).toBe(false);
		db.prepare("UPDATE unapplied_changes SET peer_device_id = ?").run(OWN);
		expect(isFree()).toBe(false);
		db.prepare("UPDATE unapplied_changes SET peer_device_id = ?").run(AUTHOR);
		expect(isFree()).toBe(true);

		db.exec("UPDATE unapplied_changes SET pairing_instance = 'before'");
		expect(isFree()).toBe(false);
	});

	it("isn't free for a sender that is no longer paired as it was admitted", () => {
		hold(db, { title: "stale", space: MINE }, OLD_ID);
		send(change(OLD_ID, "upsert"));
		const reading = open();
		db.exec("UPDATE unapplied_changes SET copies_state = NULL");

		expect(
			skippedChangeIsFree(db, {
				reading,
				sender: { peerDeviceId: AUTHOR, pinnedFingerprint: "another" },
			}),
		).toBe(false);
	});
});

describe("a change left out for more than one copy", () => {
	it("is free once one copy is left, and not before", () => {
		hold(db, { title: "one" }, OLD_ID);
		const second = hold(db, { title: "two" }, OLD_ID);
		send(change(OLD_ID, "delete"));
		expect(row()).toHaveLength(1);
		expect(isFree()).toBe(false);

		remove(second);
		expect(isFree()).toBe(true);
	});

	it("takes a copy that was set aside as settled only from the memory's author", () => {
		for (const sender of [AUTHOR, OWN]) {
			db.exec("DELETE FROM unapplied_changes; DELETE FROM memory_items");
			hold(db, { title: "one" });
			const second = hold(db, { title: "two" });
			list(KEY, second, sender);
			expect(isFree(sender)).toBe(false);
			setCopyAside(db, second, at(5));
			expect(isFree(sender)).toBe(sender === AUTHOR);
		}
	});
});

describe("a change left out for two copies that were forgotten", () => {
	it("is free once one of them is gone, and brings none of them back", () => {
		const kept = hold(db, { title: "forgotten" }, OLD_ID);
		const second = hold(db, { title: "forgotten too" }, OLD_ID);
		db.prepare("UPDATE memory_items SET active = 0, deleted_at = ?, updated_at = ?, rev = 5").run(
			at(5),
			at(5),
		);
		list(OLD_ID, kept);
		expect(isFree()).toBe(false);

		remove(second);
		expect(isFree()).toBe(true);
		markReadAgain(db, open());
		sendRow(change(OLD_ID, "upsert"));
		expect(left(db)).toMatch(/^nothing/);
	});
});

describe("the state of the copies", () => {
	it("doesn't ask twice for the same copies once a start was saved", () => {
		const blocking = hold(db, { title: "stale", space: MINE }, OLD_ID);
		send(change(OLD_ID, "upsert"));
		remove(blocking);
		const from = { reading: open(), sender: inbound() };
		expect(() => noteReadAgain(db, from)).toThrow("exchange_position_transaction_required");
		db.transaction(() => noteReadAgain(db, from))();

		expect(isFree()).toBe(false);
	});

	it("is kept when today's sync lists the same change again", () => {
		for (const title of ["one", "two"]) hold(db, { title }, OLD_ID);
		const op = change(OLD_ID, "delete");
		send(op);
		const before = row();
		db.exec("UPDATE unapplied_changes SET last_seen_at = 'before'");
		applyReplicationOps(db, [op], LOCAL, undefined, {
			...pairedSender(db, AUTHOR),
			inboundScopeValidation: inbound(),
			unappliedStream: NAMED,
		});

		expect(db.prepare("SELECT last_seen_at FROM unapplied_changes").pluck().all()).not.toEqual([
			"before",
		]);
		expect(row()).toEqual(before);
	});

	it("is renewed when the same change is listed again", () => {
		const first = hold(db, { title: "stale", space: MINE }, OLD_ID);
		const op = change(OLD_ID, "upsert");
		send(op);
		const before = row();
		const second = hold(db, { title: "stale too", space: MINE }, OLD_ID);
		remove(first);
		send(op);

		expect(row()).toHaveLength(1);
		expect(row()[0]?.state).not.toBe(before[0]?.state);
		expect(JSON.parse(row()[0]?.copies ?? "")).toEqual([second]);
	});
});

describe("how often a start is asked for", () => {
	const HOUR_MS = 60 * 60 * 1000;
	const next = (
		hour: number,
		position: string | null = "position",
		others: string | null = null,
	) => {
		const reading = open();
		const saved = {
			...reading,
			position,
			olderCursor: null,
			snapshotPage: null,
			snapshotOthersPage: others,
			lookAhead: null,
		};
		const now = new Date(Date.parse(at(1)) + hour * HOUR_MS);
		const step = nextStartOverStep(db, reading, saved, {
			direct: true,
			now,
			readAgainFrom: inbound(),
		});
		// As a pass does once it has saved the start.
		if (step?.step === "start" && !step.again) countStart(db, reading, now);
		return step;
	};
	beforeEach(() => {
		const blocking = hold(db, { title: "stale", space: MINE }, OLD_ID);
		send(change(OLD_ID, "upsert"));
		remove(blocking);
	});

	it("is once in a day, which leaves the peer's other starts unused", () => {
		const hours = Array.from({ length: 50 }, (_, hour) => hour).filter((hour) => next(hour));
		expect(hours).toEqual([0, 24, 48]);
	});

	it("doesn't make another start wait", () => {
		for (const hour of [0, 1, 3]) expect(next(hour, null)).toEqual({ step: "start" });
		for (const day of [2, 3, 4]) expect(next(day * 24)).toEqual({ step: "start", again: true });

		expect(next(4 * 24, null)).toEqual({ step: "start" });
	});

	it("comes before rows from other devices, which can wait for long", () => {
		const others = JSON.stringify(["mark", "page"]);
		expect(next(0, "position", others)).toEqual({ step: "start", again: true });
		expect(next(1, "position", others)).toMatchObject({ step: "rows", others: true });
	});

	it("is not within a day of a start for another reason", () => {
		expect(next(0, null)).toEqual({ step: "start" });
		expect(next(23)).toBeNull();
		expect(next(24)).toEqual({ step: "start", again: true });
	});
});

function listDeletion(as: Partial<ReturnType<typeof change>> = {}) {
	hold(db, { title: "one" }, OLD_ID);
	hold(db, { title: "two" }, OLD_ID);
	send({ ...change(OLD_ID, "delete"), ...as });
	expect(left(db)).toMatch(/^one \+ two, /);
}

describe("a row that no longer says that it deletes a memory whose deletion is listed", () => {
	/** As early releases wrote it, which is other text for the same time. */
	const earlyTime = (rev: number) => at(rev).replace("Z", "+00:00");
	const sendInactive = (deletion: ReturnType<typeof change>) => {
		markReadAgain(db, open());
		const payload = { ...JSON.parse(deletion.payload_json), inactive_kind: "inactive" };
		sendRow({ ...deletion, payload_json: JSON.stringify(payload) });
	};

	it.each([at(4), earlyTime(4)])("leaves the copies when it is what is listed (%s)", (time) => {
		listDeletion({ clock_updated_at: time });
		sendInactive({ ...change(OLD_ID, "delete"), clock_updated_at: time });
		expect(left(db)).toMatch(/^one \+ two, /);
	});

	it.each([
		["a later version", { clock_rev: 5 }],
		["another spelling of the time", { clock_updated_at: earlyTime(4) }],
		["a version by another device", { clock_device_id: OWN }],
	])("removes them when it is %s", (_name, other) => {
		listDeletion();
		sendInactive({ ...change(OLD_ID, "delete"), ...other });
		expect(left(db)).toMatch(/^nothing/);
	});

	it.each([
		["takes a copy beside one in another shared Space, as its deletion would", "deletion", /^two/],
		[
			"leaves both when nothing showed that it was a deletion",
			"backfill:deletion",
			/^one \+ two, /,
		],
		["leaves both when an earlier move repeated it", "rescoped:backfill:deletion", /^one \+ two, /],
	])("%s", (_name, op_id, result) => {
		const key = KEY.replace(
			Buffer.from(AUTHOR).toString("base64url"),
			Buffer.from(OWN).toString("base64url"),
		);
		hold(db, { title: "one" }, key);
		const second = hold(db, { title: "two" }, key);
		const deletion = { ...change(key, "delete"), op_id };
		send(deletion);
		expect(left(db)).toBe("one + two, copies_not_settled");
		db.prepare("UPDATE memory_items SET scope_id = ? WHERE id = ?").run(ELSEWHERE, second);
		sendInactive(deletion);
		expect(left(db)).toMatch(result);
	});

	it.each([
		["leaves both", "inactive", /^one \+ two, /],
		["takes the one in its Space", "deleted", /^two/],
	])("%s when it was listed as a row that said %s", (_name, inactive_kind, result) => {
		for (const title of ["one", "two"]) hold(db, { title });
		const item = change(KEY, "delete");
		const payload = { ...JSON.parse(item.payload_json), inactive_kind };
		const { op_id: _, ...listed } = { ...item, payload_json: JSON.stringify(payload) };
		const source = { peerDeviceId: AUTHOR, stream: NAMED, path: "snapshot" as const };
		db.transaction(() =>
			recordingUnappliedWithin(
				db,
				() => noteUnappliedSnapshotItem(db, source, listed, "copies_not_settled"),
				{ isWaiting: () => false },
			),
		)();
		db.prepare("UPDATE memory_items SET scope_id = ? WHERE title = 'two'").run(ELSEWHERE);
		sendInactive(item);
		expect(left(db)).toMatch(result);
	});

	it("removes them when the entry is from before the version was kept", () => {
		listDeletion();
		db.exec("UPDATE unapplied_changes SET version_token = NULL");
		sendInactive(change(OLD_ID, "delete"));
		expect(left(db)).toMatch(/^nothing/);
	});
});

describe("a row that deletes a memory whose deletion is listed", () => {
	it("leaves the copies in a start over for what was left out", () => {
		listDeletion();
		markReadAgain(db, open());
		sendRow(change(OLD_ID, "delete"));

		expect(left(db)).toMatch(/^one \+ two, /);
	});

	it.each([
		["that is a normal one", () => undefined],
		["of an unknown kind", () => db.exec("UPDATE exchange_positions SET start_kind = 'other'")],
		[
			"that another reason made a normal one",
			() => {
				markReadAgain(db, open());
				forgetExchangePositions(db, { peerDeviceId: AUTHOR });
			},
		],
	])("removes them in a start over %s", (_name, set) => {
		listDeletion();
		open();
		set();
		sendRow(change(OLD_ID, "delete"));

		expect(left(db)).toMatch(/^nothing/);
	});

	describe("and comes from another device", () => {
		const started = { mark: "new", removals_from: "from", page: "own", others_page: "others" };
		const pendingFrom = (kind: string | null) =>
			db
				.prepare("UPDATE exchange_positions SET snapshot_others_page = ?, start_kind = ?")
				.run(JSON.stringify(["mark", "page"]), kind);
		const readAgain = () => {
			saveStart(db, open(), started, { readAgainFrom: inbound() });
			db.exec("UPDATE exchange_positions SET look_ahead = NULL");
		};

		it.each([null, "read_again_own_rows"])(
			"removes them while those rows are pending from a normal start over (%s)",
			(kind) => {
				listDeletion();
				open();
				pendingFrom(kind);
				readAgain();
				sendRow(change(OLD_ID, "delete"));
				expect(left(db)).toMatch(/^one \+ two, /);
				sendRow(change(OLD_ID, "delete"), { others: true });

				expect(left(db)).toMatch(/^nothing/);
			},
		);

		it.each(["nothing is pending", "they are pending from a start over like this"])(
			"leaves them when %s",
			(pending) => {
				listDeletion();
				open();
				if (pending !== "nothing is pending") pendingFrom("read_again");
				readAgain();
				sendRow(change(OLD_ID, "delete"), { others: true });

				expect(left(db)).toMatch(/^one \+ two, /);
			},
		);
	});

	it("removes the copy that is left once the copies are settled", () => {
		listDeletion();
		markReadAgain(db, open());
		db.exec("DELETE FROM memory_items WHERE title = 'two'");
		sendRow(change(OLD_ID, "delete"));

		expect(left(db)).toMatch(/^nothing/);
	});

	it("removes both copies of a memory whose own deletion isn't listed", () => {
		listDeletion();
		for (const title of ["other", "other too"]) hold(db, { title }, "another-old-id");
		markReadAgain(db, open());
		sendRow(change("another-old-id", "delete"));

		expect(left(db)).toMatch(/^one \+ two, /);
	});
});

describe("a listed deletion whose copies are unclear for another reason now", () => {
	let op: ReturnType<typeof change>;
	/** The copy that was in the way is in the deletion's Space now, beside the other one. */
	beforeEach(() => {
		hold(db, { title: "one" }, OLD_ID);
		const blocking = hold(db, { title: "two", space: MINE }, OLD_ID);
		op = change(OLD_ID, "delete");
		send(op);
		expect(left(db)).toBe("one + two, copy_in_unshared_space");
		db.prepare("UPDATE memory_items SET scope_id = ? WHERE id = ?").run(NAMED, blocking);
		expect(isFree()).toBe(true);
	});

	it("is listed for that reason when it is left out again, and its row leaves the copies", () => {
		markReadAgain(db, open());
		send(op);
		expect(left(db)).toBe("one + two, copies_not_settled");
		sendRow(op);

		expect(left(db)).toBe("one + two, copies_not_settled");
		expect(isFree()).toBe(false);
	});

	it("keeps its copies when only the row arrives, as from a pruned log", () => {
		markReadAgain(db, open());
		sendRow(op);

		expect(left(db)).toMatch(/^one \+ two, /);
		expect(isFree()).toBe(false);
	});

	it("keeps its reason when it could not be applied for one that isn't about copies", () => {
		send(op);
		const source = { peerDeviceId: AUTHOR, stream: NAMED, path: "pull" as const };
		db.transaction(() =>
			recordingUnappliedWithin(db, () => noteUnappliedOp(db, source, op, "failed_repeatedly"), {
				isWaiting: () => false,
			}),
		)();
		expect(left(db)).toBe("one + two, copies_not_settled");
		markReadAgain(db, open());
		sendRow(op);

		expect(left(db)).toBe("one + two, copies_not_settled");
	});

	it("is taken from the row once one copy is left", () => {
		send(op);
		db.exec("DELETE FROM memory_items WHERE title = 'two'");
		expect(isFree()).toBe(true);
		markReadAgain(db, open());
		sendRow(op);

		expect(left(db)).toMatch(/^nothing/);
	});

	it("keeps a copy beside one that came into a Space that isn't shared", () => {
		send(op);
		db.prepare("UPDATE memory_items SET scope_id = ? WHERE title = 'two'").run(MINE);
		markReadAgain(db, open());
		sendRow(op);

		expect(left(db)).toMatch(/^one \+ two, /);
	});
});

it("keeps a deletion listed while the only copy is in a Space that isn't shared", () => {
	hold(db, { title: "unshared", space: MINE }, OLD_ID);
	send(change(OLD_ID, "delete"));
	markReadAgain(db, open());
	sendRow(change(OLD_ID, "delete"));

	expect(left(db)).toBe("unshared, copy_in_unshared_space");
});

it("takes the author's deletion when the other copy was set aside in a Space that isn't shared", () => {
	hold(db, { title: "one" });
	const second = hold(db, { title: "set aside", space: MINE });
	list(KEY, second);
	db.exec("UPDATE unapplied_changes SET kind = 'deletion'");
	setCopyAside(db, second, at(5));
	markReadAgain(db, open());
	sendRow(change(KEY, "delete"));

	expect(left(db)).toMatch(/^set aside/);
});

describe("a row for a listed deletion does what the deletion would do as a change now", () => {
	const nameOf = (device: string) => Buffer.from(device).toString("base64url");
	const IDS = { author: KEY, own: KEY.replace(nameOf(AUTHOR), nameOf(OWN)), old: OLD_ID };
	const PLACES = {
		"one copy": [{}],
		"two copies": [{}, {}],
		"a copy in another shared Space": [{}, { space: ELSEWHERE }],
		"a copy in a Space that isn't shared": [{}, { space: MINE }],
		"a private copy": [{}, { private: true }],
		"copies in other Spaces only": [{ space: ELSEWHERE }, { space: MINE }],
	};
	const MOVE = {
		sourceScopeId: NAMED,
		boundaryScopeId: ELSEWHERE,
		state: "committed" as const,
		generation: 1,
		additionalSourceScopeIds: [],
	};
	const REASONS = ["copies_not_settled", "two_copies", "copy_in_unshared_space"];
	const cases = Object.entries(IDS).flatMap(([id, key]) =>
		Object.entries(PLACES).flatMap(([place, copies]) =>
			["nothing", "one set aside", "a recorded move"].map((known) => {
				return { id, key, place, copies, known };
			}),
		),
	);

	it.each(cases)("$id ID, $place, with $known", async ({ key, copies, known }) => {
		const after = async (arrive: (op: ReturnType<typeof change>) => void, reason?: string) => {
			db.close();
			db = await openSharingStore();
			startExchange(db);
			const ids = copies.map((copy, i) => hold(db, { ...copy, title: `copy ${i}` }, key));
			if (known === "one set aside") setCopyAside(db, ids.at(-1) ?? 0, at(3));
			if (known === "a recorded move") recordProjectBoundaryMigration(db, MOVE);
			if (reason) {
				list(key, ids[0] ?? 0);
				db.prepare("UPDATE unapplied_changes SET kind = 'deletion', reason = ?").run(reason);
			}
			arrive(change(key, "delete"));
			return db.prepare("SELECT title FROM memory_items WHERE active = 1").pluck().all();
		};
		const asChange = await after(send);
		const leavesAll = asChange.length === copies.length;
		for (const reason of REASONS) {
			const asRow = await after((op) => {
				markReadAgain(db, open());
				sendRow(op);
			}, reason);
			expect(asRow).toEqual(leavesAll ? asChange : await after(sendRow, reason));
		}
	});
});

describe("the old side of a move, while skipped changes are read again", () => {
	it.each(["deleted", "inactive"])(
		"is taken when an early release's old side of a move is listed, and says %s",
		(kind) => {
			const results = [true, false].map((readAgain) => {
				db.exec("DELETE FROM unapplied_changes; DELETE FROM memory_items");
				listDeletion({ op_id: `~scope-reassign:${++made}` });
				forgetExchangePositions(db, { peerDeviceId: AUTHOR });
				if (readAgain) markReadAgain(db, open());
				const deletion = change(OLD_ID, "delete");
				const payload = { ...JSON.parse(deletion.payload_json), inactive_kind: kind };
				sendRow({ ...deletion, payload_json: JSON.stringify(payload) });
				return left(db);
			});
			expect(results[0]).toBe(results[1]);
			expect(results[0]).toMatch(/^nothing/);
		},
	);

	it("isn't taken from what the payload of a listed deletion says", () => {
		const payload = JSON.parse(change(OLD_ID, "delete").payload_json);
		listDeletion({ payload_json: JSON.stringify({ ...payload, inactive_kind: "retracted" }) });
		markReadAgain(db, open());
		sendRow(change(OLD_ID, "delete"));

		expect(left(db)).toMatch(/^one \+ two, /);
	});

	it("is taken when what is listed came as a row for the old side of a move", () => {
		for (const title of ["one", "two"]) hold(db, { title }, OLD_ID);
		const moved = change(OLD_ID, "delete");
		const payload = { ...JSON.parse(moved.payload_json), inactive_kind: "retracted" };
		const item = { ...moved, op_id: undefined, payload_json: JSON.stringify(payload) };
		const source = { peerDeviceId: AUTHOR, stream: NAMED, path: "snapshot" as const };
		db.transaction(() =>
			recordingUnappliedWithin(
				db,
				() => noteUnappliedSnapshotItem(db, source, item, "copies_not_settled"),
				{ isWaiting: () => false },
			),
		)();
		expect(row()).toHaveLength(1);
		markReadAgain(db, open());
		sendRow(change(OLD_ID, "delete"));

		expect(left(db)).toMatch(/^nothing/);
	});

	it("takes the old side of a move, as any other start over does", () => {
		listDeletion();
		markReadAgain(db, open());
		const moved = change(OLD_ID, "delete", 6);
		const marker = {
			operation_id: "move",
			memory_id: OLD_ID,
			revision: 6,
			side: "old",
			old_scope_id: NAMED,
			new_scope_id: ELSEWHERE,
		};
		const payload = {
			...JSON.parse(moved.payload_json),
			inactive_kind: "retracted",
			metadata_json: { last_scope_reassignment: marker },
		};
		sendRow({ ...moved, payload_json: JSON.stringify(payload) });

		expect(left(db)).toMatch(/^nothing/);
	});
});
