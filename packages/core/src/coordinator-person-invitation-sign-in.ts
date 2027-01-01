/**
 * A device starts signing in with a person invitation link: it proves its key with a signature,
 * and the coordinator records the sign-in that its browser then finishes. Nothing here claims the
 * invitation or grants access.
 */
import type { Context as HonoContext } from "hono";
import { AUTH_BROWSER_TXN_TTL_MS } from "./coordinator-auth-browser-transaction-contract.js";
import { isAuthControllerId } from "./coordinator-auth-controller.js";
import type { CoordinatorBrowserAuthClientKey } from "./coordinator-browser-auth-app.js";
import type { DeviceAuthLinkDeps } from "./coordinator-device-auth-link.js";
import { isFreshDeviceRejoinStart } from "./coordinator-device-rejoin-start-input.js";
import { ed25519KeyId } from "./coordinator-ed25519-key-id.js";
import { verifyOwnerEnrollmentSignature } from "./coordinator-owner-enrollment-proof.js";
import {
	DESTINATION_ACTIVE,
	KNOWN_STORAGE_VERSIONS,
	PERSON_INVITATION_VERSION,
	type PersonInvitationOperations,
	personTokenDigest,
	randomText,
} from "./coordinator-person-invitation.js";
import { invitationKind } from "./coordinator-space-invitation-gate.js";
import type { CoordinatorStore } from "./coordinator-store-contract.js";

export const PERSON_INVITATION_SIGN_IN_PATH = "/v1/person-invitations/sign-ins";

/** The current browser sign-in settings. A sign-in started under other settings is unusable. */
export interface PersonSignInConfig {
	coordinatorId: string;
	issuer: string;
	revision: string;
	redirectUri: string;
}

/** Unfinished sign-ins one link can hold at once. A finished one frees its place. */
export const PERSON_SIGN_IN_LIMIT = 8;

export const INVITATIONS = "main.coordinator_person_invitations";
export const SIGN_INS = "main.coordinator_person_invitation_sign_ins";
export const PENDING = `p.${KNOWN_STORAGE_VERSIONS} AND p.state IN ('invited', 'claimed')`;

/** The link `p` can start a sign-in now. The first start and every repeat of it ask this. */
const LINK_USABLE = `${PENDING} AND p.coordinator_id = i.coordinator_id AND p.expires_at > i.now
 AND ${DESTINATION_ACTIVE}`;

const sha256 = async (value: string) =>
	Array.from(
		new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))),
		(byte) => byte.toString(16).padStart(2, "0"),
	).join("");

export const rowsOf = <T>(result: unknown) => (result as { results: T[] }).results;

/** A CTE of named bound values. */
export function input(values: Record<string, string | number | null>) {
	const names = Object.keys(values);
	return {
		cte: `input(${names.join(", ")}) AS (VALUES (${names.map(() => "?").join(", ")}))`,
		values: Object.values(values),
	};
}

export const configValues = (config: PersonSignInConfig) => ({
	coordinator_id: config.coordinatorId,
	issuer: config.issuer,
	revision: config.revision,
	redirect_uri: config.redirectUri,
});

export function clockValues(operations: PersonInvitationOperations) {
	const now = operations.storage().clock();
	return { now_ms: now, now: new Date(now).toISOString() };
}

export interface PersonSignInStart {
	token: string;
	deviceId: string;
	publicKey: string;
	deviceDisplayName: string | null;
	browserStartHash: string;
}

/**
 * Records that a device, already proven by the caller, wants to sign in with a link. A repeat of
 * the same start returns the first one while a browser can still open it, and writes nothing.
 * Null when the link or that sign-in can't be used.
 */
export async function startPersonSignIn(
	operations: PersonInvitationOperations,
	config: PersonSignInConfig,
	start: PersonSignInStart,
) {
	const { backend, ready } = operations.storage();
	if (!(await ready())) return null;
	const time = clockValues(operations);
	const bound = input({
		...configValues(config),
		...time,
		expires_at_ms: time.now_ms + AUTH_BROWSER_TXN_TTL_MS,
		sign_in_id: randomText(),
		token_digest: await personTokenDigest(start.token),
		device_id: start.deviceId,
		public_key: start.publicKey,
		fingerprint: await sha256(start.publicKey),
		display_name: start.deviceDisplayName,
		browser_start_hash: start.browserStartHash,
		row_limit: PERSON_SIGN_IN_LIMIT,
	});
	const results = await backend.batch([
		{
			sql: `WITH ${bound.cte}
INSERT INTO ${SIGN_INS} (sign_in_id, invitation_id, device_id, public_key, key_fingerprint,
 device_display_name, browser_start_hash, state, issuer, auth_config_revision, redirect_uri,
 created_at_ms, expires_at_ms)
SELECT i.sign_in_id, p.invitation_id, i.device_id, i.public_key, i.fingerprint, i.display_name,
 i.browser_start_hash, 'started', i.issuer, i.revision, i.redirect_uri, i.now_ms, i.expires_at_ms
FROM input i JOIN ${INVITATIONS} p ON p.token_digest = i.token_digest
WHERE ${LINK_USABLE}
 AND NOT EXISTS (SELECT 1 FROM ${SIGN_INS} s WHERE s.browser_start_hash = i.browser_start_hash)
 AND (SELECT count(*) FROM ${SIGN_INS} s WHERE s.invitation_id = p.invitation_id
  AND s.state IN ('started', 'pending') AND s.expires_at_ms > i.now_ms) < i.row_limit`,
			values: bound.values,
		},
		{
			sql: `WITH ${bound.cte}
SELECT s.sign_in_id, s.expires_at_ms FROM input i
JOIN ${SIGN_INS} s ON s.browser_start_hash = i.browser_start_hash
JOIN ${INVITATIONS} p ON p.invitation_id = s.invitation_id AND p.token_digest = i.token_digest
WHERE ${LINK_USABLE} AND s.state = 'started' AND s.expires_at_ms > i.now_ms
 AND s.device_id = i.device_id AND s.public_key = i.public_key
 AND s.key_fingerprint = i.fingerprint AND s.device_display_name IS i.display_name
 AND s.issuer = i.issuer AND s.auth_config_revision = i.revision
 AND s.redirect_uri = i.redirect_uri`,
			values: bound.values,
			read: true,
		},
	]);
	return rowsOf<{ sign_in_id: string; expires_at_ms: number }>(results[1])[0] ?? null;
}

/** The exact JSON message a device signs to start a sign-in. */
export function personSignInProofMessage(proof: {
	origin: string;
	token: string;
	deviceId: string;
	publicKey: string;
	keyId: string;
	deviceDisplayName: string;
	browserStartHash: string;
	timestampMs: number;
}): string {
	return JSON.stringify([
		"codemem-person-invitation-sign-in-v1",
		proof.origin,
		proof.token,
		proof.deviceId,
		proof.publicKey,
		proof.keyId,
		proof.deviceDisplayName,
		proof.browserStartHash,
		proof.timestampMs,
	]);
}

type StartDeps = Pick<
	DeviceAuthLinkDeps,
	"config" | "readRequestBytes" | "rateLimitedResponse" | "parseJsonObject"
> & {
	storeFactory(): CoordinatorStore;
	/** Verified connection address from the platform. Never a client-selected header. */
	clientAddress: CoordinatorBrowserAuthClientKey;
	/** Only `true` lets a Space invitation's link sign in. */
	spaceInvitations?: boolean;
};

const TEXT_FIELDS = [
	"token",
	"device_id",
	"public_key",
	"device_display_name",
	"browser_start_hash",
	"signature",
] as const;

function parseStart(data: Record<string, unknown> | null) {
	if (!data || data.version !== PERSON_INVITATION_VERSION) return null;
	if (Object.keys(data).length !== TEXT_FIELDS.length + 2) return null;
	if (!TEXT_FIELDS.every((name) => typeof data[name] === "string")) return null;
	const text = data as Record<(typeof TEXT_FIELDS)[number], string>;
	const timestampMs = data.timestamp_ms;
	if (
		!isAuthControllerId(text.device_id) ||
		!/^[^\p{Cc}\p{Cf}\p{Cs}]{0,128}$/u.test(text.device_display_name) ||
		!/^[a-f0-9]{64}$/u.test(text.browser_start_hash) ||
		!isFreshDeviceRejoinStart(timestampMs, Date.now())
	)
		return null;
	return { ...text, timestampMs: timestampMs as number };
}

async function deviceStart(c: HonoContext, deps: StartDeps, origin: string): Promise<Response> {
	c.header("Cache-Control", "no-store");
	c.header("Referrer-Policy", "no-referrer");
	const unavailable = () => c.json({ error: "invitation_unavailable" }, 404);
	const address = deps.clientAddress(c);
	if (!deps.config.enabled || !isAuthControllerId(address) || address.length > 128)
		return unavailable();
	const prefix = ["person-invitation:sign-in", deps.config.coordinatorId, address];
	const anonymous = deps.rateLimitedResponse(c, JSON.stringify(prefix), { authenticated: false });
	if (anonymous) return anonymous;
	if (new URL(c.req.url).origin !== origin) return unavailable();
	const raw = await deps.readRequestBytes(c, 4096);
	if (!raw) return c.json({ error: "body_too_large" }, 413);
	const start = parseStart(deps.parseJsonObject(raw));
	if (!start) return c.json({ error: "invalid_input" }, 400);
	const keyId = await ed25519KeyId(start.public_key);
	const message = personSignInProofMessage({
		origin,
		token: start.token,
		deviceId: start.device_id,
		publicKey: start.public_key,
		keyId: keyId ?? "",
		deviceDisplayName: start.device_display_name,
		browserStartHash: start.browser_start_hash,
		timestampMs: start.timestampMs,
	});
	if (!keyId || !(await verifyOwnerEnrollmentSignature(start.public_key, message, start.signature)))
		return unavailable();
	const device = deps.rateLimitedResponse(c, JSON.stringify([...prefix, keyId]), {
		authenticated: true,
	});
	if (device) return device;
	return recordStart(c, deps, start);
}

/** Records the sign-in of a device that has proven its key, when the link is served here. */
async function recordStart(
	c: HonoContext,
	deps: StartDeps,
	start: NonNullable<ReturnType<typeof parseStart>>,
): Promise<Response> {
	const unavailable = () => c.json({ error: "invitation_unavailable" }, 404);
	const store = deps.storeFactory();
	try {
		const invitations = store.personInvitations;
		if (!invitations) return unavailable();
		if (!deps.spaceInvitations) {
			const digest = await personTokenDigest(start.token);
			const kind = await invitationKind(invitations, "tokenDigest", digest);
			// As for a coordinator that doesn't serve the request.
			if (kind === "space") return c.json({ error: "not_found" }, 404);
		}
		const started = await startPersonSignIn(invitations, deps.config, {
			token: start.token,
			deviceId: start.device_id,
			publicKey: start.public_key,
			deviceDisplayName: start.device_display_name || null,
			browserStartHash: start.browser_start_hash,
		});
		return started ? c.json({ version: PERSON_INVITATION_VERSION, ...started }) : unavailable();
	} finally {
		await store.close();
	}
}

export function createPersonInvitationSignInHandler(
	deps: StartDeps,
): (c: HonoContext) => Promise<Response> {
	const origin = new URL(deps.config.redirectUri).origin;
	return async (c) => {
		try {
			return await deviceStart(c, deps, origin);
		} catch {
			return c.json({ error: "invitation_sign_in_unknown" }, 503);
		}
	};
}
