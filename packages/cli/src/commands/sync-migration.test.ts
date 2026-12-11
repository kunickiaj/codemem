import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	connect,
	connectReadOnly,
	listProjectMoveIssues,
	readCoordinatorSyncConfig,
	runProjectMoves,
} from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildSyncMigrationCommand } from "./sync-migration.js";

vi.mock("../../../core/src/coordinator-project-moves.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../../core/src/coordinator-project-moves.js")>()),
	PROJECT_MOVE_REQUESTS_RELEASED: true,
}));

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

it.each([
	["http", "on", true],
	["https", "on", false],
	["http", "off", false],
	["http", "report", false],
] as const)(
	"reports the Project discovery limit for %s with migration %s",
	async (scheme, mode, warn) => {
		connect(dbPath).close();
		vi.stubEnv("CODEMEM_SYNC_BOUNDARY_MIGRATION", undefined);
		// A device uses a plain-http coordinator on another host only with this switch.
		vi.stubEnv("CODEMEM_ALLOW_INSECURE_COORDINATOR_HTTP", "1");
		writeFileSync(
			configPath,
			JSON.stringify({
				sync_boundary_migration: mode,
				sync_coordinator_url: `${scheme}://coord.example`,
				sync_coordinator_group: "test",
			}),
		);
		const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
		await buildSyncMigrationCommand().parseAsync(
			["status", "--db-path", dbPath, "--config", configPath],
			{ from: "user" },
		);
		const text = output.mock.calls.map(([chunk]) => String(chunk)).join("");
		expect(
			text.includes("Use an HTTPS coordinator address so devices can list their Projects."),
		).toBe(warn);
		expect(
			text.includes(
				"With HTTP, Projects the admin device can find only through those lists stay in their older sharing setups.",
			),
		).toBe(warn);
		output.mockClear();
		await status();
		expect(JSON.parse(String(output.mock.calls.at(-1)?.[0])).project_discovery_requires_https).toBe(
			warn ? true : undefined,
		);
		expect(fetch).not.toHaveBeenCalled();
	},
);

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

it.each(["raw", "encoded"] as const)(
	"redacts a %s Git path secret in status text and JSON",
	async (form) => {
		const secret = "Q7zTy19xW4vKpR82nL6sBcE3";
		const segment = form === "raw" ? secret : `%51${secret.slice(1)}`;
		const remote = `https://fixture-user:fixture-password@git.example/org/${segment}.git`;
		writeFileSync(
			configPath,
			JSON.stringify({
				sync_coordinator_url: "https://coord.example",
				sync_coordinator_group: "test",
			}),
		);
		const db = connect(dbPath);
		try {
			db.exec(`INSERT INTO replication_scopes(scope_id,label,kind,authority_type,coordinator_id,group_id,created_at,updated_at)
			VALUES ('older','Older setup','team','coordinator','https://coord.example','test','now','now')`);
			db.prepare(`INSERT INTO project_scope_mappings(workspace_identity,project_pattern,scope_id,created_at,updated_at)
			VALUES (?,?,'older','now','now')`).run(remote, remote);
		} finally {
			db.close();
		}
		const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
		await buildSyncMigrationCommand().parseAsync(
			["status", "--db-path", dbPath, "--config", configPath],
			{ from: "user" },
		);
		const text = output.mock.calls.map(([chunk]) => String(chunk)).join("");
		output.mockClear();
		await status();
		const json = String(output.mock.calls.at(-1)?.[0]);
		for (const value of [text, json]) {
			expect(value).toContain("https://git.example/org/[redacted]");
			expect(value).not.toContain(secret);
			expect(value).not.toContain(segment);
			expect(value).not.toContain("fixture-password");
		}
		expect(text).toContain(
			"Stays in its older sharing setup because its Git address looks like it contains a secret. Codemem didn't send it.",
		);
		expect(JSON.parse(json).project_moves[0].issue.reason).toBe("remote_looks_secret");
	},
);

it("explains why aliased or unsupported Git remotes stay in their older setup", async () => {
	writeFileSync(
		configPath,
		JSON.stringify({
			sync_coordinator_url: "https://coord.example",
			sync_coordinator_group: "test",
		}),
	);
	const db = connect(dbPath);
	try {
		db.exec(`INSERT INTO replication_scopes(scope_id,label,kind,authority_type,coordinator_id,group_id,created_at,updated_at)
			VALUES ('old','Older setup','team','coordinator','https://coord.example','test','now','now')`);
		const map =
			db.prepare(`INSERT INTO project_scope_mappings(workspace_identity,project_pattern,scope_id,created_at,updated_at)
			VALUES (?,?,'old','now','now')`);
		const record = db.prepare("INSERT INTO sessions(started_at,git_remote) VALUES ('now',?)");
		for (const remote of [
			"https://git.example/org/repo.git",
			"git@git.example:org/repo.git",
			"file:///work/local.git",
		]) {
			map.run(remote, remote);
			record.run(remote);
		}
	} finally {
		db.close();
	}
	const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
	await buildSyncMigrationCommand().parseAsync(
		["status", "--db-path", dbPath, "--config", configPath],
		{ from: "user" },
	);
	const text = output.mock.calls.map(([chunk]) => String(chunk)).join("");
	expect(text).toContain(
		"git@git.example:org/repo.git: Stays in its older sharing setup because these devices identify the same repository in different ways.",
	);
	expect(text).toContain(
		"file:///work/local.git: Add a Git remote in a supported form to move this Project.",
	);
	expect(text).not.toContain("Needs attention");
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
	const text = output.mock.calls.map(([chunk]) => String(chunk)).join("");
	expect(text).toContain(`${backup} (7 bytes)`);
	expect(text).toContain("Project migration is off on this device. No move request was sent.");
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

it("explains why an incomplete coordinator refresh holds older copies at startup", async () => {
	vi.stubEnv("CODEMEM_SYNC_BOUNDARY_MIGRATION", "on");
	const db = connect(dbPath);
	db.exec(`INSERT INTO scope_membership_cache_state(coordinator_id,group_id,last_refresh_at,last_error,updated_at)
		VALUES ('https://coord.example','test','now','coordinator offline','now')`);
	db.close();
	const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
	await buildSyncMigrationCommand().parseAsync(
		["status", "--db-path", dbPath, "--config", configPath],
		{ from: "user" },
	);
	expect(output.mock.calls.map(([chunk]) => String(chunk)).join("")).toContain(
		"If the check fails, syncing starts anyway.",
	);
});

it("prints one line each for the devices that would start and stop receiving a Project", async () => {
	const db = connect(dbPath);
	db.exec(`INSERT INTO replication_scopes(scope_id,label,kind,authority_type,coordinator_id,group_id,created_at,updated_at)
		VALUES ('old','Older setup','team','coordinator','https://coordinator.example','test','now','now');
		INSERT INTO project_scope_mappings(workspace_identity,project_pattern,scope_id,created_at,updated_at)
		VALUES ('git@git.example:org/journal.git','git@git.example:org/journal.git','old','now','now');
		INSERT INTO sessions(id,started_at,git_remote) VALUES (9000,'now','git@git.example:org/journal.git');
		INSERT INTO scope_memberships(scope_id,device_id,updated_at) VALUES ('old','desktop','now'), ('old','tablet','now');
		INSERT INTO actors(actor_id,display_name,status,created_at,updated_at)
		VALUES ('pat','Pat','active','now','now'), ('lee','Lee','deactivated','now','now'),
		       ('remote-person','Rae','active','now','now');
		INSERT INTO policy_teams(team_id,display_name,status,provenance,revision,migration_state,idempotency_key,created_at,updated_at)
		VALUES ('team','Example Team','active','test','1','native','team','now','now');
		INSERT INTO policy_team_coordinator_links(team_id,coordinator_id,group_id,source,recorded_at)
		VALUES ('team','https://coordinator.example','test','team_create','now');
		INSERT INTO policy_team_memberships(team_id,identity_id,role,status,provenance,revision,migration_state,idempotency_key,created_at,updated_at)
		VALUES ('team','pat','member','active','test','1','native','pat-member','now','now'),
		       ('team','remote-person','member','active','test','1','native','remote-member','now','now');
		INSERT INTO sessions(id,started_at,project,tool_version) VALUES (1,'now','moves-two.git','sync_replication');
		INSERT INTO memory_items(session_id,kind,title,body_text,created_at,updated_at,scope_id)
		VALUES (1,'note','one','body','now','now','old'),
		       (1,'note','two','body','now','now','old');
		INSERT INTO project_boundary_migrations(boundary_scope_id,source_scope_id,state,generation,created_at,updated_at)
		VALUES ('managed-project:done','old','committed',1,'now','now');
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
	expect(text).toContain("git@git.example:org/journal.git: Pat");
	expect(text).toContain(
		"Example Team is not a recipient because some Team members do not receive this Project.",
	);
	expect(text).toContain(
		"Older setup: 2 memories from other devices can’t be matched to a Project yet.",
	);
	expect(text).not.toContain("moves-two.git");
	expect(text).toContain("Older setup: 2 memories still in this older sharing setup.");
	expect(text).not.toContain("old: 2");
	expect(text.match(/\w+ will start receiving this Project\./g)).toEqual([
		"Laptop will start receiving this Project.",
	]);
	expect(text.match(/\w+ will stop receiving this Project\./g)).toEqual([
		"Tablet will stop receiving this Project.",
	]);
	expect(fetch).not.toHaveBeenCalled();
});

it("reports the latest waiting device after reopening the store and drops it after the move", async () => {
	vi.stubEnv("CODEMEM_SYNC_BOUNDARY_MIGRATION", "on");
	const raw = {
		sync_coordinator_url: "https://coordinator.example",
		sync_coordinator_group: "test",
		sync_coordinator_admin_secret: "test-admin",
	};
	writeFileSync(configPath, JSON.stringify(raw));
	const db = connect(dbPath);
	try {
		db.exec(`INSERT INTO replication_scopes(scope_id,label,kind,authority_type,coordinator_id,group_id,created_at,updated_at)
			VALUES ('old','Older setup','team','coordinator','https://coordinator.example','test','now','now');
			INSERT INTO project_scope_mappings(workspace_identity,project_pattern,scope_id,created_at,updated_at)
			VALUES ('https://git.example/org/journal.git','https://git.example/org/journal.git','old','now','now');
			INSERT INTO sessions(started_at,git_remote) VALUES ('now','https://git.example/org/journal.git');
			INSERT INTO actors(actor_id,display_name,status,created_at,updated_at) VALUES ('pat','Pat','active','now','now');
			INSERT INTO identity_devices(device_id,identity_id,display_name,status,provenance,revision,migration_state,idempotency_key,created_at,updated_at)
			VALUES ('desktop','pat','Desktop','active','test','1','native','desktop','now','now'),
			       ('laptop','pat','Office Laptop','active','test','1','native','laptop','now','now');`);
		const config = readCoordinatorSyncConfig(raw);
		const access = {
			authorized: ["desktop", "laptop"],
			enrollments: new Map(
				["desktop", "laptop"].map((id) => [id, { enabled: true, identityId: "pat" }]),
			),
		};
		const pass = (move: NonNullable<Parameters<typeof runProjectMoves>[3]>["move"]) =>
			runProjectMoves(db, config, "desktop", {
				readAccess: async () => access,
				readMoveLog: async () => ({ moves: [] }),
				readTeamRemovals: async () => [],
				move,
			});
		await pass(async () => ({ kind: "devices_not_updated", deviceIds: ["desktop"] }));
		await pass(async () => ({ kind: "device_keys_missing", deviceIds: ["laptop"] }));

		const reopened = connectReadOnly(dbPath);
		try {
			expect(listProjectMoveIssues(reopened)).toMatchObject([
				{ reason: "device_keys_missing", devices: [{ deviceId: "laptop", name: "Office Laptop" }] },
			]);
		} finally {
			reopened.close();
		}
		const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
		const textReport = async () => {
			output.mockClear();
			await buildSyncMigrationCommand().parseAsync(
				["status", "--db-path", dbPath, "--config", configPath],
				{ from: "user" },
			);
			return output.mock.calls.map(([chunk]) => String(chunk)).join("");
		};
		expect(await textReport()).toContain(
			"Waiting for Office Laptop to finish setup. This clears when the device next syncs.",
		);
		await pass(async () => ({
			kind: "moved",
			deviceIds: access.authorized,
			excludedDeviceIds: [],
			createdAt: "2026-11-28T00:00:00Z",
		}));
		expect(await textReport()).not.toContain("Office Laptop");
		expect(db.prepare("SELECT COUNT(*) FROM project_move_waits").pluck().get()).toBe(0);
		expect(fetch).not.toHaveBeenCalled();
	} finally {
		db.close();
	}
});
