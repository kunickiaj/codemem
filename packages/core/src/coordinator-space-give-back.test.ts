import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/vitest";
import { describe, expect, it } from "vitest";
import type { AudienceEnrollment } from "./coordinator-audience-derivation.js";
import { snapshot } from "./coordinator-audience-derivation-test-harness.js";
import { setupStore } from "./coordinator-auth-store-test-fixtures.js";
import type { SpaceEvidence } from "./coordinator-space-audience-read.js";
import {
	fixtureOf,
	withAudienceDatabase,
} from "./coordinator-space-audience-sqlite-test-fixture.js";
import { giveBackEvidence } from "./coordinator-space-endings.js";
import {
	type GiveBackEditor,
	giveBackRun,
	registerGiveBackTests,
} from "./coordinator-space-give-back-test-harness.js";
import type { CoordinatorStore } from "./coordinator-store-contract.js";
import { choice, roster } from "./coordinator-team-roster-plan-test-harness.js";

const run = giveBackRun((use) => withAudienceDatabase((fixture) => use(fixture)), 170_000);

describe("SQLite give-back", () => {
	registerGiveBackTests((use) => withAudienceDatabase((fixture) => use(fixture)));
});

it("counts only an inclusion of the device as it is now", () => {
	const now = { deviceId: "a", keyFingerprint: "key", ownershipBindingId: "binding" };
	const evidence = (choice: object) =>
		giveBackEvidence(
			{
				entries: [{ kind: "team", teamId: "t" }],
				snapshot: {
					teams: [
						{
							teamId: "t",
							removedIdentityIds: [],
							deviceChoices: [{ ...now, decision: "included", ...choice }],
						},
					],
				},
			} as unknown as SpaceEvidence,
			[],
		).notIncludedIn(now as AudienceEnrollment);
	expect(evidence({})).toEqual([]);
	for (const other of [
		{ deviceId: "b" },
		{ decision: "excluded" },
		{ keyFingerprint: "earlier" },
		{ ownershipBindingId: "earlier" },
	])
		expect(evidence(other)).toEqual(["t"]);
});

const RECEIPTS = "coordinator_scope_membership_effect_receipts";
const AUDIT = "coordinator_scope_membership_audit_log";
const MEMBERS = "coordinator_scope_memberships";
const skips = (verb: string, table: string) =>
	`BEFORE ${verb} ON ${table} BEGIN SELECT RAISE(IGNORE); END`;
const changes = (verb: string, table: string, assignment: string, key: string) =>
	`AFTER ${verb} ON ${table} BEGIN UPDATE ${table} SET ${assignment} WHERE ${key} = NEW.${key}; END`;

it.each([
	["skips the receipt", skips("INSERT", RECEIPTS)],
	["skips the audit row", skips("INSERT", AUDIT)],
	["skips the membership", skips("UPDATE", MEMBERS)],
	["raises the epoch", changes("UPDATE", MEMBERS, "membership_epoch = 9", "device_id")],
	["names another device", changes("INSERT", RECEIPTS, "device_id = 'other'", "effect_id")],
	[
		"stores another request",
		changes(
			"INSERT",
			RECEIPTS,
			"request_json = json_remove(request_json, '$.undoes')",
			"effect_id",
		),
	],
	[
		"adds another member",
		`AFTER INSERT ON ${AUDIT} BEGIN INSERT INTO ${MEMBERS}
		 (scope_id, device_id, membership_epoch, updated_at) VALUES (NEW.scope_id, 'other', 2, 'then'); END`,
	],
])("writes nothing when a trigger %s", (_what, trigger) =>
	run(async ({ db, decide, request, giveBack }) => {
		await decide("included");
		const reviewed = await request();
		await db.query(`CREATE TRIGGER changes ${trigger}`);
		const before = await snapshot(db);
		await expect(giveBack(reviewed)).rejects.toThrow("space_give_back_incomplete");
		expect(await snapshot(db)).toEqual(before);
	}),
);

const inStore = async (use: (editor: GiveBackEditor, store: CoordinatorStore) => Promise<void>) => {
	const stored = setupStore("SQLite");
	try {
		await giveBackRun(
			(test) => test(fixtureOf(stored)),
			180_000,
		)((editor) => use(editor, stored.store));
	} finally {
		await stored.store.close();
	}
};

it("gives nothing back when a device is turned on, although the Team includes it", () =>
	inStore(async ({ scope, a, decide, membership }, store) => {
		await decide("included");
		await store.setDeviceEnabled(scope.groupId, a.deviceId, false);
		await store.setDeviceEnabled(scope.groupId, a.deviceId, true);
		expect(await membership()).toEqual({ status: "revoked", epoch: 3 });
	}));

it("refuses an ordinary grant to a device that lost the Space", () =>
	inStore(async ({ scope, a, decide, membership }, store) => {
		await decide("included");
		const { groupId, scopeId } = scope;
		const grant = { effectId: "grant", groupId, scopeId, deviceId: a.deviceId };
		await expect(store.grantScopeMembership(grant)).rejects.toMatchObject({
			code: "scope_membership_managed",
		});
		expect(await membership()).toEqual({ status: "revoked", epoch: 3 });
	}));

type Status = "in" | "out" | "out for good";
type Decision = "included" | "excluded" | undefined;
const device = gen.constantFrom(0, 1);
const steps = gen.array(
	gen.record({
		kind: gen.constantFrom("decide", "decide", "revoke", "edit", "give back", "give back"),
		device,
		decision: gen.constantFrom<Decision[]>("included", "excluded", undefined),
	}),
	{ minLength: 1, maxLength: 12 },
);

/** Two devices of the Team, and what should have become of each. The first starts excluded. */
class Model {
	readonly status: Status[] = ["out", "in"];
	private readonly decisions: Decision[] = ["excluded", undefined];
	private readonly devices: GiveBackEditor["a"][];
	private revokes = 0;

	constructor(
		private readonly editor: GiveBackEditor,
		private readonly store: CoordinatorStore,
	) {
		this.devices = [editor.a, editor.b];
	}

	async decide(at: number, decision: Decision) {
		this.decisions[at] = decision;
		const deviceChoices = this.devices.flatMap((item, index) => {
			const made = this.decisions[index];
			return made ? [choice(item, made)] : [];
		});
		const result = await this.editor.edit(roster(this.devices, { deviceChoices }));
		expect(result).toMatchObject({ kind: "committed" });
		if (decision === "excluded" && this.status[at] === "in") this.status[at] = "out";
	}

	async revoke(at: number) {
		const deviceId = this.devices[at]?.deviceId ?? "";
		const effectId = `direct-${++this.revokes}`;
		const { scopeId } = this.editor.scope;
		await this.store.revokeScopeMembership({ effectId, scopeId, deviceId, actorType: "admin" });
		this.status[at] = "out for good";
	}

	async editAudience() {
		expect(await this.editor.editAudience()).toMatchObject({ kind: "committed" });
		for (const [at, value] of this.status.entries())
			if (value === "out") this.status[at] = "out for good";
	}

	async giveBack() {
		const returns = [0, 1].filter(
			(at) => this.status[at] === "out" && this.decisions[at] === "included",
		);
		const deviceIds = returns.map((at) => this.devices[at]?.deviceId ?? "");
		const plan = await this.editor.preview();
		expect(plan.devices.map(({ deviceId }) => deviceId)).toEqual(deviceIds);
		if (deviceIds.length > 0)
			expect(await this.editor.giveBack({ deviceIds })).toMatchObject({ kind: "committed" });
		for (const at of returns) this.status[at] = "in";
	}

	async check() {
		const { scopeId } = this.editor.scope;
		const members = await this.store.listScopeMemberships(scopeId, true);
		const active = this.devices.map(({ deviceId }) =>
			members.some((row) => row.device_id === deviceId && row.status === "active"),
		);
		expect(active).toEqual(this.status.map((value) => value === "in"));
	}
}

const followsTheModel = property(steps, (sequence) =>
	inStore(async (editor, store) => {
		const model = new Model(editor, store);
		await model.decide(0, "excluded");
		for (const step of sequence) {
			if (step.kind === "decide") await model.decide(step.device, step.decision);
			if (step.kind === "revoke") await model.revoke(step.device);
			if (step.kind === "edit") await model.editAudience();
			if (step.kind === "give back") await model.giveBack();
			await model.check();
		}
	}),
);

// 40 sequences in four tests, so that a slow runner doesn't push one test past its time limit.
for (const part of [1, 2, 3, 4])
	propTest(
		`gives the Space back only after a Team's decision that was undone, whatever happened before (${part} of 4)`,
		{ maxRuns: 10, failureDir: ".tmp/tear-failures" },
		followsTheModel,
	);
