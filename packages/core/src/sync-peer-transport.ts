import { peerAddressPath, peerAddressPathMessage } from "./address-utils.js";
import { readCoordinatorSyncConfig } from "./coordinator-sync-config.js";
import type { Database } from "./db.js";
import {
	currentPeerPin,
	DirectNoiseBusy,
	DirectNoiseNotOffered,
	DirectNoiseRejected,
	directNoiseConnectionFactory,
} from "./direct-noise-client.js";
import { DIRECT_NOISE_LOGICAL_ORIGIN } from "./direct-noise-upgrade.js";
import { createPeerHttpExecutor } from "./peer-http-client.js";
import { buildDirectPeerAuthHeaders } from "./sync-auth.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import {
	peerOperationMatches,
	type RequestJsonExecutor,
	type RequestJsonOptions,
	requestJson,
} from "./sync-http-client.js";
import {
	DIRECT_NOISE_ACTIVE,
	promotePeerToNoiseRequired,
	readPeerTransportPolicy,
} from "./sync-transport-policy.js";

/**
 * The one way a direct sync caller reaches a peer. It picks the transport
 * from the peer's stored policy, never from anything the network says:
 *
 * - noise_required: Noise only. A refused upgrade ends the request, with no
 *   plaintext retry on this or any later request.
 * - legacy_plaintext: one Noise attempt per address. If the peer does not
 *   switch, plaintext for the rest of the executor's life, when legacy is
 *   allowed. The policy is read again just before every plaintext request.
 *
 * A status counts only when it names the peer's current pin. It unlocks
 * snapshots only on the transport that carried it and only while that pin
 * stays current. A status over Noise, on a stream the current pin
 * authenticated, promotes the peer to noise_required. While direct Noise is
 * switched off this returns the plaintext executor unchanged.
 */
export interface PeerTransportOptions {
	readonly db: Database;
	readonly peerDeviceId: string;
	readonly localDeviceId: string;
	readonly keysDir?: string;
	readonly dbPath?: string;
	/** Plaintext executor for legacy peers. Defaults to requestJson. */
	readonly plaintext?: RequestJsonExecutor;
	/** Defaults to DIRECT_NOISE_ACTIVE. */
	readonly active?: boolean;
	/** Whether a legacy_plaintext peer may fall back to plaintext. Defaults to ALLOW_LEGACY_FALLBACK. */
	readonly allowLegacy?: boolean;
	/**
	 * A bootstrap grant this device still holds for the peer. The peer cannot
	 * admit this device over Noise until the grant pins it, so a pin-only
	 * plaintext status marked transport=noise1 goes first. Its answer is never
	 * read: the full status comes over Noise, where the peer proves its key.
	 */
	readonly bootstrapGrantId?: string;
	/** How a busy listener is retried. Defaults to BUSY_RETRY. */
	readonly busyRetry?: Partial<BusyRetry>;
}

/**
 * Retries for a listener that is busy: 429, 503, or a close with no answer.
 * Each wait is a random time up to baseMs doubled per attempt, capped at
 * maxMs, or the listener's whole Retry-After when that is longer. A
 * Retry-After that doesn't fit in the remaining budget ends the retries.
 *
 * totalMs is the busy budget for the whole executor, which callers create
 * once per sync pass: from the pass's first busy answer, every retry wait and
 * every attempt, across all requests and addresses, ends within 10 s, until
 * an exchange over Noise succeeds.
 * A request with its own timeoutS, such as the reachability probe's, also
 * ends its retries within that timeout. In the listener load measurement,
 * 128 devices behind one address that started a pass at the same moment all
 * finished within this budget.
 */
export interface BusyRetry {
	readonly attempts: number;
	readonly baseMs: number;
	readonly maxMs: number;
	readonly totalMs: number;
}

export const BUSY_RETRY: BusyRetry = Object.freeze({
	attempts: 8,
	baseMs: 100,
	maxMs: 2_000,
	totalMs: 10_000,
});

/**
 * Whether direct sync without Noise may run when nothing configures it: to a
 * legacy_plaintext peer whose listener answers the upgrade with a complete
 * 404, or to an https:// address. Off: a peer without direct Noise syncs
 * through the relay until it updates. The
 * sync_allow_legacy_plaintext setting turns it back on for one device, and
 * PeerTransportOptions.allowLegacy overrides both.
 */
export const ALLOW_LEGACY_FALLBACK = false;

/**
 * The configured plaintext fallback, read once per executor, so once per sync
 * pass. `config` is a config file the caller already loaded, such as one named
 * with --config. Environment overrides apply either way.
 */
export function legacyPlaintextAllowed(config?: Record<string, unknown>): boolean {
	try {
		return readCoordinatorSyncConfig(config).syncAllowLegacyPlaintext || ALLOW_LEGACY_FALLBACK;
	} catch {
		return ALLOW_LEGACY_FALLBACK;
	}
}

/** A random wait up to baseMs doubled per attempt, never more than maxMs. */
function busyJitterMs(retry: BusyRetry, attempt: number): number {
	return Math.min(retry.maxMs, Math.random() * retry.baseMs * 2 ** (attempt - 1));
}

/**
 * What a non-busy failure becomes. A rejected upgrade never leads to
 * plaintext, and neither does anything after a busy answer in the same
 * request. Only a 404 with no busy answer before it stays a fallback signal.
 */
function noBusyRetry(error: unknown, busy: DirectNoiseBusy | null): unknown {
	if (error instanceof DirectNoiseRejected)
		return new PeerTransportRefused(`noise_rejected: ${error.message}; plaintext refused`);
	if (!busy) return error;
	return new PeerTransportRefused(
		`noise_busy: peer was busy (${busyDetail(busy)}), then ${errorText(error)}; plaintext refused`,
	);
}

function spentBudget(): PeerTransportRefused {
	return new PeerTransportRefused(
		"noise_busy: the pass spent its busy budget on a busy peer; try again later",
	);
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function busyDetail(error: DirectNoiseBusy): string {
	return error.status === "closed" ? "closed with no answer" : `status ${error.status}`;
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(signal.reason);
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal?.reason);
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

type Transport = "noise" | "plaintext";

type AddressState = {
	mode: "untried" | Transport;
	/** The transport and pin of the last status that named the current pin. */
	validated: { transport: Transport; pin: string } | null;
	grantPinned: boolean;
};

/**
 * Shown when Noise is on and a peer has no saved public key that matches its
 * pinned fingerprint. Older versions could pin a peer by fingerprint alone.
 */
export const PEER_KEY_MISSING_MESSAGE =
	"peer_key_missing: No public key is saved for this peer, so it can't be reached over an encrypted connection. Import a trusted pairing payload from the peer again with `codemem sync pair --accept-file`. The payload's public key must match the pinned fingerprint.";

/**
 * Why the policy cannot reach this peer at all, or null. Checked before any
 * request leaves the device, including a bootstrap grant's pin-only status.
 */
export function peerTransportBlocker(
	db: Database,
	peerDeviceId: string,
	options: { active?: boolean } = {},
): string | null {
	if (!(options.active ?? DIRECT_NOISE_ACTIVE)) return null;
	return currentPeerPin(db, peerDeviceId) ? null : PEER_KEY_MISSING_MESSAGE;
}

export class PeerTransportRefused extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PeerTransportRefused";
	}
}

function endpointOf(url: URL) {
	const port = Number(url.port || 80);
	return { host: url.hostname.replace(/^\[|\]$/g, ""), port };
}

/**
 * Direct Noise runs only over http:// addresses, because it upgrades the raw
 * HTTP/1.1 connection. Sync to an https:// address isn't Noise, so like any
 * other direct sync without Noise it needs the plaintext fallback setting, and
 * a noise_required peer is refused there. Any other scheme is refused.
 */
type AddressScheme = "http" | "https" | "unsupported";

function addressScheme(url: string): AddressScheme {
	const protocol = new URL(url).protocol;
	if (protocol === "http:") return "http";
	if (protocol === "https:") return "https";
	return "unsupported";
}

/**
 * Codes this executor names when it refuses to sync with a peer directly,
 * that a person can act on. Longer codes come first, so a code is never read
 * as one it starts with.
 */
export const DIRECT_SYNC_REFUSAL_CODES = [
	"noise_required_https",
	"https_not_allowed",
	"address_has_path",
	"peer_key_missing",
	"legacy_not_allowed",
	"noise_required",
] as const;

export type DirectSyncRefusalCode = (typeof DIRECT_SYNC_REFUSAL_CODES)[number];

/**
 * The refusal a sync error names at any address, or null. A refusal wins over
 * an unreachable address, because it names what to fix. The code carries no
 * address or other detail, so the Viewer may show it with diagnostics hidden.
 */
export function directSyncRefusalCode(error: unknown): DirectSyncRefusalCode | null {
	if (typeof error !== "string" || !error) return null;
	return (
		DIRECT_SYNC_REFUSAL_CODES.find((code) => new RegExp(`(?:^|[\\s|])${code}:`).test(error)) ?? null
	);
}

/** Why a peer that uses encrypted direct sync is never synced at an https:// address. Shared with sync doctor. */
export function noiseRequiredHttpsMessage(address: string): string {
	return `Peer address ${address} uses https://, and this peer uses encrypted direct sync, which needs an http:// address. Save the peer's http:// address, or sync through the relay.`;
}

/** Why sync without Noise doesn't go to an https:// address. Shared with sync doctor. */
export function httpsAddressMessage(address: string): string {
	return `Peer address ${address} uses https://. Encrypted direct sync needs an http:// address. Save the peer's http:// address, or turn on sync_allow_legacy_plaintext.`;
}

/**
 * Direct sync never follows a redirect. A peer's listener never sends one, and
 * following it could carry signed sync data to another endpoint, such as from
 * https:// to http://.
 */
function withoutRedirects(options: RequestJsonOptions = {}): RequestJsonOptions {
	return { ...options, redirect: "error" };
}

/** A request's route, which the executor has checked against its operation. */
const ROUTE_SUFFIX = /\/v1\/(?:status|snapshot|ops)$/;

type ExecutorArgs = Parameters<RequestJsonExecutor>;
type ExecutorResult = Awaited<ReturnType<RequestJsonExecutor>>;
type Sent = { result: ExecutorResult; transport: Transport; pin: string | null };

class PeerTransport {
	private readonly states = new Map<string, AddressState>();
	/** The pass's busy budget: when it ends, and whether attempts are held to it now. */
	private readonly busyBudget: { end: number | undefined; open: boolean } = {
		end: undefined,
		open: false,
	};
	private readonly plaintextExecutor: RequestJsonExecutor;

	constructor(private readonly options: PeerTransportOptions) {
		this.plaintextExecutor = options.plaintext ?? requestJson;
	}

	async execute(
		method: string,
		url: string,
		requestOptions: RequestJsonOptions = {},
	): Promise<ExecutorResult> {
		const { operation, ...forwarded } = requestOptions;
		if (!peerOperationMatches(operation, method, url))
			throw new PeerTransportRefused(
				`operation_required: ${method} ${new URL(url).pathname} needs the operation of its route`,
			);
		const blocker = peerTransportBlocker(this.options.db, this.options.peerDeviceId, {
			active: true,
		});
		if (blocker) throw new PeerTransportRefused(blocker);
		const base = url.slice(0, url.length - new URL(url).search.length).replace(ROUTE_SUFFIX, "");
		if (peerAddressPath(base))
			throw new PeerTransportRefused(`address_has_path: ${peerAddressPathMessage(base)}`);
		const state = this.stateFor(new URL(url).origin);
		const request: ExecutorArgs = [method, url, forwarded];
		const sent = await this.attempt(state, request, operation === "snapshot");
		if (operation === "status") this.recordStatus(state, sent);
		return sent.result;
	}

	private stateFor(origin: string): AddressState {
		const state = this.states.get(origin) ?? {
			mode: "untried",
			validated: null,
			grantPinned: false,
		};
		this.states.set(origin, state);
		return state;
	}

	private policy() {
		return readPeerTransportPolicy(this.options.db, this.options.peerDeviceId);
	}

	/**
	 * Snapshots need a status on the same transport, naming the pin that is
	 * current now. Returns that pin, which a Noise snapshot's handshake must prove.
	 */
	private requireStatusFor(state: AddressState, transport: Transport): string {
		const pin = currentPeerPin(this.options.db, this.options.peerDeviceId);
		const validated = state.validated;
		if (!validated || validated.transport !== transport || validated.pin !== pin)
			throw new PeerTransportRefused(
				"status_first: a snapshot needs a status on the same transport and pin",
			);
		return validated.pin;
	}

	private recordStatus(state: AddressState, sent: Sent): void {
		const pin = currentPeerPin(this.options.db, this.options.peerDeviceId);
		const [status, payload] = sent.result;
		const names =
			status === 200 && pin !== null && payload?.fingerprint === fingerprintPublicKey(pin);
		// A Noise status counts only if the stream that carried it proved the current pin.
		const valid = names && (sent.transport === "plaintext" || sent.pin === pin);
		state.validated = valid && pin ? { transport: sent.transport, pin } : null;
		// Promote only for this request: over Noise, on a stream the current pin authenticated.
		if (valid && sent.transport === "noise")
			promotePeerToNoiseRequired(
				this.options.db,
				this.options.peerDeviceId,
				"authenticated_exchange",
			);
	}

	private async attempt(
		state: AddressState,
		request: ExecutorArgs,
		snapshot: boolean,
	): Promise<Sent> {
		const scheme = addressScheme(request[1]);
		if (scheme === "unsupported")
			throw new PeerTransportRefused(`unsupported_address: ${new URL(request[1]).protocol}`);
		if (scheme === "https") return this.overHttps(state, request, snapshot);
		if (state.mode === "plaintext" && this.policy() !== "noise_required")
			return this.sendPlaintext(state, request, snapshot);
		const statusPin = snapshot ? this.requireStatusFor(state, "noise") : null;
		if (this.policy() === "noise_required") await this.pinWithGrant(state, request);
		try {
			const sent = await this.overNoiseWhenFree(request, statusPin);
			state.mode = "noise";
			return sent;
		} catch (error) {
			if (!(error instanceof DirectNoiseNotOffered)) throw error;
			if (state.mode === "noise" || this.policy() === "noise_required")
				throw new PeerTransportRefused(`noise_required: ${error.message}; plaintext refused`);
			if (!(this.options.allowLegacy ?? ALLOW_LEGACY_FALLBACK))
				throw new PeerTransportRefused(`legacy_not_allowed: ${error.message}`);
			state.mode = "plaintext";
			return this.sendPlaintext(state, request, snapshot);
		}
	}

	/**
	 * A busy listener speaks Noise and is only at a cap, so it never leads to
	 * plaintext or changes this address's mode. Retry it within the executor's
	 * busy budget, then fail the request with the reason. Once any attempt in
	 * this request was busy, no later answer may lead to plaintext either.
	 */
	private async overNoiseWhenFree(request: ExecutorArgs, statusPin: string | null): Promise<Sent> {
		const retry = { ...BUSY_RETRY, ...this.options.busyRetry };
		const timeoutS = request[2]?.timeoutS;
		const requestEnd = timeoutS === undefined ? Infinity : performance.now() + timeoutS * 1000;
		let busy: DirectNoiseBusy | null = null;
		for (let attempt = 1; ; attempt++) {
			const end = this.attemptEnd(requestEnd, busy);
			try {
				const sent = await this.overNoise(request, statusPin, end);
				this.busyBudget.open = false;
				return sent;
			} catch (error) {
				// An attempt the budget cut off reports the budget, whatever the connection said.
				if (end !== undefined && performance.now() >= end) throw spentBudget();
				if (!(error instanceof DirectNoiseBusy)) throw noBusyRetry(error, busy);
				busy = error;
				await this.waitForBusy(retry, attempt, busy, { requestEnd, signal: request[2]?.signal });
			}
		}
	}

	/**
	 * When an attempt must end, or undefined for the request's own limits.
	 * Once the pass has met a busy listener, every later attempt, at this
	 * address or any other, gets only what remains of the busy budget, until
	 * an exchange over Noise succeeds. A request that was itself busy stays
	 * held to it. A spent budget refuses the attempt before it is sent.
	 */
	private attemptEnd(requestEnd: number, busy: DirectNoiseBusy | null): number | undefined {
		const { end, open } = this.busyBudget;
		if (end === undefined || !(open || busy)) return undefined;
		if (performance.now() >= end) throw spentBudget();
		return Math.min(requestEnd, end);
	}

	private startBusyBudget(retry: BusyRetry): number {
		this.busyBudget.end ??= performance.now() + retry.totalMs;
		this.busyBudget.open = true;
		return this.busyBudget.end;
	}

	private async waitForBusy(
		retry: BusyRetry,
		attempt: number,
		busy: DirectNoiseBusy,
		limits: { requestEnd: number; signal: AbortSignal | undefined },
	): Promise<void> {
		const end = Math.min(limits.requestEnd, this.startBusyBudget(retry));
		const now = performance.now();
		// A listener that asks for a longer wait than is left gets no early retry.
		const hintMs = busy.retryAfterS === undefined ? 0 : busy.retryAfterS * 1000;
		const delay = Math.max(hintMs, busyJitterMs(retry, attempt));
		if (attempt >= retry.attempts || now + delay >= end)
			throw new PeerTransportRefused(
				`noise_busy: peer still busy (${busyDetail(busy)}) after ${attempt} attempts; try again later`,
			);
		await sleep(delay, limits.signal);
	}

	/**
	 * An https:// address can't carry Noise, so it is sync without Noise: sent
	 * only while the fallback setting allows it, and never to a noise_required
	 * peer. sendPlaintext checks the policy again just before sending.
	 */
	private overHttps(state: AddressState, request: ExecutorArgs, snapshot: boolean): Promise<Sent> {
		const origin = new URL(request[1]).origin;
		if (this.policy() === "noise_required")
			throw new PeerTransportRefused(`noise_required_https: ${noiseRequiredHttpsMessage(origin)}`);
		if (!(this.options.allowLegacy ?? ALLOW_LEGACY_FALLBACK))
			throw new PeerTransportRefused(`https_not_allowed: ${httpsAddressMessage(origin)}`);
		return this.sendPlaintext(state, request, snapshot);
	}

	/** Reads the policy immediately before sending, so a promotion during an await still counts. */
	private async sendPlaintext(
		state: AddressState,
		request: ExecutorArgs,
		snapshot: boolean,
	): Promise<Sent> {
		if (this.policy() === "noise_required")
			throw new PeerTransportRefused("noise_required: plaintext refused");
		if (snapshot) this.requireStatusFor(state, "plaintext");
		const [method, url, options] = request;
		const result = await this.plaintextExecutor(method, url, withoutRedirects(options));
		return { result, transport: "plaintext", pin: null };
	}

	private async pinWithGrant(state: AddressState, request: ExecutorArgs): Promise<void> {
		const grantId = this.options.bootstrapGrantId;
		if (!grantId || state.grantPinned) return;
		const url = `${new URL(request[1]).origin}/v1/status?transport=noise1`;
		const headers = buildDirectPeerAuthHeaders({
			deviceId: this.options.localDeviceId,
			recipientId: this.options.peerDeviceId,
			method: "GET",
			url,
			bodyBytes: Buffer.alloc(0),
			keysDir: this.options.keysDir,
			dbPath: this.options.dbPath,
			bootstrapGrantId: grantId,
		});
		// The caller's cancellation and timeout bound this request too, like the one it precedes.
		const { signal, timeoutS } = request[2] ?? {};
		const [status] = await this.plaintextExecutor("GET", url, {
			headers,
			redirect: "error",
			signal,
			timeoutS,
		});
		if (status !== 200) throw new PeerTransportRefused(`bootstrap_pin_failed: status ${status}`);
		state.grantPinned = true;
	}

	/**
	 * Sends one request over Noise. The handshake must prove expectedPin: the
	 * validated status pin for a snapshot, otherwise the pin current now. The
	 * answer is dropped if that pin stopped being current while it was pending.
	 */
	/** One attempt over Noise. A retry's attempt must also end by retryEnd. */
	private async overNoise(
		[method, url, requestOptions = {}]: ExecutorArgs,
		statusPin: string | null,
		retryEnd?: number,
	): Promise<Sent> {
		const parsed = new URL(url);
		const endpoint = endpointOf(parsed);
		const expectedPin = statusPin ?? currentPeerPin(this.options.db, this.options.peerDeviceId);
		if (!expectedPin) throw new Error("peer not pinned");
		const factory = directNoiseConnectionFactory({ ...this.options, ...endpoint, expectedPin });
		const execute = createPeerHttpExecutor({
			factory,
			signal: requestOptions.signal,
			deadlineMs: retryEnd,
		});
		// The caller signed the path and query, which the logical origin keeps unchanged.
		const logical = `${DIRECT_NOISE_LOGICAL_ORIGIN}${parsed.pathname}${parsed.search}`;
		const result = await execute(method, logical, requestOptions).catch((error: unknown) => {
			throw factory.lastFailure() ?? error;
		});
		const pin = factory.authenticatedPin();
		if (pin !== expectedPin || currentPeerPin(this.options.db, this.options.peerDeviceId) !== pin)
			throw new PeerTransportRefused("peer key changed while the response was pending");
		return { result, transport: "noise", pin };
	}
}

export function peerTransportExecutor(options: PeerTransportOptions): RequestJsonExecutor {
	if (!(options.active ?? DIRECT_NOISE_ACTIVE)) {
		const plaintext = options.plaintext ?? requestJson;
		return (method, url, requestOptions) =>
			plaintext(method, url, withoutRedirects(requestOptions));
	}
	const allowLegacy = options.allowLegacy ?? legacyPlaintextAllowed();
	const transport = new PeerTransport({ ...options, allowLegacy });
	return (method, url, requestOptions) => transport.execute(method, url, requestOptions);
}

/**
 * The policy executor for a sync pass, reading this device's identity and any
 * pending bootstrap grant for the peer from the store. Every direct sync path
 * gets its executor here.
 */
export function peerTransportExecutorFor(
	db: Database,
	peerDeviceId: string,
	options: {
		keysDir?: string;
		dbPath?: string;
		directNoise?: { active?: boolean; allowLegacy?: boolean };
	} = {},
): RequestJsonExecutor {
	const local = db.prepare("SELECT device_id FROM sync_device LIMIT 1").pluck().get();
	const grant = db
		.prepare("SELECT pending_bootstrap_grant_id FROM sync_peers WHERE peer_device_id = ?")
		.pluck()
		.get(peerDeviceId);
	return peerTransportExecutor({
		db,
		peerDeviceId,
		localDeviceId: typeof local === "string" ? local : "",
		bootstrapGrantId: typeof grant === "string" && grant.trim() ? grant.trim() : undefined,
		keysDir: options.keysDir,
		dbPath: options.dbPath,
		...options.directNoise,
	});
}
