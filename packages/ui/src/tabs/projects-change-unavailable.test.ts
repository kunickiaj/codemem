/* The Projects actions that used to rename a Project or change its Space, on the real API client.
 * The server here is an earlier version: it still makes both changes, and answers that it did. */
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
const WORKTREE = { ...GARDEN, cwd: "/work/garden-2", workspace_identity: `${IDENTITY}:worktree` };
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

const MAPPINGS = "/api/sync/sharing-domains/project-mappings";
const SAVED = {
	ok: true,
	accepted: true,
	deleted: true,
	mapping: { id: 7 },
	mappings: [{ id: 7 }],
};

/** The Projects as the server has them, and whether the first page lists them. */
let stored = { projects: [GARDEN], listed: true, review: REVIEW };
const refresh = vi.fn();
const request = vi.fn(async (url: string, _init?: RequestInit) => {
	const { pathname, searchParams } = new URL(url, "http://viewer.invalid");
	const found = stored.listed || searchParams.get("q") === IDENTITY;
	const projects = found ? stored.projects : [];
	const answers: Record<string, unknown> = {
		"/api/projects": { projects: ["garden", "orchard"] },
		"/api/sync/projects": { has_more: false, limit: 250, offset: 0, projects, total: 1 },
		"/api/sync/projects/reassign-project": RENAMED,
		"/api/sync/recipient-policy/v1/review": stored.review,
		"/api/sync/sharing-domains/settings": { mappings: [], projects: [], scopes: [] },
	};
	const answer = pathname.startsWith(MAPPINGS) ? SAVED : answers[pathname];
	return answer ? Response.json(answer) : Response.json({ error: "missing" }, { status: 404 });
});
const sent = () => request.mock.calls.map(([url, init]) => `${init?.method ?? "GET"} ${url}`);

async function showProjects(server: Partial<typeof stored> = {}): Promise<void> {
	stored = { projects: [GARDEN], listed: true, review: REVIEW, ...server };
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

const NAME_CHANGE = {
	title: "Project change unavailable",
	reason:
		"codemem can't confirm that the same devices would keep receiving the memories in garden under another Project name. No memories changed.",
};
const SPACE_CHANGE = {
	title: "Space change unavailable",
	reason:
		"codemem can't confirm that the same devices would keep receiving the memories in garden if its Space changed. You can't assign, change or remove its Space here. No memories changed.",
};

/** Each returns the control named for the change, and the one that focus should return to. */
const ENTRIES: Record<
	string,
	(title: string) => Promise<{ use: HTMLElement; focus: HTMLElement }>
> = {
	menu: async (title) => {
		const items = [...openActionMenu().querySelectorAll<HTMLElement>('[role="menuitem"]')];
		const use = items.find((item) => item.textContent === `${title}…`) as HTMLElement;
		return { use, focus: query(".feed-menu-trigger") as HTMLElement };
	},
	details: async (title) => {
		await act(async () => query(".project-details-toggle")?.click());
		const use = [...document.querySelectorAll<HTMLElement>(".settings-button")].find(
			(button) => button.textContent === `${title}…`,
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

const CLOSE = { open: click, closed: "Close", close: click };
const ESCAPE = { open: click, closed: "Escape", close: press("Escape") };
const KEYBOARD = { ...ESCAPE, open: press("Enter") };
const ROW = { row: "Project", projects: [GARDEN] };
const GROUP = { row: "group", projects: [GARDEN, WORKTREE] };
it.each([
	{ entry: "menu", ...ROW, ...NAME_CHANGE, ...CLOSE },
	{ entry: "menu", ...ROW, ...NAME_CHANGE, ...KEYBOARD },
	{ entry: "details", ...ROW, ...NAME_CHANGE, ...CLOSE },
	{ entry: "details", ...ROW, ...NAME_CHANGE, ...ESCAPE },
	{ entry: "review", ...ROW, ...NAME_CHANGE, ...CLOSE },
	{ entry: "review", ...ROW, ...NAME_CHANGE, ...ESCAPE },
	{ entry: "menu", ...ROW, ...SPACE_CHANGE, ...CLOSE },
	{ entry: "menu", ...ROW, ...SPACE_CHANGE, ...KEYBOARD },
	{ entry: "details", ...ROW, ...SPACE_CHANGE, ...CLOSE },
	{ entry: "details", ...ROW, ...SPACE_CHANGE, ...ESCAPE },
	{ entry: "menu", ...GROUP, ...SPACE_CHANGE, ...CLOSE },
	{ entry: "menu", ...GROUP, ...SPACE_CHANGE, ...KEYBOARD },
])(
	"explains '$title' from the $row's $entry without a request, and returns focus on $closed",
	async ({ entry, projects, title, reason, open, close }) => {
		// Arrange
		await showProjects({ projects });
		const checkbox = query(".project-inventory-select-cell input") as HTMLInputElement;
		await act(async () => checkbox.click());
		const { use, focus } = (await ENTRIES[entry]?.(title)) ?? {};
		if (!use || !focus) throw new Error("Expected a control");
		focus.focus();
		// Act
		await act(async () => void open(use));
		// Assert: the reason is in the dialog's own text, and there is nothing to fill in.
		await vi.waitFor(() => expect(dialog()).toBeTruthy());
		const labelled = (name: string) =>
			document.getElementById(dialog()?.getAttribute(name) ?? "")?.textContent;
		expect(labelled("aria-labelledby")).toBe(title);
		expect(labelled("aria-describedby")).toBe(reason);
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

it("offers no control that saves, narrows or removes a folder's Space", async () => {
	const mapped = { ...GARDEN, mapping_id: 7, resolution_reason: "exact_mapping" };
	await showProjects({ projects: [mapped] });
	await act(async () => query(".project-details-toggle")?.click());
	const actions = [
		"Space change unavailable…",
		"Project change unavailable…",
		"Forget local memories…",
	];
	const texts = (root: ParentNode | null, selector: string) =>
		[...(root?.querySelectorAll(selector) ?? [])].map((control) => control.textContent);
	expect(texts(query(".project-inventory-actions"), "button")).toEqual([
		"Project invitations paused…",
		...actions,
	]);
	expect(query(".project-inventory-details select")).toBeNull();
	expect(texts(openActionMenu(), '[role="menuitem"]')).toEqual(actions);
	expect(sent()).toEqual([]);
});

it.each([
	{
		what: "a name that two workspaces have",
		message:
			"Another workspace is also named garden. Review the git remote or path before assigning a non-local Sharing domain.",
		shown: "Another workspace is also named garden.",
	},
	{
		what: "linked checkouts in different Spaces",
		message:
			"Linked checkouts map this repository to different Sharing domains. Resolve the conflicting mappings before sharing this Project.",
		shown: "Linked checkouts map this repository to different Sharing domains.",
	},
	{
		what: "worktrees in different Spaces",
		message:
			"Repository worktrees resolve to conflicting Spaces. Memories go to your paired devices until the mappings agree.",
		shown:
			"Repository worktrees resolve to conflicting Spaces. Memories go to your paired devices.",
	},
	{
		what: "worktrees in different Spaces, from 0.51",
		message:
			"Repository worktrees resolve to conflicting Sharing domains. Memories stay Local only until the mappings agree.",
		shown: "Repository worktrees resolve to conflicting Sharing domains. Memories stay Local only.",
	},
	{
		what: "a warning this page doesn't know",
		message: "This Project has another problem.",
		shown: "This Project has another problem.",
	},
])("shows $what without an earlier server's advice to map folders", async ({ message, shown }) => {
	const severity = "warning" as const;
	const warning = { code: "fixture", message, requires_confirmation: true, severity };
	const flagged = { ...GARDEN, guardrail_warnings: [warning] };
	await showProjects({ projects: [flagged] });
	await act(async () => query(".project-details-toggle")?.click());
	expect(query(".project-warning-list")?.textContent).toBe(shown);

	await showProjects({ projects: [flagged, WORKTREE] });
	expect(query(".project-entry-review-details li")?.textContent).toBe(
		`Project entry: ${IDENTITY} — ${shown}`,
	);
});

it("shows an earlier server's Space suggestion without its advice to map the folder", async () => {
	const suggested = {
		...GARDEN,
		suggested_scope_id: "garden-team",
		suggestion_reason:
			"Garden Team is suggested because the git remote contains garden. Confirm before mapping; this does not grant peer access.",
	};
	await showProjects({ projects: [suggested] });
	await act(async () => query(".project-details-toggle")?.click());
	const field = [...document.querySelectorAll(".project-detail-pair")].find(
		(pair) => pair.querySelector("dt")?.textContent === "Suggestion reason",
	);
	expect(field?.querySelector("dd")?.textContent).toBe(
		"Garden Team is suggested because the git remote contains garden. This does not grant peer access.",
	);
});

const SPACE_REPAIR_UNAVAILABLE =
	"You can't repair this here because changing a folder's Space is unavailable.";
it.each([
	[
		"Assign a stable canonical Project identity.",
		"Sharing needs a path, Git remote, or workspace ID.",
	],
	[
		"Restore or replace the inactive enforcement boundary.",
		"Restore the inactive enforcement boundary.",
	],
	[
		"Assign each Project to its own managed scope and move its memories out of the shared boundary.",
		SPACE_REPAIR_UNAVAILABLE,
	],
	[
		"Repair the ambiguous legacy Project-to-scope mapping in Advanced settings.",
		SPACE_REPAIR_UNAVAILABLE,
	],
	["Ask the Space owner.", "Ask the Space owner."],
])("shows only available repairs when an earlier server says '%s'", async (repairAction, shown) => {
	const blockedItems = REVIEW.blockedItems.map((item) => ({ ...item, repairAction }));
	await showProjects({ review: { ...REVIEW, blockedItems } });
	const button = repairButton();
	expect(button?.textContent).toBe("Repair identity…");
	expect(document.getElementById(button?.getAttribute("aria-describedby") ?? "")?.textContent).toBe(
		shown,
	);
	expect(query(".recipient-policy-review-details")?.textContent).toBe(
		`Codemem requires source-state repair.${shown}`,
	);
});

const PEER_COPY = { ...GARDEN, read_only: true, read_only_reason: "peer_received" as const };
it.each([
	{ page: "doesn't list the Project", server: { listed: false } },
	{ page: "lists only a peer's copy", server: { projects: [{ ...PEER_COPY, session_count: 0 }] } },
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
	await showProjects({ projects: [{ ...GARDEN, memory_count: 0, session_count: 0 }] });
	const { use: item } = (await ENTRIES.menu?.(NAME_CHANGE.title)) ?? {};
	expect(item?.hasAttribute("data-disabled")).toBe(true);
	const { use: button } = (await ENTRIES.details?.(NAME_CHANGE.title)) ?? {};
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
