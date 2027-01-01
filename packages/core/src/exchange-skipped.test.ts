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
import { readPairingInstanceId } from "./pairing-instance.js";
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
import { memoryToken } from "./unapplied-changes.js";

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

const sendRow = (op: ReturnType<typeof change>) =>
	applyRowsPage(db, {
		reading: open(),
		step: { others: false, mark: "mark" },
		answer: {
			items: [
				{
					...op,
					...(op.op_type === "delete" && { inactive_kind: "deleted" }),
				} as unknown as SyncMemorySnapshotItem,
			],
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

describe("schema step 59", () => {
	it("adds both columns to an earlier store, keeps its rows and can run again", () => {
		hold(db, { title: "stale", space: MINE }, OLD_ID);
		send(change(OLD_ID, "upsert"));
		db.exec("ALTER TABLE unapplied_changes DROP COLUMN copies_state");
		db.exec("ALTER TABLE exchange_positions DROP COLUMN start_kind");
		addReadAgainSchema(db);
		addReadAgainSchema(db);

		expect(row()).toEqual([
			{ reason: "copy_in_unshared_space", state: null, copies: expect.any(String) },
		]);
		expect(isReadAgain(db, open())).toBe(false);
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
			db.prepare(`INSERT INTO unapplied_changes(peer_device_id, pairing_instance, stream,
					change_token, key_token, kind, reason, path, copy_ids, first_seen_at, last_seen_at)
				SELECT ?, ?, ?, 'change', ?, 'update', 'two_copies', 'incremental', ?, ?, ?`).run(
				sender,
				readPairingInstanceId(db, sender),
				NAMED,
				memoryToken(KEY),
				JSON.stringify([second]),
				at(1),
				at(1),
			);
			expect(isFree(sender)).toBe(false);
			setCopyAside(db, second, at(5));
			expect(isFree(sender)).toBe(sender === AUTHOR);
		}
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

describe("a row that deletes a memory whose deletion is listed", () => {
	function listDeletion() {
		hold(db, { title: "one" }, OLD_ID);
		hold(db, { title: "two" }, OLD_ID);
		send(change(OLD_ID, "delete"));
		expect(left(db)).toMatch(/^one \+ two, /);
	}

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
