import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureDeviceIdentity, MemoryStore } from "@codemem/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { syncRoutes } from "./sync.js";

const NOW = "2026-10-01T00:00:00.000Z";
const REMOTE = "https://git.example.invalid/fixture-org/api.git";

interface InventoryEntry {
	ambiguous_name?: boolean;
	display_project: string;
	group_key?: string;
	guardrail_warnings: Array<{ code: string; requires_confirmation: boolean }>;
	workspace_identity: string;
}

/** A repository checkout and an older folder recorded under its name, which form one row. */
function seedFoldedGroup(store: MemoryStore): void {
	store.db
		.prepare(
			`INSERT INTO replication_scopes(
				scope_id, label, kind, authority_type, membership_epoch, status, created_at, updated_at
			 ) VALUES ('fixture-team', 'Fixture Team', 'team', 'coordinator', 1, 'active', ?, ?)`,
		)
		.run(NOW, NOW);
	for (const [cwd, gitRemote] of [
		["/fixture/src/api", REMOTE],
		["/fixture/old/api", null],
	] as const) {
		const sessionId = Number(
			store.db
				.prepare(
					`INSERT INTO sessions(started_at, cwd, project, git_remote, user, tool_version)
					 VALUES (?, ?, 'api', ?, 'fixture-user', 'test')`,
				)
				.run(NOW, cwd, gitRemote).lastInsertRowid,
		);
		store.db
			.prepare(
				`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at, visibility, project)
				 VALUES (?, 'discovery', 'Fixture memory', 'Body', ?, ?, 'private', 'api')`,
			)
			.run(sessionId, NOW, NOW);
	}
}

describe("listing a folded Project group", () => {
	let dir: string;
	let store: MemoryStore;
	let app: ReturnType<typeof syncRoutes>;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "codemem-group-mapping-"));
		vi.stubEnv("CODEMEM_KEYS_DIR", join(dir, "keys"));
		store = new MemoryStore(join(dir, "mem.sqlite"));
		// Space changes use the device identity the Viewer sets up on its first Devices load.
		const [deviceId] = ensureDeviceIdentity(store.db, { keysDir: join(dir, "keys") });
		store.adoptEnsuredDeviceIdentity(deviceId);
		seedFoldedGroup(store);
		app = syncRoutes(() => store);
	});

	afterEach(() => {
		store.close();
		vi.unstubAllEnvs();
		rmSync(dir, { recursive: true, force: true });
	});

	async function inventory(): Promise<InventoryEntry[]> {
		const res = await app.request("/api/sync/projects?include_empty=false&limit=250");
		return ((await res.json()) as { projects: InventoryEntry[] }).projects;
	}

	it("lists the two folders as one row with no name review of their own", async () => {
		const entries = await inventory();

		expect(entries).toHaveLength(2);
		expect(entries.every((entry) => typeof entry.group_key === "string")).toBe(true);
		expect(new Set(entries.map((entry) => entry.group_key)).size).toBe(1);
		expect(entries.flatMap((entry) => entry.guardrail_warnings)).toEqual([]);
	});
});
