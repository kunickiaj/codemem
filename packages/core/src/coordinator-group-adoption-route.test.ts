import { expect } from "vitest";
import type { RefusalExport } from "./adoption-refusal-export.js";
import {
	GROUP,
	type RouteFixture,
	type RouteRequest,
	routeTest,
	SPACE,
} from "./coordinator-access-route-test-fixture.js";
import { type DeviceKey, deviceKey } from "./coordinator-device-headless-link-test-fixtures.js";
import { closeGroup } from "./coordinator-group-access-gate-test-harness.js";
import { ADOPTION_REQUEST_LIMITS } from "./coordinator-group-adoption-route.js";

const pathOf = (group = GROUP) => `/v1/admin/groups/${encodeURIComponent(group)}/adoption/preview`;
const stores = routeTest(pathOf());

const exported = (changes: Partial<RefusalExport> = {}): RefusalExport => ({
	version: 1,
	coordinatorId: "coordinator",
	groupId: GROUP,
	deviceId: "admin",
	exportedAt: "2026-10-01T00:00:00.000Z",
	spaces: [{ scopeId: SPACE, refusals: [] }],
	teams: [],
	...changes,
});

/** Every table except the record of used nonces, and the schema. */
function stored({ db }: RouteFixture) {
	const tables = db
		.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
		.pluck()
		.all() as string[];
	return [
		db.prepare("SELECT * FROM sqlite_schema ORDER BY type, name").all(),
		tables
			.filter((name) => name !== "request_nonces")
			.map((name) => [name, db.prepare(`SELECT * FROM "${name}" ORDER BY 1, 2`).all()]),
	];
}

const freeze = ({ db }: RouteFixture, state: "frozen" | "adopted") =>
	closeGroup(async (sql, ...values) => db.prepare(sql).run(...values), GROUP, state);

const entry = (key: DeviceKey) => ({
	kind: "device",
	device_id: key.deviceId,
	key_fingerprint: key.fingerprint,
	ownership_binding_id: null,
});

stores("answers with the whole plan, and stores nothing", async (fixture) => {
	const { candidate, member, send, store } = fixture;
	const grant = { scopeId: SPACE, deviceId: candidate.deviceId, effectId: "grant-2" };
	await store.grantScopeMembership(grant);
	const refusals = [{ deviceId: "candidate", reason: "excluded" as const, teamId: "team-a" }];
	const team = {
		teamId: "team-a",
		state: "held" as const,
		group: "this_group" as const,
		deviceMode: "reviewed_allowlist",
		memberIdentityIds: ["person"],
		removedIdentityIds: [],
		choices: [{ deviceId: "candidate", decision: "excluded" as const }],
		permanentRefusals: [
			{
				deviceId: "old",
				keyFingerprint: "a".repeat(64),
				reason: "left_out_by_recovery" as const,
			},
		],
	};
	const before = stored(fixture);

	const answer = await send("POST", {
		exports: [exported({ spaces: [{ scopeId: SPACE, refusals }], teams: [team] })],
	});

	expect(answer.status).toBe(200);
	expect(answer.body).toEqual({
		group_id: GROUP,
		coordinator_id: "coordinator",
		group_state: "open",
		stops: [
			{ kind: "team_not_bound", team_id: "team-a" },
			{ kind: "team_held", team_id: "team-a" },
		],
		spaces: [
			{
				scope_id: SPACE,
				entries: [entry(member)],
				endings: [{ device_id: "candidate", reason: "excluded", team_ids: ["team-a"] }],
				denied_for_good: [],
				waiting_for_review: [],
			},
		],
		teams: [
			{
				team_id: "team-a",
				contents: null,
				without_roster: "not_bound",
				people_left_off: [],
				reviews_left_off: [],
				denied_for_good: [{ device_id: "old", key_fingerprint: "a".repeat(64) }],
			},
		],
		archived_spaces: 0,
		digest: expect.stringMatching(/^[a-f0-9]{64}$/u),
		request_nonce: answer.nonce,
	});
	expect(stored(fixture)).toEqual(before);
});

stores("previews a group that was left frozen, and refuses an adopted one", async (fixture) => {
	const { send, db } = fixture;
	const body = { exports: [exported()] };
	const open = (await send("POST", body)).body;
	await freeze(fixture, "frozen");
	const frozen = (await send("POST", body)).body;
	expect(frozen).toMatchObject({ group_state: "frozen", digest: open.digest, stops: [] });

	db.prepare("DELETE FROM coordinator_group_access").run();
	await freeze(fixture, "adopted");
	const adopted = await send("POST", body);
	expect(adopted).toMatchObject({ status: 409, body: { error: "group_already_adopted" } });
});

stores("refuses exports of another form, group or number", async (fixture) => {
	const { send } = fixture;
	const invalid = { status: 400, body: { error: "adoption_invalid" } };
	const devices = (count: number) =>
		Array.from({ length: count }, (_, index) => exported({ deviceId: `admin-${index}` }));
	const { exports: limit, bytes } = ADOPTION_REQUEST_LIMITS;
	for (const body of [
		{},
		{ exports: {} },
		{ exports: [null] },
		{ exports: [], extra: true },
		{ exports: [{ ...exported(), version: 2 }] },
		{ exports: [exported({ groupId: "group-b" })] },
		{ exports: [exported(), exported()] },
		{ exports: devices(limit + 1) },
	])
		expect(await send("POST", body)).toMatchObject(invalid);
	const signed = await send("POST", { exports: [] }, { path: `${pathOf()}?all=1` });
	expect(signed).toMatchObject(invalid);
	expect((await send("POST", { exports: devices(limit) })).status).toBe(200);
	expect(await send("POST", { exports: [], padding: "x".repeat(bytes) })).toMatchObject({
		status: 413,
		body: { error: "body_too_large" },
	});
	const spaces = Array.from({ length: 10_000 }, (_, index) => ({
		scopeId: `space-${index}-${"x".repeat(50)}`,
		refusals: [],
	}));
	const large = { exports: [exported({ spaces })] };
	expect(JSON.stringify(large).length).toBeGreaterThan(600_000);
	expect((await send("POST", large)).status).toBe(200);
	// Without an export, the plan says so.
	const none = await send("POST", { exports: [] });
	expect(none).toMatchObject({ status: 200, body: { stops: [{ kind: "no_export" }] } });
});

stores("needs the admin secret, a signature from the group, and a new nonce", async (fixture) => {
	const { admin, send, store } = fixture;
	const body = { exports: [exported()] };
	const before = stored(fixture);
	const denied = async (error: string, request: RouteRequest) => {
		const answer = await send("POST", body, request);
		expect(answer).toMatchObject({ status: 401, body: { error } });
		expect(Object.keys(answer.body)).toEqual(["error"]);
	};
	await denied("invalid_admin_secret", { secret: "wrong" });
	await denied("missing_admin_header", { secret: "" });
	await denied("unknown_device", { key: deviceKey("stranger") });
	await denied("invalid_signature", { key: { ...deviceKey("x"), deviceId: admin.deviceId } });
	await denied("invalid_signature", { signedBody: JSON.stringify({ exports: [] }) });
	expect(stored(fixture)).toEqual(before);

	await store.createGroup("group-b");
	const outsider = deviceKey("outsider");
	await store.enrollDevice("group-b", outsider);
	await denied("unknown_device", { key: outsider });

	const answered = await send("POST", body);
	expect(answered.status).toBe(200);
	expect(await answered.again()).toMatchObject({ status: 401, body: { error: "nonce_replay" } });
});

stores("names a Space it can't use, and says when it can't read the group", async (fixture) => {
	const { send, db } = fixture;
	const body = { exports: [exported()] };
	db.prepare("UPDATE coordinator_scopes SET authority_type = 'local'").run();
	const unusable = { status: 409, body: { error: "space_unusable", scope_id: SPACE } };
	expect(await send("POST", body)).toMatchObject(unusable);
	const unavailable = { status: 503, body: { error: "adoption_unavailable" } };
	db.exec("DROP TRIGGER coordinator_access_commit_no_delete");
	expect(await send("POST", body)).toMatchObject(unavailable);
	db.exec("DROP TABLE coordinator_scope_memberships");
	expect(await send("POST", body)).toMatchObject(unavailable);
});
