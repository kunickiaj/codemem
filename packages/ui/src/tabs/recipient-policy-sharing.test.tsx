/// <reference types="vite/client" />
import { type ComponentChildren, render } from "preact";
import { useEffect, useRef } from "preact/hooks";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import html from "../../static/index.html?raw";

const openManagement = vi.hoisted(() => vi.fn());

// Account integration is covered with the real child in my-account-sharing.test.tsx.
vi.mock("./my-account", () => ({ MyAccount: () => null }));

vi.mock("../components/primitives/radix-dialog", () => ({
	RadixDialog: ({
		ariaDescribedby,
		ariaLabelledby,
		children,
		contentClassName,
		contentId,
		onCloseAutoFocus,
		onOpenAutoFocus,
		open,
	}: {
		ariaDescribedby?: string;
		ariaLabelledby?: string;
		children?: ComponentChildren;
		contentClassName?: string;
		contentId: string;
		onCloseAutoFocus?: (event: { preventDefault: () => void }) => void;
		onOpenAutoFocus?: (event: { preventDefault: () => void }) => void;
		open: boolean;
	}) => {
		const wasOpen = useRef(false);
		useEffect(() => {
			const event = { preventDefault: () => undefined };
			if (open && !wasOpen.current) onOpenAutoFocus?.(event);
			if (!open && wasOpen.current) onCloseAutoFocus?.(event);
			wasOpen.current = open;
		}, [onCloseAutoFocus, onOpenAutoFocus, open]);
		return open ? (
			<div
				aria-describedby={ariaDescribedby}
				aria-labelledby={ariaLabelledby}
				className={contentClassName}
				id={contentId}
				role="dialog"
			>
				{children}
			</div>
		) : null;
	},
}));

vi.mock("./recipient-policy-management", async (importOriginal) => {
	const original = await importOriginal<typeof import("./recipient-policy-management")>();
	return { ...original, openRecipientPolicyManagement: openManagement };
});

import { ADOPTED_TEAM_SETUP } from "../lib/adopted-group";
import type {
	DeviceIdentityInventoryV1,
	LegacyTeamSetupSummaryResponseV1,
	RecipientPolicyIntentGraphV1,
} from "../lib/api/sync";
import { RecipientPolicyTeamRenameApiError } from "../lib/api/sync";
import type { ReceivedProjectActions } from "./received-project-on-this-device";
import type { RecipientPolicyManagementProject } from "./recipient-policy-management";
import type { ReceivedProjectShare } from "./recipient-policy-projects";
import { mountRecipientPolicySharing, requestSharingNavigation } from "./recipient-policy-sharing";
import { deriveTeamSyncPrimaryStatus } from "./sync/view-model";

const projects: RecipientPolicyManagementProject[] = [
	{ canonicalProjectIdentity: "project-codemem", displayName: "Codemem", existingMemoryCount: 40 },
	{ canonicalProjectIdentity: "project-api", displayName: "API", existingMemoryCount: 12 },
	{ canonicalProjectIdentity: "project-tools", displayName: "Tools", existingMemoryCount: 7 },
];

function intent(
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
			{
				version: 1,
				identityId: "identity-brian",
				displayName: "Brian",
				kind: "work",
				verification: "local",
				status: "active",
				mergedIntoIdentityId: null,
			},
		],
		teams: [
			{ version: 1, teamId: "team-example", displayName: "ExampleCo", status: "active" },
			{ version: 1, teamId: "team-old", displayName: "Old Team", status: "archived" },
		],
		teamMemberships: [
			{
				version: 1,
				teamId: "team-example",
				identityId: "identity-adam",
				role: "admin",
				status: "active",
			},
			{
				version: 1,
				teamId: "team-example",
				identityId: "identity-brian",
				role: "member",
				status: "active",
			},
		],
		identityDevices: [
			{
				version: 1,
				identityId: "identity-adam",
				deviceId: "device-adam-1",
				displayName: "Adam’s Mac",
				status: "active",
			},
			{
				version: 1,
				identityId: "identity-adam",
				deviceId: "device-adam-old",
				displayName: "Old Mac",
				status: "revoked",
			},
			{
				version: 1,
				identityId: "identity-brian",
				deviceId: "device-brian-1",
				displayName: "Brian’s PC",
				status: "active",
			},
		],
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
				canonicalProjectIdentity: "project-api",
				recipientKind: "identity",
				identityId: "identity-adam",
				intentSource: "user",
				policyRevision: "two",
				status: "active",
			},
			{
				version: 1,
				canonicalProjectIdentity: "project-tools",
				recipientKind: "identity",
				identityId: "identity-brian",
				intentSource: "user",
				policyRevision: "three",
				status: "active",
			},
			{
				version: 1,
				canonicalProjectIdentity: "project-api",
				recipientKind: "team",
				teamId: "team-example",
				intentSource: "user",
				policyRevision: "four",
				status: "revoked",
			},
		],
		...overrides,
	};
}

function mount(
	graph = intent(),
	options: Parameters<typeof mountRecipientPolicySharing>[3] = {},
	projectInventory = projects,
) {
	const element = document.getElementById("mount");
	if (!element) throw new Error("mount missing");
	act(() => mountRecipientPolicySharing(element, projectInventory, graph, options));
}

function tab(label: string): HTMLButtonElement {
	const match = [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((button) =>
		button.textContent?.startsWith(label),
	);
	if (!match) throw new Error(`tab missing: ${label}`);
	return match;
}

function clickTab(label: string) {
	act(() => tab(label).click());
}

function visiblePanel(): HTMLElement {
	const panel = [...document.querySelectorAll<HTMLElement>('[role="tabpanel"]')].find(
		(item) => !item.hidden,
	);
	if (!panel) throw new Error("visible panel missing");
	return panel;
}

function setupSharingMount(): void {
	document.body.innerHTML = '<div id="mount"></div>';
}

function cleanupSharingMount(): void {
	const element = document.getElementById("mount");
	if (element) act(() => render(null, element));
	openManagement.mockReset();
	document.body.innerHTML = "";
}

describe("Add people invitation handoff", () => {
	beforeEach(() => {
		setupSharingMount();
		const routes: Record<string, unknown> = {
			"/api/sync/team-access/team-example": {
				managed: true,
				takesReviewedOnly: false,
				people: [],
				devices: [],
				withoutOwner: [],
			},
			"/api/sync/team-access/team-example/copy": { team: null },
			"/api/sync/space-placement": { spaces: [], localLabel: "Only me", localProjects: [] },
			"/api/sync/space-access": {
				spaces: [{ groupId: "group-a", spaceId: "notes", name: "Notes" }],
			},
			"/api/sync/space-access/group-a/notes": {
				revision: 1,
				inventory: "keys",
				people: [],
				devices: [],
				teams: [],
			},
		};
		vi.stubGlobal(
			"fetch",
			vi.fn(async (path: string) => {
				return path in routes ? Response.json(routes[path]) : new Response(null, { status: 404 });
			}),
		);
	});

	afterEach(() => {
		cleanupSharingMount();
		vi.unstubAllGlobals();
	});

	async function choose(label: string, within: ParentNode = document) {
		await vi.waitFor(() => {
			const button = [...within.querySelectorAll("button")].find(
				(item) => (item.getAttribute("aria-label") ?? item.textContent) === label,
			);
			if (!button) throw new Error(`Missing button: ${label}`);
			act(() => button.click());
		});
	}

	it.each([
		{ trigger: "People and devices in ExampleCo", expectedTeam: "team-example" },
		{ trigger: "Change access to Notes", expectedTeam: "" },
	])("opens today's invitation dialog from $trigger", async ({ trigger, expectedTeam }) => {
		const original = intent();
		const otherTeam = { ...original.teams[0], teamId: "another-team", displayName: "Another Team" };
		mount(intent({ teams: [otherTeam, ...original.teams] }));
		await choose(trigger);
		await choose("Add people");
		const access = document.querySelector('[role="dialog"]');
		if (!access) throw new Error("Missing access dialog");
		await choose("Invite a teammate", access);

		await vi.waitFor(() => {
			const target = document.querySelector<HTMLSelectElement>("#recipient-invitation-target");
			expect(target?.value).toBe(expectedTeam);
		});
		expect(access.isConnected).toBe(false);
		expect(tab("Invitations").getAttribute("aria-selected")).toBe("true");
	});
});

function rendersReceivedProjectSources(): void {
	mount(intent(), {
		received: [
			{
				canonicalProjectIdentity: "git:received-api",
				displayName: "Received API",
				existingMemoryCount: 2,
				latestSessionAt: "2026-07-25T12:00:00.000Z",
				originDevices: [
					{ deviceId: "device-a", displayName: "Work Laptop" },
					{ deviceId: "device-b", displayName: "Desk Computer" },
					{ deviceId: "device-c", displayName: null },
					{ deviceId: "device-a", displayName: "Work Laptop" },
				],
				onThisDevice: null,
			},
			{
				canonicalProjectIdentity: "git:received-tools",
				displayName: "Received Tools",
				existingMemoryCount: 1,
				latestSessionAt: null,
				originDevices: [{ deviceId: "private-device-id", displayName: null }],
				onThisDevice: null,
			},
			{
				canonicalProjectIdentity: "git:received-private",
				displayName: "Received Private",
				existingMemoryCount: 3,
				latestSessionAt: null,
				originDevices: [
					{ deviceId: "private-device-a", displayName: null },
					{ deviceId: "private-device-b", displayName: null },
				],
				onThisDevice: null,
			},
			{
				canonicalProjectIdentity: "git:received-legacy",
				displayName: "Received Legacy",
				existingMemoryCount: 1,
				latestSessionAt: null,
				originDevices: [],
				onThisDevice: null,
			},
		],
	});
	clickTab("From other devices");
	const text = visiblePanel().textContent ?? "";
	expect(text).toContain("Received API");
	expect(text).toContain("Work Laptop · Desk Computer · +1");
	expect(text).toContain("Received Tools");
	expect(text).toContain("1");
	expect(text).toContain("Unknown device");
	expect(text).toContain("2 unknown devices");
	expect(text).not.toContain("0 unknown devices");
	expect(text).not.toContain("device-a");
	expect(text).not.toContain("device-c");
	expect(text).not.toContain("private-device-id");
	expect(text).not.toContain("private-device-a");
	expect(text).not.toContain("private-device-b");
	expect(text).toContain("No recent sessions");
	const search = visiblePanel().querySelector<HTMLInputElement>('input[type="search"]');
	if (!search) throw new Error("received-project search missing");
	act(() => {
		search.value = "tools";
		search.dispatchEvent(new Event("input", { bubbles: true }));
	});
	expect(visiblePanel().textContent).not.toContain("Received API");
	expect(visiblePanel().textContent).toContain("Received Tools");
}

describe("received project sources", () => {
	beforeEach(setupSharingMount);
	afterEach(cleanupSharingMount);
	it(
		"counts distinct unresolved origins without showing raw identifiers",
		rendersReceivedProjectSources,
	);
});

function receivedShare(stoppedAt: string | null | "not-own-boundary"): ReceivedProjectShare {
	return {
		canonicalProjectIdentity: "git:example/atlas",
		displayName: "Atlas",
		existingMemoryCount: 12,
		latestSessionAt: null,
		originDevices: [{ deviceId: "device-a", displayName: "Work Laptop" }],
		onThisDevice: stoppedAt === "not-own-boundary" ? null : { stoppedAt },
	};
}

function receivedActions(overrides: Partial<ReceivedProjectActions> = {}): ReceivedProjectActions {
	return {
		stop: vi.fn().mockResolvedValue({}),
		resume: vi.fn().mockResolvedValue({}),
		confirmStop: vi.fn().mockResolvedValue(true),
		...overrides,
	};
}

function onThisDeviceButton(): HTMLButtonElement {
	const button = visiblePanel().querySelector<HTMLButtonElement>(
		'[data-label="On this device"] button',
	);
	if (!button) throw new Error("On this device button missing");
	return button;
}

async function clickOnThisDevice(): Promise<void> {
	await act(async () => {
		onThisDeviceButton().click();
	});
}

describe("stopping a received Project on this device", () => {
	beforeEach(setupSharingMount);
	afterEach(cleanupSharingMount);

	it("stops receiving after confirmation and reloads", async () => {
		// Arrange
		const actions = receivedActions();
		const onReceivedChanged = vi.fn();
		mount(intent(), {
			received: [receivedShare(null)],
			receivedActions: actions,
			onReceivedChanged,
		});
		clickTab("From other devices");

		// Act
		await clickOnThisDevice();

		// Assert
		expect(actions.confirmStop).toHaveBeenCalledOnce();
		expect(actions.stop).toHaveBeenCalledWith("git:example/atlas");
		expect(onReceivedChanged).toHaveBeenCalledOnce();
	});

	it("does nothing when the confirmation is cancelled", async () => {
		const actions = receivedActions({ confirmStop: vi.fn().mockResolvedValue(false) });
		mount(intent(), { received: [receivedShare(null)], receivedActions: actions });
		clickTab("From other devices");

		await clickOnThisDevice();

		expect(actions.stop).not.toHaveBeenCalled();
	});

	it("resumes a stopped Project without asking", async () => {
		const actions = receivedActions();
		mount(intent(), {
			received: [receivedShare("2026-11-18T10:00:00.000Z")],
			receivedActions: actions,
		});
		clickTab("From other devices");

		const label = onThisDeviceButton().textContent;
		await clickOnThisDevice();

		expect(visiblePanel().querySelector('[data-label="On this device"]')?.textContent).toContain(
			"Stopped",
		);
		expect(label).toBe("Resume");
		expect(actions.confirmStop).not.toHaveBeenCalled();
		expect(actions.resume).toHaveBeenCalledWith("git:example/atlas");
	});

	it("explains a refusal and says nothing changed", async () => {
		const actions = receivedActions({
			stop: vi.fn().mockRejectedValue(new Error("project_not_on_own_boundary")),
		});
		mount(intent(), { received: [receivedShare(null)], receivedActions: actions });
		clickTab("From other devices");

		await clickOnThisDevice();

		expect(visiblePanel().querySelector('[role="alert"]')?.textContent).toBe(
			"Atlas was shared as part of a group of Projects, so this device can't stop receiving it on its own. Nothing changed.",
		);
	});

	it("shows the state without a switch for a Project shared as part of a group", () => {
		mount(intent(), { received: [receivedShare("not-own-boundary")] });
		clickTab("From other devices");

		const cell = visiblePanel().querySelector('[data-label="On this device"]');

		expect(cell?.textContent).toBe("Receiving");
		expect(cell?.querySelector("button")).toBeNull();
	});
});

function groupShareNote(): string | null {
	return (
		visiblePanel().querySelector(".recipient-policy-sharing-received-note")?.textContent ?? null
	);
}

describe("received Projects shared as part of a group", () => {
	beforeEach(setupSharingMount);
	afterEach(cleanupSharingMount);

	it.each([
		[
			"one of two Projects",
			[receivedShare("not-own-boundary"), { ...receivedShare(null), displayName: "Borealis" }],
			"1 Project was shared as part of a group of Projects. This device can't stop receiving it one at a time.",
		],
		[
			"every Project",
			[
				receivedShare("not-own-boundary"),
				{ ...receivedShare("not-own-boundary"), canonicalProjectIdentity: "git:example/b" },
			],
			"All 2 Projects were shared as part of a group of Projects. This device can't stop receiving them one at a time.",
		],
	])("explains once why %s has no switch", (_label, received, expected) => {
		mount(intent(), { received });
		clickTab("From other devices");

		expect(groupShareNote()).toBe(expected);
	});

	it("shows no note when every Project can be stopped here", () => {
		mount(intent(), { received: [receivedShare(null)] });
		clickTab("From other devices");

		expect(groupShareNote()).toBeNull();
	});

	it("shows the readable name with its path and finds the Project by either name", () => {
		const share = {
			...receivedShare(null),
			displayName: "/Users/sam/work/points-tracker",
			heading: { title: "points-tracker", signal: "~/work/points-tracker" },
		};
		mount(intent(), { received: [share, { ...receivedShare(null), displayName: "Borealis" }] });
		clickTab("From other devices");
		const firstCell = () => visiblePanel().querySelector("tbody tr td");

		expect(firstCell()?.querySelector("strong")?.textContent).toBe("points-tracker");
		expect(
			firstCell()?.querySelector(".recipient-policy-sharing-received-signal")?.textContent,
		).toBe("~/work/points-tracker");
		for (const query of ["points", "/users/sam"]) {
			const search = visiblePanel().querySelector<HTMLInputElement>('input[type="search"]');
			act(() => {
				if (!search) throw new Error("received-project search missing");
				search.value = query;
				search.dispatchEvent(new Event("input", { bubbles: true }));
			});
			expect(visiblePanel().querySelectorAll("tbody tr")).toHaveLength(1);
			expect(firstCell()?.querySelector("strong")?.textContent).toBe("points-tracker");
		}
	});

	it("keeps the exact last session time on a one-line relative label", () => {
		const latestSessionAt = "2026-07-25T12:00:00.000Z";
		mount(intent(), { received: [{ ...receivedShare(null), latestSessionAt }] });
		clickTab("From other devices");

		const time = visiblePanel().querySelector('[data-label="Last session"] time');

		expect(time?.getAttribute("datetime")).toBe(latestSessionAt);
		expect(time?.getAttribute("title")).toBe(new Date(latestSessionAt).toLocaleString());
		expect(time?.textContent).not.toBe(new Date(latestSessionAt).toLocaleString());
	});
});

function registerRecipientFocusedSharingLifecycle(): void {
	beforeEach(setupSharingMount);
	afterEach(cleanupSharingMount);
}

function testRecipientFocusedNavigation() {
	registerRecipientFocusedSharingLifecycle();

	it("renders all four accessible views and recipient-aware invitation controls", () => {
		mount();
		expect(document.querySelector('[role="tablist"]')?.getAttribute("aria-label")).toBe(
			"Sharing views",
		);
		expect([...document.querySelectorAll('[role="tab"]')].map((item) => item.textContent)).toEqual([
			"Teams 1",
			"Identities 2",
			"From other devices 0",
			"Invitations",
		]);
		expect(tab("Teams").getAttribute("aria-controls")).toBe("recipient-policy-sharing-panel-teams");
		expect(tab("Teams").getAttribute("aria-selected")).toBe("true");

		clickTab("Identities");
		expect(visiblePanel().textContent).toContain("Local identity");
		clickTab("From other devices");
		expect(visiblePanel().getAttribute("tabindex")).toBe("0");
		expect(visiblePanel().textContent).toContain("No projects from other devices yet");
		clickTab("Invitations");
		expect(visiblePanel().textContent).toContain("Invite a teammate");
		expect(visiblePanel().textContent).toContain("Add a device");
		expect(visiblePanel().textContent).toContain("Project invitations paused…");
		expect(visiblePanel().textContent).not.toContain("Older invite codes");
	});

	it("selects Teams when the first successfully loaded intent has active Teams", () => {
		mount(intent({ teams: [] }), { loading: true });
		expect(tab("Identities").getAttribute("aria-selected")).toBe("true");

		mount(intent(), { loading: false });
		expect(tab("Teams").getAttribute("aria-selected")).toBe("true");

		clickTab("Identities");
		mount(intent(), { loading: false });
		expect(tab("Identities").getAttribute("aria-selected")).toBe("true");
	});

	it("opens Teams for canonical navigation from Devices", () => {
		mount();
		clickTab("From other devices");

		act(() => {
			window.dispatchEvent(new CustomEvent("codemem:navigate-sharing", { detail: "teams" }));
		});

		expect(tab("Teams").getAttribute("aria-selected")).toBe("true");
	});

	it("keeps a Teams request made before Sharing mounts", () => {
		requestSharingNavigation("teams");
		mount(intent({ teams: [] }));

		expect(tab("Teams").getAttribute("aria-selected")).toBe("true");
	});

	it("keeps a requested Teams tab through the initial loading transition", () => {
		requestSharingNavigation("teams");
		mount(intent({ teams: [] }), { loading: true });
		expect(tab("Teams").getAttribute("aria-selected")).toBe("true");

		mount(intent({ teams: [] }), { loading: false });
		expect(tab("Teams").getAttribute("aria-selected")).toBe("true");
	});
	it("keeps a clicked tab when the first successful load supplies Teams", () => {
		mount(intent({ teams: [] }), { loading: true });
		act(() => document.getElementById("recipient-policy-sharing-tab-invitations")?.click());
		mount(intent(), { loading: false });
		expect(
			document
				.getElementById("recipient-policy-sharing-tab-invitations")
				?.getAttribute("aria-selected"),
		).toBe("true");
	});

	it("discloses when device setup attention cannot be loaded", () => {
		mount(intent(), {
			deviceInventory: {
				version: 1,
				items: [
					{
						version: 1,
						deviceId: "stale-device",
						evidenceDeviceIds: ["stale-device"],
						displayName: "Stale Device",
						state: "setup_required",
						identityId: null,
						suggestedIdentityId: null,
						validatedFingerprint: null,
						isLocal: false,
						sources: ["sync_peer"],
						conflictCodes: [],
					},
				],
				coordinatorEvidence: { availability: "available", safeErrorCode: null },
				truncated: false,
			},
			deviceInventoryUnavailable: true,
		});

		expect(document.querySelector('[role="status"]')?.textContent).toContain(
			"Device Identity information is unavailable",
		);
		expect(document.body.textContent).toContain("Manage projects");
		expect(document.getElementById("sharing-device-setup-heading")).toBeNull();
		expect(document.body.textContent).not.toContain("Identity setup needed");
		expect(document.body.textContent).not.toContain("Review Devices");
	});
}

describe("recipient-focused Sharing navigation", testRecipientFocusedNavigation);

function testRecipientFocusedSetupAndKeyboard() {
	registerRecipientFocusedSharingLifecycle();

	it("counts only the same nonconfigured inventory states that Devices sends to setup", () => {
		const item = (
			deviceId: string,
			state: "configured" | "setup_required" | "pairing_required",
		) => ({
			version: 1 as const,
			deviceId,
			evidenceDeviceIds: [deviceId],
			displayName: deviceId,
			state,
			identityId: state === "configured" ? "identity-adam" : null,
			suggestedIdentityId: null,
			validatedFingerprint: null,
			isLocal: false,
			sources: ["sync_peer" as const],
			conflictCodes: [],
		});
		const onReviewDevices = vi.fn();
		mount(intent(), {
			deviceInventory: {
				version: 1,
				items: [
					item("configured", "configured"),
					item("setup", "setup_required"),
					item("pair", "pairing_required"),
				],
				coordinatorEvidence: { availability: "available", safeErrorCode: null },
				truncated: false,
			},
			onReviewDevices,
		});
		expect(
			document.getElementById("sharing-device-setup-heading")?.parentElement?.textContent,
		).toContain("2 devices need");
		act(() =>
			(
				[...document.querySelectorAll<HTMLButtonElement>("button")].find(
					(button) => button.textContent === "Review devices",
				) as HTMLButtonElement
			).click(),
		);
		expect(onReviewDevices).toHaveBeenCalledWith("setup");
		act(() => tab("Identities").click());
		const adam = [...visiblePanel().querySelectorAll("article")].find(
			(card) => card.querySelector("h3")?.textContent === "Adam",
		);
		expect(adam?.textContent).toContain("Devices · 2");
		expect(adam?.textContent).toContain("configured");
	});

	it("supports automatic keyboard tab activation, wraparound, Home, End, and focus", () => {
		mount();
		const teams = tab("Teams");
		teams.focus();

		act(() => {
			teams.dispatchEvent(
				new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "ArrowRight" }),
			);
		});
		expect(document.activeElement).toBe(tab("Identities"));
		expect(tab("Identities").getAttribute("aria-selected")).toBe("true");

		act(() => {
			tab("Identities").dispatchEvent(
				new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "End" }),
			);
		});
		expect(document.activeElement).toBe(tab("Invitations"));

		act(() => {
			tab("Invitations").dispatchEvent(
				new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "ArrowRight" }),
			);
		});
		expect(document.activeElement).toBe(tab("Teams"));

		act(() => {
			tab("Teams").dispatchEvent(
				new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "ArrowLeft" }),
			);
		});
		expect(document.activeElement).toBe(tab("Invitations"));

		act(() => {
			tab("Invitations").dispatchEvent(
				new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Home" }),
			);
		});
		expect(document.activeElement).toBe(tab("Teams"));
	});
}

describe("recipient-focused Sharing setup", testRecipientFocusedSetupAndKeyboard);

describe("Sharing long member names", () => {
	registerRecipientFocusedSharingLifecycle();
	it.each([1, 2, 3])("keeps %i long member names accessible", (count) => {
		const graph = intent();
		const names = Array.from({ length: count }, (_, index) =>
			`Member ${index} ${"Long name ".repeat(30)}`.trim(),
		);
		graph.identities = names.map((displayName, index) => ({
			...graph.identities[0],
			displayName,
			identityId: `identity-${index}`,
		}));
		graph.teamMemberships = graph.identities.map(({ identityId }) => ({
			version: 1,
			teamId: "team-example",
			identityId,
			role: "member",
			status: "active",
		}));
		mount(graph);
		const preview = visiblePanel().querySelector(".sharing-member-preview");
		const disclosure = preview?.closest("details");
		if (count <= 2) {
			expect(disclosure).toBeNull();
			for (const name of names) expect(preview?.textContent).toContain(name);
		} else {
			expect(disclosure?.querySelector("summary")?.textContent).toContain("+1 more");
			for (const name of names) expect(disclosure?.querySelector("p")?.textContent).toContain(name);
		}
		const rules = [...html.matchAll(/([^{}]+)\{([^{}]+)\}/g)];
		const previewRules = rules.filter((rule) => rule[1].includes(".sharing-member-preview"));
		expect(previewRules).toHaveLength(2);
		for (const rule of previewRules) {
			if (!rule[2].includes("line-clamp")) continue;
			expect(rule[1].trim()).toBe(".sharing-member-names .sharing-member-preview");
		}
		expect(
			previewRules.find((rule) => rule[1].trim() === ".sharing-member-preview")?.[2],
		).toContain("overflow-wrap: anywhere");
	});
});

function testRecipientFocusedTeamViews() {
	registerRecipientFocusedSharingLifecycle();
	it("shows Team members, current devices, shared Projects, and future-member inheritance", () => {
		const graph = intent();
		graph.identities = graph.identities.map((identity) => ({
			...identity,
			displayName: identity.identityId === "identity-adam" ? "Adam Rivera" : "Brian Jones",
		}));
		mount(graph);
		const text = visiblePanel().textContent ?? "";
		expect(text).toContain("ExampleCo");
		expect(text).toContain("2Members · Adam Rivera, Brian Jones");
		expect(text).toContain("2Registered devices");
		expect(text).toContain("1Shared projects");
		expect(text).toContain("Auto-shares with new members");
		expect(text).not.toContain("Old Team");
	});

	it("keeps active Team intent visible while Project enforcement needs attention", () => {
		const graph = intent();
		const sharedProject = graph.projectRecipients.find(
			(recipient) => recipient.recipientKind === "team" && recipient.status === "active",
		);
		if (!sharedProject) throw new Error("active Team Project recipient missing");
		mount(graph);
		const sharingText = visiblePanel().textContent ?? "";
		const advancedStatus = deriveTeamSyncPrimaryStatus({
			status: { enabled: true, daemon_state: "ok", daemon_running: true },
			coordinator: {
				configured: true,
				groups: ["ExampleCo"],
				presence_status: "posted",
			},
			reconciliation: {
				items: [
					{
						canonicalProjectIdentity: sharedProject.canonicalProjectIdentity,
						state: "needs_attention",
					},
				],
			},
		});

		expect(sharingText).toContain("2Members · Adam, Brian");
		expect(sharingText).toContain("2Registered devices");
		expect(sharingText).toContain("1Shared projects");
		expect(sharingText).not.toContain("needs review");
		expect(sharingText).not.toContain("Project access");
		expect(advancedStatus).toMatchObject({
			state: "needs-attention",
			meta: "Team: ExampleCo. A Project access reconciliation needs review.",
			nextActionTitle: "Project access needs review",
			nextAction: "Open Sharing, review this Project's access decision, then sync again.",
		});
		expect(advancedStatus.meta).not.toContain(sharedProject.canonicalProjectIdentity);
	});

	it("shows every Team member in the compact member summary", () => {
		const extraIdentities = ["Casey", "Devon"].map((displayName) => ({
			version: 1 as const,
			identityId: `identity-${displayName.toLowerCase()}`,
			displayName,
			kind: "personal" as const,
			verification: "local" as const,
			status: "active" as const,
			mergedIntoIdentityId: null,
		}));
		const graph = intent();
		mount({
			...graph,
			identities: [...graph.identities, ...extraIdentities],
			teamMemberships: [
				...graph.teamMemberships,
				...extraIdentities.map((identity) => ({
					version: 1 as const,
					teamId: "team-example",
					identityId: identity.identityId,
					role: "member" as const,
					status: "active" as const,
				})),
			],
		});

		expect(visiblePanel().textContent).toContain("Adam, Brian, Casey, Devon");
		const disclosure = visiblePanel().querySelector<HTMLDetailsElement>(".sharing-member-names");
		expect(disclosure?.open).toBe(false);
		expect(disclosure?.querySelector("summary")?.textContent).toContain("+2 more");
		expect(disclosure?.querySelector("summary")?.textContent).not.toContain("Devon");
		expect(visiblePanel().querySelector(".recipient-policy-sharing-name-details")).toBeNull();
	});
}

describe("recipient-focused Sharing Team views", testRecipientFocusedTeamViews);

function configuredInventory(
	items: { deviceId: string; identityId: string; evidenceDeviceIds?: string[] }[],
): DeviceIdentityInventoryV1 {
	return {
		version: 1,
		truncated: false,
		coordinatorEvidence: { availability: "available", safeErrorCode: null },
		items: items.map(({ deviceId, identityId, evidenceDeviceIds = [deviceId] }) => ({
			version: 1,
			deviceId,
			identityId,
			evidenceDeviceIds,
			displayName: `Inventory ${deviceId}`,
			state: "configured",
			suggestedIdentityId: null,
			validatedFingerprint: null,
			isLocal: false,
			sources: ["sync_peer"],
			conflictCodes: [],
		})),
	};
}

describe("Sharing merged device summaries", () => {
	registerRecipientFocusedSharingLifecycle();
	it.each(["device-adam-1", "reassigned-alias"])(
		"keeps intent ownership when successful inventory disagrees for %s",
		(deviceId) => {
			mount(intent(), {
				refreshError: false,
				deviceInventoryUnavailable: false,
				deviceInventory: configuredInventory([
					{ deviceId, identityId: "identity-brian", evidenceDeviceIds: ["device-adam-1"] },
				]),
			});
			expect(visiblePanel().textContent).toContain("2Registered devices");
			clickTab("Identities");
			const cards = [...visiblePanel().querySelectorAll(".recipient-policy-sharing-identity-card")];
			expect(cards[0]?.textContent).toContain("Devices · 1Adam’s Mac");
			expect(cards[1]?.textContent).toContain("Devices · 1Brian’s PC");
			expect(visiblePanel().textContent).not.toContain(`Inventory ${deviceId}`);
		},
	);
	it("counts fallback devices once across Team members and duplicate memberships", () => {
		const graph = intent();
		graph.teamMemberships.push({ ...graph.teamMemberships[0] });
		mount(graph, {
			deviceInventory: configuredInventory([
				{ deviceId: "fallback", identityId: "identity-adam", evidenceDeviceIds: ["shared-alias"] },
				{ deviceId: "shared-alias", identityId: "identity-brian" },
			]),
		});
		expect(visiblePanel().textContent).toContain("3Registered devices");
		clickTab("Identities");
		const cards = [...visiblePanel().querySelectorAll(".recipient-policy-sharing-identity-card")];
		expect(cards[0]?.textContent).toContain("Devices · 2");
		expect(cards[0]?.textContent).toContain("Inventory fallback");
		expect(cards[1]?.textContent).toContain("Devices · 1");
		expect(cards[1]?.textContent).not.toContain("Inventory shared-alias");
	});
	it.each(["refreshError", "deviceInventoryUnavailable"])(
		"excludes fallback from both views on %s",
		(error) => {
			mount(intent(), {
				[error]: true,
				deviceInventory: configuredInventory([
					{ deviceId: "fallback", identityId: "identity-adam" },
				]),
			});
			expect(visiblePanel().textContent).toContain("2Registered devices");
			clickTab("Identities");
			expect(visiblePanel().textContent).not.toContain("Inventory fallback");
		},
	);
});

describe("Sharing revoked intent devices", () => {
	registerRecipientFocusedSharingLifecycle();
	it.each(["device-adam-old", "stale-alias"])(
		"does not restore revoked intent from successful stale inventory for %s",
		(deviceId) => {
			mount(intent(), {
				refreshError: false,
				deviceInventoryUnavailable: false,
				deviceInventory: configuredInventory([
					{ deviceId, identityId: "identity-adam", evidenceDeviceIds: ["device-adam-old"] },
				]),
			});
			expect(visiblePanel().textContent).toContain("2Registered devices");
			clickTab("Identities");
			const cards = [...visiblePanel().querySelectorAll(".recipient-policy-sharing-identity-card")];
			expect(cards[0]?.textContent).toContain("Devices · 1Adam’s Mac");
			expect(cards[1]?.textContent).toContain("Devices · 1Brian’s PC");
			expect(visiblePanel().textContent).not.toContain(`Inventory ${deviceId}`);
		},
	);
	it("retains active intent when inventory groups active and revoked aliases", () => {
		mount(intent(), {
			deviceInventory: configuredInventory([
				{
					deviceId: "stale-alias",
					identityId: "identity-brian",
					evidenceDeviceIds: ["device-adam-old", "device-adam-1"],
				},
			]),
		});
		expect(visiblePanel().textContent).toContain("2Registered devices");
		clickTab("Identities");
		const cards = [...visiblePanel().querySelectorAll(".recipient-policy-sharing-identity-card")];
		expect(cards[0]?.textContent).toContain("Devices · 1Adam’s Mac");
		expect(cards[1]?.textContent).toContain("Devices · 1Brian’s PC");
		expect(visiblePanel().textContent).not.toContain("Inventory stale-alias");
	});
	it("does not let an earlier revoked binding hide an active binding for the same ID", () => {
		const graph = intent();
		graph.identityDevices.unshift({ ...graph.identityDevices[0], status: "revoked" });
		mount(graph);
		expect(visiblePanel().textContent).toContain("2Registered devices");
		clickTab("Identities");
		expect(visiblePanel().textContent).toContain("Devices · 1Adam’s Mac");
	});
});

describe("Sharing intent aliases", () => {
	registerRecipientFocusedSharingLifecycle();
	it.each(["identity-adam", "identity-brian"])(
		"collapses same-owner intent aliases without adopting inventory owner %s",
		(identityId) => {
			const graph = intent();
			graph.identityDevices.push({
				...graph.identityDevices[0],
				deviceId: "adam-alias",
				displayName: "Alias laptop",
			});
			mount(graph, {
				deviceInventory: configuredInventory([
					{ deviceId: "canonical", identityId, evidenceDeviceIds: ["device-adam-1", "adam-alias"] },
				]),
			});
			expect(visiblePanel().textContent).toContain("2Registered devices");
			clickTab("Identities");
			const cards = [...visiblePanel().querySelectorAll(".recipient-policy-sharing-identity-card")];
			expect(cards[0]?.textContent).toContain("Devices · 1Adam’s Mac");
			expect(cards[1]?.textContent).toContain("Devices · 1Brian’s PC");
			expect(visiblePanel().textContent).not.toContain("Alias laptop");
			expect(visiblePanel().textContent).not.toContain("Inventory canonical");
		},
	);
	it("retains conflicting intent owners without adding the inventory owner", () => {
		const graph = intent();
		graph.identities.push({
			...graph.identities[0],
			identityId: "identity-casey",
			displayName: "Casey",
		});
		const activeDeviceIds = graph.identityDevices
			.filter((device) => device.status === "active")
			.map((device) => device.deviceId);
		mount(graph, {
			deviceInventory: configuredInventory([
				{ deviceId: "canonical", identityId: "identity-casey", evidenceDeviceIds: activeDeviceIds },
			]),
		});
		expect(visiblePanel().textContent).toContain("2Registered devices");
		clickTab("Identities");
		const cards = [...visiblePanel().querySelectorAll(".recipient-policy-sharing-identity-card")];
		expect(cards[0]?.textContent).toContain("Devices · 1Adam’s Mac");
		expect(cards[1]?.textContent).toContain("Devices · 1Brian’s PC");
		expect(cards[2]?.textContent).toContain("Devices · 0");
		expect(visiblePanel().textContent).not.toContain("Inventory canonical");
	});
});

function testRecipientFocusedIdentityViews() {
	registerRecipientFocusedSharingLifecycle();
	it("does not combine cached intent with fresh reassigned inventory after a required refresh fails", () => {
		const graph = intent();
		mount(graph);
		clickTab("Identities");
		mount(graph, {
			refreshError: true,
			deviceInventoryUnavailable: false,
			deviceInventory: {
				version: 1,
				truncated: false,
				coordinatorEvidence: { availability: "available", safeErrorCode: null },
				items: [
					{
						version: 1,
						deviceId: "device-adam-1",
						evidenceDeviceIds: ["device-adam-1"],
						displayName: "Reassigned laptop",
						state: "configured",
						identityId: "identity-brian",
						suggestedIdentityId: null,
						validatedFingerprint: null,
						isLocal: false,
						sources: ["sync_peer"],
						conflictCodes: [],
					},
				],
			},
		});
		const cards = [...visiblePanel().querySelectorAll(".recipient-policy-sharing-identity-card")];
		expect(cards[0]?.textContent).toContain("Devices · 1Adam’s Mac");
		expect(cards[1]?.textContent).toContain("Devices · 1");
		expect(cards[1]?.textContent).not.toContain("Devices · 2");
		expect(visiblePanel().textContent).not.toContain("Reassigned laptop");
	});
	it("does not add cached configured devices after inventory refresh fails", () => {
		mount(intent({ identityDevices: [] }), {
			deviceInventoryUnavailable: true,
			deviceInventory: {
				version: 1,
				truncated: false,
				coordinatorEvidence: { availability: "available", safeErrorCode: null },
				items: [
					{
						version: 1,
						deviceId: "removed-device",
						evidenceDeviceIds: ["removed-device"],
						displayName: "Removed laptop",
						state: "configured",
						identityId: "identity-adam",
						suggestedIdentityId: null,
						validatedFingerprint: null,
						isLocal: false,
						sources: ["sync_peer"],
						conflictCodes: [],
					},
				],
			},
		});
		act(() => tab("Identities").click());
		expect(visiblePanel().textContent).toContain("Devices · 0");
		expect(visiblePanel().textContent).not.toContain("Removed laptop");
	});

	it("does not infer per-Identity Team access from membership intent", () => {
		mount();
		clickTab("Identities");
		const adamCard = document.querySelector<HTMLElement>(".recipient-policy-sharing-identity-card");
		if (!adamCard) throw new Error("Adam card missing");
		const text = adamCard.textContent ?? "";
		expect(text).toContain("Local identity");
		expect(text).toContain("Devices · 1Adam’s Mac");
		expect(text).toContain("Teams · 1ExampleCo");
		expect(text).toContain("Shared directlyAPI");
		expect(text).not.toContain("Team-inherited Project");
		expect(text).not.toContain("Codemem");
		expect(text).not.toContain("directly shared active Project — Codemem");
	});

	it("shows each shared Project name once without changing the underlying recipient edges", () => {
		const privatePath = "/private/worktrees/codemem";
		const privateRemote = "ssh://git@private.example.test/codemem.git";
		const repeatedProjects: RecipientPolicyManagementProject[] = [
			{ canonicalProjectIdentity: privateRemote, displayName: "Codemem", existingMemoryCount: 2 },
			{ canonicalProjectIdentity: "git:docs", displayName: "Docs", existingMemoryCount: 3 },
			{ canonicalProjectIdentity: privatePath, displayName: "Codemem", existingMemoryCount: 1 },
			{ canonicalProjectIdentity: "git:api", displayName: "API", existingMemoryCount: 4 },
			{ canonicalProjectIdentity: "git:tools", displayName: "Tools", existingMemoryCount: 5 },
		];
		const teamEdges = repeatedProjects.map((project, index) => ({
			version: 1 as const,
			canonicalProjectIdentity: project.canonicalProjectIdentity,
			recipientKind: "team" as const,
			teamId: "team-example",
			intentSource: "user" as const,
			policyRevision: `team-${index}`,
			status: "active" as const,
		}));
		const identityEdges = repeatedProjects.map((project, index) => ({
			version: 1 as const,
			canonicalProjectIdentity: project.canonicalProjectIdentity,
			recipientKind: "identity" as const,
			identityId: "identity-adam",
			intentSource: "user" as const,
			policyRevision: `identity-${index}`,
			status: "active" as const,
		}));

		mount(intent({ projectRecipients: [...teamEdges, ...identityEdges] }), {}, repeatedProjects);

		expect(visiblePanel().textContent).toContain("4Shared projects");
		expect(visiblePanel().querySelectorAll(".tag-chip")).toHaveLength(4);
		expect(visiblePanel().textContent).not.toContain("duplicate name");
		clickTab("Identities");
		expect(visiblePanel().textContent).toContain("Shared directlyAPICodememDocsTools");
		expect(visiblePanel().querySelectorAll(".tag-chip")).toHaveLength(4);
		expect(document.body.outerHTML).not.toContain(privatePath);
		expect(document.body.outerHTML).not.toContain(privateRemote);
	});
}

describe("recipient-focused Sharing Identity views", testRecipientFocusedIdentityViews);

describe("recipient-focused Sharing unavailable Projects", () => {
	registerRecipientFocusedSharingLifecycle();

	it("keeps missing Project identities distinct while collapsing known worktree names", () => {
		const knownProjects: RecipientPolicyManagementProject[] = [
			{
				canonicalProjectIdentity: "known-a",
				displayName: "Example Project",
				existingMemoryCount: 1,
			},
			{
				canonicalProjectIdentity: "known-b",
				displayName: "Example Project",
				existingMemoryCount: 2,
			},
		];
		const projectRecipients = ["known-a", "known-b", "missing-a", "missing-b"].map(
			(projectId, index) => ({
				version: 1 as const,
				canonicalProjectIdentity: projectId,
				recipientKind: "team" as const,
				teamId: "team-example",
				intentSource: "user" as const,
				policyRevision: `revision-${index}`,
				status: "active" as const,
			}),
		);
		mount(intent({ projectRecipients }), {}, knownProjects);

		expect(visiblePanel().textContent).toContain("3Shared projects");
		expect(
			[...visiblePanel().querySelectorAll(".tag-chip")].map((chip) => chip.textContent),
		).toEqual(["Example Project", "Unavailable Project 1 of 2", "Unavailable Project 2 of 2"]);
		expect(document.body.outerHTML).not.toContain("missing-a");
		expect(document.body.outerHTML).not.toContain("missing-b");
	});

	it("keeps placeholder names distinct from real Projects with the same labels", () => {
		const knownProjects: RecipientPolicyManagementProject[] = [
			{
				canonicalProjectIdentity: "known-a",
				displayName: "Unavailable Project",
				existingMemoryCount: 1,
			},
			{
				canonicalProjectIdentity: "known-b",
				displayName: "Unavailable Project 1 of 2",
				existingMemoryCount: 1,
			},
		];
		const projectRecipients = ["known-a", "known-b", "missing-a", "missing-b"].map(
			(projectId, index) => ({
				version: 1 as const,
				canonicalProjectIdentity: projectId,
				recipientKind: "team" as const,
				teamId: "team-example",
				intentSource: "user" as const,
				policyRevision: `collision-${index}`,
				status: "active" as const,
			}),
		);
		mount(intent({ projectRecipients }), {}, knownProjects);
		const names = [...visiblePanel().querySelectorAll(".tag-chip")].map((chip) => chip.textContent);
		expect(names).toHaveLength(4);
		expect(new Set(names).size).toBe(4);
		expect(names).toContain("Unavailable Project");
		expect(names).toContain("Unavailable Project 1 of 2");
		expect(visiblePanel().textContent).toContain("4Shared projects");
	});
});

function testRecipientFocusedRecipientActions() {
	registerRecipientFocusedSharingLifecycle();

	it("shows eight shared projects before expanding the remaining chips", () => {
		const manyProjects = Array.from({ length: 10 }, (_, index) => ({
			canonicalProjectIdentity: `project-${index}`,
			displayName: `Project ${index}`,
			existingMemoryCount: index,
		}));
		const projectRecipients = manyProjects.map((project, index) => ({
			version: 1 as const,
			canonicalProjectIdentity: project.canonicalProjectIdentity,
			recipientKind: "team" as const,
			teamId: "team-example",
			intentSource: "user" as const,
			policyRevision: `revision-${index}`,
			status: "active" as const,
		}));
		mount(intent({ projectRecipients }), {}, manyProjects);

		expect(visiblePanel().querySelectorAll(".tag-chip")).toHaveLength(8);
		const more = [...visiblePanel().querySelectorAll<HTMLButtonElement>("button")].find(
			(button) => button.textContent === "+2 more",
		);
		more?.focus();
		act(() => more?.click());
		expect(visiblePanel().querySelectorAll(".tag-chip")).toHaveLength(10);
		expect(more?.textContent).toBe("Show fewer");
		expect(document.activeElement).toBe(more);
	});
}

describe("recipient-focused Sharing Identity projects", testRecipientFocusedRecipientActions);

function testRecipientFocusedRecipientActionsAndDialog() {
	registerRecipientFocusedSharingLifecycle();

	it("opens exact recipient management requests from both action labels", () => {
		mount();
		for (const button of visiblePanel().querySelectorAll<HTMLButtonElement>("button")) {
			if (button.textContent !== "Team settings") act(() => button.click());
		}
		clickTab("Identities");
		const adamCard = document.querySelector<HTMLElement>(".recipient-policy-sharing-identity-card");
		if (!adamCard) throw new Error("Adam card missing");
		for (const button of adamCard.querySelectorAll<HTMLButtonElement>("button")) {
			act(() => button.click());
		}

		expect(openManagement.mock.calls).toEqual([
			[
				{
					mode: "recipient-add",
					recipient: { recipientKind: "team", teamId: "team-example" },
				},
			],
			[
				{
					mode: "recipient-manage",
					recipient: { recipientKind: "team", teamId: "team-example" },
				},
			],
			[
				{
					mode: "recipient-add",
					recipient: { recipientKind: "identity", identityId: "identity-adam" },
				},
			],
			[
				{
					mode: "recipient-manage",
					recipient: { recipientKind: "identity", identityId: "identity-adam" },
				},
			],
		]);
		expect(document.body.textContent).not.toContain("Add projects only adds");
	});

	it("preserves an unsaved Team name across Sharing navigation and a background update", () => {
		mount();
		const trigger = [...visiblePanel().querySelectorAll("button")].find(
			(button) => button.textContent === "Team settings",
		);
		if (!trigger) throw new Error("Team settings trigger missing");
		act(() => trigger.click());
		const input = document.querySelector<HTMLInputElement>("#recipient-policy-team-settings-name");
		if (!input) throw new Error("Team name input missing");
		act(() => {
			input.value = "Unsaved name";
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});

		act(() => requestSharingNavigation("identities"));
		expect(tab("Identities").getAttribute("aria-selected")).toBe("true");
		mount(intent(), { teamSetupUnavailable: true });
		act(() => requestSharingNavigation("teams"));

		expect(document.getElementById("recipient-policy-team-settings-name")).toBe(input);
		expect(input.value).toBe("Unsaved name");
	});

	it("opens a narrow focused Team settings dialog with the current name and restores focus", async () => {
		const renameTeam = vi.fn().mockResolvedValue({
			version: 1,
			teamId: "team-example",
			displayName: "Renamed Team",
			revision: "revision-two",
			linkedCoordinatorGroupRenamed: false,
		});
		const onTeamRenamed = vi.fn();
		mount(intent(), { onTeamRenamed, renameTeam });
		const trigger = [...visiblePanel().querySelectorAll<HTMLButtonElement>("button")].find(
			(button) => button.textContent === "Team settings",
		);
		if (!trigger) throw new Error("Team settings trigger missing");

		act(() => trigger.click());
		const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
		const input = document.getElementById(
			"recipient-policy-team-settings-name",
		) as HTMLInputElement;
		expect(dialog?.classList.contains("recipient-policy-team-settings-dialog")).toBe(true);
		expect(dialog?.getAttribute("aria-labelledby")).toBe("recipient-policy-team-settings-title");
		expect(input.value).toBe("ExampleCo");
		await vi.waitFor(() => expect(document.activeElement).toBe(input));

		act(() => {
			input.value = "Renamed Team";
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
		const save = [...(dialog?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(
			(button) => button.textContent === "Save",
		);
		await act(async () => save?.click());
		expect(renameTeam).toHaveBeenCalledWith({
			teamId: "team-example",
			displayName: "Renamed Team",
			expectedDisplayName: "ExampleCo",
		});
		expect(onTeamRenamed).toHaveBeenCalledOnce();
		await vi.waitFor(() =>
			expect(
				[...document.querySelectorAll('[role="status"]')].some((node) =>
					node.textContent?.includes("Team renamed to Renamed Team"),
				),
			).toBe(true),
		);
		const done = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
			(button) => button.textContent === "Done",
		);
		await vi.waitFor(() => expect(document.activeElement).toBe(done));
		act(() => done?.click());
		await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
	});
}

describe(
	"recipient-focused Sharing recipient actions",
	testRecipientFocusedRecipientActionsAndDialog,
);

function testRecipientFocusedTeamValidation() {
	registerRecipientFocusedSharingLifecycle();

	it("validates Team names before save without exposing identifiers", () => {
		const renameTeam = vi.fn();
		mount(intent(), { renameTeam });
		const trigger = [...visiblePanel().querySelectorAll<HTMLButtonElement>("button")].find(
			(button) => button.textContent === "Team settings",
		);
		act(() => trigger?.click());
		const input = document.getElementById(
			"recipient-policy-team-settings-name",
		) as HTMLInputElement;
		act(() => {
			input.value = "actor:machine";
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
		const save = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
			(button) => button.textContent === "Save",
		);
		act(() => save?.click());

		expect(renameTeam).not.toHaveBeenCalled();
		expect(document.querySelector('[role="alert"]')?.textContent).toBe(
			"Enter a human-readable Team name.",
		);
		expect(document.body.textContent).not.toContain("team-example");
	});

	it("keeps coordinator failure visible and retries the same explicit rename", async () => {
		const renameTeam = vi
			.fn()
			.mockRejectedValueOnce(
				new RecipientPolicyTeamRenameApiError(503, "team_coordinator_rename_failed"),
			)
			.mockResolvedValueOnce({
				version: 1,
				teamId: "team-example",
				displayName: "Retry Team",
				revision: "revision-two",
				linkedCoordinatorGroupRenamed: true,
			});
		mount(intent(), { renameTeam });
		const trigger = [...visiblePanel().querySelectorAll<HTMLButtonElement>("button")].find(
			(button) => button.textContent === "Team settings",
		);
		act(() => trigger?.click());
		const input = document.getElementById(
			"recipient-policy-team-settings-name",
		) as HTMLInputElement;
		act(() => {
			input.value = "Retry Team";
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
		const click = async (label: string) => {
			const target = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
				(button) => button.textContent === label,
			);
			await act(async () => target?.click());
		};

		await click("Save");
		expect(document.querySelector('[role="alert"]')?.textContent).toBe(
			"The connected Team service could not be updated. Nothing changed locally. Try again.",
		);
		expect(document.body.textContent).not.toContain("team_coordinator_rename_failed");
		await click("Try again");
		expect(renameTeam).toHaveBeenCalledTimes(2);
		expect(document.body.textContent).toContain("Team renamed to Retry Team");
	});

	it("shows a bounded fail-closed message for ambiguous connected Team history", async () => {
		const renameTeam = vi
			.fn()
			.mockRejectedValue(new RecipientPolicyTeamRenameApiError(409, "team_link_ambiguous"));
		mount(intent(), { renameTeam });
		const trigger = [...visiblePanel().querySelectorAll<HTMLButtonElement>("button")].find(
			(button) => button.textContent === "Team settings",
		);
		act(() => trigger?.click());
		const input = document.getElementById(
			"recipient-policy-team-settings-name",
		) as HTMLInputElement;
		act(() => {
			input.value = "Ambiguous Team";
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
		const save = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
			(button) => button.textContent === "Save",
		);

		await act(async () => save?.click());

		expect(document.querySelector('[role="alert"]')?.textContent).toBe(
			"This Team has conflicting connected setup records. Nothing was changed. Review the Team setup before retrying.",
		);
		expect(document.body.textContent).not.toContain("team_link_ambiguous");
	});
}

describe("recipient-focused Sharing Team validation", testRecipientFocusedTeamValidation);

function testRecipientFocusedStates() {
	registerRecipientFocusedSharingLifecycle();

	it("renders loading, error, and empty states with live-region semantics", () => {
		mount(intent(), { loading: true });
		const loading = visiblePanel().querySelector<HTMLElement>('[role="status"]');
		const skeleton = visiblePanel().querySelector<HTMLElement>(".loading-card-list");
		expect(loading?.textContent).toBe("Loading Sharing details");
		expect(loading?.hasAttribute("aria-busy")).toBe(false);
		expect(
			[...document.querySelectorAll('[role="status"]')].filter(
				(status) => status.textContent === "Loading Sharing details",
			),
		).toHaveLength(1);
		expect(skeleton?.getAttribute("aria-busy")).toBe("true");
		expect(skeleton?.querySelectorAll(".loading-card")).toHaveLength(2);
		expect(skeleton?.querySelector(".loading-card")?.getAttribute("aria-hidden")).toBe("true");

		mount(intent(), { loadError: true });
		expect(document.querySelector(".loading-card-list")).toBeNull();
		const alerts = document.querySelectorAll<HTMLElement>('[role="alert"]');
		expect(alerts).toHaveLength(1);
		expect(alerts[0]?.textContent).toContain("Sharing details are unavailable");
		expect(visiblePanel().contains(alerts[0] ?? null)).toBe(true);

		mount(
			intent({
				identities: [],
				teams: [],
				teamMemberships: [],
				identityDevices: [],
				projectRecipients: [],
			}),
		);
		expect(tab("Identities").getAttribute("aria-selected")).toBe("true");
		expect(visiblePanel().textContent).toContain("No active Identities are available");
		clickTab("Teams");
		expect(visiblePanel().textContent).toContain("No Teams yet");
	});

	it("keeps loaded Sharing cards visible during a failed background refresh", () => {
		mount(intent(), { refreshError: true });

		expect(document.querySelector('[role="alert"]')?.textContent).toBe(
			"Refresh failed; showing previous Sharing details. Team and Identity Project changes are disabled until a refresh succeeds.",
		);
		expect(visiblePanel().textContent).toContain("ExampleCo");
		expect(document.querySelector(".loading-card-list")).toBeNull();
		const mutationButtons = visiblePanel().querySelectorAll<HTMLButtonElement>(
			".recipient-policy-sharing-card-actions button",
		);
		expect(mutationButtons).toHaveLength(4);
		for (const button of mutationButtons) {
			expect(button.disabled).toBe(false);
			expect(button.getAttribute("aria-disabled")).toBe("true");
			button.click();
		}
		expect(openManagement).not.toHaveBeenCalled();
		expect(document.getElementById("recipientPolicyTeamSettingsDialog")).toBeNull();
		expect(document.getElementById("recipientPolicyTeamDevicesDialog")).toBeNull();
		const manage = [...mutationButtons].find((button) => button.textContent === "Manage projects");
		expect(manage?.hasAttribute("aria-describedby")).toBe(false);
		expect(visiblePanel().getAttribute("tabindex")).toBe("0");
	});
}

describe("recipient-focused Sharing states", testRecipientFocusedStates);

function testRecipientFocusedAttention() {
	registerRecipientFocusedSharingLifecycle();

	it("surfaces device setup attention without implying access and links to Devices", () => {
		const onReviewDevices = vi.fn();
		mount(intent(), {
			deviceInventory: {
				version: 1,
				items: [
					{
						version: 1,
						deviceId: "device-setup",
						evidenceDeviceIds: ["device-setup"],
						displayName: "Home Laptop",
						state: "setup_required",
						identityId: null,
						suggestedIdentityId: "identity-adam",
						validatedFingerprint: null,
						isLocal: false,
						sources: ["sync_peer"],
						conflictCodes: [],
					},
				],
				coordinatorEvidence: { availability: "available", safeErrorCode: null },
				truncated: false,
			},
			onReviewDevices,
		});

		const attention = document.querySelector<HTMLElement>(".recipient-policy-sharing-attention");
		expect(attention?.getAttribute("aria-labelledby")).toBe("sharing-device-setup-heading");
		expect(attention?.textContent).toContain("1 device needs setup");
		expect(attention?.textContent).toContain("before ownership can be shown");
		const reviewButton = attention?.querySelector<HTMLButtonElement>("button");
		expect(reviewButton).toBeDefined();
		act(() => reviewButton?.click());
		expect(onReviewDevices).toHaveBeenCalledWith("device-setup");
	});

	it("surfaces a safe coordinator reconciliation count without converting groups to Teams", () => {
		const onReviewDevices = vi.fn();
		mount(intent(), { coordinatorEnrollmentIssueCount: 2, onReviewDevices });

		const attention = document.querySelector<HTMLElement>(
			'[aria-labelledby="sharing-coordinator-reconciliation-heading"]',
		);
		expect(attention?.textContent).toContain("2 coordinator enrollments need device review");
		expect(attention?.textContent).not.toMatch(/fingerprint|group[_ -]?id|coordinator[_ -]?id/i);
		const reviewButton = attention?.querySelector<HTMLButtonElement>("button");
		expect(reviewButton).toBeDefined();
		act(() => reviewButton?.click());
		expect(onReviewDevices).toHaveBeenCalledOnce();
	});
}

describe("recipient-focused Sharing attention", testRecipientFocusedAttention);

function testRecipientFocusedMigration() {
	registerRecipientFocusedSharingLifecycle();

	it("renders migration-specific statuses and opens the selected opaque candidate", () => {
		const onOpenTeamSetup = vi.fn();
		mount(intent(), {
			onOpenTeamSetup,
			teamSetupUnavailable: true,
			teamSetupSummary: {
				version: 1,
				candidates: [
					{
						candidateRef: "candidate-needs",
						displayName: "Needs Team",
						status: "stale",
						deviceCount: 8,
						projectCount: 2,
						unresolvedDeviceCount: 0,
						unresolvedProjectCount: 0,
					},
					{
						candidateRef: "candidate-progress",
						displayName: "Progress Team",
						status: "in_progress",
						deviceCount: 0,
						projectCount: 0,
						unresolvedDeviceCount: 0,
						unresolvedProjectCount: 0,
					},
				],
			},
		});

		const overview = document.querySelector<HTMLElement>(
			'[aria-labelledby="sharing-team-setup-heading"]',
		);
		expect(overview?.querySelector("h3")?.textContent).toBe("Teams to finish setting up");
		expect(overview?.textContent).toContain(
			"Confirm who uses each device and which Projects each Team shares, then finish setup.",
		);
		expect(document.body.textContent).toContain(
			"Team setup status is temporarily unavailable. The previous Team setup status is being shown.",
		);
		expect(overview?.textContent).toContain(
			"Needs Team · 8 devices, 2 Projects — Setup needs a fresh review",
		);
		expect(overview?.textContent).toContain(
			"Progress Team · 0 devices, 0 Projects — Setup in progress",
		);
		expect(overview?.textContent).not.toContain("Ready Team");
		expect(overview?.textContent).not.toContain("5 unresolved");
		expect(
			[...document.querySelectorAll<HTMLElement>(".project-status-badge")].map((badge) => [
				badge.textContent,
				badge.className,
			]),
		).toEqual([
			["Setup needs a fresh review", "project-status-badge needs_attention"],
			["Setup in progress", "project-status-badge suggested"],
		]);
		const buttons = overview?.querySelectorAll<HTMLButtonElement>("button") ?? [];
		expect(buttons).toHaveLength(2);
		expect([...buttons].map((button) => button.getAttribute("aria-label"))).toEqual([
			"Finish setting up Needs Team: 8 devices, 2 Projects",
			"Finish setting up Progress Team: 0 devices, 0 Projects",
		]);
		expect([...buttons].map((button) => button.textContent)).toEqual([
			"Finish setting up",
			"Finish setting up",
		]);
		act(() => buttons[1]?.click());
		expect(onOpenTeamSetup).toHaveBeenCalledWith("candidate-progress");
	});
}

describe("recipient-focused Sharing migration", testRecipientFocusedMigration);

function testRecipientFocusedMigrationGroups() {
	registerRecipientFocusedSharingLifecycle();

	it("groups duplicate Team labels into compact rows with unique safe setup actions", () => {
		// Arrange
		const onOpenTeamSetup = vi.fn();
		mount(intent(), {
			onOpenTeamSetup,
			teamSetupSummary: {
				version: 1,
				candidates: (
					[
						{
							candidateRef: "opaque-candidate-one",
							displayName: "Legacy Team",
							status: "needs_setup",
							deviceCount: 2,
							projectCount: 3,
							unresolvedDeviceCount: 1,
							unresolvedProjectCount: 0,
						},
						{
							candidateRef: "opaque-candidate-two",
							displayName: "Legacy Team",
							status: "in_progress",
							deviceCount: 4,
							projectCount: 5,
							unresolvedDeviceCount: 0,
							unresolvedProjectCount: 1,
						},
					] satisfies LegacyTeamSetupSummaryResponseV1["candidates"]
				).reverse(),
			},
		});

		// Act
		const duplicateGroup = document.querySelector<HTMLElement>(
			".recipient-policy-sharing-team-setup-group",
		);
		expect(
			document.querySelector(".recipient-policy-sharing-team-setup-list")?.getAttribute("role"),
		).toBe("list");
		expect(duplicateGroup?.getAttribute("role")).toBe("listitem");
		const rows = [
			...(duplicateGroup?.querySelectorAll<HTMLElement>(
				".recipient-policy-sharing-team-setup-row",
			) ?? []),
		];
		const buttons = rows.flatMap((row) => [...row.querySelectorAll<HTMLButtonElement>("button")]);

		// Assert
		expect(duplicateGroup?.textContent).toContain("Legacy Team");
		expect(duplicateGroup?.textContent).toContain("2 Teams");
		expect(duplicateGroup?.textContent).toContain("2 devices, 3 Projects");
		expect(duplicateGroup?.textContent).toContain("4 devices, 5 Projects");
		expect(rows).toHaveLength(2);
		for (const row of rows) {
			expect(row.querySelector(".recipient-policy-sharing-team-setup-status")).not.toBeNull();
			expect(row.querySelector(".recipient-policy-sharing-team-setup-action")).not.toBeNull();
		}
		expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual([
			"Finish setting up Legacy Team 1 of 2: 2 devices, 3 Projects",
			"Finish setting up Legacy Team 2 of 2: 4 devices, 5 Projects",
		]);
		expect(new Set(buttons.map((button) => button.getAttribute("aria-label"))).size).toBe(2);
		expect(duplicateGroup?.textContent).not.toMatch(/opaque-candidate|coordinator|group[_ -]?id/i);

		act(() => buttons[1]?.click());
		expect(onOpenTeamSetup).toHaveBeenCalledWith("opaque-candidate-two");
	});

	it("shows Team setup unavailability without inventing candidates on first load", () => {
		mount(intent(), { teamSetupUnavailable: true });

		const status = [...document.querySelectorAll<HTMLElement>('[role="status"]')].find(
			(item) => item.textContent === "Team setup status is temporarily unavailable.",
		);
		expect(status?.getAttribute("aria-live")).toBe("polite");
		expect(document.getElementById("sharing-team-setup-heading")).toBeNull();
		expect(document.querySelector(".project-status-badge")).toBeNull();
	});

	it("keeps cached Team setup visible without a transient refresh banner", () => {
		mount(intent(), {
			teamSetupLoading: true,
			teamSetupSummary: { version: 1, candidates: [] },
		});

		expect(document.body.textContent).not.toContain("Team setup status is being refreshed");
		expect(document.body.textContent).not.toContain("previous Team setup status");
	});
}

describe("recipient-focused Sharing migration groups", testRecipientFocusedMigrationGroups);

function testRecipientFocusedMigrationFallbacks() {
	registerRecipientFocusedSharingLifecycle();

	it("labels first-load Team setup discovery as loading without claiming stale status", () => {
		mount(intent(), { teamSetupLoading: true });

		const status = [...document.querySelectorAll<HTMLElement>('[role="status"]')].find(
			(item) => item.textContent === "Team setup status is loading.",
		);
		expect(status?.getAttribute("aria-live")).toBe("polite");
		expect(document.body.textContent).not.toContain("previous Team setup status");
	});

	it("fails an unknown runtime Team setup status closed to migration review", () => {
		const teamSetupSummary = {
			version: 1,
			candidates: [
				{
					candidateRef: "candidate-future",
					displayName: "Future Team",
					status: "future_status",
					deviceCount: 1,
					projectCount: 1,
					unresolvedDeviceCount: 0,
					unresolvedProjectCount: 0,
				},
			],
		} as unknown as LegacyTeamSetupSummaryResponseV1;

		mount(intent(), { teamSetupSummary });

		const badge = document.querySelector<HTMLElement>(".project-status-badge");
		expect(badge?.textContent).toBe("Ready to review");
		expect(badge?.className).toBe("project-status-badge needs_attention");
		expect(document.getElementById("sharing-team-setup-heading")?.textContent).toBe(
			"Teams to finish setting up",
		);
	});
}

describe("recipient-focused Sharing migration fallbacks", testRecipientFocusedMigrationFallbacks);

function testRecipientFocusedMigrationSurface() {
	registerRecipientFocusedSharingLifecycle();

	it("offers six current SRE devices for review without implying canonical Team access", () => {
		const onOpenTeamSetup = vi.fn();
		mount(intent({ teams: [], teamMemberships: [] }), {
			onOpenTeamSetup,
			teamSetupSummary: {
				version: 1,
				candidates: [
					{
						candidateRef: "opaque-scope-backed-candidate",
						displayName: "SRE",
						status: "needs_setup",
						deviceCount: 6,
						projectCount: 1,
						unresolvedDeviceCount: 6,
						unresolvedProjectCount: 0,
					},
				],
			},
		});

		const overview = document.querySelector<HTMLElement>(
			'[aria-labelledby="sharing-team-setup-heading"]',
		);
		const action = overview?.querySelector<HTMLButtonElement>("button");
		expect(overview?.textContent).toContain("Teams to finish setting up");
		expect(overview?.textContent).toContain("SRE");
		expect(overview?.textContent).toContain("6 devices, 1 Project");
		expect(overview?.textContent).toContain("Ready to review");
		expect(action?.textContent).toBe("Finish setting up");
		expect(action?.getAttribute("aria-label")).toBe("Finish setting up SRE: 6 devices, 1 Project");
		expect(document.body.textContent).toContain(
			"No Teams yet. Create one to share Projects with a group of people.",
		);
		expect(document.body.outerHTML).not.toMatch(
			/opaque-scope-backed-candidate|coordinator[_ -]?id/i,
		);

		act(() => action?.click());
		expect(onOpenTeamSetup).toHaveBeenCalledWith("opaque-scope-backed-candidate");
	});

	it("hides migration work when the pending summary is empty", () => {
		mount(intent(), {
			teamSetupSummary: {
				version: 1,
				candidates: [],
			},
		});

		expect(document.getElementById("sharing-team-setup-heading")).toBeNull();
		expect(document.body.textContent).not.toContain("Current devices are proposed for review");
	});

	it("uses visible labels, responsive and target hooks, and no prohibited internal copy", () => {
		mount();
		expect(document.querySelector("h2")?.textContent).toBe("Sharing");
		expect(document.querySelectorAll(".recipient-policy-sharing-target-24").length).toBeGreaterThan(
			3,
		);
		expect(document.querySelector(".recipient-policy-sharing-responsive-grid")).not.toBeNull();
		expect(document.querySelector(".recipient-policy-sharing-responsive-tabs")).not.toBeNull();
		expect(document.body.textContent).not.toMatch(
			/\b(scope|grant|actor|peer|filter|epoch|cursor)\b/i,
		);
	});
}

describe("recipient-focused Sharing migration surface", testRecipientFocusedMigrationSurface);

function recoveryCandidate(
	overrides: Partial<LegacyTeamSetupSummaryResponseV1["candidates"][number]> = {},
): LegacyTeamSetupSummaryResponseV1["candidates"][number] {
	return {
		candidateRef: "candidate-blocked",
		displayName: "Recovery Team",
		status: "needs_setup",
		deviceCount: 2,
		projectCount: 1,
		unresolvedDeviceCount: 0,
		unresolvedProjectCount: 0,
		...overrides,
	};
}

describe("Sharing Team setup recovery blockers", () => {
	registerRecipientFocusedSharingLifecycle();

	it.each(["needs_setup", "in_progress", "stale"] as const)(
		"opens recovery instead of migration for a blocked %s candidate",
		(status) => {
			// Arrange: the optional blocker takes precedence over every pending status.
			const onOpenTeamSetup = vi.fn();
			const teamSetupSummary: LegacyTeamSetupSummaryResponseV1 = {
				version: 1,
				candidates: [recoveryCandidate({ status, blockingError: "team_setup_completion_invalid" })],
			};

			// Act.
			mount(intent(), { teamSetupSummary, onOpenTeamSetup });
			const row = document.querySelector<HTMLElement>(".recipient-policy-sharing-team-setup-row");
			const action = row?.querySelector<HTMLButtonElement>("button");
			act(() => action?.click());

			// Assert: users see a recovery reason without internal codes or a migrate action.
			expect(row?.querySelector(".project-status-badge")?.textContent).toBe("Needs recovery");
			expect(row?.textContent).toMatch(/Team setup could not be verified/i);
			expect(action?.textContent).toBe("View recovery details");
			expect(action?.getAttribute("aria-label")).toContain("Recovery Team");
			expect(row?.textContent).not.toContain("Finish setting up");
			expect(row?.textContent).not.toContain("Ready to review");
			expect(row?.outerHTML).not.toContain("team_setup_completion_invalid");
			expect(onOpenTeamSetup).toHaveBeenCalledExactlyOnceWith("candidate-blocked");
		},
	);

	it("explains an unreadable device removal list without exposing its code", () => {
		const teamSetupSummary: LegacyTeamSetupSummaryResponseV1 = {
			version: 1,
			candidates: [
				recoveryCandidate({
					blockingError: "team_setup_completion_unavailable",
					blockingReason: "device_removals_unavailable",
				}),
			],
		};
		mount(intent(), { teamSetupSummary, onOpenTeamSetup: vi.fn() });
		const row = document.querySelector<HTMLElement>(".recipient-policy-sharing-team-setup-row");
		expect(row?.textContent).toContain(
			"Device removal records could not be read from the coordinator. Nothing changed.",
		);
		expect(row?.outerHTML).not.toContain("device_removals_unavailable");
	});

	it("keeps a healthy candidate reviewable beside a blocked candidate with the same name", () => {
		// Arrange: duplicate labels must not route the healthy action to the blocked candidate.
		const onOpenTeamSetup = vi.fn();
		const teamSetupSummary: LegacyTeamSetupSummaryResponseV1 = {
			version: 1,
			candidates: [
				recoveryCandidate({ blockingError: "team_setup_completion_invalid" }),
				recoveryCandidate({ candidateRef: "candidate-healthy" }),
			],
		};

		// Act.
		mount(intent(), { teamSetupSummary, onOpenTeamSetup });
		const rows = [
			...document.querySelectorAll<HTMLElement>(".recipient-policy-sharing-team-setup-row"),
		];
		const healthy = rows.find((row) => row.textContent?.includes("Ready to review"));
		const action = healthy?.querySelector<HTMLButtonElement>("button");
		act(() => action?.click());

		// Assert: an absent optional blocker preserves the normal migration action.
		expect(rows).toHaveLength(2);
		expect(healthy).toBeDefined();
		expect(healthy?.textContent).not.toContain("Needs recovery");
		expect(action?.textContent).toBe("Finish setting up");
		expect(onOpenTeamSetup).toHaveBeenCalledExactlyOnceWith("candidate-healthy");
		expect(rows.filter((row) => row.textContent?.includes("View recovery details"))).toHaveLength(
			1,
		);
	});
});

function localDeviceInventory(identityId: string): DeviceIdentityInventoryV1 {
	return {
		version: 1,
		items: [
			{
				version: 1,
				deviceId: "device-adam-1",
				evidenceDeviceIds: [],
				displayName: "Adam’s Mac",
				state: "configured",
				identityId,
				suggestedIdentityId: null,
				validatedFingerprint: null,
				isLocal: true,
				sources: ["local_device"],
				conflictCodes: [],
			},
		],
		coordinatorEvidence: { availability: "available", safeErrorCode: null },
		truncated: false,
	};
}

describe("Sharing person settings", () => {
	registerRecipientFocusedSharingLifecycle();

	function personSettingsLabels(): string[] {
		return [...visiblePanel().querySelectorAll<HTMLButtonElement>("button")]
			.filter((button) => button.textContent === "Person settings")
			.map((button) => button.getAttribute("aria-label") ?? "");
	}

	it("offers person settings for other people but not for the person on this device", () => {
		mount(intent(), { deviceInventory: localDeviceInventory("identity-adam") });
		clickTab("Identities");

		expect(personSettingsLabels()).toEqual(["Person settings for Brian"]);
	});

	it("lists everyone else as a merge target and marks the person on this device", () => {
		mount(intent(), {
			accessChangesAllowed: true,
			deviceInventory: localDeviceInventory("identity-adam"),
		});
		clickTab("Identities");

		act(() =>
			visiblePanel()
				.querySelector<HTMLButtonElement>('[aria-label="Person settings for Brian"]')
				?.click(),
		);
		const options = [
			...document.querySelectorAll<HTMLOptionElement>(
				"#recipient-policy-person-merge-target option",
			),
		].map((option) => option.textContent);

		expect(options).toEqual(["Choose a person", "Adam (you)"]);
	});

	it("keeps removal disabled when Sharing does not report admin access", () => {
		mount(intent(), { deviceInventory: localDeviceInventory("identity-adam") });
		clickTab("Identities");

		act(() =>
			visiblePanel()
				.querySelector<HTMLButtonElement>('[aria-label="Person settings for Brian"]')
				?.click(),
		);
		const remove = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
			(button) => button.textContent === "Remove Brian from all sharing",
		);

		expect(remove?.disabled).toBe(true);
	});
});

describe("Sharing Team member removal", () => {
	registerRecipientFocusedSharingLifecycle();

	const removeButton = () =>
		[...visiblePanel().querySelectorAll<HTMLButtonElement>("button")].find(
			(button) => button.textContent === "Remove member",
		);

	it("is offered only on an admin device, for members other than this device's person", () => {
		mount(intent(), { accessChangesAllowed: false });
		expect(removeButton()).toBeUndefined();

		mount(intent(), {
			accessChangesAllowed: true,
			deviceInventory: localDeviceInventory("identity-adam"),
		});
		expect(removeButton()?.getAttribute("aria-label")).toBe("Remove a member from ExampleCo");

		const onlyMe = intent();
		onlyMe.teamMemberships = onlyMe.teamMemberships.filter(
			(membership) => membership.identityId === "identity-adam",
		);
		mount(onlyMe, {
			accessChangesAllowed: true,
			deviceInventory: localDeviceInventory("identity-adam"),
		});
		expect(removeButton()).toBeUndefined();
	});

	it("warns on a Team whose coordinator group is a conflict", () => {
		mount(intent(), { teamGroupConflicts: ["team-example"] });

		expect(visiblePanel().textContent).toContain(
			"This Team's coordinator group is unclear, so its members don't receive its Projects",
		);
		mount(intent(), { teamGroupConflicts: [] });
		expect(visiblePanel().textContent).not.toContain("coordinator group is unclear");
	});
});

describe("Team setup in a group whose Spaces the coordinator manages", () => {
	beforeEach(setupSharingMount);
	afterEach(() => {
		cleanupSharingMount();
		vi.unstubAllGlobals();
	});

	const candidates = [
		{
			candidateRef: "candidate-one",
			displayName: "Legacy Team",
			status: "needs_setup" as const,
			deviceCount: 2,
			projectCount: 3,
			unresolvedDeviceCount: 1,
			unresolvedProjectCount: 0,
		},
	];

	it.each([
		[true, false],
		[false, true],
	])("with every group adopted %s, offers setup %s", async (all, offered) => {
		const fetch = vi.fn(async () => Response.json({ groups: ["group-a"], all }));
		vi.stubGlobal("fetch", fetch);
		mount(intent(), { teamSetupSummary: { version: 1, candidates } });
		await act(async () => {
			await new Promise((done) => setTimeout(done, 0));
		});
		expect(document.body.textContent?.includes("Legacy Team")).toBe(offered);
		expect(document.body.textContent?.includes(ADOPTED_TEAM_SETUP)).toBe(!offered);
	});

	it("offers setup again after a refresh finds a group that isn't adopted", async () => {
		let all = true;
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => Response.json({ groups: ["group-a"], all })),
		);
		const refreshed = async () => {
			mount(intent(), { teamSetupSummary: { version: 1, candidates: [...candidates] } });
			await act(async () => {
				await new Promise((done) => setTimeout(done, 0));
			});
		};
		await refreshed();
		expect(document.body.textContent).toContain(ADOPTED_TEAM_SETUP);
		all = false;
		await refreshed();
		expect(document.body.textContent).toContain("Legacy Team");
		expect(document.body.textContent).not.toContain(ADOPTED_TEAM_SETUP);
	});
});
