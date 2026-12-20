import { initDatabase, MemoryStore } from "../../packages/core/src/index.ts";

const E2E_DB_PATH = "/data/mem.sqlite";

type SeedMode = "empty" | "fixture-small" | "fixture-large";

function parseArgs(argv: string[]): { mode: SeedMode; gitRemotePrefix: string | null } {
	let mode: SeedMode = "empty";
	let gitRemotePrefix: string | null = null;
	for (let index = 2; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === "--mode") {
			mode = String(argv[index + 1] ?? "empty") as SeedMode;
			index += 1;
		} else if (arg === "--git-remote-prefix") {
			gitRemotePrefix = String(argv[index + 1] ?? "") || null;
			index += 1;
		}
	}
	if (!["empty", "fixture-small", "fixture-large"].includes(mode)) {
		throw new Error(`Unsupported seed mode: ${mode}`);
	}
	return { mode, gitRemotePrefix };
}

function isoAt(offsetMinutes: number): string {
	return new Date(Date.UTC(2026, 0, 1, 12, 0 + offsetMinutes, 0)).toISOString();
}

/**
 * With a remote prefix, each Project's repository has a Git remote whose name is the Project's,
 * as capture names a checkout with a remote. Without one, each Project is a plain folder.
 */
function createFixture(
	store: MemoryStore,
	mode: Exclude<SeedMode, "empty">,
	gitRemotePrefix: string | null,
): number {
	const batchSize = mode === "fixture-large" ? 240 : 12;
	const sessionCount = mode === "fixture-large" ? 8 : 2;
	let created = 0;
	for (let sessionIndex = 0; sessionIndex < sessionCount; sessionIndex += 1) {
		// Each directory gets its own Project name. Two directories with the same
		// name need a review before either can be shared, which fixtures skip.
		const baseProject = sessionIndex % 2 === 0 ? "e2e-project-alpha" : "e2e-project-beta";
		const round = Math.floor(sessionIndex / 2);
		const project = round === 0 ? baseProject : `${baseProject}-${round}`;
		const sessionId = store.startSession({
			cwd: `/workspace/e2e-fixture-${sessionIndex}`,
			project,
			gitRemote: gitRemotePrefix ? `${gitRemotePrefix}${project}.git` : null,
			user: "e2e",
			toolVersion: "e2e-seed",
			metadata: { seed_mode: mode, session_index: sessionIndex },
		});
		for (let memoryIndex = 0; memoryIndex < batchSize; memoryIndex += 1) {
			const ordinal = sessionIndex * batchSize + memoryIndex;
			const shared = ordinal % 3 !== 0;
			const title = `${mode} memory ${ordinal.toString().padStart(4, "0")}`;
			const body = `Synthetic ${shared ? "shared" : "private"} fixture memory ${ordinal} for ${mode}.`;
			store.remember(sessionId, ordinal % 2 === 0 ? "feature" : "discovery", title, body, 0.5, [mode], {
				visibility: shared ? "shared" : "private",
				workspace_kind: shared ? "shared" : "personal",
				workspace_id: shared ? `shared:${sessionIndex % 2 === 0 ? "alpha" : "beta"}` : undefined,
				files_read: [`src/e2e/${mode}/${ordinal}.ts`],
				created_at: isoAt(ordinal),
				updated_at: isoAt(ordinal),
				seed_mode: mode,
				seed_ordinal: ordinal,
			});
			created += 1;
		}
		store.endSession(sessionId, { seed_mode: mode, created_count: batchSize });
	}
	return created;
}

async function main(): Promise<void> {
	process.env.CODEMEM_EMBEDDING_DISABLED = process.env.CODEMEM_EMBEDDING_DISABLED || "1";
	const { mode, gitRemotePrefix } = parseArgs(process.argv);
	initDatabase(E2E_DB_PATH);
	const store = new MemoryStore(E2E_DB_PATH);
	try {
		let created = 0;
		if (mode !== "empty") {
			created = createFixture(store, mode, gitRemotePrefix);
			await store.flushPendingVectorWrites();
		}
		console.log(
			JSON.stringify(
				{
					ok: true,
					mode,
					db_path: E2E_DB_PATH,
					created_memories: created,
					device_id: store.deviceId,
				},
				null,
				2,
			),
		);
	} finally {
		store.close();
	}
}

void main().catch((error) => {
	console.error(error instanceof Error ? error.stack ?? error.message : String(error));
	process.exitCode = 1;
});
