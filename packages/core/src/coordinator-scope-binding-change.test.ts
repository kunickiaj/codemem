import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCoordinatorApp } from "./coordinator-api.js";
import { setupStore, sqliteD1 } from "./coordinator-auth-store-test-fixtures.js";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { observeD1Statements } from "./coordinator-recipient-revocation-test-harness.js";
import type {
	CoordinatorStore,
	CoordinatorUpdateScopeInput,
} from "./coordinator-store-contract.js";
import { D1CoordinatorStore } from "./d1-coordinator-store.js";

const ORIGIN = "https://coordinator.example.test";
const SPACE = "docs-space";

type Fixture = ReturnType<typeof setupStore>;
type Backend = "SQLite" | "D1";

let f: Fixture;
let nonce = 0;

function app(store: CoordinatorStore) {
	return createCoordinatorApp({
		storeFactory: () => store,
		// Signature checks are covered by the shared authorizer. This seam keeps requests in-process.
		requestVerifier: async () => true,
		runtime: { adminSecret: () => null, now: () => new Date().toISOString() },
	});
}

async function call(path: string) {
	nonce += 1;
	const response = await app(f.store).request(`${ORIGIN}${path}`, {
		headers: {
			"X-Opencode-Device": "laptop",
			"X-Opencode-Signature": "v2:test-signature",
			"X-Opencode-Timestamp": String(Math.floor(Date.now() / 1000)),
			"X-Opencode-Nonce": `test-nonce-${nonce}`,
		},
	});
	return { status: response.status, body: await response.json() };
}

async function listed(groupId: string) {
	const { status, body } = await call(`/v1/scopes?group_id=${groupId}`);
	expect(status).toBe(200);
	return (body.items as Array<{ scope_id: string }>).map((item) => item.scope_id);
}

const memberStatus = async (groupId: string, scopeId = SPACE) =>
	(await call(`/v1/scopes/${scopeId}/members?group_id=${groupId}`)).status;

let grants = 0;
const grant = () =>
	f.store.grantScopeMembership({
		effectId: `grant:laptop:${++grants}`,
		scopeId: SPACE,
		deviceId: "laptop",
	});

/** Legacy rows and rows written through the public store API can leave the binding empty. */
const clearMembershipBinding = () =>
	f.db
		.prepare(
			`UPDATE coordinator_scope_memberships
			 SET group_id = NULL, coordinator_id = NULL, manifest_issuer_device_id = NULL, manifest_hash = NULL
			 WHERE scope_id = ? AND device_id = 'laptop'`,
		)
		.run(SPACE);

async function setUp(backend: Backend) {
	f = setupStore(backend);
	vi.spyOn(f.store, "close").mockResolvedValue();
	for (const groupId of ["docs-group", "other-group"]) {
		await f.store.createGroup(groupId);
		await f.store.enrollDevice(groupId, {
			deviceId: "laptop",
			publicKey: CANONICAL_PUBLIC_KEY,
			fingerprint: "laptop-fp",
		});
	}
	await f.store.createScope({
		scopeId: SPACE,
		label: "Docs",
		groupId: "docs-group",
		coordinatorId: "coordinator-a",
		manifestIssuerDeviceId: "issuer-a",
		manifestHash: "manifest-a",
	});
	await grant();
}

async function tearDown() {
	vi.restoreAllMocks();
	await f.store.close();
	if (f.db.open) f.db.close();
}

/** A store with laptop enrolled in both groups and granted docs-space. */
function useFixture(backend: Backend) {
	beforeEach(() => setUp(backend));
	afterEach(tearDown);
}

describe.each(["SQLite", "D1"] as const)("%s: changing a Space's binding", (backend) => {
	useFixture(backend);

	it("refuses a member whose binding is empty once the Space moves to another group", async () => {
		// Arrange
		clearMembershipBinding();
		await f.store.updateScope({ scopeId: SPACE, groupId: "other-group" });

		// Act / Assert: neither the catalogue nor the member route accepts the old membership.
		expect(await listed("other-group")).toEqual([]);
		expect(await memberStatus("other-group")).toBe(403);
	});

	it.each<[string, Partial<CoordinatorUpdateScopeInput>]>([
		["coordinator", { coordinatorId: "coordinator-b" }],
		["manifest issuer", { manifestIssuerDeviceId: "issuer-b" }],
		["manifest hash", { manifestHash: "manifest-b" }],
	])("refuses a member whose binding is empty once the %s changes", async (_name, change) => {
		clearMembershipBinding();
		await f.store.updateScope({ scopeId: SPACE, ...change });

		expect(await listed("docs-group")).toEqual([]);
		expect(await memberStatus("docs-group")).toBe(403);
	});

	it("refuses a member regranted at a later epoch once the Space moves", async () => {
		// Arrange: a revoke and regrant leave the row's epoch above the Space's.
		await f.store.revokeScopeMembership({
			effectId: "revoke:laptop",
			scopeId: SPACE,
			deviceId: "laptop",
		});
		await grant();
		clearMembershipBinding();

		// Act
		await f.store.updateScope({ scopeId: SPACE, groupId: "other-group" });

		// Assert
		expect(await listed("other-group")).toEqual([]);
		expect(await memberStatus("other-group")).toBe(403);
	});

	it("accepts the member again after an explicit regrant under the new group", async () => {
		await f.store.updateScope({ scopeId: SPACE, groupId: "other-group" });

		await grant();

		expect(await listed("other-group")).toEqual([SPACE]);
		expect(await memberStatus("other-group")).toBe(200);
	});

	it("keeps members when only the label changes", async () => {
		clearMembershipBinding();

		await f.store.updateScope({ scopeId: SPACE, label: "Docs and guides" });

		expect(await listed("docs-group")).toEqual([SPACE]);
		expect(await memberStatus("docs-group")).toBe(200);
	});
});

describe("D1: a grant prepared before a binding change", () => {
	useFixture("D1");

	// SQLite reads the Space and writes the grant in one immediate transaction, so no other
	// writer can commit between them. D1 reads first and writes in a later batch.
	it("refuses a grant prepared before a manifest hash change and leaves access denied", async () => {
		// Arrange: a Space with no manifest hash and no members yet.
		const scopeId = "notes-space";
		await f.store.createScope({ scopeId, label: "Notes", groupId: "docs-group" });
		let changed = false;
		const store = new D1CoordinatorStore(
			observeD1Statements(sqliteD1(f.db), async (writes) => {
				if (changed || !writes.some((w) => w.query.includes("coordinator_scope_memberships")))
					return;
				changed = true;
				// The grant has read the Space. Set the hash before its write batch runs.
				await f.store.updateScope({ scopeId, manifestHash: "manifest-b" });
			}),
		);

		// Act
		const result = await store
			.grantScopeMembership({
				effectId: "grant:notes",
				scopeId,
				deviceId: "laptop",
				membershipEpoch: 100,
			})
			.then(
				() => "granted",
				(error: Error) => error.message,
			);

		// Assert
		expect(changed).toBe(true);
		expect(result).toBe("scope membership grant was not applied.");
		expect(await f.store.getScopeMembership(scopeId, "laptop")).toBeNull();
		expect(await listed("docs-group")).toEqual([SPACE]);
		expect(await memberStatus("docs-group", scopeId)).toBe(403);
	});
});
