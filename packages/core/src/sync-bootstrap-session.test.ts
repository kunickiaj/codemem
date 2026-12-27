import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/vitest";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { confirmTestProjectSpaces } from "./project-space-test-fixtures.js";
import {
	applyBootstrapSnapshot,
	mergeBootstrapSnapshot,
	SYNC_BOOTSTRAP_CWD_PREFIX,
} from "./sync-bootstrap.js";
import { initTestSchemaWithPeers, pairedSnapshotSender } from "./test-utils.js";
import type { SyncMemorySnapshotItem, SyncResetRequired } from "./types.js";

/*
 * Each memory in a snapshot is stored under a session this device makes for the memory's Project.
 * The session's Project can change later, so a new arrival reuses a session only while that
 * session still names the arrival's own Project.
 */

type Db = InstanceType<typeof Database>;
type ProjectName = string | null;
interface Arrival {
	project: ProjectName;
	deleted?: boolean;
}
/** A session made for one Project that now names `project`. */
interface HeldSession {
	madeFor: ProjectName;
	project: ProjectName;
}

const APPLY = { replace: applyBootstrapSnapshot, merge: mergeBootstrapSnapshot };
type Mode = keyof typeof APPLY;
const MODES: Mode[] = ["replace", "merge"];

const PEER = "peer-device";
const SPACE = "shared-space";
const OTHER_SPACE = "other-space";
const T = "2026-01-01T00:00:00Z";
const resetInfo: SyncResetRequired = {
	reset_required: true,
	reason: "generation_mismatch",
	generation: 2,
	snapshot_id: "snapshot-2",
	baseline_cursor: `${T}|baseline`,
	retained_floor_cursor: null,
	scope_id: SPACE,
};

let db: Db;

beforeEach(() => {
	db = new Database(":memory:");
	initTestSchemaWithPeers(db, [PEER]);
});

afterEach(() => {
	db.close();
	vi.unstubAllEnvs();
});

function sessionCwd(project: ProjectName): string {
	return project === null ? SYNC_BOOTSTRAP_CWD_PREFIX : `${SYNC_BOOTSTRAP_CWD_PREFIX}:${project}`;
}

/**
 * Stores the session with one memory that has no Project of its own, so it takes the session's.
 * The memory is in another Space, which a replacing snapshot keeps.
 */
function holdSession(db: Db, { madeFor, project }: HeldSession): number {
	const id = Number(
		db
			.prepare(`INSERT INTO sessions(started_at, cwd, project, user, tool_version)
				VALUES (?, ?, ?, 'sync', 'bootstrap')`)
			.run(T, sessionCwd(madeFor), project).lastInsertRowid,
	);
	db.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
		import_key, origin_device_id, rev, visibility, scope_id)
		VALUES (?, 'discovery', 'Held', 'Held body', ?, ?, ?, ?, 1, 'shared', ?)`).run(
		id,
		T,
		T,
		`held-${id}`,
		PEER,
		OTHER_SPACE,
	);
	return id;
}

function heldRows(db: Db) {
	const memories = db.prepare("SELECT * FROM memory_items WHERE scope_id = ? ORDER BY id");
	const sessions = db.prepare(`SELECT * FROM sessions
		WHERE id IN (SELECT session_id FROM memory_items WHERE scope_id = ?) ORDER BY id`);
	return { memories: memories.all(OTHER_SPACE), sessions: sessions.all(OTHER_SPACE) };
}

function snapshotItem({ project, deleted }: Arrival, index: number): SyncMemorySnapshotItem {
	return {
		entity_id: `arrival-${index}`,
		op_type: deleted ? "delete" : "upsert",
		payload_json: JSON.stringify({
			kind: "discovery",
			title: `Arrival ${index}`,
			body_text: "Arrival body",
			visibility: "shared",
			scope_id: SPACE,
			project,
			origin_device_id: PEER,
		}),
		clock_rev: 1,
		clock_updated_at: T,
		clock_device_id: PEER,
	};
}

interface StoredArrival {
	project: ProjectName;
	session_project: ProjectName;
	cwd: string;
	session_id: number;
	active: number;
}

/** Applies the arrivals as one snapshot and returns what was stored, in arrival order. */
function receive(db: Db, mode: Mode, arrivals: Arrival[]): StoredArrival[] {
	const result = APPLY[mode](
		db,
		PEER,
		arrivals.map(snapshotItem),
		resetInfo,
		undefined,
		pairedSnapshotSender(db, "local", PEER),
	);
	expect(result, "every arrival applies").toMatchObject({ ok: true, applied: arrivals.length });
	return db
		.prepare(`SELECT m.project, s.project AS session_project, s.cwd, m.session_id, m.active
			FROM memory_items m JOIN sessions s ON s.id = m.session_id
			WHERE m.scope_id = ? ORDER BY m.id`)
		.all(SPACE) as StoredArrival[];
}

/** What an arrival is stored as, whichever session it uses. */
function filedUnderOwnProject({ project, deleted }: Arrival) {
	return {
		project,
		session_project: project,
		cwd: sessionCwd(project),
		session_id: expect.any(Number),
		active: deleted ? 0 : 1,
	};
}

const sessionCount = (db: Db) => db.prepare("SELECT COUNT(*) FROM sessions").pluck().get();

describe.each(MODES)("a %s snapshot", (mode) => {
	it("stores an arrival under its own Project after the session made for it was renamed", () => {
		// Arrange
		holdSession(db, { madeFor: "Alpha", project: "Beta" });
		const held = heldRows(db);

		// Act
		const stored = receive(db, mode, [{ project: "Alpha" }]);

		// Assert
		expect(stored).toEqual([filedUnderOwnProject({ project: "Alpha" })]);
		expect(sessionCount(db)).toBe(2);
		expect(heldRows(db)).toEqual(held);
	});

	it("reuses the session that names the arrival's Project when an older one was renamed", () => {
		// Arrange
		holdSession(db, { madeFor: "Alpha", project: "Beta" });
		const matching = holdSession(db, { madeFor: "Alpha", project: "Alpha" });
		const held = heldRows(db);

		// Act
		const stored = receive(db, mode, [{ project: "Alpha" }, { project: "Alpha" }]);

		// Assert
		expect(stored.map((row) => row.session_id)).toEqual([matching, matching]);
		expect(sessionCount(db)).toBe(2);
		expect(heldRows(db)).toEqual(held);
	});

	it("stores an arrival with no Project apart from a session that gained a name", () => {
		// Arrange
		holdSession(db, { madeFor: null, project: "Beta" });

		// Act
		const stored = receive(db, mode, [{ project: null }]);

		// Assert
		expect(stored).toEqual([filedUnderOwnProject({ project: null })]);
	});

	it.each([
		{ first: "no Project", arrivals: [{ project: null }, { project: "__none__" }] },
		{ first: "__none__", arrivals: [{ project: "__none__" }, { project: null }] },
	])("keeps no Project apart from a Project named __none__, $first first", ({ arrivals }) => {
		// Act
		const stored = receive(db, mode, arrivals);

		// Assert
		expect(stored).toEqual(arrivals.map(filedUnderOwnProject));
		expect(sessionCount(db)).toBe(2);
	});

	it.each([
		{ first: "deletion", arrivals: [{ project: null, deleted: true }, { project: "__none__" }] },
		{ first: "__none__", arrivals: [{ project: "__none__" }, { project: null, deleted: true }] },
	])("keeps an accepted deletion with no Project apart, $first first", async ({ arrivals }) => {
		// Arrange: Project records refuse new content with no Project, and always take a deletion.
		const coordinatorUrl = "https://coordinator.example.test";
		vi.stubEnv("CODEMEM_SYNC_COORDINATOR_URL", coordinatorUrl);
		vi.stubEnv("CODEMEM_SYNC_COORDINATOR_GROUP", "group-1");
		const records = { __none__: SPACE };
		await confirmTestProjectSpaces(db, { coordinatorUrl, groupId: "group-1", records });

		// Act
		const stored = receive(db, mode, arrivals);

		// Assert
		expect(stored).toEqual(arrivals.map(filedUnderOwnProject));
	});
});

const projectName = gen.constantFrom(null, "__none__", "Alpha", "Beta", "alpha");

propTest(
	"every arrival is stored under its own Project and leaves held sessions unchanged",
	{ seed: 52, maxRuns: 100, failureDir: ".tmp/tear-failures" },
	property(
		gen.record({
			mode: gen.constantFrom(...MODES),
			sessions: gen.array(gen.record({ madeFor: projectName, project: projectName }), {
				maxLength: 4,
			}),
			arrivals: gen.array(gen.record({ project: projectName, deleted: gen.bool() }), {
				minLength: 1,
				maxLength: 5,
			}),
		}),
		({ mode, sessions, arrivals }) => {
			// Isolate every generated case without rebuilding the full schema each time.
			const trialDb = new Database(db.serialize());
			try {
				const ids = sessions.map((session) => holdSession(trialDb, session));
				const held = heldRows(trialDb);

				const stored = receive(trialDb, mode, arrivals);

				expect(stored, "own-project").toEqual(arrivals.map(filedUnderOwnProject));
				expect(heldRows(trialDb), "held-unchanged").toEqual(held);
				let created = 0;
				for (const project of new Set(arrivals.map((arrival) => arrival.project))) {
					const matching = ids.filter(
						(_id, index) =>
							sessions[index]?.madeFor === project && sessions[index]?.project === project,
					);
					const used = new Set(
						stored.filter((row) => row.project === project).map((row) => row.session_id),
					);
					expect(used.size, "one-session-per-project").toBe(1);
					if (matching.length === 0) created++;
					else expect(matching, "reuses-match").toEqual(expect.arrayContaining([...used]));
				}
				expect(sessionCount(trialDb), "no-extra-session").toBe(ids.length + created);
			} finally {
				trialDb.close();
			}
		},
	)
		.example([
			{
				mode: "replace",
				sessions: [{ madeFor: null, project: "__none__" }],
				arrivals: [{ project: null, deleted: false }],
			},
		])
		.example([
			{
				mode: "merge",
				sessions: [
					{ madeFor: "Alpha", project: "Beta" },
					{ madeFor: "Alpha", project: "Alpha" },
				],
				arrivals: [{ project: "Alpha", deleted: false }],
			},
		])
		.example([
			{
				mode: "replace",
				sessions: [],
				arrivals: [
					{ project: null, deleted: true },
					{ project: "__none__", deleted: false },
				],
			},
		]),
);
