import { describe, expect, it } from "vitest";
import type { RefusalExport } from "./adoption-refusal-export.js";
import {
	type AudienceContext,
	type AudienceFixture,
	addSpace,
	audienceRun,
	bindTeam,
	claimDevice,
	removePerson,
	revoke,
	snapshot,
	turnOff,
} from "./coordinator-audience-derivation-test-harness.js";
import type { AuthLinkStatement } from "./coordinator-auth-link.js";
import { closeGroup } from "./coordinator-group-access-gate-test-harness.js";
import { type AdoptionCommit, commitGroupAdoption } from "./coordinator-group-adoption-commit.js";
import { previewGroupAdoption } from "./coordinator-group-adoption-read.js";
import {
	changeableGroup,
	exportedTeam,
	exportFor,
	GROUP_CHANGES,
	seedMembers,
	seedTeam,
} from "./coordinator-group-adoption-read-test-harness.js";
import { commitSpaceAudience } from "./coordinator-space-audience-commit.js";
import { commitBackend } from "./coordinator-space-audience-commit-test-harness.js";
import { planSpaceAudience, readSpaceAudience } from "./coordinator-space-audience-plan.js";
import { TeamGroupBindingOperations } from "./coordinator-team-group-bindings.js";
import { planTeamRoster, readTeamRoster } from "./coordinator-team-roster-plan.js";

type Device = Awaited<ReturnType<AudienceContext["device"]>>;
type Result = Awaited<ReturnType<typeof commitGroupAdoption>>;

export interface Adopter extends AudienceContext {
	readonly admin: Device;
	readonly backend: ReturnType<typeof commitBackend>;
	/** The request that a preview leads to. */
	review(exports?: readonly RefusalExport[]): Promise<AdoptionCommit>;
	/** Every active membership in the group's Spaces, as `[Space ID, device ID]`. */
	access(): Promise<unknown[]>;
}

type Use = (use: (fixture: AudienceFixture) => Promise<void>) => Promise<void>;
export type AdopterRun = (test: (adopter: Adopter) => Promise<void>) => Promise<void>;

export function adopterRun(use: Use, firstKey: number): AdopterRun {
	const run = audienceRun(use, firstKey);
	return (test) =>
		run(async (context) => {
			const { db, scope } = context;
			const { groupId, coordinatorId } = scope;
			const admin = await context.device("admin");
			const backend = commitBackend(db);
			await test({
				...context,
				admin,
				backend,
				async review(exports = [exportFor(context)]) {
					const request = { groupId, coordinatorId, exports };
					const preview = await previewGroupAdoption(backend, request);
					if (preview.kind === "refused") throw new Error(preview.reason);
					const signedBy = { deviceId: admin.deviceId, publicKey: admin.publicKey };
					return { ...request, digest: preview.plan.digest, signedBy };
				},
				async access() {
					const rows = (await db.query(
						`SELECT m.scope_id, m.device_id FROM coordinator_scope_memberships m
						 JOIN coordinator_scopes s ON s.scope_id = m.scope_id
						 WHERE s.group_id = ? AND m.status = 'active' ORDER BY m.scope_id, m.device_id`,
						groupId,
					)) as { scope_id: string; device_id: string }[];
					return rows.map((row) => [row.scope_id, row.device_id]);
				},
			});
		});
}

const committed = (result: Result) => {
	if (result.kind !== "committed") throw new Error(result.reason);
	return result;
};
const refused = (reason: string) => expect.objectContaining({ kind: "refused", reason });

/** Commits, expects a refusal, and checks that no table changed. */
async function expectNothingWritten(
	{ db, backend }: Adopter,
	request: AdoptionCommit,
	reason: string,
) {
	const before = await snapshot(db);
	expect(await commitGroupAdoption(backend, request)).toEqual(refused(reason));
	expect(await snapshot(db)).toEqual(before);
}

const STORED_ENDINGS = `SELECT r.device_id, r.request_json, r.membership_epoch, a.actor_type,
 a.actor_id, a.previous_status, a.status FROM coordinator_scope_membership_effect_receipts r
 JOIN coordinator_scope_membership_audit_log a ON a.effect_id = r.effect_id
 WHERE r.scope_id = ? ORDER BY r.device_id`;

function registerWholeAdoption(run: AdopterRun) {
	it("keeps the access that the preview kept, and ends the rest with its reason", () =>
		run(async (adopter) => {
			const { db, scope, admin, backend, review, access } = adopter;
			const members = await seedMembers(adopter);
			const { kept, excluded, denied, blocked, old, goneId } = members;
			const { teamId, exports } = await seedTeam(adopter, members);
			const before = await access();

			const { commitId } = committed(await commitGroupAdoption(backend, await review(exports)));

			expect(await access()).toEqual([[scope.scopeId, kept.deviceId]]);
			expect(before).toEqual(expect.arrayContaining(await access()));
			const ending = (deviceId: string, epoch: number, reason: string, teamIds: string[] = []) => ({
				device_id: deviceId,
				request_json: JSON.stringify({ commitId, adoptionReason: reason, teamIds }),
				membership_epoch: epoch,
				actor_type: "group_adoption",
				actor_id: admin.deviceId,
				previous_status: "active",
				status: "revoked",
			});
			expect(await db.query(STORED_ENDINGS, scope.scopeId)).toEqual([
				ending(excluded.deviceId, 3, "excluded", [teamId]),
				ending(denied.deviceId, 3, "refused_by_coordinator"),
				ending(blocked.deviceId, 3, "refused_by_coordinator"),
				ending(old.deviceId, 2, "membership_out_of_date"),
				ending(goneId, 3, "not_enrolled"),
			]);
		}));
}

function registerRecord(run: AdopterRun) {
	it("records who adopted the group, and which plan", () =>
		run(async (adopter) => {
			const { db, scope, admin, backend, review, device } = adopter;
			await device("a", { membership: true });
			const { commitId, plan } = committed(await commitGroupAdoption(backend, await review()));
			expect(
				await db.query(
					`SELECT state, coordinator_id, adopted_by_device_id, plan_digest
					 FROM coordinator_group_access WHERE group_id = ?`,
					scope.groupId,
				),
			).toEqual([
				{
					state: "adopted",
					coordinator_id: scope.coordinatorId,
					adopted_by_device_id: admin.deviceId,
					plan_digest: plan.digest,
				},
			]);
			expect(
				await db.query(
					`SELECT kind, subject_id, plan_digest, signed_by_device_id
					 FROM coordinator_access_commits WHERE commit_id = ?`,
					commitId,
				),
			).toEqual([
				{
					kind: "adoption",
					subject_id: scope.groupId,
					plan_digest: plan.digest,
					signed_by_device_id: admin.deviceId,
				},
			]);
		}));
}

function registerAfterwards(run: AdopterRun) {
	it("leaves a group in which an edit of the same audience changes nobody's access", () =>
		run(async (adopter) => {
			const { scope, backend, review, device } = adopter;
			const members = await seedMembers(adopter);
			const without = await device("h-no-record", { membership: true, omitBinding: true });
			const { teamId, exports } = await seedTeam(adopter, members);
			committed(await commitGroupAdoption(backend, await review(exports)));

			const audience = await readSpaceAudience(backend, scope);
			const entries = [members.kept.entry, { ...without.entry, ownershipBindingId: null }] as const;
			expect(audience).toMatchObject({ kind: "audience", revision: 1, entries });
			const edit = { groupId: scope.groupId, scopeId: scope.scopeId, revision: 1, entries };
			expect(await planSpaceAudience(backend, edit)).toMatchObject({
				plan: {
					gains: [],
					loses: [],
					unchanged: [members.kept.deviceId, without.deviceId],
					staysRemoved: [],
				},
			});
			expect(await readTeamRoster(backend, { groupId: scope.groupId, teamId })).toMatchObject({
				revision: 1,
				contents: {
					deviceMode: "reviewed_allowlist",
					memberIdentityIds: [members.kept.identityId, members.excluded.identityId],
				},
			});
		}));
}

function registerReturns(run: AdopterRun) {
	it("leaves devices whose access it ended for an admin to add back", () =>
		run(async (adopter) => {
			const { db, scope, admin, backend, review, access } = adopter;
			const members = await seedMembers(adopter);
			const { exports } = await seedTeam(adopter, members);
			committed(await commitGroupAdoption(backend, await review(exports)));
			// One had an old membership, and the other wasn't enrolled at the time.
			const enrolled = await adopter.device(members.goneId.slice(db.prefix.length + 1));
			const back = [members.old, enrolled].map(({ deviceId }) => deviceId).sort();
			const entries = [members.kept.entry, members.old.entry, enrolled.entry];

			const change = { entries, returning: back };
			const signedBy = { deviceId: admin.deviceId, publicKey: admin.publicKey };
			const edit = { groupId: scope.groupId, scopeId: scope.scopeId, revision: 1, ...change };
			const planned = await planSpaceAudience(backend, edit);
			if (!("plan" in planned)) throw new Error(planned.reason);
			const why = new Map([
				[members.old.deviceId, "membership_out_of_date"],
				[enrolled.deviceId, "not_enrolled"],
			]);
			expect(planned.plan.returning).toMatchObject(
				back.map((deviceId) => ({
					deviceId,
					recordedAs: "group_adoption",
					reasons: [{ entryKind: null, entryId: null, reason: why.get(deviceId) }],
				})),
			);
			const reviewed = { digest: planned.plan.digest, adminDevicesUpgraded: true, signedBy };
			expect(await commitSpaceAudience(backend, { ...edit, ...reviewed })).toMatchObject({
				kind: "committed",
				gains: back,
			});

			const active = [members.kept.deviceId, ...back].sort();
			expect(await access()).toEqual(active.map((deviceId) => [scope.scopeId, deviceId]));
		}));
}

function registerFrozenGroup(run: AdopterRun) {
	it("adopts a group that was left frozen, and every Space of it", () =>
		run(async (adopter) => {
			const { db, scope, backend, review, device, access } = adopter;
			const other = await addSpace(adopter, "other");
			await device("a", { membership: true });
			await closeGroup(
				(sql, ...values) => db.query(sql, ...values),
				scope.groupId,
				"frozen",
				scope.coordinatorId,
			);
			const exported = exportFor(adopter);
			const spaces = [scope.scopeId, other].map((scopeId) => ({ scopeId, refusals: [] }));
			const before = await access();

			committed(await commitGroupAdoption(backend, await review([{ ...exported, spaces }])));

			expect(await access()).toEqual(before);
			for (const scopeId of [scope.scopeId, other])
				expect(await readSpaceAudience(backend, { ...scope, scopeId })).toMatchObject({
					kind: "audience",
					revision: 1,
				});
		}));
}

function registerTeamConnection(run: AdopterRun) {
	it("adopts a group once its Team is connected, and stores what the Team refuses for good", () =>
		run(async (adopter) => {
			const { db, scope, backend, review, device, access } = adopter;
			const kept = await device("a-kept", { membership: true });
			const never = await device("never");
			const teamId = `${db.prefix}-team`;
			const records = exportedTeam(teamId, {
				group: "none",
				memberIdentityIds: [kept.identityId],
				permanentRefusals: [
					{
						deviceId: never.deviceId,
						keyFingerprint: never.entry.keyFingerprint,
						reason: "left_out_by_recovery",
					},
				],
			});
			const exports = [exportFor(adopter, [], [records])];
			await expectNothingWritten(adopter, await review(exports), "adoption_stopped");
			const before = await access();

			const all = async (statement: AuthLinkStatement) => (await db.batch([statement]))[0];
			const teams = new TeamGroupBindingOperations({ all, batch: db.batch.bind(db) });
			const { groupId } = scope;
			expect(await teams.bindTeamGroup({ teamId, groupId })).toMatchObject({ status: "created" });

			expect(await access()).toEqual(before);
			committed(await commitGroupAdoption(backend, await review(exports)));
			expect(await access()).toEqual(before);
			expect(await readTeamRoster(backend, { groupId, teamId })).toMatchObject({
				revision: 1,
				contents: { memberIdentityIds: [kept.identityId] },
			});
			expect(
				await db.query(
					"SELECT device_id FROM coordinator_team_recovery_denials WHERE team_id = ?",
					teamId,
				),
			).toEqual([{ device_id: never.deviceId }]);
		}));
}

function registerRemovedPerson(run: AdopterRun) {
	it.each([
		["on record before the adoption", true],
		["known only to an admin device", false],
	])(
		"with a removal %s, the Team keeps out the person's unreviewed device: %s",
		(_when, onRecord) =>
			run(async (adopter) => {
				const { db, scope, backend, review, device } = adopter;
				const { groupId, scopeId } = scope;
				const member = await device("a-member", { membership: true });
				const left = await device("b-left", { membership: true });
				const teamId = `${db.prefix}-team`;
				await bindTeam(db, groupId, teamId);
				if (onRecord) await removePerson(db, groupId, teamId, left.identityId);
				const records = exportedTeam(teamId, {
					memberIdentityIds: [member.identityId],
					removedIdentityIds: [left.identityId],
					choices: [{ deviceId: member.deviceId, decision: "included" }],
				});
				committed(
					await commitGroupAdoption(backend, await review([exportFor(adopter, [], [records])])),
				);

				const entries = [member.entry, left.entry, { kind: "team", teamId }] as const;
				const edit = { groupId, scopeId, revision: 1, entries };
				expect(await planSpaceAudience(backend, edit)).toMatchObject({
					plan: { gains: [], loses: onRecord ? [left.deviceId] : [] },
				});
			}),
	);
}

/** Adopts a group whose Team excludes a device without an owner, and one that isn't enrolled. */
async function adoptWithExclusions(adopter: Adopter, deviceMode: string) {
	const { db, scope, backend, review, device } = adopter;
	const { groupId } = scope;
	const member = await device("a-member", { membership: true });
	const { identityId } = member;
	const out = await device("b-out", { identityId, omitBinding: true });
	const teamId = `${db.prefix}-team`;
	await bindTeam(db, groupId, teamId);
	const records = exportedTeam(teamId, {
		deviceMode,
		memberIdentityIds: [identityId],
		choices: [
			{ deviceId: member.deviceId, decision: "included" },
			{ deviceId: out.deviceId, decision: "excluded" },
			{ deviceId: `${db.prefix}-c-later`, decision: "excluded" },
		],
	});
	committed(await commitGroupAdoption(backend, await review([exportFor(adopter, [], [records])])));

	await claimDevice(adopter, out);
	await device("c-later", { identityId });
	return { member, out, team: { groupId, teamId } };
}

function registerExclusions(run: AdopterRun) {
	it.each(["person_all_devices", "reviewed_allowlist"])(
		"keeps a device excluded that gets its owner after the adoption, with %s",
		(deviceMode) =>
			run(async (adopter) => {
				const { scope, backend } = adopter;
				const { member, team } = await adoptWithExclusions(adopter, deviceMode);

				const entries = [member.entry, { kind: "team", teamId: team.teamId }] as const;
				const edit = { groupId: scope.groupId, scopeId: scope.scopeId, revision: 1, entries };
				expect(await planSpaceAudience(backend, edit)).toMatchObject({
					plan: { gains: [], loses: [], unchanged: [member.deviceId] },
				});
			}),
	);

	it("keeps the exclusion when the Team changes to all devices, until an admin lifts it", () =>
		run(async (adopter) => {
			const { db, scope, backend } = adopter;
			const { out, team } = await adoptWithExclusions(adopter, "reviewed_allowlist");
			await db.query(
				"INSERT INTO coordinator_space_audience_entries VALUES (?, 'team', ?, NULL, NULL)",
				scope.scopeId,
				team.teamId,
			);
			const roster = await readTeamRoster(backend, team);
			if (roster.kind === "refused" || !roster.contents) throw new Error("no roster");
			const contents = { ...roster.contents, deviceMode: "person_all_devices" as const };
			expect(await planTeamRoster(backend, { ...team, revision: 1, contents })).toMatchObject({
				plan: { spaces: [{ gains: [], loses: [] }] },
			});

			const ownershipBindingId = `${out.deviceId}-later`;
			const included = { ...out.entry, ownershipBindingId, decision: "included" as const };
			const others = contents.deviceChoices.filter(({ deviceId }) => deviceId !== out.deviceId);
			const lifted = { ...contents, deviceChoices: [...others, included] };
			expect(
				await planTeamRoster(backend, { ...team, revision: 1, contents: lifted }),
			).toMatchObject({ plan: { spaces: [{ gains: [out.deviceId], loses: [] }] } });
		}));
}

function registerDenials(run: AdopterRun) {
	it("stores what an admin device refuses for good, for the Space and for the Team", () =>
		run(async (adopter) => {
			const { db, scope, admin, backend, review, device, access } = adopter;
			const members = await seedMembers(adopter);
			const { teamId, exports } = await seedTeam(adopter, members);
			const [first] = exports;
			if (!first) throw new Error("no export");
			const [lost, never] = [await device("lost", { membership: true }), await device("never")];
			const teams = [
				exportedTeam(teamId, {
					// Each device was also refused with a later key, which needs no record of its own.
					permanentRefusals: [lost, never].flatMap(({ deviceId, entry }) =>
						[entry.keyFingerprint, "f".repeat(64)].map((keyFingerprint) => ({
							deviceId,
							keyFingerprint,
							reason: "left_out_by_recovery" as const,
						})),
					),
				}),
			];
			const refusals = [lost, never].map(({ deviceId }) => ({
				deviceId,
				reason: "left_out_by_recovery" as const,
				teamId,
			}));
			const spaces = [{ scopeId: scope.scopeId, refusals }];

			const { plan } = committed(
				await commitGroupAdoption(backend, await review([{ ...first, spaces, teams }])),
			);

			expect(await access()).not.toContainEqual([scope.scopeId, lost.deviceId]);
			expect(
				await db.query(
					`SELECT device_id, recorded_by_device_id FROM coordinator_space_device_denials
					 WHERE scope_id = ? AND source = 'adoption' ORDER BY device_id`,
					scope.scopeId,
				),
			).toEqual(
				[lost, never].map(({ deviceId }) => ({
					device_id: deviceId,
					recorded_by_device_id: admin.deviceId,
				})),
			);
			expect(
				await db.query(
					`SELECT device_id, original_key_fingerprint FROM coordinator_team_recovery_denials
					 WHERE team_id = ? AND evidence_digest = ? ORDER BY device_id`,
					teamId,
					plan.digest,
				),
			).toEqual(
				[lost, never].map(({ deviceId, entry }) => ({
					device_id: deviceId,
					original_key_fingerprint: entry.keyFingerprint,
				})),
			);
		}));
}

function registerRepeatedDenial(run: AdopterRun) {
	it("adopts when two admin devices refuse the same device with different keys", () =>
		run(async (adopter) => {
			const { db, backend, review, device } = adopter;
			const { teamId, exports } = await seedTeam(adopter, await seedMembers(adopter));
			const [first] = exports;
			if (!first) throw new Error("no export");
			const { deviceId } = await device("never");
			const both = ["admin-1", "admin-2"].map((admin, index) => ({
				...first,
				deviceId: admin,
				teams: [
					exportedTeam(teamId, {
						permanentRefusals: [
							{
								deviceId,
								keyFingerprint: `${index}`.repeat(64),
								reason: "left_out_by_recovery" as const,
							},
						],
					}),
				],
			}));

			const { plan } = committed(await commitGroupAdoption(backend, await review(both)));

			expect(
				await db.query(
					`SELECT device_id FROM coordinator_team_recovery_denials
					 WHERE team_id = ? AND evidence_digest = ?`,
					teamId,
					plan.digest,
				),
			).toEqual([{ device_id: deviceId }]);
		}));
}

function registerRefusedDevices(run: AdopterRun) {
	it.each([
		"excluded",
		"person_removed",
		"no_other_access",
		"left_out_by_setup",
		"left_out_by_recovery",
	] as const)("admits no device that an admin device refuses because of %s", (reason) =>
		run(async (adopter) => {
			const { scope, backend, review, device, access } = adopter;
			const a = await device("a", { membership: true });
			const b = await device("b", { membership: true });
			const refusals = [{ deviceId: a.deviceId, reason, teamId: null }];
			committed(await commitGroupAdoption(backend, await review([exportFor(adopter, refusals)])));
			expect(await access()).toEqual([[scope.scopeId, b.deviceId]]);
		}),
	);
}

function registerConflicts(run: AdopterRun) {
	describe.each(GROUP_CHANGES)("when this has changed since the preview: %s", (_change, apply) => {
		it("writes nothing", () =>
			run(async (adopter) => {
				const group = await changeableGroup(adopter);
				const exports = [everySpace(adopter)];
				const request = await adopter.review(exports);
				await apply(group);
				await expectNothingWritten(adopter, request, "adoption_plan_changed");
			}));

		it("writes nothing when it changes right before the write", () =>
			run(async (adopter) => {
				const { db, backend, review } = adopter;
				const group = await changeableGroup(adopter);
				const request = await review([everySpace(adopter)]);
				let before: unknown;
				const batch = async (statements: AuthLinkStatement[]) => {
					await apply(group);
					before = await snapshot(db);
					return backend.batch(statements);
				};
				expect(await commitGroupAdoption({ ...backend, batch }, request)).toEqual(
					refused("adoption_plan_changed"),
				);
				expect(before).toBeDefined();
				expect(await snapshot(db)).toEqual(before);
			}));
	});

	it("writes nothing when somebody else freezes or adopts the group right before the write", () =>
		run(async (adopter) => {
			const { db, scope, backend, review, device } = adopter;
			await device("a", { membership: true });
			const request = await review();
			const batch = async (statements: AuthLinkStatement[]) => {
				await closeGroup(
					(sql, ...values) => db.query(sql, ...values),
					scope.groupId,
					"frozen",
					scope.coordinatorId,
				);
				return backend.batch(statements);
			};
			expect(await commitGroupAdoption({ ...backend, batch }, request)).toEqual(
				refused("adoption_plan_changed"),
			);
			// The next attempt finds the frozen group, and the same plan.
			committed(await commitGroupAdoption(backend, request));
			await expectNothingWritten(adopter, request, "group_already_adopted");
		}));
}

/** An export that has both Spaces of `changeableGroup`. */
const everySpace = (context: AudienceContext): RefusalExport => ({
	...exportFor(context),
	spaces: [context.scope.scopeId, `${context.scope.scopeId}-other`].map((scopeId) => ({
		scopeId,
		refusals: [],
	})),
});

function registerRefusals(run: AdopterRun) {
	it("writes nothing while something stops the adoption", () =>
		run(async (adopter) => {
			const { scope, backend, device, review } = adopter;
			const { deviceId } = await device("a", { membership: true });
			const refusals = [{ deviceId, reason: "not_reviewed", teamId: null }] as const;
			const request = await review([exportFor(adopter, refusals)]);
			await expectNothingWritten(adopter, request, "adoption_stopped");
			expect(await commitGroupAdoption(backend, request)).toMatchObject({
				stops: [{ kind: "access_undecided", scopeId: scope.scopeId, deviceId }],
			});
		}));

	it("writes nothing for exports, a coordinator ID or a key that weren't previewed", () =>
		run(async (adopter) => {
			const { deviceId } = await adopter.device("a", { membership: true });
			const request = await adopter.review();
			const refusals = [{ deviceId, reason: "excluded", teamId: null }] as const;
			const exports = [exportFor(adopter, refusals)];
			await expectNothingWritten(adopter, { ...request, exports }, "adoption_plan_changed");
			const elsewhere = { ...request, coordinatorId: null };
			await expectNothingWritten(adopter, elsewhere, "adoption_plan_changed");
			const signedBy = { ...request.signedBy, publicKey: "another" };
			await expectNothingWritten(adopter, { ...request, signedBy }, "signer_not_current");
		}));

	it.each<[string, (adopter: Adopter) => Promise<unknown>]>([
		["is turned off", ({ db, admin }) => turnOff(db, admin)],
		["is blocked", ({ db, admin }) => revoke(db, admin, "device_id")],
		["has a blocked key", ({ db, admin }) => revoke(db, admin, "ed25519_key")],
	])("writes nothing for a signer that %s", (_what, change) =>
		run(async (adopter) => {
			await change(adopter);
			await expectNothingWritten(adopter, await adopter.review(), "signer_not_current");
		}),
	);

	it("refuses an archived group, and one that was frozen for another coordinator", () =>
		run(async (adopter) => {
			const { db, scope, review } = adopter;
			const request = await review();
			const archive = (value: string) =>
				db.query(`UPDATE groups SET archived_at = ${value} WHERE group_id = ?`, scope.groupId);
			await archive("'then'");
			await expectNothingWritten(adopter, request, "group_archived");
			await archive("NULL");
			await closeGroup(
				(sql, ...values) => db.query(sql, ...values),
				scope.groupId,
				"frozen",
				"another-coordinator",
			);
			await expectNothingWritten(adopter, request, "group_frozen_for_other_coordinator");
		}));
}

export function registerGroupAdoptionCommitTests(run: AdopterRun) {
	registerWholeAdoption(run);
	registerRecord(run);
	registerAfterwards(run);
	registerReturns(run);
	registerFrozenGroup(run);
	registerTeamConnection(run);
	registerRemovedPerson(run);
	registerExclusions(run);
	registerDenials(run);
	registerRepeatedDenial(run);
	registerRefusedDevices(run);
	registerConflicts(run);
	registerRefusals(run);
}
