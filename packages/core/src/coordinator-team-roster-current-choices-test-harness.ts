import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { expect } from "vitest";
import { ed25519KeyIdForRevocation } from "./coordinator-ed25519-key-id-compat.js";
import { type TeamRosterContents, TeamRosterOperations } from "./coordinator-team-roster.js";
import type { teamRosterHarness } from "./coordinator-team-roster-test-harness.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";

type Test = ReturnType<typeof teamRosterHarness>;
type Batch = ConstructorParameters<typeof TeamRosterOperations>[0];
type Statement = Parameters<Batch["batch"]>[0][number];
const STALE = /^team_roster_stale_evidence$/u;
const EMPTY = {
	deviceMode: "person_all_devices",
	memberIdentityIds: [],
	deviceChoices: [],
} as const satisfies TeamRosterContents;

function member(index: number) {
	return `identity-${String(index).padStart(3, "0")}`.padEnd(256, "界");
}

async function device(index: number, groupId: string, coordinatorId: string) {
	const wire = Buffer.concat([
		Buffer.from("0000000b7373682d6564323535313900000020", "hex"),
		createHash("sha256").update(`${groupId}:${index}`).digest(),
	]);
	const publicKey = `ssh-ed25519 ${wire.toString("base64")} synthetic café`;
	const keyId = await ed25519KeyIdForRevocation(publicKey);
	if (!keyId) throw new Error("invalid synthetic fixture key");
	const identityId = member(index);
	const deviceId = `${groupId}-device-${String(index).padStart(3, "0")}`.padEnd(256, "界");
	const ownershipBindingId = `${groupId}-binding-${index}`.padEnd(256, "界");
	const keyFingerprint = fingerprintPublicKey(publicKey);
	const choice = { deviceId, ownershipBindingId, keyFingerprint, decision: "included" } as const;
	const statements: Statement[] = [
		{
			sql: `INSERT INTO enrolled_devices
			 (group_id, device_id, public_key, fingerprint, key_id, identity_id, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, 'then')`,
			values: [groupId, deviceId, publicKey, keyFingerprint, keyId, identityId],
		},
		{
			sql: `INSERT INTO coordinator_device_ownership_bindings
			 (device_id, key_id, identity_id, coordinator_id, binding_id, provenance, source_ref, bound_at)
			 VALUES (?, ?, ?, ?, ?, 'owner_enrollment', 'synthetic-source', 'then')`,
			values: [deviceId, keyId, identityId, coordinatorId, ownershipBindingId],
		},
	];
	return { statements, choice, publicKey, keyId };
}

async function world(fixture: Batch & { prefix: string }, count = 2) {
	const groupId = `${fixture.prefix}-group`;
	const otherGroupId = `${fixture.prefix}-other-group`;
	const teamId = `${fixture.prefix}-team`;
	const coordinatorId = `${fixture.prefix}-coordinator`;
	const target = { groupId, teamId, coordinatorId };
	const devices = await Promise.all(
		Array.from({ length: count }, (_, index) => device(index, groupId, coordinatorId)),
	);
	await fixture.batch([
		{
			sql: "INSERT INTO groups (group_id, created_at) VALUES (?, 'then'), (?, 'then')",
			values: [groupId, otherGroupId],
		},
		{
			sql: `INSERT INTO coordinator_team_group_bindings (team_id, group_id, bound_at, source)
			 VALUES (?, ?, 'then', 'admin')`,
			values: [teamId, groupId],
		},
		...devices.flatMap(({ statements }) => statements),
	]);
	const contents = {
		deviceMode: "reviewed_allowlist",
		memberIdentityIds: devices.map((_, index) => member(index)),
		deviceChoices: devices.map(({ choice }) => choice),
	} as const satisfies TeamRosterContents;
	return {
		target,
		otherGroupId,
		contents,
		store: new TeamRosterOperations(fixture),
		deviceAt(index: number) {
			const row = devices[index];
			if (!row) throw new Error("missing fixture device");
			return row;
		},
	};
}

// Tests run against real connections. Inject the competing write after the
// evidence read has finished and before the roster batch reaches the adapter.
function withRace(fixture: Batch, race: () => Promise<unknown>) {
	const mutationChanges: unknown[] = [];
	let writeBatches = 0;
	const store = new TeamRosterOperations({
		batch: async (statements) => {
			if (statements.every(({ read }) => read)) return fixture.batch(statements);
			writeBatches += 1;
			await race();
			const results = await fixture.batch(statements);
			for (const [index, statement] of statements.entries()) {
				if (!statement.read) {
					const result = results[index] as { meta?: { changes?: number } };
					mutationChanges.push(result.meta?.changes);
				}
			}
			return results;
		},
	});
	return {
		store,
		expectNoMutation: () => {
			expect(writeBatches).toBe(1);
			expect(mutationChanges.length).toBeGreaterThanOrEqual(5);
			expect(mutationChanges.every((changes) => changes === 0)).toBe(true);
		},
	};
}

async function changeImmutableBinding(fixture: Batch, trigger: string, ...changes: Statement[]) {
	// Deliberately simulate a binding replacement in a disposable database,
	// restoring the real definition in the same transaction as the change.
	const [definition] = (await fixture.batch([
		{
			sql: "SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = ?",
			values: [trigger],
			read: true,
		},
	])) as [{ results: [{ sql: string }] }];
	await fixture.batch([
		{ sql: `DROP TRIGGER ${trigger}`, values: [] },
		...changes,
		{ sql: definition.results[0].sql, values: [] },
	]);
}

type World = Awaited<ReturnType<typeof world>>;

function replaceStoredKeyText(
	{ target, deviceAt }: World,
	publicKey: string,
	fingerprint?: string,
) {
	const { choice, keyId } = deviceAt(1);
	const targetValues = [target.groupId, choice.deviceId];
	// The enrollment trigger requires a key ID change when text changes.
	// Reset it first to test a text change whose final stored ID stays the same.
	return [
		{
			sql: "UPDATE enrolled_devices SET key_id = '' WHERE group_id = ? AND device_id = ?",
			values: targetValues,
		},
		{
			sql: `UPDATE enrolled_devices SET public_key = ?, fingerprint = ?, key_id = ?
			 WHERE group_id = ? AND device_id = ?`,
			values: [publicKey, fingerprint ?? choice.keyFingerprint, keyId, ...targetValues],
		},
	];
}

function registerEnrollmentRaceTests(test: Test) {
	const races = {
		"an enrollment moves out of the group": ({ target, otherGroupId, deviceAt }: World) => [
			{
				sql: "UPDATE enrolled_devices SET group_id = ? WHERE group_id = ? AND device_id = ?",
				values: [otherGroupId, target.groupId, deviceAt(1).choice.deviceId],
			},
		],
		"the group is archived": ({ target }: World) => [
			{
				sql: "UPDATE groups SET archived_at = 'now' WHERE group_id = ?",
				values: [target.groupId],
			},
		],
		"stored key text changes without changing the fingerprint column": (state: World) =>
			replaceStoredKeyText(state, `${state.deviceAt(1).publicKey} new-comment`),
		"stored key text gains a NUL suffix": (state: World) =>
			replaceStoredKeyText(state, `${state.deviceAt(1).publicKey}\0suffix`),
	};
	for (const [name, change] of Object.entries(races)) {
		test(`leaves every row untouched when ${name} before the edit batch`, async ({ fixture }) => {
			const state = await world(fixture);
			const { target, contents, store, deviceAt } = state;
			await store.adopt(
				target,
				{ ...EMPTY, memberIdentityIds: ["prior-member"], deviceChoices: [deviceAt(0).choice] },
				"adopter",
			);
			const before = await store.read(target);
			const race = withRace(fixture, () => fixture.batch(change(state)));
			await expect(race.store.editWithCurrentChoices(target, 1, contents)).rejects.toThrow(STALE);
			race.expectNoMutation();
			expect(await store.read(target)).toEqual(before);
		});
	}
}

function registerBindingRaceTests(test: Test) {
	test("leaves no revision-zero header when an ownership binding changes before adoption", async ({
		fixture,
	}) => {
		const { target, contents, deviceAt, store } = await world(fixture);
		const race = withRace(fixture, () =>
			changeImmutableBinding(fixture, "coordinator_device_ownership_immutable_update", {
				sql: "UPDATE coordinator_device_ownership_bindings SET binding_id = 'rebound' WHERE device_id = ?",
				values: [deviceAt(1).choice.deviceId],
			}),
		);
		await expect(race.store.adoptWithCurrentChoices(target, contents, "adopter")).rejects.toThrow(
			STALE,
		);
		race.expectNoMutation();
		expect(await store.read(target)).toBeNull();
		await expect(store.adopt(target, EMPTY, "adopter")).resolves.toBe(1);
	});

	test("does not write to a team bound to another group after verification", async ({
		fixture,
	}) => {
		const { target, otherGroupId, contents, store } = await world(fixture);
		const race = withRace(fixture, () =>
			changeImmutableBinding(fixture, "coordinator_team_group_binding_no_update", {
				sql: "UPDATE coordinator_team_group_bindings SET group_id = ? WHERE team_id = ?",
				values: [otherGroupId, target.teamId],
			}),
		);
		await expect(race.store.adoptWithCurrentChoices(target, contents, "adopter")).rejects.toThrow(
			/^team_roster_binding_missing$/u,
		);
		race.expectNoMutation();
		expect(await store.read({ ...target, groupId: otherGroupId })).toBeNull();
	});

	test("rejects a stored canonical key change that preserves the enrollment and ledger join", async ({
		fixture,
	}) => {
		const { target, contents, deviceAt, store } = await world(fixture);
		await store.adopt(target, EMPTY, "adopter");
		const values = ["a".repeat(64), deviceAt(1).choice.deviceId];
		const race = withRace(fixture, () =>
			changeImmutableBinding(
				fixture,
				"coordinator_device_ownership_immutable_update",
				{ sql: "UPDATE enrolled_devices SET key_id = ? WHERE device_id = ?", values },
				{
					sql: "UPDATE coordinator_device_ownership_bindings SET key_id = ? WHERE device_id = ?",
					values,
				},
			),
		);
		await expect(race.store.editWithCurrentChoices(target, 1, contents)).rejects.toThrow(STALE);
		race.expectNoMutation();
		expect(await store.read(target)).toMatchObject({ ...EMPTY, revision: 1 });
	});
}

function registerRejectionTests(test: Test) {
	test("does not submit a roster mutation for a wrong pin or stale stored canonical key", async ({
		fixture,
	}) => {
		const state = await world(fixture);
		const { target, contents, deviceAt } = state;
		const store = new TeamRosterOperations({
			batch: (statements) => {
				expect(statements.every(({ read }) => read)).toBe(true);
				return fixture.batch(statements);
			},
		});
		await expect(
			store.adoptWithCurrentChoices(
				{ ...target, groupId: state.otherGroupId },
				contents,
				"adopter",
			),
		).rejects.toThrow(STALE);
		const { choice } = deviceAt(1);
		// Enrollment and ledger still join. The in-code canonical key check must reject this key.
		const wrongKey = deviceAt(0).publicKey;
		const keyFingerprint = fingerprintPublicKey(wrongKey);
		await fixture.batch(replaceStoredKeyText(state, wrongKey, keyFingerprint));
		await expect(
			store.adoptWithCurrentChoices(
				target,
				{ ...contents, deviceChoices: [{ ...choice, keyFingerprint, decision: "excluded" }] },
				"adopter",
			),
		).rejects.toThrow(STALE);
	});

	test("preserves the competing replacement when its revision advances after verification", async ({
		fixture,
	}) => {
		const { target, contents, store } = await world(fixture);
		await store.adoptWithCurrentChoices(target, contents, "adopter");
		const race = withRace(fixture, () => store.edit(target, 1, EMPTY));
		await expect(race.store.editWithCurrentChoices(target, 1, contents)).rejects.toThrow(
			/^team_roster_revision_conflict$/u,
		);
		race.expectNoMutation();
		expect(await store.read(target)).toMatchObject({ ...EMPTY, revision: 2 });
	});
}

function registerCapacityTest(test: Test) {
	test("adopts and replaces 500 verified choices and members within the per-statement D1 limits", async ({
		fixture,
	}) => {
		const { target, contents, store } = await world(fixture, 500);
		const submitted: Statement[] = [];
		const checked = new TeamRosterOperations({
			batch: (statements) => {
				submitted.push(...statements);
				return fixture.batch(statements);
			},
		});
		await expect(checked.adoptWithCurrentChoices(target, contents, "adopter")).resolves.toBe(1);
		expect(await store.read(target)).toMatchObject({ ...contents, revision: 1 });

		const replacement = {
			...contents,
			memberIdentityIds: [...contents.memberIdentityIds.slice(1), "replacement"],
			deviceChoices: contents.deviceChoices.map((choice) => ({
				...choice,
				decision: "excluded" as const,
			})),
		};
		await expect(checked.editWithCurrentChoices(target, 1, replacement)).resolves.toBe(2);
		expect(await store.read(target)).toMatchObject({
			...replacement,
			revision: 2,
			adoptedByDeviceId: "adopter",
		});
		expect(submitted.filter(({ read }) => !read)).toHaveLength(11);
		for (const { sql, values } of submitted) {
			expect(Buffer.byteLength(sql)).toBeLessThanOrEqual(100_000);
			// Stay well below D1's 100-parameter limit as the roster grows.
			expect(values.length).toBeLessThanOrEqual(8);
			for (const value of values) {
				if (typeof value === "string") expect(Buffer.byteLength(value)).toBeLessThan(2_000_000);
			}
		}
	});
}

function registerReplacementTests(test: Test) {
	test("writes only the input snapshot whose choices were verified", async ({ fixture }) => {
		const { target, contents, store, deviceAt } = await world(fixture);
		const firstChoice = deviceAt(0).choice;
		const deviceChoices = [firstChoice];
		const race = withRace(fixture, () => {
			deviceChoices.push({ ...deviceAt(1).choice, ownershipBindingId: "unverified" });
			return Promise.resolve();
		});
		await expect(
			race.store.adoptWithCurrentChoices(target, { ...contents, deviceChoices }, "adopter"),
		).resolves.toBe(1);
		expect(await store.read(target)).toMatchObject({ deviceChoices: [firstChoice] });
		await expect(store.adoptWithCurrentChoices(target, EMPTY, "other")).rejects.toThrow(
			/^team_roster_already_adopted$/u,
		);
		await expect(store.editWithCurrentChoices(target, 1, EMPTY)).resolves.toBe(2);
		expect(await store.read(target)).toMatchObject({
			...EMPTY,
			revision: 2,
			adoptedByDeviceId: "adopter",
		});
	});

	test("rolls back a verified replacement when a roster constraint fails", async ({ fixture }) => {
		const { target, contents, store, deviceAt } = await world(fixture);
		await store.adoptWithCurrentChoices(target, contents, "adopter");
		const before = await store.read(target);
		await expect(
			store.editWithCurrentChoices(target, 1, {
				...contents,
				memberIdentityIds: ["changed"],
				deviceChoices: [...contents.deviceChoices, deviceAt(0).choice],
			}),
		).rejects.toThrow(/UNIQUE constraint/u);
		expect(await store.read(target)).toEqual(before);
	});
}

function registerIncompleteWriteTests(test: Test) {
	test.for(["adopt", "edit"] as const)(
		"re-reads the committed roster after a truncated checked %s result",
		async (operation, { fixture }) => {
			const { target, contents, store } = await world(fixture);
			if (operation === "edit") await store.adopt(target, EMPTY, "adopter");
			const checked = new TeamRosterOperations({
				batch: async (statements) => {
					const committed = await fixture.batch(statements);
					if (statements.every(({ read }) => read)) return committed;
					// Lose one write result after commit, keeping the evidence and revision results.
					return committed.filter((_, index) => index !== 1);
				},
			});
			const write =
				operation === "adopt"
					? checked.adoptWithCurrentChoices(target, contents, "adopter")
					: checked.editWithCurrentChoices(target, 1, contents);
			await expect(write).rejects.toThrow(/^team_roster_incomplete$/u);
			expect(await checked.read(target)).toMatchObject({
				...contents,
				revision: operation === "adopt" ? 1 : 2,
				adoptedByDeviceId: "adopter",
			});
		},
	);
}

export function registerTeamRosterCurrentChoicesTests(test: Test): void {
	registerEnrollmentRaceTests(test);
	registerBindingRaceTests(test);
	registerRejectionTests(test);
	registerReplacementTests(test);
	registerIncompleteWriteTests(test);
	registerCapacityTest(test);
}
