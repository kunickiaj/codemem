export const MANAGED_MEMBER_APPROVAL_MIGRATION = "0064_add_managed_member_approvals.sql";

const TABLE = "coordinator_managed_member_revocation_approvals";
const DEFINITION = `CREATE TABLE ${TABLE} (
 review_id TEXT PRIMARY KEY NOT NULL,
 scope_id TEXT NOT NULL,
 coordinator_id TEXT NOT NULL,
 group_id TEXT NOT NULL,
 review_json TEXT NOT NULL CHECK (length(CAST(review_json AS BLOB)) BETWEEN 1 AND 8192 AND json_valid(review_json)),
 status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'withdrawn')),
 FOREIGN KEY (scope_id, coordinator_id, group_id)
  REFERENCES coordinator_managed_scopes(scope_id, coordinator_id, group_id)
) STRICT`;

export const MANAGED_MEMBER_APPROVAL_SCHEMA = `${DEFINITION.replace("CREATE TABLE ", "CREATE TABLE IF NOT EXISTS ")};\n`;
export const MANAGED_MEMBER_APPROVAL_PRESENT = `SELECT EXISTS (
 SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='${TABLE}'
  AND sql='${DEFINITION.replaceAll("'", "''")}'
) AND NOT EXISTS (
 SELECT 1 FROM main.sqlite_schema WHERE type='trigger' AND tbl_name='${TABLE}'
) AS present`;
