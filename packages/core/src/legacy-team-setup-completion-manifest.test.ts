import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import type { CoordinatorLegacyTeamCompletionManifestV1 } from "./coordinator-legacy-team-completion.js";
import {
	applyAdditiveCanonicalLegacyTeamSetupProjectsInTransaction,
	applyCanonicalLegacyTeamSetupActivationInTransaction,
	finishLegacyTeamSetupActivation,
	inspectLegacyTeamSetupActivation,
	requireLegacyTeamSetupAccessDeltaWithinLimit,
} from "./legacy-team-setup-activation.js";
import {
	applyLegacyTeamSetupCompletionManifest,
	areLegacyTeamSetupCompletionPolicyFactsAdditivelyCompatible,
	containLegacyTeamSetupCompletionConflict,
	deriveLegacyTeamSetupCompletionManifest,
	LegacyTeamSetupAdditiveConvergenceError,
	type LegacyTeamSetupDeviceRemovalEvidence,
	LegacyTeamSetupDeviceRemovalsUnavailableError,
	type LegacyTeamSetupPeerRemovalEvidence,
	LegacyTeamSetupRosterCapacityError,
	reconstructLegacyTeamSetupCompletionManifest,
	validateLegacyTeamSetupCompletionManifest,
	validateLegacyTeamSetupCompletionManifestBinding,
} from "./legacy-team-setup-completion-manifest.js";
import {
	legacyTeamResolvedProjectRef,
	refreshLegacyTeamSetupDraft,
	setLegacyTeamSetupDeviceAssignment,
	setLegacyTeamSetupDeviceDecision,
} from "./legacy-team-setup-draft.js";
import { removePairingState } from "./pairing-removal.js";
import { readPeerRemovalCheckState } from "./peer-removal-check-state.js";
import { derivePolicyTeamDeviceEligibility } from "./policy-team-device-eligibility.js";
import { upsertProjectScopeSettingsMapping } from "./project-scope-settings.js";
import {
	legacyTeamCandidateId,
	legacyTeamProjectRef,
	recipientPolicyDigest,
} from "./recipient-policy-identifiers.js";
import { renameRecipientPolicyTeam } from "./recipient-policy-team-metadata.js";
import { refreshTestScopeRows } from "./scope-membership-cache-test-fixtures.js";
import { prepareScopeServingStore } from "./scope-serving-proof-store.js";
import { resolveSessionScopeId } from "./scope-stamping.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import { getSyncResetState, loadMemorySnapshotPageForPeer } from "./sync-replication.js";
import { parseSyncScopeRequest } from "./sync-scope-protocol.js";
import { initTestSchema } from "./test-utils.js";

const NOW = "2026-09-01T12:00:00.000Z";
const COORDINATOR_ID = "coordinator-private";
const GROUP_ID = "group-private";
const CANDIDATE = legacyTeamCandidateId(COORDINATOR_ID, GROUP_ID);
const PROJECT_A = "https://git.example.invalid/acme/api.git";
const PROJECT_B = "https://git.example.invalid/acme/web.git";
const PROJECT_C = "https://git.example.invalid/acme/new.git";
const PROJECT_REF_A = legacyTeamProjectRef(CANDIDATE, PROJECT_A);
const PROJECT_REF_C = legacyTeamProjectRef(CANDIDATE, PROJECT_C);
const KEY_A = "a".repeat(64);
const FRESH_ROSTER = [
	{ deviceId: "device-a", fingerprint: KEY_A, displayName: "Laptop", enabled: true },
];
/** What a canonical apply is given besides its draft. */
const CANONICAL_APPLY = {
	policyRevision: "canonical-revision",
	completedAt: NOW,
	freshRoster: FRESH_ROSTER,
};

function rawDigest(domain: string, value: unknown): string {
	return recipientPolicyDigest(domain, value).slice(domain.length + 1);
}

function refreshManifestDigests(
	manifest: CoordinatorLegacyTeamCompletionManifestV1,
): CoordinatorLegacyTeamCompletionManifestV1 {
	const candidateDigest = rawDigest("legacy-team-completion-candidate-v1", {
		coordinatorId: COORDINATOR_ID,
		groupId: GROUP_ID,
		candidateRef: manifest.candidate_ref,
	});
	const teamDigest = rawDigest("legacy-team-completion-team-v1", {
		teamId: manifest.team_id,
		displayName: manifest.team.display_name,
		deviceEligibilityMode: manifest.team.device_eligibility_mode,
	});
	const sourceDigest = rawDigest("legacy-team-completion-source-v1", {
		deviceDecisions: manifest.device_decisions,
		projectMappings: manifest.project_mappings,
	});
	const accessDeltaDigest = rawDigest("legacy-team-completion-access-delta-v1", {
		memberships: manifest.memberships,
		projectRecipients: manifest.project_recipients,
	});
	const finishDigest = rawDigest("legacy-team-completion-finish-v1", {
		candidateDigest,
		teamDigest,
		sourceDigest,
		accessDeltaDigest,
	});
	return {
		...manifest,
		candidate_digest: candidateDigest,
		team_digest: teamDigest,
		source_digest: sourceDigest,
		access_delta_digest: accessDeltaDigest,
		finish_digest: finishDigest,
		team: {
			...manifest.team,
			policy_revision: rawDigest("legacy-team-completion-policy-revision-v1", finishDigest),
		},
	};
}

function expectDeviceLabel(db: InstanceType<typeof Database>, attemptId: string, expected: string) {
	expect(
		db
			.prepare(
				"SELECT display_name FROM legacy_team_setup_draft_devices WHERE attempt_id = ? AND device_id = 'device-a'",
			)
			.pluck()
			.get(attemptId),
	).toBe(expected);
	expect(
		db
			.prepare("SELECT display_name FROM identity_devices WHERE device_id = 'device-a'")
			.pluck()
			.get(),
	).toBe(expected);
}

function seedRevokedProjectForConvergence(
	db: InstanceType<typeof Database>,
	teamId: string,
	policyRevision: string,
): void {
	db.prepare(`INSERT INTO project_recipients(
		canonical_project_identity, recipient_kind, recipient_id, status, provenance,
		policy_revision, migration_state, source_fingerprint, idempotency_key,
		created_at, updated_at
	 ) VALUES (?, 'team', ?, 'revoked', 'reviewed_team_setup', ?, 'completed', ?, ?, ?, ?)`).run(
		PROJECT_B,
		teamId,
		policyRevision,
		"source-b",
		"revoked-before-convergence",
		NOW,
		NOW,
	);
	db.prepare(`INSERT INTO recipient_policy_authority_states(
		canonical_project_identity, authority_state, generation, state_changed_at,
		last_attempt_at, created_at, updated_at
	 ) VALUES (?, 'active', 1, ?, ?, ?, ?)`).run(PROJECT_B, NOW, NOW, NOW, NOW);
}

function containmentPolicySnapshot(db: InstanceType<typeof Database>) {
	return ["policy_teams", "project_recipients", "legacy_team_setup_drafts"].map((table) =>
		db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
	);
}

function containmentMappingsSnapshot(db: InstanceType<typeof Database>) {
	return db.prepare("SELECT * FROM project_scope_mappings ORDER BY id").all();
}

function seedContainmentWakeAuthority(
	db: InstanceType<typeof Database>,
	input: { teamId: string; revision: string; state: string },
): string[] {
	const project = "https://example.test/acme/containment-wake.git";
	const insertRecipient = db.prepare(`INSERT INTO project_recipients(
		canonical_project_identity, recipient_kind, recipient_id, status, provenance,
		policy_revision, migration_state, idempotency_key, created_at, updated_at
	 ) VALUES (?, 'team', ?, 'active', ?, ?, 'completed', ?, ?, ?)`);
	insertRecipient.run(
		project,
		input.teamId,
		"reviewed_team_setup",
		input.revision,
		`containment-wake:${input.state}`,
		NOW,
		NOW,
	);
	const insertAuthority = db.prepare(`INSERT INTO recipient_policy_authority_states(
		canonical_project_identity, authority_state, generation, state_changed_at,
		last_attempt_at, created_at, updated_at
	 ) VALUES (?, 'active', 1, ?, ?, ?, ?)`);
	insertAuthority.run(project, NOW, NOW, NOW, NOW);
	const projects = [project];
	if (input.state === "active") {
		const userProject = "https://example.test/acme/user-owned-containment.git";
		insertRecipient.run(userProject, input.teamId, "user", input.revision, "user-wake", NOW, NOW);
		insertAuthority.run(userProject, NOW, NOW, NOW, NOW);
		projects.push(userProject);
	}
	if (input.state === "legacy-contained") {
		insertAuthority.run(PROJECT_B, NOW, NOW, NOW, NOW);
		projects.push(PROJECT_B);
	}
	return projects;
}

function expectContainmentWake(
	db: InstanceType<typeof Database>,
	projects: string[],
	state: string,
): void {
	for (const project of projects) {
		expect(
			db
				.prepare(
					"SELECT last_attempt_at FROM recipient_policy_authority_states WHERE canonical_project_identity = ?",
				)
				.pluck()
				.get(project),
		).toBe(
			state === "active" || (state === "legacy-contained" && project === PROJECT_B) ? null : NOW,
		);
	}
}

function seedPriorContainmentState(
	db: InstanceType<typeof Database>,
	state: string,
	teamId: string,
	attemptId: string,
): void {
	if (state === "legacy-contained" || state === "unbound-contained") {
		db.prepare(
			"UPDATE policy_teams SET status = 'inactive', migration_state = 'needs_setup' WHERE team_id = ?",
		).run(teamId);
		db.prepare("UPDATE legacy_team_setup_drafts SET finish_digest = NULL WHERE attempt_id = ?").run(
			attemptId,
		);
	}
	if (state === "unbound-contained") {
		db.prepare(
			"UPDATE legacy_team_setup_drafts SET completed_team_id = NULL WHERE attempt_id = ?",
		).run(attemptId);
	}
	if (state === "independently-inactive") {
		db.prepare("UPDATE policy_teams SET status = 'inactive' WHERE team_id = ?").run(teamId);
	}
	if (state === "non-setup-owned") {
		db.prepare("UPDATE policy_teams SET provenance = 'user' WHERE team_id = ?").run(teamId);
	}
	if (state === "missing-team")
		db.prepare("DELETE FROM policy_teams WHERE team_id = ?").run(teamId);
}

function createCompletionFixtureDb(): InstanceType<typeof Database> {
	const db = new Database(":memory:");
	initTestSchema(db);
	db.prepare(
		`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
		 VALUES ('identity-a', 'Person A', 0, 'active', ?, ?)`,
	).run(NOW, NOW);
	db.prepare(
		`INSERT INTO replication_scopes(
		 scope_id, label, kind, authority_type, coordinator_id, group_id,
		 membership_epoch, status, created_at, updated_at
		 ) VALUES ('scope-engineering', 'Engineering', 'team', 'coordinator', ?, ?, 1,
		 'active', ?, ?)`,
	).run(COORDINATOR_ID, GROUP_ID, NOW, NOW);
	// This machine's identity, as the scoped sync checks below name it.
	db.prepare(
		"INSERT INTO sync_device(device_id, public_key, fingerprint, created_at) VALUES (?, ?, ?, ?)",
	).run("device-local", CANONICAL_PUBLIC_KEY, fingerprintPublicKey(CANONICAL_PUBLIC_KEY), NOW);
	return db;
}

async function expectCompatibleCapacityFailure(application: Promise<unknown>): Promise<void> {
	await expect(application).rejects.toBeInstanceOf(LegacyTeamSetupAdditiveConvergenceError);
	await expect(application).rejects.toThrow("team_setup_roster_unavailable");
	await expect(application).rejects.toMatchObject({
		code: "team_setup_roster_unavailable",
		cause: expect.any(LegacyTeamSetupRosterCapacityError),
	});
}

describe("legacy Team setup completion manifests", () => {
	let db: InstanceType<typeof Database>;

	beforeEach(() => {
		db = createCompletionFixtureDb();
	});

	afterEach(() => db.close());

	function readyDraft() {
		let draft = refreshLegacyTeamSetupDraft(db, {
			candidateId: CANDIDATE,
			coordinatorId: COORDINATOR_ID,
			groupId: GROUP_ID,
			displayName: "Engineering",
			devices: [
				{
					deviceId: "device-a",
					fingerprint: KEY_A,
					displayName: "Laptop",
					enabled: true,
				},
			],
			projects: [],
			now: NOW,
		});
		const device = draft.devices[0];
		if (!device) throw new Error("missing test device");
		draft = setLegacyTeamSetupDeviceAssignment(db, {
			attemptId: draft.attemptId,
			deviceRef: device.deviceRef,
			targetIdentityId: "identity-a",
			expectation: device.expectation,
			now: NOW,
		});
		return setLegacyTeamSetupDeviceDecision(db, {
			attemptId: draft.attemptId,
			deviceRef: device.deviceRef,
			decision: "included",
			now: NOW,
		});
	}

	it("accepts bounded access delta categories whose aggregate exceeds 10,000", () => {
		expect(() =>
			requireLegacyTeamSetupAccessDeltaWithinLimit({
				teamChanges: [
					{
						teamId: "team-a",
						change: "add",
						fromDeviceEligibilityMode: null,
						toDeviceEligibilityMode: "reviewed_allowlist",
					},
				],
				membershipChanges: [],
				projectChanges: [],
				recipientChanges: [],
				deviceAccessChanges: Array.from({ length: 10_000 }, (_, index) => ({
					canonicalProjectIdentity: `project-${Math.floor(index / 500)}`,
					deviceId: `device-${index % 500}`,
					change: "add" as const,
				})),
			}),
		).not.toThrow();
	});

	it("rejects an oversized canonical activation delta", () => {
		expect(() =>
			requireLegacyTeamSetupAccessDeltaWithinLimit({
				teamChanges: Array.from({ length: 10_001 }, (_, index) => ({
					teamId: `team-${index}`,
					change: "add",
					fromDeviceEligibilityMode: null,
					toDeviceEligibilityMode: "reviewed_allowlist",
				})),
				membershipChanges: [],
				projectChanges: [],
				recipientChanges: [],
				deviceAccessChanges: [],
			}),
		).toThrow("team_setup_completion_invalid");
	});

	it("rejects a pre-limit completed attempt without reading past the device cap", async () => {
		const draft = readyDraft();
		const manifest = deriveLegacyTeamSetupCompletionManifest(db, {
			candidateRef: draft.candidateRef,
			attemptId: draft.attemptId,
			completedAt: NOW,
		});
		await applyLegacyTeamSetupCompletionManifest(db, {
			coordinatorId: COORDINATOR_ID,
			groupId: GROUP_ID,
			freshRoster: FRESH_ROSTER,
			manifest,
		});
		// Simulate a historical completion persisted before the device cap.
		const insertDevice = db.prepare(
			`INSERT INTO legacy_team_setup_draft_devices(
			 attempt_id, device_id, device_ref, key_fingerprint, display_name, enabled,
			 existing_identity_id, existing_assignment_version, verified_evidence_kind,
			 decision, target_identity_id, expected_assignment_kind,
			 expected_assignment_version, updated_at
			 ) VALUES (?, ?, ?, ?, ?, 1, NULL, NULL, NULL, 'excluded', NULL, 'absent', NULL, ?)`,
		);
		db.transaction(() => {
			for (let index = 0; index < 600; index += 1) {
				insertDevice.run(
					draft.attemptId,
					`device-legacy-${index.toString().padStart(4, "0")}`,
					`device-ref-legacy-${index}`,
					index.toString(16).padStart(64, "0"),
					`Legacy ${index}`,
					NOW,
				);
			}
		})();
		const originalPrepare = db.prepare.bind(db);
		const materializedDeviceRows: number[] = [];
		db.prepare = ((source: string) => {
			const statement = originalPrepare(source);
			if (!source.includes("FROM legacy_team_setup_draft_devices WHERE attempt_id = ?")) {
				return statement;
			}
			const originalAll = statement.all.bind(statement);
			statement.all = ((...args: unknown[]) => {
				const rows = originalAll(...args);
				materializedDeviceRows.push(rows.length);
				return rows;
			}) as typeof statement.all;
			return statement;
		}) as typeof db.prepare;

		expect(() =>
			reconstructLegacyTeamSetupCompletionManifest(db, { candidateRef: CANDIDATE }),
		).toThrow("team_setup_completion_invalid");
		expect(materializedDeviceRows).toEqual([501]);
	});

	it("rejects a pre-limit draft during full replacement without reading past the Project cap", async () => {
		const draft = readyDraft();
		const manifest = deriveLegacyTeamSetupCompletionManifest(db, {
			candidateRef: draft.candidateRef,
			attemptId: draft.attemptId,
			completedAt: NOW,
		});
		const insertProject = db.prepare(
			`INSERT INTO legacy_team_setup_draft_projects(
			 attempt_id, project_ref, source_project_identity, display_name, source_fingerprint,
			 resolution_kind, resolved_project_identity, target_scope_id, updated_at
			 ) VALUES (?, ?, ?, ?, ?, 'explicit', ?, 'scope-a', ?)`,
		);
		db.transaction(() => {
			for (let index = 0; index < 600; index += 1) {
				const identity = `https://git.example.invalid/acme/legacy-${index.toString().padStart(4, "0")}.git`;
				insertProject.run(
					draft.attemptId,
					legacyTeamProjectRef(CANDIDATE, identity),
					identity,
					`Legacy ${index}`,
					`legacy-${index}`,
					identity,
					NOW,
				);
			}
		})();
		const originalPrepare = db.prepare.bind(db);
		const materializedProjectRows: number[] = [];
		db.prepare = ((source: string) => {
			const statement = originalPrepare(source);
			if (!source.includes("FROM legacy_team_setup_draft_projects WHERE attempt_id = ?")) {
				return statement;
			}
			const originalAll = statement.all.bind(statement);
			statement.all = ((...args: unknown[]) => {
				const rows = originalAll(...args);
				materializedProjectRows.push(rows.length);
				return rows;
			}) as typeof statement.all;
			return statement;
		}) as typeof db.prepare;

		await expect(
			applyLegacyTeamSetupCompletionManifest(db, {
				coordinatorId: COORDINATOR_ID,
				groupId: GROUP_ID,
				freshRoster: FRESH_ROSTER,
				manifest,
			}),
		).rejects.toThrow("team_setup_completion_invalid");
		expect(materializedProjectRows.every((count) => count <= 501)).toBe(true);
		expect(materializedProjectRows.length).toBeGreaterThan(0);
	});

	it("requires canonical activation helpers to run inside a transaction", () => {
		const draft = readyDraft();

		expect(() =>
			applyCanonicalLegacyTeamSetupActivationInTransaction(db, {
				candidateRef: draft.candidateRef,
				attemptId: draft.attemptId,
				...CANONICAL_APPLY,
				completionKey: "canonical-completion-key",
			}),
		).toThrow("team_setup_failed");
		expect(() =>
			applyAdditiveCanonicalLegacyTeamSetupProjectsInTransaction(db, {
				candidateRef: draft.candidateRef,
				attemptId: draft.attemptId,
				teamId: "policy-team-v1:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
				projectRefs: [],
				completedAt: NOW,
			}),
		).toThrow("team_setup_failed");
	});

	it("derives and validates bounded canonical policy facts", () => {
		const draft = readyDraft();
		const manifest = deriveLegacyTeamSetupCompletionManifest(db, {
			candidateRef: draft.candidateRef,
			attemptId: draft.attemptId,
			completedAt: NOW,
		});

		expect(
			validateLegacyTeamSetupCompletionManifest(manifest, {
				coordinatorId: COORDINATOR_ID,
				groupId: GROUP_ID,
			}),
		).toEqual(manifest);
		expect(manifest.memberships).toEqual([{ identity_id: "identity-a", role: "member" }]);
		expect(manifest.finish_digest).toMatch(/^[0-9a-f]{64}$/u);
		expect(manifest.access_delta_digest).toMatch(/^[0-9a-f]{64}$/u);
		// Identity evidence is covered by legacy-team-two-machine-labels.test.ts.
		expect(manifest.device_decisions).toMatchObject([
			{
				device_id: "device-a",
				key_fingerprint: KEY_A,
				enabled: true,
				identity_id: "identity-a",
				decision: "included",
			},
		]);
	});

	it("rejects a validly digested manifest above the Project-device pair limit", () => {
		const draft = readyDraft();
		const manifest = deriveLegacyTeamSetupCompletionManifest(db, {
			candidateRef: draft.candidateRef,
			attemptId: draft.attemptId,
			completedAt: NOW,
		});
		const deviceDecisions = Array.from({ length: 101 }, (_, index) => ({
			device_id: `device-${index.toString().padStart(3, "0")}`,
			key_fingerprint: index.toString(16).padStart(64, "0"),
			enabled: true,
			identity_id: "identity-a",
			decision: "included" as const,
		}));
		const projectMappings = Array.from({ length: 100 }, (_, index) => {
			const sourceIdentity = `https://git.example.invalid/acme/project-${index
				.toString()
				.padStart(3, "0")}.git`;
			const projectRef = legacyTeamProjectRef(CANDIDATE, sourceIdentity);
			return {
				project_ref: projectRef,
				resolved_project_ref: legacyTeamResolvedProjectRef(projectRef, sourceIdentity),
				scope_id: "scope-a",
			};
		}).toSorted((left, right) => left.project_ref.localeCompare(right.project_ref));
		const projectRecipients = projectMappings
			.map((mapping) => ({
				resolved_project_ref: mapping.resolved_project_ref,
				team_id: manifest.team_id,
			}))
			.toSorted((left, right) =>
				left.resolved_project_ref.localeCompare(right.resolved_project_ref),
			);
		const oversized = refreshManifestDigests({
			...manifest,
			device_decisions: deviceDecisions,
			project_mappings: projectMappings,
			project_recipients: projectRecipients,
		});

		expect(() =>
			validateLegacyTeamSetupCompletionManifest(oversized, {
				coordinatorId: COORDINATOR_ID,
				groupId: GROUP_ID,
			}),
		).toThrow("team_setup_completion_invalid");
	});

	it("rejects a digest or coordinator-group mismatch", () => {
		const draft = readyDraft();
		const manifest = deriveLegacyTeamSetupCompletionManifest(db, {
			candidateRef: draft.candidateRef,
			attemptId: draft.attemptId,
			completedAt: NOW,
		});

		expect(() =>
			validateLegacyTeamSetupCompletionManifest(
				{ ...manifest, source_digest: "0".repeat(64) },
				{ coordinatorId: COORDINATOR_ID, groupId: GROUP_ID },
			),
		).toThrow("team_setup_completion_invalid");
		expect(() =>
			validateLegacyTeamSetupCompletionManifest(manifest, {
				coordinatorId: COORDINATOR_ID,
				groupId: "other-group",
			}),
		).toThrow("team_setup_completion_invalid");
	});

	it("proves coordinator-group binding without requiring valid digests", () => {
		const draft = readyDraft();
		const manifest = deriveLegacyTeamSetupCompletionManifest(db, {
			candidateRef: draft.candidateRef,
			attemptId: draft.attemptId,
			completedAt: NOW,
		});
		const digestInvalidManifest = { ...manifest, finish_digest: "0".repeat(64) };

		expect(
			validateLegacyTeamSetupCompletionManifestBinding(digestInvalidManifest, {
				coordinatorId: COORDINATOR_ID,
				groupId: GROUP_ID,
			}),
		).toEqual(digestInvalidManifest);
		expect(() =>
			validateLegacyTeamSetupCompletionManifestBinding(manifest, {
				coordinatorId: COORDINATOR_ID,
				groupId: "other-group",
			}),
		).toThrow("team_setup_completion_invalid");
	});

	it("rejects policy collections that do not match their canonical source facts", () => {
		const draft = readyDraft();
		const manifest = deriveLegacyTeamSetupCompletionManifest(db, {
			candidateRef: draft.candidateRef,
			attemptId: draft.attemptId,
			completedAt: NOW,
		});

		expect(() =>
			validateLegacyTeamSetupCompletionManifest(
				{ ...manifest, memberships: [] },
				{ coordinatorId: COORDINATOR_ID, groupId: GROUP_ID },
			),
		).toThrow("team_setup_completion_invalid");
		expect(() =>
			validateLegacyTeamSetupCompletionManifest(
				{
					...manifest,
					project_recipients: [
						{ resolved_project_ref: "unexpected-project", team_id: manifest.team_id },
					],
				},
				{ coordinatorId: COORDINATOR_ID, groupId: GROUP_ID },
			),
		).toThrow("team_setup_completion_invalid");
	});

	it("applies atomically and treats the same manifest as an exact replay", async () => {
		const draft = readyDraft();
		const manifest = deriveLegacyTeamSetupCompletionManifest(db, {
			candidateRef: draft.candidateRef,
			attemptId: draft.attemptId,
			completedAt: NOW,
		});
		const localPreview = inspectLegacyTeamSetupActivation(db, {
			candidateRef: draft.candidateRef,
			attemptId: draft.attemptId,
		});
		db.prepare("UPDATE legacy_team_setup_drafts SET display_name = ? WHERE attempt_id = ?").run(
			"Stale local name",
			draft.attemptId,
		);

		await applyLegacyTeamSetupCompletionManifest(db, {
			coordinatorId: COORDINATOR_ID,
			groupId: GROUP_ID,
			freshRoster: FRESH_ROSTER,
			manifest,
		});
		const localCompletion = db
			.prepare(
				`SELECT finish_digest, confirmed_access_delta_digest
				 FROM legacy_team_setup_completions WHERE attempt_id = ?`,
			)
			.get(draft.attemptId) as {
			finish_digest: string;
			confirmed_access_delta_digest: string;
		};
		expect(localCompletion).toEqual({
			finish_digest: localPreview.finishDigest,
			confirmed_access_delta_digest: localPreview.accessDeltaDigest,
		});
		expect(localCompletion.finish_digest).toMatch(
			/^legacy-team-activation-finish-v1:[0-9a-f]{64}$/u,
		);
		expect(localCompletion.confirmed_access_delta_digest).toMatch(
			/^legacy-team-access-delta:[0-9a-f]{64}$/u,
		);
		expect(localCompletion.finish_digest).not.toBe(manifest.finish_digest);
		expect(localCompletion.confirmed_access_delta_digest).not.toBe(manifest.access_delta_digest);
		expect(
			db
				.prepare("SELECT display_name FROM policy_teams WHERE team_id = ?")
				.pluck()
				.get(manifest.team_id),
		).toBe(manifest.team.display_name);
		expect(reconstructLegacyTeamSetupCompletionManifest(db, { candidateRef: CANDIDATE })).toEqual(
			manifest,
		);
		await expect(
			applyLegacyTeamSetupCompletionManifest(db, {
				coordinatorId: COORDINATOR_ID,
				groupId: GROUP_ID,
				freshRoster: FRESH_ROSTER,
				manifest,
			}),
		).resolves.toEqual(manifest);
		expect(reconstructLegacyTeamSetupCompletionManifest(db, { candidateRef: CANDIDATE })).toEqual(
			manifest,
		);
		expect(
			db
				.prepare("SELECT state FROM legacy_team_setup_drafts WHERE attempt_id = ?")
				.pluck()
				.get(draft.attemptId),
		).toBe("completed");
	});

	it("preserves inactive assignment evidence when applying an excluded device", async () => {
		let draft = readyDraft();
		const device = draft.devices[0];
		if (!device) throw new Error("missing test device");
		draft = setLegacyTeamSetupDeviceDecision(db, {
			attemptId: draft.attemptId,
			deviceRef: device.deviceRef,
			decision: "excluded",
			now: NOW,
		});
		const manifest = deriveLegacyTeamSetupCompletionManifest(db, {
			candidateRef: draft.candidateRef,
			attemptId: draft.attemptId,
			completedAt: NOW,
		});
		db.prepare(
			`INSERT INTO identity_devices(
			 identity_id, device_id, display_name, status, provenance, revision, migration_state,
			 assignment_version, idempotency_key, created_at, updated_at
			 ) VALUES ('identity-a', 'device-a', 'Laptop', 'revoked', 'reviewed_team_setup',
			 'prior-revision', 'completed', 7, 'prior-device-assignment', ?, ?)`,
		).run(NOW, NOW);

		await expect(
			applyLegacyTeamSetupCompletionManifest(db, {
				coordinatorId: COORDINATOR_ID,
				groupId: GROUP_ID,
				freshRoster: [],
				manifest,
			}),
		).resolves.toEqual(manifest);
		expect(
			db
				.prepare(
					`SELECT display_name, existing_identity_id, existing_assignment_version, verified_evidence_kind,
					        expected_assignment_kind, expected_assignment_version
					 FROM legacy_team_setup_draft_devices
					 WHERE attempt_id = ? AND device_id = 'device-a'`,
				)
				.get(draft.attemptId),
		).toEqual({
			display_name: "Laptop",
			existing_identity_id: "identity-a",
			existing_assignment_version: 7,
			verified_evidence_kind: null,
			expected_assignment_kind: "existing",
			expected_assignment_version: 7,
		});
		expect(
			db
				.prepare(
					"SELECT decision FROM policy_team_device_decisions WHERE team_id = ? AND device_id = 'device-a'",
				)
				.pluck()
				.get(manifest.team_id),
		).toBe("excluded");
	});

	it.each([
		{ displayName: "  Renamed laptop  ", expected: "Renamed laptop" },
		{ displayName: "", expected: "Unnamed device" },
	])(
		"refreshes a draft device label from the live roster: $expected",
		async ({ displayName, expected }) => {
			const draft = readyDraft();
			const manifest = deriveLegacyTeamSetupCompletionManifest(db, {
				candidateRef: draft.candidateRef,
				attemptId: draft.attemptId,
				completedAt: NOW,
			});
			db.prepare(
				"UPDATE legacy_team_setup_draft_devices SET display_name = ? WHERE attempt_id = ?",
			).run("Stale laptop", draft.attemptId);

			await applyLegacyTeamSetupCompletionManifest(db, {
				coordinatorId: COORDINATOR_ID,
				groupId: GROUP_ID,
				freshRoster: [
					{
						deviceId: "device-a",
						fingerprint: KEY_A,
						displayName,
						enabled: true,
					},
				],
				manifest,
			});

			expectDeviceLabel(db, draft.attemptId, expected);
		},
	);

	it("applies a canonical completion over a stale local draft", async () => {
		const draft = readyDraft();
		const manifest = deriveLegacyTeamSetupCompletionManifest(db, {
			candidateRef: draft.candidateRef,
			attemptId: draft.attemptId,
			completedAt: NOW,
		});
		db.prepare("UPDATE legacy_team_setup_drafts SET state = 'stale' WHERE attempt_id = ?").run(
			draft.attemptId,
		);

		await expect(
			applyLegacyTeamSetupCompletionManifest(db, {
				coordinatorId: COORDINATOR_ID,
				groupId: GROUP_ID,
				freshRoster: FRESH_ROSTER,
				manifest,
			}),
		).resolves.toEqual(manifest);
		expect(
			db
				.prepare("SELECT state FROM legacy_team_setup_drafts WHERE attempt_id = ?")
				.pluck()
				.get(draft.attemptId),
		).toBe("completed");
	});

	it("materializes missing canonical devices and removes newer local membership grants", async () => {
		db.prepare(
			`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
			 VALUES ('identity-b', 'Person B', 0, 'active', ?, ?)`,
		).run(NOW, NOW);
		const source = readyDraft();
		const manifest = deriveLegacyTeamSetupCompletionManifest(db, {
			candidateRef: source.candidateRef,
			attemptId: source.attemptId,
			completedAt: NOW,
		});
		let replacement = refreshLegacyTeamSetupDraft(db, {
			candidateId: CANDIDATE,
			coordinatorId: COORDINATOR_ID,
			groupId: GROUP_ID,
			displayName: "Engineering",
			devices: [
				{
					deviceId: "device-new",
					fingerprint: "key-new",
					displayName: "New laptop",
					enabled: true,
				},
			],
			projects: [],
			now: "2026-09-01T12:01:00.000Z",
		});
		const newDevice = replacement.devices.find((device) => device.displayName === "New laptop");
		if (!newDevice) throw new Error("missing replacement device");
		replacement = setLegacyTeamSetupDeviceAssignment(db, {
			attemptId: replacement.attemptId,
			deviceRef: newDevice.deviceRef,
			targetIdentityId: "identity-b",
			expectation: newDevice.expectation,
			now: NOW,
		});
		replacement = setLegacyTeamSetupDeviceDecision(db, {
			attemptId: replacement.attemptId,
			deviceRef: newDevice.deviceRef,
			decision: "included",
			now: NOW,
		});
		db.prepare(
			"DELETE FROM legacy_team_setup_draft_devices WHERE attempt_id = ? AND device_id = 'device-a'",
		).run(replacement.attemptId);

		await expect(
			applyLegacyTeamSetupCompletionManifest(db, {
				coordinatorId: COORDINATOR_ID,
				groupId: GROUP_ID,
				freshRoster: FRESH_ROSTER,
				manifest,
			}),
		).resolves.toEqual(manifest);
		expect(
			db
				.prepare(
					`SELECT identity_id, status FROM policy_team_memberships
					 WHERE team_id = ? ORDER BY identity_id`,
				)
				.all(manifest.team_id),
		).toEqual([{ identity_id: "identity-a", status: "reviewed_active" }]);
		expect(
			db
				.prepare(
					`SELECT device_id, decision FROM policy_team_device_decisions
					 WHERE team_id = ? ORDER BY device_id`,
				)
				.all(manifest.team_id),
		).toEqual([{ device_id: "device-a", decision: "included" }]);
		expect(
			db
				.prepare(
					`SELECT key_fingerprint, display_name, enabled FROM legacy_team_setup_draft_devices
					 WHERE attempt_id = ? AND device_id = 'device-a'`,
				)
				.get(replacement.attemptId),
		).toEqual({ key_fingerprint: KEY_A, display_name: "Laptop", enabled: 1 });
		expect(
			db
				.prepare(
					"SELECT device_id FROM legacy_team_setup_draft_devices WHERE attempt_id = ? ORDER BY device_id",
				)
				.pluck()
				.all(replacement.attemptId),
		).toEqual(["device-a"]);
		expect(replacement.attemptId).not.toBe(source.attemptId);
		await expect(
			applyLegacyTeamSetupCompletionManifest(db, {
				coordinatorId: COORDINATOR_ID,
				groupId: GROUP_ID,
				freshRoster: FRESH_ROSTER,
				manifest,
			}),
		).resolves.toEqual(manifest);
		expect(
			db
				.prepare("SELECT state FROM legacy_team_setup_drafts WHERE attempt_id = ?")
				.pluck()
				.get(replacement.attemptId),
		).toBe("completed");
	});

	it("rejects both canonical mutation APIs outside a transaction", () => {
		const draft = readyDraft();
		expect(() =>
			applyCanonicalLegacyTeamSetupActivationInTransaction(db, {
				candidateRef: CANDIDATE,
				attemptId: draft.attemptId,
				...CANONICAL_APPLY,
				policyRevision: "revision",
			}),
		).toThrow("team_setup_failed");
		expect(() =>
			applyAdditiveCanonicalLegacyTeamSetupProjectsInTransaction(db, {
				candidateRef: CANDIDATE,
				attemptId: draft.attemptId,
				teamId: "team",
				projectRefs: [PROJECT_REF_A],
				completedAt: NOW,
			}),
		).toThrow("team_setup_failed");
		expect(db.prepare("SELECT COUNT(*) FROM policy_teams").pluck().get()).toBe(0);
	});

	it("rolls back earlier additive Project writes when a later recipient write fails", async () => {
		const draft = readyDraft();
		const manifest = deriveLegacyTeamSetupCompletionManifest(db, {
			candidateRef: CANDIDATE,
			attemptId: draft.attemptId,
			completedAt: NOW,
		});
		await applyLegacyTeamSetupCompletionManifest(db, {
			coordinatorId: COORDINATOR_ID,
			groupId: GROUP_ID,
			freshRoster: FRESH_ROSTER,
			manifest,
		});
		const projects = [PROJECT_A, PROJECT_B]
			.map((identity) => ({ identity, ref: legacyTeamProjectRef(CANDIDATE, identity) }))
			.sort((a, b) => a.ref.localeCompare(b.ref));
		for (const project of projects)
			db.prepare(`INSERT INTO legacy_team_setup_draft_projects(
			attempt_id, project_ref, source_project_identity, display_name, source_fingerprint,
			resolution_kind, resolved_project_identity, target_scope_id, updated_at
		) VALUES (?, ?, ?, 'Project', 'source', 'deterministic', ?, 'scope-engineering', ?)`).run(
				draft.attemptId,
				project.ref,
				project.identity,
				project.identity,
				NOW,
			);
		const snapshot = () =>
			[
				"project_scope_mappings",
				"project_recipients",
				"policy_teams",
				"legacy_team_setup_completions",
			].map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
		const before = snapshot();
		db.exec(`CREATE TEMP TRIGGER fail_second_recipient BEFORE INSERT ON project_recipients
			WHEN NEW.canonical_project_identity = '${projects[1].identity}'
			BEGIN SELECT RAISE(ABORT, 'late additive failure'); END`);
		let wroteFirstProject = false;
		expect(() =>
			db
				.transaction(() => {
					try {
						applyAdditiveCanonicalLegacyTeamSetupProjectsInTransaction(db, {
							candidateRef: CANDIDATE,
							attemptId: draft.attemptId,
							teamId: manifest.team_id,
							projectRefs: projects.map((project) => project.ref),
							completedAt: NOW,
						});
					} catch (error) {
						wroteFirstProject = Boolean(
							db
								.prepare("SELECT 1 FROM project_recipients WHERE canonical_project_identity = ?")
								.get(projects[0].identity),
						);
						throw error;
					}
				})
				.immediate(),
		).toThrow("team_setup_failed");
		expect(wroteFirstProject).toBe(true);
		expect(snapshot()).toEqual(before);
	});

	it("adds newly resolvable Projects without replaying completed Team policy", async () => {
		const projectRefB = legacyTeamProjectRef(CANDIDATE, PROJECT_B);
		db.prepare(
			`INSERT INTO replication_scopes(
			 scope_id, label, kind, authority_type, coordinator_id, group_id,
			 membership_epoch, status, created_at, updated_at
			 ) VALUES ('scope-historical', 'Historical', 'team', 'coordinator', ?, ?, 1,
			 'active', ?, ?)`,
		).run(COORDINATOR_ID, GROUP_ID, NOW, NOW);
		let source = refreshLegacyTeamSetupDraft(db, {
			candidateId: CANDIDATE,
			coordinatorId: COORDINATOR_ID,
			groupId: GROUP_ID,
			displayName: "Engineering",
			devices: [{ deviceId: "device-a", fingerprint: KEY_A, displayName: "Laptop", enabled: true }],
			projects: [
				{
					projectRef: PROJECT_REF_A,
					sourceProjectIdentity: PROJECT_A,
					displayName: "API",
					sourceFingerprint: "source-a",
					deterministicProjectIdentity: PROJECT_A,
					targetScopeId: "scope-engineering",
				},
				{
					projectRef: projectRefB,
					sourceProjectIdentity: PROJECT_B,
					displayName: "Web",
					sourceFingerprint: "source-b",
					deterministicProjectIdentity: PROJECT_B,
					targetScopeId: "scope-historical",
				},
			],
			now: NOW,
		});
		const sourceDevice = source.devices[0];
		if (!sourceDevice) throw new Error("missing source device");
		source = setLegacyTeamSetupDeviceAssignment(db, {
			attemptId: source.attemptId,
			deviceRef: sourceDevice.deviceRef,
			targetIdentityId: "identity-a",
			expectation: sourceDevice.expectation,
			now: NOW,
		});
		source = setLegacyTeamSetupDeviceDecision(db, {
			attemptId: source.attemptId,
			deviceRef: sourceDevice.deviceRef,
			decision: "included",
			now: NOW,
		});
		const manifest = deriveLegacyTeamSetupCompletionManifest(db, {
			candidateRef: source.candidateRef,
			attemptId: source.attemptId,
			completedAt: NOW,
		});
		const replacement = refreshLegacyTeamSetupDraft(db, {
			candidateId: CANDIDATE,
			coordinatorId: COORDINATOR_ID,
			groupId: GROUP_ID,
			displayName: "Engineering",
			devices: [{ deviceId: "device-a", fingerprint: KEY_A, displayName: "Laptop", enabled: true }],
			projects: [
				{
					projectRef: PROJECT_REF_A,
					sourceProjectIdentity: PROJECT_A,
					displayName: "API",
					sourceFingerprint: "source-a",
					deterministicProjectIdentity: PROJECT_A,
					targetScopeId: "scope-engineering",
				},
				{
					projectRef: PROJECT_REF_C,
					sourceProjectIdentity: PROJECT_C,
					displayName: "New Project",
					sourceFingerprint: "source-c",
					deterministicProjectIdentity: PROJECT_C,
					targetScopeId: "scope-engineering",
				},
			],
			now: "2026-09-01T12:01:00.000Z",
		});
		db.prepare("UPDATE replication_scopes SET status = 'inactive' WHERE scope_id = ?").run(
			"scope-historical",
		);

		await expect(
			applyLegacyTeamSetupCompletionManifest(db, {
				coordinatorId: COORDINATOR_ID,
				groupId: GROUP_ID,
				freshRoster: FRESH_ROSTER,
				manifest,
			}),
		).resolves.toEqual(manifest);
		expect(
			db
				.prepare(
					`SELECT canonical_project_identity FROM project_recipients
					 WHERE recipient_kind = 'team' AND recipient_id = ? AND status = 'active'
					 ORDER BY canonical_project_identity`,
				)
				.pluck()
				.all(manifest.team_id),
		).toEqual([PROJECT_A]);
		expect(
			db
				.prepare(
					`SELECT project_pattern, workspace_identity FROM project_scope_mappings
					 WHERE source = 'reviewed_team_setup' ORDER BY project_pattern`,
				)
				.all(),
		).toEqual([{ project_pattern: PROJECT_A, workspace_identity: PROJECT_A }]);
		expect(
			db
				.prepare(
					"SELECT project_ref FROM legacy_team_setup_draft_projects WHERE attempt_id = ? ORDER BY project_ref",
				)
				.pluck()
				.all(replacement.attemptId),
		).toEqual([PROJECT_REF_A]);
		expect(
			areLegacyTeamSetupCompletionPolicyFactsAdditivelyCompatible(
				reconstructLegacyTeamSetupCompletionManifest(db, { candidateRef: CANDIDATE }),
				manifest,
			),
		).toBe(true);
		db.prepare(
			`INSERT INTO legacy_team_setup_draft_projects(
			 attempt_id, project_ref, source_project_identity, display_name, source_fingerprint,
			 resolution_kind, resolved_project_identity, target_scope_id, updated_at
			 ) VALUES (?, ?, ?, 'Cross-scope project', 'cross-scope-source', 'explicit', ?,
			 'scope-historical', ?)`,
		).run(replacement.attemptId, projectRefB, PROJECT_B, PROJECT_A, NOW);
		const applyCrossScopeProject = db.transaction(() =>
			applyAdditiveCanonicalLegacyTeamSetupProjectsInTransaction(db, {
				candidateRef: CANDIDATE,
				attemptId: replacement.attemptId,
				teamId: manifest.team_id,
				projectRefs: [projectRefB],
				completedAt: NOW,
			}),
		);
		expect(() => applyCrossScopeProject.immediate()).toThrow("team_setup_conflict");
		db.prepare(
			"DELETE FROM legacy_team_setup_draft_projects WHERE attempt_id = ? AND project_ref = ?",
		).run(replacement.attemptId, projectRefB);
		await expect(
			applyLegacyTeamSetupCompletionManifest(db, {
				coordinatorId: COORDINATOR_ID,
				groupId: GROUP_ID,
				freshRoster: FRESH_ROSTER,
				manifest,
			}),
		).resolves.toEqual(manifest);
		db.prepare(
			`UPDATE project_recipients
			 SET status = 'revoked', provenance = 'user', updated_at = ?
			 WHERE canonical_project_identity = ? AND recipient_kind = 'team' AND recipient_id = ?`,
		).run("2026-09-01T12:01:30.000Z", PROJECT_A, manifest.team_id);
		db.prepare(
			`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
			 VALUES ('identity-b', 'Person B', 0, 'active', ?, ?)`,
		).run(NOW, NOW);
		db.prepare(
			`UPDATE identity_devices SET identity_id = 'identity-b', updated_at = ?
			 WHERE device_id = 'device-a' AND status = 'active'`,
		).run("2026-09-01T12:01:30.000Z");
		db.prepare(
			`DELETE FROM project_scope_mappings
			 WHERE project_pattern = ? AND source = 'reviewed_team_setup'`,
		).run(PROJECT_A);
		db.prepare("UPDATE replication_scopes SET status = 'active' WHERE scope_id = ?").run(
			"scope-historical",
		);
		db.prepare("INSERT INTO sessions(started_at, project, git_remote) VALUES (?, ?, ?)").run(
			NOW,
			"Web workspace",
			PROJECT_B,
		);
		db.prepare(
			`INSERT INTO project_scope_mappings(
			 workspace_identity, project_pattern, scope_id, priority, source, created_at, updated_at
			 ) VALUES (?, ?, 'scope-engineering', 1000, 'user', ?, ?)`,
		).run(PROJECT_B, PROJECT_B, NOW, NOW);
		const completionCountBeforeFailedConvergence = db
			.prepare("SELECT COUNT(*) FROM legacy_team_setup_completions")
			.pluck()
			.get();
		let additiveFailure: unknown;
		try {
			await applyLegacyTeamSetupCompletionManifest(db, {
				coordinatorId: COORDINATOR_ID,
				groupId: GROUP_ID,
				freshRoster: FRESH_ROSTER,
				manifest,
			});
		} catch (error) {
			additiveFailure = error;
		}
		expect(additiveFailure).toBeInstanceOf(LegacyTeamSetupAdditiveConvergenceError);
		expect(additiveFailure).toMatchObject({ code: "team_setup_conflict" });
		expect(
			db.prepare("SELECT status FROM policy_teams WHERE team_id = ?").pluck().get(manifest.team_id),
		).toBe("active");
		expect(
			db
				.prepare(
					"SELECT project_ref FROM legacy_team_setup_draft_projects WHERE attempt_id = ? ORDER BY project_ref",
				)
				.pluck()
				.all(replacement.attemptId),
		).toEqual([PROJECT_REF_A]);
		expect(db.prepare("SELECT COUNT(*) FROM legacy_team_setup_completions").pluck().get()).toBe(
			completionCountBeforeFailedConvergence,
		);
		db.prepare(
			"DELETE FROM project_scope_mappings WHERE workspace_identity = ? AND source = 'user'",
		).run(PROJECT_B);
		seedRevokedProjectForConvergence(db, manifest.team_id, manifest.team.policy_revision);
		const insertNewerSession = db.prepare(
			"INSERT INTO sessions(started_at, project, git_remote) VALUES (?, ?, ?)",
		);
		for (let index = 0; index < 500; index += 1) {
			insertNewerSession.run(
				new Date(Date.parse(NOW) + (index + 1) * 1000).toISOString(),
				"API workspace",
				PROJECT_A,
			);
		}
		db.prepare(
			"UPDATE policy_teams SET display_name = 'Platform', revision = 'rename-revision' WHERE team_id = ?",
		).run(manifest.team_id);
		db.prepare(
			"UPDATE legacy_team_setup_drafts SET display_name = 'Platform' WHERE attempt_id = ?",
		).run(replacement.attemptId);
		const preservedTeam = db
			.prepare("SELECT * FROM policy_teams WHERE team_id = ?")
			.get(manifest.team_id);
		const preservedDraft = db
			.prepare("SELECT * FROM legacy_team_setup_drafts WHERE attempt_id = ?")
			.get(replacement.attemptId);
		const preservedCompletions = db
			.prepare(
				`SELECT * FROM legacy_team_setup_completions
				 WHERE candidate_ref = ? ORDER BY completed_at, finish_digest`,
			)
			.all(CANDIDATE);
		const preservedMemberships = db
			.prepare("SELECT * FROM policy_team_memberships WHERE team_id = ? ORDER BY identity_id")
			.all(manifest.team_id);
		const preservedDecisions = db
			.prepare("SELECT * FROM policy_team_device_decisions WHERE team_id = ? ORDER BY device_id")
			.all(manifest.team_id);
		await expect(
			applyLegacyTeamSetupCompletionManifest(db, {
				coordinatorId: COORDINATOR_ID,
				groupId: GROUP_ID,
				freshRoster: FRESH_ROSTER,
				manifest,
			}),
		).resolves.toEqual(manifest);
		expect(
			db
				.prepare(
					"SELECT last_attempt_at FROM recipient_policy_authority_states WHERE canonical_project_identity = ?",
				)
				.pluck()
				.get(PROJECT_B),
		).toBeNull();
		expect(
			db
				.prepare(
					`SELECT canonical_project_identity FROM project_recipients
					 WHERE recipient_kind = 'team' AND recipient_id = ? AND status = 'active'
					 ORDER BY canonical_project_identity`,
				)
				.pluck()
				.all(manifest.team_id),
		).toEqual([PROJECT_B]);
		expect(
			db
				.prepare(
					`SELECT project_pattern, workspace_identity FROM project_scope_mappings
					 WHERE source = 'reviewed_team_setup' ORDER BY project_pattern`,
				)
				.all(),
		).toEqual([{ project_pattern: PROJECT_B, workspace_identity: PROJECT_B }]);
		expect(
			db
				.prepare(
					`SELECT status, provenance, policy_revision FROM project_recipients
					 WHERE canonical_project_identity = ? AND recipient_kind = 'team' AND recipient_id = ?`,
				)
				.get(PROJECT_A, manifest.team_id),
		).toEqual({
			status: "revoked",
			provenance: "user",
			policy_revision: manifest.team.policy_revision,
		});
		expect(
			db
				.prepare(
					`SELECT status, provenance, policy_revision FROM project_recipients
					 WHERE canonical_project_identity = ? AND recipient_kind = 'team' AND recipient_id = ?`,
				)
				.get(PROJECT_B, manifest.team_id),
		).toEqual({
			status: "active",
			provenance: "reviewed_team_setup",
			policy_revision: "rename-revision",
		});
		expect(
			db
				.prepare(
					"SELECT display_name FROM legacy_team_setup_draft_projects WHERE attempt_id = ? AND project_ref = ?",
				)
				.pluck()
				.get(replacement.attemptId, projectRefB),
		).toBe("Web workspace");
		expect(
			db
				.prepare("SELECT display_name, revision FROM policy_teams WHERE team_id = ?")
				.get(manifest.team_id),
		).toEqual({ display_name: "Platform", revision: "rename-revision" });
		expect(
			db
				.prepare("SELECT display_name FROM legacy_team_setup_drafts WHERE attempt_id = ?")
				.pluck()
				.get(replacement.attemptId),
		).toBe("Platform");
		expect(
			db
				.prepare("SELECT state FROM legacy_team_setup_drafts WHERE attempt_id = ?")
				.pluck()
				.get(replacement.attemptId),
		).toBe("completed");
		expect(
			db
				.prepare(
					"SELECT identity_id FROM identity_devices WHERE device_id = 'device-a' AND status = 'active'",
				)
				.pluck()
				.get(),
		).toBe("identity-b");
		expect(
			db.prepare("SELECT * FROM policy_teams WHERE team_id = ?").get(manifest.team_id),
		).toEqual(preservedTeam);
		expect(
			db
				.prepare("SELECT * FROM legacy_team_setup_drafts WHERE attempt_id = ?")
				.get(replacement.attemptId),
		).toEqual(preservedDraft);
		expect(
			db
				.prepare(
					`SELECT * FROM legacy_team_setup_completions
					 WHERE candidate_ref = ? ORDER BY completed_at, finish_digest`,
				)
				.all(CANDIDATE),
		).toEqual(preservedCompletions);
		expect(
			db
				.prepare("SELECT * FROM policy_team_memberships WHERE team_id = ? ORDER BY identity_id")
				.all(manifest.team_id),
		).toEqual(preservedMemberships);
		expect(
			db
				.prepare("SELECT * FROM policy_team_device_decisions WHERE team_id = ? ORDER BY device_id")
				.all(manifest.team_id),
		).toEqual(preservedDecisions);

		const additiveFacts = {
			mappings: db.prepare("SELECT * FROM project_scope_mappings ORDER BY id").all(),
			recipients: db
				.prepare(
					`SELECT * FROM project_recipients
					 WHERE recipient_kind = 'team' AND recipient_id = ? ORDER BY canonical_project_identity`,
				)
				.all(manifest.team_id),
			projects: db
				.prepare(
					"SELECT * FROM legacy_team_setup_draft_projects WHERE attempt_id = ? ORDER BY project_ref",
				)
				.all(replacement.attemptId),
		};
		await expect(
			applyLegacyTeamSetupCompletionManifest(db, {
				coordinatorId: COORDINATOR_ID,
				groupId: GROUP_ID,
				freshRoster: FRESH_ROSTER,
				manifest,
			}),
		).resolves.toEqual(manifest);
		expect({
			mappings: db.prepare("SELECT * FROM project_scope_mappings ORDER BY id").all(),
			recipients: db
				.prepare(
					`SELECT * FROM project_recipients
					 WHERE recipient_kind = 'team' AND recipient_id = ? ORDER BY canonical_project_identity`,
				)
				.all(manifest.team_id),
			projects: db
				.prepare(
					"SELECT * FROM legacy_team_setup_draft_projects WHERE attempt_id = ? ORDER BY project_ref",
				)
				.all(replacement.attemptId),
		}).toEqual(additiveFacts);
	});

	it("preserves a supported linked Team rename when reconciling the original manifest", async () => {
		const draft = readyDraft();
		const manifest = deriveLegacyTeamSetupCompletionManifest(db, {
			candidateRef: draft.candidateRef,
			attemptId: draft.attemptId,
			completedAt: NOW,
		});
		await applyLegacyTeamSetupCompletionManifest(db, {
			coordinatorId: COORDINATOR_ID,
			groupId: GROUP_ID,
			freshRoster: FRESH_ROSTER,
			manifest,
		});
		db.prepare(
			"UPDATE policy_teams SET display_name = 'Platform', revision = 'rename-revision'",
		).run();
		db.prepare(
			"UPDATE legacy_team_setup_drafts SET display_name = 'Platform' WHERE attempt_id = ?",
		).run(draft.attemptId);

		await expect(
			applyLegacyTeamSetupCompletionManifest(db, {
				coordinatorId: COORDINATOR_ID,
				groupId: GROUP_ID,
				freshRoster: FRESH_ROSTER,
				manifest,
			}),
		).resolves.toEqual(manifest);
		expect(db.prepare("SELECT display_name, revision FROM policy_teams").get()).toEqual({
			display_name: "Platform",
			revision: "rename-revision",
		});
	});

	it("keeps the completion key stable across exact re-applications of a completed draft", async () => {
		const draft = readyDraft();
		const manifest = deriveLegacyTeamSetupCompletionManifest(db, {
			candidateRef: draft.candidateRef,
			attemptId: draft.attemptId,
			completedAt: NOW,
		});
		const localPreview = inspectLegacyTeamSetupActivation(db, {
			candidateRef: draft.candidateRef,
			attemptId: draft.attemptId,
		});
		await applyLegacyTeamSetupCompletionManifest(db, {
			coordinatorId: COORDINATOR_ID,
			groupId: GROUP_ID,
			freshRoster: FRESH_ROSTER,
			manifest,
		});
		const completionKeys = () =>
			db
				.prepare(
					`SELECT draft.finish_digest AS draft_key, completion.finish_digest AS completion_key
					 FROM legacy_team_setup_drafts AS draft
					 JOIN legacy_team_setup_completions AS completion
					   ON completion.attempt_id = draft.attempt_id
					 WHERE draft.attempt_id = ?`,
				)
				.all(draft.attemptId);
		expect(completionKeys()).toEqual([
			{ draft_key: localPreview.finishDigest, completion_key: localPreview.finishDigest },
		]);

		// Force the full re-apply path (reconstruction reports a rename conflict)
		// twice: neither retry may rotate the key or append a completion row.
		for (let attempt = 0; attempt < 2; attempt += 1) {
			db.prepare("UPDATE policy_teams SET display_name = 'Platform'").run();
			db.prepare(
				"UPDATE legacy_team_setup_drafts SET display_name = 'Platform' WHERE attempt_id = ?",
			).run(draft.attemptId);
			await expect(
				applyLegacyTeamSetupCompletionManifest(db, {
					coordinatorId: COORDINATOR_ID,
					groupId: GROUP_ID,
					freshRoster: FRESH_ROSTER,
					manifest,
				}),
			).resolves.toEqual(manifest);
			expect(completionKeys()).toEqual([
				{ draft_key: localPreview.finishDigest, completion_key: localPreview.finishDigest },
			]);
		}
		await expect(
			finishLegacyTeamSetupActivation(db, {
				candidateRef: CANDIDATE,
				attemptId: draft.attemptId,
				finishDigest: localPreview.finishDigest,
				confirmedAccessDeltaDigest: localPreview.accessDeltaDigest,
				loadFreshRoster: async () => [],
				loadProjectInventory: () => [],
			}),
		).resolves.toMatchObject({ status: "completed", teamId: manifest.team_id });
	});

	it("treats a changed completion timestamp as metadata-only during replay", async () => {
		const draft = readyDraft();
		const manifest = deriveLegacyTeamSetupCompletionManifest(db, {
			candidateRef: draft.candidateRef,
			attemptId: draft.attemptId,
			completedAt: NOW,
		});
		await applyLegacyTeamSetupCompletionManifest(db, {
			coordinatorId: COORDINATOR_ID,
			groupId: GROUP_ID,
			freshRoster: FRESH_ROSTER,
			manifest,
		});
		const restampedManifest = {
			...manifest,
			completed_at: "2026-09-01T12:01:00.000Z",
		};

		await expect(
			applyLegacyTeamSetupCompletionManifest(db, {
				coordinatorId: COORDINATOR_ID,
				groupId: GROUP_ID,
				freshRoster: FRESH_ROSTER,
				manifest: restampedManifest,
			}),
		).resolves.toEqual(restampedManifest);
		expect(db.prepare("SELECT status FROM policy_teams").pluck().get()).toBe("active");
		expect(db.prepare("SELECT COUNT(*) FROM legacy_team_setup_completions").pluck().get()).toBe(1);
	});

	it("preserves completed policy when local Project candidates exceed the apply limit", async () => {
		const draft = readyDraft();
		const manifest = deriveLegacyTeamSetupCompletionManifest(db, {
			candidateRef: draft.candidateRef,
			attemptId: draft.attemptId,
			completedAt: NOW,
		});
		await applyLegacyTeamSetupCompletionManifest(db, {
			coordinatorId: COORDINATOR_ID,
			groupId: GROUP_ID,
			freshRoster: FRESH_ROSTER,
			manifest,
		});
		const insertSession = db.prepare(
			"INSERT INTO sessions(started_at, project, git_remote) VALUES (?, ?, ?)",
		);
		const insertCandidates = db.transaction(() => {
			for (let index = 0; index <= 500; index += 1) {
				insertSession.run(NOW, `Project ${index}`, `https://git.example.invalid/acme/${index}.git`);
			}
		});
		insertCandidates();

		const application = applyLegacyTeamSetupCompletionManifest(db, {
			coordinatorId: COORDINATOR_ID,
			groupId: GROUP_ID,
			freshRoster: FRESH_ROSTER,
			manifest: { ...manifest, completed_at: "2026-09-01T12:01:00.000Z" },
		});

		await expectCompatibleCapacityFailure(application);
		expect(db.prepare("SELECT status FROM policy_teams").pluck().get()).toBe("active");
	});

	it("preserves completed policy when the local Project scan exceeds its budget", async () => {
		const draft = readyDraft();
		const manifest = deriveLegacyTeamSetupCompletionManifest(db, {
			candidateRef: draft.candidateRef,
			attemptId: draft.attemptId,
			completedAt: NOW,
		});
		await applyLegacyTeamSetupCompletionManifest(db, {
			coordinatorId: COORDINATOR_ID,
			groupId: GROUP_ID,
			freshRoster: FRESH_ROSTER,
			manifest,
		});
		// The scan budget bounds distinct candidates, not raw session count: a
		// large history on one Project must not trip it. Overflow requires more
		// distinct Projects than the budget.
		const insertSession = db.prepare(
			"INSERT INTO sessions(started_at, project, git_remote) VALUES (?, ?, ?)",
		);
		const fillScanBudget = db.transaction(() => {
			for (let index = 0; index <= 10_000; index += 1) {
				insertSession.run(
					NOW,
					`Distinct project ${index}`,
					`git@example.com:org/repo-${index}.git`,
				);
			}
		});
		fillScanBudget();

		const application = applyLegacyTeamSetupCompletionManifest(db, {
			coordinatorId: COORDINATOR_ID,
			groupId: GROUP_ID,
			freshRoster: FRESH_ROSTER,
			manifest: { ...manifest, completed_at: "2026-09-01T12:01:00.000Z" },
		});

		await expectCompatibleCapacityFailure(application);
		expect(db.prepare("SELECT status FROM policy_teams").pluck().get()).toBe("active");
	});

	it("applies completed policy when a large single-Project history fits the scan budget", async () => {
		// Regression: the previous guard pre-rejected any DB with more sessions
		// than the budget regardless of distinct Projects, blocking real users.
		const draft = readyDraft();
		const manifest = deriveLegacyTeamSetupCompletionManifest(db, {
			candidateRef: draft.candidateRef,
			attemptId: draft.attemptId,
			completedAt: NOW,
		});
		const insertSession = db.prepare(
			"INSERT INTO sessions(started_at, project, git_remote) VALUES (?, ?, ?)",
		);
		db.transaction(() => {
			for (let index = 0; index <= 10_000; index += 1) {
				insertSession.run(NOW, "Repeated project", PROJECT_A);
			}
		})();

		await expect(
			applyLegacyTeamSetupCompletionManifest(db, {
				coordinatorId: COORDINATOR_ID,
				groupId: GROUP_ID,
				freshRoster: FRESH_ROSTER,
				manifest,
			}),
		).resolves.toBeDefined();
		expect(db.prepare("SELECT status FROM policy_teams").pluck().get()).toBe("active");
	});

	it("preserves an active Team rename when applying the original manifest to a replacement draft", async () => {
		const draft = readyDraft();
		const manifest = deriveLegacyTeamSetupCompletionManifest(db, {
			candidateRef: draft.candidateRef,
			attemptId: draft.attemptId,
			completedAt: NOW,
		});
		await applyLegacyTeamSetupCompletionManifest(db, {
			coordinatorId: COORDINATOR_ID,
			groupId: GROUP_ID,
			freshRoster: FRESH_ROSTER,
			manifest,
		});
		const expandedRoster = [
			...FRESH_ROSTER,
			{
				deviceId: "device-b",
				fingerprint: "b".repeat(64),
				displayName: "Tablet",
				enabled: true,
			},
		];
		const replacement = refreshLegacyTeamSetupDraft(db, {
			candidateId: CANDIDATE,
			coordinatorId: COORDINATOR_ID,
			groupId: GROUP_ID,
			displayName: "Platform",
			devices: expandedRoster,
			projects: [],
			now: "2026-09-01T12:01:00.000Z",
		});
		db.prepare(
			"UPDATE policy_teams SET display_name = 'Platform', revision = 'rename-revision'",
		).run();
		db.prepare("UPDATE legacy_team_setup_drafts SET display_name = 'Platform'").run();

		await expect(
			applyLegacyTeamSetupCompletionManifest(db, {
				coordinatorId: COORDINATOR_ID,
				groupId: GROUP_ID,
				freshRoster: expandedRoster,
				manifest,
			}),
		).resolves.toEqual(manifest);
		expect(db.prepare("SELECT display_name, revision FROM policy_teams").get()).toEqual({
			display_name: "Platform",
			revision: manifest.team.policy_revision,
		});
		expect(
			db
				.prepare("SELECT display_name, state FROM legacy_team_setup_drafts WHERE attempt_id = ?")
				.get(replacement.attemptId),
		).toEqual({ display_name: "Platform", state: "completed" });
	});

	it("validates fresh included-device evidence before completed replay", async () => {
		const draft = readyDraft();
		const manifest = deriveLegacyTeamSetupCompletionManifest(db, {
			candidateRef: draft.candidateRef,
			attemptId: draft.attemptId,
			completedAt: NOW,
		});
		await applyLegacyTeamSetupCompletionManifest(db, {
			coordinatorId: COORDINATOR_ID,
			groupId: GROUP_ID,
			freshRoster: FRESH_ROSTER,
			manifest,
		});

		await expect(
			applyLegacyTeamSetupCompletionManifest(db, {
				coordinatorId: COORDINATOR_ID,
				groupId: GROUP_ID,
				freshRoster: [
					{ deviceId: "device-a", fingerprint: "key-b", displayName: "Laptop", enabled: true },
				],
				manifest,
			}),
		).rejects.toThrow("team_setup_completion_invalid");
		await expect(
			applyLegacyTeamSetupCompletionManifest(db, {
				coordinatorId: COORDINATOR_ID,
				groupId: GROUP_ID,
				freshRoster: FRESH_ROSTER,
				manifest,
			}),
		).resolves.toEqual(manifest);
		await expect(
			applyLegacyTeamSetupCompletionManifest(db, {
				coordinatorId: COORDINATOR_ID,
				groupId: GROUP_ID,
				freshRoster: [
					{ deviceId: "device-a", fingerprint: "key-b", displayName: "Laptop", enabled: true },
				],
				manifest,
			}),
		).rejects.toThrow("team_setup_completion_invalid");
		await expect(
			applyLegacyTeamSetupCompletionManifest(db, {
				coordinatorId: COORDINATOR_ID,
				groupId: GROUP_ID,
				freshRoster: FRESH_ROSTER,
				manifest,
			}),
		).resolves.toEqual(manifest);
		// Quarantine cleared the completion key, so recovery mints a new one; the
		// second recovery then reuses it instead of rotating again.
		expect(db.prepare("SELECT COUNT(*) FROM legacy_team_setup_completions").pluck().get()).toBe(2);

		await expect(
			applyLegacyTeamSetupCompletionManifest(db, {
				coordinatorId: COORDINATOR_ID,
				groupId: GROUP_ID,
				freshRoster: [
					{ deviceId: "device-a", fingerprint: "key-b", displayName: "Laptop", enabled: true },
				],
				manifest,
			}),
		).rejects.toThrow("team_setup_completion_invalid");
		db.prepare(
			`UPDATE legacy_team_setup_completions SET completed_team_id = 'unexpected-team'
			 WHERE rowid = (SELECT MAX(rowid) FROM legacy_team_setup_completions)`,
		).run();
		await expect(
			applyLegacyTeamSetupCompletionManifest(db, {
				coordinatorId: COORDINATOR_ID,
				groupId: GROUP_ID,
				freshRoster: FRESH_ROSTER,
				manifest,
			}),
		).rejects.toThrow("team_setup_completion_invalid");
		expect(
			db.prepare("SELECT status FROM policy_teams WHERE team_id = ?").pluck().get(manifest.team_id),
		).toBe("inactive");
	});

	it("rejects a canonical completion when an included device was re-keyed", async () => {
		const draft = readyDraft();
		const manifest = deriveLegacyTeamSetupCompletionManifest(db, {
			candidateRef: draft.candidateRef,
			attemptId: draft.attemptId,
			completedAt: NOW,
		});
		const replacement = refreshLegacyTeamSetupDraft(db, {
			candidateId: CANDIDATE,
			coordinatorId: COORDINATOR_ID,
			groupId: GROUP_ID,
			displayName: "Engineering",
			devices: [
				{
					deviceId: "device-a",
					fingerprint: "key-b",
					displayName: "Laptop",
					enabled: true,
				},
			],
			projects: [],
			now: "2026-09-01T12:01:00.000Z",
		});
		await expect(
			applyLegacyTeamSetupCompletionManifest(db, {
				coordinatorId: COORDINATOR_ID,
				groupId: GROUP_ID,
				freshRoster: [
					{ deviceId: "device-a", fingerprint: "key-b", displayName: "Laptop", enabled: true },
				],
				manifest,
			}),
		).rejects.toThrow("team_setup_completion_invalid");
		expect(
			db
				.prepare(
					"SELECT state, key_fingerprint FROM legacy_team_setup_drafts JOIN legacy_team_setup_draft_devices USING (attempt_id) WHERE attempt_id = ?",
				)
				.get(replacement.attemptId),
		).toEqual({ state: "needs_setup", key_fingerprint: "key-b" });
		expect(db.prepare("SELECT COUNT(*) FROM policy_teams").pluck().get()).toBe(0);
	});

	it("rejects a canonical completion when an included device was disabled", async () => {
		const draft = readyDraft();
		const manifest = deriveLegacyTeamSetupCompletionManifest(db, {
			candidateRef: draft.candidateRef,
			attemptId: draft.attemptId,
			completedAt: NOW,
		});

		await expect(
			applyLegacyTeamSetupCompletionManifest(db, {
				coordinatorId: COORDINATOR_ID,
				groupId: GROUP_ID,
				freshRoster: [
					{ deviceId: "device-a", fingerprint: KEY_A, displayName: "Laptop", enabled: false },
				],
				manifest,
			}),
		).rejects.toThrow("team_setup_completion_invalid");
		expect(db.prepare("SELECT COUNT(*) FROM policy_teams").pluck().get()).toBe(0);
	});

	it("contains active policy when canonical apply fails on a replacement draft", async () => {
		const draft = readyDraft();
		const manifest = deriveLegacyTeamSetupCompletionManifest(db, {
			candidateRef: draft.candidateRef,
			attemptId: draft.attemptId,
			completedAt: NOW,
		});
		await applyLegacyTeamSetupCompletionManifest(db, {
			coordinatorId: COORDINATOR_ID,
			groupId: GROUP_ID,
			freshRoster: FRESH_ROSTER,
			manifest,
		});
		const replacement = refreshLegacyTeamSetupDraft(db, {
			candidateId: CANDIDATE,
			coordinatorId: COORDINATOR_ID,
			groupId: GROUP_ID,
			displayName: "Engineering",
			devices: [
				{
					deviceId: "device-a",
					fingerprint: KEY_A,
					displayName: "Laptop",
					enabled: true,
				},
			],
			projects: [],
			now: "2026-09-01T12:01:00.000Z",
		});
		db.prepare(
			`INSERT INTO project_recipients(
			 canonical_project_identity, recipient_kind, recipient_id, status, provenance,
			 policy_revision, migration_state, source_fingerprint, idempotency_key,
			 created_at, updated_at
			 ) VALUES ('project-private', 'team', ?, 'active', 'reviewed_team_setup',
			 'local-revision', 'completed', 'local-source', 'local-key', ?, ?)`,
		).run(manifest.team_id, NOW, NOW);
		db.prepare("UPDATE actors SET status = 'inactive' WHERE actor_id = 'identity-a'").run();

		await expect(
			applyLegacyTeamSetupCompletionManifest(db, {
				coordinatorId: COORDINATOR_ID,
				groupId: GROUP_ID,
				freshRoster: FRESH_ROSTER,
				manifest,
			}),
		).rejects.toThrow("team_setup_conflict");
		expect(
			db.prepare("SELECT status FROM policy_teams WHERE team_id = ?").pluck().get(manifest.team_id),
		).toBe("inactive");
		expect(
			db
				.prepare(
					`SELECT status FROM project_recipients
					 WHERE canonical_project_identity = 'project-private'`,
				)
				.pluck()
				.get(),
		).toBe("revoked");
		expect(replacement.state).toBe("needs_setup");
	});

	it("quarantines divergent local policy when Project resolution exceeds its budget", async () => {
		const draft = readyDraft();
		db.prepare(
			`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
			 VALUES ('identity-b', 'Person B', 0, 'active', ?, ?)`,
		).run(NOW, NOW);
		const localManifest = deriveLegacyTeamSetupCompletionManifest(db, {
			candidateRef: draft.candidateRef,
			attemptId: draft.attemptId,
			completedAt: NOW,
		});
		db.prepare(
			"UPDATE legacy_team_setup_draft_devices SET target_identity_id = 'identity-b' WHERE attempt_id = ?",
		).run(draft.attemptId);
		const canonicalManifest = deriveLegacyTeamSetupCompletionManifest(db, {
			candidateRef: draft.candidateRef,
			attemptId: draft.attemptId,
			completedAt: NOW,
		});
		db.prepare(
			"UPDATE legacy_team_setup_draft_devices SET target_identity_id = 'identity-a' WHERE attempt_id = ?",
		).run(draft.attemptId);
		await applyLegacyTeamSetupCompletionManifest(db, {
			coordinatorId: COORDINATOR_ID,
			groupId: GROUP_ID,
			freshRoster: FRESH_ROSTER,
			manifest: localManifest,
		});
		expect(db.prepare("SELECT status FROM policy_teams").pluck().get()).toBe("active");
		const insertSession = db.prepare(
			"INSERT INTO sessions(started_at, project, git_remote) VALUES (?, ?, ?)",
		);
		db.transaction(() => {
			for (let index = 0; index <= 10_000; index += 1) {
				insertSession.run(
					NOW,
					`Distinct project ${index}`,
					`git@example.com:org/repo-${index}.git`,
				);
			}
		})();

		// The winner diverges from the active local policy and cannot be applied
		// while the local inventory is over budget, so the superseded policy must
		// not stay active across retries that keep failing the same way.
		await expect(
			applyLegacyTeamSetupCompletionManifest(db, {
				coordinatorId: COORDINATOR_ID,
				groupId: GROUP_ID,
				freshRoster: FRESH_ROSTER,
				manifest: canonicalManifest,
			}),
		).rejects.toThrow("team_setup_roster_unavailable");
		expect(db.prepare("SELECT status FROM policy_teams").pluck().get()).toBe("inactive");
	});

	it("preserves a proven rename when a divergent winner is re-applied over a completed draft", async () => {
		const draft = readyDraft();
		db.prepare(
			`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
			 VALUES ('identity-b', 'Person B', 0, 'active', ?, ?)`,
		).run(NOW, NOW);
		const localManifest = deriveLegacyTeamSetupCompletionManifest(db, {
			candidateRef: draft.candidateRef,
			attemptId: draft.attemptId,
			completedAt: NOW,
		});
		db.prepare(
			"UPDATE legacy_team_setup_draft_devices SET target_identity_id = 'identity-b' WHERE attempt_id = ?",
		).run(draft.attemptId);
		const divergentManifest = deriveLegacyTeamSetupCompletionManifest(db, {
			candidateRef: draft.candidateRef,
			attemptId: draft.attemptId,
			completedAt: NOW,
		});
		db.prepare(
			"UPDATE legacy_team_setup_draft_devices SET target_identity_id = 'identity-a' WHERE attempt_id = ?",
		).run(draft.attemptId);
		await applyLegacyTeamSetupCompletionManifest(db, {
			coordinatorId: COORDINATOR_ID,
			groupId: GROUP_ID,
			freshRoster: FRESH_ROSTER,
			manifest: localManifest,
		});
		// The user renames the completed Team through the real rename path.
		await renameRecipientPolicyTeam(db, {
			teamId: localManifest.team_id,
			displayName: "Platform",
			expectedDisplayName: localManifest.team.display_name,
			configuredCoordinatorGroups: [{ coordinatorId: COORDINATOR_ID, groupId: GROUP_ID }],
			renameCoordinatorGroup: async () => true,
			now: "2026-09-01T12:00:30.000Z",
		});

		await expect(
			applyLegacyTeamSetupCompletionManifest(db, {
				coordinatorId: COORDINATOR_ID,
				groupId: GROUP_ID,
				freshRoster: FRESH_ROSTER,
				manifest: divergentManifest,
			}),
		).resolves.toEqual(divergentManifest);
		// Memberships converge on the winner while the proven rename survives.
		expect(
			db
				.prepare("SELECT display_name, revision FROM policy_teams WHERE team_id = ?")
				.get(divergentManifest.team_id),
		).toEqual({ display_name: "Platform", revision: divergentManifest.team.policy_revision });
		expect(
			db
				.prepare(
					"SELECT identity_id FROM identity_devices WHERE device_id = 'device-a' AND status = 'active'",
				)
				.pluck()
				.get(),
		).toBe("identity-b");
	});

	it("supersedes a divergent pre-protocol local completion", async () => {
		const draft = readyDraft();
		db.prepare(
			`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
			 VALUES ('identity-b', 'Person B', 0, 'active', ?, ?)`,
		).run(NOW, NOW);
		const localManifest = deriveLegacyTeamSetupCompletionManifest(db, {
			candidateRef: draft.candidateRef,
			attemptId: draft.attemptId,
			completedAt: NOW,
		});
		db.prepare("UPDATE legacy_team_setup_drafts SET display_name = ? WHERE attempt_id = ?").run(
			"Platform",
			draft.attemptId,
		);
		db.prepare(
			"UPDATE legacy_team_setup_draft_devices SET target_identity_id = 'identity-b' WHERE attempt_id = ?",
		).run(draft.attemptId);
		const canonicalManifest = deriveLegacyTeamSetupCompletionManifest(db, {
			candidateRef: draft.candidateRef,
			attemptId: draft.attemptId,
			completedAt: NOW,
		});
		db.prepare("UPDATE legacy_team_setup_drafts SET display_name = ? WHERE attempt_id = ?").run(
			"Engineering",
			draft.attemptId,
		);
		db.prepare(
			"UPDATE legacy_team_setup_draft_devices SET target_identity_id = 'identity-a' WHERE attempt_id = ?",
		).run(draft.attemptId);

		await applyLegacyTeamSetupCompletionManifest(db, {
			coordinatorId: COORDINATOR_ID,
			groupId: GROUP_ID,
			freshRoster: FRESH_ROSTER,
			manifest: localManifest,
		});
		const oldCompletion = db
			.prepare(
				`SELECT finish_digest, confirmed_access_delta_digest
				 FROM legacy_team_setup_completions WHERE attempt_id = ?`,
			)
			.get(draft.attemptId) as {
			finish_digest: string;
			confirmed_access_delta_digest: string;
		};

		await expect(
			applyLegacyTeamSetupCompletionManifest(db, {
				coordinatorId: COORDINATOR_ID,
				groupId: GROUP_ID,
				freshRoster: FRESH_ROSTER,
				manifest: canonicalManifest,
			}),
		).resolves.toEqual(canonicalManifest);
		expect(reconstructLegacyTeamSetupCompletionManifest(db, { candidateRef: CANDIDATE })).toEqual(
			canonicalManifest,
		);
		expect(
			db
				.prepare("SELECT display_name FROM policy_teams WHERE team_id = ?")
				.pluck()
				.get(canonicalManifest.team_id),
		).toBe("Platform");
		expect(
			db
				.prepare(
					"SELECT identity_id FROM identity_devices WHERE device_id = 'device-a' AND status = 'active'",
				)
				.pluck()
				.get(),
		).toBe("identity-b");
		await expect(
			finishLegacyTeamSetupActivation(db, {
				candidateRef: CANDIDATE,
				attemptId: draft.attemptId,
				finishDigest: oldCompletion.finish_digest,
				confirmedAccessDeltaDigest: oldCompletion.confirmed_access_delta_digest,
				loadFreshRoster: async () => [],
				loadProjectInventory: () => [],
			}),
		).rejects.toThrow("team_setup_confirmation_stale");
	});

	it.each([
		{ state: "active", cleanup: true },
		{ state: "legacy-contained", cleanup: true },
		{ state: "independently-inactive", cleanup: false },
		{ state: "non-setup-owned", cleanup: false },
		{ state: "missing-team", cleanup: false },
		{ state: "unbound-contained", cleanup: false },
	])(
		"containment preserves ownership and is idempotent for $state policy",
		async ({ state, cleanup }) => {
			const draft = readyDraft();
			const manifest = deriveLegacyTeamSetupCompletionManifest(db, {
				candidateRef: CANDIDATE,
				attemptId: draft.attemptId,
				completedAt: NOW,
			});
			await applyLegacyTeamSetupCompletionManifest(db, {
				coordinatorId: COORDINATOR_ID,
				groupId: GROUP_ID,
				freshRoster: FRESH_ROSTER,
				manifest,
			});
			const insertScope = db.prepare(`INSERT INTO replication_scopes(
			scope_id, label, kind, authority_type, coordinator_id, group_id, status, created_at, updated_at
		) VALUES (?, 'Scope', 'team', 'coordinator', ?, ?, ?, ?, ?)`);
			insertScope.run("retired-scope", COORDINATOR_ID, GROUP_ID, "inactive", NOW, NOW);
			insertScope.run("other-group", COORDINATOR_ID, "other-group", "active", NOW, NOW);
			insertScope.run("other-coordinator", "other-coordinator", GROUP_ID, "active", NOW, NOW);
			insertScope.run("locally-managed", COORDINATOR_ID, GROUP_ID, "active", NOW, NOW);
			db.prepare("UPDATE replication_scopes SET authority_type = 'local' WHERE scope_id = ?").run(
				"locally-managed",
			);
			const insertMapping = db.prepare(`INSERT INTO project_scope_mappings(
			workspace_identity, project_pattern, scope_id, priority, source, created_at, updated_at
		) VALUES (?, ?, ?, 1000, ?, ?, ?)`);
			for (const [project, scope, source] of [
				[PROJECT_A, "scope-engineering", "reviewed_team_setup"],
				[PROJECT_B, "retired-scope", "reviewed_team_setup"],
				["manual", "scope-engineering", "user"],
				["foreign-group", "other-group", "reviewed_team_setup"],
				["foreign-coordinator", "other-coordinator", "reviewed_team_setup"],
				["locally-managed", "locally-managed", "reviewed_team_setup"],
			])
				insertMapping.run(project, project, scope, source, NOW, NOW);
			const session = db.prepare(
				"INSERT INTO sessions(started_at, project, git_remote) VALUES (?, ?, ?)",
			);
			const before = Number(session.run(NOW, "api", PROJECT_A).lastInsertRowid);
			expect(resolveSessionScopeId(db, { sessionId: before })).toBe("scope-engineering");
			seedPriorContainmentState(db, state, manifest.team_id, draft.attemptId);
			const previousMappings = containmentMappingsSnapshot(db);
			const affectedProjects = seedContainmentWakeAuthority(db, {
				teamId: manifest.team_id,
				revision: manifest.team.policy_revision,
				state,
			});
			const previousPolicy = containmentPolicySnapshot(db);

			await containLegacyTeamSetupCompletionConflict(db, {
				coordinatorId: COORDINATOR_ID,
				groupId: GROUP_ID,
			});
			if (state !== "active") expect(containmentPolicySnapshot(db)).toEqual(previousPolicy);
			if (!cleanup) expect(containmentMappingsSnapshot(db)).toEqual(previousMappings);
			const containedPolicy = containmentPolicySnapshot(db);
			const containedMappings = containmentMappingsSnapshot(db);
			await containLegacyTeamSetupCompletionConflict(db, {
				coordinatorId: COORDINATOR_ID,
				groupId: GROUP_ID,
			});
			expect(containmentPolicySnapshot(db)).toEqual(containedPolicy);
			expect(containmentMappingsSnapshot(db)).toEqual(containedMappings);
			expectContainmentWake(db, affectedProjects, state);
			const after = Number(session.run(NOW, "api", PROJECT_A).lastInsertRowid);
			expect(resolveSessionScopeId(db, { sessionId: after })).toBe(
				cleanup ? "local-default" : "scope-engineering",
			);
			if (!cleanup) return;
			expect(
				db
					.prepare("SELECT project_pattern FROM project_scope_mappings ORDER BY project_pattern")
					.pluck()
					.all(),
			).toEqual(["foreign-coordinator", "foreign-group", "locally-managed", "manual"]);
		},
	);

	it("quarantines divergent local policy when the canonical winner cannot be applied", async () => {
		const draft = readyDraft();
		db.prepare(
			`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
			 VALUES ('identity-b', 'Person B', 0, 'active', ?, ?)`,
		).run(NOW, NOW);
		const localManifest = deriveLegacyTeamSetupCompletionManifest(db, {
			candidateRef: draft.candidateRef,
			attemptId: draft.attemptId,
			completedAt: NOW,
		});
		db.prepare("UPDATE legacy_team_setup_drafts SET display_name = ? WHERE attempt_id = ?").run(
			"Platform",
			draft.attemptId,
		);
		db.prepare(
			"UPDATE legacy_team_setup_draft_devices SET target_identity_id = 'identity-b' WHERE attempt_id = ?",
		).run(draft.attemptId);
		const canonicalManifest = deriveLegacyTeamSetupCompletionManifest(db, {
			candidateRef: draft.candidateRef,
			attemptId: draft.attemptId,
			completedAt: NOW,
		});
		db.prepare("UPDATE legacy_team_setup_drafts SET display_name = ? WHERE attempt_id = ?").run(
			"Engineering",
			draft.attemptId,
		);
		const applyCanonical = () =>
			applyLegacyTeamSetupCompletionManifest(db, {
				coordinatorId: COORDINATOR_ID,
				groupId: GROUP_ID,
				freshRoster: FRESH_ROSTER,
				manifest: canonicalManifest,
			});
		db.prepare(
			"UPDATE legacy_team_setup_draft_devices SET target_identity_id = 'identity-a' WHERE attempt_id = ?",
		).run(draft.attemptId);
		await applyLegacyTeamSetupCompletionManifest(db, {
			coordinatorId: COORDINATOR_ID,
			groupId: GROUP_ID,
			freshRoster: FRESH_ROSTER,
			manifest: localManifest,
		});
		const oldCompletion = db
			.prepare(
				`SELECT finish_digest, confirmed_access_delta_digest
				 FROM legacy_team_setup_completions WHERE attempt_id = ?`,
			)
			.get(draft.attemptId) as {
			finish_digest: string;
			confirmed_access_delta_digest: string;
		};
		db.prepare(
			`INSERT INTO project_recipients(
			 canonical_project_identity, recipient_kind, recipient_id, status, provenance,
			 policy_revision, migration_state, source_fingerprint, idempotency_key,
			 created_at, updated_at
			 ) VALUES ('project-private', 'team', ?, 'active', 'reviewed_team_setup',
			 'local-revision', 'completed', 'local-source', 'local-key', ?, ?)`,
		).run(canonicalManifest.team_id, NOW, NOW);
		db.prepare("UPDATE actors SET status = 'inactive' WHERE actor_id = 'identity-b'").run();
		// The Team's Project is mapped to the setup group's scope, which also holds
		// a device outside the roster and this device.
		db.prepare(
			`INSERT INTO project_scope_mappings(workspace_identity, project_pattern, scope_id, source, created_at, updated_at)
			 VALUES ('project-private', 'project-private', 'scope-engineering', 'user', ?, ?)`,
		).run(NOW, NOW);
		await cacheScopeMembers(db, [
			["scope-engineering", "device-a"],
			["scope-engineering", "device-c"],
			["scope-engineering", "device-local"],
		]);

		await expect(applyCanonical()).rejects.toThrow("team_setup_conflict");
		// Quarantine refuses the Team's scope to its device only.
		expect(servesScope(db, "device-a", "scope-engineering")).toBe(false);
		expect(servesScope(db, "device-c", "scope-engineering")).toBe(true);
		expect(
			db
				.prepare("SELECT status, migration_state FROM policy_teams WHERE team_id = ?")
				.get(canonicalManifest.team_id),
		).toEqual({ status: "inactive", migration_state: "needs_setup" });
		expect(
			db
				.prepare(
					`SELECT status, migration_state FROM project_recipients
					 WHERE canonical_project_identity = 'project-private'`,
				)
				.get(),
		).toEqual({ status: "revoked", migration_state: "needs_setup" });
		db.prepare(
			"UPDATE legacy_team_setup_drafts SET state = 'in_progress' WHERE attempt_id = ?",
		).run(draft.attemptId);
		const assignmentVersion = db
			.prepare(
				"SELECT assignment_version FROM identity_devices WHERE device_id = 'device-a' AND status = 'active'",
			)
			.pluck()
			.get() as number;
		db.prepare(
			`UPDATE legacy_team_setup_draft_devices
			 SET existing_identity_id = 'identity-a', existing_assignment_version = ?,
			     verified_evidence_kind = 'active_assignment', expected_assignment_kind = 'existing',
			     expected_assignment_version = ?
			 WHERE attempt_id = ? AND device_id = 'device-a'`,
		).run(assignmentVersion, assignmentVersion, draft.attemptId);
		expect(() =>
			inspectLegacyTeamSetupActivation(db, {
				candidateRef: CANDIDATE,
				attemptId: draft.attemptId,
			}),
		).toThrow("team_setup_conflict");
		db.prepare("UPDATE legacy_team_setup_drafts SET state = 'completed' WHERE attempt_id = ?").run(
			draft.attemptId,
		);
		await expect(
			finishLegacyTeamSetupActivation(db, {
				candidateRef: CANDIDATE,
				attemptId: draft.attemptId,
				finishDigest: oldCompletion.finish_digest,
				confirmedAccessDeltaDigest: oldCompletion.confirmed_access_delta_digest,
				loadFreshRoster: async () => [],
				loadProjectInventory: () => [],
			}),
		).rejects.toThrow("team_setup_confirmation_stale");

		db.prepare("UPDATE actors SET status = 'active' WHERE actor_id = 'identity-b'").run();
		db.prepare("UPDATE policy_teams SET migration_state = 'completed' WHERE team_id = ?").run(
			canonicalManifest.team_id,
		);
		await expect(applyCanonical()).rejects.toThrow("team_setup_conflict");
		db.prepare("UPDATE policy_teams SET migration_state = 'needs_setup' WHERE team_id = ?").run(
			canonicalManifest.team_id,
		);
		await expect(applyCanonical()).resolves.toEqual(canonicalManifest);
		// The reviewed activation includes the device again.
		expectServedOnceScopeDropsProject(db, "device-a", "project-private");
		expect(
			db
				.prepare("SELECT status, migration_state FROM policy_teams WHERE team_id = ?")
				.get(canonicalManifest.team_id),
		).toEqual({ status: "active", migration_state: "completed" });
	});

	it("quarantines a bound completion whose digest validation fails", async () => {
		const draft = readyDraft();
		const manifest = deriveLegacyTeamSetupCompletionManifest(db, {
			candidateRef: draft.candidateRef,
			attemptId: draft.attemptId,
			completedAt: NOW,
		});
		await applyLegacyTeamSetupCompletionManifest(db, {
			coordinatorId: COORDINATOR_ID,
			groupId: GROUP_ID,
			freshRoster: FRESH_ROSTER,
			manifest,
		});
		const localRevision = db
			.prepare("SELECT revision FROM policy_teams WHERE team_id = ?")
			.pluck()
			.get(manifest.team_id) as string;
		db.prepare(
			`INSERT INTO project_recipients(
			 canonical_project_identity, recipient_kind, recipient_id, status, provenance,
			 policy_revision, migration_state, source_fingerprint, idempotency_key,
			 created_at, updated_at
			 ) VALUES ('project-private', 'team', ?, 'active', 'reviewed_team_setup',
			 'stale-revision', 'completed', 'local-source', 'local-key', ?, ?)`,
		).run(manifest.team_id, NOW, NOW);
		const invalidManifest = {
			...manifest,
			source_digest: "0".repeat(64),
			team: { ...manifest.team, policy_revision: "1".repeat(64) },
		};

		await expect(
			applyLegacyTeamSetupCompletionManifest(db, {
				coordinatorId: COORDINATOR_ID,
				groupId: GROUP_ID,
				freshRoster: FRESH_ROSTER,
				manifest: invalidManifest,
			}),
		).rejects.toThrow("team_setup_completion_invalid");
		expect(
			db
				.prepare("SELECT status, migration_state FROM policy_teams WHERE team_id = ?")
				.get(manifest.team_id),
		).toEqual({ status: "inactive", migration_state: "needs_setup" });
		expect(
			db
				.prepare(
					`SELECT status, policy_revision, migration_state FROM project_recipients
				 WHERE canonical_project_identity = 'project-private'`,
				)
				.get(),
		).toEqual({
			status: "revoked",
			policy_revision: localRevision,
			migration_state: "needs_setup",
		});
		expect(
			db
				.prepare("SELECT finish_digest FROM legacy_team_setup_drafts WHERE attempt_id = ?")
				.get(draft.attemptId),
		).toEqual({ finish_digest: null });
	});

	it.each([
		["malformed", {}],
		["bound to another coordinator", { coordinator_id: "coordinator-other" }],
		[
			"bound to another candidate",
			{
				candidate_ref: "legacy-team-candidate:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
				team_id: "policy-team-v1:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
			},
		],
	] as const)(
		"does not quarantine active policy for an %s payload",
		async (_label, replacement) => {
			const draft = readyDraft();
			const manifest = deriveLegacyTeamSetupCompletionManifest(db, {
				candidateRef: draft.candidateRef,
				attemptId: draft.attemptId,
				completedAt: NOW,
			});
			await applyLegacyTeamSetupCompletionManifest(db, {
				coordinatorId: COORDINATOR_ID,
				groupId: GROUP_ID,
				freshRoster: FRESH_ROSTER,
				manifest,
			});
			const finishDigest = db
				.prepare("SELECT finish_digest FROM legacy_team_setup_drafts WHERE attempt_id = ?")
				.pluck()
				.get(draft.attemptId);
			const payload =
				Object.keys(replacement).length === 0 ? replacement : { ...manifest, ...replacement };

			await expect(
				applyLegacyTeamSetupCompletionManifest(db, {
					coordinatorId: COORDINATOR_ID,
					groupId: GROUP_ID,
					freshRoster: FRESH_ROSTER,
					manifest: payload,
				}),
			).rejects.toThrow("team_setup_completion_invalid");
			expect(
				db
					.prepare("SELECT status, migration_state FROM policy_teams WHERE team_id = ?")
					.get(manifest.team_id),
			).toEqual({ status: "active", migration_state: "completed" });
			expect(
				db
					.prepare("SELECT finish_digest FROM legacy_team_setup_drafts WHERE attempt_id = ?")
					.pluck()
					.get(draft.attemptId),
			).toBe(finishDigest);
		},
	);

	it("rolls back when canonical identity evidence is unavailable", async () => {
		const draft = readyDraft();
		const manifest = deriveLegacyTeamSetupCompletionManifest(db, {
			candidateRef: draft.candidateRef,
			attemptId: draft.attemptId,
			completedAt: NOW,
		});
		db.prepare("UPDATE actors SET status = 'inactive' WHERE actor_id = 'identity-a'").run();

		await expect(
			applyLegacyTeamSetupCompletionManifest(db, {
				coordinatorId: COORDINATOR_ID,
				groupId: GROUP_ID,
				freshRoster: FRESH_ROSTER,
				manifest,
			}),
		).rejects.toThrow("team_setup_conflict");
		expect(
			db
				.prepare("SELECT state FROM legacy_team_setup_drafts WHERE attempt_id = ?")
				.pluck()
				.get(draft.attemptId),
		).not.toBe("completed");
		expect(db.prepare("SELECT COUNT(*) FROM policy_teams").pluck().get()).toBe(0);
	});
});

const PROJECT_REF_B = legacyTeamProjectRef(CANDIDATE, PROJECT_B);
const HIDDEN_SPACE_PROJECTS = [
	{
		projectRef: PROJECT_REF_A,
		sourceProjectIdentity: PROJECT_A,
		displayName: "API",
		sourceFingerprint: "source-a",
		deterministicProjectIdentity: PROJECT_A,
		targetScopeId: "scope-engineering",
	},
	{
		projectRef: PROJECT_REF_B,
		sourceProjectIdentity: PROJECT_B,
		displayName: "Web",
		sourceFingerprint: "source-b",
		deterministicProjectIdentity: PROJECT_B,
		targetScopeId: "scope-personal",
	},
];

function setScopeStatus(db: InstanceType<typeof Database>, scopeId: string, status: string): void {
	db.prepare("UPDATE replication_scopes SET status = ? WHERE scope_id = ?").run(status, scopeId);
}

/**
 * Completes setup with Projects in two Spaces, then replaces the local draft
 * the way a device that still has evidence for both Projects would see it.
 */
function seedHiddenSpaceCompletion(db: InstanceType<typeof Database>) {
	db.prepare(
		`INSERT INTO replication_scopes(
		 scope_id, label, kind, authority_type, coordinator_id, group_id,
		 membership_epoch, status, created_at, updated_at
		 ) VALUES ('scope-personal', 'Personal', 'team', 'coordinator', ?, ?, 1, 'active', ?, ?)`,
	).run(COORDINATOR_ID, GROUP_ID, NOW, NOW);
	const draftInput = {
		candidateId: CANDIDATE,
		coordinatorId: COORDINATOR_ID,
		groupId: GROUP_ID,
		displayName: "Engineering",
		devices: [{ deviceId: "device-a", fingerprint: KEY_A, displayName: "Laptop", enabled: true }],
		projects: HIDDEN_SPACE_PROJECTS,
	};
	let source = refreshLegacyTeamSetupDraft(db, { ...draftInput, now: NOW });
	const device = source.devices[0];
	if (!device) throw new Error("missing source device");
	source = setLegacyTeamSetupDeviceAssignment(db, {
		attemptId: source.attemptId,
		deviceRef: device.deviceRef,
		targetIdentityId: "identity-a",
		expectation: device.expectation,
		now: NOW,
	});
	source = setLegacyTeamSetupDeviceDecision(db, {
		attemptId: source.attemptId,
		deviceRef: device.deviceRef,
		decision: "included",
		now: NOW,
	});
	const manifest = deriveLegacyTeamSetupCompletionManifest(db, {
		candidateRef: source.candidateRef,
		attemptId: source.attemptId,
		completedAt: NOW,
	});
	const replacement = refreshLegacyTeamSetupDraft(db, {
		...draftInput,
		now: "2026-09-01T12:01:00.000Z",
	});
	return { manifest, attemptId: replacement.attemptId };
}

function hiddenSpaceCompletionState(
	db: InstanceType<typeof Database>,
	teamId: string,
	attemptId: string,
) {
	return {
		team: db.prepare("SELECT status, revision FROM policy_teams WHERE team_id = ?").get(teamId),
		finishDigest: db
			.prepare("SELECT finish_digest FROM legacy_team_setup_drafts WHERE attempt_id = ?")
			.pluck()
			.get(attemptId),
		completions: db.prepare("SELECT COUNT(*) FROM legacy_team_setup_completions").pluck().get(),
		draftProjects: db
			.prepare(
				"SELECT project_ref FROM legacy_team_setup_draft_projects WHERE attempt_id = ? ORDER BY project_ref",
			)
			.pluck()
			.all(attemptId),
		teamProjects: db
			.prepare(
				`SELECT canonical_project_identity FROM project_recipients
				 WHERE recipient_kind = 'team' AND recipient_id = ? AND status = 'active'
				 ORDER BY canonical_project_identity`,
			)
			.pluck()
			.all(teamId),
	};
}

/**
 * Completes a two-device Team, then removes the Laptop from the roster. By
 * default this machine has also removed it locally, ending its binding.
 */
async function completeTeamThenRemoveLaptop(
	db: InstanceType<typeof Database>,
	options: { removedLocally?: string[]; laptopFingerprint?: string } = {},
) {
	db.prepare(
		`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
		 VALUES ('identity-b', 'Person B', 0, 'active', ?, ?)`,
	).run(NOW, NOW);
	const roster = [
		...FRESH_ROSTER.map((device) => ({
			...device,
			fingerprint: options.laptopFingerprint ?? device.fingerprint,
		})),
		{ deviceId: "device-b", fingerprint: "b".repeat(64), displayName: "Desktop", enabled: true },
	];
	let draft = refreshLegacyTeamSetupDraft(db, {
		candidateId: CANDIDATE,
		coordinatorId: COORDINATOR_ID,
		groupId: GROUP_ID,
		displayName: "Engineering",
		devices: roster,
		projects: [HIDDEN_SPACE_PROJECTS[0]],
		now: NOW,
	});
	for (const device of draft.devices) {
		setLegacyTeamSetupDeviceAssignment(db, {
			attemptId: draft.attemptId,
			deviceRef: device.deviceRef,
			targetIdentityId: device.displayName === "Laptop" ? "identity-a" : "identity-b",
			expectation: device.expectation,
			now: NOW,
		});
		draft = setLegacyTeamSetupDeviceDecision(db, {
			attemptId: draft.attemptId,
			deviceRef: device.deviceRef,
			decision: "included",
			now: NOW,
		});
	}
	const manifest = deriveLegacyTeamSetupCompletionManifest(db, {
		candidateRef: draft.candidateRef,
		attemptId: draft.attemptId,
		completedAt: NOW,
	});
	const input = { coordinatorId: COORDINATOR_ID, groupId: GROUP_ID, manifest };
	await applyLegacyTeamSetupCompletionManifest(db, { ...input, freshRoster: roster });
	const removedLocally = options.removedLocally ?? ["device-a"];
	if (removedLocally.length > 0) {
		removePairingState(db, {
			localDeviceId: "device-local",
			reason: "removed",
			deviceIds: removedLocally,
		});
	}
	const reconcile = (
		deviceRemovals: LegacyTeamSetupDeviceRemovalEvidence,
		freshRoster = roster.slice(1),
		peerRemovals?: LegacyTeamSetupPeerRemovalEvidence,
	) =>
		applyLegacyTeamSetupCompletionManifest(db, {
			...input,
			freshRoster,
			deviceRemovals,
			peerRemovals,
		});
	return { manifest, reconcile };
}

function laptopRemoval(group = GROUP_ID, fingerprint = KEY_A) {
	return { group_id: group, device_id: "device-a", fingerprint };
}

/** Caches coordinator scope memberships through the trusted refresh path, with key evidence. */
async function cacheScopeMembers(
	db: InstanceType<typeof Database>,
	members: ReadonlyArray<readonly [scopeId: string, deviceId: string]>,
) {
	const insertScope = db.prepare(
		`INSERT OR IGNORE INTO replication_scopes(
		 scope_id, label, kind, authority_type, coordinator_id, group_id,
		 membership_epoch, status, created_at, updated_at
		 ) VALUES (?, 'Scope', 'team', 'coordinator', ?, ?, 1, 'active', ?, ?)`,
	);
	insertScope.run("scope-group-default", COORDINATOR_ID, GROUP_ID, NOW, NOW);
	insertScope.run("scope-other-group", COORDINATOR_ID, "other-group", NOW, NOW);
	const insertMember = db.prepare(
		`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch, updated_at)
		 VALUES (?, ?, 'member', 'active', 1, ?)`,
	);
	for (const [scopeId, deviceId] of members) insertMember.run(scopeId, deviceId, NOW);
	await refreshTestScopeRows(db);
}

function databaseSnapshot(db: InstanceType<typeof Database>) {
	const tables = db
		.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
		.pluck()
		.all() as string[];
	return Object.fromEntries(
		tables.map((table) => [table, db.prepare(`SELECT * FROM "${table}"`).all()]),
	);
}

describe("legacy Team setup completion manifests after device removal", () => {
	let db: InstanceType<typeof Database>;

	beforeEach(() => {
		db = createCompletionFixtureDb();
	});

	afterEach(() => db.close());

	it.each([
		["verified removal", [laptopRemoval()], true],
		["wrong group", [laptopRemoval("other-group")], false],
		["wrong key", [laptopRemoval(GROUP_ID, "other-key")], false],
		["no removal records", [], false],
	] as const)("reconciles an absent reviewed device: %s", async (_case, removals, verified) => {
		const { manifest, reconcile } = await completeTeamThenRemoveLaptop(db);
		const read = () => reconcile({ status: "read", removals });
		if (verified) {
			await expect(read()).resolves.toEqual(manifest);
			await expect(read()).resolves.toEqual(manifest);
		} else {
			await expect(read()).rejects.toThrow("team_setup_completion_invalid");
		}
		expect(db.prepare("SELECT status FROM policy_teams").pluck().get()).toBe(
			verified ? "active" : "inactive",
		);
		expect(db.prepare("SELECT status FROM project_recipients").pluck().get()).toBe(
			verified ? "active" : "revoked",
		);
		expect(
			db.prepare("SELECT status FROM identity_devices ORDER BY device_id").pluck().all(),
		).toEqual(["removed", "active"]);
		expect(db.prepare("SELECT count(*) FROM policy_team_memberships").pluck().get()).toBe(2);
	});

	it("leaves the Team untouched when removal records cannot be read, then preserves it on retry", async () => {
		// Arrange: the only discrepancy is the Laptop that the coordinator removed.
		const { manifest, reconcile } = await completeTeamThenRemoveLaptop(db);
		const before = databaseSnapshot(db);
		expect(db.prepare("SELECT count(*) FROM project_scope_mappings").pluck().get()).toBe(1);

		// Act and assert: a failed read is retryable and writes nothing.
		await expect(reconcile({ status: "unavailable" })).rejects.toBeInstanceOf(
			LegacyTeamSetupDeviceRemovalsUnavailableError,
		);
		expect(databaseSnapshot(db)).toEqual(before);

		// The finish digest survived, so a successful read can still replay.
		await expect(reconcile({ status: "read", removals: [laptopRemoval()] })).resolves.toEqual(
			manifest,
		);
		expect(db.prepare("SELECT status, migration_state FROM policy_teams").get()).toEqual({
			status: "active",
			migration_state: "completed",
		});
		expect(db.prepare("SELECT status FROM project_recipients").pluck().get()).toBe("active");
	});

	it.each([
		[
			"the missing device's binding is still active",
			{ removedLocally: [] },
			["device-b"],
			() => {},
		],
		[
			"the missing device's peer pin is still stored",
			{},
			["device-b"],
			(db: InstanceType<typeof Database>) =>
				db
					.prepare(
						`INSERT INTO sync_peers(peer_device_id, public_key, pinned_fingerprint, created_at)
						 VALUES ('device-a', 'ssh-ed25519 key', 'pin', ?)`,
					)
					.run(NOW),
		],
		["a second missing device is still bound", {}, [], () => {}],
	] as const)(
		"quarantines when removal records cannot be read and %s",
		async (_case, options, remainingDeviceIds, prepare) => {
			// Arrange: a missing device that this machine still serves keeps no Team access.
			const { reconcile } = await completeTeamThenRemoveLaptop(db, {
				removedLocally: [...(options.removedLocally ?? ["device-a"])],
			});
			prepare(db);
			const roster = [
				{
					deviceId: "device-b",
					fingerprint: "b".repeat(64),
					displayName: "Desktop",
					enabled: true,
				},
			].filter((device) => remainingDeviceIds.includes(device.deviceId));

			// Act and assert: the pre-PR quarantine runs exactly as before.
			await expect(reconcile({ status: "unavailable" }, roster)).rejects.toThrow(
				"team_setup_completion_invalid",
			);
			expect(db.prepare("SELECT status FROM policy_teams").pluck().get()).toBe("inactive");
			expect(db.prepare("SELECT status FROM project_recipients").pluck().get()).toBe("revoked");
			expect(
				db.prepare("SELECT finish_digest FROM legacy_team_setup_drafts").pluck().get(),
			).toBeNull();
		},
	);

	it("quarantines when removal records cannot be read and a remaining device changed key", async () => {
		// A key change on a device still in the roster diverges from the reviewed
		// setup whatever the removal records say, so the read failure is not consulted.
		const { reconcile } = await completeTeamThenRemoveLaptop(db);
		const rotated = [
			{ deviceId: "device-b", fingerprint: "c".repeat(64), displayName: "Desktop", enabled: true },
		];
		await expect(reconcile({ status: "unavailable" }, rotated)).rejects.toThrow(
			"team_setup_completion_invalid",
		);
		expect(db.prepare("SELECT status FROM policy_teams").pluck().get()).toBe("inactive");
		expect(db.prepare("SELECT status FROM project_recipients").pluck().get()).toBe("revoked");
		expect(
			db.prepare("SELECT finish_digest FROM legacy_team_setup_drafts").pluck().get(),
		).toBeNull();
		expect(db.prepare("SELECT count(*) FROM project_scope_mappings").pluck().get()).toBe(0);
	});
});

describe("legacy Team setup completion manifests with cached scope access after removal", () => {
	let db: InstanceType<typeof Database>;

	beforeEach(() => {
		db = createCompletionFixtureDb();
	});

	afterEach(() => db.close());

	it("defers when the removed device is cached only in the Team's mapped Project scope, which admission refuses it", async () => {
		// Arrange: the binding ended, so the included decision alone no longer admits
		// the Laptop to a scope that holds one of the Team's Projects.
		const { reconcile } = await completeTeamThenRemoveLaptop(db);
		await cacheScopeMembers(db, [["scope-engineering", "device-a"]]);

		// Act and assert: this machine already denies the device, so nothing is written.
		await expect(reconcile({ status: "unavailable" })).rejects.toBeInstanceOf(
			LegacyTeamSetupDeviceRemovalsUnavailableError,
		);
		expect(db.prepare("SELECT status FROM policy_teams").pluck().get()).toBe("active");
		expect(servesScope(db, "device-a", "scope-engineering")).toBe(false);
	});

	it.each([
		["another coordinator scope of the Team's group", "scope-group-default"],
		["a scope of another group", "scope-other-group"],
	] as const)(
		"quarantines when removal records cannot be read and the removed device is still cached in %s",
		async (_case, scopeId) => {
			// Arrange: binding ended and pin gone, but cached membership alone can
			// authorize a bootstrap-grant request for this scope.
			const { reconcile } = await completeTeamThenRemoveLaptop(db);
			await cacheScopeMembers(db, [[scopeId, "device-a"]]);

			// Act and assert.
			await expect(reconcile({ status: "unavailable" })).rejects.toThrow(
				"team_setup_completion_invalid",
			);
			expect(db.prepare("SELECT status FROM policy_teams").pluck().get()).toBe("inactive");
			expect(db.prepare("SELECT status FROM project_recipients").pluck().get()).toBe("revoked");
		},
	);

	it("quarantines when the removed device is cached in a transitioned group whose proofs expired offline", async () => {
		// Arrange: the other group transitioned and its last successful refresh is
		// more than an hour old. Transfers wait, but the next refresh can restore them.
		const { reconcile } = await completeTeamThenRemoveLaptop(db);
		await cacheScopeMembers(db, [["scope-other-group", "device-a"]]);
		prepareScopeServingStore(
			db,
			{
				coordinatorId: COORDINATOR_ID,
				groupId: "other-group",
				generation: "ddc460b1-6dd8-4489-ab5c-799c2319af62",
			},
			[],
		);
		await refreshTestScopeRows(db, {}, { now: new Date(Date.now() - 61 * 60_000) });

		// Act and assert: an expired proof is not a local denial.
		await expect(reconcile({ status: "unavailable" })).rejects.toThrow(
			"team_setup_completion_invalid",
		);
		expect(db.prepare("SELECT status FROM policy_teams").pluck().get()).toBe("inactive");
	});

	it("refuses the removed device a scope of another group that a Team Project was remapped to", async () => {
		// Arrange: after setup an admin moves the Project, and its memories, to
		// another group's scope. The completed draft still names the old target.
		const { reconcile } = await completeTeamThenRemoveLaptop(db);
		await cacheScopeMembers(db, [
			["scope-other-group", "device-a"],
			["scope-other-group", "device-c"],
			["scope-other-group", "device-local"],
		]);
		expect(servesScope(db, "device-a", "scope-other-group")).toBe(true);
		const mapping = db
			.prepare(
				`SELECT id, workspace_identity, project_pattern FROM project_scope_mappings
				 WHERE source = 'reviewed_team_setup'`,
			)
			.get() as { id: number; workspace_identity: string; project_pattern: string };
		upsertProjectScopeSettingsMapping(db, {
			id: mapping.id,
			deviceId: "device-local",
			workspace_identity: mapping.workspace_identity,
			project_pattern: mapping.project_pattern,
			scope_id: "scope-other-group",
			// The Viewer's Project mapping route saves every mapping it edits as "user".
			source: "user",
		});
		expect(
			db
				.prepare("SELECT scope_id FROM project_scope_mappings WHERE id = ?")
				.pluck()
				.get(mapping.id),
		).toBe("scope-other-group");

		// Act and assert: the Laptop's binding ended, so admission already refuses it the
		// scope the Project moved to. The Team is kept and the read can be retried.
		await expect(reconcile({ status: "unavailable" })).rejects.toBeInstanceOf(
			LegacyTeamSetupDeviceRemovalsUnavailableError,
		);
		expect(db.prepare("SELECT status FROM policy_teams").pluck().get()).toBe("active");
		// A device outside the Team keeps that group's access.
		expect(servesScope(db, "device-a", "scope-other-group")).toBe(false);
		expect(servesScope(db, "device-c", "scope-other-group")).toBe(true);
	});

	it.each([
		["only another device is cached", [["scope-engineering", "device-b"]]],
		["no device is cached", []],
	] as const)("defers with every table unchanged when %s", async (_case, members) => {
		const { reconcile } = await completeTeamThenRemoveLaptop(db);
		await cacheScopeMembers(db, members);
		const before = databaseSnapshot(db);
		await expect(reconcile({ status: "unavailable" })).rejects.toBeInstanceOf(
			LegacyTeamSetupDeviceRemovalsUnavailableError,
		);
		expect(databaseSnapshot(db)).toEqual(before);
	});
});

describe("legacy Team setup completion manifests with hidden Spaces", () => {
	let db: InstanceType<typeof Database>;

	beforeEach(() => {
		db = createCompletionFixtureDb();
	});

	afterEach(() => db.close());

	it("skips Projects mapped into a Space this device cannot see and adds them once it can", async () => {
		const { manifest, attemptId } = seedHiddenSpaceCompletion(db);
		// The coordinator omitted the personal Space from this device's listing.
		setScopeStatus(db, "scope-personal", "archived");
		const apply = () =>
			applyLegacyTeamSetupCompletionManifest(db, {
				coordinatorId: COORDINATOR_ID,
				groupId: GROUP_ID,
				freshRoster: FRESH_ROSTER,
				manifest,
			});
		const state = () => hiddenSpaceCompletionState(db, manifest.team_id, attemptId);

		await expect(apply()).resolves.toEqual(manifest);
		const afterFirstApply = state();
		expect(afterFirstApply).toMatchObject({
			team: { status: "active" },
			draftProjects: [PROJECT_REF_A],
			teamProjects: [PROJECT_A],
		});
		await expect(apply()).resolves.toEqual(manifest);
		expect(state()).toEqual(afterFirstApply);

		setScopeStatus(db, "scope-personal", "active");
		db.prepare("INSERT INTO sessions(started_at, project, git_remote) VALUES (?, ?, ?)").run(
			NOW,
			"Web workspace",
			PROJECT_B,
		);
		await expect(apply()).resolves.toEqual(manifest);
		expect(state().teamProjects).toEqual([PROJECT_A, PROJECT_B].toSorted());
	});
});

/** Whether the scoped sync routes would serve the device this scope from this machine's cache. */
function servesScope(db: InstanceType<typeof Database>, deviceId: string, scopeId: string) {
	return parseSyncScopeRequest(scopeId, true, {
		db,
		localDeviceId: "device-local",
		localSigningPublicKey: CANONICAL_PUBLIC_KEY,
		negotiatedCapability: "scoped",
		peerDeviceId: deviceId,
		authenticatedPeerSigningKey: CANONICAL_PUBLIC_KEY,
	}).ok;
}

/**
 * The setup that lost shared a Project the Team no longer shares. While the
 * scope is still mapped to that Project, an included device is refused it.
 */
function expectServedOnceScopeDropsProject(
	db: InstanceType<typeof Database>,
	deviceId: string,
	projectIdentity: string,
) {
	expect(servesScope(db, deviceId, "scope-engineering")).toBe(false);
	db.prepare("DELETE FROM project_scope_mappings WHERE workspace_identity = ?").run(
		projectIdentity,
	);
	expect(servesScope(db, deviceId, "scope-engineering")).toBe(true);
}

/** Makes the Team active with the Projects its setup shared, as leaving quarantine does. */
function activateAsSetupLeftIt(db: InstanceType<typeof Database>) {
	db.prepare("UPDATE policy_teams SET status = 'active', migration_state = 'completed'").run();
	db.prepare(
		"UPDATE project_recipients SET status = 'active', migration_state = 'completed'",
	).run();
}

/** The Team's eligible devices, derived from this machine's policy rows. */
function teamEligibleDevices(db: InstanceType<typeof Database>, teamId: string) {
	const rows = (sql: string) => db.prepare(sql).all(teamId) as Array<Record<string, never>>;
	const members = "SELECT identity_id FROM policy_team_memberships WHERE team_id = ?";
	const eligibility = derivePolicyTeamDeviceEligibility({
		teamId,
		mode: db
			.prepare("SELECT device_eligibility_mode FROM policy_teams WHERE team_id = ?")
			.pluck()
			.get(teamId) as string,
		memberships: rows(
			"SELECT identity_id AS identityId, status FROM policy_team_memberships WHERE team_id = ?",
		),
		identities: rows(
			`SELECT actor_id AS identityId, status, merged_into_actor_id AS mergedIntoIdentityId
			 FROM actors WHERE actor_id IN (${members})`,
		),
		devices: rows(
			`SELECT identity_id AS identityId, device_id AS deviceId, status,
			 assignment_version AS assignmentVersion FROM identity_devices WHERE identity_id IN (${members})`,
		),
		decisions: rows(
			`SELECT device_id AS deviceId, decision, assignment_version AS assignmentVersion
			 FROM policy_team_device_decisions WHERE team_id = ?`,
		),
	});
	return eligibility.status === "eligible" ? [...eligibility.eligibleDeviceIds].toSorted() : null;
}

/** The Laptop as this machine still serves it when the daemon has not yet applied the removal. */
function localAccess(db: InstanceType<typeof Database>, teamId: string) {
	return {
		binding: db
			.prepare("SELECT status FROM identity_devices WHERE device_id = 'device-a'")
			.pluck()
			.get(),
		pinned: db
			.prepare("SELECT COUNT(*) FROM sync_peers WHERE peer_device_id = 'device-a'")
			.pluck()
			.get(),
		eligible: teamEligibleDevices(db, teamId),
		servesTeamScope: servesScope(db, "device-a", "scope-engineering"),
		servesOtherGroupScope: servesScope(db, "device-a", "scope-other-group"),
		desktopServed: servesScope(db, "device-b", "scope-engineering"),
	};
}

const STILL_SERVED = {
	binding: "active",
	pinned: 1,
	eligible: ["device-a", "device-b"],
	servesTeamScope: true,
	servesOtherGroupScope: true,
	desktopServed: true,
};

const LAPTOP_FINGERPRINT = fingerprintPublicKey(CANONICAL_PUBLIC_KEY);
const verifiedRemoval = () =>
	({ status: "read", removals: [laptopRemoval(GROUP_ID, LAPTOP_FINGERPRINT)] }) as const;

function quarantined(db: InstanceType<typeof Database>) {
	return {
		team: db.prepare("SELECT status FROM policy_teams").pluck().get(),
		recipients: db.prepare("SELECT status FROM project_recipients").pluck().get(),
	};
}

/** The Laptop left the roster, but this machine still binds, pins, and caches it. */
async function stillServedLaptop(
	db: InstanceType<typeof Database>,
	pinnedKey = CANONICAL_PUBLIC_KEY,
) {
	const team = await completeTeamThenRemoveLaptop(db, {
		removedLocally: [],
		laptopFingerprint: LAPTOP_FINGERPRINT,
	});
	db.prepare(
		`INSERT INTO sync_peers(peer_device_id, public_key, pinned_fingerprint, created_at)
		 VALUES ('device-a', ?, ?, ?)`,
	).run(pinnedKey, fingerprintPublicKey(pinnedKey), NOW);
	await cacheScopeMembers(db, [
		["scope-engineering", "device-local"],
		["scope-engineering", "device-a"],
		["scope-engineering", "device-b"],
		["scope-other-group", "device-local"],
		["scope-other-group", "device-a"],
	]);
	expect(localAccess(db, team.manifest.team_id)).toEqual(STILL_SERVED);
	return team;
}

/** The daemon's lookup, made against the pairings as they are now. */
function lookup(
	db: InstanceType<typeof Database>,
	removed: string[],
	options: { generationOffset?: number; enrolled?: string[] } = {},
): LegacyTeamSetupPeerRemovalEvidence {
	return {
		status: "read",
		removed,
		enrolled: options.enrolled ?? [],
		generation: (readPeerRemovalCheckState(db)?.generation ?? 0) + (options.generationOffset ?? 0),
	};
}

function reconcileWith(
	team: Awaited<ReturnType<typeof completeTeamThenRemoveLaptop>>,
	peerRemovals: LegacyTeamSetupPeerRemovalEvidence,
) {
	return team.reconcile(verifiedRemoval(), undefined, peerRemovals);
}

function laptopRecords(db: InstanceType<typeof Database>) {
	return Object.fromEntries(
		[
			["sync_peers", "peer_device_id"],
			["identity_devices", "device_id"],
			["replication_cursors", "peer_device_id"],
			["scope_membership_authorization_evidence", "device_id"],
		].map(([table, column]) => [
			table,
			db.prepare(`SELECT * FROM ${table} WHERE ${column} = 'device-a'`).all(),
		]),
	);
}

/** Binds a device to an Identity, as an earlier assignment left it. */
function bindDevice(db: InstanceType<typeof Database>, deviceId: string, identityId: string) {
	db.prepare(
		`INSERT INTO identity_devices(device_id, identity_id, display_name, status, provenance,
		 revision, migration_state, idempotency_key, created_at, updated_at)
		 VALUES (?, ?, ?, 'active', 'user', 'r1', 'completed', ?, ?, ?)`,
	).run(deviceId, identityId, deviceId, `bind-${deviceId}`, NOW, NOW);
}

/**
 * A completed Team with its Project in scope-engineering, quarantined by the
 * Viewer's containment. Person A also has a second device that setup never
 * reviewed. Another scope of the setup group, holding none of the Team's
 * Projects, is shared with that device, an independent device and a service device.
 */
async function quarantinedTeam(db: InstanceType<typeof Database>) {
	const team = await completeTeamThenRemoveLaptop(db, { removedLocally: [] });
	bindDevice(db, "device-a2", "identity-a");
	await cacheScopeMembers(db, [
		["scope-engineering", "device-local"],
		["scope-engineering", "device-a"],
		["scope-engineering", "device-b"],
		["scope-engineering", "device-a2"],
		["scope-group-default", "device-local"],
		["scope-group-default", "device-a2"],
		["scope-group-default", "device-c"],
		["scope-group-default", "device-service"],
	]);
	expect(servesScope(db, "device-a", "scope-engineering")).toBe(true);
	await containLegacyTeamSetupCompletionConflict(db, {
		coordinatorId: COORDINATOR_ID,
		groupId: GROUP_ID,
	});
	expect(quarantined(db)).toEqual({ team: "inactive", recipients: "revoked" });
	return team;
}

/** A Team recipient row for a Project outside the setup draft, mapped to its own scope. */
function teamProjectInOwnScope(
	db: InstanceType<typeof Database>,
	teamId: string,
	recipient: { status: string; provenance: string; migrationState: string },
) {
	db.prepare(
		`INSERT INTO project_recipients(canonical_project_identity, recipient_kind, recipient_id,
		 status, provenance, policy_revision, migration_state, idempotency_key, created_at, updated_at)
		 VALUES ('project-extra', 'team', ?, ?, ?, 'r1', ?, 'extra-recipient', ?, ?)`,
	).run(teamId, recipient.status, recipient.provenance, recipient.migrationState, NOW, NOW);
	db.prepare(
		`INSERT INTO project_scope_mappings(workspace_identity, project_pattern, scope_id, source, created_at, updated_at)
		 VALUES ('project-extra', 'project-extra', 'scope-other-group', 'user', ?, ?)`,
	).run(NOW, NOW);
}

describe("legacy Team setup quarantine at scope admission", () => {
	let db: InstanceType<typeof Database>;

	beforeEach(() => {
		db = createCompletionFixtureDb();
	});

	afterEach(() => db.close());

	it("refuses the Team's Project scope to Team devices and keeps unrelated shares in the setup group", async () => {
		await quarantinedTeam(db);

		for (const device of ["device-a", "device-b", "device-a2"])
			expect(servesScope(db, device, "scope-engineering"), device).toBe(false);
		for (const device of ["device-a2", "device-c", "device-service"])
			expect(servesScope(db, device, "scope-group-default"), device).toBe(true);
	});

	it.each([
		["refuses", "https://git.example.invalid/acme/*", false],
		["keeps", "https://git.example.invalid/other/*", true],
	])("%s a Team device a scope mapped only by the pattern %s", async (_verb, pattern, served) => {
		// Arrange: a mapping with no workspace identity routes Projects by pattern alone.
		await quarantinedTeam(db);
		db.prepare(
			`INSERT INTO project_scope_mappings(workspace_identity, project_pattern, scope_id, source, created_at, updated_at)
			 VALUES (NULL, ?, 'scope-group-default', 'user', ?, ?)`,
		).run(pattern, NOW, NOW);

		// Act and assert: only a pattern that matches a Team Project puts the scope off limits.
		expect(servesScope(db, "device-a2", "scope-group-default")).toBe(served);
		expect(servesScope(db, "device-c", "scope-group-default")).toBe(true);
	});

	it("serves a Team device no snapshot page of the Team's scope after quarantine", async () => {
		// Arrange: a shared memory in the Team's scope.
		await quarantinedTeam(db);
		const session = db
			.prepare("INSERT INTO sessions(started_at, project) VALUES (?, 'api')")
			.run(NOW).lastInsertRowid;
		db.prepare(
			`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
			 import_key, origin_device_id, rev, visibility, scope_id)
			 VALUES (?, 'discovery', 'Team memory', 'Body', ?, ?, 'key:team', 'device-local', 1,
			 'shared', 'scope-engineering')`,
		).run(session, NOW, NOW);
		const boundary = getSyncResetState(db, "scope-engineering");
		const page = (peerDeviceId: string) =>
			loadMemorySnapshotPageForPeer(db, {
				peerDeviceId,
				scopeId: "scope-engineering",
				generation: boundary.generation,
				snapshotId: boundary.snapshot_id,
				baselineCursor: boundary.baseline_cursor,
			}).items.map((item) => item.entity_id);

		// Act and assert: the replication snapshot loader refuses the Team device itself.
		expect(page("device-b")).toEqual([]);
		expect(page("device-c")).toEqual(["key:team"]);
	});

	it("refuses a Team device again after a transaction that activated the Team rolls back", async () => {
		// Arrange
		await quarantinedTeam(db);
		const activateThenRollBack = db.transaction(() => {
			activateAsSetupLeftIt(db);
			// Act: an admission check inside the transaction sees the Team active.
			expect(servesScope(db, "device-b", "scope-engineering")).toBe(true);
			throw new Error("roll back");
		});

		// Assert: once rolled back, the Team is quarantined again and so is the device.
		expect(activateThenRollBack).toThrow("roll back");
		expect(quarantined(db)).toEqual({ team: "inactive", recipients: "revoked" });
		expect(servesScope(db, "device-b", "scope-engineering")).toBe(false);
	});

	it("serves a direct share of a Project removed from the active Team to a device outside its list", async () => {
		// Arrange: an active Team, Person A's second device that setup never included, and a
		// Project someone removed from the Team that the device holds through a direct share.
		const team = await completeTeamThenRemoveLaptop(db, { removedLocally: [] });
		bindDevice(db, "device-a2", "identity-a");
		teamProjectInOwnScope(db, team.manifest.team_id, {
			status: "revoked",
			provenance: "user",
			migrationState: "completed",
		});
		await cacheScopeMembers(db, [
			["scope-other-group", "device-local"],
			["scope-other-group", "device-a2"],
		]);

		// Act and assert: the removed Project no longer belongs to the Team.
		expect(servesScope(db, "device-a2", "scope-other-group")).toBe(true);
	});

	it("still refuses a Project quarantine revoked from the Team to its devices", async () => {
		// Arrange: a Team Project outside the setup draft, mapped to its own scope.
		const team = await completeTeamThenRemoveLaptop(db, { removedLocally: [] });
		teamProjectInOwnScope(db, team.manifest.team_id, {
			status: "active",
			provenance: "reviewed_team_setup",
			migrationState: "completed",
		});
		await cacheScopeMembers(db, [
			["scope-other-group", "device-local"],
			["scope-other-group", "device-b"],
		]);
		expect(servesScope(db, "device-b", "scope-other-group")).toBe(true);

		// Act: quarantine revokes the recipient.
		await containLegacyTeamSetupCompletionConflict(db, {
			coordinatorId: COORDINATOR_ID,
			groupId: GROUP_ID,
		});

		// Assert
		expect(
			db
				.prepare(
					"SELECT status, migration_state FROM project_recipients WHERE canonical_project_identity = 'project-extra'",
				)
				.get(),
		).toEqual({ status: "revoked", migration_state: "needs_setup" });
		expect(servesScope(db, "device-b", "scope-other-group")).toBe(false);
	});

	it("refuses a Team device whose membership a refresh cached after quarantine", async () => {
		// Arrange: Person B's new device, and an independent device, join after quarantine.
		await quarantinedTeam(db);
		bindDevice(db, "device-b2", "identity-b");
		await cacheScopeMembers(db, [
			["scope-engineering", "device-b2"],
			["scope-engineering", "device-c"],
		]);

		// Assert
		expect(servesScope(db, "device-b2", "scope-engineering")).toBe(false);
		expect(servesScope(db, "device-c", "scope-engineering")).toBe(true);
	});

	it("serves included devices once the Team is active again and refuses a left-out device only its Projects", async () => {
		// Arrange: the Team leaves quarantine with the devices and Projects its setup included.
		await quarantinedTeam(db);
		activateAsSetupLeftIt(db);

		// Assert: Person A's second device was never included.
		expect(servesScope(db, "device-a", "scope-engineering")).toBe(true);
		expect(servesScope(db, "device-b", "scope-engineering")).toBe(true);
		expect(servesScope(db, "device-a2", "scope-engineering")).toBe(false);
		expect(servesScope(db, "device-a2", "scope-group-default")).toBe(true);
	});
});

describe("legacy Team setup completion manifests end a device's access once it is removed everywhere", () => {
	let db: InstanceType<typeof Database>;

	beforeEach(() => {
		db = createCompletionFixtureDb();
	});

	afterEach(() => db.close());

	it("keeps the Team active and ends the access of a device removed from every group, device-wide", async () => {
		const team = await stillServedLaptop(db);
		const { manifest } = team;

		await expect(reconcileWith(team, lookup(db, ["device-a"]))).resolves.toEqual(manifest);

		expect(db.prepare("SELECT status, migration_state FROM policy_teams").get()).toEqual({
			status: "active",
			migration_state: "completed",
		});
		expect(db.prepare("SELECT status FROM project_recipients").pluck().get()).toBe("active");
		// The other group's scope is denied too: local cleanup is device-wide.
		expect(localAccess(db, manifest.team_id)).toEqual({
			binding: "removed",
			pinned: 0,
			eligible: ["device-b"],
			servesTeamScope: false,
			servesOtherGroupScope: false,
			desktopServed: true,
		});
		// A repeated reconciliation still keeps the Team.
		await expect(reconcileWith(team, lookup(db, ["device-a"]))).resolves.toEqual(manifest);
	});

	it("quarantines when the pin now holds another key, which the Viewer rule leaves in place", async () => {
		const team = await stillServedLaptop(db, CANONICAL_PUBLIC_KEY.replace("dam", "eam"));

		await expect(reconcileWith(team, lookup(db, ["device-a"]))).rejects.toThrow(
			"team_setup_completion_invalid",
		);

		expect(quarantined(db)).toEqual({ team: "inactive", recipients: "revoked" });
		expect(localAccess(db, team.manifest.team_id)).toMatchObject({ binding: "active", pinned: 1 });
	});

	it("rolls back the cleanup and quarantines when ending access fails, then quarantines again on retry", async () => {
		// Arrange: the pairing delete fails inside the replay.
		const team = await stillServedLaptop(db);
		db.exec(`CREATE TRIGGER fail_pairing_delete BEFORE DELETE ON sync_peers
			BEGIN SELECT RAISE(ABORT, 'pairing delete failed'); END`);

		// Act and assert: the cleanup wrote nothing, and the roster check quarantined.
		await expect(reconcileWith(team, lookup(db, ["device-a"]))).rejects.toThrow(
			"team_setup_completion_invalid",
		);
		expect(quarantined(db)).toEqual({ team: "inactive", recipients: "revoked" });
		expect(localAccess(db, team.manifest.team_id)).toMatchObject({
			binding: "active",
			pinned: 1,
			servesOtherGroupScope: true,
		});

		// The quarantined setup no longer matches, so a retry quarantines again.
		db.exec("DROP TRIGGER fail_pairing_delete");
		await expect(reconcileWith(team, lookup(db, ["device-a"]))).rejects.toThrow(
			"team_setup_completion_invalid",
		);
		expect(quarantined(db)).toEqual({ team: "inactive", recipients: "revoked" });
	});

	it("refuses the Team's scopes to the still-served device as soon as the Team is quarantined", async () => {
		// Arrange: ending the Laptop's access fails, so only the quarantine runs.
		const team = await stillServedLaptop(db);
		db.exec(`CREATE TRIGGER fail_pairing_delete BEFORE DELETE ON sync_peers
			BEGIN SELECT RAISE(ABORT, 'pairing delete failed'); END`);

		// Act
		await expect(reconcileWith(team, lookup(db, ["device-a"]))).rejects.toThrow(
			"team_setup_completion_invalid",
		);

		// Assert: the Laptop is still bound, pinned and cached, yet the Team's scope is
		// refused to every other device. Another group's scope keeps its own access.
		expect(quarantined(db)).toEqual({ team: "inactive", recipients: "revoked" });
		expect(localAccess(db, team.manifest.team_id)).toMatchObject({
			binding: "active",
			pinned: 1,
			servesTeamScope: false,
			desktopServed: false,
			servesOtherGroupScope: true,
		});
	});
});

describe("legacy Team setup completion manifests without proof of removal from every group", () => {
	let db: InstanceType<typeof Database>;

	beforeEach(() => {
		db = createCompletionFixtureDb();
	});

	afterEach(() => db.close());

	/** Neither answer proves the manifest's key removed from every group. */
	const ENROLLED_ELSEWHERE = [
		["the lookup does not list the device as removed", () => lookup(db, [])],
		[
			"the lookup lists the device as both removed and still enrolled",
			() => lookup(db, ["device-a"], { enrolled: ["device-a"] }),
		],
	] as const;

	it.each(ENROLLED_ELSEWHERE)(
		"quarantines and changes no local record of a still-paired device when %s",
		async (_case, evidence) => {
			const team = await stillServedLaptop(db);
			db.prepare(
				"INSERT INTO replication_cursors(peer_device_id, last_applied_cursor, updated_at) VALUES ('device-a', 'c1', ?)",
			).run(NOW);
			const before = laptopRecords(db);

			await expect(reconcileWith(team, evidence())).rejects.toThrow(
				"team_setup_completion_invalid",
			);

			expect(quarantined(db)).toEqual({ team: "inactive", recipients: "revoked" });
			expect(laptopRecords(db)).toEqual(before);
			expect(localAccess(db, team.manifest.team_id)).toMatchObject({
				servesOtherGroupScope: true,
			});
		},
	);

	it.each(ENROLLED_ELSEWHERE)(
		"keeps the Team and writes nothing for a device already denied here when %s",
		async (_case, evidence) => {
			const team = await completeTeamThenRemoveLaptop(db, {
				laptopFingerprint: LAPTOP_FINGERPRINT,
			});
			const before = databaseSnapshot(db);

			await expect(reconcileWith(team, evidence())).resolves.toEqual(team.manifest);

			expect(databaseSnapshot(db)).toEqual(before);
		},
	);

	it.each([
		["the lookup is unavailable", () => ({ status: "unavailable" }) as const],
		[
			"the lookup predates a pairing change",
			() => lookup(db, ["device-a"], { generationOffset: -1 }),
		],
	])("quarantines a still-paired device when %s", async (_case, evidence) => {
		const team = await stillServedLaptop(db);

		await expect(reconcileWith(team, evidence())).rejects.toThrow("team_setup_completion_invalid");

		expect(quarantined(db)).toEqual({ team: "inactive", recipients: "revoked" });
		expect(localAccess(db, team.manifest.team_id)).toMatchObject({ binding: "active", pinned: 1 });
	});
});
