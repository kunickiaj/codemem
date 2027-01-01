import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { loggedOpId } from "./logged-op-id.js";
import { longerIdOf } from "./logged-op-id-test-fixtures.js";
import { runReplicationBackfillSlice } from "./replication-backfill.js";
import { applyReplicationOps, loadReplicationOpsSince } from "./sync-replication.js";
import { initTestSchemaWithPeers, pairedSender } from "./test-utils.js";
import type { ReplicationOp } from "./types.js";
import { noteUnappliedOp, recordingUnapplied } from "./unapplied-changes.js";

const FIRST = "peer-a";
const SECOND = "peer-b";
const SHARED_ID = "same-id";
const open: InstanceType<typeof Database>[] = [];

afterEach(() => {
	for (const db of open.splice(0)) db.close();
});

function store() {
	const db = new Database(":memory:");
	initTestSchemaWithPeers(db, [FIRST, SECOND]);
	open.push(db);
	return db;
}

function op(
	device: string,
	rev: number,
	{ id, type = "upsert" }: { id: string; type?: "upsert" | "delete" },
): ReplicationOp {
	const at = `2026-11-28T12:0${rev}:00.000Z`;
	const payload = {
		kind: "discovery",
		title: "Title",
		body_text: `${device} ${rev}`,
		visibility: "shared",
		scope_id: "scope-a",
		origin_device_id: device,
	};
	return {
		op_id: id,
		entity_type: "memory_item",
		entity_id: `key:${device}`,
		op_type: type,
		payload_json: type === "upsert" ? JSON.stringify(payload) : null,
		clock_rev: rev,
		clock_updated_at: at,
		clock_device_id: device,
		device_id: device,
		created_at: at,
		scope_id: "scope-a",
	};
}

type Store = ReturnType<typeof store>;

const send = (db: Store, change: ReplicationOp) =>
	applyReplicationOps(db, [change], "local", undefined, pairedSender(db, change.device_id));

const log = (db: Store) => db.prepare("SELECT * FROM replication_ops ORDER BY rowid").all();

/** What is stored, and what this device sends on, without the IDs of the log. */
function outcome(db: Store) {
	runReplicationBackfillSlice(db, { maxRuntimeMs: 1_000, waitForWriteLock: false });
	const all = (sql: string) => db.prepare(sql).all() as Record<string, unknown>[];
	return {
		memories: all(`SELECT import_key, active, deleted_at IS NOT NULL AS deleted, rev, updated_at,
			body_text, scope_id, metadata_json FROM memory_items ORDER BY import_key`),
		deletions: all("SELECT * FROM memory_tombstones ORDER BY import_key"),
		log: all(`SELECT entity_id, op_type, clock_rev, clock_device_id, device_id, scope_id
			FROM replication_ops ORDER BY rowid`),
		sent: loadReplicationOpsSince(db, null, 100, "local", "scope-a")[0],
	};
}

const deletionBySecond = (rev: number, id = SHARED_ID) => op(SECOND, rev, { id, type: "delete" });

/** The first device's changes, then a memory by the second one and its deletion. */
function receive(ids: { first: string[]; deletion: string }) {
	const db = store();
	const results = [
		...ids.first.map((id, index) => op(FIRST, index + 1, { id })),
		op(SECOND, 3, { id: "second-text" }),
		op(SECOND, 4, { id: ids.deletion, type: "delete" }),
	].map((change) => send(db, change).applied);
	return { db, results };
}

describe("a deletion whose ID another device has used", () => {
	it.each([
		["for a change", [SHARED_ID]],
		["also with the ID it would get instead", [SHARED_ID, longerIdOf(deletionBySecond(4))]],
	])("ends as with an ID of its own when it was %s", (_name, first) => {
		const shared = receive({ first, deletion: SHARED_ID });
		const separate = receive({ first, deletion: "own-id" });

		expect(shared.results).toEqual([...first.map(() => 1), 1, 1]);
		const result = outcome(shared.db);
		expect(result).toEqual(outcome(separate.db));
		expect(result.memories).toMatchObject([
			{ import_key: `key:${FIRST}`, active: 1 },
			{ import_key: `key:${SECOND}`, active: 0, deleted: 1 },
		]);
	});

	it.each([
		["", ""],
		["once the change that had the ID is pruned", SHARED_ID],
	])("changes nothing when it arrives again %s", (_when, pruned) => {
		const { db } = receive({ first: [SHARED_ID], deletion: SHARED_ID });
		db.prepare("DELETE FROM replication_ops WHERE op_id = ?").run(pruned);
		const before = [log(db), outcome(db)];

		const deletion = op(SECOND, 4, { id: SHARED_ID, type: "delete" });
		for (const again of pruned ? [deletion] : [op(FIRST, 1, { id: SHARED_ID }), deletion])
			expect(send(db, again)).toMatchObject({ applied: 0, skipped: 1, conflicts: 0, errors: [] });

		expect([log(db), outcome(db)]).toEqual(before);
	});
});

it("counts a change once when its device later sends it under the longer ID", () => {
	const { db } = receive({ first: [SHARED_ID], deletion: SHARED_ID });
	const before = [log(db), outcome(db)];

	const again = deletionBySecond(4, longerIdOf(deletionBySecond(4)));
	expect(send(db, again)).toMatchObject({ applied: 0, skipped: 1, conflicts: 0, errors: [] });

	expect([log(db), outcome(db)]).toEqual(before);
});

it.each([
	["whose ID only starts the same", `${longerIdOf(deletionBySecond(2))}0`, SHARED_ID],
	["under the ID it would get itself", longerIdOf(deletionBySecond(2)), SHARED_ID],
	["that got its ID", SHARED_ID, longerIdOf(deletionBySecond(2))],
])("applies a deletion after another change of its device %s", (_what, earlier, id) => {
	const db = store();
	send(db, op(FIRST, 1, { id: SHARED_ID }));
	send(db, op(SECOND, 1, { id: earlier }));
	const deletion = op(SECOND, 2, { id, type: "delete" });

	expect(send(db, deletion).applied).toBe(1);
	const before = [log(db), outcome(db)];
	expect(send(db, deletion)).toMatchObject({ applied: 0, skipped: 1, errors: [] });
	expect([log(db), outcome(db)]).toEqual(before);
});

it.each([
	["a revision written as text", "2"],
	["a revision written as text with a fraction", "2.0"],
	["a revision with a fraction", 2.5],
	["a revision above the safe range", 2 ** 60],
	["a revision that is no number", "two"],
])("logs a deletion with %s once, however often it arrives", (_what, revision) => {
	const db = store();
	send(db, op(SECOND, 1, { id: "text" }));
	const deletion = { ...op(SECOND, 2, { id: SHARED_ID, type: "delete" }), clock_rev: revision };

	for (let i = 0; i < 4; i++) send(db, deletion as ReplicationOp);

	expect(log(db)).toHaveLength(2);
});

it.each([
	["device", { device_id: FIRST }],
	["memory", { entity_id: "key:other" }],
	["type", { op_type: "delete" }],
	["revision", { clock_rev: 2 }],
])("doesn't take a change for a logged one that differs only in its %s", (_what, other) => {
	const db = store();
	const change = op(SECOND, 1, { id: SHARED_ID });
	send(db, change);

	expect(loggedOpId(db, change)).toEqual({ id: SHARED_ID, logged: true });
	expect(loggedOpId(db, { ...change, ...other }).logged).toBe(false);
});

it("lists a skipped change unless the same device's change was applied", () => {
	const db = store();
	send(db, op(FIRST, 1, { id: SHARED_ID }));
	const note = (device: string) =>
		recordingUnapplied(db, () =>
			noteUnappliedOp(
				db,
				{ peerDeviceId: device, stream: "", path: "pull" },
				op(device, 1, { id: SHARED_ID }),
				"two_copies",
			),
		);

	note(FIRST);
	note(SECOND);

	expect(db.prepare("SELECT peer_device_id FROM unapplied_changes").pluck().all()).toEqual([
		SECOND,
	]);
});

describe("changes whose ID is taken", () => {
	const inUse = () => {
		const db = store();
		send(db, op(FIRST, 1, { id: SHARED_ID }));
		return db;
	};
	const change = op(SECOND, 1, { id: SHARED_ID });

	it("get IDs that don't grow with their number", () => {
		const db = inUse();
		for (let rev = 1; rev <= 40; rev++)
			expect(send(db, { ...change, clock_rev: rev }).applied).toBe(1);

		const ids = (log(db) as ReplicationOp[]).slice(1).map((entry) => entry.op_id);
		expect(new Set(ids.map((id) => id.length))).toEqual(new Set([SHARED_ID.length + 65]));
		expect(send(db, { ...change, clock_rev: 20 })).toMatchObject({ applied: 0, skipped: 1 });
		expect(log(db)).toHaveLength(41);
	});

	it.each([
		["text", ["2", "2.0", 2]],
		["a fraction", [2.5, "2.5", "2.50"]],
		["a number above the safe range", [2 ** 60, String(2n ** 60n)]],
		["no number", ["two", "two"]],
	])("are logged once when the revision is sent as %s", (_what, revisions) => {
		const db = inUse();
		send(db, op(SECOND, 1, { id: "text" }));
		for (const revision of revisions)
			send(db, { ...deletionBySecond(2), clock_rev: revision as number });

		expect(log(db)).toHaveLength(3);
	});

	it("are logged once when the memory's ID is sent as a number", () => {
		const db = inUse();
		const other = (entityId: unknown) => ({ ...change, entity_id: entityId as string });
		const first = loggedOpId(db, other(5));

		expect(loggedOpId(db, other("5.0"))).toEqual(first);
		expect(loggedOpId(db, other("5"))).not.toEqual(first);
	});

	it.each([1, 2, 3])(
		"count once when they arrive later with %i hashes behind their ID",
		(hashes) => {
			const db = store();
			send(db, op(SECOND, 1, { id: "text" }));
			send(db, deletionBySecond(2));
			const before = [log(db), outcome(db)];

			const hash = longerIdOf(deletionBySecond(2)).slice(SHARED_ID.length);
			const again = deletionBySecond(2, SHARED_ID + hash.repeat(hashes));
			expect(send(db, again)).toMatchObject({ applied: 0, skipped: 1, errors: [] });

			expect([log(db), outcome(db)]).toEqual(before);
		},
	);

	it("keep their longer ID when another device sends a change with it", () => {
		const db = inUse();
		const taking = op(FIRST, 2, { id: longerIdOf(change) });
		expect(send(db, taking).applied).toBe(1);
		expect(send(db, change).applied).toBe(1);

		const logged = (log(db) as ReplicationOp[]).map((entry) => entry.op_id);
		expect(logged).toEqual([SHARED_ID, longerIdOf(taking), longerIdOf(change)]);
	});

	it.each(["the first change", "the change that was sent with the longer ID"])(
		"are found once %s is pruned",
		(pruned) => {
			const db = inUse();
			send(db, op(FIRST, 2, { id: longerIdOf(change) }));
			send(db, change);
			db.prepare("DELETE FROM replication_ops WHERE device_id = ? AND clock_rev = ?").run(
				FIRST,
				pruned === "the first change" ? 1 : 2,
			);

			expect(send(db, change)).toMatchObject({ applied: 0, skipped: 1, errors: [] });
			expect(log(db)).toHaveLength(2);
		},
	);

	it("get an ID that says nothing about their text, Space or time", () => {
		const db = inUse();
		const differs = { payload_json: "{}", scope_id: "other", clock_updated_at: "2026-01-01" };

		expect(loggedOpId(db, { ...change, ...differs })).toEqual(loggedOpId(db, change));
	});

	// Later releases have to find what this one logged, so the form can't change.
	it("keep the form of their ID", () => {
		expect(loggedOpId(inUse(), change).id).toBe(
			`${SHARED_ID}~d11b59c389e9b6bcfbbc8a9a6ec6e30bda23f6448b9bffe53f8eb9594bd9aed3`,
		);
		expect(longerIdOf(change)).toBe(
			`${SHARED_ID}~d11b59c389e9b6bcfbbc8a9a6ec6e30bda23f6448b9bffe53f8eb9594bd9aed3`,
		);
	});
});
