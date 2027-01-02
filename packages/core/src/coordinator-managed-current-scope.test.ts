import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BetterSqliteCoordinatorStore } from "./better-sqlite-coordinator-store.js";
import type { AuthLinkStatement } from "./coordinator-auth-link.js";
import { closeGroup } from "./coordinator-group-access-gate-test-harness.js";
import { readManagedCurrentScope } from "./coordinator-managed-current-scope.js";
import {
	addHistory,
	addVeto,
	currentScopeInput,
	type ManagedCurrentScopeFixture,
	removePeer,
	revokePeer,
	seedCurrentScope,
	UNEXPECTED_TRIGGER,
} from "./coordinator-managed-current-scope-test-fixture.js";
import {
	checkPermitDrain,
	seedAllowedWindow,
} from "./coordinator-managed-transfer-drain-test-fixture.js";
import { checkCommittedWindow } from "./coordinator-managed-transfer-window-test-fixture.js";

let store: BetterSqliteCoordinatorStore;
let fixture: ManagedCurrentScopeFixture;
let peers: Awaited<ReturnType<typeof seedCurrentScope>>;

beforeEach(async () => {
	store = new BetterSqliteCoordinatorStore(":memory:");
	fixture = {
		run: async (sql, ...values) => {
			store.db.prepare(sql).run(...values);
		},
		read: (input) => store.readManagedCurrentScope(input),
	};
	peers = await seedCurrentScope(fixture);
});
afterEach(async () => store.close());

const read = () => fixture.read(currentScopeInput);
const unavailable = { kind: "unavailable" };

it("doesn't depend on whether a stored device name can be read", async () => {
	await fixture.run(
		"UPDATE enrolled_devices SET display_name = ? WHERE device_id = ?",
		"a\0b",
		"sender",
	);
	expect(await read()).toMatchObject({ kind: "current" });
});

it("rechecks SQLite permit authority at admission and blocks revision advances until the drain finishes", async () => {
	const context = await seedAllowedWindow(fixture);
	await checkPermitDrain(
		{
			readBatch: async <T>(statements: AuthLinkStatement[]) =>
				store.db
					.transaction(() =>
						statements.map(({ sql, values }) => store.db.prepare(sql).all(...values) as T[]),
					)
					.deferred(),
			run: async ({ sql, values }) => store.db.prepare(sql).run(...values).changes,
		},
		context,
	);
	expect(await read()).toMatchObject({
		kind: "current",
		authorityRevision: context.authorityRevision + 1,
	});
});

it("reads an exact committed window with its current SQLite pair and refuses temporary triggers", async () => {
	const readBatch = async <T>(statements: AuthLinkStatement[]) =>
		store.db
			.transaction(() =>
				statements.map(({ sql, values }) => store.db.prepare(sql).all(...values) as T[]),
			)
			.deferred();
	const { read } = await checkCommittedWindow(fixture, store, readBatch, {
		checkTemporaryTriggers: true,
	});
	expect(await read()).toMatchObject({ decision: "deny" });
	store.db.exec(`CREATE TEMP TRIGGER fixture_window_temp AFTER UPDATE
		ON main.coordinator_managed_transfer_windows BEGIN SELECT 1; END;`);
	expect(await read()).toBeNull();
});

it("captures exact pins and revisions with read-only statements inside one SQLite transaction", async () => {
	const prepare = store.db.prepare.bind(store.db);
	const transaction = vi.spyOn(store.db, "transaction");
	const statements = vi.spyOn(store.db, "prepare").mockImplementation((sql) => {
		expect(store.db.inTransaction).toBe(true);
		const statement = prepare(sql);
		expect(statement.readonly).toBe(true);
		return statement;
	});
	const { coordinatorId, groupId, scopeId } = currentScopeInput;
	expect(await read()).toEqual({
		kind: "current",
		scope: { coordinatorId, groupId, scopeId },
		authorityRevision: 7,
		membershipEpoch: 4,
		sender: peers.sender.pin,
		receiver: peers.receiver.pin,
	});
	expect(transaction).toHaveBeenCalledTimes(1);
	expect(statements).toHaveBeenCalledTimes(5);
});

it.each([
	["unmanaged scope", "DELETE FROM coordinator_managed_scopes WHERE scope_id = 'space'"],
	["missing schema", "DROP TABLE coordinator_preserved_scope_vetoes"],
	["foreign marker coordinator", "UPDATE coordinator_managed_scopes SET coordinator_id = 'other'"],
	["foreign marker group", "UPDATE coordinator_managed_scopes SET group_id = 'other-g'"],
	["foreign scope group", "UPDATE coordinator_scopes SET group_id = 'other-g'"],
	["non-Space boundary", "UPDATE coordinator_scopes SET kind = 'managed_project'"],
	["invalid epoch", "UPDATE coordinator_scopes SET membership_epoch = -1"],
	["malformed status", "UPDATE coordinator_scopes SET status = 'typo'"],
	["missing membership", "DELETE FROM coordinator_scope_memberships WHERE device_id = 'sender'"],
	["older membership", "UPDATE coordinator_scope_memberships SET membership_epoch = 3"],
	["foreign membership group", "UPDATE coordinator_scope_memberships SET group_id = 'other-g'"],
	["legacy unbound membership", "UPDATE coordinator_scope_memberships SET coordinator_id = NULL"],
	["foreign enrollment", "UPDATE enrolled_devices SET group_id = 'other-g'"],
	["different owner label", "UPDATE enrolled_devices SET identity_id = 'another-owner'"],
	["different stored key ID", "UPDATE enrolled_devices SET key_id = ''"],
	["different fingerprint", `UPDATE enrolled_devices SET fingerprint = '${"1".repeat(64)}'`],
	["invalid enabled flag", "UPDATE enrolled_devices SET enabled = 2"],
	["unsupported schema trigger", UNEXPECTED_TRIGGER],
	[
		"unsupported temporary trigger",
		UNEXPECTED_TRIGGER.replace("CREATE TRIGGER", "CREATE TEMP TRIGGER"),
	],
])("returns unavailable for %s", async (_name, statement) => {
	await fixture.run(statement);
	expect(await read()).toEqual(unavailable);
});

// The Space and the receiver are at epoch 4. A cell starts with the sender's membership at `number`.
const CURRENT = { kind: "current" };
const ENDED = { kind: "denied", reason: "membership_revoked" };
const CELLS = [
	["below", 3, "active", unavailable],
	["below", 3, "ended", ENDED],
	["below", 3, "turned off and on", unavailable],
	["equal", 4, "active", CURRENT],
	["equal", 4, "ended", ENDED],
	["equal", 4, "turned off and on", CURRENT],
	["above", 5, "active", CURRENT],
	["above", 5, "ended", ENDED],
	["above", 5, "turned off and on", CURRENT],
] as const;

describe.each(["open", "adopted"] as const)("in an %s group", (group) => {
	it.each(CELLS)("reads a membership %s the Space's epoch (%i), %s", async (...cell) => {
		const [, number, state, expected] = cell;
		const { deviceId } = peers.sender.pin;
		const epoch = "UPDATE coordinator_scope_memberships SET membership_epoch = ?";
		await fixture.run(`${epoch} WHERE device_id = ?`, number, deviceId);
		if (state === "ended") {
			const end = "UPDATE coordinator_scope_memberships SET status = 'revoked'";
			await fixture.run(`${end} WHERE device_id = ?`, deviceId);
		}
		// Turned on while the group is open, which is the only way it can be on again today.
		if (state === "turned off and on") {
			await store.setDeviceEnabled("g", deviceId, false);
			expect(await store.setDeviceEnabled("g", deviceId, true)).toBe(true);
		}
		if (group === "adopted") {
			await closeGroup(fixture.run, "g", "adopted", currentScopeInput.coordinatorId);
		}

		expect(await read()).toMatchObject(expected);
	});
});

it("reads a device that an admin granted above the Space's epoch before it was managed", async () => {
	const { coordinatorId, groupId, scopeId } = currentScopeInput;
	await fixture.run("DELETE FROM coordinator_managed_scopes WHERE scope_id = 'space'");
	const { deviceId } = peers.sender.pin;
	const granted = { scopeId, groupId, coordinatorId, deviceId, membershipEpoch: 5 };
	expect(await store.grantScopeMembership({ ...granted, effectId: "grant" })).toMatchObject({
		status: "active",
		membership_epoch: 5,
	});
	const manage = "INSERT INTO coordinator_managed_scopes VALUES ('space', ?, 'g', 7)";
	await fixture.run(manage, coordinatorId);

	expect(await read()).toMatchObject({ kind: "current", membershipEpoch: 4 });
});

it.each([
	["space_inactive", "UPDATE coordinator_scopes SET status = 'removed'"],
	["group_archived", "UPDATE groups SET archived_at = '2026-12-14'"],
	["enrollment_disabled", "UPDATE enrolled_devices SET enabled = 0 WHERE device_id = 'sender'"],
	[
		"membership_revoked",
		"UPDATE coordinator_scope_memberships SET status = 'revoked', membership_epoch = 5 WHERE device_id = 'receiver'",
	],
])("distinguishes an explicit %s from incomplete evidence", async (reason, statement) => {
	await fixture.run(statement);
	expect(await read()).toEqual({ kind: "denied", reason });
});

it.each(["device_id", "ed25519_key"] as const)(
	"denies global revocation by %s",
	async (subject) => {
		await revokePeer(fixture, subject);
		expect(await read()).toEqual({ kind: "denied", reason: "device_revoked" });
	},
);

it("denies a removal only in its own group", async () => {
	await removePeer(fixture, "other-g");
	expect(await read()).toMatchObject({ kind: "current" });
	await removePeer(fixture, "g");
	expect(await read()).toEqual({ kind: "denied", reason: "device_removed" });
});

it("does not use an enrollment's owner label as a substitute for the ownership binding", async () => {
	await fixture.run("DROP TRIGGER coordinator_device_ownership_immutable_delete");
	await fixture.run("DELETE FROM coordinator_device_ownership_bindings WHERE device_id = 'sender'");
	expect(await read()).toEqual(unavailable);
});

it("returns unavailable when an exact enrollment is missing", async () => {
	await fixture.run("DROP TRIGGER enrolled_devices_removal_delete");
	await fixture.run("DELETE FROM enrolled_devices WHERE device_id = 'sender'");
	expect(await read()).toEqual(unavailable);
});

it("recomputes the key ID instead of trusting an enrollment's stored key ID", async () => {
	await fixture.run("DROP TRIGGER enrolled_devices_key_id_stale");
	await fixture.run(
		"UPDATE enrolled_devices SET public_key = ?, fingerprint = ? WHERE device_id = 'sender'",
		peers.receiver.publicKey,
		peers.receiver.pin.fingerprint,
	);
	expect(await read()).toEqual(unavailable);
});

it.each(["sender", "receiver"])(
	"applies the preserved veto for the %s in either direction",
	async (deviceId) => {
		await addHistory(fixture, deviceId);
		expect(await read()).toMatchObject({ kind: "current" });
		await addVeto(fixture, { deviceId, scopeId: "other-space" });
		expect(await read()).toMatchObject({ kind: "current" });
		await addVeto(fixture, { deviceId });
		expect(await read()).toEqual({ kind: "denied", reason: "preserved_scope_veto" });
		expect(
			await fixture.read({
				...currentScopeInput,
				senderDeviceId: "receiver",
				receiverDeviceId: "sender",
			}),
		).toEqual({ kind: "denied", reason: "preserved_scope_veto" });
	},
);

it("does not apply a veto against an unrelated device in the same Space", async () => {
	await addHistory(fixture, "unrelated");
	await addVeto(fixture, { deviceId: "unrelated" });
	expect(await read()).toMatchObject({ kind: "current" });
});

it.each([
	{ deviceId: "sender", teamId: "other-team" },
	{ deviceId: "receiver", revision: 8 },
])(
	"reports a scoped projection with inconsistent provenance as unavailable: %j",
	async (options) => {
		await addHistory(fixture, options.deviceId, options.teamId);
		await addVeto(fixture, options);
		expect(await read()).toEqual(unavailable);
		expect(await fixture.read({ ...currentScopeInput, scopeId: "other-space" })).toMatchObject({
			kind: "current",
		});
	},
);

it("returns unavailable for missing provenance even when the projection survives corrupted storage", async () => {
	await addHistory(fixture, "sender");
	await addVeto(fixture, { deviceId: "sender" });
	store.db.pragma("foreign_keys = OFF");
	await fixture.run("DELETE FROM coordinator_team_recovery_denials");
	expect(await read()).toEqual(unavailable);
});

it("requires exact inputs and a complete batch", async () => {
	expect(
		await fixture.read({ ...currentScopeInput, coordinatorId: "https://other.example.test" }),
	).toEqual(unavailable);
	expect(await fixture.read({ ...currentScopeInput, groupId: "other-g" })).toEqual(unavailable);
	expect(await fixture.read({ ...currentScopeInput, receiverDeviceId: "sender" })).toEqual(
		unavailable,
	);
	expect(await readManagedCurrentScope(undefined, currentScopeInput)).toEqual(unavailable);
	expect(await readManagedCurrentScope(async () => [[]], currentScopeInput)).toEqual(unavailable);
});
