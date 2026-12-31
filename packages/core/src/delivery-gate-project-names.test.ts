/*
 * Which Project name a pairing's Project filter is checked against, on each path a memory takes.
 *
 * A stored memory can name one Project itself and another, or none, through its session, and a
 * queued change carries the name it was recorded with. The paths do not all read the same one.
 * These tests pin which name decides, so a shared decision that is given Project names
 * shows every path whose answer changes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Database, toJson } from "./db.js";
import {
	GATE_CONFIRMED_AT,
	GATE_LOCAL,
	GATE_PEER,
	GATE_SPACE,
	gateStore,
	insertGateMemory,
} from "./delivery-gate-test-fixtures.js";
import { recordOpCopy } from "./memory-copy-provenance.js";
import {
	applyReplicationOps,
	filterReplicationOpsForSyncWithStatus,
	loadMemorySnapshotPageForPeer,
	opsStillSendableToPeer,
	setSyncResetState,
} from "./sync-replication.js";
import { pairedSender } from "./test-utils.js";
import type { ReplicationOp } from "./types.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("./coordinator-settings.js", () => ({ coordinatorGap: () => null }));

const KEY = "gate-own";
const BASELINE = "2026-01-01T00:00:00Z|baseline";

type OpType = "upsert" | "delete";
type Name = string | null;

/** The Project names one memory carries: its own, its session's, and its queued change's. */
interface Names {
	memory: Name;
	session: Name;
	change: Name;
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"], now: new Date(GATE_CONFIRMED_AT) });
	vi.stubEnv("CODEMEM_SYNC_PROJECTS_INCLUDE", undefined);
	vi.stubEnv("CODEMEM_SYNC_PROJECTS_EXCLUDE", undefined);
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

function change(opType: OpType, project: Name, author: string): ReplicationOp {
	const content = {
		project,
		title: "Note",
		body_text: "Body",
		kind: "discovery",
		visibility: "shared",
		scope_id: GATE_SPACE,
		origin_device_id: author,
	};
	return {
		op_id: "op-gate",
		entity_type: "memory_item",
		entity_id: KEY,
		op_type: opType,
		payload_json: opType === "delete" ? null : toJson(content),
		clock_rev: 1,
		clock_updated_at: GATE_CONFIRMED_AT,
		clock_device_id: author,
		device_id: author,
		created_at: GATE_CONFIRMED_AT,
		scope_id: GATE_SPACE,
	};
}

type Filter = { include: string[] } | { exclude: string[] };

async function storeWithFilter(filter: Filter): Promise<Database> {
	const db = await gateStore();
	const lists = { include: null, exclude: null, ...filter };
	db.prepare("UPDATE sync_peers SET projects_include_json = ?, projects_exclude_json = ?").run(
		lists.include && toJson(lists.include),
		lists.exclude && toJson(lists.exclude),
	);
	return db;
}

function paged(db: Database): boolean {
	const boundary = { generation: 1, snapshot_id: "gate-snapshot", baseline_cursor: BASELINE };
	setSyncResetState(db, boundary, GATE_SPACE);
	const page = loadMemorySnapshotPageForPeer(db, {
		peerDeviceId: GATE_PEER,
		localDeviceId: GATE_LOCAL,
		scopeId: GATE_SPACE,
		generation: 1,
		snapshotId: boundary.snapshot_id,
		baselineCursor: BASELINE,
	});
	return page.items.length > 0;
}

/** Whether each path sends the memory to a device whose pairing has this filter. */
async function sent(opType: OpType, names: Names, filter: Filter) {
	const db = await storeWithFilter(filter);
	const memoryId = insertGateMemory(db, {
		project: names.memory,
		sessionProject: names.session,
		deleted: opType === "delete",
	});
	const op = change(opType, names.change, GATE_LOCAL);
	recordOpCopy(db, op.op_id, memoryId);
	const [picked] = filterReplicationOpsForSyncWithStatus(db, [op], GATE_PEER, {
		localDeviceId: GATE_LOCAL,
	});
	const answers = {
		picked: picked.length > 0,
		rechecked: opsStillSendableToPeer(db, [op], GATE_PEER, GATE_LOCAL).length > 0,
		paged: paged(db),
	};
	db.close();
	return answers;
}

const ONLY_GARDEN: Filter = { include: ["garden"] };
const NOT_GARDEN: Filter = { exclude: ["garden"] };
const EVERYWHERE = { picked: true, rechecked: true, paged: true };
const NOWHERE = { picked: false, rechecked: false, paged: false };

describe("the Project name a send is filtered by", () => {
	it("is the session's name for a memory that names no Project itself", async () => {
		const names = { memory: null, session: "garden", change: "garden" };

		expect(await sent("upsert", names, ONLY_GARDEN)).toEqual(EVERYWHERE);
		expect(await sent("upsert", names, NOT_GARDEN)).toEqual(NOWHERE);
	});

	it("is the memory's own name too when the session has none, so excluding it holds it back", async () => {
		const names = { memory: "garden", session: null, change: null };

		expect(await sent("upsert", names, NOT_GARDEN)).toEqual(NOWHERE);
		expect(await sent("upsert", { ...names, memory: "/src/garden" }, NOT_GARDEN)).toEqual(NOWHERE);
		expect(await sent("upsert", { ...names, session: "  " }, NOT_GARDEN)).toEqual(NOWHERE);
		expect(await sent("upsert", { ...names, memory: "orchard" }, NOT_GARDEN)).toEqual(EVERYWHERE);
	});

	it("is no name at all under an include list when the session has none", async () => {
		const names = { memory: "garden", session: null, change: null };

		expect(await sent("upsert", names, ONLY_GARDEN)).toEqual(NOWHERE);
	});

	it("does not hold back the deletion of a memory whose session has none", async () => {
		const names = { memory: "garden", session: null, change: null };

		// A device sent the memory before its own name was checked still has to drop it.
		expect(await sent("delete", names, NOT_GARDEN)).toEqual(EVERYWHERE);
	});

	it("is checked under the queued change's own name too, each time a push decides", async () => {
		const names = { memory: "garden", session: "garden", change: "orchard" };

		expect(await sent("upsert", names, ONLY_GARDEN)).toEqual({ ...NOWHERE, paged: true });
		expect(await sent("upsert", names, NOT_GARDEN)).toEqual(NOWHERE);
	});

	it("is the session's name for a deletion, and none just before it is sent", async () => {
		const names = { memory: "garden", session: "garden", change: null };

		expect(await sent("delete", names, ONLY_GARDEN)).toEqual(EVERYWHERE);
		expect(await sent("delete", names, NOT_GARDEN)).toEqual({ ...NOWHERE, rechecked: true });
	});

	it("keeps content back under either filter when the memory and session disagree", async () => {
		const names = { memory: "garden", session: "orchard", change: "orchard" };

		expect(await sent("upsert", names, ONLY_GARDEN)).toEqual(NOWHERE);
		expect(await sent("upsert", names, NOT_GARDEN)).toEqual(NOWHERE);
		expect(await sent("delete", names, NOT_GARDEN)).toEqual(EVERYWHERE);
	});
});

describe("a change this device pulls", () => {
	it("applies whatever its pairing's Project filter says", async () => {
		const db = await storeWithFilter(NOT_GARDEN);
		const op = change("upsert", "garden", GATE_PEER);
		const result = applyReplicationOps(db, [op], GATE_LOCAL, undefined, {
			...pairedSender(db, GATE_PEER),
			inboundScopeValidation: { peerDeviceId: GATE_PEER },
		});

		expect(result).toMatchObject({ applied: 1, errors: [] });
		db.close();
	});
});
