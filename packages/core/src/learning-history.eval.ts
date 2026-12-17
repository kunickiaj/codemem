/** Offline only. The caller supplies one permitted, frozen corpus and ordinary pack IDs.
 * A match is a question for an independent verifier, never a reason to suppress text. */
import { similarity, terms, timestamp } from "./learning-candidate-ranking.js";

interface HistoricalObservation {
	id: number;
	project: string;
	scope_id: string;
	created_at: string;
	updated_at: string;
	kind: string;
	title: string;
	body_text: string;
}

// Start with change reports. A later discovery or decision can still be a missed successor.
const changeKinds = new Set(["change", "feature", "bugfix", "refactor"]);

export function discoverHistoricalCandidates(
	rows: readonly HistoricalObservation[],
	{ cutoff, selected }: { cutoff: string; selected: ReadonlySet<number> },
) {
	const end = timestamp(cutoff);
	if (!Number.isFinite(end)) throw new Error("Invalid historical cutoff");
	const seen = new Set<number>();
	const eligible = [];
	for (const row of rows) {
		const created = timestamp(row.created_at);
		const updated = timestamp(row.updated_at);
		if (!(created <= updated && updated < end) || !row.project?.trim() || !row.scope_id?.trim())
			continue;
		if (seen.has(row.id)) throw new Error("Duplicate historical observation");
		seen.add(row.id);
		eligible.push({ row, created, updated, words: terms(row) });
	}
	const changes = eligible.filter(({ row }) => changeKinds.has(row.kind));
	return eligible
		.filter(({ row }) => selected.has(row.id))
		.sort((a, b) => a.row.id - b.row.id)
		.flatMap((earlier) => {
			const candidates = [];
			for (const later of changes) {
				if (
					later.created <= earlier.updated ||
					later.row.project !== earlier.row.project ||
					later.row.scope_id !== earlier.row.scope_id
				)
					continue;
				const score = similarity(earlier.words, later.words);
				if (score) candidates.push({ earlierId: earlier.row.id, laterId: later.row.id, score });
			}
			return candidates.sort((a, b) => b.score - a.score || a.laterId - b.laterId).slice(0, 5);
		});
}
