/* ADR 0009 slice 5b: the Split Projects list above the Projects table. */
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const notice = vi.hoisted(() => vi.fn());
vi.mock("../../lib/notice", () => ({ showGlobalNotice: notice }));

import type { SplitReviewItem } from "../../lib/api/project-records";
import { ProjectRecordDialogHost } from "./ProjectRecordDialogs";
import {
	projectRecordsState,
	recordDialog,
	refreshProjectRecords,
	splitReviewState,
} from "./project-record-state";
import { SplitProjects } from "./SplitProjects";

const PATH = "/api/sync/project-records/v1";
const LIST = {
	coordinator: true,
	admin: true,
	records: [],
	scopes: [
		{ scope_id: "space-personal", label: "Personal" },
		{ scope_id: "space-team", label: "Garden team" },
	],
};

function item(overrides: Partial<SplitReviewItem> = {}): SplitReviewItem {
	return {
		project_name: "garden",
		record_scope_id: null,
		spaces: [
			{ scope_id: "space-personal", label: "Personal", memories: 12 },
			{ scope_id: "space-team", label: "Garden team", memories: 4 },
			{ scope_id: "local-default", label: null, memories: 2 },
		],
		remotes: [
			{ remote: "example.com/team/garden", memories: 14 },
			{ remote: "example.com/fork/garden", memories: 2 },
			{ remote: null, memories: 2 },
		],
		suggested_scope_id: "space-team",
		suggestion_source: "mapping",
		resolve_remotes: ["example.com/team/garden", "example.com/fork/garden"],
		resolve_source_spaces: [],
		record_matches: false,
		can_write_records: true,
		...overrides,
	};
}

type Reply = { status?: number; body: unknown };
let routes: Record<string, Reply>;
let mount: HTMLDivElement;

beforeEach(() => {
	notice.mockReset();
	routes = {
		[`GET ${PATH}`]: { body: LIST },
		[`GET ${PATH}/review`]: { body: { items: [item()] } },
		[`GET ${PATH}/remotes?project=garden`]: {
			body: { remotes: [{ remote: "example.com/fork/garden", memories: 2 }] },
		},
	};
	vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
		const reply = routes[`${init?.method ?? "GET"} ${url}`] ?? {
			status: 503,
			body: { error: "coordinator_unavailable" },
		};
		return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200 });
	});
	mount = document.createElement("div");
	document.body.append(mount);
});

afterEach(() => {
	act(() => render(null, mount));
	mount.remove();
	recordDialog.value = null;
	projectRecordsState.value = { status: "loading" };
	splitReviewState.value = { status: "hidden" };
	vi.unstubAllGlobals();
});

const settle = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));

async function renderList() {
	await act(async () => {
		await refreshProjectRecords();
	});
	act(() =>
		render(
			<>
				<ProjectRecordDialogHost scopeLabels={{}} />
				<SplitProjects scopeLabels={{}} />
			</>,
			mount,
		),
	);
}

const section = () => mount.querySelector(".project-split-review");
const lines = () => [...mount.querySelectorAll(".project-split-item li, .project-split-item p")];
const remoteSummary = () => mount.querySelector(".project-split-remotes > summary");
const button = (name: string) =>
	[...document.querySelectorAll<HTMLButtonElement>("button")].find(
		(entry) => entry.textContent === name,
	);

describe("the Split Projects list", () => {
	it("lists each split Project with its Spaces, remotes and suggested Space", async () => {
		await renderList();

		expect(section()?.querySelector("h3")?.textContent).toBe("Split Projects 1");
		expect(mount.querySelector(".project-split-item strong")?.textContent).toBe("garden");
		expect(lines().map((line) => line.textContent)).toEqual([
			"Personal · 12 memories",
			"Garden team · 4 memories",
			"This device only · 2 memories",
			"Suggested Space: Garden team",
			"example.com/team/garden · 14 memories",
			"example.com/fork/garden · 2 memories",
			"Unknown remote · 2 memories",
		]);
		expect(remoteSummary()?.textContent).toBe("Remote details · 2 memories without a Git remote");
		expect(mount.querySelector<HTMLDetailsElement>(".project-split-remotes")?.open).toBe(false);
		const choose = button("Choose Space");
		expect(choose?.getAttribute("aria-label")).toBe("Choose Space for garden");
		expect(choose?.getAttribute("aria-haspopup")).toBe("dialog");
	});

	it("says sharing is paused for Projects with shared memories and no Space", async () => {
		routes[`GET ${PATH}/review`] = {
			body: {
				items: [
					item(),
					item({ project_name: "orchard" }),
					item({ project_name: "meadow", record_scope_id: "space-team" }),
				],
			},
		};
		await renderList();
		expect(mount.querySelector(".project-split-paused")?.textContent).toBe(
			"Sharing is paused. 2 Projects have no Space chosen, so memories don't sync. Choose a Space to resume.",
		);
	});

	it("says how many memories aren't counted, if any", async () => {
		await renderList();
		expect(section()?.textContent).not.toContain("Not counted");
		routes[`GET ${PATH}/review`] = { body: { items: [item()], unreadable: 3 } };
		await renderList();
		expect(section()?.textContent).toContain("Not counted: 3 memories this device can't read");
		routes[`GET ${PATH}/review`] = { body: { items: [], unreadable: 3 } };
		await renderList();
		expect(section()?.textContent).toContain("Not counted: 3 memories this device can't read");
	});

	it("does not say sharing is paused when every split Project has a Space", async () => {
		routes[`GET ${PATH}/review`] = {
			body: { items: [item({ record_scope_id: "space-team" })] },
		};
		await renderList();
		expect(mount.querySelector(".project-split-paused")).toBeNull();
	});

	it("counts one memory without a Git remote in the singular, and none without a count", async () => {
		routes[`GET ${PATH}/review`] = {
			body: {
				items: [
					item({ remotes: [{ remote: null, memories: 1 }] }),
					item({
						project_name: "orchard",
						remotes: [{ remote: "example.com/team/orchard", memories: 3 }],
					}),
				],
			},
		};

		await renderList();

		expect(
			[...mount.querySelectorAll(".project-split-remotes > summary")].map((s) => s.textContent),
		).toEqual(["Remote details · 1 memory without a Git remote", "Remote details"]);
	});

	it("names a suggestion from a committed Space move like any other, and shows none without one", async () => {
		routes[`GET ${PATH}/review`] = {
			body: {
				items: [
					item({ suggestion_source: "committed_move" }),
					item({ project_name: "orchard", suggested_scope_id: null, suggestion_source: null }),
				],
			},
		};

		await renderList();

		const suggestions = [...mount.querySelectorAll(".project-split-suggestion")];
		expect(suggestions.map((line) => line.textContent)).toEqual(["Suggested Space: Garden team"]);
		expect(section()?.querySelector("h3")?.textContent).toBe("Split Projects 2");
	});
});

describe("loading Split Projects", () => {
	it("keeps a long split list behind its count until expanded and preserves it on refresh", async () => {
		const items = Array.from({ length: 27 }, (_, i) => item({ project_name: `garden-${i}` }));
		routes[`GET ${PATH}/review`] = { body: { items } };
		await renderList();
		expect(section()?.querySelectorAll(".project-split-item")).toHaveLength(0);
		const toggle = section()?.querySelector<HTMLButtonElement>("button[aria-expanded]");
		expect(toggle?.textContent).toContain("Split Projects 27");
		act(() => toggle?.click());
		expect(section()?.querySelectorAll(".project-split-item")).toHaveLength(27);
		await act(async () => {
			await refreshProjectRecords();
		});
		expect(toggle?.getAttribute("aria-expanded")).toBe("true");
		expect(section()?.querySelectorAll(".project-split-item")).toHaveLength(27);
	});

	it.each([PATH, `${PATH}/review`])(
		"replaces stale rows after a 503 from %s and retries both reads",
		async (path) => {
			await renderList();
			expect(section()?.querySelector("strong")?.textContent).toBe("garden");

			routes[`GET ${path}`] = { status: 503, body: { error: "busy" } };
			act(() => void refreshProjectRecords());
			expect(section()?.querySelector("strong")?.textContent).toBe("garden");
			await settle();
			expect(mount.textContent).toContain("Split Projects are unavailable");
			expect(section()?.querySelector(".badge, .project-split-item")).toBeNull();
			expect(button("Choose Space")).toBeUndefined();

			routes[`GET ${PATH}`] = { body: { ...LIST, admin: false } };
			routes[`GET ${PATH}/review`] = { body: { items: [item({ project_name: "orchard" })] } };
			const retry = button("Retry");
			if (!retry) throw new Error("no Retry");
			act(() => retry.click());
			await settle();

			expect(section()?.querySelector("h3")?.textContent).toBe("Split Projects 1");
			expect(section()?.querySelector("strong")?.textContent).toBe("orchard");
			expect(button("Retry")).toBeUndefined();
			expect(button("Choose Space")).toBeUndefined();
		},
	);

	it("shows no section without split Projects or without a coordinator", async () => {
		routes[`GET ${PATH}/review`] = { body: { items: [] } };
		await renderList();
		expect(section()).toBeNull();

		routes[`GET ${PATH}`] = { body: { coordinator: false } };
		routes[`GET ${PATH}/review`] = { body: { items: [item()] } };
		await renderList();
		expect(section()).toBeNull();
	});
});

describe("Split Project actions", () => {
	it("keeps cached splits visible without offering Choose Space while offline", async () => {
		routes[`GET ${PATH}`] = { body: { ...LIST, stale: true } };
		await renderList();
		expect(section()?.querySelector("strong")?.textContent).toBe("garden");
		expect(button("Choose Space")).toBeUndefined();
	});

	it("shows no action or per-item note to a device without the admin secret", async () => {
		routes[`GET ${PATH}`] = { body: { ...LIST, admin: false } };

		await renderList();

		expect(button("Choose Space")).toBeUndefined();
		expect(mount.querySelector(".project-split-item button")).toBeNull();
		expect(mount.querySelector(".project-split-item")?.textContent).not.toContain(
			"Coordinator admin only",
		);
	});

	it("opens Choose Space on the current record's Space over an older suggestion", async () => {
		await renderList();
		// The record changed after the review list loaded: Choose Space reads it again.
		routes[`GET ${PATH}`] = {
			body: {
				...LIST,
				records: [
					{ project_name: "garden", scope_id: "space-personal", approved_remotes: [], revision: 4 },
				],
			},
		};

		const target = button("Choose Space");
		if (!target) throw new Error("no Choose Space");
		act(() => target.click());
		await settle();

		expect(document.querySelector<HTMLSelectElement>("#projectRecordSpace")?.value).toBe(
			"space-personal",
		);
	});

	it("opens Choose Space on the suggested Space and lists the unknown remote without Approve", async () => {
		await renderList();

		const target = button("Choose Space");
		if (!target) throw new Error("no Choose Space");
		act(() => target.click());
		await settle();

		const dialog = document.querySelector('[role="dialog"]');
		expect(dialog?.querySelector("h2")?.textContent).toBe("Choose Space for garden");
		expect(dialog?.querySelector<HTMLSelectElement>("#projectRecordSpace")?.value).toBe(
			"space-team",
		);
		const rows = [...(dialog?.querySelectorAll(".project-record-remotes li") ?? [])];
		const unknown = rows.find((row) => row.textContent?.startsWith("Unknown remote"));
		expect(unknown?.textContent).toBe("Unknown remote · 2 memories");
		expect(unknown?.querySelector("button")).toBeNull();
	});
});
