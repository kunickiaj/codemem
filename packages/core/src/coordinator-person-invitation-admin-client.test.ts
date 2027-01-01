import { afterEach, describe, expect, it, vi } from "vitest";
import {
	coordinatorCancelPersonInvitationAction,
	coordinatorCopyPersonInvitationLinkAction,
	coordinatorCreatePersonInvitationAction,
	coordinatorListPersonInvitationsAction,
} from "./coordinator-person-invitation-admin-client.js";

const SECRET = "synthetic-admin-secret";
const TARGET = { remoteUrl: "https://coord.example.test/", adminSecret: SECRET };
const AT = "2026-07-26T00:00:00.000Z";
const NAMED = { groupId: "group-a", invitationId: "invitation-a" };

function respond(status: number, body: unknown) {
	const fetchMock = vi.fn(
		async (_url: string, _init: RequestInit) =>
			new Response(typeof body === "string" ? body : JSON.stringify(body), { status }),
	);
	vi.stubGlobal("fetch", fetchMock);
	return fetchMock;
}

afterEach(() => vi.unstubAllGlobals());

const invitation = (overrides: Record<string, unknown> = {}) => ({
	invitation_id: "invitation-a",
	group_id: "group-a",
	destination_kind: "team",
	destination_id: "team-a",
	intended_email: "person@example.test",
	state: "claimed",
	created_at: AT,
	expires_at: AT,
	cancelled_at: null,
	...overrides,
});
const cancelled = (overrides: Record<string, unknown> = {}) =>
	invitation({ state: "cancelled", intended_email: null, cancelled_at: AT, ...overrides });
/** What no answer of these routes should hand to a caller, even when a reply holds it. */
const PRIVATE = { link: "https://x#token", token: "token", claim_subject: "s", public_key: "k" };

const list = () => coordinatorListPersonInvitationsAction(TARGET, { groupId: "group-a" });
const cancel = () => coordinatorCancelPersonInvitationAction(TARGET, NAMED);

describe("listing person invitations", () => {
	it("asks for this group at this version, and returns only the invitation's own fields", async () => {
		const fetchMock = respond(200, { version: 1, items: [{ ...invitation(), ...PRIVATE }] });

		expect(await list()).toStrictEqual([invitation()]);

		const [url, init] = fetchMock.mock.calls[0] ?? [];
		expect(url).toBe(
			"https://coord.example.test/v1/admin/person-invitations?version=1&group_id=group-a",
		);
		expect(init).toMatchObject({ method: "GET", redirect: "error" });
		expect(new Headers(init?.headers).get("X-Codemem-Coordinator-Admin")).toBe(SECRET);
	});

	it.each([
		["another version", { version: 2, items: [] }],
		["no items", { version: 1 }],
		["another group", { version: 1, items: [invitation({ group_id: "group-b" })] }],
		[
			"an unknown state",
			{ version: 1, items: [invitation({ state: "expired", intended_email: null })] },
		],
		["an unusable ID", { version: 1, items: [invitation({ invitation_id: "" })] }],
		["an unusable destination ID", { version: 1, items: [invitation({ destination_id: 7 })] }],
		["no creation time", { version: 1, items: [invitation({ created_at: "soon" })] }],
		["no expiry time", { version: 1, items: [invitation({ expires_at: null })] }],
		["an unknown destination", { version: 1, items: [invitation({ destination_kind: "org" })] }],
		["a waiting one with no email", { version: 1, items: [invitation({ intended_email: null })] }],
		[
			"one invalid item among valid ones",
			{
				version: 1,
				items: [invitation(), invitation({ invitation_id: "invitation-b", intended_email: null })],
			},
		],
		["an ended one with an email", { version: 1, items: [cancelled({ intended_email: "a@b" })] }],
		["a cancellation with no time", { version: 1, items: [cancelled({ cancelled_at: null })] }],
		["a missing field", { version: 1, items: [invitation({ cancelled_at: undefined })] }],
		["a repeated invitation", { version: 1, items: [invitation(), invitation()] }],
		["no JSON", `<html>${SECRET}</html>`],
	])("refuses a reply with %s", async (_name, body) => {
		respond(200, body);

		await expect(list()).rejects.toThrow(/^person_invitation_response_invalid$/u);
	});
});

describe("cancelling a person invitation", () => {
	it("posts the group and invitation at this version", async () => {
		const fetchMock = respond(200, { version: 1, invitation: { ...cancelled(), ...PRIVATE } });

		expect(await cancel()).toStrictEqual({ status: "cancelled", invitation: cancelled() });

		const [url, init] = fetchMock.mock.calls[0] ?? [];
		expect(url).toBe("https://coord.example.test/v1/admin/person-invitations/cancel");
		expect(init).toMatchObject({ method: "POST", redirect: "error" });
		expect(JSON.parse(new TextDecoder().decode(init?.body as Uint8Array))).toEqual({
			version: 1,
			group_id: "group-a",
			invitation_id: "invitation-a",
		});
	});

	it.each([
		["another invitation", { invitation: cancelled({ invitation_id: "invitation-b" }) }],
		["another group", { invitation: cancelled({ group_id: "group-b" }) }],
		["one that is still waiting", { invitation: invitation() }],
		["another version", { version: 2, invitation: cancelled() }],
	])("refuses a reply naming %s", async (_name, body) => {
		respond(200, { version: 1, ...body });

		await expect(cancel()).rejects.toThrow("person_invitation_response_invalid");
	});

	it.each([
		["approved", 409, "invitation_approved"],
		["not_found", 404, "invitation_not_found"],
	])("answers %s only for the status that goes with it", async (status, http, error) => {
		respond(http, { error });
		expect(await cancel()).toEqual({ status });

		respond(500, { error });
		await expect(cancel()).rejects.toMatchObject({ code: "coordinator_unavailable" });
	});
});

describe.each([
	["list", list],
	["cancel", cancel],
])("a failed %s", (_name, request) => {
	it.each([
		[401, { error: "invalid_admin_secret" }, "invalid_admin_secret"],
		[503, { error: "person_invitations_unavailable" }, "person_invitations_unavailable"],
		[500, { error: `failed for ${SECRET}` }, "coordinator_unavailable"],
		[502, `upstream saw ${SECRET}`, "coordinator_unavailable"],
		[302, "", "coordinator_unavailable"],
	])("after status %i passes on a known code only", async (status, body, code) => {
		respond(status, status === 302 ? null : body);

		const error = await request().catch((caught: unknown) => caught);

		expect(error).toMatchObject({ status, code });
		expect(String((error as Error).message)).not.toContain(SECRET);
	});

	it("never sends the admin secret over plain HTTP to another machine", async () => {
		const fetchMock = respond(200, {});
		const remote = { ...TARGET, remoteUrl: "http://coord.example.test" };
		const named = { ...NAMED };

		await expect(
			request === list
				? coordinatorListPersonInvitationsAction(remote, named)
				: coordinatorCancelPersonInvitationAction(remote, named),
		).rejects.toThrow("https://");
		expect(fetchMock).not.toHaveBeenCalled();
	});
});

const LINK = `https://coord.example.test/person-invitations/v1#${"t".repeat(43)}`;
const INPUT = {
	groupId: "group-a",
	destinationKind: "team" as const,
	destinationId: "team-a",
	email: " Person@Example.Test ",
	expiresAt: AT,
};
/** The JSON that went out, which the request client sends as bytes or text. */
const sent = (init: RequestInit | undefined) => {
	const body = init?.body;
	const text = typeof body === "string" ? body : new TextDecoder().decode(body as Uint8Array);
	return JSON.parse(text);
};
const create = () => coordinatorCreatePersonInvitationAction(TARGET, INPUT);
const copy = () => coordinatorCopyPersonInvitationLinkAction(TARGET, NAMED);
const created = (overrides: Record<string, unknown> = {}, link: unknown = LINK) => ({
	version: 1,
	invitation: invitation({ state: "invited", ...overrides }),
	link,
});

describe("creating a person invitation", () => {
	it("sends the normalized email and returns the invitation with its link", async () => {
		const fetchMock = respond(200, created());

		expect(await create()).toStrictEqual({
			invitation: invitation({ state: "invited" }),
			link: LINK,
		});

		const [url, init] = fetchMock.mock.calls[0] ?? [];
		expect(url).toBe("https://coord.example.test/v1/admin/person-invitations");
		expect(sent(init)).toStrictEqual({
			version: 1,
			group_id: "group-a",
			destination_kind: "team",
			destination_id: "team-a",
			intended_email: "person@example.test",
			expires_at: AT,
		});
	});

	it.each([
		["another destination", created({ destination_id: "team-b" })],
		["another kind", created({ destination_kind: "space" })],
		["another email", created({ intended_email: "other@example.test" })],
		["one already claimed", created({ state: "claimed" })],
		["no link", { ...created(), link: undefined }],
		["a link elsewhere", created({}, LINK.replace("/person-invitations/v1", "/elsewhere"))],
		["a link with its token in the query", created({}, LINK.replace("#", "?token="))],
		["a plain HTTP link", created({}, LINK.replace("https:", "http:"))],
		["a script link", created({}, "javascript:alert(1)")],
		["a link with a login", created({}, LINK.replace("//", "//user:word@"))],
	])("refuses an answer with %s", async (_name, body) => {
		respond(200, body);

		await expect(create()).rejects.toThrow("person_invitation_response_invalid");
	});

	it.each([
		[409, "destination_unavailable"],
		[409, "person_invitations_off"],
		[400, "invalid_expires_at"],
		[503, "person_invitation_sign_in_unavailable"],
	])("passes on the refusal %s %s", async (status, error) => {
		respond(status, { error });

		await expect(create()).rejects.toMatchObject({ code: error });
	});
});

describe("copying an invitation's link", () => {
	it("asks for that invitation of that group", async () => {
		const fetchMock = respond(200, { version: 1, link: LINK });

		expect(await copy()).toBe(LINK);

		const [url, init] = fetchMock.mock.calls[0] ?? [];
		expect(url).toBe("https://coord.example.test/v1/admin/person-invitations/copy");
		expect(sent(init)).toStrictEqual({
			version: 1,
			group_id: "group-a",
			invitation_id: "invitation-a",
		});
	});

	it("refuses another version and an unusable link", async () => {
		respond(200, { version: 2, link: LINK });
		await expect(copy()).rejects.toThrow("person_invitation_response_invalid");
		respond(200, { version: 1, link: "https://coord.example.test/#x" });
		await expect(copy()).rejects.toThrow("person_invitation_response_invalid");
	});

	it("passes on why there is no link, and nothing else of the answer", async () => {
		respond(409, { error: "invitation_link_unavailable" });
		await expect(copy()).rejects.toMatchObject({ code: "invitation_link_unavailable" });
		respond(404, { error: "invitation_not_found" });
		await expect(copy()).rejects.toMatchObject({ code: "invitation_not_found" });
		respond(500, { error: "secret internal text" });
		await expect(copy()).rejects.toMatchObject({ code: "coordinator_unavailable" });
	});
});
