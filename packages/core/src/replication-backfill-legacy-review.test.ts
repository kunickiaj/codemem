import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { seedEarlierProjectMapping } from "./earlier-project-mapping-test-fixtures.js";
import { runReplicationBackfillSlice } from "./replication-backfill.js";
import { backfillScopeIds } from "./scope-backfill.js";
import { refreshTestScopeRows } from "./scope-membership-cache-test-fixtures.js";
import { MemoryStore } from "./store.js";
import { syncPassPreflight } from "./sync-pass.js";
import {
	backfillReplicationOps,
	filterReplicationOpsForSyncWithStatus,
	getSyncResetState,
	loadMemorySnapshotPageForPeer,
	loadReplicationOpsForPeer,
} from "./sync-replication.js";
import { GROUP_ID, insertScope } from "./team-recovery-test-fixtures.js";
import { initTestSchema, insertTestPeer } from "./test-utils.js";
import type { ReplicationOp } from "./types.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("./coordinator-settings.js", () => ({ coordinatorGap: () => null }));

/*
 * Sync and the upgrade's sorting (backfillScopeIds) can each be first to reach a memory from
 * before Spaces. Whichever it is, a shared one waits in the legacy review.
 */

type Db = InstanceType<typeof Database>;

const NOW = "2026-01-01T00:00:00.000Z";
const LOCAL = "local-device";
const PEER = "peer-device";
const REMOTE = "https://git.example.invalid/exampleco/api.git";
const SPACE = "space-a";
const REVIEW = "legacy-shared-review";
const LOCAL_ONLY = "local-default";

/** The two ways a memory gets the op it lacks. */
const PASSES = [
	{
		pass: "the incremental check",
		prepare: (target: Db) => syncPassPreflight(target, { maxRuntimeMs: 60_000 }),
	},
	{ pass: "the full backfill", prepare: (target: Db) => backfillReplicationOps(target) },
];

let db: Db;
let sessionId: number;

function addLocalDevice(target: Db): number {
	target
		.prepare(
			"INSERT INTO sync_device(device_id, public_key, fingerprint, created_at) VALUES (?, 'key', 'fp', ?)",
		)
		.run(LOCAL, NOW);
	return Number(
		target
			.prepare(
				`INSERT INTO sessions(started_at, cwd, project, git_remote, user, tool_version)
				 VALUES (?, '/workspace/api', 'api', ?, 'user', 'test')`,
			)
			.run(NOW, REMOTE).lastInsertRowid,
	);
}

beforeEach(async () => {
	db = new Database(":memory:");
	initTestSchema(db);
	sessionId = addLocalDevice(db);
	insertTestPeer(db, PEER);
	await addSpace(SPACE);
});

afterEach(() => db.close());

/** A Space that this device and the peer both belong to. */
async function addSpace(scopeId: string) {
	insertScope(db, scopeId, GROUP_ID);
	for (const deviceId of [LOCAL, PEER])
		db.prepare(
			`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch, updated_at)
			 VALUES (?, ?, 'member', 'active', 1, ?)`,
		).run(scopeId, deviceId, NOW);
	await refreshTestScopeRows(db);
}

function mapProject(target: Db = db, scopeId = SPACE) {
	seedEarlierProjectMapping(target, {
		workspaceIdentity: REMOTE,
		projectPattern: REMOTE,
		scopeId,
	});
}

interface MemoryFields {
	visibility?: string;
	workspace_kind?: string;
	workspace_id?: string;
	actor_id?: string;
	active?: number;
	deleted_at?: string;
}

/** A memory without an op, whose import key and body are its label. */
function insertMemory(label: string, scopeId: string | null, fields: MemoryFields = {}) {
	const row = { visibility: "shared", active: 1, ...fields };
	const columns = Object.keys(row);
	db.prepare(
		`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
		 origin_device_id, metadata_json, import_key, scope_id, rev, ${columns.join(", ")})
		 VALUES (?, 'discovery', 'Title', ?, ?, ?, ?, '{}', ?, ?, 1, ${columns.map(() => "?").join(", ")})`,
	).run(sessionId, label, NOW, NOW, LOCAL, label, scopeId, ...Object.values(row));
}

/** Where each memory is, and the scope of every op it has, on the row and in the content. */
function queued(target: Db = db): Record<string, string[]> {
	const rows = target
		.prepare(
			`SELECT m.import_key AS label, m.scope_id AS stored, o.scope_id AS op,
			 json_extract(o.payload_json, '$.scope_id') AS content
			 FROM memory_items m LEFT JOIN replication_ops o ON o.entity_id = m.import_key
			 ORDER BY m.id`,
		)
		.all() as Array<{ label: string; stored: string; op: string; content: string }>;
	const byLabel: Record<string, string[]> = {};
	for (const { label, stored, op, content } of rows) {
		byLabel[label] ??= [stored];
		byLabel[label].push(op, content);
	}
	return byLabel;
}

/** One op, filed with its memory. */
const once = (scopeId: string) => [scopeId, scopeId, scopeId];

/** What the peer gets from one Space, as updates and as a snapshot. */
function received(scopeId: string) {
	const boundary = getSyncResetState(db, scopeId);
	const request = {
		scopeId,
		peerDeviceId: PEER,
		localDeviceId: LOCAL,
		generation: boundary.generation,
		snapshotId: boundary.snapshot_id,
		baselineCursor: boundary.baseline_cursor,
	};
	const page = loadReplicationOpsForPeer(db, {
		...request,
		since: null,
		limit: 100,
		deviceId: LOCAL,
	});
	if (page.reset_required) throw new Error("the peer has to start over");
	const [ops] = filterReplicationOpsForSyncWithStatus(db, page.ops, PEER, {
		localDeviceId: LOCAL,
		supportsReassignScope: true,
	});
	const snapshot = loadMemorySnapshotPageForPeer(db, request).items;
	const summary = (item: { entity_id: string; op_type: string; payload_json: string | null }) => {
		const payload = JSON.parse(item.payload_json ?? "{}") as { body_text?: string | null };
		return `${item.op_type} ${item.entity_id}: ${payload.body_text || "no content"}`;
	};
	return { updates: ops.map(summary), snapshot: snapshot.map(summary) };
}

/** The memories a device paired without a coordinator gets. */
function receivedWithoutCoordinator(): string[] {
	const ops = db.prepare("SELECT * FROM replication_ops").all() as ReplicationOp[];
	const [allowed] = filterReplicationOpsForSyncWithStatus(db, ops, PEER, {
		localDeviceId: LOCAL,
		coordinatorFree: { peerEligible: () => true },
	});
	return allowed.map((op) => op.entity_id);
}

describe.each(PASSES)("a memory from before Spaces, when $pass adds its op", ({ prepare }) => {
	describe.each([
		{ project: "a Project with a Space", mapped: true },
		{ project: "a Project without a Space", mapped: false },
	])("in $project", ({ mapped }) => {
		it.each([
			{ first: "sync", steps: [prepare, backfillScopeIds, prepare] },
			{ first: "sorting", steps: [backfillScopeIds, prepare, backfillScopeIds, prepare] },
		])("waits in the review when $first is first, and filed memories stay", ({ steps }) => {
			if (mapped) mapProject();
			insertMemory("unsorted", null);
			insertMemory("empty", "");
			insertMemory("local", LOCAL_ONLY);
			insertMemory("assigned", SPACE);
			const filed = {
				unsorted: once(REVIEW),
				empty: once(REVIEW),
				local: once(LOCAL_ONLY),
				assigned: once(SPACE),
			};

			// Nothing is queued anywhere else in between, so nothing could have been sent.
			for (const step of steps) {
				step(db);
				if (step === prepare) expect(queued()).toEqual(filed);
			}
		});
	});

	it("reaches no member of the Project's Space, as an update or in a snapshot", () => {
		mapProject();
		insertMemory("unsorted", null);
		insertMemory("empty", "");
		insertMemory("assigned", SPACE);

		prepare(db);

		const assigned = ["upsert assigned: assigned"];
		expect(received(SPACE)).toEqual({ updates: assigned, snapshot: assigned });
		expect(received(REVIEW)).toEqual({ updates: [], snapshot: [] });
	});

	it("reaches no device paired without a coordinator, which still gets Local only memories", () => {
		insertMemory("unsorted", null);
		insertMemory("local", LOCAL_ONLY);

		prepare(db);

		expect(receivedWithoutCoordinator()).toEqual(["local"]);
	});

	it("keeps its deletion in the review, while a filed memory's deletion goes out without content", () => {
		mapProject();
		const deleted = { active: 0, deleted_at: NOW };
		insertMemory("unsorted", null, deleted);
		insertMemory("assigned", SPACE, deleted);

		prepare(db);

		expect(queued()).toEqual({ unsorted: once(REVIEW), assigned: once(SPACE) });
		const assigned = ["delete assigned: no content"];
		expect(received(SPACE)).toEqual({ updates: assigned, snapshot: assigned });
		expect(received(REVIEW)).toEqual({ updates: [], snapshot: [] });
	});

	it("still waits in the review after writing its op failed once", () => {
		mapProject();
		insertMemory("unsorted", null);
		db.exec(`CREATE TRIGGER interrupt BEFORE INSERT ON replication_ops
			BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
		expect(() => prepare(db)).toThrow("interrupted");
		db.exec("DROP TRIGGER interrupt");

		prepare(db);

		expect(queued()).toEqual({ unsorted: once(REVIEW) });
	});

	it.each<MemoryFields>([
		{ visibility: "private" },
		{ visibility: "personal" },
		{ workspace_kind: "personal" },
		{ workspace_id: "personal:actor-1" },
	])("stays out of the review and away from the Space's members with %o", (fields) => {
		mapProject();
		insertMemory("mine", null, fields);

		prepare(db);

		expect(queued().mine).not.toContain(REVIEW);
		expect(received(SPACE)).toEqual({ updates: [], snapshot: [] });
	});

	it("still reaches your own device through your personal Space when it is private", async () => {
		await addSpace("personal:actor-1");
		mapProject(db, "personal:actor-1");
		insertMemory("mine", null, {
			visibility: "private",
			workspace_kind: "personal",
			workspace_id: "personal:actor-1",
			actor_id: "actor-1",
		});

		prepare(db);

		const mine = ["upsert mine: mine"];
		expect(received("personal:actor-1")).toEqual({ updates: mine, snapshot: mine });
	});

	it("goes to the Project's Space when its scope is only spaces, which sorting never files", () => {
		mapProject();
		insertMemory("spaces", "  ");
		backfillScopeIds(db);
		expect(queued().spaces?.[0]).toBe("  ");

		prepare(db);

		expect(queued().spaces).toEqual(once(SPACE));
	});

	it("keeps the Space a capture chose when its op has to be written again", () => {
		const directory = mkdtempSync(join(tmpdir(), "codemem-capture-space-"));
		const store = new MemoryStore(join(directory, "mem.sqlite"));
		try {
			addLocalDevice(store.db);
			mapProject(store.db);
			const session = store.startSession({ cwd: "/workspace/api", project: "api" });
			store.db.prepare("UPDATE sessions SET git_remote = ? WHERE id = ?").run(REMOTE, session);
			const captured = store.remember(session, "discovery", "Captured", "Body");
			const scopeId = () =>
				store.db.prepare("SELECT scope_id FROM memory_items WHERE id = ?").pluck().get(captured);
			expect(scopeId()).toBe(SPACE);
			store.db.exec("DELETE FROM replication_ops");

			prepare(store.db);

			expect(scopeId()).toBe(SPACE);
			expect(store.db.prepare("SELECT scope_id FROM replication_ops").pluck().all()).toEqual([
				SPACE,
			]);
		} finally {
			store.close();
			rmSync(directory, { recursive: true, force: true });
		}
	});
});

it("files the rest in the review when a check stopped halfway and codemem restarted", () => {
	const directory = mkdtempSync(join(tmpdir(), "codemem-review-restart-"));
	const path = join(directory, "mem.sqlite");
	try {
		db.close();
		db = new Database(path);
		initTestSchema(db);
		sessionId = addLocalDevice(db);
		mapProject();
		const labels = Array.from({ length: 250 }, (_, index) => `unsorted ${index}`);
		for (const label of labels) insertMemory(label, null);
		// Every look at the clock is past the limit, so the slice stops after one window.
		let tick = 0;
		const stopped = runReplicationBackfillSlice(db, { maxRuntimeMs: 1, clock: () => tick++ * 10 });
		expect(stopped).toMatchObject({ opsCreated: 200, complete: false });

		db.close();
		db = new Database(path);
		backfillScopeIds(db, { memoryLimit: 20 });
		syncPassPreflight(db, { maxRuntimeMs: 60_000 });

		expect(queued()).toEqual(Object.fromEntries(labels.map((label) => [label, once(REVIEW)])));
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
