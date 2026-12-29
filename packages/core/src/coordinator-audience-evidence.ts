import {
	type AudienceBoundary,
	type AudienceEnrollment,
	type AudienceMember,
	type AudienceSnapshot,
	type AudienceTeam,
	isAudienceId,
} from "./coordinator-audience-derivation.js";
import type { AuthLinkStatement } from "./coordinator-auth-link.js";
import type { AuthRead } from "./coordinator-auth-read-set.js";
import { KEY_REFUSED_SQL } from "./coordinator-key-refusal.js";
import { MANAGED_SCOPE_STORAGE_PRESENT_SQL } from "./coordinator-managed-scope-schema.js";
import {
	isCurrentScopeMember,
	requireScopeAuthorizationRecord,
	SCOPE_FIELDS,
} from "./coordinator-scope-authorization.js";
import type { CoordinatorScope } from "./coordinator-store-contract.js";
import { TEAM_GROUP_BINDING_STORAGE_PRESENT_SQL } from "./coordinator-team-group-bindings.js";
import { TEAM_MEMBER_REMOVAL_STORAGE_PRESENT_SQL } from "./coordinator-team-member-removals.js";
import type { TeamRosterHeader } from "./coordinator-team-roster.js";
import { TEAM_ROSTER_STORAGE_PRESENT_SQL } from "./coordinator-team-roster-schema.js";

/** A SELECT that returns one column of IDs. */
export type IdSource = AuthLinkStatement;

export const idList = (ids: readonly string[]): IdSource => ({
	sql: "SELECT value FROM json_each(?)",
	values: [JSON.stringify(ids)],
});

interface EvidenceTarget {
	readonly groupId: string;
	readonly coordinatorId: string;
	readonly spaces: IdSource;
	/** Null reads no Team. */
	readonly teams: IdSource | null;
	/** Set when `ACCOUNT_HISTORY_PRESENT_SQL` holds. Nobody can change their account without it. */
	readonly accountHistory?: boolean;
}

type TeamRefusals = Pick<AudienceTeam, "removedIdentityIds" | "deniedDeviceIds">;

/** A device, and the person who has been linked to more than one account. */
export interface ChangedAccount {
	readonly deviceId: string;
	readonly identityId: string;
}

export interface AudienceEvidence
	extends Pick<
		AudienceSnapshot,
		"enrollments" | "ledgerIdentityIds" | "refusedDeviceIds" | "teams" | "unenrolledOwners"
	> {
	/** Leaves out a Space whose evidence is missing or malformed. */
	readonly spaces: ReadonlyMap<string, AudienceSnapshot>;
	/**
	 * The group's devices whose person has been linked to more than one account. It refuses nobody,
	 * so an ID that is malformed can stay in.
	 */
	readonly changedAccounts: readonly ChangedAccount[];
	/** Who the Team refuses, whether or not it has a roster. Null when that could not be read. */
	refusalsOf(teamId: string): TeamRefusals | null;
}

interface AudienceEvidencePlan {
	/** A write can pin what these returned: see `readSnapshot`. */
	readonly reads: readonly AuthRead[];
	/** Takes the rows of every read, in order. Null when shared evidence is missing or malformed. */
	decode(rowsOfReads: readonly unknown[]): AudienceEvidence | null;
}

/** Every kind of Space, the ones created for a Project included. */
const SPACES = `SELECT s.* FROM main.coordinator_scopes s JOIN main.groups g ON g.group_id = s.group_id
 WHERE s.group_id = ? AND s.coordinator_id = ?
 AND s.status = 'active' AND s.authority_type = 'coordinator' AND g.archived_at IS NULL
 AND s.scope_id`;

const ENROLLMENTS = `SELECT e.device_id AS deviceId, e.identity_id AS identityId,
 e.enabled, e.key_id AS keyId, e.public_key AS publicKey, e.fingerprint AS keyFingerprint,
 b.identity_id AS ownerIdentityId, b.coordinator_id AS ownerCoordinatorId,
 b.key_id AS ownerKeyId, b.binding_id AS ownershipBindingId,
 ${KEY_REFUSED_SQL} AS keyRefused,
 EXISTS (SELECT 1 FROM main.coordinator_device_removals r WHERE r.group_id = e.group_id
  AND (r.device_id = e.device_id OR r.public_key = e.public_key OR r.fingerprint = e.fingerprint
   OR r.key_id = e.key_id)) AS removedBefore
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
 WHERE scope_id`;

// Only says whom a lost membership belonged to. It never admits a device.
const UNENROLLED_OWNERS = `SELECT DISTINCT b.device_id AS deviceId, b.identity_id AS identityId
 FROM main.coordinator_scope_memberships m
 JOIN main.coordinator_device_ownership_bindings b ON b.device_id = m.device_id
 WHERE m.status = 'active' AND NOT EXISTS (SELECT 1 FROM main.enrolled_devices e
  WHERE e.group_id = ? AND e.device_id = m.device_id) AND m.scope_id`;

const IDENTITIES = `SELECT DISTINCT identity_id AS identityId
 FROM main.coordinator_device_ownership_bindings WHERE coordinator_id = ?`;

/** 1 when the coordinator keeps the account links that have ended. */
export const ACCOUNT_HISTORY_PRESENT_SQL = `(SELECT COUNT(*) = 2 FROM main.sqlite_schema
 WHERE type = 'table' AND name IN ('coordinator_auth_account_links',
  'coordinator_auth_account_connection_history'))`;

// UNION drops duplicates, so linking the same account again doesn't count. An enrollment names a
// person of the group's coordinator. An ownership record names its own.
const CHANGED_ACCOUNTS = `SELECT p.device_id AS deviceId, p.identity_id AS identityId
 FROM (SELECT device_id, ? AS coordinator_id, identity_id FROM main.enrolled_devices WHERE group_id = ?
  UNION SELECT e.device_id, b.coordinator_id, b.identity_id FROM main.enrolled_devices e
   JOIN main.coordinator_device_ownership_bindings b ON b.device_id = e.device_id
   WHERE e.group_id = ?) p
 JOIN (SELECT coordinator_id, identity_id FROM (
   SELECT coordinator_id, identity_id, issuer, subject FROM main.coordinator_auth_account_links
   UNION SELECT coordinator_id, identity_id, issuer, subject
    FROM main.coordinator_auth_account_connection_history)
  GROUP BY coordinator_id, identity_id HAVING COUNT(*) > 1) c
  ON c.coordinator_id = p.coordinator_id AND c.identity_id = p.identity_id`;
const NO_DEVICES = "SELECT NULL AS deviceId, NULL AS identityId WHERE 0";

const ROSTER_SOURCE = `FROM main.coordinator_teams t
 JOIN main.coordinator_team_group_bindings b ON b.team_id = t.team_id AND b.group_id = ?`;
const ROSTERS = `SELECT t.team_id AS teamId, t.revision, t.device_mode AS deviceMode,
 t.adopted_by_device_id AS adoptedByDeviceId, t.adopted_at AS adoptedAt
 ${ROSTER_SOURCE} WHERE t.revision > 0 AND t.team_id`;
const TEAM_MEMBERS = `SELECT m.team_id AS teamId, m.identity_id AS identityId ${ROSTER_SOURCE}
 JOIN main.coordinator_team_members m ON m.team_id = t.team_id
 WHERE t.revision > 0 AND t.team_id`;
const TEAM_CHOICES = `SELECT c.team_id AS teamId, c.device_id AS deviceId,
 c.ownership_binding_id AS ownershipBindingId, c.key_fingerprint AS keyFingerprint, c.decision
 ${ROSTER_SOURCE} JOIN main.coordinator_team_device_choices c ON c.team_id = t.team_id
 WHERE t.revision > 0 AND t.team_id`;

const REMOVALS = `SELECT removal_seq, group_id, team_id, identity_id, removed_at, removed_by_device_id
 FROM main.coordinator_team_member_removals WHERE group_id = ? AND team_id`;

// A denial outlives a new key or a new coordinator ID, so neither narrows this read.
const DENIALS = `SELECT DISTINCT team_id AS teamId, device_id AS deviceId
 FROM main.coordinator_team_recovery_denials WHERE group_id = ? AND team_id`;

const TEAM_STORAGE = [
	TEAM_GROUP_BINDING_STORAGE_PRESENT_SQL,
	TEAM_ROSTER_STORAGE_PRESENT_SQL,
	TEAM_MEMBER_REMOVAL_STORAGE_PRESENT_SQL,
	MANAGED_SCOPE_STORAGE_PRESENT_SQL,
];

/** One JSON object for each row, in a fixed order, so that equal rows always read the same. */
export function select(
	columns: readonly string[],
	sql: string,
	...values: AuthLinkStatement["values"]
): AuthRead {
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
	"removedBefore",
];
const REMOVAL_COLUMNS = [
	"removal_seq",
	"group_id",
	"team_id",
	"identity_id",
	"removed_at",
	"removed_by_device_id",
];
const ROSTER_COLUMNS = ["teamId", "revision", "deviceMode", "adoptedByDeviceId", "adoptedAt"];
const CHOICE_COLUMNS = [
	"teamId",
	"deviceId",
	"ownershipBindingId",
	"keyFingerprint",
	"decision",
] as const;

/** The same, for a query that ends where the list of IDs belongs. */
export const selectIn = (
	columns: readonly string[],
	sql: string,
	{ sql: ids, values: idValues }: IdSource,
	...values: AuthLinkStatement["values"]
) => select(columns, `${sql} IN (${ids})`, ...values, ...idValues);

function rows<T>(result: unknown): T[] {
	if (!Array.isArray(result)) throw new Error("audience_read_incomplete");
	return result as T[];
}

export function groupBy<T>(list: readonly T[], keyOf: (item: T) => string): Map<string, T[]> {
	const groups = new Map<string, T[]>();
	for (const item of list) {
		const group = groups.get(keyOf(item));
		if (group) group.push(item);
		else groups.set(keyOf(item), [item]);
	}
	return groups;
}

interface RemovalRow {
	readonly removal_seq: unknown;
	readonly group_id: unknown;
	readonly team_id: string;
	readonly identity_id: string;
	readonly removed_at: unknown;
	readonly removed_by_device_id: unknown;
}

function requireRemoval(row: RemovalRow, groupId: string): void {
	if (
		row.group_id !== groupId ||
		!isAudienceId(row.identity_id) ||
		typeof row.removal_seq !== "number" ||
		!Number.isSafeInteger(row.removal_seq) ||
		row.removal_seq < 1 ||
		typeof row.removed_at !== "string" ||
		row.removed_at.length === 0 ||
		(row.removed_by_device_id !== null && !isAudienceId(row.removed_by_device_id))
	)
		throw new Error("audience_removal_incomplete");
}

function ids<Column extends string>(list: readonly Record<Column, string>[], column: Column) {
	const found = list.map((row) => row[column]);
	if (!found.every(isAudienceId)) throw new Error("audience_read_incomplete");
	return found;
}

type ChoiceRow = AudienceTeam["deviceChoices"][number] & { readonly teamId: string };

const validHeader = (header: TeamRosterHeader) =>
	isAudienceId(header.adoptedByDeviceId) && Number.isFinite(Date.parse(header.adoptedAt));

function decodeTeams(
	results: readonly unknown[],
	groupId: string,
): Pick<AudienceEvidence, "teams" | "refusalsOf"> {
	const present = results.slice(0, TEAM_STORAGE.length).every((result) => {
		const [marker, extra] = rows<{ present: number }>(result);
		return marker?.present === 1 && extra === undefined;
	});
	if (!present || results.length === 0) return { teams: [], refusalsOf: () => null };
	const [headers, members, choices, removals, denials] = results.slice(TEAM_STORAGE.length);
	const byTeam = <T extends { readonly teamId: string }>(result: unknown) =>
		groupBy(rows<T>(result), ({ teamId }) => teamId);
	const membersOf = byTeam<{ teamId: string; identityId: string }>(members);
	const choicesOf = byTeam<ChoiceRow>(choices);
	const deniedIn = byTeam<{ teamId: string; deviceId: string }>(denials);
	const removedFrom = groupBy(rows<RemovalRow>(removals), (row) => row.team_id);
	const refusalsOf = (teamId: string): TeamRefusals | null => {
		const removed = removedFrom.get(teamId) ?? [];
		try {
			for (const row of removed) requireRemoval(row, groupId);
			return {
				removedIdentityIds: ids(removed, "identity_id"),
				deniedDeviceIds: ids(deniedIn.get(teamId) ?? [], "deviceId"),
			};
		} catch {
			return null;
		}
	};
	const teams = rows<TeamRosterHeader>(headers).flatMap((header): AudienceTeam[] => {
		const refusals = refusalsOf(header.teamId);
		if (!refusals || !validHeader(header)) return [];
		return [
			{
				...refusals,
				teamId: header.teamId,
				revision: header.revision,
				deviceMode: header.deviceMode,
				memberIdentityIds: (membersOf.get(header.teamId) ?? []).map((row) => row.identityId),
				deviceChoices: (choicesOf.get(header.teamId) ?? []).map(
					({ teamId: _team, ...choice }) => choice,
				),
			},
		];
	});
	return { teams, refusalsOf };
}

export type MemberRow = Parameters<typeof isCurrentScopeMember>[1] & {
	readonly scope_id: string;
	readonly device_id: string;
};

/** Every stored membership of the Spaces, the revoked ones included. */
export const memberRead = (spaces: IdSource) => selectIn(MEMBER_FIELDS, MEMBERS, spaces);

const SOURCE = [
	"coordinator_id",
	"group_id",
	"manifest_issuer_device_id",
	"manifest_hash",
] as const;

export function decodeMembers(
	scope: CoordinatorScope,
	members: readonly MemberRow[],
): AudienceMember[] {
	return members.map((member) => {
		requireScopeAuthorizationRecord(member, MEMBER_FIELDS);
		const { device_id: deviceId, status } = member;
		if (status !== "active" && status !== "revoked") throw new Error("audience_read_incomplete");
		const sameSource = SOURCE.every((field) => member[field] === scope[field]);
		return { deviceId, status, current: isCurrentScopeMember(scope, member), sameSource };
	});
}

type Boundary = Omit<AudienceBoundary, "scopeId">;

function decodeSpace(
	scopes: readonly CoordinatorScope[],
	members: readonly MemberRow[],
	{ groupId, coordinatorId }: Boundary,
): (AudienceBoundary & { members: AudienceMember[] }) | null {
	const [scope, extra] = scopes;
	if (!scope || extra) return null;
	try {
		requireScopeAuthorizationRecord(scope, SCOPE_FIELDS);
		if (scope.group_id !== groupId || scope.coordinator_id !== coordinatorId) return null;
		const { scope_id: scopeId } = scope;
		return { scopeId, groupId, coordinatorId, members: decodeMembers(scope, members) };
	} catch {
		return null;
	}
}

function decodeEvidence(results: readonly unknown[], boundary: Boundary): AudienceEvidence {
	const [scopes, enrollments, identities, refused, members, owners, changed, ...teams] = results;
	const { teams: rosters, refusalsOf } = decodeTeams(teams, boundary.groupId);
	const shared = {
		enrollments: rows<AudienceEnrollment>(enrollments),
		ledgerIdentityIds: ids(rows<{ identityId: string }>(identities), "identityId"),
		refusedDeviceIds: ids(rows<{ deviceId: string }>(refused), "deviceId"),
		teams: rosters,
		unenrolledOwners: rows<AudienceSnapshot["unenrolledOwners"][number]>(owners),
	};
	const membersOf = groupBy(rows<MemberRow>(members), (row) => row.scope_id);
	const spaces = new Map<string, AudienceSnapshot>();
	for (const [scopeId, found] of groupBy(rows<CoordinatorScope>(scopes), (row) => row.scope_id)) {
		const space = decodeSpace(found, membersOf.get(scopeId) ?? [], boundary);
		if (space) spaces.set(scopeId, { ...shared, ...space });
	}
	return { ...shared, spaces, refusalsOf, changedAccounts: rows<ChangedAccount>(changed) };
}

/**
 * Run these reads in one SQLite transaction or D1 batch. How many there are doesn't depend on the
 * number of Spaces or Teams. They leave out denials for a single Space, which the caller adds to
 * `refusedDeviceIds`.
 */
export function planAudienceEvidence(target: EvidenceTarget): AudienceEvidencePlan {
	const { groupId, coordinatorId, spaces, teams, accountHistory } = target;
	if (![groupId, coordinatorId].every(isAudienceId)) throw new Error("audience_boundary_invalid");
	const reads = [
		selectIn(SCOPE_FIELDS, SPACES, spaces, groupId, coordinatorId),
		select(ENROLLMENT_COLUMNS, ENROLLMENTS, groupId),
		select(["identityId"], IDENTITIES, coordinatorId),
		select(["deviceId"], REFUSED, groupId),
		memberRead(spaces),
		selectIn(["deviceId", "identityId"], UNENROLLED_OWNERS, spaces, groupId),
		accountHistory
			? select(["deviceId", "identityId"], CHANGED_ACCOUNTS, coordinatorId, groupId, groupId)
			: select(["deviceId", "identityId"], NO_DEVICES),
	];
	if (teams)
		reads.push(
			...TEAM_STORAGE.map((sql) => select(["present"], sql)),
			selectIn(ROSTER_COLUMNS, ROSTERS, teams, groupId),
			selectIn(["teamId", "identityId"], TEAM_MEMBERS, teams, groupId),
			selectIn(CHOICE_COLUMNS, TEAM_CHOICES, teams, groupId),
			selectIn(REMOVAL_COLUMNS, REMOVALS, teams, groupId),
			selectIn(["teamId", "deviceId"], DENIALS, teams, groupId),
		);
	return {
		reads,
		decode(rowsOfReads): AudienceEvidence | null {
			if (rowsOfReads.length !== reads.length) return null;
			try {
				return decodeEvidence(rowsOfReads, { groupId, coordinatorId });
			} catch {
				return null;
			}
		},
	};
}
