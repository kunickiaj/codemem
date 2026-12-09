// @vitest-environment node

import { afterEach, describe, expect, it, vi } from "vitest";
import {
	loadTeamReviewDevices,
	saveTeamDeviceDecision,
	TeamDeviceReviewApiError,
} from "./team-device-review";

const DEVICE = {
	deviceId: "device-greenroom",
	displayName: "greenroom",
	identityId: "identity-adam",
	identityDisplayName: "adam",
	assignmentVersion: 2,
	decision: null,
	eligible: false,
	leftOutByRecovery: false,
};

function respond(status: number, body: unknown) {
	const fetchMock = vi.fn().mockResolvedValue(
		new Response(JSON.stringify(body), {
			status,
			headers: { "Content-Type": "application/json" },
		}),
	);
	vi.stubGlobal("fetch", fetchMock);
	return fetchMock;
}

afterEach(() => vi.unstubAllGlobals());

describe("Team device review API", () => {
	it("loads the Team's devices from its encoded path", async () => {
		const fetchMock = respond(200, { state: "listed", teamId: "team/a", devices: [DEVICE] });

		await expect(loadTeamReviewDevices("team/a")).resolves.toEqual([DEVICE]);
		expect(fetchMock.mock.calls[0]?.[0]).toBe(
			"/api/sync/recipient-policy/v1/teams/team%2Fa/devices",
		);
	});

	it("refuses a device list it can't read", async () => {
		respond(200, { devices: [{ ...DEVICE, eligible: "yes" }] });

		await expect(loadTeamReviewDevices("team-a")).rejects.toMatchObject({
			errorCode: "team_device_review_failed",
		});
	});

	it("sends the decision with the binding version the reviewer saw", async () => {
		const fetchMock = respond(200, {
			state: "saved",
			changed: true,
			device: { ...DEVICE, decision: "included", eligible: true },
		});

		const saved = await saveTeamDeviceDecision({
			teamId: "team-a",
			deviceId: "device-greenroom",
			decision: "included",
			assignmentVersion: 2,
		});

		expect(saved.eligible).toBe(true);
		const [path, init] = fetchMock.mock.calls[0] ?? [];
		expect(path).toBe(
			"/api/sync/recipient-policy/v1/teams/team-a/devices/device-greenroom/decision",
		);
		expect(JSON.parse(String((init as RequestInit).body))).toEqual({
			decision: "included",
			assignmentVersion: 2,
		});
	});

	it("bounds each request and reports a stalled one as failed", async () => {
		const fetchMock = vi.fn().mockRejectedValue(new DOMException("timed out", "TimeoutError"));
		vi.stubGlobal("fetch", fetchMock);

		await expect(loadTeamReviewDevices("team-a")).rejects.toMatchObject({
			errorCode: "team_device_review_failed",
		});
		const init = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
		expect(init?.signal).toBeInstanceOf(AbortSignal);
	});

	it("passes on known errors and hides unknown ones", async () => {
		respond(409, { error: "device_assignment_changed" });
		await expect(loadTeamReviewDevices("team-a")).rejects.toEqual(
			new TeamDeviceReviewApiError(409, "device_assignment_changed"),
		);

		respond(500, { error: "sqlite exploded" });
		await expect(loadTeamReviewDevices("team-a")).rejects.toMatchObject({
			statusCode: 500,
			errorCode: "team_device_review_failed",
		});
	});
});
