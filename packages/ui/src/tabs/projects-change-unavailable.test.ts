/* The Projects actions that used to rename a Project, on the real API client. The server here is
 * an earlier version: it still renames, and answers that it did. */
import { act } from "preact/test-utils";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openActionMenu } from "../menu-test-utils";

const notice = vi.hoisted(() => vi.fn());
vi.mock("../lib/notice", () => ({ showGlobalNotice: notice }));

import type { ProjectScopeInventoryProject } from "../lib/api/sync";
import { initProjectsTab, loadProjectsData } from "./projects";

const IDENTITY = "https://git.example.invalid/site/garden.git";
const GARDEN: ProjectScopeInventoryProject = {
	cwd: "/workspace/garden",
	display_project: "garden",
	git_branch: "main",
	git_remote: IDENTITY,
	group_key: "garden",
	guardrail_warnings: [],
	identity_source: "git_remote",
	latest_session_at: "2026-05-06T00:00:00Z",
	mapping_id: null,
	matched_pattern: null,
	memory_count: 11,
	origin_devices: [],
	project: "garden",
	resolution_reason: "local_default",
	resolved_scope_id: "local-default",
	session_count: 3,
	statuses: ["local_only"],
	suggested_scope_id: null,
	suggestion_reason: null,
	suggestion_signal: null,
	workspace_identity: IDENTITY,
};
const REVIEW = {
	version: 1,
	reviewItems: [],
	continuity: null,
	categoryCounts: { actionableReview: 0, preservedContinuity: 0, blockedRepair: 1 },
	blockedItems: [
		{
			blockedItemId: "blocked-1",
			finding: "Project identity is unstable.",
			ownerLabel: "Project owner",
			reason: "Codemem requires source-state repair.",
			repairAction: "Assign a stable canonical Project identity.",
			repair: { kind: "reassign_project", projectIdentity: IDENTITY, label: "Repair identity…" },
			version: 1,
		},
	],
};
const RENAMED = {
	ok: true,
	workspace_identity: IDENTITY,
	project: "garden",
	previous_projects: ["garden", "orchard"],
	moved_session_count: 3,
	moved_memory_count: 4,
};

/** The Project as the server has it, and whether the first page lists it. */
let stored = { project: GARDEN, listed: true };
const refresh = vi.fn();
const request = vi.fn(async (url: string, _init?: RequestInit) => {
	const { pathname, searchParams } = new URL(url, "http://viewer.invalid");
	const found = stored.listed || searchParams.get("q") === IDENTITY;
	const projects = found ? [stored.project] : [];
	const answers: Record<string, unknown> = {
		"/api/projects": { projects: ["garden", "orchard"] },
		"/api/sync/projects": { has_more: false, limit: 250, offset: 0, projects, total: 1 },
		"/api/sync/projects/reassign-project": RENAMED,
		"/api/sync/recipient-policy/v1/review": REVIEW,
		"/api/sync/sharing-domains/settings": { mappings: [], projects: [], scopes: [] },
	};
	const answer = answers[pathname];
	return answer ? Response.json(answer) : Response.json({ error: "missing" }, { status: 404 });
});
const sent = () => request.mock.calls.map(([url, init]) => `${init?.method ?? "GET"} ${url}`);

async function showProjects(server: Partial<typeof stored> = {}): Promise<void> {
	stored = { project: GARDEN, listed: true, ...server };
	initProjectsTab(refresh);
	await loadProjectsData();
	await vi.waitFor(() => expect(repairButton()).toBeTruthy());
	request.mockClear();
	refresh.mockClear();
}

const query = (selector: string) => document.querySelector<HTMLElement>(selector);
const repairButton = () => query(".recipient-policy-blocked-item button[aria-describedby]");
const dialog = () => query('[role="dialog"]');
const press = (key: string) => (target: HTMLElement) =>
	target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
const click = (target: HTMLElement) => target.click();

/** Each returns the control to use, and the one that focus should return to. */
const ENTRIES: Record<string, () => Promise<{ use: HTMLElement; focus: HTMLElement }>> = {
	menu: async () => {
		const items = openActionMenu().querySelectorAll<HTMLElement>('[role="menuitem"]');
		return { use: items[1] as HTMLElement, focus: query(".feed-menu-trigger") as HTMLElement };
	},
	details: async () => {
		await act(async () => query(".project-details-toggle")?.click());
		const use = [...document.querySelectorAll<HTMLElement>(".settings-button")].find(
			(button) => button.textContent === "Project change unavailable…",
		) as HTMLElement;
		return { use, focus: use };
	},
	review: async () => ({
		use: repairButton() as HTMLElement,
		focus: repairButton() as HTMLElement,
	}),
};

beforeEach(() => {
	vi.stubGlobal("fetch", request);
	document.body.innerHTML = `<input id="projectsSearch" /><select id="projectsStatusFilter"></select>
		<div id="projectsInventoryMeta"></div><div id="projectsInventoryList"></div>
		<div id="recipientPolicyReviewMount"></div>`;
});
afterEach(() => {
	document.body.innerHTML = "";
	vi.unstubAllGlobals();
	vi.clearAllMocks();
});

it.each([
	{ entry: "menu", open: click, closed: "Close", close: click },
	{ entry: "menu", open: press("Enter"), closed: "Escape", close: press("Escape") },
	{ entry: "details", open: click, closed: "Close", close: click },
	{ entry: "details", open: click, closed: "Escape", close: press("Escape") },
	{ entry: "review", open: click, closed: "Close", close: click },
	{ entry: "review", open: click, closed: "Escape", close: press("Escape") },
])(
	"explains from the $entry without a request, and returns focus on $closed",
	async ({ entry, open, close }) => {
		// Arrange
		await showProjects();
		const checkbox = query(".project-inventory-select-cell input") as HTMLInputElement;
		await act(async () => checkbox.click());
		const { use, focus } = (await ENTRIES[entry]?.()) ?? {};
		if (!use || !focus) throw new Error("Expected a control");
		focus.focus();
		// Act
		await act(async () => void open(use));
		// Assert: the reason is in the dialog's own text, and there is nothing to fill in.
		await vi.waitFor(() => expect(dialog()).toBeTruthy());
		const labelled = (name: string) =>
			document.getElementById(dialog()?.getAttribute(name) ?? "")?.textContent;
		expect(labelled("aria-labelledby")).toBe("Project change unavailable");
		expect(labelled("aria-describedby")).toBe(
			"codemem can't confirm that the same devices would keep receiving the memories in garden under another Project name. No memories changed.",
		);
		expect(dialog()?.querySelector("input, textarea, select, [role=combobox]")).toBeNull();
		const controls = [...(dialog()?.querySelectorAll("button") ?? [])];
		expect(controls.map((control) => control.textContent)).toEqual(["Close"]);
		// A closed menu returns focus in a timer, which could take it back from the dialog.
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(document.activeElement).toBe(controls[0]);
		// Act
		await act(async () => void close(controls[0] as HTMLElement));
		// Assert
		expect(dialog()).toBeNull();
		await vi.waitFor(() => expect(document.activeElement).toBe(focus));
		expect(document.body.style.pointerEvents).toBe("");
		expect(checkbox.checked).toBe(true);
		expect(sent()).toEqual([]);
		expect(refresh).not.toHaveBeenCalled();
		expect(notice).not.toHaveBeenCalled();
	},
);

const PEER_COPY = { ...GARDEN, read_only: true, read_only_reason: "peer_received" as const };
it.each([
	{ page: "doesn't list the Project", server: { listed: false } },
	{ page: "lists only a peer's copy", server: { project: { ...PEER_COPY, session_count: 0 } } },
])("explains a repair without a request when the page $page", async ({ server }) => {
	// An earlier server can write to its store when it lists Projects, so this can't look one up.
	await showProjects(server);
	const button = repairButton();
	await act(async () => button?.click());
	await vi.waitFor(() => expect(dialog()).toBeTruthy());
	expect(document.getElementById("projectChangeReason")?.textContent).toBe(
		"codemem can't confirm that the same devices would keep receiving the memories in this Project under another Project name. No memories changed.",
	);
	await act(async () => dialog()?.querySelector("button")?.click());
	await vi.waitFor(() => expect(document.activeElement).toBe(button));
	expect(sent()).toEqual([]);
	expect(refresh).not.toHaveBeenCalled();
	expect(notice).not.toHaveBeenCalled();
});

it("keeps a Project without sessions ineligible from every entry", async () => {
	await showProjects({ project: { ...GARDEN, memory_count: 0, session_count: 0 } });
	const { use: item } = (await ENTRIES.menu?.()) ?? {};
	expect(item?.textContent).toBe("Project change unavailable…");
	expect(item?.hasAttribute("data-disabled")).toBe(true);
	const { use: button } = (await ENTRIES.details?.()) ?? {};
	expect(button).toHaveProperty("disabled", true);
	expect(button?.title).toBe("No sessions are available to reassign for this saved mapping.");
	await act(async () => repairButton()?.click());
	await vi.waitFor(() =>
		expect(notice).toHaveBeenCalledExactlyOnceWith(
			"This Project cannot be reassigned because it has no local sessions with stable source evidence.",
			"warning",
		),
	);
	expect(dialog()).toBeNull();
	expect(sent()).toEqual([]);
});
