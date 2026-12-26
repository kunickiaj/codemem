import {
	type AudienceBoundary,
	type AudienceEnrollment,
	type AudienceMember,
	type AudienceSnapshot,
	type AudienceTeam,
	isAudienceId,
} from "./coordinator-audience-derivation.js";
import type { AuthRead } from "./coordinator-auth-read-set.js";
import { MANAGED_SCOPE_STORAGE_PRESENT_SQL } from "./coordinator-managed-scope-schema.js";
import {
	isCurrentScopeMember,
	requireScopeAuthorizationRecord,
	SCOPE_FIELDS,
} from "./coordinator-scope-authorization.js";
import type { CoordinatorScope } from "./coordinator-store-contract.js";
import { TEAM_GROUP_BINDING_STORAGE_PRESENT_SQL } from "./coordinator-team-group-bindings.js";
import { TEAM_MEMBER_REMOVAL_STORAGE_PRESENT_SQL } from "./coordinator-team-member-removals.js";
import { teamRosterReadResult, teamRosterReadStatements } from "./coordinator-team-roster.js";
import { TEAM_ROSTER_STORAGE_PRESENT_SQL } from "./coordinator-team-roster-schema.js";

type BoundaryTarget = AudienceBoundary & { readonly teamIds: readonly string[] };

interface AudienceEvidencePlan {
	/** A write can pin what these returned: see `readSnapshot`. */
	readonly reads: readonly AuthRead[];
	/** Takes the rows of every read, in order. Null when any evidence is missing or malformed. */
	decode(rowsOfReads: readonly unknown[]): AudienceSnapshot | null;
}

/** Every kind of Space, the ones created for a Project included. */
const SPACE = `SELECT s.* FROM main.coordinator_scopes s JOIN main.groups g ON g.group_id = s.group_id
 WHERE s.scope_id = ? AND s.group_id = ? AND s.coordinator_id = ?
 AND s.status = 'active' AND s.authority_type = 'coordinator' AND g.archived_at IS NULL`;

const ENROLLMENTS = `SELECT e.device_id AS deviceId, e.identity_id AS identityId,
 e.enabled, e.key_id AS keyId, e.public_key AS publicKey, e.fingerprint AS keyFingerprint,
 b.identity_id AS ownerIdentityId, b.coordinator_id AS ownerCoordinatorId,
 b.key_id AS ownerKeyId, b.binding_id AS ownershipBindingId,
 (EXISTS (SELECT 1 FROM main.coordinator_device_revocations
   WHERE subject_kind = 'ed25519_key' AND subject_value = e.key_id)
  OR EXISTS (SELECT 1 FROM main.coordinator_device_removals r
   WHERE r.group_id = e.group_id AND r.lifted_at IS NULL
    AND ((r.key_id <> '' AND r.key_id = e.key_id) OR r.public_key = e.public_key))) AS keyRefused
 FROM main.enrolled_devices e
 LEFT JOIN main.coordinator_device_ownership_bindings b ON b.device_id = e.device_id
 WHERE e.group_id = ?`;

// Refusals by device ID. Removal deletes the enrollment, so ENROLLMENTS can lack these devices.
const REFUSED = `SELECT device_id AS deviceId FROM main.coordinator_device_removals
 WHERE group_id = ? AND lifted_at IS NULL
 UNION SELECT subject_value FROM main.coordinator_device_revocations WHERE subject_kind = 'device_id'`;

const MEMBER_FIELDS = [
	"scope_id",
	"device_id",
	"status",
	"membership_epoch",
	"coordinator_id",
	"group_id",
	"manifest_issuer_device_id",
	"manifest_hash",
] as const;
const MEMBERS = `SELECT ${MEMBER_FIELDS.join(", ")} FROM main.coordinator_scope_memberships
 WHERE scope_id = ?`;

const IDENTITIES = `SELECT DISTINCT identity_id AS identityId
 FROM main.coordinator_device_ownership_bindings WHERE coordinator_id = ?`;

const REMOVALS = `SELECT removal_seq, group_id, team_id, identity_id, removed_at, removed_by_device_id
 FROM main.coordinator_team_member_removals WHERE group_id = ? AND team_id = ?`;

// A denial outlives a new key or a new coordinator ID, so neither narrows this read.
const DENIALS = `SELECT DISTINCT device_id AS deviceId FROM main.coordinator_team_recovery_denials
 WHERE group_id = ? AND team_id = ?`;

const TEAM_STORAGE = [
	TEAM_GROUP_BINDING_STORAGE_PRESENT_SQL,
	TEAM_ROSTER_STORAGE_PRESENT_SQL,
	TEAM_MEMBER_REMOVAL_STORAGE_PRESENT_SQL,
	MANAGED_SCOPE_STORAGE_PRESENT_SQL,
];

/** One JSON object for each row, in a fixed order, so that equal rows always read the same. */
function select(columns: readonly string[], sql: string, ...values: string[]): AuthRead {
	const fields = columns.map((column) => `'${column}', source.${column}`).join(", ");
	return { sql: `SELECT json_object(${fields}) AS row FROM (${sql}) source ORDER BY row`, values };
}

const ENROLLMENT_COLUMNS = [
	"deviceId",
	"identityId",
	"enabled",
	"keyId",
	"publicKey",
	"keyFingerprint",
	"ownerIdentityId",
	"ownerCoordinatorId",
	"ownerKeyId",
	"ownershipBindingId",
	"keyRefused",
];
const REMOVAL_COLUMNS = [
	"removal_seq",
	"group_id",
	"team_id",
	"identity_id",
	"removed_at",
	"removed_by_device_id",
];
const ROSTER_COLUMNS = [
	["revision", "deviceMode", "adoptedByDeviceId", "adoptedAt"],
	["identity_id"],
	["deviceId", "ownershipBindingId", "keyFingerprint", "decision"],
];

/**
 * Measures the devices and memberships before they are read, because D1 can't return more than
 * 2 MB as one value. `bytes` is the size of the larger of the two.
 */
export function audienceSizeRead(target: { groupId: string; scopeId: string }): AuthRead {
	const enrollments = select(ENROLLMENT_COLUMNS, ENROLLMENTS, target.groupId);
	const members = select(MEMBER_FIELDS, MEMBERS, target.scopeId);
	const sized = (read: AuthRead) =>
		`(SELECT count(*) AS total, coalesce(sum(length(CAST(row AS BLOB)) + 1), 0) AS bytes
		 FROM (${read.sql}))`;
	return {
		sql: `SELECT json_object('devices', d.total, 'bytes', max(d.bytes, m.bytes)) AS row FROM ${sized(enrollments)} d, ${sized(members)} m`,
		values: [...enrollments.values, ...members.values],
	};
}

function rows<T>(result: unknown): T[] {
	const output = (result as { results?: unknown } | null | undefined)?.results;
	if (!Array.isArray(output)) throw new Error("audience_read_incomplete");
	return output as T[];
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

function deviceIds(result: unknown): string[] {
	const ids = rows<{ deviceId: unknown }>(result).map(({ deviceId }) => deviceId);
	if (!ids.every(isAudienceId)) throw new Error("audience_read_incomplete");
	return ids;
}

const STATEMENTS_PER_TEAM = 5;

function readTeam(
	results: readonly unknown[],
	groupId: string,
	teamId: string,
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
		removedIdentityIds: removalIdentities(results[3], groupId, teamId),
		deniedDeviceIds: deviceIds(results[4]),
	};
}

/**
 * Run these reads in one SQLite transaction or D1 batch. They leave out denials for a single
 * Space, which the caller adds to `refusedDeviceIds`.
 */
export function planAudienceEvidence(target: BoundaryTarget): AudienceEvidencePlan {
	const { scopeId, groupId, coordinatorId } = target;
	const teamIds = [...new Set(target.teamIds)];
	if (![scopeId, groupId, coordinatorId, ...teamIds].every(isAudienceId))
		throw new Error("audience_boundary_invalid");
	const boundary = { scopeId, groupId, coordinatorId };
	const reads = [
		select(SCOPE_FIELDS, SPACE, scopeId, groupId, coordinatorId),
		select(ENROLLMENT_COLUMNS, ENROLLMENTS, groupId),
		select(["identityId"], IDENTITIES, coordinatorId),
		select(["deviceId"], REFUSED, groupId),
		select(MEMBER_FIELDS, MEMBERS, scopeId),
		...(teamIds.length > 0 ? TEAM_STORAGE.map((sql) => select(["present"], sql)) : []),
		...teamIds.flatMap((teamId) => [
			...teamRosterReadStatements({ groupId, teamId }).map(({ sql }, index) =>
				select(ROSTER_COLUMNS[index] ?? [], sql, teamId, groupId),
			),
			select(REMOVAL_COLUMNS, REMOVALS, groupId, teamId),
			select(["deviceId"], DENIALS, groupId, teamId),
		]),
	];
	return {
		reads,
		decode(rowsOfReads): AudienceSnapshot | null {
			const results = rowsOfReads.map((read) => ({ results: read }));
			try {
				// The shared roster decoder does not check for a missing result, so check them all here.
				for (const result of results) rows(result);
				return decodeEvidence(results, boundary, teamIds);
			} catch {
				return null;
			}
		},
	};
}

function decodeMembers(scope: CoordinatorScope, result: unknown): AudienceMember[] {
	return rows<Parameters<typeof isCurrentScopeMember>[1]>(result).map((member) => {
		requireScopeAuthorizationRecord(member, MEMBER_FIELDS);
		const { device_id: deviceId, status } = member;
		if (status !== "active" && status !== "revoked") throw new Error("audience_read_incomplete");
		return { deviceId, status, current: isCurrentScopeMember(scope, member) };
	});
}

function decodeEvidence(
	results: readonly unknown[],
	boundary: AudienceBoundary,
	teamIds: readonly string[],
): AudienceSnapshot | null {
	const [space, enrollments, identities, refused, members, ...teams] = results;
	const [scope, extra] = rows<CoordinatorScope>(space);
	if (!scope || extra) return null;
	requireScopeAuthorizationRecord(scope, SCOPE_FIELDS);
	if (
		scope.scope_id !== boundary.scopeId ||
		scope.group_id !== boundary.groupId ||
		scope.coordinator_id !== boundary.coordinatorId
	)
		return null;
	const ledgerIdentityIds = rows<{ identityId: string }>(identities).map((row) => row.identityId);
	if (!ledgerIdentityIds.every(isAudienceId)) return null;
	return {
		...boundary,
		enrollments: rows<AudienceEnrollment>(enrollments),
		ledgerIdentityIds,
		refusedDeviceIds: deviceIds(refused),
		members: decodeMembers(scope, members),
		teams: decodeTeams(teams, boundary.groupId, teamIds),
	};
}

function decodeTeams(
	results: readonly unknown[],
	groupId: string,
	teamIds: readonly string[],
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
		const start = TEAM_STORAGE.length + index * STATEMENTS_PER_TEAM;
		const team = readTeam(results.slice(start, start + STATEMENTS_PER_TEAM), groupId, teamId);
		return team ? [team] : [];
	});
}
