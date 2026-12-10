import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database as DatabaseType } from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { connect } from "./db.js";
import { clearMovedDeviceTeamDecisions } from "./identity-merge-device-decisions.js";
import { derivePolicyTeamDeviceEligibility } from "./policy-team-device-eligibility.js";

const NOW = "2026-12-10T00:00:00.000Z";

describe("clearMovedDeviceTeamDecisions", () => {
	let dir: string;
	let db: DatabaseType;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "identity-merge-device-decisions-"));
		db = connect(join(dir, "test.sqlite"));
		for (const teamId of ["team-all-devices", "team-reviewed"]) {
			db.prepare(`INSERT INTO policy_teams(
				team_id, display_name, status, provenance, revision, migration_state,
				idempotency_key, created_at, updated_at
			) VALUES (?, ?, 'active', 'test', 'r1', 'user_managed', ?, ?, ?)`).run(
				teamId,
				teamId,
				`key-${teamId}`,
				NOW,
				NOW,
			);
		}
	});

	afterEach(() => {
		db.close();
		rmSync(dir, { recursive: true, force: true });
	});

	function decide(teamId: string, deviceId: string, decision: "included" | "excluded") {
		db.prepare(`INSERT INTO policy_team_device_decisions(
			team_id, device_id, decision, assignment_version, provenance, revision,
			created_at, updated_at
		) VALUES (?, ?, ?, 0, 'user', 'r1', ?, ?)`).run(teamId, deviceId, decision, NOW, NOW);
	}

	const decisions = () =>
		db
			.prepare(
				"SELECT team_id, device_id, decision FROM policy_team_device_decisions ORDER BY team_id, device_id",
			)
			.all() as { team_id: string; device_id: string; decision: string }[];

	it("keeps an exclusion and removes an inclusion of the moved device", () => {
		decide("team-all-devices", "device-moved", "excluded");
		decide("team-reviewed", "device-moved", "included");

		const cleared = clearMovedDeviceTeamDecisions(db, "device-moved");

		expect(cleared).toBe(1);
		expect(decisions()).toEqual([
			{ team_id: "team-all-devices", device_id: "device-moved", decision: "excluded" },
		]);
	});

	it("leaves the decisions of other devices alone", () => {
		decide("team-reviewed", "device-other", "included");

		expect(clearMovedDeviceTeamDecisions(db, "device-moved")).toBe(0);
		expect(decisions()).toHaveLength(1);
	});

	it("keeps the moved device out of a Team that takes all of a member's devices", () => {
		decide("team-all-devices", "device-moved", "excluded");
		clearMovedDeviceTeamDecisions(db, "device-moved");

		const eligibility = derivePolicyTeamDeviceEligibility({
			teamId: "team-all-devices",
			mode: "person_all_devices",
			memberships: [{ identityId: "identity-primary", status: "active" }],
			identities: [
				{ identityId: "identity-primary", status: "active", mergedIntoIdentityId: null },
			],
			devices: ["device-moved", "device-kept"].map((deviceId) => ({
				deviceId,
				identityId: "identity-primary",
				status: "active",
				assignmentVersion: 1,
			})),
			decisions: decisions().map((row) => ({
				deviceId: row.device_id,
				decision: row.decision,
				assignmentVersion: 0,
			})),
		});

		expect(eligibility).toMatchObject({ status: "eligible", eligibleDeviceIds: ["device-kept"] });
	});
});
