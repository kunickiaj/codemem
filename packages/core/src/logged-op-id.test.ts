import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { loggedOpId } from "./logged-op-id.js";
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
		["also with this device's name", [SHARED_ID, `${SHARED_ID}~${SECOND}`]],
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

	const again = op(SECOND, 4, { id: `${SHARED_ID}~${SECOND}`, type: "delete" });
	expect(send(db, again)).toMatchObject({ applied: 0, skipped: 1, conflicts: 0, errors: [] });

	expect([log(db), outcome(db)]).toEqual(before);
});

it.each([
	["whose ID only starts the same", `${SHARED_ID}~${SECOND}-2`, SHARED_ID],
	["under the ID it would get itself", `${SHARED_ID}~${SECOND}`, SHARED_ID],
	["that got its ID", SHARED_ID, `${SHARED_ID}~${SECOND}`],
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
