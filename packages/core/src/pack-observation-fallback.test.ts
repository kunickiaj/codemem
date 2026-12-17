import { afterEach, expect, test, vi } from "vitest";
import { buildMemoryPackWithTrace } from "./pack.js";
import { MemoryStore } from "./store.js";

const automatic = { source: "opencode", hostSessionId: "synthetic-fallback" };
const project = "garden";
const requests = [
	{ caller: "automatic", context: automatic, supplements: ["task"] },
	{ caller: "automatic without session", context: null, supplements: ["task"] },
	{ caller: "explicit", context: undefined, supplements: ["default", "task"] },
];

afterEach(() => {
	vi.unstubAllEnvs();
});

function seed(store: MemoryStore, topic: string, hits: number) {
	const session = store.getOrCreateSessionForOpencodeSession({
		opencodeSessionId: automatic.hostSessionId,
		project,
	});
	const other = store.getOrCreateSessionForOpencodeSession({
		opencodeSessionId: "synthetic-other",
		project: "warehouse",
	});
	const direct = [
		"Use the amber protocol during maintenance.",
		"Drain writes before switching replicas.",
		"Keep the previous snapshot until verification.",
		"Check row counts after migration.",
	]
		.slice(0, hits)
		.map((body, index) => store.remember(session, "decision", `${topic} step ${index}`, body, 0.9));
	// The first hit requires this definition, even though it shares no query terms.
	const needed = store.remember(
		session,
		"decision",
		"Amber protocol",
		"Pause imports for ten minutes.",
		0.9,
	);
	const noise = [
		store.remember(session, "feature", "Invoice layout", "Align currency symbols.", 0.9),
		store.remember(session, "bugfix", "Map labels", "Avoid overlapping markers.", 0.9),
	];
	store.remember(other, "decision", `${topic} alternative`, "Use the violet protocol.", 0.9);
	store.remember(other, "change", "Shipping labels", "Print barcodes.", 0.9);
	return { direct, needed, noise };
}

// Characterize section filling after a hit, separately from retrieval on a miss.
// The fourth hit fills Observations directly instead of triggering recentEligible.
const cases = ["Orchid", "Clover", "Willow", "Juniper"].flatMap((topic, index) =>
	[
		{ mode: "default", query: topic, hits: index + 1 },
		{ mode: "recall", query: `recall ${topic}`, hits: index + 1 },
		{ mode: "task", query: `list tasks for ${topic}`, hits: index + 1 },
	].map((entry) => ({ ...entry, topic })),
);

for (const { caller, context, supplements } of requests) {
	test.each(cases)(
		`${caller} $mode: $hits direct matches for $topic`,
		({ topic, hits, query, mode }) => {
			vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
			const store = new MemoryStore(":memory:");
			try {
				const { direct, needed, noise } = seed(store, topic, hits);
				const { response, trace } = buildMemoryPackWithTrace(
					store,
					query,
					10,
					null,
					{ project },
					[],
					{ compressionMode: "off" },
					context,
				);
				expect(response.metrics.mode).toBe(mode);
				expect(response.metrics.fallback_used).toBe(false);
				expect(response.metrics.sources.fts).toBe(hits);
				const { summary, timeline, observations } = trace.assembly.sections;
				expect(summary).toEqual([]);
				expect(timeline).toHaveLength(Math.min(3, hits));
				expect(timeline.every((id) => direct.includes(id))).toBe(true);
				const expected = hits <= 3 && supplements.includes(mode) ? [needed, ...noise] : [];
				const extra = observations.filter((id) => !direct.includes(id));
				expect(extra.toSorted()).toEqual(expected.toSorted());
				// Small packs repeat Timeline IDs in Observations. These aren't extra context.
				const repeated = observations.filter((id) => timeline.includes(id));
				expect(repeated.toSorted()).toEqual(hits <= 3 ? timeline.toSorted() : []);
				expect(response.item_ids.toSorted()).toEqual([...direct, ...expected].toSorted());
			} finally {
				store.close();
			}
		},
	);
}
