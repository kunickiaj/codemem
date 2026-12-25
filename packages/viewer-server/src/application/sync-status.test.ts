import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initTestSchema, MemoryStore } from "@codemem/core";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { createApp } from "../index.js";
import { safeDaemonIssueCode } from "./sync-status.js";

describe("safe daemon issue codes", () => {
	it("classifies a coordinator request timeout without returning private error details", () => {
		const error =
			"daemon tick callback failed: coordinator enrollment maintenance failed for 1 group [private-group:list_devices:request_timeout]";
		const code = safeDaemonIssueCode("error", error);
		expect(code).toBe("coordinator_timeout");
		expect(JSON.stringify({ daemon_issue_code: code })).not.toContain("private-group");
		expect(
			safeDaemonIssueCode(
				"error",
				"coordinator enrollment maintenance failed for 4 groups [first:list_devices:bad_response, +3 more] (coordinator_timeout)",
			),
		).toBe("coordinator_timeout");
	});

	it("does not surface a resolved or unrelated error as coordinator trouble", () => {
		const error =
			"coordinator enrollment maintenance failed for 1 group [private-group:other_failure]";
		expect(safeDaemonIssueCode("ok", error)).toBeNull();
		expect(safeDaemonIssueCode("error", error)).toBe("coordinator_error");
		expect(safeDaemonIssueCode("error", "peer private-id failed")).toBeNull();
	});
});

it("keeps redacted status consistent when a runtime phase masks an older daemon error", async () => {
	const directory = mkdtempSync(join(tmpdir(), "codemem-sync-status-test-"));
	const configPath = join(directory, "config.json");
	const dbPath = join(directory, "mem.sqlite");
	const previousConfig = process.env.CODEMEM_CONFIG;
	writeFileSync(configPath, JSON.stringify({ sync_enabled: true }));
	process.env.CODEMEM_CONFIG = configPath;
	const rawDb = new Database(dbPath);
	initTestSchema(rawDb);
	rawDb.close();
	let store: MemoryStore | null = null;
	try {
		store = new MemoryStore(dbPath);
		store.db
			.prepare("INSERT INTO sync_daemon_state(id, last_error, last_error_at) VALUES (1, ?, ?)")
			.run(
				"coordinator enrollment maintenance failed [private-group:list_devices:request_timeout]",
				new Date().toISOString(),
			);
		let phase: "starting" | "running" | "error" = "starting";
		const app = createApp({
			storeFactory: () => store as MemoryStore,
			getSyncRuntimeStatus: () => ({
				phase,
				detail: phase === "error" ? "startup failed at /private/secret/path" : null,
			}),
		});
		const starting = (await (await app.request("/api/sync/status")).json()) as Record<
			string,
			unknown
		>;
		expect(starting.daemon_state).toBe("starting");
		expect((starting.status as Record<string, unknown>).daemon_issue_code).toBeNull();
		phase = "running";
		const failed = (await (await app.request("/api/sync/status")).json()) as Record<
			string,
			unknown
		>;
		expect(failed.daemon_state).toBe("error");
		expect((failed.status as Record<string, unknown>).daemon_issue_code).toBe(
			"coordinator_timeout",
		);
		expect(JSON.stringify(failed)).not.toContain("private-group");
		phase = "error";
		const runtimeFailure = (await (await app.request("/api/sync/status")).json()) as Record<
			string,
			unknown
		>;
		expect(runtimeFailure.daemon_state).toBe("error");
		expect((runtimeFailure.status as Record<string, unknown>).daemon_issue_code).toBeNull();
		expect(runtimeFailure.daemon_detail).toBe(
			"Background sync failed. Open diagnostics for details.",
		);
		expect(JSON.stringify(runtimeFailure)).not.toContain("/private/secret/path");
		expect(JSON.stringify(runtimeFailure)).not.toContain("private-group");
		const diagnostics = (await (
			await app.request("/api/sync/status?includeDiagnostics=1")
		).json()) as Record<string, unknown>;
		expect(diagnostics.daemon_detail).toBe("startup failed at /private/secret/path");
	} finally {
		store?.close();
		if (previousConfig == null) delete process.env.CODEMEM_CONFIG;
		else process.env.CODEMEM_CONFIG = previousConfig;
		rmSync(directory, { recursive: true, force: true });
	}
});

describe("a reset request after an earlier daemon error", () => {
	async function daemonStateAfter(lastError: string) {
		const directory = mkdtempSync(join(tmpdir(), "codemem-sync-status-test-"));
		const configPath = join(directory, "config.json");
		const dbPath = join(directory, "mem.sqlite");
		const previousConfig = process.env.CODEMEM_CONFIG;
		writeFileSync(configPath, JSON.stringify({ sync_enabled: true }));
		process.env.CODEMEM_CONFIG = configPath;
		const rawDb = new Database(dbPath);
		initTestSchema(rawDb);
		rawDb.close();
		const store = new MemoryStore(dbPath);
		try {
			store.db
				.prepare(
					`INSERT INTO sync_daemon_state(id, last_ok_at, last_error, last_error_at)
					 VALUES (1, '2026-01-01T00:00:00.000Z', ?, '2026-01-02T00:00:00.000Z')`,
				)
				.run(lastError);
			store.db
				.prepare(
					`INSERT INTO sync_attempts(peer_device_id, started_at, finished_at, ok, ops_in, ops_out, error)
					 VALUES ('peer-1', '2026-01-03T00:00:00.000Z', '2026-01-03T00:00:00.000Z', 0, 0, 0, ?)`,
				)
				.run("needs_attention:local_unsynced_shared_memory:2");
			const app = createApp({
				storeFactory: () => store,
				getSyncRuntimeStatus: () => ({ phase: "running", detail: null }),
			});
			const response = await app.request("/api/sync/status?includeDiagnostics=1");
			return (await response.json()) as Record<string, unknown>;
		} finally {
			store.close();
			if (previousConfig == null) delete process.env.CODEMEM_CONFIG;
			else process.env.CODEMEM_CONFIG = previousConfig;
			rmSync(directory, { recursive: true, force: true });
		}
	}

	it("shows the reset guidance when the earlier error only said that no peer answered", async () => {
		const lastError = "sync failed for every attempted peer (1)";

		const status = await daemonStateAfter(lastError);

		expect(status.daemon_state).toBe("needs_attention");
		expect(status.daemon_detail).toBe("local_unsynced_shared_memory:2");
		expect(status.daemon_last_error).toBe(lastError);
	});

	it("keeps showing any other earlier error", async () => {
		const status = await daemonStateAfter("daemon tick callback failed: share maintenance");

		expect(status.daemon_state).toBe("error");
	});
});
