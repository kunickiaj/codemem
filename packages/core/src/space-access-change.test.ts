import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	analyzeProjectScopeMappingChangeGuardrails,
	upsertProjectScopeSettingsMapping,
} from "./project-scope-settings.js";
import {
	recordTestLocalIdentity,
	refreshTestScopeRows,
} from "./scope-membership-cache-test-fixtures.js";
import { LOCAL_DEFAULT_SCOPE_ID } from "./scope-resolution.js";
import { describeSpaceAccessChange, spaceAccessChange } from "./space-access-change.js";
import { setPeerProjectFilter } from "./sync-discovery.js";
import { effectiveSyncProjectFilters, syncProjectAllowedByFilters } from "./sync-replication.js";
import { initTestSchema, insertTestPeer } from "./test-utils.js";

const NOW = "2026-12-10T00:00:00Z";
const SELF = "device-self";
const REMOTE = "https://git.example.invalid/exampleco/api.git";

let db: InstanceType<typeof Database>;

beforeEach(() => {
	db = new Database(":memory:");
	initTestSchema(db);
	recordTestLocalIdentity(db, SELF);
});

afterEach(() => db.close());

/**
 * A Space with this device and the named peers as active members. A coordinator manages it
 * by default. The rows alone are memberships sync can't prove yet: `proveMemberships` gives
 * them the retained coordinator proof that sync requires.
 */
function seedSpace(
	scopeId: string,
	label: string,
	peers: Record<string, string | null>,
	authorityType = "coordinator",
): void {
	db.prepare(
		`INSERT INTO replication_scopes(
			scope_id, label, kind, authority_type, coordinator_id, group_id,
			membership_epoch, status, created_at, updated_at
		 ) VALUES (?, ?, 'team', ?, 'server-a', 'group-a', 1, 'active', ?, ?)`,
	).run(scopeId, label, authorityType, NOW, NOW);
	const addMember = db.prepare(
		`INSERT INTO scope_memberships(
			scope_id, device_id, role, status, membership_epoch, coordinator_id, group_id, updated_at
		 ) VALUES (?, ?, 'member', 'active', 1, 'server-a', 'group-a', ?)`,
	);
	addMember.run(scopeId, SELF, NOW);
	for (const [deviceId, name] of Object.entries(peers)) {
		addMember.run(scopeId, deviceId, NOW);
		insertTestPeer(db, deviceId);
		db.prepare("UPDATE sync_peers SET name = ? WHERE peer_device_id = ?").run(name, deviceId);
	}
}

/** Gives every membership seeded so far its retained coordinator proof. */
const proveMemberships = () => refreshTestScopeRows(db);

describe("directional Project filters in the Space preview", () => {
	const target = "device-target";
	const relay = "device-relay";
	const projectName = "garden";
	const move = {
		fromScopeId: "space-a",
		toScopeId: "space-b",
		memoryCount: 1,
		privateMemoryCount: 0,
		projectName,
	};
	/** The members this device's own sync filters never send the Project to. */
	const filteredOut = (members: string[]) =>
		members.filter(
			(member) =>
				!syncProjectAllowedByFilters(projectName, effectiveSyncProjectFilters(db, member)),
		);

	it("excludes a blocked recipient when the author is the only sender", async () => {
		seedSpace("space-a", "A", {});
		seedSpace("space-b", "B", { [target]: "target" });
		await proveMemberships();
		setPeerProjectFilter(db, target, { include: null, exclude: [projectName] });
		expect(filteredOut([target])).toEqual([target]);
		expect(spaceAccessChange(db, { ...move, projectName: "other" }).gaining_devices).toHaveLength(
			1,
		);
		expect(spaceAccessChange(db, move).gaining_devices).toEqual([]);
	});

	it("does not blame forwarding when memory visibility differs from Space membership", async () => {
		seedSpace("space-a", "A", {});
		seedSpace("space-b", "B", { [target]: "target" });
		await proveMemberships();
		setPeerProjectFilter(db, target, { include: null, exclude: [projectName] });
		const change = spaceAccessChange(db, { ...move, reachDiffers: true });
		expect(describeSpaceAccessChange(change, { from: "A", to: "B" })).toContain(
			"can't tell which devices receive",
		);
	});

	it("does not claim a known audience when a new sender could forward to a filtered member", async () => {
		seedSpace("space-a", "A", { [target]: "target" });
		seedSpace("space-b", "B", { [target]: "target", [relay]: "relay" });
		await proveMemberships();
		setPeerProjectFilter(db, target, { include: ["other"], exclude: null });
		expect(filteredOut([target, relay])).toEqual([target]);

		// Only the second sender knows its outgoing filters. The preview reads the author's store.
		const second = new Database(":memory:");
		try {
			initTestSchema(second);
			recordTestLocalIdentity(second, relay);
			insertTestPeer(second, target);
			insertTestPeer(second, SELF);
			setPeerProjectFilter(second, SELF, { include: null, exclude: [projectName] });
			const secondFilteredOut = [SELF, target].filter(
				(member) =>
					!syncProjectAllowedByFilters(projectName, effectiveSyncProjectFilters(second, member)),
			);
			expect(secondFilteredOut).toEqual([SELF]);
			const change = spaceAccessChange(db, move);
			expect(change.recipients_known).toBe(false);
			expect(describeSpaceAccessChange(change, { from: "A", to: "B" })).toContain(
				"Review whether another device can forward",
			);
		} finally {
			second.close();
		}
	});
});

describe("who gains and stops receiving memories between two Spaces", () => {
	it("lists the devices that are in one Space and not the other", async () => {
		seedSpace("space-work", "Work", { "device-laptop": "laptop", "device-shared": "shared" });
		seedSpace("space-home", "Home", { "device-pi": "pi", "device-shared": "shared" });
		await proveMemberships();

		const change = spaceAccessChange(db, {
			fromScopeId: "space-work",
			toScopeId: "space-home",
			memoryCount: 12,
		});

		expect(change).toEqual({
			from_scope_id: "space-work",
			to_scope_id: "space-home",
			memory_count: 12,
			private_memory_count: null,
			gaining_devices: [{ device_id: "device-pi", name: "pi" }],
			losing_devices: [{ device_id: "device-laptop", name: "laptop" }],
			shared_with_others: true,
			members_known: true,
			recipients_known: true,
		});
		expect(describeSpaceAccessChange(change, { from: "Work", to: "Home" })).toBe(
			"12 memories this device wrote move from Work to Home. pi will receive them. laptop stops receiving them. Copies already on that device stay.",
		);
	});

	it("says nobody's access changes when both Spaces have the same members", async () => {
		seedSpace("space-a", "A", { "device-pi": "pi" });
		seedSpace("space-b", "B", { "device-pi": "pi" });
		await proveMemberships();

		const change = spaceAccessChange(db, {
			fromScopeId: "space-a",
			toScopeId: "space-b",
			memoryCount: 1,
		});

		expect(change.gaining_devices).toEqual([]);
		expect(change.losing_devices).toEqual([]);
		expect(describeSpaceAccessChange(change, { from: "A", to: "B" })).toBe(
			"1 memory this device wrote moves from A to B. The same devices receive both.",
		);
	});

	it("lists every other member when memories leave this device for a Space", async () => {
		seedSpace("space-home", "Home", { "device-pi": "pi", "device-nas": null });
		await proveMemberships();

		const change = spaceAccessChange(db, {
			fromScopeId: LOCAL_DEFAULT_SCOPE_ID,
			toScopeId: "space-home",
		});

		expect(change.members_known).toBe(true);
		expect(change.gaining_devices.map((device) => device.device_id)).toEqual([
			"device-nas",
			"device-pi",
		]);
		// A peer with no recorded name is shown by the start of its ID.
		expect(describeSpaceAccessChange(change, { from: "Local", to: "Home" })).toBe(
			"Any memories this device wrote move from Local to Home. device-n and pi will receive the ones that are not private.",
		);
	});

	it("does not claim the lists are complete without a member list for a shared Space", async () => {
		seedSpace("space-home", "Home", { "device-pi": "pi" });
		await proveMemberships();
		db.prepare(
			`INSERT INTO replication_scopes(
				scope_id, label, kind, authority_type, membership_epoch, status, created_at, updated_at
			 ) VALUES ('space-unseen', 'Unseen', 'team', 'coordinator', 1, 'active', ?, ?)`,
		).run(NOW, NOW);

		const change = spaceAccessChange(db, {
			fromScopeId: "space-home",
			toScopeId: "space-unseen",
			memoryCount: 3,
		});

		expect(change.members_known).toBe(false);
		expect(describeSpaceAccessChange(change, { from: "Home", to: "Unseen" })).toContain(
			"This device can't tell who receives one of these Spaces",
		);
	});

	it("does not treat a Space it has no record of as private", () => {
		const change = spaceAccessChange(db, {
			fromScopeId: LOCAL_DEFAULT_SCOPE_ID,
			toScopeId: "space-never-seen",
		});

		expect(change.members_known).toBe(false);
	});

	it("says no other device is involved when both Spaces stay on this device", () => {
		db.prepare(
			`INSERT INTO replication_scopes(
				scope_id, label, kind, authority_type, membership_epoch, status, created_at, updated_at
			 ) VALUES ('space-mine', 'Mine', 'user', 'local', 1, 'active', ?, ?)`,
		).run(NOW, NOW);

		const change = spaceAccessChange(db, {
			fromScopeId: LOCAL_DEFAULT_SCOPE_ID,
			toScopeId: "space-mine",
			memoryCount: 2,
		});

		expect(describeSpaceAccessChange(change, { from: "Local", to: "Mine" })).toBe(
			"2 memories this device wrote move from Local to Mine. No other device receives either Space.",
		);
	});
});

describe("which devices count as members of a Space", () => {
	it("leaves out a member whose membership is revoked or older than the Space requires", async () => {
		seedSpace("space-home", "Home", {
			"device-pi": "pi",
			"device-old": "old",
			"device-gone": "gone",
		});
		await proveMemberships();
		db.prepare(
			"UPDATE scope_memberships SET status = 'revoked' WHERE scope_id = 'space-home' AND device_id = 'device-gone'",
		).run();
		db.prepare(
			"UPDATE scope_memberships SET membership_epoch = 0 WHERE scope_id = 'space-home' AND device_id = 'device-old'",
		).run();

		const change = spaceAccessChange(db, {
			fromScopeId: LOCAL_DEFAULT_SCOPE_ID,
			toScopeId: "space-home",
		});

		expect(change.gaining_devices).toEqual([{ device_id: "device-pi", name: "pi" }]);
	});

	it("counts a member this device can't prove yet as one that will receive", async () => {
		seedSpace("space-home", "Home", { "device-pi": "pi" });
		await proveMemberships();
		// Listed by the coordinator since the last refresh, so no proof is retained yet.
		seedSpace("space-next", "Next", { "device-pi": "pi", "device-new": "new" });

		const change = spaceAccessChange(db, { fromScopeId: "space-home", toScopeId: "space-next" });

		expect(change.gaining_devices).toEqual([{ device_id: "device-new", name: "new" }]);
		expect(change.losing_devices).toEqual([]);
	});

	it("reports a device as gaining when its old membership was never proven", async () => {
		seedSpace("space-home", "Home", { "device-laptop": "laptop" });
		await proveMemberships();
		// A row sync never acted on: the laptop did not receive this Space.
		seedSpace("space-work", "Work", { "device-laptop": "laptop" });

		const change = spaceAccessChange(db, { fromScopeId: "space-work", toScopeId: "space-home" });

		expect(change.gaining_devices).toEqual([{ device_id: "device-laptop", name: "laptop" }]);
	});

	it("ignores a membership row with a blank device ID", async () => {
		seedSpace("space-home", "Home", { "device-pi": "pi" });
		await proveMemberships();
		db.prepare(
			`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch, updated_at)
			 VALUES ('space-home', ' ', 'member', 'active', 1, ?)`,
		).run(NOW);

		const change = spaceAccessChange(db, {
			fromScopeId: LOCAL_DEFAULT_SCOPE_ID,
			toScopeId: "space-home",
		});

		expect(change.gaining_devices).toEqual([{ device_id: "device-pi", name: "pi" }]);
	});

	it("lists nobody for a Space whose kind never syncs with other devices", async () => {
		seedSpace("space-home", "Home", { "device-pi": "pi" });
		seedSpace("space-manual", "Manual", { "device-nas": "nas" }, "manual");
		await proveMemberships();

		const change = spaceAccessChange(db, { fromScopeId: "space-home", toScopeId: "space-manual" });

		expect(change.gaining_devices).toEqual([]);
		expect(change.losing_devices).toEqual([{ device_id: "device-pi", name: "pi" }]);
		expect(change.members_known).toBe(true);
	});

	it("shortens a long list of devices", async () => {
		seedSpace("space-big", "Big", { d1: "one", d2: "two", d3: "three", d4: "four" });
		await proveMemberships();

		const change = spaceAccessChange(db, {
			fromScopeId: LOCAL_DEFAULT_SCOPE_ID,
			toScopeId: "space-big",
			memoryCount: 1500,
		});

		expect(describeSpaceAccessChange(change, { from: "Local", to: "Big" })).toBe(
			"1,500 memories this device wrote move from Local to Big. one, two and 2 more will receive them.",
		);
	});
});

describe("the local scope on a store that never used a coordinator", () => {
	function seedLocalSpace(): void {
		db.prepare(
			`INSERT INTO replication_scopes(
				scope_id, label, kind, authority_type, membership_epoch, status, created_at, updated_at
			 ) VALUES ('space-mine', 'Mine', 'user', 'local', 1, 'active', ?, ?)`,
		).run(NOW, NOW);
	}

	it("can reach a device paired directly, so who receives it is not known", () => {
		seedLocalSpace();
		insertTestPeer(db, "device-pi");

		const change = spaceAccessChange(db, {
			fromScopeId: "space-mine",
			toScopeId: LOCAL_DEFAULT_SCOPE_ID,
			memoryCount: 2,
		});

		expect(change.members_known).toBe(false);
		expect(describeSpaceAccessChange(change, { from: "Mine", to: "Local" })).toBe(
			"2 memories this device wrote move from Mine to Local. This device can't tell who receives one of these Spaces, so other devices can be affected.",
		);
	});

	it("stays on this device when nothing is paired", () => {
		seedLocalSpace();

		const change = spaceAccessChange(db, {
			fromScopeId: "space-mine",
			toScopeId: LOCAL_DEFAULT_SCOPE_ID,
		});

		expect(change.members_known).toBe(true);
		expect(change.shared_with_others).toBe(false);
	});
});

function seedProjectMemories(count: number, scopeId = LOCAL_DEFAULT_SCOPE_ID): void {
	const session = db
		.prepare(
			`INSERT INTO sessions(started_at, cwd, project, git_remote, git_branch, user, tool_version)
				 VALUES (?, '/workspace/exampleco/api', 'api', ?, 'main', 'test-user', 'test')`,
		)
		.run(NOW, REMOTE);
	const insert = db.prepare(
		`INSERT INTO memory_items(
				session_id, kind, title, body_text, created_at, updated_at, visibility,
				origin_device_id, active, metadata_json, project, scope_id, import_key
			 ) VALUES (?, 'discovery', 'Fixture', 'Body', ?, ?, 'shared', ?, 1, '{}', 'api', ?, ?)`,
	);
	for (let index = 0; index < count; index += 1) {
		insert.run(session.lastInsertRowid, NOW, NOW, SELF, scopeId, `key:${scopeId}:${index}`);
	}
}

it.each(["api", "garden"])(
	"checks the session Project used by snapshot delivery when excluding %s",
	async (excluded) => {
		seedSpace("space-home", "Home", { "device-pi": "pi" });
		await proveMemberships();
		seedProjectMemories(1);
		db.prepare("UPDATE memory_items SET project = 'garden'").run();
		setPeerProjectFilter(db, "device-pi", { include: null, exclude: [excluded] });
		const analysis = analyzeProjectScopeMappingChangeGuardrails(db, {
			deviceId: SELF,
			workspace_identity: REMOTE,
			project_pattern: "api",
			scope_id: "space-home",
		});
		const preview = analysis.warnings[0]?.access_changes?.[0];
		if (excluded === "garden") {
			expect(preview?.gaining_devices).toEqual([{ device_id: "device-pi", name: "pi" }]);
			return;
		}
		expect(preview).toMatchObject({
			filtered_devices: [{ device_id: "device-pi", name: "pi" }],
			gaining_devices: [],
			recipients_known: true,
		});
	},
);

describe("the check before a Project changes Space", () => {
	it("reports how many memories move and which devices will receive them", async () => {
		seedSpace("space-home", "Home", { "device-pi": "pi" });
		await proveMemberships();
		seedProjectMemories(3);

		const analysis = analyzeProjectScopeMappingChangeGuardrails(db, {
			deviceId: SELF,
			workspace_identity: REMOTE,
			project_pattern: "api",
			scope_id: "space-home",
		});

		expect(analysis.warnings).toEqual([
			expect.objectContaining({
				code: "scope_reassignment_old_copies",
				previous_scope_id: LOCAL_DEFAULT_SCOPE_ID,
				scope_id: "space-home",
				requires_confirmation: true,
				access_changes: [
					{
						from_scope_id: LOCAL_DEFAULT_SCOPE_ID,
						to_scope_id: "space-home",
						memory_count: 3,
						private_memory_count: 0,
						gaining_devices: [{ device_id: "device-pi", name: "pi" }],
						losing_devices: [],
						shared_with_others: true,
						members_known: true,
						recipients_known: true,
					},
				],
			}),
		]);
		expect(analysis.warnings[0]?.message).toMatch(
			/^3 memories this device wrote move from .+ to Home\. pi will receive them\.$/,
		);
		// The check only reads.
		expect(db.prepare("SELECT COUNT(*) FROM project_scope_mappings").pluck().get()).toBe(0);
	});

	it("keeps every move when memories from two Spaces end in the same one", async () => {
		seedSpace("space-work", "Work", { "device-laptop": "laptop" });
		seedSpace("space-home", "Home", { "device-laptop": "laptop", "device-pi": "pi" });
		await proveMemberships();
		seedProjectMemories(2);
		seedProjectMemories(5, "space-work");

		const analysis = analyzeProjectScopeMappingChangeGuardrails(db, {
			deviceId: SELF,
			workspace_identity: REMOTE,
			project_pattern: "api",
			scope_id: "space-home",
		});

		expect(analysis.warnings).toHaveLength(1);
		const moves = analysis.warnings[0]?.access_changes ?? [];
		expect(
			moves.map((move) => [
				move.from_scope_id,
				move.memory_count,
				move.gaining_devices.map((device) => device.name),
			]),
		).toEqual([
			[LOCAL_DEFAULT_SCOPE_ID, 2, ["laptop", "pi"]],
			["space-work", 5, ["pi"]],
		]);
		expect(analysis.warnings[0]?.message).toContain("laptop and pi will receive them.");
		expect(analysis.warnings[0]?.message).toContain("5 memories this device wrote move from Work");
	});

	it("counts the memories that saving the change then moves", async () => {
		seedSpace("space-home", "Home", { "device-pi": "pi" });
		await proveMemberships();
		seedProjectMemories(4);
		const change = {
			deviceId: SELF,
			workspace_identity: REMOTE,
			project_pattern: "api",
			scope_id: "space-home",
		};

		const counted = analyzeProjectScopeMappingChangeGuardrails(db, change).warnings[0]
			?.access_changes?.[0]?.memory_count;
		upsertProjectScopeSettingsMapping(db, change);

		const moved = db
			.prepare("SELECT COUNT(*) FROM memory_items WHERE scope_id = 'space-home'")
			.pluck()
			.get();
		expect(counted).toBe(4);
		expect(moved).toBe(4);
	});
});
