SELECT CASE WHEN (SELECT (COUNT(*) = 5) AS present
FROM sqlite_master WHERE (type, name, tbl_name, sql) IN (VALUES ('table', 'coordinator_team_member_removals', 'coordinator_team_member_removals', 'CREATE TABLE coordinator_team_member_removals (
 removal_seq INTEGER PRIMARY KEY AUTOINCREMENT,
 group_id TEXT NOT NULL,
 team_id TEXT NOT NULL,
 identity_id TEXT NOT NULL,
 removed_by_device_id TEXT,
 removed_at TEXT NOT NULL
)'),
('index', 'idx_coordinator_team_member_removals_member', 'coordinator_team_member_removals', 'CREATE UNIQUE INDEX idx_coordinator_team_member_removals_member
 ON coordinator_team_member_removals (group_id, team_id, identity_id)'),
('index', 'idx_coordinator_team_member_removals_group', 'coordinator_team_member_removals', 'CREATE INDEX idx_coordinator_team_member_removals_group
 ON coordinator_team_member_removals (group_id, removal_seq)'),
('trigger', 'coordinator_team_member_removal_no_update', 'coordinator_team_member_removals', 'CREATE TRIGGER coordinator_team_member_removal_no_update
BEFORE UPDATE ON coordinator_team_member_removals
BEGIN
 SELECT RAISE(ABORT, ''team_member_removal_immutable'');
END'),
('trigger', 'coordinator_team_member_removal_no_delete', 'coordinator_team_member_removals', 'CREATE TRIGGER coordinator_team_member_removal_no_delete
BEFORE DELETE ON coordinator_team_member_removals
BEGIN
 SELECT RAISE(ABORT, ''team_member_removal_immutable'');
END'),
('trigger', 'coordinator_team_member_removal_no_delete', 'coordinator_team_member_removals', 'CREATE TRIGGER coordinator_team_member_removal_no_delete
BEFORE DELETE ON coordinator_team_member_removals
FOR EACH ROW
BEGIN
 SELECT RAISE(ABORT, ''team_member_removal_immutable'');
END'))) THEN 1
 ELSE json('team_readmission_gate_schema_conflict') END AS verified;

DROP TRIGGER coordinator_team_member_removal_no_delete;

CREATE TRIGGER coordinator_team_member_removal_no_delete
BEFORE DELETE ON coordinator_team_member_removals
FOR EACH ROW
BEGIN
 SELECT RAISE(ABORT, 'team_member_removal_immutable');
END;
