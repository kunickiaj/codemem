import type { Database } from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { createCoordinatorApp } from "./coordinator-api.js";
import { setupStore, sqliteD1 } from "./coordinator-auth-store-test-fixtures.js";
import { isReconciliationRequest } from "./coordinator-group-access-gate.js";
import {
	closeGroup,
	endedByEdit,
	expectStored,
	jobEffectId,
	registerGroupAccessGateContract,
	registerGroupAccessRaces,
	revokeAgain,
} from "./coordinator-group-access-gate-test-harness.js";
import {
	checkGrantsRefusedAndRevokesWork,
	checkLegacyMembershipReplay,
	type FenceFixture,
	membershipFenceSnapshot,
} from "./coordinator-legacy-membership-fence-test-harness.js";
import { SPACE_AUDIENCE_TABLES } from "./coordinator-space-audience-schema.js";
import { D1CoordinatorStore } from "./d1-coordinator-store.js";
import { deterministicRecipientPolicyReconciliationEffectId } from "./recipient-policy-reconciliation.js";

type LocalFixture = FenceFixture & { db: Database };

const fixtureOn = (backend: "SQLite" | "D1") => async (use: (f: LocalFixture) => Promise<void>) => {
	const { store, db } = setupStore(backend);
	try {
		await use({
			store,
			db,
			exec: async (sql, ...values) => {
				db.prepare(sql).run(...values);
			},
			rows: async (sql, ...values) => db.prepare(sql).all(...values),
		});
	} finally {
		await store.close();
		if (db.open) db.close();
	}
};

describe.each(["SQLite", "D1"] as const)("%s group access", (backend) => {
	const withFixture = fixtureOn(backend);
	registerGroupAccessGateContract(withFixture, "gate");

	it("refuses every direct change when the access tables aren't as the migration wrote them", () =>
		withFixture(async (f) => {
			const req = await checkLegacyMembershipReplay(f, "broken");
			await f.exec("DROP TRIGGER coordinator_group_access_only_adopts");
			const before = await membershipFenceSnapshot(f, "broken");
			const unavailable = { code: "scope_membership_authority_unavailable" };

			await expect(
				f.store.updateScope({ scopeId: "broken", manifestHash: "new" }),
			).rejects.toMatchObject(unavailable);
			await expect(
				f.store.createScope({ scopeId: "broken-new", label: "New", groupId: "broken-group" }),
			).rejects.toMatchObject(unavailable);
			expect(await membershipFenceSnapshot(f, "broken")).toEqual(before);
			await checkGrantsRefusedAndRevokesWork(f, req, unavailable.code);
		}));

	it("stores a later direct revoke when every access table is lost after an adoption", () =>
		withFixture(async (f) => {
			await checkLegacyMembershipReplay(f, "gone");
			await endedByEdit(f, "gone");
			await closeGroup(f.exec, "gone-group", "adopted");
			for (const table of SPACE_AUDIENCE_TABLES.toReversed()) await f.exec(`DROP TABLE ${table}`);
			expectStored(await revokeAgain(f, "gone"));
		}));

	it("creates no Space in an adopted group when its audience row isn't written", () =>
		withFixture(async (f) => {
			await f.store.createGroup("suppressed");
			await closeGroup(f.exec, "suppressed", "adopted");
			await f.exec(`CREATE TRIGGER skip_audience BEFORE INSERT ON coordinator_managed_scopes
				BEGIN SELECT RAISE(IGNORE); END`);

			const creating = f.store.createScope({
				scopeId: "suppressed-space",
				label: "New",
				groupId: "suppressed",
			});

			await expect(creating).rejects.toThrow("scope_create_conflict");
			expect(await f.rows("SELECT scope_id FROM coordinator_scopes")).toEqual([]);
		}));

	it("works as before on a database from before the access tables", () =>
		withFixture(async (f) => {
			for (const table of SPACE_AUDIENCE_TABLES.toReversed()) await f.exec(`DROP TABLE ${table}`);

			await checkLegacyMembershipReplay(f, "older");

			expect(await f.store.updateScope({ scopeId: "older", manifestHash: "new" })).toMatchObject({
				manifest_hash: "new",
			});
		}));
});

describe("SQLite group access", () => {
	it("isn't changed by a temporary trigger or table", () =>
		fixtureOn("SQLite")(async (f) => {
			const req = await checkLegacyMembershipReplay(f, "temporary");
			await closeGroup(f.exec, "temporary-group", "frozen");
			f.db.exec("CREATE TEMP TABLE coordinator_group_access (group_id TEXT, state TEXT)");

			await checkGrantsRefusedAndRevokesWork(f, req, "scope_membership_authority_unavailable");
		}));
});

/** A D1 store that runs `beforeBatch` after its reads and before its first batch. */
function racingD1(f: FenceFixture, beforeBatch: () => Promise<void>) {
	const d1 = sqliteD1((f as LocalFixture).db);
	let called = false;
	return new D1CoordinatorStore({
		prepare: (sql) => d1.prepare(sql),
		batch: async (statements) => {
			if (!called) {
				called = true;
				await beforeBatch();
			}
			if (!d1.batch) throw new Error("Fixture batch unavailable");
			return d1.batch(statements);
		},
	});
}

describe("D1 group access", () => {
	registerGroupAccessRaces(fixtureOn("D1"), racingD1, "gate");

	it("refuses a grant when the access tables change between the read and the batch", () =>
		fixtureOn("D1")(async (f) => {
			const req = await checkLegacyMembershipReplay(f, "altered");
			const before = await membershipFenceSnapshot(f, "altered");
			const store = racingD1(f, () => f.exec("DROP TRIGGER coordinator_group_access_only_adopts"));

			await expect(store.grantScopeMembership(req.newGrant)).rejects.toMatchObject({
				code: "scope_membership_authority_unavailable",
			});
			expect(await membershipFenceSnapshot(f, "altered")).toEqual(before);
		}));

	it("refuses on a database that lost the tables after its migration was recorded", () =>
		fixtureOn("D1")(async (f) => {
			const req = await checkLegacyMembershipReplay(f, "lost");
			for (const table of SPACE_AUDIENCE_TABLES.toReversed()) await f.exec(`DROP TABLE ${table}`);
			await f.exec("CREATE TABLE d1_migrations(id INTEGER PRIMARY KEY, name TEXT UNIQUE)");
			await checkLegacyMembershipReplay(f, "not-yet-migrated");
			await f.exec("INSERT INTO d1_migrations(name) VALUES ('0067_add_space_audiences.sql')");

			await checkGrantsRefusedAndRevokesWork(f, req, "scope_membership_authority_unavailable");
		}));
});

it.each([
	["frozen", "group_access_frozen"],
	["adopted", "scope_membership_managed"],
] as const)("admin routes answer 409 in a group that is %s", (state, error) =>
	fixtureOn("SQLite")(async (f) => {
		await checkLegacyMembershipReplay(f, "route");
		await closeGroup(f.exec, "route-group", state);
		const close = vi.spyOn(f.store, "close").mockResolvedValue();
		const app = createCoordinatorApp({
			storeFactory: () => f.store,
			runtime: { adminSecret: () => "fixture", now: () => "2026-12-10T00:00:00.000Z" },
			requestVerifier: async () => true,
		});
		const send = (method: string, path: string, body: object) =>
			app.request(`/v1/admin/groups/route-group/scopes/route${path}`, {
				method,
				headers: { "Content-Type": "application/json", "X-Codemem-Coordinator-Admin": "fixture" },
				body: JSON.stringify(body),
			});

		const responses = [
			await send("POST", "/members", { device_id: "second-device", effect_id: "route-late" }),
			await send("PATCH", "", { manifest_hash: "new" }),
		];
		close.mockRestore();

		for (const response of responses) {
			expect(response.status).toBe(409);
			expect(await response.json()).toEqual({ error });
		}
	}),
);

describe("the state in the Space list", () => {
	const list = async (f: LocalFixture) => {
		const app = createCoordinatorApp({
			storeFactory: () => f.store,
			runtime: { adminSecret: () => "fixture", now: () => "2026-12-10T00:00:00.000Z" },
			requestVerifier: async () => true,
		});
		const close = vi.spyOn(f.store, "close").mockResolvedValue();
		const response = await app.request("/v1/admin/groups/route-group/scopes", {
			headers: { "X-Codemem-Coordinator-Admin": "fixture" },
		});
		close.mockRestore();
		return (await response.json()) as object;
	};

	it.each(["open", "frozen", "adopted"] as const)("is %s when the group is", (state) =>
		fixtureOn("SQLite")(async (f) => {
			await checkLegacyMembershipReplay(f, "route");
			if (state !== "open") await closeGroup(f.exec, "route-group", state);

			expect(await list(f)).toMatchObject({
				group_access: state,
				items: [{ scope_id: "route" }],
			});
		}),
	);

	it("is left out, with the Spaces still listed, when it can't be read", () =>
		fixtureOn("SQLite")(async (f) => {
			await checkLegacyMembershipReplay(f, "route");
			await f.exec("DROP TRIGGER coordinator_group_access_only_adopts");

			const listed = await list(f);

			expect(listed).toMatchObject({ items: [{ scope_id: "route" }] });
			expect(listed).not.toHaveProperty("group_access");
			// Tells a client that this isn't an older coordinator, which has no state to report.
			expect(listed).toHaveProperty("refuses_job_endings", true);
		}));
});

describe.each(["SQLite", "D1"] as const)(
	"%s job request when the group's state can't be read",
	(b) => {
		it("waits, while a direct request still ends access", () =>
			fixtureOn(b)(async (f) => {
				const req = await checkLegacyMembershipReplay(f, "unreadable");
				await f.exec("DROP TRIGGER coordinator_group_access_only_adopts");
				const before = await membershipFenceSnapshot(f, "unreadable");

				const job = f.store.revokeScopeMembership({
					...req.newRevoke,
					effectId: jobEffectId("unreadable"),
				});

				await expect(job).rejects.toMatchObject({
					code: "scope_membership_authority_unavailable",
				});
				expect(await membershipFenceSnapshot(f, "unreadable")).toEqual(before);
				expect(await f.store.revokeScopeMembership(req.newRevoke)).toBe(true);
			}));
	},
);

it("knows the request IDs that the sharing job makes", () => {
	const id = deterministicRecipientPolicyReconciliationEffectId({
		canonicalProjectIdentity: "project",
		generation: 1,
		stepKey: "revoke:state:device",
		payloadDigest: "digest",
	});

	expect(id.startsWith(jobEffectId(""))).toBe(true);
	expect(isReconciliationRequest(id)).toBe(true);
	expect(isReconciliationRequest(`direct:${id}`)).toBe(false);
});

it.each([
	["open", 200],
	["frozen", 200],
	["adopted", 409],
] as const)("the revoke route of a group that is %s answers the job %i", (state, status) =>
	fixtureOn("SQLite")(async (f) => {
		await checkLegacyMembershipReplay(f, "route");
		if (state !== "open") await closeGroup(f.exec, "route-group", state);
		const close = vi.spyOn(f.store, "close").mockResolvedValue();
		const app = createCoordinatorApp({
			storeFactory: () => f.store,
			runtime: { adminSecret: () => "fixture", now: () => "2026-12-10T00:00:00.000Z" },
			requestVerifier: async () => true,
		});

		const path = "/v1/admin/groups/route-group/scopes/route/members/active-device/revoke";
		const response = await app.request(path, {
			method: "POST",
			headers: { "Content-Type": "application/json", "X-Codemem-Coordinator-Admin": "fixture" },
			body: JSON.stringify({ effect_id: jobEffectId("route") }),
		});
		close.mockRestore();

		expect(response.status).toBe(status);
		if (status === 409)
			expect(await response.json()).toEqual({ error: "scope_membership_managed" });
	}),
);

it("answers the job as unavailable when the state is lost before its write", () =>
	fixtureOn("D1")(async (f) => {
		const req = await checkLegacyMembershipReplay(f, "lost-job");
		const before = await membershipFenceSnapshot(f, "lost-job");
		const store = racingD1(f, () => f.exec("DROP TABLE coordinator_group_access"));

		const job = store.revokeScopeMembership({
			...req.newRevoke,
			effectId: jobEffectId("lost-job"),
		});

		await expect(job).rejects.toMatchObject({ code: "scope_membership_authority_unavailable" });
		expect(await membershipFenceSnapshot(f, "lost-job")).toEqual(before);
		expect(await f.store.revokeScopeMembership(req.newRevoke)).toBe(true);
	}));
