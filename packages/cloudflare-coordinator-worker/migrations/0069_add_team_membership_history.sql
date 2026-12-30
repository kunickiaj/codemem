CREATE TABLE IF NOT EXISTS coordinator_team_membership_events (
 seq INTEGER PRIMARY KEY AUTOINCREMENT CHECK (seq > 0),
 group_id TEXT NOT NULL,
 team_id TEXT NOT NULL,
 identity_id TEXT NOT NULL,
 kind TEXT NOT NULL CHECK (kind IN ('removed', 'readmitted')),
 actor_device_id TEXT,
 occurred_at TEXT NOT NULL,
 removal_seq INTEGER UNIQUE,
 CHECK (removal_seq IS NULL OR (kind = 'removed' AND seq >= removal_seq))
);

CREATE INDEX IF NOT EXISTS coordinator_team_membership_events_by_member
 ON coordinator_team_membership_events (group_id, team_id, identity_id, seq);

CREATE INDEX IF NOT EXISTS coordinator_team_membership_events_by_group ON coordinator_team_membership_events (group_id, seq);

CREATE TRIGGER IF NOT EXISTS coordinator_team_membership_events_append_only
BEFORE INSERT ON coordinator_team_membership_events
WHEN (NEW.seq <> -1 AND NEW.seq <= COALESCE((SELECT max(seq) FROM coordinator_team_membership_events), 0))
 OR EXISTS (SELECT 1 FROM coordinator_team_membership_events WHERE removal_seq = NEW.removal_seq)
 OR NEW.kind = COALESCE((SELECT kind FROM coordinator_team_membership_events WHERE group_id = NEW.group_id
  AND team_id = NEW.team_id AND identity_id = NEW.identity_id ORDER BY seq DESC LIMIT 1), 'readmitted')
 OR (NEW.removal_seq IS NULL AND NOT EXISTS (SELECT 1 FROM coordinator_team_membership_events WHERE group_id = NEW.group_id
  AND team_id = NEW.team_id AND identity_id = NEW.identity_id))
BEGIN
 SELECT RAISE(ABORT, 'team_membership_history_append_only');
END;

CREATE TRIGGER IF NOT EXISTS coordinator_team_membership_events_no_update
BEFORE UPDATE ON coordinator_team_membership_events
BEGIN
 SELECT RAISE(ABORT, 'team_membership_history_immutable');
END;

CREATE TRIGGER IF NOT EXISTS coordinator_team_membership_events_no_delete
BEFORE DELETE ON coordinator_team_membership_events
BEGIN
 SELECT RAISE(ABORT, 'team_membership_history_immutable');
END;

CREATE TRIGGER IF NOT EXISTS coordinator_team_membership_events_from_removal
AFTER INSERT ON coordinator_team_member_removals
BEGIN
 INSERT INTO coordinator_team_membership_events (seq, group_id, team_id, identity_id, kind, actor_device_id, occurred_at, removal_seq)
 SELECT max(NEW.removal_seq, COALESCE(max(seq), 0) + 1), NEW.group_id, NEW.team_id,
  NEW.identity_id, 'removed', NEW.removed_by_device_id, NEW.removed_at, NEW.removal_seq
 FROM coordinator_team_membership_events;
END;

SELECT CASE WHEN (SELECT
 (count(*) = 7 AND 6 = (
  SELECT count(*) FROM main.sqlite_schema WHERE lower(tbl_name) = 'coordinator_team_membership_events' AND sql IS NOT NULL
 )) AS present
 FROM main.sqlite_schema WHERE (type, name, tbl_name, sql) IN (VALUES ('table', 'coordinator_team_membership_events', 'coordinator_team_membership_events', 'CREATE TABLE coordinator_team_membership_events (
 seq INTEGER PRIMARY KEY AUTOINCREMENT CHECK (seq > 0),
 group_id TEXT NOT NULL,
 team_id TEXT NOT NULL,
 identity_id TEXT NOT NULL,
 kind TEXT NOT NULL CHECK (kind IN (''removed'', ''readmitted'')),
 actor_device_id TEXT,
 occurred_at TEXT NOT NULL,
 removal_seq INTEGER UNIQUE,
 CHECK (removal_seq IS NULL OR (kind = ''removed'' AND seq >= removal_seq))
)'),
('index', 'coordinator_team_membership_events_by_member', 'coordinator_team_membership_events', 'CREATE INDEX coordinator_team_membership_events_by_member
 ON coordinator_team_membership_events (group_id, team_id, identity_id, seq)'),
('index', 'coordinator_team_membership_events_by_group', 'coordinator_team_membership_events', 'CREATE INDEX coordinator_team_membership_events_by_group ON coordinator_team_membership_events (group_id, seq)'),
('trigger', 'coordinator_team_membership_events_append_only', 'coordinator_team_membership_events', 'CREATE TRIGGER coordinator_team_membership_events_append_only
BEFORE INSERT ON coordinator_team_membership_events
WHEN (NEW.seq <> -1 AND NEW.seq <= COALESCE((SELECT max(seq) FROM coordinator_team_membership_events), 0))
 OR EXISTS (SELECT 1 FROM coordinator_team_membership_events WHERE removal_seq = NEW.removal_seq)
 OR NEW.kind = COALESCE((SELECT kind FROM coordinator_team_membership_events WHERE group_id = NEW.group_id
  AND team_id = NEW.team_id AND identity_id = NEW.identity_id ORDER BY seq DESC LIMIT 1), ''readmitted'')
 OR (NEW.removal_seq IS NULL AND NOT EXISTS (SELECT 1 FROM coordinator_team_membership_events WHERE group_id = NEW.group_id
  AND team_id = NEW.team_id AND identity_id = NEW.identity_id))
BEGIN
 SELECT RAISE(ABORT, ''team_membership_history_append_only'');
END'),
('trigger', 'coordinator_team_membership_events_no_update', 'coordinator_team_membership_events', 'CREATE TRIGGER coordinator_team_membership_events_no_update
BEFORE UPDATE ON coordinator_team_membership_events
BEGIN
 SELECT RAISE(ABORT, ''team_membership_history_immutable'');
END'),
('trigger', 'coordinator_team_membership_events_no_delete', 'coordinator_team_membership_events', 'CREATE TRIGGER coordinator_team_membership_events_no_delete
BEFORE DELETE ON coordinator_team_membership_events
BEGIN
 SELECT RAISE(ABORT, ''team_membership_history_immutable'');
END'),
('trigger', 'coordinator_team_membership_events_from_removal', 'coordinator_team_member_removals', 'CREATE TRIGGER coordinator_team_membership_events_from_removal
AFTER INSERT ON coordinator_team_member_removals
BEGIN
 INSERT INTO coordinator_team_membership_events (seq, group_id, team_id, identity_id, kind, actor_device_id, occurred_at, removal_seq)
 SELECT max(NEW.removal_seq, COALESCE(max(seq), 0) + 1), NEW.group_id, NEW.team_id,
  NEW.identity_id, ''removed'', NEW.removed_by_device_id, NEW.removed_at, NEW.removal_seq
 FROM coordinator_team_membership_events;
END'))) THEN 1
 ELSE json('team_membership_history_schema_conflict') END AS installed;

INSERT INTO coordinator_team_membership_events (seq, group_id, team_id, identity_id, kind, actor_device_id, occurred_at, removal_seq)
 SELECT r.removal_seq, r.group_id, r.team_id, r.identity_id, 'removed', r.removed_by_device_id,
  r.removed_at, r.removal_seq
 FROM coordinator_team_member_removals r
 WHERE NOT EXISTS (SELECT 1 FROM coordinator_team_membership_events e WHERE e.removal_seq = r.removal_seq)
 ORDER BY r.removal_seq;
