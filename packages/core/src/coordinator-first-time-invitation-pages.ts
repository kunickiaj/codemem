/**
 * The private pages of a first-time Team invitation's second sign-in: the signed start and the
 * ordinary link start, callback and confirmation handlers over the invitation's own store. Off
 * unless a caller turns it on.
 *
 * A confirmed attempt waits. Nothing here finalizes it, signs anyone in or gives any access.
 */
import {
	buildPage,
	type CoordinatorAuthBrowserPage,
	renderAuthBrowserNotice,
} from "./coordinator-auth-browser-view.js";
import type { AuthLinkBackend } from "./coordinator-auth-link.js";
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
	firstTimeInvitationLinkPages,
	firstTimeInvitationStartPage,
} from "./coordinator-first-time-invitation-join-pages.js";
import {
	type FirstTimeSignInResult,
	type FirstTimeSignInStart,
	firstTimeInvitationStart,
} from "./coordinator-first-time-invitation-start.js";
import type { CoordinatorOidcOptions } from "./coordinator-oidc.js";
import type { PersonInvitationOperations } from "./coordinator-person-invitation.js";
import type { InvitationKind } from "./coordinator-space-invitation-gate.js";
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

async function formProof(copy: Request): Promise<FirstTimeBrowserProof | null> {
	const cookie = await readBrowserCookie(copy.headers.get("cookie"), "transaction");
	const attemptId = new URLSearchParams(await copy.text()).get("attempt_id");
	if (cookie.kind !== "present" || !attemptId) return null;
	return { attemptId, binderHash: cookie.cookieHash };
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

/** The limit page in place of the ordinary one, which says only that linking is unavailable. */
async function limited(ordinary: FirstTimeInvitationAnswer): Promise<FirstTimeInvitationAnswer> {
	// The shared handler also uses start_limited for a clock check, not just quota.
	if (ordinary.outcome !== "rate_limited") return ordinary;
	const retryAfter = ordinary.response.headers.get("Retry-After");
	const response = await noticeResponse("too_many_attempts", retryAfter);
	return { response, outcome: "too_many_attempts" };
}

/** Tells the claimant whose account this sign-in verified that a refused form needs an approval. */
async function refusedForm(
	{ store, config }: Refusals,
	ordinary: FirstTimeInvitationAnswer,
	copy: Request,
): Promise<FirstTimeInvitationAnswer> {
	if (ordinary.outcome !== "link_rejected") return limited(ordinary);
	try {
		const held = await formProof(copy);
		if (!held || !(await store.needsApprovalAgain(held, config))) return ordinary;
		return { response: await noticeResponse("approval_needed"), outcome: "approval_needed" };
	} catch {
		// Without an answer about the review, the ordinary generic page stands.
		return ordinary;
	}
}

export interface FirstTimeInvitationPagesOptions extends StorageLayoutOptions {
	/**
	 * What the pages without a plan call the destination: before the sign-in and after a
	 * cancellation. Null when the attempt doesn't tell. The others take it from the plan.
	 */
	readonly destinationKind?: InvitationKind | null;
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
	options: FirstTimeInvitationPagesOptions,
) {
	const { config, csrfKey, limiter, oidcOptions, destinationKind = "team" } = options;
	const links = createCoordinatorBrowserLinkHandlers({
		config: storeConfig,
		csrfKey,
		store,
		limiter,
		pages: firstTimeInvitationLinkPages(store, storeConfig, destinationKind),
	});
	const starts = await createCoordinatorBrowserLinkStart({
		config,
		csrfKey,
		store,
		limiter,
		oidcOptions,
		renderStartPage: firstTimeInvitationStartPage(destinationKind),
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
	const form =
		(handle: typeof links.confirm) =>
		async (request: Request, clientKey: string): Promise<FirstTimeInvitationAnswer> => {
			const copy = request.clone();
			return refusedForm(refusals, await handle(request, clientKey), copy);
		};
	return {
		linkStartPage: (request: Request): Promise<FirstTimeInvitationAnswer> =>
			starts.linkStartPage(request),
		linkStart: async (request: Request, clientKey: string) =>
			limited(await starts.linkStart(request, clientKey)),
		confirm: form(links.confirm),
		cancel: form(links.cancel),
		// No refusal here says why. The account may be another one, or not verified at all.
		callback: (request: Request): Promise<FirstTimeInvitationAnswer> => callbacks.callback(request),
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
