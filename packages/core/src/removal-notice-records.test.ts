/*
 * What is recorded for a removal that arrives as a cleanup notice. Each rule is tried both ways it is
 * asked: when the notice is applied, and later for one that is in the log already.
 */
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ACCESS_CLEANUP_OP_TYPE } from "./access-cleanup-notice.js";
import { toJson } from "./db.js";
import { storePlacementId } from "./memory-placement.js";
import { UNVERIFIED_TOMBSTONES_PER_SENDER } from "./memory-tombstone-limits.js";
import { retainedMemoryTombstones } from "./memory-tombstones.js";
import { recordDeletionWithoutRow } from "./project-move-deletion-evidence.js";
import { recordEarlierNoticesBatch, runRemovalNoticePass } from "./removal-notice-records.js";
import { addRemovalNoticeSchema } from "./removal-notice-schema.js";
import { recordTestLocalIdentity } from "./scope-membership-cache-test-fixtures.js";
import { applyReplicationOps, recordAccessCleanupOp } from "./sync-replication.js";
import { initTestSchema, insertTestPeer, pairedSender } from "./test-utils.js";
import type { ReplicationOp } from "./types.js";

const LOCAL = "dev-local";
const AUTHOR = "dev-author";
const OTHER = "dev-other";
const SPACE = "space-first";
const SECOND = "space-second";
const AT = "2026-12-19T00:00:00.000Z";

let db: InstanceType<typeof Database>;
let made: number;

/** A new ID that names the device that created the memory. */
const newId = (device: string) =>
	`memory-source-v1:${Buffer.from(device).toString("base64url")}:${randomUUID()}`;

beforeEach(() => {
	db = new Database(":memory:");
	made = 0;
	initTestSchema(db);
	recordTestLocalIdentity(db, LOCAL);
	for (const peer of [AUTHOR, OTHER]) insertTestPeer(db, peer);
});
afterEach(() => {
	vi.unstubAllEnvs();
	db.close();
});

interface Notice {
	key?: string;
	from?: string;
	writer?: string;
	space?: string;
	target?: string;
}

function notice({ key = newId(AUTHOR), from = AUTHOR, ...rest }: Notice = {}): ReplicationOp {
	const { writer = from, space = SPACE, target } = rest;
	return {
		op_id: `notice-${++made}`,
		entity_type: "memory_item",
		entity_id: key,
		op_type: ACCESS_CLEANUP_OP_TYPE,
		payload_json: toJson({ cleanup_scope_id: space, target_peer_device_id: target }),
		clock_rev: 3,
		clock_updated_at: AT,
		clock_device_id: writer,
		device_id: from,
		created_at: AT,
		scope_id: "local-default",
	};
}

/** With the check of the connection that every way of receiving changes makes. */
function apply(op: ReplicationOp, peerDeviceId = AUTHOR) {
	const sender = pairedSender(db, peerDeviceId);
	return applyReplicationOps(db, [op], LOCAL, undefined, {
		...sender,
		inboundScopeValidation: { peerDeviceId, pinnedFingerprint: sender.admittedFingerprint },
	});
}

/** As an earlier release leaves it after applying the notice: in the log, and nothing recorded. */
function log(op: ReplicationOp): void {
	const columns = Object.keys(op);
	db.prepare(`INSERT INTO replication_ops(${columns.join(", ")})
		VALUES (${columns.map((name) => `@${name}`).join(", ")})`).run(op);
}

const logged = () =>
	db
		.prepare("SELECT COUNT(*) FROM replication_ops WHERE op_type = ?")
		.pluck()
		.get(ACCESS_CLEANUP_OP_TYPE);
const listed = () =>
	db.prepare("SELECT op_id FROM removal_notices_to_record ORDER BY rowid").pluck().all();
const records = (key: string, space = SPACE) => retainedMemoryTombstones(db, key, space);

interface Copy {
	space?: string;
	visibility?: string;
	active?: number;
	rev?: number;
}

function store(key: string, { space = SPACE, visibility = "shared", active = 1, rev = 5 }: Copy) {
	const session = db
		.prepare("INSERT INTO sessions(started_at, project) VALUES (?, 'garden')")
		.run(AT).lastInsertRowid;
	const { lastInsertRowid } = db
		.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
			import_key, rev, active, visibility, scope_id, origin_device_id)
		VALUES (?, 'discovery', 'a copy', 'body', ?, ?, ?, ?, ?, ?, ?, ?)`)
		.run(session, AT, AT, key, rev, active, visibility, space, AUTHOR);
	return Number(lastInsertRowid);
}
const copies = () => db.prepare("SELECT * FROM memory_items ORDER BY id").all();

/** Both ways that a notice is looked at. */
const WAYS: Record<string, (op: ReplicationOp, sender?: string) => void> = {
	"when it is applied": (op, sender) => void apply(op, sender),
	"later, from the log": (op) => {
		log(op);
		expect(listed()).toEqual([op.op_id]);
		expect(recordEarlierNoticesBatch(db)).toBe(1);
	},
};

describe.each(Object.entries(WAYS))("a notice that is looked at %s", (_name, look) => {
	it.each([
		["for everybody", undefined],
		["for this device", LOCAL],
	])("is recorded %s, with its version", (_for, target) => {
		const key = newId(AUTHOR);
		look(notice({ key, target }));
		expect(records(key)).toMatchObject([
			{ clock_rev: 3, clock_updated_at: AT, clock_device_id: AUTHOR, verified: false },
		]);
		expect(listed()).toEqual([]);
	});

	it.each<[string, Notice, string?]>([
		["its sender didn't create the memory", { from: OTHER }, OTHER],
		["the memory's ID doesn't say who created it", { key: "key:older" }],
		["it is for another device", { target: OTHER }],
		["it is about Local only", { space: "local-default" }],
	])("isn't recorded when %s", (_when, of, sender) => {
		const op = notice(of);
		look(op, sender);
		expect(logged()).toBe(1);
		expect(records(op.entity_id, of.space)).toEqual([]);
		expect(listed()).toEqual([]);
	});

	it.each<[string, Copy, number]>([
		["was shared there again", {}, 0],
		["is there as a private copy", { visibility: "private" }, 0],
		["is in another Space", { space: SECOND }, 1],
		["is hidden there", { active: 0 }, 1],
	])("leaves every copy of a memory that %s", (_which, copy, recorded) => {
		const key = newId(AUTHOR);
		// A copy with a placement goes only by a notice that names it.
		storePlacementId(db, store(key, copy), "22222222-2222-4222-8222-222222222222");
		const before = copies();
		look(notice({ key }));
		expect(records(key)).toHaveLength(recorded);
		expect(copies()).toEqual(before);
	});
});

describe("the log", () => {
	it("doesn't hold a notice that was refused, so nothing is recorded", () => {
		const passedOn = notice();
		apply(passedOn, OTHER);
		const otherWriter = notice({ writer: OTHER });
		apply(otherWriter);
		expect([logged(), listed()]).toEqual([0, []]);
		for (const op of [passedOn, otherWriter]) expect(records(op.entity_id)).toEqual([]);
	});

	it("names this device in its own notices, which aren't recorded", () => {
		const key = newId(LOCAL);
		recordAccessCleanupOp(db, {
			importKey: key,
			deviceId: LOCAL,
			cleanupScopeId: SPACE,
			clockRev: 3,
			clockUpdatedAt: AT,
		});
		expect(recordEarlierNoticesBatch(db)).toBe(1);
		expect([records(key), listed()]).toEqual([[], []]);
	});

	it("can hold an older one that names another writer, which isn't recorded", () => {
		const op = notice({ writer: OTHER });
		log(op);
		expect(recordEarlierNoticesBatch(db)).toBe(1);
		expect([records(op.entity_id), listed()]).toEqual([[], []]);
	});

	it("keeps neither the notice nor the record when applying it fails", () => {
		const op = notice();
		db.exec(`CREATE TRIGGER fails BEFORE INSERT ON memory_tombstones
			BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
		expect(apply(op).errors).toHaveLength(1);
		expect([logged(), listed()]).toEqual([0, []]);

		db.exec("DROP TRIGGER fails");
		apply(op);
		expect(records(op.entity_id)).toHaveLength(1);
	});
});

describe("notices from before", () => {
	/** As a store that hasn't run the step. */
	function undoStep(): void {
		db.exec("DROP TRIGGER removal_notice_logged; DROP TABLE removal_notices_to_record");
	}

	it("are listed by the upgrade and recorded in batches, oldest first", async () => {
		undoStep();
		const ops = Array.from({ length: 250 }, () => notice());
		for (const op of ops) log(op);
		addRemovalNoticeSchema(db);
		expect(listed()).toEqual(ops.map(({ op_id }) => op_id));
		expect(records(ops[0]?.entity_id ?? "")).toEqual([]);

		expect(recordEarlierNoticesBatch(db)).toBe(100);
		expect(listed()).toEqual(ops.slice(100).map(({ op_id }) => op_id));
		expect(await runRemovalNoticePass(db)).toEqual({ checked: 150, complete: true });
		for (const op of ops) expect(records(op.entity_id)).toHaveLength(1);
		expect(await runRemovalNoticePass(db)).toEqual({ checked: 0, complete: true });
	});

	it("are recorded as well when an earlier release applied them after the upgrade", async () => {
		const first = notice();
		apply(first);
		// The earlier release only writes the log. The step has run, so it doesn't run again.
		const meanwhile = notice();
		log(meanwhile);
		expect(records(meanwhile.entity_id)).toEqual([]);
		await runRemovalNoticePass(db);
		for (const op of [first, meanwhile]) expect(records(op.entity_id)).toHaveLength(1);
	});

	it("are passed when they are no longer in the log", async () => {
		log(notice());
		db.exec("DELETE FROM replication_ops");
		expect(await runRemovalNoticePass(db)).toEqual({ checked: 1, complete: true });
		expect(listed()).toEqual([]);
	});
});

it("at the limit, pushes out only the oldest record of a notice from the same sender", () => {
	const fill = db.prepare(`WITH RECURSIVE filler(value) AS (
			SELECT 1 UNION ALL SELECT value + 1 FROM filler WHERE value < ?)
		INSERT INTO memory_tombstones(import_key, scope_id, author_device_id,
			clock_rev, clock_updated_at, clock_device_id, verified)
		SELECT 'filler-' || value, ?, ?, 1, ?, ?, 0 FROM filler`);
	const sender = `dropped-row:notice:${AUTHOR}`;
	const others = [newId(AUTHOR), newId(OTHER)];
	recordDeletionWithoutRow(db, {
		key: others[0] as string,
		scopeId: SPACE,
		clock: [3, AT, AUTHOR],
		sender: AUTHOR,
	});
	apply(notice({ key: others[1], from: OTHER }), OTHER);
	const oldest = notice();
	apply(oldest);
	fill.run(UNVERIFIED_TOMBSTONES_PER_SENDER - 1, SPACE, sender, AT, AUTHOR);
	expect(records(oldest.entity_id)).toHaveLength(1);
	const newest = notice();
	apply(newest);

	expect(records(oldest.entity_id)).toEqual([]);
	for (const key of [newest.entity_id, ...others]) expect(records(key)).toHaveLength(1);
});
