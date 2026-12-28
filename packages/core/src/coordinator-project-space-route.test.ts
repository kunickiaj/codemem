import { beforeEach, describe, expect, it, vi } from "vitest";
import { BetterSqliteCoordinatorStore } from "./better-sqlite-coordinator-store.js";
import { createCoordinatorApp } from "./coordinator-api.js";
import { PROJECT_SPACE_RECORDS_FEATURE } from "./coordinator-project-space-store.js";

const ORIGIN = "https://coordinator.example.test";
const GROUP = "group-a";
const SECRET = "test-secret";
const REMOTE = "example.test/team/garden-api";

let store: BetterSqliteCoordinatorStore;
let app: ReturnType<typeof createCoordinatorApp>;
let nonce = 0;

beforeEach(async () => {
	store = new BetterSqliteCoordinatorStore(":memory:");
	vi.spyOn(store, "close").mockResolvedValue();
	app = createCoordinatorApp({
		storeFactory: () => store,
		// Signature checks are covered by the shared authorizer. This seam keeps requests in-process.
		requestVerifier: async () => true,
		runtime: { adminSecret: () => SECRET, now: () => new Date().toISOString() },
	});
	await store.createGroup(GROUP);
	for (const [deviceId, scopeId] of [
		["laptop", "space-personal"],
		["studio", "space-workshop"],
	] as const) {
		await store.enrollDevice(GROUP, {
			deviceId,
			fingerprint: `${deviceId}-fp`,
			publicKey: `${deviceId}-public-key`,
		});
		await store.upsertPresence({
			groupId: GROUP,
			deviceId,
			addresses: [],
			ttlS: 300,
			capabilities: { sync_features: [PROJECT_SPACE_RECORDS_FEATURE] },
		});
		await store.createScope({ scopeId, label: scopeId, groupId: GROUP, membershipEpoch: 1 });
		await store.grantScopeMembership({
			scopeId,
			deviceId,
			effectId: `grant:${scopeId}`,
			membershipEpoch: 1,
		});
	}
});

async function setSpace(
	body: Record<string, unknown>,
	secret: string | null = SECRET,
	path = "project-spaces",
) {
	const response = await app.request(`${ORIGIN}/v1/admin/groups/${GROUP}/${path}`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			...(secret ? { "X-Codemem-Coordinator-Admin": secret } : {}),
		},
		body: JSON.stringify(body),
	});
	return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function readAs(deviceId: string | null, query = `group_id=${GROUP}`) {
	nonce += 1;
	const headers: Record<string, string> = deviceId
		? {
				"X-Opencode-Device": deviceId,
				"X-Opencode-Signature": "v2:test-signature",
				"X-Opencode-Timestamp": String(Math.floor(Date.now() / 1000)),
				"X-Opencode-Nonce": `test-nonce-${nonce}`,
			}
		: {};
	const response = await app.request(`${ORIGIN}/v1/project-spaces?${query}`, { headers });
	return { status: response.status, text: await response.text() };
}

const garden = (scopeId: string | null, effectId: string, approvedRemotes: string[] = []) => ({
	project_name: "garden-api",
	scope_id: scopeId,
	approved_remotes: approvedRemotes,
	effect_id: effectId,
});

it("lets only the admin secret record a Project's Space", async () => {
	expect((await setSpace(garden("space-personal", "effect-1"), null)).status).toBe(401);
	expect((await setSpace(garden("space-personal", "effect-1"), "wrong")).status).toBe(401);

	const created = await setSpace(garden("space-personal", "effect-1", [REMOTE]));

	expect(created).toMatchObject({ status: 201, body: { change: { revision: 1 } } });
	const list = await app.request(`${ORIGIN}/v1/admin/groups/${GROUP}/project-spaces`, {
		headers: { "X-Codemem-Coordinator-Admin": SECRET },
	});
	expect(await list.json()).toMatchObject({
		items: [{ project_name: "garden-api", scope_id: "space-personal" }],
	});
	expect((await app.request(`${ORIGIN}/v1/admin/groups/${GROUP}/project-spaces`)).status).toBe(401);
});

it("answers each refusal with its code", async () => {
	expect(await setSpace(garden("space-missing", "effect-1"))).toEqual({
		status: 404,
		body: { error: "project_space_scope_not_found" },
	});
	expect(
		await setSpace({ ...garden("space-personal", "effect-1"), approved_remotes: "x" }),
	).toEqual({ status: 400, body: { error: "invalid_project_space_input" } });
	await store.upsertPresence({ groupId: GROUP, deviceId: "laptop", addresses: [], ttlS: 300 });
	expect(await setSpace(garden("space-personal", "effect-1"))).toEqual({
		status: 409,
		body: { error: "project_space_older_members" },
	});
});

it("refuses a write whose expected revision is stale", async () => {
	await setSpace(garden("space-personal", "effect-1"));
	await setSpace(garden("space-workshop", "effect-2"));

	expect(await setSpace({ ...garden("space-personal", "effect-3"), expected_revision: 1 })).toEqual(
		{
			status: 409,
			body: { error: "project_space_revision_conflict" },
		},
	);
	expect(
		await setSpace({ ...garden("space-personal", "effect-4"), expected_revision: "2" }),
	).toEqual({ status: 400, body: { error: "invalid_project_space_input" } });
	expect(
		await setSpace({ ...garden("space-personal", "effect-5"), expected_revision: 2 }),
	).toMatchObject({ status: 201, body: { change: { revision: 3 } } });
});

it("writes a reviewed change only for the revision and members it names", async () => {
	const reviewed = (body: Record<string, unknown>, secret: string | null = SECRET) =>
		setSpace(
			{
				...garden("space-personal", "effect-1"),
				expected_revision: null,
				reviewed_last_change: null,
				...body,
			},
			secret,
			"project-spaces/reviewed",
		);
	const laptop = {
		scope_id: "space-personal",
		device_id: "laptop",
		public_key: "laptop-public-key",
		identity_id: null,
		receives: true,
	};

	expect((await reviewed({ reviewed_audience: [laptop] }, null)).status).toBe(401);
	for (const body of [
		{},
		{ reviewed_audience: "laptop" },
		{ reviewed_audience: [{ ...laptop, receives: "yes" }] },
		{ reviewed_audience: [laptop], expected_revision: undefined },
		{ reviewed_audience: [laptop], reviewed_last_change: undefined },
		{ reviewed_audience: [laptop], reviewed_last_change: "1" },
	])
		expect(await reviewed(body)).toEqual({
			status: 400,
			body: { error: "invalid_project_space_input" },
		});
	expect(await reviewed({ reviewed_audience: [{ ...laptop, device_id: "studio" }] })).toEqual({
		status: 409,
		body: { error: "project_space_audience_changed" },
	});
	expect(await store.listProjectSpaces(GROUP)).toEqual([]);

	expect(await reviewed({ reviewed_audience: [laptop] })).toMatchObject({
		status: 201,
		body: { change: { revision: 1 } },
	});
	// A retry of a recorded request returns its change, even once the members have changed.
	await store.revokeScopeMembership({
		scopeId: "space-personal",
		deviceId: "laptop",
		effectId: "revoke",
	});
	expect(await reviewed({ reviewed_audience: [laptop] })).toMatchObject({
		status: 201,
		body: { change: { revision: 1 } },
	});
});

it("gives an admin one Project's last change, which outlives its record", async () => {
	const read = async (query: string) => {
		const response = await app.request(
			`${ORIGIN}/v1/admin/groups/${GROUP}/project-spaces${query}`,
			{ headers: { "X-Codemem-Coordinator-Admin": SECRET } },
		);
		return response.json();
	};
	expect(await read("?project_name=garden-api")).toEqual({
		items: [],
		last_change: null,
		space_access_revisions: [],
	});
	await setSpace(garden("space-personal", "effect-1"));
	await setSpace(garden(null, "effect-2"));
	await setSpace({ ...garden("space-personal", "effect-3"), project_name: "orchard" });

	expect(await read("?project_name=garden-api")).toMatchObject({
		items: [{ project_name: "orchard" }],
		last_change: 2,
	});
	expect(await read("")).not.toHaveProperty("last_change");
});

it("shows a device only the records and changes of its own Spaces", async () => {
	await setSpace(garden("space-personal", "effect-1", [REMOTE]));
	await setSpace(garden("space-workshop", "effect-2", [REMOTE]));

	const laptop = await readAs("laptop");
	const studio = await readAs("studio");

	expect(laptop.status).toBe(200);
	expect(JSON.parse(laptop.text)).toMatchObject({
		scope_ids: ["space-personal"],
		records: [],
		changes: [
			{ revision: 1, left_scope_id: null, entered_scope_id: "space-personal" },
			{
				revision: 2,
				left_scope_id: "space-personal",
				entered_scope_id: null,
				approved_remotes: [],
			},
		],
		complete: true,
	});
	expect(laptop.text).not.toContain("space-workshop");
	expect(JSON.parse(studio.text)).toMatchObject({
		scope_ids: ["space-workshop"],
		records: [
			{ project_name: "garden-api", scope_id: "space-workshop", approved_remotes: [REMOTE] },
		],
		changes: [{ revision: 2, left_scope_id: null, entered_scope_id: "space-workshop" }],
	});
	expect(studio.text).not.toContain("space-personal");
	expect(
		JSON.parse((await readAs("laptop", `group_id=${GROUP}&after_revision=1`)).text),
	).toMatchObject({
		changes: [{ revision: 2 }],
	});
});

it("hides a Space that moved to another group from members granted before the move", async () => {
	await store.createGroup("group-b");
	await store.enrollDevice("group-b", {
		deviceId: "laptop",
		fingerprint: "laptop-fp",
		publicKey: "laptop-public-key",
	});
	await store.updateScope({ scopeId: "space-personal", groupId: "group-b" });
	const response = await app.request(`${ORIGIN}/v1/admin/groups/group-b/project-spaces`, {
		method: "POST",
		headers: { "Content-Type": "application/json", "X-Codemem-Coordinator-Admin": SECRET },
		body: JSON.stringify(garden("space-personal", "effect-1", [REMOTE])),
	});
	expect(response.status).toBe(201);

	const laptop = await readAs("laptop", "group_id=group-b");

	expect(JSON.parse(laptop.text)).toMatchObject({ scope_ids: [], records: [], changes: [] });
	expect(laptop.text).not.toContain("garden-api");
});

it("refuses reads that are unsigned or malformed", async () => {
	expect((await readAs(null)).status).toBe(401);
	expect((await readAs("laptop", "")).status).toBe(400);
	expect((await readAs("laptop", `group_id=${GROUP}&after_revision=-1`)).status).toBe(400);
});

describe("a change that names the Spaces the Project's memories sit in", () => {
	it("reaches a member of each source Space once per Space, and nobody else's Spaces", async () => {
		await store.createScope({ scopeId: "space-garage", label: "garage", groupId: GROUP });
		await store.grantScopeMembership({
			scopeId: "space-garage",
			deviceId: "laptop",
			effectId: "grant:space-garage",
			membershipEpoch: 1,
		});

		const created = await setSpace({
			...garden("space-workshop", "effect-1"),
			source_scope_ids: ["space-personal", "space-garage"],
		});

		expect(created).toMatchObject({
			status: 201,
			body: { change: { source_scope_ids: ["space-garage", "space-personal"] } },
		});
		expect(JSON.parse((await readAs("laptop")).text).changes).toEqual([
			{
				revision: 1,
				project_name: "garden-api",
				left_scope_id: "space-garage",
				entered_scope_id: null,
				approved_remotes: [],
			},
			{
				revision: 1,
				project_name: "garden-api",
				left_scope_id: "space-personal",
				entered_scope_id: null,
				approved_remotes: [],
			},
		]);
		const studio = await readAs("studio");
		expect(JSON.parse(studio.text).changes).toMatchObject([
			{ revision: 1, left_scope_id: null, entered_scope_id: "space-workshop" },
		]);
		expect(studio.text).not.toContain("space-personal");
	});

	it("refuses source Spaces that are not a list of Space ids", async () => {
		expect(
			await setSpace({
				...garden("space-workshop", "effect-1"),
				source_scope_ids: "space-personal",
			}),
		).toEqual({ status: 400, body: { error: "invalid_project_space_input" } });
		expect(
			await setSpace({
				...garden("space-workshop", "effect-2"),
				source_scope_ids: ["space-workshop"],
			}),
		).toEqual({ status: 400, body: { error: "invalid_project_space_input" } });
		expect(
			await setSpace({
				...garden("space-workshop", "effect-3"),
				source_scope_ids: ["space-missing"],
			}),
		).toEqual({ status: 404, body: { error: "project_space_scope_not_found" } });
	});
});

it("checks access revisions only on the path that asks for them", async () => {
	store.db
		.prepare("INSERT INTO coordinator_managed_scopes VALUES ('space-personal', 'c', ?, 4)")
		.run(GROUP);
	const reviewed = {
		...garden("space-personal", "effect-1"),
		expected_revision: null,
		reviewed_last_change: null,
		reviewed_audience: [
			{
				scope_id: "space-personal",
				device_id: "laptop",
				public_key: "laptop-public-key",
				identity_id: null,
				receives: true,
			},
		],
	};
	const at = (revision: number) => ({
		...reviewed,
		reviewed_access_revisions: [{ scope_id: "space-personal", revision }],
	});
	const write = (body: Record<string, unknown>, path: string) => setSpace(body, SECRET, path);

	expect((await write(reviewed, "project-spaces/reviewed-access")).status).toBe(400);
	expect(await write(at(3), "project-spaces/reviewed-access")).toEqual({
		status: 409,
		body: { error: "project_space_audience_changed" },
	});
	expect((await write(at(4), "project-spaces/reviewed-access")).status).toBe(201);
	// The earlier path, which older clients use, takes no revisions and ignores one.
	const earlier = { ...at(3), effect_id: "effect-2", expected_revision: 1 };
	expect(
		(await write({ ...earlier, reviewed_last_change: 1 }, "project-spaces/reviewed")).status,
	).toBe(201);
});
