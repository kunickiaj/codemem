/*
 * What each per-memory filter answers for the same access state and Project record.
 *
 * After a gate allows a Space, each memory in it is filtered again: when a push picks it and
 * again just before it is sent, when a snapshot page includes it, and when a change or a
 * snapshot item arrives. Content and deletions follow different rules. These tests pin
 * today's answers side by side, disagreements included, so moving the filters onto one shared
 * decision shows every answer that would change.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Database, toJson } from "./db.js";
import {
	afterConfirmation,
	GATE_CONFIRMED_AT,
	GATE_LOCAL,
	GATE_PEER,
	GATE_SPACE,
	GATE_STATE_NAMES,
	type GateStateName,
	gateStore,
	gateStoreIn,
	insertGateMemory,
	storeGateKey,
} from "./delivery-gate-test-fixtures.js";
import { recordOpCopy } from "./memory-copy-provenance.js";
import { PROJECT_NAME_SOURCE_METADATA_KEY } from "./project-space-filing.js";
import { confirmTestProjectSpaces } from "./project-space-test-fixtures.js";
import { applyBootstrapSnapshot } from "./sync-bootstrap.js";
import {
	applyReplicationOps,
	filterReplicationOpsForSyncWithStatus,
	loadMemorySnapshotPageForPeer,
	opsStillSendableToPeer,
	setSyncResetState,
} from "./sync-replication.js";
import { pairedSender, pairedSnapshotSender } from "./test-utils.js";
import { TransferPausedError } from "./transfer-paused.js";
import type { ReplicationOp, SyncMemorySnapshotItem } from "./types.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("./coordinator-settings.js", () => ({ coordinatorGap: () => null }));

const MONTH = 30 * 24 * 60 * 60_000;
const BASELINE = "2026-01-01T00:00:00Z|baseline";
const BOUNDARY = { generation: 1, snapshot_id: "gate-snapshot", baseline_cursor: BASELINE };
/** A device that wrote a memory this device received, and that is in no pairing here. */
const AUTHOR = "gate-author";

type OpType = "upsert" | "delete";

function memoryOp(
	key: string,
	opType: OpType,
	{ project = "garden", author = GATE_PEER } = {},
): ReplicationOp {
	const content = {
		project,
		title: key,
		body_text: "Body",
		kind: "discovery",
		visibility: "shared",
		scope_id: GATE_SPACE,
		origin_device_id: author,
		created_at: GATE_CONFIRMED_AT,
		updated_at: GATE_CONFIRMED_AT,
	};
	return {
		op_id: `op-${key}`,
		entity_type: "memory_item",
		entity_id: key,
		op_type: opType,
		payload_json: opType === "delete" ? null : toJson(content),
		clock_rev: opType === "delete" ? 2 : 1,
		clock_updated_at: GATE_CONFIRMED_AT,
		clock_device_id: author,
		device_id: author,
		created_at: GATE_CONFIRMED_AT,
		scope_id: GATE_SPACE,
	};
}

interface HeldMemory {
	author?: string;
	project?: string;
	sessionProject?: string;
	/** The Project name was chosen for the session, so this device's own copy may be filed by it. */
	chosen?: boolean;
}

/** Stores a memory this device holds in the Space, and returns the op that would send it. */
function holdMemory(db: Database, opType: OpType, memory: HeldMemory = {}): ReplicationOp {
	const { author = GATE_LOCAL, project = "garden", sessionProject = project } = memory;
	const memoryId = insertGateMemory(db, {
		deviceId: author,
		project,
		sessionProject,
		deleted: opType === "delete",
		sessionMetadata: memory.chosen ? { [PROJECT_NAME_SOURCE_METADATA_KEY]: "chosen" } : undefined,
	});
	const op = memoryOp("gate-own", opType, { project: sessionProject, author });
	if (opType === "upsert") recordOpCopy(db, op.op_id, memoryId);
	return op;
}

/** Whether a push picks the op, skips it for good, or holds it for a later pass. */
function picked(db: Database, op: ReplicationOp): string {
	let held = false;
	const [allowed, , skipped] = filterReplicationOpsForSyncWithStatus(db, [op], GATE_PEER, {
		localDeviceId: GATE_LOCAL,
		onProjectMoveHeld: () => {
			held = true;
		},
	});
	if (allowed.length > 0) return "sent";
	return held ? "held" : `skipped: ${skipped?.reason}`;
}

/** The last check, made when the batch is built. */
const rechecked = (db: Database, op: ReplicationOp) =>
	opsStillSendableToPeer(db, [op], GATE_PEER, GATE_LOCAL).length > 0 ? "sent" : "left out";

const answerOrPause = (answer: () => string): string => {
	try {
		return answer();
	} catch (error) {
		if (error instanceof TransferPausedError) return "paused";
		throw error;
	}
};

/** Whether a snapshot page of the Space includes the stored memory. */
const paged = (db: Database) =>
	answerOrPause(() => {
		setSyncResetState(db, BOUNDARY, GATE_SPACE);
		const { items } = loadMemorySnapshotPageForPeer(db, {
			peerDeviceId: GATE_PEER,
			localDeviceId: GATE_LOCAL,
			scopeId: GATE_SPACE,
			generation: BOUNDARY.generation,
			snapshotId: BOUNDARY.snapshot_id,
			baselineCursor: BASELINE,
		});
		return items.length > 0 ? "sent" : "left out";
	});

const holdsActive = (db: Database, key: string) =>
	db.prepare("SELECT 1 FROM memory_items WHERE import_key = ? AND active = 1").get(key) !==
	undefined;

/** What this device does with the peer's new memory, or its deletion of one it sent before. */
function received(db: Database, opType: OpType): string {
	const key = "gate-arrival";
	if (opType === "delete") insertGateMemory(db, { key, deviceId: GATE_PEER });
	const op = memoryOp(key, opType);
	const result = applyReplicationOps(db, [op], GATE_LOCAL, undefined, {
		...pairedSender(db, GATE_PEER),
		inboundScopeValidation: { peerDeviceId: GATE_PEER },
	});
	if (holdsActive(db, key) === (opType === "upsert")) return "applied";
	const error = result.errors[0]?.replace(`op ${op.op_id}: `, "");
	return result.rejections?.[0]?.reason ?? error ?? "skipped";
}

/**
 * What this device does with an item of a snapshot it asked the peer for. `recordsReread` is the
 * second try, after the Project records were read again since the snapshot arrived.
 */
const applySnapshotItem = (db: Database, { recordsReread }: { recordsReread: boolean }) =>
	answerOrPause(() => {
		const op = memoryOp("gate-arrival", "upsert");
		const item: SyncMemorySnapshotItem = {
			entity_id: op.entity_id,
			op_type: "upsert",
			payload_json: op.payload_json,
			clock_rev: op.clock_rev,
			clock_updated_at: op.clock_updated_at,
			clock_device_id: op.clock_device_id,
		};
		const reset = {
			reset_required: true as const,
			reason: "stale_cursor" as const,
			...BOUNDARY,
			retained_floor_cursor: null,
			scope_id: GATE_SPACE,
		};
		const result = applyBootstrapSnapshot(db, GATE_PEER, [item], reset, undefined, {
			...pairedSnapshotSender(db, GATE_LOCAL, GATE_PEER),
			recordsReadSinceArrival: () => recordsReread,
		});
		if (result.error) return result.error;
		return holdsActive(db, op.entity_id) ? "applied" : "left out";
	});
const bootstrapped = (db: Database) => applySnapshotItem(db, { recordsReread: false });
const bootstrappedAgain = (db: Database) => applySnapshotItem(db, { recordsReread: true });

let directory: string;
beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"], now: new Date(GATE_CONFIRMED_AT) });
	directory = mkdtempSync(join(tmpdir(), "codemem-delivery-gate-memory-"));
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

type Answers = Record<string, string>;

/** Asks each filter about its own copy of the store, so one answer never changes the next. */
async function ask(
	open: () => Promise<Database>,
	filters: Record<string, (db: Database) => string>,
): Promise<Answers> {
	const answers: Answers = {};
	for (const [name, answer] of Object.entries(filters)) {
		const db = await open();
		answers[name] = answer(db);
		db.close();
	}
	return answers;
}

const outgoing = (opType: OpType, memory?: HeldMemory) => ({
	picked: (db: Database) => picked(db, holdMemory(db, opType, memory)),
	rechecked: (db: Database) => rechecked(db, holdMemory(db, opType, memory)),
	paged: (db: Database) => {
		holdMemory(db, opType, memory);
		return paged(db);
	},
});

const SENT = { picked: "sent", rechecked: "sent", paged: "sent" };
const NOT_PUSHED = { picked: "skipped: scope_filter", rechecked: "left out" };
/** A snapshot page checks no membership. The gate on the whole Space does, before it. */
const ONLY_PAGED = { ...NOT_PUSHED, paged: "sent" };
/** Content waits, and the check before sending leaves it out. */
const WAITS = { picked: "held", rechecked: "left out", paged: "paused" };
const NOT_SENT = { ...NOT_PUSHED, paged: "left out" };

interface StateAnswers {
	outgoing: typeof SENT;
	/** The refusal of an arrival, by which device is in the state. */
	received: { peer: string; local: string };
	/** The same for an item of a snapshot. */
	bootstrapped: { peer: string; local: string };
}

const both = (reason: string) => ({ peer: reason, local: reason });
const ALLOWED: StateAnswers = {
	outgoing: SENT,
	received: both("applied"),
	bootstrapped: both("applied"),
};
/** Arrivals need the sender's proof. Sends need none, and neither does this device receiving. */
const UNPROVEN: StateAnswers = {
	...ALLOWED,
	received: { peer: "sender_not_member", local: "applied" },
};
const refused = (received: StateAnswers["received"]): StateAnswers => ({
	outgoing: ONLY_PAGED,
	received,
	bootstrapped: both("applied"),
});
const NOT_MEMBER = { peer: "sender_not_member", local: "receiver_not_member" };

const STATE_ANSWERS: Record<GateStateName, StateAnswers> = {
	"a current, proven member": ALLOWED,
	"a member whose proof is missing": UNPROVEN,
	"a member whose cached membership changed since the proof": UNPROVEN,
	"a member signing with a key the proof does not name": UNPROVEN,
	// Without a key nobody can say that the peer sent the snapshot, so it is refused as a whole.
	"a member with no key": {
		...UNPROVEN,
		bootstrapped: { peer: "missing_scope", local: "applied" },
	},
	"a member whose last refresh failed": ALLOWED,
	"a device with no membership": refused(NOT_MEMBER),
	"a revoked member": refused(both("stale_epoch")),
	"a member at an older epoch than the Space": refused(both("stale_epoch")),
	"a member of an archived Space": refused(both("stale_epoch")),
	"a member of a Space this device has no record of": refused(both("stale_epoch")),
	"a member this device's sharing rules refuse": refused(NOT_MEMBER),
	"a member of a Space no coordinator manages (manual)": refused(both("sender_not_member")),
	"a member of a Space no coordinator manages (invite)": refused(both("sender_not_member")),
	"a member of a Space kept on this device only": {
		...refused(both("missing_scope")),
		outgoing: NOT_SENT,
	},
	"a member of a Space with an authority this version does not know": {
		outgoing: WAITS,
		received: both("missing_scope"),
		bootstrapped: both("paused"),
	},
	"a member of a Space this device left locally": {
		outgoing: NOT_SENT,
		received: both("skipped"),
		bootstrapped: both("project_withdrawn"),
	},
};

function expectedOutgoing(state: GateStateName, deviceId: string, opType: OpType) {
	const answers = { ...STATE_ANSWERS[state].outgoing };
	// A snapshot page applies this device's sharing rules to the peer and not to itself.
	if (state === "a member this device's sharing rules refuse" && deviceId === GATE_PEER)
		answers.paged = "left out";
	// Deletions go out while content waits. Only a snapshot page waits as a whole.
	if (opType === "delete" && answers.picked === "held") answers.picked = "sent";
	// Once a push has picked a deletion, the check before sending lets it go.
	return opType === "delete" ? { ...answers, rechecked: "sent" } : answers;
}

describe.each([
	["the paired device", GATE_PEER, "peer"],
	["this device", GATE_LOCAL, "local"],
] as const)("when %s is", (_label, deviceId, side) => {
	const open = (state: GateStateName) => async () => {
		const { db, key } = await gateStoreIn(state, deviceId);
		storeGateKey(db, deviceId, key);
		return db;
	};

	it.each(GATE_STATE_NAMES)("%s, content", async (state) => {
		const filters = {
			...outgoing("upsert"),
			received: (db: Database) => received(db, "upsert"),
			bootstrapped,
		};

		const { received: arrival, bootstrapped: item } = STATE_ANSWERS[state];
		expect(await ask(open(state), filters)).toEqual({
			...expectedOutgoing(state, deviceId, "upsert"),
			received: arrival[side],
			bootstrapped: item[side],
		});
	});

	it.each(GATE_STATE_NAMES)("%s, deletions", async (state) => {
		const filters = {
			...outgoing("delete"),
			received: (db: Database) => received(db, "delete"),
		};

		expect(await ask(open(state), filters)).toEqual({
			...expectedOutgoing(state, deviceId, "delete"),
			received: STATE_ANSWERS[state].received[side],
		});
	});
});

it("ignores how old the membership confirmation is", async () => {
	const open = async () => {
		vi.setSystemTime(new Date(GATE_CONFIRMED_AT));
		const db = await gateStore();
		vi.setSystemTime(afterConfirmation(MONTH));
		return db;
	};

	expect(
		await ask(open, {
			...outgoing("upsert"),
			received: (db) => received(db, "upsert"),
			bootstrapped,
		}),
	).toEqual({ ...SENT, received: "applied", bootstrapped: "applied" });
});

const COORDINATOR = "https://coordinator.example.test";
const GROUP = "gate-group";
const OTHER_SPACE = "gate-other-space";
/** Three sync intervals of the default two minutes: how long a records refresh stands. */
const RECORDS_STAND_FOR = 3 * 120_000;

/** What this device last read about the `garden` Project from the coordinator. */
interface RecordState {
	/** Each recorded Project and its Space. `garden` is in this Space unless named. */
	records?: Record<string, string>;
	/** A notice says `garden` left this Space. */
	left?: boolean;
	/** The records were never read. */
	never?: boolean;
	/** The latest read failed after an earlier one succeeded. */
	failed?: boolean;
	/** How long ago they were read. */
	ageMs?: number;
}

async function storeWithRecords(state: RecordState): Promise<Database> {
	const path = join(directory, "config.json");
	writeFileSync(
		path,
		JSON.stringify({ sync_coordinator_url: COORDINATOR, sync_coordinator_group: GROUP }),
	);
	vi.stubEnv("CODEMEM_CONFIG", path);
	vi.setSystemTime(new Date(GATE_CONFIRMED_AT));
	const db = await gateStore();
	const left = { revision: 2, project_name: "garden", left_scope_id: GATE_SPACE };
	const options = {
		coordinatorUrl: COORDINATOR,
		groupId: GROUP,
		records: state.records ?? { garden: GATE_SPACE },
		changes: state.left ? [left] : [],
	};
	if (!state.never) await confirmTestProjectSpaces(db, options);
	if (state.failed) {
		const beforeReply = () => {
			throw new Error("coordinator unreachable");
		};
		await confirmTestProjectSpaces(db, { ...options, beforeReply });
	}
	vi.setSystemTime(afterConfirmation(state.ageMs ?? 0));
	return db;
}

const HELD = { picked: "held", rechecked: "left out", paged: "left out" };
/** A page cannot leave out what it could not check, so the whole snapshot waits. */
const PAUSED = { ...HELD, paged: "paused" };
/** Nothing is left out of a snapshot until the records have been read again. */
const RECHECK = {
	received: "project_space_record_recheck",
	bootstrapped: "paused",
	bootstrappedAgain: "left out",
};

interface RecordAnswers {
	/** A received memory, or this device's own whose Project name was chosen for its session. */
	content: typeof SENT;
	/** This device's own memory whose Project name nothing vouches for. */
	ownUnfiled: typeof SENT;
	arrival: { received: string; bootstrapped: string; bootstrappedAgain: string };
	/** A deletion on a snapshot page. Pushed and received deletions never read the records. */
	pagedDeletion: string;
}

const RECORDED: RecordAnswers = {
	content: SENT,
	ownUnfiled: NOT_SENT,
	arrival: { received: "applied", bootstrapped: "applied", bootstrappedAgain: "applied" },
	pagedDeletion: "sent",
};
const ELSEWHERE: RecordAnswers = {
	content: NOT_SENT,
	ownUnfiled: NOT_SENT,
	arrival: RECHECK,
	pagedDeletion: "sent",
};
const UNCONFIRMED: RecordAnswers = {
	content: PAUSED,
	ownUnfiled: PAUSED,
	arrival: {
		received: "project_space_records_unconfirmed",
		bootstrapped: "paused",
		bootstrappedAgain: "paused",
	},
	pagedDeletion: "paused",
};

describe.each<[string, RecordState, RecordAnswers]>([
	["puts the Project in this Space", {}, RECORDED],
	["puts it in another Space", { records: { garden: OTHER_SPACE } }, ELSEWHERE],
	["says it left this Space", { records: {}, left: true }, ELSEWHERE],
	["never named it", { records: {} }, { ...ELSEWHERE, content: HELD, ownUnfiled: HELD }],
	["was never read", { never: true }, UNCONFIRMED],
	["could not be read again", { failed: true }, UNCONFIRMED],
	["was read three sync intervals ago", { ageMs: RECORDS_STAND_FOR }, RECORDED],
	["was read longer ago than that", { ageMs: RECORDS_STAND_FOR + 1 }, UNCONFIRMED],
])("when the coordinator's record %s", (_label, state, answers) => {
	const open = () => storeWithRecords(state);

	it("decides content by who wrote it and how its Project was named", async () => {
		expect(await ask(open, outgoing("upsert", { author: AUTHOR }))).toEqual(answers.content);
		expect(await ask(open, outgoing("upsert", { chosen: true }))).toEqual(answers.content);
		expect(await ask(open, outgoing("upsert"))).toEqual(answers.ownUnfiled);
	});

	it("never pushes a memory whose session names another Project", async () => {
		const split = { author: AUTHOR, sessionProject: "orchard" };

		expect(await ask(open, outgoing("upsert", split))).toEqual({
			...NOT_SENT,
			paged: answers.content.paged === "paused" ? "paused" : "left out",
		});
	});

	it("decides what arrives", async () => {
		const arrivals = {
			received: (db: Database) => received(db, "upsert"),
			bootstrapped,
			bootstrappedAgain,
		};

		expect(await ask(open, arrivals)).toEqual(answers.arrival);
	});

	it("lets deletions through, except on a paused snapshot", async () => {
		const filters = { ...outgoing("delete"), received: (db: Database) => received(db, "delete") };

		expect(await ask(open, filters)).toEqual({
			...SENT,
			paged: answers.pagedDeletion,
			received: "applied",
		});
	});
});
