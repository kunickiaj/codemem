import { SEED_PRIOR_ROWS } from "./coordinator-managed-scope-schema-test-harness.js";

export const DRAIN_DEFINITIONS_SQL = `SELECT name,type,sql FROM sqlite_schema
 WHERE tbl_name IN ('coordinator_managed_member_revocation_approvals',
 'coordinator_managed_transfer_drains','coordinator_managed_transfer_permits')
 AND sql IS NOT NULL ORDER BY name`;

export const DRAIN_EMPTY_TABLE_QUERIES = [
	"SELECT * FROM coordinator_managed_transfer_drains",
	"SELECT * FROM coordinator_managed_transfer_permits",
];

export const APPROVAL_ROWS =
	"SELECT * FROM coordinator_managed_member_revocation_approvals ORDER BY review_id";
export const SEED_APPROVAL = `INSERT INTO coordinator_managed_member_revocation_approvals VALUES
 ('approval-a','space-a','coord-a','group-a','{"fixture":"approval"}','pending')`;

// Existing managed state and a legacy scope coexist before the schema upgrade.
export const DRAIN_PRIOR_SEED = [
	...SEED_PRIOR_ROWS,
	"INSERT INTO coordinator_managed_scopes VALUES ('space-a','coord-a','group-a',7)",
	`INSERT INTO coordinator_team_recovery_denials VALUES
	 ('coord-a','group-a','team-a','device-a','${"a".repeat(64)}','${"b".repeat(64)}')`,
	`INSERT INTO coordinator_preserved_scope_vetoes VALUES
	 ('space-a','coord-a','group-a','device-a','team-a','${"a".repeat(64)}',7)`,
	`INSERT INTO coordinator_managed_transfer_windows VALUES
	 ('space-a','coord-a','group-a','${"c".repeat(64)}','{"fixture":"window"}','deny')`,
];

export const DRAIN_PRIOR_SNAPSHOT = [
	"SELECT * FROM groups ORDER BY group_id",
	"SELECT * FROM enrolled_devices ORDER BY group_id,device_id",
	"SELECT * FROM coordinator_team_members ORDER BY team_id,identity_id",
	"SELECT * FROM coordinator_scopes ORDER BY scope_id",
	"SELECT * FROM coordinator_scope_memberships ORDER BY scope_id,device_id",
	"SELECT * FROM coordinator_scope_membership_audit_log ORDER BY event_id",
	"SELECT * FROM coordinator_managed_scopes ORDER BY scope_id",
	"SELECT * FROM coordinator_team_recovery_denials ORDER BY team_id,device_id,evidence_digest",
	"SELECT * FROM coordinator_preserved_scope_vetoes ORDER BY scope_id,device_id",
	"SELECT * FROM coordinator_managed_transfer_windows ORDER BY scope_id,context_digest",
];
