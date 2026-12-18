import { createHash } from "node:crypto";
import { directVitestCheckout } from "./learning-checkout-discovery.js";
import { createCheckoutEvidence } from "./learning-checkout-evidence.js";
import { beginLearningDelivery } from "./learning-delivery.js";
import { beginCheckoutComparison, beginWorkflowAttempt } from "./learning-replacement.js";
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
				return (pack: PackArtifacts) => evaluate(pack, () => project(pack)?.pack.pack_text.trim());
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
			return (pack: PackArtifacts, current: () => boolean) =>
				compare(pack, facts, current)?.candidate.pack_text.trim();
		},
	};
}

/** One disposable host and one pack at a time. No startup registration or provider calls. */
export async function createRecallSupervisor(
	store: PackDeliveryStore,
	root: string,
	signal: AbortSignal,
	workflow?: Workflow,
) {
	const delivery = beginLearningDelivery(store);
	let generation = 0;
	let pending: { session: string; ordinary: string; release: () => string | undefined } | undefined;

	function binding() {
		if (signal.aborted) return;
		const preference = delivery.preferences({ kind: "preferences" })?.adaptive;
		return preference?.enabled ? preference.binding : undefined;
	}

	const preparedBinding = binding();
	const replay = preparedBinding && (await prepareReplay(store, root, signal, workflow));

	function snapshot() {
		pending = undefined;
		const turn = ++generation;
		const initial = binding();
		if (!initial || initial !== preparedBinding || !replay || !replay.current()) return;
		const current = () => generation === turn && binding() === initial && replay.current();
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
						const text = compare(artifacts, current);
						return current() ? text : undefined;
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
