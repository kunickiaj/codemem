/* A save of a Space's access can name the Project records that the admin reviewed. It is written
 * only while exactly those records name the Space, checked in the batch that writes. */
import { expect } from "vitest";
import {
	commitOf,
	GROUP,
	type RouteFixture,
	routeTest,
	SPACE,
} from "./coordinator-access-route-test-fixture.js";

const PATH = `/v1/admin/groups/${encodeURIComponent(GROUP)}/scopes/${SPACE}/audience`;
const PREVIEW = { path: `${PATH}/preview` };
const SAVE = { path: `${PATH}/reviewed-projects` };
const OTHER = "space-2";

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

/** An adopted group with a second Space, and the preview of an edit that replaces the member. */
async function previewed(fixture: RouteFixture, seed: (fixture: RouteFixture) => void) {
	const { candidate, adopt, send, store } = fixture;
	await store.createScope({
		scopeId: OTHER,
		label: "Other",
		groupId: GROUP,
		coordinatorId: "coordinator",
	});
	await adopt();
	seed(fixture);
	const entry = {
		kind: "device",
		device_id: candidate.deviceId,
		key_fingerprint: candidate.fingerprint,
		ownership_binding_id: null,
	};
	const edit = { revision: 1, entries: [entry] };
	const preview = await send("POST", edit, PREVIEW);
	const commit = commitOf(edit, preview.body.digest);
	return { preview, commit, save: { ...commit, reviewed_projects: preview.body.projects } };
}

const BEFORE = ["member active"];
const AFTER = ["candidate active", "member revoked"];
const CHANGED = { status: 409, body: { error: "audience_projects_changed" } };

const nothing = () => {};
const two = (fixture: RouteFixture) => {
	file(fixture, "beta");
	file(fixture, "alpha");
};

stores("lists the records that name the Space, by name, outside the digest", async (fixture) => {
	const { preview, commit } = await previewed(fixture, (seeded) => {
		two(seeded);
		file(seeded, "elsewhere", OTHER);
	});
	expect(preview.body.projects).toEqual([
		{ project_name: "alpha", revision: 3 },
		{ project_name: "beta", revision: 3 },
	]);

	file(fixture, "gamma");
	const later = await fixture.send("POST", { revision: 1, entries: preview.body.entries }, PREVIEW);
	expect(later.body.digest).toBe(preview.body.digest);
	// The earlier path, which takes no list, saves nothing.
	expect(await fixture.send("POST", commit)).toMatchObject({
		status: 409,
		body: { error: "codemem_update_required" },
	});
	expect(fixture.members()).toEqual(BEFORE);
});

type Change = (fixture: RouteFixture) => unknown;

const SAVED: [string, (fixture: RouteFixture) => void, Change][] = [
	["no record names the Space", nothing, nothing],
	["the records are unchanged", two, nothing],
	["a record of another Space changed", two, (fixture) => file(fixture, "other", OTHER)],
	[
		"another group has a record of the same Space and Project",
		two,
		(fixture) => file(fixture, "alpha", SPACE, "group-b"),
	],
];

for (const [label, seed, change] of SAVED)
	stores(`saves when ${label}`, async (fixture) => {
		const { save } = await previewed(fixture, seed);
		change(fixture);

		expect((await fixture.send("POST", save, SAVE)).status).toBe(200);
		expect(fixture.members()).toEqual(AFTER);
	});

const REFUSED: [string, (fixture: RouteFixture) => void, Change][] = [
	["a record was added to none", nothing, (fixture) => file(fixture, "alpha")],
	["a record was added", two, (fixture) => file(fixture, "gamma")],
	["a record was removed", two, (fixture) => remove(fixture, "alpha")],
	["a record moved elsewhere", two, (fixture) => file(fixture, "alpha", OTHER)],
	[
		"a record moved in",
		(fixture) => {
			two(fixture);
			file(fixture, "gamma", OTHER);
		},
		(fixture) => file(fixture, "gamma"),
	],
	[
		"a record was replaced by another",
		two,
		(fixture) => {
			remove(fixture, "alpha");
			file(fixture, "gamma");
		},
	],
	[
		"a record's revision changed",
		two,
		(fixture) =>
			fixture.db.exec(
				"UPDATE coordinator_project_spaces SET revision = 4 WHERE project_name = 'alpha'",
			),
	],
];

for (const [label, seed, change] of REFUSED)
	stores(`refuses when ${label}`, async (fixture) => {
		const { save } = await previewed(fixture, seed);
		change(fixture);

		expect(await fixture.send("POST", save, SAVE)).toMatchObject(CHANGED);
		expect(fixture.members()).toEqual(BEFORE);
	});

stores("refuses a list of another form", async (fixture) => {
	const { save, commit } = await previewed(fixture, nothing);
	const one = { project_name: "alpha", revision: 1 };
	const invalid = { status: 400, body: { error: "audience_invalid" } };
	const lists = [
		{},
		[null],
		[{ project_name: "alpha" }],
		[{ ...one, extra: true }],
		[{ ...one, project_name: 1 }],
		[{ ...one, project_name: "" }],
		[{ ...one, project_name: "a".repeat(257) }],
		[{ ...one, project_name: "a\0b" }],
		[{ ...one, revision: "1" }],
		[{ ...one, revision: 0 }],
		[{ ...one, revision: 1.5 }],
		[one, { ...one, revision: 2 }],
	];
	for (const reviewed_projects of lists)
		expect(await fixture.send("POST", { ...save, reviewed_projects }, SAVE)).toMatchObject(invalid);
	expect(await fixture.send("POST", commit, SAVE)).toMatchObject(invalid);
	expect(await fixture.send("POST", save)).toMatchObject(invalid);
	const many = Array.from({ length: 1_001 }, (_, index) => ({ ...one, project_name: `p${index}` }));
	expect(await fixture.send("POST", { ...save, reviewed_projects: many }, SAVE)).toMatchObject({
		status: 413,
		body: { error: "audience_too_large" },
	});
	expect(fixture.members()).toEqual(BEFORE);
});
