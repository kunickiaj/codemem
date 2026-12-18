import { createHash } from "node:crypto";
import { directVitestCheckout } from "./learning-checkout-discovery.js";
import { createCheckoutEvidence } from "./learning-checkout-evidence.js";
import { beginLearningDelivery } from "./learning-delivery.js";
import {
	beginCheckoutComparison,
	beginWorkflowAttempt,
	type WorkflowProjection,
} from "./learning-replacement.js";
import type { LearningMaintenanceClock } from "./learning-shadow-maintenance.js";
import { prepareWorkflowReplay } from "./learning-workflow-replay.js";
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
			const compare = beginCheckoutComparison(store, context, attemptId);
			return (pack: PackArtifacts, current: () => boolean) => {
				const result = compare(pack, facts, current);
				if (result) return { pack: result.candidate };
			};
		},
	};
}

async function prepareHost(
	store: PackDeliveryStore,
	root: string,
	signal: AbortSignal,
	schedule: Schedule,
	workflow?: Workflow,
) {
	const delivery = beginLearningDelivery(store);

	function binding() {
		if (signal.aborted || !store.db.open) return;
		const preference = delivery.preferences({ kind: "preferences" })?.adaptive;
		return preference?.enabled ? preference.binding : undefined;
	}

	const preparedBinding = binding();
	const pin = workflow && { ...workflow };
	const lifetime = pin ? AbortSignal.any([signal, pin.grant]) : signal;
	let prepared = preparedBinding && (await prepareReplay(store, root, lifetime, pin));

	if (pin && prepared && !lifetime.aborted) {
		const renewAfterMs = 45_000;
		let cancel = schedule(renewAfterMs, renew);
		lifetime.addEventListener("abort", () => cancel(), { once: true });

		async function renew() {
			try {
				if (lifetime.aborted || binding() !== preparedBinding) {
					prepared = undefined;
					return;
				}
				const next = await prepareReplay(store, root, lifetime, pin);
				if (next && !lifetime.aborted && binding() === preparedBinding) {
					prepared = next;
					cancel = schedule(renewAfterMs, renew);
					return;
				}
			} catch {
				// A closed store or unavailable checkout retires this pilot.
			}
			prepared = undefined;
		}
	}

	return () => {
		if (prepared && !lifetime.aborted && binding() === preparedBinding) return prepared;
	};
}

/** Only a live suppression grant permits replacement. Verified supplements preserve ordinary recall. */
export function permittedRecallText(
	projection: WorkflowProjection | { pack: { pack_text: string }; candidate?: never } | undefined,
	suppression?: AbortSignal,
) {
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
	const read = await prepareHost(store, root, signal, schedule, workflow);
	let generation = 0;
	let pending: { session: string; ordinary: string; release: () => string | undefined } | undefined;

	function snapshot() {
		pending = undefined;
		const turn = ++generation;
		// A renewal can only serve future requests. Never extend an in-flight turn.
		const replay = read();
		if (!replay?.current()) return;
		const current = () => generation === turn && !!read() && replay.current();
		return (owner: PackDeliveryStore, request: Request) => {
			const { sessionID, attemptId, context, cwd } = request;
			if (owner !== store || cwd !== root || context.hostSessionId !== sessionID || !current())
				return;
			const compare = replay.bind(request);
			return (result: RetrievalLedgerWriteOutcome, artifacts: PackArtifacts) => {
				if (!result.ok || !result.value.inserted || !current()) return;
				const { attempt } = result.value;
				if (attempt.attemptId !== attemptId || attempt.sourceSessionId !== sessionID) return;
				pending = {
					session: sessionID,
					ordinary: artifacts.response.pack_text.trim(),
					release: () => {
						if (!current()) return;
						const projection = compare(artifacts, current);
						if (current()) return permittedRecallText(projection, suppression);
					},
				};
			};
		};
	}

	function select(session: string) {
		const turn = pending;
		pending = undefined;
		if (!turn || turn.session !== session) return;
		let consumed = false;
		return {
			ordinary: turn.ordinary,
			release(digest: string | undefined) {
				if (consumed) return;
				consumed = true;
				if (digest !== ordinaryDigest(turn.ordinary)) return;
				try {
					return turn.release();
				} catch {
					// Lost ownership or unavailable evidence leaves ordinary recall intact.
					return;
				}
			},
		};
	}
	return { snapshot, select };
}
