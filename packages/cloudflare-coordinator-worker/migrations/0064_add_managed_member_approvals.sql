CREATE TABLE IF NOT EXISTS coordinator_managed_member_revocation_approvals (
 review_id TEXT PRIMARY KEY NOT NULL,
 scope_id TEXT NOT NULL,
 coordinator_id TEXT NOT NULL,
 group_id TEXT NOT NULL,
 review_json TEXT NOT NULL CHECK (length(CAST(review_json AS BLOB)) BETWEEN 1 AND 8192 AND json_valid(review_json)),
 status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'withdrawn')),
 FOREIGN KEY (scope_id, coordinator_id, group_id)
  REFERENCES coordinator_managed_scopes(scope_id, coordinator_id, group_id)
) STRICT;
