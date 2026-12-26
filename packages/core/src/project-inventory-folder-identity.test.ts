import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { listProjectScopeInventory } from "./project-scope-settings.js";
import { initTestSchema } from "./test-utils.js";

const CWD = "/workspace/acme/service";
const REPOSITORY_A = "https://git.example.invalid/acme/old.git";
const REPOSITORY_B = "https://git.example.invalid/acme/service.git";
const NOW = "2026-09-23T00:00:00.000Z";

function insertSession(
	db: InstanceType<typeof Database>,
	input: { gitRemote?: string; repositoryIdentity?: string; project: string },
): number {
	return Number(
		db
			.prepare(
				`INSERT INTO sessions(started_at, cwd, project, git_remote, metadata_json)
				 VALUES (?, ?, ?, ?, ?)`,
			)
			.run(
				NOW,
				CWD,
				input.project,
				input.gitRemote ?? null,
				input.repositoryIdentity
					? JSON.stringify({ codemem_repository_identity: input.repositoryIdentity })
					: null,
			).lastInsertRowid,
	);
}

function insertMemory(db: InstanceType<typeof Database>, sessionId: number, project: string): void {
	db.prepare(`INSERT INTO memory_items(
		session_id, kind, title, body_text, created_at, updated_at, visibility,
		origin_device_id, active, metadata_json, project
	 ) VALUES (?, 'discovery', 'Title', 'Body', ?, ?, 'shared', 'source-device', 1, '{}', ?)`).run(
		sessionId,
		NOW,
		NOW,
		project,
	);
}

/** The sessions that the inventory lists under each Project identity. */
function listedSessions(db: InstanceType<typeof Database>): Record<string, number> {
	return Object.fromEntries(
		listProjectScopeInventory(db).projects.map((entry) => [
			entry.workspace_identity,
			entry.session_count,
		]),
	);
}

it("lists a pre-upgrade cwd session under the repository its folder is known to hold", () => {
	const db = new Database(":memory:");
	initTestSchema(db);
	try {
		insertMemory(db, insertSession(db, { project: "service" }), "service");
		insertSession(db, {
			gitRemote: REPOSITORY_B,
			project: "service",
			repositoryIdentity: REPOSITORY_B,
		});

		expect(listedSessions(db)).toEqual({ [REPOSITORY_B]: 2 });
	} finally {
		db.close();
	}
});

it("does not override an explicit historical remote with cwd inference", () => {
	const db = new Database(":memory:");
	initTestSchema(db);
	try {
		insertMemory(db, insertSession(db, { gitRemote: REPOSITORY_A, project: "old" }), "old");
		insertSession(db, {
			gitRemote: REPOSITORY_B,
			project: "current",
			repositoryIdentity: REPOSITORY_B,
		});

		expect(listedSessions(db)).toEqual({ [REPOSITORY_A]: 1, [REPOSITORY_B]: 1 });
	} finally {
		db.close();
	}
});
