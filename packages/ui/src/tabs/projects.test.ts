import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openActionMenu } from "../menu-test-utils";

vi.mock("../lib/api", () => ({
	deleteSharingDomainProjectMapping: vi.fn(),
	forgetProjectInventoryMemories: vi.fn(),
	loadProjects: vi.fn(),
	loadCoordinatorAdminGroupsFiltered: vi.fn(),
	loadCoordinatorAdminStatus: vi.fn(),
	loadLegacyTeamSetupSummary: vi.fn(),
	loadProjectScopeInventory: vi.fn(),
	loadRecipientPolicyIntent: vi.fn(),
	loadRecipientPolicyReview: vi.fn(),
	loadSharingDomainSettings: vi.fn(),
	reassignProjectInventoryProject: vi.fn(),
	saveSharingDomainProjectMapping: vi.fn(),
	ProjectForgetConfirmationError: class ProjectForgetConfirmationError extends Error {
		preview: {
			confirmation_token: string;
			local_owned_memory_count: number;
			peer_owned_memory_count: number;
			workspace_identity: string;
		};

		constructor(preview: {
			confirmation_token: string;
			local_owned_memory_count: number;
			peer_owned_memory_count: number;
			workspace_identity: string;
		}) {
			super("Project forget confirmation required");
			this.preview = preview;
		}
	},
	RecipientPolicyReviewStaleError: class RecipientPolicyReviewStaleError extends Error {
		result: unknown;

		constructor(result: unknown) {
			super("Recipient policy review source state changed");
			this.result = result;
		}
	},
	resolveRecipientPolicyReview: vi.fn(),
	resolveRecipientPolicyReviewBulk: vi.fn(),
	saveSharingDomainProjectMappings: vi.fn(),
	checkSharingDomainProjectMappings: vi.fn(),
	SharingDomainGuardrailConfirmationError: class SharingDomainGuardrailConfirmationError extends Error {
		requiredGuardrailTokens: string[];
		guardrailWarnings: Array<{ code?: string; message: string }>;

		constructor(input: {
			required_guardrail_tokens?: string[];
			guardrail_warnings?: Array<{ code?: string; message: string }>;
		}) {
			super("Sharing domain guardrail confirmation required");
			this.requiredGuardrailTokens = input.required_guardrail_tokens ?? [];
			this.guardrailWarnings = input.guardrail_warnings ?? [];
		}
	},
}));

vi.mock("../lib/notice", () => ({ showGlobalNotice: vi.fn() }));
vi.mock("./project-sharing", () => ({
	openProjectShareFlow: vi.fn(),
	renderProjectShareFlow: vi.fn(),
}));
vi.mock("./recipient-policy-management", () => ({
	mountRecipientPolicyManagement: vi.fn(),
	openRecipientPolicyManagement: vi.fn(),
}));
vi.mock("./sync/sync-dialogs", () => ({ openSyncInputDialog: vi.fn() }));

import * as api from "../lib/api";
import type {
	LegacyTeamSetupSummaryResponseV1,
	ProjectMappingBulkCheck,
	ProjectScopeInventoryProject,
	ProjectScopeInventoryResult,
	RecipientPolicyIntentGraphV1,
	RecipientPolicyReviewItemV1,
	RecipientPolicyReviewListV1,
} from "../lib/api/sync";
import { showGlobalNotice } from "../lib/notice";
import { state } from "../lib/state";
import * as projectSharing from "./project-sharing";
import {
	getProjectsInventoryController,
	initProjectsTab,
	loadProjectsData,
	type ProjectsInventoryViewModel,
} from "./projects";
import { projectRecordsState } from "./projects/project-record-state";
import * as recipientPolicyManagement from "./recipient-policy-management";
import { openSyncInputDialog } from "./sync/sync-dialogs";
import { teamSetupRecoveryReason } from "./team-setup-recovery";

function inventoryPage(
	projects: ProjectScopeInventoryProject[] = [],
	overrides: Partial<Omit<ProjectScopeInventoryResult, "projects">> = {},
): ProjectScopeInventoryResult {
	return {
		has_more: false,
		limit: 250,
		offset: 0,
		projects,
		total: projects.length,
		...overrides,
	};
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason: unknown) => void;
	const promise = new Promise<T>((resolvePromise, rejectPromise) => {
		resolve = resolvePromise;
		reject = rejectPromise;
	});
	return { promise, resolve, reject };
}

/**
 * A row key as the server would send it. Tests that care about grouping pass `group_key`;
 * others get one key per remote, name or identity.
 */
function fixtureGroupKey(project: ProjectScopeInventoryProject): string {
	if (project.git_remote) return `git:${project.git_remote}`;
	if (project.project) return `project:${project.project}`;
	return `identity:${project.workspace_identity}`;
}

function project(
	overrides: Partial<ProjectScopeInventoryProject> = {},
): ProjectScopeInventoryProject {
	const fields = projectFields(overrides);
	return { group_key: fixtureGroupKey(fields), ...fields };
}

function projectFields(
	overrides: Partial<ProjectScopeInventoryProject> = {},
): ProjectScopeInventoryProject {
	return {
		cwd: "/workspace/work/exampleco/api",
		display_project: "api",
		git_branch: "main",
		git_remote: "https://git.example.invalid/exampleco/api.git",
		guardrail_warnings: [],
		identity_source: "git_remote",
		latest_session_at: "2026-05-06T00:00:00Z",
		mapping_id: null,
		matched_pattern: null,
		memory_count: 1,
		origin_devices: [],
		project: "api",
		resolution_reason: "local_default",
		resolved_scope_id: "local-default",
		session_count: 1,
		statuses: ["local_only"],
		suggested_scope_id: null,
		suggestion_reason: null,
		suggestion_signal: null,
		workspace_identity: "https://git.example.invalid/exampleco/api.git",
		...overrides,
	};
}

function reviewItem(
	overrides: Partial<RecipientPolicyReviewItemV1> = {},
): RecipientPolicyReviewItemV1 {
	const preview = {
		affectedDeviceCount: 2,
		affectedMemoryCount: 12,
		affectedProjectCount: 1,
		effect: "none" as const,
		effectiveDevices: [
			{
				assignment: "assigned" as const,
				deviceId: "private-device-id",
				displayName: "Adam’s Mac",
				identityId: "private-identity-id",
			},
			{
				assignment: "unassigned" as const,
				deviceId: "private-build-device-id",
				displayName: "Build host",
				identityId: null,
			},
		],
		projects: [{ canonicalIdentity: "private-project-id", displayName: "Codemem" }],
		requiresDecisionInput: false,
	};
	return {
		conditionCode: "suggest_team_candidate",
		finding: "Older project sharing needs a decision.",
		options: [
			{
				affectedDeviceCount: 2,
				affectedMemoryCount: 12,
				affectedProjectCount: 1,
				decision: "keep_current_setup",
				effect: "none",
				label: "Keep current setup unchanged",
				preview,
			},
			{
				affectedDeviceCount: 2,
				affectedMemoryCount: 12,
				affectedProjectCount: 1,
				decision: "reject_suggestion",
				effect: "none",
				label: "Reject suggestion",
				preview,
			},
			{
				affectedDeviceCount: 2,
				affectedMemoryCount: 12,
				affectedProjectCount: 1,
				decision: "choose_recipients",
				effect: "metadata_only",
				label: "Choose recipients",
				preview: { ...preview, effect: "metadata_only", requiresDecisionInput: true },
			},
		],
		reason: "Review current recipient evidence for Codemem.",
		projectGroup: { displayName: "Codemem", identity: "private-project-id" },
		recommendedDecision: "keep_current_setup",
		resolution: null,
		reviewItemId: "review-1",
		sourceFingerprint: "fingerprint-1",
		state: "open",
		version: 1,
		...overrides,
	};
}

function recipientReview(
	overrides: Partial<RecipientPolicyReviewListV1> = {},
): RecipientPolicyReviewListV1 {
	const reviewItems = overrides.reviewItems ?? [reviewItem()];
	const blockedItems = overrides.blockedItems ?? [];
	const continuity =
		overrides.continuity === undefined
			? { findingCount: 1 as const, state: "legacy_access_preserved" as const }
			: overrides.continuity;
	const categoryCounts = overrides.categoryCounts ?? {
		actionableReview: reviewItems.length,
		preservedContinuity: Math.max(0, (continuity?.findingCount ?? 0) - reviewItems.length),
		blockedRepair: blockedItems.length,
	};
	return {
		blockedItems,
		categoryCounts,
		continuity,
		reviewItems,
		version: overrides.version ?? 1,
	};
}

function blockedProjectRepair(
	projectIdentity: string,
	overrides: Partial<Omit<RecipientPolicyReviewListV1["blockedItems"][number], "repair">> = {},
): RecipientPolicyReviewListV1["blockedItems"][number] {
	return {
		blockedItemId: "blocked-1",
		finding: "Project identity is unstable.",
		ownerLabel: "Project owner",
		reason: "Codemem requires source-state repair.",
		repairAction: "Open Project administration.",
		repair: {
			kind: "open_project_administration",
			projectIdentity,
			label: "Open Project administration",
		},
		version: 1,
		...overrides,
	};
}

function recipientIntent(
	overrides: Partial<RecipientPolicyIntentGraphV1> = {},
): RecipientPolicyIntentGraphV1 {
	return {
		version: 1,
		identities: [
			{
				version: 1,
				identityId: "identity-adam",
				displayName: "Adam",
				kind: "personal",
				verification: "local",
				status: "active",
				mergedIntoIdentityId: null,
			},
		],
		teams: [{ version: 1, teamId: "team-example", displayName: "ExampleCo", status: "active" }],
		teamMemberships: [],
		identityDevices: [],
		projectRecipients: [],
		...overrides,
	};
}

function mountProjectsDom() {
	document.body.innerHTML = `
		<input id="projectsSearch" />
		<select id="projectsStatusFilter"></select>
		<div id="projectsInventoryMeta"></div>
		<div id="projectsInventorySkeleton"></div>
		<div id="projectsInventoryList"></div>
		<div id="projectShareFlowMount"></div>
		<div id="recipientPolicyReviewMount"></div>
		<div id="recipientPolicyManagementMount"></div>
		<button id="projectsShareSelected"></button>
		<div id="projectsSelectionStatus"></div>
		<div class="projects-pagination">
			<button id="projectsPrevPage"></button>
			<button id="projectsNextPage"></button>
		</div>
	`;
}

async function flushAsyncWork() {
	for (let i = 0; i < 5; i += 1) {
		await new Promise((resolve) => setTimeout(resolve, 0));
	}
}

/** A Project or group row's own show/hide button. */
function rowToggle(row: Element | null | undefined): HTMLButtonElement | null {
	return (
		row?.querySelector<HTMLButtonElement>(
			":scope > .project-inventory-row-header .project-details-toggle",
		) ?? null
	);
}

async function expandProject(row = document.querySelector(".project-inventory-row")) {
	const toggle = rowToggle(row);
	if (!toggle) throw new Error("Missing Project details button");
	if (toggle.getAttribute("aria-expanded") === "false") toggle.click();
	await flushAsyncWork();
}

/** Whether a row's details panel, or a group's Space assignment, is shown. */
function panelOpen(panel: Element | null | undefined): boolean | undefined {
	if (!panel) return undefined;
	return panel.closest<HTMLElement>("tr")?.hidden === false;
}

/** A row's details panel, not the panels of a group's entries. */
function rowPanel(row: Element | null | undefined): HTMLElement | null {
	return (
		row?.querySelector<HTMLElement>(
			":scope > .project-inventory-details-row .project-inventory-details",
		) ?? null
	);
}

function buttonNamed(name: string, root: ParentNode = document): HTMLButtonElement | undefined {
	return [...root.querySelectorAll<HTMLButtonElement>("button")].find(
		(button) => button.textContent?.trim() === name,
	);
}

function setupProjectsTest() {
	mountProjectsDom();
	// The server accepts a group's Space unless a test says otherwise.
	vi.mocked(api.checkSharingDomainProjectMappings).mockResolvedValue({
		accepted: true,
		reviewWarnings: [],
	});
	state.lastProjectCoordinatorAdminGroups = [
		{ archived_at: null, display_name: "ExampleCo Team", group_id: "exampleco" },
	];
	vi.mocked(api.loadCoordinatorAdminStatus).mockResolvedValue({
		has_admin_secret: true,
		readiness: "ready",
	});
	vi.mocked(api.loadCoordinatorAdminGroupsFiltered).mockResolvedValue({
		items: [{ archived_at: null, display_name: "ExampleCo Team", group_id: "exampleco" }],
	});
	vi.mocked(api.loadSharingDomainSettings).mockResolvedValue({
		local_default_scope_id: "local-default",
		mappings: [],
		projects: [],
		scopes: [
			{
				authority_type: "local",
				kind: "system",
				label: "Paired devices",
				scope_id: "local-default",
				status: "active",
			},
			{
				authority_type: "local",
				kind: "system",
				label: "Legacy shared review",
				scope_id: "legacy-shared-review",
				status: "active",
			},
			{
				authority_type: "coordinator",
				group_id: "exampleco",
				kind: "team_default",
				label: "ExampleCo Work",
				scope_id: "exampleco-work",
				status: "active",
			},
		],
	});
	vi.mocked(api.loadRecipientPolicyReview).mockResolvedValue({
		blockedItems: [],
		categoryCounts: {
			actionableReview: 0,
			preservedContinuity: 0,
			blockedRepair: 0,
		},
		continuity: null,
		reviewItems: [],
		version: 1,
	});
	vi.mocked(api.loadRecipientPolicyIntent).mockResolvedValue(recipientIntent());
	vi.mocked(api.loadLegacyTeamSetupSummary).mockResolvedValue({ version: 1, candidates: [] });
	vi.mocked(api.resolveRecipientPolicyReview).mockResolvedValue({
		errorCode: null,
		idempotent: false,
		reviewItemId: "review-1",
		sourceFingerprint: "fingerprint-1",
		status: "applied",
	});
	vi.mocked(api.resolveRecipientPolicyReviewBulk).mockResolvedValue({ version: 1, results: [] });
	vi.mocked(api.loadProjects).mockResolvedValue(["api", "codemem"]);
	vi.mocked(api.reassignProjectInventoryProject).mockResolvedValue({
		moved_memory_count: 1,
		moved_session_count: 1,
		previous_projects: ["api"],
		project: "codemem",
		workspace_identity: "https://git.example.invalid/exampleco/api.git",
	});
	vi.mocked(api.forgetProjectInventoryMemories).mockResolvedValue({
		confirmation_token: "token",
		confirmed: true,
		forgotten_memory_count: 1,
		local_owned_memory_count: 1,
		peer_owned_memory_count: 0,
		workspace_identity: "https://git.example.invalid/exampleco/api.git",
	});
}

function cleanupProjectsTest(): void {
	vi.clearAllMocks();
	vi.unstubAllGlobals();
	projectRecordsState.value = { status: "loading" };
	state.lastProjectCoordinatorAdminGroups = [];
	state.lastCoordinatorAdminStatus = null;
	state.lastCoordinatorAdminGroups = [];
	document.body.innerHTML = "";
}

beforeEach(setupProjectsTest);
afterEach(cleanupProjectsTest);

describe("Projects tab", () => {
	it("keeps the empty state hidden until inventory resolves", () => {
		vi.mocked(api.loadProjectScopeInventory).mockReturnValueOnce(new Promise(() => {}));

		initProjectsTab(() => {});
		void loadProjectsData();

		expect(document.getElementById("projectsInventorySkeleton")).not.toBeNull();
		expect(document.body.textContent).not.toContain("No matching projects");
		expect(document.querySelector("option[value='needs_attention']")?.textContent).toBe(
			"Sharing warnings",
		);
	});

	it("shows empty inventory without bogus pagination range", async () => {
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage([], { limit: 25 }));

		initProjectsTab(() => {});
		await loadProjectsData();

		expect(document.getElementById("projectsInventoryMeta")?.textContent).toBe("0 projects");
		expect(document.body.textContent).not.toContain("showing 1-0");
		expect(api.loadProjectScopeInventory).toHaveBeenCalledWith(
			expect.objectContaining({ limit: 250 }),
		);
		expect(document.getElementById("projectsInventorySkeleton")).toBeNull();
	});

	it("keeps Advanced recovery snapshots untouched when Project Team-name refresh fails", async () => {
		state.lastCoordinatorAdminStatus = {
			active_group: "retained-group",
			readiness: "ready",
		};
		state.lastCoordinatorAdminGroups = [
			{ archived_at: null, display_name: "Retained Team", group_id: "retained-group" },
		];
		vi.mocked(api.loadCoordinatorAdminStatus).mockRejectedValue(
			new Error("project refresh failed"),
		);
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage([], { limit: 25 }));

		initProjectsTab(() => {});
		await loadProjectsData();
		await flushAsyncWork();

		expect(state.lastCoordinatorAdminStatus?.active_group).toBe("retained-group");
		expect(state.lastCoordinatorAdminGroups).toEqual([
			{ archived_at: null, display_name: "Retained Team", group_id: "retained-group" },
		]);
		expect(state.lastProjectCoordinatorAdminGroups).toEqual([]);
	});
});

function projectsRecipientPolicyReviewSurfaceTests(): void {
	it("omits preserved continuity from mixed review and repair state", async () => {
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage());
		vi.mocked(api.loadRecipientPolicyReview).mockResolvedValue({
			...recipientReview(),
			blockedItems: [
				{
					blockedItemId: "blocked-1",
					finding: "Project identity is unstable.",
					ownerLabel: "Project owner",
					reason: "Codemem requires source-state repair.",
					repairAction: "Assign a stable canonical Project identity.",
					repair: {
						kind: "reassign_project",
						projectIdentity: "/workspace/unstable",
						label: "Repair Project identity…",
					},
					version: 1,
				},
			],
			categoryCounts: {
				actionableReview: 1,
				preservedContinuity: 36,
				blockedRepair: 1,
			},
			continuity: { findingCount: 37, state: "legacy_access_preserved" },
		});

		await loadProjectsData();

		const surface = document.querySelector(".recipient-policy-review");
		expect(surface?.textContent).toContain("Sharing review 1");
		expect(surface?.textContent).not.toContain("Not recorded");
		expect(surface?.textContent).toContain("Blocked repairs 1");
		expect(surface?.textContent).not.toContain("Preserved legacy continuity");
		expect(surface?.textContent).not.toContain("preserved legacy findings");
		const reviewCopy = surface?.querySelector(".recipient-policy-review-decisions")?.textContent;
		expect(reviewCopy).not.toContain("Suggested:");
		expect(
			surface?.querySelector<HTMLDivElement>("[id^='recipient-policy-details-']")?.hidden,
		).toBe(true);
		expect(reviewCopy).not.toContain("Action is required");
		expect(surface?.textContent).toContain("Owner: Project owner");
		expect(surface?.querySelectorAll("button")).toHaveLength(5);
		expect(surface?.textContent).toContain("Repair Project identity…");
		expect(
			document.querySelectorAll(
				".recipient-policy-review-decisions > .recipient-policy-review-item",
			),
		).toHaveLength(1);
		expect(buttonNamed("Apply")).toBeDefined();
		expect(document.querySelector(".recipient-policy-review-continuity")).toBeNull();
	});

	it("folds local Identity suggestions into the Projects card above the table", async () => {
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage([project()]));
		vi.mocked(api.loadRecipientPolicyReview).mockResolvedValue(
			recipientReview({ reviewItems: [reviewItem({ conditionCode: "suggest_local_identity" })] }),
		);

		await loadProjectsData();

		expect(document.getElementById("recipientPolicyReviewMount")?.hidden).toBe(true);
		expect(document.querySelector(".recipient-policy-review")).toBeNull();
		const list = document.getElementById("projectsInventoryList");
		const disclosure = list?.querySelector("details.recipient-policy-optional-details");
		expect(disclosure?.querySelector("summary")?.textContent).toBe("1 optional sharing suggestion");
		expect((disclosure as HTMLDetailsElement | null)?.open).toBe(false);
		const table = list?.querySelector("table");
		if (!disclosure || !table) throw new Error("disclosure or table missing");
		expect(
			disclosure.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING,
		).toBeTruthy();
	});

	it("renders sharing-decision load errors", async () => {
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage());
		vi.mocked(api.loadRecipientPolicyReview).mockRejectedValue(new Error("Review unavailable"));

		await loadProjectsData();

		const surface = document.querySelector(".recipient-policy-review");
		expect(surface?.querySelector("h2")?.textContent).toBe("Sharing review");
		expect(surface?.querySelector('[role="status"]')?.textContent).toContain("Review unavailable");
	});
}

describe("Projects recipient policy review surface", projectsRecipientPolicyReviewSurfaceTests);

function projectsRecipientPolicyGroupedResolutionTests(): void {
	it("groups repository worktrees and applies one decision with every item fingerprint", async () => {
		const first = reviewItem({
			projectGroup: { displayName: "Codemem", identity: "https://example.test/codemem.git" },
		});
		const second = reviewItem({
			projectGroup: { displayName: "Codemem", identity: "https://example.test/codemem.git" },
			reviewItemId: "review-2",
			sourceFingerprint: "fingerprint-2",
			options: first.options.map((option) => ({
				...option,
				preview: {
					...option.preview,
					affectedMemoryCount: 3,
					projects: [{ canonicalIdentity: "/worktrees/second", displayName: "Codemem" }],
				},
			})),
		});
		first.options = first.options.map((option) => ({
			...option,
			preview: {
				...option.preview,
				projects: [{ canonicalIdentity: "/worktrees/first", displayName: "Codemem" }],
			},
		}));
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage());
		vi.mocked(api.loadRecipientPolicyReview)
			.mockResolvedValueOnce(recipientReview({ reviewItems: [first, second] }))
			.mockResolvedValue(recipientReview({ reviewItems: [] }));
		vi.mocked(api.resolveRecipientPolicyReviewBulk).mockResolvedValue({
			version: 1,
			results: [
				{
					errorCode: null,
					idempotent: false,
					reviewItemId: "review-1",
					sourceFingerprint: "fingerprint-1",
					status: "applied",
				},
				{
					errorCode: null,
					idempotent: false,
					reviewItemId: "review-2",
					sourceFingerprint: "fingerprint-2",
					status: "applied",
				},
			],
		});

		await loadProjectsData();

		expect(document.querySelectorAll(".recipient-policy-review-item")).toHaveLength(1);
		expect(
			document.querySelector<HTMLDivElement>("[id^='recipient-policy-details-']")?.hidden,
		).toBe(true);
		const decisions = document.querySelector(".recipient-policy-review-decisions");
		if (!decisions) throw new Error("review decisions missing");
		buttonNamed("Review this suggestion", decisions)?.click();
		expect(document.body.textContent).toContain("/worktrees/first");
		expect(document.body.textContent).toContain("/worktrees/second");
		expect(document.body.textContent).toContain(
			"Review context: 2 Projects · 15 memories · 2 devices",
		);
		buttonNamed("Apply")?.click();
		await flushAsyncWork();

		expect(api.resolveRecipientPolicyReviewBulk).toHaveBeenCalledWith([
			{
				decision: "keep_current_setup",
				reviewItemId: "review-1",
				sourceFingerprint: "fingerprint-1",
			},
			{
				decision: "keep_current_setup",
				reviewItemId: "review-2",
				sourceFingerprint: "fingerprint-2",
			},
		]);
		expect(document.querySelector(".recipient-policy-review-item")).toBeNull();
	});
}

describe(
	"Projects recipient policy grouped resolution",
	projectsRecipientPolicyGroupedResolutionTests,
);

function projectsRecipientPolicyBulkTests(): void {
	it("chunks repository decisions to the bulk endpoint limit", async () => {
		const reviewItems = Array.from({ length: 101 }, (_, index) =>
			reviewItem({
				projectGroup: {
					displayName: "Codemem",
					identity: "https://example.test/codemem.git",
				},
				reviewItemId: `review-${index}`,
				sourceFingerprint: `fingerprint-${index}`,
			}),
		);
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage());
		vi.mocked(api.loadRecipientPolicyReview)
			.mockResolvedValueOnce(recipientReview({ reviewItems }))
			.mockResolvedValue(recipientReview({ reviewItems: [] }));
		vi.mocked(api.resolveRecipientPolicyReviewBulk).mockImplementation(async (requests) => ({
			version: 1,
			results: requests.map((request) => ({
				errorCode: null,
				idempotent: false,
				reviewItemId: request.reviewItemId,
				sourceFingerprint: request.sourceFingerprint,
				status: "applied" as const,
			})),
		}));

		await loadProjectsData();
		buttonNamed("Apply")?.click();
		await flushAsyncWork();

		expect(api.resolveRecipientPolicyReviewBulk).toHaveBeenCalledTimes(2);
		expect(vi.mocked(api.resolveRecipientPolicyReviewBulk).mock.calls[0]?.[0]).toHaveLength(100);
		expect(vi.mocked(api.resolveRecipientPolicyReviewBulk).mock.calls[1]?.[0]).toHaveLength(1);
	});

	it("refreshes after a later repository decision batch fails", async () => {
		const reviewItems = Array.from({ length: 101 }, (_, index) =>
			reviewItem({
				projectGroup: {
					displayName: "Codemem",
					identity: "https://example.test/codemem.git",
				},
				reviewItemId: `review-${index}`,
				sourceFingerprint: `fingerprint-${index}`,
			}),
		);
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage());
		vi.mocked(api.loadRecipientPolicyReview)
			.mockResolvedValueOnce(recipientReview({ reviewItems }))
			.mockResolvedValue(
				recipientReview({ reviewItems: [reviewItems[100] as RecipientPolicyReviewItemV1] }),
			);
		vi.mocked(api.resolveRecipientPolicyReviewBulk)
			.mockImplementationOnce(async (requests) => ({
				version: 1,
				results: requests.map((request) => ({
					errorCode: null,
					idempotent: false,
					reviewItemId: request.reviewItemId,
					sourceFingerprint: request.sourceFingerprint,
					status: "applied" as const,
				})),
			}))
			.mockRejectedValueOnce(new Error("Second batch failed"));

		await loadProjectsData();
		buttonNamed("Apply")?.click();
		await flushAsyncWork();

		expect(api.loadRecipientPolicyReview).toHaveBeenCalledTimes(2);
		expect(document.querySelectorAll(".recipient-policy-review-item")).toHaveLength(1);
		expect(document.body.textContent).toContain("Second batch failed");
	});
}

describe("Projects recipient policy bulk resolution", projectsRecipientPolicyBulkTests);

function projectsRecipientPolicySafetyTests(): void {
	it("keeps review decisions separate from explicit recipient editing", async () => {
		const selected = project();
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage([selected]));
		vi.mocked(api.loadRecipientPolicyReview).mockResolvedValue(recipientReview());
		await loadProjectsData();

		expect(recipientPolicyManagement.openRecipientPolicyManagement).not.toHaveBeenCalled();
		expect(api.resolveRecipientPolicyReview).not.toHaveBeenCalled();
		buttonNamed("Review this suggestion")?.click();
		await flushAsyncWork();
		expect(recipientPolicyManagement.openRecipientPolicyManagement).not.toHaveBeenCalled();
		expect(api.resolveRecipientPolicyReview).not.toHaveBeenCalled();
		buttonNamed("Update sharing")?.click();
		expect(recipientPolicyManagement.openRecipientPolicyManagement).toHaveBeenCalled();
		expect(api.resolveRecipientPolicyReview).not.toHaveBeenCalled();
	});

	it("directs recipient changes to Update sharing rather than a review response", async () => {
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage());
		vi.mocked(api.loadRecipientPolicyReview).mockResolvedValue(recipientReview());

		await loadProjectsData();
		const select = document.querySelector<HTMLSelectElement>(".recipient-policy-review-select");
		const submit = buttonNamed("Apply");
		if (!select || !submit) throw new Error("review decision controls missing");
		expect([...select.options].map((option) => option.value)).not.toContain("choose_recipients");
		expect(submit.disabled).toBe(false);
		expect(api.resolveRecipientPolicyReview).not.toHaveBeenCalled();
	});

	it("keeps stale findings open and refreshes their fingerprints", async () => {
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage());
		vi.mocked(api.loadRecipientPolicyReview)
			.mockResolvedValueOnce(recipientReview())
			.mockResolvedValue(
				recipientReview({
					reviewItems: [reviewItem({ sourceFingerprint: "fingerprint-refreshed" })],
				}),
			);
		vi.mocked(api.resolveRecipientPolicyReview).mockRejectedValueOnce(
			new api.RecipientPolicyReviewStaleError({
				errorCode: "source_fingerprint_stale",
				idempotent: false,
				reviewItemId: "review-1",
				sourceFingerprint: "fingerprint-1",
				status: "stale",
			}),
		);

		await loadProjectsData();
		buttonNamed("Apply")?.click();
		await flushAsyncWork();

		expect(document.querySelector(".recipient-policy-review-item")).not.toBeNull();
		expect(document.body.textContent).toContain("Changed since loaded");
		expect(api.loadRecipientPolicyReview).toHaveBeenCalledTimes(2);

		// A retry must use the refreshed evidence, not the rejected fingerprint.
		buttonNamed("Apply")?.click();
		await flushAsyncWork();
		expect(api.resolveRecipientPolicyReview).toHaveBeenNthCalledWith(2, {
			decision: "keep_current_setup",
			reviewItemId: "review-1",
			sourceFingerprint: "fingerprint-refreshed",
		});
	});

	it("restores review-control focus after source data refreshes", async () => {
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage());
		vi.mocked(api.loadRecipientPolicyReview)
			.mockResolvedValueOnce(recipientReview())
			.mockResolvedValueOnce(
				recipientReview({
					reviewItems: [reviewItem({ sourceFingerprint: "fingerprint-refreshed" })],
				}),
			);

		await loadProjectsData();
		const original = document.querySelector<HTMLSelectElement>(".recipient-policy-review-select");
		if (original) {
			original.value = "reject_suggestion";
			original.dispatchEvent(new Event("change"));
		}
		original?.focus();
		await loadProjectsData();

		const refreshed = document.querySelector<HTMLSelectElement>(".recipient-policy-review-select");
		expect(refreshed).toBe(original);
		expect(refreshed?.value).toBe("reject_suggestion");
		expect(document.activeElement).toBe(refreshed);
	});
}

describe("Projects recipient policy safety", projectsRecipientPolicySafetyTests);

function projectsRecipientPolicyResultEdgeCaseTests(): void {
	it("re-enables unchanged grouped controls after a non-applied bulk result", async () => {
		const second = reviewItem({ reviewItemId: "review-2", sourceFingerprint: "fingerprint-2" });
		const review = recipientReview({ reviewItems: [reviewItem(), second] });
		vi.mocked(api.loadRecipientPolicyReview).mockResolvedValue(review);
		vi.mocked(api.resolveRecipientPolicyReviewBulk).mockResolvedValue({
			version: 1,
			results: [
				{
					errorCode: "resolution_conflict",
					idempotent: false,
					reviewItemId: "review-1",
					sourceFingerprint: "fingerprint-1",
					status: "conflict",
				},
			],
		});

		await loadProjectsData();
		buttonNamed("Apply")?.click();
		await flushAsyncWork();

		expect(
			document.querySelector<HTMLSelectElement>(".recipient-policy-review-select")?.disabled,
		).toBe(false);
		expect(buttonNamed("Apply")?.disabled).toBe(false);
		expect(document.body.textContent).not.toContain("Applying…");
	});

	it("counts a project's memories once across device-scoped review items", async () => {
		const first = reviewItem({ conditionCode: "unassigned_effective_device" });
		const second = reviewItem({
			conditionCode: "unassigned_effective_device",
			reviewItemId: "review-2",
			sourceFingerprint: "fingerprint-2",
		});
		vi.mocked(api.loadRecipientPolicyReview).mockResolvedValue(
			recipientReview({ reviewItems: [first, second] }),
		);

		await loadProjectsData();

		expect(document.body.textContent).toContain(
			"Review context: 1 Project · 12 memories · 2 devices",
		);
		expect(document.body.textContent).not.toContain("24 memories");
	});
}

describe("Projects recipient policy result edge cases", projectsRecipientPolicyResultEdgeCaseTests);

function repositoryWorktreeDetails() {
	return [
		{
			cwd: "/workspace/codemem",
			latest_session_at: "2026-05-06T00:00:00Z",
			memory_count: 1,
			session_count: 1,
		},
		{
			cwd: "/private/tmp/codemem-worktree",
			latest_session_at: "2026-05-05T00:00:00Z",
			memory_count: 2,
			session_count: 1,
		},
	];
}

describe("Projects inventory provenance", () => {
	it.each(["raw", "encoded"] as const)("redacts a %s secret in Project details", async (form) => {
		const secret = "Q7zTy19xW4vKpR82nL6sBcE3";
		const segment = form === "raw" ? secret : `%51${secret.slice(1)}`;
		const remote = `https://fixture-user:fixture-password@git.example/org/${segment}.git`;
		const selected = project({
			project: remote,
			display_project: remote,
			git_remote: remote,
			repository_identity: remote,
			workspace_identity: remote,
		});
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage([selected]));
		await loadProjectsData();
		await expandProject();
		const text = document.querySelector(".project-inventory-details-body")?.textContent;
		expect(text).toContain("https://git.example/org/[redacted]");
		expect(text).not.toContain(secret);
		expect(text).not.toContain(segment);
		expect(text).not.toContain("fixture-password");
		expect(
			document
				.querySelector(".project-inventory-row-header button[aria-label]")
				?.getAttribute("aria-label"),
		).not.toContain("fixture-password");
	});

	it("shows each detail the row doesn't already show, once, and leaves out empty ones", async () => {
		const unfamiliar = project({
			display_project: "probe1",
			project: "probe1",
			identity_source: "cwd",
			cwd: "/workspace/probe1",
			git_remote: null,
			latest_session_at: null,
			session_count: 0,
			memory_count: 0,
			mapping_id: 7,
		});
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage([unfamiliar]));
		await loadProjectsData();
		await expandProject();
		const details = document.querySelector(".project-inventory-details-body");
		const fields = new Map(
			[...(details?.querySelectorAll(".project-detail-pair") ?? [])].map((field) => [
				field.querySelector("dt")?.textContent,
				field.querySelector("dd")?.textContent,
			]),
		);
		expect(fields.get("Project match source")).toBe("cwd");
		expect(fields.get("Recorded workspace path")).toBe("/workspace/probe1");
		expect(fields.get("Latest recorded session")).toBe("Unknown");
		// The row's cells already show the Project, its sessions and its memories.
		expect(fields.has("Project")).toBe(false);
		expect(fields.has("Recorded sessions")).toBe(false);
		expect(fields.has("Active memories")).toBe(false);
		// A field without a value is left out instead of showing a dash.
		expect(fields.has("Git remote")).toBe(false);
		expect([...fields.values()]).not.toContain("—");
		const labels = [...(details?.querySelectorAll("dt") ?? [])].map((term) => term.textContent);
		expect(new Set(labels).size).toBe(labels.length);
		expect(details?.textContent).not.toContain("saved mappings even with no active memories");
		expect(details?.textContent).not.toContain("does not identify who created it");
		expect(details?.textContent).not.toContain("Project match source:");
		expect(details?.textContent).not.toContain("Suggestion:");
		expect(details?.textContent).not.toContain("coordinator admin secret");
		expect(details?.querySelector(".project-inventory-domain")).toBeNull();
		expect(details?.textContent).not.toContain("synthetic");
	});
});

/** Answers the Projects tab's record list with `body`, as the Viewer would. */
function stubProjectRecords(body: unknown): void {
	vi.stubGlobal("fetch", async () => new Response(JSON.stringify(body), { status: 200 }));
}

async function projectRecordsSettled(): Promise<void> {
	await vi.waitFor(() => expect(projectRecordsState.value.status).not.toBe("loading"));
	await act(async () => {});
}

async function checkWorktreeDetails(row: Element) {
	const details = rowPanel(row);
	const toggle = rowToggle(row);
	expect(panelOpen(details)).toBe(false);
	expect(row.querySelector("summary")).toBeNull();
	expect(toggle?.getAttribute("aria-controls")).toBe(details?.id);
	expect(details?.childElementCount).toBe(0);
	await expandProject(row);
	expect(details?.querySelector(".project-inventory-details-body")).not.toBeNull();
	expect(details?.textContent).toContain("/workspace/codemem");
	expect(details?.textContent).toContain("/private/tmp/codemem-worktree");
	toggle?.click();
	await flushAsyncWork();
}

function projectsInventoryTablePresentationTests(): void {
	it("renders active Team and Identity recipients with only recipient management primary", async () => {
		const selected = project({
			display_project: "codemem",
			workspace_identity: "project-codemem",
			git_remote: "https://git.example.invalid/exampleco/codemem.git",
			worktrees: repositoryWorktreeDetails(),
		});
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage([selected]));
		vi.mocked(api.loadRecipientPolicyIntent).mockResolvedValue(
			recipientIntent({
				projectRecipients: [
					{
						version: 1,
						canonicalProjectIdentity: "project-codemem",
						recipientKind: "team",
						teamId: "team-example",
						intentSource: "user",
						policyRevision: "one",
						status: "active",
					},
					{
						version: 1,
						canonicalProjectIdentity: "project-codemem",
						recipientKind: "identity",
						identityId: "identity-adam",
						intentSource: "user",
						policyRevision: "two",
						status: "active",
					},
				],
			}),
		);

		// Without a coordinator the tab has no Space column (ADR 0009).
		stubProjectRecords({ coordinator: false });
		await loadProjectsData();
		await projectRecordsSettled();

		const row = document.querySelector<HTMLElement>(".project-inventory-row");
		if (!row) throw new Error("project row missing");
		const table = document.querySelector("table.project-inventory-table");
		expect(table?.querySelectorAll("thead th")).toHaveLength(7);
		expect(table?.querySelector("th:nth-child(2)")?.textContent).toBe("Project");
		expect(row.querySelectorAll(":scope > tr:first-child > *")).toHaveLength(7);
		expect(row.querySelector('th[scope="row"]')?.textContent).toContain("codemem");
		expect(row.querySelector(".project-recipient-status")).toBeNull();
		expect(
			[...row.querySelectorAll(".project-recipient-chip")].map((chip) => chip.textContent),
		).toEqual(["Identity: Adam", "Team: ExampleCo"]);
		const updateSharing = row.querySelector<HTMLButtonElement>(
			'button[aria-label="Update sharing for codemem"]',
		);
		expect(updateSharing?.textContent).toBe("Update sharing");
		const menuTrigger = row.querySelector<HTMLButtonElement>(
			'button[aria-label="More actions for codemem"]',
		);
		if (!menuTrigger) throw new Error("project menu trigger missing");
		const detailsToggle = rowToggle(row);
		await checkWorktreeDetails(row);
		const closedRow = row.querySelector(":scope > tr:first-child");
		expect(closedRow?.textContent).not.toContain(selected.workspace_identity);
		expect(closedRow?.textContent).not.toContain("Space");
		expect(document.querySelector(".project-space-table-note")).toBeNull();
		expect(document.querySelector(".project-split-review")).toBeNull();

		const menuItems = [
			...openActionMenu(row).querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
		];
		expect(menuItems).toHaveLength(4);
		await vi.waitFor(() => expect(document.activeElement).toBe(menuItems[0]));
		menuItems[0]?.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowDown" }));
		await vi.waitFor(() => expect(document.activeElement).toBe(menuItems[1]));
		await loadProjectsData();
		await flushAsyncWork();
		expect(document.activeElement?.textContent).toBe(menuItems[1]?.textContent);
		menuItems[1]?.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowUp" }));
		await vi.waitFor(() => expect(document.activeElement).toBe(menuItems[0]));
		menuItems[0]?.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "End" }));
		await vi.waitFor(() => expect(document.activeElement).toBe(menuItems.at(-1)));
		menuItems.at(-1)?.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Home" }));
		await vi.waitFor(() => expect(document.activeElement).toBe(menuItems[0]));
		menuItems[0]?.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Escape" }));
		await flushAsyncWork();
		await vi.waitFor(() => expect(document.querySelector('[role="menu"]')).toBeNull());
		await vi.waitFor(() => expect(document.activeElement).toBe(menuTrigger));

		for (const shiftKey of [false, true]) {
			const reopenedMenu = openActionMenu(row);
			const firstItem = reopenedMenu.querySelector<HTMLButtonElement>('[role="menuitem"]');
			firstItem?.focus();
			const tab = new KeyboardEvent("keydown", {
				bubbles: true,
				cancelable: true,
				key: "Tab",
				shiftKey,
			});
			firstItem?.dispatchEvent(tab);
			await flushAsyncWork();
			await vi.waitFor(() => expect(document.querySelector('[role="menu"]')).toBeNull());
			const destination = shiftKey ? updateSharing : detailsToggle;
			await vi.waitFor(() => expect(document.activeElement).toBe(destination));
		}

		row.querySelector<HTMLButtonElement>(".project-recipient-action")?.click();
		expect(recipientPolicyManagement.openRecipientPolicyManagement).toHaveBeenCalledWith({
			mode: "project-manage",
			projectId: "project-codemem",
		});
	});
}

describe("Projects inventory table presentation", projectsInventoryTablePresentationTests);

describe("Projects inventory Space column", () => {
	it("shows a member the cached Space as plain text and the note once beside the header", async () => {
		const cached = project({ display_project: "garden", project: "garden" });
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage([cached]));
		stubProjectRecords({
			coordinator: true,
			admin: false,
			records: [
				{ project_name: "garden", scope_id: "space-team", approved_remotes: [], revision: 2 },
			],
			scopes: [{ scope_id: "space-team", label: "Garden team" }],
		});

		await loadProjectsData();
		await projectRecordsSettled();

		const table = document.querySelector("table.project-inventory-table");
		expect(table?.querySelectorAll("thead th")).toHaveLength(8);
		expect(document.querySelector(".project-inventory-space")?.textContent).toBe("Garden team");
		expect(document.querySelector(".project-inventory-space button")).toBeNull();
		const note = "Only a coordinator admin can change a Project's Space.";
		const header = table?.querySelector("thead th:nth-child(7)");
		expect(header?.textContent).toBe(`Space${note}`);
		expect(header?.querySelector(".project-space-header-note")?.getAttribute("aria-hidden")).toBe(
			"true",
		);
		// The copy above the table stands in when narrow layouts hide the header row.
		expect(document.querySelector(".project-space-table-note")?.textContent).toBe(note);
		expect(document.body.textContent?.split(note)).toHaveLength(3);
	});

	it("shows an admin's stale Spaces as plain text with the reload note", async () => {
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage([project({ display_project: "garden", project: "garden" })]),
		);
		stubProjectRecords({ coordinator: true, admin: true, stale: true, records: [], scopes: [] });

		await loadProjectsData();
		await projectRecordsSettled();

		expect(document.querySelector("[data-project-space-trigger]")).toBeNull();
		expect(document.querySelector(".project-space-table-note")?.textContent).toBe(
			"Can't reach the coordinator. Reload to update Spaces.",
		);
	});

	it("gives an admin with current records the Space name as the button and no note", async () => {
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage([project({ display_project: "garden", project: "garden" })]),
		);
		stubProjectRecords({ coordinator: true, admin: true, records: [], scopes: [] });

		await loadProjectsData();
		await projectRecordsSettled();

		const trigger = document.querySelector("[data-project-space-trigger]");
		expect(trigger?.getAttribute("aria-label")).toBe("This device only, choose Space for garden");
		expect(document.querySelector(".project-space-table-note")).toBeNull();
		expect(document.querySelector(".project-space-header-note")).toBeNull();
	});

	it("reads the records again each time the inventory reloads", async () => {
		const listing = { coordinator: true, admin: true, records: [], scopes: [] };
		const fetch = vi.fn(
			async (_url: string) => new Response(JSON.stringify(listing), { status: 200 }),
		);
		vi.stubGlobal("fetch", fetch);

		await loadProjectsData();
		await projectRecordsSettled();
		await loadProjectsData();
		await projectRecordsSettled();

		// Each load reads the records list, then the Split Projects list.
		expect(fetch.mock.calls.map(([url]) => url.replace(/^.*\/v1/u, ""))).toEqual([
			"",
			"/review",
			"",
			"/review",
		]);
	});

	it("shows Space controls on a group entry whose record name differs from the group's", async () => {
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage([
				project({ cwd: "/workspace/a" }),
				project({
					cwd: "/tmp/worktree-a",
					project: "API",
					workspace_identity: "https://git.example.invalid/exampleco/api.git:worktree",
				}),
			]),
		);
		stubProjectRecords({ coordinator: true, admin: true, records: [], scopes: [] });

		await loadProjectsData();
		await projectRecordsSettled();
		document.querySelector<HTMLButtonElement>('button[aria-label="Show entries for api"]')?.click();
		await vi.waitFor(() =>
			expect(document.querySelectorAll(".project-inventory-child")).toHaveLength(2),
		);

		const childCells = [...document.querySelectorAll(".project-inventory-child")].map(
			(row) => row.querySelector(".project-inventory-space")?.textContent,
		);
		expect(childCells.sort()).toEqual(["", "This device only"]);
		expect(
			document.querySelector('.project-inventory-child [data-project-space-trigger="API"]'),
		).not.toBeNull();
	});
});

describe("Projects inventory per-device Space picker", () => {
	const record = { project_name: "api", scope_id: "space-team", approved_remotes: [], revision: 1 };
	const listing = (records: unknown[]) => ({
		coordinator: true,
		admin: true,
		records,
		scopes: [{ scope_id: "space-team", label: "API team" }],
	});
	const spacePicker = () => document.querySelector('select[id^="project-domain-"]');

	it.each([
		["hides it for a Project whose coordinator record picks the Space", [record], false],
		["keeps it for a Project without a record", [], true],
	])("%s", async (_name, records, shown) => {
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage([project()]));
		stubProjectRecords(listing(records));

		await loadProjectsData();
		await projectRecordsSettled();

		expect(
			document.querySelector(".project-inventory-row .project-inventory-details"),
		).not.toBeNull();
		expect(spacePicker() !== null).toBe(shown);
	});

	it.each([
		[
			"hides a group's Space assignment when its coordinator record picks the Space",
			[record],
			false,
		],
		["keeps a group's Space assignment without a record", [], true],
	])("%s", async (_name, records, shown) => {
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage([
				project({ cwd: "/workspace/a" }),
				project({
					cwd: "/tmp/worktree-a",
					workspace_identity: "https://git.example.invalid/exampleco/api.git:worktree",
				}),
			]),
		);
		stubProjectRecords(listing(records));

		await loadProjectsData();
		await projectRecordsSettled();

		const cluster = document.querySelector(".project-inventory-cluster");
		if (!cluster) throw new Error("project group missing");
		expect(cluster.querySelector('[aria-label="Show Space assignment for api"]') !== null).toBe(
			shown,
		);
		expect(cluster.textContent?.includes("Advanced Space assignment")).toBe(shown);
	});
});

describe("Projects cached recipient presentation", () => {
	it("keeps a loaded empty recipient state visible while a refresh is pending", async () => {
		await loadProjectsData();
		expect(document.querySelector(".project-recipient-status")?.textContent).toBe("None");
		let releaseIntent: ((value: ReturnType<typeof recipientIntent>) => void) | undefined;
		vi.mocked(api.loadRecipientPolicyIntent).mockReturnValueOnce(
			new Promise((resolve) => {
				releaseIntent = resolve;
			}),
		);

		const refresh = loadProjectsData();

		expect(document.querySelector(".project-recipient-status")?.textContent).toBe("None");
		releaseIntent?.(recipientIntent());
		await refresh;
	});

	it("keeps sharing actions clickable during a background inventory refresh", async () => {
		initProjectsTab(() => {});
		const sharedProject = project();
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage([sharedProject]));
		await loadProjectsData();
		getProjectsInventoryController().callbacks.toggleSelection([sharedProject.workspace_identity]);
		const button = document.getElementById("projectsShareSelected") as HTMLButtonElement;
		expect(button.disabled).toBe(false);
		let releaseInventory!: (value: ProjectScopeInventoryResult) => void;
		vi.mocked(api.loadProjectScopeInventory).mockImplementationOnce(
			() => new Promise((resolve) => (releaseInventory = resolve)),
		);

		const refresh = loadProjectsData();
		expect(button.disabled).toBe(false);
		button.click();
		expect(recipientPolicyManagement.openRecipientPolicyManagement).toHaveBeenCalledWith({
			mode: "project-add",
			projectIds: [sharedProject.workspace_identity],
		});
		releaseInventory(inventoryPage([sharedProject]));
		await refresh;
	});
});

{
	function blockedRepairButton(): HTMLButtonElement | null {
		return document.querySelector<HTMLButtonElement>(
			".recipient-policy-blocked-item button[aria-describedby]",
		);
	}

	it("preserves a focused repair when only hidden continuity data changes", async () => {
		const initialReviewItem = reviewItem();
		const blockedItem = {
			blockedItemId: "blocked-1",
			finding: "Project identity is unstable.",
			ownerLabel: "Project owner",
			reason: "Codemem requires source-state repair.",
			repairAction: "Assign a stable canonical Project identity.",
			repair: {
				kind: "reassign_project" as const,
				projectIdentity: "/workspace/unstable",
				label: "Repair Project identity…",
			},
			version: 1 as const,
		};
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage());
		vi.mocked(api.loadRecipientPolicyReview)
			.mockResolvedValueOnce(
				recipientReview({
					blockedItems: [blockedItem],
					categoryCounts: {
						actionableReview: 1,
						blockedRepair: 1,
						preservedContinuity: 1,
					},
					continuity: { findingCount: 1, state: "legacy_access_preserved" },
					reviewItems: [initialReviewItem],
				}),
			)
			.mockResolvedValueOnce(
				recipientReview({
					blockedItems: [blockedItem],
					categoryCounts: {
						actionableReview: 1,
						blockedRepair: 1,
						preservedContinuity: 2,
					},
					continuity: { findingCount: 2, state: "legacy_access_preserved" },
					reviewItems: [initialReviewItem],
				}),
			);

		await loadProjectsData();
		const surface = document.querySelector<HTMLElement>(".recipient-policy-review");
		const repair = surface?.querySelector<HTMLButtonElement>("button[aria-describedby]");
		repair?.focus();

		await loadProjectsData();

		expect(document.querySelector(".recipient-policy-review")).toBe(surface);
		expect(repair?.isConnected).toBe(true);
		expect(document.activeElement).toBe(repair);
	});

	it("routes an unfinished server Team candidate into guided setup without resolving recipient review", async () => {
		const onOpenTeamSetup = vi.fn();
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage());
		vi.mocked(api.loadRecipientPolicyReview).mockResolvedValue(recipientReview());
		vi.mocked(api.loadLegacyTeamSetupSummary).mockResolvedValue({
			version: 1,
			candidates: [
				{
					candidateRef: "opaque-candidate-ref",
					displayName: "Example Team",
					status: "in_progress",
					deviceCount: 2,
					projectCount: 1,
					unresolvedDeviceCount: 1,
					unresolvedProjectCount: 0,
				},
			],
		});

		initProjectsTab(() => {}, { onOpenTeamSetup });
		await loadProjectsData();
		const entry = document.querySelector<HTMLElement>(".project-team-setup-entry");
		expect(entry?.textContent).toContain("Finish setting up this Team");
		expect(entry?.textContent).toContain("Example Team");
		expect(entry?.querySelector("button")?.getAttribute("aria-label")).toBe(
			"Finish setting up Example Team",
		);
		entry?.querySelector<HTMLButtonElement>("button")?.click();

		expect(onOpenTeamSetup).toHaveBeenCalledWith("opaque-candidate-ref");
		expect(api.resolveRecipientPolicyReview).not.toHaveBeenCalled();
		expect(recipientPolicyManagement.openRecipientPolicyManagement).not.toHaveBeenCalled();
	});

	it.each([
		{
			reconciliation: {
				state: "never",
				refreshing: true,
				checked_at: null,
				age_ms: null,
				error_code: null,
			},
			text: "Not checked with the coordinator yet",
		},
		{
			reconciliation: {
				state: "stale",
				refreshing: false,
				checked_at: "2026-08-11T11:48:00.000Z",
				age_ms: 12 * 60_000,
				error_code: "team_setup_roster_unavailable",
			},
			text: "Last checked with the coordinator 12 min ago",
		},
	] as const)(
		"keeps Finish available and says when Team setup was checked: $reconciliation.state",
		async ({ reconciliation, text }) => {
			vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage());
			vi.mocked(api.loadRecipientPolicyReview).mockResolvedValue(recipientReview());
			vi.mocked(api.loadLegacyTeamSetupSummary).mockResolvedValue({
				version: 1,
				candidates: [
					{
						candidateRef: "opaque-candidate-ref",
						displayName: "Example Team",
						status: "in_progress",
						deviceCount: 2,
						projectCount: 1,
						unresolvedDeviceCount: 1,
						unresolvedProjectCount: 0,
					},
				],
				reconciliation: { ...reconciliation },
			});

			initProjectsTab(() => {}, { onOpenTeamSetup: vi.fn() });
			await loadProjectsData();

			const entry = document.querySelector<HTMLElement>(".project-team-setup-entry");
			expect(entry?.querySelector("button")?.textContent).toBe("Finish setting up this Team");
			expect(entry?.textContent).toContain(text);
		},
	);

	it("shows a Team that needs recovery with the Sharing blocker text and a recovery action", async () => {
		const onOpenTeamSetup = vi.fn();
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage());
		vi.mocked(api.loadRecipientPolicyReview).mockResolvedValue(recipientReview());
		vi.mocked(api.loadLegacyTeamSetupSummary).mockResolvedValue({
			version: 1,
			candidates: [
				{
					candidateRef: "opaque-candidate-ref",
					displayName: "Example Team",
					status: "in_progress",
					deviceCount: 2,
					projectCount: 1,
					unresolvedDeviceCount: 0,
					unresolvedProjectCount: 0,
					blockingError: "team_setup_completion_invalid",
				},
			],
		});

		initProjectsTab(() => {}, { onOpenTeamSetup });
		await loadProjectsData();

		const entry = document.querySelector<HTMLElement>(".project-team-setup-entry");
		expect(entry?.querySelector("h2")?.textContent).toBe("Team needs recovery");
		expect(entry?.textContent).not.toContain("Finish setting up");
		expect(entry?.querySelector(".project-team-setup-recovery-reason")?.textContent).toBe(
			teamSetupRecoveryReason({ blockingError: "team_setup_completion_invalid" }),
		);
		const button = entry?.querySelector<HTMLButtonElement>("button");
		expect(button?.textContent).toBe("View recovery details");
		expect(button?.getAttribute("aria-label")).toBe("View recovery details for Example Team");
		button?.click();
		expect(onOpenTeamSetup).toHaveBeenCalledWith("opaque-candidate-ref");
	});

	it("says removal records could not be read when that is why a Team is blocked", async () => {
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage());
		vi.mocked(api.loadRecipientPolicyReview).mockResolvedValue(recipientReview());
		vi.mocked(api.loadLegacyTeamSetupSummary).mockResolvedValue({
			version: 1,
			candidates: [
				{
					candidateRef: "opaque-candidate-ref",
					displayName: "Example Team",
					status: "in_progress",
					deviceCount: 2,
					projectCount: 1,
					unresolvedDeviceCount: 0,
					unresolvedProjectCount: 0,
					blockingError: "team_setup_completion_unavailable",
					blockingReason: "device_removals_unavailable",
				},
			],
		});

		initProjectsTab(() => {}, { onOpenTeamSetup: vi.fn() });
		await loadProjectsData();

		expect(document.querySelector(".project-team-setup-recovery-reason")?.textContent).toBe(
			"Device removal records could not be read from the coordinator. Nothing changed. View recovery details and try again.",
		);
	});

	it("says Team member removals could not be read when that is why a Team is blocked", () => {
		expect(
			teamSetupRecoveryReason({
				blockingError: "team_setup_completion_unavailable",
				blockingReason: "team_member_removals_unavailable",
			}),
		).toBe(
			"Team member removals could not be read from the coordinator. Nothing changed here. View recovery details and try again.",
		);
	});

	it("keeps ordinary setup wording for a Team without a blocker beside a blocked Team", async () => {
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage());
		vi.mocked(api.loadRecipientPolicyReview).mockResolvedValue(recipientReview());
		const candidate = {
			displayName: "Example Team",
			status: "in_progress" as const,
			deviceCount: 2,
			projectCount: 1,
			unresolvedDeviceCount: 1,
			unresolvedProjectCount: 0,
		};
		vi.mocked(api.loadLegacyTeamSetupSummary).mockResolvedValue({
			version: 1,
			candidates: [
				{ ...candidate, candidateRef: "ordinary-ref" },
				{
					...candidate,
					candidateRef: "blocked-ref",
					blockingError: "team_setup_roster_unavailable",
				},
			],
		});

		initProjectsTab(() => {}, { onOpenTeamSetup: vi.fn() });
		await loadProjectsData();

		const entry = document.querySelector<HTMLElement>(".project-team-setup-entry");
		expect(entry?.querySelector("h2")?.textContent).toBe("Finish setting up this Team");
		const buttons = [...(entry?.querySelectorAll("button") ?? [])].map(
			(button) => button.textContent,
		);
		expect(buttons).toEqual(["Finish setting up this Team", "View recovery details"]);
		expect(entry?.querySelectorAll(".project-team-setup-recovery-reason")).toHaveLength(1);
	});

	it("renders the review card and Team setup card as sibling cards in one flex mount", async () => {
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage());
		vi.mocked(api.loadRecipientPolicyReview).mockResolvedValue(
			recipientReview({ reviewItems: [reviewItem()] }),
		);
		vi.mocked(api.loadLegacyTeamSetupSummary).mockResolvedValue({
			version: 1,
			candidates: [
				{
					candidateRef: "opaque-candidate-ref",
					displayName: "Example Team",
					status: "in_progress",
					deviceCount: 2,
					projectCount: 1,
					unresolvedDeviceCount: 1,
					unresolvedProjectCount: 0,
				},
			],
		});

		initProjectsTab(() => {}, { onOpenTeamSetup: vi.fn() });
		await loadProjectsData();

		const mount = document.getElementById("recipientPolicyReviewMount");
		expect(mount?.hidden).toBe(false);
		const visible = [...(mount?.children ?? [])].filter((child) => !(child as HTMLElement).hidden);
		expect(visible.map((child) => child.className)).toEqual([
			"project-recipient-policy-review-content",
			"card project-team-setup-entry",
		]);
	});

	it("preserves the focused Team setup action while a refresh discovery is pending", async () => {
		const summary = {
			version: 1 as const,
			candidates: [
				{
					candidateRef: "opaque-candidate-ref",
					displayName: "Example Team",
					status: "in_progress" as const,
					deviceCount: 2,
					projectCount: 1,
					unresolvedDeviceCount: 1,
					unresolvedProjectCount: 0,
				},
			],
		};
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage());
		vi.mocked(api.loadRecipientPolicyReview).mockResolvedValue(recipientReview());
		vi.mocked(api.loadLegacyTeamSetupSummary).mockResolvedValueOnce(summary);
		initProjectsTab(() => {}, { onOpenTeamSetup: vi.fn() });

		await loadProjectsData();
		const entry = document.querySelector<HTMLElement>(".project-team-setup-entry");
		const button = entry?.querySelector<HTMLButtonElement>("button");
		button?.focus();
		let resolveSummary!: (value: typeof summary) => void;
		vi.mocked(api.loadLegacyTeamSetupSummary).mockImplementationOnce(
			() => new Promise((resolve) => (resolveSummary = resolve)),
		);

		await loadProjectsData();

		expect(document.querySelector(".project-team-setup-entry")).toBe(entry);
		expect(button?.isConnected).toBe(true);
		expect(document.activeElement).toBe(button);

		resolveSummary(summary);
		await vi.waitFor(() => expect(api.loadLegacyTeamSetupSummary).toHaveBeenCalledTimes(2));
		await flushAsyncWork();
		expect(document.querySelector(".project-team-setup-entry")).toBe(entry);
		expect(document.activeElement).toBe(button);

		vi.mocked(api.loadLegacyTeamSetupSummary).mockRejectedValueOnce(
			new Error("temporary discovery failure"),
		);
		await loadProjectsData();
		await vi.waitFor(() => expect(api.loadLegacyTeamSetupSummary).toHaveBeenCalledTimes(3));
		await flushAsyncWork();
		expect(document.querySelector(".project-team-setup-entry")).toBe(entry);
		expect(entry?.querySelector('[role="status"]')?.textContent).toBe(
			"Team setup status is temporarily unavailable. The previous Team setup status is being shown.",
		);
		expect(document.activeElement).toBe(button);

		vi.mocked(api.loadLegacyTeamSetupSummary).mockResolvedValueOnce({
			version: 1,
			candidates: [],
		});
		await loadProjectsData();
		await vi.waitFor(() => expect(document.querySelector(".project-team-setup-entry")).toBeNull());
		expect(document.activeElement).toBe(document.getElementById("projectsSearch"));
	});

	it("keeps Projects usable when guided Team setup discovery is unavailable", async () => {
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage([project()]));
		vi.mocked(api.loadLegacyTeamSetupSummary).mockRejectedValue(new Error("setup unavailable"));

		await loadProjectsData();

		expect(document.body.textContent).toContain("api");
		expect(document.querySelector(".project-team-setup-entry")).toBeNull();
		expect(document.getElementById("projectsInventoryMeta")?.textContent).toContain("1 project");
	});

	it("renders Projects before optional Team setup discovery finishes", async () => {
		let resolveTeamSetup!: (value: { version: 1; candidates: [] }) => void;
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage([project()]));
		vi.mocked(api.loadLegacyTeamSetupSummary).mockImplementation(
			() =>
				new Promise((resolve) => {
					resolveTeamSetup = resolve;
				}),
		);

		const loading = loadProjectsData();
		await vi.waitFor(() =>
			expect(document.getElementById("projectsInventoryMeta")?.textContent).toContain("1 project"),
		);
		await loading;
		expect(document.querySelector(".project-team-setup-entry")).toBeNull();

		resolveTeamSetup({ version: 1, candidates: [] });
	});

	it("renders Projects but reports strict refresh failure after Team setup discovery fails", async () => {
		let rejectTeamSetup!: (reason?: unknown) => void;
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage([project()]));
		vi.mocked(api.loadLegacyTeamSetupSummary).mockImplementation(
			() =>
				new Promise<LegacyTeamSetupSummaryResponseV1>((_, reject) => {
					rejectTeamSetup = reject;
				}),
		);

		const loading = loadProjectsData({ requireTeamSetupSummary: true });
		await vi.waitFor(() =>
			expect(document.getElementById("projectsInventoryMeta")?.textContent).toContain("1 project"),
		);
		let settled = false;
		void loading.then(() => {
			settled = true;
		});
		await Promise.resolve();
		expect(settled).toBe(false);

		rejectTeamSetup(new Error("setup unavailable"));
		await expect(loading).resolves.toBe(false);
	});

	it("requires a fresh Team setup summary for a strict refresh", async () => {
		let resolveFirst!: (value: LegacyTeamSetupSummaryResponseV1) => void;
		let resolveSecond!: (value: LegacyTeamSetupSummaryResponseV1) => void;
		vi.mocked(api.loadLegacyTeamSetupSummary)
			.mockImplementationOnce(() => new Promise((resolve) => (resolveFirst = resolve)))
			.mockImplementationOnce(() => new Promise((resolve) => (resolveSecond = resolve)));

		await expect(loadProjectsData()).resolves.toBe(true);
		const strictRefresh = loadProjectsData({ requireTeamSetupSummary: true });
		await vi.waitFor(() => expect(api.loadLegacyTeamSetupSummary).toHaveBeenCalledTimes(2));

		resolveSecond({ version: 1, candidates: [] });
		await expect(strictRefresh).resolves.toBe(true);
		resolveFirst({ version: 1, candidates: [] });
	});

	it("removes completed setup cards without disturbing an active Project domain selection", async () => {
		const select = document.createElement("select");
		select.className = "project-domain-select";
		document.body.appendChild(select);
		select.focus();
		const mount = document.getElementById("recipientPolicyReviewMount");
		if (!mount) throw new Error("review mount missing");
		const card = document.createElement("section");
		card.className = "project-team-setup-entry";
		mount.appendChild(card);
		vi.mocked(api.loadLegacyTeamSetupSummary).mockResolvedValueOnce({
			version: 1,
			candidates: [],
		});

		await expect(loadProjectsData({ requireTeamSetupSummary: true })).resolves.toBe(true);
		expect(api.loadLegacyTeamSetupSummary).toHaveBeenCalledOnce();
		expect(document.querySelector(".project-team-setup-entry")).toBeNull();
		expect(document.activeElement).toBe(select);
	});

	it("ignores an older focused-select Team setup summary", async () => {
		let resolveOlder!: (value: LegacyTeamSetupSummaryResponseV1) => void;
		let resolveNewer!: (value: LegacyTeamSetupSummaryResponseV1) => void;
		vi.mocked(api.loadLegacyTeamSetupSummary)
			.mockImplementationOnce(() => new Promise((resolve) => (resolveOlder = resolve)))
			.mockImplementationOnce(() => new Promise((resolve) => (resolveNewer = resolve)));
		const select = document.createElement("select");
		select.className = "project-domain-select";
		document.body.appendChild(select);
		select.focus();

		const olderRefresh = loadProjectsData({ requireTeamSetupSummary: true });
		await vi.waitFor(() => expect(api.loadLegacyTeamSetupSummary).toHaveBeenCalledOnce());
		select.remove();
		const newerRefresh = loadProjectsData({ requireTeamSetupSummary: true });
		await vi.waitFor(() => expect(api.loadLegacyTeamSetupSummary).toHaveBeenCalledTimes(2));

		resolveNewer({ version: 1, candidates: [] });
		await expect(newerRefresh).resolves.toBe(true);
		resolveOlder({
			version: 1,
			candidates: [
				{
					candidateRef: "opaque-candidate-ref",
					deviceCount: 1,
					displayName: "Stale Team",
					projectCount: 1,
					status: "needs_setup",
					unresolvedDeviceCount: 1,
					unresolvedProjectCount: 0,
				},
			],
		});
		await expect(olderRefresh).resolves.toBe(false);
		expect(document.querySelector(".project-team-setup-entry")).toBeNull();
	});

	it("does not cancel an inventory load when a focused-select summary starts", async () => {
		let resolveInventory!: (
			value: Awaited<ReturnType<typeof api.loadProjectScopeInventory>>,
		) => void;
		let resolveBackgroundSummary!: (value: LegacyTeamSetupSummaryResponseV1) => void;
		vi.mocked(api.loadProjectScopeInventory).mockImplementationOnce(
			() => new Promise((resolve) => (resolveInventory = resolve)),
		);
		vi.mocked(api.loadLegacyTeamSetupSummary)
			.mockImplementationOnce(() => new Promise((resolve) => (resolveBackgroundSummary = resolve)))
			.mockResolvedValueOnce({ version: 1, candidates: [] });

		const inventoryLoad = loadProjectsData();
		await vi.waitFor(() =>
			expect(document.getElementById("projectsInventoryMeta")?.textContent).toBe(
				"Loading project inventory…",
			),
		);
		const select = document.createElement("select");
		select.className = "project-domain-select";
		document.body.appendChild(select);
		select.focus();

		await expect(loadProjectsData({ requireTeamSetupSummary: true })).resolves.toBe(true);
		resolveInventory(inventoryPage([project()]));
		await expect(inventoryLoad).resolves.toBe(true);
		expect(document.getElementById("projectsInventoryMeta")?.textContent).toContain("1 project");
		resolveBackgroundSummary({ version: 1, candidates: [] });
	});

	it("reuses slow Team setup discovery across polling generations", async () => {
		let resolveTeamSetup!: (value: LegacyTeamSetupSummaryResponseV1) => void;
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage([project()]));
		vi.mocked(api.loadLegacyTeamSetupSummary).mockImplementation(
			() => new Promise((resolve) => (resolveTeamSetup = resolve)),
		);

		await loadProjectsData();
		await loadProjectsData();
		await loadProjectsData();
		expect(api.loadLegacyTeamSetupSummary).toHaveBeenCalledTimes(1);

		resolveTeamSetup({
			version: 1,
			candidates: [
				{
					candidateRef: "opaque-candidate-ref",
					displayName: "Slow Team",
					status: "needs_setup",
					deviceCount: 1,
					projectCount: 1,
					unresolvedDeviceCount: 1,
					unresolvedProjectCount: 0,
				},
			],
		});
		await vi.waitFor(() =>
			expect(document.querySelector(".project-team-setup-entry")?.textContent).toContain(
				"Slow Team",
			),
		);
	});

	it("preserves the review surface across an unchanged refresh", async () => {
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage());
		vi.mocked(api.loadRecipientPolicyReview).mockResolvedValue(recipientReview());

		await loadProjectsData();
		const firstSurface = document.querySelector(".recipient-policy-review");
		expect(firstSurface?.textContent).toContain("Sharing review 1");
		expect(firstSurface?.textContent).toContain("Older project sharing needs a decision.");

		await loadProjectsData();

		expect(document.querySelector(".recipient-policy-review")).toBe(firstSurface);
	});

	it("hides preserved-only review results without a replacement notice", async () => {
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage());
		vi.mocked(api.loadRecipientPolicyReview)
			.mockResolvedValueOnce(
				recipientReview({
					categoryCounts: {
						actionableReview: 0,
						preservedContinuity: 1,
						blockedRepair: 0,
					},
					reviewItems: [],
				}),
			)
			.mockResolvedValueOnce(
				recipientReview({
					categoryCounts: {
						actionableReview: 0,
						preservedContinuity: 2,
						blockedRepair: 0,
					},
					continuity: { findingCount: 2, state: "legacy_access_preserved" },
					reviewItems: [],
				}),
			);

		await loadProjectsData();
		await flushAsyncWork();
		const mount = document.getElementById("recipientPolicyReviewMount");
		expect(mount?.hidden).toBe(true);
		expect(mount?.textContent).toBe("");

		await loadProjectsData();
		await flushAsyncWork();

		expect(mount?.hidden).toBe(true);
		expect(mount?.textContent).toBe("");
		expect(document.querySelector(".recipient-policy-review")).toBeNull();
		expect(document.body.textContent).not.toContain("Preserved legacy continuity");
		expect(mount?.querySelector('[aria-live="polite"]')).toBeNull();
	});

	it("does not offer an unusable repair action for an unmapped Project", async () => {
		const repairProject = project({
			identity_source: "unmapped",
			workspace_identity: "unmapped:unstable",
		});
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage([repairProject]));
		vi.mocked(api.loadRecipientPolicyReview).mockResolvedValue(
			recipientReview({
				blockedItems: [
					blockedProjectRepair("unmapped:unstable", {
						repairAction: "Assign a stable canonical Project identity.",
					}),
				],
				continuity: null,
				reviewItems: [],
			}),
		);

		await loadProjectsData();

		const blocked = document.querySelector(".recipient-policy-blocked-item");
		expect(blocked?.textContent).toContain("Blocked");
		expect(blocked?.textContent).toContain("Repair in Projects");
		expect(blocked?.textContent).toContain("Owner: Project owner");
		expect(blocked?.querySelector("button[aria-describedby]")).toBeNull();
		const details = blocked?.querySelector<HTMLButtonElement>('button[aria-expanded="false"]');
		details?.click();
		expect(blocked?.textContent).toContain("Assign a stable canonical Project identity.");
	});

	it("clears an active status filter before opening a filtered repair target", async () => {
		const repairProject = project({
			cwd: "/workspace/filtered-project",
			display_project: "filtered-project",
			identity_source: "cwd",
			project: "filtered-project",
			workspace_identity: "cwd:/workspace/filtered-project",
		});
		const status = document.getElementById("projectsStatusFilter") as HTMLSelectElement;
		status.append(new Option("Sharing warnings", "needs_attention"));
		status.value = "needs_attention";
		vi.mocked(api.loadProjectScopeInventory).mockImplementation(async (input = {}) =>
			inventoryPage(
				input.status || input.q !== repairProject.workspace_identity ? [] : [repairProject],
			),
		);
		vi.mocked(api.loadRecipientPolicyReview).mockResolvedValue(
			recipientReview({
				blockedItems: [
					blockedProjectRepair(repairProject.workspace_identity, {
						blockedItemId: "blocked-filtered",
						repairAction: "Assign a stable canonical Project identity.",
					}),
				],
				continuity: null,
				reviewItems: [],
			}),
		);

		await loadProjectsData();
		blockedRepairButton()?.click();

		await vi.waitFor(() => expect(status.value).toBe(""));
		expect(document.getElementById("projectsSearch")).toHaveProperty(
			"value",
			repairProject.workspace_identity,
		);
		expect(
			document
				.querySelector<HTMLElement>(
					`[data-project-workspace-identity="${repairProject.workspace_identity}"]`,
				)
				?.querySelector(".project-inventory-details")
				?.closest("tr")?.hidden === false,
		).toBe(true);
	});

	it("queues a second blocked-item repair while navigation is active", async () => {
		let resolveFirstLookup!: (value: ProjectScopeInventoryResult) => void;
		const firstLookup = new Promise<ProjectScopeInventoryResult>((resolve) => {
			resolveFirstLookup = resolve;
		});
		vi.mocked(api.loadProjectScopeInventory).mockImplementation((input = {}) => {
			if (!input.q) {
				return Promise.resolve(inventoryPage());
			}
			if (input.q === "/workspace/first") return firstLookup;
			return Promise.resolve(inventoryPage());
		});
		vi.mocked(api.loadRecipientPolicyReview).mockResolvedValue(
			recipientReview({
				blockedItems: ["first", "second"].map((name) =>
					blockedProjectRepair(`/workspace/${name}`, {
						blockedItemId: `blocked-${name}`,
						finding: `Project ${name} identity is unstable.`,
					}),
				),
				continuity: null,
				reviewItems: [],
			}),
		);

		await loadProjectsData();
		const repairs = [
			...document.querySelectorAll<HTMLButtonElement>(
				".recipient-policy-blocked-item button[aria-describedby]",
			),
		];
		repairs[0]?.click();
		repairs[1]?.click();
		await Promise.resolve();

		expect(
			vi
				.mocked(api.loadProjectScopeInventory)
				.mock.calls.flatMap(([input]) => (input?.q ? [input.q] : [])),
		).toEqual(["/workspace/first"]);

		resolveFirstLookup(inventoryPage());
		// Each lookup checks the default list, then the No memories and No usable name lists.
		await vi.waitFor(() =>
			expect(
				vi
					.mocked(api.loadProjectScopeInventory)
					.mock.calls.flatMap(([input]) => (input?.q ? [input.q] : [])),
			).toEqual([...Array(3).fill("/workspace/first"), ...Array(3).fill("/workspace/second")]),
		);
		await flushAsyncWork();
	});

	it("drops queued repairs superseded by later user navigation", async () => {
		let resolveFirstLookup!: (value: ProjectScopeInventoryResult) => void;
		const firstLookup = new Promise<ProjectScopeInventoryResult>((resolve) => {
			resolveFirstLookup = resolve;
		});
		const repairQueries: string[] = [];
		vi.mocked(api.loadProjectScopeInventory).mockImplementation((input = {}) => {
			if (input.q?.startsWith("/workspace/")) repairQueries.push(input.q);
			if (input.q === "/workspace/first") return firstLookup;
			return Promise.resolve(inventoryPage());
		});
		vi.mocked(api.loadRecipientPolicyReview).mockResolvedValue(
			recipientReview({
				blockedItems: ["first", "second"].map((name) =>
					blockedProjectRepair(`/workspace/${name}`, {
						blockedItemId: `blocked-${name}`,
						finding: `Project ${name} identity is unstable.`,
					}),
				),
				continuity: null,
				reviewItems: [],
			}),
		);

		await loadProjectsData();
		initProjectsTab(() => {
			void loadProjectsData();
		});
		const repairs = [
			...document.querySelectorAll<HTMLButtonElement>(
				".recipient-policy-blocked-item button[aria-describedby]",
			),
		];
		repairs[0]?.click();
		repairs[1]?.click();
		await vi.waitFor(() => expect(repairQueries).toEqual(["/workspace/first"]));

		const search = document.getElementById("projectsSearch") as HTMLInputElement;
		search.value = "user-query";
		search.dispatchEvent(new Event("input"));
		resolveFirstLookup(inventoryPage());
		await flushAsyncWork();

		expect(repairQueries).toEqual(["/workspace/first"]);
		expect(search.value).toBe("user-query");
	});

	it("defers repair while a Space assignment control is active", async () => {
		const repairProject = project({ workspace_identity: "/workspace/repair-target" });
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage([repairProject]));
		vi.mocked(api.loadRecipientPolicyReview).mockResolvedValue(
			recipientReview({
				blockedItems: [
					blockedProjectRepair(repairProject.workspace_identity, {
						blockedItemId: "blocked-active-space",
					}),
				],
				continuity: null,
				reviewItems: [],
			}),
		);

		await loadProjectsData();
		const activeSelect = document.createElement("select");
		activeSelect.className = "project-domain-select";
		document.body.appendChild(activeSelect);
		activeSelect.focus();
		blockedRepairButton()?.click();

		await vi.waitFor(() =>
			expect(showGlobalNotice).toHaveBeenCalledWith(
				"Finish the open Space assignment, then try Repair again.",
				"warning",
			),
		);
	});

	it("preserves newer filter edits when repair navigation is superseded", async () => {
		const projectIdentity = "/workspace/repair-target";
		const repairProject = project({ workspace_identity: projectIdentity });
		let resolveRepairLoad!: (value: ProjectScopeInventoryResult) => void;
		const repairLoad = new Promise<ProjectScopeInventoryResult>((resolve) => {
			resolveRepairLoad = resolve;
		});
		let repairQueryCount = 0;
		vi.mocked(api.loadProjectScopeInventory).mockImplementation((input = {}) => {
			if (input.q === projectIdentity) {
				repairQueryCount += 1;
				if (repairQueryCount === 1) {
					return Promise.resolve(inventoryPage([repairProject]));
				}
				return repairLoad;
			}
			return Promise.resolve(inventoryPage());
		});
		vi.mocked(api.loadRecipientPolicyReview).mockResolvedValue(
			recipientReview({
				blockedItems: [
					blockedProjectRepair(projectIdentity, { blockedItemId: "blocked-superseded-navigation" }),
				],
				continuity: null,
				reviewItems: [],
			}),
		);

		await loadProjectsData();
		blockedRepairButton()?.click();
		await vi.waitFor(() => expect(repairQueryCount).toBe(2));

		const search = document.getElementById("projectsSearch") as HTMLInputElement;
		search.value = "user-query";
		await loadProjectsData();
		resolveRepairLoad(inventoryPage([repairProject]));
		await flushAsyncWork();

		expect(search.value).toBe("user-query");
	});

	it("preserves newer filter edits made during repair target lookup", async () => {
		const projectIdentity = "/workspace/slow-repair-target";
		const repairProject = project({ workspace_identity: projectIdentity });
		let resolveLookup!: (value: ProjectScopeInventoryResult) => void;
		const lookup = new Promise<ProjectScopeInventoryResult>((resolve) => {
			resolveLookup = resolve;
		});
		let repairQueryCount = 0;
		vi.mocked(api.loadProjectScopeInventory).mockImplementation((input = {}) => {
			if (input.q === projectIdentity) {
				repairQueryCount += 1;
				if (repairQueryCount === 1) return lookup;
			}
			return Promise.resolve(inventoryPage(input.q === projectIdentity ? [repairProject] : []));
		});
		vi.mocked(api.loadRecipientPolicyReview).mockResolvedValue(
			recipientReview({
				blockedItems: [
					blockedProjectRepair(projectIdentity, { blockedItemId: "blocked-slow-lookup" }),
				],
				continuity: null,
				reviewItems: [],
			}),
		);

		await loadProjectsData();
		blockedRepairButton()?.click();
		await vi.waitFor(() => expect(repairQueryCount).toBe(1));

		const search = document.getElementById("projectsSearch") as HTMLInputElement;
		search.value = "user-query";
		await loadProjectsData();
		resolveLookup(inventoryPage([repairProject]));
		await flushAsyncWork();

		expect(search.value).toBe("user-query");
		expect(repairQueryCount).toBe(1);
	});

	it("continues repair target lookup across a background inventory refresh", async () => {
		const projectIdentity = "/workspace/background-refresh-target";
		const repairProject = project({ workspace_identity: projectIdentity });
		let resolveLookup!: (value: ProjectScopeInventoryResult) => void;
		const lookup = new Promise<ProjectScopeInventoryResult>((resolve) => {
			resolveLookup = resolve;
		});
		let repairQueryCount = 0;
		vi.mocked(api.loadProjectScopeInventory).mockImplementation((input = {}) => {
			if (input.q === projectIdentity) {
				repairQueryCount += 1;
				if (repairQueryCount === 1) return lookup;
				return Promise.resolve(inventoryPage([repairProject]));
			}
			return Promise.resolve(inventoryPage());
		});
		vi.mocked(api.loadRecipientPolicyReview).mockResolvedValue(
			recipientReview({
				blockedItems: [
					blockedProjectRepair(projectIdentity, { blockedItemId: "blocked-background-refresh" }),
				],
				continuity: null,
				reviewItems: [],
			}),
		);

		await loadProjectsData();
		blockedRepairButton()?.click();
		await vi.waitFor(() => expect(repairQueryCount).toBe(1));
		await loadProjectsData();
		resolveLookup(inventoryPage([repairProject]));

		await vi.waitFor(() => expect(repairQueryCount).toBe(2));
		await vi.waitFor(() =>
			expect(
				document
					.querySelector<HTMLElement>(`[data-project-workspace-identity="${projectIdentity}"]`)
					?.querySelector(".project-inventory-details")
					?.closest("tr")?.hidden === false,
			).toBe(true),
		);
	});

	it("pages identity search until it renders the exact repair target", async () => {
		const repairProject = project({
			display_project: "app",
			project: "app",
			workspace_identity: "/workspace/app",
		});
		const prefixMatch = project({
			display_project: "nested-app",
			project: "nested-app",
			workspace_identity: "/workspace/app/nested",
		});
		const peerExactMatch = project({
			read_only: true,
			read_only_reason: "peer_received",
			session_count: 0,
			workspace_identity: repairProject.workspace_identity,
		});
		vi.mocked(api.loadProjectScopeInventory).mockImplementation(async (input = {}) => {
			if (!input.q) {
				return inventoryPage([peerExactMatch]);
			}
			if ((input.offset ?? 0) === 0) {
				return inventoryPage([prefixMatch, peerExactMatch], { has_more: true, total: 250 });
			}
			return inventoryPage([repairProject], { offset: 250, total: 250 });
		});
		vi.mocked(api.loadRecipientPolicyReview).mockResolvedValue(
			recipientReview({
				blockedItems: [
					blockedProjectRepair(repairProject.workspace_identity, {
						blockedItemId: "blocked-paginated",
						repairAction: "Assign a stable canonical Project identity.",
					}),
				],
				continuity: null,
				reviewItems: [],
			}),
		);

		await loadProjectsData();
		blockedRepairButton()?.click();

		await vi.waitFor(() =>
			expect(
				document
					.querySelector<HTMLElement>(
						`[data-project-workspace-identity="${repairProject.workspace_identity}"]`,
					)
					?.querySelector(".project-inventory-details")
					?.closest("tr")?.hidden === false,
			).toBe(true),
		);
		expect(api.loadProjectScopeInventory).toHaveBeenCalledWith({
			include_empty: false,
			limit: 250,
			offset: 0,
			q: repairProject.workspace_identity,
		});
		expect(api.loadProjectScopeInventory).toHaveBeenCalledWith(
			expect.objectContaining({ offset: 250, q: repairProject.workspace_identity }),
		);
	});

	it("stops repair lookup when paginated search does not advance", async () => {
		const projectIdentity = "/workspace/app";
		vi.mocked(api.loadProjectScopeInventory).mockImplementation(async (input = {}) => {
			if (!input.q) {
				return inventoryPage();
			}
			return inventoryPage(
				(input.offset ?? 0) === 0
					? [project({ workspace_identity: `${projectIdentity}/nested` })]
					: [],
				{ has_more: true, offset: 0, total: 500 },
			);
		});
		vi.mocked(api.loadRecipientPolicyReview).mockResolvedValue(
			recipientReview({
				blockedItems: [
					blockedProjectRepair(projectIdentity, {
						blockedItemId: "blocked-stalled-pagination",
						repairAction: "Assign a stable canonical Project identity.",
					}),
				],
				continuity: null,
				reviewItems: [],
			}),
		);

		await loadProjectsData();
		blockedRepairButton()?.click();

		await vi.waitFor(() =>
			expect(showGlobalNotice).toHaveBeenCalledWith(
				"This Project is not visible in the current inventory. Refresh Projects, then try Repair again.",
				"warning",
			),
		);
		expect(
			vi
				.mocked(api.loadProjectScopeInventory)
				.mock.calls.map(([input]) => input)
				.filter((input) => input?.q === projectIdentity),
		).toEqual([
			{ include_empty: false, limit: 250, offset: 0, q: projectIdentity },
			{ include_empty: false, limit: 250, offset: 250, q: projectIdentity },
			{ status: "empty", limit: 250, offset: 0, q: projectIdentity },
			{ status: "empty", limit: 250, offset: 250, q: projectIdentity },
			{ status: "unnamed", limit: 250, offset: 0, q: projectIdentity },
			{ status: "unnamed", limit: 250, offset: 250, q: projectIdentity },
		]);
	});

	function emptyStatusOption(): HTMLSelectElement {
		const status = document.getElementById("projectsStatusFilter") as HTMLSelectElement;
		if (![...status.options].some((option) => option.value === "empty"))
			status.append(new Option("No memories", "empty"));
		return status;
	}

	function openedRepairDetails(projectIdentity: string): boolean | undefined {
		return (
			document
				.querySelector<HTMLElement>(`[data-project-workspace-identity="${projectIdentity}"]`)
				?.querySelector(".project-inventory-details")
				?.closest("tr")?.hidden === false
		);
	}

	function mockRepairReview(projectIdentity: string, blockedItemId: string): void {
		vi.mocked(api.loadRecipientPolicyReview).mockResolvedValue(
			recipientReview({
				blockedItems: [blockedProjectRepair(projectIdentity, { blockedItemId })],
				continuity: null,
				reviewItems: [],
			}),
		);
	}

	it("opens a repair target at its offset in the default list, not the full inventory", async () => {
		const repairProject = project({ workspace_identity: "/workspace/pruned-offset" });
		const filler = project({ workspace_identity: "/workspace/pruned-offset/empty" });
		// The full inventory has the target on page 2; the default list moves it to page 1.
		vi.mocked(api.loadProjectScopeInventory).mockImplementation(async (input = {}) => {
			if (input.q !== repairProject.workspace_identity) return inventoryPage();
			const offset = input.offset ?? 0;
			if (input.include_empty === false)
				return offset === 0 ? inventoryPage([repairProject]) : inventoryPage([], { offset });
			if (offset === 0) return inventoryPage([filler], { has_more: true, total: 251 });
			return inventoryPage([repairProject], { offset, total: 251 });
		});
		mockRepairReview(repairProject.workspace_identity, "blocked-pruned-offset");

		await loadProjectsData();
		blockedRepairButton()?.click();

		await vi.waitFor(() =>
			expect(openedRepairDetails(repairProject.workspace_identity)).toBe(true),
		);
		expect(showGlobalNotice).not.toHaveBeenCalled();
	});

	it("opens an empty repair target that the default list leaves out", async () => {
		const status = emptyStatusOption();
		const repairProject = project({
			memory_count: 0,
			statuses: ["empty", "local_only"],
			workspace_identity: "/workspace/empty-target",
		});
		// Like the server, the default list leaves the target out unless the status is empty.
		vi.mocked(api.loadProjectScopeInventory).mockImplementation(async (input = {}) => {
			const pruned = input.include_empty === false && input.status !== "empty";
			if (input.q !== repairProject.workspace_identity || pruned) return inventoryPage();
			return inventoryPage([repairProject]);
		});
		mockRepairReview(repairProject.workspace_identity, "blocked-empty-target");

		await loadProjectsData();
		blockedRepairButton()?.click();

		await vi.waitFor(() =>
			expect(openedRepairDetails(repairProject.workspace_identity)).toBe(true),
		);
		expect(status.value).toBe("empty");
		expect(showGlobalNotice).not.toHaveBeenCalled();
	});

	function inventoryRequests() {
		return vi.mocked(api.loadProjectScopeInventory).mock.calls.map(([input]) => input ?? {});
	}

	/** An empty repair target that only the No memories list holds, and its status filter. */
	function setupNoMemoriesRepair(
		repairId: string,
		reload: (input: { status?: string }) => Promise<ProjectScopeInventoryResult>,
	) {
		initProjectsTab(() => {
			void loadProjectsData();
		});
		const status = emptyStatusOption();
		status.value = "needs_attention";
		const repairProject = project({
			memory_count: 0,
			statuses: ["empty", "local_only"],
			workspace_identity: repairId,
		});
		vi.mocked(api.loadProjectScopeInventory).mockImplementation(async (input = {}) => {
			if (input.q !== repairId) return inventoryPage();
			if (input.include_empty === false && input.status === "empty") return reload(input);
			if (input.status === "empty") return inventoryPage([repairProject]);
			return inventoryPage();
		});
		mockRepairReview(repairId, `blocked-${repairId}`);
		return { repairProject, status };
	}

	function isRepairReload(input: { include_empty?: boolean; q?: string; status?: string }) {
		return input.include_empty === false && input.status === "empty" && Boolean(input.q);
	}

	it("keeps the user's status filter when a search supersedes a No memories repair", async () => {
		let resolveReload!: (value: ProjectScopeInventoryResult) => void;
		const reload = new Promise<ProjectScopeInventoryResult>((resolve) => {
			resolveReload = resolve;
		});
		const { repairProject, status } = setupNoMemoriesRepair(
			"/workspace/superseded-empty",
			() => reload,
		);
		await loadProjectsData();
		blockedRepairButton()?.click();
		await vi.waitFor(() => expect(inventoryRequests().some(isRepairReload)).toBe(true));

		const search = document.getElementById("projectsSearch") as HTMLInputElement;
		search.value = "user-query";
		search.dispatchEvent(new Event("input"));
		resolveReload(inventoryPage([repairProject]));
		await flushAsyncWork();

		const userRequest = inventoryRequests().find((input) => input.q === "user-query");
		expect(userRequest?.status).toBe("needs_attention");
		expect(status.value).toBe("needs_attention");
		expect(search.value).toBe("user-query");
	});

	it("leaves the status filter unchanged when the No memories repair reload fails", async () => {
		const statusesDuringReload: string[] = [];
		const { status } = setupNoMemoriesRepair("/workspace/failed-empty", async () => {
			statusesDuringReload.push(status.value);
			throw new Error("reload failed");
		});
		await loadProjectsData();
		blockedRepairButton()?.click();

		await vi.waitFor(() =>
			expect(showGlobalNotice).toHaveBeenCalledWith(
				"Project administration could not be opened. Refresh Projects and try again.",
				"warning",
			),
		);
		expect(statusesDuringReload).toEqual(["needs_attention"]);
		expect(status.value).toBe("needs_attention");
		const restored = inventoryRequests().filter((input) => input.include_empty === false);
		expect(restored.at(-1)).toMatchObject({ q: undefined, status: "needs_attention" });
	});

	it("opens the local repairable row when a peer row shares its reserved identity", async () => {
		const workspaceIdentity = "peer-received:collision";
		const localProject = project({ workspace_identity: workspaceIdentity });
		const peerProject = project({
			read_only: true,
			read_only_reason: "peer_received",
			session_count: 0,
			workspace_identity: workspaceIdentity,
		});
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage([localProject, peerProject]),
		);
		vi.mocked(api.loadRecipientPolicyReview).mockResolvedValue(
			recipientReview({
				blockedItems: [
					blockedProjectRepair(workspaceIdentity, {
						blockedItemId: "blocked-collision",
						finding: "Project administration needs attention.",
						repairAction: "Open the local Project administration controls.",
					}),
				],
				continuity: null,
				reviewItems: [],
			}),
		);

		await loadProjectsData();
		blockedRepairButton()?.click();

		const currentRows = () => [
			...document.querySelectorAll<HTMLElement>(
				`[data-project-workspace-identity="${workspaceIdentity}"]`,
			),
		];
		expect(currentRows()).toHaveLength(2);
		await vi.waitFor(() => {
			const rows = currentRows();
			expect(
				rows
					.find((row) => row.dataset.projectRepairable === "true")
					?.querySelector(".project-inventory-details")
					?.closest("tr")?.hidden === false,
			).toBe(true);
			expect(
				rows
					.find((row) => row.dataset.projectRepairable === "true")
					?.contains(document.activeElement),
			).toBe(true);
		});
		expect(
			currentRows()
				.find((row) => row.dataset.projectRepairable === "false")
				?.querySelector(".project-inventory-details")
				?.closest("tr")?.hidden === false,
		).toBe(false);

		await loadProjectsData();

		expect(
			currentRows()
				.find((row) => row.dataset.projectRepairable === "true")
				?.contains(document.activeElement),
		).toBe(true);
	});

	it.each([0, 1])(
		"opens the containing cluster before focusing duplicate-name repair entry %i",
		async (targetIndex) => {
			// Arrange: either entry can need repair, independently of its sibling.
			initProjectsTab(vi.fn());
			const repairProject = project({
				cwd: "/workspace/repair-target",
				display_project: "duplicate-repair",
				git_remote: "https://git.example.invalid/exampleco/duplicate-repair.git",
				project: "duplicate-repair",
				workspace_identity: "cwd:/workspace/repair-target",
			});
			const duplicateNameProject = project({
				cwd: "/workspace/duplicate-name",
				display_project: "duplicate-repair",
				git_remote: "https://git.example.invalid/exampleco/duplicate-repair.git",
				project: "duplicate-repair",
				workspace_identity: "git:https://git.example.invalid/exampleco/duplicate-name.git",
			});
			vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
				inventoryPage(
					targetIndex === 0
						? [repairProject, duplicateNameProject]
						: [duplicateNameProject, repairProject],
				),
			);
			vi.mocked(api.loadRecipientPolicyReview).mockResolvedValue(
				recipientReview({
					blockedItems: [
						blockedProjectRepair(repairProject.workspace_identity, {
							blockedItemId: "blocked-clustered",
							repairAction: "Assign a stable canonical Project identity.",
						}),
					],
					continuity: null,
					reviewItems: [],
				}),
			);

			await loadProjectsData();
			const clusterDetails = document.querySelector(
				".project-inventory-cluster > .project-inventory-cluster-details-row .project-inventory-details",
			);
			expect(panelOpen(clusterDetails)).toBe(false);

			// Act.
			blockedRepairButton()?.click();

			// Assert: the cluster panel and exact target open, while its sibling stays closed.
			await vi.waitFor(() =>
				expect(
					panelOpen(
						document.querySelector(
							".project-inventory-cluster > .project-inventory-cluster-details-row .project-inventory-details",
						),
					),
				).toBe(true),
			);
			const repairRow = document.querySelector<HTMLElement>(
				`[data-project-workspace-identity="${repairProject.workspace_identity}"]`,
			);
			expect(document.querySelectorAll<HTMLElement>(".project-inventory-child")[targetIndex]).toBe(
				repairRow,
			);
			expect(
				document
					.querySelector<HTMLElement>(".project-inventory-cluster button[aria-expanded]")
					?.getAttribute("aria-expanded"),
			).toBe("true");
			expect(
				repairRow?.querySelector(".project-inventory-details")?.closest("tr")?.hidden === false,
			).toBe(true);
			expect(document.activeElement).toBe(rowToggle(repairRow));
			expect(
				document
					.querySelector<HTMLElement>(
						`[data-project-workspace-identity="${duplicateNameProject.workspace_identity}"]`,
					)
					?.querySelector(".project-inventory-details")
					?.closest("tr")?.hidden === false,
			).toBe(false);

			await loadProjectsData();

			const rerenderedRepairRow = document.querySelector<HTMLElement>(
				`[data-project-workspace-identity="${repairProject.workspace_identity}"]`,
			);
			expect(
				panelOpen(
					document.querySelector(
						".project-inventory-cluster > .project-inventory-cluster-details-row .project-inventory-details",
					),
				),
			).toBe(true);
			expect(
				rerenderedRepairRow?.querySelector(".project-inventory-details")?.closest("tr")?.hidden ===
					false,
			).toBe(true);
			expect(rerenderedRepairRow?.contains(document.activeElement)).toBe(true);
			expect(
				document
					.querySelector<HTMLElement>(
						`[data-project-workspace-identity="${duplicateNameProject.workspace_identity}"]`,
					)
					?.querySelector(".project-inventory-details")
					?.closest("tr")?.hidden === false,
			).toBe(false);
		},
	);

	it("opens row sharing with exactly the selected canonical project", async () => {
		const selected = project({
			cwd: "/workspace/work/exampleco/codemem",
			display_project: "codemem",
			git_remote: "https://git.example.invalid/exampleco/codemem.git",
			project: "codemem",
			workspace_identity: "git:https://git.example.invalid/exampleco/codemem.git",
		});
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage([project(), selected]),
		);

		initProjectsTab(() => {});
		await loadProjectsData();
		const selectedRow = [...document.querySelectorAll<HTMLElement>(".project-inventory-row")].find(
			(row) => row.textContent?.includes("codemem"),
		);
		if (!selectedRow) throw new Error("selected project row missing");
		await expandProject(selectedRow);
		const share = [...selectedRow.querySelectorAll<HTMLButtonElement>("button")].find(
			(button) => button.textContent === "Share",
		);
		if (!share) throw new Error("Share button missing");
		share.click();

		expect(projectSharing.renderProjectShareFlow).toHaveBeenCalledWith(
			document.getElementById("projectShareFlowMount"),
			[project(), selected],
			{ inventoryError: false },
		);
		expect(projectSharing.openProjectShareFlow).toHaveBeenCalledWith([selected.workspace_identity]);
	});

	it("loads the sharing selector independently from the filtered inventory page", async () => {
		const filtered = project({ display_project: "filtered", workspace_identity: "git:filtered" });
		const later = project({ display_project: "later", workspace_identity: "git:later" });
		vi.mocked(api.loadProjectScopeInventory)
			.mockResolvedValueOnce(inventoryPage([filtered]))
			.mockResolvedValueOnce(inventoryPage([project()], { has_more: true, total: 251 }))
			.mockResolvedValueOnce(inventoryPage([later], { offset: 250, total: 251 }));

		initProjectsTab(() => {});
		const search = document.getElementById("projectsSearch") as HTMLInputElement;
		search.value = "filtered";
		search.dispatchEvent(new Event("input"));
		await loadProjectsData();

		expect(projectSharing.renderProjectShareFlow).toHaveBeenCalledWith(
			document.getElementById("projectShareFlowMount"),
			[project(), later],
			{ inventoryError: false },
		);
		expect(recipientPolicyManagement.mountRecipientPolicyManagement).toHaveBeenCalledWith(
			document.getElementById("recipientPolicyManagementMount"),
			[
				{
					canonicalProjectIdentity: project().workspace_identity,
					displayName: "api",
					existingMemoryCount: 1,
					heading: expect.any(Object),
				},
				{
					canonicalProjectIdentity: "git:later",
					displayName: "later",
					existingMemoryCount: 1,
					heading: expect.any(Object),
				},
			],
			recipientIntent(),
			expect.objectContaining({ loadError: false }),
		);
		expect(api.loadProjectScopeInventory).toHaveBeenNthCalledWith(2, {
			limit: 250,
			offset: 0,
		});
		expect(api.loadProjectScopeInventory).toHaveBeenNthCalledWith(3, {
			limit: 250,
			offset: 250,
		});
	});

	it("does not let an older project load overwrite a newer selector snapshot", async () => {
		let resolveOldFiltered: (value: ProjectScopeInventoryResult) => void = () => {};
		const oldFiltered = new Promise<ProjectScopeInventoryResult>((resolve) => {
			resolveOldFiltered = resolve;
		});
		const newerFiltered = project({
			display_project: "new filtered",
			workspace_identity: "new-filtered",
		});
		const newerSharing = project({
			display_project: "new sharing",
			workspace_identity: "new-sharing",
		});
		let call = 0;
		vi.mocked(api.loadProjectScopeInventory).mockImplementation(async () => {
			call += 1;
			if (call === 1) return oldFiltered;
			return inventoryPage([call === 2 ? newerFiltered : newerSharing]);
		});

		initProjectsTab(() => {});
		const search = document.getElementById("projectsSearch") as HTMLInputElement;
		search.value = "filtered";
		search.dispatchEvent(new Event("input"));
		const olderLoad = loadProjectsData();
		await loadProjectsData();
		resolveOldFiltered(
			inventoryPage([
				project({ display_project: "old filtered", workspace_identity: "old-filtered" }),
			]),
		);
		await olderLoad;

		expect(api.loadProjectScopeInventory).toHaveBeenCalledTimes(3);
		expect(projectSharing.renderProjectShareFlow).toHaveBeenLastCalledWith(
			document.getElementById("projectShareFlowMount"),
			[newerSharing],
			{ inventoryError: false },
		);
		expect(recipientPolicyManagement.mountRecipientPolicyManagement).toHaveBeenLastCalledWith(
			document.getElementById("recipientPolicyManagementMount"),
			[
				{
					canonicalProjectIdentity: "new-sharing",
					displayName: "new sharing",
					existingMemoryCount: 1,
					heading: expect.any(Object),
				},
			],
			recipientIntent(),
			expect.objectContaining({ loadError: false }),
		);
		expect(document.body.textContent).toContain("new filtered");
		expect(document.body.textContent).not.toContain("old filtered");
	});

	it("does not let an older coordinator refresh redraw stale project rows", async () => {
		let resolveOldStatus: (value: { has_admin_secret: boolean; readiness: "ready" }) => void =
			() => {};
		const oldStatus = new Promise<{ has_admin_secret: boolean; readiness: "ready" }>((resolve) => {
			resolveOldStatus = resolve;
		});
		vi.mocked(api.loadCoordinatorAdminStatus)
			.mockImplementationOnce(async () => oldStatus)
			.mockResolvedValueOnce({ has_admin_secret: true, readiness: "ready" });
		const old = project({ display_project: "old filtered", workspace_identity: "old-filtered" });
		const newer = project({ display_project: "new filtered", workspace_identity: "new-filtered" });
		vi.mocked(api.loadProjectScopeInventory)
			.mockResolvedValueOnce(inventoryPage([old]))
			.mockResolvedValueOnce(inventoryPage([newer]));

		initProjectsTab(() => {});
		await loadProjectsData();
		await loadProjectsData();
		await flushAsyncWork();
		resolveOldStatus({ has_admin_secret: true, readiness: "ready" });
		await flushAsyncWork();

		expect(document.body.textContent).toContain("new filtered");
		expect(document.body.textContent).not.toContain("old filtered");
	});

	it("disables stale sharing choices when a later primary inventory load fails", async () => {
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage([project()]));
		initProjectsTab(() => {});
		await loadProjectsData();
		vi.mocked(api.loadProjectScopeInventory).mockRejectedValueOnce(
			new Error("inventory unavailable"),
		);

		await loadProjectsData();

		expect(projectSharing.renderProjectShareFlow).toHaveBeenLastCalledWith(
			document.getElementById("projectShareFlowMount"),
			[],
			{ inventoryError: true },
		);
	});

	it("reports the newer successful result when an older overlapping load fails", async () => {
		let rejectOlder!: (reason?: unknown) => void;
		const inventory = inventoryPage([project()]);
		vi.mocked(api.loadProjectScopeInventory)
			.mockImplementationOnce(
				() => new Promise<ProjectScopeInventoryResult>((_, reject) => (rejectOlder = reject)),
			)
			.mockResolvedValue(inventory);

		const olderLoad = loadProjectsData();
		await vi.waitFor(() => expect(api.loadProjectScopeInventory).toHaveBeenCalledTimes(1));
		const newerLoad = loadProjectsData();

		await expect(newerLoad).resolves.toBe(true);
		rejectOlder(new Error("older load failed"));
		await expect(olderLoad).resolves.toBe(true);
	});

	it("reports the newer failed result when an older overlapping load succeeds", async () => {
		let resolveOlder!: (value: ProjectScopeInventoryResult) => void;
		const inventory = inventoryPage([project()]);
		vi.mocked(api.loadProjectScopeInventory)
			.mockImplementationOnce(
				() => new Promise<ProjectScopeInventoryResult>((resolve) => (resolveOlder = resolve)),
			)
			.mockRejectedValueOnce(new Error("newer load failed"))
			.mockResolvedValue(inventory);

		const olderLoad = loadProjectsData();
		await vi.waitFor(() => expect(api.loadProjectScopeInventory).toHaveBeenCalledTimes(1));
		const newerLoad = loadProjectsData();

		await expect(newerLoad).resolves.toBe(false);
		resolveOlder(inventory);
		await expect(olderLoad).resolves.toBe(false);
	});

	it("does not reuse cached repair targets after an inventory load fails", async () => {
		const repairProject = project({ workspace_identity: "/workspace/stale-repair-target" });
		let failNextPrimaryLoad = false;
		vi.mocked(api.loadProjectScopeInventory).mockImplementation(async (input = {}) => {
			if (failNextPrimaryLoad && !input.q) {
				failNextPrimaryLoad = false;
				throw new Error("inventory unavailable");
			}
			return inventoryPage(input.q ? [] : [repairProject]);
		});
		vi.mocked(api.loadRecipientPolicyReview).mockResolvedValue(
			recipientReview({
				blockedItems: [
					blockedProjectRepair(repairProject.workspace_identity, {
						blockedItemId: "blocked-stale-cache",
					}),
				],
				continuity: null,
				reviewItems: [],
			}),
		);

		await loadProjectsData();
		failNextPrimaryLoad = true;
		await loadProjectsData();
		blockedRepairButton()?.click();

		await vi.waitFor(() =>
			expect(showGlobalNotice).toHaveBeenCalledWith(
				"This Project is not visible in the current inventory. Refresh Projects, then try Repair again.",
				"warning",
			),
		);
		expect(showGlobalNotice).not.toHaveBeenCalledWith(
			"Project administration could not be opened. Refresh Projects and try again.",
			"warning",
		);
	});

	it("shows exact project sharing People without leaking the summary to a sibling identity", async () => {
		const selected = project({
			display_project: "codemem",
			project: "codemem",
			workspace_identity: "git:https://git.example.invalid/exampleco/codemem.git",
			sharing: [
				{
					person: { actor_id: "actor-brian", display_name: "Brian" },
					lifecycle: {
						state: "active",
						label: "Up to date",
						explanation: "Existing memories and future activity are shared.",
					},
				},
				{
					person: { actor_id: "actor-alex", display_name: "Alex" },
					lifecycle: {
						state: "waiting_for_device",
						label: "Checking device compatibility",
						explanation:
							"Waiting for a participating device to report the required sharing capability.",
					},
				},
			],
		});
		// A second checkout of the same repository: one row with two entries.
		const sibling = project({
			cwd: "/workspace/work/exampleco/codemem-docs",
			display_project: "codemem",
			project: "codemem",
			workspace_identity: "git:https://git.example.invalid/exampleco/codemem-docs.git",
			sharing: [],
		});
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage([selected, sibling]));

		await loadProjectsData();

		document.querySelector<HTMLButtonElement>(".project-worktrees-toggle")?.click();
		await vi.waitFor(() =>
			expect(document.querySelectorAll(".project-inventory-child")).toHaveLength(2),
		);
		const rows = [...document.querySelectorAll<HTMLElement>("[data-project-workspace-identity]")];
		const selectedRow = rows.find(
			(row) => row.dataset.projectWorkspaceIdentity === selected.workspace_identity,
		);
		const siblingRow = rows.find(
			(row) => row.dataset.projectWorkspaceIdentity === sibling.workspace_identity,
		);
		if (!selectedRow || !siblingRow) throw new Error("Missing worktree rows");
		await expandProject(selectedRow);
		await expandProject(siblingRow);
		expect(selectedRow?.querySelector(".project-sharing-summary")?.textContent).toContain("Brian");
		expect(selectedRow?.querySelector(".project-sharing-summary")?.textContent).toContain("Alex");
		expect(selectedRow?.textContent).toContain("Up to date");
		expect(selectedRow?.textContent).toContain("Checking device compatibility");
		expect(selectedRow?.textContent.match(/Checking device compatibility/g)).toHaveLength(1);
		expect(siblingRow?.querySelector(".project-sharing-summary")).toBeNull();
	});

	it("describes revoked and cancelled project shares as history", async () => {
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage([
				project({
					sharing: [
						{
							person: { actor_id: "actor-brian", display_name: "Brian" },
							lifecycle: {
								state: "revoked",
								label: "Access removed",
								explanation: "Previously copied memories may remain.",
							},
						},
						{
							person: { actor_id: "actor-alex", display_name: "Alex" },
							lifecycle: {
								state: "cancelled",
								label: "Invitation cancelled",
								explanation: "No project access was added.",
							},
						},
					],
				}),
			]),
		);

		await loadProjectsData();

		await expandProject();
		const summary = document.querySelector(".project-sharing-summary");
		expect(summary?.textContent).toContain("Previously shared with Brian");
		expect(summary?.textContent).toContain("Invitation to Alex cancelled");
		expect(summary?.querySelector("strong")?.textContent).toBe("Project sharing");
	});

	it("removes the project inventory skeleton when loading fails", async () => {
		vi.mocked(api.loadProjectScopeInventory).mockRejectedValue(new Error("inventory unavailable"));

		initProjectsTab(() => {});
		await loadProjectsData();

		expect(document.getElementById("projectsInventorySkeleton")).toBeNull();
		expect(document.getElementById("projectsInventoryMeta")?.textContent).toBe(
			"Project inventory failed to load.",
		);
		expect(document.body.textContent).toContain("inventory unavailable");
	});

	it("renders peer-received project identities read-only", async () => {
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage([
				project({
					cwd: null,
					display_project: "codemem",
					git_branch: null,
					git_remote: null,
					identity_source: "workspace_id",
					memory_count: 18111,
					project: "codemem",
					read_only: true,
					read_only_reason: "peer_received",
					session_count: 0,
					statuses: ["received"],
					workspace_identity: "peer-received:peer-a:project:codemem",
				}),
			]),
		);

		initProjectsTab(() => {});
		await loadProjectsData();

		await expandProject();
		expect(document.body.textContent).toContain("From other devices");
		expect(document.body.textContent).toContain("Edit on the source device.");
		expect(document.body.textContent).not.toContain("Read-only here.");
		expect(document.querySelector(".project-domain-select")).toBeNull();
		expect(document.body.textContent).not.toContain("Change project…");
	});

	it("does not reload inventory while a Space select is active", async () => {
		const refresh = vi.fn();
		initProjectsTab(refresh);
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage([project()]));
		await loadProjectsData();
		await expandProject();
		const select = document.querySelector(".project-domain-select") as HTMLSelectElement | null;
		if (!select) throw new Error("project Space select missing");
		select.focus();
		vi.clearAllMocks();

		await loadProjectsData();

		expect(api.loadProjectScopeInventory).not.toHaveBeenCalled();
		expect(api.loadSharingDomainSettings).not.toHaveBeenCalled();
		expect(api.loadCoordinatorAdminGroupsFiltered).not.toHaveBeenCalled();
		expect(document.activeElement).toBe(select);

		select.blur();
		expect(refresh).toHaveBeenCalledTimes(1);
	});

	it("replays skipped refresh when a focused cluster Space select blurs", async () => {
		const refresh = vi.fn();
		initProjectsTab(refresh);
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage([
				project({ cwd: "/workspace/a", memory_count: 2, session_count: 1 }),
				project({
					cwd: "/tmp/worktree-a",
					memory_count: 3,
					session_count: 2,
					workspace_identity: "https://git.example.invalid/exampleco/api.git:worktree",
				}),
			]),
		);
		await loadProjectsData();
		await flushAsyncWork();
		const select = document.querySelector(
			".project-inventory-cluster .project-inventory-details-body .project-domain-select",
		) as HTMLSelectElement | null;
		if (!select) throw new Error("cluster Space select missing");
		select.focus();
		vi.clearAllMocks();

		await loadProjectsData();
		expect(document.body.textContent).not.toContain("Team: ExampleCo Team");
		await flushAsyncWork();
		expect(api.loadProjectScopeInventory).not.toHaveBeenCalled();

		select.blur();
		expect(refresh).toHaveBeenCalledTimes(1);
	});

	it("preserves a cluster Space draft across inventory re-renders until save succeeds", async () => {
		const refresh = vi.fn();
		initProjectsTab(refresh);
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage([
				project({ cwd: "/workspace/a", memory_count: 2, session_count: 1 }),
				project({
					cwd: "/tmp/worktree-a",
					memory_count: 3,
					session_count: 2,
					workspace_identity: "https://git.example.invalid/exampleco/api.git:worktree",
				}),
			]),
		);
		await loadProjectsData();
		const select = document.querySelector(
			".project-inventory-cluster .project-inventory-details-body .project-domain-select",
		) as HTMLSelectElement | null;
		if (!select) throw new Error("cluster Space select missing");
		select.value = "exampleco-work";
		select.dispatchEvent(new Event("change", { bubbles: true }));

		await loadProjectsData();

		const rerenderedSelect = document.querySelector(
			".project-inventory-cluster .project-inventory-details-body .project-domain-select",
		) as HTMLSelectElement | null;
		if (!rerenderedSelect) throw new Error("cluster Space select missing after refresh");
		expect(rerenderedSelect.value).toBe("exampleco-work");
		const save = Array.from(document.querySelectorAll("button")).find((button) =>
			button.textContent?.startsWith("Save Space for 2 Project entries"),
		) as HTMLButtonElement | undefined;
		expect(save).toBeDefined();
		save?.click();
		await flushAsyncWork();

		expect(api.saveSharingDomainProjectMappings).toHaveBeenCalledWith({
			mappings: expect.arrayContaining([
				expect.objectContaining({
					scope_id: "exampleco-work",
					workspace_identity: "https://git.example.invalid/exampleco/api.git",
				}),
			]),
		});
		expect(refresh).toHaveBeenCalled();
		await loadProjectsData();
		const clearedSelect = document.querySelector(
			".project-inventory-cluster .project-inventory-details-body .project-domain-select",
		) as HTMLSelectElement | null;
		expect(clearedSelect?.value).toBe("");
	});

	it("refreshes active Team names and ignores archived Teams for Space labels", async () => {
		state.lastProjectCoordinatorAdminGroups = [
			{ archived_at: "2026-05-01T00:00:00Z", display_name: "Old Team", group_id: "old" },
		];
		vi.mocked(api.loadCoordinatorAdminGroupsFiltered).mockResolvedValue({
			items: [
				{ archived_at: null, display_name: "ExampleCo Team", group_id: "exampleco" },
				{ archived_at: "2026-05-01T00:00:00Z", display_name: "Old Team", group_id: "old" },
			],
		});
		vi.mocked(api.loadSharingDomainSettings).mockResolvedValue({
			local_default_scope_id: "local-default",
			mappings: [],
			projects: [],
			scopes: [
				{
					authority_type: "coordinator",
					group_id: "exampleco",
					kind: "team",
					label: "ExampleCo Work",
					scope_id: "exampleco-work",
					status: "active",
				},
				{
					authority_type: "coordinator",
					group_id: "old",
					kind: "team",
					label: "Old Work",
					scope_id: "old-work",
					status: "active",
				},
			],
		});
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage([
				project({ resolved_scope_id: "exampleco-work" }),
				project({
					display_project: "old-api",
					git_remote: "https://git.example.invalid/old/api.git",
					project: "old-api",
					resolved_scope_id: "old-work",
					workspace_identity: "https://git.example.invalid/old/api.git",
				}),
			]),
		);

		await loadProjectsData();
		expect(document.body.textContent).not.toContain("Team: ExampleCo Team");
		await flushAsyncWork();

		expect(api.loadCoordinatorAdminGroupsFiltered).toHaveBeenCalledWith(false);
		for (const row of document.querySelectorAll(".project-inventory-row")) await expandProject(row);
		expect(document.body.textContent).toContain("Team: ExampleCo Team");
		expect(document.body.textContent).not.toContain("Team: Old Team");
		expect(document.body.textContent).toContain("Team details unavailable");
		const enabledOptionLabels = Array.from(document.querySelectorAll("option:not(:disabled)")).map(
			(option) => option.textContent,
		);
		expect(enabledOptionLabels).toContain("ExampleCo Work");
		expect(enabledOptionLabels).not.toContain("Old Work");
	});

	it("renders inventory before coordinator Team name refresh finishes", async () => {
		let resolveStatus: (value: unknown) => void = () => {};
		vi.mocked(api.loadCoordinatorAdminStatus).mockReturnValue(
			new Promise((resolve) => {
				resolveStatus = resolve;
			}),
		);
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage([project({ resolved_scope_id: "exampleco-work" })]),
		);

		await loadProjectsData();

		expect(document.getElementById("projectsInventoryMeta")?.textContent).toContain("1 project");
		expect(api.loadCoordinatorAdminGroupsFiltered).not.toHaveBeenCalled();

		resolveStatus({ has_admin_secret: true, readiness: "ready" });
		await flushAsyncWork();

		expect(api.loadCoordinatorAdminGroupsFiltered).toHaveBeenCalledWith(false);
	});

	it("clusters related project identities and bulk assigns the group", async () => {
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage([
				project({ cwd: "/workspace/a", memory_count: 2, session_count: 1 }),
				project({
					cwd: "/tmp/worktree-a",
					memory_count: 3,
					session_count: 2,
					workspace_identity: "https://git.example.invalid/exampleco/api.git:worktree",
				}),
			]),
		);

		await loadProjectsData();

		const cluster = document.querySelector<HTMLElement>(".project-inventory-cluster");
		if (!cluster) throw new Error("project cluster missing");
		expect(cluster.textContent).toContain("2 entries");
		expect(panelOpen(cluster.querySelector(".project-inventory-details"))).toBe(false);
		const disclosure = cluster.querySelector<HTMLButtonElement>(
			'button[aria-label="Show entries for api"]',
		);
		expect(disclosure?.getAttribute("aria-expanded")).toBe("false");
		expect(document.querySelectorAll(".project-inventory-child")).toHaveLength(0);
		disclosure?.click();
		await vi.waitFor(() =>
			expect(document.querySelectorAll(".project-inventory-child")).toHaveLength(2),
		);
		const childRows = [...document.querySelectorAll<HTMLElement>(".project-inventory-child")];
		expect(childRows).toHaveLength(2);
		expect(childRows.every((row) => cluster.contains(row))).toBe(true);
		const entries = document.getElementById(disclosure?.getAttribute("aria-controls") ?? "");
		expect(entries?.contains(childRows[0] ?? null)).toBe(true);
		expect(
			cluster.querySelector(".project-inventory-row-header")?.nextElementSibling?.contains(entries),
		).toBe(true);
		const hideWorktrees = document.querySelector<HTMLButtonElement>(
			'button[aria-label="Hide entries for api"]',
		);
		expect(hideWorktrees).not.toBeNull();
		expect(hideWorktrees?.getAttribute("aria-expanded")).toBe("true");
		rowToggle(childRows[0])?.focus();
		expect(childRows[0]?.contains(document.activeElement)).toBe(true);
		hideWorktrees?.click();
		await vi.waitFor(() =>
			expect(
				document
					.querySelector<HTMLElement>(".project-worktrees-toggle")
					?.getAttribute("aria-expanded"),
			).toBe("false"),
		);
		await vi.waitFor(() =>
			expect(document.querySelectorAll(".project-inventory-child")).toHaveLength(0),
		);
		expect(document.activeElement).toBe(hideWorktrees);
		expect(cluster?.querySelector('[data-label="Memories"]')?.textContent).toBe("5");
		expect(cluster?.querySelector('[data-label="Sessions"]')?.textContent).toBe("3");
		expect(document.body.textContent).toContain("Save Space for 2 Project entries");
		const select = document.querySelector(
			".project-inventory-cluster select",
		) as HTMLSelectElement | null;
		if (!select) throw new Error("cluster select missing");
		expect(select.value).toBe("");
		select.value = "exampleco-work";
		select.dispatchEvent(new Event("change", { bubbles: true }));
		const save = Array.from(document.querySelectorAll("button")).find(
			(button) => button.textContent === "Save Space for 2 Project entries",
		) as HTMLButtonElement | undefined;
		await vi.waitFor(() => expect(save?.disabled).toBe(false));
		save?.click();
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(api.saveSharingDomainProjectMappings).toHaveBeenCalledWith({
			mappings: expect.arrayContaining([
				expect.objectContaining({
					scope_id: "exampleco-work",
					workspace_identity: "https://git.example.invalid/exampleco/api.git",
				}),
				expect.objectContaining({
					scope_id: "exampleco-work",
					workspace_identity: "https://git.example.invalid/exampleco/api.git:worktree",
				}),
			]),
		});
	});

	it("reviews mixed Project entries ahead of long assignment warnings without losing drafts or writing", async () => {
		// Arrange: an inventory count includes repository, recorded-path and received entries.
		initProjectsTab(vi.fn());
		const warnings = Array.from({ length: 24 }, (_, index) => ({
			code: `review-${index}`,
			message: `Recorded Project match ${index} needs review before assignment.`,
			requires_confirmation: true,
			severity: "info" as const,
		}));
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage([
				project({ memory_count: 2, session_count: 1 }),
				project({
					cwd: "/workspace/recorded/api",
					workspace_identity: "/workspace/recorded/api",
					identity_source: "cwd",
					guardrail_warnings: warnings,
					memory_count: 3,
					session_count: 2,
				}),
				project({
					workspace_identity: "peer-received:peer-a:project:api",
					read_only: true,
					read_only_reason: "peer_received",
					statuses: ["received"],
					memory_count: 4,
					session_count: 0,
				}),
			]),
		);
		await loadProjectsData();
		const cluster = document.querySelector<HTMLElement>(".project-inventory-cluster");
		const assignment = cluster?.querySelector<HTMLElement>(
			".project-inventory-cluster-details-row .project-inventory-details",
		);
		const select = cluster?.querySelector<HTMLSelectElement>("select");
		if (!cluster || !assignment || !select) throw new Error("cluster controls missing");
		rowToggle(cluster)?.click();
		await vi.waitFor(() => expect(panelOpen(assignment)).toBe(true));
		select.value = "exampleco-work";
		select.dispatchEvent(new Event("change", { bubbles: true }));

		// Act: the warning's action discloses entries and moves keyboard focus to them.
		cluster.querySelector<HTMLButtonElement>(".project-review-entries")?.click();
		await vi.waitFor(() =>
			expect(document.querySelectorAll(".project-inventory-child")).toHaveLength(3),
		);

		// Assert: children precede the entire advanced panel, including all its warnings.
		const disclosure = cluster.querySelector<HTMLButtonElement>(".project-worktrees-toggle");
		const entries = document.getElementById(disclosure?.getAttribute("aria-controls") ?? "");
		expect(entries?.tagName).toBe("SECTION");
		expect(entries?.getAttribute("aria-label")).toBe("Project entries for api");
		expect(document.activeElement).toBe(entries);
		expect(
			cluster.querySelector(".project-inventory-row-header")?.nextElementSibling?.contains(entries),
		).toBe(true);
		expect(entries?.compareDocumentPosition(assignment)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
		expect(cluster.textContent).toContain("3 entries");
		expect(cluster.querySelector('[data-label="Memories"]')?.textContent).toBe("9");
		expect(cluster.querySelector('[data-label="Sessions"]')?.textContent).toBe("3");
		expect(assignment.textContent).not.toContain(warnings[0]?.message);
		expect(entries?.textContent).toContain(warnings[0]?.message);
		expect(panelOpen(assignment)).toBe(true);
		expect(select.value).toBe("exampleco-work");
		const reviewAction = cluster.querySelector<HTMLButtonElement>(".project-review-entries");
		expect(reviewAction?.hasAttribute("aria-expanded")).toBe(false);
		expect(reviewAction?.getAttribute("aria-controls")).toBe(entries?.id);
		cluster.querySelector<HTMLButtonElement>(".project-review-entries")?.click();
		await vi.waitFor(() => expect(document.activeElement).toBe(entries));
		expect(disclosure?.getAttribute("aria-expanded")).toBe("true");
		const save = [...assignment.querySelectorAll("button")].find((button) =>
			button.textContent?.startsWith("Save Space"),
		);
		expect(save?.disabled).toBe(true);
		save?.click();
		expect(api.saveSharingDomainProjectMappings).not.toHaveBeenCalled();
		expect(api.saveSharingDomainProjectMapping).not.toHaveBeenCalled();

		// Act: collapse while a child is focused, then reopen.
		const childRow = entries?.querySelector(".project-inventory-child");
		const childToggle = rowToggle(childRow);
		if (!childToggle) throw new Error("child details toggle missing");
		childToggle.click();
		await vi.waitFor(() => expect(panelOpen(rowPanel(childRow))).toBe(true));
		childToggle.focus();
		disclosure?.click();
		await vi.waitFor(() =>
			expect(document.querySelectorAll(".project-inventory-child")).toHaveLength(0),
		);

		// Assert: collapse returns focus without changing the advanced panel or draft.
		expect(document.activeElement).toBe(disclosure);
		expect(panelOpen(assignment)).toBe(true);
		expect(select.value).toBe("exampleco-work");
		disclosure?.click();
		await vi.waitFor(() =>
			expect(panelOpen(rowPanel(entries?.querySelector(".project-inventory-child")))).toBe(true),
		);
		expect(api.saveSharingDomainProjectMappings).not.toHaveBeenCalled();
		initProjectsTab(vi.fn());
	});

	it("distinguishes same-name repository groups in Project entry disclosure labels", async () => {
		// Arrange: matching display names must not merge unrelated repositories.
		const firstRemote = "https://git.example.invalid/exampleco/first.git";
		const secondRemote = "https://git.example.invalid/exampleco/second.git";
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage(
				[firstRemote, secondRemote].flatMap((remote) => [
					project({ git_remote: remote, workspace_identity: remote }),
					project({ git_remote: remote, workspace_identity: `${remote}:worktree` }),
				]),
			),
		);
		// Act.
		await loadProjectsData();
		const toggles = [...document.querySelectorAll<HTMLButtonElement>(".project-worktrees-toggle")];
		// Assert: each disclosure controls only its own entries region.
		expect(toggles.map((button) => button.getAttribute("aria-label"))).toEqual([
			"Show entries for api (group 1 of 2)",
			"Show entries for api (group 2 of 2)",
		]);
		const regions = toggles.map((button) =>
			document.getElementById(button.getAttribute("aria-controls") ?? ""),
		);
		expect(regions.every((region) => region?.tagName === "SECTION")).toBe(true);
		expect(new Set(regions).size).toBe(2);
		toggles[0]?.click();
		await vi.waitFor(() =>
			expect(regions[0]?.querySelectorAll(".project-inventory-child")).toHaveLength(2),
		);
		expect(regions[1]?.querySelectorAll(".project-inventory-child")).toHaveLength(0);
		expect(toggles[1]?.getAttribute("aria-expanded")).toBe("false");
		toggles[0]?.click();
	});

	it("excludes peer-received identities from cluster bulk assignment", async () => {
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage([
				project({
					cwd: "/workspace/a",
					git_remote: null,
					identity_source: "cwd",
					memory_count: 2,
					session_count: 1,
					workspace_identity: "/workspace/a",
				}),
				project({
					cwd: null,
					git_branch: null,
					git_remote: null,
					guardrail_warnings: [
						{
							code: "basename_collision_review",
							message: "Peer-received rows should not block local bulk assignment.",
							requires_confirmation: true,
							severity: "warning",
						},
					],
					identity_source: "workspace_id",
					memory_count: 4,
					read_only: true,
					read_only_reason: "peer_received",
					session_count: 0,
					statuses: ["received"],
					workspace_identity: "peer-received:peer-a:project:api",
				}),
			]),
		);

		await loadProjectsData();

		const cluster = document.querySelector<HTMLElement>(".project-inventory-cluster");
		expect(cluster?.textContent).toContain("2 entries");
		expect(cluster?.querySelector('[data-label="Memories"]')?.textContent).toBe("6");
		expect(cluster?.querySelector('[data-label="Sessions"]')?.textContent).toBe("1");
		expect(document.body.textContent).toContain("Save Space for 1 Project entry");
		const select = document.querySelector(
			".project-inventory-cluster select",
		) as HTMLSelectElement | null;
		if (!select) throw new Error("cluster select missing");
		select.value = "exampleco-work";
		select.dispatchEvent(new Event("change", { bubbles: true }));
		const save = Array.from(document.querySelectorAll("button")).find(
			(button) => button.textContent === "Save Space for 1 Project entry",
		) as HTMLButtonElement | undefined;
		await vi.waitFor(() => expect(save?.disabled).toBe(false));
		save?.click();
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(api.saveSharingDomainProjectMappings).toHaveBeenCalledWith({
			mappings: [
				expect.objectContaining({
					scope_id: "exampleco-work",
					workspace_identity: "/workspace/a",
				}),
			],
		});
	});

	it("does not show bulk Space controls for unmapped-only clusters", async () => {
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage([
				project({
					cwd: null,
					git_remote: null,
					identity_source: "unmapped",
					workspace_identity: "unmapped:one",
				}),
				project({
					cwd: null,
					git_remote: null,
					identity_source: "unmapped",
					workspace_identity: "unmapped:two",
				}),
			]),
		);

		await loadProjectsData();

		expect(document.body.textContent).not.toContain("Save Space for");
		expect(document.querySelector(".project-inventory-cluster select")).toBeNull();
	});

	it("blocks cluster bulk assignment when an identity needs guardrail review", async () => {
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage([
				project(),
				project({
					guardrail_warnings: [
						{
							code: "basename_collision_review",
							message: "Another project is also named api.",
							requires_confirmation: true,
							severity: "warning",
						},
					],
					workspace_identity: "https://git.example.invalid/exampleco/api.git:worktree",
				}),
			]),
		);

		await loadProjectsData();
		const select = document.querySelector<HTMLSelectElement>(".project-inventory-cluster select");
		if (!select) throw new Error("cluster select missing");
		expect(select.querySelector('option[value="exampleco-work"]')).not.toBeNull();
		select.value = "exampleco-work";
		select.dispatchEvent(new Event("change", { bubbles: true }));
		const save = Array.from(document.querySelectorAll("button")).find(
			(button) => button.textContent === "Save Space for 2 Project entries",
		) as HTMLButtonElement | undefined;
		save?.click();
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(save?.disabled).toBe(true);
		expect(api.saveSharingDomainProjectMappings).not.toHaveBeenCalled();
		expect(document.body.textContent).toContain("need individual review");
		expect(document.body.textContent).toContain("Project match needs review");
		expect(document.body.textContent).toContain("Review the remote or recorded path");
		expect(document.body.textContent).not.toContain("Blocked identity:");
		expect(document.querySelector<HTMLButtonElement>(".project-review-entries")?.textContent).toBe(
			"Review entries",
		);
		expect(document.body.textContent).toContain("Advanced Space assignment");
	});

	it("does not block cluster bulk assignment for informational guardrail warnings", async () => {
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage([
				project(),
				project({
					guardrail_warnings: [
						{
							code: "unknown_project_local_only",
							message:
								"No Space matches this project, so future memories go to your paired devices until you assign a Space.",
							requires_confirmation: false,
							severity: "warning",
						},
					],
					workspace_identity: "https://git.example.invalid/exampleco/api.git:worktree",
				}),
			]),
		);

		await loadProjectsData();
		const select = document.querySelector(
			".project-inventory-cluster select",
		) as HTMLSelectElement | null;
		if (!select) throw new Error("cluster select missing");
		select.value = "exampleco-work";
		select.dispatchEvent(new Event("change", { bubbles: true }));
		const save = Array.from(document.querySelectorAll("button")).find(
			(button) => button.textContent === "Save Space for 2 Project entries",
		) as HTMLButtonElement | undefined;
		await vi.waitFor(() => expect(save?.disabled).toBe(false));
		expect(document.body.textContent).not.toContain("Blocked identity:");
		expect(document.querySelector(".project-review-entries")).toBeNull();

		save?.click();
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(api.saveSharingDomainProjectMappings).toHaveBeenCalledWith({
			mappings: expect.arrayContaining([
				expect.objectContaining({
					scope_id: "exampleco-work",
					workspace_identity: "https://git.example.invalid/exampleco/api.git:worktree",
				}),
			]),
		});
	});

	it("requires explicit cluster domain choice for mixed suggestions", async () => {
		// Entries in different Spaces form separate rows, so the mix is in the suggestions.
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage([
				project({ suggested_scope_id: "exampleco-work" }),
				project({
					suggested_scope_id: "personal",
					workspace_identity: "https://git.example.invalid/exampleco/api.git:worktree",
				}),
			]),
		);

		await loadProjectsData();
		const select = document.querySelector(
			".project-inventory-cluster select",
		) as HTMLSelectElement | null;
		const save = Array.from(document.querySelectorAll("button")).find(
			(button) => button.textContent === "Save Space for 2 Project entries",
		) as HTMLButtonElement | undefined;

		expect(select?.value).toBe("");
		expect(save?.disabled).toBe(true);
		expect(document.body.textContent).toContain("mixed suggestions or current Spaces");
	});

	it("does not fall back to individual client writes when bulk assignment fails", async () => {
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage([
				project({ cwd: "/workspace/a" }),
				project({
					cwd: "/tmp/worktree-a",
					workspace_identity: "https://git.example.invalid/exampleco/api.git:worktree",
				}),
			]),
		);
		vi.mocked(api.saveSharingDomainProjectMappings).mockRejectedValueOnce(
			new api.SharingDomainGuardrailConfirmationError({
				guardrail_warnings: [],
				required_guardrail_tokens: ["token-1"],
			}),
		);

		await loadProjectsData();
		const select = document.querySelector(
			".project-inventory-cluster select",
		) as HTMLSelectElement | null;
		if (!select) throw new Error("cluster select missing");
		select.value = "exampleco-work";
		select.dispatchEvent(new Event("change", { bubbles: true }));
		const save = Array.from(document.querySelectorAll("button")).find(
			(button) => button.textContent === "Save Space for 2 Project entries",
		) as HTMLButtonElement | undefined;
		await vi.waitFor(() => expect(save?.disabled).toBe(false));
		save?.click();
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(api.saveSharingDomainProjectMappings).toHaveBeenCalledTimes(1);
		expect(api.saveSharingDomainProjectMapping).not.toHaveBeenCalled();
	});

	it("does not render assignment controls for unmapped projects", async () => {
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage(
				[
					project({
						identity_source: "unmapped",
						statuses: ["local_only", "unmapped"],
						workspace_identity: "unmapped:abc123",
					}),
				],
				{ limit: 50 },
			),
		);

		await loadProjectsData();

		await expandProject();
		expect(document.body.textContent).toContain(
			"Sharing needs a path, Git remote, or workspace ID.",
		);
		expect(document.querySelector(".project-domain-select")).toBeNull();
	});

	it("excludes legacy review from assignment options", async () => {
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage([project()], { limit: 50 }),
		);

		await loadProjectsData();
		await expandProject();

		const values = Array.from(document.querySelectorAll("option")).map(
			(option) => (option as HTMLOptionElement).value,
		);
		expect(values).toContain("local-default");
		expect(values).toContain("exampleco-work");
		expect(values).not.toContain("legacy-shared-review");
	});

	it("groups assignable Spaces by Team", async () => {
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage([project({ resolved_scope_id: "exampleco-work" })], { limit: 50 }),
		);

		await loadProjectsData();
		await expandProject();

		const groups = Array.from(document.querySelectorAll("optgroup")).map((group) => ({
			label: group.label,
			options: Array.from(group.querySelectorAll("option")).map((option) => option.textContent),
		}));
		expect(groups).toEqual([
			{ label: "Team: ExampleCo Team", options: ["ExampleCo Work (default)"] },
		]);
		const ungrouped = Array.from(document.querySelectorAll("select > option")).map(
			(option) => option.textContent,
		);
		expect(ungrouped).toContain("Paired devices");
		expect(document.body.textContent).toContain("ExampleCo Work (default) · Team: ExampleCo Team");
		const keys = getProjectsInventoryController()
			.getViewModel()
			.scopeGroups.map((group) => group.key);
		expect(keys).toEqual(["local:system", "team:exampleco"]);
	});

	it("names the device's own Space without a group in its summary", async () => {
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage([project({ resolved_scope_id: "local-default" })], { limit: 50 }),
		);

		await loadProjectsData();
		await expandProject();

		expect(document.body.textContent).toContain("Paired devices");
		expect(document.body.textContent).not.toContain("Local device");
	});

	it("disambiguates duplicate Space names in assignment options", async () => {
		vi.mocked(api.loadSharingDomainSettings).mockResolvedValue({
			local_default_scope_id: "local-default",
			mappings: [],
			projects: [],
			scopes: [
				{
					authority_type: "local",
					kind: "system",
					label: "Paired devices",
					scope_id: "local-default",
					status: "active",
				},
				{
					authority_type: "coordinator",
					group_id: "exampleco",
					kind: "team",
					label: "Client Work",
					scope_id: "client-work-a",
					status: "active",
				},
				{
					authority_type: "coordinator",
					group_id: "exampleco",
					kind: "team",
					label: "Client Work",
					scope_id: "client-work-b",
					status: "active",
				},
			],
		});
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage([project()], { limit: 50 }),
		);

		await loadProjectsData();

		await expandProject();
		const teamGroupOptions = Array.from(
			document
				.querySelector('optgroup[label="Team: ExampleCo Team"]')
				?.querySelectorAll("option") ?? [],
		).map((option) => option.textContent);
		expect(teamGroupOptions).toEqual([
			"Client Work · Space ID client-work-a",
			"Client Work · Space ID client-work-b",
		]);
	});

	it("ignores stale suggested Spaces that are not assignable", async () => {
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage([project({ suggested_scope_id: "legacy-shared-review" })], { limit: 50 }),
		);

		await loadProjectsData();
		await expandProject();

		const select = document.querySelector(".project-domain-select") as HTMLSelectElement | null;
		const save = Array.from(document.querySelectorAll("button")).find(
			(button) => button.textContent === "Save Space",
		) as HTMLButtonElement | undefined;
		expect(select?.value).toBe("local-default");
		await vi.waitFor(() => expect(save?.disabled).toBe(false));
		save?.click();
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(api.saveSharingDomainProjectMapping).toHaveBeenCalledWith(
			expect.objectContaining({ scope_id: "local-default" }),
		);
	});

	it("keeps an existing mapping's pattern when moving the Project to local-only", async () => {
		// Arrange: the mapping's pattern differs from the name the Project now shows.
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage(
				[
					project({
						mapping_id: 7,
						resolution_reason: "exact_mapping",
						resolved_scope_id: "client-work-a",
						display_project: "renamed-api",
					}),
				],
				{ limit: 50 },
			),
		);
		initProjectsTab(vi.fn());
		await loadProjectsData();
		const row = document.querySelector<HTMLElement>("[data-project-workspace-identity]");
		const menu = openActionMenu(row ?? document);
		await flushAsyncWork();

		// Act
		menu.querySelector<HTMLButtonElement>('[role="menuitem"]:nth-child(3)')?.click();
		await vi.waitFor(() => expect(api.saveSharingDomainProjectMapping).toHaveBeenCalled());

		// Assert: no pattern is sent, so the save can't read as a change to what it matches.
		const [request] = vi.mocked(api.saveSharingDomainProjectMapping).mock.calls[0] ?? [];
		expect(request).toMatchObject({ id: 7, scope_id: "local-default" });
		expect(request).not.toHaveProperty("project_pattern");
		// The inventory may show a repository identity for a mapping stored under a cwd.
		expect(request).not.toHaveProperty("workspace_identity");
	});

	it("keeps expanded project details open after refresh", async () => {
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage([project()], { limit: 50 }),
		);

		await loadProjectsData();
		const row = document.querySelector(".project-inventory-row");
		expect(rowPanel(row)).not.toBeNull();
		rowToggle(row)?.click();
		await vi.waitFor(() => expect(panelOpen(rowPanel(row))).toBe(true));

		await loadProjectsData();

		const refreshed = document.querySelector(".project-inventory-row");
		expect(panelOpen(rowPanel(refreshed))).toBe(true);
		expect(rowToggle(refreshed)?.getAttribute("aria-expanded")).toBe("true");
	});

	it("keeps draft domain selection after refresh", async () => {
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage([project()], { limit: 25 }),
		);

		await loadProjectsData();
		await expandProject();
		const select = document.querySelector(".project-domain-select") as HTMLSelectElement | null;
		expect(select).not.toBeNull();
		if (!select) throw new Error("select missing");
		select.value = "exampleco-work";
		select.dispatchEvent(new Event("change", { bubbles: true }));

		await loadProjectsData();

		expect(
			(document.querySelector(".project-domain-select") as HTMLSelectElement | null)?.value,
		).toBe("exampleco-work");
	});

	it("explains backend guardrail confirmation as a required acknowledgement", async () => {
		const refresh = vi.fn();
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage([project()], { limit: 25 }),
		);
		vi.mocked(api.saveSharingDomainProjectMapping).mockRejectedValueOnce(
			new api.SharingDomainGuardrailConfirmationError({
				guardrail_warnings: [
					{
						code: "unknown_project_local_only",
						message:
							"No Space matches this project, so future memories go to your paired devices until you assign a Space.",
						requires_confirmation: true,
						severity: "warning",
					},
					{
						code: "basename_collision_review",
						message:
							"Another workspace is also named api. Review the git remote or path before assigning a non-local Space.",
						requires_confirmation: true,
						severity: "warning",
					},
				],
				required_guardrail_tokens: ["token-1", "token-2"],
			}),
		);

		initProjectsTab(refresh);
		await loadProjectsData();
		const row = document.querySelector<HTMLElement>("[data-project-workspace-identity]");
		const menu = openActionMenu(row ?? document);
		await flushAsyncWork();
		const keepLocal = menu.querySelector<HTMLButtonElement>('[role="menuitem"]:nth-child(3)');
		expect(keepLocal?.textContent).toBe("Keep local-only");
		expect(keepLocal?.disabled).toBe(false);
		keepLocal?.click();
		await vi.waitFor(() => expect(api.saveSharingDomainProjectMapping).toHaveBeenCalled());
		await vi.waitFor(() =>
			expect(document.body.textContent).toContain(
				"Confirmation required before saving this Space.",
			),
		);
		const updatedRow = document.querySelector<HTMLElement>("[data-project-workspace-identity]");
		const details = rowPanel(updatedRow);
		const confirm = [...(updatedRow?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(
			(button) => button.textContent === "I understand, save Space",
		);
		expect(api.saveSharingDomainProjectMapping).toHaveBeenCalledWith(
			expect.objectContaining({ scope_id: "local-default" }),
		);
		await vi.waitFor(() => expect(panelOpen(details)).toBe(true));
		expect(document.activeElement).toBe(confirm);

		expect(document.body.textContent).toContain("Confirmation required before saving this Space.");
		expect(document.body.textContent).toContain(
			"Codemem can save this change after you acknowledge the checks below.",
		);
		expect(document.body.textContent).toContain("Current behavior:");
		expect(document.body.textContent).toContain("Name collision:");
		expect(document.body.textContent).toContain("I understand, save Space");
		expect(document.body.textContent).not.toContain("Confirm and save");
	});

	it("clears stale guardrail confirmation when the draft domain changes", async () => {
		const refresh = vi.fn();
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage([project()], { limit: 25 }),
		);
		vi.mocked(api.saveSharingDomainProjectMapping).mockRejectedValueOnce(
			new api.SharingDomainGuardrailConfirmationError({
				guardrail_warnings: [
					{
						code: "basename_collision_review",
						message:
							"Another workspace is also named api. Review the git remote or path before assigning a non-local Space.",
						requires_confirmation: true,
						severity: "warning",
					},
				],
				required_guardrail_tokens: ["token-1"],
			}),
		);

		initProjectsTab(refresh);
		await loadProjectsData();
		await expandProject();
		const select = document.querySelector(".project-domain-select") as HTMLSelectElement | null;
		if (!select) throw new Error("select missing");
		select.value = "exampleco-work";
		select.dispatchEvent(new Event("change", { bubbles: true }));
		const save = Array.from(document.querySelectorAll("button")).find(
			(button) => button.textContent === "Save Space",
		) as HTMLButtonElement | undefined;
		save?.click();
		await new Promise((resolve) => setTimeout(resolve, 0));
		await loadProjectsData();
		expect(document.body.textContent).toContain("I understand, save Space");
		const staleConfirm = Array.from(document.querySelectorAll("button")).find(
			(button) => button.textContent === "I understand, save Space",
		) as HTMLButtonElement | undefined;
		expect(api.saveSharingDomainProjectMapping).toHaveBeenCalledTimes(1);

		const nextSelect = document.querySelector(".project-domain-select") as HTMLSelectElement | null;
		if (!nextSelect) throw new Error("select missing after refresh");
		nextSelect.focus();
		nextSelect.value = "local-default";
		nextSelect.dispatchEvent(new Event("change", { bubbles: true }));
		await vi.waitFor(() =>
			expect(document.body.textContent).not.toContain("I understand, save Space"),
		);
		staleConfirm?.click();
		expect(api.saveSharingDomainProjectMapping).toHaveBeenCalledTimes(1);
		await loadProjectsData();

		expect(document.body.textContent).not.toContain("I understand, save Space");
		expect(document.body.textContent).not.toContain(
			"Confirmation required before saving this Space.",
		);
		expect(refresh).toHaveBeenCalled();
	});

	it("lists each warning once and keeps the suggestion as its own field", async () => {
		const collision = {
			code: "basename_collision_review",
			message: "Another project is also named api.",
			requires_confirmation: true,
			severity: "warning" as const,
		};
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage(
				[
					project({
						guardrail_warnings: [collision, { ...collision, code: "broad_org_domain_pattern" }],
						statuses: ["suggested", "needs_attention"],
						suggested_scope_id: "exampleco-work",
						suggestion_reason:
							"ExampleCo Work is suggested because the git remote contains exampleco.",
					}),
				],
				{ limit: 50 },
			),
		);

		await loadProjectsData();
		await expandProject();

		const details = rowPanel(document.querySelector(".project-inventory-row"));
		expect(details?.textContent).not.toContain("Suggestion:");
		expect(details?.textContent).not.toContain("Sharing warnings:");
		expect(document.body.textContent).not.toContain("Warnings ·");
		expect(
			[...(details?.querySelectorAll(".project-warning-list li") ?? [])].map(
				(li) => li.textContent,
			),
		).toEqual(["Another project is also named api."]);
		const reason = [...(details?.querySelectorAll(".project-detail-pair") ?? [])].find(
			(pair) => pair.querySelector("dt")?.textContent === "Suggestion reason",
		);
		expect(reason?.querySelector("dd")?.textContent).toBe(
			"ExampleCo Work is suggested because the git remote contains exampleco.",
		);
	});

	it("lets project rows reassign their stored project", async () => {
		const refresh = vi.fn();
		vi.mocked(openSyncInputDialog).mockResolvedValue("codemem");
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage([project({ memory_count: 11, project: "injection", session_count: 1 })], {
				limit: 25,
			}),
		);

		initProjectsTab(refresh);
		await loadProjectsData();
		await expandProject();
		const changeProject = Array.from(document.querySelectorAll("button")).find(
			(button) => button.textContent === "Change project…",
		) as HTMLButtonElement | undefined;
		expect(changeProject).not.toBeUndefined();

		changeProject?.click();
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(openSyncInputDialog).toHaveBeenCalledWith(
			expect.objectContaining({
				description: expect.stringContaining("1 session and 11 memories"),
				initialValue: "injection",
				title: "Change project",
			}),
		);
		expect(api.reassignProjectInventoryProject).toHaveBeenCalledWith({
			project: "codemem",
			workspace_identity: "https://git.example.invalid/exampleco/api.git",
		});
		expect(refresh).toHaveBeenCalled();
	});

	it("accepts the listed name, so sessions that recorded another name can be renamed to it", async () => {
		vi.mocked(openSyncInputDialog).mockResolvedValue(null);
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage([project({ memory_count: 11, project: "injection", session_count: 4 })], {
				limit: 25,
			}),
		);

		initProjectsTab(vi.fn());
		await loadProjectsData();
		await expandProject();
		(
			Array.from(document.querySelectorAll("button")).find(
				(button) => button.textContent === "Change project…",
			) as HTMLButtonElement | undefined
		)?.click();
		await new Promise((resolve) => setTimeout(resolve, 0));

		const validate = vi.mocked(openSyncInputDialog).mock.calls.at(-1)?.[0].validate;
		expect(validate?.("injection")).toBeNull();
		expect(validate?.("  ")).toBe("Enter a project name.");
	});

	it("disables project reassignment for saved mappings with no sessions", async () => {
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage(
				[
					project({
						memory_count: 0,
						resolution_reason: "exact_mapping",
						session_count: 0,
					}),
				],
				{ limit: 25 },
			),
		);

		await loadProjectsData();
		await expandProject();

		const changeProject = Array.from(document.querySelectorAll("button")).find(
			(button) => button.textContent === "Change project…",
		) as HTMLButtonElement | undefined;
		expect(changeProject?.disabled).toBe(true);
		expect(changeProject?.title).toContain("No sessions");
	});

	it("confirms cleanup before forgetting local project memories", async () => {
		const refresh = vi.fn();
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage([project({ memory_count: 7 })]),
		);
		vi.mocked(api.forgetProjectInventoryMemories).mockRejectedValueOnce(
			new api.ProjectForgetConfirmationError({
				confirmation_token: "confirm-token",
				local_owned_memory_count: 5,
				peer_owned_memory_count: 2,
				workspace_identity: "https://git.example.invalid/exampleco/api.git",
			}),
		);

		initProjectsTab(refresh);
		await loadProjectsData();
		const row = document.querySelector<HTMLElement>("[data-project-workspace-identity]");
		const menu = openActionMenu(row ?? document);
		await flushAsyncWork();
		const forget = [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
			(button) => button.textContent === "Forget local memories…",
		);
		expect(forget?.disabled).toBe(false);
		forget?.click();
		await vi.waitFor(() => expect(api.forgetProjectInventoryMemories).toHaveBeenCalled());
		await vi.waitFor(() => expect(document.body.textContent).toContain("Forget local memories?"));

		const updatedRow = document.querySelector<HTMLElement>("[data-project-workspace-identity]");
		const details = rowPanel(updatedRow);
		await vi.waitFor(() => expect(panelOpen(details)).toBe(true));
		const confirmation = details?.querySelector(".project-guardrail-confirmation");
		expect(confirmation?.querySelector("strong")?.textContent).toBe("Forget local memories?");
		expect(confirmation?.querySelector("p")?.textContent).toBe(
			"This deletes 5 local memories from this device. 2 memories from other devices are excluded.",
		);
		expect(confirmation?.textContent).not.toContain("Use this only to clean up");
		const confirm = [...(updatedRow?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(
			(button) => button.textContent === "Forget local memories",
		);
		expect(document.activeElement).toBe(confirm);
		confirm?.click();
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(api.forgetProjectInventoryMemories).toHaveBeenLastCalledWith({
			confirmation_token: "confirm-token",
			confirmed: true,
			workspace_identity: "https://git.example.invalid/exampleco/api.git",
		});
	});

	it("counts one memory in the singular in the forget confirmation", async () => {
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage([project({ memory_count: 2 })]),
		);
		vi.mocked(api.forgetProjectInventoryMemories).mockRejectedValueOnce(
			new api.ProjectForgetConfirmationError({
				confirmation_token: "confirm-token",
				local_owned_memory_count: 1,
				peer_owned_memory_count: 1,
				workspace_identity: "https://git.example.invalid/exampleco/api.git",
			}),
		);

		initProjectsTab(vi.fn());
		await loadProjectsData();
		const row = document.querySelector<HTMLElement>("[data-project-workspace-identity]");
		const menu = openActionMenu(row ?? document);
		await flushAsyncWork();
		[...menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
			.find((button) => button.textContent === "Forget local memories…")
			?.click();

		await vi.waitFor(() =>
			expect(document.querySelector(".project-guardrail-confirmation p")?.textContent).toBe(
				"This deletes 1 local memory from this device. 1 memory from another device is excluded.",
			),
		);
	});

	it("bulk-selects exact canonical Projects and opens sorted recipient sharing", async () => {
		const alpha = project({
			display_project: "alpha",
			git_remote: "git:alpha",
			project: "alpha",
			workspace_identity: "project-zeta",
		});
		const beta = project({
			display_project: "beta",
			git_remote: "git:beta",
			project: "beta",
			workspace_identity: "project-alpha",
		});
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage([alpha, beta]));

		initProjectsTab(() => {});
		await loadProjectsData();
		document
			.querySelector<HTMLInputElement>('input[aria-label="Select alpha for recipient sharing"]')
			?.click();
		document
			.querySelector<HTMLInputElement>('input[aria-label="Select beta for recipient sharing"]')
			?.click();

		const shareSelected = document.getElementById("projectsShareSelected") as HTMLButtonElement;
		expect(shareSelected.textContent).toBe("Add Teams or Identities");
		expect(shareSelected.hidden).toBe(false);
		expect(shareSelected.disabled).toBe(false);
		expect(document.getElementById("projectsSelectionStatus")?.textContent).toBe(
			"2 projects selected",
		);
		shareSelected.click();

		expect(recipientPolicyManagement.openRecipientPolicyManagement).toHaveBeenCalledWith({
			mode: "project-add",
			projectIds: ["project-alpha", "project-zeta"],
		});
	});

	it("keeps selection across renders and prunes Projects absent from complete inventory", async () => {
		initProjectsTab(() => {});
		const alpha = project({
			display_project: "alpha",
			git_remote: "git:alpha",
			project: "alpha",
			workspace_identity: "project-alpha",
		});
		const beta = project({
			display_project: "beta",
			git_remote: "git:beta",
			project: "beta",
			workspace_identity: "project-beta",
		});
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage([alpha, beta]));

		await loadProjectsData();
		document
			.querySelector<HTMLInputElement>('input[aria-label="Select alpha for recipient sharing"]')
			?.click();
		document
			.querySelector<HTMLInputElement>('input[aria-label="Select beta for recipient sharing"]')
			?.click();
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage([alpha]));

		await loadProjectsData();

		expect(document.getElementById("projectsSelectionStatus")?.textContent).toBe(
			"1 project selected",
		);
		expect(
			document.querySelector<HTMLInputElement>(
				'input[aria-label="Select alpha for recipient sharing"]',
			)?.checked,
		).toBe(true);
	});

	it("keeps inventory usable and disables recipient actions when intent loading fails", async () => {
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage([project()]));
		vi.mocked(api.loadRecipientPolicyIntent).mockRejectedValueOnce(new Error("intent unavailable"));

		initProjectsTab(() => {});
		await loadProjectsData();

		expect(document.body.textContent).toContain("Unavailable");
		expect(document.querySelector<HTMLButtonElement>(".project-recipient-action")?.disabled).toBe(
			true,
		);
		expect(
			document.getElementById("projectsShareSelected")?.getAttribute("disabled"),
		).not.toBeNull();
		expect(recipientPolicyManagement.mountRecipientPolicyManagement).toHaveBeenCalledWith(
			document.getElementById("recipientPolicyManagementMount"),
			[
				{
					canonicalProjectIdentity: project().workspace_identity,
					displayName: "api",
					existingMemoryCount: 1,
					heading: expect.any(Object),
				},
			],
			expect.objectContaining({ projectRecipients: [] }),
			expect.objectContaining({ loadError: true }),
		);
	});

	it("mounts complete inventory and clears selection after a successful management commit", async () => {
		const refresh = vi.fn();
		const selected = project({
			display_project: "selected",
			workspace_identity: "project-selected",
		});
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage([selected]));

		initProjectsTab(refresh);
		await loadProjectsData();
		document.querySelector<HTMLInputElement>(".project-selection-checkbox")?.click();
		const calls = vi.mocked(recipientPolicyManagement.mountRecipientPolicyManagement).mock.calls;
		const options = calls[calls.length - 1]?.[3];
		expect(calls[calls.length - 1]?.[1]).toEqual([
			{
				canonicalProjectIdentity: "project-selected",
				displayName: "selected",
				existingMemoryCount: 1,
				heading: expect.any(Object),
			},
		]);
		await options?.onCommitted?.({
			version: 1,
			status: "applied",
			reviewedPolicyDigest: "digest",
			errorCode: null,
			outcomes: [],
			writeCount: 1,
			idempotent: false,
		});

		expect(refresh).toHaveBeenCalled();
		expect(document.getElementById("projectsSelectionStatus")?.textContent).toBe("");
		expect(document.getElementById("projectsShareSelected")?.hidden).toBe(true);
	});

	it("aggregates clustered recipients and shares all exact canonical identities", async () => {
		const first = project({ cwd: "/workspace/a", workspace_identity: "project-zeta" });
		const second = project({ cwd: "/workspace/b", workspace_identity: "project-alpha" });
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage([first, second]));
		vi.mocked(api.loadRecipientPolicyIntent).mockResolvedValue(
			recipientIntent({
				projectRecipients: [
					{
						version: 1,
						canonicalProjectIdentity: "project-zeta",
						recipientKind: "team",
						teamId: "team-example",
						intentSource: "user",
						policyRevision: "one",
						status: "active",
					},
					{
						version: 1,
						canonicalProjectIdentity: "project-alpha",
						recipientKind: "identity",
						identityId: "identity-adam",
						intentSource: "user",
						policyRevision: "two",
						status: "active",
					},
				],
			}),
		);

		await loadProjectsData();

		const cluster = document.querySelector<HTMLElement>(".project-inventory-cluster");
		if (!cluster) throw new Error("project cluster missing");
		expect(
			[
				...cluster.querySelectorAll(
					":scope > .project-inventory-row-header .project-recipient-chip",
				),
			].map((chip) => chip.textContent),
		).toEqual(["Identity: Adam", "Team: ExampleCo"]);
		expect(
			[
				...cluster.querySelectorAll(
					":scope > .project-inventory-row-header .project-recipient-coverage",
				),
			].map((coverage) => coverage.textContent),
		).toEqual(["1 of 2 entries", "1 of 2 entries"]);
		const model = getProjectsInventoryController().getViewModel().rows[0];
		if (model?.kind !== "cluster") throw new Error("project cluster model missing");
		expect(
			model.recipients.map(({ key, coveredProjectCount, knownProjectCount }) => ({
				key,
				coveredProjectCount,
				knownProjectCount,
			})),
		).toEqual([
			{ key: "identity:identity-adam", coveredProjectCount: 1, knownProjectCount: 2 },
			{ key: "team:team-example", coveredProjectCount: 1, knownProjectCount: 2 },
		]);
		expect(
			model.projects
				.find((entry) => entry.project.workspace_identity === "project-zeta")
				?.recipients.map((recipient) => recipient.kind),
		).toEqual(["Team"]);
		expect(
			model.projects
				.find((entry) => entry.project.workspace_identity === "project-alpha")
				?.recipients.map((recipient) => recipient.kind),
		).toEqual(["Identity"]);
		expect(cluster.querySelector(".project-recipient-status")).toBeNull();
		const action = cluster.querySelector<HTMLButtonElement>(
			":scope > .project-inventory-row-header .project-recipient-action",
		);
		expect(action?.textContent).toBe("Manage sharing");
		expect(action?.getAttribute("aria-label")).toBe("Manage sharing for api");
		const clusterSelection = cluster.querySelector<HTMLInputElement>(
			':scope > .project-inventory-row-header input[aria-label="Select all Project entries for api"]',
		);
		clusterSelection?.click();
		expect(document.getElementById("projectsSelectionStatus")?.textContent).toBe(
			"2 projects selected",
		);
		action?.click();
		expect(recipientPolicyManagement.openRecipientPolicyManagement).toHaveBeenCalledWith({
			mode: "project-add",
			projectIds: ["project-alpha", "project-zeta"],
		});
	});
}

describe("Projects cluster suggestions", () => {
	it("does not classify a missing suggestion as a mixed cluster suggestion", async () => {
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage([
				project({ suggested_scope_id: "exampleco-work" }),
				project({
					suggested_scope_id: null,
					workspace_identity: "https://git.example.invalid/exampleco/api.git:worktree",
				}),
			]),
		);

		await loadProjectsData();

		expect(document.body.textContent).not.toContain("mixed suggestions or current Spaces");
	});
});

describe("Projects inventory controller", () => {
	it("exposes a serializable inventory view model for component renderers", async () => {
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage([project()]));

		initProjectsTab(() => {});
		await loadProjectsData();
		const controller = getProjectsInventoryController();
		const viewModel = controller.getViewModel();

		expect(viewModel.rows).toHaveLength(1);
		expect(viewModel.rows[0]).toMatchObject({
			kind: "project",
			key: `local:${project().workspace_identity}`,
			detailKey: `local:${project().workspace_identity}`,
			shareEligible: true,
			shareReady: true,
		});
		expect(viewModel.pagination).toEqual({ hasMore: false, limit: 250, offset: 0, total: 1 });
		expect(viewModel.selection).toMatchObject({ count: 0, projectIds: [] });
		expect(() => JSON.stringify(viewModel)).not.toThrow();
		expect(controller.callbacks.toggleSelection).toEqual(expect.any(Function));
		controller.callbacks.shareProject(project().workspace_identity);
		expect(projectSharing.openProjectShareFlow).toHaveBeenCalledWith([
			project().workspace_identity,
		]);
	});
});

describe("Projects inventory controller collision keys", () => {
	it("keys colliding local and peer rows independently", async () => {
		const workspaceIdentity = "peer-received:controller-collision";
		vi.mocked(api.loadRecipientPolicyIntent).mockResolvedValue(
			recipientIntent({
				projectRecipients: [
					{
						version: 1,
						canonicalProjectIdentity: workspaceIdentity,
						intentSource: "user",
						policyRevision: "revision-1",
						recipientKind: "team",
						teamId: "team-example",
						status: "active",
					},
				],
			}),
		);
		vi.mocked(api.saveSharingDomainProjectMapping).mockRejectedValueOnce(
			new api.SharingDomainGuardrailConfirmationError({
				required_guardrail_tokens: ["confirm-scope"],
				guardrail_warnings: [
					{
						code: "scope_change",
						message: "Confirm this Space.",
						requires_confirmation: true,
						severity: "warning",
					},
				],
			}),
		);
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage([
				project({ workspace_identity: workspaceIdentity }),
				project({
					read_only: true,
					read_only_reason: "peer_received",
					workspace_identity: workspaceIdentity,
				}),
			]),
		);
		initProjectsTab(() => {});
		await loadProjectsData();
		const controller = getProjectsInventoryController();
		const row = controller.getViewModel().rows[0];
		if (row?.kind !== "cluster") throw new Error("colliding project cluster missing");
		expect(new Set(row.projects.map((entry) => entry.key)).size).toBe(2);
		const peerRow = row.projects.find((entry) => entry.project.read_only === true);
		if (!peerRow) throw new Error("peer project row missing");

		controller.callbacks.setProjectDetailsOpen(peerRow.key, true);

		const refreshedRow = controller.getViewModel().rows[0];
		if (refreshedRow?.kind !== "cluster") {
			throw new Error("refreshed colliding project cluster missing");
		}
		expect(refreshedRow.projects.find((entry) => entry.key === peerRow.key)?.detailsOpen).toBe(
			true,
		);
		expect(
			refreshedRow.projects.find((entry) => entry.project.read_only !== true)?.detailsOpen,
		).toBe(false);

		await controller.callbacks.saveProjectScope(workspaceIdentity, "exampleco-work");
		const confirmationRow = controller.getViewModel().rows[0];
		if (confirmationRow?.kind !== "cluster") {
			throw new Error("confirmation project cluster missing");
		}
		expect(
			confirmationRow.projects.find((entry) => entry.project.read_only !== true)
				?.pendingConfirmation,
		).not.toBeNull();
		expect(
			confirmationRow.projects.find((entry) => entry.project.read_only === true)
				?.pendingConfirmation,
		).toBeNull();
		controller.callbacks.setProjectScopeDraft(workspaceIdentity, "exampleco-work");
		const draftRow = controller.getViewModel().rows[0];
		if (draftRow?.kind !== "cluster") throw new Error("draft project cluster missing");
		const localProject = draftRow.projects.find((entry) => entry.project.read_only !== true);
		const peerProject = draftRow.projects.find((entry) => entry.project.read_only === true);
		expect(localProject?.draftScopeId).toBe("exampleco-work");
		expect(localProject?.recipients).toHaveLength(1);
		expect(peerProject?.draftScopeId).toBeNull();
		expect(peerProject?.recipients).toEqual(localProject?.recipients);
		expect(peerProject?.recipients).toMatchObject([
			{ coveredProjectCount: 1, knownProjectCount: 1 },
		]);
		expect(draftRow.recipients).toMatchObject([{ coveredProjectCount: 1, knownProjectCount: 1 }]);
	});
});

describe("Projects distinct canonical sharing coverage", () => {
	it("retains archived Team names and distinguishes multiple unknown recipients safely", async () => {
		// Arrange
		const graph = recipientIntent({
			identities: [],
			teams: [{ version: 1, teamId: "team-studio", displayName: "Studio", status: "archived" }],
		});
		const refs = [
			{ recipientKind: "team", teamId: "team-studio" },
			{ recipientKind: "team", teamId: "missing-team-a" },
			{ recipientKind: "team", teamId: "missing-team-b" },
			{ recipientKind: "identity", identityId: "missing-identity-a" },
			{ recipientKind: "identity", identityId: "missing-identity-b" },
		] as const;
		graph.projectRecipients = refs.map((recipient) => ({
			...recipient,
			version: 1,
			canonicalProjectIdentity: "project-studio",
			intentSource: "user",
			policyRevision: "one",
			status: "active",
		}));
		vi.mocked(api.loadRecipientPolicyIntent).mockResolvedValue(graph);
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage([project({ workspace_identity: "project-studio" })]),
		);
		// Act
		await loadProjectsData();
		// Assert
		const row = getProjectsInventoryController().getViewModel().rows[0];
		expect(row?.recipients.map((recipient) => recipient.displayName)).toEqual([
			"Unavailable Identity 1 of 2",
			"Unavailable Identity 2 of 2",
			"Studio (archived)",
			"Unavailable Team 1 of 2",
			"Unavailable Team 2 of 2",
		]);
		expect(
			row?.recipients.every(
				(recipient) => recipient.coveredProjectCount === 1 && recipient.knownProjectCount === 1,
			),
		).toBe(true);
		expect(document.body.textContent).not.toContain("missing-team-");
		expect(document.body.textContent).not.toContain("missing-identity-");
	});

	it.each([0, 1, 2])(
		"counts %i covered entries without counting duplicate rows or edges",
		async (count) => {
			// Arrange: the local and received rows refer to the same canonical Project.
			const ids = ["project-studio-one", "project-studio-two"];
			vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
				inventoryPage([
					project({ workspace_identity: ids[0] }),
					project({
						workspace_identity: ids[0],
						read_only: true,
						read_only_reason: "peer_received",
					}),
					project({ workspace_identity: ids[1] }),
				]),
			);
			const edges: RecipientPolicyIntentGraphV1["projectRecipients"] = ids
				.slice(0, count)
				.map((id) => ({
					version: 1,
					canonicalProjectIdentity: id,
					recipientKind: "team",
					teamId: "team-example",
					intentSource: "user",
					policyRevision: "one",
					status: "active",
				}));
			if (edges[0]) edges.push({ ...edges[0] });
			edges.push({
				version: 1,
				canonicalProjectIdentity: ids[1],
				recipientKind: "identity",
				identityId: "identity-adam",
				intentSource: "user",
				policyRevision: "revoked",
				status: "revoked",
			});
			vi.mocked(api.loadRecipientPolicyIntent).mockResolvedValue(
				recipientIntent({ projectRecipients: edges }),
			);
			// Act
			await loadProjectsData();
			// Assert: repeated inventory rows and edges do not inflate either count.
			const row = getProjectsInventoryController().getViewModel().rows[0];
			if (row?.kind !== "cluster") throw new Error("project cluster missing");
			expect(row.projects).toHaveLength(3);
			expect(row.projectIds).toEqual(ids);
			if (!count) {
				expect(row.recipients).toEqual([]);
				expect(document.querySelector(".project-recipient-status")?.textContent).toBe("None");
				return;
			}
			expect(row.recipients).toMatchObject([
				{ key: "team:team-example", coveredProjectCount: count, knownProjectCount: 2 },
			]);
			expect(row.recipients).toHaveLength(1);
			expect(document.querySelector(".project-recipient-coverage")?.textContent).toBe(
				`${count} of 2 entries`,
			);
			expect(document.querySelector(".project-recipient-status")).toBeNull();
			expect(recipientPolicyManagement.openRecipientPolicyManagement).not.toHaveBeenCalled();
		},
	);
});

describe("Projects group coverage with an empty entry", () => {
	it("counts an empty entry the server keeps in its group", async () => {
		// The server keeps an empty, unshared entry listed while its group has listed entries.
		const ids = ["/workspace/api-one", "/workspace/api-two", "/workspace/api-empty"];
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage([
				project({ workspace_identity: ids[0] }),
				project({ workspace_identity: ids[1] }),
				project({ memory_count: 0, statuses: ["empty", "local_only"], workspace_identity: ids[2] }),
			]),
		);
		vi.mocked(api.loadRecipientPolicyIntent).mockResolvedValue(
			recipientIntent({
				projectRecipients: ids.slice(0, 2).map((id) => ({
					version: 1,
					canonicalProjectIdentity: id,
					recipientKind: "team",
					teamId: "team-example",
					intentSource: "user",
					policyRevision: "one",
					status: "active",
				})),
			}),
		);

		await loadProjectsData();

		const row = getProjectsInventoryController().getViewModel().rows[0];
		if (row?.kind !== "cluster") throw new Error("project cluster missing");
		expect(row.projectIds).toEqual([...ids].sort());
		expect(document.querySelector(".project-recipient-coverage")?.textContent).toBe(
			"2 of 3 entries",
		);
	});
});

describe("Projects inventory controller subscriptions", () => {
	it("notifies component subscribers and stops after unsubscribe", async () => {
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage([project()]));
		initProjectsTab(() => {});
		await loadProjectsData();
		const controller = getProjectsInventoryController();
		const notifications: ProjectsInventoryViewModel[] = [];
		const listener = vi.fn((viewModel: ProjectsInventoryViewModel) => {
			notifications.push(viewModel);
		});
		const unsubscribe = controller.subscribe(listener);
		const toggle = rowToggle(document.querySelector(".project-inventory-row"));
		if (!toggle) throw new Error("project details toggle missing");
		toggle.click();
		expect(listener).toHaveBeenLastCalledWith(
			expect.objectContaining({ rows: [expect.objectContaining({ detailsOpen: true })] }),
		);
		listener.mockClear();

		controller.callbacks.toggleSelection([project().workspace_identity]);
		const projectRow = controller.getViewModel().rows[0];
		if (projectRow?.kind !== "project") throw new Error("project row missing");
		controller.callbacks.setProjectDetailsOpen(projectRow.key, true);
		controller.callbacks.setProjectScopeDraft(project().workspace_identity, "exampleco-work");

		expect(listener).toHaveBeenCalledTimes(3);
		expect(listener).toHaveBeenLastCalledWith(
			expect.objectContaining({
				selection: expect.objectContaining({ count: 1 }),
			}),
		);
		const row = notifications.at(-1)?.rows[0];
		expect(row).toMatchObject({
			detailsOpen: true,
			draftScopeId: "exampleco-work",
		});

		unsubscribe();
		controller.callbacks.toggleSelection([project().workspace_identity]);
		controller.callbacks.setProjectDetailsOpen(projectRow.key, false);
		await controller.callbacks.saveProjectScope(project().workspace_identity, "local-default");
		expect(listener).toHaveBeenCalledTimes(3);
	});
});

describe("Projects inventory controller collision subscriptions", () => {
	it("keeps colliding local and peer row state source-qualified", async () => {
		const identity = project().workspace_identity;
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage([
				project(),
				// Received in its own Space, so it has its own row beside the local entry.
				project({
					cwd: null,
					git_branch: null,
					git_remote: null,
					identity_source: "workspace_id",
					read_only: true,
					read_only_reason: "peer_received",
					resolved_scope_id: "peer-shared",
					statuses: ["received"],
					workspace_identity: identity,
				}),
			]),
		);
		vi.mocked(api.saveSharingDomainProjectMapping).mockRejectedValueOnce(
			new api.SharingDomainGuardrailConfirmationError({
				required_guardrail_tokens: ["confirm-scope"],
				guardrail_warnings: [
					{
						code: "scope_reassignment_old_copies",
						message: "Confirm this Space.",
						requires_confirmation: true,
						severity: "warning",
					},
				],
			}),
		);
		vi.mocked(api.forgetProjectInventoryMemories).mockRejectedValueOnce(
			new api.ProjectForgetConfirmationError({
				confirmation_token: "forget-local",
				local_owned_memory_count: 1,
				peer_owned_memory_count: 1,
				workspace_identity: identity,
			}),
		);
		initProjectsTab(() => {});
		await loadProjectsData();
		const controller = getProjectsInventoryController();
		const projectRows = () =>
			controller
				.getViewModel()
				.rows.flatMap((row) => (row.kind === "project" ? [row] : row.projects));
		const peer = projectRows().find((row) => row.project.read_only === true);
		if (!peer) throw new Error("peer project row missing");
		const listener = vi.fn((_viewModel: ProjectsInventoryViewModel) => {});
		const unsubscribe = controller.subscribe(listener);

		// Subscribe before each transition to verify emitted, source-qualified state.
		controller.callbacks.setProjectDetailsOpen(peer.detailKey, true);
		const emittedRows = () =>
			listener.mock.lastCall?.[0].rows.flatMap((row) =>
				row.kind === "project" ? [row] : row.projects,
			) ?? [];
		expect(emittedRows().find((row) => row.project.read_only === true)?.detailsOpen).toBe(true);
		expect(emittedRows().find((row) => row.project.read_only !== true)?.detailsOpen).toBe(false);
		await controller.callbacks.saveProjectScope(identity, "exampleco-work");
		expect(
			emittedRows().find((row) => row.project.read_only !== true)?.pendingConfirmation,
		).toMatchObject({
			requiredGuardrailTokens: ["confirm-scope"],
			scopeId: "exampleco-work",
		});
		expect(
			emittedRows().find((row) => row.project.read_only === true)?.pendingConfirmation,
		).toBeNull();
		await controller.callbacks.forgetProject(identity);
		expect(
			emittedRows().find((row) => row.project.read_only !== true)?.pendingForgetConfirmation,
		).toMatchObject({
			confirmationToken: "forget-local",
			localOwnedMemoryCount: 1,
			peerOwnedMemoryCount: 1,
		});
		expect(
			emittedRows().find((row) => row.project.read_only === true)?.pendingForgetConfirmation,
		).toBeNull();

		const rows = projectRows();
		const local = rows.find((row) => row.project.read_only !== true);
		const refreshedPeer = rows.find((row) => row.project.read_only === true);
		expect(local).toMatchObject({
			detailsOpen: true,
			pendingConfirmation: expect.any(Object),
			pendingForgetConfirmation: expect.any(Object),
		});
		expect(refreshedPeer).toMatchObject({
			detailsOpen: true,
			pendingConfirmation: null,
			pendingForgetConfirmation: null,
		});
		const emissionCount = listener.mock.calls.length;
		unsubscribe();
		controller.callbacks.cancelProjectScopeConfirmation(identity);
		controller.callbacks.cancelProjectForgetConfirmation(identity);
		expect(listener).toHaveBeenCalledTimes(emissionCount);
	});
});

describe("Projects inventory controller async state", () => {
	it.each([
		[
			"device_identity_missing",
			"This device's sync identity isn't set up yet. Nothing changed. Open Devices once to finish setting it up, then try again.",
		],
		[
			"device_identity_ambiguous",
			"This database has more than one device identity, so codemem can't tell which device the change is for. Nothing changed. Report this as a codemem issue.",
		],
	])("explains a Space change refused with %s", async (code, message) => {
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage([project()]));
		vi.mocked(api.saveSharingDomainProjectMapping).mockRejectedValueOnce(new Error(code));
		initProjectsTab(() => {});
		await loadProjectsData();

		await getProjectsInventoryController().callbacks.saveProjectScope(
			project().workspace_identity,
			"exampleco-work",
		);

		expect(showGlobalNotice).toHaveBeenCalledWith(message, "warning");
	});

	it("notifies subscribers when an async save requires confirmation", async () => {
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage([project()]));
		vi.mocked(api.saveSharingDomainProjectMapping).mockRejectedValueOnce(
			new api.SharingDomainGuardrailConfirmationError({
				required_guardrail_tokens: ["confirm-scope"],
				guardrail_warnings: [
					{
						code: "scope_reassignment_old_copies",
						message: "Confirm this Space.",
						requires_confirmation: true,
						severity: "warning",
					},
				],
			}),
		);
		initProjectsTab(() => {});
		await loadProjectsData();
		const controller = getProjectsInventoryController();
		const notifications: ProjectsInventoryViewModel[] = [];
		const listener = vi.fn((viewModel: ProjectsInventoryViewModel) => {
			notifications.push(viewModel);
		});
		const unsubscribe = controller.subscribe(listener);

		await controller.callbacks.saveProjectScope(project().workspace_identity, "exampleco-work");

		expect(listener).toHaveBeenCalled();
		expect(notifications.at(-1)?.rows[0]).toMatchObject({
			pendingConfirmation: {
				requiredGuardrailTokens: ["confirm-scope"],
				scopeId: "exampleco-work",
			},
		});
		unsubscribe();
		controller.callbacks.cancelProjectScopeConfirmation(project().workspace_identity);
	});
});

describe("Projects inventory controller page snapshots", () => {
	it("does not render a previous page after the requested offset changes", async () => {
		let resolvePreviousPage: (value: ProjectScopeInventoryResult) => void = () => {};
		const previousPage = new Promise<ProjectScopeInventoryResult>((resolve) => {
			resolvePreviousPage = resolve;
		});
		let callCount = 0;
		vi.mocked(api.loadProjectScopeInventory).mockImplementation(async () => {
			callCount += 1;
			if (callCount === 1) return previousPage;
			return inventoryPage();
		});
		initProjectsTab(() => {});
		const status = document.getElementById("projectsStatusFilter") as HTMLSelectElement;
		status.dispatchEvent(new Event("change"));
		const previousLoad = loadProjectsData();
		document.getElementById("projectsNextPage")?.click();
		resolvePreviousPage(
			inventoryPage([project({ display_project: "previous page" })], {
				has_more: true,
				total: 251,
			}),
		);

		expect(await previousLoad).toBe(false);
		expect(document.body.textContent).not.toContain("previous page");
	});
});

describe("Projects inventory controller coordinator refresh", () => {
	it("does not overwrite newer row state or notify subscribers after stale coordinator names load", async () => {
		let resolveCoordinatorStatus: (value: {
			has_admin_secret: boolean;
			readiness: "ready";
		}) => void = () => {};
		vi.mocked(api.loadCoordinatorAdminStatus).mockImplementationOnce(
			async () =>
				new Promise<{ has_admin_secret: boolean; readiness: "ready" }>((resolve) => {
					resolveCoordinatorStatus = resolve;
				}),
		);
		vi.mocked(api.loadProjectScopeInventory)
			.mockResolvedValueOnce(
				inventoryPage([project({ display_project: "previous page" })], {
					has_more: true,
					total: 251,
				}),
			)
			.mockResolvedValue(inventoryPage([project({ display_project: "newer page" })]));
		initProjectsTab(() => {});
		const status = document.getElementById("projectsStatusFilter") as HTMLSelectElement;
		status.dispatchEvent(new Event("change"));
		await loadProjectsData();
		const controller = getProjectsInventoryController();
		const listener = vi.fn((_viewModel: ProjectsInventoryViewModel) => {});
		const unsubscribe = controller.subscribe(listener);

		document.getElementById("projectsNextPage")?.click();
		await loadProjectsData();
		await flushAsyncWork();
		expect(document.body.textContent).toContain("newer page");
		expect(document.body.textContent).not.toContain("previous page");
		const emissionCount = listener.mock.calls.length;
		const groupLoadCount = vi.mocked(api.loadCoordinatorAdminGroupsFiltered).mock.calls.length;

		// Complete the delayed status AND subsequent group lookup before asserting.
		resolveCoordinatorStatus({ has_admin_secret: true, readiness: "ready" });
		await vi.waitFor(() =>
			expect(api.loadCoordinatorAdminGroupsFiltered).toHaveBeenCalledTimes(groupLoadCount + 1),
		);
		await flushAsyncWork();

		expect(document.body.textContent).toContain("newer page");
		expect(document.body.textContent).not.toContain("previous page");
		expect(listener).toHaveBeenCalledTimes(emissionCount);
		unsubscribe();
	});
});

describe("Projects inventory controller filter snapshots", () => {
	it("does not render a completed load after the user changes filters", async () => {
		let resolveOldFiltered: (value: ProjectScopeInventoryResult) => void = () => {};
		const oldFiltered = new Promise<ProjectScopeInventoryResult>((resolve) => {
			resolveOldFiltered = resolve;
		});
		let unfilteredCallCount = 0;
		vi.mocked(api.loadProjectScopeInventory).mockImplementation(async (input) => {
			if (input.q === "new") {
				return inventoryPage([
					project({ display_project: "new result", workspace_identity: "new-result" }),
				]);
			}
			unfilteredCallCount += 1;
			if (unfilteredCallCount === 1) return oldFiltered;
			return inventoryPage();
		});

		initProjectsTab(() => {
			void loadProjectsData();
		});
		const olderLoad = loadProjectsData();
		const search = document.getElementById("projectsSearch") as HTMLInputElement;
		search.value = "new";
		search.dispatchEvent(new Event("input"));
		await vi.waitFor(() => expect(document.body.textContent).toContain("new result"));

		resolveOldFiltered(
			inventoryPage([project({ display_project: "old result", workspace_identity: "old-result" })]),
		);
		await olderLoad;

		expect(document.body.textContent).toContain("new result");
		expect(document.body.textContent).not.toContain("old result");
	});
});

function setupRequestReuseTest(): void {
	initProjectsTab(() => {});
	// Reset navigation left by other controller tests without starting a request.
	document.getElementById("projectsSearch")?.dispatchEvent(new Event("input"));
}

describe("Projects inventory request reuse", () => {
	beforeEach(setupRequestReuseTest);

	it("uses one default page for visible rows and sharing choices per refresh", async () => {
		// Arrange.
		const first = project();
		const next = project({ display_project: "updated", memory_count: 7 });
		vi.mocked(api.loadProjectScopeInventory)
			.mockResolvedValueOnce(inventoryPage([first]))
			.mockResolvedValueOnce(inventoryPage([next]));

		// Act.
		await loadProjectsData();
		const firstRefreshRequests = vi.mocked(api.loadProjectScopeInventory).mock.calls.length;
		await loadProjectsData();

		// Assert: successful responses are reused only inside their own refresh.
		expect(firstRefreshRequests).toBe(1);
		expect(api.loadProjectScopeInventory).toHaveBeenCalledTimes(2);
		expect(getProjectsInventoryController().getViewModel().pagination.total).toBe(1);
		expect(document.body.textContent).toContain("updated");
		expect(projectSharing.renderProjectShareFlow).toHaveBeenLastCalledWith(
			document.getElementById("projectShareFlowMount"),
			[next],
			{ inventoryError: false },
		);
	});

	it("fetches each unfiltered page once when sharing choices span multiple pages", async () => {
		// Arrange.
		const later = project({ display_project: "later", workspace_identity: "git:later" });
		vi.mocked(api.loadProjectScopeInventory).mockImplementation(async (input = {}) =>
			(input.offset ?? 0) === 0
				? inventoryPage([project()], { has_more: true, total: 251 })
				: inventoryPage([later], { offset: 250, total: 251 }),
		);

		// Act.
		await loadProjectsData();

		// Assert.
		expect(api.loadProjectScopeInventory).toHaveBeenCalledTimes(2);
		expect(
			vi.mocked(api.loadProjectScopeInventory).mock.calls.map(([input]) => input?.offset),
		).toEqual([0, 250]);
		expect(getProjectsInventoryController().getViewModel().pagination).toEqual({
			hasMore: true,
			limit: 250,
			offset: 0,
			total: 251,
		});
		expect(projectSharing.renderProjectShareFlow).toHaveBeenLastCalledWith(
			document.getElementById("projectShareFlowMount"),
			[project(), later],
			{ inventoryError: false },
		);
	});

	it("keeps overlapping unfiltered refreshes separate and ignores the older shared page", async () => {
		// Arrange.
		let resolveOlder!: (page: ProjectScopeInventoryResult) => void;
		const newer = project({ display_project: "newer", workspace_identity: "git:newer" });
		vi.mocked(api.loadProjectScopeInventory)
			.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						resolveOlder = resolve;
					}),
			)
			.mockResolvedValue(inventoryPage([newer]));

		// Act.
		const olderLoad = loadProjectsData();
		const newerResult = await loadProjectsData();
		resolveOlder(inventoryPage([project({ display_project: "older" })]));
		await olderLoad;

		// Assert: a shared promise belongs to one refresh generation only.
		expect(newerResult).toBe(true);
		expect(api.loadProjectScopeInventory).toHaveBeenCalledTimes(2);
		expect(document.body.textContent).toContain("newer");
		expect(document.body.textContent).not.toContain("older");
		expect(projectSharing.renderProjectShareFlow).toHaveBeenLastCalledWith(
			document.getElementById("projectShareFlowMount"),
			[newer],
			{ inventoryError: false },
		);
	});

	it("reuses a later visible page when the sharing scan reaches its offset", async () => {
		// Arrange.
		const later = project({ display_project: "later", workspace_identity: "git:later" });
		vi.mocked(api.loadProjectScopeInventory).mockImplementation(async (input = {}) =>
			(input.offset ?? 0) === 0
				? inventoryPage([project()], { has_more: true, total: 251 })
				: inventoryPage([later], { offset: 250, total: 251 }),
		);
		await loadProjectsData();
		document.getElementById("projectsNextPage")?.click();
		vi.mocked(api.loadProjectScopeInventory).mockClear();

		// Act.
		await loadProjectsData();

		// Assert.
		expect(api.loadProjectScopeInventory).toHaveBeenCalledTimes(2);
		expect(
			vi.mocked(api.loadProjectScopeInventory).mock.calls.map(([input]) => input?.offset),
		).toEqual([250, 0]);
		expect(getProjectsInventoryController().getViewModel().pagination).toEqual({
			hasMore: false,
			limit: 250,
			offset: 250,
			total: 251,
		});
		expect(projectSharing.renderProjectShareFlow).toHaveBeenLastCalledWith(
			document.getElementById("projectShareFlowMount"),
			[project(), later],
			{ inventoryError: false },
		);
	});
});

describe("Projects inventory request reuse boundaries", () => {
	beforeEach(setupRequestReuseTest);

	it.each(["query", "status"])(
		"does not share a %s-filtered visible page with the unfiltered scan",
		async (filter) => {
			// Arrange.
			const filtered = project({ display_project: "filtered", workspace_identity: "git:filtered" });
			const search = document.getElementById("projectsSearch") as HTMLInputElement;
			const status = document.getElementById("projectsStatusFilter") as HTMLSelectElement;
			if (filter === "query") search.value = "filtered";
			else status.value = "needs_attention";
			vi.mocked(api.loadProjectScopeInventory).mockImplementation(async (input = {}) =>
				inventoryPage(input.q || input.status ? [filtered] : [project()], { total: 1 }),
			);

			// Act.
			await loadProjectsData();

			// Assert.
			expect(api.loadProjectScopeInventory).toHaveBeenCalledTimes(2);
			expect(document.body.textContent).toContain("filtered");
			expect(projectSharing.renderProjectShareFlow).toHaveBeenLastCalledWith(
				document.getElementById("projectShareFlowMount"),
				[project()],
				{ inventoryError: false },
			);
		},
	);

	it("retries a failed shared page on the next refresh", async () => {
		// Arrange.
		vi.mocked(api.loadProjectScopeInventory)
			.mockRejectedValueOnce(new Error("inventory unavailable"))
			.mockResolvedValue(inventoryPage([project()]));

		// Act.
		const failed = await loadProjectsData();
		const retried = await loadProjectsData();

		// Assert.
		expect(failed).toBe(false);
		expect(retried).toBe(true);
		expect(api.loadProjectScopeInventory).toHaveBeenCalledTimes(2);
		expect(projectSharing.renderProjectShareFlow).toHaveBeenLastCalledWith(
			document.getElementById("projectShareFlowMount"),
			[project()],
			{ inventoryError: false },
		);
	});

	it("does not reuse an aborted page in a new refresh", async () => {
		// Arrange.
		const controller = new AbortController();
		vi.mocked(api.loadProjectScopeInventory)
			.mockImplementationOnce(
				(input = {}) =>
					new Promise((_, reject) => {
						input.signal?.addEventListener("abort", () => reject(input.signal?.reason), {
							once: true,
						});
					}),
			)
			.mockResolvedValue(inventoryPage([project()]));

		// Act.
		const canceled = loadProjectsData({ signal: controller.signal });
		controller.abort(new DOMException("Refresh canceled", "AbortError"));
		const canceledResult = await canceled;
		const refreshed = await loadProjectsData();

		// Assert.
		expect(canceledResult).toBe(false);
		expect(refreshed).toBe(true);
		expect(api.loadProjectScopeInventory).toHaveBeenCalledTimes(2);
		expect(vi.mocked(api.loadProjectScopeInventory).mock.calls[1]?.[0]?.signal).toBeUndefined();
	});
});

describe("Projects refresh cancellation", () => {
	it("does not mark retained Team setup status unavailable after cancellation", async () => {
		const summary = {
			version: 1 as const,
			candidates: [
				{
					candidateRef: "opaque-candidate-ref",
					displayName: "Example Team",
					status: "in_progress" as const,
					deviceCount: 2,
					projectCount: 1,
					unresolvedDeviceCount: 1,
					unresolvedProjectCount: 0,
				},
			],
		};
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage());
		vi.mocked(api.loadLegacyTeamSetupSummary).mockResolvedValueOnce(summary);

		await loadProjectsData();
		await flushAsyncWork();
		const entry = document.querySelector<HTMLElement>(".project-team-setup-entry");
		expect(entry?.textContent).toContain("Example Team");

		vi.mocked(api.loadLegacyTeamSetupSummary).mockImplementationOnce(
			(options: { signal?: AbortSignal } = {}) =>
				new Promise((_, reject) => {
					options.signal?.addEventListener("abort", () => reject(options.signal?.reason), {
						once: true,
					});
				}),
		);
		const controller = new AbortController();
		const operation = loadProjectsData({
			awaitTeamSetupSummary: true,
			signal: controller.signal,
		});
		await vi.waitFor(() => expect(api.loadLegacyTeamSetupSummary).toHaveBeenCalledTimes(2));
		let settled = false;
		void operation.then(() => {
			settled = true;
		});
		await Promise.resolve();
		expect(settled).toBe(false);
		controller.abort(new DOMException("Refresh canceled", "AbortError"));
		await expect(operation).resolves.toBe(false);

		expect(document.querySelector(".project-team-setup-entry")).toBe(entry);
		expect(entry?.querySelector('[role="status"]')).toBeNull();
	});

	it("does not reuse an unowned Team summary for an aggregate refresh", async () => {
		let resolveUnowned!: (value: LegacyTeamSetupSummaryResponseV1) => void;
		vi.mocked(api.loadLegacyTeamSetupSummary)
			.mockImplementationOnce(() => new Promise((resolve) => (resolveUnowned = resolve)))
			.mockImplementationOnce(
				(options: { signal?: AbortSignal } = {}) =>
					new Promise((_, reject) => {
						options.signal?.addEventListener("abort", () => reject(options.signal?.reason), {
							once: true,
						});
					}),
			);
		await loadProjectsData();

		const controller = new AbortController();
		const operation = loadProjectsData({
			awaitTeamSetupSummary: true,
			signal: controller.signal,
		});
		await vi.waitFor(() => expect(api.loadLegacyTeamSetupSummary).toHaveBeenCalledTimes(2));
		controller.abort(new DOMException("Refresh canceled", "AbortError"));

		await expect(operation).resolves.toBe(false);
		resolveUnowned({ version: 1, candidates: [] });
	});

	it("keeps deadline ownership after a required Projects read fails", async () => {
		let resolveTeamSetup!: (value: LegacyTeamSetupSummaryResponseV1) => void;
		vi.mocked(api.loadLegacyTeamSetupSummary).mockImplementationOnce(
			() => new Promise((resolve) => (resolveTeamSetup = resolve)),
		);
		vi.mocked(api.loadProjectScopeInventory).mockRejectedValueOnce(
			new Error("Project inventory unavailable"),
		);

		const operation = loadProjectsData({ awaitTeamSetupSummary: true });
		let settled = false;
		void operation.then(() => {
			settled = true;
		});
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(document.getElementById("projectsInventoryMeta")?.textContent).toBe(
			"Project inventory failed to load.",
		);
		expect(settled).toBe(false);

		resolveTeamSetup({ version: 1, candidates: [] });
		await expect(operation).resolves.toBe(false);
	});
});

describe("Projects recipient changes need the admin secret", () => {
	it.each([
		[{ readiness: "ready", has_admin_secret: true }, true],
		[{ readiness: "partial", has_admin_secret: false }, false],
	])("lets the recipient dialog change access for status %j: %s", async (status, allowed) => {
		// Arrange
		vi.mocked(api.loadCoordinatorAdminStatus).mockResolvedValue(status);
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage([project()]));
		initProjectsTab(() => {});

		// Act
		await loadProjectsData();
		await vi.waitFor(() =>
			expect(
				vi.mocked(recipientPolicyManagement.mountRecipientPolicyManagement).mock.calls.at(-1)?.[3],
			).toMatchObject({ accessChangesAllowed: allowed }),
		);
	});

	it.each([
		[{ readiness: "ready", has_admin_secret: true }, true],
		[{ readiness: "partial", has_admin_secret: false }, false],
	])("offers shared Spaces only with access for status %j: %s", async (status, allowed) => {
		// Arrange
		vi.mocked(api.loadCoordinatorAdminStatus).mockResolvedValue(status);
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage([project()]));
		initProjectsTab(() => {});

		// Act
		await loadProjectsData();

		// Assert
		await vi.waitFor(() =>
			expect(getProjectsInventoryController().getViewModel().accessChangesAllowed).toBe(allowed),
		);
		const offered = getProjectsInventoryController()
			.getViewModel()
			.scopeGroups.flatMap((group) => group.scopes.map((scope) => scope.scope_id));
		expect(offered.some((scopeId) => scopeId !== "local-default")).toBe(allowed);
		expect(offered).toContain("local-default");
	});
});

function lastActivityTime(row: Element | null): HTMLTimeElement | null {
	return row?.querySelector<HTMLTimeElement>('[data-label="Last activity"] time') ?? null;
}

function worktreeEntry(latestSessionAt: string | null, suffix: string) {
	return project({
		cwd: `/workspace/${suffix}`,
		latest_session_at: latestSessionAt,
		workspace_identity: `https://git.example.invalid/exampleco/api.git:${suffix}`,
	});
}

describe("Projects row disclosures", () => {
	it("opens and closes details from the row's one focusable details button", async () => {
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage([project()]));
		await loadProjectsData();
		const row = document.querySelector(".project-inventory-row");
		const toggle = rowToggle(row);
		const details = rowPanel(row);

		expect(panelOpen(details)).toBe(false);
		expect(toggle?.hasAttribute("tabindex")).toBe(false);
		expect(toggle?.tabIndex).toBe(0);
		expect(row?.querySelectorAll("summary")).toHaveLength(0);
		expect(row?.querySelectorAll(".project-details-toggle")).toHaveLength(1);
		expect(toggle?.getAttribute("aria-label")).toBe("Show details for api");
		expect(toggle?.getAttribute("aria-expanded")).toBe("false");
		expect(toggle?.getAttribute("aria-controls")).toBe(details?.id);
		expect(details?.childElementCount).toBe(0);
		toggle?.focus();
		toggle?.click();
		await vi.waitFor(() => expect(panelOpen(details)).toBe(true));
		expect(details?.querySelector(".project-domain-select")).not.toBeNull();
		expect(toggle?.getAttribute("aria-label")).toBe("Hide details for api");
		expect(toggle?.getAttribute("aria-expanded")).toBe("true");
		expect(document.activeElement).toBe(toggle);
		toggle?.click();
		await vi.waitFor(() => expect(panelOpen(details)).toBe(false));
		expect(details?.childElementCount).toBe(0);
	});

	it("opens a group's Space assignment from its focusable toggle when the group has no menu", async () => {
		const received = (suffix: string) =>
			project({
				read_only: true,
				read_only_reason: "peer_received",
				workspace_identity: `peer-received:peer-a:project:${suffix}`,
			});
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage([received("one"), received("two")]),
		);
		await loadProjectsData();
		const cluster = document.querySelector<HTMLElement>(".project-inventory-cluster");
		const header = cluster?.querySelector(":scope > .project-inventory-row-header");
		const toggle = header?.querySelector<HTMLButtonElement>(".project-details-toggle");
		const details = cluster?.querySelector<HTMLElement>(
			":scope > .project-inventory-cluster-details-row .project-inventory-details",
		);

		expect(header?.querySelector('[aria-haspopup="menu"]')).toBeNull();
		expect(toggle?.getAttribute("aria-label")).toBe("Show Space assignment for api");
		expect(toggle?.tabIndex).toBe(0);
		expect(toggle?.getAttribute("aria-controls")).toBe(details?.id);
		expect(header?.querySelectorAll(".project-worktrees-toggle")).toHaveLength(1);
		toggle?.click();
		await vi.waitFor(() => expect(panelOpen(details)).toBe(true));
		expect(details?.textContent).toContain("received from other devices");
	});
});

describe("Projects table at rest", () => {
	it("uses the local generated folder name in the heading and Space label", async () => {
		const name = "example-repo--topic--fix-1-2-name--1";
		const entry = project({
			cwd: `/work/${name}`,
			display_project: name,
			project: name,
			identity_source: "git_repository",
			git_remote: null,
			repository_identity: `/work/${name}/.git`,
		});
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage([entry]));
		await loadProjectsData();
		expect(document.querySelector(".project-inventory-title")?.textContent).toBe(name);
		await expandProject();
		expect(
			document.querySelector(".project-inventory-details-body label.sr-only")?.textContent,
		).toBe(`Space for ${name}`);
	});

	it("titles a path-only Project by its last folder and keeps the recorded name on its actions", async () => {
		const path = "/Users/sam/work/points-tracker";
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage([
				project({ cwd: path, display_project: path, git_remote: null, project: null }),
			]),
		);
		await loadProjectsData();
		const row = document.querySelector(".project-inventory-row-header");

		expect(row?.querySelector(".project-inventory-title")?.textContent).toBe("points-tracker");
		expect(row?.querySelector(".project-inventory-signal")?.textContent).toBe(
			"~/work/points-tracker",
		);
		expect(row?.querySelector(`button[aria-label="Update sharing for ${path}"]`)).not.toBeNull();
	});

	it("keeps the exact time on a Project's one-line last activity", async () => {
		const latest = "2026-05-06T00:00:00Z";
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage([project({ latest_session_at: latest })]),
		);
		await loadProjectsData();

		const time = lastActivityTime(document.querySelector(".project-inventory-row-header"));

		expect(time?.getAttribute("datetime")).toBe(latest);
		expect(time?.getAttribute("title")).toBe(new Date(latest).toLocaleString());
	});

	it.each([
		[
			"the most recent entry",
			["2026-05-01T00:00:00Z", "2026-05-09T00:00:00Z"],
			"2026-05-09T00:00:00Z",
		],
		["the only dated entry", [null, "2026-05-02T00:00:00Z"], "2026-05-02T00:00:00Z"],
		["no time when no entry has one", [null, null], null],
	])("shows %s as a group's last activity", async (_label, sessions, expected) => {
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage(sessions.map((latest, index) => worktreeEntry(latest, `entry-${index}`))),
		);
		await loadProjectsData();

		const header = document.querySelector(
			".project-inventory-cluster > .project-inventory-row-header",
		);

		expect(lastActivityTime(header)?.getAttribute("datetime") ?? null).toBe(expected);
		if (!expected)
			expect(header?.querySelector('[data-label="Last activity"]')?.textContent).toBe("—");
	});

	it("hides paging and the range when every Project fits on one page", async () => {
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage([project()]));
		await loadProjectsData();

		expect(document.querySelector<HTMLElement>(".projects-pagination")?.hidden).toBe(true);
		expect(document.getElementById("projectsInventoryMeta")?.textContent).toBe("1 project");
	});

	it("keeps paging and the range when more Projects follow", async () => {
		// The follow-up reads that complete the inventory in the background end on the last page.
		vi.mocked(api.loadProjectScopeInventory)
			.mockResolvedValueOnce(inventoryPage([project()], { has_more: true, total: 251 }))
			.mockResolvedValue(inventoryPage([], { offset: 250, total: 251 }));
		await loadProjectsData();

		expect(document.querySelector<HTMLElement>(".projects-pagination")?.hidden).toBe(false);
		expect(document.getElementById("projectsInventoryMeta")?.textContent).toBe(
			"251 projects · 1–1",
		);
	});
});

describe("Projects initial request", () => {
	beforeEach(setupRequestReuseTest);

	it("asks only for scope settings and delays Sharing Review until the visible page renders", async () => {
		const visible = deferred<ProjectScopeInventoryResult>();
		vi.mocked(api.loadProjectScopeInventory).mockReturnValueOnce(visible.promise);
		vi.mocked(api.loadRecipientPolicyReview).mockClear();
		const load = loadProjectsData();
		try {
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(api.loadSharingDomainSettings).toHaveBeenCalledWith(
				expect.objectContaining({ includeProjects: false }),
			);
			expect(api.loadRecipientPolicyReview).not.toHaveBeenCalled();
		} finally {
			visible.resolve(inventoryPage([project()]));
			await load;
		}
		expect(api.loadRecipientPolicyReview).toHaveBeenCalledOnce();
		expect(document.getElementById("projectsInventoryList")?.textContent).toContain("api");
	});
});

describe("Projects with no memories", () => {
	beforeEach(setupRequestReuseTest);

	it("asks for the list without empty Projects and offers the No memories filter", async () => {
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(inventoryPage([project()]));

		await loadProjectsData();

		expect(api.loadProjectScopeInventory).toHaveBeenCalledTimes(1);
		expect(api.loadProjectScopeInventory).toHaveBeenCalledWith(
			expect.objectContaining({
				include_empty: false,
				offset: 0,
			}),
		);
		expect(document.querySelector("option[value='empty']")?.textContent).toBe("No memories");
	});

	it("renders visible Projects before the full inventory with empty sharing choices arrives", async () => {
		const idle = project({ display_project: "idle", memory_count: 0, workspace_identity: "idle" });
		const fullInventory = deferred<ProjectScopeInventoryResult>();
		vi.mocked(api.loadProjectScopeInventory)
			.mockResolvedValueOnce(inventoryPage([project()], { hidden_empty_count: 1 }))
			.mockReturnValueOnce(fullInventory.promise);

		const load = loadProjectsData();
		try {
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(api.loadProjectScopeInventory).toHaveBeenCalledTimes(2);
			expect(document.getElementById("projectsInventoryList")?.textContent).toContain("api");
			expect(document.querySelector<HTMLButtonElement>(".project-recipient-action")?.disabled).toBe(
				true,
			);
			expect(projectSharing.renderProjectShareFlow).not.toHaveBeenCalled();
		} finally {
			fullInventory.resolve(inventoryPage([project(), idle]));
			await load;
		}

		const requests = vi.mocked(api.loadProjectScopeInventory).mock.calls.map(([input]) => input);
		expect(requests).toHaveLength(2);
		expect(requests[1]).toMatchObject({ limit: 250, offset: 0 });
		expect(requests[1]).not.toHaveProperty("include_empty");
		expect(projectSharing.renderProjectShareFlow).toHaveBeenLastCalledWith(
			document.getElementById("projectShareFlowMount"),
			[project(), idle],
			{ inventoryError: false },
		);
		expect(document.querySelector<HTMLButtonElement>(".project-recipient-action")?.disabled).toBe(
			false,
		);
	});

	it.each(["aborted", "superseded", "failed"])(
		"does not enable sharing from a %s full inventory load",
		async (outcome) => {
			const fullInventory = deferred<ProjectScopeInventoryResult>();
			const controller = new AbortController();
			vi.mocked(api.loadProjectScopeInventory)
				.mockResolvedValueOnce(inventoryPage([project()], { hidden_empty_count: 1 }))
				.mockReturnValueOnce(fullInventory.promise);
			const oldLoad = loadProjectsData({ signal: controller.signal });
			await new Promise<void>((resolve) => setImmediate(resolve));

			const newer = project({ display_project: "newer", workspace_identity: "git:newer" });
			if (outcome === "superseded") {
				vi.mocked(api.loadProjectScopeInventory).mockResolvedValueOnce(inventoryPage([newer]));
				await loadProjectsData();
			}
			if (outcome === "aborted") controller.abort();
			if (outcome === "failed") fullInventory.reject(new Error("sharing inventory unavailable"));
			else fullInventory.resolve(inventoryPage([project()]));
			expect(await oldLoad).toBe(outcome === "superseded");

			const lastChoices = vi.mocked(projectSharing.renderProjectShareFlow).mock.calls.at(-1);
			if (outcome === "superseded")
				expect(lastChoices?.slice(1)).toEqual([[newer], { inventoryError: false }]);
			if (outcome === "aborted") expect(lastChoices).toBeUndefined();
			if (outcome === "failed")
				expect(lastChoices?.slice(1)).toEqual([[], { inventoryError: true }]);
			const row = document.querySelector<HTMLButtonElement>(".project-recipient-action");
			expect(row?.disabled).toBe(outcome !== "superseded");
		},
	);

	it.each([
		[
			"no count when none are hidden",
			inventoryPage([project()], { hidden_empty_count: 0 }),
			"1 project",
		],
		[
			"the hidden count",
			inventoryPage([project()], { hidden_empty_count: 11 }),
			"1 project · 11 empty not shown",
		],
		[
			"the hidden count after the range",
			inventoryPage([project()], { has_more: true, hidden_empty_count: 3, total: 251 }),
			"251 projects · 1–1 · 3 empty not shown",
		],
	])("shows %s in the list summary", async (_label, page, expected) => {
		// Follow-up sharing reads end on the last page.
		vi.mocked(api.loadProjectScopeInventory)
			.mockResolvedValueOnce(page)
			.mockResolvedValue(inventoryPage([], { offset: 250, total: 251 }));

		await loadProjectsData();

		expect(document.getElementById("projectsInventoryMeta")?.textContent).toBe(expected);
	});
});

describe("Projects rows for folder history", () => {
	const folder = (workspace: string, groupKey: string, scope = "local-default") =>
		project({
			git_remote: null,
			group_key: groupKey,
			identity_source: "cwd",
			resolved_scope_id: scope,
			workspace_identity: workspace,
		});
	const rowSizes = () =>
		getProjectsInventoryController()
			.getViewModel()
			.rows.map((row) => (row.kind === "cluster" ? row.projects.length : 1));

	it("groups rows by the server's keys alone", async () => {
		// Arrange: same names everywhere, but the server keyed the Team folder apart.
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage(
				[
					project({ group_key: "group-api" }),
					folder("/old/api-1", "group-api"),
					folder("/old/api-2", "group-api"),
					folder("/team/api", "group-team-api", "exampleco-work"),
				],
				{ hidden_unnamed_count: 4 },
			),
		);
		initProjectsTab(() => {});

		// Act
		await loadProjectsData();

		// Assert
		expect(rowSizes()).toEqual([3, 1]);
		expect(document.getElementById("projectsInventoryMeta")?.textContent).toBe(
			"4 projects · 4 without a usable name not shown",
		);
	});

	it("keeps a page that shows part of a group as the server keyed it", async () => {
		// Arrange: the repository entry is on another page. The server kept this page's two old
		// folders apart, so they must not merge here even though they share a name and Space.
		vi.mocked(api.loadProjectScopeInventory)
			.mockResolvedValueOnce(
				inventoryPage(
					[folder("/old/api-1", "group-api-repo-a"), folder("/old/api-2", "group-api-no-repo")],
					{ has_more: true, total: 40 },
				),
			)
			.mockResolvedValue(inventoryPage([], { offset: 250, total: 40 }));
		initProjectsTab(() => {});

		await loadProjectsData();

		expect(rowSizes()).toEqual([1, 1]);
	});

	it("keeps a filtered list's entries in their server rows", async () => {
		// Arrange: a search returns one entry of a three-entry group and one ungrouped entry.
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage([folder("/old/api-1", "group-api"), folder("/other/api", "group-other")]),
		);
		initProjectsTab(() => {});

		await loadProjectsData();

		const rows = getProjectsInventoryController().getViewModel().rows;
		expect(rowSizes()).toEqual([1, 1]);
		expect(rows.map((row) => (row.kind === "project" ? row.project.group_key : row.key))).toEqual([
			"group-api",
			"group-other",
		]);
	});

	it("keeps sharing unavailable for an entry whose name another entry uses", async () => {
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage([project({ ambiguous_name: true })]),
		);
		initProjectsTab(() => {});

		await loadProjectsData();

		const [row] = getProjectsInventoryController().getViewModel().rows;
		expect(row?.kind === "project" ? row.shareEligible : null).toBe(false);
	});
});

describe("Saving a Space for a folded Project group", () => {
	const folder = (workspace: string, groupKey: string) =>
		project({
			git_remote: null,
			group_key: groupKey,
			identity_source: "cwd",
			workspace_identity: workspace,
		});

	it("offers a folded group's Save only after the server accepts the chosen Space", async () => {
		// Arrange: the server would refuse a Team Space for this group, because the mapping
		// analysis wants the shared name confirmed and a group save cannot confirm it.
		let answer: ((value: ProjectMappingBulkCheck) => void) | undefined;
		vi.mocked(api.checkSharingDomainProjectMappings).mockImplementation(({ mappings }) =>
			mappings[0]?.scope_id === "exampleco-work"
				? new Promise((resolve) => {
						answer = resolve;
					})
				: Promise.resolve({ accepted: true, reviewWarnings: [] }),
		);
		vi.mocked(api.loadProjectScopeInventory).mockResolvedValue(
			inventoryPage([project({ group_key: "group-api" }), folder("/old/api-1", "group-api")]),
		);
		await loadProjectsData();
		const select = document.querySelector<HTMLSelectElement>(".project-inventory-cluster select");
		const save = () =>
			[...document.querySelectorAll("button")].find(
				(button) => button.textContent === "Save Space for 2 Project entries",
			) as HTMLButtonElement | undefined;
		if (!select) throw new Error("cluster select missing");

		await vi.waitFor(() =>
			expect([...select.options].map((option) => option.value)).toContain("exampleco-work"),
		);

		// Act: choose the Team Space; the check is still running.
		select.value = "exampleco-work";
		select.dispatchEvent(new Event("change", { bubbles: true }));

		// Assert: no Save while checking, then a review path once the server says no.
		await vi.waitFor(() =>
			expect(document.body.textContent).toContain(
				"Checking whether these entries can be saved together",
			),
		);
		expect(save()?.disabled).toBe(true);
		expect(api.checkSharingDomainProjectMappings).toHaveBeenCalledWith({
			mappings: [
				expect.objectContaining({ scope_id: "exampleco-work" }),
				expect.objectContaining({ scope_id: "exampleco-work", workspace_identity: "/old/api-1" }),
			],
		});
		answer?.({
			accepted: false,
			reviewWarnings: [
				{
					code: "basename_collision_review",
					message: "Another workspace is also named api.",
					requires_confirmation: true,
					severity: "info",
					workspace_identity: "/old/api-1",
				},
			],
		});
		await vi.waitFor(() =>
			expect(document.body.textContent).toContain("Project match needs review."),
		);
		expect(save()?.disabled).toBe(true);
		expect(document.body.textContent).toContain("Another workspace is also named api.");
		expect(api.saveSharingDomainProjectMappings).not.toHaveBeenCalled();

		// Act: a Space the server accepts enables Save.
		select.value = "local-default";
		select.dispatchEvent(new Event("change", { bubbles: true }));

		// Assert
		await vi.waitFor(() => expect(save()?.disabled).toBe(false));
	});
});
