/**
 * What an invited person's device asks the coordinator after the first sign-in: how far the
 * approval is, the start of the second sign-in, and joining. Each request is signed by the claimed
 * device. Registered only for a coordinator that turned them on.
 *
 * A device that isn't enrolled sends these, so each has its own limit by network address, which is
 * spent before the body is read or a signature is checked.
 */
import type { Context, Hono } from "hono";
import type { CoordinatorAuthBrowserConfig } from "./coordinator-auth-browser-transaction-contract.js";
import { isAuthControllerId } from "./coordinator-auth-controller.js";
import type { CoordinatorBrowserAuthClientKey } from "./coordinator-browser-auth-app.js";
import type { DeviceAuthLinkDeps } from "./coordinator-device-auth-link.js";
import { ed25519KeyId } from "./coordinator-ed25519-key-id.js";
import {
	type FirstTimeCompletionResult,
	firstTimeInvitationCompletion,
} from "./coordinator-first-time-invitation-completion.js";
import {
	type FirstTimeSignInResult,
	firstTimeInvitationStart,
	firstTimeSignInStorage,
} from "./coordinator-first-time-invitation-start.js";
import { PERSON_INVITATION_VERSION, personTokenDigest } from "./coordinator-person-invitation.js";
import { registerPersonInvitationLinkPage } from "./coordinator-person-invitation-link-page.js";
import { PERSON_INVITATION_SIGN_IN_PATH } from "./coordinator-person-invitation-sign-in.js";
import {
	type PersonInvitationStatus,
	personInvitationStatus,
	signedStatusRequest,
} from "./coordinator-person-invitation-status.js";
import { invitationKind } from "./coordinator-space-invitation-gate.js";
import type { CoordinatorStore } from "./coordinator-store-contract.js";
import type { InMemoryRequestRateLimiter } from "./request-rate-limit.js";

export const PERSON_INVITATION_STATUS_PATH = "/v1/person-invitations/status";
export const PERSON_INVITATION_JOIN_SIGN_IN_PATH = "/v1/person-invitations/join-sign-ins";
export const PERSON_INVITATION_JOIN_PATH = "/v1/person-invitations/joins";
export const PERSON_INVITATION_JOIN_PATHS = [
	PERSON_INVITATION_STATUS_PATH,
	PERSON_INVITATION_JOIN_SIGN_IN_PATH,
	PERSON_INVITATION_JOIN_PATH,
] as const;
/** Everything that an invited person's device can send. */
export const PERSON_INVITATION_DEVICE_PATHS = [
	PERSON_INVITATION_SIGN_IN_PATH,
	...PERSON_INVITATION_JOIN_PATHS,
] as const;

/** Signed status requests that one key can send in a minute. */
export const PERSON_INVITATION_STATUS_READS_PER_MINUTE = 10;
const MAX_BODY_BYTES = 4096;

export interface PersonInvitationJoinRouteDeps
	extends Pick<DeviceAuthLinkDeps, "readRequestBytes" | "rateLimitedResponse" | "parseJsonObject"> {
	readonly config: CoordinatorAuthBrowserConfig;
	storeFactory(): CoordinatorStore;
	/** Verified connection address from the platform. Never a client-selected header. */
	readonly clientAddress: CoordinatorBrowserAuthClientKey;
	readonly limiter: InMemoryRequestRateLimiter;
	/** Only `true` answers for a Space invitation. */
	readonly spaceInvitations?: boolean;
}

type Json = Record<string, unknown>;
type Answer = readonly [status: 200 | 404 | 409 | 429 | 503, json: Json];
type Storage = ReturnType<NonNullable<CoordinatorStore["firstTimeInvitationStorage"]>>;

const UNAVAILABLE: Answer = [404, { error: "invitation_unavailable" }];
const APPROVAL_NEEDED: Answer = [409, { error: "approval_needed" }];
const TRY_AGAIN_LATER: Answer = [429, { error: "try_again_later" }];
/** For a Space invitation while those are off: as a coordinator that doesn't serve the request. */
const NOT_SERVED: Answer = [404, { error: "not_found" }];

function statusAnswer(status: PersonInvitationStatus, coordinatorId: string): Answer {
	if (status.kind === "unavailable") return UNAVAILABLE;
	if (status.kind === "sign_in_needed")
		return [200, { status: status.kind, sign_in_tried: status.tried }];
	if (status.kind === "joined")
		return [200, { status: status.kind, group_id: status.groupId, identity_id: status.identityId }];
	return [
		200,
		{
			status: status.kind,
			// What the device signs next names both.
			coordinator_id: coordinatorId,
			invitation_id: status.invitationId,
			expires_at: status.expiresAt,
		},
	];
}

function startAnswer(result: FirstTimeSignInResult): Answer {
	if (result.kind === "started" || result.kind === "existing")
		return [200, { attempt_id: result.attemptId, expires_at_ms: result.expiresAtMs }];
	if (result.kind === "not_served") return NOT_SERVED;
	if (result.kind === "stale") return APPROVAL_NEEDED;
	if (result.kind === "try_again_later") return TRY_AGAIN_LATER;
	if (result.kind === "conflict") return [409, { error: "sign_in_again" }];
	return UNAVAILABLE;
}

function joinAnswer(result: FirstTimeCompletionResult): Answer {
	if (result.kind === "joined") {
		const { kind, teamName, spaceName, access } = result;
		const space = spaceName === undefined ? {} : { space_name: spaceName };
		return [200, { result: kind, team_name: teamName, ...space, access }];
	}
	if (result.kind === "joined_but_ended") return [200, { result: result.kind }];
	if (result.kind === "not_served") return NOT_SERVED;
	if (result.kind === "approval_needed") return APPROVAL_NEEDED;
	if (result.kind === "sign_in_again") return [409, { error: "sign_in_again" }];
	return result.kind === "try_again_later" ? TRY_AGAIN_LATER : UNAVAILABLE;
}

interface Step<Body> {
	readonly path: string;
	readonly texts: readonly (keyof Body & string)[];
	answer(deps: PersonInvitationJoinRouteDeps, storage: Storage, body: Body): Promise<Answer>;
}

type Timed<Name extends string> = Readonly<Record<Name | "signature", string>> & {
	readonly timestamp_ms: number;
};

/** False for a Space invitation while those are off. Ask only once the request's proof holds. */
async function served(
	{ spaceInvitations }: PersonInvitationJoinRouteDeps,
	{ invitations }: Storage,
	by: "invitation" | "tokenDigest",
	value: string,
) {
	return spaceInvitations || (await invitationKind(invitations, by, value)) !== "space";
}

const on = (deps: PersonInvitationJoinRouteDeps, storage: Storage) => ({
	...storage.options,
	enabled: true,
	config: deps.config,
	limiter: deps.limiter,
	serves: (invitationId: string) => served(deps, storage, "invitation", invitationId),
});

const STATUS: Step<Timed<"token" | "device_id" | "public_key">> = {
	path: PERSON_INVITATION_STATUS_PATH,
	texts: ["token", "device_id", "public_key", "signature"],
	async answer(deps, found, body) {
		const { config, limiter } = deps;
		const { backend, invitations, options } = found;
		const request = {
			token: body.token,
			deviceId: body.device_id,
			publicKey: body.public_key,
			timestampMs: body.timestamp_ms,
			signature: body.signature,
		};
		if (!(await signedStatusRequest(request, config, Date.now()))) return UNAVAILABLE;
		const keyId = await ed25519KeyId(request.publicKey);
		const key = JSON.stringify(["person-invitation-status", config.coordinatorId, keyId]);
		if (!limiter.check(key, PERSON_INVITATION_STATUS_READS_PER_MINUTE).allowed)
			return TRY_AGAIN_LATER;
		const digest = await personTokenDigest(request.token);
		if (!(await served(deps, found, "tokenDigest", digest))) return NOT_SERVED;
		const storage = firstTimeSignInStorage(backend, invitations, options);
		const status = await personInvitationStatus(invitations, storage, config, request);
		return statusAnswer(status, config.coordinatorId);
	},
};

const SIGN_IN: Step<
	Timed<"invitation_id" | "runtime_verifier_hash" | "browser_start_hash" | "loopback_redirect">
> = {
	path: PERSON_INVITATION_JOIN_SIGN_IN_PATH,
	texts: [
		"invitation_id",
		"runtime_verifier_hash",
		"browser_start_hash",
		"loopback_redirect",
		"signature",
	],
	async answer(deps, storage, body) {
		const signIn = firstTimeInvitationStart(
			storage.backend,
			storage.invitations,
			on(deps, storage),
		);
		const result = await signIn?.start({
			invitationId: body.invitation_id,
			runtimeVerifierHash: body.runtime_verifier_hash,
			browserStartHash: body.browser_start_hash,
			loopbackRedirect: body.loopback_redirect,
			timestampMs: body.timestamp_ms,
			signature: body.signature,
		});
		return result ? startAnswer(result) : UNAVAILABLE;
	},
};

const JOIN: Step<Timed<"invitation_id" | "attempt_id" | "runtime_verifier" | "completion_secret">> =
	{
		path: PERSON_INVITATION_JOIN_PATH,
		texts: ["invitation_id", "attempt_id", "runtime_verifier", "completion_secret", "signature"],
		async answer(deps, storage, body) {
			const completion = firstTimeInvitationCompletion(
				storage.backend,
				storage.invitations,
				on(deps, storage),
			);
			const result = await completion?.complete({
				invitationId: body.invitation_id,
				attemptId: body.attempt_id,
				runtimeVerifier: body.runtime_verifier,
				completionSecret: body.completion_secret,
				timestampMs: body.timestamp_ms,
				signature: body.signature,
			});
			return result ? joinAnswer(result) : UNAVAILABLE;
		},
	};

/** The body when it has exactly the step's fields, each with its type. */
function exactBody<Body>(data: Json | null, { texts }: Step<Body>): Body | null {
	if (data?.version !== PERSON_INVITATION_VERSION) return null;
	const exact =
		Object.keys(data).length === texts.length + 2 &&
		Number.isSafeInteger(data.timestamp_ms) &&
		texts.every((name) => typeof data[name] === "string");
	return exact ? (data as Body) : null;
}

async function serve<Body>(
	c: Context,
	deps: PersonInvitationJoinRouteDeps,
	step: Step<Body>,
): Promise<Response> {
	const send = ([status, json]: Answer) =>
		c.json(status === 200 ? { version: PERSON_INVITATION_VERSION, ...json } : json, status);
	const { coordinatorId, redirectUri } = deps.config;
	const address = deps.clientAddress(c);
	if (!isAuthControllerId(address) || address.length > 128) return send(UNAVAILABLE);
	const key = JSON.stringify([step.path, coordinatorId, address]);
	const limited = deps.rateLimitedResponse(c, key, { authenticated: false });
	if (limited) return limited;
	if (new URL(c.req.url).origin !== new URL(redirectUri).origin) return send(UNAVAILABLE);
	const raw = await deps.readRequestBytes(c, MAX_BODY_BYTES);
	if (!raw) return c.json({ error: "body_too_large" }, 413);
	const body = exactBody(deps.parseJsonObject(raw), step);
	if (!body) return c.json({ error: "invalid_input" }, 400);
	const store = deps.storeFactory();
	try {
		const storage = store.firstTimeInvitationStorage?.();
		return send(storage ? await step.answer(deps, storage, body) : UNAVAILABLE);
	} finally {
		await store.close();
	}
}

export function registerPersonInvitationJoinRoutes(
	app: Hono,
	deps: PersonInvitationJoinRouteDeps,
): void {
	if (!deps.config.enabled) return;
	const register = <Body>(step: Step<Body>) =>
		app.post(step.path, async (c) => {
			c.header("Cache-Control", "no-store");
			c.header("Referrer-Policy", "no-referrer");
			try {
				return await serve(c, deps, step);
			} catch {
				// The join may have been saved. The same request can be sent again.
				return c.json({ error: "invitation_result_unknown" }, 503);
			}
		});
	register(STATUS);
	register(SIGN_IN);
	register(JOIN);
	registerPersonInvitationLinkPage(app);
}
