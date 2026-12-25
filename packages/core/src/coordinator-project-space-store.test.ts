import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	BetterSqliteCoordinatorStore,
	connectCoordinator,
} from "./better-sqlite-coordinator-store.js";
import { sqliteD1 } from "./coordinator-auth-store-test-fixtures.js";
import {
	CoordinatorProjectSpaceError,
	PROJECT_SPACE_RECORDS_FEATURE,
	type ProjectSpaceSql,
	setProjectSpace,
} from "./coordinator-project-space-store.js";
import type { CoordinatorStore } from "./coordinator-store-contract.js";
import { D1CoordinatorStore } from "./d1-coordinator-store.js";
import { RESERVED_SPACES } from "./reserved-space-ids.js";

const GROUP = "group-a";
const CURRENT = { sync_features: [PROJECT_SPACE_RECORDS_FEATURE] };

let dir: string;
let closers: Array<() => void | Promise<void>>;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "codemem-project-space-"));
	closers = [];
});

afterEach(async () => {
	for (const close of closers) await close();
	rmSync(dir, { recursive: true, force: true });
});

const stores: Array<[string, () => CoordinatorStore]> = [
	[
		"SQLite",
		() => {
			const store = new BetterSqliteCoordinatorStore(join(dir, "coordinator.sqlite"));
			closers.push(() => store.close());
			return store;
		},
	],
	[
		"D1",
		() => {
			const db = connectCoordinator(join(dir, "d1.sqlite"));
			closers.push(() => db.close());
			return new D1CoordinatorStore(sqliteD1(db));
		},
	],
];

async function seed(store: CoordinatorStore, presence: Record<string, unknown> = CURRENT) {
	await store.createGroup(GROUP);
	for (const deviceId of ["laptop", "studio"]) {
		await store.enrollDevice(GROUP, {
			deviceId,
			fingerprint: (deviceId === "laptop" ? "1" : "2").repeat(64),
			publicKey: `${deviceId}-public-key`,
		});
		await store.upsertPresence({
			groupId: GROUP,
			deviceId,
			addresses: [],
			ttlS: 300,
			capabilities: presence,
		});
	}
	for (const [scopeId, deviceId] of [
		["space-personal", "laptop"],
		["space-workshop", "studio"],
	] as const) {
		await store.createScope({ scopeId, label: scopeId, groupId: GROUP, membershipEpoch: 1 });
		await store.grantScopeMembership({
			scopeId,
			deviceId,
			effectId: `grant:${scopeId}:${deviceId}`,
			membershipEpoch: 1,
		});
	}
}

function record(scopeId: string | null, effectId: string, approvedRemotes: string[] = []) {
	return {
		groupId: GROUP,
		projectName: "garden-api",
		scopeId,
		approvedRemotes,
		effectId,
		actorId: "docs-admin",
	};
}

async function refusal(promise: Promise<unknown>): Promise<string> {
	try {
		await promise;
	} catch (error) {
		if (error instanceof CoordinatorProjectSpaceError) return error.code;
		throw error;
	}
	throw new Error("expected a refusal");
}

describe.each(stores)("%s coordinator Project-to-Space records", (_name, open) => {
	it("records a Project's Space, moves it, and logs both changes in order", async () => {
		const store = open();
		await seed(store);

		const first = await store.setProjectSpace(
			record("space-personal", "effect-1", [
				"example.test/team/garden-api",
				"example.test/team/garden-api",
			]),
		);
		const moved = await store.setProjectSpace(
			record("space-workshop", "effect-2", ["example.test/team/garden-api"]),
		);

		expect(first).toMatchObject({
			revision: 1,
			from_scope_id: null,
			to_scope_id: "space-personal",
		});
		expect(first.approved_remotes).toEqual(["example.test/team/garden-api"]);
		expect(moved).toMatchObject({
			revision: 2,
			from_scope_id: "space-personal",
			to_scope_id: "space-workshop",
			actor_type: "admin",
			actor_id: "docs-admin",
		});
		expect(await store.listProjectSpaces(GROUP)).toMatchObject([
			{ project_name: "garden-api", scope_id: "space-workshop", revision: 2 },
		]);
		expect(await store.listProjectSpaces(GROUP, ["space-personal"])).toEqual([]);
		const oldSpace = await store.listProjectSpaceChanges({
			groupId: GROUP,
			scopeIds: ["space-personal"],
		});
		expect(oldSpace.map((change) => change.revision)).toEqual([1, 2]);
		expect(
			await store.listProjectSpaceChanges({
				groupId: GROUP,
				scopeIds: ["space-personal"],
				afterRevision: 1,
			}),
		).toMatchObject([{ effect_id: "effect-2" }]);
	});

	it("removes the record when a Project leaves every Space", async () => {
		const store = open();
		await seed(store);
		await store.setProjectSpace(record("space-personal", "effect-1"));

		const removed = await store.setProjectSpace(record(null, "effect-2"));

		expect(removed).toMatchObject({ from_scope_id: "space-personal", to_scope_id: null });
		expect(await store.listProjectSpaces(GROUP)).toEqual([]);
	});

	it("returns the original change when an effect id is replayed with the same request", async () => {
		const store = open();
		await seed(store);
		const first = await store.setProjectSpace(record("space-personal", "effect-1"));
		await store.setProjectSpace(record("space-workshop", "effect-2"));

		expect(await store.setProjectSpace(record("space-personal", "effect-1"))).toEqual(first);
		expect(await store.listProjectSpaces(GROUP)).toMatchObject([{ scope_id: "space-workshop" }]);
		expect(await refusal(store.setProjectSpace(record("space-workshop", "effect-1")))).toBe(
			"project_space_effect_conflict",
		);
	});

	it("refuses unknown Spaces, Spaces in another group, and deleting a record that doesn't exist", async () => {
		const store = open();
		await seed(store);
		await store.createGroup("group-b");
		await store.createScope({ scopeId: "space-elsewhere", label: "Elsewhere", groupId: "group-b" });

		expect(await refusal(store.setProjectSpace(record("space-missing", "effect-1")))).toBe(
			"project_space_scope_not_found",
		);
		expect(await refusal(store.setProjectSpace(record("space-elsewhere", "effect-2")))).toBe(
			"project_space_scope_not_found",
		);
		expect(await refusal(store.setProjectSpace(record(null, "effect-3")))).toBe(
			"project_space_unchanged",
		);
	});

	it("writes a new revision for the record it already has, so its Space's devices read it", async () => {
		const store = open();
		await seed(store);

		await store.setProjectSpace(record("space-personal", "effect-1"));
		await store.setProjectSpace(record("space-personal", "effect-2"));

		const changes = await store.listProjectSpaceChanges({
			groupId: GROUP,
			scopeIds: ["space-personal"],
		});
		expect(
			changes.map((change) => [change.revision, change.from_scope_id, change.to_scope_id]),
		).toEqual([
			[1, null, "space-personal"],
			[2, "space-personal", "space-personal"],
		]);
		expect((await store.listProjectSpaces(GROUP)).map((item) => item.revision)).toEqual([2]);
	});

	it("holds a change while a member of an affected Space has not reported record support", async () => {
		const store = open();
		await seed(store, { sync_features: ["older_feature"] });

		expect(await refusal(store.setProjectSpace(record("space-personal", "effect-1")))).toBe(
			"project_space_older_members",
		);
		await store.upsertPresence({
			groupId: GROUP,
			deviceId: "laptop",
			addresses: [],
			ttlS: 300,
			capabilities: CURRENT,
		});
		await store.setProjectSpace(record("space-personal", "effect-1"));

		// The old Space's members count too: studio has not upgraded.
		expect(await refusal(store.setProjectSpace(record("space-workshop", "effect-2")))).toBe(
			"project_space_older_members",
		);
		expect(await store.listProjectSpaces(GROUP)).toMatchObject([{ scope_id: "space-personal" }]);
	});
});

describe.each(stores)("%s coordinator Project-to-Space change origins", (_name, open) => {
	it("writes each change from the record's current Space, so leaving a Space always names it", async () => {
		const store = open();
		await seed(store);

		await store.setProjectSpace(record("space-personal", "effect-1"));
		await store.setProjectSpace(record("space-workshop", "effect-2"));
		await store.setProjectSpace(record("space-personal", "effect-3"));
		await store.setProjectSpace(record("space-workshop", "effect-4"));

		const changes = await store.listProjectSpaceChanges({
			groupId: GROUP,
			scopeIds: ["space-personal"],
		});
		// Devices rely on this: a removal notice always follows the record's last return to a Space.
		expect(changes.map((change) => [change.revision, change.from_scope_id])).toEqual([
			[1, null],
			[2, "space-personal"],
			[3, "space-workshop"],
			[4, "space-personal"],
		]);
	});
});

describe.each(stores)("%s coordinator Project-to-Space checks", (_name, open) => {
	it("ignores stale memberships when holding a change for older members", async () => {
		const store = open();
		await seed(store);
		await store.upsertPresence({ groupId: GROUP, deviceId: "laptop", addresses: [], ttlS: 300 });
		expect(await refusal(store.setProjectSpace(record("space-personal", "effect-1")))).toBe(
			"project_space_older_members",
		);

		// Raising the Space's epoch leaves laptop's row behind, so laptop is no longer a member.
		await store.updateScope({ scopeId: "space-personal", membershipEpoch: 2 });

		expect(await store.setProjectSpace(record("space-personal", "effect-1"))).toMatchObject({
			to_scope_id: "space-personal",
		});
	});

	it("refuses approved remotes that could carry credentials", async () => {
		const store = open();
		await seed(store);

		for (const remote of [
			"https://user:token@example.test/team/garden-api",
			"git@example.test:team/garden-api",
			"example.test/team/garden-api?token=secret",
			"user@example.test/team/garden-api",
		]) {
			expect(
				await refusal(store.setProjectSpace(record("space-personal", "effect-1", [remote]))),
			).toBe("invalid_project_space_input");
		}
		expect(
			await store.listProjectSpaceChanges({ groupId: GROUP, scopeIds: ["space-personal"] }),
		).toEqual([]);
	});

	it("rejects input the coordinator must not store", async () => {
		const store = open();
		await seed(store);

		for (const bad of [
			{ ...record("space-personal", "effect-1"), projectName: " " },
			{ ...record("space-personal", ""), effectId: "" },
			{ ...record("space-personal", "effect-1"), approvedRemotes: ["example.test/a", "nul\0"] },
			record(null, "effect-1", ["example.test/team/garden-api"]),
		]) {
			expect(await refusal(store.setProjectSpace(bad))).toBe("invalid_project_space_input");
		}
	});
});

describe.each(stores)("%s Project records and the reserved Space IDs", (_name, open) => {
	/** Gives a Space a reserved ID, as an older coordinator allowed. */
	function renameSpace(from: string, to: string) {
		const file = existsSync(join(dir, "d1.sqlite")) ? "d1.sqlite" : "coordinator.sqlite";
		const db = new Database(join(dir, file));
		db.pragma("foreign_keys = OFF");
		for (const [table, column] of [
			["coordinator_scopes", "scope_id"],
			["coordinator_scope_memberships", "scope_id"],
			["coordinator_project_spaces", "scope_id"],
			["coordinator_project_space_changes", "to_scope_id"],
		])
			db.prepare(`UPDATE ${table} SET ${column} = ? WHERE ${column} = ?`).run(to, from);
		db.close();
	}

	it.each(RESERVED_SPACES)("puts no Project in $scopeId and takes none from it", async (space) => {
		const store = open();
		await seed(store);
		renameSpace("space-personal", space.scopeId);

		const into = store.setProjectSpace(record(space.scopeId, "effect-1"));
		expect(await refusal(into)).toBe("invalid_project_space_input");
		const from = { ...record("space-workshop", "effect-2"), sourceScopeIds: [space.scopeId] };
		expect(await refusal(store.setProjectSpace(from))).toBe("invalid_project_space_input");
		expect(await store.listProjectSpaces(GROUP)).toEqual([]);
	});

	it.each(RESERVED_SPACES)("lets an admin move a Project out of $scopeId", async (space) => {
		const store = open();
		await seed(store);
		await store.setProjectSpace(record("space-personal", "effect-1"));
		renameSpace("space-personal", space.scopeId);

		await store.setProjectSpace(record("space-workshop", "effect-2"));

		expect(await store.listProjectSpaces(GROUP)).toMatchObject([{ scope_id: "space-workshop" }]);
	});
});

describe.each(stores)("%s conditional Project-to-Space writes", (_name, open) => {
	const changes = (store: CoordinatorStore) =>
		store.listProjectSpaceChanges({
			groupId: GROUP,
			scopeIds: ["space-personal", "space-workshop"],
		});

	it("refuses a write whose expected revision is stale and writes nothing", async () => {
		const store = open();
		await seed(store);
		await store.setProjectSpace(record("space-personal", "effect-1"));
		await store.setProjectSpace(record("space-workshop", "effect-2"));

		const stale = record("space-personal", "effect-3", ["example.test/team/garden-api"]);
		expect(await refusal(store.setProjectSpace({ ...stale, expectedRevision: 1 }))).toBe(
			"project_space_revision_conflict",
		);
		// A caller that saw no record conflicts with one that exists.
		const unseen = record("space-personal", "effect-4");
		expect(await refusal(store.setProjectSpace({ ...unseen, expectedRevision: null }))).toBe(
			"project_space_revision_conflict",
		);
		expect(await store.listProjectSpaces(GROUP)).toMatchObject([
			{ scope_id: "space-workshop", revision: 2 },
		]);
		expect(await changes(store)).toHaveLength(2);
	});

	it("writes when the expected revision matches, including no record", async () => {
		const store = open();
		await seed(store);

		const first = await store.setProjectSpace({
			...record("space-personal", "effect-1"),
			expectedRevision: null,
		});
		const moved = await store.setProjectSpace({
			...record("space-workshop", "effect-2"),
			expectedRevision: first.revision,
		});

		expect(moved).toMatchObject({ revision: 2, from_scope_id: "space-personal" });
		expect(await store.listProjectSpaces(GROUP)).toMatchObject([{ scope_id: "space-workshop" }]);
	});

	it("returns the original change for a replay, even once its expected revision is stale", async () => {
		const store = open();
		await seed(store);
		const request = { ...record("space-personal", "effect-1"), expectedRevision: null };
		const first = await store.setProjectSpace(request);

		expect(await store.setProjectSpace(request)).toEqual(first);
	});
});

describe("concurrent requests that reuse an effect id", () => {
	it("leave the losing request's Project untouched", async () => {
		const store = new BetterSqliteCoordinatorStore(join(dir, "coordinator.sqlite"));
		closers.push(() => store.close());
		await seed(store);
		const other = { ...record("space-personal", "effect-b"), projectName: "sensor-firmware" };
		await store.setProjectSpace(other);
		await store.setProjectSpace(record("space-personal", "effect-a1"));
		await store.setProjectSpace(record(null, "effect-shared"));
		// The losing request looked the effect id up before the winner recorded it.
		let hidden = false;
		const sql: ProjectSpaceSql = {
			transaction: async (statements) => {
				store.db
					.transaction(() => {
						for (const statement of statements)
							store.db.prepare(statement.sql).run(...statement.values);
					})
					.immediate();
			},
			get: async <T>(statement: { sql: string; values: unknown[] }) => {
				if (!hidden) {
					hidden = true;
					return null;
				}
				return (store.db.prepare(statement.sql).get(...statement.values) as T | undefined) ?? null;
			},
			all: async <T>(statement: { sql: string; values: unknown[] }) =>
				store.db.prepare(statement.sql).all(...statement.values) as T[],
		};

		const losing = setProjectSpace(sql, {
			...other,
			scopeId: "space-workshop",
			effectId: "effect-shared",
		});

		expect(await refusal(losing)).toBe("project_space_effect_conflict");
		expect(await store.listProjectSpaces(GROUP)).toMatchObject([
			{ project_name: "sensor-firmware", scope_id: "space-personal" },
		]);
	});
});

describe.each(stores)("%s source Spaces of a Project-to-Space change", (_name, open) => {
	const fromPersonal = (effectId: string, sources: string[] = ["space-personal"]) => ({
		...record("space-workshop", effectId),
		sourceScopeIds: sources,
	});

	it("lists a first record's change for the members of the Spaces its memories sit in", async () => {
		const store = open();
		await seed(store);

		const change = await store.setProjectSpace(fromPersonal("effect-1"));

		expect(change).toMatchObject({
			from_scope_id: null,
			to_scope_id: "space-workshop",
			source_scope_ids: ["space-personal"],
		});
		expect(
			await store.listProjectSpaceChanges({ groupId: GROUP, scopeIds: ["space-personal"] }),
		).toMatchObject([{ revision: 1, source_scope_ids: ["space-personal"] }]);
		// The record names only its Space.
		expect(await store.listProjectSpaces(GROUP, ["space-personal"])).toEqual([]);
	});

	it("refuses a source that is missing, inactive, in another group, or the destination", async () => {
		const store = open();
		await seed(store);
		await store.createGroup("group-b");
		await store.createScope({ scopeId: "space-elsewhere", label: "Elsewhere", groupId: "group-b" });
		await store.createScope({ scopeId: "space-retired", label: "Retired", groupId: GROUP });
		await store.updateScope({ scopeId: "space-retired", status: "inactive" });

		for (const [effectId, source] of [
			["effect-1", "space-missing"],
			["effect-2", "space-elsewhere"],
			["effect-3", "space-retired"],
		])
			expect(await refusal(store.setProjectSpace(fromPersonal(effectId, [source])))).toBe(
				"project_space_scope_not_found",
			);
		expect(await refusal(store.setProjectSpace(fromPersonal("effect-4", ["space-workshop"])))).toBe(
			"invalid_project_space_input",
		);
		expect(await store.listProjectSpaces(GROUP)).toEqual([]);
	});

	it("holds the change while a member of a source Space has not reported record support", async () => {
		const store = open();
		await seed(store);
		await store.upsertPresence({ groupId: GROUP, deviceId: "laptop", addresses: [], ttlS: 300 });

		expect(await refusal(store.setProjectSpace(fromPersonal("effect-1")))).toBe(
			"project_space_older_members",
		);
	});

	it("replays an effect id only with the same sources", async () => {
		const store = open();
		await seed(store);
		const first = await store.setProjectSpace(fromPersonal("effect-1"));

		expect(await store.setProjectSpace(fromPersonal("effect-1"))).toEqual(first);
		expect(await refusal(store.setProjectSpace(fromPersonal("effect-1", [])))).toBe(
			"project_space_effect_conflict",
		);
	});

	it("checks the expected revision with sources as without", async () => {
		const store = open();
		await seed(store);
		await store.setProjectSpace(record("space-personal", "effect-1"));

		expect(
			await refusal(store.setProjectSpace({ ...fromPersonal("effect-2"), expectedRevision: null })),
		).toBe("project_space_revision_conflict");
		expect(
			await store.setProjectSpace({ ...fromPersonal("effect-3"), expectedRevision: 1 }),
		).toMatchObject({ from_scope_id: "space-personal", source_scope_ids: ["space-personal"] });
	});
});
