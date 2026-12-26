import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/vitest";
import { describe, expect, it } from "vitest";
import {
	type AudienceContext,
	deny,
	identity,
	revoke,
	snapshot,
	team,
	turnOff,
} from "./coordinator-audience-derivation-test-harness.js";
import { commitSpaceAudience } from "./coordinator-space-audience-commit.js";
import { reviewed } from "./coordinator-space-audience-commit-test-harness.js";
import { audienceBackend, denySpace } from "./coordinator-space-audience-plan-test-harness.js";
import {
	EVIDENCE_TABLES,
	withAudienceDatabase,
} from "./coordinator-space-audience-sqlite-test-fixture.js";
import { removalOperations } from "./coordinator-team-member-removal-access-test-harness.js";
import {
	type RosterEditor,
	registerTeamRosterCommitTests,
	rosterEditorRun,
} from "./coordinator-team-roster-commit-test-harness.js";
import { readTeamRoster } from "./coordinator-team-roster-plan.js";
import { choice, managedSpace, roster } from "./coordinator-team-roster-plan-test-harness.js";

const run = rosterEditorRun((use) => withAudienceDatabase((fixture) => use(fixture)), 130_000);

describe("SQLite Team roster commit", () => {
	registerTeamRosterCommitTests((use) => withAudienceDatabase((fixture) => use(fixture)));
});

it.each([
	[
		"one more person",
		"members",
		"INSERT OR IGNORE INTO coordinator_team_members VALUES (NEW.team_id, 'x')",
	],
	[
		"another person",
		"members",
		`UPDATE coordinator_team_members SET identity_id = 'x' || identity_id
		 WHERE identity_id = NEW.identity_id`,
	],
	[
		"one more choice",
		"device_choices",
		`INSERT INTO coordinator_team_device_choices
		 VALUES (NEW.team_id, 'x', 'x', NEW.key_fingerprint, 'included')`,
	],
	[
		"another decision",
		"device_choices",
		"UPDATE coordinator_team_device_choices SET decision = 'excluded' WHERE team_id = NEW.team_id",
	],
])("writes nothing when a trigger leaves %s", (_name, table, statement) =>
	run(async ({ db, a, b, edit }) => {
		await db.query(
			`CREATE TRIGGER changes AFTER INSERT ON coordinator_team_${table} BEGIN ${statement}; END`,
		);
		const before = await snapshot(db);
		await expect(edit(roster([a, b], { deviceChoices: [choice(b)] }))).rejects.toThrow(
			"team_roster_commit_incomplete",
		);
		expect(await snapshot(db)).toEqual(before);
	}),
);

it.each(["device_mode = 'reviewed_allowlist'", "revision = 9"])(
	"writes nothing when a trigger sets %s on the Team",
	(assignment) =>
		run(async ({ db, a, b, edit }) => {
			await db.query(
				`CREATE TRIGGER changes AFTER INSERT ON coordinator_team_members BEGIN
				 UPDATE coordinator_teams SET ${assignment} WHERE team_id = NEW.team_id; END`,
			);
			const before = await snapshot(db);
			await expect(edit(roster([a, b]))).rejects.toThrow("team_roster_commit_incomplete");
			expect(await snapshot(db)).toEqual(before);
		}),
);

it("writes the stored tables when temporary ones have the same names", () =>
	withAudienceDatabase((fixture, sqlite) =>
		rosterEditorRun(
			(use) => use(fixture),
			140_000,
		)(async ({ db, scope, a, b, teamId, edit }) => {
			for (const table of EVIDENCE_TABLES)
				sqlite.exec(`CREATE TEMP TABLE ${table} AS SELECT * FROM main.${table} WHERE 0`);
			const contents = roster([a, b], { deviceChoices: [choice(a, "excluded"), choice(b)] });
			expect(await edit(contents)).toMatchObject({ kind: "committed" });
			const read = await readTeamRoster(audienceBackend(db), { ...scope, teamId });
			expect(read).toMatchObject({ revision: 2, contents });
			expect(
				await db.query(
					`SELECT device_id AS id, status FROM main.coordinator_scope_memberships
					 WHERE scope_id = ? ORDER BY id`,
					scope.scopeId,
				),
			).toEqual([
				{ id: a.deviceId, status: "revoked" },
				{ id: b.deviceId, status: "active" },
			]);
		}),
	));

const DEVICES = 5;
const PEOPLE = ["p0", "p1", "p2"];
const device = gen.int({ min: 0, max: DEVICES - 1 });
const steps = gen.array(
	gen.record({
		kind: gen.constantFrom(
			"team",
			"team",
			"audience",
			"audience",
			"deny",
			"teamDeny",
			"block",
			"off",
			"revoke",
			"removePerson",
		),
		space: gen.int({ min: 0, max: 1 }),
		target: device,
		devices: gen.array(device, { maxLength: 3 }),
		people: gen.array(gen.int({ min: 0, max: PEOPLE.length - 1 }), { maxLength: 3 }),
		excluded: gen.array(device, { maxLength: 2 }),
		reviewedOnly: gen.bool(),
		namesTeam: gen.bool(),
	}),
	{ minLength: 1, maxLength: 10 },
);
type Step = {
	kind: string;
	space: number;
	target: number;
	devices: number[];
	people: number[];
	excluded: number[];
	reviewedOnly: boolean;
	namesTeam: boolean;
};
type Device = Awaited<ReturnType<AudienceContext["device"]>>;

const ownerOf = (index: number) => index % PEOPLE.length;

/** One Space of the model: who its audience admits apart from the Team, and its memberships. */
interface ModelSpace {
	devices: number[];
	people: number[];
	namesTeam: boolean;
	readonly denied: Set<number>;
	readonly status: Map<number, "active" | "revoked">;
}

/** Which devices should have a membership, worked out apart from the coordinator's own rules. */
class Model {
	readonly blocked = new Set<number>();
	readonly off = new Set<number>();
	readonly deniedByTeam = new Set<number>();
	readonly removed = new Set<number>();
	roster = {
		people: [] as number[],
		excluded: [] as number[],
		included: [] as number[],
		reviewedOnly: false,
	};
	readonly spaces = [0, 1].map(
		(): ModelSpace => ({
			devices: [],
			people: [],
			namesTeam: true,
			denied: new Set(),
			status: new Map(),
		}),
	);

	/** Whether the Team keeps the device out of every Space that names it. */
	refusedByTeam(index: number) {
		const { people, excluded, included, reviewedOnly } = this.roster;
		const unreviewed = reviewedOnly && people.includes(ownerOf(index)) && !included.includes(index);
		return this.deniedByTeam.has(index) || excluded.includes(index) || unreviewed;
	}

	allows(space: ModelSpace, index: number) {
		const owner = ownerOf(index);
		const byTeam =
			space.namesTeam && this.roster.people.includes(owner) && !this.removed.has(owner);
		return (
			(byTeam || space.devices.includes(index) || space.people.includes(owner)) &&
			!(space.namesTeam && this.refusedByTeam(index)) &&
			!space.denied.has(index) &&
			!this.blocked.has(index)
		);
	}

	settle(space: ModelSpace) {
		for (let index = 0; index < DEVICES; index++) {
			const allowed = this.allows(space, index);
			const status = space.status.get(index);
			if (status === "active" && !allowed) space.status.set(index, "revoked");
			if (!status && allowed && !this.off.has(index)) space.status.set(index, "active");
		}
	}

	/** Ends what the removed person's devices had through the Team, and adds nothing. */
	remove(person: number) {
		this.removed.add(person);
		for (const space of this.spaces.filter(({ namesTeam }) => namesTeam))
			for (const [index, status] of space.status)
				if (ownerOf(index) === person && status === "active" && !this.allows(space, index))
					space.status.set(index, "revoked");
	}
}

interface World {
	readonly editor: RosterEditor;
	readonly model: Model;
	readonly devices: Device[];
	readonly spaces: AudienceContext[];
}

const pick = (devices: Device[], indexes: number[]) =>
	devices.filter((_device, index) => indexes.includes(index));

async function applyTeamEdit({ editor, model, devices }: World, step: Step) {
	const { excluded, reviewedOnly } = step;
	// Nobody can review a device of a removed person any more. An older review counts.
	const reviewable = (index: number) =>
		!model.removed.has(ownerOf(index)) || model.roster.included.includes(index);
	const included = step.devices.filter((index) => !excluded.includes(index) && reviewable(index));
	const edit = (people: number[]) =>
		editor.edit(
			roster(
				people.map((index) => ({ identityId: PEOPLE[index] as string })),
				{
					deviceMode: reviewedOnly ? "reviewed_allowlist" : "person_all_devices",
					deviceChoices: [
						...pick(devices, excluded).map((item) => choice(item, "excluded")),
						...pick(devices, included).map((item) => choice(item)),
					],
				},
			),
		);
	// The roster can't take back a person who was removed from the Team.
	const wanted = [...new Set(step.people)].filter((index) => !model.removed.has(index));
	const staying = model.roster.people.filter((index) => !model.removed.has(index));
	if (staying.some((index) => !wanted.includes(index)))
		expect(await edit(wanted)).toMatchObject({ reason: "member_not_removed" });
	const people = [...new Set([...wanted, ...staying])];
	expect(await edit(people)).toMatchObject({ kind: "committed" });
	// The edit leaves removed people out, and the roster keeps them.
	const kept = model.roster.people.filter((index) => model.removed.has(index));
	model.roster = { people: [...people, ...kept], excluded, included, reviewedOnly };
	for (const space of model.spaces.filter(({ namesTeam }) => namesTeam)) model.settle(space);
}

async function applyAudienceEdit({ editor, model, devices, spaces }: World, step: Step) {
	const { teamId, backend } = editor;
	const people = [...new Set(step.people)];
	const context = spaces[step.space] as AudienceContext;
	const entries = [
		...pick(devices, step.devices).map(({ entry }) => entry),
		...people.map((index) => identity(PEOPLE[index] as string)),
		...(step.namesTeam ? [team(teamId)] : []),
	];
	const request = await reviewed({ ...editor, scope: context.scope }, entries);
	expect(await commitSpaceAudience(backend, request)).toMatchObject({ kind: "committed" });
	const space = model.spaces[step.space] as ModelSpace;
	// Only a denial outlives the Team's entry. An admin can undo the other refusals.
	if (space.namesTeam && !step.namesTeam)
		for (const index of model.deniedByTeam) space.denied.add(index);
	Object.assign(space, { devices: step.devices, people, namesTeam: step.namesTeam });
	model.settle(space);
}

async function applyEvent({ editor: { db, teamId }, model, devices, spaces }: World, step: Step) {
	const { target } = step;
	const item = devices[target] as Device;
	const space = model.spaces[step.space] as ModelSpace;
	const context = spaces[step.space] as AudienceContext;
	if (step.kind === "off") {
		await turnOff(db, item);
		model.off.add(target);
	} else if (step.kind === "deny" && !space.denied.has(target)) {
		await denySpace(context, item);
		space.denied.add(target);
	} else if (step.kind === "teamDeny" && !model.deniedByTeam.has(target)) {
		await deny(db, context.scope, teamId, item);
		model.deniedByTeam.add(target);
	} else if (step.kind === "block" && !model.blocked.has(target)) {
		await revoke(db, item, "device_id");
		model.blocked.add(target);
	} else if (step.kind === "removePerson") {
		const person = ownerOf(target);
		await removalOperations(db).recordTeamMemberRemoval({
			groupId: context.scope.groupId,
			teamId,
			identityId: PEOPLE[person] as string,
		});
		model.remove(person);
	} else if (step.kind === "revoke" && space.status.has(target)) {
		await db.query(
			`UPDATE coordinator_scope_memberships SET status = 'revoked'
			 WHERE scope_id = ? AND device_id = ?`,
			context.scope.scopeId,
			item.deviceId,
		);
		space.status.set(target, "revoked");
	}
}

async function memberStatus({ editor: { db }, devices, spaces }: World) {
	return Promise.all(
		spaces.map(async ({ scope }) => {
			const rows = (await db.query(
				"SELECT device_id AS id, status FROM coordinator_scope_memberships WHERE scope_id = ?",
				scope.scopeId,
			)) as { id: string; status: string }[];
			const index = (id: string) => devices.findIndex(({ deviceId }) => deviceId === id);
			return new Map(rows.map(({ id, status }) => [index(id), status]));
		}),
	);
}

propTest(
	"keeps every Space in line with its audience and the Team through any sequence of edits",
	// Takes 2 seconds alone, and has passed 10 on a busy CI runner.
	{ maxRuns: 60, failureDir: ".tmp/tear-failures", timeout: 60_000 },
	property(steps, (sequence) =>
		run(async (editor) => {
			const devices: Device[] = [];
			for (let index = 0; index < DEVICES; index++)
				devices.push(
					await editor.device(`d${index}`, { identityId: PEOPLE[ownerOf(index)] as string }),
				);
			const spaces = [
				await managedSpace(editor, "one", team(editor.teamId)),
				await managedSpace(editor, "two", team(editor.teamId)),
			];
			const world = { editor, model: new Model(), devices, spaces };
			await editor.db.query("DELETE FROM coordinator_team_members");
			expect(await editor.edit(roster([]))).toMatchObject({ kind: "committed" });
			for (const step of sequence) {
				const isEdit = step.kind === "team" || step.kind === "audience";
				await (isEdit
					? (step.kind === "team" ? applyTeamEdit : applyAudienceEdit)(world, step)
					: applyEvent(world, step));
				expect(await memberStatus(world)).toEqual(world.model.spaces.map(({ status }) => status));
			}
		}),
	),
);
