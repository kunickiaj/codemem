import { RECONCILIATION_EFFECT_ID_PREFIX } from "./coordinator-group-access-gate.js";
import { type Database, tableExists } from "./db.js";
import {
	derivePolicyTeamDeviceEligibility,
	isWithdrawnPolicyIdentity,
} from "./policy-team-device-eligibility.js";
import { projectMoveTeamExclusions, projectMoveTeamLinks } from "./project-move-team-links.js";
import { denyOverlayRow } from "./recipient-policy-deny-overlay.js";
import {
	isStrictRecipientPolicyId,
	isStrictRecipientPolicyProjectIdentity,
	legacyRecipientPolicyDigest,
} from "./recipient-policy-identifiers.js";
import {
	canonicalRepositoryProjectIdentity,
	repositoryIdentitiesByWorkspace,
} from "./repository-mapping-aliases.js";
import { readEffectiveTeamDeviceDecisions } from "./team-recovery-exclusions.js";
import { readEffectivePolicyTeams } from "./team-recovery-holds.js";

export { getAnyRecipientPolicyDenyOverlayForScopeDevice } from "./recipient-policy-deny-overlay.js";

// Preserve the established module-level import path while sharing one grammar.
export { isStrictRecipientPolicyId };

export type RecipientPolicyAuthorityState = "legacy" | "eligible" | "active" | "rolled_back";

export type RecipientPolicyDerivationBlockCode =
	| "canonical_project_identity_invalid"
	| "project_recipient_invalid"
	| "identity_missing"
	| "identity_not_active"
	| "identity_merged"
	| "team_missing"
	| "team_not_active"
	| "team_membership_invalid"
	| "team_membership_mode_invalid"
	| "team_device_eligibility_mode_invalid"
	| "team_device_decision_invalid"
	| "team_member_identity_missing"
	| "team_member_identity_not_active"
	| "team_member_identity_merged"
	| "identity_device_invalid"
	| "device_identity_conflict";

// Keep first-block reporting stable and security-oriented rather than lexical.
const DERIVATION_BLOCK_PRECEDENCE: Record<RecipientPolicyDerivationBlockCode, number> = {
	canonical_project_identity_invalid: 0,
	project_recipient_invalid: 1,
	identity_missing: 2,
	identity_merged: 3,
	identity_not_active: 4,
	team_missing: 5,
	team_not_active: 6,
	team_device_eligibility_mode_invalid: 7,
	team_membership_invalid: 8,
	team_membership_mode_invalid: 9,
	team_member_identity_missing: 10,
	team_member_identity_merged: 11,
	team_member_identity_not_active: 12,
	team_device_decision_invalid: 13,
	device_identity_conflict: 14,
	identity_device_invalid: 15,
};

export interface RecipientPolicyDerivationIdentity {
	identityId: string;
	status: string;
	mergedIntoIdentityId?: string | null;
}

export interface RecipientPolicyDerivationTeam {
	teamId: string;
	status: string;
	deviceEligibilityMode?: string;
}

export interface RecipientPolicyDerivationTeamMembership {
	teamId: string;
	identityId: string;
	status: string;
}

export interface RecipientPolicyDerivationIdentityDevice {
	identityId: string;
	deviceId: string;
	status: string;
	assignmentVersion?: number;
}

export interface RecipientPolicyDerivationTeamDeviceDecision {
	teamId: string;
	deviceId: string;
	decision: string;
	assignmentVersion: number;
}

export interface RecipientPolicyDerivationProjectRecipient {
	canonicalProjectIdentity: string;
	recipientKind: string;
	recipientId: string;
	status: string;
}

type DatabaseProjectRecipient = RecipientPolicyDerivationProjectRecipient & {
	excludedDeviceIds?: ReadonlySet<string>;
};

export interface RecipientPolicyEffectiveDeviceSource {
	kind: "direct_identity" | "team_membership";
	teamId?: string;
}

export interface StrictRecipientPolicyEffectiveDevice {
	canonicalProjectIdentity: string;
	identityId: string;
	deviceId: string;
	sources: RecipientPolicyEffectiveDeviceSource[];
}

export interface RecipientPolicyDerivationBlock {
	code: RecipientPolicyDerivationBlockCode;
	referenceId: string;
}

export interface DeriveRecipientPolicyEffectiveDevicesInput {
	canonicalProjectIdentity: string;
	projectRecipients: RecipientPolicyDerivationProjectRecipient[];
	identities: RecipientPolicyDerivationIdentity[];
	teams: RecipientPolicyDerivationTeam[];
	teamMemberships: RecipientPolicyDerivationTeamMembership[];
	teamDeviceDecisions?: RecipientPolicyDerivationTeamDeviceDecision[];
	identityDevices: RecipientPolicyDerivationIdentityDevice[];
}

export interface StrictRecipientPolicyEffectiveDeviceDerivation {
	canonicalProjectIdentity: string;
	status: "eligible" | "blocked";
	devices: StrictRecipientPolicyEffectiveDevice[];
	blocked: RecipientPolicyDerivationBlock[];
	desiredDevicesDigest: string;
}

export interface RecipientPolicyAuthorityStateRecord {
	canonicalProjectIdentity: string;
	authorityState: RecipientPolicyAuthorityState;
	generation: number;
	desiredDevicesDigest: string | null;
	currentDevicesDigest: string | null;
	stableParityEvidenceDigest: string | null;
	stableParityPassedAt: string | null;
	freshSnapshotFingerprint: string | null;
	freshSnapshotObservedAt: string | null;
	safeErrorCode: string | null;
	stateChangedAt: string;
	lastErrorAt: string | null;
	attemptCount: number;
	lastAttemptAt: string | null;
	lastCompletedAt: string | null;
	leaseOwner: string | null;
	leaseAcquiredAt: string | null;
	leaseExpiresAt: string | null;
	createdAt: string;
	updatedAt: string;
}

export interface UpsertRecipientPolicyAuthorityObservationInput {
	canonicalProjectIdentity: string;
	generation: number;
	desiredDevicesDigest: string;
	currentDevicesDigest: string | null;
	freshSnapshotFingerprint: string | null;
	freshSnapshotObservedAt: string | null;
	now: string;
}

export interface RecordRecipientPolicyAuthorityExecutionInput {
	canonicalProjectIdentity: string;
	generation: number;
	attemptCount: number;
	lastAttemptAt: string | null;
	lastCompletedAt: string | null;
	safeErrorCode: string | null;
	lastErrorAt: string | null;
	leaseOwner: string | null;
	leaseAcquiredAt: string | null;
	leaseExpiresAt: string | null;
	updatedAt: string;
}

export interface EnsureRecipientPolicyReconciliationStepInput {
	canonicalProjectIdentity: string;
	generation: number;
	stepKey: string;
	payloadDigest: string;
	now: string;
}

export interface RecordRecipientPolicyReconciliationStepStateInput {
	canonicalProjectIdentity: string;
	generation: number;
	stepKey: string;
	effectId: string;
	status: "pending" | "running" | "waiting" | "completed" | "failed";
	attemptCount: number;
	startedAt: string | null;
	completedAt: string | null;
	lastAttemptAt: string | null;
	safeErrorCode: string | null;
	errorAt: string | null;
	leaseOwner: string | null;
	leaseAcquiredAt: string | null;
	leaseExpiresAt: string | null;
	updatedAt: string;
}

export interface RecipientPolicyReconciliationStepRecord {
	canonicalProjectIdentity: string;
	generation: number;
	stepKey: string;
	effectId: string;
	payloadDigest: string;
	status: string;
	attemptCount: number;
	startedAt: string | null;
	completedAt: string | null;
	lastAttemptAt: string | null;
	safeErrorCode: string | null;
	errorAt: string | null;
	leaseOwner: string | null;
	leaseAcquiredAt: string | null;
	leaseExpiresAt: string | null;
	createdAt: string;
	updatedAt: string;
}

export interface PendingRecipientPolicyRevocationRefreshStep {
	generation: number;
	stepKey: string;
}

export interface PendingRecipientPolicyRefreshStep {
	generation: number;
	stepKey: string;
}

export interface PruneRecipientPolicyReconciliationStepsInput {
	canonicalProjectIdentity: string;
	retainCompletedPerKind?: number;
}

export interface PruneSupersededRecipientPolicyCapabilityStepsInput {
	canonicalProjectIdentity: string;
	activeGeneration: number;
	activePassKey: string;
}

export interface RecipientPolicyDenyOverlayRecord {
	canonicalProjectIdentity: string;
	scopeId: string;
	deviceId: string;
	generation: number;
	reasonCode: string;
	createdAt: string;
	updatedAt: string;
}

// `removed` is a binding that device removal ended. It is known and grants nothing.
const KNOWN_DEVICE_STATUSES = new Set(["active", "revoked", "removed"]);
const DEFAULT_COMPLETED_STEP_RETENTION_PER_KIND = 256;
const MAX_PENDING_REVOCATION_REFRESH_STEPS = 64;
const MAX_RECONCILIATION_STEP_KEY_UTF16_UNITS = 1_024;
const RECONCILIATION_STEP_KEY_CONTROL_OR_FORMAT_CHARACTER = /[\p{Cc}\p{Cf}]/u;
const PRUNABLE_COMPLETED_STEP_PATTERNS = ["capability:*", "refresh:*"] as const;
export const PENDING_RECIPIENT_POLICY_REVOCATION_REFRESH_STEPS_SQL = `SELECT generation, step_key FROM recipient_policy_reconciliation_steps
	 WHERE canonical_project_identity = ?
	 AND step_key GLOB 'refresh-after-revocations-v2:*'
	 AND status IN ('pending', 'running', 'failed')
	 ORDER BY generation, step_key
	 LIMIT ?`;
const KNOWN_RECIPIENT_STATUSES = new Set(["active", "revoked"]);

function compareText(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

function isStrictRecipientPolicyReconciliationStepKey(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value === value.trim() &&
		value.length <= MAX_RECONCILIATION_STEP_KEY_UTF16_UNITS &&
		!RECONCILIATION_STEP_KEY_CONTROL_OR_FORMAT_CHARACTER.test(value)
	);
}

const digest = legacyRecipientPolicyDigest;

function sourceKey(source: RecipientPolicyEffectiveDeviceSource): string {
	return source.kind === "direct_identity" ? source.kind : `${source.kind}\u0000${source.teamId}`;
}

function block(
	blocked: Map<string, RecipientPolicyDerivationBlock>,
	code: RecipientPolicyDerivationBlockCode,
	referenceId: string,
): void {
	blocked.set(`${code}\u0000${referenceId}`, { code, referenceId });
}

/**
 * Returns whether an Identity's devices receive the Project. A deactivated or
 * merged Identity has no devices, so revocation proceeds for them. A missing or
 * otherwise inactive Identity blocks the Project until its state is resolved.
 */
function canExpandIdentity(
	blocked: Map<string, RecipientPolicyDerivationBlock>,
	identityId: string,
	identity: RecipientPolicyDerivationIdentity | undefined,
	[missing, inactive]: readonly [
		RecipientPolicyDerivationBlockCode,
		RecipientPolicyDerivationBlockCode,
	],
): boolean {
	if (isWithdrawnPolicyIdentity(identity)) return false;
	if (!identity) {
		block(blocked, missing, identityId);
		return false;
	}
	if (identity.status === "active") return true;
	block(blocked, inactive, identityId);
	return false;
}

function addEffectiveDevice(
	effective: Map<string, StrictRecipientPolicyEffectiveDevice>,
	deviceOwners: Map<string, string>,
	projectId: string,
	identityId: string,
	deviceId: string,
	source: RecipientPolicyEffectiveDeviceSource,
	blocked: Map<string, RecipientPolicyDerivationBlock>,
): void {
	const owner = deviceOwners.get(deviceId);
	if (owner && owner !== identityId) {
		block(blocked, "device_identity_conflict", deviceId);
		return;
	}
	deviceOwners.set(deviceId, identityId);
	const current = effective.get(deviceId);
	const sources = new Map((current?.sources ?? []).map((item) => [sourceKey(item), item]));
	sources.set(sourceKey(source), source);
	effective.set(deviceId, {
		canonicalProjectIdentity: projectId,
		identityId,
		deviceId,
		sources: [...sources.values()].toSorted((left, right) =>
			compareText(sourceKey(left), sourceKey(right)),
		),
	});
}

export function recipientPolicyDevicesDigest(
	devices: readonly StrictRecipientPolicyEffectiveDevice[],
): string {
	return digest(
		"recipient-policy-devices-v1",
		devices
			.toSorted(
				(left, right) =>
					compareText(left.canonicalProjectIdentity, right.canonicalProjectIdentity) ||
					compareText(left.deviceId, right.deviceId) ||
					compareText(left.identityId, right.identityId),
			)
			.map((device) => ({
				canonicalProjectIdentity: device.canonicalProjectIdentity,
				identityId: device.identityId,
				deviceId: device.deviceId,
				sources: device.sources.toSorted((left, right) =>
					compareText(sourceKey(left), sourceKey(right)),
				),
			})),
	);
}

export function deriveRecipientPolicyEffectiveDevices(
	input: DeriveRecipientPolicyEffectiveDevicesInput,
): StrictRecipientPolicyEffectiveDeviceDerivation {
	const blocked = new Map<string, RecipientPolicyDerivationBlock>();
	if (!isStrictRecipientPolicyProjectIdentity(input.canonicalProjectIdentity)) {
		block(blocked, "canonical_project_identity_invalid", input.canonicalProjectIdentity);
	}
	const identities = new Map(input.identities.map((identity) => [identity.identityId, identity]));
	const eligibilityIdentities = input.identities.map((identity) => ({
		identityId: identity.identityId,
		status: identity.status,
		mergedIntoIdentityId: identity.mergedIntoIdentityId ?? null,
	}));
	const teams = new Map(input.teams.map((team) => [team.teamId, team]));
	const membershipsByTeam = new Map<string, RecipientPolicyDerivationTeamMembership[]>();
	for (const membership of input.teamMemberships) {
		const current = membershipsByTeam.get(membership.teamId) ?? [];
		current.push(membership);
		membershipsByTeam.set(membership.teamId, current);
	}
	const decisionsByTeam = new Map<string, RecipientPolicyDerivationTeamDeviceDecision[]>();
	for (const decision of input.teamDeviceDecisions ?? []) {
		const current = decisionsByTeam.get(decision.teamId) ?? [];
		current.push(decision);
		decisionsByTeam.set(decision.teamId, current);
	}
	const devicesByIdentity = new Map<string, RecipientPolicyDerivationIdentityDevice[]>();
	for (const device of input.identityDevices) {
		const current = devicesByIdentity.get(device.identityId) ?? [];
		current.push(device);
		devicesByIdentity.set(device.identityId, current);
	}
	const legacyEligibilityDevices = input.identityDevices.map((device) => ({
		...device,
		assignmentVersion: device.assignmentVersion ?? 0,
	}));
	const reviewedEligibilityDevices = input.identityDevices.map((device) => ({
		...device,
		// Reviewed access requires present assignment evidence. NaN deliberately
		// fails the shared safe-integer validation instead of treating omission as v0.
		assignmentVersion: device.assignmentVersion ?? Number.NaN,
	}));
	const effective = new Map<string, StrictRecipientPolicyEffectiveDevice>();
	const deviceOwners = new Map<string, string>();
	const expandIdentity = (
		identityId: string,
		source: RecipientPolicyEffectiveDeviceSource,
		codes: readonly [RecipientPolicyDerivationBlockCode, RecipientPolicyDerivationBlockCode],
		allowedDeviceIds?: ReadonlySet<string>,
	): void => {
		if (!canExpandIdentity(blocked, identityId, identities.get(identityId), codes)) return;
		for (const device of devicesByIdentity.get(identityId) ?? []) {
			if (!KNOWN_DEVICE_STATUSES.has(device.status)) {
				block(blocked, "identity_device_invalid", device.deviceId);
				continue;
			}
			if (device.status !== "active") continue;
			if (allowedDeviceIds && !allowedDeviceIds.has(device.deviceId)) continue;
			if (
				!isStrictRecipientPolicyId(device.identityId) ||
				!isStrictRecipientPolicyId(device.deviceId)
			) {
				block(blocked, "identity_device_invalid", device.deviceId);
				continue;
			}
			addEffectiveDevice(
				effective,
				deviceOwners,
				input.canonicalProjectIdentity,
				identityId,
				device.deviceId,
				source,
				blocked,
			);
		}
	};
	const projectRecipients = input.projectRecipients.filter(
		(recipient) => recipient.canonicalProjectIdentity === input.canonicalProjectIdentity,
	);
	for (const recipient of projectRecipients) {
		if (!KNOWN_RECIPIENT_STATUSES.has(recipient.status)) {
			block(blocked, "project_recipient_invalid", recipient.recipientId);
			continue;
		}
		if (recipient.status !== "active") continue;
		if (!isStrictRecipientPolicyId(recipient.recipientId)) {
			block(blocked, "project_recipient_invalid", recipient.recipientId);
			continue;
		}
		if (recipient.recipientKind === "identity") {
			expandIdentity(recipient.recipientId, { kind: "direct_identity" }, [
				"identity_missing",
				"identity_not_active",
			]);
			continue;
		}
		if (recipient.recipientKind !== "team") {
			block(blocked, "project_recipient_invalid", recipient.recipientId);
			continue;
		}
		const team = teams.get(recipient.recipientId);
		if (!team) {
			block(blocked, "team_missing", recipient.recipientId);
			continue;
		}
		if (team.status !== "active") {
			block(blocked, "team_not_active", recipient.recipientId);
			continue;
		}
		const memberships = membershipsByTeam.get(team.teamId) ?? [];
		for (const membership of memberships) {
			if (
				!isStrictRecipientPolicyId(membership.teamId) ||
				!isStrictRecipientPolicyId(membership.identityId)
			) {
				block(blocked, "team_membership_invalid", `${membership.teamId}:${membership.identityId}`);
			}
		}
		const eligibility = derivePolicyTeamDeviceEligibility({
			teamId: team.teamId,
			mode: team.deviceEligibilityMode ?? "person_all_devices",
			memberships,
			identities: eligibilityIdentities,
			devices:
				team.deviceEligibilityMode === "reviewed_allowlist"
					? reviewedEligibilityDevices
					: legacyEligibilityDevices,
			decisions: decisionsByTeam.get(team.teamId) ?? [],
		});
		for (const item of eligibility.blocked) block(blocked, item.code, item.referenceId);
		if (eligibility.status === "blocked") continue;
		const eligibleDeviceIds = new Set(eligibility.eligibleDeviceIds);
		for (const identityId of eligibility.activeMemberIdentityIds) {
			expandIdentity(
				identityId,
				{ kind: "team_membership", teamId: team.teamId },
				["team_member_identity_missing", "team_member_identity_not_active"],
				eligibleDeviceIds,
			);
		}
	}
	const blockedItems = [...blocked.values()].toSorted(
		(left, right) =>
			DERIVATION_BLOCK_PRECEDENCE[left.code] - DERIVATION_BLOCK_PRECEDENCE[right.code] ||
			compareText(left.referenceId, right.referenceId),
	);
	const devices = [...effective.values()].toSorted(
		(left, right) =>
			compareText(left.deviceId, right.deviceId) || compareText(left.identityId, right.identityId),
	);
	const grantCandidates = blockedItems.length === 0 ? devices : [];
	return {
		canonicalProjectIdentity: input.canonicalProjectIdentity,
		status: blockedItems.length === 0 ? "eligible" : "blocked",
		devices: grantCandidates,
		blocked: blockedItems,
		desiredDevicesDigest: recipientPolicyDevicesDigest(grantCandidates),
	};
}

interface StoredProjectRecipientRow {
	canonical_project_identity: string;
	recipient_kind: string;
	recipient_id: string;
	status: string;
	provenance: string;
	updated_at: string;
}

/** One row per recipient of a Project, read across its identity aliases. */
export function canonicalProjectRecipientRows(
	db: Database,
	canonicalProjectIdentity: string,
): StoredProjectRecipientRow[] {
	const repositoryIdentities = repositoryIdentitiesByWorkspace(db);
	const canonicalIdentity = canonicalRepositoryProjectIdentity(
		repositoryIdentities,
		canonicalProjectIdentity,
	);
	const aliases = [
		...new Set([
			canonicalIdentity,
			canonicalProjectIdentity,
			...[...repositoryIdentities]
				.filter(([, identity]) => identity === canonicalIdentity)
				.map(([workspace]) => workspace),
		]),
	];
	const rows = db
		.prepare(
			`SELECT canonical_project_identity, recipient_kind, recipient_id, status, provenance, updated_at
			 FROM project_recipients
			 WHERE canonical_project_identity IN (SELECT value FROM json_each(?))
			 ORDER BY recipient_kind, recipient_id`,
		)
		.all(JSON.stringify(aliases)) as StoredProjectRecipientRow[];
	const rowsByRecipient = new Map<string, StoredProjectRecipientRow>();
	for (const row of rows) {
		const rowCanonicalIdentity = canonicalRepositoryProjectIdentity(
			repositoryIdentities,
			row.canonical_project_identity,
		);
		if (rowCanonicalIdentity !== canonicalIdentity) continue;
		const key = `${row.recipient_kind}\u0000${row.recipient_id}`;
		const current = rowsByRecipient.get(key);
		if (!current) {
			rowsByRecipient.set(key, row);
			continue;
		}
		const currentIsCanonical = current.canonical_project_identity === canonicalIdentity;
		const rowIsCanonical = row.canonical_project_identity === canonicalIdentity;
		if (currentIsCanonical && !rowIsCanonical) continue;
		if (rowIsCanonical || row.updated_at > current.updated_at) rowsByRecipient.set(key, row);
	}
	return [...rowsByRecipient.values()].map((row) => ({
		...row,
		canonical_project_identity: canonicalIdentity,
	}));
}

export function activeProjectRecipientIds(
	db: Database,
	projectIdentity: string,
	kind: "team" | "identity",
): string[] {
	return canonicalProjectRecipientRows(db, projectIdentity)
		.filter((row) => row.recipient_kind === kind && row.status === "active")
		.map((row) => row.recipient_id);
}

/** Recipients of one kind that may still be active. A status that can't be read counts. */
export function possibleProjectRecipientIds(
	db: Database,
	projectIdentity: string,
	kind: "team" | "identity",
): string[] {
	return canonicalProjectRecipientRows(db, projectIdentity)
		.filter((row) => row.recipient_kind === kind && row.status !== "revoked")
		.map((row) => row.recipient_id);
}

/**
 * People the owner removed from a Project, and when. Only the reviewed owner change leaves a
 * direct row revoked with this provenance, and it does that only to an active row. A person
 * merge or a row revoked any other way doesn't count.
 */
export function ownerRemovedProjectIdentities(
	db: Database,
	projectIdentity: string,
): Map<string, string> {
	return new Map(
		canonicalProjectRecipientRows(db, projectIdentity)
			.filter(
				(row) =>
					row.recipient_kind === "identity" &&
					row.status === "revoked" &&
					row.provenance === "user",
			)
			.map((row) => [row.recipient_id, row.updated_at]),
	);
}

export function deriveRecipientPolicyEffectiveDevicesFromDatabase(
	db: Database,
	canonicalProjectIdentity: string,
	options: {
		proposedRecipients?: ReadonlyArray<
			Pick<DatabaseProjectRecipient, "recipientKind" | "recipientId" | "excludedDeviceIds">
		>;
	} = {},
): StrictRecipientPolicyEffectiveDeviceDerivation {
	const repositoryIdentities = repositoryIdentitiesByWorkspace(db);
	const canonicalIdentity = canonicalRepositoryProjectIdentity(
		repositoryIdentities,
		canonicalProjectIdentity,
	);
	const projectRecipients =
		options.proposedRecipients?.map((recipient) => ({
			...recipient,
			canonicalProjectIdentity: canonicalIdentity,
			status: "active",
		})) ?? readDerivationRecipients(db, canonicalIdentity);
	const derived = deriveRecipientPolicyEffectiveDevices({
		canonicalProjectIdentity: canonicalIdentity,
		projectRecipients,
		...readRecipientPolicyBindings(db),
	});
	return applyMigrationDirectExclusions(derived, projectRecipients);
}

function applyMigrationDirectExclusions(
	derived: StrictRecipientPolicyEffectiveDeviceDerivation,
	recipients: DatabaseProjectRecipient[],
) {
	const excluded = new Map<string, ReadonlySet<string>>();
	for (const row of recipients) {
		if (row.recipientKind === "identity" && row.excludedDeviceIds?.size)
			excluded.set(row.recipientId, row.excludedDeviceIds);
	}
	if (!excluded.size) return derived;
	const devices = derived.devices.flatMap((device) => {
		if (!excluded.get(device.identityId)?.has(device.deviceId)) return [device];
		// The migration-created share cannot override the older setup's device exclusion.
		const sources = device.sources.filter(({ kind }) => kind !== "direct_identity");
		return sources.length ? [{ ...device, sources }] : [];
	});
	return { ...derived, devices, desiredDevicesDigest: recipientPolicyDevicesDigest(devices) };
}

function readDerivationRecipients(db: Database, projectId: string) {
	const rows = canonicalProjectRecipientRows(db, projectId);
	const migrated = (row: StoredProjectRecipientRow) =>
		row.recipient_kind === "identity" &&
		row.provenance === "project_boundary_migration" &&
		row.status === "active";
	const excludedDeviceIds = rows.some(migrated)
		? migratedProjectExclusions(db, projectId)
		: undefined;
	return rows.map((row) => ({
		canonicalProjectIdentity: row.canonical_project_identity,
		recipientKind: row.recipient_kind,
		recipientId: row.recipient_id,
		status: row.status,
		...(migrated(row) && excludedDeviceIds?.size ? { excludedDeviceIds } : {}),
	}));
}

function migratedProjectExclusions(db: Database, projectId: string) {
	if (!tableExists(db, "project_boundary_migrations")) return undefined;
	const source = db
		.prepare(`SELECT s.scope_id, s.group_id, s.coordinator_id, s.kind
		FROM project_scope_mappings m JOIN project_boundary_migrations b ON b.boundary_scope_id = m.scope_id
		JOIN replication_scopes s ON s.scope_id = b.source_scope_id
		WHERE m.workspace_identity = ?
		AND b.state = 'committed' AND s.authority_type = 'coordinator'
		AND s.group_id IS NOT NULL AND s.coordinator_id IS NOT NULL LIMIT 1`)
		.get(projectId) as Parameters<typeof projectMoveTeamLinks>[1] | undefined;
	if (!source) return undefined;
	return projectMoveTeamExclusions(db, projectMoveTeamLinks(db, source, []).targets);
}

function readRecipientPolicyBindings(
	db: Database,
): Omit<
	DeriveRecipientPolicyEffectiveDevicesInput,
	"canonicalProjectIdentity" | "projectRecipients"
> {
	const identities = db
		.prepare("SELECT actor_id, status, merged_into_actor_id FROM actors ORDER BY actor_id")
		.all() as Array<{ actor_id: string; status: string; merged_into_actor_id: string | null }>;
	const teams = readEffectivePolicyTeams(db);
	const teamMemberships = db
		.prepare(
			"SELECT team_id, identity_id, status FROM policy_team_memberships ORDER BY team_id, identity_id",
		)
		.all() as Array<{ team_id: string; identity_id: string; status: string }>;
	const identityDevices = db
		.prepare(
			"SELECT identity_id, device_id, status, assignment_version FROM identity_devices ORDER BY identity_id, device_id",
		)
		.all() as Array<{
		identity_id: string;
		device_id: string;
		status: string;
		assignment_version: number;
	}>;
	const teamDeviceDecisions = readEffectiveTeamDeviceDecisions(db);
	return {
		identities: identities.map((row) => ({
			identityId: row.actor_id,
			status: row.status,
			mergedIntoIdentityId: row.merged_into_actor_id,
		})),
		teams: teams.map((row) => ({
			teamId: row.team_id,
			status: row.status,
			deviceEligibilityMode: row.device_eligibility_mode,
		})),
		teamMemberships: teamMemberships.map((row) => ({
			teamId: row.team_id,
			identityId: row.identity_id,
			status: row.status,
		})),
		teamDeviceDecisions: teamDeviceDecisions.map((row) => ({
			teamId: row.team_id,
			deviceId: row.device_id,
			decision: row.decision,
			assignmentVersion: row.assignment_version,
		})),
		identityDevices: identityDevices.map((row) => ({
			identityId: row.identity_id,
			deviceId: row.device_id,
			status: row.status,
			assignmentVersion: row.assignment_version,
		})),
	};
}

function authorityRow(row: Record<string, unknown>): RecipientPolicyAuthorityStateRecord {
	return {
		canonicalProjectIdentity: String(row.canonical_project_identity),
		authorityState: row.authority_state as RecipientPolicyAuthorityState,
		generation: Number(row.generation),
		desiredDevicesDigest: row.desired_devices_digest as string | null,
		currentDevicesDigest: row.current_devices_digest as string | null,
		stableParityEvidenceDigest: row.stable_parity_evidence_digest as string | null,
		stableParityPassedAt: row.stable_parity_passed_at as string | null,
		freshSnapshotFingerprint: row.fresh_snapshot_fingerprint as string | null,
		freshSnapshotObservedAt: row.fresh_snapshot_observed_at as string | null,
		safeErrorCode: row.safe_error_code as string | null,
		stateChangedAt: String(row.state_changed_at),
		lastErrorAt: row.last_error_at as string | null,
		attemptCount: Number(row.attempt_count),
		lastAttemptAt: row.last_attempt_at as string | null,
		lastCompletedAt: row.last_completed_at as string | null,
		leaseOwner: row.lease_owner as string | null,
		leaseAcquiredAt: row.lease_acquired_at as string | null,
		leaseExpiresAt: row.lease_expires_at as string | null,
		createdAt: String(row.created_at),
		updatedAt: String(row.updated_at),
	};
}

export function getRecipientPolicyAuthorityState(
	db: Database,
	canonicalProjectIdentity: string,
): RecipientPolicyAuthorityStateRecord | null {
	const row = db
		.prepare("SELECT * FROM recipient_policy_authority_states WHERE canonical_project_identity = ?")
		.get(canonicalProjectIdentity) as Record<string, unknown> | undefined;
	return row ? authorityRow(row) : null;
}

export function upsertRecipientPolicyAuthorityObservation(
	db: Database,
	input: UpsertRecipientPolicyAuthorityObservationInput,
): RecipientPolicyAuthorityStateRecord {
	if (
		!isStrictRecipientPolicyProjectIdentity(input.canonicalProjectIdentity) ||
		!Number.isSafeInteger(input.generation) ||
		input.generation < 0
	) {
		throw new Error("recipient_policy_authority_observation_invalid");
	}
	const existing = getRecipientPolicyAuthorityState(db, input.canonicalProjectIdentity);
	if (existing && input.generation < existing.generation) {
		throw new Error("recipient_policy_generation_stale");
	}
	if (
		existing &&
		input.generation === existing.generation &&
		existing.desiredDevicesDigest !== input.desiredDevicesDigest
	) {
		throw new Error("recipient_policy_generation_conflict");
	}
	db.prepare(
		`INSERT INTO recipient_policy_authority_states(
		 canonical_project_identity, authority_state, generation, desired_devices_digest,
		 current_devices_digest, fresh_snapshot_fingerprint, fresh_snapshot_observed_at,
		 state_changed_at, created_at, updated_at
		 ) VALUES (?, 'legacy', ?, ?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(canonical_project_identity) DO UPDATE SET
		 generation = excluded.generation,
		 desired_devices_digest = excluded.desired_devices_digest,
		 current_devices_digest = excluded.current_devices_digest,
		 fresh_snapshot_fingerprint = excluded.fresh_snapshot_fingerprint,
		 fresh_snapshot_observed_at = excluded.fresh_snapshot_observed_at,
		 stable_parity_evidence_digest = CASE
		  WHEN recipient_policy_authority_states.generation = excluded.generation
		  THEN recipient_policy_authority_states.stable_parity_evidence_digest ELSE NULL END,
		 stable_parity_passed_at = CASE
		  WHEN recipient_policy_authority_states.generation = excluded.generation
		  THEN recipient_policy_authority_states.stable_parity_passed_at ELSE NULL END,
		 updated_at = excluded.updated_at`,
	).run(
		input.canonicalProjectIdentity,
		input.generation,
		input.desiredDevicesDigest,
		input.currentDevicesDigest,
		input.freshSnapshotFingerprint,
		input.freshSnapshotObservedAt,
		input.now,
		input.now,
		input.now,
	);
	const state = getRecipientPolicyAuthorityState(db, input.canonicalProjectIdentity);
	if (!state) throw new Error("recipient_policy_authority_state_missing");
	return state;
}

export function recordRecipientPolicyStableParityPass(
	db: Database,
	input: {
		canonicalProjectIdentity: string;
		generation: number;
		evidenceDigest: string;
		snapshotFingerprint: string;
		passedAt: string;
	},
): RecipientPolicyAuthorityStateRecord {
	const state = getRecipientPolicyAuthorityState(db, input.canonicalProjectIdentity);
	if (
		!state ||
		state.generation !== input.generation ||
		state.desiredDevicesDigest === null ||
		state.desiredDevicesDigest !== state.currentDevicesDigest ||
		state.freshSnapshotFingerprint !== input.snapshotFingerprint
	) {
		throw new Error("recipient_policy_parity_evidence_invalid");
	}
	if (
		state.stableParityEvidenceDigest &&
		(state.stableParityEvidenceDigest !== input.evidenceDigest ||
			state.stableParityPassedAt !== input.passedAt)
	) {
		throw new Error("recipient_policy_parity_evidence_conflict");
	}
	db.prepare(
		`UPDATE recipient_policy_authority_states
		 SET stable_parity_evidence_digest = ?, stable_parity_passed_at = ?, updated_at = ?
		 WHERE canonical_project_identity = ?`,
	).run(input.evidenceDigest, input.passedAt, input.passedAt, input.canonicalProjectIdentity);
	const updated = getRecipientPolicyAuthorityState(db, input.canonicalProjectIdentity);
	if (!updated) throw new Error("recipient_policy_authority_state_missing");
	return updated;
}

export function recordRecipientPolicyAuthorityExecution(
	db: Database,
	input: RecordRecipientPolicyAuthorityExecutionInput,
): RecipientPolicyAuthorityStateRecord {
	const state = getRecipientPolicyAuthorityState(db, input.canonicalProjectIdentity);
	if (!state || state.generation !== input.generation) {
		throw new Error("recipient_policy_authority_generation_missing");
	}
	if (!Number.isSafeInteger(input.attemptCount) || input.attemptCount < state.attemptCount) {
		throw new Error("recipient_policy_reconciliation_attempt_stale");
	}
	db.prepare(
		`UPDATE recipient_policy_authority_states SET
		 attempt_count = ?, last_attempt_at = ?, last_completed_at = ?, safe_error_code = ?,
		 last_error_at = ?, lease_owner = ?, lease_acquired_at = ?, lease_expires_at = ?,
		 updated_at = ?
		 WHERE canonical_project_identity = ? AND generation = ?`,
	).run(
		input.attemptCount,
		input.lastAttemptAt,
		input.lastCompletedAt,
		input.safeErrorCode,
		input.lastErrorAt,
		input.leaseOwner,
		input.leaseAcquiredAt,
		input.leaseExpiresAt,
		input.updatedAt,
		input.canonicalProjectIdentity,
		input.generation,
	);
	const updated = getRecipientPolicyAuthorityState(db, input.canonicalProjectIdentity);
	if (!updated) throw new Error("recipient_policy_authority_state_missing");
	return updated;
}

export function deterministicRecipientPolicyReconciliationEffectId(input: {
	canonicalProjectIdentity: string;
	generation: number;
	stepKey: string;
	payloadDigest: string;
}): string {
	return digest(RECONCILIATION_EFFECT_ID_PREFIX, {
		canonicalProjectIdentity: input.canonicalProjectIdentity,
		generation: input.generation,
		stepKey: input.stepKey,
		payloadDigest: input.payloadDigest,
	});
}

function stepRow(row: Record<string, unknown>): RecipientPolicyReconciliationStepRecord {
	return {
		canonicalProjectIdentity: String(row.canonical_project_identity),
		generation: Number(row.generation),
		stepKey: String(row.step_key),
		effectId: String(row.effect_id),
		payloadDigest: String(row.payload_digest),
		status: String(row.status),
		attemptCount: Number(row.attempt_count),
		startedAt: row.started_at as string | null,
		completedAt: row.completed_at as string | null,
		lastAttemptAt: row.last_attempt_at as string | null,
		safeErrorCode: row.safe_error_code as string | null,
		errorAt: row.error_at as string | null,
		leaseOwner: row.lease_owner as string | null,
		leaseAcquiredAt: row.lease_acquired_at as string | null,
		leaseExpiresAt: row.lease_expires_at as string | null,
		createdAt: String(row.created_at),
		updatedAt: String(row.updated_at),
	};
}

export function listPendingRecipientPolicyRevocationRefreshSteps(
	db: Database,
	canonicalProjectIdentity: string,
	limit = MAX_PENDING_REVOCATION_REFRESH_STEPS,
): PendingRecipientPolicyRevocationRefreshStep[] {
	if (
		!isStrictRecipientPolicyProjectIdentity(canonicalProjectIdentity) ||
		!Number.isSafeInteger(limit) ||
		limit < 1 ||
		limit > MAX_PENDING_REVOCATION_REFRESH_STEPS
	) {
		throw new Error("recipient_policy_reconciliation_step_invalid");
	}
	const rows = db
		.prepare(PENDING_RECIPIENT_POLICY_REVOCATION_REFRESH_STEPS_SQL)
		.all(canonicalProjectIdentity, limit) as Array<{ generation: number; step_key: string }>;
	return rows.map((row) => ({ generation: row.generation, stepKey: row.step_key }));
}

export function listPendingRecipientPolicyRefreshSteps(
	db: Database,
	canonicalProjectIdentity: string,
	limit = MAX_PENDING_REVOCATION_REFRESH_STEPS,
): PendingRecipientPolicyRefreshStep[] {
	if (
		!isStrictRecipientPolicyProjectIdentity(canonicalProjectIdentity) ||
		!Number.isSafeInteger(limit) ||
		limit < 1 ||
		limit > MAX_PENDING_REVOCATION_REFRESH_STEPS
	) {
		throw new Error("recipient_policy_reconciliation_step_invalid");
	}
	const rows = db
		.prepare(
			`SELECT generation, step_key FROM recipient_policy_reconciliation_steps
			 WHERE canonical_project_identity = ?
			 AND step_key GLOB 'refresh:*'
			 AND status IN ('pending', 'running', 'failed')
			 ORDER BY generation, step_key
			 LIMIT ?`,
		)
		.all(canonicalProjectIdentity, limit) as Array<{ generation: number; step_key: string }>;
	return rows.map((row) => ({ generation: row.generation, stepKey: row.step_key }));
}

export function pruneRecipientPolicyReconciliationSteps(
	db: Database,
	input: PruneRecipientPolicyReconciliationStepsInput,
): number {
	const retainCompletedPerKind =
		input.retainCompletedPerKind ?? DEFAULT_COMPLETED_STEP_RETENTION_PER_KIND;
	if (
		!isStrictRecipientPolicyProjectIdentity(input.canonicalProjectIdentity) ||
		!Number.isSafeInteger(retainCompletedPerKind) ||
		retainCompletedPerKind < 0
	) {
		throw new Error("recipient_policy_reconciliation_step_invalid");
	}
	const remove = db.prepare(
		`DELETE FROM recipient_policy_reconciliation_steps
		 WHERE canonical_project_identity = ? AND status = 'completed' AND step_key GLOB ?
		 AND rowid NOT IN (
			 SELECT rowid FROM recipient_policy_reconciliation_steps
			 WHERE canonical_project_identity = ? AND status = 'completed' AND step_key GLOB ?
			 ORDER BY updated_at DESC, generation DESC, step_key DESC
			 LIMIT ?
		 )`,
	);
	return db
		.transaction(() => {
			let deleted = 0;
			for (const pattern of PRUNABLE_COMPLETED_STEP_PATTERNS) {
				deleted += remove.run(
					input.canonicalProjectIdentity,
					pattern,
					input.canonicalProjectIdentity,
					pattern,
					retainCompletedPerKind,
				).changes;
			}
			return deleted;
		})
		.immediate();
}

export function pruneSupersededRecipientPolicyCapabilitySteps(
	db: Database,
	input: PruneSupersededRecipientPolicyCapabilityStepsInput,
): number {
	if (
		!isStrictRecipientPolicyProjectIdentity(input.canonicalProjectIdentity) ||
		!Number.isSafeInteger(input.activeGeneration) ||
		input.activeGeneration < 0 ||
		!isStrictRecipientPolicyId(input.activePassKey)
	) {
		throw new Error("recipient_policy_reconciliation_step_invalid");
	}
	const activeStepPrefix = `capability:${input.activePassKey}:`;
	return db
		.prepare(
			`DELETE FROM recipient_policy_reconciliation_steps
			 WHERE canonical_project_identity = ?
			 AND status IN ('pending', 'running', 'failed')
			 AND step_key GLOB 'capability:*'
			 AND (generation <> ? OR substr(step_key, 1, length(?)) <> ?)`,
		)
		.run(input.canonicalProjectIdentity, input.activeGeneration, activeStepPrefix, activeStepPrefix)
		.changes;
}

export function ensureRecipientPolicyReconciliationStep(
	db: Database,
	input: EnsureRecipientPolicyReconciliationStepInput,
): RecipientPolicyReconciliationStepRecord {
	if (
		!isStrictRecipientPolicyProjectIdentity(input.canonicalProjectIdentity) ||
		!isStrictRecipientPolicyReconciliationStepKey(input.stepKey) ||
		!Number.isSafeInteger(input.generation) ||
		input.generation < 0
	) {
		throw new Error("recipient_policy_reconciliation_step_invalid");
	}
	const effectId = deterministicRecipientPolicyReconciliationEffectId(input);
	const existing = db
		.prepare(
			`SELECT * FROM recipient_policy_reconciliation_steps
			 WHERE canonical_project_identity = ? AND generation = ? AND step_key = ?`,
		)
		.get(input.canonicalProjectIdentity, input.generation, input.stepKey) as
		| Record<string, unknown>
		| undefined;
	if (existing) {
		const uncertainMigratedEffect =
			existing.effect_id !== effectId && ["running", "failed"].includes(String(existing.status));
		if (
			existing.payload_digest !== input.payloadDigest ||
			(existing.effect_id !== effectId && !uncertainMigratedEffect)
		) {
			throw new Error("recipient_policy_reconciliation_step_conflict");
		}
		return stepRow(existing);
	}
	db.prepare(
		`INSERT INTO recipient_policy_reconciliation_steps(
		 canonical_project_identity, generation, step_key, effect_id, payload_digest,
		 status, created_at, updated_at
		 ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`,
	).run(
		input.canonicalProjectIdentity,
		input.generation,
		input.stepKey,
		effectId,
		input.payloadDigest,
		input.now,
		input.now,
	);
	const row = db
		.prepare(
			`SELECT * FROM recipient_policy_reconciliation_steps
			 WHERE canonical_project_identity = ? AND generation = ? AND step_key = ?`,
		)
		.get(input.canonicalProjectIdentity, input.generation, input.stepKey) as Record<
		string,
		unknown
	>;
	return stepRow(row);
}

export function recordRecipientPolicyReconciliationStepState(
	db: Database,
	input: RecordRecipientPolicyReconciliationStepStateInput,
): RecipientPolicyReconciliationStepRecord {
	const existing = db
		.prepare(
			`SELECT * FROM recipient_policy_reconciliation_steps
			 WHERE canonical_project_identity = ? AND generation = ? AND step_key = ?`,
		)
		.get(input.canonicalProjectIdentity, input.generation, input.stepKey) as
		| Record<string, unknown>
		| undefined;
	if (!existing || existing.effect_id !== input.effectId) {
		throw new Error("recipient_policy_reconciliation_step_missing");
	}
	if (
		!Number.isSafeInteger(input.attemptCount) ||
		input.attemptCount < Number(existing.attempt_count)
	) {
		throw new Error("recipient_policy_reconciliation_attempt_stale");
	}
	db.prepare(
		`UPDATE recipient_policy_reconciliation_steps SET
		 status = ?, attempt_count = ?, started_at = ?, completed_at = ?, last_attempt_at = ?,
		 safe_error_code = ?, error_at = ?, lease_owner = ?, lease_acquired_at = ?,
		 lease_expires_at = ?, updated_at = ?
		 WHERE canonical_project_identity = ? AND generation = ? AND step_key = ? AND effect_id = ?`,
	).run(
		input.status,
		input.attemptCount,
		input.startedAt,
		input.completedAt,
		input.lastAttemptAt,
		input.safeErrorCode,
		input.errorAt,
		input.leaseOwner,
		input.leaseAcquiredAt,
		input.leaseExpiresAt,
		input.updatedAt,
		input.canonicalProjectIdentity,
		input.generation,
		input.stepKey,
		input.effectId,
	);
	const row = db
		.prepare(
			`SELECT * FROM recipient_policy_reconciliation_steps
			 WHERE canonical_project_identity = ? AND generation = ? AND step_key = ?`,
		)
		.get(input.canonicalProjectIdentity, input.generation, input.stepKey) as Record<
		string,
		unknown
	>;
	return stepRow(row);
}

export function putRecipientPolicyDenyOverlay(
	db: Database,
	input: {
		canonicalProjectIdentity: string;
		scopeId: string;
		deviceId: string;
		generation: number;
		reasonCode: string;
		now: string;
	},
): RecipientPolicyDenyOverlayRecord {
	if (
		!isStrictRecipientPolicyProjectIdentity(input.canonicalProjectIdentity) ||
		![input.scopeId, input.deviceId, input.reasonCode].every(isStrictRecipientPolicyId) ||
		!Number.isSafeInteger(input.generation) ||
		input.generation < 0
	) {
		throw new Error("recipient_policy_deny_overlay_invalid");
	}
	const existing = db
		.prepare(
			`SELECT * FROM recipient_policy_deny_overlays
			 WHERE canonical_project_identity = ? AND scope_id = ? AND device_id = ?`,
		)
		.get(input.canonicalProjectIdentity, input.scopeId, input.deviceId) as
		| Record<string, unknown>
		| undefined;
	if (existing && input.generation < Number(existing.generation)) {
		throw new Error("recipient_policy_deny_overlay_stale");
	}
	db.prepare(
		`INSERT INTO recipient_policy_deny_overlays(
		 canonical_project_identity, scope_id, device_id, generation, reason_code, created_at, updated_at
		 ) VALUES (?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(canonical_project_identity, scope_id, device_id) DO UPDATE SET
		 generation = excluded.generation,
		 reason_code = excluded.reason_code,
		 updated_at = excluded.updated_at`,
	).run(
		input.canonicalProjectIdentity,
		input.scopeId,
		input.deviceId,
		input.generation,
		input.reasonCode,
		input.now,
		input.now,
	);
	const row = db
		.prepare(
			`SELECT * FROM recipient_policy_deny_overlays
			 WHERE canonical_project_identity = ? AND scope_id = ? AND device_id = ?`,
		)
		.get(input.canonicalProjectIdentity, input.scopeId, input.deviceId) as Record<string, unknown>;
	return denyOverlayRow(row);
}

export function listRecipientPolicyDenyOverlays(
	db: Database,
	canonicalProjectIdentity: string,
): RecipientPolicyDenyOverlayRecord[] {
	return (
		db
			.prepare(
				`SELECT * FROM recipient_policy_deny_overlays
				 WHERE canonical_project_identity = ? ORDER BY scope_id, device_id`,
			)
			.all(canonicalProjectIdentity) as Array<Record<string, unknown>>
	).map(denyOverlayRow);
}

export function clearRecipientPolicyDenyOverlay(
	db: Database,
	input: {
		canonicalProjectIdentity: string;
		scopeId: string;
		deviceId: string;
		verifiedGeneration: number;
	},
): boolean {
	const result = db
		.prepare(
			`DELETE FROM recipient_policy_deny_overlays
			 WHERE canonical_project_identity = ? AND scope_id = ? AND device_id = ?
			 AND generation <= ?`,
		)
		.run(input.canonicalProjectIdentity, input.scopeId, input.deviceId, input.verifiedGeneration);
	return result.changes > 0;
}
