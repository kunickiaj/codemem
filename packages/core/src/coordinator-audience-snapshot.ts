import {
	type AudienceBoundary,
	type AudienceDeviceGroup,
	type AudienceEnrollment,
	type AudienceRecovery,
	type AudienceSnapshot,
	type AudienceTeam,
	isAudienceId,
} from "./coordinator-audience-expansion.js";
import type { DeviceRemovalBackend } from "./coordinator-device-removal.js";
import {
	READ_ACTIVE_COORDINATOR_SPACE_SQL,
	requireScopeAuthorizationRecord,
	SCOPE_FIELDS,
} from "./coordinator-scope-authorization.js";
import { TEAM_GROUP_BINDING_STORAGE_PRESENT_SQL } from "./coordinator-team-group-bindings.js";
import { TEAM_MEMBER_REMOVAL_STORAGE_PRESENT_SQL } from "./coordinator-team-member-removals.js";
import { teamRosterReadResult, teamRosterReadStatements } from "./coordinator-team-roster.js";
import { TEAM_ROSTER_STORAGE_PRESENT_SQL } from "./coordinator-team-roster-schema.js";

type Statement = Parameters<DeviceRemovalBackend["batch"]>[0][number];
type BoundaryTarget = AudienceBoundary & { readonly teamIds: readonly string[] };

interface AudienceSnapshotPlan {
	readonly statements: readonly Statement[];
	decode(results: readonly unknown[], supplement?: Supplement): AudienceSnapshot | null;
}

const ENROLLMENTS = `SELECT e.device_id AS deviceId, e.identity_id AS identityId,
 e.enabled, e.key_id AS keyId, e.public_key AS publicKey, e.fingerprint AS keyFingerprint,
 b.identity_id AS ownerIdentityId, b.coordinator_id AS ownerCoordinatorId,
 b.key_id AS ownerKeyId, b.binding_id AS ownershipBindingId,
 EXISTS (SELECT 1 FROM coordinator_device_revocations
   WHERE subject_kind = 'device_id' AND subject_value = e.device_id) AS deviceRevoked,
 EXISTS (SELECT 1 FROM coordinator_device_revocations
   WHERE subject_kind = 'ed25519_key' AND subject_value = e.key_id) AS keyRevoked,
 EXISTS (SELECT 1 FROM coordinator_device_removals r
   WHERE r.group_id = e.group_id AND r.device_id = e.device_id AND r.lifted_at IS NULL) AS removed
 FROM enrolled_devices e
 LEFT JOIN coordinator_device_ownership_bindings b ON b.device_id = e.device_id
 WHERE e.group_id = ?`;

const IDENTITIES = `SELECT DISTINCT identity_id AS identityId
 FROM coordinator_device_ownership_bindings WHERE coordinator_id = ?`;

const REMOVALS = `SELECT removal_seq, group_id, team_id, identity_id, removed_at, removed_by_device_id
 FROM coordinator_team_member_removals WHERE group_id = ? AND team_id = ?`;

const TEAM_STORAGE = [
	TEAM_GROUP_BINDING_STORAGE_PRESENT_SQL,
	TEAM_ROSTER_STORAGE_PRESENT_SQL,
	TEAM_MEMBER_REMOVAL_STORAGE_PRESENT_SQL,
];

const select = (sql: string, ...values: string[]): Statement => ({ sql, values, read: true });

function rows<T>(result: unknown): T[] {
	const output = result as { success?: boolean; results?: unknown } | null;
	if (output?.success === false || !Array.isArray(output?.results))
		throw new Error("audience_read_incomplete");
	return output.results as T[];
}

function removalIdentities(result: unknown, groupId: string, teamId: string): string[] {
	return rows<Record<string, unknown>>(result).map((row) => {
		if (
			row.group_id !== groupId ||
			row.team_id !== teamId ||
			!isAudienceId(row.identity_id) ||
			typeof row.removal_seq !== "number" ||
			!Number.isSafeInteger(row.removal_seq) ||
			row.removal_seq < 1 ||
			typeof row.removed_at !== "string" ||
			row.removed_at.length === 0 ||
			(row.removed_by_device_id !== null && !isAudienceId(row.removed_by_device_id))
		)
			throw new Error("audience_removal_incomplete");
		return row.identity_id;
	});
}

interface Supplement {
	// Both collections must come from sibling results of the SAME batch as the core reads.
	readonly deviceGroups?: readonly AudienceDeviceGroup[];
	readonly recoveryByTeam?: ReadonlyMap<string, AudienceRecovery>;
}

function readTeam(
	results: readonly unknown[],
	groupId: string,
	teamId: string,
	recovery: AudienceRecovery | null,
): AudienceTeam | null {
	const roster = teamRosterReadResult({ groupId, teamId }, results);
	if (
		!roster ||
		!isAudienceId(roster.adoptedByDeviceId) ||
		!Number.isFinite(Date.parse(roster.adoptedAt))
	)
		return null;
	return {
		...roster,
		recovery,
		removedIdentityIds: removalIdentities(results[3], groupId, teamId),
	};
}

/**
 * Compose these reads with any baseline, device-group and recovery reads in
 * one SQLite transaction or D1 batch. `decode` only consumes captured results.
 * Neither operation mutates state or produces authority for a later write.
 */
export function planCoordinatorAudienceSnapshot(target: BoundaryTarget): AudienceSnapshotPlan {
	const { scopeId, groupId, coordinatorId } = target;
	const teamIds = [...new Set(target.teamIds)];
	if (![scopeId, groupId, coordinatorId, ...teamIds].every(isAudienceId))
		throw new Error("audience_boundary_invalid");
	const boundary = { scopeId, groupId, coordinatorId };
	const statements = [
		select(READ_ACTIVE_COORDINATOR_SPACE_SQL, scopeId, groupId, coordinatorId),
		select(ENROLLMENTS, groupId),
		select(IDENTITIES, coordinatorId),
		...(teamIds.length > 0 ? TEAM_STORAGE.map((sql) => select(sql)) : []),
		...teamIds.flatMap((teamId) => [
			...teamRosterReadStatements({ groupId, teamId }),
			select(REMOVALS, groupId, teamId),
		]),
	];
	return {
		statements,
		// The supplement accepts only test fixtures. Live input requires authoritative
		// reads bound to the scope, owner, and revision.
		decode(results: readonly unknown[], supplement: Supplement = {}): AudienceSnapshot | null {
			if (results.length !== statements.length) return null;
			try {
				return decodeSnapshot(results, boundary, teamIds, supplement);
			} catch {
				return null;
			}
		},
	};
}

function decodeSnapshot(
	results: readonly unknown[],
	boundary: AudienceBoundary,
	teamIds: readonly string[],
	supplement: Supplement,
): AudienceSnapshot | null {
	const [scope, extra] = rows<Record<string, unknown>>(results[0]);
	if (!scope || extra) return null;
	requireScopeAuthorizationRecord(scope, SCOPE_FIELDS);
	if (
		scope.scope_id !== boundary.scopeId ||
		scope.group_id !== boundary.groupId ||
		scope.coordinator_id !== boundary.coordinatorId
	)
		return null;
	const enrollments = rows<AudienceEnrollment>(results[1]);
	const ledgerIdentityIds = rows<{ identityId: string }>(results[2]).map(
		({ identityId }) => identityId,
	);
	if (!ledgerIdentityIds.every(isAudienceId)) return null;
	const teams = decodeTeams(results.slice(3), boundary.groupId, teamIds, supplement);
	return {
		...boundary,
		enrollments,
		ledgerIdentityIds,
		teams,
		deviceGroups: supplement.deviceGroups ?? [],
	};
}

function decodeTeams(
	results: readonly unknown[],
	groupId: string,
	teamIds: readonly string[],
	supplement: Supplement,
): AudienceTeam[] {
	if (teamIds.length === 0) return [];
	const storage = results.slice(0, TEAM_STORAGE.length);
	if (
		!storage.every((result) => {
			const [marker, extra] = rows<{ present: number }>(result);
			return marker?.present === 1 && extra === undefined;
		})
	)
		return [];
	return teamIds.flatMap((teamId, index) => {
		const start = TEAM_STORAGE.length + index * 4;
		const recovery = supplement.recoveryByTeam?.get(teamId) ?? null;
		const team = readTeam(results.slice(start, start + 4), groupId, teamId, recovery);
		return team ? [team] : [];
	});
}
