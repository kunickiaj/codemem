/* What schema step 35 makes of a copy created here that moved between Spaces before the step.
 * Each history runs through the real writers, and the store then goes back to what the release
 * before the step would have left: the same rows, with no record of who moved the copy. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { seedEarlierMappingMove } from "./earlier-project-mapping-test-fixtures.js";
import { stepsForOpenStore } from "./exclusive-store-upgrade-test-fixtures.js";
import { rewindCopyWrites } from "./learning-capture-fixtures.js";
import { now, useLocalCaptureFixture } from "./memory-local-capture-test-fixtures.js";
import {
	confirmAsOwnDevice,
	offeredToNewcomer,
	openSamePersonDevices,
	SHARING_REFUSAL,
} from "./memory-sharing-test-fixtures.js";
import { recordProjectBoundaryMigration } from "./project-boundary-migration-records.js";
import { resumeProjectScopeSync } from "./project-scope-resume.js";
import { recordOwnMemoryScopeMove } from "./project-scope-settings.js";
import { recordProjectScopeWithdrawal } from "./project-scope-withdrawal.js";
import { applySchemaMigrations } from "./schema-migrations.js";
import { refreshTestScopeRows } from "./scope-membership-cache-test-fixtures.js";
import type { MemoryStore } from "./store.js";
import {
	applyReplicationOps,
	backfillReplicationOps,
	pruneReplicationOps,
	recordScopeReassignment,
} from "./sync-replication.js";
import { pairedSender } from "./test-utils.js";
import type { ReplicationOp } from "./types.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("./coordinator-settings.js", () => ({ coordinatorGap: () => null }));

const { fixture, remember, row, enroll } = useLocalCaptureFixture();
const HOME = "home-space";
/** The Space a Project moved out of, and the one it moved into. */
const OLDER = "older-space";
const PROJECT = "project-space";

type Row = { scope_id: string; rev: number; metadata_json: string; import_key: string };
type Step = (id: number) => void;
/** What happened, the Space it was saved in, what happened next, and metadata it was saved with. */
type History = [string, string, Step[], Record<string, unknown>?];

beforeEach(async () => {
	const space = fixture.store.db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind,
		authority_type, membership_epoch, status, created_at, updated_at)
		VALUES (?, 'Local Space', 'user', 'local', 0, 'active', ?, ?)`);
	for (const id of [HOME, OLDER, PROJECT]) space.run(id, now, now);
	const key = enroll();
	await allowPeerInSpaces(key);
});

/** Only Spaces that a coordinator manages take changes from another device. */
async function allowPeerInSpaces(localKey: string): Promise<void> {
	const { db, deviceId } = fixture.store;
	db.prepare(`UPDATE replication_scopes SET authority_type = 'coordinator',
		coordinator_id = 'coordinator', group_id = 'group' WHERE scope_id IN (?, ?, ?)`).run(
		HOME,
		OLDER,
		PROJECT,
	);
	for (const scopeId of [HOME, OLDER, PROJECT])
		for (const member of ["peer", deviceId])
			db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status,
				membership_epoch, updated_at) VALUES (?, ?, 'member', 'active', 0, ?)`).run(
				scopeId,
				member,
				now,
			);
	await refreshTestScopeRows(db, { [deviceId]: localKey });
}

function recordProjectMove(): void {
	recordProjectBoundaryMigration(fixture.store.db, {
		sourceScopeId: OLDER,
		boundaryScopeId: PROJECT,
		state: "committed",
		generation: 1,
		additionalSourceScopeIds: [],
	});
}

/** 0.50 did this to a committed record when it found that another device had asked for the move. */
function deleteProjectMove(): void {
	expect(fixture.store.db.prepare("DELETE FROM project_boundary_migrations").run().changes).toBe(1);
}

function rememberIn(scope: string, title?: string, metadata?: Record<string, unknown>): number {
	const { db } = fixture.store;
	db.exec("DELETE FROM project_scope_mappings");
	db.prepare(`INSERT INTO project_scope_mappings(workspace_identity, project_pattern, scope_id,
		priority, source, created_at, updated_at)
		VALUES ('/tmp/test', '/tmp/test', ?, 100, 'user', ?, ?)`).run(scope, now, now);
	const id = remember(title, metadata);
	expect(row(id)).toMatchObject({ scope_id: scope, rev: 1 });
	return id;
}

/** The creator's first revision comes back from a device that already moved the Project. */
const arrive: Step = (id) => {
	const { db, deviceId } = fixture.store;
	const { payload_json, ...op } = db
		.prepare("SELECT * FROM replication_ops WHERE entity_id = ? AND clock_rev = 1")
		.get(row(id).import_key) as ReplicationOp;
	const payload = { ...JSON.parse(payload_json ?? "{}"), scope_id: PROJECT };
	const older: ReplicationOp = {
		...op,
		op_id: `older-${op.op_id}`,
		device_id: "peer",
		clock_device_id: "peer",
		clock_rev: 0,
		scope_id: PROJECT,
		payload_json: JSON.stringify(payload),
	};
	const sender = pairedSender(db, "peer");
	confirmAsOwnDevice(fixture.store, "peer");
	expect(applyReplicationOps(db, [older], deviceId, undefined, sender).errors).toEqual([]);
};
const arriveInProject: Step = (id) => {
	const before = row(id) as unknown as Row;
	arrive(id);
	expect(before.scope_id).toBe(OLDER);
	expect(row(id)).toMatchObject({ scope_id: PROJECT, rev: before.rev });
};
const edit: Step = (id) => {
	for (const visibility of ["private", "shared"])
		fixture.store.updateMemoryVisibility(id, visibility);
};
const onlyMe: Step = (id) => void fixture.store.updateMemoryVisibility(id, "private");
const moveTo =
	(scope: string): Step =>
	(id) =>
		void fixture.store.reassignMemoryScope(id, scope);
/** The move this device makes for each of its own memories when it moves the whole Project. */
const moveWithProject =
	(newScopeId: string): Step =>
	(memoryId) => {
		const { db, deviceId } = fixture.store;
		const oldScopeId = String(row(memoryId).scope_id);
		const move = { operationId: `move-${newScopeId}`, memoryId, oldScopeId, newScopeId, deviceId };
		recordScopeReassignment(db, move);
	};
/** The move that files a Project's memories by its record, noted under a key of its own. */
const refileTo =
	(newScopeId: string): Step =>
	(id) => {
		const { db, deviceId } = fixture.store;
		const stored = { id, ...(row(id) as unknown as Row) };
		const { scope_id: oldScopeId } = stored;
		const at = new Date().toISOString();
		const move = { old_scope_id: oldScopeId, new_scope_id: newScopeId, updated_at: at };
		const reason = { key: "last_project_space_refile", value: { project: "test", ...move } };
		recordOwnMemoryScopeMove(db, stored, { deviceId, oldScopeId, newScopeId, now: at, reason });
	};
/** The move earlier releases made when a folder's Space changed, noted under a third key. */
const mapTo =
	(newScopeId: string): Step =>
	(memoryId) => {
		const { db, deviceId } = fixture.store;
		const oldScopeId = String(row(memoryId).scope_id);
		seedEarlierMappingMove(db, { memoryId, mappingId: 1, deviceId, oldScopeId, newScopeId });
	};
/** Pruning works through one Space at a time. */
const prune =
	(...scopes: string[]): Step =>
	() => {
		const remove = fixture.store.db.prepare("DELETE FROM replication_ops WHERE scope_id = ?");
		for (const scope of scopes) remove.run(scope);
	};
const pruneAll = prune(HOME, OLDER, PROJECT);
/** Pruning that stops at its limit takes the oldest op of the Space, which created the memory. */
const pruneCreation: Step = (id) => {
	const { db } = fixture.store;
	const creations = db
		.prepare("SELECT scope_id FROM replication_ops WHERE entity_id = ? AND clock_rev = 1")
		.pluck();
	const [scopeId] = creations.all(row(id).import_key) as string[];
	const limits = { scopeId, maxSizeBytes: 1, maxDeleteOps: 1 };
	expect(pruneReplicationOps(db, limits).deleted).toBe(1);
	expect(creations.all(row(id).import_key)).toEqual([]);
};
const backfill: Step = () => expect(backfillReplicationOps(fixture.store.db)).toBe(1);
/** Leaving a Project and joining it again records an op for each copy as it is by then. */
const rejoinProject: Step = () => {
	const { db, deviceId } = fixture.store;
	const project = { scopeId: PROJECT, canonicalProjectIdentity: "project", groupId: "group", now };
	recordProjectScopeWithdrawal(db, project);
	const resumed = resumeProjectScopeSync(db, { scopeId: PROJECT, deviceId, now });
	expect(resumed).toEqual({ resumed: true, resentMemoryCount: 1 });
};

function upgrade({ db }: Pick<MemoryStore, "db">): void {
	db.exec(`${rewindCopyWrites} DELETE FROM schema_migrations WHERE id >= 35`);
	expect(applySchemaMigrations(db, stepsForOpenStore)).toEqual([
		35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58,
		59, 60, 61, 62,
	]);
}

/** The note a Project's move leaves on a copy, as whoever saves a memory can also write it. */
const suppliedNote = {
	last_scope_reassignment: {
		operation_id: `move-${PROJECT}`,
		old_scope_id: OLDER,
		new_scope_id: PROJECT,
		revision: 2,
	},
};

function canShare(store: MemoryStore, id: number): boolean {
	store.updateMemoryVisibility(id, "private");
	try {
		return store.updateMemoryVisibility(id, "shared").visibility === "shared";
	} catch (error) {
		expect(error).toMatchObject({ message: SHARING_REFUSAL });
		return false;
	}
}

/** What is left shows only part of a move made here, so another device can have moved the copy. */
const pausedWithPartOfAMove: History[] = [
	...Object.entries({
		"Save Space": moveTo(OLDER),
		"a refile": refileTo(OLDER),
		"a folder's move": mapTo(OLDER),
	}).flatMap(([kind, moveAway]): History[] => [
		[
			`joining the Project again stands in for the pruned end of ${kind}`,
			HOME,
			[moveAway, arriveInProject, prune(OLDER), rejoinProject],
		],
		[
			`joining the Project again hides that another device undid ${kind}`,
			PROJECT,
			[moveAway, arriveInProject, prune(OLDER), rejoinProject],
		],
	]),
	[
		"only the leaving half of a Project move is left, and another device moved it back",
		PROJECT,
		[moveWithProject(OLDER), arriveInProject, prune(OLDER)],
	],
	[
		"joining the Project again stands in for the pruned half of a Project move",
		PROJECT,
		[moveWithProject(OLDER), arriveInProject, prune(OLDER), rejoinProject],
	],
	[
		"the op from joining the Project again is the only one left",
		PROJECT,
		[moveWithProject(OLDER), arriveInProject, pruneAll, rejoinProject],
	],
	[
		"it was saved with the note of a move and another device then moved it",
		OLDER,
		[arriveInProject, pruneAll],
		suppliedNote,
	],
	// Only this device moved this one.
	[
		"a late op is all that shows where a move made here ended",
		OLDER,
		[edit, moveTo(PROJECT), prune(PROJECT), backfill],
	],
];

const keptWithEveryMove: History[] = [
	["has every op of a refile", OLDER, [edit, refileTo(PROJECT), edit]],
	["has every op of a folder's move", OLDER, [edit, mapTo(PROJECT), edit]],
	["lost only the op that created it", OLDER, [moveTo(PROJECT), pruneCreation]],
	["lost that op and was edited", OLDER, [edit, moveTo(PROJECT), edit, pruneCreation]],
	["lost that op and moved often", OLDER, [moveTo(HOME), mapTo(PROJECT), pruneCreation]],
	["had a late op beside its move", OLDER, [moveWithProject(PROJECT), backfill]],
	["joined its Project again after a move", OLDER, [moveTo(PROJECT), rejoinProject]],
	["joined it again after its move", OLDER, [edit, moveWithProject(PROJECT), rejoinProject]],
	["was saved with a note but has every op", OLDER, [moveWithProject(PROJECT)], suppliedNote],
	["was saved with a note and never changed", OLDER, [pruneAll], suppliedNote],
];

describe.each([
	["still has the record of a Project's move", () => {}],
	["has lost the record of a Project's move", deleteProjectMove],
])("in a store that %s", (_store, leaveRecord) => {
	beforeEach(recordProjectMove);

	const paused: History[] = [
		["another device moved it", OLDER, [arriveInProject]],
		["another device moved it before an edit", OLDER, [arriveInProject, onlyMe]],
		["another device moved it and its ops are pruned", OLDER, [arriveInProject, onlyMe, pruneAll]],
		[
			"another device moved it back to where it was created",
			PROJECT,
			[moveTo(OLDER), arriveInProject],
		],
		[
			"it was moved back and the ops of the older Space are pruned",
			PROJECT,
			[moveTo(OLDER), arriveInProject, prune(OLDER)],
		],
		[
			"moves made here follow another device's",
			OLDER,
			[arriveInProject, moveTo(OLDER), moveTo(PROJECT)],
		],
		[
			"only the ops of moves that follow another device's are left for one Space",
			OLDER,
			[arriveInProject, moveTo(OLDER), prune(PROJECT)],
		],
		[
			"only the arriving half of a Project move that follows another device's is left",
			OLDER,
			[arriveInProject, moveWithProject(OLDER), prune(PROJECT)],
		],
		[
			"the two halves left are from the moves before and after another device's",
			HOME,
			[moveWithProject(OLDER), arriveInProject, moveWithProject(HOME), prune(OLDER, PROJECT)],
		],
		[
			"a late op stands in for the pruned end of a local move",
			HOME,
			[moveTo(OLDER), arriveInProject, prune(OLDER), backfill],
		],
		["its first change moved it elsewhere", HOME, [moveWithProject(OLDER), arrive, pruneAll]],
		[
			"its first change moved it out of the Project's Space",
			OLDER,
			[arriveInProject, moveWithProject(HOME), pruneAll],
		],
		[
			"another kind of local move came after its first change",
			OLDER,
			[moveWithProject(PROJECT), refileTo(OLDER), arriveInProject, pruneAll],
		],
		...pausedWithPartOfAMove,
		// Only this device moved these two. Their rows match a history in which another device did.
		["pruning removed a move made here", OLDER, [edit, moveTo(PROJECT), pruneAll]],
		["pruning removed an edit before a move", OLDER, [edit, moveWithProject(PROJECT), pruneAll]],
	];

	it.each(paused)("pauses sharing when %s", (_name, scope, steps, metadata) => {
		const id = rememberIn(scope, undefined, metadata);
		for (const step of steps) step(id);
		const before = row(id);
		leaveRecord();

		upgrade(fixture.store);

		expect(row(id)).toEqual(before);
		expect(canShare(fixture.store, id)).toBe(false);
	});

	it("pauses sharing for a move made here and one after another device's, alike once pruned", () => {
		const histories: Step[][] = [
			[edit, moveTo(PROJECT)],
			[arriveInProject, moveTo(OLDER), moveTo(PROJECT)],
		];
		const ids = histories.map((steps, index) => {
			const id = rememberIn(OLDER, `Capture ${index}`);
			for (const step of steps) step(id);
			return id;
		});
		for (const id of ids) pruneAll(id);
		leaveRecord();
		for (const id of ids) {
			const { scope_id, rev, metadata_json } = row(id) as unknown as Row;
			const note = { old_scope_id: OLDER, new_scope_id: PROJECT };
			expect({ scope_id, rev }).toEqual({ scope_id: PROJECT, rev: 5 });
			expect(JSON.parse(metadata_json).last_scope_reassignment).toMatchObject(note);
		}

		upgrade(fixture.store);

		expect(ids.map((id) => canShare(fixture.store, id))).toEqual([false, false]);
	});

	const kept: History[] = [
		["never moved", OLDER, [edit, pruneAll]],
		["was created in the Project's Space", PROJECT, [edit, pruneAll]],
		["has every op of a move made here", OLDER, [edit, moveTo(PROJECT), edit]],
		["has every op of its Project's move", OLDER, [edit, moveWithProject(PROJECT), edit]],
		["has every op of a move there and back", OLDER, [moveTo(HOME), moveTo(OLDER)]],
		["was already moved when an older revision came", OLDER, [moveTo(PROJECT), arrive]],
		["moved with its Project first", OLDER, [moveWithProject(PROJECT), edit, pruneAll]],
		...keptWithEveryMove,
	];

	it.each(kept)("keeps a copy shareable that %s", (_name, scope, steps, metadata) => {
		const id = rememberIn(scope, undefined, metadata);
		for (const step of steps) step(id);
		leaveRecord();

		upgrade(fixture.store);

		expect(canShare(fixture.store, id)).toBe(true);
		// The step decides once. Moves and pruning after it don't count against the copy.
		moveTo(HOME)(id);
		pruneAll(id);
		expect(canShare(fixture.store, id)).toBe(true);
	});
});

describe("in a store that recorded no Project move", () => {
	it.each([
		["no note of a move", []],
		["a note of a move to another Space", [moveTo(HOME)]],
	])("pauses sharing for a copy found elsewhere with %s", (_name, moves: Step[]) => {
		const id = rememberIn(OLDER);
		for (const move of moves) move(id);
		// 0.51 filed some copies in a moved Project's Space with no note and no new revision.
		fixture.store.db.prepare("UPDATE memory_items SET scope_id = ? WHERE id = ?").run(PROJECT, id);

		upgrade(fixture.store);

		expect(canShare(fixture.store, id)).toBe(false);
	});
});

describe("with every op of a move made here", () => {
	const SAVE_NOTE = "$.metadata_json.last_scope_reassignment";
	const altered: [string, Step, string][] = [
		["names another old Space", moveTo(PROJECT), `'${SAVE_NOTE}.old_scope_id', 'other'`],
		["names another new Space", moveTo(PROJECT), `'${SAVE_NOTE}.new_scope_id', 'other'`],
		["is from another time", moveTo(PROJECT), `'${SAVE_NOTE}.reassigned_at', '${now}'`],
		["is another Project move's", moveWithProject(PROJECT), "'$.operation_id', 'other'"],
		["leaves another Space", moveWithProject(PROJECT), "'$.old_scope_id', 'other'"],
		["arrives in another Space", moveWithProject(PROJECT), "'$.new_scope_id', 'other'"],
	];

	/** Changes the payload of the op that arrives in the new Space. */
	function alterArrival(payload: string): void {
		const arrival = "scope_id = ? AND json_extract(payload_json, '$.scope_id') = scope_id";
		const update = `UPDATE replication_ops SET payload_json = ${payload} WHERE ${arrival}`;
		expect(fixture.store.db.prepare(update).run(PROJECT).changes).toBe(1);
	}

	it.each(altered)("pauses sharing when the arriving half %s", (_name, move, change) => {
		const id = rememberIn(OLDER);
		for (const step of [edit, move]) step(id);
		alterArrival(`json_set(payload_json, ${change})`);

		upgrade(fixture.store);

		expect(canShare(fixture.store, id)).toBe(false);
	});

	it.each([
		["Save Space", moveTo(PROJECT)],
		["a Project move", moveWithProject(PROJECT)],
	])("pauses sharing when the arriving half of %s can't be read", (_name, move) => {
		const id = rememberIn(OLDER);
		for (const step of [edit, move]) step(id);
		alterArrival("'{broken'");

		upgrade(fixture.store);

		expect(canShare(fixture.store, id)).toBe(false);
	});
});

describe("with two notes from the same moment", () => {
	afterEach(() => void vi.useRealTimers());

	it("pauses sharing when only the one it was saved with names the Space it is in", () => {
		recordProjectMove();
		const updated_at = "2026-12-01T00:00:00.000Z";
		const move = { old_scope_id: HOME, new_scope_id: PROJECT, updated_at };
		const id = rememberIn(HOME, undefined, { last_project_space_refile: move });
		vi.useFakeTimers({ toFake: ["Date"], now: new Date(updated_at) });
		for (const step of [moveTo(OLDER), arriveInProject, prune(OLDER), rejoinProject]) step(id);

		upgrade(fixture.store);

		expect(canShare(fixture.store, id)).toBe(false);
	});
});

it.each(["null", "7", '{"last_scope_reassignment":3}', "{broken"])(
	"upgrades a store with the metadata %s",
	(metadata) => {
		const id = rememberIn(OLDER);
		const { db } = fixture.store;
		db.prepare("UPDATE memory_items SET scope_id = ?, metadata_json = ?").run(PROJECT, metadata);

		upgrade(fixture.store);

		expect(canShare(fixture.store, id)).toBe(false);
	},
);

it("leaves a paused copy shared and readable, with Only me and Forget", async () => {
	const devices = await openSamePersonDevices();
	const { author, authoredId: id } = devices;
	try {
		// Moved away here and back by its Project, and its ops pruned.
		author.db
			.prepare(`UPDATE memory_items SET rev = rev + 2, metadata_json = json_set(metadata_json,
				'$.last_scope_reassignment', json_object('old_scope_id', scope_id, 'new_scope_id', ?))`)
			.run(OLDER);
		author.db.exec("DELETE FROM replication_ops");
		const [stored, offered] = [author.get(id), offeredToNewcomer(author)];
		expect(offered).toHaveLength(1);

		upgrade(author);

		expect(author.get(id)).toEqual(stored);
		expect(offeredToNewcomer(author)).toEqual(offered);
		// Already shared, so asking again changes nothing and isn't refused.
		expect(author.updateMemoryVisibility(id, "shared")).toEqual(stored);
		expect(offeredToNewcomer(author)).toEqual(offered);
		expect(canShare(author, id)).toBe(false);
		expect(author.get(id)?.visibility).toBe("private");
		expect(offeredToNewcomer(author)).toEqual([]);
		author.forget(id);
		expect(author.db.prepare("SELECT active FROM memory_items").pluck().get()).toBe(0);
	} finally {
		devices.close();
	}
});
