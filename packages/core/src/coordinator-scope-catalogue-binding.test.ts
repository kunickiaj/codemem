import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BetterSqliteCoordinatorStore } from "./better-sqlite-coordinator-store.js";
import { createCoordinatorApp } from "./coordinator-api.js";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import type { CoordinatorUpdateScopeInput } from "./coordinator-store-contract.js";

const ORIGIN = "https://coordinator.example.test";
const SPACE = "docs-space";

function appWith(store: BetterSqliteCoordinatorStore) {
	return createCoordinatorApp({
		storeFactory: () => store,
		// Signature checks are covered by the shared authorizer. This seam keeps requests in-process.
		requestVerifier: async () => true,
		runtime: { adminSecret: () => null, now: () => new Date().toISOString() },
	});
}

let nonce = 0;

async function call(app: ReturnType<typeof createCoordinatorApp>, path: string, deviceId: string) {
	nonce += 1;
	const response = await app.request(`${ORIGIN}${path}`, {
		headers: {
			"X-Opencode-Device": deviceId,
			"X-Opencode-Signature": "v2:test-signature",
			"X-Opencode-Timestamp": String(Math.floor(Date.now() / 1000)),
			"X-Opencode-Nonce": `test-nonce-${nonce}`,
		},
	});
	return { status: response.status, body: await response.json() };
}

async function catalogueIds(app: ReturnType<typeof createCoordinatorApp>, groupId: string) {
	const { status, body } = await call(app, `/v1/scopes?group_id=${groupId}`, "laptop");
	expect(status).toBe(200);
	return (body.items as Array<{ scope_id: string }>).map((item) => item.scope_id);
}

/**
 * The laptop is enrolled in both groups and holds a membership granted while
 * the Space belonged to docs-group with the original coordinator and manifest.
 */
async function seedStore() {
	const store = new BetterSqliteCoordinatorStore(":memory:");
	vi.spyOn(store, "close").mockResolvedValue();
	for (const groupId of ["docs-group", "other-group"]) {
		await store.createGroup(groupId);
		await store.enrollDevice(groupId, {
			deviceId: "laptop",
			publicKey: CANONICAL_PUBLIC_KEY,
			fingerprint: "laptop-fp",
		});
	}
	await store.createScope({
		scopeId: SPACE,
		label: "Docs",
		groupId: "docs-group",
		coordinatorId: "coordinator-a",
		manifestIssuerDeviceId: "issuer-a",
		manifestHash: "manifest-a",
	});
	await store.grantScopeMembership({
		effectId: "grant:laptop",
		scopeId: SPACE,
		deviceId: "laptop",
		manifestIssuerDeviceId: "issuer-a",
		manifestHash: "manifest-a",
	});
	return store;
}

describe("GET /v1/scopes catalogue binding", () => {
	let store: BetterSqliteCoordinatorStore;

	beforeEach(async () => {
		store = await seedStore();
	});

	afterEach(() => {
		store.db.close();
		vi.restoreAllMocks();
	});

	it("lists a Space whose membership matches its current binding", async () => {
		const app = appWith(store);
		expect(await catalogueIds(app, "docs-group")).toEqual([SPACE]);
	});

	it("hides a Space moved to another group from a device whose membership names the old group", async () => {
		// Arrange
		await store.updateScope({ scopeId: SPACE, groupId: "other-group" });
		const app = appWith(store);

		// Act
		const listed = await catalogueIds(app, "other-group");
		const members = await call(app, `/v1/scopes/${SPACE}/members?group_id=other-group`, "laptop");

		// Assert: the catalogue agrees with the member authorization route.
		expect(listed).toEqual([]);
		expect(members.status).toBe(403);
	});

	it.each<[string, Partial<CoordinatorUpdateScopeInput>]>([
		["coordinator", { coordinatorId: "coordinator-b" }],
		["manifest issuer", { manifestIssuerDeviceId: "issuer-b" }],
		["manifest hash", { manifestHash: "manifest-b" }],
	])("hides a Space whose %s no longer matches the membership", async (_name, change) => {
		// Arrange
		await store.updateScope({ scopeId: SPACE, ...change });
		const app = appWith(store);

		// Act
		const listed = await catalogueIds(app, "docs-group");

		// Assert
		expect(listed).toEqual([]);
	});

	it("lists a Space for a legacy membership whose binding fields are empty", async () => {
		// Arrange: legacy rows inherit the Space's binding.
		store.db
			.prepare(
				`UPDATE coordinator_scope_memberships
				 SET group_id = NULL, coordinator_id = NULL, manifest_issuer_device_id = NULL, manifest_hash = NULL
				 WHERE scope_id = ? AND device_id = ?`,
			)
			.run(SPACE, "laptop");
		const app = appWith(store);

		// Act
		const listed = await catalogueIds(app, "docs-group");

		// Assert
		expect(listed).toEqual([SPACE]);
	});
});
