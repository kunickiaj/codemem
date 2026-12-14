import { describe, expect, it } from "vitest";
import {
	type AccessPreviewFixture,
	revoke,
	seedDevice,
	seedScope,
	snapshot,
} from "./coordinator-access-preview-test-harness.js";
import {
	type AudienceBoundary,
	type AudiencePin,
	type AudienceRecovery,
	type CoordinatorAudienceEntry,
	expandCoordinatorAudience,
} from "./coordinator-audience-expansion.js";
import {
	planFixtureAudienceRead,
	previewCoordinatorAudienceForTests,
} from "./coordinator-audience-plan-test-support.js";
import {
	DEVICE_GROUP_FIXTURE_SCHEMA,
	INSERT_GROUP,
	INSERT_PLACEMENT,
} from "./coordinator-device-group-test-harness.js";

type Fixture = AccessPreviewFixture;
type Scope = Awaited<ReturnType<typeof seedScope>>;
type Device = Awaited<ReturnType<typeof seedDevice>>;
type Test = (fixture: Fixture, scope: Scope, key: () => number) => Promise<void>;
type Run = (test: Test) => Promise<void>;
const UNAVAILABLE = { kind: "unavailable" };
const complete = (...deviceIds: string[]) => ({ kind: "complete", deviceIds });
const identity = (identityId: string) => ({ kind: "identity", identityId }) as const;
const team = (teamId: string) => ({ kind: "team", teamId }) as const;
const group = (ownerIdentityId: string, deviceGroupId = "machines") =>
	({ kind: "device_group", deviceGroupId, ownerIdentityId }) as const;

async function seedAudienceTables(db: Fixture) {
	for (const sql of DEVICE_GROUP_FIXTURE_SCHEMA) await db.query(sql);
	// Team recovery still has no coordinator authority in this preview.
	await db.query(`CREATE TABLE IF NOT EXISTS audience_fixture_recovery (
		scope_id TEXT, team_id TEXT, evidence TEXT, PRIMARY KEY (scope_id, team_id))`);
}

async function seedGroup(db: Fixture, ownerIdentityId: string, pins: AudiencePin[]) {
	await db.query(INSERT_GROUP, ownerIdentityId, "machines", "Machines");
	for (const pin of pins) {
		await db.query(
			INSERT_PLACEMENT,
			ownerIdentityId,
			"machines",
			pin.deviceId,
			pin.ownershipBindingId,
			pin.keyFingerprint,
		);
	}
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
	const plan = planFixtureAudienceRead(boundary, audience);
	return plan.decode(await db.batch(plan.statements));
}

const AUDIENCE_TABLES = [
	"coordinator_teams",
	"coordinator_team_members",
	"coordinator_team_device_choices",
	"coordinator_team_group_bindings",
	"coordinator_team_member_removals",
	"coordinator_device_removals",
	"coordinator_device_groups",
	"coordinator_device_group_members",
	"audience_fixture_recovery",
];

async function derive(
	db: Fixture,
	boundary: AudienceBoundary,
	audience: readonly CoordinatorAudienceEntry[],
) {
	const before = await snapshot(db, AUDIENCE_TABLES);
	const result = await expandCoordinatorAudience(await capture(db, boundary, audience), audience);
	expect(await snapshot(db, AUDIENCE_TABLES)).toEqual(before);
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
			await seedGroup(db, a.identityId, [a.entry]);
			await seedGroup(db, b.identityId, []);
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
			await seedGroup(db, ownerIdentityId, [{ ...device.entry, ...pin }]);
			expect(await derive(db, scope, [group(ownerIdentityId)])).toEqual(
				revoked ? complete() : UNAVAILABLE,
			);
		}),
	);
}

const VERIFIED = { kind: "verified", deniedDeviceIds: [] } as const;

type PlanInput = Parameters<typeof previewCoordinatorAudienceForTests>[1];
const NO_PREVIEW = { kind: "unavailable", memoryCounts: null };

async function previewPlanWithoutChanges(db: Fixture, input: PlanInput) {
	const before = await snapshot(db, AUDIENCE_TABLES);
	const batches: Parameters<Fixture["batch"]>[0][] = [];
	const outcome = await previewCoordinatorAudienceForTests(
		{
			batch(statements) {
				batches.push(statements);
				return db.batch(statements);
			},
		},
		input,
	);
	expect(batches).toHaveLength(1);
	expect(batches.flat().every(({ read, sql }) => read && /^SELECT\b/u.test(sql))).toBe(true);
	expect(await snapshot(db, AUDIENCE_TABLES)).toEqual(before);
	return outcome;
}

function registerAudiencePlanOverlap(run: Run) {
	it("compares actual live membership against one exact set from overlapping Team, Identity and group entries", () =>
		run(async (db, scope, key) => {
			const kept = await seedDevice(db, scope, "kept", key(), { membership: true });
			const lost = await seedDevice(db, scope, "lost", key(), { membership: true });
			const identityGain = await seedDevice(db, scope, "gain-a", key(), {
				identityId: kept.identityId,
			});
			const groupGain = await seedDevice(db, scope, "gain-b", key());
			await seedDevice(db, scope, "unplaced", key(), { identityId: groupGain.identityId });
			const teamGain = await seedDevice(db, scope, "gain-c", key());
			const revoked = await seedDevice(db, scope, "revoked", key(), { membership: true });
			await revoke(db, revoked, "ed25519_key");
			await db.query("INSERT INTO request_nonces VALUES (?, 'seen', 'then')", kept.deviceId);
			await seedGroup(db, groupGain.identityId, [groupGain.entry]);
			await seedGroup(db, lost.identityId, [lost.entry]);
			const teamId = `${db.prefix}-team`;
			await seedTeam(db, scope, teamId, teamGain, "reviewed_allowlist", VERIFIED);
			await seedChoice(db, teamId, teamGain.entry, "included");
			const audience = [
				group(groupGain.identityId),
				team(teamId),
				identity(kept.identityId),
				identityGain.entry,
				team(teamId),
				group(groupGain.identityId),
			];
			const gains = [identityGain.deviceId, groupGain.deviceId, teamGain.deviceId];
			expect(
				await previewPlanWithoutChanges(db, {
					...scope,
					desiredAudience: audience,
					expectedMembership: { scopeEpoch: 2, deviceIds: [lost.deviceId, kept.deviceId] },
				}),
			).toEqual({
				kind: "test_preview",
				plan: {
					boundary: {
						scopeId: scope.scopeId,
						groupId: scope.groupId,
						coordinatorId: scope.coordinatorId,
					},
					audience,
					current: { scopeEpoch: 2, deviceIds: [kept.deviceId, lost.deviceId] },
					proposedDeviceIds: [...gains, kept.deviceId],
				},
				preview: {
					kind: "preview",
					gainingDeviceIds: gains,
					losingDeviceIds: [lost.deviceId],
					deviceCounts: { current: 2, proposed: 4, gaining: 3, losing: 1 },
					memoryCounts: null,
				},
			});
		}));
}

function registerAudiencePlanEmpty(run: Run) {
	it("reports losses for an explicit empty audience and for a verified empty owner group", () =>
		run(async (db, scope, key) => {
			const a = await seedDevice(db, scope, "a", key(), { membership: true });
			await seedGroup(db, a.identityId, []);
			for (const desiredAudience of [[], [group(a.identityId)]]) {
				expect(await previewPlanWithoutChanges(db, { ...scope, desiredAudience })).toMatchObject({
					kind: "test_preview",
					plan: { proposedDeviceIds: [] },
					preview: {
						gainingDeviceIds: [],
						losingDeviceIds: [a.deviceId],
						deviceCounts: { current: 1, proposed: 0, gaining: 0, losing: 1 },
						memoryCounts: null,
					},
				});
			}
		}));
}

function registerAudiencePlanFailures(run: Run) {
	it("requires both the expected membership epoch and device set to match", () =>
		run(async (db, scope, key) => {
			const a = await seedDevice(db, scope, "a", key(), { membership: true });
			await db.query("INSERT INTO request_nonces VALUES (?, 'seen', 'then')", a.deviceId);
			for (const expectedMembership of [
				{ scopeEpoch: 1, deviceIds: [a.deviceId] },
				{ scopeEpoch: 2, deviceIds: [] },
			]) {
				expect(
					await previewPlanWithoutChanges(db, {
						...scope,
						desiredAudience: [],
						expectedMembership,
					}),
				).toEqual(NO_PREVIEW);
			}
		}));

	it("reports no diff on missing group, identity or recovery authority", () =>
		run(async (db, scope, key) => {
			const a = await seedDevice(db, scope, "a", key(), { membership: true });
			const teamId = `${db.prefix}-team`;
			await seedTeam(db, scope, teamId, a, "person_all_devices", null);
			for (const incomplete of [team(teamId), group(a.identityId), identity("unknown")]) {
				expect(
					await previewPlanWithoutChanges(db, { ...scope, desiredAudience: [a.entry, incomplete] }),
				).toEqual(NO_PREVIEW);
			}
		}));

	it("does not mistake a membership with missing enrollment for an empty baseline", () =>
		run(async (db, scope, key) => {
			await seedDevice(db, scope, "a", key(), { membership: true, otherGroup: true });
			expect(await previewPlanWithoutChanges(db, { ...scope, desiredAudience: [] })).toEqual(
				NO_PREVIEW,
			);
		}));

	it("does not treat a recovery fixture alone as an adopted Team", () =>
		run(async (db, scope, key) => {
			await seedDevice(db, scope, "a", key(), { membership: true });
			const teamId = `${db.prefix}-team`;
			await db.query(
				"INSERT INTO audience_fixture_recovery VALUES (?, ?, ?)",
				scope.scopeId,
				teamId,
				JSON.stringify(VERIFIED),
			);
			expect(
				await previewPlanWithoutChanges(db, { ...scope, desiredAudience: [team(teamId)] }),
			).toEqual(NO_PREVIEW);
		}));
}

function registerAudiencePlanGroupFailures(run: Run) {
	const cases: {
		name: string;
		device?: Parameters<typeof seedDevice>[4];
		pin?: Partial<AudiencePin>;
		wrong?: "reference_owner" | "reference_group" | "placement_owner";
		enrollmentOwner?: (current: Device) => string | null;
	}[] = [
		{ name: "wrong owner reference", wrong: "reference_owner" },
		{ name: "wrong group reference", wrong: "reference_group" },
		{ name: "placement under the wrong owner", wrong: "placement_owner" },
		{ name: "mismatched enrollment owner", enrollmentOwner: (current) => current.identityId },
		{
			name: "an unbound legacy enrollment",
			device: { omitBinding: true },
			enrollmentOwner: () => null,
		},
		{ name: "missing enrollment in the scope group", device: { otherGroup: true } },
		{ name: "missing ownership binding", device: { omitBinding: true } },
		{ name: "ownership bound to another coordinator", device: { coordinatorId: "foreign" } },
		{ name: "stale binding pin", pin: { ownershipBindingId: "old-binding" } },
		{ name: "stale key pin", pin: { keyFingerprint: "f".repeat(64) } },
	];
	it.each(cases)(
		"reports no recipient diff for a group with $name",
		({ device, pin, wrong, enrollmentOwner }) =>
			run(async (db, scope, key) => {
				const current = await seedDevice(db, scope, "current", key(), { membership: true });
				const candidate = await seedDevice(db, scope, "candidate", key(), device);
				await db.query("INSERT INTO request_nonces VALUES (?, 'seen', 'then')", current.deviceId);
				const owner = wrong === "placement_owner" ? current.identityId : candidate.identityId;
				await seedGroup(db, owner, [{ ...candidate.entry, ...pin }]);
				if (enrollmentOwner)
					await db.query(
						"UPDATE enrolled_devices SET identity_id = ? WHERE device_id = ?",
						enrollmentOwner(current),
						candidate.deviceId,
					);
				const reference = group(
					wrong === "reference_owner" ? current.identityId : owner,
					wrong === "reference_group" ? "other-machines" : undefined,
				);
				expect(
					await previewPlanWithoutChanges(db, {
						...scope,
						desiredAudience: [current.entry, reference],
					}),
				).toEqual(NO_PREVIEW);
			}),
	);
}

function registerAudiencePlanInactiveGroups(run: Run) {
	const cases: {
		name: string;
		pin?: Partial<AudiencePin>;
		omitBinding?: boolean;
		wrongOwner?: boolean;
		conflicting?: boolean;
		verified?: boolean;
	}[] = [
		{ name: "current", verified: true },
		{ name: "stale binding", pin: { ownershipBindingId: "old-binding" } },
		{ name: "stale fingerprint", pin: { keyFingerprint: "f".repeat(64) } },
		{ name: "wrong owner", wrongOwner: true },
		{ name: "missing binding", omitBinding: true },
		{ name: "conflicting enrollment", conflicting: true },
	];
	describe.each(["disabled", "device_id", "ed25519_key"] as const)("%s group device", (status) => {
		it.each(cases)("checks $name placement evidence before dropping the device", (evidence) =>
			run(async (db, scope, key) => {
				const current = await seedDevice(db, scope, "current", key(), { membership: true });
				const candidate = await seedDevice(db, scope, "candidate", key(), {
					omitBinding: evidence.omitBinding,
				});
				await db.query("INSERT INTO request_nonces VALUES (?, 'seen', 'then')", current.deviceId);
				if (status === "disabled")
					await db.query(
						"UPDATE enrolled_devices SET enabled = 0 WHERE device_id = ?",
						candidate.deviceId,
					);
				else await revoke(db, candidate, status);
				if (evidence.conflicting)
					await db.query(
						"UPDATE enrolled_devices SET identity_id = ? WHERE device_id = ?",
						current.identityId,
						candidate.deviceId,
					);
				const owner = evidence.wrongOwner ? current.identityId : candidate.identityId;
				await seedGroup(db, owner, [{ ...candidate.entry, ...evidence.pin }]);
				const outcome = await previewPlanWithoutChanges(db, {
					...scope,
					desiredAudience: [group(owner)],
				});
				if (!evidence.verified) expect(outcome).toEqual(NO_PREVIEW);
				else
					expect(outcome).toMatchObject({
						kind: "test_preview",
						plan: { proposedDeviceIds: [] },
						preview: { gainingDeviceIds: [], losingDeviceIds: [current.deviceId] },
					});
			}),
		);
	});
}

function registerAudiencePlanIncompleteBatch(run: Run) {
	it("reports no diff when the transaction result is missing a read", () =>
		run(async (db, scope, key) => {
			await seedDevice(db, scope, "a", key(), { membership: true });
			const truncated: Fixture = {
				...db,
				batch: async (statements) => (await db.batch(statements)).slice(0, -1),
			};
			expect(await previewPlanWithoutChanges(truncated, { ...scope, desiredAudience: [] })).toEqual(
				NO_PREVIEW,
			);
		}));
}

function registerAudiencePlanSnapshot(run: Run) {
	it("uses captured membership, enrollment and placements after all three change", () =>
		run(async (db, scope, key) => {
			const a = await seedDevice(db, scope, "a", key(), { membership: true });
			const b = await seedDevice(db, scope, "b", key());
			const c = await seedDevice(db, scope, "c", key(), { identityId: b.identityId });
			await seedGroup(db, b.identityId, [b.entry]);
			const input = { ...scope, desiredAudience: [group(b.identityId)] };
			let batches = 0;
			const outcome = await previewCoordinatorAudienceForTests(
				{
					async batch(statements) {
						batches++;
						const captured = await db.batch(statements);
						// Simulate changes immediately after the transaction, before decoding.
						await db.query(
							"UPDATE coordinator_scopes SET membership_epoch = 3 WHERE scope_id = ?",
							scope.scopeId,
						);
						await db.query(
							"UPDATE enrolled_devices SET enabled = 0 WHERE device_id = ?",
							b.deviceId,
						);
						await db.query(
							"DELETE FROM coordinator_device_group_members WHERE device_id = ?",
							b.deviceId,
						);
						await db.query(
							INSERT_PLACEMENT,
							b.identityId,
							"machines",
							c.deviceId,
							c.entry.ownershipBindingId,
							c.entry.keyFingerprint,
						);
						return captured;
					},
				},
				input,
			);
			expect(batches).toBe(1);
			expect(outcome).toMatchObject({
				kind: "test_preview",
				plan: {
					current: { scopeEpoch: 2, deviceIds: [a.deviceId] },
					proposedDeviceIds: [b.deviceId],
				},
				preview: { gainingDeviceIds: [b.deviceId], losingDeviceIds: [a.deviceId] },
			});
			expect(await previewPlanWithoutChanges(db, input)).toMatchObject({
				kind: "test_preview",
				plan: { current: { scopeEpoch: 3, deviceIds: [] }, proposedDeviceIds: [c.deviceId] },
			});
		}));
}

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
			await seedAudienceTables(db);
			await test(db, await seedScope(db), () => ++key);
		});
	registerIdentity(run);
	registerDeviceGroups(run);
	registerTeamModes(run);
	registerMalformedRecovery(run);
	registerTeamNegatives(run);
	describe("audience plan", () => {
		registerAudiencePlanOverlap(run);
		registerAudiencePlanEmpty(run);
		registerAudiencePlanFailures(run);
		registerAudiencePlanGroupFailures(run);
		registerAudiencePlanInactiveGroups(run);
		registerAudiencePlanIncompleteBatch(run);
		registerAudiencePlanSnapshot(run);
	});
}
