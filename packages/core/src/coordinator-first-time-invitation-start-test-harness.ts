/**
 * The signed start of a first-time Team invitation's second sign-in, on both coordinator stores.
 * Each case runs on an empty database: `run` gives it one.
 */
import { expect, it, vi } from "vitest";
import { CoordinatorAuthBrowserTransactions } from "./coordinator-auth-browser-transaction.js";
import {
	type AuthLinkBackend,
	AuthLinkOperations,
	type AuthLinkStatement,
} from "./coordinator-auth-link.js";
import { AUTH_LINK_PURPOSE } from "./coordinator-auth-link-contract.js";
import {
	decodeCoordinatorAuthProof32,
	encodeCoordinatorAuthProof32,
	hashCoordinatorAuthProofBytes32,
} from "./coordinator-auth-proof.js";
import {
	type Context,
	prepare,
	withPrivateStorage,
} from "./coordinator-first-time-invitation-plan-test-harness.js";
import { firstTimeInvitationReviewOperations } from "./coordinator-first-time-invitation-review.js";
import {
	cancel,
	everythingElse,
	shrink,
} from "./coordinator-first-time-invitation-review-test-harness.js";
import {
	type FirstTimeInvitationStart,
	type FirstTimeSignInProof,
	firstTimeInvitationStart,
	firstTimeSignInProofMessage,
} from "./coordinator-first-time-invitation-start.js";
import { isInvitationAttemptId } from "./coordinator-invitation-link-attempt-id.js";
import { purgeEndedInvitationAttempts } from "./coordinator-invitation-link-cleanup.js";
import { PROVIDER } from "./coordinator-oidc-test-fixtures.js";
import { newDevice, type Setup } from "./coordinator-person-invitation-sign-in-test-harness.js";
import { createInMemoryRequestRateLimiter } from "./request-rate-limit.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";

export type Run = (test: (setup: Setup) => Promise<void>) => Promise<void>;

export const ORIGIN = new URL(PROVIDER.redirectUri).origin;
export const GOOGLE = "https://accounts.google.com";
const LOOPBACK = "http://127.0.0.1:43123/codemem/auth/complete";
export const REVIEWS = "coordinator_invitation_link_reviews";
export const ATTEMPTS = "coordinator_auth_link_attempts";
export const STORE_CONFIG = {
	enabled: true,
	coordinatorId: "coordinator",
	issuer: GOOGLE,
	revision: "a".repeat(64),
	redirectUri: PROVIDER.redirectUri,
};

export interface Hooks {
	/** Runs once, just before the next read or write whose SQL has this text. */
	before?: [text: string, change: () => Promise<unknown>];
}

/** The store's own private backend, with a chance to change something just before it is used. */
function hooked(store: unknown, hooks: Hooks): AuthLinkBackend {
	const backend = (store as { accountChangeBackend: Required<AuthLinkBackend> })
		.accountChangeBackend;
	const before = async (statements: AuthLinkStatement[]) => {
		const [text, change] = hooks.before ?? [];
		if (!change || !statements.some(({ sql }) => sql.includes(String(text)))) return;
		delete hooks.before;
		await change();
	};
	return {
		...backend,
		first: async <T>(statement: AuthLinkStatement) => {
			await before([statement]);
			return backend.first<T>(statement);
		},
		readBatch: async <T>(statements: AuthLinkStatement[]) => {
			await before(statements);
			return backend.readBatch<T>(statements);
		},
		batch: async (statements: AuthLinkStatement[]) => {
			await before(statements);
			return backend.batch(statements);
		},
	};
}

/** A client's own proofs for one attempt. */
export async function proofs() {
	const startCode = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
	const code = decodeCoordinatorAuthProof32(startCode);
	if (!code) throw new Error("start code");
	const verifier = crypto.getRandomValues(new Uint8Array(32));
	return {
		startCode,
		browserStartHash: await hashCoordinatorAuthProofBytes32(code),
		runtimeVerifier: encodeCoordinatorAuthProof32(verifier),
		runtimeVerifierHash: await hashCoordinatorAuthProofBytes32(verifier),
	};
}
export type Proofs = Awaited<ReturnType<typeof proofs>>;

export function signedStart(
	context: Context,
	client: Proofs,
	changes: Partial<FirstTimeSignInProof> = {},
) {
	const proof = {
		invitationId: context.id,
		runtimeVerifierHash: client.runtimeVerifierHash,
		browserStartHash: client.browserStartHash,
		loopbackRedirect: LOOPBACK,
		timestampMs: Date.now(),
		...changes,
	};
	const message = firstTimeSignInProofMessage({
		...proof,
		origin: ORIGIN,
		coordinatorId: "coordinator",
		deviceId: context.claimant.id,
		publicKey: context.claimant.publicKey,
	});
	return { ...proof, signature: context.claimant.sign(message) };
}

export interface Session {
	context: Context;
	signIn: FirstTimeInvitationStart;
	backend: AuthLinkBackend;
	/** For building the browser steps over the same storage, while the session lasts. */
	storage: Parameters<Parameters<typeof withPrivateStorage>[1]> extends [unknown, ...infer R]
		? R
		: never;
	hooks: Hooks;
	/** Times that the in-memory start limit was spent. */
	spent: ReturnType<typeof vi.fn>;
	stage(): Promise<unknown>;
}

interface SessionOptions {
	/** False to leave the claim without a review. */
	approve?: boolean;
	allow?: boolean;
}

/** A claim, by default with a staged review, and the signed start turned on. */
export async function withStart(
	context: Context,
	use: (session: Session) => Promise<void>,
	{ approve = true, allow = true }: SessionOptions = {},
) {
	const hooks: Hooks = {};
	const store = context.setup.storeFactory();
	await withPrivateStorage(context, async (_backend, invitations, options) => {
		const backend = hooked(store, hooks);
		const reviews = firstTimeInvitationReviewOperations(hooked(store, {}), invitations, {
			...options,
			enabled: true,
		});
		const stage = async () => {
			const shown = await reviews.preview(context.request);
			if (shown.kind !== "planned") throw new Error(`refused: ${shown.reason}`);
			const { digest, replaces } = shown;
			const saved = await reviews.stage({
				...context.request,
				digest,
				replaces,
				adminDevicesUpgraded: true,
			});
			expect(saved.kind).toBe("staged");
		};
		if (approve) await stage();
		const limiter = createInMemoryRequestRateLimiter();
		const spent = vi.fn((key: string, limit: number) =>
			allow ? limiter.check(key, limit) : { allowed: false, retryAfterS: 1 },
		);
		const signIn = firstTimeInvitationStart(backend, invitations, {
			...options,
			enabled: true,
			config: STORE_CONFIG,
			limiter: { check: spent },
		});
		if (!signIn) throw new Error("sign-in is off");
		await use({ context, signIn, backend, storage: [invitations, options], hooks, spent, stage });
	}).finally(() => store.close());
}

export const session = (
	run: Run,
	use: (session: Session) => Promise<void>,
	options?: SessionOptions,
) => run(async (setup) => withStart(await prepare(setup), use, options));

/** A session whose clock the test can move. The sign-in keeps the clock that it starts with. */
export async function timed(run: Run, use: (session: Session) => Promise<void>) {
	vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
	try {
		await session(run, use);
	} finally {
		vi.useRealTimers();
	}
}

/** An unowned enrollment lets the ordinary device-claim rules accept a device. */
export async function enroll(context: Context, device: { id: string; publicKey: string }) {
	const store = context.setup.storeFactory();
	const { id: deviceId, publicKey } = device;
	const fingerprint = fingerprintPublicKey(publicKey);
	await store.enrollDevice("adopted", { deviceId, publicKey, fingerprint });
	await store.close();
}

/** A session whose claimed device is also enrolled, so that ordinary rules would take it. */
export const enrolled = (run: Run, use: (session: Session) => Promise<void>) =>
	run(async (setup) => {
		const context = await prepare(setup);
		await enroll(context, context.claimant);
		await withStart(context, use);
	});

export async function begun({ context, signIn }: Session) {
	const client = await proofs();
	const started = await signIn.start(signedStart(context, client));
	if (!("attemptId" in started)) throw new Error(`start: ${started.kind}`);
	return { client, started };
}

export const startKind = async ({ context, signIn }: Session) =>
	(await signIn.start(signedStart(context, await proofs()))).kind;

export const attempts = (context: Context) =>
	context.sql(`SELECT attempt_id, state, account_subject FROM ${ATTEMPTS}
	 WHERE substr(attempt_id, 1, 12) = 'invite-link:' ORDER BY created_at_ms, attempt_id`);
export const selectedId = async (context: Context) =>
	(await context.sql(`SELECT attempt_id FROM ${REVIEWS}`))[0]?.attempt_id ?? null;

/** Every stored row, the review included. */
const stored = async (context: Context) => ({
	reviews: await context.sql(`SELECT * FROM ${REVIEWS}`),
	rest: await everythingElse(context),
});

/** What a sign-in attempt may write. */
const OWN = new Set([ATTEMPTS, "coordinator_auth_browser_transactions"]);
export const authority = async (context: Context) =>
	Object.entries(await everythingElse(context)).filter(([table]) => !OWN.has(table));

type StoreCall = Record<string, (...args: unknown[]) => Promise<unknown>>;

async function onStore<T>(context: Context, use: (store: StoreCall) => Promise<T>) {
	const store = context.setup.storeFactory();
	try {
		return await use(store as unknown as StoreCall);
	} finally {
		await store.close();
	}
}

/** One ordinary attempt for an enrolled device, through the store's own route. */
export async function ordinaryCreate(
	context: Context,
	device: { id: string; publicKey: string },
	identityId: string,
) {
	const client = await proofs();
	const { id: deviceId, publicKey } = device;
	const fingerprint = fingerprintPublicKey(publicKey);
	const attemptId = `ordinary-${crypto.randomUUID()}`;
	const input = {
		attemptId,
		signer: { groupId: "adopted", deviceId, publicKey, fingerprint },
		runtimeVerifierHash: client.runtimeVerifierHash,
		authority: { kind: "device_claim", identityId },
		browserStartHash: client.browserStartHash,
		loopbackRedirect: LOOPBACK,
	};
	const result = await onStore(context, async (store) =>
		store.createAuthLinkAttempt?.(input, STORE_CONFIG),
	);
	const { kind, error } = result as { kind: string; error?: string };
	return { attemptId, outcome: error ?? kind };
}

/** Every ordinary operation that names an attempt. */
async function ordinaryDeviceCalls(context: Context, attemptId: string, client: Proofs) {
	const { id: deviceId, publicKey } = context.claimant;
	const fingerprint = fingerprintPublicKey(publicKey);
	const signer = { groupId: "adopted", deviceId, publicKey, fingerprint };
	const [row] = await context.sql(`SELECT identity_id FROM ${ATTEMPTS}
	 WHERE attempt_id = '${attemptId}'`);
	const identityId = String(row?.identity_id ?? "identity");
	const device = { kind: "device", signer };
	const create = {
		attemptId,
		signer,
		runtimeVerifierHash: client.runtimeVerifierHash,
		authority: { kind: "device_claim", identityId },
	};
	const finalize = {
		purpose: AUTH_LINK_PURPOSE,
		coordinatorId: "coordinator",
		attemptId,
		groupId: "adopted",
		identityId,
		deviceId,
		fingerprint,
		runtimeVerifierHash: client.runtimeVerifierHash,
		completionSecretHash: "c".repeat(64),
		signer,
	};
	const desktop = { browserStartHash: client.browserStartHash, loopbackRedirect: LOOPBACK };
	const calls: [string, unknown[]][] = [
		["createAuthLinkAttempt", [{ ...create, ...desktop }]],
		["createHeadlessAuthLinkAttempt", [{ ...create, userCodeHash: client.browserStartHash }]],
		["getAuthLinkAttemptStatus", [attemptId, device]],
		["readHeadlessAuthLinkApproval", [{ attemptId, signer }]],
		["failAuthLinkAttempt", [{ attemptId, requester: device, reason: "cancelled" }]],
		["finalizeAuthLinkAttempt", [finalize]],
	];
	return calls;
}

async function ordinaryBrowserCalls(context: Context, attemptId: string, client: Proofs) {
	const [row] = await context.sql(`SELECT browser_transaction_hash FROM ${ATTEMPTS}
	 WHERE attempt_id = '${attemptId}'`);
	const browserTransactionHash = String(row?.browser_transaction_hash ?? "c".repeat(64));
	const hash = "c".repeat(64);
	const request = { attemptId, browserTransactionHash };
	const account = { issuer: GOOGLE, subject: "subject-new" };
	const materials = {
		stateHash: hash,
		binderHash: hash,
		nonce: hash,
		pkceVerifier: hash,
		browserStartHash: client.browserStartHash,
	};
	const session = { ...request, binderHash: hash, credentialHash: hash };
	const calls: [string, unknown[]][] = [
		["getAuthLinkBrowserAttemptStatus", [request]],
		["claimAuthLinkAttempt", [request]],
		["recordAuthLinkOidcVerified", [{ ...request, account }]],
		["readAuthLinkCompletionDestination", [request]],
		["confirmAuthLinkAttempt", [{ ...request, completionSecretHash: hash }]],
		["confirmHeadlessAuthLinkAttempt", [request]],
		["readHeadlessAuthLinkDeviceName", [request]],
		["startAuthBrowserTransaction", [{ ...materials, purpose: "link", attemptId }]],
		["resolveAuthLinkBrowserTransaction", [{ attemptId, binderHash: hash }]],
		["preserveAuthLinkSessionCompletion", [session]],
		["redeemAuthLinkSessionWithBrowserTransaction", [session]],
	];
	return calls;
}

async function ordinaryAnswers(context: Context, attemptId: string, client: Proofs) {
	const calls = [
		...(await ordinaryDeviceCalls(context, attemptId, client)),
		...(await ordinaryBrowserCalls(context, attemptId, client)),
	];
	return onStore(context, async (store) => {
		const answers: Record<string, unknown> = {};
		for (const [name, args] of calls) answers[name] = await store[name]?.(...args, STORE_CONFIG);
		answers.retireAuthBrowserTransactions = await store.retireAuthBrowserTransactions?.(
			STORE_CONFIG,
			{ attemptId },
		);
		return answers;
	});
}

const INVALID = { kind: "rejected", error: "invalid_input" };

/** The same finalize proof under an ordinary ID gets past input checks, so only the ID differs. */
async function expectValidFinalizeShape(context: Context, client: Proofs) {
	const calls = await ordinaryDeviceCalls(context, "ordinary-shape-control", client);
	const [name, args] = calls.find(([call]) => call === "finalizeAuthLinkAttempt") ?? ["", []];
	const answer = await onStore(context, async (store) => store[name]?.(...args, STORE_CONFIG));
	expect(answer).toEqual({ kind: "rejected", error: "attempt_unavailable" });
}

/** Every ordinary operation refuses the ID, and the attempts stay as they were. */
export async function expectOrdinaryRefusal(context: Context, attemptId: string, client: Proofs) {
	const before = await context.sql(`SELECT * FROM ${ATTEMPTS}`);
	await expectValidFinalizeShape(context, client);
	const answers = await ordinaryAnswers(context, attemptId, client);
	for (const [name, answer] of Object.entries(answers)) {
		if (answer === null) continue;
		expect([name, answer]).toMatchObject([name, { kind: "rejected" }]);
	}
	expect(answers).toMatchObject({
		createAuthLinkAttempt: INVALID,
		createHeadlessAuthLinkAttempt: INVALID,
		claimAuthLinkAttempt: INVALID,
		finalizeAuthLinkAttempt: INVALID,
		failAuthLinkAttempt: INVALID,
		startAuthBrowserTransaction: INVALID,
		retireAuthBrowserTransactions: INVALID,
		preserveAuthLinkSessionCompletion: INVALID,
		redeemAuthLinkSessionWithBrowserTransaction: INVALID,
		getAuthLinkAttemptStatus: null,
		resolveAuthLinkBrowserTransaction: null,
	});
	expect(await context.sql(`SELECT * FROM ${ATTEMPTS}`)).toEqual(before);
}

function registerSelection(run: Run) {
	it("stays off unless both its switch and browser sign-in are on", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			const untouchable = new Proxy({} as AuthLinkBackend, {
				get: () => {
					throw new Error("touched");
				},
			});
			await withPrivateStorage(context, async (_backend, invitations) => {
				const limiter = createInMemoryRequestRateLimiter();
				const off = { config: STORE_CONFIG, limiter };
				const disabled = { enabled: true, config: { ...STORE_CONFIG, enabled: false }, limiter };
				expect(firstTimeInvitationStart(untouchable, invitations, off)).toBeNull();
				expect(firstTimeInvitationStart(untouchable, invitations, disabled)).toBeNull();
			});
		}));

	it("selects a real pending device-claim attempt and gives nothing", () =>
		session(run, async (s) => {
			const before = await authority(s.context);
			const { started } = await begun(s);
			expect(isInvitationAttemptId(started.attemptId)).toBe(true);
			expect(await selectedId(s.context)).toBe(started.attemptId);
			const [review] = await s.context.sql(`SELECT identity_id FROM ${REVIEWS}`);
			expect(
				await s.context.sql(`SELECT * FROM ${ATTEMPTS}
			 WHERE attempt_id = '${started.attemptId}'`),
			).toMatchObject([
				{
					state: "pending",
					authority_kind: "device_claim",
					identity_id: review?.identity_id,
					account_subject: null,
					device_id: s.context.claimant.id,
					public_key: s.context.claimant.publicKey,
					link_id: null,
				},
			]);
			expect(await authority(s.context)).toEqual(before);
		}));
}

function registerReplacement(run: Run) {
	it("answers an exact retry without writing or counting it again", () =>
		session(run, async (s) => {
			const start = signedStart(s.context, await proofs());
			const first = await s.signIn.start(start);
			const before = await stored(s.context);
			for (let count = 0; count < 12; count += 1)
				expect(await s.signIn.start(start)).toEqual({ ...first, kind: "existing" });
			expect(s.spent).toHaveBeenCalledTimes(1);
			expect(await stored(s.context)).toEqual(before);
		}));

	it("ends the prior attempt when a new one is selected", () =>
		session(run, async (s) => {
			const old = await begun(s);
			const next = await begun(s);
			expect(await selectedId(s.context)).toBe(next.started.attemptId);
			expect(await attempts(s.context)).toEqual(
				expect.arrayContaining([
					{ attempt_id: old.started.attemptId, state: "failed", account_subject: null },
					{ attempt_id: next.started.attemptId, state: "pending", account_subject: null },
				]),
			);
			// The old proofs can't select anything again.
			const reused = await s.signIn.start(signedStart(s.context, old.client));
			expect(reused).toEqual({ kind: "conflict" });
			expect(await selectedId(s.context)).toBe(next.started.attemptId);
		}));

	it("replaces an attempt that has run out of time", () =>
		timed(run, async (s) => {
			const old = await begun(s);
			vi.setSystemTime(Date.now() + 11 * 60_000);
			const next = await begun(s);
			expect(await selectedId(s.context)).toBe(next.started.attemptId);
			expect(await attempts(s.context)).toMatchObject([
				{ attempt_id: old.started.attemptId, state: "expired" },
				{ attempt_id: next.started.attemptId, state: "pending" },
			]);
		}));
}

const linkAccount = (context: Context) =>
	context.sql(`INSERT INTO coordinator_auth_account_links (coordinator_id, link_id, issuer,
	 subject, identity_id, attempt_id, auth_config_revision, created_at_ms, authority_kind,
	 device_claim_id) VALUES ('coordinator', 'other', '${GOOGLE}', 'subject-new',
	 'identity-elsewhere', 'other', '${"a".repeat(64)}', 1, 'device_claim', 'other')`);

/** Nothing is written and no start is spent. */
async function expectUntouched(s: Session, kind: string, start?: ReturnType<typeof signedStart>) {
	const before = await stored(s.context);
	const sent = start ?? signedStart(s.context, await proofs());
	s.spent.mockClear();
	expect(await s.signIn.start(sent)).toEqual({ kind });
	expect(s.spent).not.toHaveBeenCalled();
	expect(await stored(s.context)).toEqual(before);
}

function registerRefusals(run: Run) {
	it("writes and counts nothing before an admin approves", () =>
		session(run, (s) => expectUntouched(s, "unavailable"), { approve: false }));

	it.each<[string, (context: Context) => Promise<unknown>]>([
		["the plan shrinks", shrink],
		["the account gains an ordinary link", linkAccount],
	])("writes and counts nothing after %s", (_name, change) =>
		session(run, async (s) => {
			await change(s.context);
			await expectUntouched(s, "stale");
		}),
	);

	it("takes only a fresh signature of the claimed key over this exact start", () =>
		session(run, async (s) => {
			const client = await proofs();
			const start = signedStart(s.context, client);
			const other = newDevice(s.context.claimant.id);
			const forged = { ...start, signature: other.sign("forged") };
			const moved = { ...start, loopbackRedirect: "http://127.0.0.1:1/codemem/auth/complete" };
			const old = signedStart(s.context, client, { timestampMs: Date.now() - 3_600_000 });
			const elsewhere = signedStart(s.context, client, { invitationId: "another" });
			for (const bad of [forged, moved, old, elsewhere])
				await expectUntouched(s, "unavailable", bad);
		}));

	it("writes nothing for a key that is out of starts", () =>
		session(
			run,
			async (s) => {
				expect(await startKind(s)).toBe("try_again_later");
				expect(await attempts(s.context)).toEqual([]);
			},
			{ allow: false },
		));

	it.each<[string, (context: Context) => Promise<unknown>]>([
		["cancelled", cancel],
		[
			"past its expiry",
			async () => {
				vi.setSystemTime(Date.now() + 8 * 24 * 3_600_000);
			},
		],
	])("gives nothing for an invitation that is %s", (_name, change) =>
		timed(run, async (s) => {
			await begun(s);
			await change(s.context);
			expect(await startKind(s)).toBe("unavailable");
			expect(await attempts(s.context)).toMatchObject([{ state: "pending" }]);
		}),
	);
}

const SELECTING = `INSERT INTO ${ATTEMPTS}`;
const REPEATING = "a.runtime_verifier_hash = ?";

function registerRaces(run: Run) {
	it.each<[string, string, (s: Session) => Promise<unknown>]>([
		["the review is replaced", "conflict", (s) => s.stage()],
		["the invitation is cancelled", "unavailable", (s) => cancel(s.context)],
		["the account gains an ordinary link", "stale", (s) => linkAccount(s.context)],
	])("writes no attempt when %s just before the write", (_name, kind, change) =>
		session(run, async (s) => {
			s.hooks.before = [SELECTING, () => change(s)];
			expect(await startKind(s)).toBe(kind);
			expect(s.hooks.before).toBeUndefined();
			expect(await attempts(s.context)).toEqual([]);
		}),
	);
}

function registerRepeatRaces(run: Run) {
	it.each<[string, string, (context: Context) => Promise<unknown>]>([
		["the invitation is cancelled", "unavailable", cancel],
		["the plan shrinks", "stale", shrink],
	])("answers no existing attempt when %s before a repeat is read", (_name, kind, change) =>
		session(run, async (s) => {
			const start = signedStart(s.context, await proofs());
			expect((await s.signIn.start(start)).kind).toBe("started");
			s.hooks.before = [REPEATING, () => change(s.context)];
			expect(await s.signIn.start(start)).toEqual({ kind });
			expect(s.hooks.before).toBeUndefined();
			expect(await attempts(s.context)).toMatchObject([{ state: "pending" }]);
		}),
	);

	it("keeps the winner when another start selects first", () =>
		session(run, async (s) => {
			await begun(s);
			let winner: unknown;
			s.hooks.before = [
				SELECTING,
				async () => {
					await begun(s);
					winner = await attempts(s.context);
				},
			];
			expect(await startKind(s)).toBe("conflict");
			expect(await attempts(s.context)).toEqual(winner);
		}));
}

const limitedKeeps = async (s: Session, attemptId: string | null) => {
	const before = await stored(s.context);
	expect(await startKind(s)).toBe("try_again_later");
	expect(await selectedId(s.context)).toBe(attemptId);
	expect(await stored(s.context)).toEqual(before);
};

/** The Identity that the staged review is for. */
const reviewedIdentity = async (context: Context) =>
	String((await context.sql(`SELECT identity_id FROM ${REVIEWS}`))[0]?.identity_id);

function registerBudgets(run: Run) {
	it("keeps the selected attempt once the device's budget is spent", () =>
		enrolled(run, async (s) => {
			const identity = await reviewedIdentity(s.context);
			let live: string | null = null;
			for (let count = 0; count < 6; count += 1) live = (await begun(s)).started.attemptId;
			await limitedKeeps(s, live);
			const create = await ordinaryCreate(s.context, s.context.claimant, identity);
			expect(create.outcome).toBe("attempt_limited");
		}));

	it("shares the open-attempt budget with ordinary attempts on the same device", () =>
		enrolled(run, async (s) => {
			const identity = await reviewedIdentity(s.context);
			const create = async () =>
				(await ordinaryCreate(s.context, s.context.claimant, identity)).outcome;
			await begun(s);
			expect(await create()).toBe("created");
			expect(await create()).toBe("attempt_limited");
			// An ordinary attempt on the claimed device also outdates the review.
			await expectUntouched(s, "stale");
		}));

	it("holds off an ordinary link under another Identity only until it lapses", () =>
		timed(run, async (s) => {
			await enroll(s.context, s.context.claimant);
			await begun(s);
			const create = async () =>
				(await ordinaryCreate(s.context, s.context.claimant, "identity-own")).outcome;
			expect(await create()).toBe("attempt_unavailable");
			vi.setSystemTime(Date.now() + 11 * 60_000);
			expect(await create()).toBe("created");
		}));

	it("leaves another device and Identity in the group alone", () =>
		enrolled(run, async (s) => {
			const bystander = newDevice("device-bystander");
			await enroll(s.context, bystander);
			const create = async () =>
				(await ordinaryCreate(s.context, bystander, "identity-bystander")).outcome;
			// One of the bystander's two open slots is used before the claimant spends its own.
			expect(await create()).toBe("created");
			for (let count = 0; count < 6; count += 1) expect(await startKind(s)).toBe("started");
			expect(await startKind(s)).toBe("try_again_later");
			expect(await create()).toBe("created");
			expect(await create()).toBe("attempt_limited");
			const late = newDevice("device-late");
			await enroll(s.context, late);
			expect((await ordinaryCreate(s.context, late, "identity-late")).outcome).toBe("created");
		}));
}

/** Operations that act only on invitation attempts, over the same storage. */
function invitationOnly({ backend }: Session) {
	return {
		links: new AuthLinkOperations(backend, Date.now, isInvitationAttemptId),
		transactions: new CoordinatorAuthBrowserTransactions(backend, Date.now, isInvitationAttemptId),
	};
}

function registerNamespace(run: Run) {
	it("keeps a selected attempt from every ordinary operation", () =>
		enrolled(run, async (s) => {
			const { client, started } = await begun(s);
			await expectOrdinaryRefusal(s.context, started.attemptId, client);
		}));

	it.each(["invite-link:short", `invite-link:${"D".repeat(64)}`])(
		"refuses %s as an ordinary attempt",
		(attemptId) =>
			enrolled(run, async (s) => {
				await expectOrdinaryRefusal(s.context, attemptId, await proofs());
			}),
	);

	it("keeps an invitation browser transaction from the ordinary callback", () =>
		enrolled(run, async (s) => {
			const { client, started } = await begun(s);
			const hash = (digit: string) => digit.repeat(64);
			const input = { stateHash: hash("1"), binderHash: hash("2") };
			const materials = { ...input, nonce: hash("3"), pkceVerifier: hash("4") };
			const { browserStartHash } = client;
			const link = { purpose: "link" as const, attemptId: started.attemptId, browserStartHash };
			const { transactions } = invitationOnly(s);
			const opened = transactions.startAuthBrowserTransaction(
				{ ...materials, ...link },
				STORE_CONFIG,
			);
			expect(await opened).toMatchObject({ kind: "started" });
			await onStore(s.context, async (store) => {
				const purpose = store.readAuthBrowserTransactionPurpose?.(input, STORE_CONFIG);
				expect(await purpose).toBeNull();
				const consumed = store.consumeAuthBrowserTransaction?.(input, STORE_CONFIG);
				expect(await consumed).toMatchObject({ kind: "rejected" });
			});
		}));

	it("keeps ordinary attempts from invitation-only operations", () =>
		enrolled(run, async (s) => {
			const { claimant } = s.context;
			const { attemptId, outcome } = await ordinaryCreate(s.context, claimant, "identity-own");
			expect(outcome).toBe("created");
			const before = await stored(s.context);
			const { links, transactions } = invitationOnly(s);
			const hash = "c".repeat(64);
			const requester = { kind: "browser" as const, browserTransactionHash: hash };
			const fail = { attemptId, requester, reason: "cancelled" as const };
			expect(await links.failAuthLinkAttempt(fail, STORE_CONFIG)).toMatchObject(INVALID);
			const claim = { attemptId, browserTransactionHash: hash };
			expect(await links.claimAuthLinkAttempt(claim, STORE_CONFIG)).toMatchObject(INVALID);
			const materials = { stateHash: hash, binderHash: hash, nonce: hash, pkceVerifier: hash };
			const start = { ...materials, purpose: "link" as const, attemptId, browserStartHash: hash };
			expect(await transactions.startAuthBrowserTransaction(start, STORE_CONFIG)).toMatchObject(
				INVALID,
			);
			const retired = transactions.retireAuthBrowserTransactions(STORE_CONFIG, { attemptId });
			expect(await retired).toMatchObject(INVALID);
			expect(await stored(s.context)).toEqual(before);
		}));
}

const DAY = 24 * 3_600_000;
const maintain = (context: Context, config = STORE_CONFIG) =>
	onStore(context, async (store) => store.maintainAuthLinkAttempts?.(config));
const kept = (context: Context) =>
	context.sql(`SELECT attempt_id FROM ${ATTEMPTS} ORDER BY attempt_id`);
const ids = async (context: Context) => (await kept(context)).map((row) => String(row.attempt_id));
const reviews = async (context: Context) => (await context.sql(`SELECT * FROM ${REVIEWS}`)).length;

/** Ends every open attempt, then moves past the retention window. */
async function age(context: Context) {
	vi.setSystemTime(Date.now() + 11 * 60_000);
	await maintain(context);
	vi.setSystemTime(Date.now() + 31 * DAY);
}

/** A start on an enrolled device, under a clock that the test can move. */
async function cleanup(
	run: Run,
	use: (s: Session, selected: string) => Promise<void>,
	lifetimeMs?: number,
) {
	vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
	try {
		await run(async (setup) => {
			const context = await prepare(setup, undefined, lifetimeMs);
			await enroll(context, context.claimant);
			await withStart(context, async (s) => use(s, (await begun(s)).started.attemptId));
		});
	} finally {
		vi.useRealTimers();
	}
}

/** An ordinary attempt on the claimed device, renamed as an older release could have named it. */
async function reservedLooking({ context }: Session, attemptId: string) {
	const identity = await reviewedIdentity(context);
	const created = await ordinaryCreate(context, context.claimant, identity);
	expect(created.outcome).toBe("created");
	await context.sql(`UPDATE ${ATTEMPTS} SET attempt_id = '${attemptId}'
	 WHERE attempt_id = '${created.attemptId}'`);
}

const changed = (assignment: string) => (context: Context, id: string) =>
	context.sql(`UPDATE ${ATTEMPTS} SET ${assignment} WHERE attempt_id = '${id}'`);
const HASH = "e".repeat(64);

const LINKED = `state = 'finalized', link_id = 'link', finalized_at_ms = 1,
 account_subject = 'subject-new', browser_transaction_hash = '${HASH}',
 completion_secret_hash = '${HASH}'`;

/** Each leaves an attempt that isn't an ended one with the ID that its own columns make. */
const UNPROVEN: [string, string][] = [
	["another group", "group_id = 'another'"],
	["another device", "device_id = 'another'"],
	["another key", "public_key = 'another'"],
	["another Identity", "identity_id = 'another'"],
	["another issuer", "issuer = 'https://elsewhere.example'"],
	["another device secret", `runtime_verifier_hash = '${HASH}'`],
	["another browser secret", "browser_start_hash = NULL"],
	["another creation time", "created_at_ms = 0, expires_at_ms = 600000"],
	["a link", LINKED],
];

/** Only the invitation cleanup, over the session's hooked backend. */
const purgeOnly = ({ backend }: Session, limit = 32) =>
	purgeEndedInvitationAttempts(backend, {
		coordinatorId: "coordinator",
		now: Date.now(),
		retentionMs: 30 * DAY,
		limit,
	});

function registerCleanup(run: Run) {
	it("deletes the replaced and the selected attempt, and the review of an expired claim", () =>
		cleanup(run, async (s, replaced) => {
			const selected = (await begun(s)).started.attemptId;
			vi.setSystemTime(Date.now() + 11 * 60_000);
			const older = ["invite-link:short", `invite-link:${"d".repeat(64)}`].sort();
			for (const id of older) await reservedLooking(s, id);
			await age(s.context);
			const before = await ids(s.context);
			expect(before).toEqual(expect.arrayContaining([...older, replaced, selected]));
			expect(await maintain(s.context)).toMatchObject({ kind: "maintained", more: false });
			expect(await ids(s.context)).toEqual(
				before.filter((id) => id !== selected && id !== replaced),
			);
			expect(await reviews(s.context)).toBe(0);
		}));

	it("keeps the review of a claim that can still be approved", () =>
		cleanup(
			run,
			async (s, selected) => {
				await age(s.context);
				await maintain(s.context);
				expect(await ids(s.context)).not.toContain(selected);
				expect(await reviews(s.context)).toBe(1);
			},
			90 * DAY,
		));
}

function registerRetention(run: Run) {
	it.each<[string, (s: Session) => Promise<unknown>]>([
		["was cancelled", ({ context }) => cancel(context)],
		["had another sign-in since", begun],
		["expired", async () => vi.setSystemTime(Date.now() + 2 * DAY)],
	])("deletes an attempt whose invitation %s, once the retention window has passed", (_name, end) =>
		cleanup(run, async (s, attemptId) => {
			const created = Date.now();
			await end(s);
			vi.setSystemTime(created + 30 * DAY - 1);
			await maintain(s.context);
			expect(await ids(s.context)).toContain(attemptId);
			vi.setSystemTime(created + 30 * DAY);
			await maintain(s.context);
			expect(await ids(s.context)).not.toContain(attemptId);
		}),
	);

	it("isn't held up by older rows that it keeps, however many", () =>
		cleanup(run, async (s, attemptId) => {
			const columns = `coordinator_id, identity_id, group_id, public_key, fingerprint,
			 authority_kind, issuer, auth_config_revision, loopback_redirect`;
			// Each on a device of its own, because one device gets only a few attempts.
			await s.context.sql(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 300)
			 INSERT INTO ${ATTEMPTS} (${columns}, device_id, attempt_id, runtime_verifier_hash, state,
			  created_at_ms, expires_at_ms)
			 SELECT ${columns}, 'older-' || i, 'invite-link:' || printf('%064x', i), printf('%064x', i), 'expired',
			  created_at_ms - 1000, expires_at_ms - 1000
			 FROM ${ATTEMPTS}, n WHERE attempt_id = '${attemptId}'`);
			await age(s.context);
			expect(await purgeOnly(s, 1)).toBe(1);
			expect(await ids(s.context)).not.toContain(attemptId);
			expect(await attempts(s.context)).toHaveLength(300);
		}));

	it.each(UNPROVEN)("keeps an attempt with %s", (_name, assignment) =>
		cleanup(run, async (s, selected) => {
			// Ended first, so that only the changed evidence can keep it.
			await changed("state = 'expired'")(s.context, selected);
			await changed(assignment)(s.context, selected);
			vi.setSystemTime(Date.now() + 31 * DAY);
			// The ordinary expiry scrubs a subject, so only the invitation cleanup runs here.
			expect(await purgeOnly(s)).toBe(0);
			expect(await ids(s.context)).toContain(selected);
			expect(await reviews(s.context)).toBe(1);
		}),
	);
}

function registerCleanupFailures(run: Run) {
	it.each<[string, string, string]>([
		["the attempt gets a link", LINKED, "no"],
		["the batch fails", "", "fail"],
	])("deletes nothing when %s before the delete", (_name, assignment, failure) =>
		cleanup(run, async (s, selected) => {
			await age(s.context);
			const batch = s.backend.batch.bind(s.backend);
			const forced = { sql: "SELECT json_extract('{}', 'forced')", values: [] };
			const backend =
				failure === "fail"
					? { ...s.backend, batch: (all: AuthLinkStatement[]) => batch([...all, forced]) }
					: s.backend;
			if (assignment)
				s.hooks.before = [
					"AS a WHERE a.attempt_id = ?",
					() => changed(assignment)(s.context, selected),
				];
			const outcome = purgeOnly({ ...s, backend });
			if (failure === "fail") await expect(outcome).rejects.toThrow();
			else expect(await outcome).toBe(0);
			expect(await ids(s.context)).toContain(selected);
			expect(await reviews(s.context)).toBe(1);
		}),
	);

	it("leaves invitation attempts where the review storage was altered", () =>
		cleanup(run, async (s, selected) => {
			await s.context.sql(`CREATE INDEX altered ON ${REVIEWS} (identity_id)`);
			try {
				vi.setSystemTime(Date.now() + 11 * 60_000);
				expect(await maintain(s.context)).toMatchObject({ processedCount: 1 });
				vi.setSystemTime(Date.now() + 31 * DAY);
				expect(await maintain(s.context)).toMatchObject({ kind: "maintained" });
				expect(await ids(s.context)).toContain(selected);
			} finally {
				await s.context.sql("DROP INDEX altered");
			}
		}));
}

export function registerFirstTimeInvitationStartTests(run: Run) {
	registerSelection(run);
	registerReplacement(run);
	registerRefusals(run);
	registerRaces(run);
	registerRepeatRaces(run);
	registerBudgets(run);
	registerNamespace(run);
	registerCleanup(run);
	registerRetention(run);
	registerCleanupFailures(run);
}
