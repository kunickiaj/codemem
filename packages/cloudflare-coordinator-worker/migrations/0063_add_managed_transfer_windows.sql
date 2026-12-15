CREATE TABLE IF NOT EXISTS coordinator_managed_transfer_windows (
 scope_id TEXT NOT NULL,
 coordinator_id TEXT NOT NULL,
 group_id TEXT NOT NULL,
 context_digest TEXT NOT NULL CHECK (length(context_digest) = 64 AND context_digest NOT GLOB '*[^a-f0-9]*' AND instr(context_digest, char(0)) = 0),
 context_json TEXT NOT NULL CHECK (length(CAST(context_json AS BLOB)) BETWEEN 1 AND 16384 AND json_valid(context_json)),
 decision TEXT NOT NULL CHECK (decision IN ('allow', 'deny')),
 PRIMARY KEY (scope_id, context_digest),
 FOREIGN KEY (scope_id, coordinator_id, group_id)
  REFERENCES coordinator_managed_scopes(scope_id, coordinator_id, group_id)
) STRICT;
