import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	type ExportedTeam,
	type RefusalExport,
	readRefusalExport,
} from "./adoption-refusal-export.js";
import { isRefusalExport } from "./adoption-refusal-export-format.js";
import type { CoordinatorLegacyTeamCompletionManifestV1 } from "./coordinator-legacy-team-completion.js";
import { putRecipientPolicyDenyOverlay } from "./recipient-policy-reconciliation.js";
import { isScopeDeviceAdmissionRefused } from "./scope-device-admission.js";
import { recordTeamGroupBindings } from "./team-member-removal-lookup.js";
import { applyTeamMemberRemovals } from "./team-member-removal-policy.js";
import { recordTeamRecoveryExclusions } from "./team-recovery-exclusions.js";
import { placeTeamRecoveryHold } from "./team-recovery-holds.js";
import {
	COORDINATOR_ID,
	GROUP_ID,
	insertActor,
	insertScope,
	inviteMember,
	LAPTOP,
	NOW,
	PROJECT,
	quarantinedTeam,
	TABLET,
	TARGET,
} from "./team-recovery-test-fixtures.js";

const SPACE = "scope-engineering";
const EMPTY_SPACE = "scope-without-team-projects";

let db: InstanceType<typeof Database>;
let manifest: CoordinatorLegacyTeamCompletionManifestV1;

const run = (sql: string, ...values: unknown[]) => db.prepare(sql).run(...values);

/** The Laptop and the Desktop are included, and the setup left out the Tablet. */
beforeEach(async () => {
	db = new Database(":memory:");
	manifest = await quarantinedTeam(db);
	insertScope(db, EMPTY_SPACE, GROUP_ID);
	run("UPDATE policy_teams SET status = 'active', migration_state = 'completed'");
	run(
		"UPDATE legacy_team_setup_drafts SET finish_digest = (SELECT finish_digest FROM legacy_team_setup_completions)",
	);
	run("UPDATE project_recipients SET status = 'active', migration_state = 'completed'");
	run(
		`INSERT INTO project_scope_mappings(workspace_identity, project_pattern, scope_id, priority,
		 source, created_at, updated_at) VALUES (?, ?, ?, 0, 'user', ?, ?)`,
		PROJECT,
		PROJECT,
		SPACE,
		NOW,
		NOW,
	);
});

afterEach(() => db.close());

/** Every export of this file also has to be one that the coordinator takes. */
function read(target = TARGET): RefusalExport {
	const exported = readRefusalExport(db, { ...target, scopeIds: [SPACE, EMPTY_SPACE], now: NOW });
	expect(isRefusalExport(JSON.parse(JSON.stringify(exported)))).toBe(true);
	return exported;
}

const refusalsIn = (scopeId: string, exported = read()) =>
	exported.spaces.find((space) => space.scopeId === scopeId)?.refusals ?? [];

const reasonsFor = (deviceId: string) =>
	refusalsIn(SPACE)
		.filter((refusal) => refusal.deviceId === deviceId)
		.map(({ reason }) => reason);

const team = (exported = read()): ExportedTeam => {
	const found = exported.teams.find(({ teamId }) => teamId === manifest.team_id);
	if (!found) throw new Error("The Team isn't in the export.");
	return found;
};

const leaveOutLaptop = () =>
	recordTeamRecoveryExclusions(db, {
		teamId: manifest.team_id,
		devices: [
			{ deviceId: "device-a", fingerprint: LAPTOP.fingerprint, reason: "removed_from_group" },
		],
		now: NOW,
	});

const removePerson = (identityId: string) =>
	applyTeamMemberRemovals(db, {
		...TARGET,
		removals: [
			{
				removal_seq: 1,
				group_id: GROUP_ID,
				team_id: manifest.team_id,
				identity_id: identityId,
				removed_by_device_id: null,
				removed_at: NOW,
			},
		],
		now: NOW,
	});

const decide = (deviceId: string, decision: string) =>
	run(
		"UPDATE policy_team_device_decisions SET decision = ? WHERE device_id = ?",
		decision,
		deviceId,
	);

const forget = (deviceId: string) =>
	run("DELETE FROM policy_team_device_decisions WHERE device_id = ?", deviceId);

const placeHold = () =>
	placeTeamRecoveryHold(db, { teamId: manifest.team_id, recoveryId: "recovery-1", now: NOW });

const reportConflict = () => {
	run("DELETE FROM legacy_team_setup_completions");
	recordTeamGroupBindings(db, {
		coordinatorId: COORDINATOR_ID,
		bindings: [{ team_id: manifest.team_id, state: "conflict", group_id: null } as never],
		now: NOW,
	});
};

const denyPending = () =>
	putRecipientPolicyDenyOverlay(db, {
		canonicalProjectIdentity: PROJECT,
		scopeId: SPACE,
		deviceId: "device-b",
		generation: 1,
		reasonCode: "pending_revoke",
		now: NOW,
	});

describe("the reasons in a refusal export", () => {
	it("names only the device that the setup left out when nothing else happened", () => {
		expect(refusalsIn(SPACE)).toEqual([
			{ deviceId: TABLET.deviceId, reason: "left_out_by_setup", teamId: manifest.team_id },
		]);
	});

	it.each<[reason: string, deviceId: string, arrange: () => void]>([
		["left_out_by_recovery", "device-a", leaveOutLaptop],
		["excluded", "device-b", () => decide("device-b", "excluded")],
		["not_reviewed", "device-b", () => forget("device-b")],
		["not_reviewed", "device-b", () => decide("device-b", "unresolved")],
		["team_held", "device-b", placeHold],
		["team_in_conflict", "device-b", reportConflict],
		["ending_unfinished", "device-b", denyPending],
		[
			"no_other_access",
			"device-b",
			() => run("UPDATE identity_devices SET status = 'removed' WHERE device_id = 'device-b'"),
		],
	])("reports %s for %s", (reason, deviceId, arrange) => {
		expect(reasonsFor(deviceId)).toEqual([]);

		arrange();

		expect(reasonsFor(deviceId)).toEqual([reason]);
	});

	it("reports a removed person's device, whether the Team included it or nobody reviewed it", () => {
		removePerson("identity-b");
		expect(new Set(reasonsFor("device-b"))).toEqual(new Set(["no_other_access", "person_removed"]));

		forget("device-b");

		expect(new Set(reasonsFor("device-b"))).toEqual(new Set(["person_removed"]));
	});

	it("asks for a review again when an included device has another person of the Team", () => {
		inviteMember(db, manifest.team_id);
		const reassign = (identityId: string) =>
			run(
				`UPDATE identity_devices SET identity_id = ?, assignment_version = assignment_version + 1
				 WHERE device_id = 'device-b'`,
				identityId,
			);

		reassign("identity-a");
		expect(reasonsFor("device-b")).toEqual(["not_reviewed"]);

		insertActor(db, "identity-outside");
		reassign("identity-outside");
		expect(reasonsFor("device-b")).toEqual(["no_other_access"]);
	});

	it("reports what can't be undone before a later exclusion of the same device", () => {
		leaveOutLaptop();
		decide("device-a", "excluded");
		decide(TABLET.deviceId, "excluded");

		expect(reasonsFor("device-a")).toEqual(["left_out_by_recovery"]);
		expect(reasonsFor(TABLET.deviceId)).toEqual(["left_out_by_setup"]);
	});

	it("lists a Space without refusals, so that it isn't taken for one nobody checked", () => {
		const { spaces } = read();

		expect(spaces.map(({ scopeId }) => scopeId)).toEqual([SPACE, EMPTY_SPACE]);
		expect(refusalsIn(EMPTY_SPACE)).toEqual([]);
	});
});

describe("the Teams in a refusal export", () => {
	it("holds the people, the decisions and the permanent refusals with their key", () => {
		leaveOutLaptop();

		expect(team()).toEqual({
			teamId: manifest.team_id,
			state: "active",
			group: "this_group",
			deviceMode: "reviewed_allowlist",
			memberIdentityIds: ["identity-a", "identity-b"],
			removedIdentityIds: [],
			choices: [{ deviceId: "device-b", decision: "included" }],
			permanentRefusals: [
				{
					deviceId: "device-a",
					keyFingerprint: LAPTOP.fingerprint,
					reason: "left_out_by_recovery",
				},
				{
					deviceId: TABLET.deviceId,
					keyFingerprint: TABLET.fingerprint,
					reason: "left_out_by_setup",
				},
			],
		});
	});

	it("moves a removed person from the members to the removed people", () => {
		removePerson("identity-b");

		expect(team()).toMatchObject({
			memberIdentityIds: ["identity-a"],
			removedIdentityIds: ["identity-b"],
		});
	});

	it("drops an inclusion made for an earlier person of the device, and keeps an exclusion", () => {
		inviteMember(db, manifest.team_id);
		decide("device-a", "excluded");
		run("UPDATE identity_devices SET assignment_version = assignment_version + 1");

		expect(team().choices).toEqual([{ deviceId: "device-a", decision: "excluded" }]);
	});

	it.each<[state: ExportedTeam["state"], arrange: () => void]>([
		["held", placeHold],
		[
			"quarantined",
			() => run("UPDATE policy_teams SET status = 'inactive', migration_state = 'needs_setup'"),
		],
		["inactive", () => run("UPDATE policy_teams SET status = 'inactive'")],
	])("says that a Team is %s", (state, arrange) => {
		arrange();

		expect(team().state).toBe(state);
	});

	it("marks a Team whose group is a conflict, and leaves out a Team of another group", () => {
		expect(read({ ...TARGET, groupId: "group-other" }).teams).toEqual([]);

		reportConflict();

		expect(team().group).toBe("conflict");
	});

	it("holds no display names", () => {
		inviteMember(db, manifest.team_id);
		const text = JSON.stringify(read());

		for (const name of ["Laptop", "Desktop", "Tablet", "Phone", "Person ", "Engineering"])
			expect(text).not.toContain(name);
	});
});

/** Mulberry32: small, fast and deterministic for a fixed seed. */
function random(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
	};
}

const DEVICES = ["device-a", "device-b", "device-d", "device-x", "device-local", "device-unknown"];

const CHANGES: ReadonlyArray<() => void> = [
	leaveOutLaptop,
	() => removePerson("identity-a"),
	() => removePerson("identity-b"),
	() => decide("device-a", "excluded"),
	() => decide("device-b", "unresolved"),
	() => decide("device-x", "included"),
	() => forget("device-b"),
	placeHold,
	reportConflict,
	denyPending,
	() => run("UPDATE policy_teams SET status = 'inactive', migration_state = 'needs_setup'"),
	() => run("UPDATE project_recipients SET status = 'revoked', migration_state = 'needs_setup'"),
	() => run("UPDATE identity_devices SET status = 'removed' WHERE device_id = 'device-b'"),
	() => run("UPDATE identity_devices SET identity_id = 'identity-c' WHERE device_id = 'device-a'"),
	() =>
		run(
			`INSERT OR IGNORE INTO project_recipients(canonical_project_identity, recipient_kind,
			 recipient_id, status, provenance, policy_revision, migration_state, idempotency_key,
			 created_at, updated_at)
			 VALUES (?, 'identity', 'identity-b', 'active', 'user', 'r1', 'user_managed', 'direct-b', ?, ?)`,
			PROJECT,
			NOW,
			NOW,
		),
];

it("reports a device exactly when sync refuses it, for any combination of changes", () => {
	insertActor(db, "identity-c");
	inviteMember(db, manifest.team_id);
	const next = random(0x5eed_2027);
	const seen = new Set<boolean>();
	for (let round = 0; round < 150; round += 1) {
		const chosen = CHANGES.map((_change, index) => index).filter(() => next() < 0.25);
		db.exec("SAVEPOINT round");
		for (const index of chosen) CHANGES[index]?.();
		const exported = read();
		for (const scopeId of [SPACE, EMPTY_SPACE])
			for (const deviceId of DEVICES) {
				const reported = refusalsIn(scopeId, exported).some((row) => row.deviceId === deviceId);
				seen.add(reported);
				const label = `round ${round}, changes ${chosen}, ${scopeId}, ${deviceId}`;
				expect(reported, label).toBe(isScopeDeviceAdmissionRefused(db, { scopeId, deviceId }));
			}
		db.exec("ROLLBACK TO round; RELEASE round");
	}
	expect(seen).toEqual(new Set([true, false]));
});
