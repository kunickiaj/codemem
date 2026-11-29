import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, ensureDeviceIdentity, initTestSchema, MemoryStore } from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { recordAccessCleanupOp, recordReplicationOp } from "../../core/src/sync-replication.js";
import { syncRoutes } from "./routes/sync.js";

let directory: string;
let store: MemoryStore;
let deviceId: string;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "codemem-cleanup-diagnostics-"));
	const config = join(directory, "config.json");
	writeFileSync(config, JSON.stringify({ sync_enabled: true }));
	vi.stubEnv("CODEMEM_CONFIG", config);
	vi.stubEnv("CODEMEM_KEYS_DIR", join(directory, "keys"));
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	vi.stubEnv("CODEMEM_SYNC_COORDINATOR_URL", "");
	vi.stubGlobal(
		"fetch",
		vi.fn(() => {
			throw new Error("Unexpected network request");
		}),
	);
	const path = join(directory, "memory.sqlite");
	const db = connect(path);
	initTestSchema(db);
	[deviceId] = ensureDeviceIdentity(db, { keysDir: join(directory, "keys") });
	db.close();
	store = new MemoryStore(path);
});

afterEach(() => {
	store.close();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	rmSync(directory, { recursive: true, force: true });
});

it("reports when the latest access cleanup happened, not where its op sorts in the stream", async () => {
	const session = store.startSession({ cwd: directory, project: "cleanup" });
	const memoryId = Number(store.remember(session, "discovery", "Kept", "Body"));
	// This device's ops run an hour ahead of the clock, as after the clock stepped back.
	const ahead = new Date(Date.now() + 3_600_000).toISOString();
	recordReplicationOp(store.db, { memoryId, opType: "upsert", deviceId, createdAt: ahead });
	const cleanedAt = new Date().toISOString();
	recordAccessCleanupOp(store.db, {
		importKey: "kept",
		deviceId,
		cleanupScopeId: "scope-a",
		clockRev: 2,
		clockUpdatedAt: cleanedAt,
		createdAt: cleanedAt,
	});

	const response = await syncRoutes(() => store).request("/api/sync/status?includeDiagnostics=1");
	const body = (await response.json()) as {
		status?: { cleanup_diagnostics?: { access_cleanup_ops?: { latest_at?: string } } };
		cleanup_diagnostics?: { access_cleanup_ops?: { latest_at?: string } };
	};
	const diagnostics = body.cleanup_diagnostics ?? body.status?.cleanup_diagnostics;

	expect(diagnostics?.access_cleanup_ops?.latest_at).toBe(cleanedAt);
});
