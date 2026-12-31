/**
 * The private pages of a first-time Team invitation's second sign-in: the signed start and the
 * ordinary link start, callback and confirmation handlers over the invitation's own store. Off
 * unless a caller turns it on, and nothing routes here.
 *
 * A confirmed attempt waits. Nothing here finalizes it, signs anyone in or gives any access.
 */
import {
	buildPage,
	type CoordinatorAuthBrowserPage,
	renderAuthBrowserNotice,
} from "./coordinator-auth-browser-view.js";
import type { AuthLinkBackend } from "./coordinator-auth-link.js";
import {
	decodeCoordinatorAuthProof32,
	hashCoordinatorAuthProofBytes32,
} from "./coordinator-auth-proof.js";
import { createCoordinatorBrowserAuthCallback } from "./coordinator-browser-auth-callback.js";
import { captureCoordinatorBrowserAuthConfig } from "./coordinator-browser-auth-config.js";
import { readBrowserCookie } from "./coordinator-browser-credential.js";
import type { BrowserCsrfKey } from "./coordinator-browser-csrf.js";
import { createCoordinatorBrowserLinkHandlers } from "./coordinator-browser-link.js";
import { createCoordinatorBrowserLinkStart } from "./coordinator-browser-link-start.js";
import {
	type FirstTimeBrowserProof,
	type FirstTimeInvitationBrowser,
	firstTimeInvitationBrowser,
} from "./coordinator-first-time-invitation-browser.js";
import {
	type FirstTimeSignInResult,
	type FirstTimeSignInStart,
	firstTimeInvitationStart,
} from "./coordinator-first-time-invitation-start.js";
import type { CoordinatorOidcOptions } from "./coordinator-oidc.js";
import type { PersonInvitationOperations } from "./coordinator-person-invitation.js";
import type { StorageLayoutOptions } from "./coordinator-storage-layout.js";
import type { InMemoryRequestRateLimiter } from "./request-rate-limit.js";

/** The two answers that tell a claimant what to do next. Neither says anything about the claim. */
const NOTICES = {
	approval_needed: {
		status: 409,
		title: "Approval needed again",
		body: "Ask an admin to approve this invitation again.",
	},
	too_many_attempts: {
		status: 429,
		title: "Too many sign-in attempts",
		body: "Return to codemem and try signing in again later.",
	},
} as const;
type Notice = keyof typeof NOTICES;

function pageResponse(
	page: CoordinatorAuthBrowserPage,
	status: number,
	retryAfter?: string | null,
) {
	const headers = new Headers(page.headers);
	if (retryAfter) headers.set("Retry-After", retryAfter);
	return new Response(page.body, { status, headers });
}

async function noticeResponse(kind: Notice, retryAfter?: string | null) {
	const { status, title, body } = NOTICES[kind];
	const page = await buildPage(title, `<h1>${title}</h1><p>${body}</p>`);
	return pageResponse(page, status, retryAfter);
}

/** What the claimed device can show for its signed start. Null when the start has an attempt. */
async function startPage(result: FirstTimeSignInResult): Promise<Response | null> {
	if (result.kind === "started" || result.kind === "existing") return null;
	if (result.kind === "stale") return noticeResponse("approval_needed");
	if (result.kind === "try_again_later") return noticeResponse("too_many_attempts");
	return pageResponse(await renderAuthBrowserNotice("auth_unavailable"), 403);
}

const sha256 = async (value: string) =>
	Array.from(
		new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))),
		(byte) => byte.toString(16).padStart(2, "0"),
	).join("");

const binderOf = async (request: Request) => {
	const cookie = await readBrowserCookie(request.headers.get("cookie"), "transaction");
	return cookie.kind === "present" ? cookie.cookieHash : null;
};

async function startProof(copy: Request): Promise<FirstTimeBrowserProof | null> {
	const form = new URLSearchParams(await copy.text());
	const attemptId = form.get("attempt_id");
	const code = decodeCoordinatorAuthProof32(form.get("start_code") ?? "");
	if (!attemptId || !code) return null;
	return { attemptId, browserStartHash: await hashCoordinatorAuthProofBytes32(code) };
}

async function callbackProof(request: Request): Promise<FirstTimeBrowserProof | null> {
	const state = new URL(request.url).searchParams.get("state");
	const binderHash = await binderOf(request);
	return state && binderHash ? { binderHash, stateHash: await sha256(state) } : null;
}

async function formProof(copy: Request): Promise<FirstTimeBrowserProof | null> {
	const binderHash = await binderOf(copy);
	const attemptId = new URLSearchParams(await copy.text()).get("attempt_id");
	return attemptId && binderHash ? { binderHash, attemptId } : null;
}

export interface FirstTimeInvitationAnswer {
	readonly response: Response;
	/** The ordinary handler's outcome, or the notice that replaced its page. */
	readonly outcome: string;
}

interface Refusals {
	readonly store: FirstTimeInvitationBrowser;
	readonly config: Parameters<FirstTimeInvitationBrowser["needsApprovalAgain"]>[1];
}

/** Replaces the ordinary handler's page only for a limit, or for a proven stale approval. */
async function answered(
	{ store, config }: Refusals,
	ordinary: FirstTimeInvitationAnswer,
	proof: (() => Promise<FirstTimeBrowserProof | null>) | null,
): Promise<FirstTimeInvitationAnswer> {
	const { response, outcome } = ordinary;
	// The shared handler also uses start_limited for a clock check, not just quota.
	if (outcome === "rate_limited") {
		const retryAfter = response.headers.get("Retry-After");
		const limited = await noticeResponse("too_many_attempts", retryAfter);
		return { response: limited, outcome: "too_many_attempts" };
	}
	if (!proof) return ordinary;
	try {
		const held = await proof();
		if (!held || !(await store.needsApprovalAgain(held, config))) return ordinary;
		return { response: await noticeResponse("approval_needed"), outcome: "approval_needed" };
	} catch {
		// Without an answer about the review, the ordinary generic page stands.
		return ordinary;
	}
}

export interface FirstTimeInvitationPagesOptions extends StorageLayoutOptions {
	/** Only the exact value `true` turns the sign-in on. */
	readonly enabled?: boolean;
	/** The current browser sign-in configuration, as the ordinary handlers take it. */
	readonly config: unknown;
	readonly csrfKey: BrowserCsrfKey;
	readonly limiter: InMemoryRequestRateLimiter;
	readonly oidcOptions?: CoordinatorOidcOptions;
}

const neverSignsIn = async (): Promise<never> => {
	throw new Error("first_time_invitation_never_signs_in");
};

async function ordinaryHandlers(
	store: FirstTimeInvitationBrowser,
	storeConfig: Refusals["config"] & { redirectUri: string },
	{ config, csrfKey, limiter, oidcOptions }: FirstTimeInvitationPagesOptions,
) {
	const links = createCoordinatorBrowserLinkHandlers({
		config: storeConfig,
		csrfKey,
		store,
		limiter,
	});
	const starts = await createCoordinatorBrowserLinkStart({
		config,
		csrfKey,
		store,
		limiter,
		oidcOptions,
	});
	if (!links.ok || !starts.ok) return null;
	const callbacks = await createCoordinatorBrowserAuthCallback({
		config,
		store: {
			consumeAuthBrowserTransaction: store.consumeAuthBrowserTransaction,
			readAuthSession: neverSignsIn,
			signInWithConsumedBrowserTransaction: neverSignsIn,
			recordAuthAccountProfile: neverSignsIn,
		},
		completeLink: links.handlers.completeLink,
		oidcOptions,
	});
	if (!callbacks.ok) return null;
	return { links: links.handlers, starts: starts.handlers, callbacks: callbacks.handlers };
}

type Ordinary = NonNullable<Awaited<ReturnType<typeof ordinaryHandlers>>>;

function browserRoutes(refusals: Refusals, { links, starts, callbacks }: Ordinary) {
	const posted = async (
		request: Request,
		handle: (request: Request) => Promise<FirstTimeInvitationAnswer>,
		refused: string,
		proof: (copy: Request) => Promise<FirstTimeBrowserProof | null>,
	) => {
		const copy = request.clone();
		const ordinary = await handle(request);
		const check = ordinary.outcome === refused ? () => proof(copy) : null;
		return answered(refusals, ordinary, check);
	};
	return {
		linkStartPage: (request: Request) => starts.linkStartPage(request),
		linkStart: (request: Request, clientKey: string) =>
			posted(request, (r) => starts.linkStart(r, clientKey), "attempt_unavailable", startProof),
		confirm: (request: Request, clientKey: string) =>
			posted(request, (r) => links.confirm(r, clientKey), "link_rejected", formProof),
		cancel: (request: Request, clientKey: string) =>
			posted(request, (r) => links.cancel(r, clientKey), "link_rejected", formProof),
		callback: async (request: Request) => {
			const ordinary = await callbacks.callback(request);
			const refused = ordinary.response.status === 403;
			return answered(refusals, ordinary, refused ? () => callbackProof(request) : null);
		},
	};
}

/** Null unless turned on and browser sign-in is configured, so there is nothing to call. */
export async function createFirstTimeInvitationPages(
	backend: AuthLinkBackend,
	invitations: PersonInvitationOperations,
	options: FirstTimeInvitationPagesOptions,
) {
	if (options.enabled !== true) return null;
	const settings = captureCoordinatorBrowserAuthConfig(options.config);
	if (settings.kind !== "enabled") return null;
	const on = { ...options, enabled: true, config: settings.store };
	const signIn = firstTimeInvitationStart(backend, invitations, on);
	const store = firstTimeInvitationBrowser(backend, invitations, on);
	if (!signIn || !store) return null;
	const ordinary = await ordinaryHandlers(store, settings.store, options);
	if (!ordinary) return null;
	return {
		/** The signed start, with the page for an answer that has no attempt. */
		start: async (start: FirstTimeSignInStart) => {
			const result = await signIn.start(start);
			return { result, response: await startPage(result) };
		},
		...browserRoutes({ store, config: settings.store }, ordinary),
	};
}
