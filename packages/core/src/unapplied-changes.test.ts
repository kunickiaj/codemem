import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyCoordinatorFreeOps, applyCoordinatorFreeSnapshot } from "./coordinator-free-lane.js";
import { idFrom } from "./memory-author-check-test-fixtures.js";
import { storePlacementId } from "./memory-placement.js";
import { type MoveFacts, planProjectMove } from "./project-move-arrival-plan.js";
import { applyBootstrapSnapshot as applySnapshot } from "./sync-bootstrap.js";
import { applyReplicationOps } from "./sync-replication.js";
import {
	failUnappliedRecording,
	initTestSchema,
	insertTestPeer,
	insertTestSession,
	pairedSender,
	pairedSnapshotSender,
} from "./test-utils.js";
import type { ReplicationOp } from "./types.js";
import { noteRefusedBatch, noteUnappliedOp, recordingUnapplied } from "./unapplied-changes.js";

/** Each snapshot names the paired peer that sends it, as a sync pass does. */
const fromPairedPeer =
	(apply: typeof applySnapshot): typeof applySnapshot =>
	(target, sender, items, info, scanner, options) =>
		apply(target, sender, items, info, scanner, {
			...pairedSnapshotSender(target, "local", sender),
			...options,
		});
const applyBootstrapSnapshot = fromPairedPeer(applySnapshot);

const NOW = "2026-11-27T12:00:00.000Z";
const KEY = "key:duplicated";
const PEER = "peer-a";

type Db = InstanceType<typeof Database>;
let db: Db;
const opened: Db[] = [];

function device(): Db {
	const next = new Database(":memory:");
	initTestSchema(next);
	insertTestPeer(next, PEER);
	next.prepare("UPDATE sync_peers SET pairing_instance_id = 'pairing-1'").run();
	opened.push(next);
	return next;
}

beforeEach(() => {
	db = device();
});

afterEach(() => {
	vi.restoreAllMocks();
	for (const each of opened.splice(0)) each.close();
});

function copy(target: Db, key = KEY, scope = "scope-a", rev = 1): number {
	return Number(
		target
			.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at,
				updated_at, visibility, origin_device_id, active, metadata_json, import_key, scope_id, rev)
				VALUES (?, 'discovery', 'Title', ?, ?, ?, 'shared', ?, 1, ?, ?, ?, ?)`)
			.run(
				insertTestSession(target),
				`Revision ${rev}`,
				NOW,
				NOW,
				PEER,
				JSON.stringify({ clock_device_id: PEER }),
				key,
				scope,
				rev,
			).lastInsertRowid,
	);
}

/** Two older copies in one Space would be replaced together, so one is in another Space. */
function twoCopies(target = db, key = KEY, scopes = ["scope-b", "scope-a"]): number[] {
	return scopes.map((scope, at) => copy(target, key, scope, at + 1));
}

function change(opId: string, overrides: Partial<ReplicationOp> = {}): ReplicationOp {
	return {
		op_id: opId,
		entity_type: "memory_item",
		entity_id: KEY,
		op_type: "upsert",
		payload_json: JSON.stringify({
			kind: "discovery",
			title: "Secret title",
			body_text: "Secret body",
			visibility: "shared",
			scope_id: "scope-a",
			project: "secret-project",
			origin_device_id: PEER,
		}),
		clock_rev: 3,
		clock_updated_at: "2026-11-27T12:03:00Z",
		clock_device_id: PEER,
		device_id: PEER,
		created_at: NOW,
		scope_id: "scope-a",
		...overrides,
	};
}

const deletion = (opId: string) => change(opId, { op_type: "delete", payload_json: null });

function pull(ops: ReplicationOp[], target = db) {
	return applyReplicationOps(target, ops, "local", undefined, { ...pairedSender(target, PEER) });
}

interface Row {
	peer_device_id: string;
	pairing_instance: string;
	stream: string;
	change_token: string;
	key_token: string | null;
	writer_token: string | null;
	kind: string;
	reason: string;
	path: string;
	version: number | null;
	changed_at: string | null;
	copy_ids: string;
	dismissed_at: string | null;
}

/** What the store lists and whether it says there are more, read straight from the tables. */
const countUnappliedChanges = (target: Db) => ({
	count: target
		.prepare("SELECT COUNT(*) FROM unapplied_changes WHERE dismissed_at IS NULL")
		.pluck()
		.get() as number,
	more:
		target.prepare("SELECT 1 FROM unapplied_change_marks WHERE since IS NOT NULL LIMIT 1").get() !==
		undefined,
});

const rows = (target = db) =>
	target.prepare("SELECT * FROM unapplied_changes ORDER BY id").all() as Row[];
const state = (target: Db) => ({
	memories: target
		.prepare(`SELECT id, import_key, rev, body_text, active, deleted_at IS NULL AS live
			FROM memory_items ORDER BY id`)
		.all(),
	ops: target.prepare("SELECT op_id FROM replication_ops ORDER BY op_id").pluck().all(),
	cursors: target.prepare("SELECT * FROM replication_cursors_v2").all(),
});

describe("an incremental change to a memory this device stores twice", () => {
	it("is recorded without any of its text", () => {
		const ids = twoCopies();

		pull([change("content-op")]);

		expect(rows()).toMatchObject([
			{
				peer_device_id: PEER,
				pairing_instance: "pairing-1",
				stream: "",
				kind: "content",
				reason: "copies_not_settled",
				path: "pull",
				version: 3,
				changed_at: "2026-11-27T12:03:00.000Z",
				copy_ids: JSON.stringify(ids),
			},
		]);
		const stored = JSON.stringify(rows());
		for (const text of [KEY, "content-op", "Secret", "secret-project"])
			expect(stored).not.toContain(text);
	});

	it.each([
		["sent and written by its author", {}, "two_copies"],
		["written by another device", { clock_device_id: "peer-b" }, "copies_not_settled"],
		["passed on for another device", { device_id: "peer-b" }, "copies_not_settled"],
		[
			"that only another device wrote",
			{ entity_id: idFrom("peer-b"), device_id: "peer-b", clock_device_id: "peer-b" },
			"author_not_checked",
		],
	])("says whether picking a copy settles a change %s", (_what, overrides, reason) => {
		const op = change("edit", { entity_id: idFrom(PEER), ...overrides });
		twoCopies(db, op.entity_id);
		pull([op]);
		expect(rows()).toMatchObject([{ reason }]);
	});

	it("records a deletion, the way it arrived and the Space of the request", () => {
		twoCopies();

		applyReplicationOps(db, [deletion("delete-op")], "local", undefined, {
			...pairedSender(db, PEER),
			activitySource: "inbound",
			unappliedStream: "scope-a",
		});

		expect(rows()).toMatchObject([{ kind: "deletion", path: "push", stream: "scope-a" }]);
	});

	it("keeps one row for a change that arrives again", () => {
		twoCopies();

		pull([change("content-op")]);
		pull([change("content-op")]);

		expect(rows()).toHaveLength(1);
	});

	it.each([
		[
			"a change that was applied before",
			() =>
				db.exec(`INSERT INTO replication_ops(op_id,
			entity_type, entity_id, op_type, clock_rev, clock_updated_at, clock_device_id, device_id,
			created_at) VALUES ('content-op', 'memory_item', '${KEY}', 'upsert', 3, '${NOW}', '${PEER}',
			'${PEER}', '${NOW}')`),
			{},
		],
		["an apply on this device, with no sender", () => {}, { activityPeerDeviceId: undefined }],
	])("records nothing for %s", (_case, arrange, options) => {
		twoCopies();
		arrange();

		applyReplicationOps(db, [change("content-op")], "local", undefined, {
			...pairedSender(db, PEER),
			...options,
		});

		expect(rows()).toEqual([]);
	});

	it("keeps the warning after an unrelated change and after the copy is gone", () => {
		const [first] = twoCopies();
		pull([deletion("delete-op")]);

		pull([change("other-op", { entity_id: "key:other" })]);
		db.prepare("DELETE FROM memory_items WHERE id = ?").run(first);
		pull([change("later-op", { clock_rev: 4 })]);

		expect(countUnappliedChanges(db)).toEqual({ count: 1, more: false });
	});

	it("keeps the warning after access ends and returns, and after a snapshot without the memory", () => {
		grantScope("scope-a");
		twoCopies();
		pull([deletion("delete-op")]);

		db.prepare("UPDATE scope_memberships SET status = 'revoked'").run();
		pull([change("while-revoked", { clock_rev: 4 })]);
		db.prepare("UPDATE scope_memberships SET status = 'active'").run();
		const reset = { generation: 2, snapshot_id: "next", baseline_cursor: null };
		const replaced = applyBootstrapSnapshot(db, PEER, [], {
			...reset,
			scope_id: "scope-a",
			retained_floor_cursor: null,
			reset_required: true,
			reason: "generation_mismatch",
		});

		expect(replaced.ok).toBe(true);
		expect(countUnappliedChanges(db).count).toBeGreaterThanOrEqual(1);
		expect(rows().map(({ kind }) => kind)).toContain("deletion");
	});

	it("leaves sync as it is when the record can't be written", () => {
		const failing = device();
		twoCopies();
		twoCopies(failing);
		failUnappliedRecording(failing);
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const ops = [change("content-op"), change("other-op", { entity_id: "key:other" })];

		const results = [pull(ops), pull(ops, failing)];

		expect(results[1]).toEqual(results[0]);
		expect(state(failing)).toEqual(state(db));
		expect(rows()).toHaveLength(1);
		expect(rows(failing)).toEqual([]);
		expect(failing.inTransaction).toBe(false);
	});
});

const from = (peerDeviceId: string) => ({ peerDeviceId, stream: "", path: "pull" as const });

function grantScope(scope: string): void {
	db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type,
		membership_epoch, status, created_at, updated_at)
		VALUES (?, ?, 'team', 'coordinator', 1, 'active', ?, ?)`).run(scope, scope, NOW, NOW);
	db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status,
		membership_epoch, updated_at) VALUES (?, ?, 'member', 'active', 1, ?)`).run(scope, PEER, NOW);
}

describe("work wrapped in a transaction of its caller", () => {
	const note = () => noteUnappliedOp(db, from(PEER), change("content-op"), "two_copies");

	it("keeps noting after a call inside it has returned", () => {
		recordingUnapplied(db, () => {
			recordingUnapplied(db, note);
			noteUnappliedOp(db, from(PEER), change("later-op"), "two_copies");
		});

		expect(rows()).toHaveLength(2);
	});

	it("is recorded after the transaction commits", () => {
		let during = -1;

		recordingUnapplied(db, () =>
			db.transaction(() => {
				recordingUnapplied(db, note);
				during = rows().length;
			})(),
		);

		expect(during).toBe(0);
		expect(rows()).toHaveLength(1);
	});

	it("is not recorded when the transaction rolls back", () => {
		expect(() =>
			recordingUnapplied(db, () =>
				db.transaction(() => {
					recordingUnapplied(db, note);
					throw new Error("retried");
				})(),
			),
		).toThrow("retried");

		expect(rows()).toEqual([]);
	});

	it("is dropped rather than written inside a transaction that did not wrap itself", () => {
		db.transaction(() => recordingUnapplied(db, note))();

		expect(rows()).toEqual([]);
	});
});

const LANE_KEY = "paired-memory";

/** The op a paired peer sends for a memory it created. */
function laneOp(entityId: string, opId: string, overrides: Partial<ReplicationOp> = {}) {
	return change(opId, {
		entity_id: entityId,
		scope_id: "local-default",
		// The full body a paired device sends; the path refuses a partial one.
		payload_json: JSON.stringify({
			kind: "discovery",
			title: entityId,
			subtitle: null,
			body_text: "Peer body",
			narrative: null,
			facts: null,
			concepts: null,
			files_read: null,
			files_modified: null,
			tags_text: "",
			active: 1,
			deleted_at: null,
			visibility: "shared",
			confidence: 0.5,
			actor_display_name: null,
			origin_source: null,
			trust_state: null,
			workspace_id: null,
			workspace_kind: null,
			actor_id: null,
			metadata_json: {},
			created_at: NOW,
			updated_at: NOW,
			project: "lane",
			scope_id: "local-default",
			origin_device_id: PEER,
		}),
		clock_updated_at: NOW,
		...overrides,
	});
}

const lane = { localDeviceId: "local", peerDeviceId: PEER, peerFingerprint: "SHA256:fixture" };

function snapshotItem({ entity_id, op_type, payload_json, clock_rev }: ReplicationOp) {
	return {
		entity_id,
		op_type,
		payload_json,
		clock_rev,
		clock_updated_at: NOW,
		clock_device_id: PEER,
	};
}

describe("a batch from a paired device that names a memory with two copies", () => {
	const batch = () => [laneOp("neighbour", "first-op"), laneOp(LANE_KEY, "second-op")];

	it("is refused as before and recorded once, however often it is sent", () => {
		const ids = twoCopies(db, LANE_KEY, ["local-default", "local-default"]);
		const before = state(db);

		const refused = applyCoordinatorFreeOps(db, batch(), lane);
		applyCoordinatorFreeOps(db, batch(), lane);

		expect(refused.rejections).toEqual([{ op_id: "second-op", reason: "ambiguous_target" }]);
		expect(state(db)).toEqual(before);
		expect(rows()).toMatchObject([
			{
				kind: "batch",
				reason: "two_copies",
				path: "paired",
				stream: "local-default",
				key_token: null,
				copy_ids: JSON.stringify(ids),
			},
		]);
	});

	it("records a snapshot page the same way", () => {
		twoCopies(db, LANE_KEY, ["local-default", "local-default"]);

		const refused = applyCoordinatorFreeSnapshot(db, batch().map(snapshotItem), {
			...lane,
			snapshotId: "snapshot-1",
		});

		expect(refused.rejections).toMatchObject([{ reason: "ambiguous_target" }]);
		expect(rows()).toMatchObject([{ kind: "batch", path: "paired_snapshot" }]);
	});

	it("answers the same when the record can't be written", () => {
		const failing = device();
		twoCopies(db, LANE_KEY, ["local-default", "local-default"]);
		twoCopies(failing, LANE_KEY, ["local-default", "local-default"]);
		failUnappliedRecording(failing);
		vi.spyOn(console, "warn").mockImplementation(() => {});

		const results = [
			applyCoordinatorFreeOps(db, batch(), lane),
			applyCoordinatorFreeOps(failing, batch(), lane),
		];

		expect(results[1]).toEqual(results[0]);
		expect(state(failing)).toEqual(state(db));
	});
});

describe("the limits of the record", () => {
	const marks = () =>
		db
			.prepare("SELECT peer_device_id, since IS NOT NULL AS marked FROM unapplied_change_marks")
			.all();
	/**
	 * One pass with this many changes. Applying a change takes about a millisecond, so only the last
	 * two are applied. The others are noted in the same pass, as applying them would do.
	 */
	const flood = (first: number, count: number, target = db) =>
		recordingUnapplied(target, () => {
			const ops = Array.from({ length: count }, (_, index) => change(`flood-${first + index}`));
			for (const op of ops.slice(0, -2)) noteUnappliedOp(target, from(PEER), op, "two_copies");
			return pull(ops.slice(-2), target);
		});

	it("stops listing at 1,000 changes a peer, across pairings, and marks that once", () => {
		twoCopies();
		flood(0, 600);
		db.prepare("UPDATE sync_peers SET pairing_instance_id = 'pairing-2'").run();

		flood(600, 401);
		const marked = db.prepare("SELECT since FROM unapplied_change_marks WHERE since IS NOT NULL");
		const since = marked.pluck().all();
		flood(1_001, 5);

		expect(countUnappliedChanges(db)).toEqual({ count: 1_000, more: true });
		expect(marked.pluck().all()).toEqual(since);
		expect(marks()).toEqual([
			{ peer_device_id: "", marked: 0 },
			{ peer_device_id: PEER, marked: 1 },
		]);
	});

	it("notes at most 1,000 changes in one pass, whoever sent them, and marks the rest", () => {
		recordingUnapplied(db, () => {
			for (const peer of [PEER, "peer-b"])
				for (let index = 0; index < 600; index += 1)
					noteUnappliedOp(db, from(peer), change(`${peer}-${index}`), "two_copies");
		});

		expect(countUnappliedChanges(db)).toEqual({ count: 1_000, more: true });
	});

	it("stops listing at 10,000 changes for the whole store", () => {
		db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10000)
			INSERT INTO unapplied_changes(peer_device_id, pairing_instance, stream, change_token, kind,
				reason, path, copy_ids, first_seen_at, last_seen_at)
			SELECT 'old-' || (i % 20), '', '', i, 'content', 'two_copies', 'pull', '[]', '', '' FROM n`);
		twoCopies();

		pull([change("content-op")]);

		expect(countUnappliedChanges(db)).toEqual({ count: 10_000, more: true });
	});

	it("applies the same when marking that more changes aren't listed fails", () => {
		const failing = device();
		twoCopies();
		twoCopies(failing);
		failUnappliedRecording(failing, ["unapplied_change_marks"]);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

		expect(flood(0, 1_002, failing)).toEqual(flood(0, 1_002));

		expect(warn).toHaveBeenCalledOnce();
		expect(countUnappliedChanges(db)).toEqual({ count: 1_000, more: true });
		expect(state(failing)).toEqual(state(db));
		expect(countUnappliedChanges(failing)).toEqual({ count: 0, more: false });
	});

	it("uses the mark for the whole store when no more peers can have one", () => {
		twoCopies();
		db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10000)
			INSERT INTO unapplied_change_marks(peer_device_id, since)
			SELECT 'old-' || i, NULL FROM n`);

		flood(0, 1_001);

		expect(
			db
				.prepare("SELECT peer_device_id FROM unapplied_change_marks WHERE since IS NOT NULL")
				.pluck()
				.all(),
		).toEqual([""]);
	});

	it("uses a different stand-in for the same text as a change, a memory and a writer", () => {
		const same = change("same", { entity_id: "same", clock_device_id: "same" });

		recordingUnapplied(db, () => noteUnappliedOp(db, from(PEER), same, "two_copies"));

		const [row] = rows();
		expect(new Set([row?.change_token, row?.key_token, row?.writer_token]).size).toBe(3);
	});

	it.each([
		["text that is no time", "soon", 3, null, 3],
		["a time too far off to write in 24 characters", "+275000-01-01T00:00:00Z", -1, null, null],
	])("leaves out %s", (_case, time, rev, changedAt, version) => {
		const odd = change("odd-op", { clock_updated_at: time, clock_rev: rev });

		recordingUnapplied(db, () => noteUnappliedOp(db, from(PEER), odd, "two_copies"));

		expect(rows()).toMatchObject([{ changed_at: changedAt, version }]);
	});

	it.each([
		["holds terminal control characters", "\u001b[2J\u0007"],
		["already looks like a digest", "a".repeat(64)],
		["is very long", "x".repeat(100_000)],
	])("stores a fixed-size stand-in for a change ID that %s", (_case, opId) => {
		twoCopies();

		pull([change(opId)]);

		const [row] = rows();
		expect(row?.change_token).toMatch(/^[0-9a-f]{64}$/);
		expect(row?.change_token).not.toBe(opId);
		expect(new Set([row?.change_token, row?.key_token, row?.writer_token]).size).toBe(3);
	});
});

describe("notes past the limit of one pass", () => {
	const item = (index: number) => change(`op-${index}`, { clock_rev: index });
	const skip = (index: number) => noteUnappliedOp(db, from(PEER), item(index), "two_copies");
	const refuse = (index: number) => noteRefusedBatch(db, from(PEER), [item(index)], null);

	/** Notes 1,001 changes and then fails, as work that sync tries again does. */
	const failAfter = (noteOne: (index: number) => void) => () =>
		recordingUnapplied(db, () => {
			for (let index = 0; index <= 1_000; index += 1) noteOne(index);
			throw new Error("fixture");
		});

	it("are forgotten with the rest when the work fails", () => {
		expect(failAfter(skip)).toThrow("fixture");

		expect(countUnappliedChanges(db)).toEqual({ count: 0, more: false });
	});

	it("are kept for refusals, which are final", () => {
		expect(failAfter(refuse)).toThrow("fixture");

		expect(countUnappliedChanges(db)).toEqual({ count: 1_000, more: true });
	});
});

describe("a refused unit", () => {
	it("is kept apart as a batch, a snapshot page and each later snapshot", () => {
		twoCopies(db, LANE_KEY, ["local-default", "local-default"]);
		const batch = [laneOp(LANE_KEY, "first-op")];

		applyCoordinatorFreeOps(db, batch, lane);
		for (const snapshotId of ["snapshot-1", "snapshot-2", "snapshot-2"])
			applyCoordinatorFreeSnapshot(db, batch.map(snapshotItem), { ...lane, snapshotId });

		expect(rows().map(({ path }) => path)).toEqual([
			"paired",
			"paired_snapshot",
			"paired_snapshot",
		]);
	});

	it("keeps 20 copies, and one from every Space that holds any", () => {
		const keys = Array.from({ length: 25 }, (_, index) => `key:${index}`);
		const ids = keys.map((key) => copy(db, key));
		const elsewhere = copy(db, keys[24], "scope-b");
		const items = keys.map((key) => change(key, { entity_id: key }));

		recordingUnapplied(db, () => noteRefusedBatch(db, from(PEER), items, null));

		expect(rows()).toMatchObject([{ copy_ids: JSON.stringify([...ids.slice(0, 19), elsewhere]) }]);
	});

	it("keeps one copy from every Space, also beyond 20", () => {
		const keys = Array.from({ length: 22 }, (_, index) => `key:${index}`);
		const ids = keys.map((key, index) => copy(db, key, `scope-${index}`));
		const items = keys.map((key) => change(key, { entity_id: key }));

		recordingUnapplied(db, () => noteRefusedBatch(db, from(PEER), items, null));

		expect(rows()).toMatchObject([{ copy_ids: JSON.stringify(ids) }]);
	});

	it("names only the copies of the memory that a snapshot left out", () => {
		grantScope("scope-a");
		const ids = twoCopies(db, KEY, ["scope-a", "scope-a"]);
		copy(db, "key:neighbour");
		storePlacementId(db, ids[0] as number, "0123456789abcdef0123456789abcdef");
		const items = ["key:neighbour", KEY].map((key) =>
			snapshotItem(change(key, { entity_id: key })),
		);

		const result = applyBootstrapSnapshot(db, PEER, items, {
			generation: 2,
			snapshot_id: "next",
			baseline_cursor: null,
			scope_id: "scope-a",
			retained_floor_cursor: null,
			reset_required: true,
			reason: "generation_mismatch",
		});

		expect(result.error).toBeUndefined();
		expect(rows()).toMatchObject([
			{ kind: "content", reason: "unclear_placement", copy_ids: JSON.stringify(ids) },
		]);
	});
});

describe("the planner says a change was left out as unclear", () => {
	const clock = (rev: number) => [rev, NOW, "creator"] as const;
	const held = (id: number, rev: number) =>
		({
			id,
			scopeId: "source",
			origin: "creator",
			shared: true,
			state: "live",
			clock: clock(rev),
		}) as const;
	const plan = (state: "deleted" | "inactive" | "live", rev: number) =>
		planProjectMove({
			incoming: {
				scopeId: "source",
				origin: "creator",
				shared: true,
				state,
				kind: "upsert",
				clock: clock(rev),
			},
			held: [held(1, 2), held(2, 4)],
			pairs: [{ source: "source", boundary: "boundary", canUseBoundary: true }],
		} satisfies MoveFacts);

	it.each(["deleted", "inactive"] as const)(
		"only for a %s change that is newer than every copy",
		(state) => {
			expect(plan(state, 5)).toEqual({
				action: "none",
				scopeId: "source",
				unclear: "several_copies",
			});
			expect(plan(state, 3)).toEqual({ action: "none", scopeId: "source" });
		},
	);

	it("also when a recorded deletion covers the copies", () => {
		const covered = (state: "deleted" | "live", rev: number) =>
			planProjectMove({
				incoming: {
					scopeId: "source",
					origin: "creator",
					shared: true,
					state,
					kind: "upsert",
					clock: clock(rev),
				},
				held: [held(1, 2), held(2, 4)],
				pairs: [{ source: "source", boundary: "boundary", canUseBoundary: true }],
				durableDeletion: { clock: clock(6), scopes: ["source", "boundary"] },
			} satisfies MoveFacts);

		expect(covered("deleted", 7)).toMatchObject({ action: "none", unclear: "several_copies" });
		// Older than a copy, or older than the deletion: it would have had no effect either way.
		expect(covered("deleted", 3)).toEqual({ action: "none", scopeId: "source" });
		expect(covered("live", 5)).toEqual({ action: "none", scopeId: "source" });
	});

	it("not for a change that can still be applied the ordinary way", () => {
		expect(plan("live", 5)).toEqual({ action: "ordinary", reason: "ambiguous" });
	});
});

it("is read only by status output, and to ask again for changes that were left out", () => {
	const packages = join(dirname(fileURLToPath(import.meta.url)), "../..");
	// Only each package's sources are listed. Walking whole packages reads their node_modules too.
	// The device model reads the list to check it. It is test code, like the files named as such.
	const sources = readdirSync(packages).flatMap((name) => {
		const src = join(packages, name, "src");
		if (!existsSync(src)) return [];
		return readdirSync(src, { recursive: true, encoding: "utf8" })
			.filter((file) => /\.tsx?$/.test(file) && !/test|fixtures|device-harness/.test(file))
			.map((file) => join(src, file));
	});
	const using = (pattern: RegExp) =>
		sources
			.filter((file) => pattern.test(readFileSync(file, "utf8")))
			.map((file) => relative(packages, file))
			.sort();

	// The package's exports, the status collector, the view of changes that wait, what Devices offers a
	// choice for, the tables' two owners and the daemon's sweep of repeated entries.
	expect(using(/copy-choice-offers\.js/)).toEqual(["core/src/index.ts"]);
	expect(using(/unapplied-changes-status\.js/)).toEqual([
		"core/src/copy-choice-offers.ts",
		"core/src/exchange-waiting-status.ts",
		"core/src/index.ts",
		"core/src/operational-status.ts",
	]);
	expect(using(/readUnappliedChanges|dismissUnapplied/)).toEqual([
		"cli/src/commands/sync-unapplied.ts",
		"cli/src/commands/sync.ts",
		"core/src/index.ts",
		"core/src/operational-status.ts",
		"core/src/unapplied-changes-status.ts",
		"viewer-server/src/application/sync-unapplied.ts",
	]);
	expect(using(/FROM unapplied_change/)).toEqual([
		"core/src/exchange-skipped.ts",
		"core/src/unapplied-changes-status.ts",
		"core/src/unapplied-changes.ts",
		"core/src/unapplied-repeats.ts",
	]);
});

it("renews a warning that was set before the current pairing", () => {
	db.prepare("UPDATE sync_peers SET created_at = ?").run(NOW);
	db.prepare("INSERT INTO unapplied_change_marks (peer_device_id, since) VALUES (?, ?)").run(
		PEER,
		"2020-01-01T00:00:00.000Z",
	);
	twoCopies();
	const items = Array.from({ length: 1_001 }, (_, index) => change(`op-${index}`));

	recordingUnapplied(db, () => {
		for (const item of items) noteUnappliedOp(db, from(PEER), item, "two_copies");
	});

	const since = db
		.prepare("SELECT since FROM unapplied_change_marks WHERE peer_device_id = ?")
		.pluck()
		.get(PEER) as string;
	expect(since > NOW).toBe(true);
});

it("writes no warning for a pairing that ended after the changes were noted", () => {
	twoCopies();
	const items = Array.from({ length: 1_001 }, (_, index) => change(`op-${index}`));

	recordingUnapplied(db, () => {
		for (const item of items) noteUnappliedOp(db, from(PEER), item, "two_copies");
		db.prepare("UPDATE sync_peers SET pairing_instance_id = 'pairing-2'").run();
	});

	expect(countUnappliedChanges(db)).toEqual({ count: 1_000, more: false });
});

describe("a full list with changes marked as seen", () => {
	const list = (first: number, count: number, reason: "two_copies" | "unreadable") =>
		recordingUnapplied(db, () => {
			for (let index = first; index < first + count; index += 1)
				noteUnappliedOp(db, from(PEER), change(`seen-${index}`), reason);
		});
	const total = (where = "") =>
		db.prepare(`SELECT COUNT(*) FROM unapplied_changes ${where}`).pluck().get();
	const seen = "WHERE dismissed_at IS NOT NULL";
	const dismissFirst = (count: number) =>
		db.exec(`UPDATE unapplied_changes SET dismissed_at = '2026-12-01', last_seen_at = '2026-12-01'
			WHERE id IN (SELECT id FROM unapplied_changes ORDER BY id LIMIT ${count})`);
	const marked = () =>
		db.prepare("SELECT 1 FROM unapplied_change_marks WHERE since IS NOT NULL").get() !== undefined;
	/** Fills the whole list with seen entries of other devices, one per device of them `apart`. */
	const fillStore = (devices: number) =>
		db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10000)
			INSERT INTO unapplied_changes(peer_device_id, pairing_instance, stream, change_token, kind,
				reason, path, copy_ids, first_seen_at, last_seen_at, dismissed_at)
			SELECT 'old-' || (i % ${devices}), '', '', i, 'content', 'unreadable', 'pull', '[]', '', '',
				'2026-12-01' FROM n`);

	it("gives a new change the place of one marked as seen when a device's list is full", () => {
		list(0, 1_000, "unreadable");
		dismissFirst(2);

		list(1_000, 1, "unreadable");

		expect([total(), total(seen), marked()]).toEqual([1_000, 1, false]);
	});

	it("gives a new change the place of one marked as seen when the whole list is full", () => {
		fillStore(20);

		list(0, 1, "unreadable");

		expect([total(), total(seen)]).toEqual([10_000, 9_999]);
	});

	it("keeps the last entry of a device, which says that changes were never applied", () => {
		fillStore(10_000);

		list(0, 1, "unreadable");

		expect([total(), total(seen)]).toEqual([10_001, 10_000]);
	});

	it("keeps the last seen entry of a device that also has an open one", () => {
		fillStore(10_000);
		db.exec(`INSERT INTO unapplied_changes(peer_device_id, pairing_instance, stream, change_token,
			kind, reason, path, copy_ids, first_seen_at, last_seen_at)
			VALUES ('old-1', '', '', 'open', 'content', 'unreadable', 'pull', '[]', '', '')`);

		list(0, 1, "unreadable");

		expect(total("WHERE peer_device_id = 'old-1' AND dismissed_at IS NOT NULL")).toBe(1);
	});

	it("keeps a seen entry for each set of Spaces that its copies are in", () => {
		fillStore(10_000);
		db.exec(`INSERT INTO unapplied_changes(peer_device_id, pairing_instance, stream, change_token,
			kind, reason, path, copy_ids, first_seen_at, last_seen_at, dismissed_at)
			VALUES ('old-1', '', '', 'elsewhere', 'content', 'unreadable', 'pull',
				'[${copy(db, "key:other", "scope-b")}]', '', '', '2026-12-01')`);

		list(0, 1, "unreadable");

		expect(total("WHERE peer_device_id = 'old-1'")).toBe(2);
	});

	it("keeps seen entries about copies, which sync still reads", () => {
		list(0, 1_000, "two_copies");
		dismissFirst(2);

		list(1_000, 1, "two_copies");

		expect([total(), total(seen), marked()]).toEqual([1_001, 2, false]);
	});

	it("stops at twice the limit when no seen entry can make way", () => {
		list(0, 1_000, "two_copies");
		dismissFirst(1_000);
		list(1_000, 1_000, "two_copies");
		db.exec("UPDATE unapplied_changes SET dismissed_at = '2026-12-01'");

		list(2_000, 1, "two_copies");

		expect([total(), marked()]).toEqual([2_000, true]);
	});
});
