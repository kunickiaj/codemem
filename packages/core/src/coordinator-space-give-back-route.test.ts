import { expect } from "vitest";
import {
	ACCESS_LOST,
	commitOf,
	GROUP,
	type RouteFixture,
	routeTest,
	SPACE,
} from "./coordinator-access-route-test-fixture.js";

const SPACE_PATH = `/v1/admin/groups/${encodeURIComponent(GROUP)}/scopes/${SPACE}/audience`;
const GIVE_BACK = `${SPACE_PATH}/give-back`;
const PREVIEW = { path: `${GIVE_BACK}/preview` };
const ROSTER = `/v1/admin/groups/${encodeURIComponent(GROUP)}/teams/team/roster`;
const stores = routeTest(GIVE_BACK);

/** The Team with this device, and the edit that decides about it. */
async function decide({ member, send }: RouteFixture, revision: number, decision?: string) {
	const edit = {
		revision,
		device_mode: "person_all_devices",
		member_identity_ids: ["person-m"],
		device_choices: decision
			? [
					{
						device_id: member.deviceId,
						ownership_binding_id: "record-m",
						key_fingerprint: member.fingerprint,
						decision,
					},
				]
			: [],
	};
	const { digest, projects } = (await send("POST", edit, { path: `${ROSTER}/preview` })).body;
	const save = { ...commitOf(edit, digest), reviewed_projects: projects };
	expect(await send("POST", save, { path: `${ROSTER}/reviewed-projects` })).toMatchObject({
		status: 200,
	});
}

/** An adopted group whose Space names one Team, which has just excluded the member's device. */
async function excluded(fixture: RouteFixture) {
	const { member, adopt, db } = fixture;
	await adopt();
	db.exec(`INSERT INTO coordinator_team_group_bindings VALUES ('team', '${GROUP}', 'then', 'admin');
	 INSERT INTO coordinator_device_ownership_bindings (device_id, key_id, identity_id,
	  coordinator_id, binding_id, provenance, source_ref, bound_at)
	  SELECT device_id, key_id, 'person-m', 'coordinator', 'record-m', 'owner_enrollment', 's', 'then'
	  FROM enrolled_devices WHERE device_id = '${member.deviceId}';
	 UPDATE enrolled_devices SET identity_id = 'person-m' WHERE device_id = '${member.deviceId}';
	 INSERT INTO coordinator_space_audience_entries VALUES ('${SPACE}', 'team', 'team', NULL, NULL)`);
	await decide(fixture, 0, "excluded");
}

stores("tells codemem 0.55.0 to update, and gives nothing back", async (fixture) => {
	const { member, send, members, db } = fixture;
	const update = { status: 409, body: { error: "codemem_update_required" } };
	await excluded(fixture);
	await decide(fixture, 1, "included");
	const stored = () =>
		["scope_memberships", "scope_membership_audit_log", "access_commits"].map((name) =>
			db.prepare(`SELECT * FROM coordinator_${name}`).all(),
		);
	const before = stored();

	expect(await send("POST", {}, PREVIEW)).toMatchObject(update);
	// Also when the preview is from before the coordinator was updated.
	const save = commitOf({ revision: 1, device_ids: [member.deviceId] }, "a".repeat(64));
	expect(await send("POST", save)).toMatchObject(update);

	expect(members()).toEqual(["member revoked"]);
	expect(stored()).toEqual(before);
	for (const request of [{ secret: "wrong" }, { signedBody: "{}" }])
		for (const path of [GIVE_BACK, PREVIEW.path])
			expect(await send("POST", save, { ...request, path })).toMatchObject({ status: 401 });
});

stores("says which loss an edit of the Space makes permanent", async (fixture) => {
	const { member, candidate, send } = fixture;
	await excluded(fixture);
	const entries = [
		{ kind: "team", team_id: "team" },
		{
			kind: "device",
			device_id: candidate.deviceId,
			key_fingerprint: candidate.fingerprint,
			ownership_binding_id: null,
		},
	];
	const edit = { revision: 1, entries };
	const preview = await send("POST", edit, { path: `${SPACE_PATH}/preview` });
	expect(preview.body).toMatchObject({
		becomes_permanent: [
			{
				device_id: member.deviceId,
				reasons: [{ team_id: "team", problem: "device_excluded" }],
			},
		],
		warnings: [{ code: "becomes_permanent" }],
	});
	expect(preview.body.warnings).not.toContainEqual(ACCESS_LOST);
	const save = { ...commitOf(edit, preview.body.digest), reviewed_projects: [] };
	const commit = await send("POST", save, { path: `${SPACE_PATH}/reviewed-projects` });
	expect(commit).toMatchObject({ status: 200 });
});
