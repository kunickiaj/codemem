/* Says which Projects' new memories stay on this device although they look shared. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { readCoordinatorSyncConfig } from "./coordinator-sync-config.js";
import { refreshProjectSpaceCache } from "./project-space-cache.js";
import {
	listProjectsKeptLocal,
	type ProjectKeptLocal,
	RECENT_LOCAL_SESSIONS_SQL,
	SESSION_SPACE_SQL,
} from "./projects-kept-local.js";
import { refreshTestScopeRows } from "./scope-membership-cache-test-fixtures.js";
import { refuseDevice } from "./space-denial-test-fixtures.js";
import { MemoryStore } from "./store.js";

const COORDINATOR = "https://coordinator.example.test";
const GROUP = "group-a";
const SPACE = "space-workshop";
const REMOTE = "example.test/team/garden";
const STAMP = "2026-12-19T00:00:00.000Z";

let dir: string;
let store: MemoryStore;

function useConfig(config: Record<string, unknown>): void {
	const path = join(dir, "config.json");
	writeFileSync(path, JSON.stringify(config));
	vi.stubEnv("CODEMEM_CONFIG", path);
}

const useCoordinator = () =>
	useConfig({ sync_coordinator_url: COORDINATOR, sync_coordinator_group: GROUP });

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-kept-local-"));
	const path = join(dir, "mem.sqlite");
	const first = new MemoryStore(path);
	const { deviceId } = first;
	first.close();
	store = new MemoryStore(path, {
		runtimeSigningKey: { deviceId, publicKey: CANONICAL_PUBLIC_KEY },
	});
	useCoordinator();
	store.db
		.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, coordinator_id,
			group_id, membership_epoch, status, created_at, updated_at)
			VALUES (?, 'Workshop', 'team', 'coordinator', ?, ?, 1, 'active', ?, ?)`)
		.run(SPACE, COORDINATOR, GROUP, STAMP, STAMP);
	store.db
		.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch,
			updated_at) VALUES (?, ?, 'member', 'active', 1, ?)`)
		.run(SPACE, store.deviceId, STAMP);
	await refreshTestScopeRows(store.db, {}, { keysDir: join(dir, "keys") });
	await record({});
});

afterEach(() => {
	vi.unstubAllEnvs();
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

/** The coordinator's records of the group, each in the test Space, less those it has removed. */
async function record(records: Record<string, string[]>, removed: string[] = []): Promise<void> {
	await refreshProjectSpaceCache(
		store.db,
		{ coordinatorId: COORDINATOR, groupId: GROUP },
		async ({ nonce }) => ({
			version: 1,
			scope_ids: [SPACE],
			records: Object.entries(records).map(([project_name, approved_remotes], index) => ({
				project_name,
				scope_id: SPACE,
				approved_remotes,
				revision: index + 1,
			})),
			changes: removed.map((project_name, index) => ({
				project_name,
				revision: 10 + index,
				left_scope_id: SPACE,
				entered_scope_id: null,
			})),
			complete: true,
			request_nonce: nonce,
		}),
	);
}

function map(project: string, scopeId: string): void {
	store.db
		.prepare(`INSERT INTO project_scope_mappings(workspace_identity, project_pattern, scope_id,
			priority, source, created_at, updated_at) VALUES (?, ?, ?, 0, 'user', ?, ?)`)
		.run(`/work/${project}`, project, scopeId, STAMP, STAMP);
}

/** Captures a memory the way a hook does, so filing decides its Space. */
function capture(
	project: string,
	options: { remote?: string; visibility?: "private" | "shared"; createdAt?: string } = {},
): number {
	const sessionId = store.startSession({
		project,
		cwd: `/work/${project}`,
		gitRemote: options.remote ?? null,
	});
	const title = `memory ${Math.random()}`;
	return store.remember(
		sessionId,
		"discovery",
		title,
		title,
		0.5,
		[],
		{ visibility: options.visibility ?? "shared" },
		options.createdAt ? { createdAt: options.createdAt } : {},
	);
}

/** An earlier memory of the Project that this device shared in the Space. */
function shareEarlier(project: string): void {
	const id = capture(project);
	store.db.prepare("UPDATE memory_items SET scope_id = ? WHERE id = ?").run(SPACE, id);
}

const report = (): ProjectKeptLocal[] => listProjectsKeptLocal(store, readCoordinatorSyncConfig());
const names = () => report().map((item) => item.project_name);

describe("listing the Projects whose new memories stay on this device", () => {
	it("names a mapped Project without a record, with its count and newest time", () => {
		map("garden", SPACE);
		capture("garden", { createdAt: new Date(Date.now() - 3_600_000).toISOString() });
		const newest = capture("garden");
		const stored = store.db
			.prepare("SELECT scope_id, created_at FROM memory_items WHERE id = ?")
			.get(newest) as { scope_id: string; created_at: string };

		expect(stored.scope_id).toBe("local-default");
		expect(report()).toEqual([
			{
				project_name: "garden",
				memories: 2,
				newest_at: stored.created_at,
				reason: "no_record",
				name_source: "folder",
				space_id: SPACE,
				space_label: "Workshop",
				remote: null,
				command: `codemem coordinator project set garden ${SPACE} --group ${GROUP}`,
			},
		]);
	});

	it("names an unmapped Project whose earlier memories are in a Space", () => {
		shareEarlier("garden");
		capture("garden");

		expect(report()).toEqual([
			expect.objectContaining({ project_name: "garden", memories: 1, space_id: SPACE }),
		]);
	});

	it("leaves out a Project that was never shared", () => {
		capture("notes");

		expect(names()).toEqual([]);
	});

	it("shows nothing on a device without a coordinator", () => {
		map("garden", SPACE);
		capture("garden");
		useConfig({});

		expect(names()).toEqual([]);
	});

	it("ends once a record files the Project", async () => {
		map("garden", SPACE);
		capture("garden", { remote: `https://${REMOTE}.git` });
		expect(names()).toEqual(["garden"]);

		await record({ garden: [REMOTE] });

		expect(names()).toEqual([]);
	});
});

describe("the reason and the command for a Project kept on this device", () => {
	it("says which remote the record does not approve, without a command that replaces it", async () => {
		map("garden", SPACE);
		await record({ garden: ["example.test/team/other"] });
		capture("garden", { remote: `git@example.test:team/garden.git` });

		expect(report()).toEqual([
			expect.objectContaining({
				reason: "remote_not_approved",
				name_source: "remote",
				remote: REMOTE,
				space_id: SPACE,
				command: null,
			}),
		]);
	});

	it("says when the Project's name comes from a folder", async () => {
		map("garden", SPACE);
		await record({ garden: [REMOTE] });
		capture("garden");

		expect(report()).toEqual([
			expect.objectContaining({ reason: "folder_name", remote: null, command: null }),
		]);
	});

	it("offers to approve the remote along with a first record", () => {
		map("garden", SPACE);
		capture("garden", { remote: `https://${REMOTE}.git` });

		expect(report()).toEqual([
			expect.objectContaining({
				reason: "no_record",
				command: `codemem coordinator project set garden ${SPACE} --remote ${REMOTE} --group ${GROUP}`,
			}),
		]);
	});

	it("leaves out a Project mapped to this device only, even with earlier shared memories", () => {
		shareEarlier("garden");
		map("garden", "local-default");
		capture("garden");

		expect(names()).toEqual([]);
	});

	it("offers no command when it can't name the one group", () => {
		useConfig({
			sync_coordinator_url: COORDINATOR,
			sync_coordinator_groups: [GROUP, "group-b"],
		});
		map("garden", SPACE);
		capture("garden");

		expect(report()).toEqual([expect.objectContaining({ reason: "no_record", command: null })]);
	});

	it.each(["gar\\den", "gar\u202eden", "--force"])(
		"offers no command for a name a shell or the CLI would read differently: %j",
		(project) => {
			map(project, SPACE);
			capture(project);

			expect(report()).toEqual([expect.objectContaining({ project_name: project, command: null })]);
		},
	);
});

describe("what the report reads", () => {
	it("leaves out a Project whose record was removed, even with an old mapping", async () => {
		map("garden", SPACE);
		await record({ garden: [] });
		await record({}, ["garden"]);
		capture("garden");

		expect(names()).toEqual([]);
	});

	it("takes no evidence from an earlier memory this device may no longer read", () => {
		shareEarlier("garden");
		capture("garden");
		expect(names()).toEqual(["garden"]);

		refuseDevice(store, { coordinatorId: COORDINATOR, groupId: GROUP });

		expect(names()).toEqual([]);
	});

	it("reads the sessions once for all Projects without a mapping", () => {
		for (const project of ["garden", "notes", "orchard"]) capture(project);
		const prepare = vi.spyOn(store.db, "prepare");

		expect(names()).toEqual([]);
		const sessionScans = prepare.mock.calls.filter(([sql]) =>
			String(sql).includes("FROM sessions WHERE project IN"),
		);
		expect(sessionScans).toHaveLength(1);
	});

	it("counts neither private memories nor ones older than the window", () => {
		map("garden", SPACE);
		capture("garden", { visibility: "private" });
		capture("garden", { createdAt: new Date(Date.now() - 31 * 86_400_000).toISOString() });

		expect(names()).toEqual([]);
	});

	it("changes nothing in the store", () => {
		map("garden", SPACE);
		capture("garden");
		const changes = () => store.db.prepare("SELECT total_changes()").pluck().get();
		const before = changes();

		expect(names()).toEqual(["garden"]);
		expect(changes()).toBe(before);
	});

	const plan = (sql: string, ...params: unknown[]) =>
		(store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>).map(
			({ detail }) => detail,
		);

	it("reads only the window's Local only memories, by index", () => {
		expect(plan(RECENT_LOCAL_SESSIONS_SQL("1", "1"), STAMP, store.deviceId)).toContainEqual(
			expect.stringContaining(
				"SEARCH m USING INDEX idx_memory_items_scope_visibility_created (scope_id=? AND visibility=? AND created_at>?)",
			),
		);
	});

	it("looks for an earlier shared memory through one session's index", () => {
		expect(plan(SESSION_SPACE_SQL("1", "1"), 1, store.deviceId)).toContainEqual(
			"SEARCH m USING INDEX idx_memory_items_session (session_id=?)",
		);
	});
});
