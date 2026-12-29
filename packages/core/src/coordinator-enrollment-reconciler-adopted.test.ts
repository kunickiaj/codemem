import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { rememberAdoptedCoordinatorGroup } from "./coordinator-adopted-groups.js";
import { setupStore } from "./coordinator-auth-store-test-fixtures.js";
import { removalDeviceKey } from "./coordinator-device-removal-test-harness.js";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import {
	type CoordinatorEnrollmentSnapshotInput,
	reconcileCoordinatorEnrollmentSnapshot,
} from "./coordinator-enrollment-reconciler.js";
import { recipientReviewedIntentDigest } from "./recipient-reviewed-intent.js";
import { scopeDeviceRefusals } from "./scope-device-admission.js";
import { refreshTestScopeRows } from "./scope-membership-cache-test-fixtures.js";
import { parseSyncScopeRequest } from "./sync-scope-protocol.js";
import { recordTeamMember } from "./team-member-record.js";
import { linkTeamToCoordinatorGroup } from "./team-member-removal-test-fixtures.js";
import { initTestSchema } from "./test-utils.js";

const NOW = "2026-12-28T00:00:00.000Z";
const COORDINATOR = "https://coord.example.test";
const GROUP = "group-a";
const LOCAL = "device-admin";
const DEVICE = "device-invited";
const PROJECT = "https://git.example.invalid/team/project.git";
const SPACE = "space-a";

let coordinator: ReturnType<typeof setupStore>;
let db: InstanceType<typeof Database>;
let teamX: string;
let teamY: string;

function row(table: string, values: Record<string, unknown>) {
	const columns = Object.keys(values);
	db.prepare(
		`INSERT INTO ${table}(${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
	).run(...Object.values(values));
}
const dates = { created_at: NOW, updated_at: NOW };

function addTeam(candidateId: string, columns: Record<string, unknown> = {}) {
	const teamId = linkTeamToCoordinatorGroup(db, {
		candidateId,
		coordinatorId: COORDINATOR,
		groupId: GROUP,
	});
	row("policy_teams", {
		team_id: teamId,
		display_name: candidateId,
		status: "active",
		provenance: "test",
		revision: "r1",
		migration_state: "user_managed",
		idempotency_key: teamId,
		...dates,
		...columns,
	});
	row("project_recipients", {
		canonical_project_identity: PROJECT,
		recipient_kind: "team",
		recipient_id: teamId,
		status: "active",
		provenance: "test",
		policy_revision: "r1",
		migration_state: "completed",
		idempotency_key: `recipient-${teamId}`,
		...dates,
	});
	return teamId;
}

/** The coordinator still lists the device in a Space that holds the Project. */
async function listInSpace() {
	row("replication_scopes", {
		scope_id: SPACE,
		label: SPACE,
		kind: "team",
		authority_type: "coordinator",
		coordinator_id: COORDINATOR,
		group_id: GROUP,
		membership_epoch: 0,
		status: "active",
		...dates,
	});
	for (const deviceId of [LOCAL, DEVICE])
		row("scope_memberships", {
			scope_id: SPACE,
			device_id: deviceId,
			role: "member",
			status: "active",
			membership_epoch: 0,
			coordinator_id: COORDINATOR,
			group_id: GROUP,
			updated_at: NOW,
		});
	row("project_scope_mappings", {
		workspace_identity: PROJECT,
		project_pattern: PROJECT,
		scope_id: SPACE,
		priority: 0,
		source: "user",
		...dates,
	});
	await refreshTestScopeRows(db);
}

/** A Team invitation from the coordinator, which gives it the person's identity. */
async function invite(teamId: string) {
	const reviewedIntent = {
		version: 1,
		journey: "team",
		team: { teamId, displayName: "Team", futureProjectsInherit: true },
		projects: [],
		excludedProjects: [],
	};
	const invitation = await coordinator.store.createInvite({
		groupId: GROUP,
		policy: "auto_admit",
		expiresAt: "2099-01-01T00:00:00Z",
		inviteKind: "team_member",
		inviterDeviceId: LOCAL,
		policyTeamId: teamId,
		reviewedIntent,
		reviewedPreviewDigest: await recipientReviewedIntentDigest(reviewedIntent),
	});
	const identityId = String(invitation.assigned_identity_id);
	const key = await removalDeviceKey(DEVICE);
	const accept = (as = identityId) =>
		coordinator.store.consumeRecipientInvite({
			token: invitation.token,
			inviteKind: "team_member",
			identityId: as,
			deviceId: DEVICE,
			publicKey: key.publicKey,
			fingerprint: key.fingerprint,
			recipientDisplayName: "Invited person",
			deviceDisplayName: "Invited device",
			now: NOW,
		});
	return { identityId, accept };
}

/** What the admin device does at every check, with what the coordinator lists. */
async function reconcile(groupAccess?: CoordinatorEnrollmentSnapshotInput["groupAccess"]) {
	const invites = await coordinator.store.listInvites(GROUP);
	return reconcileCoordinatorEnrollmentSnapshot(db, {
		coordinatorId: COORDINATOR,
		groupId: GROUP,
		now: NOW,
		localDeviceId: LOCAL,
		enrollments: await coordinator.store.listEnrolledDevices(GROUP),
		consumedTeamInvites: invites
			.filter((item) => item.invite_kind === "team_member" && item.consumed_at)
			.map((item) => ({
				invite_id: item.invite_id,
				group_id: item.group_id,
				policy_team_id: String(item.policy_team_id),
				assigned_identity_id: String(item.assigned_identity_id),
				recipient_actor_id: String(item.recipient_actor_id),
				recipient_display_name: item.recipient_display_name ?? undefined,
				bound_device_id: String(item.bound_device_id),
				consumed_at: String(item.consumed_at),
			})),
		teamMemberRemovals: (await coordinator.store.listTeamMemberRemovals({ groupId: GROUP })).items,
		teamGroupBindings: [teamX, teamY].map((team_id) => ({
			team_id,
			state: "bound" as const,
			group_id: GROUP,
		})),
		groupAccess,
	});
}

const refusals = () => [...scopeDeviceRefusals(db, { scopeId: SPACE, deviceId: DEVICE })];
const syncs = () =>
	parseSyncScopeRequest(SPACE, true, {
		db,
		localDeviceId: LOCAL,
		localSigningPublicKey: CANONICAL_PUBLIC_KEY,
		authenticatedPeerSigningKey: CANONICAL_PUBLIC_KEY,
		peerDeviceId: DEVICE,
	}).ok;

beforeEach(async () => {
	coordinator = setupStore("SQLite");
	await coordinator.store.createGroup(GROUP);
	const key = await removalDeviceKey(LOCAL);
	await coordinator.store.enrollDevice(GROUP, {
		deviceId: LOCAL,
		publicKey: key.publicKey,
		fingerprint: key.fingerprint,
		identityId: null,
	});
	db = new Database(":memory:");
	initTestSchema(db);
	teamX = addTeam("team-x");
	teamY = addTeam("team-y");
	await listInSpace();
});
afterEach(async () => {
	await coordinator.store.close();
	db.close();
});

const removeFrom = (teamId: string, identityId: string) =>
	coordinator.store.recordTeamMemberRemoval({ groupId: GROUP, teamId, identityId });
const adopt = () =>
	rememberAdoptedCoordinatorGroup(db, { coordinatorUrl: COORDINATOR, groupId: GROUP });

/** The person's membership of a Team here, or undefined without one. */
const membership = (teamId: string, identityId: string) =>
	db
		.prepare("SELECT status FROM policy_team_memberships WHERE team_id = ? AND identity_id = ?")
		.pluck()
		.get(teamId, identityId);
const addTo = (teamId: string, identityId: string) =>
	db.transaction(() => recordTeamMember(db, teamId, identityId))();
const codes = (result: Awaited<ReturnType<typeof reconcile>>) =>
	result.issues.map((issue) => issue.code);
const count = (table: string) => db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get();

/** Accepts an invitation to X and runs a check. Returns the person. */
async function joinX(groupAccess?: CoordinatorEnrollmentSnapshotInput["groupAccess"]) {
	const x = await invite(teamX);
	await x.accept();
	const result = await reconcile(groupAccess);
	return { identityId: x.identityId, result };
}

const REVIEWED = { device_eligibility_mode: "reviewed_allowlist" };
const SETUP = { ...REVIEWED, provenance: "reviewed_team_candidate" };
function makeX(columns: Record<string, string>) {
	for (const [column, value] of Object.entries(columns))
		db.prepare(`UPDATE policy_teams SET ${column} = ? WHERE team_id = ?`).run(value, teamX);
}

describe("an accepted Team invitation in an adopted group", () => {
	beforeEach(adopt);

	it("doesn't let a person sync again who was removed from another Team", async () => {
		const { identityId } = await joinX();
		// An admin adds the person to Y, and later removes them. Nobody adds them to X.
		addTo(teamY, identityId);
		expect(syncs()).toBe(true);
		await removeFrom(teamY, identityId);
		await reconcile();

		expect(refusals()).toEqual([{ reason: "person_removed", teamId: teamY }]);
		expect(syncs()).toBe(false);
	});

	it("can't be for a person who was removed before, because each names a new person", async () => {
		const y = await invite(teamY);
		await y.accept();
		await reconcile();
		await removeFrom(teamY, y.identityId);
		const x = await invite(teamX);

		expect(x.identityId).not.toBe(y.identityId);
		for (const identityId of [x.identityId, y.identityId])
			await expect(x.accept(identityId)).rejects.toThrow("invite_identity_conflict");
		await reconcile();
		expect(syncs()).toBe(false);
	});

	it.each([
		["a Team that takes all devices", {}, "active"],
		["a Team that reviews devices", REVIEWED, "reviewed_active"],
	])(
		"records the person and device, and waits for an admin: %s",
		async (_name, columns, active) => {
			makeX(columns);
			const { identityId, result } = await joinX();

			expect(result).toEqual({
				devicesAdded: 1,
				identitiesAdded: 1,
				membershipsAdded: 0,
				unchanged: 0,
				issues: [],
			});
			expect(membership(teamX, identityId)).toBe("revoked");
			expect(count("policy_team_device_decisions")).toBe(0);
			// The next check changes nothing and reports no problem.
			expect(await reconcile()).toMatchObject({ membershipsAdded: 0, issues: [] });
			expect(membership(teamX, identityId)).toBe("revoked");

			expect(addTo(teamX, identityId)).toBe(true);
			expect(membership(teamX, identityId)).toBe(active);
			expect(codes(await reconcile())).toEqual([]);
			expect(membership(teamX, identityId)).toBe(active);
			// From then on it is like any member: a Team that reviews devices has theirs to review.
			expect(count("policy_team_device_decisions")).toBe(active === "reviewed_active" ? 1 : 0);
		},
	);

	it.each([
		["setup Team", SETUP, false, false, ["not_reviewed"]],
		["setup Team, removed from Y", SETUP, true, false, ["not_reviewed", "person_removed"]],
		["other reviewing Team, removed from Y", REVIEWED, true, false, ["person_removed"]],
		["all devices, in conflict", {}, false, true, ["team_in_conflict"]],
	])("keeps the refusal: %s", async (_name, columns, removed, conflict, reasons) => {
		makeX(columns);
		const { identityId } = await joinX();
		if (removed) {
			addTo(teamY, identityId);
			await removeFrom(teamY, identityId);
			await reconcile();
		}
		if (conflict)
			row("policy_team_coordinator_links", {
				team_id: teamX,
				coordinator_id: COORDINATOR,
				group_id: "group-b",
				source: "coordinator_binding",
				recorded_at: NOW,
			});

		expect(
			refusals()
				.map((refusal) => refusal.reason)
				.sort(),
		).toEqual(reasons);
		expect(syncs()).toBe(false);
	});

	it.each(["coordinator_invite", "reviewed_team_setup"])(
		"doesn't reactivate an ended membership (%s)",
		async (provenance) => {
			const { identityId } = await joinX();
			db.prepare("UPDATE policy_team_memberships SET provenance = ?").run(provenance);

			expect(codes(await reconcile())).toEqual([]);
			expect(membership(teamX, identityId)).toBe("revoked");
		},
	);

	it.each(["open", "frozen", null] as const)(
		"counts as adopted from this device's own record, whatever the answer: %s",
		async (answer) => {
			const { identityId, result } = await joinX(answer);

			expect(codes(result)).toEqual([]);
			expect(membership(teamX, identityId)).toBe("revoked");
		},
	);
});

describe("an accepted Team invitation by the group's state", () => {
	it("waits when the coordinator says the group is adopted", async () => {
		const { identityId } = await joinX("adopted");
		expect(membership(teamX, identityId)).toBe("revoked");
		// Unlike an invitation that is held back, a later answer doesn't make this one count.
		await reconcile("open");
		expect(membership(teamX, identityId)).toBe("revoked");
	});

	it("makes the person a member while the group isn't adopted, and stays after it is", async () => {
		const { identityId, result } = await joinX("open");
		expect(result.membershipsAdded).toBe(1);
		expect(membership(teamX, identityId)).toBe("active");
		adopt();

		expect(codes(await reconcile())).toEqual([]);
		expect(membership(teamX, identityId)).toBe("active");
	});

	it.each([undefined, null, "frozen"] as const)(
		"is held back, and handled by a later check, when the state is %s",
		async (state) => {
			const { identityId, result } = await joinX(state);
			expect(codes(result)).toEqual(["team_group_state_unknown"]);
			expect(result.membershipsAdded).toBe(0);
			expect(membership(teamX, identityId)).toBe("revoked");
			expect(codes(await reconcile(state))).toEqual(["team_group_state_unknown"]);

			expect(codes(await reconcile("open"))).toEqual([]);
			expect(membership(teamX, identityId)).toBe("active");
			// An active membership isn't held back later.
			expect(codes(await reconcile(state))).toEqual([]);
			expect(membership(teamX, identityId)).toBe("active");
		},
	);

	it.each([null, "frozen"] as const)(
		"keeps a setup Team's refusal while it is held back (%s)",
		async (state) => {
			makeX(SETUP);
			const { identityId } = await joinX(state);
			expect(refusals()).toEqual([{ reason: "not_reviewed", teamId: teamX }]);
			expect(syncs()).toBe(false);

			await reconcile("open");
			expect(membership(teamX, identityId)).toBe("reviewed_active");
			expect(count("policy_team_device_decisions")).toBe(1);
			expect(syncs()).toBe(false);
		},
	);

	it("waits for an admin when the group turns out to be adopted after it was held back", async () => {
		const { identityId } = await joinX(null);
		adopt();

		expect(codes(await reconcile("open"))).toEqual([]);
		expect(membership(teamX, identityId)).toBe("revoked");
		expect(addTo(teamX, identityId)).toBe(true);
		expect(codes(await reconcile())).toEqual([]);
		expect(membership(teamX, identityId)).toBe("active");
	});

	it("stays ended when the person is removed while it is held back", async () => {
		const { identityId } = await joinX(null);
		await removeFrom(teamX, identityId);

		expect(codes(await reconcile("open"))).toEqual(["team_member_removed"]);
		expect(membership(teamX, identityId)).toBe("revoked");
		expect(syncs()).toBe(false);
	});

	it("doesn't take an ended membership of an invitation for one that was held back", async () => {
		const { identityId } = await joinX("open");
		db.prepare("UPDATE policy_team_memberships SET status = 'revoked'").run();

		expect(codes(await reconcile("open"))).toEqual(["membership_not_active"]);
		expect(membership(teamX, identityId)).toBe("revoked");
	});

	it("doesn't reactivate an ended setup membership while the state isn't known", async () => {
		const { identityId } = await joinX("open");
		db.prepare(
			"UPDATE policy_team_memberships SET status = 'revoked', provenance = 'reviewed_team_setup'",
		).run();

		expect(codes(await reconcile(null))).toEqual(["team_group_state_unknown"]);
		expect(membership(teamX, identityId)).toBe("revoked");
		await reconcile("open");
		expect(membership(teamX, identityId)).toBe("active");
	});
});
