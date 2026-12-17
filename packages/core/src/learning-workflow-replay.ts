import { beginLearningAccess } from "./learning-access.js";
import { readLearningBranchHistory } from "./learning-branch-snapshots.js";
import { workflowSuccessor } from "./learning-comparison-verification.js";
import { isComparisonPilotStore } from "./learning-pilot-store.js";
import {
	buildLearningShadowPack,
	type LearningShadowPackSnapshot,
} from "./learning-shadow-pack.js";
import type { PackArtifacts } from "./pack.js";
import type { PackDeliveryStore } from "./pack-worker/pack-delivery-proof.js";

type Pin = Parameters<typeof readLearningBranchHistory>[0];
type Request = Pin & { grant: AbortSignal; preferenceVersion: number };
type Reads = Parameters<typeof workflowSuccessor>[2];
type Memory = NonNullable<ReturnType<Reads["memory"]>>;
type Mapping = LearningShadowPackSnapshot["memories"][number];

function mapping(
	row: Memory,
	sections: Mapping["sections"],
	role: "successor" | "retained",
): Mapping {
	const current =
		role === "successor"
			? {
					kind: "note",
					title: row.body_text,
					body_text: "",
					confidence: 0,
					narrative: null,
					facts: null,
					created_at: "",
					metadata: {},
				}
			: {
					kind: row.kind,
					title: row.title,
					body_text: row.body_text,
					confidence: row.confidence ?? 0,
					narrative: row.narrative,
					facts: row.facts,
					created_at: row.created_at,
					metadata: {},
				};
	return {
		type: "ordinary",
		id: row.id,
		memoryImportKey: row.import_key,
		memoryRev: row.rev,
		sections,
		current,
	};
}

function ordinaryRows(baseline: PackArtifacts, read: Reads) {
	const rows: Memory[] = [];
	for (const item of baseline.response.items) {
		if (item.compressed_ids?.length || item.duplicate_ids?.length) return null;
		const row = read.memory(item.id);
		if (!row || row.tracked || row.title !== item.title || row.body_text !== item.body) return null;
		if (!baseline.response.rendered_items?.some((rendered) => rendered.id === row.id)) return null;
		rows.push(row);
	}
	return rows;
}

function render(
	baseline: PackArtifacts,
	request: Request,
	rows: Memory[],
	seed: Memory,
	next: Memory,
	action: NonNullable<ReturnType<typeof workflowSuccessor>>["action"],
) {
	const { sections } = baseline.trace.assembly;
	const memories = rows.map((row) => {
		const positions = (["summary", "timeline", "observations"] as const).filter((section) =>
			sections[section].includes(row.id),
		);
		if (row.id === seed.id && action !== "supplement") return mapping(next, positions, "successor");
		return mapping(row, positions, "retained");
	});
	if (action === "supplement") memories.push(mapping(next, ["observations"], "successor"));
	const pack = buildLearningShadowPack(baseline, {
		memories,
		rendering: { compressionMode: "off" },
		learning: {
			context: {
				projectKey: request.repository,
				branch: request.branch,
				at: new Date().toISOString(),
			},
			sources: [],
			decisions: [],
		},
	});
	if (!pack?.item_ids.includes(next.id)) return null;
	if (action !== "supplement" && pack.pack_text.includes(seed.body_text)) return null;
	const budget = baseline.response.metrics.token_budget;
	if (budget !== null && pack.pack_tokens > budget) return null;
	const emitted = pack.rendered_items.find((item) => item.id === next.id);
	if (
		!emitted?.spans.some(({ start, end }) =>
			pack.pack_text.slice(start, end).includes(next.body_text),
		)
	)
		return null;
	// A larger replacement must not evict or truncate another passage, including rationale.
	for (const item of baseline.response.rendered_items ?? []) {
		if (
			(action === "supplement" || item.id !== seed.id) &&
			!pack.rendered_items.some((row) => row.id === item.id && row.fingerprint === item.fingerprint)
		)
			return null;
	}
	return pack;
}

/** Supervised synthetic replay only. Require one unambiguous whole-fact change
 * and leave compound observations, compressed groups and tracked claims alone. */
export async function replayWorkflowSuccessor(
	store: PackDeliveryStore,
	baseline: PackArtifacts,
	runtime: Request,
) {
	if (
		!isComparisonPilotStore(store) ||
		store.db.inTransaction ||
		!baseline.response.rendered_items?.length
	)
		return null;
	const request = { ...runtime, signal: AbortSignal.any([runtime.signal, runtime.grant]) };
	if (request.signal.aborted || baseline.response.items.length > 32) return null;
	const history = await readLearningBranchHistory(request);
	if (!history || request.signal.aborted || !store.db.open || store.db.inTransaction) return null;
	return beginLearningAccess(store, request.repository).useShadowReads((read) => {
		const rows = ordinaryRows(baseline, read);
		if (!rows) return null;
		const choices = rows.flatMap((seed) => {
			if (seed.title !== seed.body_text || seed.narrative || seed.facts) return [];
			const candidate = workflowSuccessor(
				store,
				{ ...request, history, seedId: seed.id, query: baseline.trace.inputs.query },
				read,
			);
			return candidate ? [{ seed, candidate }] : [];
		});
		const choice = choices[0];
		if (!choice || choices.length !== 1) return null;
		const { seed, candidate } = choice;
		const next = read.memory(candidate.successorId);
		if (!next || next.tracked || rows.some((row) => row.id === next.id)) return null;
		const pack = render(baseline, request, rows, seed, next, candidate.action);
		if (!pack || request.signal.aborted) return null;
		return { pack, seedId: seed.id, candidate, branch: request.branch, head: request.head };
	});
}
