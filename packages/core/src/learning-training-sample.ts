export type TrainingMode = "off" | "on_demand" | "active" | "intensive";
type Decision = "ordinary" | "uncertain" | "replacement" | "unknown";

/** One passive selection per turn. Call only with reauthorized, complete claims.
 * The owner-keyed turn digest is stable across clients and retries. Never draw
 * again for another claim, or long packs would dominate the control sample. */
export function sampleTrainingTurn(input: {
	mode: TrainingMode;
	turnKey: string;
	decisions: readonly Decision[];
	skipped: boolean;
}) {
	const { mode, turnKey, decisions, skipped } = input;
	if (skipped || (mode !== "active" && mode !== "intensive")) return null;
	if (!/^[0-9a-f]{64}$/.test(turnKey)) return null;
	if (decisions.includes("unknown")) return null;
	const replacement = decisions.includes("replacement");
	const uncertain = decisions.includes("uncertain");
	if (!replacement && !uncertain && !decisions.includes("ordinary")) return null;
	const controlBucket = turnKey[0] === "0";
	const provenance = { mode, policy: "turn-v1", replacement, uncertain, controlBucket } as const;
	if (mode === "intensive") return { ...provenance, reason: "all", probability: 1 } as const;
	if (replacement || uncertain) {
		return { ...provenance, reason: "priority", probability: 1 } as const;
	}
	if (!controlBucket) return null;
	return { ...provenance, reason: "control", probability: 1 / 16 } as const;
}
