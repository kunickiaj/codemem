import {
	ACTIVE_COORDINATOR_SCOPE_MEMBERS_FROM_SQL,
	TEAM_REMOVAL_SEQ_SQL,
} from "./coordinator-project-move-commit.js";
import { RELAY_ADMISSION_CLOCK_SQL } from "./relay-admission-clock.js";

export const SOURCE_ATTACHMENT_FEATURE = "project_source_attachment_v2";
export const ATTACHMENT_CLOCK_SQL = RELAY_ADMISSION_CLOCK_SQL;
export const ATTEMPTS = "coordinator_source_attachment_attempts";
export const ASSIGNMENTS = "coordinator_source_attachment_assignments";
export const ACKS = "coordinator_source_attachment_acks";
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

const missingAudience = "source_epoch IS NULL OR initiator IS NULL";
const incomplete = `${missingAudience}
	OR NOT EXISTS (SELECT 1 FROM live_members WHERE source)
	OR EXISTS (SELECT 1 FROM live_members WHERE COALESCE(length(key_id), 0) <> 64)`;

const members = (source: 0 | 1) =>
	`(SELECT json_group_array(json(binding)) FROM
		(SELECT binding FROM live_members WHERE source = ${source} ORDER BY device_id))`;

const currentSourceGeneration = `(SELECT COALESCE(max(source_generation), 0) FROM ${ATTEMPTS}
	WHERE source_scope_id = (SELECT source_scope_id FROM request)) AS source_generation`;

export const READ_ATTACHMENT_AUDIENCE_SQL = `WITH ${ATTACHMENT_REQUEST_SQL}, ${LIVE_SQL}
	SELECT json_object('initiator', json(initiator), 'teamRemovalSeq', team_removal_seq,
		'source', json_object('scopeEpoch', source_epoch, 'members', json(${members(1)})),
		'destination', json_object('scopeEpoch', destination_epoch, 'members', json(${members(0)}))) AS audience,
		${currentSourceGeneration}
	FROM live WHERE NOT (${incomplete}) AND destination_epoch IS NOT NULL`;

export const READ_ABSENT_ATTACHMENT_AUDIENCE_SQL = `WITH ${ATTACHMENT_REQUEST_SQL}, ${LIVE_SQL}
	SELECT json_object('initiator', json(initiator), 'teamRemovalSeq', team_removal_seq,
		'source', json_object('scopeEpoch', source_epoch, 'members', json(${members(1)})),
		'destination', 'absent') AS audience, ${currentSourceGeneration}
	FROM live WHERE NOT (${incomplete}) AND NOT destination_used`;

const CAPABLE_SQL = `capable AS (
	SELECT m.device_id FROM live_members m JOIN request q
	JOIN presence_records p ON p.group_id = q.group_id AND p.device_id = m.device_id
	WHERE m.source AND p.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')
		AND EXISTS (SELECT 1 FROM json_each(
			CASE WHEN json_valid(p.capabilities_json) THEN p.capabilities_json ELSE '{}' END,
			'$.sync_features') WHERE value = '${SOURCE_ATTACHMENT_FEATURE}')
)`;

const EXPECTED_SQL = `expected(source, binding) AS MATERIALIZED (
	SELECT 1, json(value) FROM attempt, json_each(approval_json, '$.source.members')
	UNION ALL
	SELECT 0, json(value) FROM attempt, json_each(approval_json, '$.destination.members')
)`;

// D1 counts the expanded tables each time a CTE is referenced. Compare both
// rosters in one pass, keeping the total count as well as membership in both sets.
const rosterChanged = `EXISTS (
	SELECT count(*) FROM (
		SELECT source, binding,
			count(*) FILTER (WHERE actual) AS live_count,
			count(*) FILTER (WHERE NOT actual) AS expected_count,
			max(invalid_key) AS invalid_key
		FROM (
			SELECT source, binding, 1 AS actual, COALESCE(length(key_id), 0) <> 64 AS invalid_key
			FROM live_members
			UNION ALL
			SELECT source, binding, 0, 0 FROM expected
		)
		GROUP BY source, binding
	)
	HAVING sum(live_count) <> sum(expected_count)
		OR min(live_count) = 0 OR min(expected_count) = 0
		OR count(*) FILTER (WHERE source AND live_count > 0) = 0
		OR max(invalid_key) = 1
)`;

const stale = `${missingAudience}
	OR source_epoch IS NOT json_extract(approval_json, '$.source.scopeEpoch')
	OR CASE WHEN json_extract(approval_json, '$.destination') = 'absent'
		THEN destination_used
		ELSE destination_epoch IS NULL OR destination_epoch IS NOT json_extract(approval_json, '$.destination.scopeEpoch') END
	OR initiator IS NOT json_extract(approval_json, '$.initiator')
	OR team_removal_seq IS NOT json_extract(approval_json, '$.teamRemovalSeq')
	OR ${rosterChanged}`;

export const ATTACHMENT_DECISION_SQL = `WITH ${ATTACHMENT_REQUEST_SQL}, ${LIVE_SQL}, ${EXPECTED_SQL}, ${CAPABLE_SQL},
	commit_proof(claimed_generation, claimed_key_id, reviewed_approval_json) AS (VALUES (?, ?, ?))
	SELECT CASE
		WHEN a.attempt_id IS NULL THEN 'attempt_mismatch'
		WHEN a.initiator_device_id <> q.actor_id THEN 'initiator_mismatch'
		WHEN p.claimed_key_id IS NOT NULL AND (
			a.source_generation IS NOT p.claimed_generation OR a.approval_json IS NOT p.reviewed_approval_json
		) THEN 'attempt_mismatch'
		WHEN p.claimed_key_id IS NOT NULL AND (
			initiator IS NULL OR initiator IS NOT json_extract(a.approval_json, '$.initiator')
			OR json_extract(initiator, '$[1]') IS NOT p.claimed_key_id
			OR NOT EXISTS (SELECT 1 FROM groups WHERE group_id = q.group_id AND archived_at IS NULL)
		) THEN 'stale_approval'
		WHEN a.state = 'committed' THEN CASE WHEN EXISTS (
			SELECT 1 FROM ${ATTACHMENTS} t
			WHERE (t.attempt_id, t.assignment_id, t.source_scope_id, t.destination_scope_id) =
				(a.attempt_id, a.assignment_id, a.source_scope_id, a.destination_scope_id)
		) THEN 'already_committed' ELSE 'receipt_missing' END
		WHEN a.state = 'cancelled' THEN 'terminal_conflict'
		WHEN a.expires_at_ms <= ${ATTACHMENT_CLOCK_SQL} THEN 'attempt_expired'
		WHEN ${stale} THEN 'stale_approval'
		WHEN EXISTS (SELECT 1 FROM ${ATTACHMENTS} t
			WHERE t.assignment_id = q.assignment_id
				OR (t.source_scope_id = q.source_scope_id AND t.destination_scope_id = q.destination_scope_id))
			THEN 'source_already_attached'
		WHEN EXISTS (SELECT device_id FROM live_members WHERE source EXCEPT SELECT device_id FROM capable)
			THEN 'unsupported_participants'
		WHEN EXISTS (SELECT device_id, key_id FROM live_members WHERE source EXCEPT
			SELECT device_id, key_id FROM ${ACKS} WHERE attempt_id = a.attempt_id)
			OR EXISTS (SELECT device_id, key_id FROM ${ACKS} WHERE attempt_id = a.attempt_id EXCEPT
				SELECT device_id, key_id FROM live_members WHERE source) THEN 'missing_acknowledgments'
	END AS reason
	FROM request q LEFT JOIN attempt a USING(attempt_id) CROSS JOIN live CROSS JOIN commit_proof p`;

const ACKNOWLEDGE_CTES = `${ATTACHMENT_REQUEST_SQL}, ${LIVE_SQL}, ${EXPECTED_SQL}, ${CAPABLE_SQL}`;
const ACKNOWLEDGE_ELIGIBLE = `SELECT a.attempt_id, q.actor_id AS device_id, m.key_id
	FROM attempt a JOIN request q USING(attempt_id) CROSS JOIN live
	JOIN live_members m ON m.source AND m.device_id = q.actor_id
	JOIN expected e USING(source, binding)
	WHERE a.state = 'prepared' AND a.expires_at_ms > ${ATTACHMENT_CLOCK_SQL}
		AND a.source_generation = COALESCE(?, a.source_generation)
		AND m.key_id = ? AND m.device_id IN (SELECT device_id FROM capable)`;

/** Only the authenticated sender calls this, after persisting its pause and draining sends. */
export const ACKNOWLEDGE_ATTACHMENT_SQL = `WITH ${ACKNOWLEDGE_CTES}
	INSERT INTO ${ACKS}(attempt_id, device_id, key_id)
	${ACKNOWLEDGE_ELIGIBLE} ON CONFLICT DO NOTHING`;

/** A retry must still be eligible even if an old ACK row already exists. */
export const READ_CURRENT_ATTACHMENT_ACK_SQL = `WITH ${ACKNOWLEDGE_CTES},
	eligible AS (${ACKNOWLEDGE_ELIGIBLE})
	SELECT device_id FROM eligible JOIN ${ACKS} USING(attempt_id, device_id, key_id)`;

// Recovery must work after membership churn, but only the original enrolled initiator
// can use it. The approved enrollment tuple remains the provenance for the attempt.
const RECOVERY_CTES = `${ATTACHMENT_REQUEST_SQL}, ${LIVE_SQL},
	recoverable AS (
		SELECT a.*, a.expires_at_ms <= ${ATTACHMENT_CLOCK_SQL} AS expired
		FROM attempt a JOIN request q USING(attempt_id) CROSS JOIN live
		WHERE a.initiator_device_id = q.actor_id AND a.source_generation = ?
			AND initiator IS NOT NULL AND initiator IS json_extract(a.approval_json, '$.initiator')
			AND json_extract(initiator, '$[1]') = ?
			AND EXISTS (SELECT 1 FROM groups WHERE group_id = q.group_id AND archived_at IS NULL)
	)`;

export const READ_ATTACHMENT_RECOVERY_SQL = `WITH ${RECOVERY_CTES}
	SELECT a.state, a.expired FROM recoverable a
	WHERE a.state <> 'committed' OR EXISTS (
		SELECT 1 FROM ${ATTACHMENTS} t WHERE t.attempt_id = a.attempt_id
			AND t.assignment_id = a.assignment_id AND t.source_scope_id = a.source_scope_id
			AND t.destination_scope_id = a.destination_scope_id
	)`;

export const CANCEL_EXPIRED_ATTACHMENT_RECOVERY_SQL = `WITH ${RECOVERY_CTES}
	UPDATE ${ATTEMPTS} SET state = 'cancelled'
	WHERE attempt_id IN (SELECT attempt_id FROM recoverable WHERE state = 'prepared' AND expired = 1)`;
