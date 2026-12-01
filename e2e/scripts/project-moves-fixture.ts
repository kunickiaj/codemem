import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { initDatabase, MemoryStore } from "../../packages/core/src/index.ts";

/**
 * Per-device state for the Project moves scenario. Every action prints one JSON
 * object, so the scenario can assert on it. Team, people and device bindings are
 * written here the way a completed Team setup leaves them; everything else in the
 * scenario goes through the coordinator, the sync service and the Viewer.
 */

const DB_PATH = process.env.CODEMEM_DB?.trim() || "/data/mem.sqlite";
const NOW = "2026-11-28T10:00:00.000Z";
export const COORDINATOR_ID = "https://coordinator:7443";
export const TEAM_ID = "team-moves";
export const TEAM_NAME = "Moves Team";

type Args = Record<string, string>;

function parseArgs(argv: string[]): Args {
	const args: Args = {};
	for (let index = 2; index < argv.length; index += 2) {
		const key = argv[index];
		if (!key?.startsWith("--")) throw new Error(`unexpected argument ${key}`);
		args[key.slice(2)] = String(argv[index + 1] ?? "");
	}
	return args;
}

function required(args: Args, key: string): string {
	const value = args[key]?.trim();
	if (!value) throw new Error(`--${key} is required`);
	return value;
}

/** `people` is a JSON object from a person's name to that person's device ID. */
function seedTeam(store: MemoryStore, args: Args): void {
	const people = JSON.parse(required(args, "people")) as Record<string, string>;
	const group = required(args, "group");
	const db = store.db;
	db.transaction(() => {
		db.prepare(`INSERT INTO policy_teams(team_id, display_name, status, provenance, revision,
			migration_state, idempotency_key, created_at, updated_at)
			VALUES (?, ?, 'active', 'e2e', '1', 'native', ?, ?, ?)`).run(
			TEAM_ID,
			TEAM_NAME,
			TEAM_ID,
			NOW,
			NOW,
		);
		db.prepare(`INSERT INTO policy_team_coordinator_links(team_id, coordinator_id, group_id,
			source, recorded_at) VALUES (?, ?, ?, 'team_create', ?)`).run(
			TEAM_ID,
			COORDINATOR_ID,
			group,
			NOW,
		);
		for (const [name, deviceId] of Object.entries(people)) {
			const person = `person-${name.toLowerCase()}`;
			db.prepare(`INSERT OR IGNORE INTO actors(actor_id, display_name, is_local, status,
				created_at, updated_at) VALUES (?, ?, 0, 'active', ?, ?)`).run(person, name, NOW, NOW);
			db.prepare(`INSERT INTO identity_devices(device_id, identity_id, display_name, status,
				provenance, revision, migration_state, idempotency_key, created_at, updated_at)
				VALUES (?, ?, ?, 'active', 'e2e', '1', 'native', ?, ?, ?)`).run(
				deviceId,
				person,
				`${name}'s device`,
				deviceId,
				NOW,
				NOW,
			);
			db.prepare(`INSERT INTO policy_team_memberships(team_id, identity_id, role, status,
				provenance, revision, migration_state, idempotency_key, created_at, updated_at)
				VALUES (?, ?, 'member', 'active', 'e2e', '1', 'native', ?, ?, ?)`).run(
				TEAM_ID,
				person,
				`${TEAM_ID}:${person}`,
				NOW,
				NOW,
			);
		}
	})();
}

/** Exact mappings for `projects`, and a pattern mapping for Projects not created yet. */
function mapProjects(store: MemoryStore, args: Args): void {
	const scopeId = required(args, "scope");
	const insert = store.db.prepare(`INSERT INTO project_scope_mappings(workspace_identity,
		project_pattern, scope_id, priority, source, created_at, updated_at)
		VALUES (?, ?, ?, ?, 'e2e', ?, ?)`);
	for (const project of required(args, "projects").split(","))
		insert.run(project, project, scopeId, 500, NOW, NOW);
	if (args.pattern) insert.run(null, args.pattern, scopeId, 100, NOW, NOW);
}

/**
 * One shared memory titled `title` in the Project with git remote `project`.
 * With `--project none` it has no Project.
 */
function write(store: MemoryStore, args: Args): void {
	const project = required(args, "project");
	const title = required(args, "title");
	const sessionId = store.startSession({
		cwd: project === "none" ? "/tmp" : `/workspace/${project.split("/").pop()}`,
		project: project === "none" ? null : (project.split("/").pop() ?? project),
		user: "e2e",
		toolVersion: "project-moves-e2e",
	});
	if (project === "none")
		store.db.prepare("UPDATE sessions SET cwd = NULL, project = NULL WHERE id = ?").run(sessionId);
	else store.db.prepare("UPDATE sessions SET git_remote = ? WHERE id = ?").run(project, sessionId);
	store.remember(sessionId, "discovery", title, `${title} body`, 0.9, ["e2e"], {
		visibility: "shared",
	});
}

function summary(store: MemoryStore) {
	const db = store.db;
	const rows = db
		.prepare(`SELECT title, scope_id, origin_device_id FROM memory_items
			WHERE active = 1 AND deleted_at IS NULL AND kind = 'discovery' ORDER BY title, id`)
		.all() as Array<{ title: string; scope_id: string | null; origin_device_id: string | null }>;
	const readable = store
		.recent(1000)
		.filter((memory) => memory.kind === "discovery")
		.map((memory) => memory.title)
		.sort();
	const counts = new Map<string, number>();
	for (const row of rows) counts.set(row.title, (counts.get(row.title) ?? 0) + 1);
	return {
		device_id: store.deviceId,
		rows,
		readable,
		duplicates: [...counts].filter(([, count]) => count > 1).map(([title]) => title),
		mappings: db
			.prepare(`SELECT workspace_identity, project_pattern, scope_id FROM project_scope_mappings
				ORDER BY project_pattern`)
			.all(),
		memberships: db
			.prepare(`SELECT m.scope_id, s.kind, s.status FROM scope_memberships m
				JOIN replication_scopes s ON s.scope_id = m.scope_id
				WHERE m.device_id = ? AND m.status = 'active' ORDER BY m.scope_id`)
			.all(store.deviceId),
	};
}

async function main(): Promise<void> {
	process.env.CODEMEM_EMBEDDING_DISABLED = process.env.CODEMEM_EMBEDDING_DISABLED || "1";
	const args = parseArgs(process.argv);
	initDatabase(DB_PATH);
	const store = new MemoryStore(DB_PATH);
	try {
		const action = required(args, "action");
		if (action === "seed-team") seedTeam(store, args);
		else if (action === "map") mapProjects(store, args);
		else if (action === "write") write(store, args);
		else if (action === "fixture-peer-exclude") {
			const matches = store.db.prepare("UPDATE sync_peers SET projects_exclude_json = ? WHERE peer_device_id = ?")
				.run(args.project ? JSON.stringify([args.project]) : null, required(args, "peer"));
			if (matches.changes !== 1) throw new Error("fixture peer filter did not update one pairing");
		}
		else if (action !== "summary") throw new Error(`unknown action ${action}`);
		await store.flushPendingVectorWrites();
		console.log(JSON.stringify(summary(store)));
	} finally {
		store.close();
	}
}

const entrypoint = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : null;
if (entrypoint === import.meta.url) {
	void main().catch((error) => {
		console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
		process.exitCode = 1;
	});
}
