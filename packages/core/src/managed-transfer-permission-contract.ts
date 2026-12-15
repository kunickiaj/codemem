import { createHash } from "node:crypto";
import { isAuthControllerId } from "./coordinator-auth-controller.js";

export interface ManagedTransferDevicePin {
	readonly deviceId: string;
	readonly identityId: string;
	readonly bindingId: string;
	/** Canonical Ed25519 key ID and the enrollment's public-key text fingerprint. */
	readonly keyId: string;
	readonly fingerprint: string;
}

export interface ManagedTransferScope {
	/** The normalized URL used for this scope's coordinator authority. */
	readonly coordinatorId: string;
	readonly groupId: string;
	readonly scopeId: string;
}

export type ManagedTransferWindow =
	| { readonly kind: "snapshot"; readonly snapshotId: string; readonly pageToken: string | null }
	| {
			readonly kind: "operations";
			readonly afterCursor: string | null;
			readonly throughCursor: string;
	  };

export interface ManagedTransferContext extends ManagedTransferScope {
	readonly sender: ManagedTransferDevicePin;
	readonly receiver: ManagedTransferDevicePin;
	/** Revisions of the exact transfer, not a request to authorize it at any newer revision. */
	readonly authorityRevision: number;
	readonly membershipEpoch: number;
	readonly path: "direct" | "channel";
	/** SHA-256 of the exact sync request bytes as supplied by the future transfer boundary. */
	readonly requestHash: string;
	readonly window: ManagedTransferWindow;
}

export interface ManagedTransferPermitCommand {
	readonly action: "acquire" | "complete";
	readonly permitId: string;
}

export function validManagedTransferPermitCommand(value: ManagedTransferPermitCommand): boolean {
	return (
		(value?.action === "acquire" || value?.action === "complete") &&
		typeof value.permitId === "string" &&
		/^[a-f0-9]{32}$/u.test(value.permitId)
	);
}

export interface ManagedTransferPermissionRequest extends ManagedTransferContext {
	readonly version: 1;
	readonly requester: "sender" | "receiver";
	readonly permit?: ManagedTransferPermitCommand;
}

/**
 * Candidate contract for a disposable authority, with no deployed route. An authority must
 * check both pins, the managed state, and both revisions together in its current snapshot.
 * It must derive the decision there and hash the actual signed request body it received.
 * This reply contains no roster or denial reason and is useful only to the requesting device.
 */
export interface ManagedTransferPermissionReply {
	readonly version: 1;
	readonly requestNonce: string;
	readonly requestDigest: string;
	readonly authorityRevision: number;
	readonly membershipEpoch: number;
	readonly decision: "allow" | "deny";
}

export type ManagedTransferPermission = "allow" | "deny" | "unavailable";

export function isManagedRevision(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isHash(value: unknown): value is string {
	return typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
}

function validPin(pin: ManagedTransferDevicePin): boolean {
	return (
		isAuthControllerId(pin?.deviceId) &&
		isAuthControllerId(pin.identityId) &&
		isAuthControllerId(pin.bindingId) &&
		isHash(pin.keyId) &&
		isHash(pin.fingerprint)
	);
}

function isToken(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= 1024 &&
		value.trim() === value &&
		!/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value)
	);
}

function validWindow(window: ManagedTransferWindow): boolean {
	switch (window?.kind) {
		case "snapshot":
			return isToken(window.snapshotId) && (window.pageToken === null || isToken(window.pageToken));
		case "operations":
			return (
				(window.afterCursor === null || isToken(window.afterCursor)) &&
				isToken(window.throughCursor) &&
				window.throughCursor !== window.afterCursor
			);
		default:
			return false;
	}
}

export function validManagedTransferContext(context: ManagedTransferContext): boolean {
	return (
		isAuthControllerId(context.groupId) &&
		isAuthControllerId(context.scopeId) &&
		validPin(context.sender) &&
		validPin(context.receiver) &&
		context.sender.deviceId !== context.receiver.deviceId &&
		context.sender.keyId !== context.receiver.keyId &&
		isManagedRevision(context.authorityRevision) &&
		Number.isSafeInteger(context.membershipEpoch) &&
		context.membershipEpoch >= 0 &&
		(context.path === "direct" || context.path === "channel") &&
		isHash(context.requestHash) &&
		validWindow(context.window)
	);
}

function copyPin(pin: ManagedTransferDevicePin): ManagedTransferDevicePin {
	return {
		deviceId: pin.deviceId,
		identityId: pin.identityId,
		bindingId: pin.bindingId,
		keyId: pin.keyId,
		fingerprint: pin.fingerprint,
	};
}

function copyWindow(window: ManagedTransferWindow): ManagedTransferWindow {
	if (window.kind === "snapshot") {
		return { kind: window.kind, snapshotId: window.snapshotId, pageToken: window.pageToken };
	}
	return {
		kind: window.kind,
		afterCursor: window.afterCursor,
		throughCursor: window.throughCursor,
	};
}

export function managedTransferRequestBody(
	context: ManagedTransferContext,
	requester: ManagedTransferPermissionRequest["requester"],
	permit?: ManagedTransferPermitCommand,
): string {
	const request: ManagedTransferPermissionRequest = {
		version: 1,
		requester,
		coordinatorId: context.coordinatorId,
		groupId: context.groupId,
		scopeId: context.scopeId,
		sender: copyPin(context.sender),
		receiver: copyPin(context.receiver),
		authorityRevision: context.authorityRevision,
		membershipEpoch: context.membershipEpoch,
		path: context.path,
		requestHash: context.requestHash,
		window: copyWindow(context.window),
		...(permit && { permit: { action: permit.action, permitId: permit.permitId } }),
	};
	return JSON.stringify(request);
}

/** Compare only an HTTPS response read by this device. This comparison cannot authenticate input. */
export function matchManagedTransferReply(
	value: unknown,
	expected: {
		nonce: string;
		requestBody: string;
		authorityRevision: number;
		membershipEpoch: number;
	},
): ManagedTransferPermission {
	if (!value || typeof value !== "object" || Array.isArray(value)) return "unavailable";
	const reply = value as Partial<ManagedTransferPermissionReply>;
	if (
		Object.keys(reply).length !== 6 ||
		reply.version !== 1 ||
		reply.requestNonce !== expected.nonce ||
		reply.requestDigest !== createHash("sha256").update(expected.requestBody).digest("hex") ||
		reply.authorityRevision !== expected.authorityRevision ||
		reply.membershipEpoch !== expected.membershipEpoch ||
		(reply.decision !== "allow" && reply.decision !== "deny")
	)
		return "unavailable";
	return reply.decision;
}
