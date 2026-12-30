import { peerAddressPath, peerAddressPathMessage } from "./address-utils.js";
import type { Database } from "./db.js";
import {
	currentPeerPin,
	DirectNoiseBusy,
	DirectNoiseNotOffered,
	DirectNoiseRejected,
	directNoiseConnectionFactory,
} from "./direct-noise-client.js";
import { BOOTSTRAP_PIN_PATH, DIRECT_NOISE_LOGICAL_ORIGIN } from "./direct-noise-upgrade.js";
import { createPeerHttpExecutor } from "./peer-http-client.js";
import { buildDirectPeerAuthHeaders } from "./sync-auth.js";
import { syncProtocolMismatch } from "./sync-capability.js";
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
 * The one way a direct sync caller reaches a peer. Every sync request goes over
 * Noise. A peer or address that can't carry it is refused, and no setting,
 * option or stored policy sends the request another way. The policy only
 * decides which refusal is reported, and whether a bootstrap grant's request
 * to be pinned goes first.
 *
 * A status counts only when it names this build's sync protocol and the peer's
 * current pin, on a stream that pin authenticated. It unlocks snapshots while
 * that pin stays current, and promotes the peer to noise_required.
 */
export interface PeerTransportOptions {
	readonly db: Database;
	readonly peerDeviceId: string;
	readonly localDeviceId: string;
	readonly keysDir?: string;
	readonly dbPath?: string;
	/** Sends the bootstrap grant's pin request. Defaults to requestJson. */
	readonly plaintext?: RequestJsonExecutor;
	/**
	 * A bootstrap grant this device still holds for the peer. The peer cannot
	 * admit this device over Noise until the grant pins it, so a plaintext
	 * request to BOOTSTRAP_PIN_PATH goes first. Its answer is never read: the
	 * status comes over Noise, where the peer proves its key and its protocol.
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
 * How long an address may take to answer for the first time in a pass. A device can wait 5 s for
 * its own database before it answers, and its listener ends a handshake after 10 s. Without this
 * limit each silent address takes the whole 60 s of a request, while other devices wait their turn.
 */
const FIRST_ANSWER_LIMIT_MS = 10_000;

/** A random wait up to baseMs doubled per attempt, never more than maxMs. */
function busyJitterMs(retry: BusyRetry, attempt: number): number {
	return Math.min(retry.maxMs, Math.random() * retry.baseMs * 2 ** (attempt - 1));
}

/**
 * What a non-busy failure becomes. Only a 404 with no busy answer before it
 * still reads as a peer without Noise.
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

type AddressState = {
	/** Whether a request to this address already completed over Noise. */
	usedNoise: boolean;
	/** The pin that the last valid status named and its stream proved. */
	statusPin: string | null;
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
 * request leaves the device, including a bootstrap grant's pin request.
 */
export function peerTransportBlocker(db: Database, peerDeviceId: string): string | null {
	if (!DIRECT_NOISE_ACTIVE) return null;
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

/** Why direct sync doesn't go to any other peer's https:// address. Shared with sync doctor. */
export function httpsAddressMessage(address: string): string {
	return `Peer address ${address} uses https://. Encrypted direct sync needs an http:// address. Save the peer's http:// address, or use a relay available to both devices.`;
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
type Sent = { result: ExecutorResult; pin: string };
type Opening = {
	/** The pin a snapshot's handshake must prove, or null for the current one. */
	statusPin: string | null;
	/** Whether this address has yet to answer in this pass. */
	firstContact: boolean;
};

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
		const blocker = peerTransportBlocker(this.options.db, this.options.peerDeviceId);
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
			usedNoise: false,
			statusPin: null,
			grantPinned: false,
		};
		this.states.set(origin, state);
		return state;
	}

	private policy() {
		return readPeerTransportPolicy(this.options.db, this.options.peerDeviceId);
	}

	/**
	 * Snapshots need an earlier status naming the pin that is current now.
	 * Returns that pin, which the snapshot's handshake must prove.
	 */
	private requireStatusPin(state: AddressState): string {
		const pin = currentPeerPin(this.options.db, this.options.peerDeviceId);
		if (!state.statusPin || state.statusPin !== pin)
			throw new PeerTransportRefused(
				"status_first: a snapshot needs a status on the same transport and pin",
			);
		return state.statusPin;
	}

	private recordStatus(state: AddressState, sent: Sent): void {
		const pin = currentPeerPin(this.options.db, this.options.peerDeviceId);
		const [status, payload] = sent.result;
		// The status counts only if the stream that carried it proved the current pin.
		const valid =
			status === 200 &&
			sent.pin === pin &&
			payload?.fingerprint === fingerprintPublicKey(pin) &&
			!syncProtocolMismatch(payload);
		state.statusPin = valid ? pin : null;
		if (valid)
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
		this.requireHttpAddress(new URL(request[1]));
		const statusPin = snapshot ? this.requireStatusPin(state) : null;
		if (this.policy() === "noise_required") await this.pinWithGrant(state, request);
		try {
			const sent = await this.overNoiseWhenFree(request, {
				statusPin,
				firstContact: !state.usedNoise,
			});
			state.usedNoise = true;
			return sent;
		} catch (error) {
			if (!(error instanceof DirectNoiseNotOffered)) throw error;
			if (state.usedNoise || this.policy() === "noise_required")
				throw new PeerTransportRefused(`noise_required: ${error.message}; plaintext refused`);
			throw new PeerTransportRefused(`legacy_not_allowed: ${error.message}`);
		}
	}

	/**
	 * A busy listener speaks Noise and is only at a cap, so it never counts as
	 * a peer without Noise. Retry it within the executor's
	 * busy budget, then fail the request with the reason. Once any attempt in
	 * this request was busy, no later answer counts as one either.
	 */
	private async overNoiseWhenFree(request: ExecutorArgs, opening: Opening): Promise<Sent> {
		const retry = { ...BUSY_RETRY, ...this.options.busyRetry };
		const timeoutS = request[2]?.timeoutS;
		const requestEnd = timeoutS === undefined ? Infinity : performance.now() + timeoutS * 1000;
		let busy: DirectNoiseBusy | null = null;
		for (let attempt = 1; ; attempt++) {
			const end = this.attemptEnd(requestEnd, busy);
			try {
				const sent = await this.overNoise(request, opening, end);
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

	/** Noise upgrades the raw HTTP/1.1 connection, so only an http:// address can carry it. */
	private requireHttpAddress({ protocol, origin }: URL): void {
		if (protocol === "http:") return;
		if (protocol !== "https:") throw new PeerTransportRefused(`unsupported_address: ${protocol}`);
		if (this.policy() === "noise_required")
			throw new PeerTransportRefused(`noise_required_https: ${noiseRequiredHttpsMessage(origin)}`);
		throw new PeerTransportRefused(`https_not_allowed: ${httpsAddressMessage(origin)}`);
	}

	/**
	 * The one request that leaves outside Noise: a signed request to be pinned,
	 * answered with the peer's pin only. It carries no sync data, and an earlier
	 * peer has no such route, so its 404 leaves the grant unused on both devices.
	 */
	private async pinWithGrant(state: AddressState, request: ExecutorArgs): Promise<void> {
		const grantId = this.options.bootstrapGrantId;
		if (!grantId || state.grantPinned) return;
		const url = `${new URL(request[1]).origin}${BOOTSTRAP_PIN_PATH}`;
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
		{ statusPin, firstContact }: Opening,
		retryEnd?: number,
	): Promise<Sent> {
		const parsed = new URL(url);
		const endpoint = endpointOf(parsed);
		const expectedPin = statusPin ?? currentPeerPin(this.options.db, this.options.peerDeviceId);
		if (!expectedPin) throw new Error("peer not pinned");
		const answerByMs = firstContact ? performance.now() + FIRST_ANSWER_LIMIT_MS : undefined;
		const factory = directNoiseConnectionFactory({
			...this.options,
			...endpoint,
			expectedPin,
			answerByMs,
		});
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
		return { result, pin };
	}
}

export function peerTransportExecutor(options: PeerTransportOptions): RequestJsonExecutor {
	// A constant of the build. Nothing at runtime turns direct Noise off.
	if (!DIRECT_NOISE_ACTIVE) {
		const plaintext = options.plaintext ?? requestJson;
		return (method, url, requestOptions) =>
			plaintext(method, url, withoutRedirects(requestOptions));
	}
	const transport = new PeerTransport(options);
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
	options: { keysDir?: string; dbPath?: string } = {},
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
	});
}
