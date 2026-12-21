import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { state } from "../../../../lib/state";
import {
	deriveSyncViewModel,
	deriveTeamSyncPrimaryStatus,
	type UiTeamSyncPrimaryStatus,
} from "../../view-model";
import { teamSyncState } from "../data/state";
import { renderTeamSync } from "./render-team-sync";

vi.mock("../../../../lib/api", () => ({
	acceptDiscoveredPeer: vi.fn(),
	renamePeer: vi.fn(),
	deletePeer: vi.fn(),
}));

vi.mock("../../sync-dialogs", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../sync-dialogs")>()),
	openSyncConfirmDialog: vi.fn(async () => true),
}));

beforeEach(() => {
	vi.clearAllMocks();
	state.pendingCoordinatorApprovalsByDeviceId.clear();
	state.pendingAcceptedSyncPeers = [];
	teamSyncState.loadSyncData = vi.fn(async () => {});
});

afterEach(() => {
	document.body.innerHTML = "";
});

describe("Advanced sync overview", () => {
	it.each([
		[
			"disabled",
			{
				state: "disabled",
				badgeLabel: "Sync off",
				meta: "Team: Acme. Coordinator presence does not move Project data while sync is off.",
				nextAction: "Open Settings and turn on sync.",
			},
			"Sync is off",
		],
		[
			"reachable",
			{
				state: "reachable",
				badgeLabel: "Reachable",
				meta: "Team: Acme. The coordinator is reachable, but healthy sync is not confirmed.",
				nextAction: "Pair and approve a device.",
			},
			"Not verified",
		],
		[
			"healthy",
			{
				state: "healthy",
				badgeLabel: "Healthy",
				meta: "Team: Acme. Sync is healthy.",
				nextAction: null,
			},
			"Not verified",
		],
		[
			"needs attention",
			{
				state: "needs-attention",
				badgeLabel: "Needs attention",
				meta: "Team: Acme. Exact-Project setup has not converged.",
				nextAction: "Open Project sharing below and retry setup for Roadmap.",
			},
			"Sync needs attention",
		],
		[
			"pending setup",
			{
				state: "pending-setup",
				badgeLabel: "Setup pending",
				meta: "Team: Acme. Exact-Project setup is still pending.",
				nextAction: "Keep both devices online, then sync again.",
			},
			"Not verified",
		],
		[
			"trust blocked",
			{
				state: "trust-blocked",
				badgeLabel: "Pairing needed",
				meta: "Team: Acme. A device still needs two-way trust.",
				nextAction: "Finish pairing or approval on both devices.",
			},
			"Not verified",
		],
		[
			"not enrolled",
			{
				state: "not-enrolled",
				badgeLabel: "Not enrolled",
				meta: "Team: Acme. This device is not enrolled with the coordinator.",
				nextAction: "Accept a Team invitation in Sharing.",
			},
			"Not verified",
		],
		[
			"configured unreachable",
			{
				state: "unreachable",
				badgeLabel: "Unreachable",
				meta: "Team: Acme. The coordinator is not currently reachable.",
				nextAction: "Check the coordinator connection.",
			},
			"Not verified",
		],
		[
			"unconfigured setup needed",
			{
				state: "unreachable",
				badgeLabel: "Setup needed",
				meta: "Configure or join a Team before expecting Project data to sync.",
				nextAction: "Set a coordinator URL in Settings → Device Sync.",
			},
			"Not verified",
		],
	] as const)(
		"renders one status and keeps %s detail in diagnostics",
		(_name, status: UiTeamSyncPrimaryStatus, headline) => {
			document.body.innerHTML = `
			<div id="syncAdvancedStatusMount"></div>
			<button id="syncTurnOnButton" hidden>Turn on sync</button>
			<div id="syncSetupPanel"></div>
			<div id="syncTeamActions"></div>
			<div id="syncPrimaryStatusDetail"></div>
		`;
			state.lastSyncStatus = null;
			state.lastSyncCoordinator = null;
			state.lastSyncViewModel = {
				...deriveSyncViewModel({}),
				primaryStatus: status,
			};
			act(() => renderTeamSync());

			expect(document.querySelectorAll('[role="status"]')).toHaveLength(1);
			expect(document.querySelector('[role="status"]')?.textContent).toContain(headline);
			expect(document.getElementById("syncPrimaryStatusDetail")?.textContent).toBe(status.meta);
			expect(document.getElementById("syncTurnOnButton")?.hidden).toBe(status.state !== "disabled");
			const actions = document.getElementById("syncTeamActions");
			if (status.state === "disabled") {
				expect(actions?.textContent).toBe("");
			} else if (status.nextAction) {
				expect(actions?.textContent).toContain(status.nextAction);
			}
		},
	);
});

describe("renderTeamSync team devices", () => {
	function configuredCard() {
		document.body.innerHTML = `
			<div id="syncSetupPanel"></div>
			<div id="syncTeamActions"></div>
		`;
		state.lastSyncStatus = { enabled: true, daemon_state: "ok", daemon_running: true };
		state.lastSyncPeers = [];
		state.lastSyncCoordinator = {
			configured: true,
			coordinator_url: "https://coord.example.test",
			sync_enabled: true,
			groups: ["Acme"],
			presence_status: "posted",
			discovered_devices: [
				{
					device_id: "device-a",
					display_name: "Desk Mini",
					fingerprint: "fingerprint-a",
					groups: ["Acme"],
					addresses: ["10.0.0.2:7337"],
					stale: false,
				},
			],
		};
	}

	it("leaves discovered team devices to Devices", () => {
		configuredCard();
		state.lastSyncViewModel = deriveSyncViewModel({
			coordinator: state.lastSyncCoordinator,
			peers: state.lastSyncPeers,
			status: state.lastSyncStatus,
		});

		act(() => renderTeamSync());

		expect(document.querySelector("[data-discovered-device-id]")).toBeNull();
		expect(document.getElementById("syncTeamActions")?.textContent).not.toContain(
			"Pair with this device",
		);
	});

	it("directs a connected Team without peers to pairing before directional checks", () => {
		configuredCard();
		document.body.insertAdjacentHTML("beforeend", '<div id="syncPrimaryStatusDetail"></div>');
		state.lastSyncStatus = {
			enabled: true,
			daemon_state: "ok",
			sync_health: {
				state: "no_peers",
				peer_count: 0,
				attention_count: 0,
				unverified_count: 0,
				stale_count: 0,
			},
		};
		state.lastSyncViewModel = deriveSyncViewModel({
			status: state.lastSyncStatus,
			coordinator: state.lastSyncCoordinator,
			peers: [],
		});
		act(() => renderTeamSync());
		expect(document.body.textContent?.match(/Pair a device/g)).toHaveLength(1);
		expect(document.body.textContent).not.toContain("Review Sending and Receiving");
		expect(document.getElementById("syncPrimaryStatusDetail")?.textContent).toBe("");
	});

	it.each(["review-team-device", "name-device"] as const)(
		"sends the %s attention action to Devices",
		async (kind) => {
			configuredCard();
			window.location.hash = "";
			state.lastSyncViewModel = {
				attentionItems: [
					{
						actionLabel: "Open Devices",
						deviceId: "device-a",
						id: `${kind}:device-a`,
						kind,
						priority: 20,
						summary: "Check this device.",
						title: "Desk Mini needs a look",
					},
				],
				duplicatePeople: [],
				primaryStatus: deriveTeamSyncPrimaryStatus({
					status: state.lastSyncStatus,
					coordinator: state.lastSyncCoordinator,
					peers: state.lastSyncPeers,
				}),
				summary: { connectedDeviceCount: 0, offlineTeamDeviceCount: 0, seenOnTeamCount: 1 },
			};

			act(() => renderTeamSync());
			const action = [...document.querySelectorAll("button")].find(
				(button) => button.textContent === "Open Devices",
			);
			await act(async () => action?.click());

			expect(window.location.hash).toBe("#devices");
		},
	);
});
