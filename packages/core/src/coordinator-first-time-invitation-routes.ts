/**
 * Serves the second sign-in of a first-time Team invitation on the ordinary link routes. The
 * attempt's ID decides: an invitation's attempt goes to the invitation's pages and every other
 * attempt to the ordinary handler, which refuses an invitation's. Turned off, every request goes
 * to the ordinary handlers and nothing extra is read.
 */
import type { CoordinatorAuthBrowserConfig } from "./coordinator-auth-browser-transaction-contract.js";
import { readBrowserCookie } from "./coordinator-browser-credential.js";
import type { BrowserCsrfKey } from "./coordinator-browser-csrf.js";
import { readBrowserFormBody } from "./coordinator-browser-form-body.js";
import { admitBrowserFormSetup } from "./coordinator-browser-form-guard.js";
import { browserAttemptId } from "./coordinator-first-time-invitation-browser.js";
import { createFirstTimeInvitationPages } from "./coordinator-first-time-invitation-pages.js";
import type { FirstTimeInvitationStorage } from "./coordinator-first-time-invitation-start.js";
import { isInvitationAttemptId } from "./coordinator-invitation-link-attempt-id.js";
import type { CoordinatorOidcOptions } from "./coordinator-oidc.js";
import { type InvitationKind, invitationKind } from "./coordinator-space-invitation-gate.js";
import type { InMemoryRequestRateLimiter } from "./request-rate-limit.js";

type Pages = NonNullable<Awaited<ReturnType<typeof createFirstTimeInvitationPages>>>;
type Handler = (
	request: Request,
	clientKey: string,
	clientAddress: string | null,
) => Promise<Readonly<{ response: Response }>>;

export interface FirstTimeInvitationRoutesInput {
	readonly enabled: boolean;
	/** Only `true` serves a Space invitation's attempt. Otherwise it is as when turned off. */
	readonly spaces?: boolean;
	/** The browser sign-in settings, as the ordinary handlers take them. */
	readonly config: unknown;
	readonly store: CoordinatorAuthBrowserConfig;
	readonly publicOrigin: string;
	readonly csrfKey: BrowserCsrfKey;
	readonly oidcOptions: CoordinatorOidcOptions;
	readonly limiter: InMemoryRequestRateLimiter;
	storage(): FirstTimeInvitationStorage | undefined;
}

/** The form's attempt, from a copy, so that the handler still reads and checks the whole form. */
async function formAttemptId(request: Request): Promise<string | null> {
	const { body, headers } = request.clone();
	const read = await readBrowserFormBody({ body, contentLength: headers.get("content-length") });
	return read.ok
		? new URLSearchParams(new TextDecoder().decode(read.bytes)).get("attempt_id")
		: null;
}

/** What the attempt's pages call its destination. Null when no review selects the attempt. */
type Wording = InvitationKind | null;

/** The wording for an invitation's attempt, or `off` for a Space one while those are off. */
async function wordingOf(
	{ spaces, storage }: FirstTimeInvitationRoutesInput,
	attemptId: string,
): Promise<Wording | "off"> {
	const invitations = storage()?.invitations;
	const kind = invitations ? await invitationKind(invitations, "attempt", attemptId) : null;
	if (kind === "space" && !spaces) return "off";
	// Without Space invitations, every attempt is a Team's.
	return kind ?? (spaces ? null : "team");
}

/** One set of pages for each wording. */
function pagesFor(input: FirstTimeInvitationRoutesInput) {
	const { enabled } = input;
	const ready = new Map<Wording, Pages>();
	// The provider is asked only once an invitation needs it. A failure is tried again next time.
	return async (destinationKind: Wording): Promise<Pages> => {
		const made = ready.get(destinationKind);
		if (made) return made;
		const storage = input.storage();
		const pages =
			storage &&
			(await createFirstTimeInvitationPages(storage.backend, storage.invitations, {
				...storage.options,
				enabled,
				destinationKind,
				config: input.config,
				csrfKey: input.csrfKey,
				limiter: input.limiter,
				oidcOptions: input.oidcOptions,
			}));
		if (!pages) throw new Error("first_time_invitation_pages_unavailable");
		ready.set(destinationKind, pages);
		return pages;
	};
}

export function firstTimeInvitationRoutes(input: FirstTimeInvitationRoutesInput) {
	const { enabled, store } = input;
	const resolve = pagesFor(input);
	type Step = "linkStartPage" | "linkStart" | "confirm" | "cancel";
	const serve = async (
		step: Step,
		attemptId: string,
		ordinary: Handler,
		...args: Parameters<Handler>
	) => {
		const wording = await wordingOf(input, attemptId);
		if (wording === "off") return ordinary(...args);
		const [request, clientKey] = args;
		return (await resolve(wording))[step](request, clientKey);
	};
	return {
		page: (step: "linkStartPage", ordinary: Handler): Handler => {
			if (!enabled) return ordinary;
			return (request, clientKey, address) => {
				const attemptId = new URL(request.url).searchParams.get("attempt_id");
				if (!isInvitationAttemptId(attemptId)) return ordinary(request, clientKey, address);
				return serve(step, attemptId, ordinary, request, clientKey, address);
			};
		},
		form: (step: Exclude<Step, "linkStartPage">, ordinary: Handler): Handler => {
			if (!enabled) return ordinary;
			const action = step === "linkStart" ? "link_start" : "transaction_attempt";
			return async (request, clientKey, address) => {
				// The origin and the rate come before any of the body. The handler doesn't spend the
				// rate again, and the ordinary one answers what isn't admitted.
				const { csrfKey, limiter, publicOrigin } = input;
				const scope = { store, publicOrigin };
				const form = { request, scope, csrfKey, action, limiter, clientKey } as const;
				if (admitBrowserFormSetup(form)) return ordinary(request, clientKey, address);
				const attemptId = await formAttemptId(request);
				if (!isInvitationAttemptId(attemptId)) return ordinary(request, clientKey, address);
				return serve(step, attemptId, ordinary, request, clientKey, address);
			};
		},
		/** Null when the browser's transaction isn't an invitation's. */
		callback: async (request: Request): Promise<Response | null> => {
			const storage = enabled ? input.storage() : undefined;
			if (!storage) return null;
			const cookie = await readBrowserCookie(request.headers.get("cookie"), "transaction");
			if (cookie.kind !== "present") return null;
			const { coordinatorId } = store;
			const attemptId = await browserAttemptId(storage.backend, coordinatorId, cookie.cookieHash);
			if (!isInvitationAttemptId(attemptId)) return null;
			const wording = await wordingOf(input, attemptId);
			if (wording === "off") return null;
			return (await (await resolve(wording)).callback(request)).response;
		},
	};
}
