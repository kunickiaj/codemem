import { expect } from "vitest";
import {
	ACCESS_LOST,
	ACCOUNT_CHANGED,
	changeAccount,
	commitOf,
	GROUP,
	type RouteRequest,
	routeTest,
	SPACE,
} from "./coordinator-access-route-test-fixture.js";
import { type DeviceKey, deviceKey } from "./coordinator-device-headless-link-test-fixtures.js";

const pathOf = (group = GROUP, space = SPACE) =>
	`/v1/admin/groups/${encodeURIComponent(group)}/scopes/${space}/audience`;

const entry = (key: DeviceKey) => ({
	kind: "device",
	device_id: key.deviceId,
	key_fingerprint: key.fingerprint,
	ownership_binding_id: null,
});

const PREVIEW = { path: `${pathOf()}/preview` };
const SAVE = { path: `${pathOf()}/reviewed-projects` };
/** A save of the edit, with no Project record naming the Space. */
const saveOf = (edit: object, digest: string) => ({
	...commitOf(edit, digest),
	reviewed_projects: [],
});
const stores = routeTest(pathOf());

stores("reads, previews and commits an edit", async (fixture) => {
	const { candidate, member, admin, adopt, send, members } = fixture;
	await adopt();

	const read = await send("GET");
	expect(read).toMatchObject({
		status: 200,
		body: {
			group_id: GROUP,
			scope_id: SPACE,
			coordinator_id: "coordinator",
			revision: 1,
			entries: [],
			members: [{ device_id: member.deviceId, status: "active", current: true }],
			needs_review: [],
			needs_review_problem: null,
			request_nonce: read.nonce,
		},
	});
	expect(read.body.devices).toContainEqual({
		device_id: admin.deviceId,
		enabled: true,
		key_fingerprint: admin.fingerprint,
		ownership_binding_id: null,
	});

	const edit = { revision: read.body.revision, entries: [entry(candidate)] };
	const lists = {
		entries: [entry(candidate)],
		gains: [candidate.deviceId],
		loses: [member.deviceId],
		lost_access: [],
		unchanged: [],
		stays_removed: [],
		without_access: [],
		denied_for_good: [],
		becomes_permanent: [],
		account_changed: [],
	};
	const preview = await send("POST", edit, PREVIEW);
	expect(preview).toMatchObject({
		status: 200,
		body: {
			revision: 1,
			...lists,
			warnings: [ACCESS_LOST],
			needs_upgrade_confirmation: true,
			batch_ms: 0,
			request_nonce: preview.nonce,
		},
	});
	expect(members()).toEqual(["member active"]);

	const commit = await send("POST", saveOf(edit, preview.body.digest), SAVE);
	expect(commit).toMatchObject({
		status: 200,
		body: { revision: 2, ...lists, digest: preview.body.digest, request_nonce: commit.nonce },
	});
	expect(commit.body.commit_id).toMatch(/^[0-9a-f-]{36}$/u);
	expect(members()).toEqual(["candidate active", "member revoked"]);

	expect(await send("POST", saveOf(edit, preview.body.digest), SAVE)).toMatchObject({
		status: 409,
		body: { error: "audience_revision_conflict" },
	});
});

stores("adds a device back that the request names", async (fixture) => {
	const { candidate, member, adopt, send, members } = fixture;
	await adopt();
	const save = async (edit: object) => {
		const { body } = await send("POST", edit, PREVIEW);
		return send("POST", saveOf(edit, body.digest), SAVE);
	};
	const first = await save({ revision: 1, entries: [entry(candidate)], returning_devices: [] });
	expect(first).toMatchObject({ status: 200, body: { loses: [member.deviceId], returning: [] } });

	const edit = { revision: 2, entries: [entry(candidate), entry(member)] };
	// A client that doesn't send the field gets the answer that it knows.
	const known = (await send("POST", edit, PREVIEW)).body;
	expect(known).toMatchObject({ gains: [], stays_removed: [member.deviceId], warnings: [] });
	for (const name of ["returning", "can_return"]) expect(known).not.toHaveProperty(name);
	const facts = {
		device_id: member.deviceId,
		identity_id: null,
		owner_identity_id: null,
		key_fingerprint: member.fingerprint,
		ownership_binding_id: null,
		ended_at: expect.any(String),
		recorded_as: "space_audience",
		reasons: [],
		earlier_key_fingerprint: null,
		removal: null,
		team_removals: [],
	};
	const unnamed = await send("POST", { ...edit, returning_devices: [] }, PREVIEW);
	expect(unnamed.body).toMatchObject({ gains: [], returning: [], can_return: [facts] });
	const named = { ...edit, returning_devices: [member.deviceId] };
	const preview = await send("POST", named, PREVIEW);
	const lists = { gains: [member.deviceId], stays_removed: [], can_return: [] };
	expect(preview.body).toMatchObject({ ...lists, returning: [facts] });
	expect(members()).toEqual(["candidate active", "member revoked"]);

	const wrong = { ...edit, returning_devices: [candidate.deviceId] };
	expect(await send("POST", wrong, PREVIEW)).toMatchObject({
		status: 409,
		body: { error: "device_not_returnable", subject_id: candidate.deviceId },
	});
	expect(await send("POST", saveOf(edit, preview.body.digest), SAVE)).toMatchObject({
		status: 409,
		body: { error: "audience_plan_changed" },
	});
	const commit = await send("POST", saveOf(named, preview.body.digest), SAVE);
	expect(commit).toMatchObject({ status: 200, body: { ...lists, returning: [facts] } });
	expect(members()).toEqual(["candidate active", "member active"]);
});

stores("previews the Teams that the save checks", async (fixture) => {
	const { admin, adopt, send, db } = fixture;
	await adopt();
	const preview = (...teams: string[]) =>
		send(
			"POST",
			{ revision: 1, entries: teams.map((team_id) => ({ kind: "team", team_id })) },
			PREVIEW,
		);
	expect((await preview()).body.teams).toEqual([]);

	const choice = [admin.deviceId, "record", "f".repeat(64), "excluded"];
	db.exec(`INSERT INTO coordinator_team_group_bindings VALUES ('added', '${GROUP}', 'then', 'admin'),
	  ('stored', '${GROUP}', 'then', 'admin');
	 INSERT INTO coordinator_teams (team_id, revision, device_mode, adopted_by_device_id, adopted_at)
	  VALUES ('added', 1, 'reviewed_allowlist', '${admin.deviceId}', '2026-01-01T00:00:00.000Z');
	 INSERT INTO coordinator_team_members VALUES ('added', 'person-a'), ('added', 'person-b');
	 INSERT INTO coordinator_team_member_removals (group_id, team_id, identity_id, removed_at)
	  VALUES ('${GROUP}', 'added', 'person-b', 'then'), ('${GROUP}', 'added', 'stranger', 'then');
	 INSERT INTO coordinator_space_audience_entries VALUES ('${SPACE}', 'team', 'stored', NULL, NULL)`);
	db.prepare("INSERT INTO coordinator_team_device_choices VALUES ('added', ?, ?, ?, ?)").run(
		...choice,
	);
	expect(await preview("added")).toMatchObject({
		status: 200,
		body: {
			teams: [
				{
					team_id: "added",
					roster: {
						device_mode: "reviewed_allowlist",
						member_identity_ids: ["person-a", "person-b"],
						removed_identity_ids: ["person-b"],
						device_choices: [
							{
								device_id: admin.deviceId,
								ownership_binding_id: "record",
								key_fingerprint: "f".repeat(64),
								decision: "excluded",
							},
						],
					},
				},
				{ team_id: "stored", roster: null },
			],
		},
	});
});

stores("lists the devices that a Team still has to review, to an admin only", async (fixture) => {
	const { member, admin, adopt, send, db } = fixture;
	await adopt();
	db.exec(`INSERT INTO coordinator_team_group_bindings VALUES ('team', '${GROUP}', 'then', 'admin');
	 INSERT INTO coordinator_teams (team_id, revision, device_mode, adopted_by_device_id, adopted_at)
	  VALUES ('team', 1, 'reviewed_allowlist', '${admin.deviceId}', '2026-01-01T00:00:00.000Z');
	 INSERT INTO coordinator_team_members VALUES ('team', 'person-m');
	 INSERT INTO coordinator_device_ownership_bindings (device_id, key_id, identity_id,
	  coordinator_id, binding_id, provenance, source_ref, bound_at)
	  SELECT device_id, key_id, 'person-m', 'coordinator', 'record-m', 'owner_enrollment', 's', 'then'
	  FROM enrolled_devices WHERE device_id = '${member.deviceId}';
	 UPDATE enrolled_devices SET identity_id = 'person-m' WHERE device_id = '${member.deviceId}';
	 INSERT INTO coordinator_space_audience_entries VALUES ('${SPACE}', 'team', 'team', NULL, NULL)`);
	db.prepare("INSERT INTO coordinator_space_audience_entries VALUES (?, 'device', ?, ?, NULL)").run(
		SPACE,
		member.deviceId,
		member.fingerprint,
	);
	expect(await send("GET")).toMatchObject({
		status: 200,
		body: {
			needs_review: [{ device_id: member.deviceId, team_id: "team" }],
			needs_review_problem: null,
		},
	});
	for (const secret of ["", "wrong"]) {
		const refusal = await send("GET", undefined, { secret, key: member });
		expect(refusal.status).toBe(401);
		expect(Object.keys(refusal.body)).toEqual(["error"]);
	}
	db.exec(`INSERT INTO coordinator_space_audience_entries
	 VALUES ('${SPACE}', 'identity', 'unknown', NULL, NULL)`);
	expect(await send("GET")).toMatchObject({
		status: 200,
		body: {
			needs_review: null,
			needs_review_problem: { problem: "identity_unknown", subject_id: "unknown" },
		},
	});
});

stores("names an added device whose person's account has changed", async (fixture) => {
	const { candidate, member, adopt, send, db } = fixture;
	await adopt();
	db.prepare("UPDATE enrolled_devices SET identity_id = 'person-c' WHERE device_id = ?").run(
		candidate.deviceId,
	);
	await changeAccount(fixture, "person-c");
	const edit = { revision: 1, entries: [entry(candidate), entry(member)] };
	const account_changed = [{ device_id: candidate.deviceId, identity_id: "person-c" }];
	const preview = await send("POST", edit, PREVIEW);
	expect(preview.body).toMatchObject({ account_changed, warnings: [ACCOUNT_CHANGED] });
	const commit = await send("POST", saveOf(edit, preview.body.digest), SAVE);
	expect(commit).toMatchObject({ status: 200, body: { account_changed } });
});

stores("answers each refusal with its status, and changes no membership", async (fixture) => {
	const { candidate, adopt, send, members } = fixture;
	const edit = { revision: 1, entries: [entry(candidate)] };
	for (const answer of [
		await send("GET"),
		await send("POST", edit, PREVIEW),
		await send("POST", saveOf(edit, "a".repeat(64)), SAVE),
	])
		expect(answer).toMatchObject({ status: 409, body: { error: "group_not_adopted" } });
	await adopt();
	const { digest } = (await send("POST", edit, PREVIEW)).body;
	const commit = saveOf(edit, digest);

	const cases: [number, string, object, object?][] = [
		[404, "space_not_found", edit, { path: `${pathOf(GROUP, "missing")}/preview` }],
		[409, "audience_plan_changed", { ...commit, digest: "a".repeat(64) }, SAVE],
		[409, "upgrade_confirmation_required", { ...commit, admin_devices_upgraded: false }, SAVE],
		[413, "audience_too_large", { ...edit, entries: Array(1_001).fill(entry(candidate)) }, PREVIEW],
	];
	for (const [status, error, body, request] of cases) {
		const answer = await send("POST", body, request);
		expect(answer).toMatchObject({ status, body: { error } });
		expect(Object.keys(answer.body)).toEqual(["error"]);
	}
	expect(
		await send("POST", { revision: 1, entries: [{ kind: "identity", identity_id: "x" }] }, PREVIEW),
	).toMatchObject({
		status: 409,
		body: {
			error: "audience_evidence_incomplete",
			problem: "identity_unknown",
			subject_id: "x",
		},
	});
	expect(members()).toEqual(["member active"]);
});

stores("refuses a save that names no reviewed Projects", async (fixture) => {
	const { candidate, adopt, send, members, db } = fixture;
	await adopt();
	const edit = { revision: 1, entries: [entry(candidate)] };
	const { digest } = (await send("POST", edit, PREVIEW)).body;

	const answer = await send("POST", commitOf(edit, digest));

	expect(answer).toMatchObject({ status: 409, body: { error: "codemem_update_required" } });
	expect(members()).toEqual(["member active"]);
	expect(db.prepare("SELECT * FROM coordinator_access_commits").all()).toEqual([]);
});

stores("refuses a request of another form", async (fixture) => {
	const { candidate, adopt, send, members } = fixture;
	await adopt();
	const edit = { revision: 1, entries: [entry(candidate)] };
	const { digest } = (await send("POST", edit, PREVIEW)).body;
	const commit = commitOf(edit, digest);
	const { ownership_binding_id: _omitted, ...withoutRecord } = entry(candidate);
	const previews = [
		{ entries: [] },
		{ ...edit, revision: "1" },
		{ ...edit, entries: {} },
		{ ...edit, extra: true },
		{ ...edit, entries: [null] },
		{ ...edit, entries: [withoutRecord] },
		{ ...edit, entries: [{ ...entry(candidate), extra: true }] },
		{ ...edit, entries: [{ ...entry(candidate), device_id: 1 }] },
		{ ...edit, entries: [{ kind: "identity", identity_id: 1 }] },
		{ ...edit, entries: [{ kind: "team", identity_id: "a" }] },
		{ ...edit, entries: [{ kind: "group", group_id: "a" }] },
		{ ...edit, returning_devices: null },
		{ ...edit, returning_devices: "a" },
		{ ...edit, returning_devices: [1] },
	];
	const commits = [
		edit,
		{ ...commit, digest: 1 },
		{ ...commit, admin_devices_upgraded: "true" },
		{ ...commit, extra: true },
		{ ...commit, returning_devices: {} },
	];
	const invalid = { status: 400, body: { error: "audience_invalid" } };
	for (const body of previews) expect(await send("POST", body, PREVIEW)).toMatchObject(invalid);
	for (const body of commits) {
		expect(await send("POST", body)).toMatchObject(invalid);
		const listed = { ...body, reviewed_projects: [] };
		expect(await send("POST", listed, SAVE)).toMatchObject(invalid);
	}
	expect(await send("GET", undefined, { path: `${pathOf()}?revision=1` })).toMatchObject(invalid);
	const large = { ...edit, padding: "x".repeat(600_000) };
	expect(await send("POST", large, PREVIEW)).toMatchObject({
		status: 413,
		body: { error: "body_too_large" },
	});
	expect(members()).toEqual(["member active"]);
});

stores("needs the admin secret, a signature from the group, and a new nonce", async (fixture) => {
	const { candidate, admin, adopt, send, members, store } = fixture;
	await adopt();
	const edit = { revision: 1, entries: [entry(candidate)] };
	const { digest } = (await send("POST", edit, PREVIEW)).body;
	const commit = saveOf(edit, digest);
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
	await denied(
		"group_not_adopted",
		{ key: outsider, path: `${pathOf("group-b")}/reviewed-projects` },
		409,
	);
	expect(members()).toEqual(["member active"]);

	const committed = await send("POST", commit, SAVE);
	expect(committed.status).toBe(200);
	expect(await committed.again()).toMatchObject({ status: 401, body: { error: "nonce_replay" } });
});

stores("answers that the audience is unavailable when the store fails", async (fixture) => {
	const { adopt, send, db } = fixture;
	await adopt();
	db.exec("DROP TRIGGER coordinator_access_commit_no_delete");
	const unavailable = { status: 503, body: { error: "audience_unavailable" } };
	expect(await send("GET")).toMatchObject(unavailable);
	db.exec("DROP TABLE coordinator_scope_memberships");
	expect(await send("GET")).toMatchObject(unavailable);
});
