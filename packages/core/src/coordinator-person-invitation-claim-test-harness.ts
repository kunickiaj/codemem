/** Person invitation sign-in and claim behavior that both coordinator stores must have. */
import { expect, vi } from "vitest";
import { startBrowserProof } from "./coordinator-auth-browser-proof-test-fixtures.js";
import { AUTH_LINK_PURPOSE } from "./coordinator-auth-link-contract.js";
import { ed25519KeyId } from "./coordinator-ed25519-key-id.js";
import { disconnectAccount, type Query } from "./coordinator-event-grants-test-fixture.js";
import { PROVIDER } from "./coordinator-oidc-test-fixtures.js";
import {
	type PersonSignInStore,
	personSignInApp,
	SIGN_IN_ORIGIN,
} from "./coordinator-person-invitation-app-test-harness.js";
import { enroll } from "./coordinator-person-invitation-claim-storage-test-harness.js";
import {
	PERSON_INVITATION_SEED,
	type PersonInvitationQuery,
	signInsOf,
} from "./coordinator-person-invitation-schema-test-harness.js";
import {
	type App,
	admin,
	authority,
	type Device,
	deviceStart,
	invite,
	newDevice,
	row,
	type Setup,
} from "./coordinator-person-invitation-sign-in-test-harness.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";

/** One browser's cookies, updated as each response says. */
export function cookieJar() {
	const cookies = new Map<string, string>();
	return {
		cookies,
		header: () => [...cookies].map(([name, value]) => `${name}=${value}`).join("; "),
		/** The names of the cookies the response wrote or cleared. */
		apply(response: Response) {
			return response.headers.getSetCookie().map((set) => {
				const pair = set.split(";")[0] ?? "";
				const split = pair.indexOf("=");
				const name = pair.slice(0, split);
				if (set.includes("Max-Age=0;")) cookies.delete(name);
				else cookies.set(name, pair.slice(split + 1));
				return name;
			});
		},
	};
}
type Jar = ReturnType<typeof cookieJar>;

export const hiddenField = (body: string, name: string) =>
	new RegExp(`name="${name}" value="([^"]*)"`, "u").exec(body)?.[1] ?? "";
const csrfOf = async (page: Response) => hiddenField(await page.text(), "csrf");

export const providerUrl = async (t: App, continued: Response) => {
	const url = /content="0;url=([^"]+)"/u.exec(await continued.text())?.[1] ?? "";
	return t.oidc.authorize(url.replaceAll("&amp;", "&")).href;
};

/** Submits a browser form with the jar's cookies and keeps what comes back. */
export async function submit(t: App, jar: Jar, url: string, fields: Record<string, string>) {
	const response = await t.app.request(url, {
		method: "POST",
		headers: {
			origin: SIGN_IN_ORIGIN,
			cookie: jar.header(),
			"content-type": "application/x-www-form-urlencoded",
		},
		body: new URLSearchParams(fields).toString(),
	});
	const wrote = jar.apply(response);
	return { response, wrote };
}

/** The device start and both browser start requests, up to the provider's redirect back. */
export async function toProvider(
	t: App,
	token: string,
	device: Device,
	jar = cookieJar(),
	name = "Laptop",
) {
	t.client.id += 1;
	const started = await deviceStart(t, token, device, {
		signed: { deviceDisplayName: name },
		body: { device_display_name: name },
	});
	expect(started.status).toBe(200);
	const path = `${SIGN_IN_ORIGIN}/auth/person-invitations/start`;
	const query = { attempt_id: String(started.answer.sign_in_id), start_code: started.code };
	const page = await t.app.request(`${path}?${new URLSearchParams(query)}`, {
		headers: { cookie: jar.header() },
	});
	expect(page.status).toBe(200);
	const wrote = jar.apply(page);
	const body = await page.text();
	const fields = {
		...query,
		csrf: hiddenField(body, "csrf"),
		confirmation: hiddenField(body, "confirmation"),
	};
	const post = (values: object, origin = SIGN_IN_ORIGIN) =>
		t.app.request(path, {
			method: "POST",
			headers: {
				origin,
				cookie: jar.header(),
				"content-type": "application/x-www-form-urlencoded",
			},
			body: new URLSearchParams({ ...fields, ...values }).toString(),
		});
	expect((await post({ csrf: "wrong" })).status).not.toBe(200);
	expect((await post({}, "https://attacker.example.test")).status).toBe(403);
	const continued = await submit(t, jar, path, fields);
	expect(continued.response.status).toBe(200);
	for (const name of [...wrote, ...continued.wrote])
		expect(name).toMatch(/^__Host-codemem-invitation-/u);
	return { jar, callbackUrl: await providerUrl(t, continued.response) };
}

export async function finish(
	t: App,
	pending: Awaited<ReturnType<typeof toProvider>>,
	claims: object,
) {
	Object.assign(t.oidc.claims, {
		sub: "subject-new",
		email: "Person@Example.test",
		email_verified: true,
		...claims,
	});
	const response = await t.app.request(pending.callbackUrl, {
		headers: { cookie: pending.jar.header() },
	});
	const wrote = pending.jar.apply(response);
	const body = await response.text();
	const title = /<h1>([^<]*)<\/h1>/u.exec(body)?.[1];
	// An invitation's own result page may only touch invitation cookies.
	if (title === "Waiting for approval")
		expect(wrote).toEqual(["__Host-codemem-invitation-transaction"]);
	expect(wrote.join()).not.toContain("__Host-codemem-session");
	return { status: response.status, title, body };
}

/** The ordinary sign-in, one request at a time. */
export async function normalSignIn(t: App, jar: Jar) {
	const url = `${SIGN_IN_ORIGIN}/auth/sign-in`;
	const page = await t.app.request(url, { headers: { cookie: jar.header() } });
	expect(page.status).toBe(200);
	jar.apply(page);
	const csrf = await csrfOf(page);
	return async () => {
		const continued = await submit(t, jar, url, { csrf });
		expect(continued.response.status).toBe(200);
		const callbackUrl = await providerUrl(t, continued.response);
		return async () => {
			Object.assign(t.oidc.claims, { sub: "subject-linked-normal" });
			const done = await t.app.request(callbackUrl, { headers: { cookie: jar.header() } });
			expect(done.status).toBe(303);
			expect(jar.apply(done)).toContain("__Host-codemem-session");
		};
	};
}

const normalCookies = (jar: Jar) =>
	[...jar.cookies].filter(([name]) => !name.startsWith("__Host-codemem-invitation-"));

const NORMAL_ATTEMPT = "attempt-normal";
const NORMAL_SIGN_IN = {
	coordinatorId: "coordinator",
	issuer: "https://accounts.google.com",
	revision: "a".repeat(64),
	redirectUri: PROVIDER.redirectUri,
	enabled: true,
};
const [VERIFIER, COMPLETION, BROWSER_START] = ["b", "d", "e"].map((digit) => digit.repeat(64)) as [
	string,
	string,
	string,
];

/** A device with a reviewed controller, ready to link an account to its Identity. */
async function reviewedSigner(store: PersonSignInStore) {
	const { id: deviceId, publicKey } = newDevice("device-normal");
	const fingerprint = fingerprintPublicKey(publicKey);
	const signer = { groupId: "linked-group", deviceId, publicKey, fingerprint };
	await store.createGroup(signer.groupId);
	await store.enrollDevice(signer.groupId, { deviceId, publicKey, fingerprint });
	await store.createAuthControllerAttestation({
		...signer,
		attestationId: "attestation-normal",
		coordinatorId: NORMAL_SIGN_IN.coordinatorId,
		identityId: "identity-normal",
		reviewReceiptId: "receipt-normal",
		evidenceDigest: VERIFIER,
	});
	return signer;
}

/** Links "subject-linked-normal" through the account link ceremony, so it can sign in as usual. */
export async function linkAccountForSignIn({ storeFactory }: Setup) {
	const store = storeFactory();
	const config = NORMAL_SIGN_IN;
	const signer = await reviewedSigner(store);
	const { groupId, deviceId, fingerprint } = signer;
	const attemptId = NORMAL_ATTEMPT;
	const browser = { browserTransactionHash: "c".repeat(64), attemptId };
	const account = { issuer: config.issuer, subject: "subject-linked-normal" };
	const created = await store.createAuthLinkAttempt(
		{
			authority: { kind: "controller_attestation" },
			attemptId,
			signer,
			runtimeVerifierHash: VERIFIER,
			loopbackRedirect: "http://127.0.0.1:4567/codemem/auth/complete",
			browserStartHash: BROWSER_START,
		},
		config,
	);
	expect(created).toMatchObject({ kind: "created" });
	const proof = await startBrowserProof(
		{ cfg: config, store },
		{ ...browser, browserStartHash: BROWSER_START },
		config,
	);
	await store.consumeAuthBrowserTransaction(proof, config);
	await store.recordAuthLinkOidcVerified({ ...browser, account }, config);
	await store.confirmAuthLinkAttempt({ ...browser, completionSecretHash: COMPLETION }, config);
	const finalized = await store.finalizeAuthLinkAttempt(
		{
			purpose: AUTH_LINK_PURPOSE,
			coordinatorId: config.coordinatorId,
			attemptId,
			groupId,
			identityId: "identity-normal",
			deviceId,
			fingerprint,
			runtimeVerifierHash: VERIFIER,
			completionSecretHash: COMPLETION,
			signer,
		},
		config,
	);
	expect(finalized).not.toMatchObject({ kind: "rejected" });
	await store.close();
}

/** An invitation and an ordinary sign-in overlap in one browser, and each still completes. */
async function checkSharedBrowser(setup: Setup, t: App) {
	const { query } = setup;
	await linkAccountForSignIn(setup);
	const sessions = async () => (await query("SELECT * FROM coordinator_auth_sessions")).length;
	const links = () => query("SELECT * FROM coordinator_auth_account_links");
	const [before, linked] = [await sessions(), await links()];
	const account = { sub: "subject-linked" };

	// The ordinary sign-in opens its page first, and the invitation's callback arrives last.
	const first = await invite(t);
	const jar = cookieJar();
	const continueNormal = await normalSignIn(t, jar);
	const pending = await toProvider(t, first.token, newDevice("device-shared-1"), jar);
	const completeNormal = await continueNormal();
	await completeNormal();
	const signedIn = normalCookies(jar);
	expect(await finish(t, pending, account)).toMatchObject(WAITING);
	expect(normalCookies(jar)).toEqual(signedIn);
	expect(await sessions()).toBe(before + 1);

	// The invitation starts first and completes while the ordinary sign-in is at the provider.
	const second = await invite(t);
	const other = cookieJar();
	const invited = await toProvider(t, second.token, newDevice("device-shared-2"), other);
	// A broken invitation cookie is none of the ordinary sign-in's business.
	const broken = cookieJar();
	broken.cookies.set("__Host-codemem-invitation-transaction", "broken");
	await (await (await normalSignIn(t, broken))())();
	const complete = await (await normalSignIn(t, other))();
	const atProvider = normalCookies(other);
	expect(await finish(t, invited, account)).toMatchObject(WAITING);
	expect(normalCookies(other)).toEqual(atProvider);
	await complete();

	for (const { id } of [first, second])
		expect(await row(query, id)).toMatchObject({ state: "claimed" });
	expect(await sessions()).toBe(before + 3);
	expect(await links()).toEqual(linked);
}

/** The invitation's cookie counts only under its own name, and the ordinary one never does. */
async function checkCookieSeparation(t: App, query: PersonInvitationQuery) {
	const { id, token } = await invite(t);
	const pending = await toProvider(t, token, newDevice("device-separate"));
	const value = pending.jar.cookies.get("__Host-codemem-invitation-transaction") ?? "";
	const renamed = cookieJar();
	renamed.cookies.set("__Host-codemem-auth-transaction", value);
	expect((await finish(t, { ...pending, jar: renamed }, {})).status).toBe(403);
	expect((await finish(t, { ...pending, jar: cookieJar() }, {})).status).toBe(403);
	expect(await row(query, id)).toMatchObject({ state: "invited", claim_subject: null });
}

const signIn = async (t: App, token: string, device: Device, claims: object = {}) =>
	finish(t, await toProvider(t, token, device), claims);

export const WAITING = { status: 200, title: "Waiting for approval" };
const WRONG = { status: 403, title: "Use the account you were invited with" };
const TURNED_OFF = { status: 403, title: "Email invitations are turned off" };
export const REFUSED = { status: 403, title: "Could not accept this invitation" };

async function checkFirstTimeAccount(t: App, query: PersonInvitationQuery) {
	const { id, token } = await invite(t);
	const device = newDevice("device-first");
	const before = await authority(query);
	for (const claims of [{ email: "other@example.test" }, { email_verified: false }]) {
		const refused = await signIn(t, token, device, claims);
		expect(refused).toMatchObject(WRONG);
		expect(refused.body).not.toContain("person@example.test");
		expect(await row(query, id)).toMatchObject({ state: "invited", claim_subject: null });
	}
	const pending = await toProvider(t, token, device);
	expect(await finish(t, pending, {})).toMatchObject(WAITING);
	const claimed = await row(query, id);
	expect(claimed).toMatchObject({
		state: "claimed",
		intended_email: "person@example.test",
		claim_email: "person@example.test",
		claim_issuer: "https://accounts.google.com",
		claim_subject: "subject-new",
		claim_identity_id: null,
		claim_device_id: "device-first",
		claim_public_key: device.publicKey,
		claim_device_display_name: "Laptop",
		claim_auth_config_revision: "a".repeat(64),
	});
	expect((await finish(t, pending, {})).status).toBe(403);
	expect(await signIn(t, token, device)).toMatchObject(WAITING);
	expect(await signIn(t, token, device, { sub: "subject-other" })).toMatchObject(REFUSED);
	expect(await signIn(t, token, newDevice("device-second"))).toMatchObject(REFUSED);
	expect(await row(query, id)).toEqual(claimed);
	expect(await authority(query)).toEqual(before);
}

const link = (subject: string, identity: string, revoked: number | null) =>
	`INSERT INTO coordinator_auth_account_links (coordinator_id, link_id, issuer, subject,
 identity_id, attempt_id, controller_attestation_id, auth_config_revision, created_at_ms,
 revoked_at_ms, authority_kind) VALUES ('coordinator', 'link-${subject}',
 'https://accounts.google.com', '${subject}', '${identity}', 'attempt-${subject}',
 'attestation-${subject}', '${"a".repeat(64)}', 1, ${revoked ?? "NULL"}, 'controller_attestation')`;

async function bind(query: PersonInvitationQuery, device: Device, identity: string) {
	await query(`INSERT INTO coordinator_device_ownership_bindings VALUES ('${device.id}',
 '${await ed25519KeyId(device.publicKey)}', '${identity}', 'coordinator', 'binding-${device.id}',
 'owner_enrollment', 'source', '2026-01-01T00:00:00.000Z')`);
}

/**
 * An enrollment that names an Identity belongs to it, even for an account that has none yet. A
 * legacy enrollment with no Identity is unowned, and its key is the same in any text form.
 */
async function checkEnrollments(t: App, query: PersonInvitationQuery) {
	const cases = [
		["owned", { identity: "identity-theirs" }, REFUSED],
		["owned-unfilled", { identity: "identity-theirs", unfilled: true }, REFUSED],
		["unowned", { identity: null }, WAITING],
		["unowned-unfilled", { identity: null, unfilled: true }, WAITING],
		["unowned-comment", { identity: null, comment: true }, WAITING],
		["unowned-comment-unfilled", { identity: null, comment: true, unfilled: true }, WAITING],
		["elsewhere", { identity: null, comment: true, elsewhere: true }, REFUSED],
		[
			"elsewhere-unfilled",
			{ identity: null, comment: true, elsewhere: true, unfilled: true },
			REFUSED,
		],
	] as const;
	for (const [name, enrolled, expected] of cases) {
		const device = newDevice(`device-${name}`);
		await enroll(query, {
			deviceId: "elsewhere" in enrolled ? `${device.id}-old` : device.id,
			key: "comment" in enrolled ? `${device.publicKey} laptop` : device.publicKey,
			identity: enrolled.identity,
			unfilled: "unfilled" in enrolled,
		});
		const { id, token } = await invite(t);
		expect.soft(await signIn(t, token, device), name).toMatchObject(expected);
		expect.soft(await row(query, id), name).toMatchObject({
			state: expected === WAITING ? "claimed" : "invited",
			claim_identity_id: null,
		});
	}
}

/** A finished sign-in frees its slot, whatever it decided. */
async function checkFinishedSignIns(t: App, query: PersonInvitationQuery) {
	const { id, token } = await invite(t);
	const device = newDevice("device-slots");
	const before = await authority(query);
	const outcomes = [{ email: "other@example.test" }, { email_verified: false }];
	for (let attempt = 0; attempt < 10; attempt += 1)
		expect(await signIn(t, token, device, outcomes[attempt % 2])).toMatchObject(WRONG);
	expect(await row(query, id)).toMatchObject({ state: "invited", claim_subject: null });
	const states = `SELECT DISTINCT state FROM coordinator_person_invitation_sign_ins
 WHERE invitation_id = '${id}'`;
	expect(await query(states)).toEqual([{ state: "consumed" }]);
	expect(await signInsOf(query, id)).toHaveLength(10);
	expect(await signIn(t, token, device)).toMatchObject(WAITING);
	expect(await authority(query)).toEqual(before);
}

const quoted: (query: PersonInvitationQuery) => Query =
	(query) =>
	(sql, ...values) =>
		query(values.reduce<string>((done, value) => done.replace("?", `'${String(value)}'`), sql));

/** A disconnected account still belongs to its Identity, and only that Identity's devices. */
async function checkDisconnectedAccount(t: App, query: PersonInvitationQuery) {
	await query(link("subject-gone", "identity-gone", null));
	await disconnectAccount(quoted(query), {
		coordinatorId: "coordinator",
		identityId: "identity-gone",
	});
	const [own, theirs] = [newDevice("device-gone-own"), newDevice("device-gone-theirs")];
	await enroll(query, { deviceId: own.id, key: own.publicKey, identity: "identity-gone" });
	await enroll(query, { deviceId: theirs.id, key: theirs.publicKey, identity: "identity-theirs" });
	const { id, token } = await invite(t);
	const gone = { sub: "subject-gone" };
	expect(await signIn(t, token, theirs, gone)).toMatchObject(REFUSED);
	expect(await row(query, id)).toMatchObject({ state: "invited", claim_subject: null });
	expect(await signIn(t, token, own, gone)).toMatchObject(WAITING);
	expect(await row(query, id)).toMatchObject({ claim_identity_id: "identity-gone" });
}

/** A linked account keeps its Identity. No other owner's account or device gets a claim. */
async function checkOwnership(t: App, query: PersonInvitationQuery) {
	// The account schema counts as installed only when a coordinator with links has a started order.
	const orders = "coordinator_auth_account_connection_orders";
	await query(`INSERT INTO ${orders} (coordinator_id, last_order) SELECT 'coordinator', 0
 WHERE NOT EXISTS (SELECT 1 FROM ${orders} WHERE coordinator_id = 'coordinator')`);
	await query(`UPDATE ${orders} SET last_order = last_order + 1`);
	await query(link("subject-linked", "identity-linked", null));
	await checkDisconnectedAccount(t, query);
	await query(link("subject-revoked", "identity-revoked", 2));
	const [own, theirs, revoked, rekeyed, enrolled, unbound] = [
		"own",
		"theirs",
		"revoked",
		"rekeyed",
		"enrolled",
		"unbound",
	].map((name) => newDevice(`device-${name}`)) as [Device, Device, Device, Device, Device, Device];
	await bind(query, own, "identity-linked");
	await bind(query, theirs, "identity-theirs");
	await query(`INSERT INTO coordinator_device_revocations VALUES ('device_id', '${revoked.id}',
 'revocation', 'open', '${revoked.id}', 'key', 'fingerprint', NULL, '2026-01-01T00:00:00.000Z')`);
	const linkedIdentity = "identity-linked";
	await enroll(query, { deviceId: rekeyed.id, key: "another-key", identity: linkedIdentity });
	await enroll(query, {
		deviceId: enrolled.id,
		key: enrolled.publicKey,
		identity: "identity-theirs",
	});
	const { id, token } = await invite(t);
	const before = await authority(query);
	const linked = { sub: "subject-linked" };
	const conflicts = [
		[theirs, linked],
		[own, {}],
		[revoked, linked],
		[rekeyed, linked],
		[enrolled, linked],
		[unbound, { sub: "subject-revoked" }],
	] as const;
	for (const [device, claims] of conflicts)
		expect(await signIn(t, token, device, claims)).toMatchObject(REFUSED);
	expect(await row(query, id)).toMatchObject({ state: "invited", claim_subject: null });
	expect(await signIn(t, token, own, linked)).toMatchObject(WAITING);
	expect(await row(query, id)).toMatchObject({ claim_identity_id: "identity-linked" });
	const added = await invite(t);
	expect(await signIn(t, added.token, unbound, linked)).toMatchObject(WAITING);
	expect(await row(query, added.id)).toMatchObject({ claim_identity_id: "identity-linked" });
	expect(await authority(query)).toEqual(before);
}

/** Whatever changes while the browser is at the provider is checked by the claim's write. */
async function checkStale(t: App, query: PersonInvitationQuery) {
	const device = newDevice("device-stale");
	const cancelled = await invite(t);
	const gone = await toProvider(t, cancelled.token, device);
	await admin(t, "/cancel", { invitation_id: cancelled.id });
	expect((await finish(t, gone, {})).status).toBe(403);
	expect(await row(query, cancelled.id)).toMatchObject({ state: "cancelled", claim_email: null });

	const archived = await invite(t);
	const lost = await toProvider(t, archived.token, device);
	await query("UPDATE groups SET archived_at = 'then' WHERE group_id = 'adopted'");
	expect(await finish(t, lost, {})).toMatchObject(REFUSED);
	await query("UPDATE groups SET archived_at = NULL WHERE group_id = 'adopted'");
	expect(await row(query, archived.id)).toMatchObject({ state: "invited" });

	// The sign-in outlives the invitation here, so only the claim's own expiry check refuses.
	const expiring = await invite(t, 60_000);
	const late = await toProvider(t, expiring.token, device);
	vi.useFakeTimers({ toFake: ["Date"] });
	try {
		vi.setSystemTime(new Date(Date.now() + 120_000));
		expect(await finish(t, late, {})).toMatchObject(REFUSED);
	} finally {
		vi.useRealTimers();
	}
	expect(await row(query, expiring.id)).toMatchObject({ state: "invited", claim_subject: null });
}

/** The setup's store, running `after` between the claim's read of unfilled keys and its write. */
function racingStore(setup: Setup, after: () => Promise<unknown>): PersonSignInStore {
	const store = setup.storeFactory();
	const operations = store.personInvitations;
	if (!operations) throw new Error("The store has no person invitations");
	const storage = operations.storage.bind(operations);
	operations.storage = () => {
		const real = storage();
		const batch: typeof real.backend.batch = async (statements) => {
			const results = await real.backend.batch(statements);
			if (statements[0]?.sql.includes("WHERE key_id IS NULL LIMIT")) await after();
			return results;
		};
		return { ...real, backend: { batch } as typeof real.backend };
	};
	return store;
}

/** An unfilled enrollment that the claim couldn't have compared refuses it. */
async function checkLateEnrollment(setup: Setup) {
	const device = newDevice("device-late");
	const t = await personSignInApp(() =>
		racingStore(setup, () =>
			enroll(setup.query, {
				deviceId: `${device.id}-old`,
				key: device.publicKey,
				identity: "identity-theirs",
				unfilled: true,
			}),
		),
	);
	const { id, token } = await invite(t);
	expect(await signIn(t, token, device)).toMatchObject(REFUSED);
	expect(await row(setup.query, id)).toMatchObject({ state: "invited", claim_subject: null });
}

/** A sign-in started under other settings can't be finished after they change. */
async function checkChangedSettings(setup: Setup, t: App) {
	const { id, token } = await invite(t);
	const pending = await toProvider(t, token, newDevice("device-settings"));
	const changed = await personSignInApp(setup.storeFactory, { revision: "b".repeat(64) });
	const response = await changed.app.request(pending.callbackUrl, {
		headers: { cookie: pending.jar.header() },
	});
	expect(response.status).toBe(403);
	expect(await row(setup.query, id)).toMatchObject({ state: "invited" });
}

/** Turning Team invitations off ends each step of a sign-in that is already in the browser. */
async function checkTurnedOff(setup: Setup, t: App) {
	const { id, token } = await invite(t);
	const device = newDevice("device-off");
	const off = await personSignInApp(setup.storeFactory, { joins: false, oidc: t.oidc });
	const titleOf = async (answer: Response | Promise<Response>) =>
		/<h1>([^<]*)<\/h1>/u.exec(await (await answer).text())?.[1];

	const started = await deviceStart(t, token, device);
	const path = `${SIGN_IN_ORIGIN}/auth/person-invitations/start`;
	const query = { attempt_id: String(started.answer.sign_in_id), start_code: started.code };
	const address = `${path}?${new URLSearchParams(query)}`;
	expect(await titleOf(off.app.request(address))).toBe(TURNED_OFF.title);

	const jar = cookieJar();
	const page = await t.app.request(address);
	jar.apply(page);
	const body = await page.text();
	const [csrf, confirmation] = [hiddenField(body, "csrf"), hiddenField(body, "confirmation")];
	const confirmed = await submit(off, jar, path, { ...query, csrf, confirmation });
	expect(await titleOf(confirmed.response)).toBe(TURNED_OFF.title);

	const pending = await toProvider(t, token, device);
	const callback = { ...pending, jar: cookieJar() };
	for (const [name, value] of pending.jar.cookies) callback.jar.cookies.set(name, value);
	expect(await finish(off, callback, {})).toMatchObject(TURNED_OFF);
	expect(await row(setup.query, id)).toMatchObject({ state: "invited", claim_email: null });
	// The same callback doesn't work later either, once invitations are on again.
	expect((await finish(t, pending, {})).status).toBe(403);
	expect(await row(setup.query, id)).toMatchObject({ state: "invited", claim_email: null });
	expect(await signIn(t, token, device)).toMatchObject(WAITING);
}

export async function checkPersonInvitationClaims(setup: Setup) {
	const { query } = setup;
	for (const sql of PERSON_INVITATION_SEED) await query(sql);
	const t = await personSignInApp(setup.storeFactory);
	await checkFirstTimeAccount(t, query);
	await checkFinishedSignIns(t, query);
	await checkEnrollments(t, query);
	await checkStale(t, query);
	await checkChangedSettings(setup, t);
	await checkTurnedOff(setup, t);
	await checkOwnership(t, query);
	await checkSharedBrowser(setup, t);
	await checkCookieSeparation(t, query);
	await checkLateEnrollment(setup);
}
