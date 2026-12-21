import { afterEach, describe, expect, it } from "vitest";
import { state } from "../../../../lib/state";
import { renderSyncAttempts } from "./sync-attempts";
import { renderSyncStatus } from "./sync-status";

afterEach(() => {
	document.body.innerHTML = "";
	state.lastSyncStatus = null;
});

describe("renderSyncStatus", () => {
	it("shows setup guidance once alongside pending events and empty history", () => {
		document.body.innerHTML =
			'<div id="syncStatusGrid"></div><div id="syncMeta"></div><div id="syncAttempts"></div>';
		const disabled = { enabled: false, daemon_state: "disabled", pending: 2 } as const;
		state.lastSyncStatus = disabled;
		state.lastSyncAttempts = [];
		renderSyncStatus();
		renderSyncAttempts();
		expect(document.body.textContent?.match(/Turn on sync/g)).toHaveLength(1);
		expect(document.body.textContent).toContain("No recent sync attempts");
		expect(document.querySelectorAll(".stat")).toHaveLength(2);
		expect(document.getElementById("syncStatusGrid")?.textContent).toContain("2Pending events");
	});

	it.each([
		["rebootstrapping", true],
		["ready", false],
	])("shows peer diagnostics only during %s recovery", (daemonState, expectedAction) => {
		// Arrange: a paired device must reach the recovery branch instead of no-peer onboarding.
		document.body.innerHTML = `
			<div id="syncStatusGrid"></div>
			<div id="syncMeta"></div>
			<div id="syncActions"></div>
		`;
		state.lastSyncStatus = {
			daemon_state: daemonState,
			enabled: true,
			peers: { "peer-1": {} },
			pending: 0,
			ping: {},
			sync: {},
		} as never;

		// Act: render recovery guidance for the current daemon state.
		renderSyncStatus();

		// Assert: guidance uses a supported command and never the removed sync status spelling.
		const actions = document.getElementById("syncActions")?.textContent ?? "";
		expect(document.getElementById("syncMeta")?.textContent).toBe("Peers: 1");
		expect(document.getElementById("syncStatusGrid")?.textContent).toContain("Last sync");
		expect(actions.includes("codemem sync peers")).toBe(expectedAction);
		expect(actions).not.toContain("codemem sync status");
	});

	it("routes no-peer pairing recovery to Devices", () => {
		document.body.innerHTML = `
			<div id="syncStatusGrid"></div>
			<div id="syncMeta"></div>
			<div id="syncActions"></div>
		`;
		state.lastSyncStatus = {
			daemon_state: "ready",
			enabled: true,
			peers: {},
			pending: 0,
			ping: {},
			sync: {},
		} as never;

		renderSyncStatus();

		expect(document.getElementById("syncMeta")?.textContent).toContain(
			"Pair another device from Devices",
		);
		expect(document.getElementById("syncMeta")?.textContent).not.toContain(
			"Show pairing command under People & devices",
		);
	});
});
