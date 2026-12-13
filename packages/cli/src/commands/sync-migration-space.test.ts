import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as p from "@clack/prompts";
import * as core from "@codemem/core";
import { ensureDeviceIdentity, loadPublicKey, MemoryStore } from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { refreshTestScopeRows } from "../../../core/src/scope-membership-cache-test-fixtures.js";
import { buildSyncMigrationCommand } from "./sync-migration.js";

const coordinatorUrl = "https://coordinator.example.test";
const groupId = "fixture-group";
let directory: string;
let dbPath: string;
let configPath: string;
let exitCode: typeof process.exitCode;
let deviceId: string;

beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "space-migration-cli-"));
	dbPath = join(directory, "store.sqlite");
	configPath = join(directory, "config.json");
	exitCode = process.exitCode;
	vi.stubEnv("CODEMEM_CONFIG", configPath);
	vi.stubEnv("CODEMEM_KEYS_DIR", join(directory, "keys"));
	for (const key of ["URL", "GROUP", "GROUPS"])
		vi.stubEnv(`CODEMEM_SYNC_COORDINATOR_${key}`, undefined);
	vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("no network expected"));
	writeConfig({ sync_space_migration: "on" });
	const store = new MemoryStore(dbPath, { keysDir: join(directory, "keys") });
	[deviceId] = ensureDeviceIdentity(store.db, { keysDir: join(directory, "keys") });
	for (const [scopeId, label] of [
		["space-home", "Home"],
		["space-personal", "Side Projects"],
	]) {
		store.db
			.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, coordinator_id,
				group_id, membership_epoch, status, created_at, updated_at)
				VALUES (?, ?, 'team', 'coordinator', ?, ?, 1, 'active', 'seed', 'seed')`)
			.run(scopeId, label, coordinatorUrl, groupId);
		for (const member of [deviceId, "work"])
			store.db
				.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch, updated_at)
					VALUES (?, ?, 'member', 'active', 1, 'seed')`)
				.run(scopeId, member);
	}
	store.db
		.prepare(
			"INSERT INTO sync_peers(peer_device_id, name, projects_include_json, created_at) VALUES ('work', 'work', ?, 'seed')",
		)
		.run(JSON.stringify(["codemem"]));
	const publicKey = loadPublicKey(join(directory, "keys"));
	if (!publicKey) throw new Error("fixture public key missing");
	await refreshTestScopeRows(
		store.db,
		{ [deviceId]: publicKey },
		{ keysDir: join(directory, "keys") },
	);
	store.close();
});

afterEach(() => {
	process.exitCode = exitCode;
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

function writeConfig(extra: Record<string, unknown>) {
	writeFileSync(
		configPath,
		JSON.stringify({
			sync_coordinator_url: coordinatorUrl,
			sync_coordinator_groups: [groupId],
			...extra,
		}),
	);
}

function run(...args: string[]) {
	const lines: string[] = [];
	vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
		lines.push(String(chunk));
		return true;
	});
	// Errors use the shared JSON error helper, which writes through console.log.
	vi.spyOn(console, "log").mockImplementation((line) => {
		lines.push(String(line));
	});
	return buildSyncMigrationCommand()
		.parseAsync([...args, "--json", "--db-path", dbPath, "--config", configPath], {
			from: "user",
		})
		.then(() => JSON.parse(lines.at(-1) ?? "null"));
}

/** Runs a command without --json and returns what it told the person. */
async function runText(...args: string[]) {
	const info = vi.spyOn(p.log, "info").mockImplementation(() => {});
	await buildSyncMigrationCommand().parseAsync(
		[...args, "--db-path", dbPath, "--config", configPath],
		{ from: "user" },
	);
	return info.mock.calls.map(([line]) => line);
}

function remember(scopeId: string, project: string) {
	const store = new MemoryStore(dbPath, { keysDir: join(directory, "keys") });
	try {
		const sessionId = store.startSession({
			cwd: "/",
			project,
			user: "fixture",
			toolVersion: "test",
		});
		const id = store.remember(sessionId, "discovery", "fixture", "body", 0.5, undefined, {
			visibility: "shared",
		});
		store.db.prepare("UPDATE memory_items SET scope_id = ? WHERE id = ?").run(scopeId, id);
		return id;
	} finally {
		store.close();
	}
}

it("refuses every Space command until this device opts in", async () => {
	writeConfig({});
	expect(await run("plan", "Home")).toMatchObject({ error: "space_migration_off" });
	expect(process.exitCode).toBe(1);
});

it("plans a Space by label, keeping out a device this one never sends the Project to", async () => {
	remember("space-home", "garden");
	remember("space-home", "codemem");
	expect(await run("plan", "home")).toEqual({
		space: "space-home",
		members: [deviceId, "work"].toSorted(),
		projects: [
			{ projectName: "codemem", rows: 1, leftOut: [] },
			{ projectName: "garden", rows: 1, leftOut: ["work"] },
		],
	});
});

it("names an unknown Space without touching the store", async () => {
	expect(await run("plan", "Nowhere")).toMatchObject({ error: "space_not_found" });
});

it("refiles this device's memories of one Project into another Space", async () => {
	const misfiled = remember("space-home", "garden");
	const elsewhere = remember("space-home", "chores");
	expect(await run("refile", "garden", "--from", "Home", "--to", "Side Projects")).toEqual({
		project: "garden",
		from: "space-home",
		to: "space-personal",
		refiled: 1,
		skipped: [],
	});
	const store = new MemoryStore(dbPath, { keysDir: join(directory, "keys") });
	try {
		const scope = store.db.prepare("SELECT scope_id FROM memory_items WHERE id = ?").pluck();
		expect(scope.get(misfiled)).toBe("space-personal");
		expect(scope.get(elsewhere)).toBe("space-home");
	} finally {
		store.close();
	}
});

it("leaves a copy written by another device of the same person for that device to refile", async () => {
	const mine = remember("space-home", "garden");
	const theirs = remember("space-home", "garden");
	const store = new MemoryStore(dbPath, { keysDir: join(directory, "keys") });
	try {
		store.db.prepare("UPDATE memory_items SET origin_device_id = 'work' WHERE id = ?").run(theirs);
	} finally {
		store.close();
	}
	expect(await run("refile", "garden", "--from", "Home", "--to", "Side Projects")).toMatchObject({
		refiled: 1,
		skipped: [theirs],
	});
	const after = new MemoryStore(dbPath, { keysDir: join(directory, "keys") });
	try {
		const scope = after.db.prepare("SELECT scope_id FROM memory_items WHERE id = ?").pluck();
		expect([scope.get(mine), scope.get(theirs)]).toEqual(["space-personal", "space-home"]);
	} finally {
		after.close();
	}
});

it("claims this device as the origin of an older unattributed memory it refiles", async () => {
	const older = remember("space-home", "garden");
	const store = new MemoryStore(dbPath, { keysDir: join(directory, "keys") });
	try {
		store.db.prepare("UPDATE memory_items SET origin_device_id = 'local' WHERE id = ?").run(older);
	} finally {
		store.close();
	}
	expect(await run("refile", "garden", "--from", "Home", "--to", "Side Projects")).toMatchObject({
		refiled: 1,
	});
	const after = new MemoryStore(dbPath, { keysDir: join(directory, "keys") });
	try {
		expect(
			after.db
				.prepare("SELECT scope_id, origin_device_id FROM memory_items WHERE id = ?")
				.get(older),
		).toEqual({ scope_id: "space-personal", origin_device_id: deviceId });
		const payload = after.db
			.prepare(
				"SELECT payload_json FROM replication_ops WHERE scope_id = 'space-personal' ORDER BY created_at DESC LIMIT 1",
			)
			.pluck()
			.get() as string;
		expect(JSON.parse(payload)).toMatchObject({ origin_device_id: deviceId });
	} finally {
		after.close();
	}
});

it("stops at a refused Project and reports it instead of starting the next", async () => {
	remember("space-home", "garden");
	remember("space-home", "chores");
	const move = vi
		.spyOn(core, "moveSpaceProject")
		.mockResolvedValue({ kind: "refused", reason: "attempt_expired" });

	expect(await run("move", "Home")).toEqual({
		space: "space-home",
		results: [{ project: "chores", outcome: { kind: "refused", reason: "attempt_expired" } }],
	});
	expect(move).toHaveBeenCalledOnce();
	expect(process.exitCode).toBe(1);
});

it("tells the person to try again later when the coordinator rate-limits the move", async () => {
	remember("space-home", "garden");
	vi.spyOn(core, "moveSpaceProject").mockResolvedValue({
		kind: "waiting_for_devices",
		reason: "rate_limited",
	});
	expect(await runText("move", "Home")).toEqual([
		"garden: not moved. The coordinator is limiting requests from this device. Run this again in a few minutes, or cancel with: codemem sync migration cancel.",
	]);
	expect(process.exitCode).toBe(1);
});

it("keeps --project and --unassigned apart", async () => {
	expect(await run("cancel", "Home", "--project", "garden", "--unassigned")).toMatchObject({
		error: "project_conflict",
	});
});

it("refuses an empty --project instead of acting on every Project", async () => {
	expect(await run("cancel", "Home", "--project", "  ")).toMatchObject({ error: "project_empty" });
	expect(await run("cancel", "Home", "--project", "", "--unassigned")).toMatchObject({
		error: "project_conflict",
	});
});
