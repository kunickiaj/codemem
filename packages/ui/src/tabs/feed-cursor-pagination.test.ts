import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadMemoriesPage as requestMemories } from "../lib/api/memories";
import { state } from "../lib/state";

const api = vi.hoisted(() => ({ loadMemoriesPage: vi.fn(), loadSummariesPage: vi.fn() }));
const mount = vi.hoisted(() => ({ renderIntoFeedMount: vi.fn() }));
vi.mock("../lib/api", () => api);
vi.mock("./feed/data/mount", () => ({
	ensureFeedRenderBoundary: vi.fn(),
	renderIntoFeedMount: mount.renderIntoFeedMount,
}));

import { __feedSearchTestHooks as hooks, loadFeedData, removeFeedItem } from "./feed";

function page(id: number | null, next: string | null, kind = "change") {
	return {
		items:
			id === null
				? []
				: [
						{
							id,
							kind,
							title: `Memory ${id}`,
							body_text: "A durable detail from the garden.",
							created_at: "2026-05-25T12:00:00Z",
						},
					],
		pagination: {
			limit: 20,
			offset: null,
			next_offset: null,
			has_more: next !== null,
			paging: "cursor",
			next_cursor: next,
		},
	};
}
function deferred() {
	let resolve = (_value: ReturnType<typeof page>) => {};
	const promise = new Promise<ReturnType<typeof page>>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}
function options(limit: number, cursor?: string) {
	const result = { view: "feed", paging: "cursor", limit, scope: "all", q: undefined };
	if (cursor !== undefined) return { ...result, cursor };
	return result;
}
function ids() {
	return state.lastFeedItems.map((item) => item.id);
}

async function unavailableError() {
	vi.stubGlobal(
		"fetch",
		vi
			.fn()
			.mockResolvedValue(
				new Response(JSON.stringify({ error: "cursor_unavailable" }), { status: 409 }),
			),
	);
	try {
		await requestMemories("garden", { view: "feed", paging: "cursor" });
		throw new Error("Expected cursor_unavailable rejection");
	} catch (error) {
		return error;
	} finally {
		vi.unstubAllGlobals();
	}
}
async function advance() {
	api.loadMemoriesPage
		.mockResolvedValueOnce(page(1, "observation:first"))
		.mockResolvedValueOnce(page(2, "observation:deep"));
	api.loadSummariesPage
		.mockResolvedValueOnce(page(11, "summary:first", "session_summary"))
		.mockResolvedValueOnce(page(12, "summary:deep", "session_summary"));
	await loadFeedData();
	await hooks.loadMoreFeedPage();
}
beforeEach(() => {
	localStorage.clear();
	document.body.innerHTML = '<section id="tab-feed"></section>';
	vi.spyOn(document.documentElement, "scrollHeight", "get").mockReturnValue(100_000);
	window.scrollTo = vi.fn();
	state.currentProject = "garden";
	state.feedScopeFilter = "all";
	state.feedTypeFilter = "all";
	state.feedQuery = "";
	state.viewerActorId = "actor-a";
	state.activeTab = "feed";
	hooks.resetPagination("garden");
	api.loadMemoriesPage.mockReset().mockResolvedValue(page(null, null));
	api.loadSummariesPage.mockReset().mockResolvedValue(page(null, null));
	mount.renderIntoFeedMount.mockReset();
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe("Feed independent cursor streams", () => {
	it("negotiates both streams and sends their opaque continuations independently", async () => {
		// Arrange
		api.loadMemoriesPage.mockResolvedValueOnce(page(1, "opaque:/?+&"));
		api.loadSummariesPage.mockResolvedValueOnce(page(11, "summary:not-json", "session_summary"));
		// Act
		await loadFeedData();
		await hooks.loadMoreFeedPage();
		// Assert
		expect(api.loadMemoriesPage.mock.calls).toEqual([
			["garden", options(20)],
			["garden", options(20, "opaque:/?+&")],
		]);
		expect(api.loadSummariesPage.mock.calls).toEqual([
			["garden", options(50)],
			["garden", options(50, "summary:not-json")],
		]);
	});

	it.each(["observations", "summaries"])(
		"does not restart an empty exhausted %s stream",
		async (exhausted) => {
			// Arrange
			const active = exhausted === "observations" ? api.loadSummariesPage : api.loadMemoriesPage;
			const inactive = exhausted === "observations" ? api.loadMemoriesPage : api.loadSummariesPage;
			active.mockResolvedValueOnce(page(null, "continue"));
			// Act
			await loadFeedData();
			await hooks.loadMoreFeedPage();
			await hooks.loadMoreFeedPage();
			// Assert
			expect(active).toHaveBeenCalledTimes(2);
			expect(inactive).toHaveBeenCalledTimes(1);
			expect(active.mock.calls[1][1].cursor).toBe("continue");
		},
	);

	it.each([false, true])(
		"refreshes the head without changing advanced continuation, exhausted=%s",
		async (exhausted) => {
			// Arrange
			await advance();
			if (exhausted) await hooks.loadMoreFeedPage();
			api.loadMemoriesPage.mockResolvedValueOnce(page(3, "new-head"));
			api.loadSummariesPage.mockResolvedValueOnce(page(13, "new-summary", "session_summary"));
			// Act
			await loadFeedData();
			expect(api.loadMemoriesPage).toHaveBeenLastCalledWith("garden", options(20));
			expect(api.loadSummariesPage).toHaveBeenLastCalledWith("garden", options(50));
			const before = api.loadMemoriesPage.mock.calls.length;
			await hooks.loadMoreFeedPage();
			// Assert
			if (exhausted) expect(api.loadMemoriesPage).toHaveBeenCalledTimes(before);
			else {
				expect(api.loadMemoriesPage).toHaveBeenLastCalledWith(
					"garden",
					options(20, "observation:deep"),
				);
				expect(api.loadSummariesPage).toHaveBeenLastCalledWith(
					"garden",
					options(50, "summary:deep"),
				);
			}
		},
	);

	it("does not overwrite a more-page continuation when a pending head refresh finishes", async () => {
		// Arrange
		await advance();
		const head = deferred();
		api.loadMemoriesPage
			.mockReturnValueOnce(head.promise)
			.mockResolvedValueOnce(page(4, "deepest"));
		api.loadSummariesPage.mockResolvedValue(page(null, null));
		// Act
		const pending = loadFeedData();
		await hooks.loadMoreFeedPage();
		head.resolve(page(3, "head-only"));
		await pending;
		await hooks.loadMoreFeedPage();
		// Assert
		expect(api.loadMemoriesPage).toHaveBeenLastCalledWith("garden", options(20, "deepest"));
		expect(ids()).toContain(4);
	});

	it("preserves legacy offset progress across head refreshes", async () => {
		// Arrange
		const legacy = (id: number, next: number) => ({
			items: page(id, null).items,
			pagination: { has_more: true, next_offset: next },
		});
		api.loadMemoriesPage
			.mockResolvedValueOnce(legacy(1, 20))
			.mockResolvedValueOnce(legacy(2, 40))
			.mockResolvedValueOnce(legacy(3, 20));
		// Act
		await loadFeedData();
		await hooks.loadMoreFeedPage();
		await loadFeedData();
		await hooks.loadMoreFeedPage();
		// Assert
		expect(api.loadMemoriesPage).toHaveBeenLastCalledWith("garden", {
			limit: 20,
			offset: 40,
			view: "feed",
			scope: "all",
			q: undefined,
		});
	});
});

describe("Feed pages that were loading while a memory was removed", () => {
	const removed = page(7, null).items;
	const pageWithRemoved = (id: number, next: string | null) => {
		const loaded = page(id, next);
		return { ...loaded, items: [...removed, ...loaded.items] };
	};

	it.each(["older page", "head refresh"])(
		"leave out only that memory when the %s arrives first",
		async (first) => {
			// Arrange: an older page is loading, and it was read before the removal.
			api.loadMemoriesPage.mockResolvedValueOnce(pageWithRemoved(1, "first"));
			await loadFeedData();
			expect(ids()).toEqual([7, 1]);
			const older = deferred();
			const head = deferred();
			api.loadMemoriesPage
				.mockReturnValueOnce(older.promise)
				.mockReturnValueOnce(head.promise)
				.mockResolvedValueOnce(page(3, null));
			const loadingOlder = hooks.loadMoreFeedPage();
			// Act
			removeFeedItem(7);
			const refreshing = loadFeedData();
			const arrive = {
				"older page": async () => {
					older.resolve(pageWithRemoved(2, "deep"));
					await loadingOlder;
				},
				"head refresh": async () => {
					head.resolve(page(1, "first"));
					await refreshing;
				},
			};
			await arrive[first as keyof typeof arrive]();
			await Promise.all(Object.values(arrive).map((finish) => finish()));
			// Assert: the other memories and the next page are still there.
			expect([...ids()].sort()).toEqual([1, 2]);
			await hooks.loadMoreFeedPage();
			expect(api.loadMemoriesPage).toHaveBeenLastCalledWith("garden", options(20, "deep"));
			expect([...ids()].sort()).toEqual([1, 2, 3]);
		},
	);

	it("aren't asked for again when only a page by cursor was loading", async () => {
		api.loadSummariesPage
			.mockResolvedValueOnce(page(11, "first", "session_summary"))
			.mockResolvedValueOnce(page(12, null, "session_summary"));
		await loadFeedData();
		const loading = hooks.loadMoreFeedPage();

		removeFeedItem(11);
		await loading;

		expect(api.loadSummariesPage).toHaveBeenCalledTimes(2);
		expect(ids()).toEqual([12]);
	});

	it("don't hide a memory that a later page lists again", async () => {
		api.loadMemoriesPage
			.mockResolvedValueOnce(pageWithRemoved(1, "first"))
			.mockResolvedValueOnce(pageWithRemoved(2, null));
		await loadFeedData();
		removeFeedItem(7);

		await hooks.loadMoreFeedPage();

		expect([...ids()].sort()).toEqual([1, 2, 7]);
	});
});

type PageRequest = { limit: number; offset?: number; cursor?: string };
type Load = typeof api.loadMemoriesPage;

/** The server's rows for each kind of page. Later rows move up when one is removed. */
const server = { observations: page(null, null).items, summaries: page(null, null).items };
const numbered = (first: number, count: number) =>
	Array.from({ length: count }, (_, index) => page(first - index, null).items).flat();

function listByOffset(rows: typeof server.summaries, { limit, offset = 0 }: PageRequest) {
	const next = offset + limit;
	return {
		items: rows.slice(offset, next),
		pagination: { has_more: rows.length > next, next_offset: next },
	};
}
function listByCursor(rows: typeof server.summaries, { limit, cursor }: PageRequest) {
	const rest = rows.filter((row) => !cursor || row.id < Number(cursor));
	const next = rest.length > limit ? String(rest[limit - 1]?.id) : null;
	return { items: rest.slice(0, limit), pagination: page(null, next).pagination };
}

/** Holds the next page back, before or after the server reads its rows, and returns its release. */
function holdNext(point: "before" | "after", load: Load = api.loadMemoriesPage) {
	const answer = load.getMockImplementation();
	let release = () => {};
	const released = new Promise<void>((resolve) => {
		release = resolve;
	});
	load.mockImplementationOnce(async (...request) => {
		if (point === "before") await released;
		const result = await answer?.(...request);
		await released;
		return result;
	});
	return release;
}
function remove(id: number) {
	server.observations = server.observations.filter((row) => row.id !== id);
	server.summaries = server.summaries.filter((row) => row.id !== id);
	removeFeedItem(id);
}
async function loadPages(count: number) {
	for (let loaded = 0; loaded < count; loaded += 1) await hooks.loadMoreFeedPage();
}
const sorted = (values: unknown[]) => [...values].sort();
function expectEveryMemoryOnce() {
	const rows = [...server.observations, ...server.summaries];
	expect(sorted(ids())).toEqual(sorted(rows.map((row) => row.id)));
}
const offsets = () => api.loadMemoriesPage.mock.calls.map(([, request]) => request.offset ?? 0);

function serveByOffset() {
	server.observations = numbered(90, 90);
	server.summaries = [];
	api.loadMemoriesPage.mockImplementation(async (_project, request) =>
		listByOffset(server.observations, request),
	);
	api.loadSummariesPage.mockImplementation(async (_project, request) =>
		listByOffset(server.summaries, request),
	);
}

describe("Feed pages by offset while memories are removed", () => {
	beforeEach(serveByOffset);

	it("skip no memory when one is removed before the next page is requested", async () => {
		await loadFeedData();
		await loadPages(1);

		remove(85);
		await loadPages(3);

		expectEveryMemoryOnce();
	});

	it.each([
		{ point: "before", older: 0 },
		{ point: "before", older: 1 },
		{ point: "after", older: 0 },
		{ point: "after", older: 1 },
	] as const)(
		"skip no memory when one is removed $point the server reads the next page, with $older older ones loaded",
		async ({ point, older }) => {
			await loadFeedData();
			await loadPages(older);
			const release = holdNext(point);
			const loading = hooks.loadMoreFeedPage();

			remove(85);
			await loadFeedData();
			release();
			await loading;

			await loadPages(3);
			expectEveryMemoryOnce();
		},
	);

	it("are asked for again after each removal, from where the next memory moved", async () => {
		// Arrange
		await loadFeedData();
		await loadPages(1);
		const releaseFirst = holdNext("before");
		const loading = hooks.loadMoreFeedPage();
		// Act
		remove(85);
		remove(84);
		const releaseSecond = holdNext("before");
		releaseFirst();
		await vi.waitFor(() => expect(offsets()).toHaveLength(4));
		remove(83);
		releaseSecond();
		await loading;
		// Assert
		expect(offsets()).toEqual([0, 20, 40, 38, 37]);
		await loadPages(2);
		expect(offsets()).toEqual([0, 20, 40, 38, 37, 57, 77]);
		expectEveryMemoryOnce();
	});

	it.each([
		{ removed: 85, observations: 90, paging: "offset", list: listByOffset },
		{ removed: 85, observations: 90, paging: "cursor", list: listByCursor },
		{ removed: 1195, observations: 5, paging: "offset", list: listByOffset },
	])(
		"keep summaries by $paging complete with $observations observations when $removed is removed",
		async ({ removed, observations, list }) => {
			// Arrange
			server.observations = numbered(90, observations);
			server.summaries = numbered(1200, 200);
			api.loadSummariesPage.mockImplementation(async (_project, request) =>
				list(server.summaries, request),
			);
			await loadFeedData();
			const releases = [api.loadMemoriesPage, api.loadSummariesPage].map((load) =>
				holdNext("before", load),
			);
			const loading = hooks.loadMoreFeedPage();
			// Act
			remove(removed);
			for (const release of releases) release();
			await loading;
			await loadPages(4);
			// Assert
			expectEveryMemoryOnce();
		},
	);
});

describe("Feed pages by offset when the search changes after a removal", () => {
	beforeEach(serveByOffset);

	it("aren't asked for again once the search has changed", async () => {
		await loadFeedData();
		const release = holdNext("before");
		const loading = hooks.loadMoreFeedPage();
		remove(85);
		state.feedQuery = "needle";
		const before = ids();

		release();
		await loading;

		expect(offsets()).toEqual([0, 20]);
		expect(ids()).toEqual(before);
	});

	it("are dropped when another search is loading its own pages by then", async () => {
		// Arrange: a page is asked for again after a removal, and then the search changes.
		await loadFeedData();
		const releaseFirst = holdNext("before");
		const loading = hooks.loadMoreFeedPage();
		remove(85);
		const releaseSecond = holdNext("before");
		releaseFirst();
		await vi.waitFor(() => expect(offsets()).toHaveLength(3));
		state.feedQuery = "needle";
		await loadFeedData();
		const releaseNewer = holdNext("before");
		const loadingNewer = hooks.loadMoreFeedPage();
		const before = ids();
		// Act
		releaseSecond();
		await loading;
		// Assert: the newer load is untouched, and still learns of a removal.
		expect(ids()).toEqual(before);
		const { generation, loadMoreInFlightGeneration } = hooks.pagination();
		expect(loadMoreInFlightGeneration).toBe(generation);
		remove(84);
		releaseNewer();
		await loadingNewer;
		await loadPages(3);
		expectEveryMemoryOnce();
	});
});

const contexts = [
	{
		name: "project",
		change: () => {
			state.currentProject = "orchard";
		},
	},
	{
		name: "scope",
		change: () => {
			state.feedScopeFilter = "mine";
		},
	},
	{
		name: "query",
		change: () => {
			state.feedQuery = "needle";
		},
	},
	{
		name: "actor",
		change: () => {
			state.viewerActorId = "actor-b";
		},
	},
];
describe("Feed cursor context isolation", () => {
	it.each(contexts)("renegotiates both streams after changing $name", async ({ change }) => {
		// Arrange
		await advance();
		// Act
		change();
		await loadFeedData();
		// Assert
		for (const load of [api.loadMemoriesPage, api.loadSummariesPage]) {
			expect(load.mock.lastCall?.[1]).toMatchObject({ paging: "cursor" });
			expect(load.mock.lastCall?.[1].cursor).toBeUndefined();
			expect(load.mock.lastCall?.[1].offset ?? 0).toBe(0);
		}
		expect(ids()).toEqual([]);
	});

	it("renegotiates both streams on explicit restart", async () => {
		// Arrange
		await advance();
		// Act
		await loadFeedData({ restart: true });
		// Assert
		expect(api.loadMemoriesPage).toHaveBeenLastCalledWith("garden", options(20));
		expect(api.loadSummariesPage).toHaveBeenLastCalledWith("garden", options(50));
		expect(ids()).toEqual([]);
	});

	it.each(
		contexts.flatMap((context) => ["primary", "more"].map((stage) => ({ ...context, stage }))),
	)(
		"rejects late $stage data after live $name changes before another load",
		async ({ change, stage }) => {
			// Arrange
			if (stage === "more") await advance();
			const pendingPage = deferred();
			api.loadMemoriesPage.mockReturnValueOnce(pendingPage.promise);
			const before = [...ids()];
			// Act
			const pending = stage === "primary" ? loadFeedData() : hooks.loadMoreFeedPage();
			change();
			pendingPage.resolve(page(99, "stale-token"));
			await pending;
			// Assert
			expect(ids()).toEqual(before);
			expect(ids()).not.toContain(99);
		},
	);

	it("lets the latest concurrent primary request own continuation", async () => {
		// Arrange
		const old = deferred();
		api.loadMemoriesPage.mockReturnValueOnce(old.promise).mockResolvedValueOnce(page(2, "latest"));
		// Act
		const pending = loadFeedData();
		await loadFeedData();
		old.resolve(page(1, "stale"));
		await pending;
		await hooks.loadMoreFeedPage();
		// Assert
		expect(api.loadMemoriesPage).toHaveBeenLastCalledWith("garden", options(20, "latest"));
		expect(ids()).not.toContain(1);
	});
});

describe("Feed cursor unavailable recovery", () => {
	it.each(["head", "more"])(
		"restarts BOTH streams in plain offset mode after typed 409 during %s",
		async (stage) => {
			// Arrange
			state.feedQuery = "needle";
			if (stage === "more") await advance();
			const error = await unavailableError();
			api.loadMemoriesPage.mockRejectedValueOnce(error).mockResolvedValueOnce({
				items: page(9, null).items,
				pagination: { has_more: true, next_offset: 20 },
			});
			api.loadSummariesPage
				.mockResolvedValueOnce(page(19, "discarded", "session_summary"))
				.mockResolvedValueOnce({ items: [], pagination: { has_more: true, next_offset: 50 } });
			// Act
			if (stage === "head") await loadFeedData();
			else await hooks.loadMoreFeedPage();
			// Assert
			const q = "needle";
			expect(api.loadMemoriesPage).toHaveBeenLastCalledWith("garden", {
				view: "feed",
				limit: 20,
				offset: 0,
				scope: "all",
				q,
			});
			expect(api.loadSummariesPage).toHaveBeenLastCalledWith("garden", {
				view: "feed",
				limit: 50,
				offset: 0,
				scope: "all",
				q,
			});
			expect(ids()).toEqual([9]);
			await hooks.loadMoreFeedPage();
			expect(api.loadMemoriesPage).toHaveBeenLastCalledWith("garden", {
				view: "feed",
				limit: 20,
				offset: 20,
				scope: "all",
				q,
			});
			expect(api.loadSummariesPage).toHaveBeenLastCalledWith("garden", {
				view: "feed",
				limit: 50,
				offset: 50,
				scope: "all",
				q,
			});
		},
	);

	it("does not loop when an offset restart also fails with cursor_unavailable", async () => {
		// Arrange
		api.loadMemoriesPage.mockRejectedValue(await unavailableError());
		// Act
		await expect(loadFeedData()).rejects.toThrow();
		// Assert
		expect(api.loadMemoriesPage).toHaveBeenCalledTimes(2);
		expect(api.loadSummariesPage).toHaveBeenCalledTimes(2);
	});
});

describe("Feed cursor failures preserve progress", () => {
	it("keeps exhausted streams exhausted through a failed head refresh and retry", async () => {
		// Arrange
		await advance();
		await hooks.loadMoreFeedPage();
		api.loadMemoriesPage.mockRejectedValueOnce(new Error("temporary outage"));
		// Act
		await expect(loadFeedData()).rejects.toThrow();
		api.loadMemoriesPage.mockResolvedValueOnce(page(3, "head-only"));
		api.loadSummariesPage.mockResolvedValueOnce(page(13, "summary-head", "session_summary"));
		await loadFeedData();
		const before = api.loadMemoriesPage.mock.calls.length;
		await hooks.loadMoreFeedPage();
		// Assert
		expect(api.loadMemoriesPage).toHaveBeenCalledTimes(before);
		expect(hooks.pagination()).toMatchObject({ observationHasMore: false, summaryHasMore: false });
	});

	it.each(contexts)(
		"does not apply a late failure after live $name changes",
		async ({ change }) => {
			// Arrange
			let reject = (_reason: Error) => {};
			api.loadMemoriesPage.mockReturnValueOnce(
				new Promise((_resolve, fail) => {
					reject = fail;
				}),
			);
			const pending = loadFeedData();
			const handled = pending.catch(() => undefined);
			// Act
			change();
			reject(new Error("stale failure"));
			await handled;
			// Assert
			expect(mount.renderIntoFeedMount.mock.lastCall?.[1].props.errorText).toBeUndefined();
			expect(hooks.pagination()).toMatchObject({ observationHasMore: true, summaryHasMore: true });
		},
	);

	it.each(["head", "more"])(
		"retries the head after a %s failure without losing deep continuations",
		async (stage) => {
			// Arrange
			await advance();
			api.loadMemoriesPage.mockRejectedValueOnce(new Error("temporary outage"));
			// Act
			if (stage === "head") await expect(loadFeedData()).rejects.toThrow();
			else await hooks.loadMoreFeedPage().catch(() => undefined);
			const failedCount = api.loadMemoriesPage.mock.calls.length;
			vi.spyOn(document.documentElement, "scrollHeight", "get").mockReturnValue(0);
			hooks.maybeLoadMoreFeedPage();
			// Assert: automatic scroll waits for a successful explicit retry.
			expect(api.loadMemoriesPage).toHaveBeenCalledTimes(failedCount);
			expect(mount.renderIntoFeedMount.mock.lastCall?.[1].props.errorText).toBe(
				"Feed unavailable. Refresh and try again.",
			);
			vi.spyOn(document.documentElement, "scrollHeight", "get").mockReturnValue(100_000);
			api.loadMemoriesPage.mockResolvedValueOnce(page(3, "new-head"));
			api.loadSummariesPage.mockResolvedValueOnce(page(13, "new-summary", "session_summary"));
			await loadFeedData();
			expect(mount.renderIntoFeedMount.mock.lastCall?.[1].props.errorText).toBeUndefined();
			await hooks.loadMoreFeedPage();
			expect(api.loadMemoriesPage).toHaveBeenLastCalledWith(
				"garden",
				options(20, "observation:deep"),
			);
			expect(api.loadSummariesPage).toHaveBeenLastCalledWith("garden", options(50, "summary:deep"));
		},
	);
});
