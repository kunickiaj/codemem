/**
 * What an invited person's device asks for after the first sign-in, and the browser pages in
 * between, over the coordinator's own routes and on both stores. Each case runs on an empty
 * database: `run` gives it one.
 */
import { expect, it, vi } from "vitest";
import { hashCoordinatorAuthProofBytes32 } from "./coordinator-auth-proof.js";
import {
	type FirstTimeCompletion,
	firstTimeCompletionMessage,
} from "./coordinator-first-time-invitation-completion.js";
import {
	type Context,
	prepare,
	TEAM_NAME,
} from "./coordinator-first-time-invitation-plan-test-harness.js";
import { cancel, everythingElse } from "./coordinator-first-time-invitation-review-test-harness.js";
import {
	ORIGIN,
	type Proofs,
	proofs,
	signedStart,
} from "./coordinator-first-time-invitation-start-test-harness.js";
import { personSignInApp } from "./coordinator-person-invitation-app-test-harness.js";
import {
	cookieJar,
	finish,
	hiddenField,
	normalSignIn,
	providerUrl,
	submit,
	toProvider,
} from "./coordinator-person-invitation-claim-test-harness.js";
import {
	PERSON_INVITATION_JOIN_PATHS as PATHS,
	PERSON_INVITATION_JOIN_PATH,
	PERSON_INVITATION_JOIN_SIGN_IN_PATH,
	PERSON_INVITATION_STATUS_PATH,
	PERSON_INVITATION_STATUS_READS_PER_MINUTE,
} from "./coordinator-person-invitation-join-route.js";
import { adminOf } from "./coordinator-person-invitation-review-test-harness.js";
import {
	type App,
	type Device,
	invite,
	newDevice,
	type Setup,
} from "./coordinator-person-invitation-sign-in-test-harness.js";
import { personInvitationStatusMessage } from "./coordinator-person-invitation-status.js";
import { prepare as prepareKnown } from "./coordinator-person-invitation-team-approval-test-harness.js";

type Run = (test: (setup: Setup) => Promise<void>) => Promise<void>;
type Json = Record<string, unknown>;
const SERVED = { reviews: true, joins: true } as const;
const UNAVAILABLE = { status: 404, body: { error: "invitation_unavailable" } };
const WAITING = { status: 200, body: { status: "waiting" } };
const APPROVED = { status: 200, body: { status: "approved" } };
/** What the claimant's device learns once it joined: its own group and person. */
async function joinedAnswer({ sql, claimant }: Pick<Context, "sql" | "claimant">) {
	const own = await sql(`SELECT group_id, identity_id FROM enrolled_devices
	 WHERE device_id = '${claimant.id}'`);
	expect(own).toEqual([{ group_id: expect.any(String), identity_id: expect.any(String) }]);
	return { status: 200, body: { version: 1, status: "joined", ...own[0] } };
}

/** Sends one request from an address of its own, unless the test keeps one. */
export async function send(t: App, path: string, body: object | string, origin = ORIGIN) {
	const text = typeof body === "string" ? body : JSON.stringify(body);
	const response = await t.app.request(`${origin}${path}`, { method: "POST", body: text });
	if (response.status !== 429)
		expect(response.headers.get("Cache-Control") ?? "no-store").toBe("no-store");
	return { status: response.status, body: (await response.json()) as Json };
}

export function statusBody(token: string, device: Device, changes: { signed?: object } = {}) {
	const proof = {
		token,
		deviceId: device.id,
		publicKey: device.publicKey,
		timestampMs: Date.now(),
	};
	const message = personInvitationStatusMessage({ ...proof, origin: ORIGIN, ...changes.signed });
	return {
		version: 1,
		token,
		device_id: device.id,
		public_key: device.publicKey,
		timestamp_ms: proof.timestampMs,
		signature: device.sign(message),
	};
}
export const statusOf = (t: App, token: string, device: Device) =>
	send(t, PERSON_INVITATION_STATUS_PATH, statusBody(token, device));

export function startBody(context: Context, client: Proofs) {
	const start = signedStart(context, client);
	return {
		version: 1,
		invitation_id: start.invitationId,
		runtime_verifier_hash: start.runtimeVerifierHash,
		browser_start_hash: start.browserStartHash,
		loopback_redirect: start.loopbackRedirect,
		timestamp_ms: start.timestampMs,
		signature: start.signature,
	};
}

const hashed = (secret: string) =>
	hashCoordinatorAuthProofBytes32(new Uint8Array(Buffer.from(secret, "base64url")));

export async function joinBody(context: Context, request: Omit<FirstTimeCompletion, "signature">) {
	const message = firstTimeCompletionMessage({
		...request,
		origin: ORIGIN,
		coordinatorId: "coordinator",
		deviceId: context.claimant.id,
		publicKey: context.claimant.publicKey,
		runtimeVerifierHash: await hashed(request.runtimeVerifier),
		completionSecretHash: await hashed(request.completionSecret),
	});
	return {
		version: 1,
		invitation_id: request.invitationId,
		attempt_id: request.attemptId,
		runtime_verifier: request.runtimeVerifier,
		completion_secret: request.completionSecret,
		timestamp_ms: request.timestampMs,
		signature: context.claimant.sign(message),
	};
}

/** A claim, the coordinator that serves everything, and the claimed device's requests. */
async function serving(setup: Setup) {
	const context = await prepare(setup);
	const t = await personSignInApp(setup.storeFactory, SERVED);
	const status = () => statusOf(t, context.token, context.claimant);
	const { shown, approve } = await adminOf(context, t);
	const approved = async () => expect((await approve(await shown())).status).toBe(200);
	return { context, t, status, approved };
}
type Serving = Awaited<ReturnType<typeof serving>>;

export const everything = async (context: Context) => ({
	...(await everythingElse(context)),
	reviews: await context.sql("SELECT * FROM coordinator_invitation_link_reviews"),
});

/** Starts the second sign-in, and asks twice, as a device does after a lost answer. */
async function started({ context, t }: Serving) {
	const client = await proofs();
	const body = startBody(context, client);
	const first = await send(t, PERSON_INVITATION_JOIN_SIGN_IN_PATH, body);
	expect(first).toMatchObject({
		status: 200,
		body: { version: 1, attempt_id: expect.any(String) },
	});
	expect(await send(t, PERSON_INVITATION_JOIN_SIGN_IN_PATH, body)).toEqual(first);
	return { client, attemptId: String(first.body.attempt_id) };
}

/** The browser's pages from the start link up to the page that asks to join. */
export async function consenting(
	{ t }: Pick<Serving, "t">,
	{ client, attemptId }: { client: { startCode: string }; attemptId: string },
	{ subject = "subject-new", jar = cookieJar(), title = "Sign in to join the Team" } = {},
) {
	const url = `${ORIGIN}/auth/link/start`;
	const query = { attempt_id: attemptId, start_code: client.startCode };
	const headers = { cookie: jar.header() };
	const page = await t.app.request(`${url}?${new URLSearchParams(query)}`, { headers });
	const text = await page.text();
	jar.apply(page);
	expect([page.status, text]).toEqual([200, expect.stringContaining(title)]);
	const continued = await submit(t, jar, url, { ...query, csrf: hiddenField(text, "csrf") });
	expect(continued.response.status).toBe(200);
	const callbackUrl = await providerUrl(t, continued.response);
	Object.assign(t.oidc.claims, { sub: subject, email: "person@example.test" });
	const consent = await t.app.request(callbackUrl, { headers: { cookie: jar.header() } });
	return { jar, callbackUrl, status: consent.status, text: await consent.text() };
}

/** Confirms in the browser, and gives the request with which the device joins. */
async function confirmed(s: Serving) {
	const start = await started(s);
	const { jar, status, text } = await consenting(s, start);
	expect([status, text]).toEqual([200, expect.stringContaining(TEAM_NAME)]);
	const fields = { attempt_id: start.attemptId, csrf: hiddenField(text, "csrf") };
	const { response } = await submit(s.t, jar, `${ORIGIN}/auth/link/confirm`, fields);
	expect(response.status).toBe(200);
	const secret = /[?&;]completion=([A-Za-z0-9_-]{43})/u.exec(await response.text())?.[1];
	return joinBody(s.context, {
		invitationId: s.context.id,
		attemptId: start.attemptId,
		runtimeVerifier: start.client.runtimeVerifier,
		completionSecret: String(secret),
		timestampMs: Date.now(),
	});
}

const noSession = async ({ sql }: Context) =>
	expect(await sql("SELECT * FROM coordinator_auth_sessions")).toEqual([]);

function registerJoining(run: Run) {
	it("takes a first-time person from waiting to joined, and repeats each request safely", () =>
		run(async (setup) => {
			const s = await serving(setup);
			const { context, t, status, approved } = s;
			expect(await status()).toMatchObject(WAITING);
			const early = startBody(context, await proofs());
			expect(await send(t, PERSON_INVITATION_JOIN_SIGN_IN_PATH, early)).toEqual(UNAVAILABLE);
			await approved();
			const ready = await status();
			expect(ready).toEqual({
				status: 200,
				body: {
					version: 1,
					status: "approved",
					coordinator_id: "coordinator",
					invitation_id: context.id,
					expires_at: expect.any(String),
				},
			});
			const body = await confirmed(s);
			expect(await status()).toEqual(ready);
			const joined = { version: 1, result: "joined", access: "all" };
			expect(await send(t, PERSON_INVITATION_JOIN_PATH, body)).toEqual({
				status: 200,
				body: { ...joined, team_name: TEAM_NAME },
			});
			const after = await everything(context);
			expect(await send(t, PERSON_INVITATION_JOIN_PATH, body)).toEqual({
				status: 200,
				body: { ...joined, team_name: null },
			});
			expect(await status()).toEqual(await joinedAnswer(context));
			expect(await everything(context)).toEqual(after);
			await noSession(context);
		}));

	it("asks for another approval when the approved access changed", () =>
		run(async (setup) => {
			const s = await serving(setup);
			await s.approved();
			const body = await confirmed(s);
			await s.context.sql("DELETE FROM coordinator_space_audience_entries");
			expect(await s.status()).toMatchObject(WAITING);
			expect(await send(s.t, PERSON_INVITATION_JOIN_PATH, body)).toEqual({
				status: 409,
				body: { error: "approval_needed" },
			});
		}));
}

function registerBrowser(run: Run) {
	it("shows the Team to no other account, and lets that browser try again", () =>
		run(async (setup) => {
			const s = await serving(setup);
			await s.approved();
			const other = { subject: "subject-linked-normal" };
			const { jar, status, text } = await consenting(s, await started(s), other);
			expect(status).toBe(403);
			expect(text).not.toContain(TEAM_NAME);
			const again = await consenting(s, await started(s), { jar });
			expect([again.status, again.text]).toEqual([200, expect.stringContaining(TEAM_NAME)]);
		}));

	it("reads no form from another origin or over the limit, and counts each form once", () =>
		run(async (setup) => {
			const { t } = await serving(setup);
			const reads = vi.fn();
			const post = (origin: string) => {
				const body = new ReadableStream({ pull: reads }, { highWaterMark: 0 });
				const headers = { origin, "content-type": "application/x-www-form-urlencoded" };
				const init = { method: "POST", headers, body, duplex: "half" } as RequestInit;
				return t.app.request(`${ORIGIN}/auth/link/confirm`, init);
			};
			expect((await post("https://attacker.example.test")).status).toBe(403);
			const fields = { attempt_id: "attempt-other", csrf: "x" };
			const small = () => submit(t, cookieJar(), `${ORIGIN}/auth/link/confirm`, fields);
			const statuses: number[] = [];
			for (let form = 0; form < 20; form += 1) statuses.push((await small()).response.status);
			expect(statuses).not.toContain(429);
			expect((await post(ORIGIN)).status).toBe(429);
			expect(reads).not.toHaveBeenCalled();
		}));

	it("leaves the ordinary sign-in on the same routes alone", () =>
		run(async (setup) => {
			const { t, context } = await serving(setup);
			await (await (await normalSignIn(t, cookieJar()))())();
			expect(await context.sql("SELECT * FROM coordinator_auth_sessions")).toHaveLength(1);
			const proof = await proofs();
			const query = { attempt_id: "attempt-other", start_code: proof.startCode };
			const url = `${ORIGIN}/auth/link/start?${new URLSearchParams(query)}`;
			expect(await (await t.app.request(url)).text()).not.toContain("Team");
		}));
}

function registerStatus(run: Run) {
	it("says whether this device still has to sign in, and no more to another", () =>
		run(async (setup) => {
			const { context, t, status } = await serving(setup);
			const open = await invite(t);
			const device = newDevice("device-open");
			const needed = { status: "sign_in_needed", sign_in_tried: false };
			const before = await everything(context);
			expect(await statusOf(t, open.token, device)).toEqual({
				status: 200,
				body: { version: 1, ...needed },
			});
			expect(await status()).toMatchObject(WAITING);
			const { claimant } = context;
			for (const other of [device, { ...device, id: claimant.id }, { ...claimant, id: device.id }])
				expect(await statusOf(t, context.token, other)).toEqual(UNAVAILABLE);
			expect(await statusOf(t, "unknown", context.claimant)).toEqual(UNAVAILABLE);
			expect(await everything(context)).toEqual(before);
			const tried = await toProvider(t, open.token, device);
			expect((await finish(t, tried, { email: "other@example.test" })).status).toBe(403);
			expect((await statusOf(t, open.token, device)).body).toMatchObject({ sign_in_tried: true });
			const stranger = newDevice("device-stranger");
			for (const other of [
				stranger,
				{ ...stranger, id: device.id },
				{ ...device, id: stranger.id },
			])
				expect((await statusOf(t, open.token, other)).body).toMatchObject(needed);
		}));

	it("needs the claimed device's fresh signature", () =>
		run(async (setup) => {
			const { context, t } = await serving(setup);
			const { token, claimant } = context;
			const good = statusBody(token, claimant);
			const long = Date.now() - 3_600_000;
			const bad = [
				{ ...good, signature: newDevice("x").sign("other") },
				statusBody(token, claimant, { signed: { origin: "https://attacker.example.test" } }),
				statusBody(token, claimant, { signed: { token: "other" } }),
				statusBody(token, claimant, { signed: { deviceId: "other" } }),
				{ ...good, timestamp_ms: good.timestamp_ms + 1 },
				{ ...statusBody(token, claimant, { signed: { timestampMs: long } }), timestamp_ms: long },
			];
			for (const body of bad)
				expect(await send(t, PERSON_INVITATION_STATUS_PATH, body)).toEqual(UNAVAILABLE);
			const elsewhere = "https://attacker.example.test";
			expect(await send(t, PERSON_INVITATION_STATUS_PATH, good, elsewhere)).toEqual(UNAVAILABLE);
			expect(await send(t, PERSON_INVITATION_STATUS_PATH, good)).toMatchObject(WAITING);
		}));
}

function registerEnds(run: Run) {
	it.each(["cancelled", "expired"])("answers nobody once the invitation is %s", (how) =>
		run(async (setup) => {
			const s = await serving(setup);
			await s.approved();
			expect(await s.status()).toMatchObject(APPROVED);
			const body = await confirmed(s);
			vi.useFakeTimers({ toFake: ["Date"] });
			try {
				if (how === "cancelled") await cancel(s.context);
				else vi.setSystemTime(Date.now() + 7_200_000);
				expect(await s.status()).toEqual(UNAVAILABLE);
				const start = startBody(s.context, await proofs());
				expect(await send(s.t, PERSON_INVITATION_JOIN_SIGN_IN_PATH, start)).toEqual(UNAVAILABLE);
				expect(await send(s.t, PERSON_INVITATION_JOIN_PATH, body)).toEqual(UNAVAILABLE);
			} finally {
				vi.useRealTimers();
			}
		}),
	);

	it("follows a known person, whom the approval adds at once", () =>
		run(async (setup) => {
			const context = await prepareKnown(setup);
			const t = await personSignInApp(setup.storeFactory, SERVED);
			const { shown, approve } = await adminOf(context, t);
			const status = () => statusOf(t, context.token, context.claimant);
			expect(await status()).toMatchObject(WAITING);
			expect((await approve(await shown())).status).toBe(200);
			expect(await status()).toEqual(await joinedAnswer(context));
			const other = { ...newDevice("x"), id: context.claimant.id };
			expect(await statusOf(t, context.token, other)).toEqual(UNAVAILABLE);
			vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 7_200_000 });
			expect(await status().finally(() => vi.useRealTimers())).toMatchObject({ status: 200 });
			await context.sql("DELETE FROM coordinator_team_members");
			expect(await status()).toEqual(UNAVAILABLE);
		}));
}

function registerLimits(run: Run) {
	it("limits each address before it reads the request or opens the store", () =>
		run(async (setup) => {
			const opened = vi.fn(setup.storeFactory);
			const t = await personSignInApp(opened, { ...SERVED, perAddress: 2 });
			opened.mockClear();
			for (const path of PATHS) {
				expect((await send(t, path, "{")).status).toBe(400);
				expect((await send(t, path, "x".repeat(5000))).status).toBe(413);
				expect((await send(t, path, "x".repeat(5000))).status).toBe(429);
			}
			t.client.id += 1;
			expect((await send(t, PATHS[0], "{")).status).toBe(400);
			expect(opened).not.toHaveBeenCalled();
		}));

	it("limits how often one key can ask, wherever it asks from", () =>
		run(async (setup) => {
			const { t, status } = await serving(setup);
			for (let read = 0; read < PERSON_INVITATION_STATUS_READS_PER_MINUTE; read += 1) {
				t.client.id += 1;
				expect(await status()).toMatchObject(WAITING);
			}
			t.client.id += 1;
			expect(await status()).toEqual({ status: 429, body: { error: "try_again_later" } });
		}));

	it("accepts only the exact fields", () =>
		run(async (setup) => {
			const { context, t } = await serving(setup);
			const good: Json = statusBody(context.token, context.claimant);
			const { signature: _signature, ...unsigned } = good;
			const bad = [
				{ ...good, version: 2 },
				{ ...good, extra: "x" },
				{ ...good, token: 1 },
				{ ...good, timestamp_ms: "1" },
				unsigned,
			];
			for (const body of bad)
				expect(await send(t, PERSON_INVITATION_STATUS_PATH, body)).toEqual({
					status: 400,
					body: { error: "invalid_input" },
				});
		}));
}

function registerOff(run: Run) {
	it("serves none of it unless it is turned on", () =>
		run(async (setup) => {
			const s = await serving(setup);
			await s.approved();
			const { client, attemptId } = await started(s);
			const off = await personSignInApp(setup.storeFactory, { reviews: true, joins: false });
			for (const path of PATHS) {
				const response = await off.app.request(`${ORIGIN}${path}`, { method: "POST", body: "{}" });
				expect(response.status).toBe(404);
			}
			const query = { attempt_id: attemptId, start_code: client.startCode };
			const jar = cookieJar();
			const url = `${ORIGIN}/auth/link/start`;
			const page = await off.app.request(`${url}?${new URLSearchParams(query)}`);
			jar.apply(page);
			const text = await page.text();
			expect(text).not.toContain("Team");
			const refused = await submit(off, jar, url, { ...query, csrf: hiddenField(text, "csrf") });
			expect(refused.response.status).toBe(503);
			const begun = `SELECT * FROM coordinator_auth_browser_transactions
			 WHERE attempt_id = '${attemptId}'`;
			expect(await s.context.sql(begun)).toEqual([]);
		}));
}

export function registerPersonInvitationJoinRouteTests(run: Run) {
	registerJoining(run);
	registerBrowser(run);
	registerStatus(run);
	registerEnds(run);
	registerLimits(run);
	registerOff(run);
}
