import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it } from "vitest";
import { spaceStream } from "./exchange-positions.js";
import {
	acceptsOlderPosition,
	checkSpacePosition,
	type PositionBinding,
	sealPosition,
} from "./exchange-sealed-position.js";
import { pruneReplicationOps, setSyncResetState } from "./sync-replication.js";
import { initTestSchema } from "./test-utils.js";

const SPACE = "space-a";
const FILTER = "ab".repeat(32);
const PAIR = {
	writer: { deviceId: "device-writer", pairingInstanceId: "pairing-w" },
	reader: { deviceId: "device-reader", pairingInstanceId: "pairing-r" },
};
const BINDING: PositionBinding = { ...PAIR, purpose: "position", stream: spaceStream(SPACE) };
const at = (day: number) => `2026-12-0${day}T00:00:00.000Z`;
const place = (day: number) => `${at(day)}|op-${day}`;

let db: InstanceType<typeof Database>;

beforeEach(() => {
	db = newStore();
});
afterEach(() => {
	db.close();
});

/** A store whose log has an entry on each of four days in one Space, and one in another. */
function newStore() {
	const store = new Database(":memory:");
	initTestSchema(store);
	const write = store.prepare(`INSERT INTO replication_ops (op_id, entity_type, entity_id, op_type,
		clock_rev, clock_updated_at, clock_device_id, device_id, created_at, scope_id)
		VALUES (?, 'memory_item', 'key', 'upsert', 1, ?, 'device-writer', 'device-writer', ?, ?)`);
	for (const day of [1, 2, 3, 4]) write.run(`op-${day}`, at(day), at(day), SPACE);
	write.run("op-5", at(5), at(5), "space-b");
	return store;
}

const seal = (day: number, binding: Partial<PositionBinding> = {}, filterHash = FILTER) =>
	sealPosition(db, { ...BINDING, ...binding }, { place: place(day), filterHash });
const check = (sealed: unknown, using = db) =>
	checkSpacePosition(using, { ...PAIR, scopeId: SPACE, filterHash: FILTER }, sealed);
const startOver = (reason: string) => ({ answer: "start_over", reason });

function pruneThrough(day: number): void {
	db.prepare("DELETE FROM sync_reset_state_v2").run();
	const before = db.prepare("SELECT COUNT(*) FROM replication_ops").pluck().get() as number;
	pruneReplicationOps(db, { scopeId: SPACE, maxSizeBytes: 1, maxDeleteOps: day });
	expect(db.prepare("SELECT COUNT(*) FROM replication_ops").pluck().get()).toBe(before - day);
}

it("opens for the writer that sealed it, and tells the reader nothing", () => {
	const sealed = seal(2);
	expect(check(sealed)).toEqual({ answer: "good", place: place(2) });
	expect(Buffer.from(sealed, "base64url").toString("latin1")).not.toContain("op-2");
	expect(seal(2)).not.toBe(sealed);
	const long = sealPosition(db, BINDING, {
		place: `${at(2)}|${"x".repeat(5000)}`,
		filterHash: FILTER,
	});
	const empty = sealPosition(db, BINDING, { place: "", filterHash: FILTER });
	expect(new Set([sealed, long, empty].map((value) => value.length)).size).toBe(1);
});

it("refuses to seal what would lose a part", () => {
	// Only the ID after the time may be long.
	for (const place of ["x".repeat(257), `${"x".repeat(257)}|op`])
		expect(() => sealPosition(db, BINDING, { place, filterHash: FILTER })).toThrow(
			"exchange_place_too_long",
		);
	expect(() => sealPosition(db, BINDING, { place: place(1), filterHash: "ab" })).toThrow(
		"exchange_filter_hash_invalid",
	);
});

it.each<[string, () => unknown]>([
	["another Space", () => seal(2, { stream: spaceStream("space-b") })],
	["the notices", () => seal(2, { stream: "notices" })],
	["a page of a snapshot", () => seal(2, { purpose: "snapshot_page" })],
	["reading ahead", () => seal(2, { purpose: "look_ahead" })],
	["another reader", () => seal(2, { reader: { ...PAIR.reader, deviceId: "device-other" } })],
	["another writer", () => seal(2, { writer: { ...PAIR.writer, deviceId: "device-other" } })],
	[
		"an earlier pairing at the reader",
		() => seal(2, { reader: { ...PAIR.reader, pairingInstanceId: "earlier" } }),
	],
	[
		"an earlier pairing at the writer",
		() => seal(2, { writer: { ...PAIR.writer, pairingInstanceId: "earlier" } }),
	],
	["a pair whose names were swapped", () => seal(2, { writer: PAIR.reader, reader: PAIR.writer })],
])("answers a position for %s with bad_position", (_name, sealed) => {
	expect(check(sealed())).toEqual({ answer: "bad_position" });
});

it("answers anything that it didn't seal with bad_position", () => {
	const sealed = seal(2);
	const bytes = Buffer.from(sealed, "base64url");
	const changed = [0, 12, 60, bytes.length - 1].map((index) => {
		const copy = Buffer.from(bytes);
		copy.writeUInt8(copy.readUInt8(index) ^ 1, index);
		return copy.toString("base64url");
	});
	const others = [place(2), "", null, undefined, 7, `${sealed}A`, sealed.slice(4), ` ${sealed}`];
	for (const value of [...changed, ...others])
		expect(check(value)).toEqual({ answer: "bad_position" });
	const another = newStore();
	expect(check(sealed, another)).toEqual({ answer: "bad_position" });
	// Also a store that never gave out a position keeps none of it.
	expect(another.prepare("SELECT log_id, sealing_key FROM exchange_log").get()).toEqual({
		log_id: null,
		sealing_key: null,
	});
	another.close();
});

it("starts over only when the log no longer holds what comes after the position", () => {
	const [first, second, third] = [seal(1), seal(2), seal(3)];
	const start = sealPosition(db, BINDING, { place: "", filterHash: FILTER });
	expect(check(start)).toEqual({ answer: "good", place: "" });

	pruneThrough(2);

	expect(check(start)).toEqual(startOver("pruned"));
	expect(check(first)).toEqual(startOver("pruned"));
	expect(check(second)).toEqual({ answer: "good", place: place(2) });
	expect(check(third)).toEqual({ answer: "good", place: place(3) });
});

it("starts over when this log doesn't have the entry, as after restoring a backup", () => {
	const sealed = seal(4);
	db.prepare("DELETE FROM replication_ops WHERE op_id = 'op-4'").run();
	expect(check(sealed)).toEqual(startOver("restored"));
	expect(check(seal(5))).toEqual(startOver("restored"));
});

it("finds an entry with a long ID again, and starts over once it is gone", () => {
	const longId = (letter: string) => `op-${letter.repeat(5000)}`;
	const write = db.prepare(`INSERT INTO replication_ops (op_id, entity_type, entity_id, op_type,
		clock_rev, clock_updated_at, clock_device_id, device_id, created_at, scope_id)
		VALUES (?, 'memory_item', 'key', 'upsert', 1, ?, 'device-writer', 'device-writer', ?, ?)`);
	// Two share their time, after the entries of the four days.
	for (const letter of ["a", "b"]) write.run(longId(letter), at(6), at(6), SPACE);
	const longPlace = (letter: string) => `${at(6)}|${longId(letter)}`;
	const [a, b] = ["a", "b"].map((letter) =>
		sealPosition(db, BINDING, { place: longPlace(letter), filterHash: FILTER }),
	);
	expect(check(a)).toEqual({ answer: "good", place: longPlace("a") });
	expect(check(b)).toEqual({ answer: "good", place: longPlace("b") });

	// Both entries go. A position exactly at the pruned end is still good.
	db.prepare("DELETE FROM replication_ops WHERE created_at = ?").run(at(6));
	expect(check(a)).toEqual(startOver("restored"));
	setSyncResetState(db, { retained_floor_cursor: longPlace("b") }, SPACE);
	expect(check(b)).toEqual({ answer: "good", place: longPlace("b") });
	expect(check(a)).toEqual(startOver("pruned"));
	setSyncResetState(db, { retained_floor_cursor: `${at(9)}|op` }, SPACE);
	expect(check(b)).toEqual(startOver("pruned"));
});

it("starts over when the filter for this reader changed", () => {
	expect(check(seal(2, {}, "cd".repeat(32)))).toEqual(startOver("filter_changed"));
});

it("accepts a position of an earlier release only while exactly its entry is in the log", () => {
	const accepts = (cursor: string) => acceptsOlderPosition(db, SPACE, cursor);
	expect([1, 2, 3, 4].map((day) => accepts(place(day)))).toEqual([true, true, true, true]);
	expect([place(5), `${at(1)}|op-2`, `${at(9)}|op-9`, "op-1", ""].map(accepts)).toEqual([
		false,
		false,
		false,
		false,
		false,
	]);

	pruneThrough(2);

	expect([1, 2, 3].map((day) => accepts(place(day)))).toEqual([false, false, true]);
	// An entry that arrived after the pruning, but sorts before its end.
	db.exec(
		`UPDATE replication_ops SET created_at = '${at(1)}', op_id = 'op-1' WHERE op_id = 'op-4'`,
	);
	expect(accepts(place(1))).toBe(false);
});
