import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isScopeDeviceAdmissionRefused } from "./scope-device-admission.js";
import {
	commitTeamDeviceDecision,
	listTeamReviewDevices,
	TEAM_DEVICE_REVIEW_PROVENANCE,
} from "./team-device-review.js";
import { bindDevice, insertActor, NOW, quarantinedTeam } from "./team-recovery-test-fixtures.js";

let db: InstanceType<typeof Database>;
let teamId: string;

const run = (sql: string, ...values: unknown[]) => db.prepare(sql).run(...values);

/** Whether sync admission refuses the device the Team's scope. */
const refused = (deviceId: string) =>
	isScopeDeviceAdmissionRefused(db, { scopeId: "scope-engineering", deviceId });

const listed = (deviceId: string) => {
	const listing = listTeamReviewDevices(db, teamId);
	if (listing.state !== "listed") throw new Error(listing.error);
	return listing.devices.find((device) => device.deviceId === deviceId);
};

beforeEach(async () => {
	db = new Database(":memory:");
	await quarantinedTeam(db);
	teamId = db.prepare("SELECT team_id FROM policy_teams").pluck().get() as string;
	// The Team is active again and shares its Project.
	run("UPDATE policy_teams SET status = 'active', migration_state = 'completed'");
	run("UPDATE project_recipients SET status = 'active', migration_state = 'completed'");
	// Person B signs in on a second device after setup, as a merged person record leaves one.
	bindDevice(db, "device-c", "identity-b");
});

afterEach(() => db.close());

describe("reviewing a set-up Team's devices", () => {
	it("lists a member's device that setup never reviewed as not receiving the Team", () => {
		expect(listed("device-c")).toMatchObject({
			identityId: "identity-b",
			decision: null,
			eligible: false,
			leftOutByRecovery: false,
		});
		expect(listed("device-b")).toMatchObject({ decision: "included", eligible: true });
	});

	it("includes the device, and sync then admits it to the Team's scope", () => {
		expect(refused("device-c")).toBe(true);
		const { assignmentVersion } = listed("device-c") ?? { assignmentVersion: -1 };

		const result = commitTeamDeviceDecision(db, {
			teamId,
			deviceId: "device-c",
			decision: "included",
			assignmentVersion,
			now: NOW,
		});

		expect(result).toMatchObject({
			state: "saved",
			changed: true,
			device: { decision: "included", eligible: true },
		});
		expect(refused("device-c")).toBe(false);
		expect(
			db
				.prepare("SELECT provenance FROM policy_team_device_decisions WHERE device_id = 'device-c'")
				.pluck()
				.get(),
		).toBe(TEAM_DEVICE_REVIEW_PROVENANCE);
	});

	it("excludes an included device, and sync then refuses it the Team's scope", () => {
		const { assignmentVersion } = listed("device-b") ?? { assignmentVersion: -1 };

		const result = commitTeamDeviceDecision(db, {
			teamId,
			deviceId: "device-b",
			decision: "excluded",
			assignmentVersion,
			now: NOW,
		});

		expect(result).toMatchObject({ state: "saved", device: { eligible: false } });
		expect(refused("device-b")).toBe(true);
	});

	it("saves nothing new when the device already has the decision", () => {
		const { assignmentVersion } = listed("device-b") ?? { assignmentVersion: -1 };

		const result = commitTeamDeviceDecision(db, {
			teamId,
			deviceId: "device-b",
			decision: "included",
			assignmentVersion,
		});

		expect(result).toMatchObject({ state: "saved", changed: false });
	});
});

describe("refusing a Team device review", () => {
	it("refuses a decision for a device bound again since the review", () => {
		const { assignmentVersion } = listed("device-c") ?? { assignmentVersion: -1 };
		// The device moves to another member, which bumps its binding version.
		run("UPDATE identity_devices SET identity_id = 'identity-a' WHERE device_id = 'device-c'");

		const result = commitTeamDeviceDecision(db, {
			teamId,
			deviceId: "device-c",
			decision: "included",
			assignmentVersion,
		});

		expect(result).toEqual({ state: "rejected", error: "device_assignment_changed" });
		expect(refused("device-c")).toBe(true);
	});

	it("keeps a device a Team recovery left out", () => {
		run(
			`INSERT INTO policy_team_recovery_exclusions(team_id, device_id, key_fingerprint, reason, excluded_at)
			 VALUES (?, 'device-c', 'fp', 'removed', ?)`,
			teamId,
			NOW,
		);
		const { assignmentVersion } = listed("device-c") ?? { assignmentVersion: -1 };

		const result = commitTeamDeviceDecision(db, {
			teamId,
			deviceId: "device-c",
			decision: "included",
			assignmentVersion,
		});

		expect(listed("device-c")?.leftOutByRecovery).toBe(true);
		expect(result).toEqual({ state: "rejected", error: "device_left_out_by_recovery" });
	});

	it("refuses to include a device the Team's setup reviewed and left out", () => {
		// The setup excluded the Tablet. Person B signs in on it later.
		bindDevice(db, "device-x", "identity-b");
		const { assignmentVersion } = listed("device-x") ?? { assignmentVersion: -1 };

		const result = commitTeamDeviceDecision(db, {
			teamId,
			deviceId: "device-x",
			decision: "included",
			assignmentVersion,
		});

		expect(result).toEqual({ state: "rejected", error: "device_excluded_by_setup" });
		expect(refused("device-x")).toBe(true);
	});

	it("refuses a device of someone who is not a Team member", () => {
		insertActor(db, "identity-z");
		bindDevice(db, "device-z", "identity-z");

		const result = commitTeamDeviceDecision(db, {
			teamId,
			deviceId: "device-z",
			decision: "included",
			assignmentVersion: 0,
		});

		expect(result).toEqual({ state: "rejected", error: "device_not_found" });
	});

	it("offers no device of a person record that was deactivated", () => {
		run("UPDATE actors SET status = 'deactivated' WHERE actor_id = 'identity-b'");

		expect(listed("device-c")).toBeUndefined();
		expect(
			commitTeamDeviceDecision(db, {
				teamId,
				deviceId: "device-c",
				decision: "included",
				assignmentVersion: 0,
			}),
		).toEqual({ state: "rejected", error: "device_not_found" });
	});

	it("leaves a disabled Team's devices to its recovery", () => {
		run("UPDATE policy_teams SET status = 'inactive', migration_state = 'needs_setup'");

		expect(listTeamReviewDevices(db, teamId)).toEqual({
			state: "rejected",
			error: "team_not_reviewable",
		});
		expect(
			commitTeamDeviceDecision(db, {
				teamId,
				deviceId: "device-c",
				decision: "included",
				assignmentVersion: 0,
			}),
		).toEqual({ state: "rejected", error: "team_not_reviewable" });
	});
});
