/** Person invitation behavior that both coordinator stores must have. */
import { expect, vi } from "vitest";
import { createCoordinatorApp } from "./coordinator-api.js";
import type { InviteTokenKeyInput } from "./coordinator-invite-token-seal.js";
import { coordinatorListPersonInvitationsAction } from "./coordinator-person-invitation-admin-client.js";
import {
	type PersonSignInStore,
	personSignInApp,
	SIGN_IN_ORIGIN,
} from "./coordinator-person-invitation-app-test-harness.js";
import {
	PERSON_CLAIM,
	PERSON_CLEARED,
	PERSON_INVITATION_SEED,
	signInsOf,
	startSignIn,
	updateInvitation,
} from "./coordinator-person-invitation-schema-test-harness.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";

interface Json {
	invitation: { invitation_id: string };
	link: string;
	items: unknown[];
}
type Query = (sql: string) => Promise<Record<string, unknown>[]>;

interface Setup {
	/** Without keys, the store has a usable token key. */
	storeFactory(inviteTokenKeys?: InviteTokenKeyInput): PersonSignInStore;
	query: Query;
}

const NOW = "2026-01-01T00:00:00.000Z";
const at = (offsetMs: number) => new Date(Date.parse(NOW) + offsetMs).toISOString();

async function harness({ storeFactory, query }: Setup) {
	for (const sql of PERSON_INVITATION_SEED) await query(sql);
	let keys: InviteTokenKeyInput | undefined;
	const { app, secret } = await personSignInApp(() => storeFactory(keys));
	const send = async (path: string, body?: unknown, admin = true) => {
		const response = await app.request(path, {
			method: body === undefined ? "GET" : "POST",
			headers: admin ? { "X-Codemem-Coordinator-Admin": secret } : {},
			body: body === undefined ? undefined : JSON.stringify(body),
		});
		return { status: response.status, body: (await response.json()) as Json };
	};
	const base = "/v1/admin/person-invitations";
	return {
		send,
		useKeys: (inviteTokenKeys?: InviteTokenKeyInput) => {
			keys = inviteTokenKeys;
		},
		create: (fields: object = {}) =>
			send(base, {
				version: 1,
				group_id: "adopted",
				destination_kind: "team",
				destination_id: "team-adopted",
				intended_email: " Person@Example.test ",
				expires_at: at(60_000),
				...fields,
			}),
		list: (search = "version=1&group_id=adopted") => send(`${base}?${search}`),
		listThroughClient: async () => {
			const transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
				if (typeof url !== "string") throw new Error("Expected the invitation list URL");
				expect(init).toMatchObject({ method: "GET", redirect: "error" });
				// Route the request in process without changing the client's redirect policy.
				return app.request(url, { method: init?.method, headers: init?.headers });
			});
			try {
				return await coordinatorListPersonInvitationsAction(
					{ remoteUrl: SIGN_IN_ORIGIN, adminSecret: secret },
					{ groupId: "adopted" },
				);
			} finally {
				transport.mockRestore();
			}
		},
		act: (action: "copy" | "cancel", invitationId: string, fields: object = {}) =>
			send(`${base}/${action}`, {
				version: 1,
				group_id: "adopted",
				invitation_id: invitationId,
				...fields,
			}),
		inspect: (token: string, version: unknown = 1) =>
			send("/v1/person-invitations/inspect", { version, token }, false),
	};
}

const tokenOf = (link: string) => new URL(link).hash.slice(1);

async function withClock(run: () => Promise<void>) {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date(NOW));
	try {
		await run();
	} finally {
		vi.useRealTimers();
	}
}

const SPACE = { destination_kind: "space", destination_id: "space-active" };
const ARCHIVE = "UPDATE groups SET archived_at = ";
const ROSTER = "UPDATE coordinator_teams SET revision = ";
const MARKER = "coordinator_managed_scopes";
const restoreRoster = `INSERT INTO coordinator_teams (team_id, revision, device_mode,
 adopted_by_device_id, adopted_at) VALUES ('team-adopted', 7, 'person_all_devices', 'admin-device', '${NOW}')`;

/** Ways a destination stops being shareable after a link was issued, and how to undo each. */
const LOST_DESTINATIONS: readonly (readonly [fields: object, lose: string, restore: string])[] = [
	[{}, `${ARCHIVE}'then' WHERE group_id = 'adopted'`, `${ARCHIVE}NULL WHERE group_id = 'adopted'`],
	[{}, `${ROSTER}0 WHERE team_id = 'team-adopted'`, `${ROSTER}7 WHERE team_id = 'team-adopted'`],
	[{}, "DELETE FROM coordinator_teams WHERE team_id = 'team-adopted'", restoreRoster],
	[
		SPACE,
		`DELETE FROM ${MARKER} WHERE scope_id = 'space-active'`,
		`INSERT INTO ${MARKER} VALUES ('space-active', 'coordinator', 'adopted', 5)`,
	],
	[
		SPACE,
		"UPDATE coordinator_scopes SET status = 'revoked' WHERE scope_id = 'space-active'",
		"UPDATE coordinator_scopes SET status = 'active' WHERE scope_id = 'space-active'",
	],
	...["coordinator_id", "group_id", "authority_type"].map((column) => {
		const value = column === "group_id" ? "adopted" : "coordinator";
		const set = (to: string) =>
			`UPDATE coordinator_scopes SET ${column} = '${to}' WHERE scope_id = 'space-active'`;
		return [SPACE, set("open"), set(value)] as const;
	}),
];

async function checkDestinations(t: Harness, query: Query) {
	const unavailable = [
		{ group_id: "open", destination_id: "team-open" },
		{ destination_id: "team-open" },
		{ destination_id: "missing" },
		{ destination_id: "team-unrostered" },
		{ destination_id: "team-unfinished" },
		{ destination_kind: "space", destination_id: "space-revoked" },
		{ destination_kind: "space", destination_id: "space-unmanaged" },
	];
	for (const fields of unavailable)
		expect(await t.create(fields)).toMatchObject({
			status: 409,
			body: { error: "destination_unavailable" },
		});
	for (const [fields, revision] of [
		[{}, 7],
		[SPACE, 5],
	] as const) {
		const { invitation } = (await t.create(fields)).body;
		const row = await storedRow(query, String(invitation.invitation_id));
		expect(row).toMatchObject({ issued_destination_revision: revision });
	}
	for (const [fields, lose, restore] of LOST_DESTINATIONS) {
		const { invitation, link } = (await t.create(fields)).body;
		const id = String(invitation.invitation_id);
		await query(lose);
		expect((await t.create(fields)).status).toBe(409);
		expect((await t.act("copy", id)).status).toBe(409);
		expect((await t.inspect(tokenOf(link))).status).toBe(404);
		await query(restore);
		expect((await t.act("copy", id)).status).toBe(200);
		await query(lose);
		expect((await t.act("cancel", id)).status).toBe(200);
		await query(restore);
	}
}

async function checkRefusedRequests(t: Harness) {
	for (const version of [undefined, 2, "1"]) {
		const unsupported = { status: 400, body: { error: "unsupported_version" } };
		expect(await t.create({ version })).toMatchObject(unsupported);
		expect(await t.act("copy", "any", { version })).toMatchObject(unsupported);
		expect(await t.act("cancel", "any", { version })).toMatchObject(unsupported);
		expect(await t.inspect("any", version ?? null)).toMatchObject(unsupported);
	}
	expect((await t.list("group_id=adopted")).status).toBe(400);
	for (const fields of [
		{ intended_email: "not-an-email" },
		{ destination_kind: "device" },
		{ claim_identity_id: "someone" },
		{ expires_at: at(-1) },
		{ expires_at: at(0) },
		{ expires_at: "2027-01-01T00:00:00Z" },
		{ expires_at: "2027-01-01T00:00:00.000+00:00" },
		{ expires_at: "2027-01-01" },
		{ expires_at: "2027-02-30T00:00:00.000Z" },
		{ expires_at: "+010000-01-01T00:00:00.000Z" },
	])
		expect((await t.create(fields)).status).toBe(400);
	expect((await t.send("/v1/admin/person-invitations", { version: 1 }, false)).status).toBe(401);
	const unsigned = "/v1/admin/person-invitations?version=1&group_id=adopted";
	expect((await t.send(unsigned, undefined, false)).status).toBe(401);
}

/** A person invitation token means nothing to the older invitation routes. */
async function checkLegacyRoutes(t: Harness, token: string, query: Query) {
	const publicKey = `ssh-ed25519 ${crypto.randomUUID()}`;
	const join = {
		token,
		device_id: "new-device",
		public_key: publicKey,
		fingerprint: fingerprintPublicKey(publicKey),
	};
	expect((await t.send("/v1/invites/inspect", { token }, false)).status).toBe(404);
	expect(await t.send("/v1/join", join, false)).toMatchObject({
		status: 404,
		body: { error: "invite_invalid" },
	});
	expect((await t.send("/v1/admin/invites?group_id=adopted")).body).toEqual({ items: [] });
	for (const table of ["coordinator_invites", "coordinator_join_requests", "enrolled_devices"])
		expect(await query(`SELECT * FROM ${table}`)).toEqual([]);
}

type Harness = Awaited<ReturnType<typeof harness>>;

/** Creates an invitation and checks its stored form, its link and who can act on it. */
async function checkOpenInvitation(t: Harness, query: Query) {
	const created = await t.create();
	expect(created).toMatchObject({
		status: 200,
		body: { version: 1, invitation: { state: "invited", intended_email: "person@example.test" } },
	});
	const { invitation, link } = created.body;
	const token = tokenOf(link);
	const id = String(invitation.invitation_id);
	expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/u);
	// The configured origin, whatever host the admin's request named.
	expect(link).toBe(`${SIGN_IN_ORIGIN}/person-invitations/v1#${token}`);
	const stored = await query("SELECT * FROM coordinator_person_invitations");
	expect(JSON.stringify(stored)).not.toContain(token);
	expect(stored[0]).toMatchObject({ coordinator_id: "coordinator", issued_after_removal_seq: 0 });

	expect((await t.act("copy", id)).body).toEqual({ version: 1, link });
	expect((await t.list()).body.items).toEqual([invitation]);
	expect((await t.inspect(token)).body).toEqual({ version: 1, status: "sign_in_required" });
	expect((await t.act("copy", id, { group_id: "open" })).status).toBe(404);
	expect((await t.act("cancel", id, { group_id: "open" })).status).toBe(404);
	return { id, token };
}

const storedRow = async (query: Query, id: string) =>
	(await query(`SELECT * FROM coordinator_person_invitations WHERE invitation_id = '${id}'`))[0];

/** A claim and a browser sign-in in progress, as the later claim route would leave them. */
async function claim(t: Harness, query: Query, fields: object = {}) {
	const { invitation, link } = (await t.create(fields)).body;
	const id = String(invitation.invitation_id);
	await updateInvitation(query, id, PERSON_CLAIM);
	await startSignIn(query, id);
	return { id, token: tokenOf(link) };
}

async function expectCancelled(query: Query, id: string, claimedAt: unknown) {
	expect(await storedRow(query, id)).toMatchObject({
		...PERSON_CLEARED,
		state: "cancelled",
		claimed_at: claimedAt,
		cancelled_at: new Date().toISOString(),
	});
	expect(await signInsOf(query, id)).toEqual([]);
}

async function checkCancelledClaim(t: Harness, query: Query) {
	const { id } = await claim(t, query);
	expect((await t.act("cancel", id)).body.invitation).toMatchObject({ intended_email: null });
	await expectCancelled(query, id, NOW);
}

/** Every admin list, create and cancel of the group ends what has expired in it. */
async function checkExpired(t: Harness, query: Query) {
	const actions = [
		() => t.list(),
		() => t.create({ expires_at: at(600_000) }),
		() => t.act("cancel", "another"),
	];
	for (const action of actions) {
		vi.setSystemTime(new Date(NOW));
		const { id, token } = await claim(t, query);
		vi.setSystemTime(new Date(at(60_000)));
		expect((await t.act("copy", id)).status).toBe(409);
		expect((await t.inspect(token)).status).toBe(404);
		await t.list("version=1&group_id=open");
		expect(await storedRow(query, id)).toMatchObject({ state: "claimed" });
		await action();
		await expectCancelled(query, id, NOW);
	}
	vi.setSystemTime(new Date(NOW));
}

/** A create that can't seal a token still ends what expired, and issues nothing. */
async function checkUnsealable(t: Harness, query: Query) {
	const cases = [
		[{}, "invite_token_key_unavailable"],
		[{ current: "not-a-key" }, "invite_token_key_invalid"],
	] as const;
	const count = async () =>
		(await query("SELECT invitation_id FROM coordinator_person_invitations")).length;
	for (const [keys, error] of cases) {
		vi.setSystemTime(new Date(NOW));
		const { id: expired } = await claim(t, query);
		const { id: live } = await claim(t, query, { expires_at: at(600_000) });
		const issued = await count();
		vi.setSystemTime(new Date(at(60_000)));
		t.useKeys(keys);
		expect(await t.create({ expires_at: at(600_000) })).toMatchObject({
			status: 503,
			body: { error },
		});
		t.useKeys();
		expect(await count()).toBe(issued);
		await expectCancelled(query, expired, NOW);
		expect(await storedRow(query, live)).toMatchObject({ state: "claimed" });
		expect(await signInsOf(query, live)).toHaveLength(1);
	}
	vi.setSystemTime(new Date(NOW));
}

async function checkCancelled(
	t: Harness,
	query: Query,
	{ id, token }: { id: string; token: string },
) {
	for (let attempt = 0; attempt < 2; attempt += 1)
		expect((await t.act("cancel", id)).body.invitation).toMatchObject({ state: "cancelled" });
	expect(await t.act("copy", id)).toMatchObject({
		status: 409,
		body: { error: "invitation_link_unavailable" },
	});
	expect((await t.inspect(token)).body).toEqual({ error: "invitation_unavailable" });
	expect(await storedRow(query, id)).toMatchObject({ ...PERSON_CLEARED, claimed_at: null });
	expect((await t.list()).body.items).toContainEqual(
		expect.objectContaining({ invitation_id: id, state: "cancelled", intended_email: null }),
	);
	for (const sql of [
		"UPDATE coordinator_person_invitations SET state = 'invited', cancelled_at = NULL",
		"UPDATE coordinator_person_invitations SET expires_at = 'later'",
		"DELETE FROM coordinator_person_invitations",
	])
		await expect(query(sql)).rejects.toThrow(/person_invitation_immutable|CHECK/u);
}

async function checkApproved(t: Harness, query: Query) {
	const approvedId = String((await t.create()).body.invitation.invitation_id);
	await updateInvitation(query, approvedId, PERSON_CLAIM);
	await updateInvitation(query, approvedId, {
		...PERSON_CLEARED,
		state: "approved",
		approved_at: NOW,
		approval_commit_id: "commit",
		approved_identity_id: "identity",
	});
	expect((await t.act("copy", approvedId)).status).toBe(409);
	expect(await t.act("cancel", approvedId)).toMatchObject({
		status: 409,
		body: { error: "invitation_approved" },
	});
	return approvedId;
}

/** The existing list route keeps its wire states, including how it reports expiry. */
async function checkListStates(t: Harness, query: Query) {
	const live = { expires_at: at(120_000) };
	const invited = (await t.create(live)).body.invitation.invitation_id;
	const claimed = (await claim(t, query, live)).id;
	const approved = await checkApproved(t, query);
	const cancelled = (await t.create()).body.invitation.invitation_id;
	expect((await t.act("cancel", cancelled)).status).toBe(200);
	const expiredOpen = (await t.create()).body.invitation.invitation_id;
	const expiredClaim = (await claim(t, query)).id;

	vi.setSystemTime(new Date(at(60_000)));
	const items = await t.listThroughClient();
	const expected = [
		[invited, "invited", "person@example.test", null],
		[claimed, "claimed", "person@example.test", null],
		[approved, "approved", null, null],
		[cancelled, "cancelled", null, NOW],
		[expiredOpen, "cancelled", null, at(60_000)],
		[expiredClaim, "cancelled", null, at(60_000)],
	];
	expect(items).toEqual(
		expect.arrayContaining(
			expected.map(([invitation_id, state, intended_email, cancelled_at]) =>
				expect.objectContaining({ invitation_id, state, intended_email, cancelled_at }),
			),
		),
	);
	await expectCancelled(query, expiredOpen, null);
	await expectCancelled(query, expiredClaim, NOW);
}

/** Without the browser sign-in, no link is issued or copied, and no request names an origin. */
async function checkNoSignIn({ storeFactory }: Setup, id: string) {
	const secret = crypto.randomUUID();
	const app = createCoordinatorApp({
		storeFactory: () => storeFactory(),
		runtime: { adminSecret: () => secret, now: () => new Date().toISOString() },
		requestVerifier: async () => false,
	});
	const one = { version: 1, group_id: "adopted", invitation_id: id };
	const create = {
		version: 1,
		group_id: "adopted",
		destination_kind: "team",
		destination_id: "team-adopted",
		intended_email: "person@example.test",
		expires_at: at(60_000),
	};
	for (const [path, body] of [
		["", create],
		["/copy", one],
	] as const) {
		const response = await app.request(
			`https://attacker.example.test/v1/admin/person-invitations${path}`,
			{
				method: "POST",
				headers: {
					"X-Codemem-Coordinator-Admin": secret,
					Origin: "https://attacker.example.test",
				},
				body: JSON.stringify(body),
			},
		);
		expect(response.status).toBe(503);
		expect(await response.json()).toEqual({ error: "person_invitation_sign_in_unavailable" });
	}
}

export async function checkPersonInvitations(setup: Setup) {
	const { query } = setup;
	await withClock(async () => {
		const t = await harness(setup);
		const open = await checkOpenInvitation(t, query);
		await checkNoSignIn(setup, open.id);
		await checkLegacyRoutes(t, open.token, query);
		await checkRefusedRequests(t);
		await checkCancelled(t, query, open);
		await checkCancelledClaim(t, query);
		await checkExpired(t, query);
		await checkUnsealable(t, query);
		await checkDestinations(t, query);
		await checkListStates(t, query);
	});
}
