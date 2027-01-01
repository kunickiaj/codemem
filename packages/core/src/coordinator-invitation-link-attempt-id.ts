/**
 * Which link attempt IDs belong to first-time invitations. Ordinary attempt operations refuse the
 * whole `invite-link:` prefix, and the invitation sign-in accepts only the exact format that
 * migration 0072 pins, so a malformed reserved ID is refused by both.
 */
import { isAuthControllerId } from "./coordinator-auth-controller.js";

const PREFIX = "invite-link:";
const EXACT = /^invite-link:[a-f0-9]{64}$/u;

export const isReservedAttemptId = (value: unknown): boolean =>
	typeof value === "string" && value.startsWith(PREFIX);

export const isOrdinaryAttemptId = (value: unknown): value is string =>
	isAuthControllerId(value) && !isReservedAttemptId(value);

export const isInvitationAttemptId = (value: unknown): value is string =>
	typeof value === "string" && EXACT.test(value);

/** What an attempt is created with. Nothing changes these columns afterwards. */
export interface InvitationAttemptOrigin {
	readonly coordinatorId: string;
	readonly groupId: string;
	readonly identityId: string;
	readonly deviceId: string;
	readonly publicKey: string;
	readonly issuer: string;
	readonly runtimeVerifierHash: string;
	readonly browserStartHash: string;
	readonly createdAtMs: number;
}

/**
 * The attempt's ID, made from what it is created with, so that the stored row alone shows later
 * that the invitation sign-in created it. An older release let a client choose its attempt's ID,
 * but the creation time was the coordinator's. It isn't a secret.
 */
export async function invitationAttemptId(origin: InvitationAttemptOrigin): Promise<string> {
	const parts = [
		"codemem-first-time-invitation-attempt-v1",
		origin.coordinatorId,
		origin.groupId,
		origin.identityId,
		origin.deviceId,
		origin.publicKey,
		origin.issuer,
		origin.runtimeVerifierHash,
		origin.browserStartHash,
		origin.createdAtMs,
	];
	const bytes = new TextEncoder().encode(JSON.stringify(parts));
	const digest = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes));
	return PREFIX + Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
