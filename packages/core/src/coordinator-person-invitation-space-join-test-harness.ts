/**
 * A first-time person's Space invitation over the coordinator's own routes, on both stores: with
 * Space invitations on, and turned off while Team invitations stay on. No route approves a Space
 * invitation yet, so a case saves the approval itself.
 */
import { expect, it } from "vitest";
import { firstTimeInvitationReviewOperations } from "./coordinator-first-time-invitation-review.js";
import {
	claimedSpace,
	spaceRequest,
} from "./coordinator-first-time-invitation-space-plan-test-harness.js";
import { ORIGIN, proofs } from "./coordinator-first-time-invitation-start-test-harness.js";
import { personSignInApp } from "./coordinator-person-invitation-app-test-harness.js";
import {
	cookieJar,
	finish,
	hiddenField,
	providerUrl,
	submit,
	toProvider,
} from "./coordinator-person-invitation-claim-test-harness.js";
import {
	PERSON_INVITATION_JOIN_PATH,
	PERSON_INVITATION_JOIN_SIGN_IN_PATH,
} from "./coordinator-person-invitation-join-route.js";
import {
	consenting,
	everything,
	joinBody,
	send,
	startBody,
	statusOf,
} from "./coordinator-person-invitation-join-route-test-harness.js";
import { adminOf } from "./coordinator-person-invitation-review-test-harness.js";
import {
	type App,
	deviceStart,
	invite,
	newDevice,
	type Setup,
} from "./coordinator-person-invitation-sign-in-test-harness.js";

type Run = (test: (setup: Setup) => Promise<void>) => Promise<void>;

const SPACE = { kind: "space", id: "space-active" };
const NAME = "Field notes";
const TEAM_WORD = /\bTeams?\b/u;
const NOT_SERVED = { status: 404, body: { error: "not_found" } };
const LINK = `${ORIGIN}/auth/link`;
const SIGN_IN_PAGE = `${ORIGIN}/auth/person-invitations/start`;

async function approveSpace({ setup, ...context }: Awaited<ReturnType<typeof claimedSpace>>) {
	const storage = setup.storeFactory().firstTimeInvitationStorage?.();
	if (!storage) throw new Error("no storage");
	const reviews = firstTimeInvitationReviewOperations(storage.backend, storage.invitations, {
		...storage.options,
		enabled: true,
	});
	const request = spaceRequest({ setup, ...context });
	const shown = await reviews.previewSpace(request);
	if (shown.kind !== "planned") throw new Error(`refused: ${shown.reason}`);
	const { digest, replaces } = shown;
	const staged = await reviews.stageSpace({
		...request,
		digest,
		replaces,
		adminDevicesUpgraded: true,
	});
	expect(staged).toMatchObject({ kind: "staged" });
}

/** An approved claim on a Space, and the coordinator that serves Space invitations. */
async function serving(setup: Setup) {
	const context = await claimedSpace(setup);
	const t = await personSignInApp(setup.storeFactory, { reviews: true });
	await approveSpace(context);
	const status = (app: App = t) => statusOf(app, context.token, context.claimant);
	return { setup, context, t, status };
}
type Serving = Awaited<ReturnType<typeof serving>>;

async function started({ context, t }: Serving) {
	const client = await proofs();
	const answer = await send(t, PERSON_INVITATION_JOIN_SIGN_IN_PATH, startBody(context, client));
	expect(answer.status).toBe(200);
	return { client, attemptId: String(answer.body.attempt_id) };
}

type Started = Awaited<ReturnType<typeof started>>;

const startUrl = ({ client, attemptId }: Started) =>
	`${LINK}/start?${new URLSearchParams({ attempt_id: attemptId, start_code: client.startCode })}`;

/** The browser's consent, and what its form and the device's join send next. */
async function consented(s: Serving) {
	const start = await started(s);
	const consent = await consenting(s, start, { title: "Sign in to join the Space" });
	expect([consent.status, consent.text]).toEqual([200, expect.stringContaining(NAME)]);
	const fields = { attempt_id: start.attemptId, csrf: hiddenField(consent.text, "csrf") };
	return { ...consent, start, fields };
}

async function confirmed(
	s: Serving,
	{ jar, start, fields }: Awaited<ReturnType<typeof consented>>,
) {
	const { response } = await submit(s.t, jar, `${LINK}/confirm`, fields);
	expect(response.status).toBe(200);
	const text = await response.text();
	const secret = /[?&;]completion=([A-Za-z0-9_-]{43})/u.exec(text)?.[1];
	const body = await joinBody(s.context, {
		invitationId: s.context.id,
		attemptId: start.attemptId,
		runtimeVerifier: start.client.runtimeVerifier,
		completionSecret: String(secret),
		timestampMs: Date.now(),
	});
	return { text, body };
}

function registerOn(run: Run) {
	it("takes a first-time person into a Space, and no page says Team", () =>
		run(async (setup) => {
			const s = await serving(setup);
			expect(await s.status()).toMatchObject({ status: 200, body: { status: "approved" } });
			const consent = await consented(s);
			expect(consent.text).toContain("An admin approved your invitation to this Space.");
			expect(consent.text).toContain("Memories shared with the Space will sync to this device.");
			const finishing = await confirmed(s, consent);
			expect(finishing.text).toContain("You join");
			for (const page of [consent.text, finishing.text]) expect(page).not.toMatch(TEAM_WORD);
			const joined = { version: 1, result: "joined", team_name: null, access: "all" };
			expect(await send(s.t, PERSON_INVITATION_JOIN_PATH, finishing.body)).toEqual({
				status: 200,
				body: { ...joined, space_name: NAME },
			});
			expect(await send(s.t, PERSON_INVITATION_JOIN_PATH, finishing.body)).toEqual({
				status: 200,
				body: joined,
			});
			expect(await s.status()).toMatchObject({ status: 200, body: { status: "joined" } });
		}));

	it("says that a cancelled sign-in didn't join the Space", () =>
		run(async (setup) => {
			const s = await serving(setup);
			const { jar, fields } = await consented(s);
			const { response } = await submit(s.t, jar, `${LINK}/cancel`, fields);
			const text = await response.text();
			expect([response.status, text]).toEqual([200, expect.stringContaining("the Space")]);
			expect(text).toContain("You didn’t join the Space");
			expect(text).not.toMatch(TEAM_WORD);
		}));

	it("names no destination for a sign-in that a later one replaced", () =>
		run(async (setup) => {
			const s = await serving(setup);
			const first = await started(s);
			await started(s);
			const page = await s.t.app.request(startUrl(first));
			const text = await page.text();
			expect([page.status, text]).toEqual([200, expect.stringContaining("Sign in to join")]);
			expect(text).not.toMatch(/\b(Team|Space)\b/u);
		}));
}

/** Team invitations on, and Space invitations off or never set. */
const spacesOff = (setup: Setup, spaces: false | null) =>
	personSignInApp(setup.storeFactory, { reviews: true, spaces });

const OFF = [false, null] as const;

type Spaces = (typeof OFF)[number];

async function noneCreated(setup: Setup, spaces: Spaces) {
	await claimedSpace(setup);
	const on = await personSignInApp(setup.storeFactory);
	const { id } = await invite(on, 3_600_000, SPACE);
	const off = await spacesOff(setup, spaces);
	const admin = async (path: string, body?: object) => {
		const response = await off.app.request(`${ORIGIN}/v1/admin/person-invitations${path}`, {
			method: body ? "POST" : "GET",
			headers: { "X-Codemem-Coordinator-Admin": off.secret },
			body: body && JSON.stringify({ version: 1, group_id: "adopted", ...body }),
		});
		return { status: response.status, body: await response.text() };
	};
	const fields = {
		destination_kind: "space",
		destination_id: SPACE.id,
		intended_email: "other@example.test",
		expires_at: new Date(Date.now() + 60_000).toISOString(),
	};
	const count = "SELECT count(*) AS n FROM coordinator_person_invitations";
	const before = await setup.query(count);
	const refused = { status: 409, body: '{"error":"person_invitations_off"}' };
	expect(await admin("", fields)).toEqual(refused);
	expect(await setup.query(count)).toEqual(before);
	await invite(off);
	expect((await admin("?version=1&group_id=adopted")).body).toContain(id);
	expect((await admin("/cancel", { invitation_id: id })).status).toBe(200);
}

const turnedOff = async (response: Response) =>
	expect([response.status, await response.text()]).toEqual([
		403,
		expect.stringContaining("Email invitations are turned off"),
	]);

/** A sign-in that the device and browser started while Spaces were on goes no further. */
async function startedSignInStops(setup: Setup, on: App, off: App, token: string) {
	const started = await deviceStart(on, token, newDevice("device-later"));
	const query = { attempt_id: String(started.answer.sign_in_id), start_code: started.code };
	const url = `${SIGN_IN_PAGE}?${new URLSearchParams(query)}`;
	await turnedOff(await off.app.request(url));
	const jar = cookieJar();
	const page = await on.app.request(url);
	jar.apply(page);
	const html = await page.text();
	const form = {
		...query,
		confirmation: hiddenField(html, "confirmation"),
		csrf: hiddenField(html, "csrf"),
	};
	const signIns = "SELECT * FROM coordinator_person_invitation_sign_ins ORDER BY sign_in_id";
	const before = await setup.query(signIns);
	await turnedOff((await submit(off, jar, SIGN_IN_PAGE, form)).response);
	expect(await setup.query(signIns)).toEqual(before);
}

async function noneSignsIn(setup: Setup, spaces: Spaces) {
	await claimedSpace(setup);
	const on = await personSignInApp(setup.storeFactory);
	const { id, token } = await invite(on, 3_600_000, SPACE);
	const off = await personSignInApp(setup.storeFactory, { spaces, oidc: on.oidc });
	const refused = await deviceStart(off, token, newDevice("device-off"));
	expect([refused.status, refused.answer]).toEqual([404, { error: "not_found" }]);
	const signIns = `SELECT * FROM coordinator_person_invitation_sign_ins WHERE invitation_id = '${id}'`;
	expect(await setup.query(signIns)).toEqual([]);
	await startedSignInStops(setup, on, off, token);

	const pending = await toProvider(on, token, newDevice("device-callback"));
	const answer = await finish(off, pending, {});
	expect(answer.body).toContain("Email invitations are turned off");
	const state = `SELECT state FROM coordinator_person_invitations WHERE invitation_id = '${id}'`;
	expect(await setup.query(state)).toEqual([{ state: "invited" }]);
}

async function noneReviewed(setup: Setup) {
	const context = await claimedSpace(setup);
	const team = { team_id: SPACE.id, team_name: NAME };
	for (const spaces of [true, false]) {
		const app = await personSignInApp(setup.storeFactory, { reviews: true, spaces });
		const { review, approve } = await adminOf(context, app);
		const approval = await approve({ digest: "a".repeat(64), approval: null }, team);
		for (const answer of [await review(team), approval])
			expect([answer.status, answer.body.error]).toEqual([409, "claim_not_approvable"]);
	}
	expect(await setup.query("SELECT * FROM coordinator_invitation_link_reviews")).toEqual([]);
}

/** Without the device's requests, nobody could finish a Space invitation, so none is created. */
async function noneWithoutJoins(setup: Setup) {
	await claimedSpace(setup);
	const app = await personSignInApp(setup.storeFactory, { joins: false, spaces: true });
	const response = await app.app.request(`${ORIGIN}/v1/admin/person-invitations`, {
		method: "POST",
		headers: { "X-Codemem-Coordinator-Admin": app.secret },
		body: JSON.stringify({
			version: 1,
			group_id: "adopted",
			destination_kind: "space",
			destination_id: SPACE.id,
			intended_email: "other@example.test",
			expires_at: new Date(Date.now() + 60_000).toISOString(),
		}),
	});
	expect(await response.json()).toEqual({ error: "person_invitations_off" });
	await invite(app);
}

function registerOffBeforeClaim(run: Run) {
	it("creates no Space invitation while the device's requests are off", () =>
		run(noneWithoutJoins));

	it.each(OFF)("creates no Space invitation, and cancels one, with the switch at %j", (spaces) =>
		run((setup) => noneCreated(setup, spaces)),
	);
	it.each(OFF)("lets no device or browser sign in for a Space with the switch at %j", (spaces) =>
		run((setup) => noneSignsIn(setup, spaces)),
	);
	it("has no admin route that reviews or approves a Space invitation, on or off", () =>
		run(noneReviewed));
}

/** Every request that could take an approved, confirmed sign-in further. */
async function tryToFinish(s: Serving, off: App) {
	const consent = await consented(s);
	const { jar, fields } = consent;
	const before = await everything(s.context);
	const post = (path: string) => submit(off, jar, `${LINK}/${path}`, fields);
	for (const path of ["confirm", "cancel"])
		expect((await post(path)).response.status).not.toBe(200);
	expect(await everything(s.context)).toEqual(before);
	const { body } = await confirmed(s, consent);
	const after = await everything(s.context);
	expect(await s.status(off)).toEqual(NOT_SERVED);
	const again = startBody(s.context, await proofs());
	expect(await send(off, PERSON_INVITATION_JOIN_SIGN_IN_PATH, again)).toEqual(NOT_SERVED);
	expect(await send(off, PERSON_INVITATION_JOIN_PATH, body)).toEqual(NOT_SERVED);
	expect(await everything(s.context)).toEqual(after);
	return body;
}

async function noneJoins(setup: Setup, spaces: Spaces) {
	const s = await serving(setup);
	const off = await spacesOff(setup, spaces);
	const body = await tryToFinish(s, off);
	// The same request joins where Spaces are on, so only the switch refused it.
	expect((await send(s.t, PERSON_INVITATION_JOIN_PATH, body)).status).toBe(200);
	expect(await send(off, PERSON_INVITATION_JOIN_PATH, body)).toEqual(NOT_SERVED);
}

async function noPageOpens(setup: Setup, spaces: Spaces) {
	const s = await serving(setup);
	const off = await personSignInApp(setup.storeFactory, { spaces, oidc: s.t.oidc });
	const start = await started(s);
	const url = startUrl(start);
	expect(await (await off.app.request(url)).text()).not.toContain("Sign in to join");
	const jar = cookieJar();
	const page = await s.t.app.request(url);
	jar.apply(page);
	const query = { attempt_id: start.attemptId, start_code: start.client.startCode };
	const fields = { ...query, csrf: hiddenField(await page.text(), "csrf") };
	const before = await everything(s.context);
	const refused = await submit(off, jar, `${LINK}/start`, fields);
	expect(refused.response.status).not.toBe(200);
	expect(await everything(s.context)).toEqual(before);

	const continued = await submit(s.t, jar, `${LINK}/start`, fields);
	const callback = await providerUrl(s.t, continued.response);
	Object.assign(s.t.oidc.claims, { sub: "subject-new", email: "person@example.test" });
	const waiting = await everything(s.context);
	const answer = await off.app.request(callback, { headers: { cookie: jar.header() } });
	expect(await answer.text()).not.toContain(NAME);
	expect(await everything(s.context)).toEqual(waiting);
}

function registerOffAfterApproval(run: Run) {
	it.each(OFF)("finishes no approved Space sign-in with the switch at %j", (spaces) =>
		run((setup) => noneJoins(setup, spaces)),
	);
	it.each(OFF)("opens no Space sign-in page or callback with the switch at %j", (spaces) =>
		run((setup) => noPageOpens(setup, spaces)),
	);
}

export function registerPersonInvitationSpaceJoinTests(run: Run) {
	registerOn(run);
	registerOffBeforeClaim(run);
	registerOffAfterApproval(run);
}
