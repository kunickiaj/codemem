import type { Database } from "./db.js";
import { canonicalKeyId } from "./retired-device-aliases.js";
import { buildAuthHeaders } from "./sync-auth.js";
import { buildBaseUrl, requestJson } from "./sync-http-client.js";
import { ensureDeviceIdentity, loadRuntimeSigningPublicKey } from "./sync-identity.js";

/**
 * The nonce a fetcher signs into its coordinator request. A current coordinator
 * echoes it as `request_nonce`, so a response can be matched to this request.
 */
export interface ScopeMembershipRequest {
	nonce: string;
}

/** The device and the key that signed a request. */
export interface RequestSigner {
	deviceId: string;
	/** Null when the key has no canonical ID. Then no answer can name it. */
	keyId: string | null;
}

export interface SignedAnswer {
	status: number;
	payload: Record<string, unknown> | null;
	signer: RequestSigner;
}

export interface SigningOptions {
	keysDir?: string | null;
	dbPath?: string;
	signal?: AbortSignal;
	timeoutS?: number;
}

/** Without HTTPS anyone on the way could answer, so such an answer neither stores nor lifts. */
export function canProveAccess(baseUrl: string): boolean {
	return baseUrl.toLowerCase().startsWith("https://");
}

/** The ID under which this device stores what a coordinator says: its configured address. */
export function authorityId(remoteUrl: string | null | undefined): string {
	const remote = remoteUrl?.trim();
	if (!remote) return "local";
	try {
		return buildBaseUrl(remote);
	} catch {
		return remote;
	}
}

/** This device and the key that it signs with now. */
export function currentSigner(db: Database, keysDir?: string | null): RequestSigner | null {
	const deviceId = db.prepare("SELECT device_id FROM sync_device LIMIT 1").pluck().get();
	if (typeof deviceId !== "string") return null;
	const publicKey = loadRuntimeSigningPublicKey(db, { deviceId, keysDir: keysDir ?? undefined });
	return { deviceId, keyId: canonicalKeyId(publicKey) };
}

/** Sends a signed GET and returns the answer, whatever its status is. */
export async function askCoordinator(
	db: Database,
	url: string,
	request: ScopeMembershipRequest,
	{ keysDir, dbPath, signal, timeoutS }: SigningOptions = {},
): Promise<SignedAnswer> {
	const [deviceId] = ensureDeviceIdentity(db, { keysDir: keysDir ?? undefined });
	const signer = { deviceId, keyId: currentSigner(db, keysDir)?.keyId ?? null };
	const headers = buildAuthHeaders({
		deviceId,
		method: "GET",
		url,
		bodyBytes: Buffer.alloc(0),
		keysDir: keysDir ?? undefined,
		dbPath,
		nonce: request.nonce,
	});
	const [status, payload] = await requestJson("GET", url, {
		headers: { ...headers, "Cache-Control": "no-cache" },
		redirect: "error",
		signal,
		...(timeoutS === undefined ? {} : { timeoutS }),
	});
	return { status, payload, signer };
}

export async function signedCoordinatorGet(
	db: Database,
	url: string,
	request: ScopeMembershipRequest,
	keysDir?: string | null,
	dbPath?: string,
	options?: { allowUnavailable?: boolean; signal?: AbortSignal },
): Promise<Record<string, unknown> | null> {
	const answer = await askCoordinator(db, url, request, {
		keysDir,
		dbPath,
		signal: options?.signal,
	});
	if (options?.allowUnavailable && [404, 405, 501, 503].includes(answer.status)) return null;
	return requireSuccess(answer);
}

export function requireSuccess({ status, payload }: SignedAnswer): Record<string, unknown> | null {
	if (status < 200 || status >= 300)
		throw new Error(`Coordinator membership snapshot failed (${status})`);
	return payload;
}
