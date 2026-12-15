CREATE TABLE IF NOT EXISTS coordinator_managed_transfer_drains (
 scope_id TEXT NOT NULL REFERENCES coordinator_managed_scopes(scope_id),
 revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
 PRIMARY KEY (scope_id, revision)
) STRICT;
CREATE TABLE IF NOT EXISTS coordinator_managed_transfer_permits (
 permit_id TEXT PRIMARY KEY NOT NULL CHECK (length(permit_id) = 32 AND permit_id NOT GLOB '*[^a-f0-9]*' AND instr(permit_id, char(0)) = 0),
 scope_id TEXT NOT NULL REFERENCES coordinator_managed_scopes(scope_id),
 revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
 context_digest TEXT NOT NULL CHECK (length(context_digest) = 64 AND context_digest NOT GLOB '*[^a-f0-9]*' AND instr(context_digest, char(0)) = 0),
 requester TEXT NOT NULL CHECK (requester IN ('sender', 'receiver')),
 completed INTEGER NOT NULL DEFAULT 0 CHECK (completed IN (0, 1))
) STRICT;
CREATE INDEX IF NOT EXISTS coordinator_managed_transfer_active_permits
 ON coordinator_managed_transfer_permits (scope_id, revision) WHERE completed = 0;
