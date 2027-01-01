/**
 * A first-time person's Space invitation over the coordinator's own routes, on both stores: with
 * Space invitations on, and turned off while Team invitations stay on. No route approves a Space
 * invitation yet, so a case saves the approval itself.
 */
import { expect, it, vi } from "vitest";
import { importBrowserCsrfKey } from "./coordinator-browser-csrf.js";
import { form } from "./coordinator-first-time-invitation-browser-test-harness.js";
import { prepare } from "./coordinator-first-time-invitation-plan-test-harness.js";
import { firstTimeInvitationReviewOperations } from "./coordinator-first-time-invitation-review.js";
import { firstTimeInvitationRoutes } from "./coordinator-first-time-invitation-routes.js";
import {
	claimedSpace,
	spaceRequest,
} from "./coordinator-first-time-invitation-space-plan-test-harness.js";
import {
	ORIGIN,
	proofs,
	STORE_CONFIG,
} from "./coordinator-first-time-invitation-start-test-harness.js";
import { oidcFixture, PROVIDER } from "./coordinator-oidc-test-fixtures.js";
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
	PERSON_INVITATION_STATUS_PATH,
} from "./coordinator-person-invitation-join-route.js";
import {
	consenting,
	everything,
	joinBody,
	send,
	startBody,
	statusBody,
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
import { createInMemoryRequestRateLimiter } from "./request-rate-limit.js";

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

/** What one destination's invitation, sign-in and attempt are named, or names that lead nowhere. */
interface Names {
	readonly invitationId: string;
	readonly token: string;
	readonly signInId: string;
	readonly attemptId: string;
}

const UNKNOWN: Names = {
	invitationId: "invitation-unknown",
	token: "token-unknown",
	signInId: "sign-in-unknown",
	attemptId: `invite-link:${"0".repeat(64)}`,
};
const WRONG_CODE = "A".repeat(43);
const BAD_SIGNATURE = "x".repeat(86);

/** An approved claim with a sign-in of each kind, on a coordinator that serves its destination. */
async function named(setup: Setup, kind: "team" | "space") {
	const context = kind === "team" ? await prepare(setup) : await claimedSpace(setup);
	const on = await personSignInApp(setup.storeFactory, { reviews: true });
	if (kind === "space") await approveSpace(context);
	else {
		const { shown, approve } = await adminOf(context, on);
		expect((await approve(await shown())).status).toBe(200);
	}
	// A browser that holds an earlier sign-in, and one for the link: neither proves the ones named.
	const earlier = await proofs();
	const replaced = await send(on, PERSON_INVITATION_JOIN_SIGN_IN_PATH, startBody(context, earlier));
	const title = `Sign in to join the ${kind === "team" ? "Team" : "Space"}`;
	const held = { client: earlier, attemptId: String(replaced.body.attempt_id) };
	const consent = await consenting({ t: on }, held, { title });
	const own = await deviceStart(on, context.token, newDevice("device-own"));
	const query = { attempt_id: String(own.answer.sign_in_id), start_code: own.code };
	const body = startBody(context, await proofs());
	const attempt = await send(on, PERSON_INVITATION_JOIN_SIGN_IN_PATH, body);
	const first = await deviceStart(on, context.token, newDevice("device-first"));
	const names: Names = {
		invitationId: context.id,
		token: context.token,
		signInId: String(first.answer.sign_in_id),
		attemptId: String(attempt.body.attempt_id),
	};
	const foreign = {
		transaction: { jar: consent.jar, csrf: hiddenField(consent.text, "csrf") },
		ownSignIn: `${SIGN_IN_PAGE}?${new URLSearchParams(query)}`,
	};
	return { context, on, names, foreign };
}
type Named = Awaited<ReturnType<typeof named>>;

/** The device's requests, each with everything right but the signature. */
async function unsigned({ context }: Named, off: App, names: Names) {
	const client = await proofs();
	const { claimant } = context;
	const start = startBody(context, client);
	const join = await joinBody(context, {
		invitationId: names.invitationId,
		attemptId: names.attemptId,
		runtimeVerifier: client.runtimeVerifier,
		completionSecret: client.runtimeVerifier,
		timestampMs: Date.now(),
	});
	const device = newDevice("device-unproven");
	const requests = [
		[PERSON_INVITATION_STATUS_PATH, statusBody(names.token, claimant)],
		[PERSON_INVITATION_JOIN_SIGN_IN_PATH, { ...start, invitation_id: names.invitationId }],
		[PERSON_INVITATION_JOIN_PATH, join],
	] as const;
	const answers: unknown[] = [];
	for (const [path, body] of requests)
		answers.push(await send(off, path, { ...body, signature: BAD_SIGNATURE }));
	const signIn = await deviceStart(off, names.token, device, {
		body: { signature: BAD_SIGNATURE },
	});
	return [...answers, [signIn.status, signIn.answer]];
}

/** A page as its reader gets it, without what differs between any two requests. */
async function seen(response: Response, names: Names) {
	const text = (await response.text())
		.replaceAll(names.attemptId, "ATTEMPT")
		.replaceAll(names.signInId, "SIGN-IN")
		.replace(/name="csrf" value="[^"]*"/gu, "csrf");
	return [response.status, text];
}

/** A form's answer, sent from a copy of the jar so that no answer changes the next one. */
async function posted(off: App, jar: ReturnType<typeof cookieJar>, form: Form, names: Names) {
	const copy = cookieJar();
	for (const [name, value] of jar.cookies) copy.cookies.set(name, value);
	return seen((await submit(off, copy, form[0], form[1])).response, names);
}
type Form = readonly [url: string, fields: Record<string, string>];

/** The first sign-in's form, filled in from the page of another sign-in. */
async function ownSignInForm({ on, foreign }: Named, signInId: string) {
	const jar = cookieJar();
	const page = await on.app.request(foreign.ownSignIn);
	jar.apply(page);
	const html = await page.text();
	const fields = {
		attempt_id: signInId,
		start_code: WRONG_CODE,
		confirmation: hiddenField(html, "confirmation"),
		csrf: hiddenField(html, "csrf"),
	};
	return { jar, form: [SIGN_IN_PAGE, fields] as const };
}

/** The browser's pages and forms, with a start code or a cookie that is not the sign-in's. */
async function unheld(found: Named, off: App, names: Names) {
	const { on, names: real, foreign } = found;
	const jar = cookieJar();
	const firstUrl = (signInId: string) =>
		`${SIGN_IN_PAGE}?${new URLSearchParams({ attempt_id: signInId, start_code: WRONG_CODE })}`;
	const secondUrl = (attemptId: string) =>
		`${LINK}/start?${new URLSearchParams({ attempt_id: attemptId, start_code: WRONG_CODE })}`;
	const page = await on.app.request(secondUrl(real.attemptId));
	jar.apply(page);
	const second = { csrf: hiddenField(await page.text(), "csrf"), start_code: WRONG_CODE };
	const answers = [
		await seen(await off.app.request(firstUrl(names.signInId)), names),
		await seen(await off.app.request(secondUrl(names.attemptId)), names),
	];
	const start = { ...second, attempt_id: names.attemptId };
	answers.push(await posted(off, jar, [`${LINK}/start`, start], names));
	const { transaction } = foreign;
	const fields = { csrf: transaction.csrf, attempt_id: names.attemptId };
	for (const path of ["confirm", "cancel"])
		answers.push(await posted(off, transaction.jar, [`${LINK}/${path}`, fields], names));
	const own = await ownSignInForm(found, names.signInId);
	answers.push(await posted(off, own.jar, own.form, names));
	return answers;
}

async function answersWithoutProof(setup: Setup, kind: "team" | "space", spaces: Spaces) {
	const found = await named(setup, kind);
	const off = await personSignInApp(setup.storeFactory, { spaces, oidc: found.on.oidc });
	const probe = async (names: Names) => [
		...(await unsigned(found, off, names)),
		...(await unheld(found, off, names)),
	];
	return { real: await probe(found.names), unknown: await probe(UNKNOWN) };
}

/**
 * Confirm and cancel refuse alike on the invitation's handlers and the ordinary ones, so which of
 * them a form reaches is only seen here.
 */
async function routedUnproven(setup: Setup) {
	const { names, foreign } = await named(setup, "space");
	const { coordinatorId, issuer, revision } = STORE_CONFIG;
	const routes = firstTimeInvitationRoutes({
		enabled: true,
		spaces: false,
		config: { ...PROVIDER, enabled: true, coordinatorId, issuer, revision },
		store: { ...STORE_CONFIG, redirectUri: PROVIDER.redirectUri },
		publicOrigin: ORIGIN,
		csrfKey: await importBrowserCsrfKey(new Uint8Array(32).fill(7)),
		oidcOptions: { fetch: oidcFixture({ issuer }).fetch },
		limiter: createInMemoryRequestRateLimiter(),
		storage: () => setup.storeFactory().firstTimeInvitationStorage?.(),
	});
	const ordinary = vi.fn(async () => ({ response: new Response() }));
	const { jar, csrf } = foreign.transaction;
	for (const step of ["confirm", "cancel"] as const) {
		const fields = { attempt_id: names.attemptId, csrf };
		const request = form(`/auth/link/${step}`, jar, fields);
		await routes.form(step, ordinary)(request, "client", null);
	}
	expect(ordinary).not.toHaveBeenCalled();
}

function registerUnproven(run: Run) {
	it("routes an unproven confirm or cancel without asking the attempt's kind", () =>
		run(routedUnproven));

	it.each(OFF)(
		"tells no kind apart without a signature or code, with the switch at %j",
		async (spaces) => {
			const answers: Awaited<ReturnType<typeof answersWithoutProof>>[] = [];
			for (const kind of ["space", "team"] as const)
				await run(async (setup) => {
					answers.push(await answersWithoutProof(setup, kind, spaces));
				});
			const [space, team] = answers;
			expect(space?.real).toEqual(space?.unknown);
			expect(team?.real).toEqual(team?.unknown);
			expect(space?.real).toEqual(team?.real);
		},
		20_000,
	);
}

export function registerPersonInvitationSpaceJoinTests(run: Run) {
	registerOn(run);
	registerOffBeforeClaim(run);
	registerOffAfterApproval(run);
	registerUnproven(run);
}
