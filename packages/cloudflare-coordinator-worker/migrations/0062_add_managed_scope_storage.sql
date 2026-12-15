CREATE TABLE IF NOT EXISTS coordinator_managed_scopes (
 scope_id TEXT PRIMARY KEY NOT NULL REFERENCES coordinator_scopes(scope_id),
 coordinator_id TEXT NOT NULL CHECK (length(trim(coordinator_id)) > 0 AND instr(coordinator_id, char(0)) = 0),
 group_id TEXT NOT NULL REFERENCES groups(group_id),
 revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
 UNIQUE (scope_id, coordinator_id, group_id)
) STRICT;

CREATE TABLE IF NOT EXISTS coordinator_team_recovery_denials (
 coordinator_id TEXT NOT NULL CHECK (length(trim(coordinator_id)) > 0 AND instr(coordinator_id, char(0)) = 0),
 group_id TEXT NOT NULL REFERENCES groups(group_id),
 team_id TEXT NOT NULL REFERENCES coordinator_team_group_bindings(team_id),
 device_id TEXT NOT NULL CHECK (length(trim(device_id)) > 0 AND instr(device_id, char(0)) = 0),
 evidence_digest TEXT NOT NULL CHECK (length(evidence_digest) = 64 AND evidence_digest NOT GLOB '*[^a-f0-9]*' AND instr(evidence_digest, char(0)) = 0),
 original_key_fingerprint TEXT NOT NULL CHECK (length(original_key_fingerprint) = 64 AND original_key_fingerprint NOT GLOB '*[^a-f0-9]*' AND instr(original_key_fingerprint, char(0)) = 0),
 PRIMARY KEY (coordinator_id, group_id, team_id, device_id, evidence_digest)
) STRICT;

CREATE TABLE IF NOT EXISTS coordinator_preserved_scope_vetoes (
 scope_id TEXT NOT NULL,
 coordinator_id TEXT NOT NULL,
 group_id TEXT NOT NULL,
 device_id TEXT NOT NULL,
 team_id TEXT NOT NULL,
 evidence_digest TEXT NOT NULL,
 preserved_at_revision INTEGER NOT NULL CHECK (preserved_at_revision BETWEEN 1 AND 9007199254740991),
 PRIMARY KEY (scope_id, device_id, team_id, evidence_digest),
 FOREIGN KEY (scope_id, coordinator_id, group_id)
  REFERENCES coordinator_managed_scopes(scope_id, coordinator_id, group_id),
 FOREIGN KEY (coordinator_id, group_id, team_id, device_id, evidence_digest)
  REFERENCES coordinator_team_recovery_denials(coordinator_id, group_id, team_id, device_id, evidence_digest)
) STRICT;
