import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BetterSqliteCoordinatorStore } from "./better-sqlite-coordinator-store.js";
import { createCoordinatorApp } from "./coordinator-api.js";
import { PROJECT_SPACE_RECORDS_FEATURE } from "./coordinator-project-space-store.js";
import {
	type ProjectSpacePageFetcher,
	parseProjectSpacePage,
	projectSpaceCacheConfirmedAt,
	readCachedProjectSpaces,
	readPendingProjectSpaceRemovals,
	refreshProjectSpaceCache,
} from "./project-space-cache.js";
import { initTestSchema } from "./test-utils.js";

const AUTHORITY = { coordinatorId: "https://coordinator.example.test", groupId: "group-a" };
const REMOTE = "example.test/team/garden-api";
const clock = () => "2026-12-19T00:00:00.000Z";

let db: InstanceType<typeof Database>;

beforeEach(() => {
	db = new Database(":memory:");
	initTestSchema(db);
});

afterEach(() => db.close());

function page(
	nonce: string,
	fields: Partial<Record<"scope_ids" | "records" | "changes", unknown[]>> & { complete?: boolean },
) {
	return {
		version: 1,
		scope_ids: ["space-personal"],
		records: [],
		changes: [],
		complete: true,
		request_nonce: nonce,
		...fields,
	};
}

const garden = (scopeId: string, revision = 1) => ({
	project_name: "garden-api",
	scope_id: scopeId,
	approved_remotes: [REMOTE],
	revision,
});

describe("refreshProjectSpaceCache", () => {
	it("stores records and removal notices and remembers the last change it read", async () => {
		const requests: number[] = [];
		const fetchPage: ProjectSpacePageFetcher = async ({ nonce, afterRevision }) => {
			requests.push(afterRevision);
			return page(nonce, {
				scope_ids: ["space-personal", "space-workshop"],
				records: [garden("space-workshop", 2)],
				changes: [
					{ revision: 1, project_name: "garden-api", left_scope_id: null },
					{ revision: 2, project_name: "garden-api", left_scope_id: "space-personal" },
				],
			});
		};

		const result = await refreshProjectSpaceCache(db, AUTHORITY, fetchPage, clock);
		await refreshProjectSpaceCache(db, AUTHORITY, fetchPage, clock);

		expect(result).toMatchObject({ status: "refreshed", records: 1, removals: 1 });
		expect(requests).toEqual([0, 2]);
		expect(readCachedProjectSpaces(db, AUTHORITY).get("garden-api")).toMatchObject({
			scopeId: "space-workshop",
			approvedRemotes: [REMOTE],
		});
		expect(readPendingProjectSpaceRemovals(db, AUTHORITY)).toEqual([
			{ revision: 2, projectName: "garden-api", scopeId: "space-personal" },
		]);
		expect(projectSpaceCacheConfirmedAt(db, AUTHORITY)).toBe(clock());
	});

	it("follows pages until the coordinator says the changes are complete", async () => {
		const fetchPage: ProjectSpacePageFetcher = async ({ nonce, afterRevision }) => {
			const revision = afterRevision + 1;
			return page(nonce, {
				changes: [{ revision, project_name: `p${revision}`, left_scope_id: "space-personal" }],
				complete: revision === 3,
			});
		};

		await refreshProjectSpaceCache(db, AUTHORITY, fetchPage, clock);

		expect(readPendingProjectSpaceRemovals(db, AUTHORITY).map((r) => r.revision)).toEqual([
			1, 2, 3,
		]);
	});

	it("drops a Project whose record left this device's Spaces", async () => {
		let records = [garden("space-personal")];
		const fetchPage: ProjectSpacePageFetcher = async ({ nonce }) => page(nonce, { records });
		await refreshProjectSpaceCache(db, AUTHORITY, fetchPage, clock);

		records = [];
		await refreshProjectSpaceCache(db, AUTHORITY, fetchPage, clock);

		expect(readCachedProjectSpaces(db, AUTHORITY).size).toBe(0);
	});

	it.each([
		["answers another request", (nonce: string) => page(`${nonce}-replayed`, {})],
		[
			"names a Space this device is not in",
			(nonce: string) => page(nonce, { records: [garden("space-other")] }),
		],
		[
			"lists changes out of order",
			(nonce: string) =>
				page(nonce, {
					changes: [
						{ revision: 2, project_name: "a", left_scope_id: null },
						{ revision: 1, project_name: "b", left_scope_id: null },
					],
				}),
		],
		["fails", () => Promise.reject(new Error("offline"))],
	])("keeps older records but stops calling them current when a page %s", async (_case, bad) => {
		const good: ProjectSpacePageFetcher = async ({ nonce }) =>
			page(nonce, { records: [garden("space-personal")] });
		await refreshProjectSpaceCache(db, AUTHORITY, good, clock);

		const result = await refreshProjectSpaceCache(
			db,
			AUTHORITY,
			async ({ nonce }) => bad(nonce),
			() => "2026-12-19T01:00:00.000Z",
		);

		expect(result.status).toBe("stale");
		expect(readCachedProjectSpaces(db, AUTHORITY).has("garden-api")).toBe(true);
		expect(projectSpaceCacheConfirmedAt(db, AUTHORITY)).toBeNull();
	});

	it.each(["answers", "fails"])(
		"stores nothing from a read that was stopped and then %s",
		async (how) => {
			await refreshProjectSpaceCache(
				db,
				AUTHORITY,
				async ({ nonce }) => page(nonce, { records: [garden("space-personal")] }),
				clock,
			);
			const gone = new AbortController();

			const result = await refreshProjectSpaceCache(
				db,
				AUTHORITY,
				async ({ nonce }) => {
					gone.abort();
					if (how === "fails") throw new Error("aborted");
					return page(nonce, {});
				},
				() => "2026-12-19T01:00:00.000Z",
				gone.signal,
			);

			expect(result.status).toBe("stale");
			expect(readCachedProjectSpaces(db, AUTHORITY).has("garden-api")).toBe(true);
			expect(projectSpaceCacheConfirmedAt(db, AUTHORITY)).toBe(clock());
		},
	);
});

describe("a refresh that reaches the page limit", () => {
	it("keeps the changes it read and continues after them on the next refresh", async () => {
		const requests: number[] = [];
		const fetchPage: ProjectSpacePageFetcher = async ({ nonce, afterRevision }) => {
			requests.push(afterRevision);
			const revision = afterRevision + 1;
			return page(nonce, {
				records: [garden("space-personal", revision)],
				changes: [{ revision, project_name: `p${revision}`, left_scope_id: "space-personal" }],
				complete: revision === 150,
			});
		};

		const first = await refreshProjectSpaceCache(db, AUTHORITY, fetchPage, clock);

		expect(first).toMatchObject({ status: "stale" });
		expect(readCachedProjectSpaces(db, AUTHORITY).size).toBe(0);
		expect(projectSpaceCacheConfirmedAt(db, AUTHORITY)).toBeNull();
		expect(readPendingProjectSpaceRemovals(db, AUTHORITY)).toHaveLength(100);

		const second = await refreshProjectSpaceCache(db, AUTHORITY, fetchPage, clock);

		expect(second).toMatchObject({ status: "refreshed", records: 1 });
		expect(requests[100]).toBe(100);
		expect(readPendingProjectSpaceRemovals(db, AUTHORITY)).toHaveLength(150);
		expect(projectSpaceCacheConfirmedAt(db, AUTHORITY)).toBe(clock());
	});
});

describe("projectSpaceCacheConfirmedAt", () => {
	it("stops calling records current after a failure stamped with the success's time", async () => {
		const good: ProjectSpacePageFetcher = async ({ nonce }) => page(nonce, {});
		await refreshProjectSpaceCache(db, AUTHORITY, good, clock);

		await refreshProjectSpaceCache(
			db,
			AUTHORITY,
			() => Promise.reject(new Error("offline")),
			clock,
		);

		expect(projectSpaceCacheConfirmedAt(db, AUTHORITY)).toBeNull();
	});
});

describe("parseProjectSpacePage", () => {
	it("rejects pages that are not version 1", () => {
		expect(() => parseProjectSpacePage({ ...page("n", {}), version: 2 }, "n")).toThrow(
			"invalid_project_space_page",
		);
	});
});

describe("refreshing from the coordinator's route", () => {
	it("caches only the records of this device's Spaces", async () => {
		const store = new BetterSqliteCoordinatorStore(":memory:");
		vi.spyOn(store, "close").mockResolvedValue();
		const app = createCoordinatorApp({
			storeFactory: () => store,
			requestVerifier: async () => true,
			runtime: { adminSecret: () => "test-secret", now: clock },
		});
		await store.createGroup("group-a");
		for (const [deviceId, scopeId] of [
			["laptop", "space-personal"],
			["studio", "space-workshop"],
		] as const) {
			await store.enrollDevice("group-a", {
				deviceId,
				fingerprint: `${deviceId}-fp`,
				publicKey: deviceId,
			});
			await store.upsertPresence({
				groupId: "group-a",
				deviceId,
				addresses: [],
				ttlS: 300,
				capabilities: { sync_features: [PROJECT_SPACE_RECORDS_FEATURE] },
			});
			await store.createScope({ scopeId, label: scopeId, groupId: "group-a", membershipEpoch: 1 });
			await store.grantScopeMembership({
				scopeId,
				deviceId,
				effectId: `g:${scopeId}`,
				membershipEpoch: 1,
			});
		}
		for (const [name, scopeId] of [
			["garden-api", "space-personal"],
			["sensor-firmware", "space-workshop"],
		]) {
			await store.setProjectSpace({
				groupId: "group-a",
				projectName: name,
				scopeId,
				approvedRemotes: [],
				effectId: `e:${name}`,
			});
		}
		const fetchPage: ProjectSpacePageFetcher = async ({ groupId, afterRevision, nonce }) => {
			const response = await app.request(
				`https://coordinator.example.test/v1/project-spaces?group_id=${groupId}&after_revision=${afterRevision}`,
				{
					headers: {
						"X-Opencode-Device": "laptop",
						"X-Opencode-Signature": "v2:test-signature",
						"X-Opencode-Timestamp": String(Math.floor(Date.now() / 1000)),
						"X-Opencode-Nonce": nonce,
					},
				},
			);
			return response.json();
		};

		const result = await refreshProjectSpaceCache(db, AUTHORITY, fetchPage, clock);

		expect(result.status).toBe("refreshed");
		expect([...readCachedProjectSpaces(db, AUTHORITY).keys()]).toEqual(["garden-api"]);
	});
});

describe("a change of only a Project's approved remotes", () => {
	it("queues no removal for the Space the Project stays in", async () => {
		const fetchPage: ProjectSpacePageFetcher = async ({ nonce }) =>
			page(nonce, {
				records: [garden("space-personal", 2)],
				changes: [
					{
						revision: 2,
						project_name: "garden-api",
						left_scope_id: "space-personal",
						entered_scope_id: "space-personal",
						approved_remotes: [REMOTE],
					},
				],
			});

		const result = await refreshProjectSpaceCache(db, AUTHORITY, fetchPage, clock);

		expect(result).toMatchObject({ status: "refreshed", records: 1, removals: 0 });
		expect(readPendingProjectSpaceRemovals(db, AUTHORITY)).toEqual([]);
	});
});

describe("a change that left several of this device's Spaces", () => {
	it("keeps a removal notice for each Space under the change's one revision", async () => {
		const fetchPage: ProjectSpacePageFetcher = async ({ nonce }) =>
			page(nonce, {
				scope_ids: ["space-personal", "space-workshop"],
				changes: [
					{ revision: 4, project_name: "garden-api", left_scope_id: "space-personal" },
					{ revision: 4, project_name: "garden-api", left_scope_id: "space-workshop" },
				],
			});

		const result = await refreshProjectSpaceCache(db, AUTHORITY, fetchPage, clock);

		expect(result).toMatchObject({ status: "refreshed", records: 0, removals: 2 });
		expect(readPendingProjectSpaceRemovals(db, AUTHORITY)).toEqual([
			{ revision: 4, projectName: "garden-api", scopeId: "space-personal" },
			{ revision: 4, projectName: "garden-api", scopeId: "space-workshop" },
		]);
	});

	it("refuses one revision shared by two Projects", async () => {
		const fetchPage: ProjectSpacePageFetcher = async ({ nonce }) =>
			page(nonce, {
				changes: [
					{ revision: 4, project_name: "garden-api", left_scope_id: "space-personal" },
					{ revision: 4, project_name: "orchard", left_scope_id: "space-personal" },
				],
			});

		expect(await refreshProjectSpaceCache(db, AUTHORITY, fetchPage, clock)).toMatchObject({
			status: "stale",
		});
		expect(readPendingProjectSpaceRemovals(db, AUTHORITY)).toEqual([]);
	});
});
