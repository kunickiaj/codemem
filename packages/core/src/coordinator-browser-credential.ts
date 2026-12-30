import { AUTH_BROWSER_TXN_TTL_MS } from "./coordinator-auth-browser-transaction-contract.js";
import {
	decodeCoordinatorAuthProof32 as decodeValue,
	encodeCoordinatorAuthProof32 as encodeBytes,
	hashCoordinatorAuthProofBytes32,
} from "./coordinator-auth-proof.js";
import { AUTH_SESSION_TTL_MS } from "./coordinator-auth-session-contract.js";

export type CookieKind =
	| "transaction"
	| "session"
	| "start"
	| "invitation_transaction"
	| "invitation_start";
declare const browserCookieSecretBrand: unique symbol;
export type BrowserCookieSecret = Readonly<{ [browserCookieSecretBrand]: true }>;

export const BROWSER_COOKIE_NAMES = Object.freeze({
	transaction: "__Host-codemem-auth-transaction",
	session: "__Host-codemem-session",
	start: "__Host-codemem-auth-start",
});
/** A person invitation's own pair, so that it never shares a cookie with an ordinary flow. */
export const INVITATION_COOKIE_NAMES = Object.freeze({
	invitation_transaction: "__Host-codemem-invitation-transaction",
	invitation_start: "__Host-codemem-invitation-start",
});
const COOKIE_NAMES: Readonly<Record<CookieKind, string>> = {
	...BROWSER_COOKIE_NAMES,
	...INVITATION_COOKIE_NAMES,
};
export const BROWSER_COOKIE_HEADER_MAX_BYTES = 8192;
const MAX_AGE_SECONDS = {
	transaction: AUTH_BROWSER_TXN_TTL_MS / 1000,
	session: AUTH_SESSION_TTL_MS / 1000,
	start: AUTH_BROWSER_TXN_TTL_MS / 1000,
	invitation_transaction: AUTH_BROWSER_TXN_TTL_MS / 1000,
	invitation_start: AUTH_BROWSER_TXN_TTL_MS / 1000,
};
/**
 * A read only checks the cookies of its own family, so that nothing in an invitation's cookies can
 * block an ordinary sign-in or link, and nothing in theirs can block an invitation.
 */
const ORDINARY_KINDS = Object.keys(BROWSER_COOKIE_NAMES) as CookieKind[];
const INVITATION_KINDS = Object.keys(INVITATION_COOKIE_NAMES) as CookieKind[];
const familyOf = (kind: CookieKind) =>
	INVITATION_KINDS.includes(kind) ? INVITATION_KINDS : ORDINARY_KINDS;
const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const COOKIE_VALUE =
	/^(?:[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]*|"[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]*")$/;
type CookieMaterial = Readonly<{
	kind: CookieKind;
	bytes: Uint8Array<ArrayBuffer>;
	encoded: string;
}>;
const secrets = new WeakMap<BrowserCookieSecret, CookieMaterial>();
type InvalidCookie = { kind: "invalid"; error: "cookie_duplicate" | "cookie_malformed" };
export type BrowserCookieReadResult =
	| { kind: "absent" }
	| InvalidCookie
	| { kind: "present"; secret: BrowserCookieSecret; cookieHash: string };

function validateKind(kind: CookieKind): void {
	if (!Object.hasOwn(COOKIE_NAMES, kind)) {
		throw new Error("auth_browser_credential_invalid_input");
	}
}

async function hashBytes(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
	try {
		return await hashCoordinatorAuthProofBytes32(bytes);
	} catch {
		throw new Error("auth_browser_credential_crypto_failed");
	}
}

function createSecret(material: CookieMaterial): BrowserCookieSecret {
	const secret = Object.freeze({}) as BrowserCookieSecret;
	secrets.set(secret, Object.freeze(material));
	return secret;
}

function cookieHeader(kind: CookieKind, value: string, maxAge: number): string {
	return `${COOKIE_NAMES[kind]}=${value}; Max-Age=${maxAge}; Path=/; Secure; HttpOnly; SameSite=Lax`;
}

export async function issueBrowserCookie(
	kind: CookieKind,
): Promise<{ secret: BrowserCookieSecret; cookieHash: string; setCookie: string }> {
	validateKind(kind);
	let bytes: Uint8Array<ArrayBuffer>;
	try {
		bytes = new Uint8Array(32);
		globalThis.crypto.getRandomValues(bytes);
	} catch {
		throw new Error("auth_browser_credential_entropy_failed");
	}
	const cookieHash = await hashBytes(bytes);
	const encoded = encodeBytes(bytes);
	return {
		secret: createSecret({ kind, bytes, encoded }),
		cookieHash,
		setCookie: cookieHeader(kind, encoded, MAX_AGE_SECONDS[kind]),
	};
}

export function clearBrowserCookie(kind: CookieKind): string {
	validateKind(kind);
	return cookieHeader(kind, "", 0);
}

/** Internal credential access only: never send this value through JSON or logs. */
export function browserCookieValue(secret: BrowserCookieSecret, expectedKind: CookieKind): string {
	validateKind(expectedKind);
	const material = secrets.get(secret);
	if (!material || material.kind !== expectedKind) {
		throw new Error("auth_browser_credential_invalid_input");
	}
	return material.encoded;
}

/** The same promotion as below, for an invitation's own pair of cookies. */
export function reissueInvitationStartCookie(secret: BrowserCookieSecret): string {
	return cookieHeader(
		"invitation_transaction",
		browserCookieValue(secret, "invitation_start"),
		MAX_AGE_SECONDS.invitation_transaction,
	);
}

/**
 * Same-value header promotion only; the secret remains start-kind. Append only after
 * Origin/CSRF checks and durable unique-binder admission commit. No one-shot or
 * freshness proof: Max-Age is a browser hint, not server-side expiry enforcement.
 */
export function reissueStartCookieAsTransaction(secret: BrowserCookieSecret): string {
	return cookieHeader(
		"transaction",
		browserCookieValue(secret, "start"),
		MAX_AGE_SECONDS.transaction,
	);
}

function trimOws(value: string): string {
	let start = 0;
	let end = value.length;
	while (start < end && (value[start] === " " || value[start] === "\t")) start++;
	while (end > start && (value[end - 1] === " " || value[end - 1] === "\t")) end--;
	return value.slice(start, end);
}

function isValidHeader(header: string): boolean {
	if (header.length > BROWSER_COOKIE_HEADER_MAX_BYTES) return false;
	for (const character of header) {
		const code = character.charCodeAt(0);
		if (code === 9) continue;
		if (code < 32 || code > 126 || code === 44) return false;
	}
	return true;
}

function knownCookieKind(name: string, family: readonly CookieKind[]): CookieKind | undefined {
	const lowerName = name.toLowerCase();
	return family.find((kind) => lowerName === COOKIE_NAMES[kind].toLowerCase());
}

function parseCookies(
	header: string,
	family: readonly CookieKind[],
): Map<CookieKind, CookieMaterial> | InvalidCookie {
	const cookies = new Map<CookieKind, CookieMaterial>();
	for (const segment of header.split(";")) {
		const pair = trimOws(segment);
		const separator = pair.indexOf("=");
		if (separator < 1) return { kind: "invalid", error: "cookie_malformed" };
		const name = pair.slice(0, separator);
		const encoded = pair.slice(separator + 1);
		if (!COOKIE_NAME.test(name) || !COOKIE_VALUE.test(encoded)) {
			return { kind: "invalid", error: "cookie_malformed" };
		}
		const kind = knownCookieKind(name, family);
		if (!kind) continue;
		if (cookies.has(kind)) return { kind: "invalid", error: "cookie_duplicate" };
		if (name !== COOKIE_NAMES[kind]) {
			return { kind: "invalid", error: "cookie_malformed" };
		}
		const bytes = decodeValue(encoded);
		if (!bytes) return { kind: "invalid", error: "cookie_malformed" };
		cookies.set(kind, { kind, bytes, encoded });
	}
	return cookies;
}

/** A present cookie is not authentication; callers must look up its hash in the store. */
export async function readBrowserCookie(
	cookieHeader: unknown,
	kind: CookieKind,
): Promise<BrowserCookieReadResult> {
	validateKind(kind);
	if (cookieHeader === null || cookieHeader === undefined) return { kind: "absent" };
	if (typeof cookieHeader !== "string") return { kind: "invalid", error: "cookie_malformed" };
	// For this ASCII-only header, string length is also its byte count.
	if (!isValidHeader(cookieHeader)) {
		return { kind: "invalid", error: "cookie_malformed" };
	}
	if (!trimOws(cookieHeader)) return { kind: "absent" };
	const cookies = parseCookies(cookieHeader, familyOf(kind));
	if (!(cookies instanceof Map)) return cookies;
	const material = cookies.get(kind);
	if (!material) return { kind: "absent" };
	const cookieHash = await hashBytes(material.bytes);
	return { kind: "present", secret: createSecret(material), cookieHash };
}
