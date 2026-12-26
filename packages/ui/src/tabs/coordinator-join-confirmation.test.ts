import { afterEach, describe, expect, it, vi } from "vitest";
import {
	acceptCoordinatorInvite,
	saveConfigWithJoinConfirmation,
} from "./coordinator-join-confirmation";

const DETAIL =
	"Joining a coordinator permanently turns off syncing without a coordinator for this device's key, including other codemem profiles that use the same key.";

afterEach(() => {
	vi.unstubAllGlobals();
});

function serverAskingForConfirmation(extra: Record<string, unknown> = {}) {
	const bodies: Record<string, unknown>[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (_url: string, init?: RequestInit) => {
			const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
			bodies.push(body);
			if (body.confirm_coordinator_join !== true) {
				return Response.json(
					{ error: "coordinator_join_confirmation_required", detail: DETAIL, ...extra },
					{ status: 409 },
				);
			}
			return Response.json({ ok: true, status: "enrolled", group_id: "team-a" });
		}),
	);
	return bodies;
}

it("shows the coordinator join warning and joins once confirmed", async () => {
	const bodies = serverAskingForConfirmation();
	const confirm = vi.fn(async () => true);

	const result = await acceptCoordinatorInvite("invite", {}, "legacy_team_invite", confirm);

	expect(confirm).toHaveBeenCalledWith(
		expect.objectContaining({
			title: "Join this coordinator?",
			description: `${DETAIL} This can't be undone.`,
			confirmLabel: "Join coordinator",
			autoFocusAction: "cancel",
		}),
	);
	expect(result).toMatchObject({ status: "enrolled" });
	expect(bodies.map((body) => body.confirm_coordinator_join)).toEqual([undefined, true]);
});

it("does not join when the warning is cancelled", async () => {
	const bodies = serverAskingForConfirmation();

	await expect(
		acceptCoordinatorInvite("invite", {}, "legacy_team_invite", async () => false),
	).rejects.toThrow("Invitation not accepted.");
	expect(bodies).toHaveLength(1);
});

it("lists the paired devices that stop receiving memories from this device before the join", async () => {
	// Arrange
	serverAskingForConfirmation({
		paired_devices: [
			{
				device_id: "laptop-id",
				name: "laptop",
				memories: 3,
				projects: [
					{ project: "docs", memories: 2 },
					{ project: null, memories: 1 },
				],
			},
			{ device_id: "studio-id", name: null, memories: 0, projects: [] },
		],
	});
	const confirm = vi.fn(async () => false);

	// Act
	await expect(
		acceptCoordinatorInvite("invite", {}, "legacy_team_invite", confirm),
	).rejects.toThrow("Invitation not accepted.");

	// Assert
	expect(confirm).toHaveBeenCalledWith(
		expect.objectContaining({
			description: `${DETAIL} This can't be undone. After joining, these memories stay on this device and don't sync to these paired devices:`,
			details: ["laptop: 3 memories (docs: 2, No Project: 1)", "studio-id: no memories yet"],
		}),
	);
});

it("lists nothing when no paired device is affected", async () => {
	serverAskingForConfirmation({ paired_devices: [] });
	const confirm = vi.fn(async () => false);

	await expect(
		acceptCoordinatorInvite("invite", {}, "legacy_team_invite", confirm),
	).rejects.toThrow();

	expect(confirm).toHaveBeenCalledWith(
		expect.objectContaining({ description: `${DETAIL} This can't be undone.`, details: [] }),
	);
});

describe("saveConfigWithJoinConfirmation", () => {
	function configServer() {
		const bodies: Record<string, unknown>[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: string, init?: RequestInit) => {
				const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
				bodies.push(body);
				if (body.confirm_coordinator_join !== true) {
					return Response.json(
						{
							error: "coordinator_join_confirmation_required",
							detail: DETAIL,
							paired_devices: [
								{
									device_id: "laptop-id",
									name: "laptop",
									memories: 1,
									projects: [{ project: "docs", memories: 1 }],
								},
							],
						},
						{ status: 409 },
					);
				}
				return Response.json({ path: "config.json" });
			}),
		);
		return bodies;
	}

	it("lists the paired devices and resubmits the same changes with the confirm field", async () => {
		const bodies = configServer();
		const confirm = vi.fn(async () => true);

		const result = await saveConfigWithJoinConfirmation(
			{ sync_coordinator_group: "docs-group" },
			confirm,
		);

		expect(confirm).toHaveBeenCalledWith(
			expect.objectContaining({
				description: `${DETAIL} This can't be undone. After joining, these memories stay on this device and don't sync to these paired devices:`,
				details: ["laptop: 1 memory (docs: 1)"],
			}),
		);
		expect(bodies).toEqual([
			{ sync_coordinator_group: "docs-group" },
			{ config: { sync_coordinator_group: "docs-group" }, confirm_coordinator_join: true },
		]);
		expect(result).toEqual({ path: "config.json" });
	});

	it("saves nothing when the confirmation is cancelled", async () => {
		const bodies = configServer();

		const result = await saveConfigWithJoinConfirmation(
			{ sync_coordinator_group: "docs-group" },
			async () => false,
		);

		expect(result).toBeNull();
		expect(bodies).toHaveLength(1);
	});
});
