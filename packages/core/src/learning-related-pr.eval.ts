import { timestamp } from "./learning-candidate-ranking.js";
import { estimateTokens } from "./pack.js";

type Observation = {
	id: number;
	rev: number;
	project: string;
	scope_id: string;
	created_at: string;
	updated_at: string;
	body_text: string;
};

type Replay = {
	ordinary: string;
	tokenBudget: number;
	cutoff: string;
	selected: ReadonlyMap<number, { rev: number; rendered: string }>;
};

const status = /^PR #([1-9]\d*) is (?:open|ready for review|in draft)(?=[ .,]|$)/;
const report = /^PR #([1-9]\d*) merged (?:to|into) main(?=[ .,]|$)/;

function statements(text: string) {
	return text.split("\n").map((line) => line.replace(/^- /, ""));
}

function visibleSubjects(row: Observation, replay: Replay) {
	const subjects = new Set<string>();
	const item = replay.selected.get(row.id);
	if (
		!item ||
		item.rev !== row.rev ||
		!item.rendered.startsWith(`[${row.id}] `) ||
		!replay.ordinary.includes(item.rendered)
	)
		return subjects;
	const rendered = new Set(statements(item.rendered));
	for (const line of statements(row.body_text)) {
		const number = status.exec(line)?.[1];
		if (number && rendered.has(line)) subjects.add(number);
	}
	return subjects;
}

function relatedReport(row: Observation, subjects: Set<string>, rendered: Set<string>) {
	return statements(row.body_text).find((line) => {
		const number = report.exec(line)?.[1];
		return number && subjects.has(number) && !rendered.has(line) && !/#\d+.*#\d+/.test(line);
	});
}

function snapshot(rows: readonly Observation[], replay: Replay) {
	const { ordinary, tokenBudget } = replay;
	const end = timestamp(replay.cutoff);
	if (
		!Number.isFinite(end) ||
		!Number.isSafeInteger(tokenBudget) ||
		estimateTokens(ordinary) > tokenBudget
	)
		throw new Error("Invalid replay cutoff or budget");
	const ids = new Set<number>();
	return rows.filter((row) => {
		if (ids.has(row.id)) throw new Error("Duplicate replay observation");
		ids.add(row.id);
		return (
			row.project.trim() &&
			row.scope_id.trim() &&
			timestamp(row.created_at) <= timestamp(row.updated_at) &&
			timestamp(row.updated_at) < end
		);
	});
}

/** Offline comparison only. Supply one pre-authorized snapshot and its ordinary
 * pack. A later report is additional evidence, never a verified replacement. */
export function replayRelatedPullRequest(rows: readonly Observation[], replay: Replay) {
	const { ordinary, tokenBudget, selected } = replay;
	const eligible = snapshot(rows, replay);
	const rendered = new Set(statements(ordinary));
	const newer = eligible
		.filter((row) => !selected.has(row.id))
		.sort((a, b) => timestamp(b.created_at) - timestamp(a.created_at) || a.id - b.id);
	for (const seed of eligible) {
		const subjects = visibleSubjects(seed, replay);
		if (!subjects.size) continue;
		for (const row of newer) {
			if (
				row.project !== seed.project ||
				row.scope_id !== seed.scope_id ||
				timestamp(row.created_at) <= timestamp(seed.updated_at)
			)
				continue;
			const line = relatedReport(row, subjects, rendered);
			if (!line) continue;
			const text = `${ordinary}\n\nLater report [${row.id}]: ${line}`;
			if (estimateTokens(text) <= tokenBudget)
				return { text, added: { id: row.id, rev: row.rev, relatedTo: seed.id } };
		}
	}
	return { text: ordinary, added: null };
}
