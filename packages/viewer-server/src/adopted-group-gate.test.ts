import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	connect,
	initTestSchema,
	MemoryStore,
	PROJECT_SHARES_PAUSED_REFUSAL,
	rememberAdoptedCoordinatorGroup,
} from "@codemem/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { legacyTeamCandidateId } from "../../core/src/recipient-policy-identifiers.js";
import { recordTeamCoordinatorLink } from "../../core/src/team-member-removal-lookup.js";
import { ADOPTED_GROUP_ROUTES, type AdoptedGroupRule } from "./adopted-group-gate.js";
import { createApp } from "./index.js";

const URL = "http://127.0.0.1:9";
const ADMIN = {
	sync_coordinator_url: URL,
	sync_coordinator_groups: ["group-a"],
	sync_coordinator_admin_secret: "fixture-secret",
};
const NOW = "2026-12-27T12:00:00.000Z";

let directory: string;
let store: MemoryStore;

const configure = (value: Record<string, unknown>) =>
	writeFileSync(join(directory, "config.json"), JSON.stringify(value));

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "adopted-group-gate-"));
	vi.stubEnv("CODEMEM_CONFIG", join(directory, "config.json"));
	vi.stubEnv("CODEMEM_KEYS_DIR", join(directory, "keys"));
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	for (const name of ["URL", "GROUP", "GROUPS", "ADMIN_SECRET"])
		vi.stubEnv(`CODEMEM_SYNC_COORDINATOR_${name}`, undefined);
	configure(ADMIN);
	const dbPath = join(directory, "db.sqlite");
	const db = connect(dbPath);
	initTestSchema(db);
	db.close();
	store = new MemoryStore(dbPath);
});

afterEach(() => {
	store.close();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	rmSync(directory, { recursive: true, force: true });
});

/**
 * The coordinator: the group's state, its one Space, and the devices with access to it. Every
 * request that leaves this device gets one of these answers.
 */
function coordinator(state: "open" | "adopted" | "unreachable", members: string[] = []) {
	const fetch = vi.fn(async (input: RequestInfo | URL) => {
		if (state === "unreachable") throw new TypeError("fetch failed");
		if (String(input).endsWith("/members"))
			return Response.json({
				items: members.map((device_id) => ({ device_id, status: "active" })),
			});
		const space = { scope_id: "space-1", label: "Team code", status: "active" };
		return Response.json({ items: [space], group_access: state });
	});
	vi.stubGlobal("fetch", fetch);
}

/**
 * Paths registered for every method: middleware, and the account routes that dispatch by hand,
 * none of which changes sharing. A new one has to be looked at, then listed here.
 */
const ANY_METHOD_PATHS = [
	"/*",
	"/api/account/link-operations",
	"/api/account/link-operations/*",
	"/api/account/owner-recovery",
	"/api/account/owner-recovery/*",
	"/api/config",
	"/api/config/*",
	"/api/coordinator/admin",
	"/api/coordinator/admin/*",
	"/api/memories/*",
	"/api/memories/correction",
	"/api/memories/forget",
	"/api/memories/ownership/*",
	"/api/memories/project",
	"/api/memories/visibility",
	"/api/memory",
	"/api/memory-tools/:name",
	"/api/memory/:id/context",
	"/api/observer-model-check",
	"/api/pi/sessions/search",
	"/api/runtime",
	"/api/sync/*",
	"/api/sync/admin-work/*",
	"/api/sync/bootstrap-grants",
	"/api/sync/bootstrap-grants/*",
	"/api/sync/devices/refused-access",
	"/api/sync/devices/removals",
	"/api/sync/new-project",
	"/api/sync/new-project/*",
	"/api/sync/project-invites/*",
	"/api/sync/project-records/v1/apply",
	"/api/sync/project-records/v1/preview",
	"/api/sync/project-records/v1/remotes",
	"/api/sync/recipient-policy/v1/device-inventory",
	"/api/sync/share-operations/:operationId",
	"/api/sync/share-operations/:operationId/*",
	"/api/sync/space-access",
	"/api/sync/space-access/*",
	"/api/sync/status",
	"/api/sync/team-access/*",
	"/api/sync/team-invitations/*",
	"/api/sync/space-invitations/*",
	"/api/sync/team-setup/v1",
	"/api/sync/team-setup/v1/*",
];

const writes = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const app = () => createApp({ storeFactory: () => store });
const gated = (kind: AdoptedGroupRule["kind"]) =>
	Object.entries(ADOPTED_GROUP_ROUTES)
		.filter(([, rule]) => rule.kind === kind)
		.map(([key]) => key);

async function send(key: string, body: Record<string, unknown> = {}, on = app()) {
	const [method = "", path = ""] = key.split(" ");
	const url = path
		.replace(":operationId", `share_${"0".repeat(40)}`)
		.replace(/(?<=\/):\w+/gu, "group-a");
	const response = await on.request(url, {
		method,
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	const payload = (await response.json().catch(() => ({}))) as { error?: string; detail?: string };
	return { status: response.status, ...payload };
}

const refused = async (key: string, body?: Record<string, unknown>) =>
	(await send(key, body)).error === "group_adopted";

describe("every write route has a rule for an adopted group", () => {
	it("lists each route that the Viewer can mount, and no other", () => {
		const everything = createApp({
			storeFactory: () => store,
			createDeviceRemovalRefreshHooks: (() => ({})) as never,
			memoryToolCall: (async () => ({})) as never,
			viewerAuthority: {} as never,
			accountLink: { readContext: () => null, registry: {}, ownerRecovery: {} } as never,
			checkoutShadow: { signal: new AbortController().signal } as never,
		});
		const mounted = everything.routes
			.filter((route) => writes.has(route.method))
			.map((route) => `${route.method} ${route.path}`);
		expect([...new Set(mounted)].filter((key) => !(key in ADOPTED_GROUP_ROUTES))).toEqual([]);
		const dispatchers = everything.routes.filter(
			(route) => route.method === "ALL" && !route.path.startsWith("/assets"),
		);
		expect([...new Set(dispatchers.map((route) => route.path))].sort()).toEqual(
			[...ANY_METHOD_PATHS].sort(),
		);
		// A refused route is mounted twice: the refusal and the route itself.
		for (const [key, rule] of Object.entries(ADOPTED_GROUP_ROUTES)) {
			const handlers = mounted.filter((route) => route === key).length;
			const isRefusal = rule.kind.startsWith("off");
			expect(handlers, key).toBeGreaterThanOrEqual(isRefusal ? 2 : 0);
		}
		const unmounted = Object.keys(ADOPTED_GROUP_ROUTES).filter((key) => !mounted.includes(key));
		expect(unmounted).toEqual([]);
	});
});

describe("a share route while Project shares are paused", () => {
	it.each(gated("shares_paused"))("%s answers without asking about the group", async (key) => {
		coordinator("adopted");
		expect(await refused(key)).toBe(false);
		expect(fetch).not.toHaveBeenCalled();
	});

	it("is refused as paused", async () => {
		coordinator("adopted");
		const answer = await send("POST /api/sync/project-invites");
		expect(answer).toMatchObject({ status: 409, error: PROJECT_SHARES_PAUSED_REFUSAL.error });
	});
});

describe("removing a person from a Team", () => {
	const TEAM = "POST /api/sync/recipient-policy/v1/teams/:teamId";

	it("reaches its route in an adopted group, while device decisions stay refused", async () => {
		coordinator("adopted");
		expect(await refused(`${TEAM}/member-removals/commit`)).toBe(false);
		expect(await refused(`${TEAM}/devices/:deviceId/decision`)).toBe(true);
	});
});

describe("the adopted groups that the page reads", () => {
	const read = async () => (await app().request("/api/sync/adopted-groups")).json();

	it("lists the adopted groups, and says whether that is all of them", async () => {
		coordinator("adopted");
		expect(await read()).toEqual({ groups: ["group-a"], all: true });
		coordinator("open");
		configure({ ...ADMIN, sync_coordinator_groups: ["group-b"] });
		expect(await read()).toEqual({ groups: [], all: false });
	});

	it("uses what it has seen on a device without the admin secret", async () => {
		configure({
			...ADMIN,
			sync_coordinator_admin_secret: "",
			sync_coordinator_groups: ["group-a", "group-b"],
		});
		rememberAdoptedCoordinatorGroup(store.db, { coordinatorUrl: URL, groupId: "group-a" });
		expect(await read()).toEqual({ groups: ["group-a"], all: false });
	});

	it("answers about a group that this device isn't configured for", async () => {
		configure({ ...ADMIN, sync_coordinator_groups: [] });
		coordinator("adopted");
		const answer = await app().request("/api/sync/adopted-groups?group_id=group-z");
		expect(await answer.json()).toEqual({ groups: ["group-z"], all: true });
	});

	it("lists nothing without a coordinator", async () => {
		configure({});
		expect(await read()).toEqual({ groups: [], all: false });
	});
});

describe("a route that is turned off", () => {
	it.each(gated("off"))("%s refuses in an adopted group, with the reason", async (key) => {
		coordinator("adopted");
		const answer = await send(key);
		expect(answer).toMatchObject({ status: 409, error: "group_adopted" });
		expect(answer.detail).toMatch(/\. Reload the page to see current settings\.$/u);
	});

	it.each(gated("off"))("%s works as before in another group", async (key) => {
		coordinator("open");
		expect(await refused(key)).toBe(false);
	});

	const commit = "POST /api/sync/recipient-policy/v1/edges/commit";

	it("stays refused when the coordinator can't be reached after an adoption was seen", async () => {
		coordinator("adopted");
		expect(await refused(commit)).toBe(true);
		coordinator("unreachable");
		expect(await refused(commit)).toBe(true);
	});

	it("works as before when nothing ever said that the group is adopted", async () => {
		coordinator("unreachable");
		expect(await refused(commit)).toBe(false);
	});

	it("is refused on a device without the admin secret that has seen the adoption", async () => {
		configure({ ...ADMIN, sync_coordinator_admin_secret: "" });
		coordinator("open");
		const finish = "POST /api/sync/team-setup/v1/:candidateRef/finish";
		expect(await refused(finish)).toBe(false);
		rememberAdoptedCoordinatorGroup(store.db, { coordinatorUrl: URL, groupId: "group-a" });
		expect(await refused(finish)).toBe(true);
	});

	const space = "PATCH /api/coordinator/admin/groups/:group_id/scopes/:scope_id";

	it("refuses a change of a Space's technical fields, and takes a new name", async () => {
		coordinator("adopted");
		expect(await refused(space, { kind: "personal" })).toBe(true);
		expect(await refused(space, { membership_epoch: 4 })).toBe(true);
		vi.mocked(fetch).mockClear();
		expect(await refused(space, { label: "New name" })).toBe(false);
		expect(fetch).not.toHaveBeenCalledWith(expect.stringMatching(/\/scopes$/u), expect.anything());
	});
});

describe("a Team route on a device with an adopted group and an open one", () => {
	const teamRoutes = gated("off").filter((key) => /:teamId|:candidateRef/u.test(key));

	/** `group-a` is adopted and `group-b` isn't. Team `team-a` and `team-b` are theirs. */
	function twoGroups() {
		configure({ ...ADMIN, sync_coordinator_groups: ["group-a", "group-b"] });
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL) =>
				Response.json({
					items: [],
					group_access: String(input).includes("/group-a/") ? "adopted" : "open",
				}),
			),
		);
		for (const group of ["a", "b"])
			recordTeamCoordinatorLink(store.db, {
				teamId: `team-${group}`,
				coordinatorId: URL,
				groupId: `group-${group}`,
				now: NOW,
			});
	}

	const of = (key: string, group: "a" | "b") =>
		key
			.replace(":teamId", `team-${group}`)
			.replace(":candidateRef", legacyTeamCandidateId(URL, `group-${group}`));

	it.each(teamRoutes)("%s follows the Team's own group", async (key) => {
		twoGroups();
		expect(await refused(of(key, "a"))).toBe(true);
		expect(await refused(of(key, "b"))).toBe(false);
	});

	it.each(teamRoutes)("%s is refused for a Team whose group isn't known", async (key) => {
		twoGroups();
		expect(await refused(key)).toBe(true);
	});
});

/** Person `alex` with device `laptop`, and what this device's own copy says about its access. */
function seed(copy?: "active") {
	store.db
		.prepare(
			`INSERT INTO identity_devices(device_id, identity_id, display_name, status, provenance,
			 revision, migration_state, idempotency_key, created_at, updated_at)
			 VALUES ('laptop', 'alex', 'Laptop', 'active', 'test', '1', 'ready', 'laptop', ?, ?)`,
		)
		.run(NOW, NOW);
	if (!copy) return;
	store.db
		.prepare(
			`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, coordinator_id,
			 group_id, membership_epoch, status, created_at, updated_at)
			 VALUES ('space-1', 'Team code', 'team', 'coordinator', ?, 'group-a', 1, 'active', ?, ?)`,
		)
		.run(URL, NOW, NOW);
	store.db
		.prepare(
			`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch, updated_at)
			 VALUES ('space-1', 'laptop', 'member', ?, 1, ?)`,
		)
		.run(copy, NOW);
}

const CONCERNING: [string, Record<string, unknown>][] = [
	["POST /api/sync/actors/merge", { primary_actor_id: "sam", secondary_actor_id: "alex" }],
	["POST /api/sync/actors/deactivate", { actor_id: "alex" }],
	["POST /api/sync/peers/identity", { peer_device_id: "laptop", actor_id: "sam" }],
	["POST /api/sync/legacy-devices/claim", { origin_device_id: "laptop" }],
	[
		"POST /api/sync/recipient-policy/v1/device-bindings/commit",
		{ bindings: [{ deviceId: "laptop", targetIdentityId: "sam" }], reviewedInventoryDigest: "d" },
	],
];

describe("a change of who a device belongs to", () => {
	it("covers every such route", () => {
		expect(CONCERNING.map(([key]) => key).sort()).toEqual(gated("off_while_access").sort());
	});

	const STILL = "still has access to Team code. Remove that access first.";
	const UNCHECKED = "couldn't check with the coordinator";

	it.each(CONCERNING)("%s is refused while the coordinator lists the device", async (key, body) => {
		coordinator("adopted", ["laptop"]);
		seed();
		const answer = await send(key, body);
		expect(answer).toMatchObject({ status: 409, error: "group_adopted" });
		expect(answer.detail).toContain(STILL);
	});

	it.each(CONCERNING)("%s works once the coordinator lists no access", async (key, body) => {
		coordinator("adopted");
		seed("active");
		expect(await refused(key, body)).toBe(false);
	});

	it.each(CONCERNING)("%s is refused when access can't be checked", async (key, body) => {
		coordinator("unreachable");
		seed();
		rememberAdoptedCoordinatorGroup(store.db, { coordinatorUrl: URL, groupId: "group-a" });
		const answer = await send(key, body);
		expect(answer).toMatchObject({ status: 409, error: "group_adopted" });
		expect(answer.detail).toContain(UNCHECKED);
	});

	const deactivate = "POST /api/sync/actors/deactivate";
	const remember = () =>
		rememberAdoptedCoordinatorGroup(store.db, { coordinatorUrl: URL, groupId: "group-a" });

	it("sends nothing to an address with a fragment, even after the adoption was seen", async () => {
		configure({ ...ADMIN, sync_coordinator_url: `${URL}/#part` });
		coordinator("adopted");
		seed();
		remember();
		expect((await send(deactivate, { actor_id: "alex" })).detail).toContain(UNCHECKED);
		expect(fetch).not.toHaveBeenCalled();
	});

	it.each([
		["Spaces", { maintenance: true }, { items: [] }],
		["members", { items: [{ scope_id: "space-1", label: "Team code" }] }, "<html></html>"],
		["a member", { items: [{ scope_id: "space-1", label: "Team code" }] }, { items: [{}] }],
		["Spaces with an empty row", { items: [null] }, { items: [] }],
		["a Space without a label", { items: [{ scope_id: "space-1" }] }, { items: [] }],
		["a Space without an ID", { items: [{ label: "Team code" }] }, { items: [] }],
	])("doesn't take an unreadable list of %s as no access", async (_name, spaces, members) => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL) => {
				const answer = String(input).endsWith("/members") ? members : spaces;
				return typeof answer === "string" ? new Response(answer) : Response.json(answer);
			}),
		);
		seed();
		remember();
		expect((await send(deactivate, { actor_id: "alex" })).detail).toContain(UNCHECKED);
	});

	it.each([
		["POST /api/sync/actors/merge", { primary_actor_id: ["sam"], secondary_actor_id: ["alex"] }],
		["POST /api/sync/actors/deactivate", { actor_id: ["alex"] }],
		["POST /api/sync/peers/identity", { peer_device_id: ["laptop"], actor_id: "sam" }],
		["POST /api/sync/legacy-devices/claim", { origin_device_id: ["laptop"] }],
	])("%s reads an ID sent as a list the way the route does", async (key, body) => {
		coordinator("adopted", ["laptop"]);
		seed();
		expect((await send(key, body)).detail).toContain(STILL);
	});
});
