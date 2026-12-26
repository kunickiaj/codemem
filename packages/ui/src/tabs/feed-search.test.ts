import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { state } from "../lib/state";
import { readFirstRunGuideRecord } from "./feed/data/first-run-guide";
import type { FeedItem } from "./feed/types";

const apiMocks = vi.hoisted(() => ({
	loadMemoriesPage: vi.fn(),
	loadSummariesPage: vi.fn(),
}));
const mountMocks = vi.hoisted(() => ({
	renderIntoFeedMount: vi.fn(),
}));

vi.mock("../lib/api", () => apiMocks);
vi.mock("./feed/data/mount", () => ({
	ensureFeedRenderBoundary: vi.fn(),
	renderIntoFeedMount: mountMocks.renderIntoFeedMount,
}));

import {
	__feedSearchTestHooks,
	FEED_QUERY_DEBOUNCE_MS,
	loadFeedData,
	updateFeedQuery,
} from "./feed";

interface TestPage {
	items: Array<{ id: number; kind: string; title: string; body_text: string }>;
	pagination: { has_more: boolean; next_offset: number | null };
}

function page(id: number): TestPage {
	return {
		items: [
			{
				id,
				kind: "change",
				title: `Item ${id}`,
				body_text: `Long enough body for item ${id}`,
			},
		],
		pagination: { has_more: false, next_offset: null },
	};
}

function shortPage(
	id: number,
	hasMore = false,
	nextOffset: number | null = null,
	text = "x",
): TestPage {
	return {
		items: [{ id, kind: "change", title: text, body_text: text }],
		pagination: { has_more: hasMore, next_offset: nextOffset },
	};
}

type FeedPageOptions = { limit?: number; offset?: number; scope?: string; q?: string };

function expectedFeedPageOptions(options: {
	limit: number;
	offset: number;
	q: string | undefined;
}) {
	const result = { ...options, scope: "all", view: "feed" as const };
	if (options.offset === 0) {
		const { offset: _offset, ...initial } = result;
		return { ...initial, paging: "cursor" as const };
	}
	return result;
}

describe("Feed disclosure persistence", () => {
	afterEach(() => {
		state.itemExpandState.delete("change:7");
	});

	it("preserves per-item disclosure when project, filter, or pagination state resets", () => {
		state.itemExpandState.set("change:7", false);

		__feedSearchTestHooks.resetPagination("another-project");

		expect(state.itemExpandState.get("change:7")).toBe(false);
	});
});

function setupFeedSearchTests() {
	beforeEach(() => {
		localStorage.clear();
		vi.useFakeTimers();
		document.body.innerHTML = "";
		window.scrollTo = vi.fn();
		state.activeTab = "feed";
		state.currentProject = "codemem";
		state.feedScopeFilter = "all";
		state.feedTypeFilter = "all";
		state.feedQuery = "";
		state.lastFeedItems = [];
		state.lastFeedFilteredCount = 0;
		apiMocks.loadMemoriesPage.mockReset();
		apiMocks.loadSummariesPage.mockReset();
		mountMocks.renderIntoFeedMount.mockReset();
	});

	afterEach(() => {
		vi.clearAllTimers();
		vi.useRealTimers();
	});
}

describe("Feed count of memories without an author check", () => {
	setupFeedSearchTests();

	it("adds up both lists, and renders again when only the count changed", async () => {
		document.body.innerHTML = '<div id="tab-feed"></div>';
		const load = async (observations?: number, summaries?: number) => {
			apiMocks.loadMemoriesPage.mockResolvedValue({
				...shortPage(1, false),
				unchecked_authors: observations,
			});
			apiMocks.loadSummariesPage.mockResolvedValue({
				...page(2),
				items: [],
				unchecked_authors: summaries,
			});
			await loadFeedData();
			return state.feedUncheckedAuthors;
		};

		expect(await load(3, 2)).toBe(5);
		const renders = mountMocks.renderIntoFeedMount.mock.calls.length;
		expect(await load(3, 1)).toBe(4);
		expect(mountMocks.renderIntoFeedMount.mock.calls.length).toBe(renders + 1);
		expect(await load()).toBe(0);
	});
});

describe("Feed first-run search completion", () => {
	setupFeedSearchTests();

	it.each([
		{ query: "needle", title: "A needle result", expected: true },
		{ query: "  NEEDLE  ", title: "A needle result", expected: true },
		{ query: "needle", title: "Unrelated result", expected: false },
		{ query: "", title: "A needle result", expected: false },
	])(
		"completes Find it again only for a current matching result: $query / $title",
		async ({ query, title, expected }) => {
			state.feedQuery = query;
			apiMocks.loadMemoriesPage.mockResolvedValue(shortPage(1, false, null, title));
			apiMocks.loadSummariesPage.mockResolvedValue({ ...page(2), items: [] });
			await loadFeedData();
			expect(readFirstRunGuideRecord().completed.includes("find")).toBe(expected);
		},
	);

	it("does not complete Find it again for empty, failed, or filtered-out results", async () => {
		state.feedQuery = "needle";
		apiMocks.loadMemoriesPage.mockResolvedValue({ ...page(1), items: [] });
		apiMocks.loadSummariesPage.mockResolvedValue({ ...page(2), items: [] });
		await loadFeedData();
		expect(readFirstRunGuideRecord().completed).not.toContain("find");
		apiMocks.loadMemoriesPage.mockRejectedValueOnce(new Error("Search unavailable"));
		await expect(loadFeedData()).rejects.toThrow("Search unavailable");
		expect(readFirstRunGuideRecord().completed).not.toContain("find");
		state.feedTypeFilter = "summaries";
		apiMocks.loadMemoriesPage.mockResolvedValue(shortPage(1, false, null, "needle"));
		await loadFeedData();
		expect(readFirstRunGuideRecord().completed).not.toContain("find");
	});

	it("does not complete Find it again from a stale matching result", async () => {
		let resolveOld: (value: TestPage) => void = () => {};
		apiMocks.loadMemoriesPage.mockReturnValueOnce(
			new Promise<TestPage>((resolve) => {
				resolveOld = resolve;
			}),
		);
		apiMocks.loadSummariesPage.mockResolvedValue({ ...page(2), items: [] });
		state.feedQuery = "needle";
		const pending = loadFeedData();
		state.feedQuery = "another query";
		resolveOld(shortPage(1, false, null, "needle"));
		await pending;
		expect(readFirstRunGuideRecord().completed).not.toContain("find");
	});
});

describe("Feed first-run indexed field matches", () => {
	setupFeedSearchTests();

	it.each<{ query: string; item: FeedItem; expected: boolean }>([
		{ query: " 314 ", item: { id: 314 }, expected: true },
		{ query: "314", item: { id: undefined, memory_id: "314" }, expected: true },
		{ query: "31", item: { id: 314 }, expected: false },
		{ query: "315", item: { id: 314 }, expected: false },
		{ query: "0314", item: { id: 314 }, expected: false },
		{ query: "+314", item: { id: 314 }, expected: false },
		{ query: "3.14e2", item: { id: 314 }, expected: false },
		{ query: "0", item: { id: 0 }, expected: false },
		{
			query: "9007199254740992",
			item: { memory_id: "9007199254740992", id: undefined },
			expected: false,
		},
		{ query: "  ORCHARD  ", item: { project: "sample-orchard" }, expected: true },
		{ query: "  BUGFIX  ", item: { kind: "bugfix" }, expected: true },
		{ query: "change", item: { kind: "" }, expected: true },
		{
			query: "SESSION_SUMMARY",
			item: { kind: "change", metadata_json: { is_summary: true } },
			expected: true,
		},
		{
			query: "change",
			item: { kind: "change", metadata_json: { is_summary: true } },
			expected: false,
		},
	])(
		"matches normalized query $query against indexed fields $item",
		async ({ query, item, expected }) => {
			state.feedQuery = query;
			apiMocks.loadMemoriesPage.mockResolvedValue({
				items: [
					{
						id: 987,
						title: "Stored note",
						body_text: "A durable detail.",
						kind: "discovery",
						...item,
					},
				],
				pagination: { has_more: false, next_offset: null },
			});
			apiMocks.loadSummariesPage.mockResolvedValue({ ...page(2), items: [] });
			await loadFeedData();
			expect(readFirstRunGuideRecord().completed.includes("find")).toBe(expected);
		},
	);
});

describe("Feed global search controller", () => {
	setupFeedSearchTests();

	it("debounces resets with q, ignores older responses, and omits q when cleared", async () => {
		let resolveOldObservations: (value: ReturnType<typeof page>) => void = () => undefined;
		let resolveOldSummaries: (value: ReturnType<typeof page>) => void = () => undefined;
		const oldObservations = new Promise<ReturnType<typeof page>>((resolve) => {
			resolveOldObservations = resolve;
		});
		const oldSummaries = new Promise<ReturnType<typeof page>>((resolve) => {
			resolveOldSummaries = resolve;
		});
		apiMocks.loadMemoriesPage.mockImplementation((_project: string, options?: FeedPageOptions) =>
			options?.q === "old query" ? oldObservations : Promise.resolve(page(2)),
		);
		apiMocks.loadSummariesPage.mockImplementation((_project: string, options?: FeedPageOptions) =>
			options?.q === "old query" ? oldSummaries : Promise.resolve({ ...page(3), items: [] }),
		);

		state.feedQuery = "old query";
		const staleLoad = loadFeedData();
		updateFeedQuery("new");
		updateFeedQuery("new query");

		expect(apiMocks.loadMemoriesPage).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(FEED_QUERY_DEBOUNCE_MS - 1);
		expect(apiMocks.loadMemoriesPage).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1);

		expect(apiMocks.loadMemoriesPage).toHaveBeenLastCalledWith(
			"codemem",
			expectedFeedPageOptions({ limit: 20, offset: 0, q: "new query" }),
		);
		expect(apiMocks.loadSummariesPage).toHaveBeenLastCalledWith(
			"codemem",
			expectedFeedPageOptions({ limit: 50, offset: 0, q: "new query" }),
		);
		expect(state.lastFeedItems).toMatchObject([{ id: 2 }]);

		resolveOldObservations(page(1));
		resolveOldSummaries({ ...page(4), items: [] });
		await staleLoad;
		expect(state.lastFeedItems).toMatchObject([{ id: 2 }]);

		updateFeedQuery("");
		await vi.advanceTimersByTimeAsync(FEED_QUERY_DEBOUNCE_MS);
		expect(apiMocks.loadMemoriesPage).toHaveBeenLastCalledWith(
			"codemem",
			expectedFeedPageOptions({ limit: 20, offset: 0, q: undefined }),
		);
		expect(apiMocks.loadSummariesPage).toHaveBeenLastCalledWith(
			"codemem",
			expectedFeedPageOptions({ limit: 50, offset: 0, q: undefined }),
		);
	});

	it("rejects an older primary response superseded in the same feed context", async () => {
		let resolveOlderObservations: (value: ReturnType<typeof page>) => void = () => undefined;
		let resolveOlderSummaries: (value: ReturnType<typeof page>) => void = () => undefined;
		apiMocks.loadMemoriesPage
			.mockReturnValueOnce(
				new Promise<ReturnType<typeof page>>((resolve) => {
					resolveOlderObservations = resolve;
				}),
			)
			.mockResolvedValueOnce(page(2));
		apiMocks.loadSummariesPage
			.mockReturnValueOnce(
				new Promise<ReturnType<typeof page>>((resolve) => {
					resolveOlderSummaries = resolve;
				}),
			)
			.mockResolvedValueOnce({ ...page(3), items: [] });

		const olderLoad = loadFeedData();
		const newerLoad = loadFeedData();
		await newerLoad;
		expect(state.lastFeedItems).toMatchObject([{ id: 2 }]);

		resolveOlderObservations(page(1));
		resolveOlderSummaries({ ...page(4), items: [] });
		await olderLoad;

		expect(state.lastFeedItems).toMatchObject([{ id: 2 }]);
	});

	it("resets both streams and lets new-query pagination proceed past stale load-more", async () => {
		let resolveOldObservations: (value: ReturnType<typeof page>) => void = () => undefined;
		let resolveOldSummaries: (value: ReturnType<typeof page>) => void = () => undefined;
		const oldObservations = new Promise<ReturnType<typeof page>>((resolve) => {
			resolveOldObservations = resolve;
		});
		const oldSummaries = new Promise<ReturnType<typeof page>>((resolve) => {
			resolveOldSummaries = resolve;
		});
		apiMocks.loadMemoriesPage.mockImplementation((_project: string, options?: FeedPageOptions) => {
			if (options?.q === "old pagination" && options.offset === 20) return oldObservations;
			if (options?.q === "new pagination" && options.offset === 20) return Promise.resolve(page(3));
			return Promise.resolve({
				...page(options?.q === "new pagination" ? 2 : 1),
				pagination: { has_more: true, next_offset: 20 },
			});
		});
		apiMocks.loadSummariesPage.mockImplementation((_project: string, options?: FeedPageOptions) => {
			if (options?.q === "old pagination" && options.offset === 50) return oldSummaries;
			if (options?.q === "new pagination" && options.offset === 50) {
				return Promise.resolve({ ...page(30), items: [] });
			}
			return Promise.resolve({
				...page(10),
				items: [],
				pagination: { has_more: true, next_offset: 50 },
			});
		});

		state.feedQuery = "old pagination";
		await loadFeedData();
		expect(__feedSearchTestHooks.pagination()).toMatchObject({
			observationOffset: 20,
			summaryOffset: 50,
			observationHasMore: true,
			summaryHasMore: true,
		});

		const stalePagination = __feedSearchTestHooks.loadMoreFeedPage();
		const oldGeneration = __feedSearchTestHooks.pagination().generation;
		updateFeedQuery("new pagination");
		expect(__feedSearchTestHooks.pagination()).toMatchObject({
			observationOffset: 0,
			summaryOffset: 0,
			observationHasMore: true,
			summaryHasMore: true,
		});
		expect(__feedSearchTestHooks.pagination().generation).toBeGreaterThan(oldGeneration);

		await vi.advanceTimersByTimeAsync(FEED_QUERY_DEBOUNCE_MS);
		await __feedSearchTestHooks.loadMoreFeedPage();
		expect(apiMocks.loadMemoriesPage).toHaveBeenLastCalledWith(
			"codemem",
			expectedFeedPageOptions({ limit: 20, offset: 20, q: "new pagination" }),
		);
		expect(apiMocks.loadSummariesPage).toHaveBeenLastCalledWith(
			"codemem",
			expectedFeedPageOptions({ limit: 50, offset: 50, q: "new pagination" }),
		);
		expect(__feedSearchTestHooks.pagination()).toMatchObject({
			observationOffset: 21,
			summaryOffset: 50,
			observationHasMore: false,
			summaryHasMore: false,
		});

		resolveOldObservations({
			...page(99),
			pagination: { has_more: true, next_offset: 999 },
		});
		resolveOldSummaries({
			...page(100),
			items: [],
			pagination: { has_more: true, next_offset: 999 },
		});
		await stalePagination;
		expect(__feedSearchTestHooks.pagination()).toMatchObject({
			observationOffset: 21,
			summaryOffset: 50,
			observationHasMore: false,
			summaryHasMore: false,
			loadMoreInFlightGeneration: null,
		});
		expect(state.lastFeedItems.map((item) => (item as { id: number }).id)).toEqual([2, 3]);
	});

	it("keeps short server-matched observations and their pagination state", async () => {
		state.feedQuery = "7";
		apiMocks.loadMemoriesPage.mockImplementation((_project: string, options?: FeedPageOptions) =>
			Promise.resolve(
				options?.offset === 20 ? shortPage(8, false, null, "7") : shortPage(7, true, 20),
			),
		);
		apiMocks.loadSummariesPage.mockResolvedValue({ ...page(30), items: [] });

		await loadFeedData();

		expect(state.lastFeedItems.map((item) => (item as { id: number }).id)).toEqual([7]);
		expect(__feedSearchTestHooks.pagination()).toMatchObject({
			observationOffset: 20,
			observationHasMore: true,
		});

		await __feedSearchTestHooks.loadMoreFeedPage();
		expect(state.lastFeedItems.map((item) => (item as { id: number }).id)).toEqual([7, 8]);
		expect(__feedSearchTestHooks.pagination()).toMatchObject({
			observationOffset: 21,
			observationHasMore: false,
		});
	});

	it("keeps low-signal suppression on unfiltered initial and later pages", async () => {
		apiMocks.loadMemoriesPage.mockImplementation((_project: string, options?: FeedPageOptions) =>
			Promise.resolve(options?.offset === 20 ? shortPage(8) : shortPage(7, true, 20)),
		);
		apiMocks.loadSummariesPage.mockResolvedValue({ ...page(30), items: [] });

		await loadFeedData();
		expect(state.lastFeedItems).toEqual([]);
		expect(__feedSearchTestHooks.pagination()).toMatchObject({
			observationOffset: 20,
			observationHasMore: true,
		});

		await __feedSearchTestHooks.loadMoreFeedPage();
		expect(state.lastFeedItems).toEqual([]);
		expect(state.lastFeedFilteredCount).toBe(2);
		expect(__feedSearchTestHooks.pagination().observationHasMore).toBe(false);
	});

	it("does not start scroll pagination while the primary Feed page is loading", async () => {
		let resolveObservations: (value: ReturnType<typeof page>) => void = () => undefined;
		let resolveSummaries: (value: ReturnType<typeof page>) => void = () => undefined;
		apiMocks.loadMemoriesPage.mockReturnValue(
			new Promise<ReturnType<typeof page>>((resolve) => {
				resolveObservations = resolve;
			}),
		);
		apiMocks.loadSummariesPage.mockReturnValue(
			new Promise<ReturnType<typeof page>>((resolve) => {
				resolveSummaries = resolve;
			}),
		);

		state.feedQuery = "loading";
		const initialLoad = loadFeedData();
		expect(__feedSearchTestHooks.pagination().primaryLoadInFlightGeneration).toBe(
			__feedSearchTestHooks.pagination().generation,
		);

		__feedSearchTestHooks.maybeLoadMoreFeedPage();
		expect(apiMocks.loadMemoriesPage).toHaveBeenCalledTimes(1);
		expect(apiMocks.loadSummariesPage).toHaveBeenCalledTimes(1);
		expect(apiMocks.loadMemoriesPage).toHaveBeenLastCalledWith(
			"codemem",
			expect.objectContaining({ paging: "cursor", view: "feed" }),
		);

		resolveObservations(page(1));
		resolveSummaries({ ...page(2), items: [] });
		await initialLoad;
		expect(__feedSearchTestHooks.pagination().primaryLoadInFlightGeneration).toBeNull();
	});

	it("treats whitespace-only query edits as the same effective query", async () => {
		state.feedQuery = "needle";
		apiMocks.loadMemoriesPage.mockResolvedValue(page(1));
		apiMocks.loadSummariesPage.mockResolvedValue({ ...page(2), items: [] });
		await loadFeedData();
		const generation = __feedSearchTestHooks.pagination().generation;

		updateFeedQuery(" needle ");
		await vi.advanceTimersByTimeAsync(FEED_QUERY_DEBOUNCE_MS);

		expect(state.feedQuery).toBe(" needle ");
		expect(__feedSearchTestHooks.pagination().generation).toBe(generation);
		expect(apiMocks.loadMemoriesPage).toHaveBeenCalledTimes(1);
		expect(apiMocks.loadSummariesPage).toHaveBeenCalledTimes(1);
	});

	it("does not start scroll pagination while a query debounce is pending", async () => {
		state.feedQuery = "old";
		apiMocks.loadMemoriesPage.mockResolvedValue({
			...page(1),
			pagination: { has_more: true, next_offset: 20 },
		});
		apiMocks.loadSummariesPage.mockResolvedValue({ ...page(2), items: [] });
		await loadFeedData();

		updateFeedQuery("new");
		state.activeTab = "feed";
		__feedSearchTestHooks.maybeLoadMoreFeedPage();

		expect(apiMocks.loadMemoriesPage).toHaveBeenCalledTimes(1);
		expect(apiMocks.loadSummariesPage).toHaveBeenCalledTimes(1);
		state.activeTab = "projects";
		await vi.advanceTimersByTimeAsync(FEED_QUERY_DEBOUNCE_MS);
		expect(apiMocks.loadMemoriesPage).toHaveBeenCalledTimes(2);
		expect(apiMocks.loadSummariesPage).toHaveBeenCalledTimes(2);
	});

	it("shows an error for a failed debounced query and clears it on retry", async () => {
		document.body.innerHTML = '<section id="tab-feed"></section>';
		apiMocks.loadMemoriesPage.mockRejectedValue(new Error("viewer restarting"));
		apiMocks.loadSummariesPage.mockResolvedValue({ ...page(2), items: [] });

		updateFeedQuery("unavailable");
		expect(mountMocks.renderIntoFeedMount.mock.lastCall?.[1].props.loadingText).toBe(
			"Searching memories…",
		);

		await vi.advanceTimersByTimeAsync(FEED_QUERY_DEBOUNCE_MS);

		expect(mountMocks.renderIntoFeedMount.mock.lastCall?.[1].props.loadingText).toBeUndefined();
		expect(mountMocks.renderIntoFeedMount.mock.lastCall?.[1].props.errorText).toBe(
			"Feed unavailable. Refresh and try again.",
		);
		expect(__feedSearchTestHooks.pagination()).toMatchObject({
			observationHasMore: true,
			summaryHasMore: true,
		});
		expect(apiMocks.loadMemoriesPage).toHaveBeenCalledTimes(1);
		expect(apiMocks.loadSummariesPage).toHaveBeenCalledTimes(1);

		apiMocks.loadMemoriesPage.mockResolvedValue(page(3));
		await loadFeedData();

		expect(mountMocks.renderIntoFeedMount.mock.lastCall?.[1].props.loadingText).toBeUndefined();
		expect(mountMocks.renderIntoFeedMount.mock.lastCall?.[1].props.errorText).toBeUndefined();
	});
});
