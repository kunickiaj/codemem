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
	readPendingPersonSignIn,
	readStartedPersonSignIn,
} from "./coordinator-person-invitation-claim.js";
import {
	confirmableSignIn,
	confirmedStateHash,
	type PersonInvitationDevice,
} from "./coordinator-person-invitation-device.js";
import type { PersonSignInConfig } from "./coordinator-person-invitation-sign-in.js";
import { invitationKind } from "./coordinator-space-invitation-gate.js";
import type { CoordinatorStore } from "./coordinator-store-contract.js";
import type { InMemoryRequestRateLimiter } from "./request-rate-limit.js";

export const PERSON_INVITATION_BROWSER_PATH = "/auth/person-invitations/start";

interface BrowserContext {
	/** False while the coordinator serves no Team invitations. Then these pages only say so. */
	enabled: boolean;
	/** Only `true` lets a Space invitation's sign-in go on. */
	spaces: boolean;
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
		"An admin needs to approve you. Until then, this device doesn't get the memories this invitation shares.",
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
	turned_off: [
		403,
		"Email invitations are turned off",
		"You can't accept this invitation right now. Ask the admin who invited you what to do next.",
	],
	unknown: [
		503,
		"Invitation result unknown",
		"Open the invitation again on this device to check the result.",
	],
} as const satisfies Record<
	PersonClaimOutcome | "turned_off" | "unknown",
	readonly [status: number, title: string, text: string]
>;

async function notice(kind: keyof typeof NOTICES, status?: number) {
	const [usual, title, text] = NOTICES[kind];
	return page(await buildPage(title, `<h1>${title}</h1><p>${text}</p>`), status ?? usual);
}

/** False for a Space invitation's sign-in while those are off. */
const served = async (ctx: BrowserContext, signInId: string) =>
	ctx.spaces || (await invitationKind(operations(ctx), "signIn", signInId)) !== "space";

/** The sign-in this start code can still use, with what its recipient has to confirm. */
async function startedSignIn(ctx: BrowserContext, signInId: string, startCode: Uint8Array) {
	const startCodeHash = await hashCoordinatorAuthProofBytes32(startCode);
	const signIn = await readStartedPersonSignIn(operations(ctx), config(ctx), {
		signInId,
		startCodeHash,
	});
	const shown = signIn && (await confirmableSignIn(signIn));
	return shown ? { ...shown, startCodeHash } : null;
}

async function confirmationPage(device: PersonInvitationDevice, fields: Record<string, string>) {
	const deviceName = `<bdi>${escapeHtml(device.deviceName)}</bdi>`;
	const hidden = Object.entries(fields)
		.map(([name, value]) => `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`)
		.join("");
	return page(
		await buildPage(
			"Accept your invitation",
			`<h1>Accept your invitation</h1><dl><dt>Device name</dt><dd>${deviceName}</dd><dt>Device key</dt><dd><code>${escapeHtml(device.shortKey)}</code></dd></dl><p>Only continue if you started this in codemem on ${deviceName} and the key matches.</p><p>If not, close this page.</p><p>Next, choose the Google account your invitation was sent to.</p><div class="actions"><form method="post" action="${PERSON_INVITATION_BROWSER_PATH}">${hidden}<button type="submit">Confirm device and continue</button></form></div>`,
			undefined,
			{ referrerPolicy: "same-origin" },
		),
	);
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
	if (!ctx.enabled) return notice("turned_off");
	const url = new URL(request.url);
	const attemptId = url.searchParams.get("attempt_id");
	const startCode = url.searchParams.get("start_code");
	const code = startCode ? decodeCoordinatorAuthProof32(startCode) : null;
	if (
		url.origin !== ctx.scope.publicOrigin ||
		[...url.searchParams].length !== 2 ||
		!isAuthControllerId(attemptId) ||
		!startCode ||
		!code
	)
		return notice("unavailable", 400);
	const existing = await readBrowserCookie(request.headers.get("cookie"), "invitation_start");
	if (existing.kind === "invalid") return notice("unavailable", 400);
	const shown = await startedSignIn(ctx, attemptId, code);
	if (!shown) return notice("unavailable");
	// Only after the start code holds, so that a sign-in's ID alone tells nothing.
	if (!(await served(ctx, attemptId))) return notice("turned_off");
	const issued = existing.kind === "absent" ? await issueBrowserCookie("invitation_start") : null;
	const secret = existing.kind === "present" ? existing.secret : issued?.secret;
	if (!secret) return notice("unknown");
	const csrf = await issueBrowserCsrfToken(ctx.csrfKey, secret, "invitation_start", ctx.scope);
	const response = await confirmationPage(shown.device, {
		attempt_id: attemptId,
		start_code: startCode,
		confirmation: shown.confirmation,
		csrf,
	});
	if (issued) response.headers.append("Set-Cookie", issued.setCookie);
	return response;
}

async function start(ctx: BrowserContext, request: Request, clientKey: string) {
	const rawCookie = request.headers.get("cookie");
	const action = "invitation_start";
	const checked = await guardBrowserForm({ ...ctx, request, clientKey, action });
	if (!checked.ok || checked.action !== action) return notice("unavailable");
	if (!ctx.enabled) return notice("turned_off");
	const cookie = await readBrowserCookie(rawCookie, action);
	const code = decodeCoordinatorAuthProof32(checked.startCode);
	if (cookie.kind !== "present" || cookie.cookieHash !== checked.cookieHash || !code)
		return notice("unavailable");
	const shown = await startedSignIn(ctx, checked.attemptId, code);
	if (!shown || shown.confirmation !== checked.confirmation) return notice("unavailable");
	if (!(await served(ctx, checked.attemptId))) return notice("turned_off");
	const { authorizationUrl, material } = await ctx.client.createAuthorizationRequest();
	const url = new URL(authorizationUrl);
	url.searchParams.set("prompt", "select_account");
	const bound = await beginPersonSignInBrowser(operations(ctx), config(ctx), {
		signInId: checked.attemptId,
		startCodeHash: shown.startCodeHash,
		stateHash: await confirmedStateHash(shown.confirmation, material.state),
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

/** Spends the callback only if its state was bound to the device as it is stored now. */
async function consume(ctx: BrowserContext, state: string, binderHash: string) {
	const pending = await readPendingPersonSignIn(operations(ctx), config(ctx), binderHash);
	const shown = pending && (await confirmableSignIn(pending));
	if (!shown) return null;
	const consumed = await consumePersonSignIn(operations(ctx), config(ctx), {
		stateHash: await confirmedStateHash(shown.confirmation, state),
		binderHash,
	});
	const spent = consumed && (await confirmableSignIn(consumed));
	return spent?.confirmation === shown.confirmation ? consumed : null;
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

/** What the person reads once this sign-in's state is spent. */
async function finishCallback(
	ctx: BrowserContext,
	request: Request,
	state: string,
	signIn: Consumed,
) {
	if (!ctx.enabled || !(await served(ctx, signIn.sign_in_id))) return notice("turned_off");
	return claim(ctx, request, state, signIn);
}

/** Null unless this callback's state and cookie belong to a person invitation sign-in. */
async function callback(ctx: BrowserContext, request: Request): Promise<Response | null> {
	const state = callbackState(ctx, request);
	if (!state) return null;
	let consumed: Consumed | null;
	try {
		const cookie = await readBrowserCookie(request.headers.get("cookie"), "invitation_transaction");
		if (cookie.kind !== "present") return null;
		consumed = await consume(ctx, state, cookie.cookieHash);
	} catch {
		// Unreadable invitation storage: the other sign-in flows decide, and fail closed.
		return null;
	}
	if (!consumed) return null;
	// The state is spent either way, so this sign-in can't finish after invitations are on again.
	const response = await finishCallback(ctx, request, state, consumed).catch(() =>
		notice("unknown"),
	);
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
