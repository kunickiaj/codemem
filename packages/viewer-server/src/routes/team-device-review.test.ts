import { type MemoryStore, readCoordinatorSyncConfig } from "@codemem/core";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bindDevice, quarantinedTeam } from "../../../core/src/team-recovery-test-fixtures.js";
import { teamDeviceReviewRoutes } from "./team-device-review.js";

let db: InstanceType<typeof Database>;
let teamId: string;

beforeEach(async () => {
	db = new Database(":memory:");
	await quarantinedTeam(db);
	teamId = db.prepare("SELECT team_id FROM policy_teams").pluck().get() as string;
	db.prepare("UPDATE policy_teams SET status = 'active', migration_state = 'completed'").run();
	bindDevice(db, "device-c", "identity-b");
});

afterEach(() => db.close());

function app(options: { adminSecret?: string } = {}) {
	const store = {
		db,
		actorId: "identity-local",
		deviceId: "device-local",
	} as unknown as MemoryStore;
	const routes = teamDeviceReviewRoutes(() => store, {
		readCoordinatorConfig: () => ({
			...readCoordinatorSyncConfig({}),
			syncCoordinatorUrl: "https://coordinator.example.invalid",
			syncCoordinatorGroups: ["group-engineering"],
			syncCoordinatorAdminSecret: options.adminSecret ?? "synthetic-admin",
		}),
	});
	const path = `/api/sync/recipient-policy/v1/teams/${encodeURIComponent(teamId)}/devices`;
	return {
		list: () => routes.request(path),
		decide: (deviceId: string, body: unknown) =>
			routes.request(`${path}/${deviceId}/decision`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(body),
			}),
	};
}

describe("Team device review routes", () => {
	it("refuses a device without the coordinator admin secret", async () => {
		const routes = app({ adminSecret: "" });

		for (const response of [
			await routes.list(),
			await routes.decide("device-c", { decision: "included", assignmentVersion: 0 }),
		]) {
			expect([response.status, await response.json()]).toEqual([
				403,
				{ error: "coordinator_admin_required" },
			]);
		}
		expect(
			db
				.prepare("SELECT count(*) FROM policy_team_device_decisions WHERE device_id = 'device-c'")
				.pluck()
				.get(),
		).toBe(0);
	});

	it("lists member devices and includes one", async () => {
		const routes = app();
		const listing = (await (await routes.list()).json()) as {
			devices: Array<{ deviceId: string; assignmentVersion: number; eligible: boolean }>;
		};
		const device = listing.devices.find((candidate) => candidate.deviceId === "device-c");
		expect(device?.eligible).toBe(false);

		const response = await routes.decide("device-c", {
			decision: "included",
			assignmentVersion: device?.assignmentVersion,
		});

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			state: "saved",
			device: { deviceId: "device-c", decision: "included" },
		});
	});

	it.each([
		[{ decision: "included" }],
		[{ decision: "unresolved", assignmentVersion: 0 }],
		[{ decision: "included", assignmentVersion: -1 }],
		[{ decision: "included", assignmentVersion: 0, extra: true }],
	])("refuses a malformed decision %j", async (body) => {
		const response = await app().decide("device-c", body);

		expect([response.status, await response.json()]).toEqual([400, { error: "invalid_input" }]);
	});

	it("reports a stale binding version as a conflict", async () => {
		const response = await app().decide("device-c", { decision: "included", assignmentVersion: 7 });

		expect([response.status, await response.json()]).toEqual([
			409,
			{ error: "device_assignment_changed" },
		]);
	});
});
