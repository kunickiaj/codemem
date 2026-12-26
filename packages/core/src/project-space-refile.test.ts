/* ADR 0009 Decision 6: when a Project's record changes, this device refiles the memories it wrote. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { toJson } from "./db.js";
import { REPOSITORY_IDENTITY_METADATA_KEY } from "./project.js";
import * as recordCache from "./project-space-cache.js";
import { PROJECT_NAME_SOURCE_METADATA_KEY } from "./project-space-filing.js";
import { applyProjectSpaceRefiles, ownMemoryCoordinatorSpaces } from "./project-space-refile.js";
import {
	awaitsRefile,
	loadProjectSpaceRules,
	requestProjectSpaceRefresh,
} from "./project-space-send.js";
import {
	refreshProjectSpacesForSync,
	refreshRequestedProjectSpaces,
} from "./project-space-sync-refresh.js";
import {
	confirmTestProjectSpaces,
	type TestProjectSpaceChange,
} from "./project-space-test-fixtures.js";
import { runScopeBackfillPass } from "./scope-backfill.js";
import * as membershipCache from "./scope-membership-cache.js";
import { refreshTestScopeRows } from "./scope-membership-cache-test-fixtures.js";
import { applyBootstrapSnapshot } from "./sync-bootstrap.js";
import { initTestSchema } from "./test-utils.js";
import { TransferPausedError } from "./transfer-paused.js";

const COORDINATOR = "https://coordinator.example.test";
const GROUP = "group-1";
const LOCAL = "dev-local";
const AUTHOR = "dev-author";
const SPACE_A = "space-a";
const SPACE_B = "space-b";
const STAMP = "2026-12-19T00:00:00.000Z";
const CHOSEN = toJson({ [PROJECT_NAME_SOURCE_METADATA_KEY]: "chosen" });

let dir: string;
let db: InstanceType<typeof Database>;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-project-space-refile-"));
	db = new Database(":memory:");
	initTestSchema(db);
	db.prepare(
		"INSERT INTO sync_device(device_id, public_key, fingerprint, created_at) VALUES (?, ?, 'fp', ?)",
	).run(LOCAL, CANONICAL_PUBLIC_KEY, STAMP);
	for (const scopeId of [SPACE_A, SPACE_B]) {
		db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, coordinator_id,
			group_id, membership_epoch, status, created_at, updated_at)
			VALUES (?, ?, 'team', 'coordinator', 'coordinator-1', ?, 1, 'active', ?, ?)`).run(
			scopeId,
			scopeId,
			GROUP,
			STAMP,
			STAMP,
		);
		db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch,
			updated_at) VALUES (?, ?, 'member', 'active', 1, ?)`).run(scopeId, LOCAL, STAMP);
	}
	await refreshTestScopeRows(db, {}, { keysDir: join(dir, "keys") });
	const path = join(dir, "config.json");
	writeFileSync(
		path,
		JSON.stringify({ sync_coordinator_url: COORDINATOR, sync_coordinator_group: GROUP }),
	);
	vi.stubEnv("CODEMEM_CONFIG", path);
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	db.close();
	rmSync(dir, { recursive: true, force: true });
});

const recordProjects = (records: Record<string, string>, changes: TestProjectSpaceChange[] = []) =>
	confirmTestProjectSpaces(db, { coordinatorUrl: COORDINATOR, groupId: GROUP, records, changes });

type MembershipAnswer = "stale" | "partial" | "throws" | (() => unknown);

/**
 * One sync pass's refresh. The coordinator answers with these records and changes, and then with
 * this device's memberships: as stored, once `memberships` has changed them, or not for every
 * group. Returns the reads in the order they were made.
 */
async function pass(
	records: Record<string, string>,
	changes: TestProjectSpaceChange[] = [],
	memberships: MembershipAnswer = () => undefined,
	refresh: typeof refreshRequestedProjectSpaces = refreshProjectSpacesForSync,
): Promise<string[]> {
	const reads: string[] = [];
	vi.spyOn(recordCache, "refreshConfiguredProjectSpaceCache").mockImplementation(async () => {
		reads.push("records");
		return new Map([[GROUP, await recordProjects(records, changes)]]);
	});
	vi.spyOn(membershipCache, "refreshConfiguredScopeMembershipCache").mockImplementation(
		async () => {
			reads.push("memberships");
			if (memberships === "throws") throw new Error("memberships unavailable");
			const answered = typeof memberships === "function";
			if (answered) await memberships();
			const status = answered ? "refreshed" : memberships;
			return { status, coordinatorId: COORDINATOR, groups: [] };
		},
	);
	await refresh(db, { keysDir: join(dir, "keys") });
	return reads;
}

const leaveSpace = (scopeId: string) =>
	db
		.prepare("UPDATE scope_memberships SET status = 'revoked' WHERE scope_id = ? AND device_id = ?")
		.run(scopeId, LOCAL);

/**
 * A stored memory of `garden`, written before names were recorded. Without `chosen` or an
 * approved `identity` it does not pass the filing check.
 */
function memory(
	key: string,
	opts: {
		scope: string | null;
		origin?: string;
		chosen?: boolean;
		remote?: string;
		identity?: string;
		visibility?: string;
		workspaceKind?: string;
	},
): void {
	const identity = opts.identity
		? toJson({ [REPOSITORY_IDENTITY_METADATA_KEY]: opts.identity })
		: null;
	const metadata = opts.chosen ? CHOSEN : identity;
	const sessionId = Number(
		db
			.prepare(`INSERT INTO sessions(started_at, cwd, project, git_remote, user, tool_version,
				metadata_json) VALUES (?, '/work/garden', 'garden', ?, 'user', 'test', ?)`)
			.run(STAMP, opts.remote ?? null, metadata).lastInsertRowid,
	);
	db.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
		import_key, rev, active, visibility, scope_id, origin_device_id, workspace_kind, project,
		metadata_json)
		VALUES (?, 'discovery', ?, 'body', ?, ?, ?, 1, 1, ?, ?, ?, ?, 'garden', '{}')`).run(
		sessionId,
		key,
		STAMP,
		STAMP,
		key,
		opts.visibility ?? "shared",
		opts.scope,
		opts.origin ?? LOCAL,
		opts.workspaceKind ?? null,
	);
}

const scopes = () =>
	Object.fromEntries(
		db
			.prepare("SELECT import_key, scope_id FROM memory_items ORDER BY import_key")
			.all()
			.map((row) => {
				const { import_key, scope_id } = row as { import_key: string; scope_id: string };
				return [import_key, scope_id];
			}),
	);

const ops = () =>
	db
		.prepare("SELECT entity_id, op_type, scope_id FROM replication_ops ORDER BY op_id")
		.all()
		.map((row) => {
			const { entity_id, op_type, scope_id } = row as Record<string, string>;
			return `${op_type} ${entity_id} ${scope_id}`;
		})
		.sort();

const moved = (revision: number, left: string | null, entered: string | null) => ({
	revision,
	project_name: "garden",
	left_scope_id: left,
	entered_scope_id: entered,
});

describe("refiling this device's memories when a Project's record changes", () => {
	it("moves its passing memories to the new Space and leaves the rest where they are", async () => {
		memory("own-chosen", { scope: SPACE_A, chosen: true });
		memory("own-unapproved", { scope: SPACE_A, remote: "https://example.test/fork/garden.git" });
		memory("received", { scope: SPACE_A, origin: AUTHOR, chosen: true });
		await recordProjects({ garden: SPACE_B }, [moved(2, SPACE_A, SPACE_B)]);

		expect(applyProjectSpaceRefiles(db)).toHaveLength(1);

		expect(scopes()).toEqual({
			"own-chosen": SPACE_B,
			"own-unapproved": SPACE_A,
			received: SPACE_A,
		});
		// The old Space's copies are also cleaned up.
		expect(ops()).toEqual([
			"access_cleanup own-chosen local-default",
			"delete own-chosen space-a",
			"upsert own-chosen space-b",
		]);
	});

	it("files this device's memories into a Space a new record names", async () => {
		memory("own-chosen", { scope: "local-default", chosen: true });
		await recordProjects({ garden: SPACE_A }, [moved(1, null, SPACE_A)]);

		applyProjectSpaceRefiles(db);

		expect(scopes()).toEqual({ "own-chosen": SPACE_A });
	});

	it("brings this device's memories back to Local only when the record is deleted", async () => {
		memory("own-chosen", { scope: SPACE_A, chosen: true });
		memory("own-unapproved", { scope: SPACE_A, remote: "https://example.test/fork/garden.git" });
		await recordProjects({}, [moved(2, SPACE_A, null)]);

		applyProjectSpaceRefiles(db);

		expect(scopes()).toEqual({ "own-chosen": "local-default", "own-unapproved": "local-default" });
	});

	it("moves nothing again when a notice is replayed", async () => {
		memory("own-chosen", { scope: SPACE_A, chosen: true });
		await recordProjects({ garden: SPACE_B }, [moved(2, SPACE_A, SPACE_B)]);
		applyProjectSpaceRefiles(db);
		const after = ops();

		// A crash after the move but before the notice was marked looks like this.
		db.prepare("UPDATE project_space_refiles SET applied_at = NULL").run();
		expect(applyProjectSpaceRefiles(db)).toEqual([]);

		expect(ops()).toEqual(after);
		expect(scopes()).toEqual({ "own-chosen": SPACE_B });
	});

	it("waits while another group's records are stale, even for a confirmed group's notice", async () => {
		const other = { coordinatorId: membershipCache.authorityId(COORDINATOR), groupId: "group-2" };
		const path = join(dir, "config.json");
		writeFileSync(
			path,
			JSON.stringify({
				sync_coordinator_url: COORDINATOR,
				sync_coordinator_groups: [GROUP, "group-2"],
			}),
		);
		memory("own-chosen", { scope: SPACE_A, chosen: true });
		await confirmTestProjectSpaces(db, {
			coordinatorUrl: COORDINATOR,
			groupId: "group-2",
			records: { garden: SPACE_A },
		});
		await recordCache.refreshProjectSpaceCache(db, other, async () => {
			throw new Error("offline");
		});
		// The groups now disagree, which reads as no record and would send the memory to Local only.
		await recordProjects({ garden: SPACE_B }, [moved(2, SPACE_A, SPACE_B)]);

		expect(applyProjectSpaceRefiles(db)).toEqual([]);

		expect(scopes()).toEqual({ "own-chosen": SPACE_A });
		expect(
			db
				.prepare("SELECT COUNT(*) FROM project_space_refiles WHERE applied_at IS NULL")
				.pluck()
				.get(),
		).toBe(1);
	});

	it("waits for records a full refresh confirms, then refiles during the sync pass", async () => {
		memory("own-chosen", { scope: SPACE_A, chosen: true });
		await recordCache.refreshProjectSpaceCache(
			db,
			{ coordinatorId: membershipCache.authorityId(COORDINATOR), groupId: GROUP },
			async ({ nonce }) => ({
				version: 1,
				scope_ids: [SPACE_A, SPACE_B],
				records: [],
				changes: [moved(2, SPACE_A, SPACE_B)],
				complete: false,
				request_nonce: nonce,
			}),
		);
		expect(applyProjectSpaceRefiles(db)).toEqual([]);
		expect(scopes()).toEqual({ "own-chosen": SPACE_A });

		await pass({ garden: SPACE_B });
		expect(scopes()).toEqual({ "own-chosen": SPACE_B });
	});
});

describe("memories marked Only me", () => {
	it("file into the record's Space with their Project and stay Only me", async () => {
		memory("own-private", { scope: "local-default", chosen: true, visibility: "private" });
		await recordProjects({ garden: SPACE_A }, [moved(1, null, SPACE_A)]);

		applyProjectSpaceRefiles(db);

		expect(scopes()).toEqual({ "own-private": SPACE_A });
		expect(
			db
				.prepare("SELECT visibility FROM memory_items WHERE import_key = 'own-private'")
				.pluck()
				.get(),
		).toBe("private");
	});
});

describe("memories shared before Spaces", () => {
	const REVIEW = "legacy-shared-review";
	const reviewRows = () =>
		db.prepare("SELECT * FROM memory_items WHERE import_key LIKE 'review-%' ORDER BY id").all();
	beforeEach(() => {
		memory("own-chosen", { scope: SPACE_A, chosen: true });
		memory("own-local-only", { scope: "local-default", chosen: true });
		memory("review-own", { scope: REVIEW, chosen: true });
		memory("review-early", { scope: REVIEW, origin: "local", chosen: true });
		memory("review-private", { scope: REVIEW, chosen: true, visibility: "private" });
		memory("review-padded", { scope: ` ${REVIEW} `, chosen: true });
		// The upgrade hasn't filed these yet. It puts the personal one in Local only.
		memory("review-unfiled", { scope: null, chosen: true });
		memory("review-unfiled-empty", { scope: "", chosen: true });
		memory("own-unfiled", { scope: null, chosen: true, workspaceKind: "personal" });
	});

	it.each<[string, Record<string, string>, string]>([
		["names a new Space", { garden: SPACE_B }, SPACE_B],
		["is deleted", {}, "local-default"],
	])(
		"stay in their review when the record %s, however often it is applied",
		async (_, records, target) => {
			const review = reviewRows();
			await pass(records, [moved(2, SPACE_A, records.garden ?? null)]);

			expect(reviewRows()).toEqual(review);
			expect(scopes()).toMatchObject({
				"own-chosen": target,
				"own-local-only": target,
				"own-unfiled": records.garden ?? null,
			});
			expect(ops().filter((op) => op.includes("review-"))).toEqual([]);
			const after = ops();
			db.prepare("UPDATE project_space_refiles SET applied_at = NULL").run();
			expect(applyProjectSpaceRefiles(db)).toEqual([]);
			expect(ops()).toEqual(after);
			expect(reviewRows()).toEqual(review);
		},
	);

	it.each(["before", "after"])(
		"end in their review when the upgrade files them %s the record changes",
		async (order) => {
			if (order === "before") await runScopeBackfillPass(db);
			await pass({ garden: SPACE_B }, [moved(2, SPACE_A, SPACE_B)]);
			if (order === "after") await runScopeBackfillPass(db);

			const ended = Object.entries(scopes()).map(([key, scope]) => [key, scope.trim()]);
			expect(ended.filter(([key]) => key?.startsWith("review-")).map(([, scope]) => scope)).toEqual(
				Array(6).fill(REVIEW),
			);
			expect(ended.filter(([, scope]) => scope === SPACE_B).map(([key]) => key)).toEqual([
				"own-chosen",
				"own-local-only",
				"own-unfiled",
			]);
			expect(ops().filter((op) => /review-.* space-/.test(op))).toEqual([]);
		},
	);
});

describe("a record that names the review Space, which no coordinator manages", () => {
	const REVIEW = "legacy-shared-review";

	it("moves none of this device's memories until an admin records a real Space", async () => {
		memory("own-in-a", { scope: SPACE_A, chosen: true });
		memory("own-local-only", { scope: "local-default", chosen: true });
		const before = scopes();
		await recordProjects({ garden: REVIEW }, [moved(2, SPACE_A, REVIEW)]);

		expect(applyProjectSpaceRefiles(db)).toEqual([]);
		expect(scopes()).toEqual(before);
		expect(ops()).toEqual([]);

		await recordProjects({ garden: SPACE_B }, [moved(3, REVIEW, SPACE_B)]);
		applyProjectSpaceRefiles(db);

		expect(scopes()).toEqual({ "own-in-a": SPACE_B, "own-local-only": SPACE_B });
	});

	it("brings them back to Local only when an admin deletes the record", async () => {
		memory("own-in-a", { scope: SPACE_A, chosen: true });
		await recordProjects({ garden: REVIEW }, [moved(2, SPACE_A, REVIEW)]);
		applyProjectSpaceRefiles(db);

		await recordProjects({}, [moved(3, REVIEW, null)]);
		applyProjectSpaceRefiles(db);

		expect(scopes()).toEqual({ "own-in-a": "local-default" });
	});

	it("brings them back once the record is gone, with no notice of the repair", async () => {
		memory("own-in-a", { scope: SPACE_A, chosen: true });
		await recordProjects({ garden: REVIEW }, [moved(2, SPACE_A, REVIEW)]);
		applyProjectSpaceRefiles(db);

		// This device left the reserved Space before the repair, so no change reaches it.
		await recordProjects({});
		applyProjectSpaceRefiles(db);

		expect(scopes()).toEqual({ "own-in-a": "local-default" });
		expect(awaitsRefile(db, SPACE_A)).toBe(false);
	});

	it("asks for no memberships, which couldn't settle it", async () => {
		memory("own-in-a", { scope: SPACE_A, chosen: true });
		expect(await pass({ garden: REVIEW }, [moved(2, SPACE_A, REVIEW)])).toEqual(["records"]);
		expect(scopes()).toEqual({ "own-in-a": SPACE_A });
	});

	it("keeps a snapshot from replacing the memories that wait in the Space", async () => {
		memory("own-in-a", { scope: SPACE_A, chosen: true });
		await recordProjects({ garden: REVIEW }, [moved(2, SPACE_A, REVIEW)]);
		applyProjectSpaceRefiles(db);
		const reset = {
			reset_required: true as const,
			reason: "boundary_mismatch" as const,
			scope_id: SPACE_A,
			generation: 2,
			snapshot_id: "snap-2",
			baseline_cursor: null,
			retained_floor_cursor: null,
		};

		expect(() => applyBootstrapSnapshot(db, AUTHOR, [], reset)).toThrow(TransferPausedError);
		expect(scopes()).toEqual({ "own-in-a": SPACE_A });
	});

	it("still applies another Project's refile", async () => {
		memory("own-in-a", { scope: SPACE_A, chosen: true });
		await recordProjects({ garden: SPACE_B, orchard: REVIEW }, [
			moved(2, SPACE_A, SPACE_B),
			{ ...moved(3, SPACE_A, REVIEW), project_name: "orchard" },
		]);

		expect(applyProjectSpaceRefiles(db)).toHaveLength(1);
		expect(scopes()).toEqual({ "own-in-a": SPACE_B });
		expect(awaitsRefile(db, SPACE_A)).toBe(false);
	});

	it("leaves a memory in a Space this device left when only the record's remotes change", async () => {
		// Nothing shows how this older memory's Project was named, so no record files it.
		memory("own-in-a", { scope: SPACE_A });
		db.prepare("DELETE FROM scope_memberships WHERE scope_id = ?").run(SPACE_A);
		await recordProjects({ garden: REVIEW }, [moved(2, REVIEW, REVIEW)]);

		expect(applyProjectSpaceRefiles(db)).toEqual([]);

		expect(scopes()).toEqual({ "own-in-a": SPACE_A });
		expect(ops()).toEqual([]);
	});

	it("names no reserved Space as one a record change must notify", () => {
		memory("own-local-only", { scope: "local-default", chosen: true });
		memory("own-in-a", { scope: SPACE_A, chosen: true });
		memory("review-own", { scope: REVIEW, chosen: true });
		// An earlier version's refresh stored a coordinator's Space over each of this device's own.
		for (const id of ["local-default", REVIEW]) {
			db.prepare("DELETE FROM replication_scopes WHERE scope_id = ?").run(id);
			db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type,
				coordinator_id, group_id, membership_epoch, status, created_at, updated_at)
				VALUES (?, ?, 'team', 'coordinator', 'coordinator-1', ?, 1, 'active', ?, ?)`).run(
				id,
				id,
				GROUP,
				STAMP,
				STAMP,
			);
			db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status,
				membership_epoch, updated_at) VALUES (?, ?, 'member', 'active', 1, ?)`).run(
				id,
				LOCAL,
				STAMP,
			);
		}
		const rules = loadProjectSpaceRules(db);
		if (!rules) throw new Error("expected a coordinator");
		const everyMemory = new Set(
			db.prepare("SELECT id FROM memory_items").pluck().all() as number[],
		);

		expect(ownMemoryCoordinatorSpaces(db, rules, "garden", SPACE_B, everyMemory)).toEqual([
			SPACE_A,
		]);
	});
});

describe("removal notices from earlier changes", () => {
	it("moves a memory whose Space was notified by an earlier change than the record's", async () => {
		// Offline across two changes: garden moved A→B at 2, then B's record changed again at 3.
		memory("own-in-a", { scope: SPACE_A, chosen: true });
		await confirmTestProjectSpaces(db, {
			coordinatorUrl: COORDINATOR,
			groupId: GROUP,
			records: { garden: SPACE_B },
			revisions: { garden: 3 },
			changes: [moved(2, SPACE_A, SPACE_B), moved(3, SPACE_B, SPACE_B)],
		});

		applyProjectSpaceRefiles(db);

		expect(scopes()).toEqual({ "own-in-a": SPACE_B });
	});

	it("keeps a memory in a Space the record returned to, and moves it when the record leaves", async () => {
		memory("own-in-a", { scope: SPACE_A, chosen: true });
		// A→B at 2 notified A. B→A at 3 put the Project back in A.
		await confirmTestProjectSpaces(db, {
			coordinatorUrl: COORDINATOR,
			groupId: GROUP,
			records: { garden: SPACE_A },
			revisions: { garden: 3 },
			changes: [moved(2, SPACE_A, SPACE_B), moved(3, SPACE_B, SPACE_A)],
		});
		applyProjectSpaceRefiles(db);
		expect(scopes()).toEqual({ "own-in-a": SPACE_A });

		// Leaving A again always notifies A, because the coordinator writes it from A.
		await confirmTestProjectSpaces(db, {
			coordinatorUrl: COORDINATOR,
			groupId: GROUP,
			records: { garden: SPACE_B },
			revisions: { garden: 4 },
			changes: [moved(4, SPACE_A, SPACE_B)],
		});
		applyProjectSpaceRefiles(db);
		expect(scopes()).toEqual({ "own-in-a": SPACE_B });
	});
});

describe("memories in a Space this device is no longer in", () => {
	it("move on a change read through another Space, with no notice for the one it left", async () => {
		memory("own-in-a", { scope: SPACE_A, chosen: true });
		// This device left A. The coordinator lists a change only by the Spaces it is still in, so
		// garden's move from A to B reaches it through B alone.
		db.prepare(
			"UPDATE scope_memberships SET status = 'revoked' WHERE scope_id = ? AND device_id = ?",
		).run(SPACE_A, LOCAL);
		await recordProjects({ garden: SPACE_B }, [moved(2, null, SPACE_B)]);

		applyProjectSpaceRefiles(db);

		expect(scopes()).toEqual({ "own-in-a": SPACE_B });
	});

	it("still need a notice while this device is an active member there", async () => {
		memory("own-in-a", { scope: SPACE_A, chosen: true });
		await recordProjects({ garden: SPACE_B }, [moved(2, null, SPACE_B)]);

		applyProjectSpaceRefiles(db);

		expect(scopes()).toEqual({ "own-in-a": SPACE_A });
	});
});

const waiting = () =>
	db.prepare("SELECT COUNT(*) FROM project_space_refiles WHERE applied_at IS NULL").pluck().get();
const snapshotOfA = () =>
	applyBootstrapSnapshot(db, AUTHOR, [], {
		reset_required: true,
		reason: "boundary_mismatch",
		scope_id: SPACE_A,
		generation: 2,
		snapshot_id: "snap-2",
		baseline_cursor: null,
		retained_floor_cursor: null,
	});

describe("the memberships a pass reads after the records", () => {
	it("let a memory leave a Space this device was removed from, with no notice for it", async () => {
		memory("own-in-a", { scope: SPACE_A, chosen: true });
		// The stored memberships still say this device is in A when it reads the change.
		const reads = await pass({ garden: SPACE_B }, [moved(2, null, SPACE_B)], () =>
			leaveSpace(SPACE_A),
		);

		expect(reads).toEqual(["records", "memberships"]);
		expect(scopes()).toEqual({ "own-in-a": SPACE_B });
	});

	it.each(["stale", "partial", "throws"] as const)(
		"keep every memory of this device in place when the read is %s",
		async (answer) => {
			memory("own-in-a", { scope: SPACE_A, chosen: true });
			memory("own-local-only", { scope: "local-default", chosen: true });
			memory("other-in-a", { scope: SPACE_A, origin: AUTHOR });
			await pass({ garden: SPACE_B }, [moved(2, SPACE_A, SPACE_B)], answer);

			// The removal notice needs no memberships, so the other author's copy is gone.
			expect(scopes()).toEqual({ "own-in-a": SPACE_A, "own-local-only": "local-default" });
			expect(ops()).toEqual([]);
			expect(waiting()).toBe(1);
			expect(snapshotOfA).toThrow(TransferPausedError);

			await pass({ garden: SPACE_B });
			expect(scopes()).toEqual({ "own-in-a": SPACE_B, "own-local-only": SPACE_B });
			expect(waiting()).toBe(0);
			expect(snapshotOfA).not.toThrow();
		},
	);

	it("end the wait for a memory that stays, when no change names its Space", async () => {
		memory("own-in-a", { scope: SPACE_A, chosen: true });
		const change = [moved(2, null, SPACE_B)];
		await pass({ garden: SPACE_B }, change, "stale");
		expect(waiting()).toBe(1);
		expect(snapshotOfA).toThrow(TransferPausedError);

		await pass({ garden: SPACE_B });
		expect(scopes()).toEqual({ "own-in-a": SPACE_A });
		expect(waiting()).toBe(0);

		// It was settled, so nothing asks again, and leaving A later doesn't move the memory.
		leaveSpace(SPACE_A);
		expect(await pass({ garden: SPACE_B })).toEqual(["records"]);
		expect(scopes()).toEqual({ "own-in-a": SPACE_A });
		expect(snapshotOfA).not.toThrow();
	});

	it("settle a change when reading them takes longer than records stay confirmed for sends", async () => {
		memory("own-in-a", { scope: SPACE_A, chosen: true });
		const settings = { sync_coordinator_url: COORDINATOR, sync_coordinator_group: GROUP };
		const path = join(dir, "config.json");
		writeFileSync(path, JSON.stringify({ ...settings, sync_interval_s: 1 }));
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			await pass({ garden: SPACE_B }, [moved(2, SPACE_A, SPACE_B)], () =>
				vi.setSystemTime(Date.now() + 4_000),
			);
			expect(loadProjectSpaceRules(db)?.confirmed).toBe(false);
		} finally {
			vi.useRealTimers();
		}
		expect(scopes()).toEqual({ "own-in-a": SPACE_B });
		expect(waiting()).toBe(0);
	});

	it("are left to the next pass when a push asked for the records", async () => {
		memory("own-in-a", { scope: SPACE_A, chosen: true });
		memory("other-in-a", { scope: SPACE_A, origin: AUTHOR });
		requestProjectSpaceRefresh(db);
		const change = [moved(2, SPACE_A, SPACE_B)];
		const reads = await pass({ garden: SPACE_B }, change, undefined, refreshRequestedProjectSpaces);
		expect(reads).toEqual(["records"]);
		expect(scopes()).toEqual({ "own-in-a": SPACE_A });
		expect(waiting()).toBe(1);

		await pass({ garden: SPACE_B });
		expect(scopes()).toEqual({ "own-in-a": SPACE_B });
	});

	it("are not read when the records can't be, and nothing moves", async () => {
		memory("own-in-a", { scope: SPACE_A, chosen: true });
		await recordProjects({ garden: SPACE_B }, [moved(2, SPACE_A, SPACE_B)]);
		const memberships = vi.spyOn(membershipCache, "refreshConfiguredScopeMembershipCache");
		await refreshProjectSpacesForSync(db, { keysDir: join(dir, "keys") });
		expect(memberships).not.toHaveBeenCalled();
		expect(scopes()).toEqual({ "own-in-a": SPACE_A });
		expect(waiting()).toBe(1);
	});
});

describe("records and memberships that disagree", () => {
	it("moves nothing into a Space this device was removed from meanwhile", async () => {
		memory("own-in-a", { scope: SPACE_A, chosen: true });
		await pass({ garden: SPACE_B }, [moved(2, SPACE_A, SPACE_B)], () => leaveSpace(SPACE_B));
		expect(scopes()).toEqual({ "own-in-a": SPACE_A });
		expect(waiting()).toBe(1);

		// The next records leave out a Space this device isn't in.
		await pass({});
		expect(scopes()).toEqual({ "own-in-a": "local-default" });
		expect(waiting()).toBe(0);
	});

	it("keeps a change waiting while the records still name a Space this device isn't in", async () => {
		memory("own-in-a", { scope: SPACE_A, chosen: true });
		memory("own-local-only", { scope: "local-default", chosen: true });
		const before = scopes();
		await pass({ garden: SPACE_B }, [moved(2, SPACE_A, SPACE_B)], () => leaveSpace(SPACE_B));
		for (let next = 0; next < 2; next += 1) {
			expect(await pass({ garden: SPACE_B })).toEqual(["records", "memberships"]);
			expect(scopes()).toEqual(before);
			expect(ops()).toEqual([]);
			expect(waiting()).toBe(1);
			expect(snapshotOfA).toThrow(TransferPausedError);
		}
	});

	it("settles nothing when the records changed during the membership read", async () => {
		memory("own-in-a", { scope: SPACE_A, chosen: true });
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			await pass({ garden: SPACE_B }, [moved(2, null, SPACE_B)], async () => {
				vi.setSystemTime(Date.now() + 1);
				await recordProjects({ garden: SPACE_B }, [moved(3, null, SPACE_B)]);
			});
		} finally {
			vi.useRealTimers();
		}
		expect(waiting()).toBe(2);
	});
});

describe("memories outside the Space a record already names", () => {
	it("stay where they are until a change to the record reaches this device", async () => {
		// The record names B, but no change notifies this device. Moving the memory in A without one
		// would send no removal notice to A, where a peer's copy could stay readable.
		memory("own-in-a", { scope: SPACE_A, chosen: true });
		memory("own-local-only", { scope: "local-default", chosen: true });
		await recordProjects({ garden: SPACE_B });

		expect(applyProjectSpaceRefiles(db)).toEqual([]);
		expect(scopes()).toEqual({ "own-in-a": SPACE_A, "own-local-only": "local-default" });
		expect(ops()).toEqual([]);

		// An admin writes the record it already has, and its new revision reaches this device.
		await recordProjects({ garden: SPACE_B }, [moved(2, SPACE_A, SPACE_B)]);
		applyProjectSpaceRefiles(db);

		expect(scopes()).toEqual({ "own-in-a": SPACE_B, "own-local-only": SPACE_B });
	});

	it("leaves a coordinator Space only on a change that names it, and Local only on any", async () => {
		memory("own-in-a", { scope: SPACE_A, chosen: true });
		memory("own-local-only", { scope: "local-default", chosen: true });
		// A rewrite of B that names no source Space reaches this device only through B.
		await recordProjects({ garden: SPACE_B }, [moved(2, SPACE_B, SPACE_B)]);

		applyProjectSpaceRefiles(db);

		// No member of A was told to drop its copies, so this memory stays there, pending.
		expect(scopes()).toEqual({ "own-in-a": SPACE_A, "own-local-only": SPACE_B });
		expect(ops().filter((op) => op.includes("own-in-a"))).toEqual([]);

		// A later rewrite names A, so its members drop their copies as this device moves its own.
		await recordProjects({ garden: SPACE_B }, [moved(3, SPACE_A, SPACE_B)]);
		applyProjectSpaceRefiles(db);

		expect(scopes()).toEqual({ "own-in-a": SPACE_B, "own-local-only": SPACE_B });
	});
});

describe("memories that `memory import` brought in", () => {
	it("leaves them where they are, because nothing shows this device wrote them", async () => {
		memory("own-chosen", { scope: SPACE_A, chosen: true });
		memory("imported", { scope: SPACE_A, origin: "local", chosen: true });
		db.prepare(`UPDATE memory_items SET metadata_json = '{"source":"export"}'
			WHERE import_key = 'imported'`).run();
		await recordProjects({ garden: SPACE_B }, [moved(2, SPACE_A, SPACE_B)]);

		applyProjectSpaceRefiles(db);

		expect(scopes()).toEqual({ imported: SPACE_A, "own-chosen": SPACE_B });
	});

	it.each(["local", ""])(
		"refiles a memory written here before this device had a sync id (origin %j) as this device's",
		async (origin) => {
			memory("early", { scope: SPACE_A, origin, chosen: true });
			await recordProjects({ garden: SPACE_B }, [moved(2, SPACE_A, SPACE_B)]);

			applyProjectSpaceRefiles(db);

			expect(scopes()).toEqual({ early: SPACE_B });
			// Recipients must store this device as the origin, or they refuse its later cleanup.
			expect(
				db
					.prepare("SELECT origin_device_id FROM memory_items WHERE import_key = 'early'")
					.pluck()
					.get(),
			).toBe(LOCAL);
			const upsert = db
				.prepare(
					"SELECT payload_json FROM replication_ops WHERE entity_id = 'early' AND op_type = 'upsert'",
				)
				.pluck()
				.get() as string;
			expect(JSON.parse(upsert)).toMatchObject({ origin_device_id: LOCAL, scope_id: SPACE_B });
		},
	);
});

describe("refiling a memory written before names were recorded", () => {
	it("refiles an older memory only by its session's approved repository identity", async () => {
		const approved = "example.test/team/garden";
		memory("identity-approved", {
			scope: "local-default",
			identity: `git@${approved.replace("/", ":")}.git`,
		});
		memory("identity-other", {
			scope: "local-default",
			identity: "git@example.test:fork/other.git",
		});
		memory("identity-local-path", {
			scope: "local-default",
			identity: "/home/dev/garden",
			remote: `https://${approved}.git`,
		});
		memory("column-only", { scope: "local-default", remote: `https://${approved}.git` });
		await confirmTestProjectSpaces(db, {
			coordinatorUrl: COORDINATOR,
			groupId: GROUP,
			records: { garden: SPACE_A },
			approvedRemotes: { garden: [approved] },
			changes: [moved(1, null, SPACE_A)],
		});

		applyProjectSpaceRefiles(db);

		expect(scopes()).toEqual({
			"column-only": "local-default",
			"identity-approved": SPACE_A,
			"identity-local-path": "local-default",
			"identity-other": "local-default",
		});
	});
});
