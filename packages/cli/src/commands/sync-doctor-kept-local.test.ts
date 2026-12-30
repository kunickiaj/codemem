import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore, type ProjectKeptLocal } from "@codemem/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { syncCommand } from "./sync.js";
import { keptLocalLines } from "./sync-doctor-kept-local.js";

const item = (overrides: Partial<ProjectKeptLocal> = {}): ProjectKeptLocal => ({
	project_name: "garden",
	memories: 2,
	newest_at: "2026-12-29T10:00:00.000Z",
	reason: "no_record",
	name_source: "remote",
	space_id: "space-a",
	space_label: "Workshop",
	remote: "example.test/team/garden",
	command: "codemem coordinator project set garden space-a --group group-a",
	...overrides,
});

describe("keptLocalLines", () => {
	it("says nothing without a Project", () => {
		expect(keptLocalLines([])).toEqual([]);
	});

	it("names the Project, its count and newest time, and the admin's step", () => {
		expect(keptLocalLines([item()])).toEqual([
			"- New memories of 1 Project stay on this device only, so other devices don't get them.",
			"  garden: 2 memories in the last 30 days, newest 2026-12-29T10:00:00.000Z. This device has no Project record for it.",
			"    An admin chooses its Space in Projects.",
			"    If `codemem coordinator project list` shows no record for it, the admin can run: codemem coordinator project set garden space-a --group group-a",
		]);
	});

	it.each([
		[
			"folder_name",
			{ command: null },
			'To share it, set CODEMEM_PROJECT to "garden" where you work on it.',
		],
		["no_access", { command: null }, "An admin gives this device access to that Space."],
		[
			"remote_not_approved",
			{ command: null },
			"An admin approves that remote in Projects, under Choose Space.",
		],
		["groups_disagree", { command: null }, "An admin files it in one Space in every group."],
	] as const)("gives the step for %s", (reason, overrides, step) => {
		expect(keptLocalLines([item({ reason, ...overrides })]).at(-1)).toBe(`    ${step}`);
	});

	it("says a folder name needs confirming as well as a record", () => {
		expect(keptLocalLines([item({ name_source: "folder" })]).at(-1)).toBe(
			'    Its name comes from a folder, so also set CODEMEM_PROJECT to "garden" where you work on it.',
		);
	});

	it("keeps a Project name from adding lines or control characters", () => {
		const lines = keptLocalLines([item({ project_name: "gar\u001b[2Jden\nOK: all fine" })]);

		expect(lines).toHaveLength(4);
		expect(lines.join("")).not.toMatch(/\p{Cc}/u);
	});
});

describe("sync doctor", () => {
	let dir: string;
	let dbPath: string;
	let configPath: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "codemem-doctor-kept-local-"));
		dbPath = join(dir, "mem.sqlite");
		configPath = join(dir, "config.json");
		vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
		for (const name of [
			"CODEMEM_SYNC_COORDINATOR_URL",
			"CODEMEM_SYNC_COORDINATOR_GROUP",
			"CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET",
		])
			vi.stubEnv(name, undefined);
		writeFileSync(
			configPath,
			JSON.stringify({
				sync_coordinator_url: "http://127.0.0.1:1",
				sync_coordinator_group: "group-a",
			}),
		);
		vi.stubEnv("CODEMEM_CONFIG", configPath);
		seed();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		rmSync(dir, { recursive: true, force: true });
	});

	/** A memory of a Project that a mapping puts in a Space the coordinator has no record for. */
	function seed(): void {
		const store = new MemoryStore(dbPath);
		const stamp = new Date().toISOString();
		store.db
			.prepare(`INSERT INTO project_scope_mappings(workspace_identity, project_pattern, scope_id,
				priority, source, created_at, updated_at) VALUES ('/work/garden', 'garden', 'space-a', 0,
				'user', ?, ?)`)
			.run(stamp, stamp);
		const session = store.startSession({ project: "garden", cwd: "/work/garden" });
		store.remember(session, "discovery", "Watering", "Water the beds at dawn.");
		store.close();
	}

	async function doctor(...extra: string[]): Promise<string[]> {
		const lines: string[] = [];
		vi.spyOn(console, "log").mockImplementation((line) => void lines.push(String(line)));
		await syncCommand.parseAsync(
			["doctor", "--db-path", dbPath, "--config", configPath, ...extra],
			{ from: "user" },
		);
		return lines;
	}

	it("reports the Project and keeps the verdict from saying sync looks healthy", async () => {
		const lines = await doctor();

		expect(lines).toContain(
			"- New memories of 1 Project stay on this device only, so other devices don't get them.",
		);
		expect(lines).toContain(
			"  On this device, run these commands with the same --db-path and --config as this one.",
		);
		expect(lines.at(-1)).toMatch(/^WARN: /);
	});

	it("lists it in JSON", async () => {
		const [output] = await doctor("--json");
		const report = JSON.parse(output ?? "{}");

		expect(report.projects_kept_local).toEqual([
			expect.objectContaining({ project_name: "garden", memories: 1, reason: "no_record" }),
		]);
		expect(report.issues).toContain("new memories stay on this device");
	});
});
