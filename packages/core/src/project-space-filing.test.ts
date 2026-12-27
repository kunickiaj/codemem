import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import type { CoordinatorSyncConfig } from "./coordinator-sync-config.js";
import type { Database } from "./db.js";
import { exportMemories } from "./export-import.js";
import { backfillMemoryDedupKeys } from "./maintenance.js";
import { REPOSITORY_IDENTITY_METADATA_KEY } from "./project.js";
import { refreshProjectSpaceCache } from "./project-space-cache.js";
import {
	approvedRemoteForm,
	fileByProjectRecord,
	memoryFilingCheck,
	PROJECT_NAME_SOURCE_METADATA_KEY,
	type SessionProjectEvidence,
	sessionProjectNameSource,
} from "./project-space-filing.js";
import { refreshTestScopeRows } from "./scope-membership-cache-test-fixtures.js";
import { LOCAL_DEFAULT_SCOPE_ID } from "./scope-resolution.js";
import { refuseDevice } from "./space-denial-test-fixtures.js";
import { MemoryStore } from "./store.js";

const COORDINATOR = "https://coordinator.example.test";
const GROUP = "group-a";
const APPROVED = "example.test/team/garden-api";
const STAMP = "2026-12-19T00:00:00.000Z";
const CONFIG = {
	syncCoordinatorUrl: COORDINATOR,
	syncCoordinatorGroups: [GROUP],
} as CoordinatorSyncConfig;

const chosen = JSON.stringify({ [PROJECT_NAME_SOURCE_METADATA_KEY]: "chosen" });
const session = (overrides: Partial<SessionProjectEvidence> = {}): SessionProjectEvidence => ({
	project: "garden-api",
	gitRemote: `git@${APPROVED.replace("/", ":")}.git`,
	metadataJson: null,
	...overrides,
});

let dir: string;
let store: MemoryStore;
let db: Database;

/** Reopens the store with the signing key it runs with, which its enrollment proof must match. */
function openStore(publicKey = CANONICAL_PUBLIC_KEY) {
	const path = join(dir, "mem.sqlite");
	const previous = store ?? new MemoryStore(path);
	const deviceId = previous.deviceId;
	previous.close();
	store = new MemoryStore(path, { runtimeSigningKey: { deviceId, publicKey } });
	db = store.db;
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "codemem-project-filing-"));
	store = undefined as unknown as MemoryStore;
	openStore();
});

afterEach(() => {
	vi.unstubAllEnvs();
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

/** Puts this device in `memberOf`, and records each Project in the group with the given Space. */
async function seed(memberOf: string[], records: Record<string, string>) {
	for (const scopeId of new Set([...memberOf, ...Object.values(records)])) {
		db.prepare(`INSERT OR IGNORE INTO replication_scopes
			(scope_id,label,kind,authority_type,coordinator_id,group_id,membership_epoch,status,created_at,updated_at)
			VALUES (?, ?, 'team', 'coordinator', ?, ?, 1, 'active', ?, ?)`).run(
			scopeId,
			scopeId,
			COORDINATOR,
			GROUP,
			STAMP,
			STAMP,
		);
	}
	for (const scopeId of memberOf) {
		db.prepare(`INSERT INTO scope_memberships(scope_id,device_id,role,status,membership_epoch,updated_at)
			VALUES (?,?,'member','active',1,?)`).run(scopeId, store.deviceId, STAMP);
	}
	await refreshTestScopeRows(db, {}, { keysDir: join(dir, "keys") });
	await recordInGroup(GROUP, records);
}

async function recordInGroup(groupId: string, records: Record<string, string>) {
	await refreshProjectSpaceCache(
		db,
		{ coordinatorId: COORDINATOR, groupId },
		async ({ nonce }) => ({
			version: 1,
			// The coordinator answers with the records of every Space this test names.
			scope_ids: [...new Set(Object.values(records))],
			records: Object.entries(records).map(([project_name, scope_id], index) => ({
				project_name,
				scope_id,
				approved_remotes: [APPROVED],
				revision: index + 1,
			})),
			changes: [],
			complete: true,
			request_nonce: nonce,
		}),
	);
}

const file = (evidence: SessionProjectEvidence, config = CONFIG) =>
	fileByProjectRecord(db, {
		session: evidence,
		canWrite: (scopeId) => store.isScopeWritable(scopeId),
		isRefused: () => false,
		config,
	});

describe("approvedRemoteForm", () => {
	it.each([
		["git@example.test:team/garden-api.git", APPROVED],
		["https://user@Example.test/team/garden-api.git", APPROVED],
		["ssh://git@example.test:2222/team/garden-api/", "example.test:2222/team/garden-api"],
		["file:///srv/git/garden-api", null],
		["/home/dev/garden-api", null],
		["git@example.test:/team/garden-api.git", APPROVED],
		["C:/work/garden-api", null],
		["", null],
	])("turns %s into %s", (identity, expected) => {
		expect(approvedRemoteForm(identity)).toBe(expected);
	});
});

describe("sessionProjectNameSource", () => {
	it.each([
		["a recorded choice", session({ metadataJson: chosen, project: "renamed" }), "chosen"],
		["the remote's name", session(), "remote"],
		["a name that is not the remote's", session({ project: "garden" }), "folder"],
		["a checkout without a remote", session({ gitRemote: null }), "folder"],
		["no Project", session({ project: null }), null],
	])("reads %s", (_case, evidence, expected) => {
		expect(sessionProjectNameSource(evidence)).toBe(expected);
	});
});

/** A stored memory's evidence. Without `source` it was written before names were recorded. */
const stored = (
	overrides: {
		source?: string;
		identity?: string;
		gitRemote?: string | null;
		project?: string;
	} = {},
) => ({
	project: overrides.project ?? "garden",
	gitRemote: overrides.gitRemote ?? null,
	metadataJson: overrides.identity
		? JSON.stringify({ [REPOSITORY_IDENTITY_METADATA_KEY]: overrides.identity })
		: null,
	memoryMetadataJson: overrides.source
		? JSON.stringify({ [PROJECT_NAME_SOURCE_METADATA_KEY]: overrides.source })
		: "{}",
});

describe("memoryFilingCheck", () => {
	const record = { approvedRemotes: [APPROVED] };

	it.each([
		[
			"an older memory whose session identity is approved",
			stored({ identity: `git@example.test:team/garden-api.git` }),
			"passes",
		],
		[
			"an older memory whose session identity is another remote",
			stored({ identity: "git@example.test:fork/garden.git" }),
			"fails",
		],
		["an older memory with no session identity", stored(), "unknown"],
		[
			"an older memory whose identity is a local path",
			stored({ identity: "/home/dev/garden" }),
			"unknown",
		],
		// Capture leaves the column empty for some sessions with a remote, so it is no evidence.
		[
			"an older memory with only an approved git_remote column",
			stored({ gitRemote: `https://${APPROVED}.git` }),
			"unknown",
		],
		["a recorded chosen name", stored({ source: "chosen" }), "passes"],
		[
			"a recorded folder name",
			stored({ source: "folder", identity: `https://${APPROVED}` }),
			"fails",
		],
		[
			"a recorded remote name from an approved remote",
			stored({ source: "remote", gitRemote: `https://${APPROVED}`, project: "garden-api" }),
			"passes",
		],
	])("reads %s", (_case, evidence, expected) => {
		expect(memoryFilingCheck(record, evidence)).toBe(expected);
	});
});

describe("fileByProjectRecord", () => {
	it("leaves filing as it is when no coordinator is configured", async () => {
		await seed(["space-workshop"], { "garden-api": "space-workshop" });

		expect(file(session(), { syncCoordinatorUrl: "", syncCoordinatorGroups: [] } as never)).toBe(
			null,
		);
	});

	it.each([
		["a chosen name", session({ metadataJson: chosen, gitRemote: null }), "space-workshop"],
		["an approved remote", session(), "space-workshop"],
		[
			"a remote that is not approved",
			session({ gitRemote: "git@example.test:other/garden-api.git" }),
			LOCAL_DEFAULT_SCOPE_ID,
		],
		["a folder name", session({ gitRemote: null }), LOCAL_DEFAULT_SCOPE_ID],
		["no Project", session({ project: null }), LOCAL_DEFAULT_SCOPE_ID],
		[
			"a Project with no record",
			session({ metadataJson: chosen, project: "other" }),
			LOCAL_DEFAULT_SCOPE_ID,
		],
	])("files %s by the record", async (_case, evidence, expected) => {
		await seed(["space-workshop"], { "garden-api": "space-workshop" });

		expect(file(evidence)?.scopeId).toBe(expected);
	});

	it("keeps a folder name on this device even when its checkout has an approved remote", async () => {
		await seed(["space-workshop"], { garden: "space-workshop" });

		expect(file(session({ project: "garden" }))?.scopeId).toBe(LOCAL_DEFAULT_SCOPE_ID);
	});

	it("keeps a memory in Local only when a record names the review Space", async () => {
		await seed(["space-team"], { "garden-api": "legacy-shared-review" });
		const held = { scopeId: LOCAL_DEFAULT_SCOPE_ID, nameSource: "remote" };
		// This device may write to its own review, but no record may file a memory there.
		expect(store.isScopeWritable("legacy-shared-review")).toBe(true);
		expect(file(session())).toEqual(held);

		// Another group's record doesn't settle it, as when two groups name different Spaces.
		await recordInGroup("group-b", { "garden-api": "space-team" });
		const bothGroups = { ...CONFIG, syncCoordinatorGroups: [GROUP, "group-b"] };
		expect(file(session(), bothGroups)).toEqual(held);
	});

	it("keeps a memory on this device when it is not in the recorded Space", async () => {
		await seed(["space-personal"], { "garden-api": "space-workshop" });

		expect(file(session({ metadataJson: chosen }))?.scopeId).toBe(LOCAL_DEFAULT_SCOPE_ID);
	});
});

describe("filing and write authority", () => {
	beforeEach(() => {
		vi.stubEnv("CODEMEM_SYNC_COORDINATOR_URL", COORDINATOR);
		vi.stubEnv("CODEMEM_SYNC_COORDINATOR_GROUPS", GROUP);
	});

	const startGardenSession = () =>
		store.startSession({
			cwd: "/work/garden-api",
			project: "garden-api",
			gitRemote: `https://${APPROVED}.git`,
		});

	it("accepts a write the record allows when an old mapping row names a Space this device left", async () => {
		await seed(["space-workshop"], { "garden-api": "space-workshop" });
		db.prepare(
			`INSERT INTO project_scope_mappings(
			 workspace_identity, project_pattern, scope_id, priority, source, created_at, updated_at
			 ) VALUES (?, ?, 'space-left', 1000, 'user', ?, ?)`,
		).run("/work/garden-api", "/work/garden-api", STAMP, STAMP);

		const id = store.rememberForUser(startGardenSession(), "decision", "Record wins", "body");

		const row = db.prepare("SELECT scope_id FROM memory_items WHERE id = ?").get(id) as {
			scope_id: string;
		};
		expect(row.scope_id).toBe("space-workshop");
	});

	it("keeps a memory on this device when its signing key no longer matches its enrollment", async () => {
		await seed(["space-workshop"], { "garden-api": "space-workshop" });
		openStore("a-different-runtime-key");

		const id = store.rememberForUser(startGardenSession(), "decision", "Key changed", "body");

		const row = db.prepare("SELECT scope_id FROM memory_items WHERE id = ?").get(id) as {
			scope_id: string;
		};
		expect(row.scope_id).toBe(LOCAL_DEFAULT_SCOPE_ID);
	});
});

describe("remember", () => {
	it("files by the record instead of this device's mapping rows and keeps the name source", async () => {
		vi.stubEnv("CODEMEM_SYNC_COORDINATOR_URL", COORDINATOR);
		vi.stubEnv("CODEMEM_SYNC_COORDINATOR_GROUPS", GROUP);
		await seed(["space-workshop", "space-personal"], { "garden-api": "space-workshop" });
		db.prepare(
			`INSERT INTO project_scope_mappings(
			 workspace_identity, project_pattern, scope_id, priority, source, created_at, updated_at
			 ) VALUES (?, ?, 'space-personal', 1000, 'user', ?, ?)`,
		).run("/work/garden-api", "/work/garden-api", STAMP, STAMP);
		const sessionId = store.startSession({
			cwd: "/work/garden-api",
			project: "garden-api",
			gitRemote: `https://${APPROVED}.git`,
		});

		const id = store.remember(sessionId, "decision", "Use the record", "body", 0.5);

		const row = db
			.prepare("SELECT scope_id, metadata_json FROM memory_items WHERE id = ?")
			.get(id) as { scope_id: string; metadata_json: string };
		expect(row.scope_id).toBe("space-workshop");
		expect(JSON.parse(row.metadata_json)[PROJECT_NAME_SOURCE_METADATA_KEY]).toBe("remote");
	});
});

it("saves the same title again in the same session after its Project went to another Space", async () => {
	vi.stubEnv("CODEMEM_SYNC_COORDINATOR_URL", COORDINATOR);
	vi.stubEnv("CODEMEM_SYNC_COORDINATOR_GROUPS", GROUP);
	await seed(["space-workshop", "space-garden"], { "garden-api": "space-workshop" });
	const sessionId = store.startSession({
		cwd: "/work/garden-api",
		project: "garden-api",
		gitRemote: `https://${APPROVED}.git`,
	});
	const save = () => store.remember(sessionId, "decision", "Watering", "Twice a week.", 0.5);
	const first = save();
	db.exec("UPDATE project_space_records SET scope_id = 'space-garden'");

	const second = save();

	expect(second).not.toBe(first);
	expect(save()).toBe(second);
	expect(db.prepare("SELECT scope_id FROM memory_items ORDER BY id").pluck().all()).toEqual([
		"space-workshop",
		"space-garden",
	]);
});

describe("filing while a group refuses this device", () => {
	const OTHER_GROUP = "group-b";
	const WAYS = ["remember", "rememberForUser"] as const;

	/** `group-a` records the Project in one Space and `group-b` in another. This device is in both. */
	beforeEach(async () => {
		vi.stubEnv("CODEMEM_SYNC_COORDINATOR_URL", COORDINATOR);
		vi.stubEnv("CODEMEM_SYNC_COORDINATOR_GROUPS", GROUP);
		db.prepare(`INSERT INTO replication_scopes
			(scope_id,label,kind,authority_type,coordinator_id,group_id,membership_epoch,status,created_at,updated_at)
			VALUES ('space-other', 'Other', 'team', 'coordinator', ?, ?, 1, 'active', ?, ?)`).run(
			COORDINATOR,
			OTHER_GROUP,
			STAMP,
			STAMP,
		);
		await seed(["space-workshop", "space-other"], { "garden-api": "space-workshop" });
		await recordInGroup(OTHER_GROUP, { "garden-api": "space-other" });
	});

	const start = () =>
		store.startSession({
			cwd: "/work/garden-api",
			project: "garden-api",
			gitRemote: `https://${APPROVED}.git`,
		});

	/** The Space that a new memory of the Project is filed in. */
	function capture(way: (typeof WAYS)[number], sessionId = start()) {
		const id = store[way](sessionId, "decision", "Watering", "Twice a week in summer.");
		return db.prepare("SELECT scope_id FROM memory_items WHERE id = ?").pluck().get(id);
	}
	const refuse = () => refuseDevice(store, { coordinatorId: COORDINATOR, groupId: GROUP });

	it.each(WAYS)("%s keeps the memory in Local only until the refusal ends", (way) => {
		expect(capture(way)).toBe("space-workshop");
		refuse();
		expect(capture(way)).toBe(LOCAL_DEFAULT_SCOPE_ID);
		db.exec("DELETE FROM space_read_denials");
		expect(capture(way)).toBe("space-workshop");
	});

	it.each(WAYS)("%s doesn't use the Space that another group records instead", (way) => {
		vi.stubEnv("CODEMEM_SYNC_COORDINATOR_GROUPS", `${GROUP},${OTHER_GROUP}`);
		refuse();
		expect(capture(way)).toBe(LOCAL_DEFAULT_SCOPE_ID);
	});

	it("follows the other group once the refusing one isn't in the settings any more", () => {
		vi.stubEnv("CODEMEM_SYNC_COORDINATOR_GROUPS", OTHER_GROUP);
		refuse();
		expect(capture("rememberForUser")).toBe("space-other");
	});

	it("doesn't count the record of a Space that this device wasn't in before the refusal", () => {
		vi.stubEnv("CODEMEM_SYNC_COORDINATOR_GROUPS", `${GROUP},${OTHER_GROUP}`);
		db.exec("UPDATE scope_memberships SET status = 'revoked' WHERE scope_id = 'space-workshop'");
		refuse();
		expect(capture("rememberForUser")).toBe("space-other");
	});

	it.each(WAYS)("%s saves the same title again in the same session, now in Local only", (way) => {
		const sessionId = start();
		const rows = () =>
			db.prepare("SELECT * FROM memory_items WHERE scope_id = 'space-workshop'").all();
		expect(capture(way, sessionId)).toBe("space-workshop");
		const before = rows();
		refuse();
		expect(capture(way, sessionId)).toBe(LOCAL_DEFAULT_SCOPE_ID);
		expect(capture(way, sessionId)).toBe(LOCAL_DEFAULT_SCOPE_ID);
		expect(rows()).toEqual(before);
		// Only one memory of a session can hold the title's key.
		const hasKey = db.prepare("SELECT dedup_key IS NOT NULL FROM memory_items ORDER BY id");
		expect(hasKey.pluck().all()).toEqual([1, 0]);
	});

	/** Saves a title before and after the refusal, and returns the memory in Local only. */
	function captureTwice() {
		const sessionId = start();
		capture("rememberForUser", sessionId);
		refuse();
		capture("rememberForUser", sessionId);
		return Number(db.prepare("SELECT MAX(id) FROM memory_items").pluck().get());
	}

	it("still knows after the title key was filled in that such a memory was forgotten", () => {
		const id = captureTwice();
		vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 1000 });
		expect(store.forgetForUser(id)).toBe(true);
		vi.setSystemTime(Date.now() + 1000);
		expect(backfillMemoryDedupKeys(db).updated).toBe(1);
		vi.useRealTimers();
		const written = () => db.prepare("SELECT total_changes()").pluck().get();
		const before = written();
		expect(store.forgetForUser(id)).toBe(true);
		expect(written()).toBe(before);
	});

	it("returns no title key, which would tell of the memory in the refused Space", () => {
		const id = captureTwice();
		const { memory_items } = exportMemories({ dbPath: join(dir, "mem.sqlite"), allProjects: true });
		const read = { one: [store.get(id)], recent: store.recent(5), memory_items };
		const around = store.timeline(null, id, 5, 5);
		for (const rows of [...Object.values(read), around]) {
			expect(rows).toContainEqual(expect.objectContaining({ id }));
			expect(JSON.stringify(rows)).not.toContain("dedup_key");
		}
	});

	it.each([
		["remember", "is in the settings"],
		["rememberForUser", "is in the settings"],
		["rememberForUser", "is left in the settings after the first check"],
	] as const)("%s saves nothing in the refused Space when no coordinator %s", (way, when) => {
		db.prepare(`INSERT INTO project_scope_mappings(workspace_identity, project_pattern, scope_id,
			priority, source, created_at, updated_at)
			VALUES ('/work/garden-api', '/work/garden-api', 'space-workshop', 100, 'user', ?, ?)`).run(
			STAMP,
			STAMP,
		);
		const removeCoordinator = () => {
			vi.stubEnv("CODEMEM_SYNC_COORDINATOR_URL", "");
			vi.stubEnv("CODEMEM_SYNC_COORDINATOR_GROUPS", "");
		};
		if (when === "is in the settings") removeCoordinator();
		expect(capture(way)).toBe("space-workshop");
		refuse();
		const internals = store as unknown as { assertSessionScopeWritable(...args: unknown[]): void };
		const check = internals.assertSessionScopeWritable.bind(store);
		vi.spyOn(internals, "assertSessionScopeWritable").mockImplementation((...args) => {
			check(...args);
			removeCoordinator();
		});
		expect(() => capture(way)).toThrow("unauthorized_scope");
		expect(db.prepare("SELECT COUNT(*) FROM memory_items").pluck().get()).toBe(1);
	});
});
