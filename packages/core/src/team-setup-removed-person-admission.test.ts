import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { rememberAdoptedCoordinatorGroup } from "./coordinator-adopted-groups.js";
import { connect, type Database } from "./db.js";
import { isScopeDeviceAdmissionRefused, scopeDeviceRefusals } from "./scope-device-admission.js";
import { recordTeamCoordinatorLink } from "./team-member-removal-lookup.js";
import { applyTeamMemberRemovals } from "./team-member-removal-policy.js";
import {
	bindDevice,
	COORDINATOR_ID,
	DESKTOP,
	GROUP_ID,
	insertActor,
	insertScope,
	LAPTOP,
	NOW,
	PROJECT,
	quarantinedTeam,
	TABLET,
} from "./team-recovery-test-fixtures.js";

/*
 * A Team from the Team setup with Person A's Laptop and Person B's Desktop. Person A was removed
 * from it, and the group is adopted. The Project's Space belongs to that group.
 */
const SPACE = "scope-engineering";
const OTHER_GROUP = "group-elsewhere";

let directory: string;
let db: Database;
let teamId: string;

const run = (sql: string, ...values: unknown[]) => db.prepare(sql).run(...values);
const setBinding = (change: string) =>
	run(`UPDATE identity_devices SET ${change} WHERE device_id = ?`, LAPTOP.deviceId);
const setPerson = (change: string) =>
	run(`UPDATE actors SET ${change} WHERE actor_id = 'identity-a'`);
const adopt = (to: Database, groupId = GROUP_ID) =>
	rememberAdoptedCoordinatorGroup(to, { coordinatorUrl: COORDINATOR_ID, groupId });

function removeFrom(team: string, identityId: string, groupId = GROUP_ID) {
	applyTeamMemberRemovals(db, {
		coordinatorId: COORDINATOR_ID,
		groupId,
		removals: [
			{
				group_id: groupId,
				team_id: team,
				identity_id: identityId,
				removal_seq: 1,
				removed_at: NOW,
				removed_by_device_id: null,
			},
		],
		now: NOW,
	});
}

const skipInRecovery = () =>
	run(
		`INSERT INTO policy_team_recovery_skipped_projects(
		 team_id, project_identity, recovery_id, reason, skipped_at)
		 VALUES (?, ?, 'recovery', 'changed', ?)`,
		teamId,
		PROJECT,
		NOW,
	);

/** A Project that an admin shared with the Team when its setup was long finished. */
const LATER_PROJECT = "git:https://example.test/acme/later.git";
const shareLater = (status: "active" | "revoked") =>
	run(
		`INSERT INTO project_recipients(canonical_project_identity, recipient_kind, recipient_id,
		 status, provenance, policy_revision, migration_state, idempotency_key, created_at, updated_at)
		 VALUES (?, 'team', ?, ?, 'user', 'later', 'user_managed', 'later', ?, ?)`,
		LATER_PROJECT,
		teamId,
		status,
		NOW,
		NOW,
	);
const mapToSpace = (project: string, scopeId: string) =>
	run(
		`INSERT INTO project_scope_mappings(workspace_identity, project_pattern, scope_id,
		 priority, source, created_at, updated_at) VALUES (?, ?, ?, 0, 'user', ?, ?)`,
		project,
		project,
		scopeId,
		NOW,
		NOW,
	);

const reasons = (deviceId = LAPTOP.deviceId, scopeId = SPACE) =>
	[...scopeDeviceRefusals(db, { scopeId, deviceId })].map(({ reason }) => reason);

beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "setup-team-removed-"));
	db = connect(join(directory, "mem.sqlite"));
	await quarantinedTeam(db);
	teamId = db.prepare("SELECT team_id FROM policy_teams").pluck().get() as string;
	// The Team as its setup left it, before the quarantine.
	run("UPDATE policy_teams SET status = 'active', migration_state = 'completed'");
	run("UPDATE project_recipients SET status = 'active', migration_state = 'completed'");
	run(
		`UPDATE legacy_team_setup_drafts SET finish_digest =
		 (SELECT finish_digest FROM legacy_team_setup_completions)`,
	);
	expect(reasons()).toEqual([]);
});

afterEach(() => {
	db.close();
	rmSync(directory, { recursive: true, force: true });
});

/** What the device is, the first reason that refuses it, and the change that makes it so. */
const STILL_REFUSED: Array<[string, string, () => unknown]> = [
	[
		"excluded in the device review",
		"excluded",
		() =>
			run(
				"UPDATE policy_team_device_decisions SET decision = 'excluded' WHERE device_id = ?",
				LAPTOP.deviceId,
			),
	],
	[
		"not reviewed",
		"person_removed",
		() =>
			run(
				"UPDATE policy_team_device_decisions SET decision = 'unresolved' WHERE device_id = ?",
				LAPTOP.deviceId,
			),
	],
	[
		"without a decision",
		"person_removed",
		() => run("DELETE FROM policy_team_device_decisions WHERE device_id = ?", LAPTOP.deviceId),
	],
	[
		"left out by the setup",
		"left_out_by_setup",
		() => {
			run(
				"UPDATE legacy_team_setup_draft_devices SET decision = 'excluded' WHERE device_id = ?",
				LAPTOP.deviceId,
			);
			run("DELETE FROM policy_team_device_decisions WHERE device_id = ?", LAPTOP.deviceId);
		},
	],
	[
		"left out by a recovery",
		"left_out_by_recovery",
		() =>
			run(
				`INSERT INTO policy_team_recovery_exclusions(
					 team_id, device_id, key_fingerprint, reason, excluded_at)
					 VALUES (?, ?, ?, 'blocked_by_coordinator', ?)`,
				teamId,
				LAPTOP.deviceId,
				LAPTOP.fingerprint,
				NOW,
			),
	],
	[
		"of a Team that a recovery holds",
		"team_held",
		() =>
			run(
				`INSERT INTO policy_team_recovery_holds(team_id, recovery_id, reason, held_at)
					 VALUES (?, 'recovery', 'awaiting_verification', ?)`,
				teamId,
				NOW,
			),
	],
	[
		"of a Team in quarantine",
		"team_held",
		() => run("UPDATE policy_teams SET status = 'inactive', migration_state = 'needs_setup'"),
	],
	[
		"bound again since it was included",
		"no_other_access",
		() => setBinding("assignment_version = assignment_version + 1"),
	],
	["whose binding has ended", "no_other_access", () => setBinding("status = 'revoked'")],
	[
		"that belongs to another member now",
		"not_reviewed",
		() => setBinding("identity_id = 'identity-b', assignment_version = assignment_version + 1"),
	],
	[
		"that belongs to somebody outside the Team now",
		"no_other_access",
		() => {
			insertActor(db, "identity-c");
			setBinding("identity_id = 'identity-c'");
		},
	],
	["of a deactivated person", "no_other_access", () => setPerson("status = 'deactivated'")],
	[
		"of a person merged into another",
		"no_other_access",
		() => setPerson("merged_into_actor_id = 'identity-b'"),
	],
	[
		"in a Space with a Project the Team no longer shares",
		"no_other_access",
		() => run("UPDATE project_recipients SET status = 'revoked', migration_state = 'needs_setup'"),
	],
	[
		"in a Space with a Project that an admin stopped sharing with the Team",
		"no_other_access",
		() =>
			run(
				`UPDATE project_recipients SET status = 'revoked', provenance = 'user',
				 migration_state = 'user_managed'`,
			),
	],
	[
		"in a Space that also has a Project shared with the Team after the setup and ended since",
		"no_other_access",
		() => {
			shareLater("revoked");
			mapToSpace(LATER_PROJECT, SPACE);
		},
	],
	[
		"of a person whose membership is pending",
		"no_other_access",
		() =>
			run("UPDATE policy_team_memberships SET status = 'pending' WHERE identity_id = 'identity-a'"),
	],
	[
		"of a Team that two groups claim, without a membership in the records",
		"no_other_access",
		() => {
			recordTeamCoordinatorLink(db, {
				teamId,
				coordinatorId: COORDINATOR_ID,
				groupId: OTHER_GROUP,
				now: NOW,
			});
			run("DELETE FROM policy_team_memberships WHERE identity_id = 'identity-a'");
		},
	],
	[
		"in a Space with a Project the last recovery skipped",
		"no_other_access",
		() => {
			run("UPDATE project_recipients SET status = 'revoked'");
			skipInRecovery();
		},
	],
	[
		"of a Team whose records don't say who is a member",
		"no_other_access",
		() => run("UPDATE policy_team_memberships SET status = 'odd' WHERE identity_id = 'identity-b'"),
	],
	[
		"in a group that isn't seen as adopted",
		"no_other_access",
		() => run("DELETE FROM adopted_coordinator_groups"),
	],
];

describe("a Team from the Team setup in an adopted group", () => {
	beforeEach(() => {
		removeFrom(teamId, "identity-a");
		adopt(db);
	});

	it("leaves the removed person's included device to the coordinator's member list", () => {
		expect(reasons()).toEqual([]);
	});

	it("does so when the person has no membership left in the records", () => {
		run("DELETE FROM policy_team_memberships WHERE identity_id = 'identity-a'");

		expect(reasons()).toEqual([]);
	});

	it("does so for a Project that a recovery skipped and the Team shares again", () => {
		skipInRecovery();

		expect(reasons()).toEqual([]);
	});

	it.each<[string, "active" | "revoked", string | null]>([
		["that the Team still shares", "active", SPACE],
		["that isn't in the Space", "revoked", null],
	])("does so with a later Project %s", (_name, status, scopeId) => {
		shareLater(status);
		if (scopeId) mapToSpace(LATER_PROJECT, scopeId);

		expect(reasons()).toEqual([]);
	});

	it.each(STILL_REFUSED)("still refuses the device %s", (_name, reason, change) => {
		change();

		expect(reasons()[0]).toBe(reason);
	});

	it.each<[string, string, string, boolean, string[]]>([
		["of another group", COORDINATOR_ID, OTHER_GROUP, false, ["no_other_access", "person_removed"]],
		["of another adopted group", COORDINATOR_ID, OTHER_GROUP, true, []],
		["of an adopted group elsewhere", "https://other.example.test", GROUP_ID, true, []],
	])("answers in a Space %s", (_name, coordinatorUrl, groupId, adopted, expected) => {
		const scopeId = "scope-elsewhere";
		insertScope(db, scopeId, groupId);
		run(
			"UPDATE replication_scopes SET coordinator_id = ? WHERE scope_id = ?",
			coordinatorUrl,
			scopeId,
		);
		mapToSpace(PROJECT, scopeId);
		if (adopted) rememberAdoptedCoordinatorGroup(db, { coordinatorUrl, groupId });

		expect(reasons(LAPTOP.deviceId, scopeId)).toEqual(expected);
	});

	it("changes nothing for the Team's other devices", () => {
		insertActor(db, "identity-c");
		bindDevice(db, "device-c", "identity-c");

		expect(reasons(DESKTOP.deviceId)).toEqual([]);
		expect(reasons(TABLET.deviceId)).toEqual(["left_out_by_setup"]);
		expect(reasons("device-c")).toEqual([]);
	});
});

describe("a person whose removal from this Team isn't recorded", () => {
	const endMembership = () =>
		run("UPDATE policy_team_memberships SET status = 'revoked' WHERE identity_id = 'identity-a'");

	it.each<[string, () => unknown]>([
		["nothing about it", () => {}],
		["a removal from another Team", () => removeFrom("another-team", "identity-a")],
		["a removal of another person", () => removeFrom(teamId, "identity-b")],
		["a removal by another group", () => removeFrom(teamId, "identity-a", OTHER_GROUP)],
	])("stays refused in an adopted group, with %s recorded", (_name, record) => {
		adopt(db);
		endMembership();
		record();

		expect(reasons()).toEqual(["no_other_access"]);
	});
});

it.each(["this connection", "another connection"])(
	"drops its earlier answer when %s records the adoption",
	(writer) => {
		removeFrom(teamId, "identity-a");
		const refused = () =>
			isScopeDeviceAdmissionRefused(db, { scopeId: SPACE, deviceId: LAPTOP.deviceId });
		expect(refused()).toBe(true);
		expect(refused()).toBe(true);

		const other = connect(join(directory, "mem.sqlite"));
		adopt(writer === "this connection" ? db : other);
		other.close();

		expect(refused()).toBe(false);
	},
);
