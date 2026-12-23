import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { ProjectChangeUnavailableError } from "./project-change-unavailable.js";
import { reassignProjectScopeInventoryProject } from "./project-scope-settings.js";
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

it("checks the name of a pre-upgrade cwd session inferred from repository evidence", () => {
	const db = new Database(":memory:");
	initTestSchema(db);
	try {
		const legacySession = insertSession(db, { project: "legacy-service" });
		insertMemory(db, legacySession, "legacy-service");
		const identifiedSession = insertSession(db, {
			gitRemote: REPOSITORY_B,
			project: "service",
			repositoryIdentity: REPOSITORY_B,
		});

		const requestIdentifiedName = () =>
			reassignProjectScopeInventoryProject(db, {
				deviceId: "source-device",
				project: "service",
				workspaceIdentity: REPOSITORY_B,
			});

		// The identified session has the name, so only the inferred one can cause the refusal.
		expect(requestIdentifiedName).toThrow(ProjectChangeUnavailableError);
		expect(
			db
				.prepare("SELECT project FROM sessions WHERE id IN (?, ?) ORDER BY id")
				.all(legacySession, identifiedSession),
		).toEqual([{ project: "legacy-service" }, { project: "service" }]);
		// As an earlier version left both sessions after it renamed them together.
		db.prepare("UPDATE sessions SET project = 'service'").run();
		db.prepare("UPDATE memory_items SET project = 'service'").run();
		expect(requestIdentifiedName()).toMatchObject({ project: "service", moved_session_count: 0 });
	} finally {
		db.close();
	}
});

it("does not override an explicit historical remote with cwd inference", () => {
	const db = new Database(":memory:");
	initTestSchema(db);
	try {
		const oldSession = insertSession(db, { gitRemote: REPOSITORY_A, project: "old" });
		insertMemory(db, oldSession, "old");
		const currentSession = insertSession(db, {
			gitRemote: REPOSITORY_B,
			project: "current",
			repositoryIdentity: REPOSITORY_B,
		});

		const result = reassignProjectScopeInventoryProject(db, {
			deviceId: "source-device",
			project: "current",
			workspaceIdentity: REPOSITORY_B,
		});

		// The old remote's session has another name, so including it would refuse the request.
		expect(result).toMatchObject({ moved_memory_count: 0, moved_session_count: 0 });
		expect(db.prepare("SELECT project FROM sessions WHERE id = ?").pluck().get(oldSession)).toBe(
			"old",
		);
		expect(
			db.prepare("SELECT project FROM sessions WHERE id = ?").pluck().get(currentSession),
		).toBe("current");
	} finally {
		db.close();
	}
});
