/**
 * Serves the second sign-in of a first-time Team invitation on the ordinary link routes. The
 * attempt's ID decides: an invitation's attempt goes to the invitation's pages and every other
 * attempt to the ordinary handler, which refuses an invitation's. Turned off, every request goes
 * to the ordinary handlers and nothing extra is read.
 */
import type { CoordinatorAuthBrowserConfig } from "./coordinator-auth-browser-transaction-contract.js";
import {
	decodeCoordinatorAuthProof32,
	hashCoordinatorAuthProofBytes32,
} from "./coordinator-auth-proof.js";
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

/** The form's fields, from a copy, so that the handler still reads and checks the whole form. */
async function formFields(request: Request): Promise<URLSearchParams> {
	const { body, headers } = request.clone();
	const read = await readBrowserFormBody({ body, contentLength: headers.get("content-length") });
	return new URLSearchParams(read.ok ? new TextDecoder().decode(read.bytes) : "");
}

/**
 * What the attempt's pages call its destination. Null until the request proves that it holds the
 * attempt, and when no review selects it.
 */
type Wording = InvitationKind | null;

/** Whether this is the start code of the attempt. */
async function hasStartCode(
	{ store, storage }: FirstTimeInvitationRoutesInput,
	attemptId: string,
	startCode: string | null,
) {
	const code = startCode ? decodeCoordinatorAuthProof32(startCode) : null;
	const backend = storage()?.backend;
	if (!code || !backend) return false;
	const hash = await hashCoordinatorAuthProofBytes32(code);
	return !!(await backend.first({
		sql: `SELECT 1 AS held FROM coordinator_auth_link_attempts
		 WHERE coordinator_id = ? AND attempt_id = ? AND browser_start_hash = ?`,
		values: [store.coordinatorId, attemptId, hash],
	}));
}

/** Whether this browser's transaction is the attempt's, which its start code opened. */
async function hasTransaction(
	{ store, storage }: FirstTimeInvitationRoutesInput,
	attemptId: string,
	request: Request,
) {
	const cookie = await readBrowserCookie(request.headers.get("cookie"), "transaction");
	const backend = storage()?.backend;
	if (cookie.kind !== "present" || !backend) return false;
	return (await browserAttemptId(backend, store.coordinatorId, cookie.cookieHash)) === attemptId;
}

/**
 * The wording for a proven request's attempt, or `off` for a Space one while those are off. An
 * unproven request gets the same answer whatever its attempt is for.
 */
async function wordingOf(
	{ spaces, storage }: FirstTimeInvitationRoutesInput,
	attemptId: string,
	proven: boolean,
): Promise<Wording | "off"> {
	const invitations = proven ? storage()?.invitations : undefined;
	const kind = invitations ? await invitationKind(invitations, "attempt", attemptId) : null;
	return kind === "space" && !spaces ? "off" : kind;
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
		{ attemptId, proven }: { attemptId: string; proven: boolean },
		ordinary: Handler,
		...args: Parameters<Handler>
	) => {
		const wording = await wordingOf(input, attemptId, proven);
		if (wording === "off") return ordinary(...args);
		const [request, clientKey] = args;
		return (await resolve(wording))[step](request, clientKey);
	};
	return {
		page: (step: "linkStartPage", ordinary: Handler): Handler => {
			if (!enabled) return ordinary;
			return async (request, clientKey, address) => {
				const query = new URL(request.url).searchParams;
				const attemptId = query.get("attempt_id");
				if (!isInvitationAttemptId(attemptId)) return ordinary(request, clientKey, address);
				const proven = await hasStartCode(input, attemptId, query.get("start_code"));
				return serve(step, { attemptId, proven }, ordinary, request, clientKey, address);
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
				const fields = await formFields(request);
				const attemptId = fields.get("attempt_id");
				if (!isInvitationAttemptId(attemptId)) return ordinary(request, clientKey, address);
				const proven =
					step === "linkStart"
						? await hasStartCode(input, attemptId, fields.get("start_code"))
						: await hasTransaction(input, attemptId, request);
				return serve(step, { attemptId, proven }, ordinary, request, clientKey, address);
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
			// The cookie named the attempt, so this browser holds it.
			const wording = await wordingOf(input, attemptId, true);
			if (wording === "off") return null;
			return (await (await resolve(wording)).callback(request)).response;
		},
	};
}
