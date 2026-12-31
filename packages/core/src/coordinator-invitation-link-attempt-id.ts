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

export function newInvitationAttemptId(): string {
	const bytes = globalThis.crypto.getRandomValues(new Uint8Array(32));
	return PREFIX + Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
