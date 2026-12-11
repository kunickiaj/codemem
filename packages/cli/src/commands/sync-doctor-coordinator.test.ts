import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { prepareScopeServingStore } from "../../../core/src/scope-serving-proof-store.js";
import { syncCommand } from "./sync.js";

let dir = "";
let dbPath = "";
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "sync-doctor-coordinator-"));
	dbPath = join(dir, "store.sqlite");
	const db = connect(dbPath);
	try {
		prepareScopeServingStore(
			db,
			{
				coordinatorId: "coordinator-1",
				groupId: "group-a",
				generation: "ddc460b1-6dd8-4489-ab5c-799c2319af62",
			},
			[],
		);
	} finally {
		db.close();
	}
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

it("still reports that a transitioned store needs HTTPS when plain http was allowed", async () => {
	vi.stubEnv("CODEMEM_ALLOW_INSECURE_COORDINATOR_HTTP", "1");
	const report = await doctor("http://coordinator.example.test");
	expect(report.coordinator_transport).toBe("https_required");
	expect(report.issues).toContain("transitioned groups need an HTTPS coordinator");
});

it("reports nothing for an HTTPS coordinator", async () => {
	const report = await doctor("https://coordinator.example.test");
	expect(report.coordinator_transport).toBe("ok");
	expect(report.issues).not.toContain("transitioned groups need an HTTPS coordinator");
});
