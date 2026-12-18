import { createHash } from "node:crypto";
import { directVitestCheckout } from "./learning-checkout-discovery.js";
import { createCheckoutEvidence } from "./learning-checkout-evidence.js";
import { beginLearningDelivery } from "./learning-delivery.js";
import { beginCheckoutComparison } from "./learning-replacement.js";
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

/** One disposable host and one pack at a time. No startup registration or provider calls. */
export async function createRecallSupervisor(
	store: PackDeliveryStore,
	root: string,
	signal: AbortSignal,
) {
	const checkout = directVitestCheckout(root, root);
	const evidence = createCheckoutEvidence();
	const delivery = beginLearningDelivery(store);
	let generation = 0;
	let pending: { session: string; ordinary: string; release: () => string | undefined } | undefined;

	function binding() {
		if (signal.aborted) return;
		const preference = delivery.preferences({ kind: "preferences" })?.adaptive;
		return preference?.enabled ? preference.binding : undefined;
	}

	const preparedBinding = binding();
	if (checkout && preparedBinding) {
		await evidence.refresh(checkout.inputs, () => checkout.discover(signal));
	}

	function snapshot() {
		pending = undefined;
		const turn = ++generation;
		const initial = binding();
		const facts = evidence.read(root);
		if (!initial || initial !== preparedBinding || !facts) return;
		const current = () =>
			generation === turn && binding() === initial && evidence.read(root) === facts;
		return (owner: PackDeliveryStore, request: Request) => {
			const { sessionID, attemptId, context, cwd } = request;
			if (owner !== store || cwd !== root || context.hostSessionId !== sessionID || !current())
				return;
			const compare = beginCheckoutComparison(store, context, attemptId);
			return (result: RetrievalLedgerWriteOutcome, artifacts: PackArtifacts) => {
				if (!result.ok || !result.value.inserted || !current()) return;
				const { attempt } = result.value;
				if (attempt.attemptId !== attemptId || attempt.sourceSessionId !== sessionID) return;
				pending = {
					session: sessionID,
					ordinary: artifacts.response.pack_text.trim(),
					release: () => {
						if (!current()) return;
						return compare(artifacts, facts, current)?.candidate.pack_text.trim();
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
