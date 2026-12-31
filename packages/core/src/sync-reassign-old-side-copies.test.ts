import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { newId } from "./memory-author-test-fixtures.js";
import { refreshTestScopeRows } from "./scope-membership-cache-test-fixtures.js";
import { mergeBootstrapSnapshot } from "./sync-bootstrap.js";
import {
	applyReplicationOps,
	DEFAULT_SYNC_SCOPE_ID,
	parseReassignScopePayload,
	recordScopeReassignment,
	setSyncResetState,
} from "./sync-replication.js";
import {
	initTestSchema,
	initTestSchemaWithPeers,
	pairedSender,
	pairedSnapshotSender,
} from "./test-utils.js";
import type { ReplicationOp, SyncMemorySnapshotItem } from "./types.js";

/*
 * A receiver can hold the author's copy in a Space and, from a snapshot of the new Project
 * scope, a second copy there. The author's old-side move names the Space, so it retires the
 * Space copy instead of being skipped as ambiguous.
 */

const NOW = "2026-12-01T10:00:00.000Z";
const AUTHOR = "device-author";
const RECEIVER = "device-receiver";
const KEY = newId(AUTHOR);
const SPACE = "space-home";
const PROJECT = "managed-project:garden";

type Db = InstanceType<typeof Database>;

function holdCopy(
	db: Db,
	scopeId: string,
	{ active = true, origin = AUTHOR }: { active?: boolean; origin?: string } = {},
): number {
	const session = db
		.prepare("INSERT INTO sessions(started_at, project, git_remote) VALUES (?, 'garden', ?)")
		.run(NOW, "https://example.invalid/e2e/garden.git");
	return Number(
		db
			.prepare(`INSERT INTO memory_items(
				session_id, kind, title, body_text, confidence, tags_text, active, deleted_at,
				created_at, updated_at, metadata_json, import_key, rev, visibility, scope_id, origin_device_id
			) VALUES (?, 'discovery', 'title', 'body', 0.8, '', ?, ?, ?, ?, '{}', ?, 2, 'shared', ?, ?)`)
			.run(
				Number(session.lastInsertRowid),
				active ? 1 : 0,
				active ? null : NOW,
				NOW,
				NOW,
				KEY,
				scopeId,
				origin,
			).lastInsertRowid,
	);
}

/** The author moves its memory from the Space to the Project and returns both sides. */
function authorMove(oldScopeId = SPACE): { oldSide: ReplicationOp; newSide: ReplicationOp } {
	const author = new Database(":memory:");
	try {
		initTestSchema(author);
		const memoryId = holdCopy(author, oldScopeId);
		recordScopeReassignment(author, {
			operationId: "space-move",
			memoryId,
			oldScopeId,
			newScopeId: PROJECT,
			deviceId: AUTHOR,
			createdAt: NOW,
		});
		const sides = author
			.prepare("SELECT * FROM replication_ops WHERE op_type = 'reassign_scope'")
			.all() as ReplicationOp[];
		const side = (name: "old" | "new") => {
			const op = sides.find((candidate) => parseReassignScopePayload(candidate).side === name);
			if (!op) throw new Error(`missing ${name} side`);
			return op;
		};
		return { oldSide: side("old"), newSide: side("new") };
	} finally {
		author.close();
	}
}

function copies(db: Db) {
	return db
		.prepare("SELECT id, scope_id, active FROM memory_items WHERE import_key = ? ORDER BY id")
		.all(KEY) as Array<{ id: number; scope_id: string; active: number }>;
}

function stored(db: Db, op: ReplicationOp): boolean {
	return db.prepare("SELECT 1 FROM replication_ops WHERE op_id = ?").get(op.op_id) !== undefined;
}

/** A first snapshot of the Project, as the author sends it. */
function mergeProjectSnapshot(db: Db, item: SyncMemorySnapshotItem) {
	const reset = {
		reset_required: true,
		reason: "missing_scope",
		generation: 1,
		snapshot_id: "project-snapshot",
		baseline_cursor: null,
		retained_floor_cursor: null,
		scope_id: PROJECT,
	} as const;
	const sender = pairedSnapshotSender(db, RECEIVER, AUTHOR);
	return mergeBootstrapSnapshot(db, AUTHOR, [item], reset, undefined, sender);
}

function receive(db: Db, op: ReplicationOp) {
	return applyReplicationOps(db, [op], RECEIVER, undefined, pairedSender(db, AUTHOR));
}

describe("an old-side move on a receiver holding another copy of the memory", () => {
	let db: Db;
	let sides: ReturnType<typeof authorMove>;

	beforeEach(() => {
		db = new Database(":memory:");
		initTestSchema(db);
		sides = authorMove();
	});

	afterEach(() => db.close());

	it("retires the Space copy, stores the op, and leaves the Project copy live", () => {
		const spaceCopy = holdCopy(db, SPACE);
		const projectCopy = holdCopy(db, PROJECT);

		const result = receive(db, sides.oldSide);

		expect(result).toMatchObject({ applied: 1, skipped: 0, errors: [] });
		expect(copies(db)).toEqual([
			{ id: spaceCopy, scope_id: SPACE, active: 0 },
			{ id: projectCopy, scope_id: PROJECT, active: 1 },
		]);
		expect(stored(db, sides.oldSide)).toBe(true);
	});

	it("retires the Space copy when the Project copy was stored first", () => {
		const projectCopy = holdCopy(db, PROJECT);
		const spaceCopy = holdCopy(db, SPACE);

		receive(db, sides.oldSide);

		expect(copies(db)).toEqual([
			{ id: projectCopy, scope_id: PROJECT, active: 1 },
			{ id: spaceCopy, scope_id: SPACE, active: 0 },
		]);
		expect(stored(db, sides.oldSide)).toBe(true);
	});
});

describe("copies an old-side move leaves alone", () => {
	let db: Db;
	let sides: ReturnType<typeof authorMove>;

	beforeEach(() => {
		db = new Database(":memory:");
		initTestSchema(db);
		sides = authorMove();
	});

	afterEach(() => db.close());

	it("leaves a Space copy alone when the Space is local and this device wrote the copy", () => {
		db.prepare(
			`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, membership_epoch,
			 status, created_at, updated_at) VALUES (?, ?, 'user', 'local', 1, 'active', ?, ?)`,
		).run(SPACE, SPACE, NOW, NOW);
		holdCopy(db, SPACE, { origin: RECEIVER });
		holdCopy(db, PROJECT);

		receive(db, sides.oldSide);

		expect(copies(db).map(({ active }) => active)).toEqual([1, 1]);
	});

	it("keeps the ordinary lookup for a move out of the local default scope", () => {
		const fromDefault = authorMove(DEFAULT_SYNC_SCOPE_ID);
		holdCopy(db, DEFAULT_SYNC_SCOPE_ID);
		holdCopy(db, SPACE);
		const before = copies(db);

		const result = receive(db, fromDefault.oldSide);

		expect(result).toMatchObject({ applied: 0, skipped: 1, errors: [] });
		expect(copies(db)).toEqual(before);
		expect(stored(db, fromDefault.oldSide)).toBe(false);
	});

	it("still skips an old side that another device sent for the author's copy", () => {
		holdCopy(db, SPACE);
		holdCopy(db, PROJECT);
		const before = copies(db);
		const forged = {
			...sides.oldSide,
			op_id: "forged-old-side",
			device_id: "device-other",
			clock_device_id: "device-other",
		};

		const result = applyReplicationOps(db, [forged], RECEIVER, undefined, {
			...pairedSender(db, "device-other"),
		});

		expect(result).toMatchObject({ applied: 0, skipped: 1, errors: [] });
		expect(copies(db)).toEqual(before);
		expect(stored(db, forged)).toBe(false);
	});

	it("changes nothing when the same op arrives again", () => {
		holdCopy(db, SPACE);
		holdCopy(db, PROJECT);
		receive(db, sides.oldSide);
		const after = copies(db);

		const again = receive(db, sides.oldSide);

		expect(again).toMatchObject({ applied: 0, errors: [] });
		expect(copies(db)).toEqual(after);
		expect(copies(db).filter(({ active }) => active === 1)).toHaveLength(1);
	});

	it.each([
		{ name: "two copies in the Space", scopes: [SPACE, SPACE, PROJECT] },
		{ name: "no copy in the Space", scopes: [PROJECT, "other-space"] },
	])("still skips the op without storing it with $name", ({ scopes }) => {
		for (const scope of scopes) holdCopy(db, scope);
		const before = copies(db);

		const result = receive(db, sides.oldSide);

		expect(result).toMatchObject({ applied: 0, skipped: 1, errors: [] });
		expect(copies(db)).toEqual(before);
		expect(stored(db, sides.oldSide)).toBe(false);
	});

	it("still skips the op when the only Space copy is already deleted", () => {
		holdCopy(db, SPACE, { active: false });
		holdCopy(db, PROJECT);
		const before = copies(db);

		const result = receive(db, sides.oldSide);

		expect(result).toMatchObject({ applied: 0, skipped: 1, errors: [] });
		expect(copies(db)).toEqual(before);
		expect(stored(db, sides.oldSide)).toBe(false);
	});

	it("skips the new side without storing it while the Space copy is still live", () => {
		holdCopy(db, SPACE);
		holdCopy(db, PROJECT);
		const before = copies(db);

		const result = receive(db, sides.newSide);

		expect(result).toMatchObject({ applied: 0, skipped: 1, errors: [] });
		expect(copies(db)).toEqual(before);
		expect(stored(db, sides.newSide)).toBe(false);
	});

	it("ends with one live copy when the Project snapshot arrives before the old side", () => {
		holdCopy(db, SPACE);
		setSyncResetState(db, { generation: 1, snapshot_id: "snapshot-1", baseline_cursor: null });
		const item: SyncMemorySnapshotItem = {
			entity_id: KEY,
			op_type: "upsert",
			payload_json: sides.newSide.payload_json,
			clock_rev: sides.newSide.clock_rev,
			clock_updated_at: sides.newSide.clock_updated_at,
			clock_device_id: AUTHOR,
		};
		const merged = mergeProjectSnapshot(db, item);
		expect(merged.error ?? null).toBeNull();
		expect(copies(db).filter(({ active }) => active === 1)).toHaveLength(2);

		receive(db, sides.oldSide);

		expect(copies(db).filter(({ active }) => active === 1)).toEqual([
			expect.objectContaining({ scope_id: PROJECT }),
		]);
		expect(stored(db, sides.oldSide)).toBe(true);
	});
});

/** A later op from the author on its Project copy, built from the move's new side. */
function laterProjectOp(
	newSide: ReplicationOp,
	opType: "upsert" | "delete",
	{ rev, title }: { rev: number; title?: string },
): ReplicationOp {
	const payload = JSON.parse(newSide.payload_json ?? "{}") as Record<string, unknown>;
	delete payload.side;
	return {
		...newSide,
		op_id: `${opType}-${rev}`,
		op_type: opType,
		clock_rev: rev,
		clock_updated_at: `2026-12-01T10:0${rev}:00.000Z`,
		payload_json: opType === "delete" ? null : JSON.stringify({ ...payload, title }),
	};
}

describe("later ops from the author after the old side retired the Space copy", () => {
	let db: Db;
	let sides: ReturnType<typeof authorMove>;
	let spaceCopy: number;
	let projectCopy: number;

	beforeEach(() => {
		db = new Database(":memory:");
		initTestSchema(db);
		sides = authorMove();
		spaceCopy = holdCopy(db, SPACE);
		projectCopy = holdCopy(db, PROJECT);
		receive(db, sides.oldSide);
	});

	afterEach(() => db.close());

	function row(id: number) {
		return db
			.prepare("SELECT scope_id, active, title, rev FROM memory_items WHERE id = ?")
			.get(id) as { scope_id: string; active: number; title: string; rev: number };
	}

	it("stores the new side and leaves the retired Space copy retired", () => {
		const retired = row(spaceCopy);

		const result = receive(db, sides.newSide);

		expect(result.errors).toEqual([]);
		expect(result.skipped).toBe(0);
		expect(stored(db, sides.newSide)).toBe(true);
		expect(row(spaceCopy)).toEqual(retired);
		expect(row(projectCopy)).toMatchObject({ scope_id: PROJECT, active: 1 });
	});

	it("applies a later edit to the Project copy", () => {
		const retired = row(spaceCopy);
		const edit = laterProjectOp(sides.newSide, "upsert", { rev: 4, title: "edited" });

		const result = receive(db, edit);

		expect(result).toMatchObject({ applied: 1, skipped: 0, errors: [] });
		expect(stored(db, edit)).toBe(true);
		expect(row(projectCopy)).toMatchObject({ scope_id: PROJECT, active: 1, title: "edited" });
		expect(row(spaceCopy)).toEqual(retired);
	});

	it("applies a later delete to the Project copy", () => {
		const retired = row(spaceCopy);
		const deletion = laterProjectOp(sides.newSide, "delete", { rev: 5 });

		const result = receive(db, deletion);

		expect(result).toMatchObject({ applied: 1, skipped: 0, errors: [] });
		expect(stored(db, deletion)).toBe(true);
		expect(row(projectCopy)).toMatchObject({ scope_id: PROJECT, active: 0 });
		expect(row(spaceCopy)).toEqual(retired);
	});
});

describe("later ops beside a duplicate that no move retired", () => {
	let db: Db;

	beforeEach(() => {
		db = new Database(":memory:");
		initTestSchema(db);
	});

	afterEach(() => db.close());

	const retiredMarker = {
		operation_id: "space-move",
		memory_id: KEY,
		old_scope_id: SPACE,
		new_scope_id: PROJECT,
		revision: 3,
		side: "old",
	};

	it.each([
		{ name: "the new side's marker", scope: SPACE, marker: { ...retiredMarker, side: "new" } },
		{ name: "another revision", scope: SPACE, marker: { ...retiredMarker, revision: 2 } },
		{ name: "a move out of another scope", scope: "other-space", marker: retiredMarker },
		{ name: "a move into its own scope", scope: PROJECT, marker: retiredMarker },
		{
			name: "the same scope on both ends",
			scope: SPACE,
			marker: { ...retiredMarker, new_scope_id: SPACE },
		},
		{
			name: "another memory",
			scope: SPACE,
			marker: { ...retiredMarker, memory_id: "memory:other" },
		},
		{ name: "an old-side move but is still live", scope: SPACE, marker: retiredMarker, live: true },
	] as Array<{ name: string; scope: string; marker: Record<string, unknown>; live?: boolean }>)(
		"still skips an edit beside a copy whose move record has $name",
		({ scope, marker, live = false }) => {
			const { newSide } = authorMove();
			const deleted = holdCopy(db, scope, { active: live });
			db.prepare("UPDATE memory_items SET rev = 3, metadata_json = ? WHERE id = ?").run(
				JSON.stringify({ last_scope_reassignment: marker }),
				deleted,
			);
			holdCopy(db, scope === PROJECT ? SPACE : PROJECT);
			const before = copies(db);
			const edit = laterProjectOp(newSide, "upsert", { rev: 4, title: "edited" });

			const result = receive(db, edit);

			expect(result).toMatchObject({ applied: 0, skipped: 1, errors: [] });
			expect(copies(db)).toEqual(before);
			expect(stored(db, edit)).toBe(false);
		},
	);

	it("still skips an edit when the other copy was deleted some other way", () => {
		const { newSide } = authorMove();
		holdCopy(db, SPACE, { active: false });
		holdCopy(db, PROJECT);
		const before = copies(db);
		const edit = laterProjectOp(newSide, "upsert", { rev: 4, title: "edited" });

		const result = receive(db, edit);

		expect(result).toMatchObject({ applied: 0, skipped: 1, errors: [] });
		expect(copies(db)).toEqual(before);
		expect(stored(db, edit)).toBe(false);
	});
});

/** A receiver with the scope check on, in both scopes. The author is in the Space, and maybe the Project. */
async function validatingReceiver({ authorInProject }: { authorInProject: boolean }): Promise<Db> {
	const db = new Database(":memory:");
	initTestSchemaWithPeers(db, [AUTHOR]);
	for (const scopeId of [SPACE, PROJECT])
		db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type,
			coordinator_id, group_id, membership_epoch, status, created_at, updated_at)
			VALUES (?, ?, 'team', 'coordinator', 'coordinator-1', 'group-1', 1, 'active', ?, ?)`).run(
			scopeId,
			scopeId,
			NOW,
			NOW,
		);
	const members: Array<[string, string]> = [
		[SPACE, AUTHOR],
		[SPACE, RECEIVER],
		[PROJECT, RECEIVER],
		...(authorInProject ? ([[PROJECT, AUTHOR]] as Array<[string, string]>) : []),
	];
	for (const [scopeId, deviceId] of members)
		db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status,
			membership_epoch, updated_at) VALUES (?, ?, 'member', 'active', 1, ?)`).run(
			scopeId,
			deviceId,
			NOW,
		);
	await refreshTestScopeRows(db);
	holdCopy(db, SPACE);
	holdCopy(db, PROJECT);
	return db;
}

describe("the two-copy state with the scope check on", () => {
	let db: Db;
	let sides: ReturnType<typeof authorMove>;
	const validation = { inboundScopeValidation: { peerDeviceId: AUTHOR } };

	beforeEach(() => {
		sides = authorMove();
	});

	afterEach(() => db.close());

	it.each(["old", "new"] as const)(
		"rejects the %s side from an author outside the Project: nothing applied or stored",
		async (side) => {
			db = await validatingReceiver({ authorInProject: false });
			const op = side === "old" ? sides.oldSide : sides.newSide;
			const before = copies(db);

			const result = applyReplicationOps(db, [op], RECEIVER, undefined, validation);

			expect(result).toMatchObject({ applied: 0, rejected: 1 });
			expect(copies(db)).toEqual(before);
			expect(stored(db, op)).toBe(false);
		},
	);

	it("applies the old side from an author in the Project", async () => {
		db = await validatingReceiver({ authorInProject: true });

		const result = applyReplicationOps(db, [sides.oldSide], RECEIVER, undefined, {
			...validation,
			...pairedSender(db, AUTHOR),
		});

		expect(result).toMatchObject({ applied: 1, rejected: 0, errors: [] });
		expect(copies(db).map(({ scope_id, active }) => [scope_id, active])).toEqual([
			[SPACE, 0],
			[PROJECT, 1],
		]);
		expect(stored(db, sides.oldSide)).toBe(true);
	});
});
