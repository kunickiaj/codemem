/**
 * The browser steps of a first-time Team invitation's second sign-in, on both coordinator stores,
 * driven through the ordinary link start, callback and confirmation handlers, which each test
 * builds here. The join route's tests go through the coordinator's own routes.
 */
import { expect, it, vi } from "vitest";
import { renderAuthBrowserNotice } from "./coordinator-auth-browser-view.js";
import { importBrowserCsrfKey } from "./coordinator-browser-csrf.js";
import { firstTimeInvitationBrowser } from "./coordinator-first-time-invitation-browser.js";
import { createFirstTimeInvitationPages } from "./coordinator-first-time-invitation-pages.js";
import {
	type Context,
	withPrivateStorage,
} from "./coordinator-first-time-invitation-plan-test-harness.js";
import { firstTimeInvitationReviewOperations } from "./coordinator-first-time-invitation-review.js";
import { cancel, shrink } from "./coordinator-first-time-invitation-review-test-harness.js";
import {
	ATTEMPTS,
	attempts,
	authority,
	begun,
	enrolled,
	expectOrdinaryRefusal,
	GOOGLE,
	ORIGIN,
	type Proofs,
	proofs,
	REVIEWS,
	type Run,
	type Session,
	STORE_CONFIG,
	selectedId,
	session,
	signedStart,
	startKind,
	timed,
} from "./coordinator-first-time-invitation-start-test-harness.js";
import { oidcFixture, PROVIDER } from "./coordinator-oidc-test-fixtures.js";
import { cookieJar, hiddenField } from "./coordinator-person-invitation-claim-test-harness.js";
import { createInMemoryRequestRateLimiter } from "./request-rate-limit.js";

const AUTH_CONFIG = {
	...STORE_CONFIG,
	clientId: PROVIDER.clientId,
	clientSecret: PROVIDER.clientSecret,
};

/** What the parent can photograph: each notice page as the handlers answered it. */
export type CapturePage = (name: string, html: string) => Promise<void> | void;

export async function webFor({ backend, storage: [invitations, options] }: Session, allow = true) {
	const oidc = oidcFixture({ issuer: GOOGLE });
	const limiter = createInMemoryRequestRateLimiter();
	const check = (key: string, limit: number) =>
		allow ? limiter.check(key, limit) : { allowed: false, retryAfterS: 30 };
	const on = { ...options, enabled: true, config: STORE_CONFIG };
	const store = firstTimeInvitationBrowser(backend, invitations, on);
	const pages = await createFirstTimeInvitationPages(backend, invitations, {
		...options,
		enabled: true,
		config: AUTH_CONFIG,
		csrfKey: await importBrowserCsrfKey(new Uint8Array(32).fill(7)),
		limiter: { check },
		oidcOptions: { fetch: oidc.fetch },
	});
	if (!store || !pages) throw new Error("sign-in is off");
	return { oidc, store, pages };
}
export type Web = Awaited<ReturnType<typeof webFor>>;

export function form(
	path: string,
	jar: ReturnType<typeof cookieJar>,
	fields: Record<string, string>,
): Request {
	return new Request(`${ORIGIN}${path}`, {
		method: "POST",
		headers: {
			origin: ORIGIN,
			cookie: jar.header(),
			"content-type": "application/x-www-form-urlencoded",
		},
		body: new URLSearchParams(fields).toString(),
	});
}

/** The start page and its form, up to the provider's redirect back. */
export async function toProvider(web: Web, attemptId: string, client: Proofs) {
	const jar = cookieJar();
	const query = { attempt_id: attemptId, start_code: client.startCode };
	const url = `${ORIGIN}/auth/link/start?${new URLSearchParams(query)}`;
	const page = await web.pages.linkStartPage(new Request(url));
	jar.apply(page.response);
	const csrf = hiddenField(await page.response.text(), "csrf");
	const started = await web.pages.linkStart(
		form("/auth/link/start", jar, { ...query, csrf }),
		"client",
	);
	jar.apply(started.response);
	const next = /content="0;url=([^"]+)"/u.exec(await started.response.clone().text())?.[1];
	const callbackUrl = next && web.oidc.authorize(next.replaceAll("&amp;", "&")).href;
	return { jar, attemptId, started, outcome: started.outcome, callbackUrl: String(callbackUrl) };
}
type Pending = Awaited<ReturnType<typeof toProvider>>;

export async function returned(web: Web, pending: Pending, subject = "subject-new") {
	Object.assign(web.oidc.claims, { sub: subject, email: "person@example.test" });
	const request = new Request(pending.callbackUrl, { headers: { cookie: pending.jar.header() } });
	const { response, outcome } = await web.pages.callback(request);
	const headers = Object.fromEntries(response.headers);
	const body = await response.text();
	return { status: response.status, headers, csrf: hiddenField(body, "csrf"), body, outcome };
}

/** The one page that every refused redirect back answers, whoever signed in and whatever changed. */
export async function expectGeneric({
	status,
	headers,
	body,
}: Awaited<ReturnType<typeof returned>>) {
	const page = await renderAuthBrowserNotice("auth_unavailable");
	expect({ status, headers, body }).toEqual({
		status: 403,
		headers: Object.fromEntries(new Headers(page.headers)),
		body: page.body,
	});
}

export function confirming(web: Web, pending: Pending, csrf: string) {
	const fields = { attempt_id: pending.attemptId, csrf };
	return web.pages.confirm(form("/auth/link/confirm", pending.jar, fields), "client");
}
const confirm = async (web: Web, pending: Pending, csrf: string) =>
	(await confirming(web, pending, csrf)).outcome;

/** A device start and the browser requests up to the confirmation page. */
export async function verified(s: Session, web: Web) {
	const { client, started } = await begun(s);
	const pending = await toProvider(web, started.attemptId, client);
	expect(pending.outcome).toBe("link_started");
	const consent = await returned(web, pending);
	expect(consent.status).toBe(200);
	return { client, started, pending, consent, csrf: consent.csrf };
}

const browsing = (run: Run, use: (s: Session, web: Web) => Promise<void>) =>
	session(run, async (s) => use(s, await webFor(s)));

const CEREMONY = new Set([
	"coordinator_auth_link_profiles",
	"coordinator_auth_account_connection_orders",
]);

function registerFlow(run: Run) {
	it("stays off unless both its switch and browser sign-in are on", () =>
		session(run, async ({ context }) => {
			await withPrivateStorage(context, async (_backend, invitations) => {
				const untouchable = {} as Session["backend"];
				const pages = { csrfKey: {} as never, limiter: createInMemoryRequestRateLimiter() };
				for (const options of [
					{ ...pages, config: AUTH_CONFIG },
					{ ...pages, enabled: true, config: { ...AUTH_CONFIG, enabled: false } },
				])
					expect(
						await createFirstTimeInvitationPages(untouchable, invitations, options),
					).toBeNull();
				const off = { config: STORE_CONFIG };
				const disabled = { enabled: true, config: { ...STORE_CONFIG, enabled: false } };
				expect(firstTimeInvitationBrowser(untouchable, invitations, off)).toBeNull();
				expect(firstTimeInvitationBrowser(untouchable, invitations, disabled)).toBeNull();
			});
		}));

	it("confirms a real device-claim attempt and gives nothing", () =>
		browsing(run, async (s, web) => {
			// The attempt's staged account details and the shared sign-in order counter aren't access.
			const access = async () =>
				(await authority(s.context)).filter(([table]) => !CEREMONY.has(table));
			const before = await access();
			const { started, pending, csrf } = await verified(s, web);
			expect(await confirm(web, pending, csrf)).toBe("link_confirmed");
			expect(
				await s.context.sql(`SELECT * FROM ${ATTEMPTS}
			 WHERE attempt_id = '${started.attemptId}'`),
			).toMatchObject([{ state: "confirmed", account_subject: "subject-new", link_id: null }]);
			expect(await access()).toEqual(before);
			expect(
				await s.context.sql(`SELECT attempt_id, link_id FROM coordinator_auth_link_profiles
			 WHERE attempt_id = '${started.attemptId}'`),
			).toEqual([{ attempt_id: started.attemptId, link_id: null }]);
		}));

	it("can't finish an attempt that a new start replaced", () =>
		browsing(run, async (s, web) => {
			const old = await verified(s, web);
			await begun(s);
			expect(await confirm(web, old.pending, old.csrf)).toBe("link_rejected");
			const again = await toProvider(web, old.started.attemptId, old.client);
			expect(again.outcome).toBe("attempt_unavailable");
		}));

	it("continues for no other account, and says nothing about why", () =>
		browsing(run, async (s, web) => {
			const { client, started } = await begun(s);
			const pending = await toProvider(web, started.attemptId, client);
			const answer = await returned(web, pending, "subject-other");
			await expectGeneric(answer);
			expect(await attempts(s.context)).toMatchObject([
				{ state: "browser_claimed", account_subject: null },
			]);
		}));
}

export const block = (context: Context) =>
	context.sql(`INSERT INTO coordinator_device_revocations (subject_kind, subject_value,
	 revocation_id, evidence_group_id, evidence_device_id, evidence_public_key,
	 evidence_fingerprint, created_at) VALUES ('device_id', '${context.claimant.id}', 'r',
	 'adopted', '${context.claimant.id}', 'k', 'f', '2026-01-01T00:00:00.000Z')`);

/**
 * A removal cancels a claimed invitation once the claiming account is the removed person's, so
 * connect it to a Team member and record the removal the way an admin does.
 */
export async function removePerson(context: Context) {
	await context.sql(`INSERT INTO coordinator_auth_account_links (coordinator_id, link_id, issuer,
	 subject, identity_id, attempt_id, auth_config_revision, created_at_ms, authority_kind,
	 device_claim_id) VALUES ('coordinator', 'other', '${GOOGLE}', 'subject-new',
	 'identity-other', 'other', '${"a".repeat(64)}', 1, 'device_claim', 'other')`);
	const store = context.setup.storeFactory();
	try {
		const member = { groupId: "adopted", teamId: "team-adopted", identityId: "identity-other" };
		const recorded = await store.recordTeamMemberRemoval(member);
		expect(recorded.invitations).toMatchObject({ checked: true, cancelled: 1 });
	} finally {
		await store.close();
	}
	expect(await context.sql("SELECT state FROM coordinator_person_invitations")).toContainEqual({
		state: "cancelled",
	});
}

/** Each browser write, the request that makes it, and what that request is told instead. */
const WRITES: [string, string, string, (s: Session, web: Web) => Promise<() => Promise<string>>][] =
	[
		[
			"the transaction's start",
			"INSERT INTO coordinator_auth_browser_transactions",
			"attempt_unavailable",
			async (s, web) => {
				const { client, started } = await begun(s);
				return async () => (await toProvider(web, started.attemptId, client)).outcome;
			},
		],
		...(
			[
				["the callback's consume", "SET state = 'consumed'", "transaction_unavailable"],
				["the account's record", "SET state = 'oidc_verified'", "link_dispatched"],
			] as const
		).map(([name, sql, told]): (typeof WRITES)[number] => [
			name,
			sql,
			told,
			async (s, web) => {
				const { client, started } = await begun(s);
				const pending = await toProvider(web, started.attemptId, client);
				return async () => (await returned(web, pending)).outcome;
			},
		]),
		[
			"the confirmation",
			"SET state = 'confirmed'",
			"link_rejected",
			async (s, web) => {
				const { pending, csrf } = await verified(s, web);
				return () => confirm(web, pending, csrf);
			},
		],
		[
			"the browser's cancel",
			"SET state = 'failed'",
			"link_rejected",
			async (s, web) => {
				const { pending, csrf } = await verified(s, web);
				const fields = { attempt_id: pending.attemptId, csrf };
				const request = form("/auth/link/cancel", pending.jar, fields);
				return async () => (await web.pages.cancel(request, "client")).outcome;
			},
		],
	];

/** An admin approves again, as shown now, over the session's hooked backend. */
export async function approveAgain({ context, backend, storage: [invitations, options] }: Session) {
	const reviews = firstTimeInvitationReviewOperations(backend, invitations, {
		...options,
		enabled: true,
	});
	const shown = await reviews.preview(context.request);
	if (shown.kind !== "planned") throw new Error(`refused: ${shown.reason}`);
	const { digest, replaces, needsApprovalAgain } = shown;
	const saved = await reviews.stage({
		...context.request,
		digest,
		replaces,
		adminDevicesUpgraded: true,
	});
	if (saved.kind !== "staged") throw new Error(`refused: ${saved.reason}`);
	return { ...saved, replaces, needsApprovalAgain };
}

const review = async (context: Context) =>
	(
		await context.sql(`SELECT approval_id, review_digest, identity_id, attempt_id FROM ${REVIEWS}`)
	)[0];

/** Nothing of an ended attempt is left to finish: no open state, account, secret or profile. */
async function expectEnded(context: Context, attemptId: string) {
	const where = `WHERE attempt_id = '${attemptId}'`;
	expect(
		await context.sql(`SELECT state, account_subject, link_id FROM ${ATTEMPTS} ${where}`),
	).toEqual([{ state: "failed", account_subject: null, link_id: null }]);
	expect(
		await context.sql(`SELECT 1 FROM coordinator_auth_browser_transactions ${where}
		 AND (state = 'pending' OR nonce IS NOT NULL OR pkce_verifier IS NOT NULL)`),
	).toEqual([]);
	expect(await context.sql(`SELECT 1 FROM coordinator_auth_link_profiles ${where}`)).toEqual([]);
}

function registerRaces(run: Run) {
	const changes: [string, (s: Session) => Promise<unknown>][] = [
		["cancelled", (s) => cancel(s.context)],
		["approved again", approveAgain],
	];
	const cases = changes.flatMap(([how, change]) =>
		WRITES.map(([name, sql, told, prepareStep]) => ({ how, change, name, sql, told, prepareStep })),
	);
	it.each(cases)(
		"writes nothing when the invitation is $how just before $name",
		({ change, sql, told, prepareStep }) =>
			browsing(run, async (s, web) => {
				const send = await prepareStep(s, web);
				let before: unknown;
				s.hooks.before = [
					sql,
					async () => {
						await change(s);
						before = await progress(s.context);
					},
				];
				expect(await send()).toBe(told);
				expect(s.hooks.before).toBeUndefined();
				expect(await progress(s.context)).toEqual(before);
			}),
	);
}

/** The state that each browser write leaves, when nothing stops it. */
const REACHED: Record<string, string> = {
	"the transaction's start": "browser_claimed",
	"the callback's consume": "oidc_verified",
	"the account's record": "oidc_verified",
	"the confirmation": "confirmed",
	"the browser's cancel": "failed",
};

function registerApprovedAgain(run: Run) {
	it.each(WRITES)(
		"ends the attempt when the approval is replaced just after %s",
		(name, _sql, _told, prepareStep) =>
			browsing(run, async (s, web) => {
				const send = await prepareStep(s, web);
				const old = await review(s.context);
				let reached: unknown;
				s.hooks.before = [
					`DELETE FROM main.${REVIEWS}`,
					async () => {
						await send();
						reached = await attempts(s.context);
					},
				];
				const next = await approveAgain(s);
				expect(reached).toMatchObject([{ state: REACHED[name] }]);
				await expectEnded(s.context, String(old?.attempt_id));
				expect(next.replaces).toBe(old?.approval_id);
				// The same plan for the same person: only the approval itself tells the two apart.
				expect(await review(s.context)).toEqual({
					...old,
					approval_id: next.approvalId,
					attempt_id: null,
				});
			}),
	);

	it("never finishes an earlier sign-in on the new approval", () =>
		browsing(run, async (s, web) => {
			const old = await verified(s, web);
			expect((await approveAgain(s)).needsApprovalAgain).toBe(false);
			const { attemptId } = old.started;
			const refusesOld = async () => {
				expect(await confirm(web, old.pending, old.csrf)).toBe("link_rejected");
				await expectGeneric(await returned(web, old.pending));
				const again = await toProvider(web, attemptId, old.client);
				expect(again.outcome).toBe("attempt_unavailable");
				const reused = await s.signIn.start(signedStart(s.context, old.client));
				expect(reused).toEqual({ kind: "conflict" });
				await expectEnded(s.context, attemptId);
			};
			await refusesOld();
			expect(await selectedId(s.context)).toBeNull();

			const next = await verified(s, web);
			await refusesOld();
			expect(await confirm(web, next.pending, next.csrf)).toBe("link_confirmed");
			expect(await selectedId(s.context)).toBe(next.started.attemptId);
		}));

	it("lets a stale sign-in start again once an admin approves the changed plan", () =>
		browsing(run, async (s, web) => {
			const old = await verified(s, web);
			await shrink(s.context);
			expect(await confirm(web, old.pending, old.csrf)).toBe("approval_needed");
			expect((await approveAgain(s)).needsApprovalAgain).toBe(true);
			expect(await confirm(web, old.pending, old.csrf)).toBe("link_rejected");
			const next = await verified(s, web);
			expect(await confirm(web, next.pending, next.csrf)).toBe("link_confirmed");
		}));
}

function registerApprovedAgainLimits(run: Run) {
	it("replaces an approval whose attempt ran out of time", () =>
		timed(run, async (s) => {
			const { started } = await begun(s);
			vi.setSystemTime(Date.now() + 11 * 60_000);
			await approveAgain(s);
			expect(await attempts(s.context)).toMatchObject([
				{ attempt_id: started.attemptId, state: "expired" },
			]);
			expect(await selectedId(s.context)).toBeNull();
		}));

	it("still counts every earlier start toward the limits", () =>
		session(run, async (s) => {
			for (let count = 0; count < 6; count += 1) {
				await begun(s);
				await approveAgain(s);
			}
			expect(await startKind(s)).toBe("try_again_later");
			expect(await attempts(s.context)).toHaveLength(6);
		}));

	it("keeps the approval and the attempt when the replacement can't be saved", () =>
		browsing(run, async (s, web) => {
			await verified(s, web);
			const before = { ...(await progress(s.context)), review: await review(s.context) };
			const batch = s.backend.batch.bind(s.backend);
			const forced = { sql: "SELECT json_extract('{}', 'forced')", values: [] };
			const failing: Session["backend"] = {
				...s.backend,
				batch: (statements) => batch([...statements, forced]),
			};
			await expect(approveAgain({ ...s, backend: failing })).rejects.toThrow();
			expect({ ...(await progress(s.context)), review: await review(s.context) }).toEqual(before);
		}));
}

function registerRefusals(run: Run) {
	it.each<[string, (context: Context) => Promise<unknown>]>([
		["the plan shrinks", shrink],
		["the invitation is cancelled", cancel],
		["a removal cancels the invitation", removePerson],
		[
			"the invitation expires",
			async () => {
				vi.setSystemTime(Date.now() + 8 * 24 * 3_600_000);
			},
		],
	])("confirms nothing after %s", (name, change) =>
		timed(run, async (s) => {
			const web = await webFor(s);
			const { pending, csrf } = await verified(s, web);
			await change(s.context);
			const stale = name === "the plan shrinks";
			expect(await confirm(web, pending, csrf)).toBe(stale ? "approval_needed" : "link_rejected");
			expect(await attempts(s.context)).toMatchObject([{ state: "oidc_verified" }]);
		}),
	);

	it("writes nothing when the review stops matching just before a confirmation", () =>
		browsing(run, async (s, web) => {
			const { pending, csrf } = await verified(s, web);
			s.hooks.before = ["state = 'confirmed'", () => block(s.context)];
			expect(await confirm(web, pending, csrf)).toBe("approval_needed");
			expect(s.hooks.before).toBeUndefined();
			expect(await attempts(s.context)).toMatchObject([{ state: "oidc_verified" }]);
		}));

	it("stops an attempt whose sign-in settings changed", () =>
		browsing(run, async (s, { store }) => {
			const { started } = await begun(s);
			const config = { ...STORE_CONFIG, revision: "b".repeat(64) };
			const requester = { kind: "browser" as const, browserTransactionHash: "c".repeat(64) };
			const input = { attemptId: started.attemptId, requester, reason: "cancelled" as const };
			expect(await store.failAuthLinkAttempt(input, config)).toMatchObject({ kind: "rejected" });
			expect(await attempts(s.context)).toMatchObject([{ state: "pending" }]);
		}));
}

const PRIVATE_DETAIL =
	/subject-|person@|device-(claimant|admin)|identity-|invite-link|attempt_id|csrf/u;

/** The exact copy in a main landmark with one heading, and nothing about the claim. */
async function expectNotice(
	response: Response,
	[status, title, body]: readonly [number, string, string],
	capture: CapturePage | undefined,
) {
	const html = await response.text();
	expect(response.status).toBe(status);
	expect(response.headers.get("Cache-Control")).toBe("no-store");
	expect(html).toContain(
		`<main><p class="brand">codemem</p><h1>${title}</h1><p>${body}</p></main>`,
	);
	expect(html.replace(/<style>.*<\/style>/su, "")).not.toMatch(PRIVATE_DETAIL);
	await capture?.(title.toLowerCase().replaceAll(" ", "-"), html);
}

const APPROVAL = [409, "Approval needed again", "Ask an admin to approve this invitation again."];
const LIMITED = [
	429,
	"Too many sign-in attempts",
	"Return to codemem and try signing in again later.",
];
type Expected = readonly [number, string, string];

/** After the plan shrank, everything that one sign-in's browser requests could still write. */
const progress = async (context: Context) => ({
	attempts: await context.sql(`SELECT * FROM ${ATTEMPTS}`),
	transactions: await context.sql("SELECT * FROM coordinator_auth_browser_transactions"),
});

/** The transaction cookie's hash and attempt that a browser's own form proves. */
async function heldProof(context: Context, attemptId: string) {
	const [row] = await context.sql(`SELECT binder_hash
	 FROM coordinator_auth_browser_transactions WHERE attempt_id = '${attemptId}'`);
	return { attemptId, binderHash: String(row?.binder_hash) };
}

function registerStaleVerified(run: Run, capture?: CapturePage) {
	it.each(["confirm", "cancel"] as const)(
		"asks the verified claimant for another approval at the %s form",
		(step) =>
			browsing(run, async (s, web) => {
				const { pending, csrf } = await verified(s, web);
				await shrink(s.context);
				const before = await progress(s.context);
				const fields = { attempt_id: pending.attemptId, csrf };
				const request = form(`/auth/link/${step}`, pending.jar, fields);
				const { response } = await web.pages[step](request, "client");
				await expectNotice(response, APPROVAL as unknown as Expected, capture);
				expect(await progress(s.context)).toEqual(before);
			}),
	);

	it.each(["cancelled", "out of time"])("stays generic for an attempt that is %s", (how) =>
		timed(run, async (s) => {
			const web = await webFor(s);
			const { pending, csrf } = await verified(s, web);
			if (how === "out of time") vi.setSystemTime(Date.now() + 11 * 60_000);
			else {
				const fields = { attempt_id: pending.attemptId, csrf };
				const request = form("/auth/link/cancel", pending.jar, fields);
				expect((await web.pages.cancel(request, "client")).outcome).toBe("link_cancelled");
			}
			await shrink(s.context);
			expect(await confirm(web, pending, csrf)).toBe("link_rejected");
		}),
	);
}

/** Only an account that this sign-in verified as the claimant's learns that a review is stale. */
function registerStaleUnverified(run: Run) {
	it("stays generic at the start form, where no account is verified yet", () =>
		browsing(run, async (s, web) => {
			const { client, started } = await begun(s);
			await shrink(s.context);
			const answer = await toProvider(web, started.attemptId, client);
			expect(answer.outcome).toBe("attempt_unavailable");
		}));

	// The review is checked before the provider's answer, so even the right account isn't known yet.
	it.each(["subject-other", "subject-new"])(
		"stays generic and writes nothing when %s returns to a stale review",
		(subject) =>
			browsing(run, async (s, web) => {
				const { client, started } = await begun(s);
				const pending = await toProvider(web, started.attemptId, client);
				await shrink(s.context);
				const before = await progress(s.context);
				await expectGeneric(await returned(web, pending, subject));
				expect(await progress(s.context)).toEqual(before);
			}),
	);

	it("stays generic when the review goes stale while another account is verified", () =>
		browsing(run, async (s, web) => {
			const { client, started } = await begun(s);
			const pending = await toProvider(web, started.attemptId, client);
			await expectGeneric(await returned(web, pending, "subject-other"));
			await shrink(s.context);
			const proof = await heldProof(s.context, started.attemptId);
			expect(await web.store.needsApprovalAgain(proof, STORE_CONFIG)).toBe(false);
		}));

	it("answers only the browser and account that an unfinished sign-in verified", () =>
		browsing(run, async (s, web) => {
			const { started } = await verified(s, web);
			await shrink(s.context);
			const proof = await heldProof(s.context, started.attemptId);
			const ask = (held = proof) => web.store.needsApprovalAgain(held, STORE_CONFIG);
			expect(await ask()).toBe(true);
			expect(await ask({ ...proof, binderHash: "c".repeat(64) })).toBe(false);
			const set = (assignment: string) =>
				s.context.sql(`UPDATE ${ATTEMPTS} SET ${assignment}
				 WHERE attempt_id = '${started.attemptId}'`);
			await set("account_subject = 'subject-other'");
			expect(await ask()).toBe(false);
			// Ended, with its account not cleared yet.
			await set(`account_subject = 'subject-new', state = 'failed',
			 failure_reason = 'browser_cancelled', failed_at_ms = oidc_verified_at_ms`);
			expect(await ask()).toBe(false);
		}));
}

function registerLimits(run: Run, capture?: CapturePage) {
	it("answers the signed start's own stale and limit results with a page", () =>
		session(run, async (s) => {
			const web = await webFor(s);
			const send = async () => web.pages.start(signedStart(s.context, await proofs()));
			expect((await send()).response).toBeNull();
			for (let count = 1; count < 10; count += 1) await send();
			const limited = await send();
			expect(limited.result).toEqual({ kind: "try_again_later" });
			await expectNotice(limited.response as Response, LIMITED as unknown as Expected, capture);
			await shrink(s.context);
			const stale = await send();
			expect(stale.result).toEqual({ kind: "stale" });
			await expectNotice(stale.response as Response, APPROVAL as unknown as Expected, capture);
		}));

	it("shows the limit page when the browser's start is rate limited", () =>
		session(run, async (s) => {
			const web = await webFor(s, false);
			const { client, started } = await begun(s);
			const answer = await toProvider(web, started.attemptId, client);
			expect(answer.outcome).toBe("too_many_attempts");
			expect(answer.started.response.headers.get("Retry-After")).toBe("30");
			await expectNotice(answer.started.response, LIMITED as unknown as Expected, capture);
		}));
}

const transactionStates = (context: Context) =>
	context.sql(`SELECT purpose, state FROM coordinator_auth_browser_transactions
	 ORDER BY purpose, state`);

/** An ordinary sign-in's pending transaction, which this store may not touch. */
async function ordinarySignin(context: Context) {
	const store = context.setup.storeFactory() as unknown as {
		startAuthBrowserTransaction(...args: unknown[]): Promise<unknown>;
		close(): Promise<void>;
	};
	const hash = (digit: string) => digit.repeat(64);
	const signin = {
		purpose: "signin",
		stateHash: hash("1"),
		binderHash: hash("2"),
		nonce: hash("3"),
		pkceVerifier: hash("4"),
	};
	const started = await store.startAuthBrowserTransaction(signin, STORE_CONFIG);
	expect(started).toMatchObject({ kind: "started" });
	await store.close();
}

function registerRetirement(run: Run) {
	it("retires only a named invitation attempt's transactions", () =>
		browsing(run, async (s, web) => {
			const { client, started } = await begun(s);
			await toProvider(web, started.attemptId, client);
			await ordinarySignin(s.context);
			const moved = { ...STORE_CONFIG, revision: "b".repeat(64) };
			const before = await transactionStates(s.context);
			for (const options of [undefined, {}, { limit: 32 }, { attemptId: "ordinary" }])
				expect(await web.store.retireAuthBrowserTransactions(moved, options)).toEqual({
					kind: "rejected",
					error: "invalid_input",
				});
			expect(await transactionStates(s.context)).toEqual(before);
			const named = { attemptId: started.attemptId };
			const retired = await web.store.retireAuthBrowserTransactions(moved, named);
			expect(retired).toMatchObject({ kind: "retired", processedCount: 1 });
			expect(await transactionStates(s.context)).toEqual([
				// The ordinary account's own earlier sign-in, from the harness's setup.
				{ purpose: "link", state: "consumed" },
				{ purpose: "link", state: "expired" },
				{ purpose: "signin", state: "pending" },
			]);
		}));

	it("leaves a lapsed confirmed attempt to the ordinary maintenance", () =>
		timed(run, async (s) => {
			const web = await webFor(s);
			const { pending, csrf } = await verified(s, web);
			expect(await confirm(web, pending, csrf)).toBe("link_confirmed");
			vi.setSystemTime(Date.now() + 11 * 60_000);
			const store = s.context.setup.storeFactory() as unknown as {
				maintainAuthLinkAttempts(...args: unknown[]): Promise<unknown>;
				close(): Promise<void>;
			};
			expect(await store.maintainAuthLinkAttempts(STORE_CONFIG)).toMatchObject({
				processedCount: 1,
			});
			await store.close();
			expect(await attempts(s.context)).toMatchObject([
				{ state: "expired", account_subject: null },
			]);
		}));
}

function registerNamespace(run: Run) {
	it("keeps a confirmed attempt from every ordinary operation", () =>
		enrolled(run, async (s) => {
			const web = await webFor(s);
			const { client, started, pending, csrf } = await verified(s, web);
			expect(await confirm(web, pending, csrf)).toBe("link_confirmed");
			await expectOrdinaryRefusal(s.context, started.attemptId, client);
		}));

	it("keeps the invitation's browser transaction from the ordinary callback", () =>
		enrolled(run, async (s) => {
			const web = await webFor(s);
			const { client, started } = await begun(s);
			await toProvider(web, started.attemptId, client);
			const [row] = await s.context.sql(`SELECT state_hash, binder_hash
			 FROM coordinator_auth_browser_transactions WHERE attempt_id = '${started.attemptId}'`);
			const input = { stateHash: String(row?.state_hash), binderHash: String(row?.binder_hash) };
			const ordinary = s.context.setup.storeFactory() as unknown as {
				consumeAuthBrowserTransaction(...args: unknown[]): Promise<unknown>;
				readAuthBrowserTransactionPurpose(...args: unknown[]): Promise<unknown>;
				close(): Promise<void>;
			};
			try {
				expect(await ordinary.readAuthBrowserTransactionPurpose(input, STORE_CONFIG)).toBeNull();
				expect(await ordinary.consumeAuthBrowserTransaction(input, STORE_CONFIG)).toMatchObject({
					kind: "rejected",
				});
				// Its own callback can still use it.
				const own = await web.store.consumeAuthBrowserTransaction(input, STORE_CONFIG);
				expect(own).toMatchObject({ kind: "consumed", purpose: "link" });
			} finally {
				await ordinary.close();
			}
		}));

	it.each(["invite-link:short", `invite-link:${"D".repeat(64)}`, "attempt-ordinary"])(
		"refuses %s as an invitation attempt",
		(attemptId) =>
			browsing(run, async (_s, { store }) => {
				const hash = "c".repeat(64);
				const input = { attemptId, browserTransactionHash: hash, completionSecretHash: hash };
				expect(await store.confirmAuthLinkAttempt(input, STORE_CONFIG)).toMatchObject({
					kind: "rejected",
				});
				const binder = { attemptId, binderHash: hash };
				expect(await store.resolveAuthLinkBrowserTransaction(binder, STORE_CONFIG)).toBeNull();
			}),
	);
}

export function registerFirstTimeInvitationBrowserTests(
	run: Run,
	{ capturePage }: { capturePage?: CapturePage } = {},
) {
	registerStaleVerified(run, capturePage);
	registerStaleUnverified(run);
	registerLimits(run, capturePage);
	registerFlow(run);
	registerRefusals(run);
	registerRaces(run);
	registerApprovedAgain(run);
	registerApprovedAgainLimits(run);
	registerRetirement(run);
	registerNamespace(run);
}
