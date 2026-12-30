/**
 * The device and browser requests of a person invitation sign-in. The device proves its key, the
 * browser verifies the invited email at the configured provider, and the result is a claim that
 * waits for an admin. No session, account link or access comes from any of it. It uses its own
 * cookies, so it runs beside an ordinary sign-in or link without touching theirs.
 */
import type { CoordinatorAuthBrowserConfig } from "./coordinator-auth-browser-transaction-contract.js";
import {
	buildPage,
	type CoordinatorAuthBrowserPage,
	escapeHtml,
	renderAuthSigninContinuePage,
} from "./coordinator-auth-browser-view.js";
import { isAuthControllerId } from "./coordinator-auth-controller.js";
import {
	decodeCoordinatorAuthProof32,
	hashCoordinatorAuthProofBytes32,
} from "./coordinator-auth-proof.js";
import {
	clearBrowserCookie,
	issueBrowserCookie,
	readBrowserCookie,
	reissueInvitationStartCookie,
} from "./coordinator-browser-credential.js";
import { type BrowserCsrfKey, issueBrowserCsrfToken } from "./coordinator-browser-csrf.js";
import { checkBrowserAuthRequestRate, guardBrowserForm } from "./coordinator-browser-form-guard.js";
import type { CoordinatorOidcClient } from "./coordinator-oidc.js";
import {
	beginPersonSignInBrowser,
	claimPersonInvitation,
	consumePersonSignIn,
	type PersonClaimOutcome,
} from "./coordinator-person-invitation-claim.js";
import type { PersonSignInConfig } from "./coordinator-person-invitation-sign-in.js";
import type { CoordinatorStore } from "./coordinator-store-contract.js";
import type { InMemoryRequestRateLimiter } from "./request-rate-limit.js";

export const PERSON_INVITATION_BROWSER_PATH = "/auth/person-invitations/start";

interface BrowserContext {
	store: Pick<CoordinatorStore, "personInvitations">;
	client: CoordinatorOidcClient;
	scope: { store: CoordinatorAuthBrowserConfig; publicOrigin: string };
	csrfKey: BrowserCsrfKey;
	limiter: InMemoryRequestRateLimiter;
	/** Whether the account connection schema, with its history of links, is installed. */
	connections(): Promise<boolean>;
}

const config = (ctx: BrowserContext): PersonSignInConfig => ctx.scope.store;

function operations(ctx: BrowserContext) {
	const found = ctx.store.personInvitations;
	if (!found) throw new Error("person_invitations_unavailable");
	return found;
}

function page(output: CoordinatorAuthBrowserPage, status = 200) {
	return new Response(output.body, { status, headers: output.headers });
}

const NOTICES = {
	waiting: [
		200,
		"Waiting for approval",
		"An admin needs to approve your invitation. You don’t have access yet.",
	],
	wrong_account: [
		403,
		"Use the account you were invited with",
		"Open the invitation again on this device and choose that account.",
	],
	unavailable: [
		403,
		"Could not accept this invitation",
		"Open the invitation again on this device. If it still fails, ask for a new invitation.",
	],
	unknown: [
		503,
		"Invitation result unknown",
		"Open the invitation again on this device to check the result.",
	],
} as const satisfies Record<
	PersonClaimOutcome | "unknown",
	readonly [status: number, title: string, text: string]
>;

async function notice(kind: keyof typeof NOTICES, status?: number) {
	const [usual, title, text] = NOTICES[kind];
	return page(await buildPage(title, `<h1>${title}</h1><p>${text}</p>`), status ?? usual);
}

/** The start page and its form both name the sign-in `attempt_id`, as the shared form guard does. */
async function startPage(ctx: BrowserContext, request: Request, clientKey: string) {
	const rate = checkBrowserAuthRequestRate(
		request,
		ctx.limiter,
		JSON.stringify(["person-invitation-start-page", clientKey]),
		30,
	);
	if (!rate.allowed) return notice("unavailable", 429);
	const url = new URL(request.url);
	const attemptId = url.searchParams.get("attempt_id");
	const startCode = url.searchParams.get("start_code");
	if (
		url.origin !== ctx.scope.publicOrigin ||
		[...url.searchParams].length !== 2 ||
		!isAuthControllerId(attemptId) ||
		!startCode ||
		!decodeCoordinatorAuthProof32(startCode)
	)
		return notice("unavailable", 400);
	const existing = await readBrowserCookie(request.headers.get("cookie"), "invitation_start");
	if (existing.kind === "invalid") return notice("unavailable", 400);
	const issued = existing.kind === "absent" ? await issueBrowserCookie("invitation_start") : null;
	const secret = existing.kind === "present" ? existing.secret : issued?.secret;
	if (!secret) return notice("unknown");
	const csrf = await issueBrowserCsrfToken(ctx.csrfKey, secret, "invitation_start", ctx.scope);
	const hidden = Object.entries({ attempt_id: attemptId, start_code: startCode, csrf })
		.map(([name, value]) => `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`)
		.join("");
	const response = page(
		await buildPage(
			"Accept your invitation",
			`<h1>Accept your invitation</h1><p>Choose the Google account your invitation was sent to.</p><div class="actions"><form method="post" action="${PERSON_INVITATION_BROWSER_PATH}">${hidden}<button type="submit">Continue with Google</button></form></div>`,
			undefined,
			{ autoSubmit: true, referrerPolicy: "same-origin" },
		),
	);
	if (issued) response.headers.append("Set-Cookie", issued.setCookie);
	return response;
}

async function stateHash(state: string) {
	const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(state));
	return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function start(ctx: BrowserContext, request: Request, clientKey: string) {
	const rawCookie = request.headers.get("cookie");
	const action = "invitation_start";
	const checked = await guardBrowserForm({ ...ctx, request, clientKey, action });
	if (!checked.ok || checked.action !== action) return notice("unavailable");
	const cookie = await readBrowserCookie(rawCookie, action);
	const code = decodeCoordinatorAuthProof32(checked.startCode);
	if (cookie.kind !== "present" || cookie.cookieHash !== checked.cookieHash || !code)
		return notice("unavailable");
	const { authorizationUrl, material } = await ctx.client.createAuthorizationRequest();
	const url = new URL(authorizationUrl);
	url.searchParams.set("prompt", "select_account");
	const bound = await beginPersonSignInBrowser(operations(ctx), config(ctx), {
		signInId: checked.attemptId,
		startCodeHash: await hashCoordinatorAuthProofBytes32(code),
		stateHash: await stateHash(material.state),
		binderHash: checked.cookieHash,
		nonce: material.nonce,
		pkceVerifier: material.pkceVerifier,
	});
	if (!bound) return notice("unavailable");
	const response = page(await renderAuthSigninContinuePage({ authorizationUrl: url.href }));
	response.headers.append("Set-Cookie", reissueInvitationStartCookie(cookie.secret));
	response.headers.append("Set-Cookie", clearBrowserCookie("invitation_start"));
	return response;
}

function callbackState(ctx: BrowserContext, request: Request): string | null {
	if (request.method !== "GET" || request.url.length > 8192 || request.url.includes("#"))
		return null;
	const url = new URL(request.url);
	if (`${url.origin}${url.pathname}` !== ctx.scope.store.redirectUri) return null;
	const states = url.searchParams.getAll("state");
	const state = states[0];
	return states.length === 1 && state && /^[A-Za-z0-9._~-]{43,128}$/u.test(state) ? state : null;
}

type Consumed = NonNullable<Awaited<ReturnType<typeof consumePersonSignIn>>>;

async function claim(ctx: BrowserContext, request: Request, state: string, signIn: Consumed) {
	const verified = await ctx.client.verifyCallback(
		{
			callbackUrl: request.url,
			material: { state, nonce: signIn.nonce, pkceVerifier: signIn.pkce_verifier },
		},
		{ fetchUserInfo: false },
	);
	if (!verified.ok || verified.account.issuer !== ctx.scope.store.issuer)
		return notice("unavailable");
	const { email, emailVerified, displayName } = verified.profile;
	if (!email || emailVerified !== true) return notice("wrong_account");
	const outcome = await claimPersonInvitation(operations(ctx), config(ctx), {
		signIn,
		account: {
			subject: verified.account.subject,
			email: email.trim().toLowerCase(),
			displayName: displayName ?? null,
		},
		connections: await ctx.connections(),
	});
	return notice(outcome);
}

/** Null unless this callback's state and cookie belong to a person invitation sign-in. */
async function callback(ctx: BrowserContext, request: Request): Promise<Response | null> {
	const state = callbackState(ctx, request);
	if (!state) return null;
	let consumed: Consumed | null;
	try {
		const cookie = await readBrowserCookie(request.headers.get("cookie"), "invitation_transaction");
		if (cookie.kind !== "present") return null;
		consumed = await consumePersonSignIn(operations(ctx), config(ctx), {
			stateHash: await stateHash(state),
			binderHash: cookie.cookieHash,
		});
	} catch {
		// Unreadable invitation storage: the other sign-in flows decide, and fail closed.
		return null;
	}
	if (!consumed) return null;
	const response = await claim(ctx, request, state, consumed).catch(() => notice("unknown"));
	response.headers.append("Set-Cookie", clearBrowserCookie("invitation_transaction"));
	return response;
}

export function createPersonInvitationBrowser(ctx: BrowserContext) {
	const guarded =
		(step: typeof startPage) =>
		async (request: Request, clientKey: string): Promise<Response> => {
			try {
				return await step(ctx, request, clientKey);
			} catch {
				return notice("unknown");
			}
		};
	return {
		startPage: guarded(startPage),
		start: guarded(start),
		callback: (request: Request) => callback(ctx, request),
	};
}
