import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	type AdoptedCoordinator,
	giveOwner,
	openCoordinator,
} from "./adopted-coordinator-test-fixture.js";
import { readRefusalExport } from "./adoption-refusal-export.js";
import {
	coordinatorCommitSpaceAudienceWithProjectsAction,
	coordinatorPreviewSpaceAudienceAction,
	coordinatorReadSpaceAudienceAction,
} from "./coordinator-access-edit-client.js";
import { rememberAdoptedCoordinatorGroup } from "./coordinator-adopted-groups.js";
import {
	coordinatorCommitGroupAdoptionAction,
	coordinatorPreviewGroupAdoptionAction,
} from "./coordinator-group-adoption-client.js";
import { connect, type Database } from "./db.js";
import { reviewTeamDeviceChoices, saveTeamDeviceChoices } from "./team-device-choices.js";
import { setExcludedFromAllDevices } from "./team-device-review.js";
import { recordTeamMember } from "./team-member-record.js";
import { linkTeamToCoordinatorGroup } from "./team-member-removal-test-fixtures.js";
import { bindDevice, insertActor } from "./team-recovery-test-fixtures.js";

const GROUP = "group-a";
const SPACE = "space-a";
const PERSON = "ada";

let directory: string;
let coordinator: AdoptedCoordinator;
let db: Database;
let teamId: string;

/** The admin device has a Team that takes all of Ada's devices except her tablet. */
beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "codemem-adoption-exclusions-"));
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	coordinator = await openCoordinator({
		directory,
		groupId: GROUP,
		deviceIds: ["phone", "tablet"],
		spaces: { [SPACE]: ["phone"] },
	});
	const coordinatorId = coordinator.target.remoteUrl;
	db = connect(coordinator.target.device.dbPath);
	teamId = linkTeamToCoordinatorGroup(db, {
		candidateId: "team-a",
		coordinatorId,
		groupId: GROUP,
	});
	db.prepare(
		`INSERT INTO policy_teams(team_id, display_name, status, provenance, revision, migration_state,
		 idempotency_key, device_eligibility_mode, created_at, updated_at)
		 VALUES (?, 'Team', 'active', 'user', 'r', 'user_managed', 'k', 'person_all_devices', 'then', 'then')`,
	).run(teamId);
	insertActor(db, PERSON);
	for (const deviceId of ["phone", "tablet"]) bindDevice(db, deviceId, PERSON);
	recordTeamMember(db, teamId, PERSON);
	setExcludedFromAllDevices(db, { teamId, deviceId: "tablet", decision: "excluded" });
	coordinator.db
		.prepare("INSERT INTO coordinator_team_group_bindings VALUES (?, ?, 'then', 'admin')")
		.run(teamId, GROUP);
	signIn("phone");
});

afterEach(() => {
	db.close();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

const signIn = (deviceId: string) =>
	giveOwner(coordinator, deviceId, PERSON, coordinator.target.remoteUrl);

async function adopt() {
	const { target } = coordinator;
	const exported = readRefusalExport(db, {
		coordinatorId: target.remoteUrl,
		groupId: GROUP,
		scopeIds: [SPACE],
		now: "2026-10-01T00:00:00.000Z",
	});
	const request = { groupId: GROUP, exports: [exported] };
	const preview = await coordinatorPreviewGroupAdoptionAction(target, request);
	await coordinatorCommitGroupAdoptionAction(target, { ...request, digest: preview.digest });
	rememberAdoptedCoordinatorGroup(db, { coordinatorUrl: target.remoteUrl, groupId: GROUP });
	return preview;
}

/** What an admin's edit does that gives the Space to the Team. */
async function shareWithTeam() {
	const { target } = coordinator;
	const space = { groupId: GROUP, scopeId: SPACE };
	const { revision, entries } = await coordinatorReadSpaceAudienceAction(target, space);
	const edit = { ...space, revision, entries: [...entries, { kind: "team" as const, teamId }] };
	const { digest, gains, projects } = await coordinatorPreviewSpaceAudienceAction(target, edit);
	await coordinatorCommitSpaceAudienceWithProjectsAction(target, {
		...edit,
		digest,
		adminDevicesUpgraded: true,
		reviewedProjects: projects ?? [],
	});
	return gains;
}

it("keeps a device excluded that signs in after the adoption, until an admin includes it", async () => {
	expect(await adopt()).toMatchObject({
		stops: [],
		teams: [
			{
				contents: { deviceChoices: [{ deviceId: "tablet", decision: "excluded" }] },
				reviewsLeftOff: [],
			},
		],
	});
	signIn("tablet");

	expect(await shareWithTeam()).toEqual([]);
	expect(coordinator.membersOf(SPACE)).toEqual(["phone"]);

	const context = { target: coordinator.target, db };
	const team = { groupId: GROUP, teamId };
	const include = [{ deviceId: "tablet", decision: "included" as const }];
	const review = await reviewTeamDeviceChoices(context, team, include);
	expect(await saveTeamDeviceChoices(context, review, { adminDevicesUpgraded: true })).toEqual({
		state: "saved",
	});
	expect(coordinator.membersOf(SPACE)).toEqual(["phone", "tablet"]);
});
