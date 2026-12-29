import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/vitest";
import { describe, expect, it } from "vitest";
import {
	addSpace,
	audienceRun,
	identity,
	setEnrollment,
	setMembership,
	snapshot,
	team,
	turnOff,
} from "./coordinator-audience-derivation-test-harness.js";
import { setupStore } from "./coordinator-auth-store-test-fixtures.js";
import { commitSpaceAudience } from "./coordinator-space-audience-commit.js";
import {
	type Editor,
	editorRun,
	expectNothingWritten,
	registerSpaceAudienceCommitTests,
	reviewed,
	writeMemberships,
} from "./coordinator-space-audience-commit-test-harness.js";
import { denySpace } from "./coordinator-space-audience-plan-test-harness.js";
import {
	fixtureOf,
	withAudienceDatabase,
} from "./coordinator-space-audience-sqlite-test-fixture.js";

const run = editorRun(
	audienceRun((use) => withAudienceDatabase((fixture) => use(fixture)), 90_000),
);

describe("SQLite Space audience commit", () => {
	registerSpaceAudienceCommitTests((use) => withAudienceDatabase((fixture) => use(fixture)));

	it.each([
		["coordinator_scope_membership_effect_receipts", "INSERT"],
		["coordinator_scope_membership_audit_log", "INSERT"],
		["coordinator_scope_memberships", "INSERT"],
		["coordinator_scope_memberships", "UPDATE"],
	])("writes nothing when a trigger on %s skips an %s", (table, verb) =>
		run(async ({ db, device, edit }) => {
			const [lost, gained] = [await device("a", { membership: true }), await device("b")];
			await db.query(
				`CREATE TRIGGER skips BEFORE ${verb} ON ${table} BEGIN SELECT RAISE(IGNORE); END`,
			);
			const before = await snapshot(db);
			await expect(edit([gained.entry])).rejects.toThrow("space_audience_commit_incomplete");
			expect(await snapshot(db)).toEqual(before);
			await db.query("DROP TRIGGER skips");
			expect(await edit([gained.entry])).toMatchObject({ loses: [lost.deviceId] });
		}),
	);
});

/**
 * An ownership record never changes, so no release brings these about. The digest covers them all
 * the same. `other` belongs to somebody else on the Team.
 */
const GAIN_CHANGES: [
	string,
	(
		editor: Pick<Editor, "db" | "device">,
		devices: { readonly gained: Device; readonly other: Device },
	) => Promise<unknown>,
][] = [
	[
		"has another key",
		async ({ db, device }, { gained }) => {
			const spare = await device("spare", { otherGroup: true, omitBinding: true });
			const { publicKey, keyId, entry } = spare;
			const keys = [publicKey, entry.keyFingerprint, keyId];
			const columns = "public_key = ?, fingerprint = ?, key_id = ?";
			await setEnrollment(db, gained.deviceId, columns, ...keys);
			await setOwnership(db, gained, "key_id = ?", keyId);
		},
	],
	[
		"belongs to another person",
		async ({ db }, { gained, other }) => {
			await setEnrollment(db, gained.deviceId, "identity_id = ?", other.identityId);
			await setOwnership(db, gained, "identity_id = ?", other.identityId);
		},
	],
	[
		"has another ownership record",
		({ db }, { gained }) => setOwnership(db, gained, "binding_id = ?", "another-record"),
	],
];

const setOwnership = (db: Editor["db"], { deviceId }: Device, assignment: string, value: string) =>
	db.query(
		`UPDATE coordinator_device_ownership_bindings SET ${assignment} WHERE device_id = ?`,
		value,
		deviceId,
	);

it.each(GAIN_CHANGES)(
	"writes nothing when a device that gets access through a Team %s",
	(_name, change) =>
		run(async (editor) => {
			const { db, backend, device } = editor;
			const [gained, other] = [await device("gained"), await device("other")];
			const teamId = await editor.team(gained);
			await db.query(
				"INSERT INTO coordinator_team_members VALUES (?, ?)",
				teamId,
				other.identityId,
			);
			const gains = [gained.deviceId, other.deviceId];
			await db.query("DROP TRIGGER coordinator_device_ownership_immutable_update");
			const request = await reviewed(editor, [team(teamId)]);
			await change(editor, { gained, other });
			await expectNothingWritten(editor, "audience_plan_changed", () =>
				commitSpaceAudience(backend, request),
			);
			expect(await editor.edit([team(teamId)])).toMatchObject({ kind: "committed", gains });
		}),
);

it("writes nothing when the account history is added right before the write", () =>
	run(async (editor) => {
		const { db, backend, device } = editor;
		const a = await device("a");
		const request = await reviewed(editor, [a.entry]);
		const tables = [
			"coordinator_auth_account_links",
			"coordinator_auth_account_connection_history",
		];
		const batch = async (statements: Parameters<typeof backend.batch>[0]) => {
			for (const table of tables) await db.query(`CREATE TABLE IF NOT EXISTS ${table} (id TEXT)`);
			return backend.batch(statements);
		};
		const result = await commitSpaceAudience({ ...backend, batch }, request);
		expect(result).toMatchObject({ kind: "refused", reason: "audience_plan_changed" });
		const written = ["coordinator_scope_memberships", "coordinator_access_commits"];
		for (const table of written) expect(await db.query(`SELECT * FROM ${table}`)).toEqual([]);
	}));

it.each([
	["role = 'owner'"],
	["membership_epoch = membership_epoch + 1"],
	["group_id = 'elsewhere'"],
])("writes nothing when a trigger sets %s on a new membership", (assignment) =>
	run(async ({ db, device, edit }) => {
		const a = await device("a");
		await db.query(
			`CREATE TRIGGER changes AFTER INSERT ON coordinator_scope_memberships BEGIN
			 UPDATE coordinator_scope_memberships SET ${assignment} WHERE device_id = NEW.device_id; END`,
		);
		const before = await snapshot(db);
		await expect(edit([a.entry])).rejects.toThrow("space_audience_commit_incomplete");
		expect(await snapshot(db)).toEqual(before);
	}),
);

it.each([
	[
		"a receipt that names another device",
		"coordinator_scope_membership_effect_receipts",
		"UPDATE coordinator_scope_membership_effect_receipts SET device_id = 'other' WHERE effect_id = NEW.effect_id",
	],
	[
		"an audit row that names another device",
		"coordinator_scope_membership_audit_log",
		"UPDATE coordinator_scope_membership_audit_log SET device_id = 'other' WHERE effect_id = NEW.effect_id",
	],
	[
		"one more member",
		"coordinator_scope_membership_audit_log",
		"INSERT INTO coordinator_scope_memberships (scope_id, device_id, membership_epoch, updated_at) VALUES (NEW.scope_id, 'other', 2, 'then')",
	],
])("writes nothing when a trigger leaves %s", (_name, table, statement) =>
	run(async ({ db, device, edit }) => {
		const a = await device("a");
		await db.query(`CREATE TRIGGER changes AFTER INSERT ON ${table} BEGIN ${statement}; END`);
		const before = await snapshot(db);
		await expect(edit([a.entry])).rejects.toThrow("space_audience_commit_incomplete");
		expect(await snapshot(db)).toEqual(before);
	}),
);

it.each([
	["leaves the reasons out", "json_remove(request_json, '$.reasons')"],
	["stores another reason", "json_set(request_json, '$.reasons', json('[1]'))"],
	["leaves the revision out", "json_remove(request_json, '$.audienceRevision')"],
	["stores a later revision", "json_set(request_json, '$.audienceRevision', 5)"],
	["stores the revision as text", "json_set(request_json, '$.audienceRevision', '4')"],
	["stores the revision as a fraction", "json_set(request_json, '$.audienceRevision', 4.0)"],
	["adds a second revision", `rtrim(request_json, '}') || ',"audienceRevision":9}'`],
])("writes nothing when a trigger %s", (_name, request) =>
	run(async ({ db, device, edit }) => {
		await device("a", { membership: true });
		await db.query(
			`CREATE TRIGGER changes AFTER INSERT ON coordinator_scope_membership_effect_receipts BEGIN
			 UPDATE coordinator_scope_membership_effect_receipts SET request_json = ${request}
			  WHERE effect_id = NEW.effect_id; END`,
		);
		const before = await snapshot(db);
		await expect(edit([])).rejects.toThrow("space_audience_commit_incomplete");
		expect(await snapshot(db)).toEqual(before);
	}),
);

it("writes nothing when a trigger swaps the Spaces of two changes", () =>
	run(async (editor) => {
		const { db, scope, device } = editor;
		const [a, b] = [await device("a"), await device("b")];
		const second = await addSpace(editor, "second");
		await db.query(
			`CREATE TRIGGER swaps AFTER INSERT ON coordinator_scope_membership_effect_receipts BEGIN
			 UPDATE coordinator_scope_membership_effect_receipts
			  SET scope_id = iif(scope_id = '${second}', '${scope.scopeId}', '${second}')
			  WHERE effect_id = NEW.effect_id; END`,
		);
		const before = await snapshot(db);
		const spaces: Parameters<typeof writeMemberships>[1][1] = [
			[scope.scopeId, [a.deviceId], [], []],
			[second, [b.deviceId], [], []],
		];
		await expect(writeMemberships(editor, ["swapped", spaces])).rejects.toThrow(
			"space_audience_commit_incomplete",
		);
		expect(await snapshot(db)).toEqual(before);
	}));

const COUNT = 5;
const index = gen.int({ min: 0, max: COUNT - 1 });
const steps = gen.array(
	gen.record({
		kind: gen.constantFrom("edit", "edit", "edit", "revoke", "deny", "off"),
		target: index,
		named: gen.array(index, { maxLength: COUNT }),
		person: gen.bool(),
	}),
	{ minLength: 1, maxLength: 8 },
);

type Step = { kind: string; target: number; named: number[]; person: boolean };
type Device = Awaited<ReturnType<Editor["device"]>>;

/** Which devices should have a membership, worked out apart from the coordinator's own rules. */
class Model {
	readonly denied = new Set<string>();
	readonly off = new Set<string>();
	constructor(readonly status: Map<string, string>) {}

	edit(devices: Device[], isAllowed: (device: Device) => boolean) {
		for (const device of devices) {
			const { deviceId } = device;
			const allowed = isAllowed(device) && !this.denied.has(deviceId);
			const status = this.status.get(deviceId);
			if (status === "active" && !allowed) this.status.set(deviceId, "revoked");
			if (!status && allowed && !this.off.has(deviceId)) this.status.set(deviceId, "active");
		}
	}
}

async function takeStep(editor: Editor, model: Model, devices: Device[], step: Step) {
	const target = devices[step.target] as Device;
	const { deviceId, identityId } = target;
	switch (step.kind) {
		case "revoke":
			if (!model.status.has(deviceId)) return;
			await setMembership(editor.db, target, "status = 'revoked'");
			model.status.set(deviceId, "revoked");
			return;
		case "deny":
			if (!model.denied.has(deviceId)) await denySpace(editor, target);
			model.denied.add(deviceId);
			return;
		case "off":
			await turnOff(editor.db, target);
			model.off.add(deviceId);
			return;
		default: {
			const named = devices.filter((_device, i) => step.named.includes(i));
			const entries = named.map(({ entry }) => entry);
			const people = step.person ? [identity(identityId)] : [];
			const result = await editor.edit([...entries, ...people]);
			expect(result).toMatchObject({ kind: "committed" });
			model.edit(
				devices,
				(device) => named.includes(device) || (step.person && device.identityId === identityId),
			);
		}
	}
}

const memberStatus = async ({ db }: Editor) =>
	new Map(
		(await db.query("SELECT device_id, status FROM coordinator_scope_memberships")).map(
			(row) => Object.values(row as object) as [string, string],
		),
	);

propTest(
	"keeps the members in line with the audience through any sequence of edits and refusals",
	{ maxRuns: 60, failureDir: ".tmp/tear-failures" },
	property(gen.tuple(steps, gen.array(index, { maxLength: 3 })), ([sequence, members]) =>
		run(async (editor) => {
			const devices: Device[] = [];
			for (let i = 0; i < COUNT; i++) {
				// The first two devices belong to one person.
				const identityId = `person-${Math.max(1, i)}`;
				const membership = members.includes(i);
				devices.push(await editor.device(`d${i}`, { membership, identityId }));
			}
			const model = new Model(await memberStatus(editor));
			for (const step of sequence) {
				await takeStep(editor, model, devices, step);
				expect(await memberStatus(editor)).toEqual(model.status);
			}
		}),
	),
);

it("stores a direct revoke that comes after an edit ended the access", () => {
	const stored = setupStore("SQLite");
	return editorRun(audienceRun((use) => use(fixtureOf(stored)), 260_000))(async (editor) => {
		const [lost, kept] = [
			await editor.device("lost", { membership: true }),
			await editor.device("kept", { membership: true }),
		];
		expect(await editor.edit([kept.entry])).toMatchObject({ loses: [lost.deviceId] });
		const { scopeId } = editor.scope;
		const revoke = { effectId: "later", scopeId, deviceId: lost.deviceId, actorType: "admin" };
		expect(await stored.store.revokeScopeMembership(revoke)).toBe(true);
		const receipts = await editor.db.query<{ reasons: string | null }>(
			`SELECT json_extract(request_json, '$.reasons') AS reasons, membership_epoch AS epoch
			 FROM coordinator_scope_membership_effect_receipts
			 WHERE device_id = ? AND action = 'revoke' ORDER BY rowid`,
			lost.deviceId,
		);
		const [edited, later] = receipts as { reasons: string | null; epoch: number }[];
		expect(receipts).toHaveLength(2);
		expect(edited?.reasons).toBe("[]");
		expect(later).toEqual({ reasons: null, epoch: edited?.epoch });
	}).finally(() => stored.store.close());
});
