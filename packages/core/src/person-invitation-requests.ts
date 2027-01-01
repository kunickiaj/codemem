/**
 * What this device asks the coordinator about a Team invitation that someone accepted here. Every
 * request is signed with the device's key and goes only to the link's own address. No answer's text
 * reaches a caller, except the Team's name once this device joined.
 */
import { sign } from "node:crypto";
import { readAccountLinkDevice } from "./coordinator-account-link-signer.js";
import { abortable, boundedJson, discard } from "./coordinator-account-link-status-client.js";
import { isAuthControllerId } from "./coordinator-auth-controller.js";
import { hashCoordinatorAuthProofBytes32 } from "./coordinator-auth-proof.js";
import { ed25519KeyId } from "./coordinator-ed25519-key-id.js";
import { firstTimeCompletionMessage } from "./coordinator-first-time-invitation-completion.js";
import type { FirstTimeJoinAccess } from "./coordinator-first-time-invitation-join-access.js";
import { firstTimeSignInProofMessage } from "./coordinator-first-time-invitation-start.js";
import { isInvitationAttemptId } from "./coordinator-invitation-link-attempt-id.js";
import { isInvitationTeamName } from "./coordinator-invitation-team-name.js";
import { PERSON_INVITATION_VERSION } from "./coordinator-person-invitation.js";
import {
	PERSON_INVITATION_JOIN_PATH,
	PERSON_INVITATION_JOIN_SIGN_IN_PATH,
	PERSON_INVITATION_STATUS_PATH,
} from "./coordinator-person-invitation-join-route.js";
import {
	PERSON_INVITATION_SIGN_IN_PATH,
	personSignInProofMessage,
} from "./coordinator-person-invitation-sign-in.js";
import { personInvitationStatusMessage } from "./coordinator-person-invitation-status.js";
import {
	type InvitationAddressOptions,
	invitationDestination,
} from "./person-invitation-address.js";
import type { PersonInvitationLink } from "./person-invitation-link.js";
import { fetchFrom } from "./person-invitation-transport.js";
import { loadPrivateKey } from "./sync-identity.js";

export interface PersonInvitationRequestOptions extends InvitationAddressOptions {
	readonly dbPath: string;
	readonly keysDir?: string;
	readonly fetch?: typeof globalThis.fetch;
	readonly signal?: AbortSignal;
	readonly now?: () => number;
}

export type PersonInvitationFailure = {
	readonly kind: "failed";
	readonly reason: /** The link can't be used. The coordinator doesn't say why. */
		| "invitation_unavailable"
		/** An admin has to approve again. */
		| "approval_needed"
		| "sign_in_again"
		| "try_again_later"
		/** The link's address is one that this device must not contact. Nothing was sent. */
		| "address_refused"
		/** This coordinator has no such request. */
		| "unsupported"
		/** No answer, or one that can't be read. The request may have been saved. */
		| "unknown";
};

export type PersonInvitationStatusAnswer =
	| { readonly kind: "sign_in_needed"; readonly tried: boolean }
	| {
			readonly kind: "waiting" | "approved";
			readonly coordinatorId: string;
			readonly invitationId: string;
			readonly expiresAt: string;
	  }
	| { readonly kind: "joined"; readonly groupId: string; readonly identityId: string };

export type PersonInvitationJoinAnswer =
	| {
			readonly kind: "joined";
			/** Null when an earlier request already joined. Show it, but don't store or log it. */
			readonly teamName: string | null;
			readonly access: FirstTimeJoinAccess;
	  }
	/** The person joined, but the Team, the account or the device has been taken away since. */
	| { readonly kind: "joined_but_ended" };

type Fields = Record<string, unknown>;

const failed = (reason: PersonInvitationFailure["reason"]): PersonInvitationFailure => ({
	kind: "failed",
	reason,
});
const UNKNOWN = failed("unknown");

function object(value: unknown): Fields | null {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Fields) : null;
}

function refusal(status: number, body: Fields | null): PersonInvitationFailure {
	if (status === 429) return failed("try_again_later");
	const named = ["invitation_unavailable", "approval_needed", "sign_in_again"] as const;
	const reason = named.find((name) => name === body?.error);
	if (reason) return failed(reason);
	return status === 404 ? failed("unsupported") : UNKNOWN;
}

/** Exactly as `toISOString` writes it. */
function isTime(value: unknown): value is string {
	if (typeof value !== "string") return false;
	const time = Date.parse(value);
	return !Number.isNaN(time) && new Date(time).toISOString() === value;
}

function statusAnswer(body: Fields): PersonInvitationStatusAnswer | null {
	const { status, sign_in_tried: tried, coordinator_id: coordinatorId } = body;
	const { invitation_id: invitationId, expires_at: expiresAt } = body;
	const { group_id: groupId, identity_id: identityId } = body;
	if (status === "sign_in_needed")
		return typeof tried === "boolean" ? { kind: status, tried } : null;
	if (status === "joined")
		return isAuthControllerId(groupId) && isAuthControllerId(identityId)
			? { kind: status, groupId, identityId }
			: null;
	if (status !== "waiting" && status !== "approved") return null;
	if (!isAuthControllerId(coordinatorId) || !isAuthControllerId(invitationId)) return null;
	return isTime(expiresAt) ? { kind: status, coordinatorId, invitationId, expiresAt } : null;
}

const ACCESS: readonly unknown[] = [
	"all",
	"some",
	"waiting",
	"none",
] satisfies FirstTimeJoinAccess[];

function joinAnswer(body: Fields): PersonInvitationJoinAnswer | null {
	const { result, team_name: teamName, access } = body;
	if (result === "joined_but_ended") return { kind: result };
	if (result !== "joined" || !ACCESS.includes(access)) return null;
	if (teamName !== null && !isInvitationTeamName(teamName)) return null;
	return { kind: result, teamName, access: access as FirstTimeJoinAccess };
}

/** Null when this device must not contact the address. */
async function senderTo(origin: string, options: PersonInvitationRequestOptions) {
	const destination = await invitationDestination(origin, options);
	if (destination.kind === "refused") return null;
	if (options.fetch) return options.fetch;
	return destination.kind === "checked" ? fetchFrom(destination.addresses) : globalThis.fetch;
}

async function connect(link: PersonInvitationLink, options: PersonInvitationRequestOptions) {
	const { dbPath, keysDir, now = Date.now } = options;
	const device = readAccountLinkDevice(dbPath);
	const keyId = await ed25519KeyId(device.publicKey);
	if (!keyId) throw new Error("person_invitation_device_unavailable");
	const stop = options.signal ?? new AbortController().signal;

	async function post<T>(
		path: string,
		{ message, body }: { message: string; body: Fields },
		read: (answer: Fields) => T | null,
	): Promise<T | PersonInvitationFailure> {
		try {
			// Looking the name up counts too, because a lookup can hang.
			const signal = AbortSignal.any([stop, AbortSignal.timeout(15_000)]);
			signal.throwIfAborted();
			const send = await abortable(senderTo(link.origin, options), signal);
			if (!send) return failed("address_refused");
			const privateKey = loadPrivateKey(keysDir, undefined, device.deviceId);
			if (!privateKey) return UNKNOWN;
			const signature = sign(null, Buffer.from(message), privateKey).toString("base64url");
			const response = await abortable(
				send(`${link.origin}${path}`, {
					method: "POST",
					body: JSON.stringify({ version: PERSON_INVITATION_VERSION, ...body, signature }),
					headers: { "Content-Type": "application/json" },
					redirect: "manual",
					credentials: "omit",
					signal,
				}),
				signal,
			);
			if (![200, 404, 409].includes(response.status)) {
				discard(response);
				return refusal(response.status, null);
			}
			const answer = object(await boundedJson(response, signal).catch(() => null));
			if (response.status !== 200) return refusal(response.status, answer);
			if (answer?.version !== PERSON_INVITATION_VERSION) return UNKNOWN;
			return read(answer) ?? UNKNOWN;
		} catch {
			return UNKNOWN;
		}
	}
	return { link, device, keyId, now, post };
}
type Connection = Awaited<ReturnType<typeof connect>>;

/** The first sign-in. Its answer names what the browser opens. */
async function startSignIn(
	{ link, device, keyId, now, post }: Connection,
	input: { deviceName: string; browserStartHash: string },
) {
	const timestampMs = now();
	const { deviceId, publicKey } = device;
	const { deviceName: deviceDisplayName, browserStartHash } = input;
	const proof = { ...link, deviceId, publicKey, keyId, deviceDisplayName, browserStartHash };
	return post(
		PERSON_INVITATION_SIGN_IN_PATH,
		{
			message: personSignInProofMessage({ ...proof, timestampMs }),
			body: {
				token: link.token,
				device_id: deviceId,
				public_key: publicKey,
				device_display_name: deviceDisplayName,
				browser_start_hash: browserStartHash,
				timestamp_ms: timestampMs,
			},
		},
		({ sign_in_id: signInId }) =>
			isAuthControllerId(signInId) ? { kind: "started" as const, signInId } : null,
	);
}

async function readStatus({ link, device, now, post }: Connection) {
	const timestampMs = now();
	const { deviceId, publicKey } = device;
	return post(
		PERSON_INVITATION_STATUS_PATH,
		{
			message: personInvitationStatusMessage({ ...link, deviceId, publicKey, timestampMs }),
			body: {
				token: link.token,
				device_id: deviceId,
				public_key: publicKey,
				timestamp_ms: timestampMs,
			},
		},
		statusAnswer,
	);
}

/** The approved invitation, as the status named it. */
export interface ApprovedPersonInvitation {
	readonly coordinatorId: string;
	readonly invitationId: string;
}

async function startJoin(
	{ link, device, now, post }: Connection,
	{ coordinatorId, invitationId }: ApprovedPersonInvitation,
	hashes: { runtimeVerifierHash: string; browserStartHash: string; loopbackRedirect: string },
) {
	const timestampMs = now();
	const { deviceId, publicKey } = device;
	const { runtimeVerifierHash, browserStartHash, loopbackRedirect } = hashes;
	const proof = {
		origin: link.origin,
		coordinatorId,
		invitationId,
		deviceId,
		publicKey,
		...hashes,
	};
	return post(
		PERSON_INVITATION_JOIN_SIGN_IN_PATH,
		{
			message: firstTimeSignInProofMessage({ ...proof, timestampMs }),
			body: {
				invitation_id: invitationId,
				runtime_verifier_hash: runtimeVerifierHash,
				browser_start_hash: browserStartHash,
				loopback_redirect: loopbackRedirect,
				timestamp_ms: timestampMs,
			},
		},
		({ attempt_id: attemptId, expires_at_ms: expiresAtMs }) =>
			isInvitationAttemptId(attemptId) && Number.isSafeInteger(expiresAtMs)
				? { kind: "started" as const, attemptId, expiresAtMs: expiresAtMs as number }
				: null,
	);
}

interface JoinProof {
	readonly attemptId: string;
	/** Both are base64url text of 32 bytes. */
	readonly runtimeVerifier: string;
	readonly completionSecret: string;
}

const hashOf = (secret: string) =>
	hashCoordinatorAuthProofBytes32(Buffer.from(secret, "base64url"));

/** Safe to repeat with the same proof. After a lost answer, the repeat only reads the result. */
async function join(
	{ link, device, now, post }: Connection,
	{ coordinatorId, invitationId }: ApprovedPersonInvitation,
	{ attemptId, runtimeVerifier, completionSecret }: JoinProof,
) {
	const timestampMs = now();
	const { deviceId, publicKey } = device;
	const message = firstTimeCompletionMessage({
		origin: link.origin,
		coordinatorId,
		invitationId,
		attemptId,
		deviceId,
		publicKey,
		runtimeVerifierHash: await hashOf(runtimeVerifier),
		completionSecretHash: await hashOf(completionSecret),
		timestampMs,
	});
	const body = {
		invitation_id: invitationId,
		attempt_id: attemptId,
		runtime_verifier: runtimeVerifier,
		completion_secret: completionSecret,
		timestamp_ms: timestampMs,
	};
	return post(PERSON_INVITATION_JOIN_PATH, { message, body }, joinAnswer);
}

/** Needs a device with a key. It creates none. */
export async function personInvitationRequests(
	link: PersonInvitationLink,
	options: PersonInvitationRequestOptions,
) {
	const connection = await connect(link, options);
	return {
		startSignIn: (input: Parameters<typeof startSignIn>[1]) => startSignIn(connection, input),
		status: () => readStatus(connection),
		startJoin: (approved: ApprovedPersonInvitation, hashes: Parameters<typeof startJoin>[2]) =>
			startJoin(connection, approved, hashes),
		join: (approved: ApprovedPersonInvitation, proof: JoinProof) =>
			join(connection, approved, proof),
	};
}
