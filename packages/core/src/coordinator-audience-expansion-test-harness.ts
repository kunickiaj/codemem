import { expect, it } from "vitest";
import {
	type AccessPreviewFixture,
	revoke,
	seedDevice,
	seedScope,
	snapshot,
} from "./coordinator-access-preview-test-harness.js";
import {
	type AudienceBoundary,
	type AudienceDeviceGroup,
	type AudiencePin,
	type AudienceRecovery,
	type CoordinatorAudienceEntry,
	expandCoordinatorAudience,
} from "./coordinator-audience-expansion.js";
import { planCoordinatorAudienceSnapshot } from "./coordinator-audience-snapshot.js";

type Fixture = AccessPreviewFixture;
type Scope = Awaited<ReturnType<typeof seedScope>>;
type Device = Awaited<ReturnType<typeof seedDevice>>;
type Test = (fixture: Fixture, scope: Scope, key: () => number) => Promise<void>;
type Run = (test: Test) => Promise<void>;
const UNAVAILABLE = { kind: "unavailable" };
const complete = (...deviceIds: string[]) => ({ kind: "complete", deviceIds });
const identity = (identityId: string) => ({ kind: "identity", identityId }) as const;
const team = (teamId: string) => ({ kind: "team", teamId }) as const;
const group = (ownerIdentityId: string) =>
	({ kind: "device_group", deviceGroupId: "machines", ownerIdentityId }) as const;

async function seedSupplementTables(db: Fixture) {
	// Disposable fixtures for authorities the coordinator does not yet have.
	await db.query(`CREATE TABLE IF NOT EXISTS audience_fixture_groups (
		scope_id TEXT, owner_id TEXT, device_group_id TEXT, pins TEXT,
		PRIMARY KEY (scope_id, owner_id, device_group_id))`);
	await db.query(`CREATE TABLE IF NOT EXISTS audience_fixture_recovery (
		scope_id TEXT, team_id TEXT, evidence TEXT, PRIMARY KEY (scope_id, team_id))`);
}

async function seedGroup(db: Fixture, scope: Scope, ownerIdentityId: string, pins: AudiencePin[]) {
	await db.query(
		"INSERT INTO audience_fixture_groups VALUES (?, ?, 'machines', ?)",
		scope.scopeId,
		ownerIdentityId,
		JSON.stringify(pins),
	);
}

async function seedTeam(
	db: Fixture,
	scope: Scope,
	teamId: string,
	member: Device,
	mode: "person_all_devices" | "reviewed_allowlist",
	recovery: AudienceRecovery | null,
) {
	await db.query(
		`INSERT INTO coordinator_team_group_bindings (team_id, group_id, bound_at, source)
		 VALUES (?, ?, 'then', 'admin')`,
		teamId,
		scope.groupId,
	);
	await db.query(
		`INSERT INTO coordinator_teams (team_id, revision, device_mode, adopted_by_device_id, adopted_at)
		 VALUES (?, 1, ?, ?, '2026-01-01T00:00:00.000Z')`,
		teamId,
		mode,
		member.deviceId,
	);
	await db.query("INSERT INTO coordinator_team_members VALUES (?, ?)", teamId, member.identityId);
	if (recovery)
		await db.query(
			"INSERT INTO audience_fixture_recovery VALUES (?, ?, ?)",
			scope.scopeId,
			teamId,
			JSON.stringify(recovery),
		);
}

function seedChoice(
	db: Fixture,
	teamId: string,
	pin: AudiencePin,
	decision: "included" | "excluded",
) {
	return db.query(
		"INSERT INTO coordinator_team_device_choices VALUES (?, ?, ?, ?, ?)",
		teamId,
		pin.deviceId,
		pin.ownershipBindingId,
		pin.keyFingerprint,
		decision,
	);
}

async function capture(
	db: Fixture,
	boundary: AudienceBoundary,
	audience: readonly CoordinatorAudienceEntry[],
) {
	const plan = planCoordinatorAudienceSnapshot({
		...boundary,
		teamIds: audience.flatMap((entry) => (entry.kind === "team" ? [entry.teamId] : [])),
	});
	const values = [boundary.scopeId];
	const results = await db.batch([
		...plan.statements,
		{
			sql: `SELECT owner_id, device_group_id, pins FROM audience_fixture_groups WHERE scope_id = ?`,
			values,
			read: true,
		},
		{
			sql: `SELECT team_id, evidence FROM audience_fixture_recovery WHERE scope_id = ?`,
			values,
			read: true,
		},
	]);
	const [groups, recovery] = results.slice(-2) as [
		{ results: { owner_id: string; device_group_id: string; pins: string }[] },
		{ results: { team_id: string; evidence: string }[] },
	];
	const deviceGroups: AudienceDeviceGroup[] = groups.results.map((row) => ({
		ownerIdentityId: row.owner_id,
		deviceGroupId: row.device_group_id,
		pins: JSON.parse(row.pins),
	}));
	const recoveryByTeam = new Map<string, AudienceRecovery>(
		recovery.results.map((row) => [row.team_id, JSON.parse(row.evidence)]),
	);
	return plan.decode(results.slice(0, -2), { deviceGroups, recoveryByTeam });
}

async function derive(
	db: Fixture,
	boundary: AudienceBoundary,
	audience: readonly CoordinatorAudienceEntry[],
) {
	const tables = [
		"coordinator_teams",
		"coordinator_team_members",
		"coordinator_team_device_choices",
		"coordinator_team_group_bindings",
		"coordinator_team_member_removals",
		"coordinator_device_removals",
		"audience_fixture_groups",
		"audience_fixture_recovery",
	];
	const before = await snapshot(db, tables);
	const result = await expandCoordinatorAudience(await capture(db, boundary, audience), audience);
	expect(await snapshot(db, tables)).toEqual(before);
	return result;
}

function registerIdentity(run: Run) {
	it("unions exact Identity and pinned devices without duplicates or cross-group enrollment", () =>
		run(async (db, scope, key) => {
			const a = await seedDevice(db, scope, "a", key(), { membership: true });
			const b = await seedDevice(db, scope, "b", key(), { identityId: a.identityId });
			await seedDevice(db, scope, "remote", key(), { identityId: a.identityId, otherGroup: true });
			const disabled = await seedDevice(db, scope, "disabled", key(), { identityId: a.identityId });
			await db.query(
				"UPDATE enrolled_devices SET enabled = 0 WHERE device_id = ?",
				disabled.deviceId,
			);
			const entries = [identity(a.identityId), a.entry, identity(a.identityId)];
			expect(await derive(db, scope, entries)).toEqual(complete(a.deviceId, b.deviceId));
			expect(await derive(db, { ...scope, groupId: scope.otherGroup }, entries)).toEqual(
				UNAVAILABLE,
			);
			expect(await derive(db, { ...scope, coordinatorId: "foreign" }, entries)).toEqual(
				UNAVAILABLE,
			);
		}));

	it("distinguishes a known Identity with no enrolled devices here from an unknown Identity", () =>
		run(async (db, scope, key) => {
			const remote = await seedDevice(db, scope, "remote", key(), { otherGroup: true });
			expect(await derive(db, scope, [identity(remote.identityId)])).toEqual(complete());
			expect(await derive(db, scope, [identity("unknown")])).toEqual(UNAVAILABLE);
		}));

	it.each(["missing", "foreign", "conflicting", "bad key"] as const)(
		"refuses %s ownership evidence",
		(failure) =>
			run(async (db, scope, key) => {
				const a = await seedDevice(db, scope, "a", key());
				const b = await seedDevice(db, scope, "b", key(), {
					identityId: a.identityId,
					omitBinding: failure === "missing",
					coordinatorId: failure === "foreign" ? "foreign" : scope.coordinatorId,
					keyIdOverride: failure === "bad key" ? "f".repeat(64) : undefined,
				});
				if (failure === "conflicting")
					await db.query(
						"UPDATE enrolled_devices SET identity_id = 'other' WHERE device_id = ?",
						b.deviceId,
					);
				expect(await derive(db, scope, [identity(a.identityId)])).toEqual(UNAVAILABLE);
			}),
	);

	it("uses captured evidence and observes revocation only on the next snapshot", () =>
		run(async (db, scope, key) => {
			const a = await seedDevice(db, scope, "a", key());
			const audience = [identity(a.identityId)];
			const captured = await capture(db, scope, audience);
			await revoke(db, a, "ed25519_key");
			expect(await expandCoordinatorAudience(captured, audience)).toEqual(complete(a.deviceId));
			expect(await derive(db, scope, audience)).toEqual(complete());
		}));
}

function registerDeviceGroups(run: Run) {
	it("resolves the same group ID separately for each owner and supports an empty group", () =>
		run(async (db, scope, key) => {
			const a = await seedDevice(db, scope, "a", key());
			const b = await seedDevice(db, scope, "b", key());
			await seedGroup(db, scope, a.identityId, [a.entry]);
			await seedGroup(db, scope, b.identityId, []);
			expect(await derive(db, scope, [group(a.identityId), a.entry])).toEqual(complete(a.deviceId));
			expect(await derive(db, scope, [group(b.identityId)])).toEqual(complete());
			expect(await derive(db, scope, [group("unknown")])).toEqual(UNAVAILABLE);
		}));

	const pinCases: [string, { owner?: string; pin?: Partial<AudiencePin>; revoked?: boolean }][] = [
		["other owner", { owner: "different-owner" }],
		["missing enrollment", { pin: { deviceId: "missing" } }],
		["stale binding", { pin: { ownershipBindingId: "old-binding" } }],
		["stale fingerprint", { pin: { keyFingerprint: "f".repeat(64) } }],
		["revoked", { revoked: true }],
	];
	it.each(pinCases)("checks group pin evidence: %s", (_failure, { owner, pin, revoked }) =>
		run(async (db, scope, key) => {
			const device = await seedDevice(db, scope, "a", key());
			if (revoked) await revoke(db, device, "device_id");
			const ownerIdentityId = owner ?? device.identityId;
			await seedGroup(db, scope, ownerIdentityId, [{ ...device.entry, ...pin }]);
			expect(await derive(db, scope, [group(ownerIdentityId)])).toEqual(
				revoked ? complete() : UNAVAILABLE,
			);
		}),
	);
}

const VERIFIED = { kind: "verified", deniedDeviceIds: [] } as const;

function registerTeamModes(run: Run) {
	it.each(["person_all_devices", "reviewed_allowlist"] as const)(
		"uses adopted %s mode when a member enrolls a new device",
		(mode) =>
			run(async (db, scope, key) => {
				const a = await seedDevice(db, scope, "a", key());
				const teamId = `${db.prefix}-team`;
				await seedTeam(db, scope, teamId, a, mode, VERIFIED);
				await seedChoice(db, teamId, a.entry, "included");
				const b = await seedDevice(db, scope, "b", key(), { identityId: a.identityId });
				expect(await derive(db, scope, [team(teamId), team(teamId)])).toEqual(
					mode === "person_all_devices" ? complete(a.deviceId, b.deviceId) : complete(a.deviceId),
				);
			}),
	);

	it("does not reinterpret a stale exclusion as a current choice or as permission", () =>
		run(async (db, scope, key) => {
			const a = await seedDevice(db, scope, "a", key());
			const teamId = `${db.prefix}-team`;
			await seedTeam(db, scope, teamId, a, "person_all_devices", VERIFIED);
			await seedChoice(db, teamId, { ...a.entry, ownershipBindingId: "stale" }, "excluded");
			expect(await derive(db, scope, [team(teamId)])).toEqual(UNAVAILABLE);
		}));

	it("does not turn a missing included enrollment into a complete empty Team", () =>
		run(async (db, scope, key) => {
			const a = await seedDevice(db, scope, "a", key());
			const teamId = `${db.prefix}-team`;
			await seedTeam(db, scope, teamId, a, "reviewed_allowlist", VERIFIED);
			await seedChoice(db, teamId, { ...a.entry, deviceId: "missing" }, "included");
			expect(await derive(db, scope, [team(teamId)])).toEqual(UNAVAILABLE);
		}));
}

function registerMalformedRecovery(run: Run) {
	it.each([{}, { deniedDeviceIds: null }, { deniedDeviceIds: "invalid" }])(
		"refuses malformed recovery denials (%j)",
		(denials) =>
			run(async (db, scope, key) => {
				const a = await seedDevice(db, scope, "a", key());
				const teamId = `${db.prefix}-team`;
				await seedTeam(db, scope, teamId, a, "person_all_devices", null);
				await db.query(
					"INSERT INTO audience_fixture_recovery VALUES (?, ?, ?)",
					scope.scopeId,
					teamId,
					JSON.stringify({ kind: "verified", ...denials }),
				);
				expect(await derive(db, scope, [team(teamId), a.entry])).toEqual(UNAVAILABLE);
			}),
	);
}

function registerTeamNegatives(run: Run) {
	it.each([null, { kind: "held" }] as const)(
		"distinguishes unavailable from held recovery (%j)",
		(recovery) =>
			run(async (db, scope, key) => {
				const a = await seedDevice(db, scope, "a", key());
				const teamId = `${db.prefix}-team`;
				await seedTeam(db, scope, teamId, a, "person_all_devices", recovery);
				expect(await derive(db, scope, [team(teamId)])).toEqual(
					recovery ? complete() : UNAVAILABLE,
				);
				expect(await derive(db, scope, [team(teamId), a.entry])).toEqual(
					recovery ? complete(a.deviceId) : UNAVAILABLE,
				);
				expect(await derive(db, scope, [team("missing")])).toEqual(UNAVAILABLE);
			}),
	);

	it("keeps removals, recovery denials, and current exclusions within their Team", () =>
		run(async (db, scope, key) => {
			const a = await seedDevice(db, scope, "a", key());
			const b = await seedDevice(db, scope, "b", key());
			const c = await seedDevice(db, scope, "c", key());
			const teamId = `${db.prefix}-team`;
			await seedTeam(db, scope, teamId, a, "person_all_devices", {
				kind: "verified",
				deniedDeviceIds: [b.deviceId],
			});
			await db.query(
				"INSERT INTO coordinator_team_members VALUES (?, ?), (?, ?)",
				teamId,
				b.identityId,
				teamId,
				c.identityId,
			);
			await seedChoice(db, teamId, c.entry, "excluded");
			await db.query(
				`INSERT INTO coordinator_team_member_removals (group_id, team_id, identity_id, removed_at)
			 VALUES (?, ?, ?, 'then')`,
				scope.groupId,
				teamId,
				a.identityId,
			);
			const other = `${teamId}-other`;
			await seedTeam(db, scope, other, a, "person_all_devices", VERIFIED);
			await db.query(
				`INSERT INTO coordinator_team_member_removals (group_id, team_id, identity_id, removed_at)
				 VALUES (?, ?, ?, 'then')`,
				scope.otherGroup,
				other,
				a.identityId,
			);
			expect(await derive(db, scope, [team(teamId)])).toEqual(complete());
			expect(
				await derive(db, scope, [team(teamId), team(other), identity(b.identityId), c.entry]),
			).toEqual(complete(a.deviceId, b.deviceId, c.deviceId));
		}));
}

export function registerAudienceExpansionTests(
	withFixture: (use: (db: Fixture) => Promise<void>) => Promise<void>,
) {
	let key = 2_000;
	const run: Run = (test) =>
		withFixture(async (db) => {
			await seedSupplementTables(db);
			await test(db, await seedScope(db), () => ++key);
		});
	registerIdentity(run);
	registerDeviceGroups(run);
	registerTeamModes(run);
	registerMalformedRecovery(run);
	registerTeamNegatives(run);
}
