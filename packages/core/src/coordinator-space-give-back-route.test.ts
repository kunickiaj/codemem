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

const requestOf = (deviceIds: unknown, digest: string) =>
	commitOf({ revision: 1, device_ids: deviceIds }, digest);

stores("previews and gives a Space back", async (fixture) => {
	const { member, send, members } = fixture;
	await excluded(fixture);
	expect(members()).toEqual(["member revoked"]);
	await decide(fixture, 1);
	const early = await send("POST", {}, PREVIEW);
	expect(early.body).toMatchObject({
		devices: [],
		not_returnable: [{ device_id: member.deviceId, problem: "not_included", team_ids: ["team"] }],
		warnings: [],
	});
	await decide(fixture, 2, "included");
	fixture.db.exec(
		`INSERT INTO coordinator_project_spaces VALUES ('${GROUP}', 'garden', '${SPACE}', '[]', 3, 'then')`,
	);

	const preview = await send("POST", {}, PREVIEW);
	expect(preview).toMatchObject({ status: 200 });
	expect(preview.body).toEqual({
		group_id: GROUP,
		scope_id: SPACE,
		revision: 1,
		devices: [
			{
				device_id: member.deviceId,
				identity_id: "person-m",
				key_fingerprint: member.fingerprint,
				ownership_binding_id: "record-m",
				reasons: [{ team_id: "team", problem: "device_excluded" }],
			},
		],
		not_returnable: [],
		projects: [{ project_name: "garden", revision: 3 }],
		digest: expect.any(String),
		warnings: [{ code: "access_given_back", message: expect.any(String) }],
		request_nonce: preview.nonce,
	});
	expect(members()).toEqual(["member revoked"]);

	const commit = await send("POST", requestOf([member.deviceId], preview.body.digest));
	expect(commit.body).toEqual({
		group_id: GROUP,
		scope_id: SPACE,
		device_ids: [member.deviceId],
		digest: preview.body.digest,
		commit_id: expect.stringMatching(/^[0-9a-f-]{36}$/u),
		request_nonce: commit.nonce,
	});
	expect(members()).toEqual(["member active"]);
	expect(await commit.again()).toMatchObject({ status: 401 });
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
	await decide(fixture, 1, "included");
	expect((await send("POST", {}, PREVIEW)).body).toMatchObject({
		devices: [],
		not_returnable: [{ device_id: member.deviceId, problem: "audience_changed" }],
	});
});

stores("refuses other requests, and changes no membership", async (fixture) => {
	const { member, candidate, send, members } = fixture;
	expect(await send("POST", {}, PREVIEW)).toMatchObject({
		status: 409,
		body: { error: "group_not_adopted" },
	});
	await excluded(fixture);
	await decide(fixture, 1, "included");
	const { digest } = (await send("POST", {}, PREVIEW)).body;
	const good = requestOf([member.deviceId], digest);
	const missing = { path: `${GIVE_BACK.replace(SPACE, "missing")}/preview` };
	const cases: [number, string, object, object?][] = [
		[404, "space_not_found", {}, missing],
		[400, "audience_invalid", { revision: 1 }, PREVIEW],
		[400, "audience_invalid", { ...good, extra: true }],
		[400, "audience_invalid", { ...good, revision: "1" }],
		[400, "audience_invalid", { ...good, device_ids: member.deviceId }],
		[400, "audience_invalid", { ...good, device_ids: [1] }],
		[400, "audience_invalid", { ...good, digest: 1 }],
		[400, "audience_invalid", { ...good, admin_devices_upgraded: "yes" }],
		[400, "audience_invalid", { ...good, device_ids: [] }],
		[409, "upgrade_confirmation_required", { ...good, admin_devices_upgraded: false }],
		[409, "audience_plan_changed", { ...good, digest: "a".repeat(64) }],
		[409, "audience_revision_conflict", { ...good, revision: 2 }],
		[409, "device_not_returnable", { ...good, device_ids: [candidate.deviceId] }],
		[
			413,
			"audience_too_large",
			{ ...good, device_ids: Array.from({ length: 101 }, (_, n) => `d${n}`) },
		],
		[401, "", good, { secret: "wrong" }],
		[401, "", good, { signedBody: "{}" }],
	];
	for (const [status, error, body, request] of cases) {
		const answer = await send("POST", body, request);
		expect({ body, status: answer.status }).toEqual({ body, status });
		if (error) expect(answer.body).toMatchObject({ error });
	}
	expect(members()).toEqual(["member revoked"]);
});
