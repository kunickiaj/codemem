import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { seedEarlierProjectMapping } from "./earlier-project-mapping-test-fixtures.js";
import {
	analyzeProjectScopeMappingChangeGuardrails,
	analyzeProjectScopeMappingDeletionGuardrails,
	deleteProjectScopeSettingsMapping,
} from "./project-scope-settings.js";
import {
	recordTestLocalIdentity,
	refreshTestScopeRows,
} from "./scope-membership-cache-test-fixtures.js";
import { LOCAL_DEFAULT_SCOPE_ID } from "./scope-resolution.js";
import {
	describeSpaceAccessChange,
	type SpaceAccessChange,
	spaceAccessChange,
} from "./space-access-change.js";
import { initTestSchema, insertTestPeer } from "./test-utils.js";

const NOW = "2026-12-11T00:00:00Z";
const SELF = "device-self";
const ACTOR = "actor-author";
const PERSONAL = `personal:${ACTOR}`;
const REMOTE = "https://git.example.invalid/exampleco/api.git";

let db: InstanceType<typeof Database>;

beforeEach(() => {
	db = new Database(":memory:");
	initTestSchema(db);
	recordTestLocalIdentity(db, SELF);
});

afterEach(() => db.close());

/** A coordinator-managed Space with this device and the named devices as active members. */
function seedSpace(scopeId: string, label: string, devices: readonly string[]): void {
	db.prepare(
		`INSERT INTO replication_scopes(
			scope_id, label, kind, authority_type, coordinator_id, group_id,
			membership_epoch, status, created_at, updated_at
		 ) VALUES (?, ?, 'team', 'coordinator', 'server-a', 'group-a', 1, 'active', ?, ?)`,
	).run(scopeId, label, NOW, NOW);
	const addMember = db.prepare(
		`INSERT INTO scope_memberships(
			scope_id, device_id, role, status, membership_epoch, coordinator_id, group_id, updated_at
		 ) VALUES (?, ?, 'member', 'active', 1, 'server-a', 'group-a', ?)`,
	);
	addMember.run(scopeId, SELF, NOW);
	for (const deviceId of devices) {
		addMember.run(scopeId, deviceId, NOW);
		if (!db.prepare("SELECT 1 FROM sync_peers WHERE peer_device_id = ?").get(deviceId)) {
			insertTestPeer(db, deviceId);
			db.prepare("UPDATE sync_peers SET name = ? WHERE peer_device_id = ?").run(deviceId, deviceId);
		}
	}
}

/** A change that moves five memories, two of them private, between two Spaces whose members are known. */
function change(fields: Partial<SpaceAccessChange>): SpaceAccessChange {
	return {
		from_scope_id: "a",
		to_scope_id: "b",
		memory_count: 5,
		private_memory_count: 2,
		gaining_devices: [],
		losing_devices: [],
		shared_with_others: true,
		members_known: true,
		recipients_known: true,
		...fields,
	};
}
const pi = { device_id: "pi", name: "pi" };
const laptop = { device_id: "laptop", name: "laptop" };
const describeChange = (fields: Partial<SpaceAccessChange>) =>
	describeSpaceAccessChange(change(fields), { from: "A", to: "B" });

describe("what the check says when some memories are private", () => {
	it("says how many are private and that devices receive the shared ones", () => {
		expect(describeChange({ gaining_devices: [pi, laptop] })).toBe(
			"5 memories this device wrote move from A to B, 2 of them private. pi and laptop will receive the 3 shared ones.",
		);
	});

	it("names a single shared memory in the singular", () => {
		expect(describeChange({ memory_count: 3, gaining_devices: [laptop] })).toBe(
			"3 memories this device wrote move from A to B, 2 of them private. laptop will receive the 1 shared one.",
		);
	});

	it("says a device stops receiving the shared ones", () => {
		expect(describeChange({ losing_devices: [laptop] })).toBe(
			"5 memories this device wrote move from A to B, 2 of them private. laptop stops receiving the 3 shared ones. Copies already on that device stay.",
		);
	});

	it("keeps the sentence about unchanged members when some memories are shared", () => {
		expect(describeChange({})).toBe(
			"5 memories this device wrote move from A to B, 2 of them private. The same devices receive both.",
		);
	});

	it.each([
		["devices gain the Space", { gaining_devices: [pi, laptop] }],
		["a device loses the Space", { losing_devices: [laptop] }],
		["the same devices receive both Spaces", {}],
	])("says no other device receives them when all are private and %s", (_name, fields) => {
		expect(describeChange({ memory_count: 2, private_memory_count: 2, ...fields })).toBe(
			"2 private memories this device wrote move from A to B. No other device receives them.",
		);
	});

	it("says so in the singular for one private memory", () => {
		expect(
			describeChange({ memory_count: 1, private_memory_count: 1, gaining_devices: [pi] }),
		).toBe("1 private memory this device wrote moves from A to B. No other device receives it.");
	});

	it("keeps the plain wording when none are private", () => {
		expect(describeChange({ private_memory_count: 0, gaining_devices: [pi, laptop] })).toBe(
			"5 memories this device wrote move from A to B. pi and laptop will receive them.",
		);
	});

	it("leaves private memories out of what devices receive when nothing was counted", () => {
		expect(
			describeChange({ memory_count: null, private_memory_count: null, gaining_devices: [pi] }),
		).toBe(
			"Any memories this device wrote move from A to B. pi will receive the ones that are not private.",
		);
	});

	it("says it can't tell which devices receive the memories, and names none, when they do not follow the lists", () => {
		expect(
			describeChange({ recipients_known: false, gaining_devices: [pi], losing_devices: [laptop] }),
		).toBe(
			"5 memories this device wrote move from A to B, 2 of them private. This device can't tell which devices receive these memories.",
		);
	});

	it("says it can't tell when the members are not known, even if all are private", () => {
		expect(describeChange({ memory_count: 2, private_memory_count: 2, members_known: false })).toBe(
			"2 private memories this device wrote move from A to B. This device can't tell who receives one of these Spaces, so other devices can be affected.",
		);
	});
});

describe("spaceAccessChange with private memories", () => {
	it("never reports more private memories than memories", () => {
		seedSpace("space-home", "Home", ["device-pi"]);

		const result = spaceAccessChange(db, {
			fromScopeId: LOCAL_DEFAULT_SCOPE_ID,
			toScopeId: "space-home",
			memoryCount: 2,
			privateMemoryCount: 7,
		});

		expect(result.private_memory_count).toBe(2);
	});

	it("reports that the device lists do not say who receives a memory that does not follow them", async () => {
		seedSpace("space-home", "Home", ["device-pi"]);
		await refreshTestScopeRows(db);
		const move = { fromScopeId: LOCAL_DEFAULT_SCOPE_ID, toScopeId: "space-home", memoryCount: 2 };

		const follows = spaceAccessChange(db, move);
		const differs = spaceAccessChange(db, { ...move, reachDiffers: true });

		expect(follows).toMatchObject({ members_known: true, recipients_known: true });
		expect(differs).toMatchObject({ members_known: true, recipients_known: false });
	});
});

describe("the check before a Project changes Space counts private memories", () => {
	type Privacy = { visibility?: string | null; workspaceKind?: string | null; metadata?: object };

	function seedMemories(memories: readonly Privacy[]): void {
		const session = db
			.prepare(
				`INSERT INTO sessions(started_at, cwd, project, git_remote, git_branch, user, tool_version)
				 VALUES (?, '/workspace/exampleco/api', 'api', ?, 'main', 'test-user', 'test')`,
			)
			.run(NOW, REMOTE);
		const insert = db.prepare(
			`INSERT INTO memory_items(
				session_id, kind, title, body_text, created_at, updated_at, visibility, workspace_kind,
				actor_id, origin_device_id, active, metadata_json, project, scope_id, import_key
			 ) VALUES (?, 'discovery', 'Fixture', 'Body', ?, ?, ?, ?, ?, ?, 1, ?, 'api', ?, ?)`,
		);
		memories.forEach((memory, index) => {
			insert.run(
				session.lastInsertRowid,
				NOW,
				NOW,
				memory.visibility === undefined ? "shared" : memory.visibility,
				memory.workspaceKind ?? null,
				ACTOR,
				SELF,
				JSON.stringify(memory.metadata ?? {}),
				LOCAL_DEFAULT_SCOPE_ID,
				`key:${index}`,
			);
		});
	}

	async function check() {
		const analysis = analyzeProjectScopeMappingChangeGuardrails(db, {
			deviceId: SELF,
			workspace_identity: REMOTE,
			project_pattern: "api",
			scope_id: "space-home",
		});
		return analysis.warnings.find((warning) => warning.code === "scope_reassignment_old_copies");
	}

	it("counts each way sync treats a memory as private, and no shared one", async () => {
		seedSpace("space-home", "Home", ["device-pi", "device-laptop"]);
		seedSpace(PERSONAL, "Personal", ["device-pi"]);
		await refreshTestScopeRows(db);
		seedMemories([
			{ visibility: "shared" },
			{ visibility: null },
			{ visibility: "private" },
			{ visibility: "personal" },
			{ visibility: null, metadata: { visibility: "private" } },
			{ visibility: "shared", workspaceKind: "personal" },
		]);

		const warning = await check();

		expect(warning?.access_changes?.[0]).toMatchObject({
			memory_count: 6,
			private_memory_count: 4,
			members_known: true,
			gaining_devices: [{ device_id: "device-laptop" }, { device_id: "device-pi" }],
		});
		expect(warning?.message).toMatch(
			/^6 memories this device wrote move from .+ to Home, 4 of them private\. device-laptop and device-pi will receive the 2 shared ones\.$/,
		);
	});

	it("says nobody receives a Project whose memories are all private", async () => {
		seedSpace("space-home", "Home", ["device-laptop"]);
		await refreshTestScopeRows(db);
		seedMemories([{ visibility: "private" }, { visibility: "private" }]);

		const warning = await check();

		expect(warning?.message).toMatch(
			/^2 private memories this device wrote move from .+ to Home\. No other device receives them\.$/,
		);
	});

	const makeFirstMemoryShared = () =>
		db.prepare("UPDATE memory_items SET visibility = 'shared' WHERE import_key = 'key:0'").run();

	it("asks for a new confirmation when a private memory became shared after the check", async () => {
		seedSpace("space-home", "Home", ["device-laptop"]);
		await refreshTestScopeRows(db);
		seedMemories([{ visibility: "private" }, { visibility: "private" }]);
		const before = await check();
		const unchanged = await check();

		makeFirstMemoryShared();
		const after = await check();

		expect(before?.confirmation_token).toBeTruthy();
		expect(unchanged?.confirmation_token).toBe(before?.confirmation_token);
		expect(after?.message).toContain("device-laptop will receive the 1 shared one.");
		expect(after?.confirmation_token).not.toBe(before?.confirmation_token);
	});

	it("refuses to remove a Project's Space on a confirmation given before a private memory became shared", async () => {
		seedSpace("space-home", "Home", ["device-laptop"]);
		await refreshTestScopeRows(db);
		const mappingId = seedEarlierProjectMapping(db, {
			workspaceIdentity: REMOTE,
			projectPattern: "api",
			scopeId: "space-home",
		});
		seedMemories([{ visibility: "private" }, { visibility: "private" }]);
		db.prepare("UPDATE memory_items SET scope_id = 'space-home'").run();
		const [warning] = analyzeProjectScopeMappingDeletionGuardrails(db, mappingId, SELF);
		const confirmed = [warning?.confirmation_token ?? ""];

		makeFirstMemoryShared();
		const remove = () =>
			deleteProjectScopeSettingsMapping(db, mappingId, {
				deviceId: SELF,
				confirmedGuardrailTokens: confirmed,
			});

		expect(warning?.message).toMatch(/No other device receives them\.$/);
		expect(remove).toThrow("guardrail_confirmation_required");
		expect(db.prepare("SELECT DISTINCT scope_id FROM memory_items").pluck().all()).toEqual([
			"space-home",
		]);
	});
});
