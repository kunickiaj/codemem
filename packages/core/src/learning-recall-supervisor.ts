import { createHash } from "node:crypto";
import { pinLaunchCheckout } from "./learning-branch-snapshots.js";
import { directVitestCheckout } from "./learning-checkout-discovery.js";
import { createCheckoutEvidence } from "./learning-checkout-evidence.js";
import { beginLearningDelivery } from "./learning-delivery.js";
import {
	beginCheckoutComparison,
	beginWorkflowAttempt,
	type WorkflowProjection,
} from "./learning-replacement.js";
import type { LearningMaintenanceClock } from "./learning-shadow-maintenance.js";
import type { TurnHost } from "./learning-turn-host.js";
import { prepareLocalWorkflowShadow, prepareWorkflowReplay } from "./learning-workflow-replay.js";
import type { PackArtifacts, PackAssemblyRequest } from "./pack.js";
import type { PackDeliveryStore } from "./pack-worker/pack-delivery-proof.js";
import type { RetrievalLedgerWriteOutcome } from "./retrieval-ledger.js";

type Request = {
	sessionID: string;
	attemptId: string;
	cwd: string;
	context: NonNullable<PackAssemblyRequest["automaticContext"]>;
};

function ordinaryDigest(text: string) {
	return createHash("sha256").update(`[codemem context]\n${text}`).digest("hex");
}

function insertedAttempt(
	result: RetrievalLedgerWriteOutcome,
	attemptId: string,
	sessionID: string,
) {
	if (!result.ok || !result.value.inserted) return false;
	const { attempt } = result.value;
	return attempt.attemptId === attemptId && attempt.sourceSessionId === sessionID;
}

type ShadowProof = { attemptId: string; comparisonId: string; proofId: string };
type ShadowObserver = (event: ShadowProof) => void | Promise<void>;

async function notifyShadow(observe: ShadowObserver, event: ShadowProof) {
	try {
		await observe(event);
	} catch {
		// An optional observer must not interrupt ordinary delivery or trigger retries.
	}
}

/** The owner supplies the checkout before any Viewer request. Only proof metadata
 * leaves this callback, never a pack or authority to replace ordinary recall. */
export async function prepareViewerWorkflowShadow(
	store: PackDeliveryStore,
	pin: Parameters<typeof prepareLocalWorkflowShadow>[1],
	observe: ShadowObserver,
) {
	const { root, repository, signal } = pin;
	const project = await prepareLocalWorkflowShadow(store, pin);
	if (!project) return;
	return function snapshot() {
		if (signal.aborted) return;
		return (owner: PackDeliveryStore, { context, sessionID, attemptId, cwd }: Request) => {
			if (owner !== store || cwd !== root || context.hostSessionId !== sessionID || signal.aborted)
				return;
			const evaluate = beginWorkflowAttempt(store, context, attemptId, repository, "shadow");
			let consumed = false;
			return (result: RetrievalLedgerWriteOutcome, pack: PackArtifacts) => {
				if (consumed || signal.aborted) return;
				consumed = true;
				if (!insertedAttempt(result, attemptId, sessionID)) return;
				const projection = evaluate(pack, (retained) => project(pack, retained));
				const candidate = projection?.candidate;
				if (candidate?.action === "successor" && !signal.aborted) {
					void notifyShadow(observe, {
						attemptId,
						comparisonId: candidate.id,
						proofId: candidate.proofId,
					});
				}
			};
		};
	};
}

type Workflow = Omit<Parameters<typeof prepareWorkflowReplay>[1], "root" | "signal">;
type Schedule = LearningMaintenanceClock["schedule"];

const scheduleRenewal: Schedule = (delay, job) => {
	const timer = setTimeout(() => void job(), delay);
	timer.unref();
	return () => clearTimeout(timer);
};

async function prepareReplay(
	store: PackDeliveryStore,
	root: string,
	signal: AbortSignal,
	workflow?: Workflow,
) {
	if (workflow) {
		const pin = { ...workflow, root, signal };
		const project = await prepareWorkflowReplay(store, pin);
		if (!project) return;
		return {
			current: () => !pin.grant.aborted,
			bind({ context, attemptId }: Request) {
				const evaluate = beginWorkflowAttempt(store, context, attemptId, pin.repository);
				return (pack: PackArtifacts) => evaluate(pack, () => project(pack));
			},
		};
	}
	const checkout = directVitestCheckout(root, root);
	if (!checkout) return;
	const evidence = createCheckoutEvidence();
	const facts = await evidence.refresh(checkout.inputs, () => checkout.discover(signal));
	if (!facts) return;
	return {
		current: () => evidence.read(root) === facts,
		bind({ context, attemptId }: Request) {
			const compare = beginCheckoutComparison(store, context, attemptId, "release");
			return (pack: PackArtifacts, current: () => boolean) => {
				const result = compare(pack, facts, current);
				if (result) return { pack: result.candidate };
			};
		},
	};
}

function correctionBinding(store: PackDeliveryStore) {
	if (!store.db.open || !store.hasCurrentIdentity()) return;
	const preference = beginLearningDelivery(store).preferences({ kind: "preferences" })?.adaptive;
	if (!preference?.enabled) return;
	const permission = preference.corrections;
	return permission?.enabled ? permission.binding : undefined;
}

type SavedPermission = { binding: string; retire: () => void; released?: TurnHost["released"] };

function hostBinding(store: PackDeliveryStore, signal: AbortSignal, permission?: SavedPermission) {
	const delivery = beginLearningDelivery(store);
	return () => {
		try {
			if (signal.aborted) return;
			if (permission) {
				if (correctionBinding(store) === permission.binding) return permission.binding;
				permission.retire();
				return;
			}
			if (!store.db.open || !store.hasCurrentIdentity()) return;
			const preference = delivery.preferences({ kind: "preferences" })?.adaptive;
			return preference?.enabled ? preference.binding : undefined;
		} catch {
			// An unavailable owner or preference leaves the ordinary pack in place.
			permission?.retire();
			return;
		}
	};
}

async function prepareHost(
	store: PackDeliveryStore,
	root: string,
	signal: AbortSignal,
	schedule: Schedule,
	workflow?: Workflow,
	{
		prepare = prepareReplay,
		retryMissing = false,
		permission,
	}: {
		prepare?: typeof prepareReplay;
		retryMissing?: boolean;
		permission?: SavedPermission;
	} = {},
) {
	const binding = hostBinding(store, signal, permission);
	const preparedBinding = binding();
	const pin = workflow && { ...workflow };
	const lifetime = pin ? AbortSignal.any([signal, pin.grant]) : signal;
	let prepared = preparedBinding && (await prepare(store, root, lifetime, pin));

	let activeBinding = preparedBinding;
	let revision = 0;
	let cancel: (() => void) | undefined;
	lifetime.addEventListener("abort", () => cancel?.(), { once: true });

	function scheduleNext() {
		if (lifetime.aborted || !activeBinding || (!prepared && !retryMissing)) return;
		const attempt = revision;
		cancel = schedule(45_000, async () => {
			if (attempt !== revision || lifetime.aborted) return;
			cancel = undefined;
			if (!activeBinding || binding() !== activeBinding) {
				prepared = undefined;
				return;
			}
			const next = await prepare(store, root, lifetime, pin).catch(() => undefined);
			// An intervening Viewer refresh owns both the evidence and its timer.
			if (attempt !== revision || lifetime.aborted) return;
			if (binding() !== activeBinding) {
				prepared = undefined;
				return;
			}
			prepared = next;
			scheduleNext();
		});
	}
	scheduleNext();

	// A workflow grant pins its original generation. Only local checkout facts
	// can be prepared again after the host observes a preference change.
	async function refresh(owner: PackDeliveryStore) {
		if (owner !== store || pin) return;
		const attempt = ++revision;
		cancel?.();
		cancel = undefined;
		prepared = undefined;
		const nextBinding = binding();
		if (!nextBinding) return;
		const next = await prepare(store, root, lifetime);
		if (attempt !== revision || binding() !== nextBinding) return;
		activeBinding = nextBinding;
		prepared = next;
		scheduleNext();
	}
	function read() {
		if (prepared && !lifetime.aborted && binding() === activeBinding) return prepared;
	}
	return { read, refresh };
}

type Projection = (WorkflowProjection | { pack: { pack_text: string }; candidate?: never }) & {
	onRelease?: () => void;
};

/** Only a live suppression grant permits replacement. Verified supplements preserve ordinary recall. */
export function permittedRecallText(projection: Projection | undefined, suppression?: AbortSignal) {
	if (!projection) return;
	if (projection.candidate?.action !== "supplement" && suppression?.aborted !== false) return;
	return projection.pack.pack_text.trim();
}

/** One disposable host and one pack at a time. No startup registration or provider calls. */
export async function createRecallSupervisor(
	store: PackDeliveryStore,
	root: string,
	signal: AbortSignal,
	workflow?: Workflow,
	{
		schedule = scheduleRenewal,
		suppression,
	}: { schedule?: Schedule; suppression?: AbortSignal } = {},
) {
	const { read, refresh } = await prepareHost(store, root, signal, schedule, workflow);
	return { ...releaseChannel(store, root, read, suppression), refresh };
}

async function discoverLocalReplay(
	store: PackDeliveryStore,
	root: string,
	signal: AbortSignal,
	released?: TurnHost["released"],
) {
	const pin = await pinLaunchCheckout(root, signal);
	if (!pin) return;
	const project = await prepareLocalWorkflowShadow(store, pin);
	if (!project || signal.aborted) return;
	return {
		current: project.current,
		bind({ context, attemptId }: Request) {
			const evaluate = beginWorkflowAttempt(store, context, attemptId, pin.repository);
			return (pack: PackArtifacts) => {
				const result = evaluate(pack, () => project(pack));
				if (!result || !released) return result;
				return { ...result, onRelease: () => released(attemptId, result) };
			};
		},
	};
}

/** Explicit host only. A comparison grant never substitutes for suppression permission. */
export async function prepareLocalWorkflowRelease(
	store: PackDeliveryStore,
	root: string,
	{
		signal,
		suppression,
		schedule = scheduleRenewal,
		permission,
	}: {
		signal: AbortSignal;
		suppression: AbortSignal;
		schedule?: Schedule;
		permission?: SavedPermission;
	},
) {
	const lifetime = AbortSignal.any([signal, suppression]);
	if (lifetime.aborted) return;
	const { read, refresh } = await prepareHost(store, root, lifetime, schedule, undefined, {
		prepare: (owner, directory, lifetime) =>
			discoverLocalReplay(owner, directory, lifetime, permission?.released),
		retryMissing: true,
		permission,
	});
	return {
		...releaseChannel(store, root, read, suppression, { requireCurrentSelection: true }),
		refresh,
	};
}

/** A saved grant owns exactly one host generation, including any in-flight turn. */
export function createGrantedRecallHost(
	store: PackDeliveryStore,
	root: string,
	signal: AbortSignal,
	released?: TurnHost["released"],
) {
	if (signal.aborted) return;
	const binding = correctionBinding(store);
	if (!binding) return;
	const grant = new AbortController();
	const lifetime = AbortSignal.any([signal, grant.signal]);
	const retire = () => grant.abort();
	const host = createLocalRecallHost(store, root, {
		signal: lifetime,
		suppression: grant.signal,
		permission: { binding, retire, released },
	});
	return { snapshot: host.snapshot, start: host.start, signal: lifetime, retire };
}

/** The host receives a one-shot release function, never the ordinary pack or the store. */
export function createLocalRecallHost(
	store: PackDeliveryStore,
	root: string,
	{
		signal,
		suppression,
		permission,
	}: { signal: AbortSignal; suppression: AbortSignal; permission?: SavedPermission },
) {
	const lifetime = AbortSignal.any([signal, suppression]);
	let preparation: ReturnType<typeof prepareLocalWorkflowRelease> | undefined;
	let active: Awaited<ReturnType<typeof prepareLocalWorkflowRelease>>;

	async function start() {
		if (lifetime.aborted || preparation) return;
		preparation = prepareLocalWorkflowRelease(store, root, {
			signal: lifetime,
			suppression,
			permission,
		});
		const prepared = await preparation;
		if (!prepared || lifetime.aborted) return;
		active = prepared;
		return (session: string, attemptId: string, digest: string) => {
			if (!attemptId || lifetime.aborted) return;
			return active?.select(session, attemptId)?.release(digest);
		};
	}
	async function refresh(owner: PackDeliveryStore) {
		if (owner !== store || lifetime.aborted || !preparation) return;
		const prepared = await preparation;
		if (!lifetime.aborted) await prepared?.refresh(owner);
	}
	lifetime.addEventListener(
		"abort",
		() => {
			active = undefined;
		},
		{ once: true },
	);
	return { start, refresh, snapshot: () => active?.snapshot() };
}

function releaseChannel(
	store: PackDeliveryStore,
	root: string,
	read: Awaited<ReturnType<typeof prepareHost>>["read"],
	suppression?: AbortSignal,
	{ requireCurrentSelection = false } = {},
) {
	let generation = 0;
	let pending:
		| {
				session: string;
				attemptId: string;
				ordinary: string;
				current: () => boolean;
				project: () => Projection | undefined;
		  }
		| undefined;
	const releases = trackReleases(suppression);

	function snapshot() {
		pending = undefined;
		const turn = ++generation;
		// A renewal can only serve future requests. Never extend an in-flight turn.
		const replay = read();
		if (!replay?.current()) return;
		const current = () => generation === turn && read() === replay && replay.current();
		return (owner: PackDeliveryStore, request: Request) => {
			const { sessionID, attemptId, context, cwd } = request;
			if (owner !== store || cwd !== root || context.hostSessionId !== sessionID || !current())
				return;
			const compare = replay.bind(request);
			return (result: RetrievalLedgerWriteOutcome, artifacts: PackArtifacts) => {
				if (!insertedAttempt(result, attemptId, sessionID) || !current()) return;
				pending = {
					session: sessionID,
					attemptId,
					current,
					ordinary: artifacts.response.pack_text.trim(),
					project: () => {
						if (!current()) return;
						const projection = compare(artifacts, current);
						if (current()) return projection;
					},
				};
			};
		};
	}

	function select(session: string, attemptId?: string) {
		const turn = pending;
		pending = undefined;
		if (!turn || turn.session !== session) return;
		if (attemptId !== undefined && turn.attemptId !== attemptId) return;
		if (requireCurrentSelection && !turn.current()) return;
		return releases.select(turn.ordinary, turn.project);
	}
	return { snapshot, select, diagnostics: releases.diagnostics };
}

function trackReleases(suppression?: AbortSignal) {
	const counts = {
		selected: 0,
		digestMismatch: 0,
		unavailable: 0,
		suppressionDenied: 0,
		replacement: 0,
		supplement: 0,
	};

	function release(project: () => Projection | undefined) {
		try {
			const projection = project();
			const text = permittedRecallText(projection, suppression);
			if (text && projection?.onRelease) {
				try {
					projection.onRelease();
				} catch {
					// Training cannot prevent an authorized correction.
				}
			}
			if (!projection) counts.unavailable++;
			else if (text === undefined) counts.suppressionDenied++;
			else if (projection.candidate?.action === "supplement") counts.supplement++;
			else counts.replacement++;
			return text;
		} catch {
			// Lost ownership or unavailable evidence leaves ordinary recall intact.
			counts.unavailable++;
			return;
		}
	}

	function select(ordinary: string, project: () => Projection | undefined) {
		counts.selected++;
		let consumed = false;
		return {
			ordinary,
			release(digest: string | undefined) {
				if (consumed) return;
				consumed = true;
				if (digest !== ordinaryDigest(ordinary)) {
					counts.digestMismatch++;
					return;
				}
				return release(project);
			},
		};
	}
	return { select, diagnostics: () => ({ ...counts }) };
}
