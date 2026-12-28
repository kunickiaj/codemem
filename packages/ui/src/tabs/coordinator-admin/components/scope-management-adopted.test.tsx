import { h, render } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ADOPTED_GRANT } from "../../../lib/adopted-group";
import { completeSurfaceRefresh } from "../data/recovery";
import { coordinatorAdminState } from "../data/state";

vi.mock("../../../lib/api", () => ({
	loadCoordinatorAdminScopes: async () => ({
		items: [{ scope_id: "space-a", label: "Space A", status: "active" }],
	}),
	loadCoordinatorAdminDevices: async () => ({
		items: [{ device_id: "device-a", group_id: "group-a", display_name: "Laptop" }],
	}),
	loadCoordinatorAdminScopeMembers: async () => ({ items: [] }),
}));

import {
	openGroupScopeManagement,
	renderGroupScopeManagementPanel,
} from "./scope-management-panel";

describe("granting a device in a group whose Spaces the coordinator manages", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		coordinatorAdminState.groupScopeManagementDrafts.clear();
	});

	it.each([
		["group-a", false],
		["group-b", true],
	])("with %s adopted, offers the grant for group-a: %s", async (adopted, offered) => {
		const fetch = vi.fn(async (_path: string) => Response.json({ groups: [adopted], all: false }));
		vi.stubGlobal("fetch", fetch);
		completeSurfaceRefresh(coordinatorAdminState.recovery, "status");
		completeSurfaceRefresh(coordinatorAdminState.recovery, "groups");
		const mount = document.createElement("div");
		const renderShell = () => {
			const summary = { readiness: "ready", title: "Ready", detail: "Ready" } as const;
			const props = { groupId: "group-a", ready: true, renderShell, summary };
			render(h(renderGroupScopeManagementPanel, props), mount);
		};

		openGroupScopeManagement("group-a", renderShell);

		await vi.waitFor(() => expect(mount.textContent).toContain("Laptop"));
		// The panel's own group, which needn't be one that this device is configured for.
		expect(fetch.mock.calls[0]?.[0]).toBe("/api/sync/adopted-groups?group_id=group-a");
		expect(mount.textContent?.includes("Grant access")).toBe(offered);
		expect(mount.textContent?.includes(ADOPTED_GRANT)).toBe(!offered);
	});
});
