-- The Team's name as the admin saw it, for the page that the invited person reads before joining.
-- The write that ends an invitation deletes its name. An invitation that only expired keeps the row
-- until the next invitation action or scheduled run. Nobody may read it after the expiry, not even
-- the invited person, so a reader has to check expires_at.
CREATE TABLE IF NOT EXISTS coordinator_invitation_team_names (
 invitation_id TEXT PRIMARY KEY NOT NULL CHECK (
  length(invitation_id) BETWEEN 1 AND 128 AND invitation_id = trim(invitation_id)
  AND instr(invitation_id, char(0)) = 0),
 team_name TEXT NOT NULL CHECK (
  length(team_name) BETWEEN 1 AND 120 AND team_name = trim(team_name)
  AND instr(team_name, char(0)) = 0)
) STRICT, WITHOUT ROWID;

CREATE TRIGGER IF NOT EXISTS coordinator_invitation_team_names_pending_only
BEFORE INSERT ON coordinator_invitation_team_names
WHEN NOT EXISTS (
 SELECT 1 FROM coordinator_person_invitations p
 WHERE p.invitation_id = NEW.invitation_id AND p.version = 2
  AND p.destination_kind = 'team' AND p.state IN ('invited', 'claimed')
)
BEGIN
 SELECT RAISE(ABORT, 'invitation_team_name_not_pending');
END;

SELECT CASE WHEN (SELECT
 (count(*) = 2 AND 2 = (
  SELECT count(*) FROM main.sqlite_schema WHERE lower(tbl_name) = 'coordinator_invitation_team_names' AND sql IS NOT NULL
 )) AS present
 FROM main.sqlite_schema WHERE (type, name, sql) IN (VALUES
 ('table', 'coordinator_invitation_team_names', 'CREATE TABLE coordinator_invitation_team_names (
 invitation_id TEXT PRIMARY KEY NOT NULL CHECK (
  length(invitation_id) BETWEEN 1 AND 128 AND invitation_id = trim(invitation_id)
  AND instr(invitation_id, char(0)) = 0),
 team_name TEXT NOT NULL CHECK (
  length(team_name) BETWEEN 1 AND 120 AND team_name = trim(team_name)
  AND instr(team_name, char(0)) = 0)
) STRICT, WITHOUT ROWID'),
 ('trigger', 'coordinator_invitation_team_names_pending_only', 'CREATE TRIGGER coordinator_invitation_team_names_pending_only
BEFORE INSERT ON coordinator_invitation_team_names
WHEN NOT EXISTS (
 SELECT 1 FROM coordinator_person_invitations p
 WHERE p.invitation_id = NEW.invitation_id AND p.version = 2
  AND p.destination_kind = ''team'' AND p.state IN (''invited'', ''claimed'')
)
BEGIN
 SELECT RAISE(ABORT, ''invitation_team_name_not_pending'');
END'),
 ('trigger', 'coordinator_invitation_team_names_pending_only', 'CREATE TRIGGER coordinator_invitation_team_names_pending_only
BEFORE INSERT ON coordinator_invitation_team_names
WHEN NOT EXISTS (
 SELECT 1 FROM coordinator_person_invitations p
 WHERE p.invitation_id = NEW.invitation_id AND p.version = 2
  AND p.destination_kind IN (''team'', ''space'') AND p.state IN (''invited'', ''claimed'')
)
BEGIN
 SELECT RAISE(ABORT, ''invitation_team_name_not_pending'');
END'))
) THEN 1 ELSE json('invitation_team_name_schema_conflict') END AS installed;
