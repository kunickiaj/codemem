/** Decides which operations of the hotspot benchmark changed, and prints them. */

// A smaller change than this is not worth a look, even when every round agrees on it.
const [MIN_RATIO, MIN_MS] = [1.2, 1];

function median(values) {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[sorted.length >> 1];
}

/**
 * "slower" or "faster" only when the two sides' rounds do not overlap at all, so one noisy round
 * is enough to call an operation unchanged.
 */
function verdict(base, head) {
	const [before, after] = [median(base), median(head)];
	if (Math.abs(after - before) < MIN_MS) return "same";
	if (Math.min(...head) > Math.max(...base) && after / before >= MIN_RATIO) return "slower";
	if (Math.max(...head) < Math.min(...base) && before / after >= MIN_RATIO) return "faster";
	return "same";
}

/** One row per operation from the rounds of both sides, slowest on `head` first. */
export function compareRounds(baseRounds, headRounds) {
	const names = new Set([...baseRounds, ...headRounds].flatMap((round) => Object.keys(round)));
	const rows = [...names].map((name) => {
		const base = baseRounds.map((round) => round[name] ?? { error: "missing" });
		const head = headRounds.map((round) => round[name] ?? { error: "missing" });
		const failed = [...base, ...head].find(({ error }) => error);
		const last = head.at(-1);
		const row = { name, base: null, head: null, mainThread: null, calls: [], slowest: [] };
		if (failed) return { ...row, verdict: "failed", error: failed.error };
		const times = (side) => side.map(({ ms }) => ms);
		return {
			...row,
			verdict: verdict(times(base), times(head)),
			base: median(times(base)),
			head: median(times(head)),
			mainThread: last.mainThread === undefined ? null : median(head.map((round) => round.mainThread)),
			calls: [base.at(-1).calls ?? null, last.calls ?? null],
			slowest: last.slowest ?? [],
		};
	});
	return rows.sort((a, b) => (b.head ?? Infinity) - (a.head ?? Infinity));
}

const ms = (value) => (value === null ? "-" : value.toFixed(1));

export function formatReport(rows, { base, head, rounds, memories }) {
	const lines = [
		`${base} (base) against ${head} (head): ${rounds} rounds, ${memories} memories`,
		"",
		"| Operation | Base ms | Head ms | Verdict | Head main-thread CPU ms | SQL calls |",
		"| --- | ---: | ---: | --- | ---: | ---: |",
		...rows.map((row) => {
			const calls = row.calls.filter((count) => count !== null).join(" to ") || "-";
			const cells = [row.name, ms(row.base), ms(row.head), row.verdict, ms(row.mainThread), calls];
			return `| ${cells.join(" | ")} |`;
		}),
		"",
		"Slowest statements on head, from one traced call each:",
	];
	for (const row of rows) {
		if (row.error) lines.push(`- ${row.name} failed: ${row.error}`);
		for (const { sql, calls, ms: spent } of row.slowest.filter((entry) => entry.ms >= MIN_MS))
			lines.push(`- ${row.name}: ${ms(spent)} ms in ${calls} calls: ${sql.slice(0, 160)}`);
	}
	return lines.join("\n");
}
