import { fingerprintPublicKey, projectDeviceIdentityInventory } from "@codemem/core";
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
	DeviceIdentityBindingPreviewV1,
	DeviceIdentityInventoryV1,
	RecipientPolicyIntentGraphV1,
	RecipientPolicyReconciliationStatusV1,
} from "../lib/api/sync";
import * as syncApi from "../lib/api/sync";
import { DeviceIdentityBindingApiError } from "../lib/api/sync";
import { formatTimestamp } from "../lib/format";
import { hasPendingPairingCode, setPendingPairingCode } from "../lib/pairing-handoff";
import { state } from "../lib/state";
import { closeActionMenu, openActionMenu } from "../menu-test-utils";
import { createRemovalClickFixture } from "./device-removal-click-fixture.js";
import { deviceIdentitySetupError, mountDevices, projectDevices } from "./devices";

const projects = [
	{ canonicalProjectIdentity: "project-direct-filter-id", displayName: "API" },
	{ canonicalProjectIdentity: "project-team-grant-id", displayName: "Codemem" },
];

it("never asks to pair a coordinator-managed relay health probe", () => {
	const key = "probe-key";
	const fingerprint = fingerprintPublicKey(key);
	const projected = projectDeviceIdentityInventory({
		localDevice: null,
		bindings: [],
		peers: [
			{
				deviceId: "relay-probe",
				displayName: "Relay health probe",
				publicKey: key,
				pinnedFingerprint: fingerprint,
				suggestedIdentityId: null,
				trustProvenance: "coordinator_policy",
				claimedLocalActor: false,
			},
		],
		coordinator: {
			availability: "available",
			safeErrorCode: null,
			enrollments: [
				{
					group_id: "group-a",
					device_id: "relay-probe",
					public_key: key,
					fingerprint,
					identity_id: null,
					display_name: "Relay health probe",
					service_role: "relay_health_probe",
					enabled: 1,
					created_at: "2026-11-24T12:00:00Z",
				},
			],
		},
	});
	mount(intent({ identityDevices: [] }), reconciliation(), { inventory: projected });
	expect(document.querySelector(".devices-coordinator-services")?.textContent).toContain(
		"Relay health probe",
	);
	expect(document.body.textContent).not.toContain("Pairing required");
	expect(document.body.textContent).not.toContain("Manual pairing requires");
	expect(document.querySelector('[aria-label="Pair Relay health probe"]')).toBeNull();
	expect(document.querySelector('[aria-label="Remove Relay health probe"]')).toBeNull();
	expect(document.querySelector('[aria-label="Block Relay health probe permanently"]')).toBeNull();
});

function intent(
	overrides: Partial<RecipientPolicyIntentGraphV1> = {},
): RecipientPolicyIntentGraphV1 {
	return {
		version: 1,
		identities: [
			{
				version: 1,
				identityId: "identity-scope-secret",
				displayName: "Adam & Co",
				kind: "personal",
				verification: "local",
				status: "active",
				mergedIntoIdentityId: null,
			},
		],
		teams: [
			{
				version: 1,
				teamId: "team-epoch-secret",
				displayName: "Platform Team",
				status: "active",
			},
		],
		teamMemberships: [
			{
				version: 1,
				teamId: "team-epoch-secret",
				identityId: "identity-scope-secret",
				role: "member",
				status: "active",
			},
		],
		identityDevices: [
			{
				version: 1,
				identityId: "identity-scope-secret",
				deviceId: "device-address-fingerprint-secret",
				displayName: "Work Laptop",
				status: "active",
			},
			{
				version: 1,
				identityId: "identity-scope-secret",
				deviceId: "revoked-cursor-secret",
				displayName: "Old Laptop",
				status: "revoked",
			},
		],
		projectRecipients: [
			{
				version: 1,
				canonicalProjectIdentity: "project-direct-filter-id",
				recipientKind: "identity",
				identityId: "identity-scope-secret",
				intentSource: "user",
				policyRevision: "revision-secret",
				status: "active",
			},
			{
				version: 1,
				canonicalProjectIdentity: "project-team-grant-id",
				recipientKind: "team",
				teamId: "team-epoch-secret",
				intentSource: "user",
				policyRevision: "revision-secret",
				status: "active",
			},
		],
		...overrides,
	};
}

function inventory(items: DeviceIdentityInventoryV1["items"]): DeviceIdentityInventoryV1 {
	return {
		version: 1,
		items,
		coordinatorEvidence: { availability: "available", safeErrorCode: null },
		truncated: false,
	};
}

function intentWithAlternateIdentity(): RecipientPolicyIntentGraphV1 {
	const graph = intent();
	graph.identities.push({
		...graph.identities[0],
		identityId: "alternate-owner",
		displayName: "Other owner",
	});
	return graph;
}

function inventoryItem(
	deviceId: string,
	displayName: string,
	state: DeviceIdentityInventoryV1["items"][number]["state"],
	overrides: Partial<DeviceIdentityInventoryV1["items"][number]> = {},
): DeviceIdentityInventoryV1["items"][number] {
	return {
		version: 1,
		deviceId,
		evidenceDeviceIds: [deviceId],
		displayName,
		state,
		identityId: state === "configured" ? "identity-scope-secret" : null,
		suggestedIdentityId: null,
		validatedFingerprint: null,
		isLocal: false,
		sources: state === "pairing_required" ? ["coordinator_enrollment"] : ["sync_peer"],
		conflictCodes: state === "conflicted" ? ["binding_conflict"] : [],
		...overrides,
	};
}

function reconciliation(
	overrides: Partial<RecipientPolicyReconciliationStatusV1> = {},
): RecipientPolicyReconciliationStatusV1 {
	return {
		version: 1,
		items: [
			{
				canonicalProjectIdentity: "project-direct-filter-id",
				state: "active",
				label: "Up to date",
				explanation: "Future activity is ready for this device.",
				deliveredCopiesMayRemain: true,
				revocationWarning: "Raw scope grant warning must not render.",
			},
			{
				canonicalProjectIdentity: "project-team-grant-id",
				state: "needs_attention",
				label: "Needs attention",
				explanation: "Current access remains in place until it is safe to retry.",
				deliveredCopiesMayRemain: true,
				revocationWarning: "Raw fingerprint warning must not render.",
			},
		],
		...overrides,
	};
}

function mount(
	graph = intent(),
	status = reconciliation(),
	options: Parameters<typeof mountDevices>[5] = {},
) {
	const element = document.getElementById("mount");
	if (!element) throw new Error("mount missing");
	act(() =>
		mountDevices(
			element,
			graph,
			status,
			projects,
			[{ deviceId: "device-address-fingerprint-secret", state: "available" }],
			options,
		),
	);
}

function deviceCard(name: string): HTMLElement {
	const match = [...document.querySelectorAll<HTMLElement>("article")].find(
		(article) => article.querySelector("h3")?.textContent?.replace(" (this device)", "") === name,
	);
	if (!match) throw new Error(`device card missing: ${name}`);
	return match;
}

function cardCheckbox(card: HTMLElement, label: string): HTMLInputElement {
	const match = [...card.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find(
		(input) => input.parentElement?.textContent?.includes(label),
	);
	if (!match) throw new Error(`checkbox missing: ${label}`);
	return match;
}

function setCheckbox(input: HTMLInputElement, checked = true): void {
	input.checked = checked;
	act(() => {
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

beforeEach(() => {
	document.body.innerHTML = '<div id="mount"></div>';
	state.pendingDeviceIdentityFocus = undefined;
});

afterEach(() => {
	vi.restoreAllMocks();
	const element = document.getElementById("mount");
	if (element) act(() => render(null, element));
	document.body.innerHTML = "";
	state.pendingDeviceIdentityFocus = undefined;
});

function syncSuccessValues(sync: Element | null | undefined) {
	return [...(sync?.querySelectorAll("details dd:first-of-type") ?? [])]
		.slice(0, 2)
		.map((node) => node.textContent);
}

describe("Devices sync health", () => {
	it("shows per-peer sync status and runs a sync only for that device", async () => {
		const onSyncDevice = vi.fn(async () => ({
			message: "Sync finished for this device.",
			tone: "success" as const,
		}));
		mount(intent(), reconciliation(), {
			peerSyncMetadata: [
				{
					deviceId: "device-address-fingerprint-secret",
					paired: true,
					status: "ok",
					lastSyncAt: "2026-09-29T12:00:00.000Z",
					recentIn: 7,
					recentOut: 3,
					statusAvailable: true,
				},
			],
			onSyncDevice,
		});
		const row = document.getElementById("device-identity-card-device-address-fingerprint-secret");
		const sync = row?.querySelector(".devices-table-sync");
		// Legacy contact and counters do not prove directional replication.
		expect(
			[...(sync?.querySelectorAll(".device-sync-direction .sync-health-state") ?? [])].map(
				(node) => node.textContent,
			),
		).toEqual(["•Not verified", "•Not verified"]);
		expect(syncSuccessValues(sync)).toEqual(["Not verified", "Not verified"]);
		expect(sync?.textContent).not.toContain("received 7 · sent 3");
		const action = [
			...openActionMenu(row ?? document).querySelectorAll<HTMLButtonElement>(".feed-menu-item"),
		].find((button) => button.textContent === "Sync this device");
		expect(action?.disabled).toBe(false);
		await act(async () => action?.click());
		expect(onSyncDevice).toHaveBeenCalledExactlyOnceWith("device-address-fingerprint-secret");
		expect(sync?.textContent).toContain("Sync finished for this device.");
		await vi.waitFor(() =>
			expect(document.activeElement).toBe(row?.querySelector(".feed-menu-trigger")),
		);
	});
});

describe("Devices sync availability", () => {
	it("does not offer peer sync for this device, unpaired devices, or unavailable status", () => {
		const onSyncDevice = vi.fn();
		const graph = intent({
			identityDevices: [
				...intent().identityDevices,
				{
					version: 1,
					identityId: "identity-scope-secret",
					deviceId: "unpaired-device",
					displayName: "Tablet",
					status: "active",
				},
			],
		});
		mount(graph, reconciliation(), {
			localDeviceId: "device-address-fingerprint-secret",
			peerSyncMetadata: [
				{
					deviceId: "device-address-fingerprint-secret",
					paired: true,
					status: "ok",
					lastSyncAt: null,
					recentIn: 0,
					recentOut: 0,
					statusAvailable: true,
				},
			],
			onSyncDevice,
		});
		const unpaired = document.getElementById("device-identity-card-unpaired-device");
		expect(document.querySelector(".devices-local-row")?.textContent).toContain("This device");
		expect(
			document.getElementById("device-identity-card-device-address-fingerprint-secret"),
		).toBeNull();
		expect(unpaired?.querySelector(".sync-health-state")?.textContent).toContain(
			"No sync connection",
		);
		expect(document.querySelectorAll('[aria-label="Sync Work Laptop"]')).toHaveLength(0);
		expect(document.querySelectorAll('[aria-label="Sync Tablet"]')).toHaveLength(0);
		mount(intent(), reconciliation(), {
			peerRuntimeMetadata: [
				{
					deviceId: "device-address-fingerprint-secret",
					runtimeVersion: "0.46.0",
					runtimeVersionObservedAt: null,
				},
			],
			peerSyncMetadata: [
				{
					deviceId: "device-address-fingerprint-secret",
					paired: true,
					status: "ok",
					lastSyncAt: "2026-09-29T12:00:00Z",
					recentIn: 2,
					recentOut: 4,
					statusAvailable: false,
				},
			],
			onSyncDevice,
		});
		const stale = document.getElementById("device-identity-card-device-address-fingerprint-secret");
		expect(stale?.querySelector(".devices-table-sync")?.textContent).toContain("Not verified");
		expect(stale?.querySelector(".devices-table-sync")?.textContent).not.toContain("received 2");
		expect(
			openActionMenu(stale ?? document).querySelector<HTMLButtonElement>(
				'[aria-label="Sync Work Laptop"]',
			)?.disabled,
		).toBe(true);
		mount(graph, reconciliation(), {
			peerSyncMetadata: [],
			syncStatusUnavailable: true,
			onSyncDevice,
		});
		expect(
			document
				.getElementById("device-identity-card-unpaired-device")
				?.querySelector(".sync-health-state")?.textContent,
		).toContain("Not verified");
		expect(document.querySelectorAll('[aria-label="Sync Tablet"]')).toHaveLength(0);
	});
});

/** A paired peer whose directions last succeeded and whose latest attempt failed. */
function peerEvidence() {
	const succeeded = {
		state: "succeeded" as const,
		last_success_at: "2026-11-02T18:00:00Z",
		last_attempt_at: "2026-11-02T18:00:00Z",
		operations_24h: 2,
		pending_count: null,
		reason_code: null,
	};
	return {
		deviceId: "device-address-fingerprint-secret",
		paired: true,
		status: "ok" as const,
		lastSyncAt: null,
		recentIn: null,
		recentOut: null,
		statusAvailable: true,
		syncHealth: { state: "needs_attention" as const, send: succeeded, receive: succeeded },
	};
}

describe("Spaces whose content waits on this device", () => {
	afterEach(() => {
		state.lastSyncStatus = null;
	});

	it("says why above the devices, unless the status is out of date", () => {
		const note = "New memories and changes in 1 Space are waiting to sync because of a reason.";
		state.lastSyncStatus = { unapplied_incomplete: true, waiting_spaces_notes: [note] };
		mount(intent(), reconciliation());
		const shown = () => document.getElementById("mount")?.textContent;
		expect(shown()).toContain(note);

		mount(intent(), reconciliation(), { syncStatusUnavailable: true });
		expect(shown()).not.toContain(note);
	});
});

describe("devices with changes that were not applied", () => {
	it.each([
		["incomplete", "Incomplete", "exchange_succeeded", "Sync: Incomplete", "stale"],
		[
			"seen",
			"Last sync worked, 2 changes were never applied",
			"exchange_succeeded",
			"Sync: Last sync worked, 2 changes were never applied",
			"exchange_succeeded",
		],
		["incomplete", "Incomplete", "needs_attention", "Sync: Attempt failed", "needs_attention"],
	] as const)(
		"never reads a device with %s changes as OK (%s, %s)",
		(changes, label, state, shown, tone) => {
			const peer = {
				...peerEvidence(),
				syncHealth: {
					...peerEvidence().syncHealth,
					state,
					send: { ...peerEvidence().syncHealth.send, state: "succeeded" as const },
					receive: { ...peerEvidence().syncHealth.receive, state: "succeeded" as const },
				},
				unapplied: {
					state: changes,
					label,
					message: "2 changes from Work laptop were not applied.",
					spaces: [{ label: "Team notes", open: 2, seen: 0, since: "2026-11-01T10:00:00.000Z" }],
				},
				unappliedEarlier: "From an earlier pairing: 1 change was never applied.",
			};

			mount(intent(), reconciliation(), { peerSyncMetadata: [peer] });

			const cell = document
				.getElementById("device-identity-card-device-address-fingerprint-secret")
				?.querySelector(".devices-table-device");
			const chip = cell?.querySelector(".sync-health-state");
			expect(chip?.textContent).toContain(shown);
			expect(chip?.getAttribute("data-state")).toBe(tone);
			expect(cell?.textContent).toContain("2 changes from Work laptop were not applied.");
			expect(cell?.textContent).toContain("Team notes: 2 changes since ");
			expect(cell?.textContent).toContain("From an earlier pairing");
		},
	);

	it("counts a Space's seen changes with its open ones", () => {
		const peer = {
			...peerEvidence(),
			unapplied: {
				state: "incomplete" as const,
				label: "Incomplete",
				message: "1 change from Work laptop was not applied.",
				spaces: [{ label: "Team notes", open: 1, seen: 1, since: "2026-11-01T10:00:00.000Z" }],
			},
		};

		mount(intent(), reconciliation(), { peerSyncMetadata: [peer] });

		expect(document.querySelector(".devices-unapplied")?.textContent).toContain(
			"Team notes: 2 changes since ",
		);
	});
});

describe("Devices changes that wait", () => {
	const HELD_UP = "Newer updates from Sam's laptop in Work team are waiting too.";
	const several = {
		label: "Waiting for your choice",
		spaces: [
			{
				label: "Work team",
				changes: [
					{ cause: "two_copies", count: 3, message: "3 changes wait.", titles: ["One", "Two"] },
					{ cause: "unclear_move", count: 1, message: "An update waits.", titles: [] },
				],
				note: HELD_UP,
			},
		],
	};
	const cell = () => document.querySelector(".devices-table-device");
	const show = (state: "exchange_succeeded" | "needs_attention") => {
		const evidence = peerEvidence();
		const { syncHealth } = evidence;
		const worked = { state: "succeeded" as const };
		mount(intent(), reconciliation(), {
			peerSyncMetadata: [
				{
					...evidence,
					waiting: several,
					syncHealth: {
						...syncHealth,
						state,
						send: { ...syncHealth.send, ...worked },
						receive: { ...syncHealth.receive, ...worked },
					},
				},
			],
		});
		return cell()?.querySelector(".sync-health-state");
	};

	it("names each change, the ones not listed and what they hold up", () => {
		const chip = show("exchange_succeeded");

		expect(chip?.textContent).toContain("Sync: Waiting for your choice");
		expect(chip?.getAttribute("data-state")).toBe("stale");
		const items = [...(cell()?.querySelectorAll(".devices-waiting-changes li") ?? [])];
		expect(items.map((item) => item.textContent)).toEqual(["One", "Two", "and 1 more"]);
		const texts = [...(cell()?.querySelectorAll(".devices-waiting-changes p") ?? [])];
		expect(texts.map((text) => text.textContent)).toEqual([
			"3 changes wait.",
			"An update waits.",
			HELD_UP,
		]);
	});

	it("shows a failed attempt before the changes that wait", () => {
		const chip = show("needs_attention");
		expect(chip?.textContent).toContain("Sync: Attempt failed");
		expect(chip?.getAttribute("data-state")).toBe("needs_attention");
	});
});

describe("Devices peer state presentation", () => {
	it("names a failed latest attempt while preserving both historical direction successes", () => {
		// Arrange: the peer-level result contains evidence that direction results cannot override.
		const peer = peerEvidence();
		// Act
		mount(intent(), reconciliation(), { peerSyncMetadata: [peer] });
		// Assert
		const row = document.getElementById("device-identity-card-device-address-fingerprint-secret");
		const name = row?.querySelector(".devices-table-device");
		expect(name?.textContent).toContain("Work Laptop");
		expect(name?.querySelector(".sync-health-state")?.textContent).toContain(
			"Sync: Attempt failed",
		);
		expect(name?.querySelector(".sync-health-state")?.closest("details")).toBeNull();
		expect(row?.querySelectorAll(".device-sync-direction[data-state='succeeded']")).toHaveLength(2);
		const attemptFailure = row?.querySelector(".device-sync-health > .sync-health-state");
		expect(attemptFailure?.textContent).toBe("!Latest sync attempt failed");
		expect(attemptFailure?.closest("details")).toBeNull();
		expect(attemptFailure?.querySelector("[title], time")).toBeNull();
		expect(
			[...(row?.querySelectorAll(".device-sync-freshness") ?? [])].map((node) =>
				node.getAttribute("title"),
			),
		).toEqual(
			Array(2).fill(`Last success: ${formatTimestamp(peer.syncHealth.send.last_success_at)}`),
		);
		expect(row?.querySelector(".device-sync-directions")?.textContent).not.toMatch(
			/caught up|up to date/i,
		);
	});

	it.each([
		{ send: true, receive: false, label: "Send failed" },
		{ send: false, receive: true, label: "Receive failed" },
		{ send: true, receive: true, label: "Send and receive failed" },
	])("names the failing direction beside the device: $label", ({ send, receive, label }) => {
		// Arrange: the name must identify failure without opening diagnostics.
		const peer = peerEvidence();
		const syncHealth = {
			...peer.syncHealth,
			send: {
				...peer.syncHealth.send,
				state: send ? ("needs_attention" as const) : ("succeeded" as const),
			},
			receive: {
				...peer.syncHealth.receive,
				state: receive ? ("needs_attention" as const) : ("succeeded" as const),
			},
		};
		// Act
		mount(intent(), reconciliation(), { peerSyncMetadata: [{ ...peer, syncHealth }] });
		// Assert
		const status = document.querySelector(".devices-table-device .sync-health-state");
		expect(status?.textContent).toContain(`Sync: ${label}`);
		expect(status?.closest("details")).toBeNull();
		expect(status?.textContent).not.toContain("Exchange succeeded");
		expect(document.body.textContent).not.toContain("Latest sync attempt failed");
	});

	it.each(["syncStatusUnavailable", "refreshError", "peerUnavailable"] as const)(
		"replaces retained success in the name and directions when %s",
		(unavailable) => {
			// Arrange
			const peer = {
				...peerEvidence(),
				syncHealth: { ...peerEvidence().syncHealth, state: "exchange_succeeded" as const },
			};
			mount(intent(), reconciliation(), { peerSyncMetadata: [peer] });
			const row = () =>
				document.getElementById("device-identity-card-device-address-fingerprint-secret");
			expect(row()?.querySelector(".sync-health-state")?.textContent).toContain("OK");
			// Act
			mount(intent(), reconciliation(), {
				peerSyncMetadata: [{ ...peer, statusAvailable: unavailable !== "peerUnavailable" }],
				syncStatusUnavailable: unavailable === "syncStatusUnavailable",
				refreshError: unavailable === "refreshError",
			});
			// Assert
			expect(
				row()?.querySelector(".devices-table-device .sync-health-state")?.textContent,
			).toContain("Not verified");
			expect(
				[...(row()?.querySelectorAll(".device-sync-freshness") ?? [])].map(
					(node) => node.textContent,
				),
			).toEqual(["No verified success", "No verified success"]);
			expect(row()?.querySelector(".device-sync-directions")?.textContent).not.toMatch(
				/\bOK\b|Exchange succeeded|caught up|up to date/i,
			);
		},
	);
});

describe("Devices direct sync refusals", () => {
	it("names a direct sync refusal beside the device and shows its next step", () => {
		// Arrange: both directions failed because this device refused the direct connection.
		const peer = peerEvidence();
		const failed = { ...peer.syncHealth.send, state: "needs_attention" as const };
		const refused = {
			...peer,
			directSyncRefusal: "legacy_not_allowed",
			syncHealth: { state: "needs_attention" as const, send: failed, receive: failed },
		};
		// Act
		mount(intent(), reconciliation(), { peerSyncMetadata: [refused] });
		// Assert
		const row = document.getElementById("device-identity-card-device-address-fingerprint-secret");
		expect(row?.querySelector(".devices-table-device .sync-health-state")?.textContent).toContain(
			"Sync: Encrypted sync failed",
		);
		expect(row?.querySelector(".device-sync-refusal")?.textContent).toBe(
			"The devices couldn't open an encrypted connection. Check that both devices run the latest codemem. If they do, check the saved address and network connection.",
		);
	});

	it("shows no refusal step for an unknown code or unavailable status", () => {
		const peer = { ...peerEvidence(), directSyncRefusal: "future_refusal" };
		mount(intent(), reconciliation(), { peerSyncMetadata: [peer] });
		const row = document.getElementById("device-identity-card-device-address-fingerprint-secret");
		expect(row?.querySelector(".sync-health-state")?.textContent).toContain("Sync: Attempt failed");
		expect(row?.querySelector(".device-sync-refusal")).toBeNull();

		mount(intent(), reconciliation(), {
			peerSyncMetadata: [
				{ ...peer, directSyncRefusal: "legacy_not_allowed", statusAvailable: false },
			],
		});
		expect(document.querySelector(".device-sync-refusal")).toBeNull();
	});

	it("shows the update hint only while sync is failing or stale", () => {
		const updateHint = "This device may need a newer codemem.";
		const peer = { ...peerEvidence(), updateHint };
		const next = () => document.querySelector(".device-sync-refusal")?.textContent ?? null;

		mount(intent(), reconciliation(), {
			peerSyncMetadata: [{ ...peer, syncHealth: { ...peer.syncHealth, state: "stale" as const } }],
		});
		expect(next()).toBe(updateHint);

		mount(intent(), reconciliation(), {
			peerSyncMetadata: [
				{ ...peer, syncHealth: { ...peer.syncHealth, state: "exchange_succeeded" as const } },
			],
		});
		expect(next()).toBeNull();
	});
});

describe("Devices sync peer identity", () => {
	it("does not guess which peer to sync when validated aliases match multiple peers", () => {
		const matchedInventory = inventory([
			inventoryItem("device-address-fingerprint-secret", "Work Laptop", "configured", {
				validatedFingerprint: "validated-test-key",
				evidenceDeviceIds: ["device-address-fingerprint-secret", "peer-a", "peer-b"],
			}),
		]);
		const peers = ["peer-a", "peer-b"].map((deviceId) => ({
			deviceId,
			paired: true,
			status: "ok" as const,
			lastSyncAt: null,
			recentIn: 0,
			recentOut: 0,
			statusAvailable: true,
		}));
		const projected = projectDevices(
			intent(),
			reconciliation(),
			projects,
			[],
			[],
			matchedInventory,
			undefined,
			peers,
		);
		expect(projected.devices[0]?.syncPeer).toBeNull();
	});

	it("targets a sole validated paired alias by its peer ID, not the display device ID", async () => {
		const onSyncDevice = vi.fn(async () => ({
			message: "Sync finished.",
			tone: "success" as const,
		}));
		mount(intent(), reconciliation(), {
			inventory: inventory([
				inventoryItem("device-address-fingerprint-secret", "Work Laptop", "configured", {
					validatedFingerprint: "validated-test-key",
					evidenceDeviceIds: ["device-address-fingerprint-secret", "peer-alias"],
				}),
			]),
			peerSyncMetadata: [
				{
					deviceId: "peer-alias",
					paired: true,
					status: "ok",
					lastSyncAt: null,
					recentIn: 0,
					recentOut: 1,
					statusAvailable: true,
				},
			],
			onSyncDevice,
		});
		const row = document.getElementById("device-identity-card-device-address-fingerprint-secret");
		const menu = openActionMenu(row ?? document);
		await act(async () =>
			menu.querySelector<HTMLButtonElement>('[aria-label="Sync Work Laptop"]')?.click(),
		);
		expect(onSyncDevice).toHaveBeenCalledExactlyOnceWith("peer-alias");
	});
});

describe("Devices sync progress", () => {
	it("shows progress without running a second sync for the same peer", async () => {
		let resolveSync: (result: { message: string; tone: "success" }) => void = () => {};
		const result = new Promise<{ message: string; tone: "success" }>((resolve) => {
			resolveSync = resolve;
		});
		const onSyncDevice = vi.fn(() => result);
		mount(intent(), reconciliation(), {
			peerSyncMetadata: [
				{
					deviceId: "device-address-fingerprint-secret",
					paired: true,
					status: "ok",
					lastSyncAt: null,
					recentIn: 0,
					recentOut: 0,
					statusAvailable: true,
				},
			],
			onSyncDevice,
		});
		const row = () =>
			document.getElementById("device-identity-card-device-address-fingerprint-secret");
		let syncMenu = openActionMenu(row() ?? document);
		await act(async () =>
			syncMenu.querySelector<HTMLButtonElement>('[aria-label="Sync Work Laptop"]')?.click(),
		);
		expect(row()?.querySelector(".devices-table-sync")?.textContent).toContain(
			"Syncing Work Laptop…",
		);
		syncMenu = openActionMenu(row() ?? document);
		expect(
			syncMenu.querySelector<HTMLButtonElement>('[aria-label="Sync Work Laptop"]')?.disabled,
		).toBe(true);
		await act(async () =>
			syncMenu.querySelector<HTMLButtonElement>('[aria-label="Sync Work Laptop"]')?.click(),
		);
		expect(onSyncDevice).toHaveBeenCalledTimes(1);
		await act(async () => {
			resolveSync({ message: "Sync finished.", tone: "success" });
			await result;
		});
		expect(row()?.querySelector(".devices-table-sync")?.textContent).toContain("Sync finished.");
	});
});

describe("Devices focus and inventory", function devicesFocusAndInventoryTests() {
	it("focuses a requested setup card only after inventory content renders", () => {
		state.pendingDeviceIdentityFocus = "setup-device";
		mount(intent(), reconciliation(), { loading: true });
		expect(state.pendingDeviceIdentityFocus).toBe("setup-device");

		mount(intent(), reconciliation(), {
			inventory: inventory([inventoryItem("setup-device", "Setup device", "setup_required")]),
		});

		expect(document.activeElement).toBe(
			document.getElementById("device-identity-card-setup-device"),
		);
		expect(state.pendingDeviceIdentityFocus).toBeUndefined();
	});

	it("counts visible setup devices as availability unknown", () => {
		mount(intent({ identityDevices: [] }), reconciliation(), {
			inventory: inventory([
				inventoryItem("setup-device", "Setup device", "setup_required"),
				inventoryItem("pair-device", "Pair device", "pairing_required"),
			]),
		});

		expect(document.body.textContent).toContain("Setup device");
		expect(document.body.textContent).toContain("Pair device");
		expect(document.querySelector(".devices-summary-counts")?.textContent).toContain("2 unknown");
	});

	it("lists service devices in a collapsed list without pairing or availability counts", () => {
		mount(intent({ identityDevices: [] }), reconciliation(), {
			inventory: inventory([
				inventoryItem("pair-device", "Pair device", "pairing_required"),
				inventoryItem("relay-probe", "Relay health probe", "service", {
					sources: ["coordinator_enrollment"],
				}),
			]),
		});

		const services = document.querySelector<HTMLDetailsElement>(".devices-coordinator-services");
		expect(services?.open).toBe(false);
		expect(services?.querySelector("summary")?.textContent).toBe("Coordinator services");
		const rows = [...(services?.querySelectorAll("li") ?? [])];
		expect(rows.map((row) => row.textContent)).toEqual([
			"Relay health probe · Run by the coordinator",
		]);
		expect(document.querySelector("#service-devices-heading")).toBeNull();
		expect(document.body.textContent).not.toContain("Service devices");
		expect(document.querySelector('[aria-label="Pair Relay health probe"]')).toBeNull();
		expect(document.querySelector("#device-identity-card-relay-probe")).toBeNull();
		expect(document.querySelector(".devices-summary-counts")?.textContent).toContain("1 unknown");
		expect(document.querySelector(".devices-heading-count")?.textContent).toBe("· 1");
	});

	it("omits the coordinator services list when there are no service devices", () => {
		mount(intent({ identityDevices: [] }), reconciliation(), {
			inventory: inventory([inventoryItem("pair-device", "Pair device", "pairing_required")]),
		});

		expect(document.querySelector(".devices-coordinator-services")).toBeNull();
	});

	it("counts a retired device as revoked instead of listing it", () => {
		mount(intent(), reconciliation(), {
			inventory: inventory([
				inventoryItem("device-address-fingerprint-secret", "Work Laptop", "retired", {
					sources: ["identity_binding", "coordinator_enrollment"],
				}),
			]),
		});

		expect(document.querySelector(".devices-table-row")).toBeNull();
		// The intent fixture already holds one revoked device, so the retired one makes two.
		expect(document.body.textContent).toContain(
			"2 revoked devices are not included in the active list.",
		);
		expect(document.querySelector('[aria-label="Pair Work Laptop"]')).toBeNull();
	});

	it("doesn't count another person's retired coordinator-only device", () => {
		mount(intent(), reconciliation(), {
			inventory: inventory([
				inventoryItem("someone-else", "Teammate laptop", "retired", {
					sources: ["coordinator_enrollment"],
				}),
			]),
		});

		// Only the intent fixture's own revoked device is counted.
		expect(document.body.textContent).toContain(
			"1 revoked device is not included in the active list.",
		);
		expect(document.body.textContent).not.toContain("Teammate laptop");
	});

	it("does not render conflicted binding evidence as a configured device", () => {
		state.pendingDeviceIdentityFocus = "device-address-fingerprint-secret";
		mount(intent(), reconciliation(), {
			inventory: inventory([
				inventoryItem("conflicted-alias", "Work Laptop", "conflicted", {
					evidenceDeviceIds: ["conflicted-alias", "device-address-fingerprint-secret"],
				}),
			]),
		});

		const matchingCards = [...document.querySelectorAll<HTMLElement>("article")].filter(
			(card) => card.querySelector("h3")?.textContent === "Work Laptop",
		);
		expect(matchingCards).toHaveLength(1);
		expect(matchingCards[0].textContent).toContain("Review required");
		expect(matchingCards[0].textContent).not.toContain("Configured");
		expect(document.activeElement).toBe(matchingCards[0]);
		expect(state.pendingDeviceIdentityFocus).toBeUndefined();
	});

	it("retains requested setup focus through degraded inventory and applies it after recovery", () => {
		state.pendingDeviceIdentityFocus = "setup-device";
		mount(intent(), reconciliation(), { inventoryUnavailable: true });
		expect(state.pendingDeviceIdentityFocus).toBe("setup-device");

		mount(intent(), reconciliation(), {
			inventory: inventory([inventoryItem("setup-device", "Setup device", "setup_required")]),
		});
		expect(document.activeElement).toBe(
			document.getElementById("device-identity-card-setup-device"),
		);
		expect(state.pendingDeviceIdentityFocus).toBeUndefined();
	});

	it("does not claim there are no configured devices when a fallback card is visible", () => {
		mount(intent({ identityDevices: [] }), reconciliation(), {
			inventory: inventory([
				inventoryItem("configured-fallback", "Configured fallback", "configured"),
			]),
		});

		expect(document.body.textContent).toContain("Configured fallback");
		expect(document.querySelector(".devices-summary-counts")?.textContent).toContain("1 unknown");
		expect(document.body.textContent).not.toContain("No configured devices are registered.");
		expect(document.body.textContent).not.toContain("No other devices");
	});
});

describe("Device pairing entry point", () => {
	it("keeps pairing on Devices and explains it in place", () => {
		const onNavigate = vi.fn();
		mount(intent(), reconciliation(), {
			inventory: inventory([
				inventoryItem("device-address-fingerprint-secret", "Work Laptop", "configured", {
					isLocal: true,
				}),
			]),
			onNavigate,
		});

		expect(document.querySelector("#devices-heading")?.textContent).toBe("Devices · 1");
		expect(document.body.textContent).toContain("No other devices");
		expect(document.body.textContent).not.toContain("1 unknown");
		expect(document.querySelector(".devices-summary-counts")).toBeNull();
		expect(document.body.textContent).toContain("Check device health");
		const buttons = [...document.querySelectorAll("button")];
		expect(buttons.filter((button) => button.textContent === "Pair a device")).toHaveLength(1);
		expect(document.querySelectorAll(".devices-table-row")).toHaveLength(0);

		const howPairingWorks = buttons.find((button) => button.textContent === "How pairing works");
		act(() => howPairingWorks?.click());
		const panel = document.getElementById("devices-pairing-panel");
		expect(panel?.textContent).toContain(
			"Generate a pairing payload on the device you want to connect, then accept it here.",
		);
		expect(panel?.textContent?.match(/codemem sync pair --payload-only/g)).toHaveLength(1);
		expect(panel?.textContent).toContain("Accept a pairing payload");
		expect(panel?.querySelector("textarea")).not.toBeNull();
		expect(panel?.textContent).toContain("Each device must accept the other’s payload");
		expect(onNavigate).not.toHaveBeenCalled();
	});

	it("takes a pairing code Sharing handed over and opens the form", () => {
		setPendingPairingCode("pairing-code-from-sharing");
		mount(intent(), reconciliation());

		const field = document.querySelector<HTMLTextAreaElement>("#devices-pairing-code");
		expect(document.getElementById("devices-pairing-panel")).not.toBeNull();
		expect(field?.value).toBe("pairing-code-from-sharing");
		expect(hasPendingPairingCode()).toBe(false);
	});

	it("opens the form for a code handed over after Devices is already showing", async () => {
		mount(intent(), reconciliation());
		expect(document.getElementById("devices-pairing-panel")).toBeNull();

		await act(async () => setPendingPairingCode("late-code"));

		expect(document.getElementById("devices-pairing-panel")).not.toBeNull();
		expect(document.querySelector<HTMLTextAreaElement>("#devices-pairing-code")?.value).toBe(
			"late-code",
		);
	});

	it("reviews a pairing code and saves the pairing through the form", async () => {
		const pairingApi = {
			review: vi.fn(async () => ({
				deviceId: "new-laptop-id",
				fingerprint: "fingerprint-1",
				addresses: ["10.0.0.4:7337"],
			})),
			save: vi.fn(async () => undefined),
		};
		const onCommitted = vi.fn(async () => true);
		mount(intent(), reconciliation(), { pairingApi, onCommitted });
		act(() =>
			[...document.querySelectorAll<HTMLButtonElement>("button")]
				.find((button) => button.textContent === "Pair a device")
				?.click(),
		);
		const field = document.querySelector<HTMLTextAreaElement>("#devices-pairing-code");
		if (!field) throw new Error("pairing form missing");
		act(() => {
			field.value = "pairing-code";
			field.dispatchEvent(new Event("input", { bubbles: true }));
		});
		const submit = () => document.querySelector<HTMLButtonElement>(".devices-pairing-form button");
		await act(async () => submit()?.click());
		await act(async () => {});

		const panel = document.getElementById("devices-pairing-panel");
		expect(pairingApi.review).toHaveBeenCalledExactlyOnceWith("pairing-code");
		expect(panel?.textContent).toContain("new-laptop-id");
		expect(panel?.textContent).toContain("fingerprint-1");
		expect(panel?.textContent).toContain("10.0.0.4:7337");
		expect(submit()?.textContent).toBe("Save pairing");

		await act(async () => submit()?.click());
		await act(async () => {});

		expect(pairingApi.save).toHaveBeenCalledExactlyOnceWith("pairing-code");
		expect(onCommitted).toHaveBeenCalledOnce();
		expect(panel?.textContent).toContain(
			"Pairing saved on this device. Team and Project access is unchanged.",
		);
	});

	it("sends a Team or Project invitation to Sharing instead of pairing", async () => {
		const pairingApi = { review: vi.fn(async () => null), save: vi.fn() };
		mount(intent(), reconciliation(), { pairingApi });
		act(() =>
			[...document.querySelectorAll<HTMLButtonElement>("button")]
				.find((button) => button.textContent === "Pair a device")
				?.click(),
		);
		const field = document.querySelector<HTMLTextAreaElement>("#devices-pairing-code");
		if (!field) throw new Error("pairing form missing");
		act(() => {
			field.value = "team-invitation";
			field.dispatchEvent(new Event("input", { bubbles: true }));
		});

		await act(async () =>
			document.querySelector<HTMLButtonElement>(".devices-pairing-form button")?.click(),
		);
		await act(async () => {});

		expect(document.getElementById("devices-pairing-panel")?.textContent).toContain(
			"Accept invitations in Sharing → Invitations.",
		);
		expect(pairingApi.save).not.toHaveBeenCalled();
	});
});

describe("Device pairing availability", () => {
	it("keeps the availability summary when no coordinator is configured", () => {
		const localInventory = inventory([]);
		localInventory.coordinatorEvidence = {
			availability: "unavailable",
			safeErrorCode: "coordinator_not_configured",
		};
		mount(intent(), reconciliation(), { inventory: localInventory });

		expect(document.querySelector(".devices-summary-bar")).not.toBeNull();
		expect(document.querySelector(".devices-summary-counts")?.textContent).toContain("1 available");
		expect(document.body.textContent).not.toContain("Coordinator unreachable");

		mount(intent({ identityDevices: [] }), reconciliation(), { inventory: localInventory });
		expect(document.querySelector(".devices-summary-counts")).toBeNull();
		expect(document.body.textContent).toContain("No other devices");
		expect(document.body.textContent).not.toContain("Coordinator unreachable");
	});

	it("shows setup guidance instead of Retry for incomplete coordinator settings", () => {
		const setupInventory = inventory([]);
		setupInventory.coordinatorEvidence = {
			availability: "unavailable",
			safeErrorCode: "coordinator_configuration_required",
		};
		mount(intent(), reconciliation(), { inventory: setupInventory, onRetry: vi.fn() });
		expect(document.body.textContent).toContain("Complete coordinator setup");
		expect(document.body.textContent).toContain(
			"Set the coordinator URL and group in Settings, then refresh Devices.",
		);
		expect(document.body.textContent).not.toMatch(/admin(istrator)? secret/);
		expect(document.body.textContent).not.toContain("Coordinator unreachable");
		expect(
			[...document.querySelectorAll("button")].some((button) => button.textContent === "Retry"),
		).toBe(false);
	});

	it("shows the device summary when only the admin secret is missing", () => {
		const memberInventory = inventory([]);
		memberInventory.coordinatorEvidence = {
			availability: "unavailable",
			safeErrorCode: "coordinator_admin_secret_missing",
		};
		mount(intent(), reconciliation(), { inventory: memberInventory });

		expect(document.querySelector(".devices-summary-bar")).not.toBeNull();
		expect(document.querySelector(".devices-coordinator-status")).toBeNull();
		expect(document.body.textContent).not.toContain("Complete coordinator setup");
	});

	it("replaces the summary with a retryable coordinator status while unreachable", () => {
		const onRetry = vi.fn();
		const unavailableInventory = inventory([]);
		unavailableInventory.coordinatorEvidence = {
			availability: "unavailable",
			safeErrorCode: "coordinator_unreachable",
		};
		mount(intent({ identityDevices: [] }), reconciliation(), {
			inventory: unavailableInventory,
			onRetry,
		});

		expect(document.querySelector(".devices-summary-bar")).toBeNull();
		expect(document.querySelector(".devices-coordinator-status")?.textContent).toContain(
			"Coordinator unreachable",
		);
		const retry = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
			(button) => button.textContent === "Retry",
		);
		act(() => retry?.click());
		expect(onRetry).toHaveBeenCalledOnce();
	});
});
describe("Devices coordinator evidence status", () => {
	it("distinguishes oversized coordinator evidence from an outage", () => {
		const onNavigate = vi.fn();
		const oversizedInventory = inventory([]);
		oversizedInventory.coordinatorEvidence = {
			availability: "unavailable",
			safeErrorCode: "coordinator_evidence_too_large",
		};
		mount(intent({ identityDevices: [] }), reconciliation(), {
			inventory: oversizedInventory,
			onNavigate,
		});

		expect(document.body.textContent).toContain("Coordinator data too large");
		expect(document.body.textContent).not.toContain("Coordinator unreachable");
		const health = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
			(button) => button.textContent === "Check device health",
		);
		act(() => health?.click());
		expect(onNavigate).toHaveBeenCalledWith("health");
	});
});
describe("Devices reconciliation focus", function devicesReconciliationFocusTests() {
	it("surfaces safe coordinator reconciliation attention without inferring ownership", () => {
		mount(intent(), reconciliation(), {
			coordinatorEnrollmentIssueCount: 1,
			inventory: inventory([]),
		});

		const attention = document.querySelector<HTMLElement>(
			'[aria-labelledby="devices-coordinator-reconciliation-heading"]',
		);
		expect(attention?.textContent).toContain("1 setup issue needs review.");
		expect(attention?.querySelector("button")?.textContent).toBe("View setup issues");
		expect(attention?.textContent).not.toContain("Advanced diagnostics");
		expect(attention?.textContent).not.toMatch(/fingerprint|group[_ -]?id|coordinator[_ -]?id/i);
	});

	it("keeps coordinator reconciliation attention visible when inventory is unavailable", () => {
		mount(intent(), reconciliation(), {
			coordinatorEnrollmentIssueCount: 1,
			inventoryUnavailable: true,
		});

		const attention = document.querySelector<HTMLElement>(
			'[aria-labelledby="devices-coordinator-reconciliation-heading"]',
		);
		expect(attention?.textContent).toContain("1 setup issue needs review.");
		expect(attention?.querySelector("button")?.textContent).toBe("View setup issues");
	});

	it("offers enrollment review without fetching issue details before activation", () => {
		// Arrange
		const onNavigate = vi.fn();
		const loadSyncStatus = vi
			.spyOn(syncApi, "loadSyncStatus")
			.mockRejectedValue(new Error("Unexpected API call"));
		// Act
		mount(intent(), reconciliation(), {
			coordinatorEnrollmentIssueCount: 1,
			inventory: inventory([inventoryItem("setup-device", "Setup device", "setup_required")]),
			onNavigate,
		});

		const attention = document.querySelector<HTMLElement>(
			'[aria-labelledby="devices-coordinator-reconciliation-heading"]',
		);
		// Assert
		expect(attention?.textContent).toContain("1 setup issue needs review.");
		expect(attention?.querySelector("button")?.textContent).toBe("View setup issues");
		expect(loadSyncStatus).not.toHaveBeenCalled();
		expect(onNavigate).not.toHaveBeenCalled();
	});
});

describe("Device row focus restoration", () => {
	it("restores details-panel focus to the device menu after regrouping", () => {
		mount(intent(), reconciliation());
		const graph = intent();
		const device = graph.identityDevices[0];
		const identity = graph.identities[0];
		if (!device || !identity) throw new Error("fixture missing");
		const details = document.getElementById(`device-details-${device.deviceId}`);
		if (!details) throw new Error("details missing");
		details.hidden = false;
		const control = document.createElement("button");
		control.textContent = "Details control";
		details.appendChild(control);
		control.focus();
		graph.identities.push({ ...identity, identityId: "other-owner", displayName: "Other owner" });
		device.identityId = "other-owner";
		mount(graph, reconciliation());
		expect(document.activeElement).toBe(
			document.getElementById(`device-actions-${device.deviceId}`),
		);
	});
	it("omits Team navigation without a handler and counts unavailable direct projects", () => {
		const graph = intent();
		const edge = graph.projectRecipients.find((edge) => edge.recipientKind === "identity");
		if (!edge) throw new Error("direct share missing");
		graph.projectRecipients.push({ ...edge, canonicalProjectIdentity: "unavailable-project" });
		mount(graph, reconciliation());
		expect(document.querySelector(".devices-identity-header")?.textContent).toContain(
			"Direct shares: 2",
		);
		expect(
			[...document.querySelectorAll("button")].some(
				(button) => button.textContent === "Team projects →",
			),
		).toBe(false);
	});
});

describe("Device row focus restoration across inventory refresh", () => {
	it("focuses a projected configured-device card from its canonical inventory ID", () => {
		state.pendingDeviceIdentityFocus = "canonical-alias";
		mount(intent(), reconciliation(), {
			inventory: inventory([
				inventoryItem("canonical-alias", "Work Laptop", "configured", {
					evidenceDeviceIds: ["canonical-alias", "device-address-fingerprint-secret"],
				}),
			]),
		});

		expect(document.activeElement).toBe(
			document.getElementById("device-identity-card-device-address-fingerprint-secret"),
		);
		expect(state.pendingDeviceIdentityFocus).toBeUndefined();
	});

	it("keeps an open rebind form open when Change Identity is chosen again", async () => {
		mount(intentWithAlternateIdentity(), reconciliation(), {
			inventory: inventory([
				inventoryItem("canonical-alias", "Work Laptop", "configured", {
					evidenceDeviceIds: ["canonical-alias", "device-address-fingerprint-secret"],
				}),
			]),
		});
		const changeIdentity = () =>
			[...openActionMenu().querySelectorAll<HTMLButtonElement>("button")].find(
				(button) => button.textContent === "Change Identity…",
			);

		let changeAction = changeIdentity();
		await act(async () => {
			changeAction?.click();
			await Promise.resolve();
		});
		const trigger = document.getElementById(
			"configured-rebind-trigger-device-address-fingerprint-secret",
		);
		expect(trigger?.getAttribute("aria-expanded")).toBe("true");

		changeAction = changeIdentity();
		await act(async () => {
			changeAction?.click();
			await Promise.resolve();
		});

		expect(trigger?.getAttribute("aria-expanded")).toBe("true");
		await vi.waitFor(() =>
			expect(document.activeElement).toBe(
				document.getElementById("configured-rebind-device-address-fingerprint-secret"),
			),
		);
	});

	it("does not apply delayed setup focus after the user moves focus within Devices", () => {
		const needsAttention = reconciliation({
			items: reconciliation().items.map((item) =>
				item.canonicalProjectIdentity === "project-direct-filter-id"
					? { ...item, state: "needs_attention", label: "Needs attention" }
					: item,
			),
		});
		mount(intent(), needsAttention, { inventoryUnavailable: true, onNavigate: vi.fn() });
		const action = document.querySelector<HTMLButtonElement>(
			'[aria-label="Actions for Work Laptop"]',
		);
		if (!action) throw new Error("Devices action missing");
		action.focus();
		state.pendingDeviceIdentityFocus = "setup-device";

		mount(intent(), needsAttention, {
			inventory: inventory([inventoryItem("setup-device", "Setup device", "setup_required")]),
			onNavigate: vi.fn(),
		});

		expect(document.activeElement).not.toBe(
			document.getElementById("device-identity-card-setup-device"),
		);
		expect(state.pendingDeviceIdentityFocus).toBeUndefined();
	});
});

describe("Device menu polling focus", () => {
	it("keeps focus on the new portalled navigation action when polling changes its label", () => {
		// Arrange: both actions navigate to Sharing, but their labels reflect different states.
		const waiting = reconciliation({
			items: reconciliation().items.map((item) => ({
				...item,
				state: "waiting",
				label: "Waiting",
			})),
		});
		const attention = reconciliation({
			items: reconciliation().items.map((item) => ({
				...item,
				state: "needs_attention",
				label: "Needs attention",
			})),
		});
		mount(intent(), waiting, { onNavigate: vi.fn() });
		const menu = openActionMenu();
		const action = menu.querySelector<HTMLButtonElement>(
			'[aria-label="View sharing status for Work Laptop"]',
		);
		if (!action) throw new Error("Waiting navigation action missing");
		act(() => action.focus());
		// Act
		mount(intent(), attention, { onNavigate: vi.fn() });
		// Assert: the new item, not the hidden background trigger, receives focus.
		const updated = document.querySelector<HTMLButtonElement>(
			'[role="menu"] [aria-label="Review sharing for Work Laptop"]',
		);
		expect(updated).not.toBeNull();
		expect(updated).not.toBe(action);
		expect(document.activeElement).toBe(updated);
		expect(document.activeElement).not.toBe(
			document.getElementById("device-actions-device-address-fingerprint-secret"),
		);
	});

	it("restores focus when a conditional row action disappears", () => {
		document.body.insertAdjacentHTML("beforeend", '<button id="tabBtn-devices">Devices</button>');
		const element = document.getElementById("mount");
		if (!element) throw new Error("mount missing");
		act(() =>
			mountDevices(
				element,
				intent(),
				reconciliation(),
				projects,
				[{ deviceId: "device-address-fingerprint-secret", state: "offline" }],
				{ onNavigate: vi.fn() },
			),
		);
		const action = [
			...openActionMenu(element).querySelectorAll<HTMLButtonElement>(".feed-menu-item"),
		].find((button) => button.textContent === "Check device health");
		action?.focus();

		mount(intent(), reconciliation(), { onNavigate: vi.fn() });

		expect(document.activeElement).toBe(
			document.querySelector('[aria-label="Actions for Work Laptop"]'),
		);
	});
});
it("restores focus from Details after its device is removed", () => {
	document.body.insertAdjacentHTML("beforeend", '<button id="tabBtn-devices">Devices</button>');
	mount(intent(), reconciliation(), { onNavigate: vi.fn() });
	const details = [...openActionMenu().querySelectorAll<HTMLButtonElement>(".feed-menu-item")].find(
		(button) => button.textContent === "Device details",
	);
	expect(details).toBeDefined();
	details?.focus();
	const graph = intent();
	graph.identityDevices = [];
	mount(graph, reconciliation(), { onNavigate: vi.fn() });
	expect(document.activeElement).toBe(document.getElementById("tabBtn-devices"));
});

it.each(["Canonical device", "Unnamed device", "Canonical device lab", "Travel laptop"])(
	"normalizes only exact system placeholder %s",
	(displayName) => {
		const graph = intent();
		graph.identityDevices = graph.identityDevices.map((device) => ({ ...device, displayName }));
		const projected = projectDevices(graph, reconciliation(), projects, []);
		expect(projected.devices[0]?.displayName).toBe(
			displayName === "Canonical device" ? "Unnamed device" : displayName,
		);
	},
);

describe("Device access projection", () => {
	it("retains requested device focus while a refresh is showing stale inventory", () => {
		state.pendingDeviceIdentityFocus = "new-device";

		mount(intent(), reconciliation(), {
			inventory: inventory([]),
			refreshError: true,
		});

		expect(state.pendingDeviceIdentityFocus).toBe("new-device");
	});

	it("projects direct access without inferring per-device Team access from membership intent", () => {
		const graph = intent();
		const before = JSON.stringify(graph);

		const result = projectDevices(graph, reconciliation(), projects, [
			{ deviceId: "device-address-fingerprint-secret", state: "available" },
		]);

		expect(result.devices).toHaveLength(1);
		expect(result.revokedDeviceCount).toBe(1);
		expect(result.devices[0]).toMatchObject({
			displayName: "Work Laptop",
			identityName: "Adam & Co",
			availabilityLabel: "Available",
			statusState: "active",
			action: null,
		});
		expect(result.devices[0]?.directProjects.map((project) => project.displayName)).toEqual([
			"API",
		]);
		expect(result.devices[0]?.inheritedProjects).toEqual([]);
		expect(JSON.stringify(graph)).toBe(before);
	});

	it("does not suggest per-device access through Team membership intent", () => {
		const graph = intent({
			projectRecipients: intent().projectRecipients.filter(
				(recipient) => recipient.recipientKind === "team",
			),
		});

		const result = projectDevices(graph, reconciliation(), projects, [
			{ deviceId: "device-address-fingerprint-secret", state: "available" },
		]);

		expect(result.devices[0]).toMatchObject({
			statusLabel: "Team access unknown",
			statusCopy: "Open Team projects to review shared Project access.",
			action: null,
		});
	});

	it("preserves the health action for unavailable devices with Team membership intent", () => {
		const graph = intent({
			projectRecipients: intent().projectRecipients.filter(
				(recipient) => recipient.recipientKind === "team",
			),
		});

		const result = projectDevices(graph, reconciliation(), projects, [
			{ deviceId: "device-address-fingerprint-secret", state: "offline" },
		]);

		expect(result.devices[0]?.action).toEqual({
			label: "Check device health",
			target: "health",
		});
	});
});
describe("Device runtime aliases", () => {
	it.each([
		{ validated: true, displayName: "Canonical device" },
		{ validated: true, displayName: "" },
		{ validated: false, displayName: "Canonical device" },
	])(
		"uses only validated aliases for runtime and rename controls: $validated / $displayName",
		({ validated, displayName }) => {
			const graph = intent();
			graph.identityDevices = graph.identityDevices.map((device) => ({
				...device,
				displayName,
			}));
			const bindingId = "device-address-fingerprint-secret";
			const deviceInventory = inventory([
				inventoryItem(bindingId, "Studio laptop", "configured", {
					evidenceDeviceIds: [bindingId, "peer-b", "peer-a"],
					validatedFingerprint: validated ? "validated-test-key" : null,
				}),
			]);
			const onNavigate = vi.fn();
			const mount = document.getElementById("mount");
			if (!mount) throw new Error("Missing mount");
			for (const ids of [
				["peer-b", "peer-a"],
				["peer-a", "peer-b"],
			]) {
				act(() =>
					mountDevices(
						mount,
						graph,
						reconciliation(),
						projects,
						[{ deviceId: "peer-a", state: "available" }],
						{
							inventory: deviceInventory,
							onNavigate,
							peerRuntimeMetadata: ids.map((deviceId) => ({
								deviceId,
								runtimeVersion: deviceId === "peer-a" ? "0.42.0" : "0.43.0",
								runtimeVersionObservedAt: null,
							})),
						},
					),
				);
				const row = mount.querySelector(".devices-table-row");
				expect(row?.textContent).toContain("Studio laptop");
				expect(row?.textContent).toContain(validated ? "Available" : "Presence unavailable");
				expect(row?.textContent?.includes("0.42.0")).toBe(validated);
				const action = [
					...openActionMenu(mount).querySelectorAll<HTMLButtonElement>("button"),
				].find((button) => button.textContent === "Rename device…");
				expect(action).toBeDefined();
				if (action) act(() => action.click());
			}
			expect(onNavigate).not.toHaveBeenCalled();
		},
	);
});

describe("Device runtime observation ordering", () => {
	const oldAt = "2026-08-01T00:00:00.000Z";
	const newAt = "2026-08-02T00:00:00.000Z";
	it.each([
		{
			label: "missing direct version",
			directVersion: null,
			directAt: newAt,
			aliasAt: oldAt,
			expected: "0.43.0",
			outage: false,
		},
		{
			label: "newer alias",
			directVersion: "0.42.0",
			directAt: oldAt,
			aliasAt: newAt,
			expected: "0.43.0",
			outage: false,
		},
		{
			label: "untimed direct",
			directVersion: "0.42.0",
			directAt: null,
			aliasAt: newAt,
			expected: "0.43.0",
			outage: false,
		},
		{
			label: "invalid direct timestamp",
			directVersion: "0.42.0",
			directAt: "invalid",
			aliasAt: newAt,
			expected: "0.43.0",
			outage: false,
		},
		{
			label: "newer direct",
			directVersion: "0.42.0",
			directAt: newAt,
			aliasAt: oldAt,
			expected: "0.42.0",
			outage: false,
		},
		{
			label: "timestamp ties",
			directVersion: "0.42.0",
			directAt: newAt,
			aliasAt: newAt,
			expected: "0.42.0",
			outage: false,
		},
		{
			label: "no observation times",
			directVersion: "0.42.0",
			directAt: null,
			aliasAt: null,
			expected: "0.42.0",
			outage: false,
		},
		{
			label: "unavailable aliases",
			directVersion: "0.42.0",
			directAt: oldAt,
			aliasAt: newAt,
			expected: "0.42.0",
			outage: true,
		},
	])(
		"renders the best supported observation: $label",
		({ directVersion, directAt, aliasAt, expected, outage }) => {
			const deviceId = "device-address-fingerprint-secret";
			const deviceInventory = inventory([
				inventoryItem(deviceId, "Work Laptop", "configured", {
					evidenceDeviceIds: [deviceId, "peer-b", "peer-a"],
					validatedFingerprint: "validated-test-key",
				}),
			]);
			const metadata = [
				{ deviceId, runtimeVersion: directVersion, runtimeVersionObservedAt: directAt },
				{ deviceId: "peer-b", runtimeVersion: "0.44.0", runtimeVersionObservedAt: aliasAt },
				{ deviceId: "peer-a", runtimeVersion: "0.43.0", runtimeVersionObservedAt: aliasAt },
			];
			const mount = document.getElementById("mount");
			if (!mount) throw new Error("Missing mount");
			for (const peerRuntimeMetadata of [metadata, [...metadata].reverse()]) {
				act(() =>
					mountDevices(mount, intent(), reconciliation(), projects, [], {
						inventory: deviceInventory,
						inventoryUnavailable: outage,
						peerRuntimeMetadata,
						onNavigate: vi.fn(),
					}),
				);
				expect(mount.querySelector(".devices-table-version")?.textContent).toBe(expected);
				expect(openActionMenu(mount).textContent).toContain("Rename device…");
			}
			if (!outage) {
				const result = projectDevices(
					intent(),
					reconciliation(),
					projects,
					[],
					metadata,
					deviceInventory,
				);
				expect(result.devices[0]?.runtimeVersionObservedAt).toBe(
					expected === "0.42.0" ? directAt : aliasAt,
				);
			}
		},
	);
});

describe("Device runtime metadata", () => {
	it("presents paired-peer runtime metadata without changing device behavior", () => {
		const baseline = projectDevices(
			intent(),
			reconciliation(),
			projects,
			[{ deviceId: "device-address-fingerprint-secret", state: "available" }],
			[
				{
					deviceId: "device-address-fingerprint-secret",
					runtimeVersion: null,
					runtimeVersionObservedAt: null,
				},
			],
		);
		const withVersion = projectDevices(
			intent(),
			reconciliation(),
			projects,
			[{ deviceId: "device-address-fingerprint-secret", state: "available" }],
			[
				{
					deviceId: "device-address-fingerprint-secret",
					runtimeVersion: "0.42.0",
					runtimeVersionObservedAt: "2026-08-11T12:00:00.000Z",
				},
			],
		);
		const withChangedVersion = projectDevices(
			intent(),
			reconciliation(),
			projects,
			[{ deviceId: "device-address-fingerprint-secret", state: "available" }],
			[
				{
					deviceId: "device-address-fingerprint-secret",
					runtimeVersion: "0.43.1",
					runtimeVersionObservedAt: "2026-08-11T13:00:00.000Z",
				},
			],
		);
		const withoutRuntimeMetadata = (projection: (typeof baseline.devices)[number]) => {
			const { reportedRuntimeVersion, runtimeVersionObservedAt, ...deviceBehavior } = projection;
			void reportedRuntimeVersion;
			void runtimeVersionObservedAt;
			return deviceBehavior;
		};

		expect(withVersion.devices[0]).toMatchObject({
			deviceId: "device-address-fingerprint-secret",
			displayName: "Work Laptop",
			identityName: "Adam & Co",
			availability: "available",
			statusState: "active",
			action: null,
			reportedRuntimeVersion: "0.42.0",
			runtimeVersionObservedAt: "2026-08-11T12:00:00.000Z",
		});
		expect(withoutRuntimeMetadata(withVersion.devices[0])).toEqual(
			withoutRuntimeMetadata(baseline.devices[0]),
		);
		expect(withoutRuntimeMetadata(withChangedVersion.devices[0])).toEqual(
			withoutRuntimeMetadata(baseline.devices[0]),
		);
	});

	it("renders a reported Codemem version and falls back for legacy peers", () => {
		mount(intent(), reconciliation(), {
			peerRuntimeMetadata: [
				{
					deviceId: "device-address-fingerprint-secret",
					runtimeVersion: "0.42.0",
					runtimeVersionObservedAt: "2026-08-11T12:00:00.000Z",
				},
			],
		});

		expect(document.querySelector(".devices-table-version")?.textContent).toBe("0.42.0");

		mount(intent(), reconciliation(), {
			peerRuntimeMetadata: [
				{
					deviceId: "device-address-fingerprint-secret",
					runtimeVersion: null,
					runtimeVersionObservedAt: null,
				},
			],
		});
		expect(document.querySelector(".devices-table-version")?.textContent).toBe("—");
	});
});
describe("Device rename saving", () => {
	it("returns focus to the name field after a failed save", async () => {
		vi.useFakeTimers();
		try {
			mount(intent(), reconciliation(), {
				inventory: inventory([inventoryItem("device-fail", "Work Laptop", "configured")]),
				renameDevice: vi.fn().mockRejectedValue(new Error("rename_failed")),
			});
			const item = [
				...openActionMenu().querySelectorAll<HTMLButtonElement>(".feed-menu-item"),
			].find((button) => button.textContent === "Rename device…");
			act(() => item?.click());
			const form = document.querySelector<HTMLFormElement>(".devices-rename-form");
			const input = form?.querySelector<HTMLInputElement>("input");
			if (!form || !input) throw new Error("Rename form missing");
			act(() => {
				input.value = "Desk laptop";
				input.dispatchEvent(new Event("input", { bubbles: true }));
			});
			await act(async () => {
				await vi.runAllTimersAsync();
			});
			form.querySelector<HTMLButtonElement>('button[type="submit"]')?.focus();
			expect(document.activeElement?.getAttribute("type")).toBe("submit");
			await act(async () => {
				form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
				await vi.runAllTimersAsync();
			});
			expect(document.querySelector(".devices-rename [role=status]")?.textContent).toContain(
				"Device name was not saved",
			);
			expect(document.activeElement).toBe(input);
		} finally {
			vi.useRealTimers();
		}
	});

	it("focuses the row actions button when rename is requested during a save", async () => {
		let finish: () => void = () => {};
		const renameDevice = vi.fn(
			() =>
				new Promise<void>((resolve) => {
					finish = resolve;
				}),
		);
		mount(intent(), reconciliation(), {
			inventory: inventory([inventoryItem("device-busy", "Work Laptop", "configured")]),
			renameDevice,
		});
		const menuItem = () =>
			[...openActionMenu().querySelectorAll<HTMLButtonElement>(".feed-menu-item")].find(
				(button) => button.textContent === "Rename device…",
			);
		let renameAction = menuItem();
		act(() => renameAction?.click());
		const form = document.querySelector<HTMLFormElement>(".devices-rename-form");
		const input = form?.querySelector<HTMLInputElement>("input");
		if (!form || !input) throw new Error("Rename form missing");
		act(() => {
			input.value = "Desk laptop";
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => {
			form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
			await Promise.resolve();
		});
		expect(input.disabled).toBe(true);
		renameAction = menuItem();
		await act(async () => {
			renameAction?.click();
			await Promise.resolve();
		});
		await vi.waitFor(() =>
			expect(document.activeElement).toBe(document.querySelector('[id^="device-actions-"]')),
		);
		await act(async () => {
			finish();
			await Promise.resolve();
		});
	});
});

describe("Device rename menu", () => {
	it.each([{ inventoryUnavailable: true }, { refreshError: true }])(
		"disables the rename menu item when the device list is unavailable (%o)",
		(state) => {
			mount(intent(), reconciliation(), {
				inventory: inventory([inventoryItem("device-menu", "Work Laptop", "configured")]),
				...state,
			});
			const item = [
				...openActionMenu().querySelectorAll<HTMLButtonElement>(".feed-menu-item"),
			].find((button) => button.textContent === "Rename device…");
			expect(item?.disabled).toBe(true);
		},
	);

	it("opens rename from the row actions menu and returns focus when cancelled", async () => {
		const renameDevice = vi.fn().mockResolvedValue(undefined);
		mount(intent(), reconciliation(), {
			inventory: inventory([inventoryItem("device-menu", "Work Laptop", "configured")]),
			renameDevice,
		});
		expect(document.querySelector(".devices-table-device button")).toBeNull();
		const openRename = () => {
			const item = [
				...openActionMenu().querySelectorAll<HTMLButtonElement>(".feed-menu-item"),
			].find((button) => button.textContent === "Rename device…");
			if (!item) throw new Error("Rename menu item missing");
			act(() => item.click());
			const form = document.querySelector<HTMLFormElement>(".devices-rename-form");
			if (!form) throw new Error("Rename form missing");
			return form;
		};
		const trigger = document.querySelector('[id^="device-actions-"]');

		const invalid = openRename();
		const invalidInput = invalid.querySelector<HTMLInputElement>("input");
		act(() => {
			if (invalidInput) {
				invalidInput.value = "   ";
				invalidInput.dispatchEvent(new Event("input", { bubbles: true }));
			}
		});
		act(() => {
			invalid.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		});
		expect(document.querySelector(".devices-rename [role=status]")?.textContent).toContain(
			"Enter a device name",
		);
		act(() => {
			invalid.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		});
		expect(document.querySelector(".devices-rename [role=status]")).toBeNull();

		const cancel = [...openRename().querySelectorAll("button")].find(
			(button) => button.textContent === "Cancel",
		);
		act(() => cancel?.click());
		expect(document.querySelector(".devices-rename-form")).toBeNull();
		expect(document.activeElement).toBe(trigger);

		const reopened = openRename();
		const input = reopened.querySelector<HTMLInputElement>("input");
		await act(async () => {
			await Promise.resolve();
		});
		act(() => {
			if (input) {
				input.value = "Desk laptop";
				input.dispatchEvent(new Event("input", { bubbles: true }));
			}
			input?.blur();
		});
		openRename();
		await act(async () => {
			await Promise.resolve();
		});
		expect(document.activeElement).toBe(input);
		expect(input?.value).toBe("Desk laptop");
		act(() => {
			reopened.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		});
		expect(document.querySelector(".devices-rename-form")).toBeNull();
		expect(renameDevice).not.toHaveBeenCalled();
	});
});

describe("Device naming", () => {
	it.each(["none", "pending", "merged"] as const)(
		"omits reassignment controls when alternate Identity is %s",
		(status) => {
			// Arrange: an unusable target must not expose an empty form or menu item.
			const graph = intentWithAlternateIdentity();
			if (status === "none") graph.identities.pop();
			else graph.identities[1] = { ...graph.identities[1], status };
			// Act
			mount(graph, reconciliation(), {
				inventory: inventory([
					inventoryItem("device-address-fingerprint-secret", "Work Laptop", "configured"),
				]),
			});
			const menu = openActionMenu();
			// Assert
			expect(menu.textContent).not.toContain("Change Identity");
			expect(document.querySelector(".device-identity-rebind")).toBeNull();
			expect(document.querySelector(".device-identity-rebind select")).toBeNull();
		},
	);

	it("renames a configured device separately from Identity reassignment", async () => {
		const onNavigate = vi.fn();
		const renameDevice = vi.fn().mockResolvedValue(undefined);
		const onCommitted = vi.fn().mockResolvedValue(true);
		mount(intent(), reconciliation(), {
			inventory: inventory([
				inventoryItem("device-address-fingerprint-secret", "Work Laptop", "configured"),
			]),
			onNavigate,
			onCommitted,
			renameDevice,
			peerRuntimeMetadata: [
				{
					deviceId: "device-address-fingerprint-secret",
					runtimeVersion: null,
					runtimeVersionObservedAt: null,
				},
			],
		});
		const rename = [
			...openActionMenu().querySelectorAll<HTMLButtonElement>(".feed-menu-item"),
		].find((button) => button.textContent?.includes("Rename device"));
		expect(rename).toBeDefined();
		act(() => rename?.click());
		const form = document.querySelector<HTMLFormElement>(".devices-rename-form");
		const input = form?.querySelector<HTMLInputElement>("input");
		if (!form || !input) throw new Error("Rename form missing");
		act(() => {
			input.value = "Desk laptop";
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => {
			form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		});
		expect(renameDevice).toHaveBeenCalledWith("device-address-fingerprint-secret", "Desk laptop");
		expect(onCommitted).toHaveBeenCalledOnce();
		expect(onNavigate).not.toHaveBeenCalled();
		const details = [
			...openActionMenu().querySelectorAll<HTMLButtonElement>(".feed-menu-item"),
		].find((button) => button.textContent === "Device details");
		act(() => details?.click());
		const changeIdentity = [...openActionMenu().querySelectorAll<HTMLButtonElement>("button")].find(
			(button) => button.textContent === "Change Identity…",
		);
		expect(changeIdentity).toBeUndefined();
		expect(document.querySelector(".device-identity-rebind")).toBeNull();
	});
});

describe("Device identity grouping", () => {
	it("excludes devices owned by pending or merged Identities", () => {
		const graph = intent({
			identities: [
				intent().identities[0],
				{
					...intent().identities[0],
					identityId: "identity-pending-secret",
					displayName: "Pending Identity",
					status: "pending",
				},
				{
					...intent().identities[0],
					identityId: "identity-merged-secret",
					displayName: "Merged Identity",
					status: "merged",
					mergedIntoIdentityId: "identity-scope-secret",
				},
				{
					...intent().identities[0],
					identityId: "identity-malformed-merged-secret",
					displayName: "Malformed Merged Identity",
					mergedIntoIdentityId: "identity-scope-secret",
				},
			],
			identityDevices: [
				...intent().identityDevices,
				{
					version: 1,
					identityId: "identity-pending-secret",
					deviceId: "device-pending-secret",
					displayName: "Pending Laptop",
					status: "active",
				},
				{
					version: 1,
					identityId: "identity-merged-secret",
					deviceId: "device-merged-secret",
					displayName: "Merged Laptop",
					status: "active",
				},
				{
					version: 1,
					identityId: "identity-malformed-merged-secret",
					deviceId: "device-malformed-merged-secret",
					displayName: "Malformed Merged Laptop",
					status: "active",
				},
			],
		});

		const result = projectDevices(graph, reconciliation(), projects, []);

		expect(result.devices.map((device) => device.displayName)).toEqual(["Work Laptop"]);
		expect(result.revokedDeviceCount).toBe(1);
	});

	it("groups configured devices by Identity without repeated access copy", () => {
		const onNavigate = vi.fn();
		mount(intent(), reconciliation(), { onNavigate });

		const devicesSection = document.querySelector("#mount > section");
		const table = document.querySelector(".devices-table");
		if (!devicesSection || !table) throw new Error("Devices surface missing");
		expect(devicesSection.getAttribute("aria-labelledby")).toBe("devices-heading");
		expect(devicesSection.querySelector(":scope > header")).toBeNull();
		expect(devicesSection.querySelector(":scope > .recipient-policy-sharing-header")?.tagName).toBe(
			"DIV",
		);
		expect(document.querySelector("h2")?.textContent).toBe("Devices · 1");
		expect(document.querySelector(".devices-identity-header")?.textContent).toContain(
			"Adam & Co · 1 device",
		);
		expect(table.querySelector(".devices-table-device > strong")?.textContent).toBe("Work Laptop");
		expect(table.querySelector(".devices-table-availability")?.textContent).toBe("Available");
		expect(table.querySelector(".devices-table-version")?.textContent).toBe("—");
		expect(table.textContent).not.toContain("Owning Identity");
		expect(table.textContent).not.toContain("Per-device Team access");
		expect(document.body.textContent).toContain("Changing access stops future delivery");
		expect(table.querySelectorAll(".devices-table-row")).toHaveLength(1);
		const detailsRow = table.querySelector<HTMLElement>(".devices-table-details");
		expect(detailsRow?.hidden).toBe(true);
		const detailsButton = [
			...openActionMenu(table).querySelectorAll<HTMLButtonElement>("button"),
		].find((button) => button.textContent === "Device details");
		expect(detailsButton?.getAttribute("aria-expanded")).toBe("false");
		expect(detailsButton?.getAttribute("aria-controls")).toBe(detailsRow?.id);
		act(() => {
			detailsButton?.click();
		});
		expect(detailsRow?.hidden).toBe(false);
		const reopenedDetailsButton = [
			...openActionMenu(table).querySelectorAll<HTMLButtonElement>("button"),
		].find((button) => button.textContent === "Device details");
		expect(reopenedDetailsButton?.getAttribute("aria-expanded")).toBe("true");
		expect(detailsRow?.textContent).toContain("API — Up to date");
		expect(onNavigate).not.toHaveBeenCalled();
		expect(document.body.textContent).toContain("1 revoked device is not included");
		act(() => {
			[...document.querySelectorAll<HTMLButtonElement>("button")]
				.find((button) => button.textContent === "Team projects →")
				?.click();
		});
		expect(onNavigate).toHaveBeenCalledWith("sharing_teams");
	});

	it("counts setup devices rendered without projected access", () => {
		mount(intent({ identityDevices: [] }), reconciliation(), {
			inventory: inventory([inventoryItem("setup-device", "Setup device", "setup_required")]),
		});

		expect(document.querySelector("#devices-heading")?.textContent).toBe("Devices · 1");
		expect(document.body.textContent).toContain("Setup device");
	});
});
describe("Device availability summary", () => {
	it("summarizes available, offline, and unknown devices in one Identity group", () => {
		const graph = intent({
			identityDevices: [
				intent().identityDevices[0],
				{
					...intent().identityDevices[0],
					deviceId: "offline-device",
					displayName: "Offline Laptop",
				},
				{
					...intent().identityDevices[0],
					deviceId: "unknown-device",
					displayName: "Unknown Laptop",
				},
			],
		});
		const element = document.getElementById("mount");
		if (!element) throw new Error("mount missing");
		const onNavigate = vi.fn();
		act(() =>
			mountDevices(
				element,
				graph,
				reconciliation(),
				projects,
				[
					{ deviceId: "device-address-fingerprint-secret", state: "available" },
					{ deviceId: "offline-device", state: "offline" },
				],
				{
					inventory: inventory([
						inventoryItem("device-address-fingerprint-secret", "Work Laptop", "configured", {
							isLocal: true,
						}),
					]),
					onNavigate,
				},
			),
		);

		const summary = document.querySelector(".devices-summary-counts")?.textContent;
		expect(summary).toContain("0 available");
		expect(summary).toContain("1 offline");
		expect(summary).toContain("1 unknown");
		expect(document.querySelectorAll(".devices-table-row")).toHaveLength(2);
		expect(document.querySelector(".devices-table-device .local")).toBeNull();
		expect(
			document.querySelector('.devices-local-row [aria-label="This device online"]'),
		).not.toBeNull();
		const sharingButton = document.querySelector<HTMLButtonElement>(
			".devices-identity-header .sync-subview-link",
		);
		act(() => sharingButton?.click());
		expect(onNavigate).toHaveBeenCalledWith("sharing_teams");
	});

	it("renders loading, error, and active-device empty states with live-region semantics", () => {
		mount(intent(), reconciliation(), { loading: true });
		const loading = [...document.querySelectorAll<HTMLElement>('[role="status"]')].find(
			(status) => status.textContent === "Loading Devices",
		);
		const skeleton = document.querySelector<HTMLElement>(".loading-card-list");
		expect(document.querySelector(".devices-heading-count")).toBeNull();
		expect(loading?.textContent).toBe("Loading Devices");
		expect(loading?.hasAttribute("aria-busy")).toBe(false);
		expect(skeleton?.getAttribute("aria-busy")).toBe("true");
		expect(skeleton?.querySelectorAll(".loading-card")).toHaveLength(2);
		expect(skeleton?.querySelector(".loading-card")?.getAttribute("aria-hidden")).toBe("true");

		mount(intent(), reconciliation(), { loadError: true });
		expect(document.querySelector(".loading-card-list")).toBeNull();
		expect(document.querySelector(".devices-heading-count")).toBeNull();
		expect(document.querySelector('[role="alert"]')?.textContent).toContain(
			"Devices are unavailable",
		);

		mount(
			intent({
				identityDevices: [
					{
						version: 1,
						identityId: "identity-scope-secret",
						deviceId: "revoked-cursor-secret",
						displayName: "Old Laptop",
						status: "revoked",
					},
				],
			}),
		);
		expect(document.body.textContent).toContain("No other devices");
		expect(document.body.textContent).toContain(
			"1 revoked device is not included in the active list.",
		);
		expect(document.body.textContent).not.toContain("Old Laptop");
	});
});
describe("Device refresh states", () => {
	it("keeps stale cards visible while announcing a post-load refresh failure", () => {
		mount(intent(), reconciliation(), {
			onNavigate: vi.fn(),
			refreshError: true,
		});

		expect(document.querySelector(".devices-table-device")?.textContent).toContain("Work Laptop");
		expect(document.querySelector('[role="alert"]')?.textContent).toBe(
			"Refresh failed; showing previous device information. Identity setup is disabled until a refresh succeeds.",
		);
	});

	it("disables Identity mutations while showing stale cards after a refresh failure", () => {
		mount(intentWithAlternateIdentity(), reconciliation(), {
			inventory: inventory([
				inventoryItem("device-address-fingerprint-secret", "Work Laptop", "configured"),
			]),
			refreshError: true,
		});

		expect(document.querySelector(".devices-table-device")?.textContent).toContain("Work Laptop");
		expect(
			document.querySelector<HTMLButtonElement>(".device-identity-rebind > button")?.disabled,
		).toBe(true);
	});

	it("gives repeated actions unique device-specific accessible names", () => {
		mount(
			intent({
				identityDevices: [
					intent().identityDevices[0],
					{
						version: 1,
						identityId: "identity-scope-secret",
						deviceId: "second-device-secret",
						displayName: 'Home <Laptop> & "Dock"',
						status: "active",
					},
				],
			}),
			reconciliation({
				items: reconciliation().items.map((item) =>
					item.canonicalProjectIdentity === "project-direct-filter-id"
						? {
								...item,
								state: "needs_attention",
								label: "Needs attention",
								explanation: "Current access remains in place until it is safe to retry.",
							}
						: item,
				),
			}),
			{ onNavigate: vi.fn() },
		);

		const actions = [...document.querySelectorAll<HTMLElement>(".devices-table-row")].map((row) => {
			const menu = openActionMenu(row);
			const action = menu.querySelector<HTMLButtonElement>(
				'button[aria-label^="Review sharing for"]',
			);
			if (!action) throw new Error("Review sharing action missing");
			closeActionMenu(menu);
			return action;
		});
		expect(actions.map((action) => action.textContent)).toEqual([
			"Review sharing",
			"Review sharing",
		]);
		expect(actions.map((action) => action.getAttribute("aria-label"))).toEqual([
			'Review sharing for Home <Laptop> & "Dock"',
			"Review sharing for Work Laptop",
		]);
		expect(document.querySelector(".devices-table script")).toBeNull();
	});
});
describe("Device safe rendering", () => {
	it("escapes friendly names and never renders internal identifiers or unsafe warning text", () => {
		mount(
			intent({
				identities: [
					{
						...intent().identities[0],
						displayName: '<img src=x onerror="alert(1)"> & Identity',
					},
				],
				identityDevices: [
					{
						...intent().identityDevices[0],
						displayName: "<script>unsafe()</script>",
					},
				],
			}),
		);

		expect(document.querySelector(".devices-table img")).toBeNull();
		expect(document.querySelector(".devices-table script")).toBeNull();
		expect(document.querySelector(".devices-table-device strong")?.textContent).toBe(
			"<script>unsafe()</script>",
		);
		expect(document.body.textContent).toContain('<img src=x onerror="alert(1)"> & Identity');
		expect(document.body.textContent).not.toMatch(
			/identity-scope-secret|device-address-fingerprint-secret|project-direct-filter-id|revision-secret/i,
		);
		expect(document.body.textContent).not.toMatch(
			/\b(scope|grant|address|fingerprint|filter|epoch|cursor)\b/i,
		);
	});

	it("uses explicit missing availability and hides actions when no navigation callback exists", () => {
		const element = document.getElementById("mount");
		if (!element) throw new Error("mount missing");
		act(() => mountDevices(element, intent(), reconciliation(), projects, []));

		const row = document.querySelector(".devices-table-row");
		expect(row?.textContent).toContain("Presence unavailable");
		expect(row?.querySelector('.feed-menu-item[aria-label^="Check device health"]')).toBeNull();
	});

	it("renders every authoritative inventory state with truthful gated next steps", () => {
		const onNavigate = vi.fn();
		mount(intent(), reconciliation(), {
			inventory: inventory([
				inventoryItem("device-address-fingerprint-secret", "Work Laptop", "configured"),
				inventoryItem("setup-device", "Home Laptop", "setup_required"),
				inventoryItem("pair-device", "Tablet", "pairing_required"),
				inventoryItem("conflict-device", "Server", "conflicted"),
			]),
			onNavigate,
		});

		const text = document.body.textContent ?? "";
		expect(document.querySelector(".devices-table-device > strong")?.textContent).toBe(
			"Work Laptop",
		);
		expect(document.querySelector(".devices-table-availability")?.textContent).toBe("Available");
		expect(text).toContain("Setup required");
		expect(text).toContain(
			"To assign an Identity, pair Tablet with this device. Manual pairing requires access to both devices.",
		);
		expect(text).toContain("Device evidence conflicts");
		expect(document.querySelectorAll(".device-identity-setup-card select")).toHaveLength(1);
		for (const label of ["Review this device", "Pair Tablet"]) {
			const action = [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
				label === "Pair Tablet"
					? button.getAttribute("aria-label") === label
					: button.textContent === label,
			);
			expect(action?.parentElement?.classList.contains("device-identity-card-actions")).toBe(true);
			expect(action?.closest(".device-identity-setup-card")).not.toBeNull();
		}
		expect(document.querySelectorAll(".device-identity-setup-card > fieldset button")).toHaveLength(
			0,
		);
		expect(deviceCard("Home Laptop").querySelectorAll('input[type="checkbox"]')).toHaveLength(0);
		expect(
			deviceCard("Home Laptop")
				.querySelector<HTMLSelectElement>("select")
				?.getAttribute("aria-label"),
		).toBe("Choose an Identity for Home Laptop");
		expect(text).not.toContain("Confirm Home Laptop belongs");
		expect([...document.querySelectorAll("button")].map((button) => button.textContent)).toContain(
			"Pair a device",
		);
		act(() =>
			(
				[...document.querySelectorAll<HTMLButtonElement>("button")].find(
					(button) => button.getAttribute("aria-label") === "Pair Tablet",
				) as HTMLButtonElement
			).click(),
		);
		expect(document.getElementById("devices-pairing-panel")?.textContent).toContain(
			"Copy pairing command",
		);
		expect(onNavigate).not.toHaveBeenCalled();
		expect(deviceCard("Server").textContent).toContain("Unpair or remove it below");
		expect(text).not.toContain("Advanced");
		expect(text).not.toContain("Confirm Tablet belongs");
	});
});
describe("Device setup review", () => {
	it("routes missing-Identity recovery to Identity administration", () => {
		const onNavigate = vi.fn();
		mount(intent({ identities: [] }), reconciliation(), {
			inventory: inventory([
				inventoryItem("setup-device", "Home Laptop", "setup_required"),
				inventoryItem("setup-tablet", "Tablet", "setup_required"),
			]),
			onNavigate,
		});

		expect(document.body.textContent?.match(/No active Identity is available/g)).toHaveLength(1);
		expect(document.body.textContent?.match(/Open Identity administration/g)).toHaveLength(1);
		act(() =>
			(
				[...document.querySelectorAll<HTMLButtonElement>("button")].find(
					(button) => button.textContent === "Open Identity administration",
				) as HTMLButtonElement
			).click(),
		);

		expect(onNavigate).toHaveBeenCalledWith("advanced_sync");
	});

	it("reviews exactly the selected devices without per-device confirmation", async () => {
		const previewBindings = vi.fn().mockResolvedValue({
			version: 1,
			status: "ready",
			reviewedInventoryDigest: "digest",
			errorCode: null,
			outcomes: [
				{
					deviceId: "one",
					displayName: "One",
					targetIdentityId: "identity-scope-secret",
					previousIdentityId: null,
					action: "bind",
					isLocal: false,
				},
				{
					deviceId: "two",
					displayName: "Two",
					targetIdentityId: "identity-scope-secret",
					previousIdentityId: null,
					action: "bind",
					isLocal: false,
				},
			],
			writeCount: 2,
		});
		mount(intent(), reconciliation(), {
			inventory: inventory([
				inventoryItem("one", "One", "setup_required", {
					suggestedIdentityId: "identity-scope-secret",
				}),
				inventoryItem("two", "Two", "setup_required", {
					suggestedIdentityId: "identity-scope-secret",
				}),
				inventoryItem("three", "Three", "setup_required", {
					suggestedIdentityId: "identity-scope-secret",
				}),
			]),
			previewBindings,
		});
		const setupCards = [...document.querySelectorAll<HTMLElement>(".device-identity-setup-card")];
		expect(setupCards).toHaveLength(3);
		for (const [index, card] of setupCards.entries()) {
			const name = ["One", "Two", "Three"][index];
			expect(card.querySelectorAll('input[type="checkbox"]')).toHaveLength(1);
			expect(card.textContent).toContain("Select for setup");
			expect(card.textContent).not.toContain("Confirm ");
			expect(
				card.querySelector<HTMLInputElement>('input[type="checkbox"]')?.getAttribute("aria-label"),
			).toBe(`Select for setup: ${name}`);
			expect(card.querySelector<HTMLSelectElement>("select")?.getAttribute("aria-label")).toBe(
				`Choose an Identity for ${name}`,
			);
		}
		const selected = setupCards.slice(0, 2).map((card) => cardCheckbox(card, "Select for setup"));
		for (const input of selected) {
			setCheckbox(input);
		}
		await act(async () => {
			(
				[...document.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
					button.textContent?.startsWith("Review 2 selected"),
				) as HTMLButtonElement
			).click();
		});
		expect(previewBindings).toHaveBeenCalledWith({
			bindings: [
				{ deviceId: "one", targetIdentityId: "identity-scope-secret", confirmed: true },
				{ deviceId: "two", targetIdentityId: "identity-scope-secret", confirmed: true },
			],
		});
		expect(document.body.textContent).toContain("Review Identity setup");
		expect(document.body.textContent).toContain("I reviewed every device and target Identity");
		expect(
			[...document.querySelectorAll<HTMLButtonElement>("button")].find(
				(button) => button.textContent === "Apply setup to 2 devices",
			),
		).toBeTruthy();
	});
});
describe("Device setup validation", () => {
	it("blocks bulk review when a selected device has no Identity", async () => {
		const previewBindings = vi.fn();
		mount(intent(), reconciliation(), {
			inventory: inventory([
				inventoryItem("one", "One", "setup_required", {
					suggestedIdentityId: "identity-scope-secret",
				}),
				inventoryItem("two", "Two", "setup_required", {
					suggestedIdentityId: "identity-scope-secret",
				}),
			]),
			previewBindings,
		});
		setCheckbox(cardCheckbox(deviceCard("One"), "Select for setup"));
		setCheckbox(cardCheckbox(deviceCard("Two"), "Select for setup"));
		const secondIdentity = deviceCard("Two").querySelector<HTMLSelectElement>("select");
		if (!secondIdentity) throw new Error("Identity select missing");
		secondIdentity.value = "";
		act(() => {
			secondIdentity.dispatchEvent(new Event("input", { bubbles: true }));
		});

		await act(async () => {
			(
				[...document.querySelectorAll<HTMLButtonElement>("button")].find(
					(button) => button.textContent === "Review 2 selected",
				) as HTMLButtonElement
			).click();
		});

		expect(document.querySelector('[role="alert"]')?.textContent).toBe(
			"Choose an Identity for every selected device before review.",
		);
		expect(previewBindings).not.toHaveBeenCalled();
	});

	it("does not guess an Identity or allow review for a local device without a target", () => {
		// Arrange
		mount(intent(), reconciliation(), {
			inventory: inventory([inventoryItem("local", "Local", "setup_required", { isLocal: true })]),
		});
		// Act
		const select = document.querySelector<HTMLSelectElement>(".device-identity-setup-card select");
		// Assert: native styling must not choose a target or enable an unsafe review.
		expect(select?.className).toBe("native-select");
		expect(select?.value).toBe("");
		expect(select?.getAttribute("aria-label")).toBe("Choose an Identity for Local");
		expect(deviceCard("Local").querySelectorAll('input[type="checkbox"]')).toHaveLength(0);
		expect(
			[...deviceCard("Local").querySelectorAll<HTMLButtonElement>("button")].find(
				(button) => button.textContent === "Review this device",
			)?.disabled,
		).toBe(true);
	});
});
describe("Device inventory gates", () => {
	it("blocks incomplete and unavailable inventory, and all setup when no coordinator is configured", () => {
		const local = inventoryItem("local", "Local", "setup_required", {
			isLocal: true,
			suggestedIdentityId: "identity-scope-secret",
		});
		mount(intent(), reconciliation(), {
			inventory: { ...inventory([local]), truncated: true },
		});
		expect(
			[...document.querySelectorAll<HTMLButtonElement>("button")].find(
				(button) => button.textContent === "Review this device",
			)?.disabled,
		).toBe(true);
		mount(intentWithAlternateIdentity(), reconciliation(), {
			inventory: {
				...inventory([
					inventoryItem("device-address-fingerprint-secret", "Work Laptop", "configured"),
				]),
				truncated: true,
			},
		});
		expect(
			document.querySelector<HTMLButtonElement>(".device-identity-rebind > button")?.disabled,
		).toBe(true);

		mount(intent(), reconciliation(), {
			inventory: {
				...inventory([local]),
				coordinatorEvidence: {
					availability: "unavailable",
					safeErrorCode: "coordinator_not_configured",
				},
			},
		});
		// Assigning even this device to a person needs a coordinator.
		expect(
			[...document.querySelectorAll<HTMLButtonElement>("button")].find(
				(button) => button.textContent === "Review this device",
			)?.disabled,
		).toBe(true);
		expect(document.body.textContent).toContain(
			"Identity setup needs a coordinator. Set the coordinator URL and group in Settings.",
		);

		mount(intent(), reconciliation(), {
			inventory: {
				...inventory([{ ...local, isLocal: false }]),
				coordinatorEvidence: {
					availability: "unavailable",
					safeErrorCode: "coordinator_not_configured",
				},
			},
		});
		expect(
			[...document.querySelectorAll<HTMLButtonElement>("button")].find(
				(button) => button.textContent === "Review this device",
			)?.disabled,
		).toBe(true);
	});

	it.each([
		[
			"admin_secret_missing",
			"Only a device that holds the coordinator admin secret can change device Identities. Use that device.",
		],
		[
			"unknown",
			"codemem couldn't check whether this device can change device Identities. Refresh Devices to try again.",
		],
	] as const)(
		"blocks setup and changes when coordinator access is %s",
		(coordinatorAccess, copy) => {
			const local = inventoryItem("local", "Local", "setup_required", { isLocal: true });
			mount(intent(), reconciliation(), { coordinatorAccess, inventory: inventory([local]) });
			expect(
				[...document.querySelectorAll<HTMLButtonElement>("button")].find(
					(button) => button.textContent === "Review this device",
				)?.disabled,
			).toBe(true);
			expect(document.body.textContent).toContain(copy);

			mount(intentWithAlternateIdentity(), reconciliation(), {
				coordinatorAccess,
				inventory: inventory([
					inventoryItem("device-address-fingerprint-secret", "Work Laptop", "configured"),
				]),
			});
			expect(
				document.querySelector<HTMLButtonElement>(".device-identity-rebind > button")?.disabled,
			).toBe(true);
		},
	);
});
describe("Device setup state", () => {
	it("preserves setup review state but disables every write control during inventory degradation", async () => {
		const graph = intent({
			identities: [
				...intent().identities,
				{ ...intent().identities[0], identityId: "identity-target", displayName: "Brian" },
			],
		});
		const setupInventory = inventory([
			inventoryItem("one", "One", "setup_required", {
				suggestedIdentityId: "identity-target",
			}),
			inventoryItem("two", "Two", "setup_required", {
				suggestedIdentityId: "identity-target",
			}),
		]);
		const previewBindings = vi.fn().mockResolvedValue({
			version: 1,
			status: "ready",
			reviewedInventoryDigest: "digest",
			errorCode: null,
			outcomes: [
				{
					deviceId: "one",
					displayName: "One",
					targetIdentityId: "identity-target",
					previousIdentityId: null,
					action: "bind",
					isLocal: false,
				},
			],
			writeCount: 1,
		});
		const commitBindings = vi.fn();
		mount(graph, reconciliation(), { inventory: setupInventory, previewBindings, commitBindings });
		const firstSelection = cardCheckbox(deviceCard("One"), "Select for setup");
		setCheckbox(firstSelection);
		await act(async () => {
			(
				[...document.querySelectorAll<HTMLButtonElement>("button")].find(
					(button) => button.textContent === "Review this device" && !button.disabled,
				) as HTMLButtonElement
			).click();
		});
		expect(document.body.textContent).toContain("Review Identity setup");

		mount(graph, reconciliation(), {
			inventory: setupInventory,
			inventoryUnavailable: true,
			previewBindings,
			commitBindings,
		});

		expect(firstSelection.checked).toBe(true);
		expect(document.body.textContent).toContain("Review Identity setup");
		for (const control of document.querySelectorAll<
			HTMLButtonElement | HTMLInputElement | HTMLSelectElement
		>(
			".device-identity-setup-summary button, .device-identity-setup-card input, .device-identity-setup-card select, .device-identity-setup-card button, .device-identity-review-panel input, .device-identity-review-panel .sync-dialog-confirm",
		)) {
			// Unpairing changes no Identity, so it stays available while the inventory is down.
			if (control.getAttribute("aria-label")?.startsWith("Unpair ")) continue;
			expect(control.disabled).toBe(true);
		}
		expect(previewBindings).toHaveBeenCalledOnce();
		expect(commitBindings).not.toHaveBeenCalled();

		mount(graph, reconciliation(), { inventory: setupInventory, previewBindings, commitBindings });
		expect(firstSelection.checked).toBe(true);
		expect(document.body.textContent).toContain("Review Identity setup");
		expect(
			[...document.querySelectorAll<HTMLButtonElement>("button")].find(
				(button) => button.textContent === "Review this device",
			)?.disabled,
		).toBe(false);
	});
});
describe("Device setup reconciliation", () => {
	it("preserves a preview across a device rename but reconciles removed Identities", async () => {
		const graph = intent({
			identities: [
				...intent().identities,
				{ ...intent().identities[0], identityId: "identity-target", displayName: "Brian" },
			],
		});
		const item = inventoryItem("one", "One", "setup_required", {
			suggestedIdentityId: "identity-target",
		});
		const previewBindings = vi.fn().mockResolvedValue({
			version: 1,
			status: "ready",
			reviewedInventoryDigest: "digest",
			errorCode: null,
			outcomes: [
				{
					deviceId: "one",
					displayName: "One",
					targetIdentityId: "identity-target",
					previousIdentityId: null,
					action: "bind",
					isLocal: false,
				},
			],
			writeCount: 1,
		});
		mount(graph, reconciliation(), { inventory: inventory([item]), previewBindings });
		await act(async () => {
			(
				[...document.querySelectorAll<HTMLButtonElement>("button")].find(
					(button) => button.textContent === "Review this device",
				) as HTMLButtonElement
			).click();
		});
		expect(document.body.textContent).toContain("Review Identity setup");

		mount(graph, reconciliation(), {
			inventory: inventory([{ ...item, displayName: "One updated" }]),
			previewBindings,
		});
		expect(document.body.textContent).toContain("Review Identity setup");
		mount(intent(), reconciliation(), { inventory: inventory([item]), previewBindings });
		expect(
			document.querySelector<HTMLSelectElement>(".device-identity-setup-card select")?.value,
		).toBe("");
	});

	it("preserves valid explicit choices while adding newly discovered setup devices", () => {
		const graph = intent({
			identities: [
				...intent().identities,
				{ ...intent().identities[0], identityId: "identity-target", displayName: "Brian" },
			],
		});
		const first = inventoryItem("one", "One", "setup_required", {
			suggestedIdentityId: "identity-target",
		});
		mount(graph, reconciliation(), { inventory: inventory([first]) });
		const firstSelect = document.querySelector<HTMLSelectElement>(
			".device-identity-setup-card select",
		);
		if (!firstSelect) throw new Error("first select missing");
		firstSelect.value = "identity-scope-secret";
		act(() => {
			firstSelect.dispatchEvent(new Event("input", { bubbles: true }));
		});

		mount(graph, reconciliation(), {
			inventory: inventory([
				first,
				inventoryItem("two", "Two", "setup_required", {
					suggestedIdentityId: "identity-target",
				}),
			]),
		});
		expect(
			[...document.querySelectorAll<HTMLSelectElement>(".device-identity-setup-card select")].map(
				(select) => select.value,
			),
		).toEqual(["identity-scope-secret", "identity-target"]);
	});
});
describe("Device setup evidence", () => {
	it("clears selection when a setup-required device becomes conflicted and prevents preview", () => {
		const setupItems = ["One", "Two", "Three"].map((name) =>
			inventoryItem(name.toLowerCase(), name, "setup_required", {
				suggestedIdentityId: "identity-scope-secret",
			}),
		);
		const previewBindings = vi.fn();
		mount(intent(), reconciliation(), { inventory: inventory(setupItems), previewBindings });
		setCheckbox(cardCheckbox(deviceCard("One"), "Select for setup"));
		expect(document.body.textContent).toContain("Review 1 selected");

		mount(intent(), reconciliation(), {
			inventory: inventory([{ ...setupItems[0], state: "conflicted" }, ...setupItems.slice(1)]),
			previewBindings,
		});
		const batchReview = [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
			button.textContent?.startsWith("Review 0 selected"),
		);
		expect(batchReview?.disabled).toBe(true);
		expect(deviceCard("One").querySelector('input[type="checkbox"]')).toBeNull();
		batchReview?.click();
		expect(previewBindings).not.toHaveBeenCalled();
	});

	it("retains an explicit target but clears selection when its evidence changes", () => {
		const graph = intent({
			identities: [
				...intent().identities,
				{ ...intent().identities[0], identityId: "identity-target", displayName: "Brian" },
			],
		});
		const item = inventoryItem("one", "One", "setup_required", {
			suggestedIdentityId: "identity-target",
			validatedFingerprint: "fingerprint-one",
		});
		mount(graph, reconciliation(), {
			inventory: inventory([
				item,
				inventoryItem("two", "Two", "setup_required", {
					suggestedIdentityId: "identity-target",
				}),
			]),
		});
		const card = deviceCard("One");
		const select = card.querySelector<HTMLSelectElement>("select");
		if (!select) throw new Error("Identity select missing");
		select.value = "identity-scope-secret";
		act(() => {
			select.dispatchEvent(new Event("input", { bubbles: true }));
		});
		setCheckbox(cardCheckbox(card, "Select for setup"));

		mount(graph, reconciliation(), {
			inventory: inventory([
				{
					...item,
					validatedFingerprint: "fingerprint-two",
					evidenceDeviceIds: ["one", "one-alias"],
				},
				inventoryItem("two", "Two", "setup_required", {
					suggestedIdentityId: "identity-target",
				}),
			]),
		});
		const updatedCard = deviceCard("One");
		expect(updatedCard.querySelector<HTMLSelectElement>("select")?.value).toBe(
			"identity-scope-secret",
		);
		expect(updatedCard.querySelectorAll('input[type="checkbox"]')).toHaveLength(1);
		expect(cardCheckbox(updatedCard, "Select for setup").checked).toBe(false);
		expect(document.body.textContent).toContain("Review 0 selected");
	});
});
describe("Device setup commits", () => {
	it("preserves selection for an unchanged active target when unrelated evidence changes", () => {
		const one = inventoryItem("one", "One", "setup_required", {
			suggestedIdentityId: "identity-scope-secret",
			validatedFingerprint: "one-fingerprint",
		});
		const two = inventoryItem("two", "Two", "setup_required", {
			suggestedIdentityId: "identity-scope-secret",
			validatedFingerprint: "two-fingerprint",
		});
		mount(intent(), reconciliation(), { inventory: inventory([one, two]) });
		setCheckbox(cardCheckbox(deviceCard("One"), "Select for setup"));

		mount(intent(), reconciliation(), {
			inventory: inventory([one, { ...two, validatedFingerprint: "two-fingerprint-updated" }]),
		});
		expect(deviceCard("One").querySelectorAll('input[type="checkbox"]')).toHaveLength(1);
		expect(deviceCard("One").querySelector<HTMLSelectElement>("select")?.value).toBe(
			"identity-scope-secret",
		);
		expect(cardCheckbox(deviceCard("One"), "Select for setup").checked).toBe(true);
		expect(document.body.textContent).toContain("Review 1 selected");
	});

	it("commits only the per-device B1 request when other setup devices are selected", async () => {
		const items = ["One", "Two", "Three"].map((name) =>
			inventoryItem(name.toLowerCase(), name, "setup_required", {
				suggestedIdentityId: "identity-scope-secret",
			}),
		);
		const previewBindings = vi.fn().mockResolvedValue({
			version: 1,
			status: "ready",
			reviewedInventoryDigest: "third-only-digest",
			errorCode: null,
			outcomes: [
				{
					deviceId: "three",
					displayName: "Three",
					targetIdentityId: "identity-scope-secret",
					previousIdentityId: null,
					action: "bind",
					isLocal: false,
				},
			],
			writeCount: 1,
		});
		const commitBindings = vi.fn().mockResolvedValue({ version: 1, status: "applied" });
		mount(intent(), reconciliation(), {
			inventory: inventory(items),
			previewBindings,
			commitBindings,
		});
		for (const name of ["One", "Two", "Three"]) {
			setCheckbox(cardCheckbox(deviceCard(name), "Select for setup"));
		}
		expect(document.body.textContent).toContain("Review 3 selected");
		await act(async () => {
			(
				[...deviceCard("Three").querySelectorAll<HTMLButtonElement>("button")].find(
					(button) => button.textContent === "Review this device",
				) as HTMLButtonElement
			).click();
		});
		expect(previewBindings).toHaveBeenCalledWith({
			bindings: [{ deviceId: "three", targetIdentityId: "identity-scope-secret", confirmed: true }],
		});
		expect(
			[...document.querySelectorAll<HTMLButtonElement>("button")].find(
				(button) => button.textContent === "Apply setup to 1 device",
			),
		).toBeTruthy();
		setCheckbox(
			[...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find((input) =>
				input.parentElement?.textContent?.includes("I reviewed every device"),
			) as HTMLInputElement,
		);
		await act(async () => {
			(
				[...document.querySelectorAll<HTMLButtonElement>("button")].find(
					(button) => button.textContent === "Apply setup to 1 device",
				) as HTMLButtonElement
			).click();
		});
		expect(commitBindings).toHaveBeenCalledWith({
			bindings: [{ deviceId: "three", targetIdentityId: "identity-scope-secret", confirmed: true }],
			reviewedInventoryDigest: "third-only-digest",
		});
		expect(commitBindings.mock.calls[0]?.[0].bindings[0]).not.toHaveProperty("allowRebind");
	});
});
describe("Device setup preview validation", () => {
	it.each([
		["missing outcome", []],
		[
			"rebind action",
			[
				{
					deviceId: "one",
					displayName: "One",
					targetIdentityId: "identity-scope-secret",
					previousIdentityId: "identity-other",
					action: "rebind" as const,
					isLocal: false,
				},
			],
		],
		[
			"mismatched target",
			[
				{
					deviceId: "one",
					displayName: "One",
					targetIdentityId: "identity-other",
					previousIdentityId: null,
					action: "bind" as const,
					isLocal: false,
				},
			],
		],
		[
			"unrelated device",
			[
				{
					deviceId: "other",
					displayName: "Other",
					targetIdentityId: "identity-scope-secret",
					previousIdentityId: null,
					action: "bind" as const,
					isLocal: false,
				},
			],
		],
	])("rejects setup preview with %s", async (_case, outcomes) => {
		const previewBindings = vi.fn().mockResolvedValue({
			version: 1,
			status: "ready",
			reviewedInventoryDigest: "digest",
			errorCode: null,
			outcomes,
			writeCount: outcomes.length,
		});
		const commitBindings = vi.fn();
		mount(intent(), reconciliation(), {
			inventory: inventory([
				inventoryItem("one", "One", "setup_required", {
					suggestedIdentityId: "identity-scope-secret",
				}),
			]),
			previewBindings,
			commitBindings,
		});
		await act(async () => {
			(
				[...document.querySelectorAll<HTMLButtonElement>("button")].find(
					(button) => button.textContent === "Review this device",
				) as HTMLButtonElement
			).click();
		});
		expect(document.body.textContent).toContain(
			"Identity setup preview was incomplete. Refresh and try again.",
		);
		expect(document.body.textContent).not.toContain("Review Identity setup");
		expect(commitBindings).not.toHaveBeenCalled();
	});
});
describe("Device stale previews", () => {
	it("does not restore a stale preview response after a setup choice diverges", async () => {
		let resolvePreview: ((value: DeviceIdentityBindingPreviewV1) => void) | undefined;
		const previewBindings = vi.fn(
			() =>
				new Promise<DeviceIdentityBindingPreviewV1>((resolve) => {
					resolvePreview = resolve;
				}),
		);
		mount(intent(), reconciliation(), {
			inventory: inventory([
				inventoryItem("one", "One", "setup_required", {
					suggestedIdentityId: "identity-scope-secret",
				}),
			]),
			previewBindings,
		});
		act(() => {
			(
				[...document.querySelectorAll<HTMLButtonElement>("button")].find(
					(button) => button.textContent === "Review this device",
				) as HTMLButtonElement
			).click();
		});
		const select = document.querySelector<HTMLSelectElement>(".device-identity-setup-card select");
		if (!select) throw new Error("select missing");
		select.value = "";
		act(() => {
			select.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () =>
			resolvePreview?.({
				version: 1,
				status: "ready",
				reviewedInventoryDigest: "stale",
				errorCode: null,
				outcomes: [],
				writeCount: 1,
			}),
		);
		expect(document.body.textContent).not.toContain("Review Identity setup");
	});
});
describe("Device reassignment review", () => {
	it("discloses both Identities and requires separate review confirmation for rebind", async () => {
		// Arrange: this intentional native variant must retain select.value and input callbacks.
		const graph = intent({
			identities: [
				...intent().identities,
				{ ...intent().identities[0], identityId: "identity-previous", displayName: "Alice" },
				{ ...intent().identities[0], identityId: "identity-target", displayName: "Brian" },
			],
		});
		const previewBindings = vi.fn().mockResolvedValue({
			version: 1,
			status: "ready",
			reviewedInventoryDigest: "digest",
			errorCode: null,
			outcomes: [
				{
					deviceId: "device-address-fingerprint-secret",
					displayName: "Work Laptop",
					targetIdentityId: "identity-target",
					previousIdentityId: "identity-previous",
					action: "rebind",
					isLocal: false,
				},
			],
			writeCount: 1,
		});
		mount(graph, reconciliation(), {
			inventory: inventory([
				inventoryItem("device-address-fingerprint-secret", "Work Laptop", "configured"),
			]),
			previewBindings,
		});
		act(() =>
			(
				document.querySelector<HTMLButtonElement>(
					".device-identity-rebind > button",
				) as HTMLButtonElement
			).click(),
		);
		expect(document.body.textContent).toContain("Current Identity: Adam & Co");
		const select = document.querySelector<HTMLSelectElement>(".device-identity-rebind select");
		if (!select) throw new Error("rebind select missing");
		expect(select.className).toBe("native-select");
		expect(select.value).toBe("");
		expect(select.disabled).toBe(false);
		expect(select.multiple).toBe(false);
		// Act
		select.value = "identity-target";
		act(() => {
			select.dispatchEvent(new Event("input", { bubbles: true }));
		});
		const confirmation = document.querySelector<HTMLInputElement>(
			'.device-identity-rebind input[type="checkbox"]',
		);
		if (!confirmation) throw new Error("rebind confirmation missing");
		setCheckbox(confirmation);
		expect(document.body.textContent).toContain("Confirm reassigning Work Laptop to Brian");
		expect(
			[...document.querySelectorAll<HTMLButtonElement>("button")].find(
				(button) => button.textContent === "Reassign Identity",
			),
		).toBeUndefined();
		await act(async () => {
			(
				[...document.querySelectorAll<HTMLButtonElement>("button")].find(
					(button) => button.textContent === "Review reassignment",
				) as HTMLButtonElement
			).click();
		});
		const review = document.querySelector(".device-identity-rebind-review");
		// Assert
		expect(select.value).toBe("identity-target");
		expect(review?.textContent).toContain("Work Laptop: Alice → Brian");
		expect(review?.textContent).not.toContain("Adam & Co → Brian");
	});
});
describe("Device reassignment aliases", () => {
	it("matches configured devices by evidence alias and rebinds the authoritative binding ID", async () => {
		const graph = intent({
			identities: [
				...intent().identities,
				{ ...intent().identities[0], identityId: "identity-target", displayName: "Brian" },
			],
		});
		const previewBindings = vi.fn().mockResolvedValue({
			version: 1,
			status: "ready",
			reviewedInventoryDigest: "digest",
			errorCode: null,
			outcomes: [
				{
					deviceId: "device-address-fingerprint-secret",
					displayName: "Work Laptop",
					targetIdentityId: "identity-target",
					previousIdentityId: "identity-scope-secret",
					action: "rebind",
					isLocal: false,
				},
			],
			writeCount: 1,
		});
		mount(graph, reconciliation(), {
			inventory: inventory([
				inventoryItem("canonical-alias", "Work Laptop", "configured", {
					evidenceDeviceIds: ["canonical-alias", "device-address-fingerprint-secret"],
				}),
			]),
			previewBindings,
		});

		const triggers = [
			...document.querySelectorAll<HTMLButtonElement>(".device-identity-rebind > button"),
		];
		expect(triggers).toHaveLength(1);
		act(() => triggers[0]?.click());
		const select = document.querySelector<HTMLSelectElement>(".device-identity-rebind select");
		if (!select) throw new Error("rebind select missing");
		select.value = "identity-target";
		act(() => {
			select.dispatchEvent(new Event("input", { bubbles: true }));
		});
		const confirmation = document.querySelector<HTMLInputElement>(
			'.device-identity-rebind input[type="checkbox"]',
		);
		if (!confirmation) throw new Error("rebind confirmation missing");
		setCheckbox(confirmation);
		await act(async () => {
			(
				[...document.querySelectorAll<HTMLButtonElement>("button")].find(
					(button) => button.textContent === "Review reassignment",
				) as HTMLButtonElement
			).click();
		});

		expect(previewBindings).toHaveBeenCalledWith({
			bindings: [
				{
					deviceId: "canonical-alias",
					targetIdentityId: "identity-target",
					confirmed: true,
					allowRebind: true,
				},
			],
		});
	});
});
describe("Device reassignment state", () => {
	it("preserves a reviewed reassignment across a configured-device rename", async () => {
		const graph = intent({
			identities: [
				...intent().identities,
				{ ...intent().identities[0], identityId: "identity-target", displayName: "Brian" },
			],
		});
		const item = inventoryItem("device-address-fingerprint-secret", "Work Laptop", "configured");
		const previewBindings = vi.fn().mockResolvedValue({
			version: 1,
			status: "ready",
			reviewedInventoryDigest: "digest",
			errorCode: null,
			outcomes: [
				{
					deviceId: "device-address-fingerprint-secret",
					displayName: "Work Laptop",
					targetIdentityId: "identity-target",
					previousIdentityId: "identity-scope-secret",
					action: "rebind",
					isLocal: false,
				},
			],
			writeCount: 1,
		});
		mount(graph, reconciliation(), { inventory: inventory([item]), previewBindings });
		const trigger = document.querySelector<HTMLButtonElement>(".device-identity-rebind > button");
		act(() => trigger?.click());
		const select = document.querySelector<HTMLSelectElement>(".device-identity-rebind select");
		if (!select) throw new Error("rebind select missing");
		select.value = "identity-target";
		act(() => {
			select.dispatchEvent(new Event("input", { bubbles: true }));
		});
		const confirmation = document.querySelector<HTMLInputElement>(
			'.device-identity-rebind input[type="checkbox"]',
		);
		if (!confirmation) throw new Error("rebind confirmation missing");
		setCheckbox(confirmation);
		await act(async () => {
			(
				[...document.querySelectorAll<HTMLButtonElement>("button")].find(
					(button) => button.textContent === "Review reassignment",
				) as HTMLButtonElement
			).click();
		});

		mount(graph, reconciliation(), {
			inventory: inventory([{ ...item, displayName: "Work Laptop renamed" }]),
			previewBindings,
		});

		expect(document.querySelector(".device-identity-rebind-review")?.textContent).toContain(
			"Work Laptop: Adam & Co → Brian",
		);
	});
});
it.each([
	[true, "Identity reassignment completed. Devices and Sharing were refreshed."],
	[
		false,
		"Identity reassignment completed, but refreshing Devices and Sharing failed. Refresh to see current state.",
	],
])(
	"uses the dedicated rebind flow and reports refresh result %s",
	async (refreshResult, expectedStatus) => {
		const graph = intent({
			identities: [
				...intent().identities,
				{ ...intent().identities[0], identityId: "identity-target", displayName: "Brian" },
			],
		});
		const previewBindings = vi.fn().mockResolvedValue({
			version: 1,
			status: "ready",
			reviewedInventoryDigest: "rebind-digest",
			errorCode: null,
			outcomes: [
				{
					deviceId: "device-address-fingerprint-secret",
					displayName: "Work Laptop",
					targetIdentityId: "identity-target",
					previousIdentityId: "identity-scope-secret",
					action: "rebind",
					isLocal: false,
				},
			],
			writeCount: 1,
		});
		const commitBindings = vi.fn().mockResolvedValue({ version: 1, status: "applied" });
		const configuredItems = [
			inventoryItem("device-address-fingerprint-secret", "Work Laptop", "configured"),
			inventoryItem("fallback", "Fallback", "configured"),
		];
		const onCommitted = vi.fn(() => {
			mount(graph, reconciliation(), {
				inventory: inventory(configuredItems),
				previewBindings,
				commitBindings,
				onCommitted,
			});
			return refreshResult;
		});
		mount(graph, reconciliation(), {
			inventory: inventory(configuredItems),
			previewBindings,
			commitBindings,
			onCommitted,
		});
		const triggers = [
			...document.querySelectorAll<HTMLButtonElement>(".device-identity-rebind > button"),
		];
		expect(triggers).toHaveLength(2);
		act(() => {
			triggers[1]?.click();
		});
		const select = document.querySelector<HTMLSelectElement>(".device-identity-rebind select");
		if (!select) throw new Error("rebind select missing");
		select.value = "identity-target";
		act(() => {
			select.dispatchEvent(new Event("input", { bubbles: true }));
		});
		const confirmation = document.querySelector<HTMLInputElement>(
			'.device-identity-rebind input[type="checkbox"]',
		);
		if (!confirmation) throw new Error("rebind confirmation missing");
		confirmation.checked = true;
		act(() => {
			confirmation.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => {
			(
				[...document.querySelectorAll<HTMLButtonElement>("button")].find(
					(button) => button.textContent === "Review reassignment",
				) as HTMLButtonElement
			).click();
		});
		const finalConfirmation = [
			...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
		].find((input) => input.parentElement?.textContent?.includes("I reviewed the previous"));
		if (!finalConfirmation) throw new Error("final confirmation missing");
		finalConfirmation.checked = true;
		act(() => {
			finalConfirmation.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => {
			(
				[...document.querySelectorAll<HTMLButtonElement>("button")].find(
					(button) => button.textContent === "Reassign Identity",
				) as HTMLButtonElement
			).click();
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(commitBindings).toHaveBeenCalledWith({
			bindings: [
				{
					deviceId: "device-address-fingerprint-secret",
					targetIdentityId: "identity-target",
					confirmed: true,
					allowRebind: true,
				},
			],
			reviewedInventoryDigest: "rebind-digest",
		});
		expect(onCommitted).toHaveBeenCalledOnce();
		expect(
			[...document.querySelectorAll('[role="status"]')].some(
				(status) => status.textContent === expectedStatus,
			),
		).toBe(true);
		expect(document.activeElement?.id).toBe("device-actions-device-address-fingerprint-secret");
		expect(document.querySelector(".device-identity-rebind fieldset")).toBeNull();
	},
);

describe("Device setup commit status", () => {
	it.each([
		[true, "Identity setup completed. Devices and Sharing were refreshed."],
		[
			false,
			"Identity setup completed, but refreshing Devices and Sharing failed. Refresh to see current state.",
		],
	])(
		"commits setup after review and reports refresh result %s",
		async (refreshResult, expectedStatus) => {
			const previewBindings = vi.fn().mockResolvedValue({
				version: 1,
				status: "ready",
				reviewedInventoryDigest: "digest",
				errorCode: null,
				outcomes: [
					{
						deviceId: "one",
						displayName: "One",
						targetIdentityId: "identity-scope-secret",
						previousIdentityId: null,
						action: "bind",
						isLocal: true,
					},
				],
				writeCount: 1,
			});
			const commitBindings = vi.fn().mockResolvedValue({ version: 1, status: "applied" });
			const onCommitted = vi.fn(() => {
				mount(intent(), reconciliation(), {
					inventory: inventory([inventoryItem("one", "One", "configured")]),
					previewBindings,
					commitBindings,
					onCommitted,
				});
				return refreshResult;
			});
			mount(intent(), reconciliation(), {
				inventory: inventory([inventoryItem("one", "One", "setup_required", { isLocal: true })]),
				previewBindings,
				commitBindings,
				onCommitted,
			});
			const identitySelect = document.querySelector<HTMLSelectElement>(
				".device-identity-setup-card select",
			);
			if (!identitySelect) throw new Error("Identity select missing");
			identitySelect.value = "identity-scope-secret";
			act(() => {
				identitySelect.dispatchEvent(new Event("input", { bubbles: true }));
			});
			await act(async () =>
				(
					[...document.querySelectorAll<HTMLButtonElement>("button")].find(
						(button) => button.textContent === "Review this device",
					) as HTMLButtonElement
				).click(),
			);
			expect(
				[...document.querySelectorAll<HTMLButtonElement>("button")].find(
					(button) => button.textContent === "Apply setup to 1 device",
				),
			).toBeTruthy();
			const finalConfirmation = [
				...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
			].find((input) => input.parentElement?.textContent?.includes("I reviewed every device"));
			if (!finalConfirmation) throw new Error("final confirmation missing");
			finalConfirmation.checked = true;
			act(() => {
				finalConfirmation.dispatchEvent(new Event("input", { bubbles: true }));
			});
			await act(async () => {
				(
					[...document.querySelectorAll<HTMLButtonElement>("button")].find(
						(button) => button.textContent === "Apply setup to 1 device",
					) as HTMLButtonElement
				).click();
				await Promise.resolve();
				await Promise.resolve();
			});
			expect(commitBindings).toHaveBeenCalledWith({
				bindings: [
					{
						deviceId: "one",
						targetIdentityId: "identity-scope-secret",
						confirmed: true,
					},
				],
				reviewedInventoryDigest: "digest",
			});
			expect(onCommitted).toHaveBeenCalledOnce();
			expect(
				[...document.querySelectorAll('[role="status"]')].some(
					(status) => status.textContent === expectedStatus,
				),
			).toBe(true);
		},
	);
});
describe("Device setup errors", () => {
	it.each([
		[503, "binding_preview_busy", "busy. Wait a moment"],
		[409, "binding_evidence_stale", "changed after review"],
		[503, "binding_write_stale", "changed after review"],
		[409, "binding_write_conflict", "evidence conflicts"],
		[404, "target_identity_unavailable", "no longer available"],
		[503, "deciding_identity_unavailable", "Open Identity administration"],
		[404, "unavailable_but_unknown", "no longer available"],
		[500, "binding_commit_failed", "could not be completed"],
	])("maps safe binding failure %s/%s to actionable recovery", (status, code, expected) => {
		expect(
			deviceIdentitySetupError(new DeviceIdentityBindingApiError(status, code, null)),
		).toContain(expected);
	});
});

describe("Device removal menu", () => {
	function configuredWorkLaptop(sources: DeviceIdentityInventoryV1["items"][number]["sources"]) {
		return inventory([
			inventoryItem("device-address-fingerprint-secret", "Work Laptop", "configured", {
				sources,
				validatedFingerprint: "fingerprint",
			}),
		]);
	}

	function menuLabels() {
		const row = document.getElementById("device-identity-card-device-address-fingerprint-secret");
		return [
			...openActionMenu(row ?? document).querySelectorAll<HTMLButtonElement>(".feed-menu-item"),
		].map((button) => button.textContent);
	}

	it("offers no removal and no Retire when the Viewer host has not mounted device removal", () => {
		mount(intent(), reconciliation(), {
			inventory: configuredWorkLaptop(["identity_binding", "coordinator_enrollment"]),
		});

		const labels = menuLabels();
		expect(labels).toContain("Rename device…");
		expect(labels).not.toContain("Retire device…");
		expect(labels).not.toContain("Remove device…");
		expect(document.body.textContent).not.toContain("Retire");
	});

	it("offers Remove, Block and no Retire for an enrolled device on a mounted host", () => {
		mount(intent(), reconciliation(), {
			inventory: configuredWorkLaptop(["identity_binding", "coordinator_enrollment"]),
			removalConfirmation: {},
			enrolledDeviceBlock: true,
		});

		const labels = menuLabels();
		expect(labels).toContain("Remove device…");
		expect(labels).toContain("Block device permanently…");
		expect(labels).not.toContain("Retire device…");
	});

	it("offers Remove but no Block for a paired device the coordinator does not list", () => {
		mount(intent(), reconciliation(), {
			inventory: configuredWorkLaptop(["identity_binding", "sync_peer"]),
			removalConfirmation: {},
			enrolledDeviceBlock: true,
		});

		const labels = menuLabels();
		expect(labels).toContain("Remove device…");
		expect(labels).not.toContain("Block device permanently…");
	});

	it("offers Remove on a pairing-required card without pairing first", () => {
		mount(intent(), reconciliation(), {
			inventory: inventory([
				inventoryItem("old-tablet", "Old tablet", "pairing_required", {
					sources: ["coordinator_enrollment"],
				}),
			]),
			removalConfirmation: {},
			enrolledDeviceBlock: true,
		});

		expect(document.querySelector('[aria-label="Remove Old tablet"]')).not.toBeNull();
		expect(document.querySelector('[aria-label="Retire Old tablet"]')).toBeNull();
	});

	it("offers no removal for an alias of this device", () => {
		mount(intent(), reconciliation(), {
			inventory: inventory([
				inventoryItem("device-address-fingerprint-secret", "Work Laptop", "configured", {
					sources: ["identity_binding", "coordinator_enrollment"],
					isLocal: true,
				}),
			]),
			removalConfirmation: {},
			enrolledDeviceBlock: true,
		});

		expect(document.querySelector('[aria-label="Remove Work Laptop"]')).toBeNull();
		expect(document.querySelector('[aria-label="Retire Work Laptop"]')).toBeNull();
	});
});

describe("Devices header actions", () => {
	it("offers Sync all devices next to Pair a device, and runs the host's sync", async () => {
		const onSyncAll = vi.fn(async () => true);
		state.viewerActorId = "actor-one";
		mount(intent(), reconciliation(), { onSyncAll });

		const buttons = [...document.querySelectorAll(".devices-header-actions button")];
		expect(buttons.map((button) => button.textContent)).toEqual([
			"Sync all devices",
			"Pair a device",
		]);
		await act(async () => (buttons[0] as HTMLButtonElement).click());

		expect(onSyncAll).toHaveBeenCalledOnce();
	});

	it("keeps Sync all devices clickable before the person is known, since Devices is not redrawn when they load", () => {
		state.viewerActorId = null;
		mount(intent(), reconciliation(), { onSyncAll: vi.fn(async () => true) });

		const button = document.querySelector<HTMLButtonElement>(".devices-header-actions button");
		expect(button?.textContent).toBe("Sync all devices");
		expect(button?.disabled).toBe(false);
	});

	it("lists older device history from the host and refreshes Devices after attaching", async () => {
		const attach = vi.fn(async () => ({}));
		const onCommitted = vi.fn(async () => true);
		mount(intent(), reconciliation(), {
			legacyDevices: [{ originDeviceId: "old-laptop", memoryCount: 2, lastSeenAt: "" }],
			historyApi: { confirm: vi.fn(async () => true), attach },
			onCommitted,
		});

		expect(document.getElementById("devices-history-heading")?.textContent).toBe(
			"Older device history",
		);
		await act(async () =>
			document.querySelector<HTMLButtonElement>(".devices-history-row button")?.click(),
		);
		await act(async () => {});

		expect(attach).toHaveBeenCalledExactlyOnceWith("old-laptop");
		expect(onCommitted).toHaveBeenCalledOnce();
	});
});

describe("Device unpair menu", () => {
	const deviceId = "device-address-fingerprint-secret";

	function pairedLaptop(sources: DeviceIdentityInventoryV1["items"][number]["sources"]) {
		return inventory([
			inventoryItem(deviceId, "Work Laptop", "configured", {
				sources,
				validatedFingerprint: "fingerprint",
			}),
		]);
	}

	function menuItem(label: string) {
		const row = document.getElementById(`device-identity-card-${deviceId}`);
		return [
			...openActionMenu(row ?? document).querySelectorAll<HTMLButtonElement>(".feed-menu-item"),
		].find((button) => button.textContent === label);
	}

	it("offers Unpair device on a paired device even when the host has not mounted Remove", () => {
		mount(intent(), reconciliation(), {
			inventory: pairedLaptop(["identity_binding", "sync_peer"]),
		});

		expect(menuItem("Unpair device…")?.disabled).toBe(false);
		expect(menuItem("Remove device…")).toBeUndefined();
	});

	it("unpairs a device by the ID its pairing is saved under, not the one shown", async () => {
		const disconnect = vi.fn(async () => ({ binding: "kept" }));
		mount(intent(), reconciliation(), {
			inventory: inventory([
				inventoryItem(deviceId, "Work Laptop", "configured", {
					sources: ["identity_binding", "sync_peer"],
					validatedFingerprint: "fingerprint",
					evidenceDeviceIds: [deviceId, "peer-alias"],
				}),
			]),
			peerSyncMetadata: [
				{
					deviceId: "peer-alias",
					paired: true,
					status: "ok",
					lastSyncAt: null,
					recentIn: 0,
					recentOut: 0,
					statusAvailable: true,
				},
			],
			disconnect: { confirm: vi.fn(async () => true), disconnect },
		});

		const action = menuItem("Unpair device…");
		await act(async () => action?.click());
		await act(async () => {});

		expect(disconnect).toHaveBeenCalledExactlyOnceWith("peer-alias");
	});

	it("offers no Unpair device for a device this device is not paired with", () => {
		mount(intent(), reconciliation(), {
			inventory: pairedLaptop(["identity_binding", "coordinator_enrollment"]),
			removalConfirmation: {},
		});

		expect(menuItem("Unpair device…")).toBeUndefined();
		expect(menuItem("Remove device…")).toBeDefined();
	});

	it("unpairs after confirmation, refreshes Devices and reports the result", async () => {
		const disconnect = vi.fn(async () => ({ binding: "kept" }));
		const confirm = vi.fn(async () => true);
		const onCommitted = vi.fn(async () => true);
		mount(intent(), reconciliation(), {
			inventory: pairedLaptop(["identity_binding", "sync_peer"]),
			disconnect: { confirm, disconnect },
			onCommitted,
		});

		const action = menuItem("Unpair device…");
		await act(async () => action?.click());
		await act(async () => {});

		await vi.waitFor(() =>
			expect(document.getElementById("devices-commit-status")?.textContent).toBe(
				"Unpaired this device from Work Laptop.",
			),
		);
		expect(disconnect).toHaveBeenCalledExactlyOnceWith(deviceId);
		expect(onCommitted).toHaveBeenCalledOnce();
		expect(document.activeElement).toBe(document.getElementById("devices-heading"));
	});

	it("changes nothing when the person keeps the connection", async () => {
		const disconnect = vi.fn();
		const onCommitted = vi.fn();
		mount(intent(), reconciliation(), {
			inventory: pairedLaptop(["identity_binding", "sync_peer"]),
			disconnect: { confirm: vi.fn(async () => false), disconnect },
			onCommitted,
		});

		const action = menuItem("Unpair device…");
		await act(async () => action?.click());

		expect(disconnect).not.toHaveBeenCalled();
		expect(onCommitted).not.toHaveBeenCalled();
	});

	it("offers Unpair device on a conflicted card, with guidance that does not mention Advanced", () => {
		mount(intent(), reconciliation(), {
			inventory: inventory([
				inventoryItem("conflict-device", "Server", "conflicted", { sources: ["sync_peer"] }),
			]),
			removalConfirmation: {},
		});

		const card = document.getElementById("device-identity-card-conflict-device");
		expect(card?.textContent).toContain("Unpair or remove it below, then pair it again.");
		expect(card?.querySelector('[aria-label="Unpair Server"]')).not.toBeNull();
		expect(card?.textContent).not.toContain("Advanced");
	});
});

describe("Unpair device when the ownership inventory failed to load", () => {
	const deviceId = "device-address-fingerprint-secret";
	const pairedPeer = {
		deviceId,
		paired: true,
		status: "ok" as const,
		lastSyncAt: null,
		recentIn: 0,
		recentOut: 0,
		statusAvailable: true,
	};

	function menuItems() {
		const row = document.getElementById(`device-identity-card-${deviceId}`);
		return [
			...openActionMenu(row ?? document).querySelectorAll<HTMLButtonElement>(".feed-menu-item"),
		];
	}

	it("stays available from a kept inventory, while Remove device waits for it", () => {
		mount(intent(), reconciliation(), {
			inventory: inventory([
				inventoryItem(deviceId, "Work Laptop", "configured", {
					sources: ["identity_binding", "sync_peer"],
					validatedFingerprint: "fingerprint",
				}),
			]),
			inventoryUnavailable: true,
			refreshError: true,
			peerSyncMetadata: [pairedPeer],
			removalConfirmation: {},
		});

		const items = menuItems();
		expect(items.find((item) => item.textContent === "Unpair device…")?.disabled).toBe(false);
		expect(items.find((item) => item.textContent === "Remove device…")?.disabled).toBe(true);
	});

	it("stays available from the sync status when there is no inventory at all", () => {
		mount(intent(), reconciliation(), {
			inventoryUnavailable: true,
			peerSyncMetadata: [pairedPeer],
			removalConfirmation: {},
		});

		const items = menuItems();
		expect(items.find((item) => item.textContent === "Unpair device…")?.disabled).toBe(false);
		expect(items.find((item) => item.textContent === "Remove device…")).toBeUndefined();
	});

	it("is not offered for a device the sync status does not report as paired", () => {
		mount(intent(), reconciliation(), { inventoryUnavailable: true, removalConfirmation: {} });

		expect(menuItems().find((item) => item.textContent === "Unpair device…")).toBeUndefined();
	});
});

describe("Unpair device confirmation text in Devices", () => {
	const deviceId = "device-address-fingerprint-secret";

	afterEach(() => {
		state.lastSyncCoordinator = null;
	});

	it.each([
		[
			"with a coordinator, says codemem can pair the devices again",
			true,
			"This device stops syncing with Work Laptop. If both devices share a Team Project, codemem can pair them again automatically. To stop syncing with Work Laptop on all your devices, use Remove device.",
		],
		[
			"without a coordinator, says the device keeps syncing with the other devices",
			false,
			"This device stops syncing with Work Laptop. Work Laptop keeps syncing with your other devices.",
		],
	])("%s", async (_name, configured, description) => {
		state.lastSyncCoordinator = configured ? { configured: true } : null;
		const confirm = vi.fn(async (_options: { description: string }) => false);
		mount(intent(), reconciliation(), {
			inventory: inventory([
				inventoryItem(deviceId, "Work Laptop", "configured", {
					sources: ["identity_binding", "sync_peer"],
					validatedFingerprint: "fingerprint",
				}),
			]),
			disconnect: { confirm, disconnect: vi.fn() },
		});
		const row = document.getElementById(`device-identity-card-${deviceId}`);
		const action = [
			...openActionMenu(row ?? document).querySelectorAll<HTMLButtonElement>(".feed-menu-item"),
		].find((button) => button.textContent === "Unpair device…");

		await act(async () => action?.click());

		expect(confirm).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				title: "Unpair Work Laptop?",
				description,
				confirmLabel: "Unpair",
				cancelLabel: "Keep paired",
			}),
		);
	});
});

describe("Unpair device on every paired device card", () => {
	it.each([
		["configured, in the policy graph", "device-address-fingerprint-secret", "configured"],
		["configured, missing from the policy graph", "fallback-device", "configured"],
		["setup required", "setup-device", "setup_required"],
		["conflicted", "conflict-device", "conflicted"],
	] as const)(
		"offers Unpair device on a paired device card that is %s",
		async (_label, id, state) => {
			const disconnect = vi.fn(async () => ({ binding: "kept" }));
			mount(intent(), reconciliation(), {
				inventory: inventory([
					inventoryItem(id, "Paired Device", state, {
						sources: ["identity_binding", "sync_peer"],
						validatedFingerprint: "fingerprint",
					}),
				]),
				disconnect: { confirm: vi.fn(async () => true), disconnect },
			});

			const card = document.getElementById(`device-identity-card-${id}`);
			const inCard = [...(card?.querySelectorAll<HTMLButtonElement>("button") ?? [])];
			const action =
				inCard.find((button) => button.textContent === "Unpair device…") ??
				[
					...openActionMenu(card ?? document).querySelectorAll<HTMLButtonElement>(
						".feed-menu-item",
					),
				].find((button) => button.textContent === "Unpair device…");
			expect(action?.textContent).toBe("Unpair device…");
			await act(async () => action?.click());
			await act(async () => {});

			expect(disconnect).toHaveBeenCalledExactlyOnceWith(id);
		},
	);
});

function watchDeviceCommitStatus() {
	const status = document.getElementById("devices-commit-status");
	if (!status) throw new Error("Missing device commit status");
	let observer!: MutationObserver;
	const reported = new Promise<string | null>((resolve) => {
		observer = new MutationObserver(() => {
			observer.disconnect();
			resolve(status.textContent);
		});
		observer.observe(status, { childList: true });
	});
	return { reported, stop: () => observer.disconnect() };
}

it.each([true, false])(
	"reports the Remove compatibility result (older peer: %s)",
	async (older) => {
		const deviceId = "device-address-fingerprint-secret";
		const fetch = vi
			.fn()
			.mockResolvedValueOnce(
				Response.json({
					device_id: deviceId,
					expected_digest: "a".repeat(64),
					key_id: "b".repeat(64),
					coordinator_origin: "https://coordinator.example.test",
					rejoin: "invitation",
					...(older ? { older_device_names: ["Desk Mac"] } : {}),
				}),
			)
			.mockResolvedValueOnce(
				Response.json({
					state: "removed",
					removal_id: "fixture-removal",
					removal_seq: 2,
					evidence: "receipt",
					local_cleanup: "applied",
					refresh_pending: false,
					progress: [
						{
							device_id: "older-peer",
							group_id: "other-group",
							display_name: "Desk Mac",
							state: "older",
						},
						{
							device_id: "older-peer",
							group_id: "fixture-group",
							display_name: "Desk Mac",
							state: older ? "older" : "applied",
						},
					],
				}),
			);
		vi.stubGlobal("fetch", fetch);
		const confirm = vi.fn(async () => true);
		mount(intent(), reconciliation(), {
			inventory: inventory([
				inventoryItem(deviceId, "Work Laptop", "configured", {
					sources: ["identity_binding", "coordinator_enrollment"],
					validatedFingerprint: "fingerprint",
				}),
			]),
			removalConfirmation: { confirm },
			enrolledDeviceBlock: true,
			onCommitted: async () => true,
		});
		const menu = openActionMenu(
			document.getElementById(`device-identity-card-${deviceId}`) ?? document,
		);
		const action = [...menu.querySelectorAll<HTMLButtonElement>(".feed-menu-item")].find(
			(button) => button.textContent === "Remove device…",
		);
		expect(action?.disabled).toBe(false);
		const status = watchDeviceCommitStatus();
		try {
			await act(() => action?.click());
			const result = await status.reported;
			expect(confirm).toHaveBeenCalledOnce();
			if (older) {
				expect(confirm).toHaveBeenCalledWith(
					expect.objectContaining({
						description: expect.stringContaining("may still sync with Work Laptop: Desk Mac"),
					}),
				);
				expect(result).toContain("Desk Mac. Update those devices or unpair Work Laptop");
			} else {
				expect(confirm).not.toHaveBeenCalledWith(
					expect.objectContaining({
						description: expect.stringContaining("Desk Mac"),
					}),
				);
				expect(result).toBe("Work Laptop is removed.");
			}
			expect(document.getElementById("devices-commit-status")?.dataset.tone).toBe(
				older ? "warning" : "success",
			);
			expect(fetch).toHaveBeenCalledTimes(2);
		} finally {
			status.stop();
			vi.unstubAllGlobals();
		}
	},
);

it.each([
	["coordinator_update_required", 503, "Update the coordinator"],
	[
		"device_removal_unavailable",
		503,
		"check the coordinator's version, migrations, and connectivity",
	],
	["coordinator_admin_required", 409, "coordinator admin secret"],
] as const)(
	"explains a %s preview refusal before confirming Remove",
	async (code, statusCode, guidance) => {
		const deviceId = "device-address-fingerprint-secret";
		const fetch = vi.fn().mockResolvedValue(Response.json({ error: code }, { status: statusCode }));
		vi.stubGlobal("fetch", fetch);
		const confirm = vi.fn(async () => true);
		const onCommitted = vi.fn(async () => true);
		try {
			mount(intent(), reconciliation(), {
				inventory: inventory([
					inventoryItem(deviceId, "Work Laptop", "configured", {
						sources: ["identity_binding", "coordinator_enrollment"],
						validatedFingerprint: "fingerprint",
					}),
				]),
				removalConfirmation: { confirm },
				enrolledDeviceBlock: true,
				onCommitted,
			});
			const menu = openActionMenu(
				document.getElementById(`device-identity-card-${deviceId}`) ?? document,
			);
			const action = [...menu.querySelectorAll<HTMLButtonElement>(".feed-menu-item")].find(
				(button) => button.textContent === "Remove device…",
			);
			const status = watchDeviceCommitStatus();
			try {
				await act(() => action?.click());
				expect(await status.reported).toContain(guidance);
				expect(document.activeElement?.id).toBe("devices-commit-status");
				expect(confirm).not.toHaveBeenCalled();
				expect(onCommitted).not.toHaveBeenCalled();
				expect(fetch).toHaveBeenCalledOnce();
			} finally {
				status.stop();
			}
		} finally {
			vi.unstubAllGlobals();
		}
	},
);

it("keeps a lost preview response distinct from a coordinator refusal", async () => {
	const deviceId = "device-address-fingerprint-secret";
	const fetch = vi.fn().mockRejectedValue(new Error("Connection lost"));
	vi.stubGlobal("fetch", fetch);
	const confirm = vi.fn(async () => true);
	try {
		mount(intent(), reconciliation(), {
			inventory: inventory([
				inventoryItem(deviceId, "Work Laptop", "configured", {
					sources: ["identity_binding", "coordinator_enrollment"],
					validatedFingerprint: "fingerprint",
				}),
			]),
			removalConfirmation: { confirm },
			enrolledDeviceBlock: true,
		});
		const menu = openActionMenu(
			document.getElementById(`device-identity-card-${deviceId}`) ?? document,
		);
		const action = menu.querySelector<HTMLButtonElement>('[aria-label="Remove Work Laptop"]');
		const status = watchDeviceCommitStatus();
		try {
			await act(() => action?.click());
			expect(await status.reported).toContain("Check your connection to the Viewer");
			expect(confirm).not.toHaveBeenCalled();
			expect(fetch).toHaveBeenCalledOnce();
		} finally {
			status.stop();
		}
	} finally {
		vi.unstubAllGlobals();
	}
});

it.each([
	["blocked", "Work Laptop is permanently blocked."],
	[
		"removed-but-block-refused",
		"Work Laptop was removed. Block it permanently from Removed devices.",
	],
] as const)("uses the enrolled Block control and reports %s", async (outcome, message) => {
	const deviceId = "device-address-fingerprint-secret";
	const path = `/api/sync/devices/${deviceId}`;
	const keyId = "a".repeat(64);
	const expectedDigest = "b".repeat(64);
	const fetch = vi
		.fn()
		.mockResolvedValueOnce(
			Response.json({
				device_id: deviceId,
				group_id: "fixture-group",
				key_id: keyId,
				coordinator_origin: "https://coordinator.example.test",
				expected_digest: expectedDigest,
			}),
		)
		.mockResolvedValueOnce(Response.json({ coordinator_id: "fixture-coordinator", key_id: keyId }))
		.mockResolvedValueOnce(Response.json({ state: outcome }));
	vi.stubGlobal("fetch", fetch);
	const confirm = vi.fn(async () => {
		expect(fetch.mock.calls.map(([url]) => url)).toEqual([
			`${path}/remove/preview`,
			`${path}/block-enrolled/preview`,
		]);
		return true;
	});
	mount(intent(), reconciliation(), {
		inventory: inventory([
			inventoryItem(deviceId, "Work Laptop", "configured", {
				sources: ["identity_binding", "coordinator_enrollment"],
				validatedFingerprint: "fingerprint",
			}),
		]),
		removalConfirmation: { confirm },
		enrolledDeviceBlock: true,
		onCommitted: async () => true,
	});
	const menu = openActionMenu(
		document.getElementById(`device-identity-card-${deviceId}`) ?? document,
	);
	expect(menu.textContent).not.toContain("Retire device");
	const action = [...menu.querySelectorAll<HTMLButtonElement>(".feed-menu-item")].find(
		(button) => button.textContent === "Block device permanently…",
	);
	expect(action?.disabled).toBe(false);
	const status = watchDeviceCommitStatus();
	try {
		await act(() => action?.click());
		expect(await status.reported).toBe(message);
		expect(confirm).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				confirmLabel: "Block permanently",
				autoFocusAction: "cancel",
			}),
		);
		expect(fetch.mock.calls.at(-1)?.[0]).toBe(`${path}/block-enrolled`);
		expect(JSON.parse(fetch.mock.calls.at(-1)?.[1].body)).toMatchObject({
			group_id: "fixture-group",
			key_id: keyId,
			expected_digest: expectedDigest,
			coordinator_id: "fixture-coordinator",
		});
	} finally {
		status.stop();
		vi.unstubAllGlobals();
	}
});

it("removes a paired device locally from Devices without contacting a coordinator", async () => {
	const deviceId = "device-address-fingerprint-secret";
	const f = await createRemovalClickFixture(deviceId, { localOnly: true });
	const path = `/api/sync/devices/${deviceId}/remove`;
	const confirm = vi.fn(async () => {
		expect(f.paths).toEqual([`${path}/preview`]);
		expect(f.paired()).toBe(true);
		expect(f.cursorV2()).toBe("cursor-v2");
		return true;
	});
	let stopWatching: (() => void) | undefined;
	try {
		mount(intent(), reconciliation(), {
			inventory: inventory([
				inventoryItem(deviceId, "Work Laptop", "configured", {
					sources: ["identity_binding", "sync_peer"],
					validatedFingerprint: "fingerprint",
				}),
			]),
			removalConfirmation: { confirm },
			onCommitted: async () => true,
		});
		const menu = openActionMenu(
			document.getElementById(`device-identity-card-${deviceId}`) ?? document,
		);
		const action = [...menu.querySelectorAll<HTMLButtonElement>(".feed-menu-item")].find(
			(button) => button.textContent === "Remove device…",
		);
		expect(action?.disabled).toBe(false);
		const status = watchDeviceCommitStatus();
		stopWatching = status.stop;
		await act(() => action?.click());
		expect(await status.reported).toBe(
			"Work Laptop is removed from this device. Remove it on your other devices too.",
		);
		expect(confirm).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				title: "Remove Work Laptop from this device?",
				confirmLabel: "Remove from this device",
				autoFocusAction: "cancel",
			}),
		);
		expect(f.paths).toEqual([`${path}/preview`, path]);
		expect(f.paired()).toBe(false);
		expect(f.cursor()).toBeUndefined();
		expect(f.cursorV2()).toBeUndefined();
		expect(f.binding()).toBe("removed");
		expect(await f.enrollment()).not.toBeNull();
	} finally {
		stopWatching?.();
		await f.close();
	}
});

it("removes a device from the fixture menu only after confirmation and verified cleanup", async () => {
	const deviceId = "device-address-fingerprint-secret";
	const f = await createRemovalClickFixture(deviceId);
	let finish!: () => void;
	const before = new Promise<void>((resolve) => {
		finish = resolve;
	});
	const prior = f.lifecycle.runRefresh(() => before);
	const confirm = vi.fn(async () => {
		expect(f.paths).not.toContain(f.remoteCommit);
		expect(f.paired()).toBe(true);
		return true;
	});
	const onCommitted = vi.fn(async () => true);
	let stopWatching: (() => void) | undefined;
	try {
		mount(intent(), reconciliation(), {
			inventory: inventory([
				inventoryItem(deviceId, "Work Laptop", "configured", {
					sources: ["identity_binding", "coordinator_enrollment"],
					validatedFingerprint: "fingerprint",
				}),
			]),
			removalConfirmation: { confirm },
			onCommitted,
		});
		const row = document.getElementById(`device-identity-card-${deviceId}`);
		const menu = openActionMenu(row ?? document);
		const action = [...menu.querySelectorAll<HTMLButtonElement>(".feed-menu-item")].find(
			(button) => button.textContent === "Remove device…",
		);
		expect(action?.disabled).toBe(false);
		const status = watchDeviceCommitStatus();
		stopWatching = status.stop;
		await act(() => action?.click());
		expect(await Promise.race([f.waiting, status.reported])).toBe("waiting");
		expect(await f.enrollment()).toBeNull();
		expect(f.paths.filter((path) => path === f.remoteCommit)).toHaveLength(1);
		expect(f.paths).toContain(f.remoteList);
		expect(f.paired()).toBe(true);
		expect(f.cursor()).toBe("cursor");
		expect(f.binding()).toBe("active");
		expect(f.refresh).not.toHaveBeenCalled();
		expect(onCommitted).not.toHaveBeenCalled();
		finish();
		expect(await status.reported).toBe("Work Laptop is removed.");
		expect(onCommitted).toHaveBeenCalledOnce();
		expect(f.paired()).toBe(false);
		expect(f.cursor()).toBeUndefined();
		expect(f.binding()).toBe("removed");
		expect(f.refresh).toHaveBeenCalledOnce();
		expect(confirm).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				title: "Remove Work Laptop?",
				confirmLabel: "Remove device",
				autoFocusAction: "cancel",
			}),
		);
	} finally {
		stopWatching?.();
		finish();
		await prior;
		await f.close();
	}
});
