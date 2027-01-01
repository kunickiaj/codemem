import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "@codemem/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addTeam, adoptedCoordinator } from "../../../core/src/adopted-coordinator-test-fixture.js";
import { teamInvitationAdminRoutes } from "./team-invitations.js";

const TEAM = "/api/sync/team-invitations/team-a";
const AT = "2027-01-01T00:00:00.000Z";
const LINK = `https://coordinator.example.test/person-invitations/v1#${"t".repeat(43)}`;

let directory: string;
let store: MemoryStore;
let app: ReturnType<typeof teamInvitationAdminRoutes>;
/** What the coordinator answers on its invitation routes, by method and path ending. */
let replies: Map<string, () => Response>;
/** The invitation requests that reached it. */
let asked: string[];

const json = (status: number, body: unknown) => () =>
	new Response(JSON.stringify(body), { status });

const invitation = (id: string, overrides: Record<string, unknown> = {}) => ({
	invitation_id: id,
	group_id: "group-a",
	destination_kind: "team",
	destination_id: "team-a",
	intended_email: `${id}@example.test`,
	state: "invited",
	created_at: AT,
	expires_at: AT,
	cancelled_at: null,
	...overrides,
});

beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "team-invitations-"));
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	vi.stubEnv("CODEMEM_CONFIG", join(directory, "config.json"));
	const coordinator = await adoptedCoordinator({
		directory,
		groupId: "group-a",
		deviceIds: ["phone"],
		spaces: { "space-a": ["phone"] },
	});
	addTeam(coordinator, { groupId: "group-a", teamId: "team-a", scopeIds: ["space-a"] });
	const { device, remoteUrl, adminSecret } = coordinator.target;
	vi.stubEnv("CODEMEM_KEYS_DIR", device.keysDir);
	store = new MemoryStore(device.dbPath);
	replies = new Map();
	asked = [];
	const answerRest = coordinator.fetch.getMockImplementation();
	coordinator.fetch.mockImplementation(async (url, init) => {
		const path = new URL(url).pathname;
		if (!path.includes("person-invitations")) return answerRest?.(url, init) as Promise<Response>;
		const key = `${init.method} ${path.slice(path.indexOf("person-invitations"))}`;
		asked.push(key);
		const reply = replies.get(key);
		if (!reply) return new Response("{}", { status: 404 });
		const response = await reply();
		// A signed request only takes an answer that carries its nonce.
		const nonce = new Headers(init.headers).get("X-Opencode-Nonce");
		if (!nonce || !response.ok) return response;
		const body = (await response.json()) as object;
		return json(response.status, { ...body, request_nonce: nonce })();
	});
	app = teamInvitationAdminRoutes(() => store, {
		readCoordinatorConfig: () =>
			({
				syncCoordinatorUrl: remoteUrl,
				syncCoordinatorAdminSecret: adminSecret,
				syncCoordinatorGroups: ["group-a"],
			}) as never,
	});
});

afterEach(() => {
	store.close();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

async function call(method: "GET" | "POST", path: string, body?: object) {
	const response = await app.request(path, {
		method,
		headers: { "Content-Type": "application/json" },
		body: body && JSON.stringify(body),
	});
	return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

const LIST = "GET person-invitations";
const CREATE = "POST person-invitations";

const listOf = (items: unknown[]) => replies.set(LIST, json(200, { version: 1, items }));

describe("a Team's invitations", () => {
	it("lists the Team's open ones with how far each person is", async () => {
		listOf([
			invitation("open"),
			invitation("asks", { state: "claimed" }),
			invitation("approved-one", { state: "claimed" }),
			invitation("done", { state: "approved", intended_email: null }),
			invitation("elsewhere", { destination_id: "team-b" }),
			invitation("a-space", { destination_kind: "space" }),
		]);
		const approval = {
			invitation_id: "approved-one",
			approval_id: "approval",
			approved_by_device_id: "phone",
			approved_at: AT,
			expires_at: AT,
		};
		replies.set("GET person-invitations/approvals", json(200, { version: 1, items: [approval] }));

		const { body } = await call("GET", TEAM);

		expect(body).toMatchObject({
			available: true,
			items: [
				{ invitationId: "open", email: "open@example.test", status: "invited" },
				{ invitationId: "asks", status: "needs_approval" },
				{ invitationId: "approved-one", status: "waiting_for_sign_in" },
			],
		});
	});

	it("only says that someone signed in when the coordinator can't say who is approved", async () => {
		listOf([invitation("asks", { state: "claimed" })]);

		const { body } = await call("GET", TEAM);

		expect(body).toMatchObject({ items: [{ status: "signed_in" }] });
	});

	it.each([
		["has no invitation routes", json(404, {})],
		["has no invitation storage", json(503, { error: "person_invitations_unavailable" })],
	])("isn't offered when the coordinator %s", async (_name, reply) => {
		replies.set(LIST, reply);

		await expect(call("GET", TEAM)).resolves.toMatchObject({
			status: 200,
			body: { available: false },
		});
	});

	it("creates one for seven days and returns its link", async () => {
		const now = Date.parse(AT);
		vi.spyOn(Date, "now").mockReturnValue(now);
		replies.set(
			CREATE,
			json(200, {
				version: 1,
				invitation: invitation("new", { intended_email: "person@example.test" }),
				link: LINK,
			}),
		);

		await expect(call("POST", TEAM, { email: "Person@example.test" })).resolves.toMatchObject({
			status: 200,
			body: { invitationId: "new", link: LINK },
		});
	});

	it("says that the coordinator has invitations turned off", async () => {
		replies.set(CREATE, json(409, { error: "person_invitations_off" }));

		await expect(call("POST", TEAM, { email: "person@example.test" })).resolves.toMatchObject({
			body: { detail: "Email invitations are turned off on the coordinator." },
		});
	});

	it.each([
		["no answer", () => Promise.reject(new Error("socket closed"))],
		["a server error", json(500, { error: "internal" })],
	])("asks the admin to read the list after %s, and asks only once", async (_name, reply) => {
		replies.set(CREATE, reply as () => Response);

		const { body } = await call("POST", TEAM, { email: "person@example.test" });

		expect(body).toMatchObject({
			error: "space_access_unconfirmed",
			detail:
				"The coordinator didn't confirm the invitation. Check the list of invitations before you invite this person again.",
		});
		expect(asked.filter((key) => key === CREATE)).toHaveLength(1);
	});

	it("says why the coordinator refused", async () => {
		replies.set(CREATE, json(503, { error: "person_invitation_sign_in_unavailable" }));

		await expect(call("POST", TEAM, { email: "person@example.test" })).resolves.toMatchObject({
			status: 409,
			body: {
				detail: "The coordinator has no sign-in set up, so it can't create invitation links.",
			},
		});
	});

	it("asks nothing without an email address", async () => {
		const { status, body } = await call("POST", TEAM, { email: "person" });

		expect({ status, detail: body.detail }).toEqual({
			status: 409,
			detail: "Enter an email address.",
		});
		expect(asked).toEqual([]);
	});

	it("copies a link and cancels", async () => {
		listOf([invitation("one")]);
		replies.set("POST person-invitations/copy", json(200, { version: 1, link: LINK }));
		replies.set("POST person-invitations/cancel", json(409, { error: "invitation_approved" }));

		await expect(call("POST", `${TEAM}/one/link`)).resolves.toMatchObject({
			body: { link: LINK },
		});
		await expect(call("POST", `${TEAM}/one/cancel`)).resolves.toMatchObject({
			body: { status: "approved" },
		});
	});

	it.each([
		["another Team", { destination_id: "team-b" }],
		["a Space", { destination_kind: "space" }],
	])("neither copies nor cancels an invitation to %s", async (_name, elsewhere) => {
		listOf([invitation("one", elsewhere)]);

		for (const action of ["link", "cancel"]) {
			await expect(call("POST", `${TEAM}/one/${action}`)).resolves.toMatchObject({
				status: 409,
				body: { detail: "This invitation no longer exists. Reload the page." },
			});
		}
		expect(asked).toEqual([LIST, LIST]);
	});

	it("offers nothing on a device without the admin secret", async () => {
		app = teamInvitationAdminRoutes(() => store, { readCoordinatorConfig: () => ({}) as never });

		await expect(call("GET", TEAM)).resolves.toMatchObject({ body: { available: false } });
		await expect(call("POST", TEAM, { email: "person@example.test" })).resolves.toMatchObject({
			status: 409,
		});
		expect(asked).toEqual([]);
	});
});
