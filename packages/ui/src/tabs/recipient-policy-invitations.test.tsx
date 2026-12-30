import { type ComponentChildren, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const dialogSpy = vi.hoisted(() => vi.fn());
const openProjectShare = vi.hoisted(() => vi.fn());
const MockProjectInviteAcceptanceError = vi.hoisted(
	() =>
		class ProjectInviteAcceptanceError extends Error {
			constructor(
				message: string,
				readonly errorCode: string,
			) {
				super(message);
			}
		},
);

vi.mock("../components/primitives/radix-dialog", () => ({
	RadixDialog: (props: {
		ariaDescribedby?: string;
		ariaLabelledby?: string;
		children?: ComponentChildren;
		contentId: string;
		onCloseAutoFocus?: (event: Event) => void;
		onOpenAutoFocus?: (event: Event) => void;
		onOpenChange: (open: boolean) => void;
		open: boolean;
	}) => {
		dialogSpy(props);
		return props.open ? (
			<div
				aria-describedby={props.ariaDescribedby}
				aria-labelledby={props.ariaLabelledby}
				id={props.contentId}
				role="dialog"
			>
				{props.children}
			</div>
		) : null;
	},
}));

vi.mock("../lib/api", async (importOriginal) => ({
	...(await importOriginal<typeof import("../lib/api")>()),
	createRecipientInvite: vi.fn(),
	importCoordinatorInvite: vi.fn(),
	inspectCoordinatorInvite: vi.fn(),
	ProjectInviteAcceptanceError: MockProjectInviteAcceptanceError,
	previewRecipientInvite: vi.fn(),
}));

vi.mock("./project-sharing", () => ({ openProjectShareFlow: openProjectShare }));

import * as api from "../lib/api";
import type { RecipientOnboardingPreviewV1, RecipientPolicyIntentGraphV1 } from "../lib/api/sync";
import { takePendingPairingCode } from "../lib/pairing-handoff";
import {
	RecipientPolicyInvitations,
	requestInvitationCreate,
} from "./recipient-policy-invitations";

const escapedName = '<img src=x onerror="alert(1)">';
const intent: RecipientPolicyIntentGraphV1 = {
	version: 1,
	identities: [
		{
			version: 1,
			identityId: "identity-local",
			displayName: "Local Identity",
			kind: "personal",
			verification: "local",
			status: "active",
			mergedIntoIdentityId: null,
		},
	],
	teams: [{ version: 1, teamId: "team-one", displayName: escapedName, status: "active" }],
	teamMemberships: [],
	identityDevices: [],
	projectRecipients: [],
};

const teamPreview: RecipientOnboardingPreviewV1 = {
	version: 1,
	journey: "team",
	binding: {
		invitationId: "invite-team",
		identityId: "identity-local",
		deviceId: "device-one",
		deviceKeyFingerprint: "fingerprint",
		deviceDisplayName: "Laptop",
	},
	team: { teamId: "team-one", displayName: escapedName, futureProjectsInherit: true },
	projects: [
		{
			canonicalProjectIdentity: "project-one",
			displayName: "Codemem",
			existingMemoryCount: 41,
			futureMemoriesShared: true,
			sources: [{ kind: "team", teamId: "team-one", displayName: escapedName }],
		},
	],
	excludedProjects: [
		{ canonicalProjectIdentity: "project-other", displayName: "Private", existingMemoryCount: 9 },
	],
	reviewedOnboardingDigest: "recipient-onboarding-preview-v1:team",
};

const addDevicePreview: RecipientOnboardingPreviewV1 = {
	...teamPreview,
	journey: "add_device",
	team: null,
	projects: [
		{
			canonicalProjectIdentity: "project-direct",
			displayName: "Direct work",
			existingMemoryCount: 3,
			futureMemoriesShared: true,
			sources: [{ kind: "direct" }],
		},
		{
			canonicalProjectIdentity: "project-team",
			displayName: "Team work",
			existingMemoryCount: 7,
			futureMemoriesShared: true,
			sources: [{ kind: "team", teamId: "team-one", displayName: "Example Team" }],
		},
	],
	reviewedOnboardingDigest: "recipient-onboarding-preview-v1:device",
};

const worktreePreview: RecipientOnboardingPreviewV1 = {
	...teamPreview,
	projects: [
		{ ...teamPreview.projects[0], canonicalProjectIdentity: "project-a", existingMemoryCount: 2 },
		{
			...teamPreview.projects[0],
			canonicalProjectIdentity: "project-b",
			displayName: " code\u200Bmem ",
			existingMemoryCount: 5,
		},
		{ ...teamPreview.projects[0], canonicalProjectIdentity: "project-c", existingMemoryCount: 0 },
		{
			...teamPreview.projects[0],
			canonicalProjectIdentity: "project-viewer",
			displayName: "Viewer",
			existingMemoryCount: 1,
		},
	],
};

function expectGroupedProjectList(dialog: Element): void {
	const rows = [...dialog.querySelectorAll("ul li")];
	expect(rows).toHaveLength(2);
	expect(rows[0].textContent).toBe(
		"Codemem — 7 existing memories and future activity (3 Project identities)",
	);
	expect(rows[1].textContent).toBe("Viewer — 1 existing memory and future activity");
	expect(dialog.textContent).not.toContain("project-a");
	expect(dialog.textContent).not.toContain("project-b");
}

const projectShareInspection = {
	kind: "project_share_invite" as const,
	operation_id: "share-projects",
	inviter_name: "Adam",
	team_name: "Example Team",
	recipient_name: "Brian",
	device_name: "Brian’s Mac",
	projects: [
		{ display_name: "Codemem", existing_memory_count: 41 },
		{ display_name: "Viewer", existing_memory_count: 1 },
	],
};

function button(label: string, root: ParentNode = document): HTMLButtonElement {
	const landingLabel =
		root === document
			? new Map([
					["Invite Team member", "Invite a teammate"],
					["Review invitation", "Review an invite"],
					["Share exact Projects", "Project invitations paused…"],
				]).get(label)
			: undefined;
	const match = [...root.querySelectorAll<HTMLButtonElement>("button")].find(
		(item) => item.textContent?.trim() === (landingLabel ?? label),
	);
	if (!match) throw new Error(`button missing: ${label}`);
	return match;
}

function mount(graph = intent) {
	const element = document.getElementById("mount");
	if (!element) throw new Error("mount missing");
	act(() => render(<RecipientPolicyInvitations intent={graph} />, element));
}

beforeEach(() => {
	document.body.innerHTML = '<div id="mount"></div>';
});

afterEach(() => {
	const element = document.getElementById("mount");
	if (element) act(() => render(null, element));
	vi.resetAllMocks();
	document.body.innerHTML = "";
});

it("previews and creates a Team-member invitation with the exact reviewed request", async () => {
	vi.mocked(api.previewRecipientInvite).mockResolvedValue({
		kind: "team_member",
		preview: teamPreview,
	});
	vi.mocked(api.createRecipientInvite).mockResolvedValue({
		ok: true,
		kind: "team_member",
		preview: teamPreview,
		invite: { link: "codemem://join?invite=team" },
	});
	mount();

	act(() => button("Invite Team member").click());
	const dialog = document.querySelector('[role="dialog"]');
	if (!dialog) throw new Error("dialog missing");
	act(() => button("Review invitation", dialog).click());
	await vi.waitFor(() => expect(api.previewRecipientInvite).toHaveBeenCalledOnce());

	expect(api.previewRecipientInvite).toHaveBeenCalledWith({
		kind: "team_member",
		policy_team_id: "team-one",
	});
	await vi.waitFor(() =>
		expect(dialog.textContent).toContain("41 existing memories and future activity"),
	);
	expect(dialog.textContent).toContain(
		"Team members also get Projects that are shared with the Team later",
	);
	expect(dialog.textContent).toContain("No other Projects will be shared through this invitation");
	expect(dialog.textContent).toContain(escapedName);
	expect(dialog.querySelector("img")).toBeNull();

	act(() => button("Create invitation", dialog).click());
	await vi.waitFor(() => expect(api.createRecipientInvite).toHaveBeenCalledOnce());
	expect(api.createRecipientInvite).toHaveBeenCalledWith({
		kind: "team_member",
		policy_team_id: "team-one",
		reviewed_onboarding_digest: teamPreview.reviewedOnboardingDigest,
	});
	await vi.waitFor(() =>
		expect(button("Copy invitation", dialog).classList).toContain("sync-dialog-confirm"),
	);
});

it("groups worktree names and memory counts when creating a Team invitation", async () => {
	vi.mocked(api.previewRecipientInvite).mockResolvedValue({
		kind: "team_member",
		preview: worktreePreview,
	});
	vi.mocked(api.createRecipientInvite).mockResolvedValue({
		ok: true,
		kind: "team_member",
		preview: worktreePreview,
		invite: { link: "codemem://join?invite=team" },
	});
	mount();
	act(() => button("Invite Team member").click());
	const dialog = document.querySelector('[role="dialog"]');
	if (!dialog) throw new Error("dialog missing");
	act(() => button("Review invitation", dialog).click());
	await vi.waitFor(() => expect(dialog.textContent).toContain("Projects shared with"));
	expectGroupedProjectList(dialog);
	act(() => button("Create invitation", dialog).click());
	await vi.waitFor(() => expect(api.createRecipientInvite).toHaveBeenCalledOnce());
	expect(api.createRecipientInvite).toHaveBeenCalledWith({
		kind: "team_member",
		policy_team_id: "team-one",
		reviewed_onboarding_digest: worktreePreview.reviewedOnboardingDigest,
	});
	expect(worktreePreview.projects).toHaveLength(4);
});

it("groups worktree names and memory counts when reviewing a Team invitation", async () => {
	vi.mocked(api.inspectCoordinatorInvite).mockResolvedValue({
		kind: "team_member",
		recipient_name: "Local Identity",
		device_name: "Work Laptop",
		onboarding: worktreePreview,
	});
	vi.mocked(api.importCoordinatorInvite).mockResolvedValue({ status: "accepted" });
	mount();
	act(() => button("Review invitation").click());
	const textarea = document.querySelector<HTMLTextAreaElement>("textarea");
	const dialog = document.querySelector('[role="dialog"]');
	if (!textarea || !dialog) throw new Error("dialog missing");
	act(() => {
		textarea.value = "team-member-invite";
		textarea.dispatchEvent(new Event("input", { bubbles: true }));
	});
	act(() => button("Review invitation", dialog).click());
	await vi.waitFor(() => expect(dialog.textContent).toContain("Projects shared with"));
	expectGroupedProjectList(dialog);
	act(() => button("Accept invitation", dialog).click());
	await vi.waitFor(() => expect(api.importCoordinatorInvite).toHaveBeenCalledOnce());
	expect(api.importCoordinatorInvite).toHaveBeenCalledWith(
		"team-member-invite",
		{
			recipient_name: "Local Identity",
			device_name: "Work Laptop",
			reviewed_onboarding_digest: worktreePreview.reviewedOnboardingDigest,
		},
		"team_member",
	);
	expect(worktreePreview.projects).toHaveLength(4);
});

it("inspects and accepts add-device access with direct, inherited, and excluded Projects", async () => {
	vi.mocked(api.inspectCoordinatorInvite).mockResolvedValue({
		kind: "add_device",
		recipient_name: "local:0ea043cc-c61c-427d-8b77-572331b9855c",
		device_name: "Travel Laptop",
		onboarding: addDevicePreview,
	});
	vi.mocked(api.importCoordinatorInvite).mockResolvedValue({ status: "accepted" });
	mount();

	act(() => button("Review invitation").click());
	const textarea = document.querySelector<HTMLTextAreaElement>("textarea");
	if (!textarea) throw new Error("textarea missing");
	act(() => {
		textarea.value = "recipient-invite";
		textarea.dispatchEvent(new Event("input", { bubbles: true }));
	});
	const dialog = document.querySelector('[role="dialog"]');
	if (!dialog) throw new Error("dialog missing");
	act(() => button("Review invitation", dialog).click());
	await vi.waitFor(() =>
		expect(api.inspectCoordinatorInvite).toHaveBeenCalledWith("recipient-invite"),
	);

	await vi.waitFor(() => expect(dialog.textContent).toContain("Direct Projects"));
	expect(dialog.querySelector('[role="status"]')?.textContent).toBe("Review ready.");
	expect(dialog.textContent).toContain("Direct work — 3 existing memories");
	expect(dialog.textContent).toContain("Team work — 7 existing memories");
	expect(dialog.textContent).toContain("through Example Team");
	expect(dialog.textContent).toContain("Private — 9 existing memories");
	expect(dialog.textContent).toContain("This device will not receive the Projects listed here");
	expect(dialog.textContent).toContain(
		"Project data does not sync to the invited device until the Project owner’s device completes access setup",
	);

	act(() => button("Accept invitation", dialog).click());
	await vi.waitFor(() => expect(api.importCoordinatorInvite).toHaveBeenCalledOnce());
	expect(api.importCoordinatorInvite).toHaveBeenCalledWith(
		"recipient-invite",
		{
			device_name: "Travel Laptop",
			reviewed_onboarding_digest: addDevicePreview.reviewedOnboardingDigest,
		},
		"add_device",
	);
	await vi.waitFor(() => expect(dialog.textContent).toContain("Device added"));
	expect(dialog.textContent).toContain("Existing shared Projects do not sync to this device until");
	// The delivery expectation must join the focused result's announcement.
	expect(
		dialog
			.querySelector("#recipient-invitation-result")
			?.getAttribute("aria-describedby")
			?.split(" "),
	).toContain("recipient-invitation-result-delivery");
	const result = dialog.querySelector("#recipient-invitation-result");
	expect(result).not.toBeNull();
	expect(document.activeElement).toBe(result);
	expect(dialog.querySelector("textarea")).toBeNull();
	expect(() => button("Accept invitation", dialog)).toThrow("button missing");
	await act(async () => Promise.resolve());
	expect(dialog.querySelector("#recipient-invitation-result")).toBe(result);
});

it("omits the delivery expectation when an add-device invitation shares no Projects", async () => {
	vi.mocked(api.inspectCoordinatorInvite).mockResolvedValue({
		kind: "add_device",
		recipient_name: "Local Identity",
		device_name: "Travel Laptop",
		onboarding: { ...addDevicePreview, projects: [] },
	});
	vi.mocked(api.importCoordinatorInvite).mockResolvedValue({ status: "accepted" });
	mount();

	act(() => button("Review invitation").click());
	const textarea = document.querySelector<HTMLTextAreaElement>("textarea");
	if (!textarea) throw new Error("textarea missing");
	act(() => {
		textarea.value = "recipient-invite";
		textarea.dispatchEvent(new Event("input", { bubbles: true }));
	});
	const dialog = document.querySelector('[role="dialog"]');
	if (!dialog) throw new Error("dialog missing");
	act(() => button("Review invitation", dialog).click());
	await vi.waitFor(() => expect(api.inspectCoordinatorInvite).toHaveBeenCalledOnce());
	await vi.waitFor(() => expect(dialog.textContent).toContain("No Projects are shared directly"));
	expect(dialog.querySelector('[role="status"]')?.textContent).toBe("Review ready.");
	expect(dialog.textContent).not.toContain("describe access, not delivery");

	act(() => button("Accept invitation", dialog).click());
	await vi.waitFor(() => expect(dialog.textContent).toContain("Device added"));
	expect(dialog.textContent).not.toContain("Existing shared Projects do not sync");
});

it("persists a Team completion, prevents repeat acceptance, and resets after close and reopen", async () => {
	vi.mocked(api.inspectCoordinatorInvite).mockResolvedValue({
		kind: "team_member",
		recipient_name: "Local Identity",
		device_name: "Work Laptop",
		onboarding: teamPreview,
	});
	vi.mocked(api.importCoordinatorInvite).mockResolvedValue({ status: "accepted" });
	mount();

	act(() => button("Review invitation").click());
	const textarea = document.querySelector<HTMLTextAreaElement>("textarea");
	const dialog = document.querySelector('[role="dialog"]');
	if (!textarea || !dialog) throw new Error("acceptance dialog missing");
	act(() => {
		textarea.value = "team-member-invite";
		textarea.dispatchEvent(new Event("input", { bubbles: true }));
	});
	act(() => button("Review invitation", dialog).click());
	await vi.waitFor(() => expect(dialog.textContent).toContain("Projects shared with"));
	expect(dialog.querySelector('[role="status"]')?.textContent).toBe("Review ready.");
	const acceptButton = button("Accept invitation", dialog);
	act(() => {
		acceptButton.click();
		acceptButton.click();
	});

	await vi.waitFor(() => expect(api.importCoordinatorInvite).toHaveBeenCalledOnce());
	expect(api.importCoordinatorInvite).toHaveBeenCalledWith(
		"team-member-invite",
		{
			recipient_name: "Local Identity",
			device_name: "Work Laptop",
			reviewed_onboarding_digest: teamPreview.reviewedOnboardingDigest,
		},
		"team_member",
	);
	await vi.waitFor(() => expect(dialog.textContent).toContain("Team invitation accepted"));
	expect(dialog.textContent).not.toContain("Project setup is pending");
	const result = dialog.querySelector("#recipient-invitation-result");
	expect(result).not.toBeNull();
	expect(document.activeElement).toBe(result);
	expect(dialog.querySelector("textarea")).toBeNull();
	expect(() => button("Review invitation", dialog)).toThrow("button missing");
	expect(() => button("Accept invitation", dialog)).toThrow("button missing");
	act(() => acceptButton.click());
	expect(api.importCoordinatorInvite).toHaveBeenCalledOnce();

	act(() => button("Done", dialog).click());
	expect(document.querySelector('[role="dialog"]')).toBeNull();
	act(() => button("Review invitation").click());
	const reopenedDialog = document.querySelector('[role="dialog"]');
	const reopenedInvite = reopenedDialog?.querySelector<HTMLTextAreaElement>("textarea");
	if (!reopenedDialog || !reopenedInvite) throw new Error("reopened dialog missing");
	expect(reopenedInvite.value).toBe("");
	expect(reopenedDialog.querySelector("#recipient-invitation-result")).toBeNull();
	expect(button("Review invitation", reopenedDialog).disabled).toBe(false);
});

it("requires a human Identity name before accepting a Team invitation", async () => {
	vi.mocked(api.inspectCoordinatorInvite).mockResolvedValue({
		kind: "team_member",
		recipient_name: "local:0ea043cc-c61c-427d-8b77-572331b9855c",
		device_name: "Work Laptop",
		onboarding: teamPreview,
	});
	vi.mocked(api.importCoordinatorInvite).mockResolvedValue({ status: "accepted" });
	mount();

	act(() => button("Review invitation").click());
	const textarea = document.querySelector<HTMLTextAreaElement>("textarea");
	const dialog = document.querySelector('[role="dialog"]');
	if (!textarea || !dialog) throw new Error("acceptance dialog missing");
	act(() => {
		textarea.value = "team-member-invite";
		textarea.dispatchEvent(new Event("input", { bubbles: true }));
	});
	act(() => button("Review invitation", dialog).click());
	await vi.waitFor(() => expect(dialog.textContent).toContain("Projects shared with"));

	const recipientName = dialog.querySelector<HTMLInputElement>("#recipient-onboarding-name");
	if (!recipientName) throw new Error("recipient Identity name field missing");
	expect(recipientName.value).toBe("");
	expect(dialog.textContent).toContain("Identity display name is required");
	expect(button("Accept invitation", dialog).disabled).toBe(true);

	act(() => {
		recipientName.value = "Fresh Recipient";
		recipientName.dispatchEvent(new Event("input", { bubbles: true }));
	});
	expect(button("Accept invitation", dialog).disabled).toBe(false);
	act(() => button("Accept invitation", dialog).click());
	await vi.waitFor(() => expect(api.importCoordinatorInvite).toHaveBeenCalledOnce());
	expect(api.importCoordinatorInvite).toHaveBeenCalledWith(
		"team-member-invite",
		{
			recipient_name: "Fresh Recipient",
			device_name: "Work Laptop",
			reviewed_onboarding_digest: teamPreview.reviewedOnboardingDigest,
		},
		"team_member",
	);
});

it("surfaces restart guidance when Team acceptance enables sync", async () => {
	vi.mocked(api.inspectCoordinatorInvite).mockResolvedValue({
		kind: "team_member",
		recipient_name: "Local Identity",
		device_name: "Work Laptop",
		onboarding: teamPreview,
	});
	vi.mocked(api.importCoordinatorInvite).mockResolvedValue({
		status: "accepted",
		setup_state: "restart_required",
		restart_required: true,
		sync_enabled: true,
		detail: "Restart after checking /Users/private-user/secret-project.",
	});
	mount();
	act(() => button("Review invitation").click());
	const textarea = document.querySelector<HTMLTextAreaElement>("textarea");
	const dialog = document.querySelector('[role="dialog"]');
	if (!textarea || !dialog) throw new Error("acceptance dialog missing");
	act(() => {
		textarea.value = "team-member-invite";
		textarea.dispatchEvent(new Event("input", { bubbles: true }));
	});
	act(() => button("Review invitation", dialog).click());
	await vi.waitFor(() => expect(dialog.textContent).toContain("Projects shared with"));
	act(() => button("Accept invitation", dialog).click());

	await vi.waitFor(() =>
		expect(dialog.textContent).toContain("Restart codemem to finish accepting this invitation."),
	);
	expect(dialog.outerHTML).not.toContain("/Users/private-user/secret-project");
	const result = dialog.querySelector<HTMLElement>("#recipient-invitation-result");
	if (!result) throw new Error("Team restart completion missing");
	expect(result.classList.contains("recipient-policy-invitation-result")).toBe(true);
	expect(result.getAttribute("aria-labelledby")).toBe("recipient-invitation-title");
	expect(result.getAttribute("aria-describedby")).toBe(
		"recipient-invitation-result-detail recipient-invitation-result-next",
	);
	expect(
		result.querySelector(".recipient-policy-invitation-result-mark")?.getAttribute("aria-hidden"),
	).toBe("true");
	expect(document.activeElement).toBe(result);
	expect(dialog.querySelector("textarea")).toBeNull();
	expect(() => button("Accept invitation", dialog)).toThrow("button missing");
	expect(
		dialog
			.querySelector(".modal-footer")
			?.classList.contains("recipient-policy-sharing-responsive-actions"),
	).toBe(true);
	expect(
		button("Done", dialog).closest(".recipient-policy-sharing-responsive-actions"),
	).not.toBeNull();
});

it("keeps unknown recipient-import errors generic", async () => {
	vi.mocked(api.inspectCoordinatorInvite).mockResolvedValue({
		kind: "team_member",
		recipient_name: "Local Identity",
		device_name: "Work Laptop",
		onboarding: teamPreview,
	});
	vi.mocked(api.importCoordinatorInvite).mockRejectedValue(
		new Error("recipient_invite_unmapped_internal"),
	);
	mount();
	act(() => button("Review invitation").click());
	const textarea = document.querySelector<HTMLTextAreaElement>("textarea");
	const dialog = document.querySelector('[role="dialog"]');
	if (!textarea || !dialog) throw new Error("acceptance dialog missing");
	act(() => {
		textarea.value = "team-member-invite";
		textarea.dispatchEvent(new Event("input", { bubbles: true }));
	});
	act(() => button("Review invitation", dialog).click());
	await vi.waitFor(() => expect(dialog.textContent).toContain("Projects shared with"));
	act(() => button("Accept invitation", dialog).click());

	await vi.waitFor(() =>
		expect(dialog.querySelector('[role="alert"]')?.textContent).toContain(
			"Unable to accept this invitation.",
		),
	);
	expect(dialog.textContent).not.toContain("recipient_invite_unmapped_internal");
});

it("shows contextual Identity guidance when add-device acceptance conflicts", async () => {
	vi.mocked(api.inspectCoordinatorInvite).mockResolvedValue({
		kind: "add_device",
		recipient_name: "Owner Identity",
		device_name: "Travel Laptop",
		onboarding: addDevicePreview,
	});
	vi.mocked(api.importCoordinatorInvite).mockRejectedValue(new Error("invite_identity_conflict"));
	mount();
	act(() => button("Review invitation").click());
	const textarea = document.querySelector<HTMLTextAreaElement>("textarea");
	const dialog = document.querySelector('[role="dialog"]');
	if (!textarea || !dialog) throw new Error("acceptance dialog missing");
	act(() => {
		textarea.value = "add-device-invite";
		textarea.dispatchEvent(new Event("input", { bubbles: true }));
	});
	act(() => button("Review invitation", dialog).click());
	await vi.waitFor(() => expect(dialog.textContent).toContain("Direct Projects"));
	act(() => button("Accept invitation", dialog).click());

	await vi.waitFor(() =>
		expect(dialog.querySelector('[role="alert"]')?.textContent).toContain(
			"This device already belongs to a different Identity",
		),
	);
	expect(dialog.textContent).not.toContain("invite_identity_conflict");
});

it("reviews and accepts direct exact-Project access in the same dialog without repasting", async () => {
	vi.mocked(api.inspectCoordinatorInvite).mockResolvedValue(projectShareInspection);
	vi.mocked(api.importCoordinatorInvite).mockResolvedValue({
		status: "pending_setup",
		setup_state: "pending_inviter",
		sync_enabled: true,
		type: "project_share",
	});
	mount();

	const trigger = button("Review invitation");
	trigger.focus();
	act(() => trigger.click());
	const dialog = document.querySelector('[role="dialog"]');
	const textarea = document.querySelector<HTMLTextAreaElement>("textarea");
	if (!dialog || !textarea) throw new Error("acceptance dialog missing");
	act(() => {
		textarea.value = "project-invite-payload";
		textarea.dispatchEvent(new Event("input", { bubbles: true }));
	});
	act(() => button("Review invitation", dialog).click());

	await vi.waitFor(() =>
		expect(api.inspectCoordinatorInvite).toHaveBeenCalledWith("project-invite-payload"),
	);
	await vi.waitFor(() =>
		expect(document.activeElement).toBe(
			document.getElementById("project-share-invitation-projects"),
		),
	);
	expect(dialog.textContent).toContain("Invitation from Adam");
	expect(dialog.querySelector('[role="status"]')?.textContent).toBe("Review ready.");
	expect(dialog.textContent).toContain("direct access only");
	expect(dialog.textContent).toContain("Codemem — 41 existing memories and future activity");
	expect(dialog.textContent).toContain("Viewer — 1 existing memory and future activity");
	expect(dialog.textContent).toContain("does not join a Team");
	expect(dialog.textContent).toContain("No other Projects are included");
	expect(dialog.textContent).not.toMatch(/(?:Advanced|Coordinator Administration) \(legacy\)/i);
	expect(document.querySelector("textarea")).toBeNull();

	const recipientName = dialog.querySelector<HTMLInputElement>("#project-share-recipient-name");
	const deviceName = dialog.querySelector<HTMLInputElement>("#project-share-device-name");
	if (!recipientName || !deviceName) throw new Error("Project identity fields missing");
	expect(recipientName.value).toBe("Brian");
	expect(deviceName.value).toBe("Brian’s Mac");
	act(() => {
		recipientName.value = "Reviewed Brian";
		recipientName.dispatchEvent(new Event("input", { bubbles: true }));
		deviceName.value = "Reviewed Mac";
		deviceName.dispatchEvent(new Event("input", { bubbles: true }));
	});

	const accept = button("Accept Project access", dialog);
	expect(accept.type).toBe("button");
	accept.focus();
	act(() => accept.click());
	await vi.waitFor(() => expect(api.importCoordinatorInvite).toHaveBeenCalledOnce());
	expect(api.importCoordinatorInvite).toHaveBeenCalledWith(
		"project-invite-payload",
		{
			recipient_name: "Reviewed Brian",
			device_name: "Reviewed Mac",
		},
		"project_share_invite",
	);
	await vi.waitFor(() =>
		expect(document.activeElement).toBe(document.getElementById("project-share-invitation-result")),
	);
	expect(dialog.textContent).toContain("Project setup is pending");
	expect(dialog.textContent).toContain("owner still needs to finish access setup");
	expect(dialog.textContent).not.toContain("Team invitation accepted");
	expect(document.querySelector('[role="dialog"]')).toBe(dialog);
});

it("seeds machine-generated identity and device names as empty fields with placeholder hints", async () => {
	vi.mocked(api.inspectCoordinatorInvite).mockResolvedValue({
		...projectShareInspection,
		recipient_name: "local:203a0bb0-4879-455a-a43d-4d3f1c98acbc",
		device_name: "916b139e2bb6",
	});
	mount();

	act(() => button("Review invitation").click());
	const dialog = document.querySelector('[role="dialog"]');
	const textarea = document.querySelector<HTMLTextAreaElement>("textarea");
	if (!dialog || !textarea) throw new Error("acceptance dialog missing");
	act(() => {
		textarea.value = "project-invite-payload";
		textarea.dispatchEvent(new Event("input", { bubbles: true }));
	});
	act(() => button("Review invitation", dialog).click());
	await vi.waitFor(() => expect(api.inspectCoordinatorInvite).toHaveBeenCalledOnce());
	await vi.waitFor(() =>
		expect(dialog.querySelector("#project-share-recipient-name")).not.toBeNull(),
	);

	const recipientName = dialog.querySelector<HTMLInputElement>("#project-share-recipient-name");
	const deviceName = dialog.querySelector<HTMLInputElement>("#project-share-device-name");
	if (!recipientName || !deviceName) throw new Error("Project identity fields missing");
	expect(recipientName.value).toBe("");
	expect(deviceName.value).toBe("");
	expect(recipientName.placeholder).toContain("Your name");
	expect(deviceName.placeholder).toContain("This device");
});

it.each([
	["empty names", "project-share-recipient-name", "   ", "Identity display name is required"],
	["machine actor names", "project-share-recipient-name", "actor:peer", "human-readable name"],
	["machine device names", "project-share-device-name", "device_abc123def", "human-readable name"],
	[
		"names over 120 Unicode code points",
		"project-share-recipient-name",
		"😀".repeat(121),
		"120 characters or fewer",
	],
	[
		"control characters",
		"project-share-device-name",
		"Travel\u0007Laptop",
		"control or format characters",
	],
	[
		"format characters",
		"project-share-device-name",
		"Travel\u200bLaptop",
		"control or format characters",
	],
])("blocks Project import for %s", async (_label, fieldId, invalidValue, message) => {
	vi.mocked(api.inspectCoordinatorInvite).mockResolvedValue(projectShareInspection);
	mount();
	act(() => button("Review invitation").click());
	const textarea = document.querySelector<HTMLTextAreaElement>("textarea");
	const dialog = document.querySelector('[role="dialog"]');
	if (!textarea || !dialog) throw new Error("acceptance dialog missing");
	act(() => {
		textarea.value = "invalid-project-name";
		textarea.dispatchEvent(new Event("input", { bubbles: true }));
	});
	act(() => button("Review invitation", dialog).click());
	await vi.waitFor(() => expect(dialog.textContent).toContain("Who will receive access"));

	const field = dialog.querySelector<HTMLInputElement>(`#${fieldId}`);
	if (!field) throw new Error(`field missing: ${fieldId}`);
	act(() => {
		field.value = invalidValue;
		field.dispatchEvent(new Event("input", { bubbles: true }));
	});

	expect(field.getAttribute("aria-invalid")).toBe("true");
	expect(dialog.textContent).toContain(message);
	const accept = button("Accept Project access", dialog);
	expect(accept.disabled).toBe(true);
	act(() => accept.click());
	expect(api.importCoordinatorInvite).not.toHaveBeenCalled();
});

it.each([
	["missing", undefined],
	["empty", []],
] as Array<[string, typeof projectShareInspection.projects | undefined]>)(
	"blocks Project acceptance when the inspected Project list is $0",
	async (_label, projects) => {
		vi.mocked(api.inspectCoordinatorInvite).mockResolvedValue({
			...projectShareInspection,
			projects,
		});
		mount();
		act(() => button("Review invitation").click());
		const textarea = document.querySelector<HTMLTextAreaElement>("textarea");
		const dialog = document.querySelector('[role="dialog"]');
		if (!textarea || !dialog) throw new Error("acceptance dialog missing");
		act(() => {
			textarea.value = "project-without-details";
			textarea.dispatchEvent(new Event("input", { bubbles: true }));
		});
		act(() => button("Review invitation", dialog).click());

		await vi.waitFor(() =>
			expect(dialog.querySelector('[role="alert"]')?.textContent).toContain(
				"Project details are unavailable",
			),
		);
		const accept = button("Accept Project access", dialog);
		expect(accept.disabled).toBe(true);
		act(() => accept.click());
		expect(api.importCoordinatorInvite).not.toHaveBeenCalled();
	},
);

it("retries failed Project inspection with the preserved invite text", async () => {
	vi.mocked(api.inspectCoordinatorInvite)
		.mockRejectedValueOnce(new Error("coordinator_unavailable"))
		.mockResolvedValueOnce(projectShareInspection);
	mount();
	act(() => button("Review invitation").click());
	const textarea = document.querySelector<HTMLTextAreaElement>("textarea");
	const dialog = document.querySelector('[role="dialog"]');
	if (!textarea || !dialog) throw new Error("acceptance dialog missing");
	act(() => {
		textarea.value = "preserved-project-invite";
		textarea.dispatchEvent(new Event("input", { bubbles: true }));
	});
	act(() => button("Review invitation", dialog).click());
	await vi.waitFor(() =>
		expect(dialog.querySelector('[role="alert"]')?.textContent).toContain(
			"Unable to review this invitation",
		),
	);
	expect(textarea.value).toBe("preserved-project-invite");

	act(() => button("Review invitation", dialog).click());
	await vi.waitFor(() => expect(dialog.textContent).toContain("Exact Projects shared directly"));
	expect(api.inspectCoordinatorInvite).toHaveBeenCalledTimes(2);
	expect(api.inspectCoordinatorInvite).toHaveBeenNthCalledWith(1, "preserved-project-invite");
	expect(api.inspectCoordinatorInvite).toHaveBeenNthCalledWith(2, "preserved-project-invite");
	expect(api.importCoordinatorInvite).not.toHaveBeenCalled();
});

it("discards a stale Project inspection after the invitation text changes", async () => {
	let resolveInspection: (value: Awaited<ReturnType<typeof api.inspectCoordinatorInvite>>) => void =
		() => undefined;
	vi.mocked(api.inspectCoordinatorInvite)
		.mockReturnValueOnce(
			new Promise((resolve) => {
				resolveInspection = resolve;
			}),
		)
		.mockResolvedValueOnce({
			...projectShareInspection,
			inviter_name: "Payload B owner",
			projects: [{ display_name: "Current Project B", existing_memory_count: 8 }],
		});
	mount();
	act(() => button("Review invitation").click());
	const textarea = document.querySelector<HTMLTextAreaElement>("textarea");
	const dialog = document.querySelector('[role="dialog"]');
	if (!textarea || !dialog) throw new Error("acceptance dialog missing");
	act(() => {
		textarea.value = "payload-a";
		textarea.dispatchEvent(new Event("input", { bubbles: true }));
	});
	act(() => button("Review invitation", dialog).click());
	await vi.waitFor(() => expect(api.inspectCoordinatorInvite).toHaveBeenCalledWith("payload-a"));

	act(() => {
		textarea.value = "payload-b";
		textarea.dispatchEvent(new Event("input", { bubbles: true }));
	});
	await act(async () => {
		resolveInspection({
			...projectShareInspection,
			inviter_name: "Stale payload A owner",
			projects: [{ display_name: "Stale Project A", existing_memory_count: 99 }],
		});
		await Promise.resolve();
	});

	expect(textarea.value).toBe("payload-b");
	expect(dialog.textContent).not.toContain("Stale payload A owner");
	expect(dialog.textContent).not.toContain("Stale Project A");
	expect(
		[...dialog.querySelectorAll("button")].some(
			(candidate) => candidate.textContent?.trim() === "Accept Project access",
		),
	).toBe(false);
	expect(api.importCoordinatorInvite).not.toHaveBeenCalled();

	act(() => button("Review invitation", dialog).click());
	await vi.waitFor(() => expect(dialog.textContent).toContain("Current Project B"));
	expect(api.inspectCoordinatorInvite).toHaveBeenNthCalledWith(2, "payload-b");
	expect(button("Accept Project access", dialog).disabled).toBe(false);
	expect(api.importCoordinatorInvite).not.toHaveBeenCalled();
});

it("shows restart-required Project setup as pending and restores focus after keyboard close", async () => {
	vi.mocked(api.inspectCoordinatorInvite).mockResolvedValue(projectShareInspection);
	vi.mocked(api.importCoordinatorInvite).mockResolvedValue({
		status: "pending_setup",
		setup_state: "restart_required",
		restart_required: true,
		type: "project_share",
	});
	mount();
	const trigger = button("Review invitation");
	trigger.focus();
	act(() => trigger.click());
	const textarea = document.querySelector<HTMLTextAreaElement>("textarea");
	const dialog = document.querySelector('[role="dialog"]');
	if (!textarea || !dialog) throw new Error("acceptance dialog missing");
	act(() => {
		textarea.value = "restart-project-invite";
		textarea.dispatchEvent(new Event("input", { bubbles: true }));
	});
	act(() => button("Review invitation", dialog).click());
	await vi.waitFor(() => expect(dialog.textContent).toContain("Exact Projects shared directly"));
	act(() => button("Accept Project access", dialog).click());
	await vi.waitFor(() => expect(dialog.textContent).toContain("codemem must be restarted"));
	expect(dialog.textContent).toContain("Access remains pending");
	expect(dialog.textContent).not.toContain("Joined the team");

	const props = dialogSpy.mock.calls.at(-1)?.[0] as {
		onCloseAutoFocus: (event: Event) => void;
		onOpenChange: (open: boolean) => void;
	};
	const event = new Event("focus", { cancelable: true });
	act(() => props.onOpenChange(false));
	props.onCloseAutoFocus(event);
	expect(event.defaultPrevented).toBe(true);
	expect(document.activeElement).toBe(trigger);
});

it("shows add-device restart guidance when the active Identity could not refresh", async () => {
	vi.mocked(api.inspectCoordinatorInvite).mockResolvedValue({
		kind: "add_device",
		recipient_name: "Owner Identity",
		device_name: "Travel Laptop",
		onboarding: addDevicePreview,
	});
	vi.mocked(api.importCoordinatorInvite).mockResolvedValue({
		status: "accepted",
		type: "recipient_onboarding",
		setup_state: "restart_required",
		restart_required: true,
		detail: "Restart after contacting private.example.test.",
	});
	mount();
	act(() => button("Review invitation").click());
	const textarea = document.querySelector<HTMLTextAreaElement>("textarea");
	const dialog = document.querySelector('[role="dialog"]');
	if (!textarea || !dialog) throw new Error("acceptance dialog missing");
	act(() => {
		textarea.value = "add-device-restart";
		textarea.dispatchEvent(new Event("input", { bubbles: true }));
	});
	act(() => button("Review invitation", dialog).click());
	await vi.waitFor(() => expect(dialog.textContent).toContain("Direct Projects"));
	act(() => button("Accept invitation", dialog).click());

	await vi.waitFor(() =>
		expect(dialog.textContent).toContain("Restart codemem to finish adding this device."),
	);
	expect(dialog.outerHTML).not.toContain("private.example.test");
	expect(dialog.textContent).not.toContain("Device added.");
	expect(dialog.querySelector("#recipient-invitation-result")).toBe(document.activeElement);
	expect(() => button("Accept invitation", dialog)).toThrow("button missing");
});

it("uses safe fallback result copy after reviewing unavailable optional Project identity names", async () => {
	vi.mocked(api.inspectCoordinatorInvite).mockResolvedValue({
		...projectShareInspection,
		recipient_name: undefined,
		device_name: undefined,
	});
	vi.mocked(api.importCoordinatorInvite).mockResolvedValue({
		status: "accepted",
		type: "team_join",
	});
	mount();
	act(() => button("Review invitation").click());
	const textarea = document.querySelector<HTMLTextAreaElement>("textarea");
	const dialog = document.querySelector('[role="dialog"]');
	if (!textarea || !dialog) throw new Error("acceptance dialog missing");
	act(() => {
		textarea.value = "project-without-names";
		textarea.dispatchEvent(new Event("input", { bubbles: true }));
	});
	act(() => button("Review invitation", dialog).click());
	await vi.waitFor(() => expect(dialog.textContent).toContain("Exact Projects shared directly"));
	const recipientName = dialog.querySelector<HTMLInputElement>("#project-share-recipient-name");
	const deviceName = dialog.querySelector<HTMLInputElement>("#project-share-device-name");
	if (!recipientName || !deviceName) throw new Error("Project identity fields missing");
	expect(recipientName.value).toBe("");
	expect(deviceName.value).toBe("");
	expect(button("Accept Project access", dialog).disabled).toBe(true);
	act(() => {
		recipientName.value = "Reviewed recipient";
		recipientName.dispatchEvent(new Event("input", { bubbles: true }));
		deviceName.value = "Reviewed device";
		deviceName.dispatchEvent(new Event("input", { bubbles: true }));
	});
	act(() => button("Accept Project access", dialog).click());

	await vi.waitFor(() => expect(api.importCoordinatorInvite).toHaveBeenCalledOnce());
	expect(api.importCoordinatorInvite).toHaveBeenCalledWith(
		"project-without-names",
		{
			recipient_name: "Reviewed recipient",
			device_name: "Reviewed device",
		},
		"project_share_invite",
	);
	await vi.waitFor(() =>
		expect(dialog.textContent).toContain("Project setup status could not be confirmed"),
	);
	expect(dialog.textContent).not.toContain("Joined the team");
});

it("keeps the reviewed Project payload available for retry after an acceptance error", async () => {
	const hostileError =
		'Backend failure at /Users/private-user/work/secret-client for ssh://git@private.example.test/secret/client.git (identity_opaque_private_52de04) <img src=x onerror="alert(1)">';
	vi.mocked(api.inspectCoordinatorInvite).mockResolvedValue(projectShareInspection);
	vi.mocked(api.importCoordinatorInvite)
		.mockRejectedValueOnce(new Error(hostileError))
		.mockResolvedValueOnce({
			status: "pending_setup",
			setup_state: "pending_inviter",
			type: "project_share",
		});
	mount();
	act(() => button("Review invitation").click());
	const textarea = document.querySelector<HTMLTextAreaElement>("textarea");
	const dialog = document.querySelector('[role="dialog"]');
	if (!textarea || !dialog) throw new Error("acceptance dialog missing");
	act(() => {
		textarea.value = "retry-project-invite";
		textarea.dispatchEvent(new Event("input", { bubbles: true }));
	});
	act(() => button("Review invitation", dialog).click());
	await vi.waitFor(() => expect(dialog.textContent).toContain("Exact Projects shared directly"));

	act(() => button("Accept Project access", dialog).click());
	await vi.waitFor(() =>
		expect(dialog.querySelector('[role="alert"]')?.textContent).toContain(
			"Unable to accept this Project invitation. Ask the owner to create a new invitation, then try again.",
		),
	);
	expect(dialog.textContent).not.toContain(hostileError);
	expect(dialog.outerHTML).not.toContain("/Users/private-user/work/secret-client");
	expect(dialog.outerHTML).not.toContain("private.example.test");
	expect(dialog.outerHTML).not.toContain("identity_opaque_private_52de04");
	expect(dialog.querySelector("img")).toBeNull();
	expect(dialog.textContent).toContain("Codemem — 41 existing memories");
	expect(button("Accept Project access", dialog).disabled).toBe(false);
	act(() => button("Accept Project access", dialog).click());
	await vi.waitFor(() => expect(api.importCoordinatorInvite).toHaveBeenCalledTimes(2));
	expect(api.importCoordinatorInvite).toHaveBeenNthCalledWith(
		2,
		"retry-project-invite",
		{
			recipient_name: "Brian",
			device_name: "Brian’s Mac",
		},
		"project_share_invite",
	);
});

it.each([
	["invite_expired", "This invitation expired. Ask the owner to create a new invitation."],
	[
		"project_invite_self_acceptance_forbidden",
		"The owner cannot accept this recipient invitation on the owner's device.",
	],
	[
		"device_display_name_invalid",
		"Enter a human-readable device name instead of an internal identifier.",
	],
	[
		"invite_coordinator_url_refused",
		"This invitation points to a coordinator address codemem does not use. Ask the owner for an invitation from an https:// coordinator.",
	],
	[
		"invite_admin_secret_variable_set",
		"CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET is set for codemem, but this device has no saved coordinator address. Unset the variable, restart codemem, then review the invitation again.",
	],
	[
		"recipient_identity_in_use",
		"Another device already uses this Identity. On that device, choose Add a device and accept that invitation here. Then accept this invitation again.",
	],
	[
		"project_sync_enablement_failed",
		"The invitation was accepted, but Project setup could not be enabled because the codemem config is not writable. Make the config writable, then check Sync to finish setup.",
	],
] as const)("shows safe Project invitation guidance for %s", async (code, guidance) => {
	const hostileError = `private backend detail for ${code}`;
	vi.mocked(api.inspectCoordinatorInvite).mockResolvedValue(projectShareInspection);
	vi.mocked(api.importCoordinatorInvite).mockRejectedValue(
		new api.ProjectInviteAcceptanceError(hostileError, code),
	);
	mount();
	act(() => button("Review invitation").click());
	const textarea = document.querySelector<HTMLTextAreaElement>("textarea");
	const dialog = document.querySelector('[role="dialog"]');
	if (!textarea || !dialog) throw new Error("acceptance dialog missing");
	act(() => {
		textarea.value = "project-invite";
		textarea.dispatchEvent(new Event("input", { bubbles: true }));
	});
	act(() => button("Review invitation", dialog).click());
	await vi.waitFor(() => expect(dialog.textContent).toContain("Exact Projects shared directly"));
	act(() => button("Accept Project access", dialog).click());

	await vi.waitFor(() =>
		expect(dialog.querySelector('[role="alert"]')?.textContent).toContain(guidance),
	);
	expect(dialog.textContent).not.toContain(hostileError);
});

it("shows loading, error, and empty states without exposing internal language", async () => {
	let rejectPreview: (cause: Error) => void = () => undefined;
	vi.mocked(api.previewRecipientInvite).mockImplementation(
		() => new Promise((_, reject) => (rejectPreview = reject)),
	);
	mount();
	act(() => button("Invite Team member").click());
	const dialog = document.querySelector('[role="dialog"]');
	if (!dialog) throw new Error("dialog missing");
	act(() => button("Review invitation", dialog).click());
	expect(dialog.querySelector('[role="status"]')?.textContent).toContain("Reviewing invitation");
	rejectPreview(new Error("internal_failure"));
	await vi.waitFor(() =>
		expect(dialog.querySelector('[role="alert"]')?.textContent).toContain(
			"Unable to review this invitation",
		),
	);

	act(() =>
		render(
			<RecipientPolicyInvitations intent={{ ...intent, identities: [], teams: [] }} />,
			document.getElementById("mount") as HTMLElement,
		),
	);
	expect(document.body.textContent).toContain("No active Teams or Identities are available");
	expect(document.body.textContent).not.toMatch(/\b(scope|grant|actor|filter|epoch|cursor)\b/i);
});

it.each([
	[
		"recipient_invite_review_unavailable",
		"The invitation review is unavailable. Ask the owner to create a new invitation.",
	],
	[
		"recipient_invite_intent_mismatch",
		"The invitation details do not match the reviewed access. Ask the owner to create a new invitation.",
	],
	[
		"device_disabled",
		"A coordinator admin turned this device off. Ask them to turn it on, then accept the invitation again.",
	],
	[
		"invite_identity_conflict",
		"This device already belongs to a different Identity. Use a fresh device or ask the owner for the correct invitation.",
	],
	[
		"invite_coordinator_url_refused",
		"This invitation points to a coordinator address codemem does not use. Ask the owner for an invitation from an https:// coordinator.",
	],
	[
		"invite_admin_secret_variable_set",
		"CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET is set for codemem, but this device has no saved coordinator address. Unset the variable, restart codemem, then review the invitation again.",
	],
] as const)("shows contextual guidance for %s", async (code, guidance) => {
	vi.mocked(api.inspectCoordinatorInvite).mockRejectedValue(new Error(code));
	mount();
	act(() => button("Review invitation").click());
	const textarea = document.querySelector<HTMLTextAreaElement>("textarea");
	const dialog = document.querySelector('[role="dialog"]');
	if (!textarea || !dialog) throw new Error("acceptance dialog missing");
	act(() => {
		textarea.value = "safe-invitation";
		textarea.dispatchEvent(new Event("input", { bubbles: true }));
	});
	act(() => button("Review invitation", dialog).click());

	await vi.waitFor(() =>
		expect(dialog.querySelector('[role="alert"]')?.textContent).toContain(guidance),
	);
	expect(dialog.textContent).not.toContain(code);
});

it("uses the shared labelled close-button structure", verifiesCloseButtonStructure);

it("moves focus to the heading and restores it after Radix keyboard close", () => {
	mount();
	const trigger = button("Add a device");
	trigger.focus();
	act(() => trigger.click());
	const props = dialogSpy.mock.calls.at(-1)?.[0] as {
		onCloseAutoFocus: (event: Event) => void;
		onOpenAutoFocus: (event: Event) => void;
		onOpenChange: (open: boolean) => void;
	};
	const event = new Event("focus", { cancelable: true });
	props.onOpenAutoFocus(event);
	expect(event.defaultPrevented).toBe(true);
	expect(document.activeElement).toBe(document.getElementById("recipient-invitation-title"));

	act(() => props.onOpenChange(false));
	expect(document.querySelector('[role="dialog"]')).toBeNull();
	props.onCloseAutoFocus(event);
	expect(document.activeElement).toBe(trigger);
});

async function reviewInvitationCode(code: string): Promise<Element> {
	mount();
	act(() => button("Review invitation").click());
	const textarea = document.querySelector<HTMLTextAreaElement>("textarea");
	if (!textarea) throw new Error("textarea missing");
	act(() => {
		textarea.value = code;
		textarea.dispatchEvent(new Event("input", { bubbles: true }));
	});
	const dialog = document.querySelector('[role="dialog"]');
	if (!dialog) throw new Error("dialog missing");
	act(() => button("Review invitation", dialog).click());
	await vi.waitFor(() => expect(dialog.querySelector('[role="status"]')?.textContent).toBeTruthy());
	return dialog;
}

it("keeps direct Project sharing on its own journey", () => {
	mount();
	act(() => button("Share exact Projects").click());
	expect(openProjectShare).toHaveBeenCalledOnce();
});

async function acceptanceResult(): Promise<HTMLElement> {
	await vi.waitFor(() =>
		expect(document.getElementById("recipient-invitation-result")).not.toBeNull(),
	);
	return document.getElementById("recipient-invitation-result") as HTMLElement;
}

it("accepts an older connection-only code and says it shares nothing", async () => {
	// Arrange
	vi.mocked(api.inspectCoordinatorInvite).mockResolvedValue({ kind: "legacy_team_invite" });
	vi.mocked(api.importCoordinatorInvite).mockResolvedValue({ status: "joined", type: "team_join" });
	const dialog = await reviewInvitationCode("older-code");
	expect(dialog.textContent).toContain(
		"This older code only connects this device to a coordinator. It shares no Projects and adds you to no Team.",
	);

	// Act
	await act(async () => button("Accept invitation", dialog).click());

	// Assert
	const result = await acceptanceResult();
	expect(api.importCoordinatorInvite).toHaveBeenCalledWith("older-code", {}, "legacy_team_invite");
	expect(document.getElementById("recipient-invitation-title")?.textContent).toBe(
		"Device connected",
	);
	expect(result.textContent).toContain("Nothing was shared, and you were not added to a Team.");
	expect(document.querySelector('[role="dialog"]')?.textContent).not.toMatch(
		/Advanced|legacy|enrollment/,
	);
});

it.each([
	{
		invite: { kind: "legacy_team_invite" as const },
		accept: "Accept invitation",
		result: "recipient-invitation-result",
	},
	{
		invite: projectShareInspection,
		accept: "Accept Project access",
		result: "project-share-invitation-result",
	},
])(
	"says when accepting a $invite.kind removed the saved admin secret",
	async ({ invite, accept, result }) => {
		// Arrange
		vi.mocked(api.inspectCoordinatorInvite).mockResolvedValue(invite);
		vi.mocked(api.importCoordinatorInvite).mockResolvedValue({
			status: "joined",
			admin_secret_removed: true,
		});
		const dialog = await reviewInvitationCode("code");
		await vi.waitFor(() => button(accept, dialog));

		// Act
		await act(async () => button(accept, dialog).click());

		// Assert
		await vi.waitFor(() => expect(document.getElementById(result)).not.toBeNull());
		expect(dialog.textContent).toContain("The saved admin secret was removed");
	},
);

it("names the next step when an older code can't be accepted and keeps retry available", async () => {
	// Arrange: the coordinator became unreachable after the review.
	vi.mocked(api.inspectCoordinatorInvite).mockResolvedValue({ kind: "legacy_team_invite" });
	vi.mocked(api.importCoordinatorInvite).mockRejectedValue(new Error("fetch failed"));
	const dialog = await reviewInvitationCode("older-code");

	// Act
	await act(async () => button("Accept invitation", dialog).click());

	// Assert
	await vi.waitFor(() =>
		expect(document.querySelector('[role="alert"]')?.textContent).toBe(
			"This device was not connected. Check that it can reach the coordinator and accept again, or ask for a new code.",
		),
	);
	expect(button("Accept invitation", dialog).disabled).toBe(false);
});

it("reports an older code that waits for an admin's approval", async () => {
	vi.mocked(api.inspectCoordinatorInvite).mockResolvedValue({ kind: "legacy_team_invite" });
	vi.mocked(api.importCoordinatorInvite).mockResolvedValue({ status: "pending" });
	const dialog = await reviewInvitationCode("older-code");

	await act(async () => button("Accept invitation", dialog).click());

	const result = await acceptanceResult();
	expect(document.getElementById("recipient-invitation-title")?.textContent).toBe(
		"Join request sent",
	);
	expect(result.textContent).toContain("A coordinator admin must approve this device.");
});

it("routes a pairing code to Devices without enabling invitation acceptance", async () => {
	vi.mocked(api.inspectCoordinatorInvite).mockResolvedValue({
		kind: "pair",
		device_id: "peer",
		fingerprint: "fingerprint",
		addresses: ["http://peer.example.test"],
	});
	const dialog = await reviewInvitationCode("pairing");

	expect(dialog.querySelector('[role="status"]')?.textContent).toBe(
		"This is a device pairing code. Review it in Devices before trusting that device.",
	);
	expect(dialog.textContent).not.toMatch(/Open Advanced|legacy invitation/);
	expect(
		Array.from(dialog.querySelectorAll("button")).some(
			(item) => !item.disabled && item.textContent?.startsWith("Accept"),
		),
	).toBe(false);
	act(() => button("Review in Devices", dialog).click());
	expect(takePendingPairingCode()).toBe("pairing");
	expect(window.location.hash).toBe("#devices");
	expect(document.querySelector('[role="dialog"]')).toBeNull();
	expect(api.importCoordinatorInvite).not.toHaveBeenCalled();
});

function verifiesCloseButtonStructure() {
	mount();
	act(() => button("Review invitation").click());
	const dialog = document.querySelector('[role="dialog"]');
	const closeButton = dialog?.querySelector<HTMLButtonElement>(".modal-close-button");
	if (!closeButton) throw new Error("shared close button missing");
	expect(closeButton.getAttribute("aria-label")).toBe("Close invitation");
	expect(closeButton.querySelector("svg.modal-close-button-icon path")?.getAttribute("d")).toBe(
		"M18 6 6 18M6 6l12 12",
	);
	expect(closeButton.querySelector(".modal-close-button-label")?.textContent).toBe("Close");
	expect(closeButton.textContent).not.toContain("×");
}

it("opens the Team invitation creator when another screen requests it before Sharing mounts", () => {
	requestInvitationCreate("team_member");

	mount();

	const dialog = document.querySelector('[role="dialog"]');
	expect(dialog?.querySelector("#recipient-invitation-title")?.textContent).toBe(
		"Create invitation",
	);
	expect(dialog?.querySelector("#recipient-invitation-target")).not.toBeNull();
});

it("opens the invitation creator when requested after Sharing has mounted", () => {
	mount();

	act(() => requestInvitationCreate("add_device"));

	expect(document.querySelector("#recipient-invitation-title")?.textContent).toBe(
		"Create invitation",
	);
});

it("stays on the landing when there is no Team to invite to", () => {
	mount({ ...intent, teams: [] });

	act(() => requestInvitationCreate("team_member"));

	expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it("uses the exact Team selected in Add people", () => {
	mount({
		...intent,
		teams: [...intent.teams, { ...intent.teams[0], teamId: "team-two", displayName: "Team Two" }],
	});

	act(() => requestInvitationCreate("team_member", { teamId: "team-two" }));

	expect(document.querySelector<HTMLSelectElement>("#recipient-invitation-target")?.value).toBe(
		"team-two",
	);
});

it("doesn't open a late dialog when the Add people handoff no longer has a listener", () => {
	requestInvitationCreate("team_member", { teamId: "team-one" });

	mount();

	expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it.each([false, true])(
	"requires a Team choice when Add people did not supply one (%s missing)",
	(missing) => {
		mount();

		act(() => requestInvitationCreate("team_member", missing ? { teamId: "missing-team" } : {}));

		const dialog = document.querySelector('[role="dialog"]');
		expect(dialog?.querySelector<HTMLSelectElement>("#recipient-invitation-target")?.value).toBe(
			"",
		);
		expect(dialog && button("Review invitation", dialog).disabled).toBe(true);
		expect(api.previewRecipientInvite).not.toHaveBeenCalled();
	},
);

it.each([true, false])(
	"tells the sender what follows acceptance when an admin adds access: %s",
	async (adminAddsAccess) => {
		vi.mocked(api.previewRecipientInvite).mockResolvedValue({
			kind: "team_member",
			preview: teamPreview,
			admin_adds_access: adminAddsAccess,
		});
		mount();
		act(() => button("Invite Team member").click());
		const dialog = document.querySelector('[role="dialog"]');
		if (!dialog) throw new Error("dialog missing");
		act(() => button("Review invitation", dialog).click());

		await vi.waitFor(() => expect(dialog.textContent).toContain("Team members also get"));

		expect(dialog.textContent?.includes("gives no access by itself")).toBe(adminAddsAccess);
		const notes = dialog.querySelector('[role="note"]')?.parentElement?.firstElementChild;
		expect(notes?.getAttribute("role") === "note").toBe(adminAddsAccess);
		expect(dialog.textContent?.includes("No other Projects will be shared")).toBe(!adminAddsAccess);
		expect(dialog.textContent?.includes("Spaces")).toBe(adminAddsAccess);
		const status = dialog.querySelector('[role="status"]');
		expect([status?.textContent, status?.className]).toEqual(["Review ready.", "sr-only"]);
		expect(dialog.textContent).not.toContain("If an admin manages access");
	},
);

/** Reviews a Team invitation before creating it, and gives the dialog. */
async function reviewTeam(result: Partial<Awaited<ReturnType<typeof api.previewRecipientInvite>>>) {
	vi.mocked(api.previewRecipientInvite).mockResolvedValue({
		kind: "team_member",
		preview: teamPreview,
		admin_adds_access: true,
		...result,
	});
	mount();
	act(() => button("Invite Team member").click());
	const dialog = document.querySelector('[role="dialog"]');
	if (!dialog) throw new Error("dialog missing");
	act(() => button("Review invitation", dialog).click());
	await vi.waitFor(() => expect(dialog.textContent).toContain("Team members also get"));
	return dialog;
}

it("lists the Projects of the Team's Spaces for the sender", async () => {
	const dialog = await reviewTeam({
		team_spaces: [
			{ space_id: "space-a", name: escapedName, projects: ["api", "we\u200Bb"] },
			{ space_id: "space-b", name: "Design", projects: [] },
		],
	});

	expect(dialog.textContent).toContain(`Projects shared with ${escapedName} directly`);
	expect(dialog.textContent).toContain("Projects in Spaces shared with this Team");
	expect(dialog.textContent).toContain(`${escapedName}"api""we\\u200bb"`);
	expect(dialog.textContent).toContain("DesignNo Projects in this Space.");
	expect(dialog.textContent).toContain("shared with the Team or added to its Spaces later");
	expect(dialog.textContent).not.toContain("couldn’t read");
	expect(dialog.textContent).not.toContain("No other Projects");
	expect(dialog.querySelector("img")).toBeNull();
	expect(button("Create invitation", dialog).disabled).toBe(false);
});

it("says when the Team has no Spaces", async () => {
	const dialog = await reviewTeam({ team_spaces: [] });

	expect(dialog.textContent).toContain("No Spaces are shared with this Team.");
	expect(dialog.textContent).not.toContain("couldn’t read");
});

it.each([true, false])(
	"says when the Projects of the Team's Spaces can't be read, admin adds access: %s",
	async (adminAddsAccess) => {
		const dialog = await reviewTeam({ admin_adds_access: adminAddsAccess, team_spaces: null });

		expect(dialog.textContent).toContain(
			"codemem couldn’t read which Projects are in Spaces shared with this Team.",
		);
		expect(dialog.textContent).not.toContain("No other Projects");
		expect(dialog.textContent).not.toContain("No Spaces are shared");
		expect(button("Create invitation", dialog).disabled).toBe(false);
	},
);

it("doesn't promise the invited person access on acceptance", async () => {
	vi.mocked(api.inspectCoordinatorInvite).mockResolvedValue({
		kind: "team_member",
		recipient_name: "Local Identity",
		device_name: "Work Laptop",
		onboarding: teamPreview,
	});
	vi.mocked(api.importCoordinatorInvite).mockResolvedValue({ status: "accepted" });
	mount();
	act(() => button("Review invitation").click());
	const textarea = document.querySelector<HTMLTextAreaElement>("textarea");
	const dialog = document.querySelector('[role="dialog"]');
	if (!textarea || !dialog) throw new Error("dialog missing");
	act(() => {
		textarea.value = "team-member-invite";
		textarea.dispatchEvent(new Event("input", { bubbles: true }));
	});
	act(() => button("Review invitation", dialog).click());
	await vi.waitFor(() =>
		expect(dialog.textContent).toContain("Accepting may not give you access right away"),
	);

	act(() => button("Accept invitation", dialog).click());

	await vi.waitFor(() =>
		expect(dialog.textContent).toContain("Then the admin adds you to the Team."),
	);
});
