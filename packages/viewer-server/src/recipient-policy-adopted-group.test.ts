import { initTestSchema, type MemoryStore } from "@codemem/core";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { localReadContext } from "../../core/src/local-read-context.js";
import {
	createRecipientPolicyReconcilerEffects,
	listRecipientPolicyReconciliationStatus,
} from "./routes/sync.js";

const URL_A = "https://coord.example.test";
const config = {
	syncCoordinatorUrl: URL_A,
	syncCoordinatorAdminSecret: "secret",
	syncCoordinatorGroups: ["group"],
	syncCoordinatorGroup: "group",
};
let db: InstanceType<typeof Database>;
let store: MemoryStore;

beforeEach(() => {
	db = new Database(":memory:");
	initTestSchema(db);
	db.prepare(`INSERT INTO replication_scopes(
		scope_id, label, kind, authority_type, coordinator_id, group_id, membership_epoch,
		status, created_at, updated_at
	) VALUES ('scope-a', 'Project', 'managed_project', 'coordinator', ?, 'group', 1, 'active',
		'2026-12-27', '2026-12-27')`).run(URL_A);
	store = { db, deviceId: "device-local" } as unknown as MemoryStore;
});
afterEach(() => {
	db.close();
	vi.unstubAllGlobals();
});

const coordinatorAnswers = (group_access: string) => {
	const fetch = vi.fn(async () => new Response(JSON.stringify({ items: [], group_access })));
	vi.stubGlobal("fetch", fetch);
	return fetch;
};
const ask = (scopeId: string | null, overrides: object = {}) =>
	createRecipientPolicyReconcilerEffects(store, {
		config: { ...config, ...overrides } as never,
	}).groupAdopted?.({ canonicalProjectIdentity: "project-a", scopeId });

describe("the sharing job's check for an adopted group", () => {
	it.each([
		["open", false],
		["frozen", false],
		["adopted", true],
	])("reads a group that is %s", async (state, adopted) => {
		const fetch = coordinatorAnswers(state);

		expect(await ask("scope-a")).toBe(adopted);
		expect(fetch).toHaveBeenCalledExactlyOnceWith(
			`${URL_A}/v1/admin/groups/group/scopes`,
			expect.anything(),
		);
	});

	it("remembers an adoption that a later answer doesn't show", async () => {
		coordinatorAnswers("adopted");
		await ask("scope-a");
		coordinatorAnswers("open");

		expect(await ask("scope-a")).toBe(true);
	});

	it.each([
		["a coordinator address", { syncCoordinatorUrl: "" }],
		["the admin secret", { syncCoordinatorAdminSecret: "" }],
		["the Space's own coordinator", { syncCoordinatorUrl: "https://other.example.test" }],
		["the Space's group", { syncCoordinatorGroups: ["another"] }],
	])("asks nothing without %s", async (_name, missing) => {
		const fetch = coordinatorAnswers("adopted");

		expect(await ask("scope-a", missing)).toBe(false);
		expect(fetch).not.toHaveBeenCalled();
	});
});

it("says that the coordinator manages an adopted group's Project", () => {
	db.prepare(`INSERT INTO recipient_policy_authority_states(
		canonical_project_identity, authority_state, generation, safe_error_code, state_changed_at,
		created_at, updated_at
	) VALUES ('project-a', 'active', 1, 'recipient_policy_group_adopted', '2026-12-27',
		'2026-12-27', '2026-12-27')`).run();
	const listed = {
		db,
		ownershipFilterContext: () => localReadContext(db),
	} as unknown as MemoryStore;

	expect(listRecipientPolicyReconciliationStatus(listed).items).toMatchObject([
		{ state: "waiting", label: "Managed on the coordinator" },
	]);
});
