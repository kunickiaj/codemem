import { initDatabase, MemoryStore } from "../../packages/core/src/index.ts";

/**
 * Per-device state for the Space migration scenario. Each action prints one JSON
 * summary of the device's memories. Writing memories and mapping Projects to the
 * Space happen here; the move itself goes through the CLI and the sync service.
 */

const DB_PATH = process.env.CODEMEM_DB?.trim() || "/data/mem.sqlite";
const NOW = "2026-12-01T10:00:00.000Z";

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

/** Files each git remote in `remotes` under the Space, as an older setup did. */
function mapProjects(store: MemoryStore, args: Args): void {
	const insert = store.db.prepare(`INSERT INTO project_scope_mappings(workspace_identity,
		project_pattern, scope_id, priority, source, created_at, updated_at)
		VALUES (?, ?, ?, 500, 'e2e', ?, ?)`);
	for (const remote of required(args, "remotes").split(","))
		insert.run(remote, remote, required(args, "space"), NOW, NOW);
}

/**
 * One shared memory titled `title` in Project `project` with git remote `remote`.
 * With `--project none` the memory has no Project, and `--space` files it in that
 * Space, as releases before 0.50 did with memories without a Project.
 */
function write(store: MemoryStore, args: Args): void {
	const project = required(args, "project");
	const title = required(args, "title");
	const noProject = project === "none";
	const sessionId = store.startSession({
		cwd: noProject ? "/tmp" : `/workspace/${project}`,
		project: noProject ? null : project,
		user: "e2e",
		toolVersion: "space-migration-e2e",
	});
	if (noProject)
		store.db.prepare("UPDATE sessions SET cwd = NULL, project = NULL WHERE id = ?").run(sessionId);
	else
		store.db
			.prepare("UPDATE sessions SET git_remote = ? WHERE id = ?")
			.run(required(args, "remote"), sessionId);
	const id = store.remember(sessionId, "discovery", title, `${title} body`, 0.9, ["e2e"], {
		visibility: "shared",
	});
	if (noProject) store.reassignMemoryScope(id, required(args, "space"));
}

function summary(store: MemoryStore) {
	const rows = store.db
		.prepare(`SELECT title, scope_id FROM memory_items
			WHERE active = 1 AND deleted_at IS NULL AND kind = 'discovery' ORDER BY title, id`)
		.all() as Array<{ title: string; scope_id: string | null }>;
	// What the device shows its user, to tell a stray row from a duplicate in recall.
	const readable = store
		.recent(1000)
		.filter((memory) => memory.kind === "discovery")
		.map((memory) => memory.title)
		.sort();
	return { device_id: store.deviceId, rows, readable };
}

async function main(): Promise<void> {
	process.env.CODEMEM_EMBEDDING_DISABLED = process.env.CODEMEM_EMBEDDING_DISABLED || "1";
	const args = parseArgs(process.argv);
	initDatabase(DB_PATH);
	const store = new MemoryStore(DB_PATH);
	try {
		const action = required(args, "action");
		if (action === "map") mapProjects(store, args);
		else if (action === "write") write(store, args);
		else if (action !== "summary") throw new Error(`unknown action ${action}`);
		await store.flushPendingVectorWrites();
		console.log(JSON.stringify(summary(store)));
	} finally {
		store.close();
	}
}

void main().catch((error) => {
	console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
	process.exitCode = 1;
});
