import type { AuthLinkStatement } from "./coordinator-auth-link.js";
import type { AdoptionPlan } from "./coordinator-group-adoption-plan.js";
import type { AdoptionPreview } from "./coordinator-group-adoption-read.js";
import { usableDeviceIdSql } from "./coordinator-scope-authorization.js";
import {
	type ReceiptRange,
	revocationStatements,
	revocationsAppliedSql,
} from "./coordinator-space-membership-write.js";

/** The actor type of a membership that an adoption ended. */
export const ADOPTION_ACTOR_TYPE = "group_adoption";

/** The revision of a Space's first audience, and of a Team's first roster. */
const FIRST_REVISION = 1;
const MAX_EPOCH = Number.MAX_SAFE_INTEGER;

/** A plan that nothing stops. */
export type AdoptablePlan = AdoptionPlan & { readonly coordinatorId: string };

export interface AdoptionWrite {
	readonly plan: AdoptablePlan;
	readonly groupState: AdoptionPreview["groupState"];
	readonly commitId: string;
	readonly signedBy: string;
	readonly now: string;
}

/** The rows of the plan as JSON arrays, one list for each table. */
function rowsOf({ spaces, teams }: AdoptablePlan) {
	const rosters = teams.flatMap(({ teamId, contents }) => (contents ? [{ teamId, contents }] : []));
	return {
		spaces: spaces.map(({ scopeId }) => [scopeId]),
		entries: spaces.flatMap(({ scopeId, entries }) =>
			entries.map((entry) => [
				scopeId,
				entry.deviceId,
				entry.keyFingerprint,
				entry.ownershipBindingId,
			]),
		),
		endings: spaces.flatMap(({ scopeId, endings }) =>
			endings.map(({ deviceId, reason, teamIds }) => [scopeId, deviceId, reason, teamIds]),
		),
		spaceDenials: spaces.flatMap(({ scopeId, deniedForGood }) =>
			deniedForGood.map((deviceId) => [scopeId, deviceId]),
		),
		rosters: rosters.map(({ teamId, contents }) => [teamId, contents.deviceMode]),
		people: rosters.flatMap(({ teamId, contents }) =>
			contents.memberIdentityIds.map((identityId) => [teamId, identityId]),
		),
		choices: rosters.flatMap(({ teamId, contents }) =>
			contents.deviceChoices.map((choice) => [
				teamId,
				choice.deviceId,
				choice.ownershipBindingId,
				choice.keyFingerprint,
				choice.decision,
			]),
		),
		teamDenials: teams.flatMap(({ teamId, deniedForGood }) =>
			deniedForGood.map(({ deviceId, keyFingerprint }) => [teamId, deviceId, keyFingerprint]),
		),
	};
}

type Lists = Record<keyof ReturnType<typeof rowsOf>, string>;

const listsOf = (plan: AdoptablePlan) =>
	Object.fromEntries(
		Object.entries(rowsOf(plan)).map(([name, rows]) => [name, JSON.stringify(rows)]),
	) as Lists;

const column = (index: number) => `json_extract(value, '$[${index}]')`;
const columns = (count: number) => Array.from({ length: count }, (_, index) => column(index));

/** A group that isn't frozen yet is frozen first, because the table takes it no other way. */
function groupStatements(write: AdoptionWrite): AuthLinkStatement[] {
	const { plan, groupState, commitId, signedBy, now } = write;
	const { groupId, coordinatorId, digest } = plan;
	const freeze = {
		sql: `INSERT INTO main.coordinator_group_access
		 (group_id, state, coordinator_id, frozen_by_device_id, frozen_at)
		 VALUES (?, 'frozen', ?, ?, ?)`,
		values: [groupId, coordinatorId, signedBy, now],
	};
	return [
		...(groupState === "open" ? [freeze] : []),
		{
			sql: `UPDATE main.coordinator_group_access SET state = 'adopted', adopted_by_device_id = ?,
			 adopted_at = ?, plan_digest = ? WHERE group_id = ?`,
			values: [signedBy, now, digest, groupId],
		},
		{
			sql: `INSERT INTO main.coordinator_access_commits
			 (commit_id, group_id, kind, subject_id, plan_digest, signed_by_device_id, created_at)
			 VALUES (?, ?, 'adoption', ?, ?, ?, ?)`,
			values: [commitId, groupId, groupId, digest, signedBy, now],
		},
	];
}

function spaceStatements(write: AdoptionWrite, lists: Lists): AuthLinkStatement[] {
	const { groupId, coordinatorId } = write.plan;
	return [
		{
			sql: `INSERT INTO main.coordinator_managed_scopes (scope_id, coordinator_id, group_id, revision)
			 SELECT ${column(0)}, ?, ?, ${FIRST_REVISION} FROM json_each(?)`,
			values: [coordinatorId, groupId, lists.spaces],
		},
		{
			sql: `INSERT INTO main.coordinator_space_audience_entries
			 (scope_id, kind, subject_id, key_fingerprint, ownership_binding_id)
			 SELECT ${column(0)}, 'device', ${column(1)}, ${column(2)}, ${column(3)} FROM json_each(?)`,
			values: [lists.entries],
		},
		{
			sql: `INSERT INTO main.coordinator_space_device_denials
			 (scope_id, device_id, source, recorded_by_device_id, recorded_at)
			 SELECT ${columns(2).join(", ")}, 'adoption', ?, ? FROM json_each(?)`,
			values: [write.signedBy, write.now, lists.spaceDenials],
		},
	];
}

function teamStatements(write: AdoptionWrite, lists: Lists): AuthLinkStatement[] {
	const { plan, signedBy, now } = write;
	return [
		{
			sql: `INSERT INTO main.coordinator_teams
			 (team_id, revision, device_mode, adopted_by_device_id, adopted_at)
			 SELECT ${column(0)}, ${FIRST_REVISION}, ${column(1)}, ?, ? FROM json_each(?)`,
			values: [signedBy, now, lists.rosters],
		},
		{
			sql: `INSERT INTO main.coordinator_team_members (team_id, identity_id)
			 SELECT ${columns(2).join(", ")} FROM json_each(?)`,
			values: [lists.people],
		},
		{
			sql: `INSERT INTO main.coordinator_team_device_choices
			 (team_id, device_id, ownership_binding_id, key_fingerprint, decision)
			 SELECT ${columns(5).join(", ")} FROM json_each(?)`,
			values: [lists.choices],
		},
		{
			sql: `INSERT INTO main.coordinator_team_recovery_denials
			 (coordinator_id, group_id, team_id, device_id, evidence_digest, original_key_fingerprint)
			 SELECT ?, ?, ${column(0)}, ${column(1)}, ?, ${column(2)} FROM json_each(?)`,
			values: [plan.coordinatorId, plan.groupId, plan.digest, lists.teamDenials],
		},
	];
}

const effectPrefix = (commitId: string) => `adoption:${commitId}:`;
/** `;` follows `:`, so this holds every effect ID of the commit and no other. */
const ownReceipts = (commitId: string): ReceiptRange => ({
	sql: "r.effect_id >= ? AND r.effect_id < ?",
	values: [effectPrefix(commitId), `adoption:${commitId};`],
});

/**
 * The stored request of an ending, for item `c`. Bind the commit ID. It has no `reasons`, which
 * an edit's record has, so nothing takes it for an ending that an admin can undo.
 */
const ENDING_REQUEST = `json_object('commitId', ?, 'adoptionReason', json_extract(c.value, '$[2]'),
 'teamIds', json(json_extract(c.value, '$[3]')))`;

/** Ends memberships only. Nothing here can add one or make one active. */
function endingStatements(write: AdoptionWrite, lists: Lists): AuthLinkStatement[] {
	const { commitId, signedBy, now } = write;
	return [
		{
			sql: `INSERT INTO main.coordinator_scope_membership_effect_receipts(
			 effect_id, action, request_json, outcome_applied, scope_id, device_id, role, status,
			 membership_epoch, coordinator_id, group_id, manifest_issuer_device_id, manifest_hash,
			 signed_manifest_json, updated_at, created_at)
			 SELECT ? || c.key, 'revoke', ${ENDING_REQUEST}, 1, m.scope_id, m.device_id, m.role, 'revoked',
			  min(m.membership_epoch + 1, ${MAX_EPOCH}), m.coordinator_id, m.group_id,
			  m.manifest_issuer_device_id, m.manifest_hash, m.signed_manifest_json, ?, ?
			 FROM json_each(?) c JOIN main.coordinator_scope_memberships m
			  ON m.scope_id = json_extract(c.value, '$[0]') AND m.device_id = json_extract(c.value, '$[1]')`,
			values: [effectPrefix(commitId), commitId, now, now, lists.endings],
		},
		...revocationStatements(ownReceipts(commitId), { type: ADOPTION_ACTOR_TYPE, id: signedBy }),
	];
}

/** True when the table has exactly the planned rows. */
function stored(list: string, count: number, sql: string, ...values: string[]): AuthLinkStatement {
	return {
		sql: `(SELECT count(*) FROM (${sql})) = json_array_length(?)
		 AND NOT EXISTS (SELECT ${columns(count).join(", ")} FROM json_each(?) EXCEPT ${sql})`,
		values: [...values, list, list, ...values],
	};
}

const IN_GROUP = `scope_id IN (SELECT scope_id FROM main.coordinator_managed_scopes
 WHERE group_id = ?)`;

function storedSpaces({ plan }: AdoptionWrite, lists: Lists): AuthLinkStatement[] {
	const { groupId, coordinatorId } = plan;
	return [
		stored(
			lists.spaces,
			1,
			`SELECT scope_id FROM main.coordinator_managed_scopes
			 WHERE group_id = ? AND coordinator_id = ? AND revision = ${FIRST_REVISION}`,
			groupId,
			coordinatorId,
		),
		stored(
			lists.entries,
			4,
			`SELECT scope_id, subject_id, key_fingerprint, ownership_binding_id
			 FROM main.coordinator_space_audience_entries WHERE kind = 'device' AND ${IN_GROUP}`,
			groupId,
		),
		{
			sql: `NOT EXISTS (SELECT ${columns(2).join(", ")} FROM json_each(?)
			 EXCEPT SELECT scope_id, device_id FROM main.coordinator_space_device_denials)`,
			values: [lists.spaceDenials],
		},
	];
}

/** Exactly the devices with an entry keep an active membership, and every ending is on record. */
function storedMemberships({ plan, commitId }: AdoptionWrite, lists: Lists): AuthLinkStatement[] {
	const active = `SELECT scope_id, device_id FROM main.coordinator_scope_memberships
	 WHERE status = 'active' AND ${usableDeviceIdSql("device_id")} AND ${IN_GROUP}`;
	return [
		{
			sql: `(SELECT count(*) FROM (${active})) = json_array_length(?) AND NOT EXISTS (
			  SELECT ${columns(2).join(", ")} FROM json_each(?) EXCEPT ${active})`,
			values: [plan.groupId, lists.entries, lists.entries, plan.groupId],
		},
		{
			sql: `(SELECT count(*) FROM json_each(?) c
			 JOIN main.coordinator_scope_membership_effect_receipts r ON r.effect_id = ? || c.key
			  AND r.scope_id = json_extract(c.value, '$[0]')
			  AND r.device_id = json_extract(c.value, '$[1]')
			  AND r.action = 'revoke' AND r.status = 'revoked' AND r.request_json = ${ENDING_REQUEST}
			 WHERE ${revocationsAppliedSql}) = json_array_length(?)`,
			values: [lists.endings, effectPrefix(commitId), commitId, lists.endings],
		},
	];
}

function storedTeams({ plan, signedBy }: AdoptionWrite, lists: Lists): AuthLinkStatement[] {
	const planned = `team_id IN (SELECT ${column(0)} FROM json_each(?))`;
	return [
		stored(
			lists.rosters,
			2,
			`SELECT team_id, device_mode FROM main.coordinator_teams
			 WHERE revision = ${FIRST_REVISION} AND adopted_by_device_id = ? AND ${planned}`,
			signedBy,
			lists.rosters,
		),
		stored(
			lists.people,
			2,
			`SELECT team_id, identity_id FROM main.coordinator_team_members WHERE ${planned}`,
			lists.rosters,
		),
		stored(
			lists.choices,
			5,
			`SELECT team_id, device_id, ownership_binding_id, key_fingerprint, decision
			 FROM main.coordinator_team_device_choices WHERE ${planned}`,
			lists.rosters,
		),
		stored(
			lists.teamDenials,
			3,
			`SELECT team_id, device_id, original_key_fingerprint
			 FROM main.coordinator_team_recovery_denials
			 WHERE coordinator_id = ? AND group_id = ? AND evidence_digest = ?`,
			plan.coordinatorId,
			plan.groupId,
			plan.digest,
		),
	];
}

/**
 * Compares what is stored with the plan. It raises when a row was left out or holds other values,
 * for example because a trigger skipped or changed it without an error. The whole adoption then
 * rolls back.
 */
function completeStatement(write: AdoptionWrite, lists: Lists): AuthLinkStatement {
	const { groupId, coordinatorId, digest } = write.plan;
	const adopted = {
		sql: `EXISTS (SELECT 1 FROM main.coordinator_group_access WHERE group_id = ?
		  AND state = 'adopted' AND coordinator_id = ? AND plan_digest = ?)`,
		values: [groupId, coordinatorId, digest],
	};
	const conditions = [
		adopted,
		...storedSpaces(write, lists),
		...storedMemberships(write, lists),
		...storedTeams(write, lists),
	];
	return {
		sql: `SELECT CASE WHEN ${conditions.map(({ sql }) => `(${sql})`).join("\n AND ")}
		 THEN 1 ELSE json_extract('{}', 'group_adoption_incomplete') END AS complete`,
		values: conditions.flatMap(({ values }) => values),
	};
}

/** Everything that an adoption stores. Put it behind the guards of the reading. */
export function adoptionStatements(write: AdoptionWrite): AuthLinkStatement[] {
	const lists = listsOf(write.plan);
	return [
		...groupStatements(write),
		...spaceStatements(write, lists),
		...teamStatements(write, lists),
		...endingStatements(write, lists),
		completeStatement(write, lists),
	];
}
