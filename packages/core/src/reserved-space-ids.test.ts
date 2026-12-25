/*
 * Two Spaces have the same ID on every device and never leave it: the one for what a device keeps
 * to itself, and the one that holds shared memories for review. A coordinator Space with either ID
 * must not replace the device's own record of it, or let another device take part in it.
 */
import Database from "better-sqlite3";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CoordinatorScope } from "./coordinator-store-contract.js";
import { normalizeCoordinatorCreateScopeInput } from "./coordinator-store-input-rules.js";
import type { Database as CoreDatabase } from "./db.js";
import { spaceDecision } from "./delivery-decision.js";
import { ensureScopeBackfillScopes } from "./legacy-memory-scope.js";
import { getOrCreateOpaqueProjectAssignment } from "./opaque-project-assignment.js";
import {
	getCachedScopeAuthorization,
	getEffectiveCachedScopeAuthorization,
	getPeerCachedScopeAuthorization,
	listCachedScopesForDevice,
	upsertCachedScopeMemberships,
} from "./scope-membership-cache.js";
import {
	cacheMember,
	cacheScope,
	cacheTime,
	refreshFixtureScopeMembershipCache,
} from "./scope-membership-cache-test-fixtures.js";
import { initTestSchema } from "./test-utils.js";

const PEER = "device-a";
let db: CoreDatabase;

const stored = (scopeId: string) =>
	db.prepare("SELECT * FROM replication_scopes WHERE scope_id = ?").get(scopeId);

/** Refreshes from a coordinator that lists these Spaces, each with the peer as a member. */
async function refresh(scopeIds: readonly string[], invalid: Partial<CoordinatorScope> = {}) {
	const listMemberships = vi.fn(async (_group: string, scopeId: string) => [
		cacheMember(cacheScope({ scope_id: scopeId }), PEER),
	]);
	const result = await refreshFixtureScopeMembershipCache(db, {
		groupIds: ["group-a"],
		coordinatorId: "server-a",
		now: new Date(cacheTime),
		fetchers: {
			listScopes: async () =>
				scopeIds.map((id) => cacheScope({ scope_id: id, ...(id === "scope-a" ? {} : invalid) })),
			listMemberships,
		},
	});
	return { result, asked: listMemberships.mock.calls.map(([, scopeId]) => scopeId) };
}

/** The rows an earlier version's refresh stored for a coordinator Space with this ID. */
function replaceOwnRecord(scopeId: string) {
	const scope = cacheScope({ scope_id: scopeId });
	db.prepare(`UPDATE replication_scopes SET label = ?, kind = ?, authority_type = 'coordinator',
		coordinator_id = ?, group_id = ?, membership_epoch = ? WHERE scope_id = ?`).run(
		scope.label,
		scope.kind,
		scope.coordinator_id,
		scope.group_id,
		scope.membership_epoch,
		scopeId,
	);
	upsertCachedScopeMemberships(db, [cacheMember(scope, PEER)]);
}

beforeEach(() => {
	db = new Database(":memory:");
	initTestSchema(db);
	ensureScopeBackfillScopes(db, cacheTime);
	return () => db.close();
});

describe.each(["local-default", "legacy-shared-review"])("the reserved Space ID %s", (id) => {
	it("is refused when a coordinator creates a Space", () => {
		expect(() => normalizeCoordinatorCreateScopeInput({ scopeId: ` ${id} `, label: "X" })).toThrow(
			"scopeId is reserved.",
		);
	});

	it("is refused as the Space a Project moves to", () => {
		const intent = { groupId: "group-a", sourceScopeId: "scope-a", projectName: "garden" };
		expect(() =>
			getOrCreateOpaqueProjectAssignment(db, { ...intent, destinationScopeId: id }),
		).toThrow("private_assignment_invalid_intent");
	});

	it("is skipped by a refresh, which still stores the other Spaces", async () => {
		const own = stored(id);
		const { result, asked } = await refresh([id, "scope-a"]);

		expect(result.groups).toMatchObject([{ status: "refreshed", scopeCount: 1 }]);
		expect(asked).toEqual(["scope-a"]);
		expect(stored(id)).toEqual(own);
		expect(stored("scope-a")).toMatchObject({ status: "active", authority_type: "coordinator" });
		const { memberships } = listCachedScopesForDevice(db, PEER);
		expect(memberships.map((membership) => membership.scope_id)).toEqual(["scope-a"]);
	});

	it("does not stop a refresh when the coordinator's row for it is invalid", async () => {
		const { result } = await refresh([id, "scope-a"], { authority_type: "manual" });

		expect(result.groups).toMatchObject([{ status: "refreshed", scopeCount: 1, error: null }]);
	});

	it.each([
		["still lists it", [id, "scope-a"]],
		["no longer lists it", ["scope-a"]],
	])("gets its own record back when the coordinator %s", async (_name, listed) => {
		const own = stored(id);
		replaceOwnRecord(id);
		await refresh(listed);

		expect(stored(id)).toEqual(own);
		// Cleanup reads this answer before it deletes received copies, so it must not become a no.
		const raw = getCachedScopeAuthorization(db, { deviceId: PEER, scopeId: id });
		expect(raw.authorized).toBe(true);
	});

	it("never lets another device take part, even where it was replaced", () => {
		replaceOwnRecord(id);
		const member = { deviceId: PEER, scopeId: id };

		expect(getPeerCachedScopeAuthorization(db, member).authorized).toBe(false);
		expect(getEffectiveCachedScopeAuthorization(db, member).authorized).toBe(false);
		expect(listCachedScopesForDevice(db, PEER).memberships).toEqual([]);
		const decision = spaceDecision(db, { ...member, key: { expectedPublicKey: "" } });
		expect(decision).toMatchObject({ answer: "deny" });
		expect(decision.answer === "deny" && decision.reasons[0]).toBe("kept_local");
	});
});
