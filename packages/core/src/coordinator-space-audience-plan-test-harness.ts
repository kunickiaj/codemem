import { describe, expect, it } from "vitest";
import {
	type AudienceContext,
	type AudienceFixture,
	audienceRun,
	deny,
	identity,
	setEnrollment,
	setMembership,
	snapshot,
	team,
	turnOff,
} from "./coordinator-audience-derivation-test-harness.js";
import type { AuthLinkStatement } from "./coordinator-auth-link.js";
import { isSnapshotChanged } from "./coordinator-auth-read-set.js";
import { type ClosedState, closeGroup } from "./coordinator-group-access-gate-test-harness.js";
import {
	type AudienceEdit,
	type AudiencePlan,
	type AudienceRefusal,
	planSpaceAudience,
	readSpaceAudience,
} from "./coordinator-space-audience-plan.js";
import { AUDIENCE_LIMITS, entryRow } from "./coordinator-space-audience-read.js";

type Entries = AudienceEdit["entries"];
type Entry = Entries[number];
type Device = Awaited<ReturnType<AudienceContext["device"]>>;

type ReadBatch = <T>(statements: AuthLinkStatement[]) => Promise<T[][]>;

/** Uses `first` for the first read batch and the backend's own after that. */
function once(first: ReadBatch, backend: { readBatch: ReadBatch }): ReadBatch {
	let calls = 0;
	return (statements) => (calls++ === 0 ? first(statements) : backend.readBatch(statements));
}

export function audienceBackend(db: Pick<AudienceFixture, "batch">) {
	const readBatch = async <T>(statements: AuthLinkStatement[]) => {
		const results = await db.batch(
			statements.map(({ sql, values }) => ({ sql, values: values as string[], read: true })),
		);
		return (results as { results: T[] }[]).map(({ results: rows }) => {
			// Hosted D1 refuses a value over 2 MB. Local D1 and SQLite don't.
			const values = rows.flatMap((row) => Object.values(row as object));
			if (values.some((value) => String(value).length > 2_000_000)) throw new Error("too big");
			return rows;
		});
	};
	return {
		readBatch,
		first: async <T>(statement: AuthLinkStatement) =>
			(await readBatch<T>([statement]))[0]?.[0] ?? null,
	};
}

const refused = (reason: AudienceRefusal["reason"], detail: object = {}) => ({
	kind: "refused",
	reason,
	...detail,
});

export async function adoptSpace({ db, scope }: AudienceContext, state: ClosedState = "adopted") {
	await closeGroup(
		(sql, ...values) => db.query(sql, ...values),
		scope.groupId,
		state,
		scope.coordinatorId,
	);
	await db.query(
		"INSERT INTO coordinator_managed_scopes VALUES (?, ?, ?, 3)",
		scope.scopeId,
		scope.coordinatorId,
		scope.groupId,
	);
}

export function storeEntry({ db, scope }: AudienceContext, entry: Entry) {
	const { kind, subjectId, keyFingerprint, ownershipBindingId } = entryRow(entry);
	return db.query(
		"INSERT INTO coordinator_space_audience_entries VALUES (?, ?, ?, ?, ?)",
		scope.scopeId,
		kind,
		subjectId,
		keyFingerprint,
		ownershipBindingId,
	);
}

export const denySpace = ({ db, scope }: AudienceContext, { deviceId }: Pick<Device, "deviceId">) =>
	db.query(
		"INSERT INTO coordinator_space_device_denials VALUES (?, ?, 'review', 'admin', 'then')",
		scope.scopeId,
		deviceId,
	);

/** Stores what an earlier Team recovery decided about this device and this Space. */
export async function vetoSpace(context: AudienceContext, teamId: string, device: Device) {
	const { db, scope } = context;
	await deny(db, scope, teamId, device);
	await db.query(
		"INSERT INTO coordinator_preserved_scope_vetoes VALUES (?, ?, ?, ?, ?, ?, 1)",
		scope.scopeId,
		scope.coordinatorId,
		scope.groupId,
		device.deviceId,
		teamId,
		"d".repeat(64),
	);
}

/** Plans an edit, and checks that nothing was written. */
async function plan({ db, scope }: AudienceContext, entries: Entries, change: object = {}) {
	const before = await snapshot(db);
	const { groupId, scopeId } = scope;
	const result = await planSpaceAudience(audienceBackend(db), {
		groupId,
		scopeId,
		revision: 3,
		entries,
		...change,
	});
	expect(await snapshot(db)).toEqual(before);
	return result;
}

async function planned(context: AudienceContext, entries: Entries) {
	const result = await plan(context, entries);
	if (!("plan" in result)) throw new Error(`refused: ${result.reason} ${result.subjectId}`);
	return result;
}

/** Writes what an earlier edit left behind, with one audit row. */
export async function recordEdit(
	{ db, scope }: AudienceContext,
	commit: {
		id: string;
		action: "grant" | "revoke";
		groupId?: string;
		kind?: string;
		audit?: { actorType?: string; groupId?: string };
	},
) {
	const { id, action, groupId = scope.groupId, kind = "audience_edit", audit = {} } = commit;
	const edit = kind === "audience_edit";
	await db.query(
		`INSERT INTO coordinator_access_commits VALUES (?, ?, ?, ?, ?, ?, ?, 'admin', 'then')`,
		id,
		groupId,
		kind,
		`${scope.scopeId}-${id}`,
		edit ? null : "device_removed",
		edit ? 1 : null,
		edit ? "a".repeat(64) : null,
	);
	await db.query(
		`INSERT INTO coordinator_scope_membership_audit_log
		 (effect_id, action, scope_id, group_id, actor_type, device_id, status, membership_epoch,
		  created_at)
		 VALUES ('audience:' || ? || ':1', ?, ?, ?, ?, 'device', 'active', 1, 'then')`,
		id,
		action,
		scope.scopeId,
		audit.groupId ?? groupId,
		audit.actorType ?? "space_audience",
	);
}

type Run = (test: (context: AudienceContext) => Promise<void>) => Promise<void>;

function registerReads(adopted: Run) {
	it("returns the audience, its members, and the devices an edit can name", () =>
		adopted(async (context) => {
			const { db, scope, device } = context;
			const a = await device("a", { membership: true });
			const b = await device("b", { omitBinding: true });
			await turnOff(db, b);
			await storeEntry(context, identity("person"));
			await storeEntry(context, a.entry);

			const audience = await readSpaceAudience(audienceBackend(db), scope);

			expect(audience).toEqual({
				kind: "audience",
				groupId: scope.groupId,
				scopeId: scope.scopeId,
				coordinatorId: scope.coordinatorId,
				revision: 3,
				entries: [a.entry, identity("person")],
				members: [{ deviceId: a.deviceId, status: "active", current: true, sameSource: false }],
				devices: [
					{
						deviceId: a.deviceId,
						enabled: 1,
						keyFingerprint: a.entry.keyFingerprint,
						ownershipBindingId: a.entry.ownershipBindingId,
					},
					{
						deviceId: b.deviceId,
						enabled: 0,
						keyFingerprint: b.entry.keyFingerprint,
						ownershipBindingId: null,
					},
				],
				// Nobody knows this person, so an edit of the stored audience would stop too.
				needsReview: null,
				reviewProblem: { problem: "identity_unknown", subjectId: "person" },
			});
		}));
}

function registerUnavailable(run: Run, adopted: Run) {
	it.each(["open", "frozen"] as const)(
		"has no audience to read or edit in a group that is %s",
		(state) =>
			run(async (context) => {
				const { db, scope } = context;
				if (state === "frozen") await adoptSpace(context, state);
				expect(await readSpaceAudience(audienceBackend(db), scope)).toEqual(
					refused("group_not_adopted"),
				);
				expect(await plan(context, [])).toEqual(refused("group_not_adopted"));
			}),
	);

	it("finds no Space that is unknown, unmanaged or in another group", () =>
		adopted(async (context) => {
			const { db, scope } = context;
			const exec = (sql: string, ...values: string[]) => db.query(sql, ...values);
			await closeGroup(exec, scope.otherGroup, "adopted", scope.coordinatorId);
			const missing = refused("space_not_found");
			expect(await plan(context, [], { scopeId: "missing" })).toEqual(missing);
			expect(await plan(context, [], { groupId: scope.otherGroup })).toEqual(missing);
			await db.query("DELETE FROM coordinator_managed_scopes WHERE scope_id = ?", scope.scopeId);
			expect(await plan(context, [])).toEqual(missing);
		}));

	it.each([
		["the Space names another coordinator", "UPDATE coordinator_scopes SET coordinator_id = 'x'"],
		[
			"the audience names another coordinator",
			"UPDATE coordinator_managed_scopes SET coordinator_id = 'x'",
		],
		[
			"the Space and its audience name another coordinator than the group",
			"UPDATE coordinator_managed_scopes SET coordinator_id = 'x'",
			"UPDATE coordinator_scopes SET coordinator_id = 'x'",
		],
		["the Space is archived", "UPDATE coordinator_scopes SET status = 'archived'"],
	])("is unavailable when %s", (_name, ...changes) =>
		adopted(async (context) => {
			for (const sql of changes)
				await context.db.query(`${sql} WHERE scope_id = ?`, context.scope.scopeId);
			expect(await plan(context, [])).toEqual(refused("audience_unavailable"));
		}),
	);
}

function registerPlans(adopted: Run) {
	it("lists who gains, loses, keeps and stays without access, and writes nothing", () =>
		adopted(async (context) => {
			const { db, scope, device } = context;
			const [kept, lost, gained] = [
				await device("kept", { membership: true }),
				await device("lost", { membership: true }),
				await device("gained"),
			];
			const revoked = await device("revoked", { membership: true });
			await setMembership(db, revoked, "status = 'revoked'");
			const off = await device("off");
			await turnOff(db, off);
			const entries = [revoked, off, kept, gained].map(({ entry }) => entry);

			const { plan: first } = await planned(context, entries);
			const { plan: second } = await planned(context, entries.toReversed());

			const expected: AudiencePlan = {
				kind: "plan",
				groupId: scope.groupId,
				scopeId: scope.scopeId,
				coordinatorId: scope.coordinatorId,
				revision: 3,
				entries: [gained, kept, off, revoked].map(({ entry }) => entry),
				gains: [gained.deviceId],
				loses: [lost.deviceId],
				lostAccess: [],
				unchanged: [kept.deviceId],
				staysRemoved: [revoked.deviceId],
				withoutAccess: [off.deviceId],
				deniedForGood: [],
				becomesPermanent: [],
				teams: [],
				accountChanged: [],
				needsUpgradeConfirmation: true,
				batchMs: expect.any(Number),
				digest: expect.stringMatching(/^[a-f0-9]{64}$/u),
			};
			expect(first).toEqual(expected);
			expect(second).toEqual({ ...first, batchMs: expect.any(Number) });
		}));
}

function registerDenials(adopted: Run) {
	it("gives no access to a device the Space denies, by any entry", () =>
		adopted(async (context) => {
			const { device } = context;
			const other = await device("other");
			const { identityId } = other;
			const member = await device("member", { membership: true, identityId });
			const candidate = await device("candidate", { identityId });
			const teamId = await context.team(other);
			for (const target of [member, candidate]) await denySpace(context, target);
			const lists = { gains: [other.deviceId], loses: [member.deviceId], unchanged: [] };

			for (const entries of [
				[other.entry, member.entry, candidate.entry],
				[identity(identityId)],
				[team(teamId)],
			])
				expect((await planned(context, entries)).plan).toMatchObject(lists);
		}));

	it("gives no access to a device with a preserved veto for the Space, by any entry", () =>
		adopted(async (context) => {
			const { device } = context;
			const other = await device("other");
			const { identityId } = other;
			const member = await device("member", { membership: true, identityId });
			const candidate = await device("candidate", { identityId });
			const earlierTeam = await context.team(other);
			for (const target of [member, candidate]) await vetoSpace(context, earlierTeam, target);
			const lists = { gains: [other.deviceId], loses: [member.deviceId], unchanged: [] };

			for (const entries of [
				[other.entry, member.entry, candidate.entry],
				[identity(identityId)],
				[team(await context.team(other))],
			])
				expect((await planned(context, entries)).plan).toMatchObject(lists);
		}));

	it("ignores another Space's denial", () =>
		adopted(async (context) => {
			const { db, scope, device } = context;
			const a = await device("a");
			await db.query(
				`INSERT INTO coordinator_scopes (scope_id, label, kind, group_id, membership_epoch,
				 created_at, updated_at) VALUES (?, 'Other', 'team', ?, 1, 'then', 'then')`,
				`${scope.scopeId}-other`,
				scope.groupId,
			);
			await denySpace({ ...context, scope: { ...scope, scopeId: `${scope.scopeId}-other` } }, a);
			expect((await planned(context, [a.entry])).plan.gains).toEqual([a.deviceId]);
		}));
}

function registerDigest(adopted: Run) {
	it("gives another digest when the entries or any of the lists differ", () =>
		adopted(async (context) => {
			const { db, device } = context;
			const [a, b] = [await device("a", { membership: true }), await device("b")];
			const digest = async (...entries: Entry[]) => (await planned(context, entries)).plan.digest;
			const digests = [await digest(a.entry), await digest(a.entry, b.entry), await digest()];
			digests.push(await digest(a.entry, identity(a.identityId)));
			await setMembership(db, a, "status = 'revoked'");
			digests.push(await digest(a.entry));
			await turnOff(db, b);
			digests.push(await digest(a.entry, b.entry));
			expect(new Set(digests).size).toBe(digests.length);
		}));
}

function registerConfirmation(adopted: Run) {
	it("asks for the confirmation until an edit in the group has added a device", () =>
		adopted(async (context) => {
			const { scope, device } = context;
			const [a, b] = [await device("a", { membership: true }), await device("b")];
			const asks = async (...entries: Entry[]) =>
				(await planned(context, entries)).plan.needsUpgradeConfirmation;
			const id = (name: string) => `${scope.scopeId}-${name}`;

			expect(await asks(a.entry)).toBe(false);
			expect(await asks()).toBe(false);
			await recordEdit(context, { id: id("revoke"), action: "revoke" });
			await recordEdit(context, { id: id("other"), action: "grant", groupId: scope.otherGroup });
			await recordEdit(context, { id: id("event"), action: "grant", kind: "event" });
			// Direct grants whose effect ID was chosen to look like an edit's.
			for (const audit of [{ actorType: "admin" }, { groupId: scope.otherGroup }])
				await recordEdit(context, {
					id: id(`direct-${Object.keys(audit)[0]}`),
					action: "grant",
					audit,
				});
			expect(await asks(a.entry, b.entry)).toBe(true);
			await recordEdit(context, { id: id("grant"), action: "grant" });
			expect(await asks(a.entry, b.entry)).toBe(false);
		}));
}

function registerRefusals(adopted: Run) {
	it("refuses an edit based on another revision", () =>
		adopted(async (context) => {
			for (const revision of [2, 4])
				expect(await plan(context, [], { revision })).toEqual(
					refused("audience_revision_conflict"),
				);
		}));

	it("makes a new entry name the ownership record the device has now", () =>
		adopted(async (context) => {
			const { db, device } = context;
			const a = await device("a", { membership: true });
			const withoutRecord = { ...a.entry, ownershipBindingId: null };
			const changed = refused("audience_evidence_incomplete", {
				problem: "device_changed",
				subjectId: a.deviceId,
			});
			expect(await plan(context, [withoutRecord])).toEqual(changed);

			// Stored before the device had a record, and kept as it is.
			await storeEntry(context, withoutRecord);
			expect((await planned(context, [withoutRecord])).plan.unchanged).toEqual([a.deviceId]);
			expect((await planned(context, [a.entry])).plan.unchanged).toEqual([a.deviceId]);

			await setEnrollment(db, a.deviceId, "fingerprint = ?", "f".repeat(64));
			expect(await plan(context, [withoutRecord])).toEqual(changed);
		}));

	it("names the device that has no ownership record, and does not read it as no access", () =>
		adopted(async (context) => {
			const { device } = context;
			const a = await device("a", { membership: true });
			const b = await device("b", { identityId: a.identityId, omitBinding: true });
			expect(await plan(context, [identity(a.identityId)])).toEqual(
				refused("audience_evidence_incomplete", {
					problem: "ownership_unverified",
					subjectId: b.deviceId,
				}),
			);
		}));
}

function registerInvalidEdits(adopted: Run) {
	const device = (change: object) =>
		({
			kind: "device",
			deviceId: "a",
			keyFingerprint: "a".repeat(64),
			ownershipBindingId: null,
			...change,
		}) as Entry;
	it.each<[string, Entries, object?]>([
		["the same subject twice", [identity("a"), identity("a")]],
		["a blank ID", [team(" ")]],
		["an ID that is too long to store", [team("a".repeat(257))]],
		["a fingerprint in another form", [device({ keyFingerprint: "A".repeat(64) })]],
		["a blank ownership record", [device({ ownershipBindingId: "" })]],
		["revision 0", [], { revision: 0 }],
		["a fractional revision", [], { revision: 1.5 }],
		["a blank group", [], { groupId: "" }],
		["a blank Space", [], { scopeId: "" }],
	])("refuses %s", (_name, entries, change) =>
		adopted(async (context) => {
			expect(await plan(context, entries, change)).toEqual(refused("audience_invalid"));
		}),
	);
}

export const manyRows = (count: number) =>
	`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count})`;

const tooLarge = refused("audience_too_large");

function registerLimits(adopted: Run) {
	it("refuses more entries or Teams than one edit may hold", () =>
		adopted(async (context) => {
			const list = (count: number, make: (id: string) => Entry) =>
				Array.from({ length: count }, (_, index) => make(`${context.db.prefix}-${index}`));
			expect(await plan(context, list(AUDIENCE_LIMITS.entries + 1, identity))).toEqual(tooLarge);
			expect(await plan(context, list(AUDIENCE_LIMITS.teams + 1, team))).toEqual(tooLarge);
			expect(await plan(context, list(AUDIENCE_LIMITS.teams, team))).toMatchObject({
				problem: "team_unavailable",
			});
		}));

	it("refuses a group with too many devices", () =>
		adopted(async (context) => {
			const { db, scope, device } = context;
			await db.query(
				`INSERT INTO enrolled_devices (group_id, device_id, public_key, fingerprint, created_at)
				 ${manyRows(AUDIENCE_LIMITS.devices)}
				 SELECT ?, ? || i, ? || i, 'fingerprint', 'then' FROM n`,
				scope.groupId,
				`${scope.groupId}-many-`,
				`${scope.groupId}-key-`,
			);
			expect(await plan(context, [])).toHaveProperty("plan");
			await device("one-more");
			expect(await plan(context, [])).toEqual(tooLarge);
			expect(await readSpaceAudience(audienceBackend(db), scope)).toEqual(tooLarge);
		}));
}

function registerChangedGroup(adopted: Run) {
	it("does not use evidence read after the group's state changed", () =>
		adopted(async ({ db, scope }) => {
			const backend = audienceBackend(db);
			const readBatch = async <T>(statements: AuthLinkStatement[]) =>
				((await backend.readBatch<{ rows?: string }>(statements)) as { rows?: string }[][]).map(
					(rows) =>
						statements.length === 1
							? rows
							: rows.map((row) => ({
									...row,
									...(row.rows && { rows: row.rows.replace('"adopted"', '"frozen"') }),
								})),
				) as T[][];
			expect(await readSpaceAudience({ ...backend, readBatch }, scope)).toEqual(
				refused("audience_unavailable"),
			);
		}));
}

function registerSizeLimits(adopted: Run) {
	it("counts the devices again in the read that a write pins", () =>
		adopted(async (context) => {
			const { db, scope, device } = context;
			await db.query(
				`INSERT INTO enrolled_devices (group_id, device_id, public_key, fingerprint, created_at)
				 ${manyRows(AUDIENCE_LIMITS.devices)}
				 SELECT ?, ? || i, ? || i, 'fingerprint', 'then' FROM n`,
				scope.groupId,
				`${scope.groupId}-many-`,
				`${scope.groupId}-key-`,
			);
			const backend = audienceBackend(db);
			const { groupId, scopeId } = scope;
			const readBatch = async <T>(statements: AuthLinkStatement[]) => {
				const rows = await backend.readBatch<T>(statements);
				await device("one-more");
				return rows;
			};
			const edit = { groupId, scopeId, revision: 3, entries: [] };
			expect(
				await planSpaceAudience({ ...backend, readBatch: once(readBatch, backend) }, edit),
			).toEqual(tooLarge);
		}));
}

const TEAM_MEMBERS = ["coordinator_team_members (team_id, identity_id)", "team, name || i"];
/** The first is over the limit of 1.5 MB. The test backend can't return the others at all. */
const TEAM_LISTS: [string, number, string[]][] = [
	["members", 8_000, TEAM_MEMBERS],
	["members", 12_000, TEAM_MEMBERS],
	[
		"device choices",
		8_000,
		[
			`coordinator_team_device_choices
			 (team_id, device_id, ownership_binding_id, key_fingerprint, decision)`,
			`team, name || i, 'binding', '${"a".repeat(64)}', 'excluded'`,
		],
	],
	[
		"removed members",
		8_000,
		[
			"coordinator_team_member_removals (group_id, team_id, identity_id, removed_at)",
			"grp, team, name || i, 'then'",
		],
	],
];

function registerValueLimits(adopted: Run) {
	it("refuses a group whose devices don't fit in one value, before reading them", () =>
		adopted(async (context) => {
			const { db, device } = context;
			const { deviceId } = await device("a");
			await setEnrollment(db, deviceId, "key_id = NULL, public_key = hex(zeroblob(1100000))");
			expect(await plan(context, [])).toEqual(tooLarge);
		}));

	it.each(TEAM_LISTS)("refuses a Team whose %s don't fit in one value (%i)", (_name, count, sql) =>
		adopted(async (context) => {
			const { db, scope, device } = context;
			const teamId = await context.team(await device("a"));
			const [target, columns] = sql;
			await db.query(
				`INSERT INTO ${target} ${manyRows(count)}
				 SELECT ${columns} FROM n, (SELECT ? AS team, ? AS name, ? AS grp)`,
				teamId,
				"m".repeat(200),
				scope.groupId,
			);
			expect(await plan(context, [team(teamId)])).toEqual(tooLarge);
			await storeEntry(context, team(teamId));
			expect(await readSpaceAudience(audienceBackend(db), scope)).toMatchObject({
				entries: [team(teamId)],
				needsReview: null,
				reviewProblem: { problem: "team_unavailable", subjectId: teamId },
			});
		}),
	);

	it("refuses when the devices removed from the group don't fit in one value", () =>
		adopted(async (context) => {
			const { db, scope } = context;
			await db.query(
				`INSERT INTO coordinator_device_removals
				 (removal_id, group_id, device_id, public_key, fingerprint, key_id, removed_at)
				 ${manyRows(10_000)}
				 SELECT ? || i, ?, ? || i, 'key', 'fingerprint', NULL, 'then' FROM n`,
				`${scope.groupId}-removed-`,
				scope.groupId,
				`${scope.groupId}-${"r".repeat(200)}`,
			);
			expect(await plan(context, [])).toEqual(tooLarge);
		}));
}

function registerChangeLimit(adopted: Run) {
	it("refuses too many membership changes", () =>
		adopted(async (context) => {
			const { db, scope } = context;
			const rows = manyRows(AUDIENCE_LIMITS.changes + 1);
			const name = `${scope.groupId}-blocked-`;
			await db.query(
				`INSERT INTO coordinator_scope_memberships (scope_id, device_id, membership_epoch, updated_at)
				 ${rows} SELECT ?, ? || i, 2, 'then' FROM n`,
				scope.scopeId,
				name,
			);
			await db.query(
				`INSERT INTO coordinator_device_removals
				 (removal_id, group_id, device_id, public_key, fingerprint, key_id, removed_at)
				 ${rows} SELECT ? || i, ?, ? || i, 'key', 'fingerprint', NULL, 'then' FROM n`,
				name,
				scope.groupId,
				name,
			);
			expect(await plan(context, [])).toEqual(tooLarge);
			await setMembership(db, { deviceId: `${name}1` } as Device, "status = 'revoked'");
			const { plan: allowed } = await planned(context, []);
			expect(allowed.loses).toHaveLength(AUDIENCE_LIMITS.changes);
		}));
}

type Change = (context: AudienceContext, target: { a: Device; teamId: string }) => Promise<unknown>;
export const CHANGES: [string, Change][] = [
	["a membership", ({ db }, { a }) => setMembership(db, a, "status = 'revoked'")],
	["a new member", ({ device }) => device("late", { membership: true })],
	["an enrollment", ({ db }, { a }) => turnOff(db, a)],
	["a denial", (context, { a }) => denySpace(context, a)],
	[
		"a Team denial",
		({ db, scope }, { a, teamId }) => deny(db, scope, teamId, { ...a, deviceId: "late" }),
	],
	["a preserved veto", (context, { a, teamId }) => vetoSpace(context, teamId, a)],
	["the stored audience", (context) => storeEntry(context, identity("late"))],
	[
		"the revision",
		({ db, scope }) =>
			db.query(
				"UPDATE coordinator_managed_scopes SET revision = 4 WHERE scope_id = ?",
				scope.scopeId,
			),
	],
	[
		"the Space",
		({ db, scope }) =>
			db.query(
				"UPDATE coordinator_scopes SET membership_epoch = 9 WHERE scope_id = ?",
				scope.scopeId,
			),
	],
	[
		"a Team member",
		({ db }, { teamId }) =>
			db.query("INSERT INTO coordinator_team_members VALUES (?, 'late')", teamId),
	],
	[
		"the group's first addition",
		(context) => recordEdit(context, { id: `${context.scope.scopeId}-late`, action: "grant" }),
	],
];

function registerGuards(adopted: Run) {
	it.each(CHANGES)("stops a write after a change to %s", (_name, change) =>
		adopted(async (context) => {
			const { db } = context;
			const a = await context.device("a", { membership: true });
			const teamId = await context.team(a);
			const { guards } = await planned(context, [a.entry, team(teamId)]);
			const check = () => audienceBackend(db).readBatch([...guards]);
			await expect(check()).resolves.toHaveLength(guards.length);

			await change(context, { a, teamId });

			await expect(check()).rejects.toSatisfy(isSnapshotChanged);
		}),
	);
}

/** The rules that both stores share. */
export function registerSpaceAudiencePlanTests(
	withFixture: (use: (db: AudienceFixture) => Promise<void>) => Promise<void>,
) {
	const run = audienceRun(withFixture, 60_000);
	const adopted: Run = (test) =>
		run(async (context) => {
			await adoptSpace(context);
			await test(context);
		});
	describe("read", () => {
		registerReads(adopted);
		registerUnavailable(run, adopted);
		registerChangedGroup(adopted);
	});
	describe("plan", () => {
		registerPlans(adopted);
		registerDenials(adopted);
		registerDigest(adopted);
	});
	describe("upgrade confirmation", () => registerConfirmation(adopted));
	describe("refusals", () => {
		registerRefusals(adopted);
		registerInvalidEdits(adopted);
	});
	describe("limits", () => {
		registerLimits(adopted);
		registerSizeLimits(adopted);
		registerValueLimits(adopted);
		registerChangeLimit(adopted);
	});
	describe("guards", () => registerGuards(adopted));
}
