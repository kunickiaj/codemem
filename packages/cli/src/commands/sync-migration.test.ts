import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildSyncMigrationCommand } from "./sync-migration.js";

let directory: string;
let dbPath: string;
let configPath: string;
let exitCode: typeof process.exitCode;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "migration-status-cli-"));
	dbPath = join(directory, "store.sqlite");
	configPath = join(directory, "config.json");
	exitCode = process.exitCode;
	vi.stubEnv("CODEMEM_CONFIG", configPath);
	vi.stubEnv("CODEMEM_SYNC_BOUNDARY_MIGRATION", "report");
	for (const key of ["URL", "GROUP", "GROUPS"])
		vi.stubEnv(`CODEMEM_SYNC_COORDINATOR_${key}`, undefined);
	vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("no network expected"));
	writeFileSync(configPath, "{}");
});
afterEach(() => {
	process.exitCode = exitCode;
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

function status() {
	return buildSyncMigrationCommand().parseAsync(
		["status", "--json", "--db-path", dbPath, "--config", configPath],
		{ from: "user" },
	);
}

it("distinguishes a fresh peer install from a configured coordinator that cannot be reached", async () => {
	connect(dbPath).close();
	const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
	await status();
	expect(output).toHaveBeenLastCalledWith('{"mode":"report","state":"not_applicable"}\n');
	writeFileSync(
		configPath,
		JSON.stringify({
			sync_coordinator_url: "https://coord.example",
			sync_coordinator_group: "test",
		}),
	);
	await status();
	expect(JSON.parse(String(output.mock.calls.at(-1)?.[0]))).toEqual({
		mode: "report",
		state: "local_report",
		local_filters: "none",
		maintenance_window: expect.stringContaining("stop every client"),
		storage_fence: expect.stringContaining("does not erase data from disk"),
		projects: null,
		adopted_sources: [],
		project_moves: [],
	});
	expect(fetch).not.toHaveBeenCalled();
});

it("does not create a missing database or classify a damaged config as peer-only", async () => {
	const error = vi.spyOn(console, "log").mockImplementation(() => {});
	await status();
	expect(error).toHaveBeenCalledWith(expect.stringContaining("migration_report_unavailable"));
	expect(existsSync(dbPath)).toBe(false);
	connect(dbPath).close();
	writeFileSync(configPath, "{invalid");
	error.mockClear();
	await status();
	expect(error).toHaveBeenCalledWith(expect.stringContaining("migration_report_unavailable"));
	expect(process.exitCode).toBe(1);
});

it("reports the local backup path and byte size even when migration is off", async () => {
	connect(dbPath).close();
	vi.stubEnv("CODEMEM_SYNC_BOUNDARY_MIGRATION", "off");
	const backup = `${dbPath}.before-project-moves.sqlite`;
	writeFileSync(backup, "fixture", { mode: 0o600 });
	const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);

	await status();
	expect(JSON.parse(String(output.mock.calls.at(-1)?.[0]))).toMatchObject({
		backup: { path: backup, size_bytes: 7 },
	});
	await buildSyncMigrationCommand().parseAsync(
		["status", "--db-path", dbPath, "--config", configPath],
		{ from: "user" },
	);
	expect(output.mock.calls.map(([chunk]) => String(chunk)).join("")).toContain(
		`${backup} (7 bytes)`,
	);
});

it("tells the person in text what the storage fence does not erase and how to recover", async () => {
	connect(dbPath).close();
	writeFileSync(
		configPath,
		JSON.stringify({
			sync_coordinator_url: "https://coord.example",
			sync_coordinator_group: "test",
		}),
	);
	const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
	await buildSyncMigrationCommand().parseAsync(
		["status", "--db-path", dbPath, "--config", configPath],
		{ from: "user" },
	);
	const text = output.mock.calls.map(([chunk]) => String(chunk)).join("");
	expect(text).toContain("does not erase data from disk");
	expect(text).toContain("leave the project_* tables unchanged");
});

it("prints one line each for the devices that would start and stop receiving a Project", async () => {
	const db = connect(dbPath);
	db.exec(`INSERT INTO replication_scopes(scope_id,label,kind,authority_type,coordinator_id,group_id,created_at,updated_at)
		VALUES ('old','Older setup','team','coordinator','https://coordinator.example','test','now','now');
		INSERT INTO project_scope_mappings(workspace_identity,project_pattern,scope_id,created_at,updated_at)
		VALUES ('repo:journal','repo:journal','old','now','now');
		INSERT INTO scope_memberships(scope_id,device_id,updated_at) VALUES ('old','desktop','now'), ('old','tablet','now');
		INSERT INTO actors(actor_id,display_name,status,created_at,updated_at)
		VALUES ('pat','Pat','active','now','now'), ('lee','Lee','deactivated','now','now');
		INSERT INTO identity_devices(device_id,identity_id,display_name,status,provenance,revision,migration_state,idempotency_key,created_at,updated_at)
		VALUES ('desktop','pat','Desktop','active','test','1','native','desktop','now','now'),
		       ('laptop','pat','Laptop','active','test','1','native','laptop','now','now'),
		       ('tablet','lee','Tablet','active','test','1','native','tablet','now','now');`);
	db.close();
	writeFileSync(
		configPath,
		JSON.stringify({
			sync_coordinator_url: "https://coordinator.example",
			sync_coordinator_group: "test",
		}),
	);
	const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
	await buildSyncMigrationCommand().parseAsync(
		["status", "--db-path", dbPath, "--config", configPath],
		{ from: "user" },
	);
	const text = output.mock.calls.map(([chunk]) => String(chunk)).join("");
	expect(text).toContain("repo:journal: Pat");
	expect(text.match(/\w+ will start receiving this Project\./g)).toEqual([
		"Laptop will start receiving this Project.",
	]);
	expect(text.match(/\w+ will stop receiving this Project\./g)).toEqual([
		"Tablet will stop receiving this Project.",
	]);
	expect(fetch).not.toHaveBeenCalled();
});
