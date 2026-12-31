/*
 * What each place that sends answers when something changes after a memory was picked.
 *
 * A push picks a change and decides again right before the request. Changes for a reply are prepared,
 * and decided again right before its first byte. A snapshot decides when it reads a page. One table
 * asks all of them the same question, so a check that is missing on one path shows. Removals answer differently on purpose: once picked,
 * they go out, because a peer must be able to drop what it no longer may have.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Database, toJson } from "./db.js";
import {
	arrangeGateState,
	GATE_CONFIRMED_AT,
	GATE_LOCAL,
	GATE_PEER,
	GATE_SPACE,
	gateStore,
	insertGateMemory,
} from "./delivery-gate-test-fixtures.js";
import { recordOpCopy } from "./memory-copy-provenance.js";
import {
	filterReplicationOpsForSyncWithStatus,
	loadCoordinatorFreeSnapshotPage,
	loadMemorySnapshotPageForPeer,
	opsStillSendableToPeer,
	prepareReply,
	setSyncResetState,
} from "./sync-replication.js";
import type { ReplicationOp } from "./types.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("./coordinator-settings.js", () => ({ coordinatorGap: () => null }));

const KEY = "gate-own";
const OTHER_SPACE = "gate-other-space";
const BASELINE = "2026-01-01T00:00:00Z|baseline";
const PAIR = { peerDeviceId: GATE_PEER, localDeviceId: GATE_LOCAL };

let db: Database;
beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"], now: new Date(GATE_CONFIRMED_AT) });
	vi.stubEnv("CODEMEM_SYNC_PROJECTS_INCLUDE", undefined);
	vi.stubEnv("CODEMEM_SYNC_PROJECTS_EXCLUDE", undefined);
	db = await gateStore();
	setSyncResetState(
		db,
		{ generation: 1, snapshot_id: "gate-snapshot", baseline_cursor: BASELINE },
		GATE_SPACE,
	);
});
afterEach(() => {
	db.close();
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

const change = (fields: Partial<ReplicationOp>): ReplicationOp => ({
	op_id: "op-gate",
	entity_type: "memory_item",
	entity_id: KEY,
	op_type: "upsert",
	payload_json: null,
	clock_rev: 1,
	clock_updated_at: GATE_CONFIRMED_AT,
	clock_device_id: GATE_LOCAL,
	device_id: GATE_LOCAL,
	created_at: GATE_CONFIRMED_AT,
	scope_id: GATE_SPACE,
	...fields,
});

const content = (scopeId: string) =>
	change({
		scope_id: scopeId,
		payload_json: toJson({
			project: "garden",
			body_text: "Body",
			visibility: "shared",
			scope_id: scopeId,
			origin_device_id: GATE_LOCAL,
		}),
	});

const pick = (op: ReplicationOp, coordinatorFree?: { peerEligible: () => boolean }) => {
	const input = { localDeviceId: GATE_LOCAL, supportsReassignScope: true, coordinatorFree };
	return filterReplicationOpsForSyncWithStatus(db, [op], GATE_PEER, input)[0];
};

const run = (sql: string) => () => db.prepare(sql).run();
const LEFT_THE_SPACE = "a member of a Space this device left locally";

/** A newer copy elsewhere, whose record says the memory moved out of the Space it was picked in. */
function movedCopy(from: string) {
	const id = insertGateMemory(db);
	const moved = { last_project_space_refile: { old_scope_id: from } };
	db.prepare("UPDATE memory_items SET scope_id = ?, rev = 5, metadata_json = ? WHERE id = ?").run(
		OTHER_SPACE,
		toJson(moved),
		id,
	);
}

/** What can happen to a memory, its Project or the peer after a page or batch was put together. */
const AFTER_PICKING = {
	"nothing changes": () => {},
	"another memory is written": () => insertGateMemory(db, { key: "gate-unrelated" }),
	"it turns private": run("UPDATE memory_items SET visibility = 'private'"),
	"it is forgotten": run(`UPDATE memory_items SET active = 0, deleted_at = '${GATE_CONFIRMED_AT}'`),
	"it is stored a second time": () => insertGateMemory(db),
	"it names the actor from before setup": run("UPDATE memory_items SET actor_id = 'local:local'"),
	"its session names another Project": run("UPDATE sessions SET project = 'orchard'"),
	"the peer's filter excludes its Project": run(
		`UPDATE sync_peers SET projects_exclude_json = '["garden"]'`,
	),
	"the shared filter excludes its Project": () =>
		vi.stubEnv("CODEMEM_SYNC_PROJECTS_EXCLUDE", "garden"),
	"its place in the Space is retired": run(`INSERT INTO memory_scope_retirements(entity_id,
		source_device_id, retired_scope_id, retired_at)
		VALUES ('${KEY}', '${GATE_LOCAL}', '${GATE_SPACE}', '${GATE_CONFIRMED_AT}')`),
	"this device leaves the Space": () => arrangeGateState(db, LEFT_THE_SPACE, GATE_PEER),
	"it is edited": run("UPDATE memory_items SET rev = 2"),
	"the peer loses its membership": () => arrangeGateState(db, "a revoked member", GATE_PEER),
	"a newer copy says it moved": () => movedCopy(GATE_SPACE),
} satisfies Record<string, () => unknown>;
type Event = keyof typeof AFTER_PICKING;
const EVENTS = Object.keys(AFTER_PICKING) as Event[];

/** Each place that decides about content right before it goes out. */
const SENT = { push: "sent", changesReply: "sent", snapshotPage: "sent" };
type Answers = Record<keyof typeof SENT, string>;
const KEPT: Answers = {
	push: "kept",
	changesReply: "kept",
	snapshotPage: "kept",
};

const CONTENT: Record<Event, Answers> = {
	"nothing changes": SENT,
	"another memory is written": SENT,
	"it turns private": KEPT,
	"it is forgotten": KEPT,
	"it is stored a second time": KEPT,
	"it names the actor from before setup": KEPT,
	"its session names another Project": KEPT,
	"the peer's filter excludes its Project": KEPT,
	"the shared filter excludes its Project": KEPT,
	"its place in the Space is retired": KEPT,
	"this device leaves the Space": KEPT,
	// The change for the new version follows. A snapshot sends the row as it is by then.
	"it is edited": { ...SENT, push: "kept", changesReply: "kept" },
	// The gate on the whole Space refuses the snapshot, before its rows are read.
	"the peer loses its membership": { ...SENT, push: "kept", changesReply: "kept" },
	/*
	 * The record that a memory moved can come from another device, and nothing proves who made it. A
	 * snapshot brings the copy later if the record was wrong. A change that is passed over is gone.
	 */
	"a newer copy says it moved": { ...KEPT, push: "sent", changesReply: "sent" },
};

const snapshotOptions = {
	...PAIR,
	scopeId: GATE_SPACE,
	generation: 1,
	snapshotId: "gate-snapshot",
	baselineCursor: BASELINE,
};
const answer = (sent: boolean) => (sent ? "sent" : "kept");
const paged = () => {
	const { items } = loadMemorySnapshotPageForPeer(db, snapshotOptions);
	return items.filter((item) => item.op_type === "upsert" && item.entity_id === KEY);
};

describe("content that was picked for a member of the Space", () => {
	it.each(EVENTS)("answers the same everywhere when %s", (event) => {
		const op = content(GATE_SPACE);
		recordOpCopy(db, op.op_id, insertGateMemory(db));
		const changes = prepareReply(db, PAIR);
		const picked = pick(op);
		const items = paged();
		changes.carries({ ops: picked, options: {} });
		expect([picked.length, items.length]).toEqual([1, 1]);

		AFTER_PICKING[event]();

		const pushed = opsStillSendableToPeer(db, picked, GATE_PEER, GATE_LOCAL);
		expect({
			push: answer(pushed.length === 1),
			changesReply: answer(changes.revision() === null),
			snapshotPage: answer(paged().length === 1),
		}).toEqual(CONTENT[event]);
	});
});

const REMOVALS = {
	"a deletion": change({ op_type: "delete" }),
	"a cleanup notice": change({
		op_type: "access_cleanup",
		scope_id: "local-default",
		payload_json: toJson({ cleanup_scope_id: GATE_SPACE, reason: "project_scope_reassignment" }),
	}),
	"a move out of the Space": change({
		op_type: "reassign_scope",
		payload_json: toJson({
			operation_id: "move",
			memory_id: KEY,
			old_scope_id: GATE_SPACE,
			new_scope_id: OTHER_SPACE,
			revision: 1,
			side: "old",
		}),
	}),
};
const removals = Object.keys(REMOVALS) as (keyof typeof REMOVALS)[];

describe.each(removals)("%s that was picked", (kind) => {
	it.each(EVENTS)("still goes out when %s", (event) => {
		insertGateMemory(db, { deleted: true });
		const reply = prepareReply(db, PAIR);
		const picked = pick(REMOVALS[kind]);
		reply.carries({ ops: picked, options: {} });
		expect(picked).toHaveLength(1);

		AFTER_PICKING[event]();

		expect(opsStillSendableToPeer(db, picked, GATE_PEER, GATE_LOCAL)).toEqual(picked);
		expect(reply.revision()).toBeNull();
		expect(reply.withoutContent()).toBeNull();
	});
});

it("sends a cleanup notice to a device that shares no Space any more", () => {
	arrangeGateState(db, "a revoked member", GATE_PEER);
	const [picked] = pick(REMOVALS["a cleanup notice"]);

	expect(picked).toBeDefined();
	expect(opsStillSendableToPeer(db, picked ? [picked] : [], GATE_PEER, GATE_LOCAL)).toHaveLength(1);
});

describe("a reply with a memory that may no longer go out and a deletion", () => {
	const excludeProject = AFTER_PICKING["the peer's filter excludes its Project"];

	it.each([
		["the filter excludes them", excludeProject],
		[
			"nothing can be decided",
			() =>
				db.exec(`UPDATE sessions SET project = 'orchard';
					ALTER TABLE memory_items RENAME TO memory_items_gone`),
		],
	])("keeps the deletion, and leaves the peer's position, when %s", (_name, happens) => {
		const op = content(GATE_SPACE);
		recordOpCopy(db, op.op_id, insertGateMemory(db));
		insertGateMemory(db, { key: "gate-gone", deleted: true });
		const deletion = change({ op_id: "op-gone", op_type: "delete", entity_id: "gate-gone" });
		const reply = prepareReply(db, PAIR);
		reply.carries({ ops: [...pick(op), ...pick(deletion)], options: {} });

		happens();

		const removalsOnly = { ops: [deletion], next_cursor: null, scan_cursor: undefined };
		expect(reply.revision()).toEqual(removalsOnly);
		expect(reply.withoutContent()).toEqual(removalsOnly);
	});
});

it("sends no move whose Spaces can't be read", () => {
	const op = content(GATE_SPACE);
	recordOpCopy(db, op.op_id, insertGateMemory(db));
	expect(pick(op)).toHaveLength(1);
	expect(pick({ ...op, op_type: "reassign_scope" })).toEqual([]);
});

describe("a pair without a coordinator", () => {
	const lane = { peerEligible: () => true };
	const page = () => loadCoordinatorFreeSnapshotPage(db, PAIR).items;

	it("gets no removal from a Space, even one picked for a member of it", () => {
		insertGateMemory(db, { deleted: true });
		const picked = pick(REMOVALS["a deletion"]);
		const send = (options = {}) =>
			opsStillSendableToPeer(db, picked, GATE_PEER, GATE_LOCAL, options).length;

		expect([send(), send({ coordinatorFree: lane })]).toEqual([1, 0]);
	});

	it.each([
		["nothing changes", SENT],
		["another memory is written", SENT],
		["it turns private", KEPT],
		["it is forgotten", { ...KEPT, snapshotPage: "deletion" }],
		["it is stored a second time", KEPT],
		["the peer's filter excludes its Project", KEPT],
		["it is edited", { ...SENT, push: "kept", changesReply: "kept" }],
		["a newer copy says it moved", KEPT],
	] as const)("gets the same answer everywhere when %s", (event, expected) => {
		const op = content("local-default");
		const id = insertGateMemory(db);
		db.prepare("UPDATE memory_items SET scope_id = 'local-default' WHERE id = ?").run(id);
		recordOpCopy(db, op.op_id, id);
		const changes = prepareReply(db, PAIR);
		const picked = pick(op, lane);
		const items = page();
		changes.carries({ ops: picked, options: { coordinatorFree: lane } });
		expect([picked.length, items.length]).toEqual([1, 1]);

		if (event === "a newer copy says it moved") movedCopy("local-default");
		else AFTER_PICKING[event]();

		const free = { coordinatorFree: lane };
		const [item] = page();
		expect({
			push: answer(opsStillSendableToPeer(db, picked, GATE_PEER, GATE_LOCAL, free).length === 1),
			changesReply: answer(changes.revision() === null),
			snapshotPage: item?.op_type === "delete" ? "deletion" : answer(item !== undefined),
		}).toEqual(expected);
	});
});

it("derives no deletion for a copy that is stored twice, while the logged deletion goes out", () => {
	insertGateMemory(db, { deleted: true });
	const picked = pick(REMOVALS["a deletion"]);
	const derived = () => {
		const { items } = loadMemorySnapshotPageForPeer(db, snapshotOptions);
		return items.filter((item) => item.op_type === "delete").map((item) => item.entity_id);
	};
	expect(derived()).toEqual([KEY]);

	insertGateMemory(db, { deleted: true });

	expect(derived()).toEqual([]);
	expect(opsStillSendableToPeer(db, picked, GATE_PEER, GATE_LOCAL)).toEqual(picked);
});
