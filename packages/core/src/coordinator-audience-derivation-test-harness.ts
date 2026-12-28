import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";
import {
	type AudienceBoundary,
	type AudienceProblem,
	type CoordinatorAudienceEntry,
	deriveSpaceMembers,
} from "./coordinator-audience-derivation.js";
import { idList, planAudienceEvidence } from "./coordinator-audience-evidence.js";
import type { AuthRead } from "./coordinator-auth-read-set.js";
import type { DeviceRemovalBackend } from "./coordinator-device-removal.js";
import { ed25519KeyIdForRevocation } from "./coordinator-ed25519-key-id-compat.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";

export interface AudienceFixture extends Pick<DeviceRemovalBackend, "batch"> {
	readonly prefix: string;
	query(sql: string, ...values: (string | number | null)[]): Promise<unknown[]>;
}
type Fixture = AudienceFixture;
type Scope = Awaited<ReturnType<typeof seedScope>>;
type Device = Awaited<ReturnType<typeof seedDevice>>;
type Options = Parameters<typeof seedDevice>[4];
type Audience = readonly CoordinatorAudienceEntry[];
export interface AudienceContext {
	db: Fixture;
	scope: Scope;
	device(name: string, options?: Options): Promise<Device>;
	team(member: Device, mode?: "person_all_devices" | "reviewed_allowlist"): Promise<string>;
	/** Derives from one read, and checks that nothing was written. */
	derive(audience: Audience, boundary?: Partial<AudienceBoundary>): Promise<unknown>;
}
type Context = AudienceContext;
export type AudienceRun = (test: (context: Context) => Promise<void>) => Promise<void>;
type Run = AudienceRun;

export const identity = (identityId: string) => ({ kind: "identity", identityId }) as const;
export const team = (teamId: string) => ({ kind: "team", teamId }) as const;
const NOTHING = { gains: [], loses: [], unchanged: [], staysRemoved: [], needsReview: [] };
type Lists = { [List in keyof typeof NOTHING]?: string[] };
/** The tests of Team refusals and the property test check why a device loses its access. */
const members = (lists: Lists = {}) => ({
	kind: "complete",
	...NOTHING,
	lostAccess: expect.any(Array),
	...lists,
});
const problem = (name: AudienceProblem, subjectId: string | null = null) => ({
	kind: "unavailable",
	problem: name,
	subjectId,
});

const TABLES = [
	"groups",
	"enrolled_devices",
	"coordinator_device_ownership_bindings",
	"coordinator_device_revocations",
	"coordinator_scopes",
	"coordinator_scope_memberships",
	"coordinator_scope_membership_audit_log",
	"request_nonces",
	"coordinator_teams",
	"coordinator_team_members",
	"coordinator_team_device_choices",
	"coordinator_team_group_bindings",
	"coordinator_team_member_removals",
	"coordinator_team_recovery_denials",
	"coordinator_device_removals",
	"coordinator_scope_membership_effect_receipts",
	"coordinator_managed_scopes",
	"coordinator_preserved_scope_vetoes",
	"coordinator_group_access",
	"coordinator_space_audience_entries",
	"coordinator_space_device_denials",
	"coordinator_access_commits",
];

export async function snapshot(db: Fixture) {
	const schema = await db.query("SELECT * FROM sqlite_schema ORDER BY type, name");
	const records = await Promise.all(
		TABLES.map((table) => db.query(`SELECT * FROM ${table} ORDER BY rowid`)),
	);
	return { schema, records };
}

function publicKeyFixture(index: number) {
	const header = Buffer.from("0000000b7373682d6564323535313900000020", "hex");
	const bytes = Buffer.alloc(32);
	bytes.writeUInt32BE(index);
	return `ssh-ed25519 ${Buffer.concat([header, bytes]).toString("base64")} synthetic`;
}

async function seedScope(db: Fixture) {
	const input = {
		scopeId: `${db.prefix}-space`,
		groupId: `${db.prefix}-group`,
		coordinatorId: `${db.prefix}-coordinator`,
	};
	const otherGroup = `${db.prefix}-other-group`;
	await db.query(
		"INSERT INTO groups (group_id, created_at) VALUES (?, 'then'), (?, 'then')",
		input.groupId,
		otherGroup,
	);
	await db.query(
		`INSERT INTO coordinator_scopes (scope_id, label, kind, group_id, coordinator_id,
		 membership_epoch, created_at, updated_at) VALUES (?, 'Space', 'team', ?, ?, 2, 'then', 'then')`,
		input.scopeId,
		input.groupId,
		input.coordinatorId,
	);
	return { ...input, otherGroup };
}

/** Another Space of the group, at another epoch. */
export async function addSpace(
	{ db, scope }: Pick<AudienceContext, "db" | "scope">,
	name: string,
): Promise<string> {
	const scopeId = `${scope.scopeId}-${name}`;
	await db.query(
		`INSERT INTO coordinator_scopes (scope_id, label, kind, authority_type, coordinator_id,
		  group_id, membership_epoch, status, created_at, updated_at)
		 SELECT ?, label, kind, authority_type, coordinator_id, group_id, membership_epoch + 5,
		  status, created_at, updated_at FROM coordinator_scopes WHERE scope_id = ?`,
		scopeId,
		scope.scopeId,
	);
	return scopeId;
}

async function seedDevice(
	db: Fixture,
	scope: Scope,
	suffix: string,
	keyByte: number,
	options: {
		membership?: boolean;
		otherGroup?: boolean;
		omitBinding?: boolean;
		identityId?: string;
		coordinatorId?: string;
		keyIdOverride?: string;
	} = {},
) {
	const groupId = options.otherGroup ? scope.otherGroup : scope.groupId;
	const deviceId = `${db.prefix}-${suffix}`;
	const ownershipBindingId = `${deviceId}-binding`;
	const identityId = options.identityId ?? `${deviceId}-identity`;
	const publicKey = publicKeyFixture(keyByte);
	const keyFingerprint = fingerprintPublicKey(publicKey);
	const keyId = options.keyIdOverride ?? (await ed25519KeyIdForRevocation(publicKey));
	if (!keyId) throw new Error("invalid synthetic fixture key");
	await db.query(
		`INSERT INTO enrolled_devices (group_id, device_id, public_key, fingerprint, key_id,
		 identity_id, created_at) VALUES (?, ?, ?, ?, ?, ?, 'then')`,
		groupId,
		deviceId,
		publicKey,
		keyFingerprint,
		keyId,
		identityId,
	);
	if (!options.omitBinding) {
		await db.query(
			`INSERT INTO coordinator_device_ownership_bindings
			 (device_id, key_id, identity_id, coordinator_id, binding_id, provenance, source_ref, bound_at)
			 VALUES (?, ?, ?, ?, ?, 'owner_enrollment', 'synthetic-source', 'then')`,
			deviceId,
			keyId,
			identityId,
			options.coordinatorId ?? scope.coordinatorId,
			ownershipBindingId,
		);
	}
	if (options.membership) {
		await db.query(
			`INSERT INTO coordinator_scope_memberships
			 (scope_id, device_id, membership_epoch, updated_at) VALUES (?, ?, 2, 'then')`,
			scope.scopeId,
			deviceId,
		);
	}
	const entry = { kind: "device" as const, deviceId, ownershipBindingId, keyFingerprint };
	return { entry, publicKey, keyId, groupId, deviceId, identityId };
}

export function revoke(db: Fixture, device: Device, kind: "device_id" | "ed25519_key") {
	return db.query(
		`INSERT INTO coordinator_device_revocations
		 (subject_kind, subject_value, revocation_id, evidence_group_id, evidence_device_id,
		 evidence_public_key, evidence_fingerprint, created_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, 'then')`,
		kind,
		kind === "device_id" ? device.deviceId : device.keyId,
		`${device.deviceId}-revocation`,
		device.groupId,
		device.deviceId,
		device.publicKey,
		device.entry.keyFingerprint,
	);
}

export const setEnrollment = (
	db: Fixture,
	deviceId: string,
	assignment: string,
	...values: string[]
) => db.query(`UPDATE enrolled_devices SET ${assignment} WHERE device_id = ?`, ...values, deviceId);
/** Records an owner for a device that has none. */
export const claimDevice = (
	{ db, scope }: { db: Fixture; scope: { coordinatorId: string } },
	{ deviceId, keyId, identityId }: Awaited<ReturnType<AudienceContext["device"]>>,
) =>
	db.query(
		`INSERT INTO coordinator_device_ownership_bindings
		 (device_id, key_id, identity_id, coordinator_id, binding_id, provenance, source_ref, bound_at)
		 VALUES (?, ?, ?, ?, ?, 'owner_enrollment', 'later-source', 'then')`,
		deviceId,
		keyId,
		identityId,
		scope.coordinatorId,
		`${deviceId}-later`,
	);
export const turnOff = (db: Fixture, { deviceId }: Device) =>
	setEnrollment(db, deviceId, "enabled = 0");
export const setMembership = (db: Fixture, { deviceId }: Device, assignment: string) =>
	db.query(`UPDATE coordinator_scope_memberships SET ${assignment} WHERE device_id = ?`, deviceId);

type Removed = { deviceId: string; publicKey: string; keyId: string | null };

/** Records a removal of this device, or of an earlier one described by `earlier`. */
export function recordRemoval(db: Fixture, device: Device, earlier: Partial<Removed> = {}) {
	const { deviceId, publicKey, keyId }: Removed = { ...device, ...earlier };
	return db.query(
		`INSERT INTO coordinator_device_removals
		 (removal_id, group_id, device_id, public_key, fingerprint, key_id, removed_at)
		 VALUES (?, ?, ?, ?, ?, ?, 'then')`,
		`${deviceId}-removal`,
		device.groupId,
		deviceId,
		publicKey,
		device.entry.keyFingerprint,
		keyId,
	);
}

async function removeDevice(db: Fixture, device: Device) {
	await recordRemoval(db, device);
	await db.query("DELETE FROM enrolled_devices WHERE device_id = ?", device.deviceId);
}

export function choose(
	db: Fixture,
	teamId: string,
	pin: Pick<Device["entry"], "deviceId" | "ownershipBindingId" | "keyFingerprint">,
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

export function deny(
	db: Fixture,
	scope: Scope,
	teamId: string,
	device: Device,
	coordinatorId?: string,
) {
	return db.query(
		"INSERT INTO coordinator_team_recovery_denials VALUES (?, ?, ?, ?, ?, ?)",
		coordinatorId ?? scope.coordinatorId,
		scope.groupId,
		teamId,
		device.deviceId,
		"d".repeat(64),
		"e".repeat(64),
	);
}

export function removePerson(db: Fixture, groupId: string, teamId: string, identityId: string) {
	return db.query(
		`INSERT INTO coordinator_team_member_removals (group_id, team_id, identity_id, removed_at)
		 VALUES (?, ?, ?, 'then')`,
		groupId,
		teamId,
		identityId,
	);
}

export const bindTeam = (db: Fixture, groupId: string, teamId: string) =>
	db.query(
		`INSERT INTO coordinator_team_group_bindings (team_id, group_id, bound_at, source)
		 VALUES (?, ?, 'then', 'admin')`,
		teamId,
		groupId,
	);

async function seedTeam(db: Fixture, scope: Scope, teamId: string, member: Device, mode: string) {
	await bindTeam(db, scope.groupId, teamId);
	await db.query(
		`INSERT INTO coordinator_teams (team_id, revision, device_mode, adopted_by_device_id, adopted_at)
		 VALUES (?, 1, ?, ?, '2026-01-01T00:00:00.000Z')`,
		teamId,
		mode,
		member.deviceId,
	);
	await db.query("INSERT INTO coordinator_team_members VALUES (?, ?)", teamId, member.identityId);
}

/** The rows of each read, as `readSnapshot` returns them. */
async function readRows(db: Fixture, reads: readonly AuthRead[]): Promise<unknown[][]> {
	const results = await db.batch(
		reads.map(({ sql, values }) => ({ sql, values: values as string[], read: true })),
	);
	return (results as { results: { row: string }[] }[]).map((result) =>
		result.results.map(({ row }) => JSON.parse(row)),
	);
}

async function capture(db: Fixture, boundary: AudienceBoundary, audience: Audience) {
	const { groupId, coordinatorId, scopeId } = boundary;
	const plan = planAudienceEvidence({
		groupId,
		coordinatorId,
		spaces: idList([scopeId]),
		teams: idList(audience.flatMap((entry) => (entry.kind === "team" ? [entry.teamId] : []))),
	});
	expect(plan.reads.every(({ sql }) => /^SELECT\b/u.test(sql))).toBe(true);
	const before = await snapshot(db);
	const evidence = plan.decode(await readRows(db, plan.reads));
	expect(await snapshot(db)).toEqual(before);
	return evidence?.spaces.get(scopeId) ?? null;
}

function registerLists(run: Run) {
	it("compares the members with overlapping device, identity and Team entries", () =>
		run(async ({ db, scope, device, team: seed, derive }) => {
			const kept = await device("kept", { membership: true });
			const lost = await device("lost", { membership: true });
			const byIdentity = await device("a-identity", { identityId: kept.identityId });
			const byPin = await device("b-pin");
			await device("c-not-named", { identityId: byPin.identityId });
			const byTeam = await device("d-team");
			const revoked = await device("revoked", { membership: true });
			await setMembership(db, revoked, "status = 'revoked'");
			await device("other-group", { identityId: kept.identityId, otherGroup: true });
			const teamId = await seed(byTeam, "reviewed_allowlist");
			await choose(db, teamId, byTeam.entry, "included");
			expect(
				await derive([
					byPin.entry,
					team(teamId),
					identity(kept.identityId),
					byIdentity.entry,
					team(teamId),
					revoked.entry,
				]),
			).toEqual(
				members({
					gains: [byIdentity.deviceId, byPin.deviceId, byTeam.deviceId],
					loses: [lost.deviceId],
					unchanged: [kept.deviceId],
					staysRemoved: [revoked.deviceId],
				}),
			);
			expect(scope.groupId).not.toBe(scope.otherGroup);
		}));

	it("reports every member as losing access for an empty audience", () =>
		run(async ({ db, device, derive }) => {
			const on = await device("a", { membership: true, omitBinding: true });
			const off = await device("b", { membership: true });
			await turnOff(db, off);
			expect(await derive([])).toEqual(members({ loses: [on.deviceId, off.deviceId] }));
		}));

	it("reads a Space created for a Project", () =>
		run(async ({ db, scope, device, derive }) => {
			const a = await device("a", { membership: true });
			await db.query(
				"UPDATE coordinator_scopes SET kind = 'managed_project' WHERE scope_id = ?",
				scope.scopeId,
			);
			expect(await derive([a.entry])).toEqual(members({ unchanged: [a.deviceId] }));
		}));
}

function registerDeviceEntries(run: Run) {
	it("admits a device that has no ownership record, and still does once it gets one", () =>
		run(async ({ device, derive }) => {
			const without = await device("a", { omitBinding: true });
			const since = await device("b");
			const entries = [without, since].map(({ entry }) => ({ ...entry, ownershipBindingId: null }));
			expect(await derive(entries)).toEqual(members({ gains: [without.deviceId, since.deviceId] }));
		}));

	it.each([
		["another ownership record", { ownershipBindingId: "old-binding" }],
		["another key", { keyFingerprint: "f".repeat(64) }],
	])("fails when the entry names %s", (_name, pin) =>
		run(async ({ device, derive }) => {
			const a = await device("a", { membership: true });
			expect(await derive([{ ...a.entry, ...pin }])).toEqual(problem("device_changed", a.deviceId));
		}),
	);

	it("fails when the named device is not enrolled in this group", () =>
		run(async ({ device, derive }) => {
			const a = await device("a", { otherGroup: true });
			expect(await derive([a.entry])).toEqual(problem("device_not_enrolled", a.deviceId));
		}));

	it("fails when the stored key ID is for another key", () =>
		run(async ({ db, device, derive }) => {
			const a = await device("a", { membership: true });
			await setEnrollment(db, a.deviceId, "key_id = ?", "a".repeat(64));
			expect(await derive([a.entry])).toEqual(problem("device_key_unverified", a.deviceId));
		}));

	it.each([
		["device ID", { deviceId: " " }],
		["fingerprint", { keyFingerprint: "short" }],
		["ownership record", { ownershipBindingId: "" }],
	])("refuses an entry with an invalid %s", (_name, pin) =>
		run(async ({ device, derive }) => {
			const a = await device("a");
			expect(await derive([{ ...a.entry, ...pin }])).toEqual(problem("entry_invalid"));
		}),
	);
}

const REFUSALS: [string, (context: Context, target: Device) => Promise<unknown>][] = [
	["blocked by ID", ({ db }, target) => revoke(db, target, "device_id")],
	["blocked by key", ({ db }, target) => revoke(db, target, "ed25519_key")],
	["removed", ({ db }, target) => removeDevice(db, target)],
	["removed and still enrolled", ({ db }, target) => recordRemoval(db, target)],
	[
		"enrolled with a removed device's key ID",
		({ db }, target) =>
			recordRemoval(db, target, { deviceId: `${target.deviceId}-old`, publicKey: "other text" }),
	],
	[
		"enrolled with the public key of a removal that has no key ID",
		({ db }, target) =>
			recordRemoval(db, target, { deviceId: `${target.deviceId}-old`, keyId: null }),
	],
];

function registerRefusals(run: Run) {
	describe.each(REFUSALS)("a device that is %s", (_name, refuse) => {
		it.each(["device", "identity", "team"] as const)("is never admitted by a %s entry", (kind) =>
			run(async (context) => {
				const { db, device, team: seed, derive } = context;
				const other = await device("other");
				const member = await device("member", { membership: true, identityId: other.identityId });
				const candidate = await device("candidate", { identityId: other.identityId });
				const teamId = await seed(other);
				for (const target of [member, candidate]) {
					await choose(db, teamId, target.entry, "included");
					await refuse(context, target);
				}
				const audiences = {
					device: [other.entry, member.entry, candidate.entry],
					identity: [identity(other.identityId)],
					team: [team(teamId)],
				};
				expect(await derive(audiences[kind])).toEqual(
					members({ gains: [other.deviceId], loses: [member.deviceId] }),
				);
			}),
		);
	});

	it("does not refuse a device whose removal was lifted", () =>
		run(async ({ db, device, derive }) => {
			const a = await device("a");
			await recordRemoval(db, a);
			await db.query(
				"UPDATE coordinator_device_removals SET lifted_at = 'later', lifted_by_invite_id = 'invite'",
			);
			expect(await derive([a.entry])).toEqual(members({ gains: [a.deviceId] }));
		}));

	it("does not refuse a device because another group removed it", () =>
		run(async ({ db, scope, device, derive }) => {
			const a = await device("a");
			await recordRemoval(db, { ...a, groupId: scope.otherGroup });
			expect(await derive([a.entry])).toEqual(members({ gains: [a.deviceId] }));
		}));
}

function registerDisabled(run: Run) {
	it.each(["device", "identity"] as const)(
		"keeps an allowed membership of a disabled device, and adds none, for a %s entry",
		(kind) =>
			run(async ({ db, device, derive }) => {
				const member = await device("member", { membership: true });
				const candidate = await device("candidate", { identityId: member.identityId });
				await turnOff(db, member);
				await turnOff(db, candidate);
				const audience =
					kind === "device" ? [member.entry, candidate.entry] : [identity(member.identityId)];
				expect(await derive(audience)).toEqual(members({ unchanged: [member.deviceId] }));
			}),
	);

	it("checks the evidence of a disabled device only when it has a membership to keep", () =>
		run(async ({ db, device, derive }) => {
			const member = await device("member", { membership: true });
			const candidate = await device("candidate", { identityId: member.identityId });
			for (const target of [member, candidate]) await turnOff(db, target);
			await setEnrollment(db, candidate.deviceId, "identity_id = ?", "someone-else");
			const audience = [identity(member.identityId)];
			expect(await derive(audience)).toEqual(members({ unchanged: [member.deviceId] }));
			await setEnrollment(db, member.deviceId, "identity_id = ?", "someone-else");
			expect(await derive(audience)).toEqual(problem("ownership_unverified", member.deviceId));
		}));
}

function registerIdentityEntries(run: Run) {
	it("tells a known person with no device here from an unknown person", () =>
		run(async ({ device, derive }) => {
			const remote = await device("remote", { otherGroup: true });
			expect(await derive([identity(remote.identityId)])).toEqual(members());
			expect(await derive([identity("unknown")])).toEqual(problem("identity_unknown", "unknown"));
		}));

	const badKey = "f".repeat(64);
	const cases: [string, Options, string?][] = [
		["no ownership record", { omitBinding: true }],
		["another coordinator's ownership record", { coordinatorId: "foreign" }],
		["an ownership record for another person", {}, "other-person"],
	];
	it.each(cases)("fails for a person's device with %s", (_name, options, label) =>
		run(async ({ db, device, derive }) => {
			const a = await device("a");
			const b = await device("b", { identityId: a.identityId, ...options });
			if (label) await setEnrollment(db, b.deviceId, "identity_id = ?", label);
			expect(await derive([identity(a.identityId)])).toEqual(
				problem("ownership_unverified", b.deviceId),
			);
		}),
	);

	it("fails for a person's device whose key ID is wrong everywhere", () =>
		run(async ({ device, derive }) => {
			const a = await device("a", { keyIdOverride: badKey });
			expect(await derive([identity(a.identityId)])).toEqual(
				problem("device_key_unverified", a.deviceId),
			);
		}));

	it("fails when the ownership record and the enrollment hold different keys", () =>
		run(async ({ db, device, derive }) => {
			const a = await device("a");
			await setEnrollment(db, a.deviceId, "key_id = ?", badKey);
			expect(await derive([identity(a.identityId)])).toEqual(
				problem("ownership_unverified", a.deviceId),
			);
		}));
}

function registerTeamEntries(run: Run) {
	it.each(["person_all_devices", "reviewed_allowlist"] as const)(
		"follows the %s mode when a member enrolls a new device",
		(mode) =>
			run(async ({ db, device, team: seed, derive }) => {
				const a = await device("a");
				const teamId = await seed(a, mode);
				await choose(db, teamId, a.entry, "included");
				const b = await device("b", { identityId: a.identityId });
				expect(await derive([team(teamId)])).toEqual(
					members({
						gains: mode === "person_all_devices" ? [a.deviceId, b.deviceId] : [a.deviceId],
					}),
				);
			}),
	);

	it("applies the removal of a person only through the Team it belongs to", () =>
		run(async ({ db, scope, device, team: seed, derive }) => {
			const removed = await device("a");
			const teamId = await seed(removed);
			await removePerson(db, scope.groupId, teamId, removed.identityId);
			const other = await seed(removed);
			await removePerson(db, scope.otherGroup, other, removed.identityId);
			expect(await derive([team(teamId)])).toEqual(members());
			expect(await derive([team(teamId), team(other)])).toEqual(
				members({ gains: [removed.deviceId] }),
			);
		}));

	it("applies a denial or an exclusion to every entry, but only in a Space that names the Team", () =>
		run(async ({ db, scope, device, team: seed, derive }) => {
			const [denied, excluded] = [await device("a"), await device("b")];
			const teamId = await seed(denied);
			await db.query(
				"INSERT INTO coordinator_team_members VALUES (?, ?)",
				teamId,
				excluded.identityId,
			);
			await deny(db, scope, teamId, denied, "an-earlier-coordinator-id");
			await choose(db, teamId, excluded.entry, "excluded");
			const others = [team(await seed(denied)), identity(denied.identityId), excluded.entry];
			expect(await derive([team(teamId), ...others])).toEqual(members());
			expect(await derive(others)).toEqual(
				members({ gains: [denied.deviceId, excluded.deviceId] }),
			);
		}));
}

function registerTeamFailures(run: Run) {
	it.each([
		["ownership record", { ownershipBindingId: "stale" }],
		["key", { keyFingerprint: "f".repeat(64) }],
	])("fails for an inclusion about an earlier %s", (_name, pin) =>
		run(async ({ db, device, team: seed, derive }) => {
			const a = await device("a");
			const teamId = await seed(a);
			await choose(db, teamId, { ...a.entry, ...pin }, "included");
			expect(await derive([team(teamId)])).toEqual(problem("team_choice_changed", a.deviceId));
		}),
	);

	it("fails when an included device is neither enrolled nor refused", () =>
		run(async ({ db, scope, device, team: seed, derive }) => {
			const a = await device("a");
			const teamId = await seed(a);
			await choose(db, teamId, { ...a.entry, deviceId: "missing" }, "included");
			expect(await derive([team(teamId)])).toEqual(problem("device_not_enrolled", "missing"));
			await deny(db, scope, teamId, { ...a, deviceId: "missing" });
			expect(await derive([team(teamId)])).toEqual(members({ gains: [a.deviceId] }));
		}));

	it("ignores the missing device of a person who was removed from the Team", () =>
		run(async ({ db, scope, device, team: seed, derive }) => {
			const a = await device("a");
			const teamId = await seed(a);
			await choose(db, teamId, { ...a.entry, deviceId: "missing" }, "included");
			await removePerson(db, scope.groupId, teamId, a.identityId);
			expect(await derive([team(teamId)])).toEqual(members());
		}));

	it("fails for a Team that has no adopted roster", () =>
		run(async ({ db, scope, device, derive }) => {
			await device("a", { membership: true });
			await bindTeam(db, scope.groupId, "bound-only");
			expect(await derive([team("bound-only")])).toEqual(problem("team_unavailable", "bound-only"));
			expect(await derive([team("missing")])).toEqual(problem("team_unavailable", "missing"));
		}));

	it.each(["included", "excluded"] as const)(
		"fails when the device that a choice says is %s can't be read",
		(decision) =>
			run(async ({ db, device, team: seed, derive }) => {
				const a = await device("a");
				const teamId = await seed(a);
				await choose(db, teamId, { ...a.entry, deviceId: `${a.deviceId}\u200b` }, decision);
				expect(await derive([team(teamId), a.entry])).toEqual(problem("team_unavailable", teamId));
			}),
	);
}

function registerMembershipEvidence(run: Run) {
	it("fails for a member with no enrollment here and no refusal", () =>
		run(async ({ device, derive }) => {
			const a = await device("a", { membership: true, otherGroup: true });
			expect(await derive([])).toEqual(problem("member_not_enrolled", a.deviceId));
		}));

	it.each(["membership_epoch = 1", "group_id = 'another-group'"])(
		"does not call a membership unchanged when it gives no access (%s)",
		(assignment) =>
			run(async ({ db, device, derive }) => {
				const a = await device("a", { membership: true });
				await setMembership(db, a, assignment);
				expect(await derive([a.entry])).toEqual(problem("membership_out_of_date", a.deviceId));
				expect(await derive([])).toEqual(members({ loses: [a.deviceId] }));
			}),
	);
}

function registerBoundary(run: Run) {
	it.each([
		["a missing Space", { scopeId: "missing" }],
		["another group", { groupId: "other" }],
		["another coordinator", { coordinatorId: "other" }],
	])("reads no evidence for %s", (_name, boundary) =>
		run(async ({ device, derive }) => {
			await device("a", { membership: true });
			expect(await derive([], boundary)).toBeNull();
		}),
	);

	it.each([
		["an archived group", "UPDATE groups SET archived_at = 'now'"],
		["an inactive Space", "UPDATE coordinator_scopes SET status = 'archived'"],
		["a Space with local authority", "UPDATE coordinator_scopes SET authority_type = 'local'"],
	])("reads no evidence for %s", (_name, sql) =>
		run(async ({ db, scope, derive }) => {
			await db.query(
				`${sql} WHERE ${sql.includes("scopes") ? "scope_id" : "group_id"} = ?`,
				sql.includes("scopes") ? scope.scopeId : scope.groupId,
			);
			expect(await derive([])).toBeNull();
		}),
	);

	it("reads no evidence from a batch with a missing or failed result, a Team's included", () =>
		run(async ({ db, scope, device, team: seed }) => {
			const teamId = await seed(await device("a"));
			const { groupId, coordinatorId, scopeId } = scope;
			const plan = planAudienceEvidence({
				groupId,
				coordinatorId,
				spaces: idList([scopeId]),
				teams: idList([teamId]),
			});
			const results = await readRows(db, plan.reads);
			expect(plan.decode(results)?.teams).toHaveLength(1);
			for (const index of results.keys()) {
				expect(plan.decode(results.with(index, undefined as never))).toBeNull();
				expect(plan.decode(results.slice(0, index))).toBeNull();
			}
		}));

	it("derives from the captured read when a device is blocked right after it", () =>
		run(async ({ db, scope, device, derive }) => {
			const a = await device("a");
			const audience = [identity(a.identityId)];
			const evidence = await capture(db, scope, audience);
			await revoke(db, a, "ed25519_key");
			expect(evidence && (await deriveSpaceMembers(evidence, audience))).toEqual(
				members({ gains: [a.deviceId] }),
			);
			expect(await derive(audience)).toEqual(members());
		}));
}

function registerSeveralSpaces(run: Run) {
	it("reads several Spaces with as many statements as one, and leaves out a malformed one", () =>
		run(async (context) => {
			const { db, scope, device, team: seed } = context;
			const { groupId, coordinatorId, scopeId } = scope;
			const [a, b] = [await device("a", { membership: true }), await device("b")];
			const second = await addSpace(context, "second");
			await db.query(
				`INSERT INTO coordinator_scope_memberships
				 (scope_id, device_id, membership_epoch, updated_at) VALUES (?, ?, 7, 'then')`,
				second,
				b.deviceId,
			);
			const teamIds = [await seed(a), await seed(b)];
			const plan = (spaces: string[], teams: string[]) =>
				planAudienceEvidence({
					groupId,
					coordinatorId,
					spaces: idList(spaces),
					teams: idList(teams),
				});
			const all = plan([scopeId, second, "missing"], teamIds);
			expect(all.reads).toHaveLength(plan([scopeId], []).reads.length);
			const read = async () => all.decode(await readRows(db, all.reads));

			const evidence = await read();
			expect(
				[...(evidence?.spaces.values() ?? [])].map(({ members: list, teams }) => [
					list.map(({ deviceId, current }) => [deviceId, current]),
					teams.map(({ teamId, memberIdentityIds }) => [teamId, memberIdentityIds]),
				]),
			).toEqual(
				[a, b].map(({ deviceId }) => [
					[[deviceId, true]],
					[a, b].map(({ identityId }, index) => [teamIds[index], [identityId]]),
				]),
			);

			await db.query("UPDATE coordinator_scopes SET label = '' WHERE scope_id = ?", second);
			expect([...((await read())?.spaces.keys() ?? [])]).toEqual([scopeId]);
		}));
}

function registerAlteredRows(run: Run) {
	const nothing = { spaces: 1, teams: 0, refusals: null };
	it.each<[string, RegExp, object, object]>([
		["Space of another group", /coordinator_scopes s/u, { group_id: "x" }, { spaces: 0 }],
		[
			"Space of another coordinator",
			/coordinator_scopes s/u,
			{ coordinator_id: "x" },
			{ spaces: 0 },
		],
		[
			"roster with no date",
			/coordinator_teams t(?!.*JOIN main.coordinator_team_(members|device))/su,
			{ adoptedAt: "" },
			{ teams: 0 },
		],
		["missing table", /sqlite_schema/u, { present: 0 }, nothing],
		["removal with no number", /team_member_removals/u, { removal_seq: 0 }, nothing],
	])("does not use evidence with a %s", (_name, source, change, expected) =>
		run(async ({ db, scope, device, team: seed }) => {
			const a = await device("a");
			const teamId = await seed(a);
			await removePerson(db, scope.groupId, teamId, a.identityId);
			const { groupId, coordinatorId, scopeId } = scope;
			const plan = planAudienceEvidence({
				groupId,
				coordinatorId,
				spaces: idList([scopeId]),
				teams: idList([teamId]),
			});
			const results = await readRows(db, plan.reads);
			const found = (rows: unknown[][]) => {
				const evidence = plan.decode(rows);
				return {
					spaces: evidence?.spaces.size,
					teams: evidence?.teams.length,
					refusals: evidence?.refusalsOf(teamId),
				};
			};
			const complete = {
				spaces: 1,
				teams: 1,
				refusals: { removedIdentityIds: [a.identityId], deniedDeviceIds: [] },
			};
			expect(found(results)).toEqual(complete);
			const altered = results.map((rows, index) =>
				source.test(plan.reads[index]?.sql ?? "")
					? rows.map((row) => ({ ...(row as object), ...change }))
					: rows,
			);
			expect(found(altered)).toEqual({ ...complete, ...expected });
		}),
	);
}

function registerTeamRefusals(run: Run) {
	it("knows whom a Team refuses before the Team has a roster", () =>
		run(async ({ db, scope, device }) => {
			const a = await device("a");
			const teamId = `${db.prefix}-bound`;
			const { groupId, coordinatorId } = scope;
			await bindTeam(db, groupId, teamId);
			await removePerson(db, groupId, teamId, a.identityId);
			await deny(db, scope, teamId, a);
			const plan = planAudienceEvidence({
				groupId,
				coordinatorId,
				spaces: idList([]),
				teams: idList([teamId]),
			});
			const evidence = plan.decode(await readRows(db, plan.reads));
			expect(evidence?.teams).toEqual([]);
			expect(evidence?.refusalsOf(teamId)).toEqual({
				removedIdentityIds: [a.identityId],
				deniedDeviceIds: [a.deviceId],
			});
		}));
}

type WithFixture = (use: (db: Fixture) => Promise<void>) => Promise<void>;

/** Gives each test one group with one Space. */
export function audienceRun(withFixture: WithFixture, firstKey: number): AudienceRun {
	let key = firstKey;
	return (test) =>
		withFixture(async (db) => {
			const scope = await seedScope(db);
			let teams = 0;
			await test({
				db,
				scope,
				device: (name, options) => seedDevice(db, scope, name, ++key, options),
				team: async (member, mode = "person_all_devices") => {
					const teamId = `${db.prefix}-team-${++teams}`;
					await seedTeam(db, scope, teamId, member, mode);
					return teamId;
				},
				derive: async (audience, boundary) => {
					const evidence = await capture(db, { ...scope, ...boundary }, audience);
					return evidence && deriveSpaceMembers(evidence, audience);
				},
			});
		});
}

export function registerAudienceDerivationTests(withFixture: WithFixture) {
	const run = audienceRun(withFixture, 2_000);
	registerLists(run);
	registerDeviceEntries(run);
	registerRefusals(run);
	registerDisabled(run);
	registerIdentityEntries(run);
	registerTeamEntries(run);
	registerTeamFailures(run);
	registerMembershipEvidence(run);
	registerBoundary(run);
	registerSeveralSpaces(run);
	registerTeamRefusals(run);
	registerAlteredRows(run);
}
