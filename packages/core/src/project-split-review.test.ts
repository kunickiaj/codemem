/* ADR 0009 Decision 8: each existing split becomes one review item until its record folds it. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toJson } from "./db.js";
import { REPOSITORY_IDENTITY_METADATA_KEY } from "./project.js";
import { applyProjectSpaceRefiles } from "./project-space-refile.js";
import {
	confirmTestProjectSpaces,
	installTestCommittedSpaceMove,
} from "./project-space-test-fixtures.js";
import { listProjectSplitReviewItems } from "./project-split-review.js";
import {
	recordTestLocalIdentity,
	refreshTestScopeRows,
} from "./scope-membership-cache-test-fixtures.js";
import { createReviewScopeResolver, resolveSessionScope } from "./scope-stamping.js";
import { initTestSchema } from "./test-utils.js";

const COORDINATOR = "https://coordinator.example.test";
const GROUP = "group-1";
const LOCAL = "dev-local";
const SPACE_A = "space-a";
const SPACE_B = "space-b";
const STAMP = "2026-12-19T00:00:00.000Z";
const APPROVED = "example.test/team/garden";

let dir: string;
let db: InstanceType<typeof Database>;

function useConfig(config: Record<string, unknown>): void {
	const path = join(dir, "config.json");
	writeFileSync(path, JSON.stringify(config));
	vi.stubEnv("CODEMEM_CONFIG", path);
}

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-project-split-review-"));
	db = new Database(":memory:");
	initTestSchema(db);
	recordTestLocalIdentity(db, LOCAL);
	for (const scopeId of [SPACE_A, SPACE_B]) {
		db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, coordinator_id,
			group_id, membership_epoch, status, created_at, updated_at)
			VALUES (?, ?, 'team', 'coordinator', 'coordinator-1', ?, 1, 'active', ?, ?)`).run(
			scopeId,
			`Label ${scopeId}`,
			GROUP,
			STAMP,
			STAMP,
		);
		db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch,
			updated_at) VALUES (?, ?, 'member', 'active', 1, ?)`).run(scopeId, LOCAL, STAMP);
	}
	await refreshTestScopeRows(db, {}, { keysDir: join(dir, "keys") });
	useConfig({ sync_coordinator_url: COORDINATOR, sync_coordinator_group: GROUP });
	await confirmTestProjectSpaces(db, { coordinatorUrl: COORDINATOR, groupId: GROUP });
});

afterEach(() => {
	vi.unstubAllEnvs();
	db.close();
	rmSync(dir, { recursive: true, force: true });
});

/** Memories of `project` this device wrote before names were recorded. */
function memories(
	count: number,
	opts: { scope: string; project?: string; identity?: string; cwd?: string },
): void {
	const metadata = opts.identity
		? toJson({ [REPOSITORY_IDENTITY_METADATA_KEY]: opts.identity })
		: null;
	const sessionId = Number(
		db
			.prepare(`INSERT INTO sessions(started_at, cwd, project, user, tool_version, metadata_json)
				VALUES (?, ?, ?, 'user', 'test', ?)`)
			.run(STAMP, opts.cwd ?? "/work/garden", opts.project ?? "garden", metadata).lastInsertRowid,
	);
	for (let i = 0; i < count; i++)
		db.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
			import_key, rev, active, visibility, scope_id, origin_device_id, project, metadata_json)
			VALUES (?, 'discovery', 't', 'b', ?, ?, ?, 1, 1, 'shared', ?, ?, ?, '{}')`).run(
			sessionId,
			STAMP,
			STAMP,
			`${opts.scope}-${sessionId}-${i}`,
			opts.scope,
			LOCAL,
			opts.project ?? "garden",
		);
}

const names = () => listProjectSplitReviewItems(db).map((item) => item.project_name);

describe("listing the review items for existing splits", () => {
	it("lists a Project split across Spaces with its Spaces and remotes counted", () => {
		memories(2, { scope: SPACE_A, identity: `git@example.test:team/garden.git` });
		memories(1, { scope: SPACE_B, identity: "/home/dev/garden" });
		memories(1, { scope: "local-default" });
		memories(3, { scope: SPACE_A, project: "orchard" });

		expect(listProjectSplitReviewItems(db)).toEqual([
			{
				project_name: "garden",
				record_scope_id: null,
				spaces: [
					{ scope_id: "local-default", label: null, memories: 1 },
					{ scope_id: SPACE_A, label: "Label space-a", memories: 2 },
					{ scope_id: SPACE_B, label: "Label space-b", memories: 1 },
				],
				remotes: [
					{ remote: null, memories: 2 },
					{ remote: APPROVED, memories: 2 },
				],
				suggested_scope_id: null,
				suggestion_source: null,
				resolve_remotes: [APPROVED],
				resolve_source_spaces: [SPACE_A, SPACE_B],
				record_matches: false,
				can_write_records: false,
			},
			// orchard sits in one Space, but no record names it there.
			expect.objectContaining({ project_name: "orchard", spaces: [expect.anything()] }),
		]);
	});

	it("resolves with the record's approved remotes and each known remote, never an unknown one", async () => {
		const kept = "example.test/team/garden-docs";
		memories(2, { scope: SPACE_A, identity: `https://${APPROVED}.git` });
		memories(1, { scope: SPACE_B });
		await confirmTestProjectSpaces(db, {
			coordinatorUrl: COORDINATOR,
			groupId: GROUP,
			records: { garden: SPACE_A },
			approvedRemotes: { garden: [kept] },
		});

		expect(listProjectSplitReviewItems(db)[0]).toMatchObject({
			remotes: [
				{ remote: APPROVED, memories: 2 },
				{ remote: null, memories: 1 },
			],
			resolve_remotes: [kept, APPROVED],
		});
	});

	it("says when the record already matches, so no set changes anything", async () => {
		memories(2, { scope: SPACE_A, identity: `https://${APPROVED}.git` });
		memories(1, { scope: SPACE_B });
		const items = async (approved: string[]) => {
			await confirmTestProjectSpaces(db, {
				coordinatorUrl: COORDINATOR,
				groupId: GROUP,
				records: { garden: SPACE_A },
				approvedRemotes: { garden: approved },
			});
			return listProjectSplitReviewItems(db).map((item) => item.record_matches);
		};

		expect(await items([])).toEqual([false]);
		// Only the memory with no remote is left, which no record can approve.
		expect(await items([APPROVED])).toEqual([true]);
		// One in Local only that fails the check changes nothing either.
		memories(1, { scope: "local-default" });
		expect(await items([APPROVED])).toEqual([true]);
		// One in Local only that passes moves only after a change to the record reaches devices.
		memories(1, { scope: "local-default", identity: `https://${APPROVED}.git` });
		expect(await items([APPROVED])).toEqual([false]);
	});

	it("offers a set while a passing memory sits in another Space the record doesn't name", async () => {
		memories(1, { scope: SPACE_B, identity: `https://${APPROVED}.git` });
		memories(1, { scope: SPACE_A });
		await confirmTestProjectSpaces(db, {
			coordinatorUrl: COORDINATOR,
			groupId: GROUP,
			records: { garden: SPACE_A },
			approvedRemotes: { garden: [APPROVED] },
		});

		expect(listProjectSplitReviewItems(db).map((item) => item.record_matches)).toEqual([false]);
	});

	it("leaves out a Project in one Space its record names, and one only on this device", async () => {
		memories(2, { scope: SPACE_A });
		memories(1, { scope: "local-default", project: "notes" });
		await confirmTestProjectSpaces(db, {
			coordinatorUrl: COORDINATOR,
			groupId: GROUP,
			records: { garden: SPACE_A },
		});

		expect(names()).toEqual([]);
	});

	it("lists nothing without a coordinator", () => {
		memories(1, { scope: SPACE_A });
		memories(1, { scope: SPACE_B });
		useConfig({});

		expect(names()).toEqual([]);
	});

	it("says whether this device holds the admin secret that writes records", () => {
		memories(1, { scope: SPACE_A });
		useConfig({
			sync_coordinator_url: COORDINATOR,
			sync_coordinator_group: GROUP,
			sync_coordinator_admin_secret: "secret",
		});

		expect(listProjectSplitReviewItems(db)[0]?.can_write_records).toBe(true);
	});

	it("drops the item once the record exists and the refile leaves one Space", async () => {
		memories(2, { scope: SPACE_A, identity: `https://${APPROVED}.git` });
		memories(1, { scope: SPACE_B, identity: `https://${APPROVED}.git` });
		expect(names()).toEqual(["garden"]);

		await confirmTestProjectSpaces(db, {
			coordinatorUrl: COORDINATOR,
			groupId: GROUP,
			records: { garden: SPACE_A },
			approvedRemotes: { garden: [APPROVED] },
			// The first record names B as a source Space, where this device's memories sat.
			changes: [
				{ revision: 1, project_name: "garden", left_scope_id: SPACE_B, entered_scope_id: SPACE_A },
			],
		});
		expect(listProjectSplitReviewItems(db)[0]).toMatchObject({
			record_scope_id: SPACE_A,
			suggested_scope_id: SPACE_A,
			suggestion_source: "record",
		});
		applyProjectSpaceRefiles(db);

		expect(names()).toEqual([]);
	});
});

describe("memories shared before Spaces in a review item", () => {
	it("offers no set for them, because no record change moves one", async () => {
		const identity = `https://${APPROVED}.git`;
		memories(1, { scope: SPACE_A, identity });
		memories(2, { scope: "legacy-shared-review", identity });
		await confirmTestProjectSpaces(db, {
			coordinatorUrl: COORDINATOR,
			groupId: GROUP,
			records: { garden: SPACE_A },
			approvedRemotes: { garden: [APPROVED] },
		});
		const items = () => listProjectSplitReviewItems(db).map((item) => item.record_matches);

		expect(items()).toEqual([true]);
		expect(listProjectSplitReviewItems(db)[0]?.spaces).toEqual([
			{ scope_id: "legacy-shared-review", label: null, memories: 2 },
			{ scope_id: SPACE_A, label: "Label space-a", memories: 1 },
		]);
		// The upgrade hasn't filed this one yet, and no record change moves it either.
		memories(1, { scope: "", identity });
		expect(items()).toEqual([true]);
		memories(1, { scope: "local-default", identity });
		expect(items()).toEqual([false]);
	});
});

describe("suggesting a Space for a review item", () => {
	it("matches individual read-only decisions when sessions share a checkout", () => {
		const insert =
			db.prepare(`INSERT INTO sessions(started_at,cwd,git_remote,git_branch,project,metadata_json)
			VALUES (?, '/work/shared', ?, ?, ?, ?)`);
		const ids = [null, APPROVED, "example.test/team/orchard"].flatMap((remote) =>
			[null, APPROVED].flatMap((identity) =>
				["main", "topic"].map((branch) =>
					Number(
						insert.run(
							STAMP,
							remote,
							branch,
							`garden-${branch}`,
							toJson({ [REPOSITORY_IDENTITY_METADATA_KEY]: identity }),
						).lastInsertRowid,
					),
				),
			),
		);
		const map = db.prepare(`INSERT INTO project_scope_mappings(workspace_identity,project_pattern,
			scope_id, priority, source, created_at, updated_at) VALUES (?, ?, ?, 100, 'user', ?, ?)`);
		map.run(APPROVED, APPROVED, SPACE_A, STAMP, STAMP);
		map.run("example.test/team/orchard", "example.test/team/orchard", SPACE_B, STAMP, STAMP);
		const resolve = createReviewScopeResolver(db);
		for (const sessionId of ids) {
			expect(resolve(sessionId)).toEqual(resolveSessionScope(db, { sessionId, readOnly: true }));
		}
	});

	it("reads repository history once per review while counting each local session", () => {
		for (let i = 0; i < 32; i++) {
			memories(1, { scope: SPACE_A, cwd: `/work/${i}`, identity: APPROVED });
		}
		db.prepare(`INSERT INTO project_scope_mappings(project_pattern, scope_id, priority, source,
			created_at, updated_at) VALUES ('/work/*', ?, 100, 'user', ?, ?)`).run(SPACE_B, STAMP, STAMP);
		const prepare = vi.spyOn(db, "prepare");
		expect(listProjectSplitReviewItems(db)[0]?.suggested_scope_id).toBe(SPACE_B);
		const scans = prepare.mock.calls.filter(([sql]) => /SELECT DISTINCT cwd\b/i.test(sql));
		expect(scans.length).toBeLessThanOrEqual(2);
		prepare.mockRestore();
		db.prepare("UPDATE project_scope_mappings SET scope_id = ?").run(SPACE_A);
		expect(listProjectSplitReviewItems(db)[0]?.suggested_scope_id).toBe(SPACE_A);
	});

	it("seeds the suggestion from this device's released mapping rows", () => {
		memories(2, { scope: SPACE_A });
		memories(1, { scope: SPACE_B });
		db.prepare(`INSERT INTO project_scope_mappings(project_pattern, scope_id, priority, source,
			created_at, updated_at) VALUES ('/work/garden*', ?, 100, 'user', ?, ?)`).run(
			SPACE_B,
			STAMP,
			STAMP,
		);

		expect(listProjectSplitReviewItems(db)[0]).toMatchObject({
			suggested_scope_id: SPACE_B,
			suggestion_source: "mapping",
		});
	});

	it("does not read the mapping rows once the Project has a record", async () => {
		memories(1, { scope: SPACE_A });
		memories(1, { scope: "local-default" });
		db.prepare(`INSERT INTO project_scope_mappings(project_pattern, scope_id, priority, source,
			created_at, updated_at) VALUES ('/work/garden*', ?, 100, 'user', ?, ?)`).run(
			SPACE_B,
			STAMP,
			STAMP,
		);
		await confirmTestProjectSpaces(db, {
			coordinatorUrl: COORDINATOR,
			groupId: GROUP,
			records: { garden: SPACE_A },
		});

		expect(listProjectSplitReviewItems(db)[0]).toMatchObject({
			suggested_scope_id: SPACE_A,
			suggestion_source: "record",
		});
	});
});

describe("committed Space moves", () => {
	it("suggests a record for the destination of a committed move", async () => {
		const destination = installTestCommittedSpaceMove(db, {
			groupId: GROUP,
			sourceScopeId: SPACE_A,
			projectName: "garden",
			deviceId: LOCAL,
		});
		memories(2, { scope: destination });
		memories(1, { scope: SPACE_A });

		expect(listProjectSplitReviewItems(db)).toEqual([
			expect.objectContaining({
				project_name: "garden",
				record_scope_id: null,
				suggested_scope_id: destination,
				suggestion_source: "committed_move",
			}),
		]);
	});
});

describe("source Spaces a review item names", () => {
	it("names only Spaces where this device is still an active member", () => {
		const SPACE_C = "space-c";
		db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, coordinator_id,
			group_id, membership_epoch, status, created_at, updated_at)
			VALUES (?, 'Label space-c', 'team', 'coordinator', 'coordinator-1', ?, 1, 'active', ?, ?)`).run(
			SPACE_C,
			GROUP,
			STAMP,
			STAMP,
		);
		memories(1, { scope: SPACE_A });
		memories(1, { scope: SPACE_B });
		memories(1, { scope: SPACE_C });
		db.prepare("UPDATE replication_scopes SET status = 'inactive' WHERE scope_id = ?").run(SPACE_A);

		// space-a is inactive and space-c has no membership row: memories leave both on any change,
		// and the coordinator would refuse either one as a source.
		expect(listProjectSplitReviewItems(db)[0]?.resolve_source_spaces).toEqual([SPACE_B]);
	});
});
