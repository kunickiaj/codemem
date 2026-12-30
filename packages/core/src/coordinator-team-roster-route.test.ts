import { expect } from "vitest";
import {
	ACCESS_LOST,
	ACCOUNT_CHANGED,
	changeAccount,
	commitOf,
	GROUP,
	type RouteFixture,
	type RouteRequest,
	routeTest,
	SPACE,
} from "./coordinator-access-route-test-fixture.js";
import { deviceKey } from "./coordinator-device-headless-link-test-fixtures.js";

const TEAM = "team b/1";
const pathOf = (group = GROUP, team = TEAM) =>
	`/v1/admin/groups/${encodeURIComponent(group)}/teams/${encodeURIComponent(team)}/roster`;
const PREVIEW = { path: `${pathOf()}/preview` };
const SAVE = { path: `${pathOf()}/reviewed-projects` };
const stores = routeTest(pathOf());

/** A commit with what the preview listed for the Space. */
const saveOf = (edit: object, digest: string) => ({
	...commitOf(edit, digest),
	reviewed_projects: [{ scope_id: SPACE, projects: [] as unknown[] }],
});

/** Records who owns a device, as an owner enrollment does. */
function own({ db }: RouteFixture, deviceId: string, identityId: string) {
	db.prepare("UPDATE enrolled_devices SET identity_id = ? WHERE device_id = ?").run(
		identityId,
		deviceId,
	);
	db.prepare(
		`INSERT INTO coordinator_device_ownership_bindings
		 (device_id, key_id, identity_id, coordinator_id, binding_id, provenance, source_ref, bound_at)
		 SELECT device_id, key_id, identity_id, 'coordinator', device_id || '-binding',
		  'owner_enrollment', 'source', 'then' FROM enrolled_devices WHERE device_id = ?`,
	).run(deviceId);
}

/** Adopts the group. The Space's audience names a Team that has no roster yet. */
async function nameTeam(fixture: RouteFixture) {
	const { adopt, db, member, candidate } = fixture;
	await adopt();
	own(fixture, member.deviceId, "person-m");
	own(fixture, candidate.deviceId, "person-c");
	db.prepare(
		`INSERT INTO coordinator_team_group_bindings (team_id, group_id, bound_at, source)
		 VALUES (?, ?, 'then', 'admin')`,
	).run(TEAM, GROUP);
	db.prepare(
		"INSERT INTO coordinator_space_audience_entries VALUES (?, 'team', ?, NULL, NULL)",
	).run(SPACE, TEAM);
}

const editOf = ({ candidate }: RouteFixture) => ({
	revision: 0,
	device_mode: "person_all_devices",
	member_identity_ids: ["person-c"],
	device_choices: [
		{
			device_id: candidate.deviceId,
			ownership_binding_id: `${candidate.deviceId}-binding`,
			key_fingerprint: candidate.fingerprint,
			decision: "included",
		},
	],
});

stores("reads, previews and commits an edit", async (fixture) => {
	const { candidate, member, send, members } = fixture;
	await nameTeam(fixture);
	const none = { device_mode: null, member_identity_ids: [], device_choices: [] };
	const read = await send("GET");
	expect(read).toMatchObject({
		status: 200,
		body: {
			...none,
			group_id: GROUP,
			team_id: TEAM,
			coordinator_id: "coordinator",
			revision: 0,
			removed_identity_ids: [],
			scope_ids: [SPACE],
			request_nonce: read.nonce,
		},
	});
	expect(read.body.devices).toContainEqual({
		device_id: candidate.deviceId,
		identity_id: "person-c",
		enabled: true,
		key_fingerprint: candidate.fingerprint,
		ownership_binding_id: `${candidate.deviceId}-binding`,
	});

	const edit = editOf(fixture);
	const { revision: _revision, ...contents } = edit;
	const lists = {
		...contents,
		added_identity_ids: ["person-c"],
		scopes: [
			{
				scope_id: SPACE,
				gains: [candidate.deviceId],
				loses: [member.deviceId],
				lost_access: [],
				unchanged: [],
				stays_removed: [],
				needs_review: [],
				account_changed: [],
			},
		],
		archived_scope_ids: [],
	};
	const preview = await send("POST", edit, PREVIEW);
	expect(preview.body).toEqual({
		group_id: GROUP,
		team_id: TEAM,
		revision: 0,
		...lists,
		digest: expect.any(String),
		projects: [{ scope_id: SPACE, projects: [] }],
		warnings: [
			ACCESS_LOST,
			{
				code: "people_leave_only_by_removal",
				message:
					"A person added to a Team can leave it only when their removal from the Team is recorded. After that, a roster edit can't add the person again.",
			},
		],
		needs_upgrade_confirmation: true,
		batch_ms: 0,
		request_nonce: preview.nonce,
	});
	expect(members()).toEqual(["member active"]);

	const commit = await send("POST", saveOf(edit, preview.body.digest), SAVE);
	expect(commit.body).toEqual({
		group_id: GROUP,
		team_id: TEAM,
		revision: 1,
		...lists,
		digest: preview.body.digest,
		commit_id: expect.stringMatching(/^[0-9a-f-]{36}$/u),
		request_nonce: commit.nonce,
	});
	expect(members()).toEqual(["candidate active", "member revoked"]);
	expect((await send("GET")).body).toMatchObject({ revision: 1, ...contents });
	expect(await send("POST", saveOf(edit, preview.body.digest), SAVE)).toMatchObject({
		status: 409,
		body: { error: "roster_revision_conflict" },
	});
});

stores("names an added device whose person's account has changed", async (fixture) => {
	const { candidate, send } = fixture;
	await nameTeam(fixture);
	await changeAccount(fixture, "person-c");
	const preview = await send("POST", editOf(fixture), PREVIEW);
	const account_changed = [{ device_id: candidate.deviceId, identity_id: "person-c" }];
	expect(preview.body.scopes).toMatchObject([{ gains: [candidate.deviceId], account_changed }]);
	expect(preview.body.warnings).toContainEqual(ACCOUNT_CHANGED);
});

stores("says before an exclusion is committed that it ends access", async (fixture) => {
	const { candidate, send, members } = fixture;
	await nameTeam(fixture);
	const first = editOf(fixture);
	await send("POST", saveOf(first, (await send("POST", first, PREVIEW)).body.digest), SAVE);
	const [included] = first.device_choices;
	const excluding = {
		...first,
		revision: 1,
		device_choices: [{ ...included, decision: "excluded" }],
	};
	const preview = await send("POST", excluding, PREVIEW);
	expect(preview.body).toMatchObject({
		added_identity_ids: [],
		scopes: [
			{
				loses: [candidate.deviceId],
				lost_access: [
					{
						device_id: candidate.deviceId,
						entry_kind: "team",
						entry_id: TEAM,
						problem: "device_excluded",
						// The client doesn't name returning devices, so it can't undo this.
						permanent: true,
					},
				],
			},
		],
		warnings: [ACCESS_LOST],
	});
	expect(members()).toContain("candidate active");
	await send("POST", saveOf(excluding, preview.body.digest), SAVE);

	const again = await send("POST", { ...first, revision: 2 }, PREVIEW);
	expect(again.body).toMatchObject({
		scopes: [{ gains: [], loses: [], stays_removed: [candidate.deviceId] }],
		warnings: [],
	});
	expect(await send("POST", { ...first, revision: 2, member_identity_ids: [] }, PREVIEW)).toEqual(
		expect.objectContaining({
			status: 409,
			body: { error: "member_not_removed", subject_id: "person-c" },
		}),
	);
});

stores("adds a device back to the Space that the request names", async (fixture) => {
	const { candidate, send, members } = fixture;
	await nameTeam(fixture);
	const save = async (edit: object) => {
		const { body } = await send("POST", edit, PREVIEW);
		return send("POST", saveOf(edit, body.digest), SAVE);
	};
	const edit = editOf(fixture);
	const without = edit.device_choices.map((choice) => ({ ...choice, decision: "excluded" }));
	expect(await save(edit)).toMatchObject({ status: 200 });
	expect(await save({ ...edit, revision: 1, device_choices: without })).toMatchObject({
		status: 200,
		body: { scopes: [{ loses: [candidate.deviceId] }] },
	});

	const again = { ...edit, revision: 2 };
	const known = (await send("POST", again, PREVIEW)).body.scopes[0];
	expect(known).toMatchObject({ gains: [], stays_removed: [candidate.deviceId] });
	for (const name of ["returning", "can_return"]) expect(known).not.toHaveProperty(name);

	const facts = {
		device_id: candidate.deviceId,
		identity_id: "person-c",
		key_fingerprint: candidate.fingerprint,
		reasons: [{ entry_kind: "team", entry_id: TEAM, problem: "device_excluded" }],
	};
	const unnamed = await send("POST", { ...again, returning_devices: [] }, PREVIEW);
	expect(unnamed.body.scopes).toMatchObject([{ gains: [], returning: [], can_return: [facts] }]);
	const wrong = [{ scope_id: "elsewhere", device_id: candidate.deviceId }];
	expect(await send("POST", { ...again, returning_devices: wrong }, PREVIEW)).toMatchObject({
		status: 409,
		body: {
			error: "device_not_returnable",
			scope_id: "elsewhere",
			subject_id: candidate.deviceId,
		},
	});
	const named = [{ scope_id: SPACE, device_id: candidate.deviceId }];
	expect(await save({ ...again, returning_devices: named })).toMatchObject({
		status: 200,
		body: { scopes: [{ gains: [candidate.deviceId], returning: [facts], can_return: [] }] },
	});
	expect(members()).toEqual(["candidate active", "member revoked"]);
});

stores("answers each refusal with its status and details, and changes nothing", async (fixture) => {
	const { send, members, db } = fixture;
	const edit = editOf(fixture);
	for (const answer of [
		await send("GET"),
		await send("POST", edit, PREVIEW),
		await send("POST", saveOf(edit, "a".repeat(64)), SAVE),
	])
		expect(answer).toMatchObject({ status: 409, body: { error: "group_not_adopted" } });
	await nameTeam(fixture);
	const commit = saveOf(edit, (await send("POST", edit, PREVIEW)).body.digest);
	db.prepare(
		`INSERT INTO coordinator_team_member_removals (group_id, team_id, identity_id, removed_at)
		 VALUES (?, ?, 'person-m', 'then')`,
	).run(GROUP, TEAM);

	const incomplete = { error: "audience_evidence_incomplete" };
	const adding = (...people: string[]) => ({ ...edit, member_identity_ids: people });
	const cases: [number, object, object, object?][] = [
		[404, { error: "team_not_found" }, edit, { path: `${pathOf(GROUP, "other")}/preview` }],
		[409, { error: "audience_plan_changed" }, { ...commit, digest: "a".repeat(64) }, SAVE],
		[
			409,
			{ error: "upgrade_confirmation_required" },
			{ ...commit, admin_devices_upgraded: false },
			SAVE,
		],
		[413, { error: "audience_too_large" }, adding(...Array(501).fill("a")), PREVIEW],
		[409, { error: "member_removed", subject_id: "person-m" }, adding("person-m"), PREVIEW],
		[
			409,
			{ ...incomplete, problem: "identity_unknown", subject_id: "nobody" },
			adding("nobody"),
			PREVIEW,
		],
	];
	for (const [status, body, request, options] of cases) {
		const answer = await send("POST", request, options);
		expect(answer).toMatchObject({ status });
		expect(answer.body).toEqual(body);
	}
	db.prepare("UPDATE coordinator_scope_memberships SET device_id = 'gone'").run();
	expect((await send("POST", edit, PREVIEW)).body).toEqual({
		...incomplete,
		scope_id: SPACE,
		problem: "member_not_enrolled",
		subject_id: "gone",
	});
	expect(members()).toEqual(["gone active"]);
});

/** Copies the Space, its place in the group and its audience `count` times. */
function copySpace({ db }: RouteFixture, count: number) {
	const ids = `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count})`;
	db.exec(`INSERT INTO coordinator_scopes (scope_id, label, kind, authority_type, coordinator_id,
	  group_id, membership_epoch, status, created_at, updated_at)
	 ${ids} SELECT 'copy-' || i, label, kind, authority_type, coordinator_id, group_id,
	  membership_epoch, status, created_at, updated_at FROM coordinator_scopes, n`);
	db.exec(`INSERT INTO coordinator_managed_scopes
	 ${ids} SELECT 'copy-' || i, coordinator_id, group_id, revision FROM coordinator_managed_scopes, n`);
	db.exec(`INSERT INTO coordinator_space_audience_entries
	 ${ids} SELECT 'copy-' || i, kind, subject_id, key_fingerprint, ownership_binding_id
	 FROM coordinator_space_audience_entries, n`);
}

stores("shows who is left out, and which Spaces an edit leaves alone", async (fixture) => {
	const { admin, member, send, db } = fixture;
	await nameTeam(fixture);
	copySpace(fixture, 1);
	db.exec("UPDATE coordinator_scopes SET status = 'archived' WHERE scope_id = 'copy-1'");
	db.exec("UPDATE coordinator_scope_memberships SET status = 'revoked'");
	db.prepare("UPDATE enrolled_devices SET enabled = 0 WHERE device_id = ?").run(admin.deviceId);
	const edit = { ...editOf(fixture), member_identity_ids: ["person-m"], device_choices: [] };
	const signed = { key: member };
	const preview = await send("POST", edit, { ...PREVIEW, ...signed });
	expect(preview.body).toMatchObject({
		scopes: [{ scope_id: SPACE, gains: [], stays_removed: [member.deviceId] }],
		archived_scope_ids: ["copy-1"],
	});

	db.prepare(
		`INSERT INTO coordinator_team_member_removals (group_id, team_id, identity_id, removed_at)
		 VALUES (?, ?, 'person-c', 'then')`,
	).run(GROUP, TEAM);
	const { body } = await send("GET", undefined, signed);
	expect(body).toMatchObject({
		removed_identity_ids: ["person-c"],
		scope_ids: ["copy-1", SPACE],
	});
	expect(body.devices).toContainEqual(
		expect.objectContaining({ device_id: admin.deviceId, enabled: false }),
	);
});

stores("says how many Spaces an edit that is too large would change", async (fixture) => {
	await nameTeam(fixture);
	copySpace(fixture, 500);
	const answer = await fixture.send("POST", editOf(fixture), PREVIEW);
	expect(answer).toMatchObject({ status: 413 });
	expect(answer.body).toEqual({ error: "audience_too_large", spaces: 501 });
});

stores("refuses a request of another form", async (fixture) => {
	const { send, members } = fixture;
	await nameTeam(fixture);
	const edit = editOf(fixture);
	const [choice] = edit.device_choices;
	const { decision: _omitted, ...undecided } = choice as object & { decision: string };
	const withChoice = (item: unknown) => ({ ...edit, device_choices: [item] });
	const previews = [
		[],
		{ revision: 0 },
		{ ...edit, revision: "0" },
		{ ...edit, extra: true },
		{ ...edit, device_mode: "all" },
		{ ...edit, member_identity_ids: "person-c" },
		{ ...edit, member_identity_ids: [1] },
		{ ...edit, device_choices: {} },
		withChoice(null),
		withChoice(undecided),
		withChoice({ ...choice, extra: true }),
		withChoice({ ...choice, device_id: 1 }),
		withChoice({ ...choice, ownership_binding_id: null }),
		withChoice({ ...choice, key_fingerprint: 1 }),
		withChoice({ ...choice, decision: "maybe" }),
		...[null, {}, ["a"], [{ scope_id: SPACE }], [{ scope_id: SPACE, device_id: 1 }]].map(
			(returning_devices) => ({ ...edit, returning_devices }),
		),
		{ ...edit, returning_devices: [{ scope_id: SPACE, device_id: "a", extra: true }] },
	];
	const commit = commitOf(edit, (await send("POST", edit, PREVIEW)).body.digest);
	const commits = [
		edit,
		{ ...commit, digest: 1 },
		{ ...commit, admin_devices_upgraded: "true" },
		{ ...commit, extra: true },
	];
	const invalid = { status: 400, body: { error: "roster_invalid" } };
	for (const body of previews) expect(await send("POST", body, PREVIEW)).toMatchObject(invalid);
	for (const body of commits) expect(await send("POST", body)).toMatchObject(invalid);
	expect(await send("GET", undefined, { path: `${pathOf()}?revision=1` })).toMatchObject(invalid);
	expect(members()).toEqual(["member active"]);
});

stores("needs the admin secret, a signature from the group, and a new nonce", async (fixture) => {
	const { admin, send, members, store } = fixture;
	await nameTeam(fixture);
	const edit = editOf(fixture);
	const commit = saveOf(edit, (await send("POST", edit, PREVIEW)).body.digest);
	const denied = async (error: string, request: RouteRequest, status = 401) =>
		expect(await send("POST", commit, { ...SAVE, ...request })).toMatchObject({
			status,
			body: { error },
		});

	await denied("invalid_admin_secret", { secret: "wrong" });
	await denied("missing_admin_header", { secret: "" });
	await denied("unknown_device", { key: deviceKey("stranger") });
	await denied("invalid_signature", { key: { ...deviceKey("x"), deviceId: admin.deviceId } });
	await denied("invalid_signature", { signedBody: JSON.stringify(edit) });
	await store.createGroup("group-b");
	const outsider = deviceKey("outsider");
	await store.enrollDevice("group-b", outsider);
	await denied("unknown_device", { key: outsider });
	const elsewhere = { key: outsider, path: `${pathOf("group-b")}/reviewed-projects` };
	await denied("group_not_adopted", elsewhere, 409);
	expect(members()).toEqual(["member active"]);

	const committed = await send("POST", commit, SAVE);
	expect(committed.status).toBe(200);
	expect(await committed.again()).toMatchObject({ status: 401, body: { error: "nonce_replay" } });
});

stores("answers that the roster is unavailable when the store fails", async (fixture) => {
	const { send, db } = fixture;
	await nameTeam(fixture);
	db.exec("DROP TABLE coordinator_scope_memberships");
	expect(await send("GET")).toMatchObject({
		status: 503,
		body: { error: "audience_unavailable" },
	});
});
