import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, MemoryStore } from "@codemem/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startMaintenanceWorkerRuntime } from "./maintenance-worker-runtime.js";

const STAMP = "2026-01-01T00:00:00.000Z";

/** A received memory as 0.53 left it: no dedup key yet, with its writer's statement beside it. */
function seedReceivedMemory(dbPath: string): void {
	const store = new MemoryStore(dbPath);
	const session = store.db.prepare("INSERT INTO sessions(started_at) VALUES(?)").run(STAMP);
	const memory = store.db
		.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, import_key, scope_id,
			visibility, workspace_id, origin_device_id, metadata_json, rev, created_at, updated_at)
			VALUES (?, 'discovery', 'A title', 'A body', 'key:received', 'space-a', 'shared',
			'shared:default', 'peer', '{"clock_device_id":"peer"}', 1, ?, ?)`)
		.run(session.lastInsertRowid, STAMP, STAMP);
	store.db
		.prepare("INSERT INTO memory_copy_identities(memory_id, copy_id, created_at) VALUES(?, ?, ?)")
		.run(memory.lastInsertRowid, "copy", STAMP);
	store.db
		.prepare(`INSERT INTO memory_writer_statements(copy_id, payload, signature, recorded_at)
			VALUES ('copy', '{}', 'signature', ?)`)
		.run(STAMP);
	store.close();
}

describe("the first start after an upgrade", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllEnvs();
	});

	it("keys a memory received earlier and keeps its writer's statement", async () => {
		using directory = mkdtempDisposableSync(join(tmpdir(), "upgrade-start-"));
		const dbPath = join(directory.path, "store.sqlite");
		seedReceivedMemory(dbPath);
		const logger = { step: vi.fn(), warn: vi.fn(), error: vi.fn() };

		const runtime = startMaintenanceWorkerRuntime({ dbPath, logger });
		try {
			await vi.advanceTimersByTimeAsync(60_000);
		} finally {
			await runtime.stop();
		}

		expect(logger.step).toHaveBeenCalledWith("All backfill jobs complete");
		const db = connect(dbPath);
		try {
			const memory = db
				.prepare("SELECT dedup_key IS NOT NULL AS keyed, updated_at FROM memory_items")
				.get();
			expect(memory).toEqual({ keyed: 1, updated_at: STAMP });
			expect(db.prepare("SELECT copy_id FROM memory_writer_statements").pluck().all()).toEqual([
				"copy",
			]);
		} finally {
			db.close();
		}
	});
});
