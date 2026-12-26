/** Whether the key of enrollment `e` is blocked, or belongs to a device removed from its group. */
export const KEY_REFUSED_SQL = `(EXISTS (SELECT 1 FROM main.coordinator_device_revocations
   WHERE subject_kind = 'ed25519_key' AND subject_value = e.key_id)
  OR EXISTS (SELECT 1 FROM main.coordinator_device_removals r
   WHERE r.group_id = e.group_id AND r.lifted_at IS NULL
    AND ((r.key_id <> '' AND r.key_id = e.key_id) OR r.public_key = e.public_key)))`;
