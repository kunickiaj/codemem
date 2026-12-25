import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CoordinatorLegacyTeamCompletionManifestV1 } from "./coordinator-legacy-team-completion.js";
import { applyLegacyTeamSetupCompletionManifest } from "./legacy-team-setup-completion-manifest.js";
import { recordProjectBoundaryMigration } from "./project-boundary-migration-records.js";
import { deriveRecipientPolicyEffectiveDevicesFromDatabase } from "./recipient-policy-reconciliation.js";
import { isScopeDeviceAdmissionRefused } from "./scope-device-admission.js";
import { recordTeamRecoveryExclusions } from "./team-recovery-exclusions.js";
import {
	DESKTOP,
	insertActor,
	insertScope,
	inviteMember,
	keepScopeProof,
	LAPTOP,
	NOW,
	PHONE,
	PROJECT,
	quarantinedTeam,
	scopedRead,
	TABLET,
	TARGET,
} from "./team-recovery-test-fixtures.js";

let db: InstanceType<typeof Database>;
let manifest: CoordinatorLegacyTeamCompletionManifestV1;

beforeEach(async () => {
	db = new Database(":memory:");
	manifest = await quarantinedTeam(db);
});

afterEach(() => db.close());

const run = (sql: string, ...values: unknown[]) => db.prepare(sql).run(...values);

/** Makes the Team active again as its completed setup left it, the way a recovery does. */
function reactivate(options: { recipients?: boolean } = {}) {
	run("UPDATE policy_teams SET status = 'active', migration_state = 'completed'");
	run(
		"UPDATE legacy_team_setup_drafts SET finish_digest = (SELECT finish_digest FROM legacy_team_setup_completions)",
	);
	if (options.recipients === false) return;
	run("UPDATE project_recipients SET status = 'active', migration_state = 'completed'");
}

const leaveOutLaptop = () =>
	recordTeamRecoveryExclusions(db, {
		teamId: manifest.team_id,
		devices: [
			{ deviceId: "device-a", fingerprint: LAPTOP.fingerprint, reason: "removed_from_group" },
		],
		now: NOW,
	});

const refused = (deviceId: string) =>
	isScopeDeviceAdmissionRefused(db, { scopeId: "scope-engineering", deviceId });

const shareDirectly = (identityId: string) =>
	run(
		`INSERT INTO project_recipients(canonical_project_identity, recipient_kind, recipient_id,
		 status, provenance, policy_revision, migration_state, idempotency_key, created_at, updated_at)
		 VALUES (?, 'identity', ?, 'active', 'user', 'r1', 'user_managed', ?, ?, ?)`,
		PROJECT,
		identityId,
		`direct-${identityId}`,
		NOW,
		NOW,
	);

const includeAgain = (deviceId: string) =>
	run(
		`INSERT INTO policy_team_device_decisions(team_id, device_id, decision, assignment_version,
		 provenance, revision, created_at, updated_at)
		 VALUES (?, ?, 'included', 0, 'reviewed_team_setup', 'r2', ?, ?)
		 ON CONFLICT(team_id, device_id) DO UPDATE SET decision = 'included'`,
		manifest.team_id,
		deviceId,
		NOW,
		NOW,
	);

it("keeps a disabled Team's Space closed to a member with a direct Project grant", () => {
	includeAgain("device-b");
	shareDirectly("identity-b");
	expect(deriveRecipientPolicyEffectiveDevicesFromDatabase(db, PROJECT)).toMatchObject({
		status: "eligible",
		devices: expect.arrayContaining([expect.objectContaining({ deviceId: "device-b" })]),
	});

	expect(refused("device-b")).toBe(true);
});

describe("Team recovery exclusions", () => {
	beforeEach(() => {
		reactivate();
		leaveOutLaptop();
	});

	it("refuse the device at sync admission while its decision still says included", () => {
		expect(refused("device-a")).toBe(true);
		expect(refused("device-b")).toBe(false);
	});

	it.each([
		[
			"an invitation resets the decision and a setup includes it again",
			() => {
				run(
					"UPDATE policy_team_device_decisions SET decision = 'unresolved', provenance = 'team_invite' WHERE device_id = 'device-a'",
				);
				includeAgain("device-a");
			},
		],
		[
			"its binding is deleted, which deletes the decision, and both are written again",
			() => {
				const binding = db
					.prepare("SELECT * FROM identity_devices WHERE device_id = 'device-a'")
					.get() as Record<string, unknown>;
				run("DELETE FROM identity_devices WHERE device_id = 'device-a'");
				const columns = Object.keys(binding);
				run(
					`INSERT INTO identity_devices(${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
					...Object.values(binding),
				);
				includeAgain("device-a");
			},
		],
	])("survive when %s", (_case, undo) => {
		undo();

		expect(
			db
				.prepare("SELECT decision FROM policy_team_device_decisions WHERE device_id = 'device-a'")
				.pluck()
				.get(),
		).toBe("included");
		expect(refused("device-a")).toBe(true);
	});

	it("keep the device out of the devices recipient policy derives for the Team's Project", () => {
		const derived = deriveRecipientPolicyEffectiveDevicesFromDatabase(db, PROJECT);

		expect(derived.status).toBe("eligible");
		expect(derived.status === "eligible" && derived.devices.map((row) => row.deviceId)).toEqual([
			"device-b",
		]);
	});

	it.each([
		{ kind: "team", source: "another-space", devices: ["device-b"] },
		{ kind: "team_default", source: "another-space", devices: ["device-b"] },
		{ kind: "user", source: "another-space", devices: ["device-a", "device-b"] },
		{ kind: "user", source: "scope-engineering", devices: ["device-b"] },
	])(
		"derive $devices for a Project moved from $kind source $source",
		({ kind, source, devices }) => {
			// The completed Team setup explicitly targeted only scope-engineering.
			if (source !== "scope-engineering") insertScope(db, source, TARGET.groupId);
			run("UPDATE replication_scopes SET kind = ? WHERE scope_id = ?", kind, source);
			const boundaryScopeId = "managed-project:api";
			run(
				`INSERT INTO project_scope_mappings(workspace_identity, project_pattern, scope_id, source, created_at, updated_at)
			 VALUES (?, ?, ?, 'project_boundary_migration', ?, ?)`,
				PROJECT,
				PROJECT,
				boundaryScopeId,
				NOW,
				NOW,
			);
			recordProjectBoundaryMigration(db, {
				boundaryScopeId,
				sourceScopeId: source,
				state: "committed",
				generation: 1,
				now: NOW,
			});
			shareDirectly("identity-a");
			shareDirectly("identity-b");
			run(
				`UPDATE project_recipients SET provenance = 'project_boundary_migration', migration_state = 'completed'
			 WHERE recipient_kind = 'identity'`,
			);
			run("UPDATE project_recipients SET status = 'revoked' WHERE recipient_kind = 'team'");

			const derived = deriveRecipientPolicyEffectiveDevicesFromDatabase(db, PROJECT);

			expect(derived).toMatchObject({
				status: "eligible",
				devices: devices.map((deviceId) => ({ deviceId, sources: [{ kind: "direct_identity" }] })),
			});
		},
	);

	it("keep later reconciliation from quarantining the Team over the device the manifest still lists", async () => {
		// Act: the coordinator's copy still includes the Laptop, and the roster no longer has it.
		const reapply = applyLegacyTeamSetupCompletionManifest(db, {
			...TARGET,
			manifest,
			freshRoster: [DESKTOP, TABLET],
			deviceRemovals: { status: "read", removals: [] },
		});

		await expect(reapply).resolves.toEqual(manifest);
		expect(db.prepare("SELECT status FROM policy_teams").pluck().get()).toBe("active");
	});
});

describe("a setup activation after a Team recovery exclusion", () => {
	it("neither binds nor includes the excluded device, and keeps its person a member", async () => {
		// Arrange: the Team is still quarantined, the Laptop's binding has ended, and the
		// roster lists the Laptop again under its reviewed key. A full activation runs.
		leaveOutLaptop();
		run("UPDATE identity_devices SET status = 'removed' WHERE device_id = 'device-a'");

		await applyLegacyTeamSetupCompletionManifest(db, {
			...TARGET,
			manifest,
			freshRoster: [LAPTOP, DESKTOP, TABLET],
		});

		const row = (sql: string) => db.prepare(sql).pluck().get();
		expect(row("SELECT status FROM policy_teams")).toBe("active");
		expect(row("SELECT status FROM identity_devices WHERE device_id = 'device-a'")).toBe("removed");
		expect(
			row("SELECT decision FROM policy_team_device_decisions WHERE device_id = 'device-a'"),
		).toBe("excluded");
		expect(row("SELECT status FROM policy_team_memberships WHERE identity_id = 'identity-a'")).toBe(
			"reviewed_active",
		);
		expect(refused("device-a")).toBe(true);
		expect(refused("device-b")).toBe(false);
	});
});

describe("sync admission for an active reviewed Team", () => {
	beforeEach(() => reactivate());

	it("still reviews a device whose binding was removed after setup", () => {
		expect(refused("device-b")).toBe(false);
		run("DELETE FROM identity_devices WHERE device_id = 'device-b'");
		includeAgain("device-b");

		expect(refused("device-b")).toBe(true);
	});

	it.each(["excluded", "unresolved", "absent"])(
		"requires an included device decision even with a direct Project grant (%s)",
		(decision) => {
			shareDirectly("identity-b");
			expect(refused("device-b")).toBe(false);
			if (decision === "absent") {
				run("DELETE FROM policy_team_device_decisions WHERE device_id = 'device-b'");
			} else {
				run(
					"UPDATE policy_team_device_decisions SET decision = ? WHERE device_id = 'device-b'",
					decision,
				);
			}

			expect(deriveRecipientPolicyEffectiveDevicesFromDatabase(db, PROJECT)).toMatchObject({
				status: "eligible",
				devices: expect.arrayContaining([expect.objectContaining({ deviceId: "device-b" })]),
			});
			expect(refused("device-b")).toBe(true);
		},
	);

	it.each([
		[
			"was revoked from the Team",
			"UPDATE policy_team_memberships SET status = 'revoked' WHERE identity_id = 'identity-b'",
		],
		["was deactivated", "UPDATE actors SET status = 'deactivated' WHERE actor_id = 'identity-b'"],
		[
			"was merged into another person",
			"UPDATE actors SET merged_into_actor_id = 'identity-a' WHERE actor_id = 'identity-b'",
		],
		[
			"no longer has it bound",
			"UPDATE identity_devices SET status = 'removed' WHERE device_id = 'device-b'",
		],
	])("refuses a device with an included decision whose person %s", (_case, sql) => {
		expect(refused("device-b")).toBe(false);

		run(sql);

		expect(
			db
				.prepare("SELECT decision FROM policy_team_device_decisions WHERE device_id = 'device-b'")
				.pluck()
				.get(),
		).toBe("included");
		expect(refused("device-b")).toBe(true);
		expect(refused("device-a")).toBe(false);
	});

	it("serves a revoked member's device a Project that is also shared with the person directly", () => {
		run("UPDATE policy_team_memberships SET status = 'revoked' WHERE identity_id = 'identity-b'");
		expect(refused("device-b")).toBe(true);

		shareDirectly("identity-b");

		expect(refused("device-b")).toBe(false);
	});

	it("refuses a revoked member's device when alternate Project access cannot be derived", () => {
		run("UPDATE policy_team_memberships SET status = 'revoked' WHERE identity_id = 'identity-b'");
		shareDirectly("identity-b");
		expect(refused("device-b")).toBe(false);

		shareDirectly("fixture-missing-identity");

		expect(deriveRecipientPolicyEffectiveDevicesFromDatabase(db, PROJECT)).toMatchObject({
			status: "blocked",
		});
		expect(refused("device-b")).toBe(true);
	});
});

describe("sync admission for a Project a recovery skipped", () => {
	// The Team is active again, but its recipient for the Project stays revoked.
	beforeEach(() => reactivate({ recipients: false }));

	it("refuses an eligible device the scope that holds the Project, whatever proof it kept", async () => {
		// Arrange: the Desktop kept its scope membership and the proof of it.
		await keepScopeProof(db, "device-b");

		expect(scopedRead(db, "device-b")).toMatchObject({ authorized: false, state: "policy_denied" });
		expect(refused("device-a")).toBe(true);

		// Once the Team shares the Project again, the same proof is enough.
		run("UPDATE project_recipients SET status = 'active', migration_state = 'completed'");
		expect(scopedRead(db, "device-b")).toMatchObject({ authorized: true, state: "authorized" });
	});

	it("serves an eligible device whose person the Project is also shared with directly", () => {
		shareDirectly("identity-b");

		expect(refused("device-b")).toBe(false);
		expect(refused("device-a")).toBe(true);
	});

	it("checks the direct share once for a Project the setup knew by another identity", () => {
		// Arrange: the setup resolved a second source identity to the same Project.
		run(
			`INSERT INTO legacy_team_setup_draft_projects(attempt_id, project_ref, source_project_identity,
			 display_name, source_fingerprint, resolution_kind, resolved_project_identity,
			 target_scope_id, updated_at)
			 SELECT attempt_id, 'project-mirror', 'https://mirror.example.invalid/acme/api.git', 'API',
			 'source-mirror', resolution_kind, resolved_project_identity, target_scope_id, updated_at
			 FROM legacy_team_setup_draft_projects`,
		);
		run("UPDATE policy_team_memberships SET status = 'revoked' WHERE identity_id = 'identity-b'");
		shareDirectly("identity-b");

		expect(refused("device-b")).toBe(false);
	});
});

describe("a Team recovery exclusion for a device that lost its tie to the Team", () => {
	it.each([
		["an active", () => reactivate()],
		["a disabled", () => undefined],
	])(
		"still refuses the device on %s Team after it is bound to someone outside the Team",
		async (_case, arrange) => {
			// Arrange: a Phone that joined by invitation, so no setup ever reviewed it,
			// is left out by a recovery and then bound to a person outside the Team.
			arrange();
			inviteMember(db, manifest.team_id);
			await keepScopeProof(db, "device-d");
			recordTeamRecoveryExclusions(db, {
				teamId: manifest.team_id,
				devices: [
					{
						deviceId: "device-d",
						fingerprint: PHONE.fingerprint,
						reason: "blocked_by_coordinator",
					},
				],
				now: NOW,
			});
			insertActor(db, "identity-z");

			run("UPDATE identity_devices SET identity_id = 'identity-z' WHERE device_id = 'device-d'");

			// Assert: refused from current state. Its cached scope membership was never refreshed.
			expect(scopedRead(db, "device-d")).toMatchObject({
				authorized: false,
				state: "policy_denied",
			});
		},
	);
});
