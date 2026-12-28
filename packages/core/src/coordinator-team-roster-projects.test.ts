/* A save of a Team's roster can name the Project records that the admin reviewed in each Space
 * that names the Team. It is written only while exactly those records name each Space, checked in
 * the batch that writes. */
import { expect } from "vitest";
import {
	commitOf,
	GROUP,
	type RouteFixture,
	routeTest,
	SPACE,
} from "./coordinator-access-route-test-fixture.js";

const TEAM = "team-1";
const PATH = `/v1/admin/groups/${encodeURIComponent(GROUP)}/teams/${TEAM}/roster`;
const PREVIEW = { path: `${PATH}/preview` };
const SAVE = { path: `${PATH}/reviewed-projects` };
/** Another Space that names the Team, and one that doesn't. */
const SECOND = "space-2";
const UNNAMED = "space-3";

const stores = routeTest(PATH);

/** Writes a record the way another admin's change would leave it. */
function file({ db }: RouteFixture, name: string, scopeId = SPACE, group = GROUP) {
	db.prepare(
		`INSERT INTO coordinator_project_spaces VALUES (?, ?, ?, '[]', 3, 'then')
		 ON CONFLICT (group_id, project_name) DO UPDATE SET scope_id = excluded.scope_id`,
	).run(group, name, scopeId);
}

const remove = ({ db }: RouteFixture, name: string) =>
	db.prepare("DELETE FROM coordinator_project_spaces WHERE project_name = ?").run(name);

async function nameTeam({ adopt, db, member, store }: RouteFixture) {
	for (const scopeId of [SECOND, UNNAMED])
		await store.createScope({
			scopeId,
			label: scopeId,
			groupId: GROUP,
			coordinatorId: "coordinator",
		});
	await adopt();
	db.prepare("UPDATE enrolled_devices SET identity_id = 'person' WHERE device_id = ?").run(
		member.deviceId,
	);
	db.prepare(
		`INSERT INTO coordinator_device_ownership_bindings
		 (device_id, key_id, identity_id, coordinator_id, binding_id, provenance, source_ref, bound_at)
		 SELECT device_id, key_id, 'person', 'coordinator', 'binding', 'owner_enrollment',
		  'source', 'then' FROM enrolled_devices WHERE device_id = ?`,
	).run(member.deviceId);
	db.prepare(
		`INSERT INTO coordinator_team_group_bindings (team_id, group_id, bound_at, source)
		 VALUES (?, ?, 'then', 'admin')`,
	).run(TEAM, GROUP);
	db.prepare("INSERT INTO coordinator_managed_scopes VALUES (?, 'coordinator', ?, 1)").run(
		SECOND,
		GROUP,
	);
	for (const scopeId of [SPACE, SECOND])
		db.prepare(
			"INSERT INTO coordinator_space_audience_entries VALUES (?, 'team', ?, NULL, NULL)",
		).run(scopeId, TEAM);
}

/** An adopted group with a Team that two Spaces name, and the preview of its first roster. */
async function previewed(fixture: RouteFixture, seed: (fixture: RouteFixture) => void) {
	await nameTeam(fixture);
	seed(fixture);
	const edit = {
		revision: 0,
		device_mode: "person_all_devices",
		member_identity_ids: ["person"],
		device_choices: [],
	};
	const preview = await fixture.send("POST", edit, PREVIEW);
	const commit = commitOf(edit, preview.body.digest);
	const save = { ...commit, reviewed_projects: preview.body.projects };
	return { edit, preview, commit, save };
}

const teams = ({ db }: RouteFixture) =>
	db.prepare("SELECT revision FROM coordinator_teams").pluck().all();
const changed = (scope_id = SPACE) => ({
	status: 409,
	body: { error: "audience_projects_changed", scope_id },
});

const nothing = () => {};
const filed = (fixture: RouteFixture) => {
	file(fixture, "beta");
	file(fixture, "alpha");
	file(fixture, "delta", SECOND);
};

stores("lists the records of each Space that names the Team, by name", async (fixture) => {
	const { preview, edit } = await previewed(fixture, (seeded) => {
		filed(seeded);
		file(seeded, "elsewhere", UNNAMED);
		file(seeded, "other-group", SPACE, "group-b");
	});
	expect(preview.body.projects).toEqual([
		{
			scope_id: SPACE,
			projects: [
				{ project_name: "alpha", revision: 3 },
				{ project_name: "beta", revision: 3 },
			],
		},
		{ scope_id: SECOND, projects: [{ project_name: "delta", revision: 3 }] },
	]);

	file(fixture, "gamma");
	const later = await fixture.send("POST", edit, PREVIEW);
	expect(later.body.digest).toBe(preview.body.digest);
});

stores("saves nothing on the earlier path, which takes no list", async (fixture) => {
	const { commit } = await previewed(fixture, filed);

	expect(await fixture.send("POST", commit)).toMatchObject({
		status: 409,
		body: { error: "codemem_update_required" },
	});
	expect(teams(fixture)).toEqual([]);
});

type Change = (fixture: RouteFixture) => unknown;

const SAVED: [string, (fixture: RouteFixture) => void, Change][] = [
	["no record names a Space", nothing, nothing],
	["the records are unchanged", filed, nothing],
	["a record of an unnamed Space changed", filed, (fixture) => file(fixture, "other", UNNAMED)],
	["another group has a record", filed, (fixture) => file(fixture, "alpha", SPACE, "group-b")],
];

for (const [label, seed, change] of SAVED)
	stores(`saves when ${label}`, async (fixture) => {
		const { save } = await previewed(fixture, seed);
		change(fixture);

		expect((await fixture.send("POST", save, SAVE)).status).toBe(200);
		expect(teams(fixture)).toEqual([1]);
	});

const REFUSED: [string, (fixture: RouteFixture) => void, Change, string?][] = [
	["a record was added to none", nothing, (fixture) => file(fixture, "alpha")],
	["a record was added", filed, (fixture) => file(fixture, "gamma", SECOND), SECOND],
	["a record was removed", filed, (fixture) => remove(fixture, "alpha")],
	["a record moved to an unnamed Space", filed, (fixture) => file(fixture, "alpha", UNNAMED)],
	["a record moved between the Team's Spaces", filed, (f) => file(f, "alpha", SECOND)],
	[
		"a record moved in",
		(fixture) => {
			filed(fixture);
			file(fixture, "gamma", UNNAMED);
		},
		(fixture) => file(fixture, "gamma"),
	],
	[
		"a record was replaced by another",
		filed,
		(fixture) => {
			remove(fixture, "alpha");
			file(fixture, "gamma");
		},
	],
	[
		"a record was written again",
		filed,
		(fixture) =>
			fixture.db.exec(
				"UPDATE coordinator_project_spaces SET revision = 4 WHERE project_name = 'alpha'",
			),
	],
];

for (const [label, seed, change, scopeId] of REFUSED)
	stores(`refuses when ${label}`, async (fixture) => {
		const { save } = await previewed(fixture, seed);
		change(fixture);

		expect(await fixture.send("POST", save, SAVE)).toMatchObject(changed(scopeId));
		expect(teams(fixture)).toEqual([]);
		expect(fixture.members()).toEqual(["member active"]);
	});

stores("refuses a list of another form", async (fixture) => {
	const { save, commit } = await previewed(fixture, nothing);
	const [first, second] = save.reviewed_projects;
	const one = { project_name: "alpha", revision: 1 };
	const withProjects = (projects: unknown) => [{ ...first, projects }, second];
	const invalid = { status: 400, body: { error: "roster_invalid" } };
	const lists = [
		{},
		[null],
		[first],
		[first, second, { scope_id: UNNAMED, projects: [] }],
		[first, first],
		[first, second, second],
		[first, { scope_id: UNNAMED, projects: [] }],
		[{ ...first, scope_id: 1 }, second],
		[{ ...first, extra: true }, second],
		[{ scope_id: SPACE }, second],
		withProjects({}),
		withProjects([{ project_name: "alpha" }]),
		withProjects([{ ...one, extra: true }]),
		withProjects([{ ...one, project_name: "" }]),
		withProjects([{ ...one, revision: 0 }]),
		withProjects([one, { ...one, revision: 2 }]),
	];
	for (const reviewed_projects of lists)
		expect(await fixture.send("POST", { ...save, reviewed_projects }, SAVE)).toMatchObject(invalid);
	expect(await fixture.send("POST", commit, SAVE)).toMatchObject(invalid);
	expect(await fixture.send("POST", save)).toMatchObject(invalid);
	const many = Array.from({ length: 1_001 }, (_, index) => ({ ...one, project_name: `p${index}` }));
	const reviewed_projects = withProjects(many);
	expect(await fixture.send("POST", { ...save, reviewed_projects }, SAVE)).toMatchObject({
		status: 413,
		body: { error: "audience_too_large" },
	});
	expect(teams(fixture)).toEqual([]);
});
