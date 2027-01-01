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
import { browserAttemptId } from "./coordinator-first-time-invitation-browser.js";
import { createFirstTimeInvitationPages } from "./coordinator-first-time-invitation-pages.js";
import type { FirstTimeInvitationStorage } from "./coordinator-first-time-invitation-start.js";
import { isInvitationAttemptId } from "./coordinator-invitation-link-attempt-id.js";
import type { CoordinatorOidcOptions } from "./coordinator-oidc.js";
import type { InMemoryRequestRateLimiter } from "./request-rate-limit.js";

type Pages = NonNullable<Awaited<ReturnType<typeof createFirstTimeInvitationPages>>>;
type Handler = (
	request: Request,
	clientKey: string,
	clientAddress: string | null,
) => Promise<Readonly<{ response: Response }>>;

export interface FirstTimeInvitationRoutesInput {
	readonly enabled: boolean;
	/** The browser sign-in settings, as the ordinary handlers take them. */
	readonly config: unknown;
	readonly store: CoordinatorAuthBrowserConfig;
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

const queryAttemptId = async (request: Request): Promise<string | null> =>
	new URL(request.url).searchParams.get("attempt_id");

export function firstTimeInvitationRoutes(input: FirstTimeInvitationRoutesInput) {
	const { enabled, store } = input;
	let ready: Pages | undefined;
	// The provider is asked only once an invitation needs it. A failure is tried again next time.
	const resolve = async (): Promise<Pages> => {
		if (ready) return ready;
		const storage = input.storage();
		const pages =
			storage &&
			(await createFirstTimeInvitationPages(storage.backend, storage.invitations, {
				...storage.options,
				enabled,
				config: input.config,
				csrfKey: input.csrfKey,
				limiter: input.limiter,
				oidcOptions: input.oidcOptions,
			}));
		if (!pages) throw new Error("first_time_invitation_pages_unavailable");
		ready ??= pages;
		return ready;
	};
	const route =
		(attemptId: typeof queryAttemptId) =>
		(step: "linkStartPage" | "linkStart" | "confirm" | "cancel", ordinary: Handler): Handler => {
			if (!enabled) return ordinary;
			return async (request, clientKey, address) =>
				isInvitationAttemptId(await attemptId(request))
					? (await resolve())[step](request, clientKey)
					: ordinary(request, clientKey, address);
		};
	return {
		page: route(queryAttemptId),
		form: route(formAttemptId),
		/** Null when the browser's transaction isn't an invitation's. */
		callback: async (request: Request): Promise<Response | null> => {
			const storage = enabled ? input.storage() : undefined;
			if (!storage) return null;
			const cookie = await readBrowserCookie(request.headers.get("cookie"), "transaction");
			if (cookie.kind !== "present") return null;
			const { coordinatorId } = store;
			const attemptId = await browserAttemptId(storage.backend, coordinatorId, cookie.cookieHash);
			if (!isInvitationAttemptId(attemptId)) return null;
			return (await (await resolve()).callback(request)).response;
		},
	};
}
