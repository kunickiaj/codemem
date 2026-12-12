import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mergeBootstrapSnapshot } from "./sync-bootstrap.js";
import {
	applyReplicationOps,
	DEFAULT_SYNC_SCOPE_ID,
	parseReassignScopePayload,
	recordScopeReassignment,
	setSyncResetState,
} from "./sync-replication.js";
import { initTestSchema } from "./test-utils.js";
import type { ReplicationOp, SyncMemorySnapshotItem } from "./types.js";

/*
 * A receiver can hold the author's copy in a Space and, from a snapshot of the new Project
 * scope, a second copy there. The author's old-side move names the Space, so it retires the
 * Space copy instead of being skipped as ambiguous.
 */

const NOW = "2026-12-01T10:00:00.000Z";
const AUTHOR = "device-author";
const RECEIVER = "device-receiver";
const KEY = "memory:key";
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

function receive(db: Db, op: ReplicationOp) {
	return applyReplicationOps(db, [op], RECEIVER, undefined, { activityPeerDeviceId: AUTHOR });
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

	it("skips the new side without storing it, as before", () => {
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
		const merged = mergeBootstrapSnapshot(db, AUTHOR, [item], {
			reset_required: true,
			reason: "missing_scope",
			generation: 1,
			snapshot_id: "project-snapshot",
			baseline_cursor: null,
			retained_floor_cursor: null,
			scope_id: PROJECT,
		});
		expect(merged.error ?? null).toBeNull();
		expect(copies(db).filter(({ active }) => active === 1)).toHaveLength(2);

		receive(db, sides.oldSide);

		expect(copies(db).filter(({ active }) => active === 1)).toEqual([
			expect.objectContaining({ scope_id: PROJECT }),
		]);
		expect(stored(db, sides.oldSide)).toBe(true);
	});
});
