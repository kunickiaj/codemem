import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/vitest";
import { describe, expect, it } from "vitest";
import {
	type AudienceSnapshot,
	type CoordinatorAudienceEntry,
	deriveSpaceMembers,
} from "./coordinator-audience-derivation.js";
import {
	audienceRun,
	choose,
	deny,
	identity,
	removePerson,
	setEnrollment,
	snapshot,
	team,
	turnOff,
} from "./coordinator-audience-derivation-test-harness.js";
import { idList, planAudienceEvidence } from "./coordinator-audience-evidence.js";
import { block } from "./coordinator-device-block-access-test-harness.js";
import {
	type Editor,
	editorRun,
	storedEndings,
} from "./coordinator-space-audience-commit-test-harness.js";
import {
	audienceBackend,
	denySpace,
	storeEntry,
} from "./coordinator-space-audience-plan-test-harness.js";
import {
	SPACE_AUDIENCE_MIGRATION,
	SPACE_AUDIENCE_TABLES,
} from "./coordinator-space-audience-schema.js";
import { withAudienceDatabase } from "./coordinator-space-audience-sqlite-test-fixture.js";
import type { LostAccess } from "./coordinator-team-member-removal-access.js";
import {
	activeIn,
	registerRemovalAccessTests,
	removalOperations,
} from "./coordinator-team-member-removal-access-test-harness.js";

const run = editorRun(
	audienceRun((use) => withAudienceDatabase((fixture) => use(fixture)), 180_000),
);

describe("SQLite access that a Team member removal ends", () => {
	registerRemovalAccessTests((use) => withAudienceDatabase((fixture) => use(fixture)));
});

/** A person's device in a Space through the Team only. */
async function seed(editor: Editor) {
	const target = await editor.device("target", { membership: true });
	const teamId = await editor.team(target);
	await storeEntry(editor, team(teamId));
	const input = { groupId: editor.scope.groupId, teamId, identityId: target.identityId };
	const record = () => removalOperations(editor.db).recordTeamMemberRemoval(input);
	const preview = () => removalOperations(editor.db).previewTeamMemberRemoval(input);
	return { target, input, record, preview };
}

it.each([
	["receipt", "INSERT ON coordinator_scope_membership_effect_receipts"],
	["audit row", "INSERT ON coordinator_scope_membership_audit_log"],
	["membership change", "UPDATE ON coordinator_scope_memberships"],
])("writes nothing, the removal included, when a trigger drops the %s", (_name, event) =>
	run(async (editor) => {
		const { db } = editor;
		const { record } = await seed(editor);
		await db.query(`CREATE TRIGGER drops BEFORE ${event} BEGIN SELECT RAISE(IGNORE); END`);
		const before = await snapshot(db);
		await expect(record()).rejects.toThrow("team_member_removal_incomplete");
		expect(await snapshot(db)).toEqual(before);
	}),
);

it("records the removal while the audience tables are damaged, and ends the access afterwards", () =>
	run(async (editor) => {
		const { db } = editor;
		const { target, record } = await seed(editor);
		await db.query(
			"CREATE TRIGGER extra AFTER INSERT ON coordinator_access_commits BEGIN SELECT 1; END",
		);
		await expect(record()).rejects.toThrow("scope_membership_authority_unavailable");
		expect(await db.query("SELECT identity_id FROM coordinator_team_member_removals")).toEqual([
			{ identity_id: target.identityId },
		]);
		expect(await activeIn(editor)).toEqual([target.deviceId]);

		await db.query("DROP TRIGGER extra");
		expect(await record()).toMatchObject({ status: "existing", access: { ended: 1 } });
		expect(await activeIn(editor)).toEqual([]);
	}));

it("answers unavailable once the audience tables are lost after their migration", () =>
	run(async (editor) => {
		const { db } = editor;
		const { target, record, preview } = await seed(editor);
		for (const table of SPACE_AUDIENCE_TABLES.toReversed()) await db.query(`DROP TABLE ${table}`);
		await db.query("CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT UNIQUE)");
		// Before the migration, no group can be managed here.
		expect(await preview()).toBeNull();
		expect(Object.keys(await record()).sort()).toEqual(["removal", "status"]);

		await db.query("INSERT INTO d1_migrations (name) VALUES (?)", SPACE_AUDIENCE_MIGRATION);
		for (const request of [preview, record])
			await expect(request()).rejects.toThrow("scope_membership_authority_unavailable");
		expect(await activeIn(editor)).toEqual([target.deviceId]);
	}));

it("records the removal on a database that lost the audience tables", () =>
	run(async (editor) => {
		const { db } = editor;
		const { target, record } = await seed(editor);
		for (const table of SPACE_AUDIENCE_TABLES.toReversed()) await db.query(`DROP TABLE ${table}`);
		await db.query("CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT UNIQUE)");
		await db.query("INSERT INTO d1_migrations (name) VALUES (?)", SPACE_AUDIENCE_MIGRATION);
		await expect(record()).rejects.toThrow("scope_membership_authority_unavailable");
		expect(await db.query("SELECT identity_id FROM coordinator_team_member_removals")).toEqual([
			{ identity_id: target.identityId },
		]);
	}));

/** Takes every audience table away, and returns what puts them back with their rows. */
async function loseAudienceTables(db: Editor["db"]) {
	const names = SPACE_AUDIENCE_TABLES.map((name) => `'${name}'`).join(", ");
	const definitions = (await db.query(
		`SELECT type, sql FROM sqlite_schema WHERE tbl_name IN (${names}) AND sql IS NOT NULL`,
	)) as { type: string; sql: string }[];
	const stored: [table: string, rows: Record<string, string>[]][] = [];
	for (const table of SPACE_AUDIENCE_TABLES)
		stored.push([table, (await db.query(`SELECT * FROM ${table}`)) as Record<string, string>[]]);
	for (const table of SPACE_AUDIENCE_TABLES.toReversed()) await db.query(`DROP TABLE ${table}`);
	return async () => {
		const [tables, others] = [true, false].map((wanted) =>
			definitions.filter(({ type }) => (type === "table") === wanted),
		) as [typeof definitions, typeof definitions];
		for (const { sql } of tables) await db.query(sql);
		for (const [table, rows] of stored)
			for (const row of rows)
				await db.query(
					`INSERT INTO ${table} (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => "?")})`,
					...Object.values(row),
				);
		for (const { sql } of others) await db.query(sql);
	};
}

it.each([
	["before the group is read", 3],
	["before the write", 0],
])("records the removal when every audience table is lost %s", (_name, single) =>
	run(async (editor) => {
		const { db } = editor;
		const { target, input, record } = await seed(editor);
		const removal = async () =>
			db.query("SELECT identity_id FROM coordinator_team_member_removals");
		let repair: (() => Promise<void>) | undefined;
		let reads = 0;
		const operations = removalOperations({
			batch: async (statements) => {
				reads += statements.length === 1 ? 1 : 0;
				if (!repair && (single ? reads === single : statements.length > 1))
					repair = await loseAudienceTables(db);
				return db.batch(statements);
			},
		});
		await expect(operations.recordTeamMemberRemoval(input)).rejects.toThrow(
			"scope_membership_authority_unavailable",
		);
		expect(await removal()).toEqual([{ identity_id: target.identityId }]);
		expect(await activeIn(editor)).toEqual([target.deviceId]);

		await repair?.();
		expect(await record()).toMatchObject({ status: "existing", access: { ended: 1 } });
		expect(await activeIn(editor)).toEqual([]);
	}),
);

it("writes nothing when a write fails on a coordinator without the audience tables", () =>
	run(async (editor) => {
		const { db } = editor;
		const { input } = await seed(editor);
		await loseAudienceTables(db);
		let failed = false;
		const operations = removalOperations({
			batch: async (statements) => {
				if (failed || statements.length === 1) return db.batch(statements);
				failed = true;
				throw new Error("connection lost");
			},
		});
		await expect(operations.recordTeamMemberRemoval(input)).rejects.toThrow("connection lost");
		expect(await db.query("SELECT 1 FROM coordinator_team_member_removals")).toEqual([]);
	}));

it("answers with the first error, and writes nothing, when the check after it fails too", () =>
	run(async (editor) => {
		const { db } = editor;
		const { input } = await seed(editor);
		await db.query(
			`CREATE TRIGGER drops BEFORE UPDATE ON coordinator_scope_memberships
			 BEGIN SELECT RAISE(IGNORE); END`,
		);
		const before = await snapshot(db);
		let failing = false;
		const operations = removalOperations({
			batch: async (statements) => {
				if (failing && statements.length === 1) throw new Error("connection lost");
				failing ||= statements.length > 1;
				return db.batch(statements);
			},
		});
		await expect(operations.recordTeamMemberRemoval(input)).rejects.toThrow(
			"team_member_removal_incomplete",
		);
		expect(await snapshot(db)).toEqual(before);
	}));

const maybe = (...values: string[]) => gen.constantFrom("none", "none", ...values);
const deviceShape = gen.record({
	records: gen.constantFrom("both", "both", "both", "enrollment", "owner", "none"),
	record: gen.constantFrom("current", "current", "missing", "elsewhere"),
	key: gen.constantFrom("good", "good", "good", "unknown"),
	entry: maybe("current", "unbound", "earlierKey", "earlierOwner"),
	first: maybe("included", "excluded", "stale", "denied"),
	second: maybe("included", "excluded", "stale", "denied"),
	refused: gen.constantFrom("no", "no", "no", "no", "space"),
	off: gen.bool(),
	enrolled: gen.constantFrom("here", "here", "here", "elsewhere"),
});
const shape = gen.record({
	devices: gen.array(deviceShape, { minLength: 1, maxLength: 5 }),
	person: gen.bool(),
	other: gen.bool(),
	modes: gen.array(gen.constantFrom("person_all_devices", "reviewed_allowlist"), {
		minLength: 2,
		maxLength: 2,
	}),
	inFirst: gen.bool(),
	inSecond: gen.bool(),
	removedFromSecond: gen.bool(),
	namesSecond: gen.bool(),
});
type Shape = Parameters<Parameters<typeof property<typeof shape>>[1]>[0];
type Device = Awaited<ReturnType<Editor["device"]>>;
type Mode = "person_all_devices" | "reviewed_allowlist";

async function decide(editor: Editor, teamId: string, { entry }: Device, decision: string) {
	const { db, scope } = editor;
	const old = { ...entry, keyFingerprint: "f".repeat(64) };
	if (decision === "denied") await deny(db, scope, teamId, { deviceId: entry.deviceId } as Device);
	else if (decision === "stale") await choose(db, teamId, old, "included");
	else if (decision !== "none")
		await choose(db, teamId, entry, decision as "included" | "excluded");
}

async function seedDevice(editor: Editor, input: Shape, index: number, person: string) {
	const { db } = editor;
	const spec = input.devices[index] as Shape["devices"][number];
	const device = await editor.device(`d${index}`, {
		membership: true,
		identityId: spec.records === "both" || spec.records === "owner" ? person : "someone",
		omitBinding: spec.record === "missing",
		otherGroup: spec.enrolled === "elsewhere",
		...(spec.record === "elsewhere" ? { coordinatorId: "elsewhere" } : {}),
	});
	if (spec.records === "owner") await setEnrollment(db, device.deviceId, "identity_id = 'someone'");
	if (spec.records === "enrollment")
		await setEnrollment(db, device.deviceId, "identity_id = ?", person);
	if (spec.key === "unknown") await setEnrollment(db, device.deviceId, "key_id = NULL");
	if (spec.off) await turnOff(db, device);
	if (spec.refused === "space") await denySpace(editor, device);
	const entries: Record<string, object> = {
		current: device.entry,
		unbound: { ...device.entry, ownershipBindingId: null },
		earlierKey: { ...device.entry, keyFingerprint: "f".repeat(64) },
		earlierOwner: { ...device.entry, ownershipBindingId: "earlier" },
	};
	const entry = entries[spec.entry] as CoordinatorAudienceEntry | undefined;
	if (entry) await storeEntry(editor, entry);
	return { device, spec, entry };
}

async function seedShape(editor: Editor, input: Shape) {
	const { db, scope } = editor;
	const person = `${db.prefix}-person`;
	const anchor = await editor.device("anchor");
	const teamOf = async (mode: string, has: boolean) => {
		const teamId = await editor.team(anchor, mode as Mode);
		if (has) await db.query("INSERT INTO coordinator_team_members VALUES (?, ?)", teamId, person);
		return teamId;
	};
	const first = await teamOf(input.modes[0] as string, input.inFirst);
	const second = await teamOf(input.modes[1] as string, input.inSecond);
	const seeded = [];
	for (let index = 0; index < input.devices.length; index++) {
		const found = await seedDevice(editor, input, index, person);
		await decide(editor, first, found.device, found.spec.first);
		await decide(editor, second, found.device, found.spec.second);
		seeded.push(found);
	}
	if (input.removedFromSecond) await removePerson(db, scope.groupId, second, person);
	const shared = [
		team(first),
		...(input.namesSecond ? [team(second)] : []),
		...(input.person ? [identity(person)] : []),
		...(input.other ? [identity("someone")] : []),
	];
	for (const entry of shared) await storeEntry(editor, entry);
	const own = seeded.flatMap(({ entry }) => (entry ? [entry] : []));
	return { person, first, second, seeded, audience: [...shared, ...own] };
}

/** Whether a record names the person, and whom an unenrolled device belongs to. */
function recordsOf(deviceId: string, spec: Shape["devices"][number], person: string) {
	const enrolled = spec.enrolled === "here";
	const owned = spec.records === "owner" || spec.records === "both";
	const bound = spec.record !== "missing";
	const owner = { deviceId, identityId: owned ? person : "someone" };
	return {
		theirs: (owned && bound) || (enrolled && ["enrollment", "both"].includes(spec.records)),
		unenrolledOwners: bound && !enrolled ? [owner] : [],
	};
}

/** What previews read, with only this device in it. */
async function evidenceFor({ db, scope }: Editor, teams: string[], deviceId: string) {
	const plan = planAudienceEvidence({
		...scope,
		spaces: idList([scope.scopeId]),
		teams: idList(teams),
	});
	const results = await audienceBackend(db).readBatch<{ row: string }>([...plan.reads]);
	const evidence = plan.decode(results.map((rows) => rows.map(({ row }) => JSON.parse(row))));
	const found = evidence?.spaces.get(scope.scopeId);
	if (!found) throw new Error("no evidence");
	const denied = (await db.query(
		"SELECT device_id AS id FROM coordinator_space_device_denials WHERE scope_id = ?",
		scope.scopeId,
	)) as { id: string }[];
	const only = <T extends { deviceId: string }>(list: readonly T[]) =>
		list.filter((item) => item.deviceId === deviceId);
	return {
		...found,
		refusedDeviceIds: [...found.refusedDeviceIds, ...denied.map(({ id }) => id)],
		enrollments: only(found.enrollments),
		members: only(found.members),
		teams: found.teams.map((item) => ({ ...item, deviceChoices: only(item.deviceChoices) })),
	} satisfies AudienceSnapshot;
}

/**
 * Whether one entry admits the device on its own, and no Team that the Space names keeps it out
 * or leaves that open. Worked out with the rules of a preview, one entry at a time.
 */
async function stillAdmitted(
	evidence: AudienceSnapshot,
	audience: readonly CoordinatorAudienceEntry[],
) {
	const admits = async (state: AudienceSnapshot, entries: CoordinatorAudienceEntry[]) => {
		const result = await deriveSpaceMembers(state, entries);
		return result.kind === "complete" && result.unchanged.length === 1;
	};
	const [row] = evidence.enrollments;
	if (!row) return false;
	const { deviceId, keyFingerprint } = row;
	const current = { kind: "device", deviceId, keyFingerprint, ownershipBindingId: null } as const;
	// With everyone on its roster removed, a Team can refuse a device but admits nobody.
	const refusing = {
		...evidence,
		teams: evidence.teams.map((item) => ({
			...item,
			removedIdentityIds: item.memberIdentityIds,
		})),
	};
	for (const entry of audience)
		if (entry.kind === "team" && !(await admits(refusing, [entry, current]))) return false;
	// Each entry on its own, with choices that are about this device already counted above.
	for (const entry of audience) if (await admits(evidence, [entry])) return true;
	return false;
}

/** Only lost access is named, and always when the device has its own entry. */
function expectLossesNamed(
	lost: readonly { device_id: string }[],
	{ audience, kept }: { audience: readonly CoordinatorAudienceEntry[]; kept: readonly string[] },
) {
	const listed = lost.map(({ device_id }) => device_id);
	expect(listed.filter((deviceId) => kept.includes(deviceId))).toEqual([]);
	const own = audience.flatMap((entry) => (entry.kind === "device" ? [entry.deviceId] : []));
	expect(listed).toEqual(expect.arrayContaining(own.filter((id) => !kept.includes(id))));
}

/** When an edit can tell why the device loses its access, the removal gives the same reasons. */
async function expectReasonsOfPreview(
	lost: readonly LostAccess[],
	{ before, audience }: { before: AudienceSnapshot; audience: readonly CoordinatorAudienceEntry[] },
) {
	const [member] = before.members;
	const derived = await deriveSpaceMembers(before, audience);
	if (derived.kind !== "complete") return;
	expect(derived.loses).toEqual([member?.deviceId]);
	expect(lost.filter(({ device_id }) => device_id === member?.deviceId)).toEqual(
		derived.lostAccess.map(({ deviceId, entryKind, entryId, reason }) =>
			expect.objectContaining({
				device_id: deviceId,
				entry_kind: entryKind,
				entry_id: entryId,
				problem: reason,
			}),
		),
	);
}

propTest(
	"keeps a membership exactly when an entry with current evidence still admits the device",
	{ maxRuns: 250, failureDir: ".tmp/tear-failures", timeout: 60_000 },
	property(shape, (input) =>
		run(async (editor) => {
			const { person, first, second, seeded, audience } = await seedShape(editor, input);
			const removal = { groupId: editor.scope.groupId, teamId: first, identityId: person };
			const operations = removalOperations(editor.db);
			const previewed = await operations.previewTeamMemberRemoval(removal);
			const { access } = await operations.recordTeamMemberRemoval(removal);
			expect(access).toEqual(previewed);

			const kept: string[] = [];
			for (const { device, spec } of seeded) {
				const { deviceId } = device;
				const evidence = await evidenceFor(editor, [first, second], deviceId);
				const { theirs, unenrolledOwners } = recordsOf(deviceId, spec, person);
				// A membership counts as active here even after it ended, to ask what admits it.
				const before = {
					...evidence,
					members: [{ deviceId, status: "active" as const, current: true }],
					unenrolledOwners,
				};
				if (!theirs || (await stillAdmitted(before, audience))) kept.push(deviceId);
				else await expectReasonsOfPreview(access?.lost_access ?? [], { before, audience });
			}
			expect(await activeIn(editor)).toEqual(kept.sort());
			expect(access?.ended).toBe(seeded.length - kept.length);
			expectLossesNamed(access?.lost_access ?? [], { audience, kept });
		}),
	),
);

/** Blocked devices go through the same shapes, because both events name entries with one SQL. */
propTest(
	"ends a blocked device's access, and no other, with the reasons that an edit gives",
	{ maxRuns: 150, failureDir: ".tmp/tear-failures", timeout: 60_000 },
	property(shape, (input) =>
		run(async (editor) => {
			const { person, first, second, seeded, audience } = await seedShape(editor, input);
			const [{ device, spec }, ...others] = seeded as [(typeof seeded)[number], ...typeof seeded];
			const { deviceId } = device;
			await block(editor.db, device);

			expect(await activeIn(editor)).toEqual(others.map((other) => other.device.deviceId).sort());
			const evidence = await evidenceFor(editor, [first, second], deviceId);
			const derived = await deriveSpaceMembers(
				{
					...evidence,
					members: [{ deviceId, status: "active", current: true }],
					unenrolledOwners: recordsOf(deviceId, spec, person).unenrolledOwners,
				},
				audience,
			);
			if (derived.kind !== "complete") return;
			expect(derived.loses).toEqual([deviceId]);
			const [ending] = await storedEndings(editor);
			const inOrder = (reasons: readonly (readonly string[])[]) =>
				reasons.map((reason) => reason.join(" ")).sort();
			expect(inOrder(ending?.reasons as string[][])).toEqual(
				inOrder(derived.lostAccess.map((loss) => [loss.entryKind, loss.entryId, loss.reason])),
			);
		}),
	),
);
