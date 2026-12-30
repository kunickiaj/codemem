/**
 * What a reader may trust the Team membership history for, and how it asks.
 *
 * The removals of migration 0052 stay authoritative for every denial. Anything that depends on the
 * history first needs both migrations' exact definitions, nothing else on the removals table, and
 * each removal to have one exact copy with nothing else beside it. Put `teamMembershipHistoryTrusted` in the statement that acts, so
 * that it sees the same rows.
 *
 * Migration 0070 is a second condition for readmission only. Reading the history, and everything
 * that depends on it now, works with either delete guard.
 *
 * Nothing may readmit anyone yet. A readmission, or a removal after one, has no removal to be the
 * copy of, so it makes the history untrusted. The change that adds readmission has to allow those
 * events here.
 */
import {
	TEAM_MEMBER_REMOVAL_OBJECTS,
	TEAM_MEMBER_REMOVAL_STORAGE_PRESENT_SQL,
	TEAM_READMISSION_GUARD_PRESENT_SQL,
} from "./coordinator-team-member-removals.js";
import {
	TEAM_MEMBERSHIP_HISTORY_ON_REMOVALS,
	TEAM_MEMBERSHIP_HISTORY_PRESENT_SQL,
} from "./coordinator-team-membership-history-schema.js";

const EVENTS = "main.coordinator_team_membership_events";
const REMOVALS = "main.coordinator_team_member_removals";

const NO_TEMP_TRIGGER = `NOT EXISTS (SELECT 1 FROM temp.sqlite_schema WHERE type = 'trigger'
 AND lower(tbl_name) IN ('coordinator_team_member_removals', 'coordinator_team_membership_events'))`;

// Every object of 0052 is on the removals table. A trigger of someone else's there could change
// what a removal does, and the checks of each migration's own objects don't see it.
const ONLY_SHIPPED_ON_REMOVALS = `(SELECT count(*) FROM main.sqlite_schema
 WHERE lower(tbl_name) = 'coordinator_team_member_removals' AND sql IS NOT NULL
 ) = ${TEAM_MEMBER_REMOVAL_OBJECTS.length + TEAM_MEMBERSHIP_HISTORY_ON_REMOVALS}`;

/**
 * 1 when both migrations are installed exactly. It names neither table, so it can run before them.
 * D1 has no temporary schema, so only SQLite sets `checkTemp`.
 */
export const teamMembershipHistoryInstalled = (checkTemp: boolean) =>
	`(${TEAM_MEMBER_REMOVAL_STORAGE_PRESENT_SQL})
 AND (${TEAM_MEMBERSHIP_HISTORY_PRESENT_SQL})
 AND ${ONLY_SHIPPED_ON_REMOVALS}${checkTemp ? `\n AND ${NO_TEMP_TRIGGER}` : ""}`;

// The same number alone isn't enough. A missing value only matches a missing value.
const COPY = `e.removal_seq = r.removal_seq AND e.seq >= r.removal_seq AND e.kind = 'removed'
 AND e.group_id IS r.group_id AND e.team_id IS r.team_id AND e.identity_id IS r.identity_id
 AND e.actor_device_id IS r.removed_by_device_id AND e.occurred_at IS r.removed_at`;

/**
 * `removal_seq` is unique in the history, so a removal can't have two copies. The filters choose
 * which removals need a copy, and which events need a removal.
 */
const copiesMatch = (removals = "", events = "") => `NOT EXISTS (SELECT 1 FROM ${REMOVALS} r
  WHERE ${removals}NOT EXISTS (SELECT 1 FROM ${EVENTS} e WHERE ${COPY}))
 AND NOT EXISTS (SELECT 1 FROM ${EVENTS} e
  WHERE ${events}NOT EXISTS (SELECT 1 FROM ${REMOVALS} r WHERE ${COPY}))`;

/** A condition. Preparing it fails without the tables, so check that it is installed first. */
export const teamMembershipHistoryTrusted = (checkTemp: boolean) =>
	`(${teamMembershipHistoryInstalled(checkTemp)})\n AND ${copiesMatch()}`;

/**
 * The same for one group, whose ID it binds twice. The definitions are still the whole database's,
 * but another group's rows don't count.
 */
export const teamMembershipGroupHistoryTrusted = (checkTemp: boolean) =>
	`(${teamMembershipHistoryInstalled(checkTemp)})
 AND ${copiesMatch("r.group_id = ? AND ", "e.group_id = ? AND ")}`;

/**
 * What a readmission has to satisfy in the statement or batch that writes it: the history is
 * trusted and no coordinator from before 0070 can use the removals. Nothing readmits yet.
 */
export const teamReadmissionGateOpen = (checkTemp: boolean) =>
	`${teamMembershipHistoryTrusted(checkTemp)}\n AND (${TEAM_READMISSION_GUARD_PRESENT_SQL}) = 1`;

/** The number an invitation is issued after: the newest event of any group and kind. */
export const TEAM_MEMBERSHIP_HISTORY_HEAD = `(SELECT COALESCE(max(seq), 0) FROM ${EVENTS})`;

/*
 * The three questions for readmission. Nothing asks them yet, and their answers grant nothing.
 * An invitation's number is only comparable when it was issued from the head above. An older one
 * held the highest removal number, and a reader must refuse it unless it can prove which it has.
 */

/** A group's freshness number. Unlike its highest removal number, a readmission moves it. */
export const TEAM_MEMBERSHIP_GROUP_HEAD_SQL = `SELECT COALESCE(max(seq), 0) AS head
 FROM ${EVENTS} WHERE group_id = ?`;

const OF_MEMBER = "group_id = ? AND team_id = ? AND identity_id = ?";

/** The member's latest event: removed when its kind says so. No row means no removal. */
export const TEAM_MEMBERSHIP_LATEST_EVENT_SQL = `SELECT kind, seq FROM ${EVENTS}
 WHERE ${OF_MEMBER} ORDER BY seq DESC LIMIT 1`;

/** A row when the member was removed after this number, whatever happened since. */
export const TEAM_MEMBERSHIP_REMOVED_AFTER_SQL = `SELECT 1 AS removed FROM ${EVENTS}
 WHERE ${OF_MEMBER} AND kind = 'removed' AND seq > ? LIMIT 1`;
