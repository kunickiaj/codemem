import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { syncCommand } from "./sync.js";

let dir = "";
let dbPath = "";
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "sync-doctor-coordinator-"));
	dbPath = join(dir, "store.sqlite");
	connect(dbPath).close();
});
afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(dir, { recursive: true, force: true });
});

async function doctor(coordinatorUrl: string) {
	const configPath = join(dir, "config.json");
	writeFileSync(configPath, JSON.stringify({ sync_coordinator_url: coordinatorUrl }));
	const log = vi.spyOn(console, "log").mockImplementation(() => {});
	await syncCommand.parseAsync(["doctor", "--db-path", dbPath, "--config", configPath, "--json"], {
		from: "user",
	});
	return JSON.parse(String(log.mock.calls[0]?.[0])) as {
		coordinator_transport: string;
		issues: string[];
		hidden_memories: unknown[];
		unclear_memories: unknown[];
	};
}

it("reports that a plain-http coordinator on another host is not used", async () => {
	const report = await doctor("http://coordinator.example.test");
	expect(report.coordinator_transport).toBe("https_required");
	expect(report.issues).toContain(
		"The coordinator URL must use https://. Plain http:// is accepted only for a coordinator on this machine, or when CODEMEM_ALLOW_INSECURE_COORDINATOR_HTTP=1 is set for this device.",
	);
});

it("reports a coordinator URL with no scheme and does not treat it as http", async () => {
	const report = await doctor("coordinator.example.test");
	expect(report.coordinator_transport).toBe("https_required");
	expect(report.issues).toContain("The coordinator URL must start with https://.");
});

it("accepts plain http when this device allows it", async () => {
	vi.stubEnv("CODEMEM_ALLOW_INSECURE_COORDINATOR_HTTP", "1");
	const report = await doctor("http://coordinator.example.test");
	expect(report.coordinator_transport).toBe("ok");
});

it("reports nothing for an HTTPS coordinator", async () => {
	const report = await doctor("https://coordinator.example.test");
	expect(report.coordinator_transport).toBe("ok");
	expect(report).toMatchObject({ hidden_memories: [], unclear_memories: [] });
});
