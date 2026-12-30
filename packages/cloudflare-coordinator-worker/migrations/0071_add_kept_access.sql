CREATE TABLE IF NOT EXISTS coordinator_kept_access (
 scope_id TEXT NOT NULL CHECK (length(trim(scope_id)) > 0 AND length(scope_id) <= 256 AND instr(scope_id, char(0)) = 0),
 device_id TEXT NOT NULL CHECK (length(trim(device_id)) > 0 AND length(device_id) <= 256 AND instr(device_id, char(0)) = 0),
 group_id TEXT NOT NULL CHECK (length(trim(group_id)) > 0 AND length(group_id) <= 256 AND instr(group_id, char(0)) = 0),
 identity_id TEXT NOT NULL CHECK (length(trim(identity_id)) > 0 AND length(identity_id) <= 256 AND instr(identity_id, char(0)) = 0),
 removal_number INTEGER NOT NULL CHECK (removal_number BETWEEN 1 AND 9007199254740991),
 key_fingerprint TEXT NOT NULL CHECK (length(trim(key_fingerprint)) > 0 AND length(key_fingerprint) <= 256 AND instr(key_fingerprint, char(0)) = 0),
 ownership_binding_id TEXT CHECK (length(trim(ownership_binding_id)) > 0 AND length(ownership_binding_id) <= 256 AND instr(ownership_binding_id, char(0)) = 0),
 membership_epoch INTEGER NOT NULL CHECK (membership_epoch BETWEEN 0 AND 9007199254740991),
 audience_revision INTEGER NOT NULL CHECK (audience_revision BETWEEN 0 AND 9007199254740991),
 kept_by_device_id TEXT NOT NULL CHECK (length(trim(kept_by_device_id)) > 0 AND length(kept_by_device_id) <= 256 AND instr(kept_by_device_id, char(0)) = 0),
 kept_at TEXT NOT NULL,
 PRIMARY KEY (scope_id, device_id)
) STRICT;

SELECT CASE WHEN (SELECT (count(*) = 1 AND 1 = (
  SELECT count(*) FROM main.sqlite_schema WHERE lower(tbl_name) = 'coordinator_kept_access' AND sql IS NOT NULL
 )) AS present
 FROM main.sqlite_schema WHERE type = 'table' AND name = 'coordinator_kept_access'
 AND sql = 'CREATE TABLE coordinator_kept_access (
 scope_id TEXT NOT NULL CHECK (length(trim(scope_id)) > 0 AND length(scope_id) <= 256 AND instr(scope_id, char(0)) = 0),
 device_id TEXT NOT NULL CHECK (length(trim(device_id)) > 0 AND length(device_id) <= 256 AND instr(device_id, char(0)) = 0),
 group_id TEXT NOT NULL CHECK (length(trim(group_id)) > 0 AND length(group_id) <= 256 AND instr(group_id, char(0)) = 0),
 identity_id TEXT NOT NULL CHECK (length(trim(identity_id)) > 0 AND length(identity_id) <= 256 AND instr(identity_id, char(0)) = 0),
 removal_number INTEGER NOT NULL CHECK (removal_number BETWEEN 1 AND 9007199254740991),
 key_fingerprint TEXT NOT NULL CHECK (length(trim(key_fingerprint)) > 0 AND length(key_fingerprint) <= 256 AND instr(key_fingerprint, char(0)) = 0),
 ownership_binding_id TEXT CHECK (length(trim(ownership_binding_id)) > 0 AND length(ownership_binding_id) <= 256 AND instr(ownership_binding_id, char(0)) = 0),
 membership_epoch INTEGER NOT NULL CHECK (membership_epoch BETWEEN 0 AND 9007199254740991),
 audience_revision INTEGER NOT NULL CHECK (audience_revision BETWEEN 0 AND 9007199254740991),
 kept_by_device_id TEXT NOT NULL CHECK (length(trim(kept_by_device_id)) > 0 AND length(kept_by_device_id) <= 256 AND instr(kept_by_device_id, char(0)) = 0),
 kept_at TEXT NOT NULL,
 PRIMARY KEY (scope_id, device_id)
) STRICT') THEN 1
 ELSE json('kept_access_schema_conflict') END AS installed;
