/**
 * Whether a stored audience entry names a device, for the statements that end access when an
 * event happens. They share these aliases: `q` has the group's ID, `m` is the membership, `x` the
 * entry, and `NAMING_JOINS` adds the enrollment `e`, the ownership record `b` and the Team `t`.
 */

/** Either record can name the person, so that a disagreement is noticed. */
export const PERSON = "(e.identity_id, b.identity_id)";

export const NAMING_JOINS = `LEFT JOIN main.enrolled_devices e
  ON e.group_id = q.group_id AND e.device_id = m.device_id
 LEFT JOIN main.coordinator_device_ownership_bindings b ON b.device_id = m.device_id
 LEFT JOIN main.coordinator_teams t ON x.kind = 'team' AND t.team_id = x.subject_id AND t.revision > 0
  AND EXISTS (SELECT 1 FROM main.coordinator_team_group_bindings o
   WHERE o.team_id = t.team_id AND o.group_id = q.group_id)`;

/** Whether Team member `p` is recorded as removed from the entry's Team. */
export const REMOVAL_RECORDED = `EXISTS (SELECT 1 FROM main.coordinator_team_member_removals r
   WHERE r.group_id = q.group_id AND r.team_id = x.subject_id AND r.identity_id = p.identity_id)`;

/** Whether the entry names the device or its person. `removed` says it for Team member `p`. */
export const namesDevice = (removed: string) => `CASE x.kind
  WHEN 'device' THEN x.subject_id = m.device_id
  WHEN 'identity' THEN x.subject_id IN ${PERSON}
  ELSE t.team_id IS NOT NULL AND EXISTS (SELECT 1 FROM main.coordinator_team_members p
   WHERE p.team_id = t.team_id AND p.identity_id IN ${PERSON}
    AND NOT ${removed}) END`;
