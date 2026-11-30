import {
	ACTIVE_COORDINATOR_SCOPE_MEMBERS_FROM_SQL,
	TEAM_REMOVAL_SEQ_SQL,
} from "./coordinator-project-move-commit.js";
import { RELAY_ADMISSION_CLOCK_SQL } from "./relay-admission-clock.js";

export const ATTACHMENT_CLOCK_SQL = RELAY_ADMISSION_CLOCK_SQL;
export const ATTEMPTS = "coordinator_source_attachment_attempts";
export const ASSIGNMENTS = "coordinator_source_attachment_assignments";
export const ATTACHMENTS = "coordinator_source_attachments";

export const ATTACHMENT_REQUEST_SQL = `request(attempt_id, assignment_id, group_id, source_scope_id, destination_scope_id, actor_id)
	AS (VALUES (?, ?, ?, ?, ?, ?)),
	attempt AS (SELECT a.* FROM ${ATTEMPTS} a JOIN request
		USING(attempt_id, assignment_id, group_id, source_scope_id, destination_scope_id)
		JOIN ${ASSIGNMENTS} assignment USING(assignment_id, group_id, source_scope_id, destination_scope_id))`;

const scopeEpoch = (scope: "source" | "destination", kind: "=" | "<>") =>
	`(SELECT s.membership_epoch FROM coordinator_scopes s JOIN groups g USING(group_id)
		JOIN request q ON q.group_id = s.group_id AND q.${scope}_scope_id = s.scope_id
		WHERE s.status = 'active' AND s.authority_type = 'coordinator' AND g.archived_at IS NULL
			AND s.kind ${kind} 'managed_project')`;

const initiator = `SELECT json_array(e.device_id, e.key_id, e.identity_id, e.created_at)
	FROM enrolled_devices e JOIN request q ON q.group_id = e.group_id AND q.actor_id = e.device_id
	WHERE e.enabled = 1 AND length(e.key_id) = 64 AND NOT EXISTS (
		SELECT 1 FROM coordinator_device_revocations r
		WHERE (r.subject_kind = 'device_id' AND r.subject_value = e.device_id)
			OR (r.subject_kind = 'ed25519_key' AND r.subject_value = e.key_id)
	)`;

const LIVE_SQL = `live_members AS MATERIALIZED (
	SELECT m.device_id, e.key_id, m.scope_id = (SELECT source_scope_id FROM request) AS source,
		json_array(m.device_id, e.key_id, e.identity_id, e.created_at, m.role,
			m.membership_epoch, m.updated_at) AS binding
	${ACTIVE_COORDINATOR_SCOPE_MEMBERS_FROM_SQL}
	AND s.group_id = (SELECT group_id FROM request)
	AND m.scope_id IN (SELECT source_scope_id FROM request UNION ALL SELECT destination_scope_id FROM request)
	AND e.key_id IS NOT ''
),
live AS (
		SELECT ${scopeEpoch("source", "<>")} AS source_epoch, ${scopeEpoch("destination", "=")} AS destination_epoch,
			(EXISTS (SELECT 1 FROM coordinator_scopes s JOIN request q ON s.scope_id = q.destination_scope_id)
			 OR EXISTS (SELECT 1 FROM coordinator_scope_memberships m JOIN request q ON m.scope_id = q.destination_scope_id)) AS destination_used,
			(${initiator}) AS initiator, (${TEAM_REMOVAL_SEQ_SQL}) AS team_removal_seq
	)`;

const incomplete = `source_epoch IS NULL OR initiator IS NULL
	OR NOT EXISTS (SELECT 1 FROM live_members WHERE source)
	OR EXISTS (SELECT 1 FROM live_members WHERE COALESCE(length(key_id), 0) <> 64)`;

const members = (source: 0 | 1) =>
	`(SELECT json_group_array(json(binding)) FROM
		(SELECT binding FROM live_members WHERE source = ${source} ORDER BY device_id))`;

export const READ_ATTACHMENT_AUDIENCE_SQL = `WITH ${ATTACHMENT_REQUEST_SQL}, ${LIVE_SQL}
	SELECT json_object('initiator', json(initiator), 'teamRemovalSeq', team_removal_seq,
		'source', json_object('scopeEpoch', source_epoch, 'members', json(${members(1)})),
		'destination', json_object('scopeEpoch', destination_epoch, 'members', json(${members(0)}))) AS audience
	FROM live WHERE NOT (${incomplete}) AND destination_epoch IS NOT NULL`;

export const READ_ABSENT_ATTACHMENT_AUDIENCE_SQL = `WITH ${ATTACHMENT_REQUEST_SQL}, ${LIVE_SQL}
	SELECT json_object('initiator', json(initiator), 'teamRemovalSeq', team_removal_seq,
		'source', json_object('scopeEpoch', source_epoch, 'members', json(${members(1)})),
		'destination', 'absent') AS audience
	FROM live WHERE NOT (${incomplete}) AND NOT destination_used`;
