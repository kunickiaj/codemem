CREATE TABLE IF NOT EXISTS coordinator_group_access (
 group_id TEXT PRIMARY KEY NOT NULL REFERENCES groups(group_id),
 state TEXT NOT NULL CHECK (state IN ('frozen', 'adopted')),
 coordinator_id TEXT NOT NULL CHECK (length(trim(coordinator_id)) > 0 AND length(coordinator_id) <= 256 AND instr(coordinator_id, char(0)) = 0),
 frozen_by_device_id TEXT NOT NULL CHECK (length(trim(frozen_by_device_id)) > 0 AND length(frozen_by_device_id) <= 256 AND instr(frozen_by_device_id, char(0)) = 0),
 frozen_at TEXT NOT NULL,
 adopted_by_device_id TEXT CHECK (length(trim(adopted_by_device_id)) > 0 AND length(adopted_by_device_id) <= 256 AND instr(adopted_by_device_id, char(0)) = 0),
 adopted_at TEXT,
 plan_digest TEXT CHECK (length(plan_digest) = 64 AND plan_digest NOT GLOB '*[^a-f0-9]*' AND instr(plan_digest, char(0)) = 0),
 CHECK ((state = 'adopted') = (adopted_by_device_id IS NOT NULL)),
 CHECK ((state = 'adopted') = (adopted_at IS NOT NULL)),
 CHECK ((state = 'adopted') = (plan_digest IS NOT NULL))
) STRICT;

CREATE TRIGGER IF NOT EXISTS coordinator_group_access_starts_frozen
BEFORE INSERT ON coordinator_group_access
WHEN NEW.state IS NOT 'frozen' OR EXISTS (
 SELECT 1 FROM coordinator_group_access WHERE rowid = NEW.rowid OR group_id = NEW.group_id)
BEGIN
 SELECT RAISE(ABORT, 'group_access_must_start_frozen');
END;

CREATE TRIGGER IF NOT EXISTS coordinator_group_access_rowid
AFTER INSERT ON coordinator_group_access
WHEN NEW.rowid < 1
BEGIN
 SELECT RAISE(ABORT, 'group_access_immutable');
END;

CREATE TRIGGER IF NOT EXISTS coordinator_group_access_only_adopts
BEFORE UPDATE ON coordinator_group_access
WHEN OLD.state IS NOT 'frozen' OR NEW.state IS NOT 'adopted'
 OR NEW.rowid IS NOT OLD.rowid OR NEW.group_id IS NOT OLD.group_id
 OR NEW.coordinator_id IS NOT OLD.coordinator_id
 OR NEW.frozen_by_device_id IS NOT OLD.frozen_by_device_id OR NEW.frozen_at IS NOT OLD.frozen_at
BEGIN
 SELECT RAISE(ABORT, 'group_access_immutable');
END;

CREATE TRIGGER IF NOT EXISTS coordinator_group_access_keeps_adopted
BEFORE DELETE ON coordinator_group_access
WHEN OLD.state IS NOT 'frozen'
BEGIN
 SELECT RAISE(ABORT, 'group_access_immutable');
END;

CREATE TABLE IF NOT EXISTS coordinator_space_audience_entries (
 scope_id TEXT NOT NULL REFERENCES coordinator_managed_scopes(scope_id),
 kind TEXT NOT NULL CHECK (kind IN ('device', 'identity', 'team')),
 subject_id TEXT NOT NULL CHECK (length(trim(subject_id)) > 0 AND length(subject_id) <= 256 AND instr(subject_id, char(0)) = 0),
 key_fingerprint TEXT CHECK (length(key_fingerprint) = 64 AND key_fingerprint NOT GLOB '*[^a-f0-9]*' AND instr(key_fingerprint, char(0)) = 0),
 ownership_binding_id TEXT CHECK (length(trim(ownership_binding_id)) > 0 AND length(ownership_binding_id) <= 256 AND instr(ownership_binding_id, char(0)) = 0),
 PRIMARY KEY (scope_id, kind, subject_id),
 CHECK ((kind = 'device') = (key_fingerprint IS NOT NULL)),
 CHECK (kind = 'device' OR ownership_binding_id IS NULL)
) STRICT;

CREATE INDEX IF NOT EXISTS coordinator_space_audience_entries_by_subject
 ON coordinator_space_audience_entries (kind, subject_id);

CREATE TABLE IF NOT EXISTS coordinator_space_device_denials (
 scope_id TEXT NOT NULL REFERENCES coordinator_scopes(scope_id),
 device_id TEXT NOT NULL CHECK (length(trim(device_id)) > 0 AND length(device_id) <= 256 AND instr(device_id, char(0)) = 0),
 source TEXT NOT NULL CHECK (length(trim(source)) > 0 AND length(source) <= 64 AND instr(source, char(0)) = 0),
 recorded_by_device_id TEXT NOT NULL CHECK (length(trim(recorded_by_device_id)) > 0 AND length(recorded_by_device_id) <= 256 AND instr(recorded_by_device_id, char(0)) = 0),
 recorded_at TEXT NOT NULL,
 PRIMARY KEY (scope_id, device_id)
) STRICT;

CREATE TRIGGER IF NOT EXISTS coordinator_space_device_denial_insert_collision
BEFORE INSERT ON coordinator_space_device_denials
WHEN EXISTS (SELECT 1 FROM coordinator_space_device_denials WHERE rowid = NEW.rowid OR (scope_id = NEW.scope_id AND device_id = NEW.device_id))
BEGIN
 SELECT RAISE(ABORT, 'space_device_denial_immutable');
END;

CREATE TRIGGER IF NOT EXISTS coordinator_space_device_denial_rowid
AFTER INSERT ON coordinator_space_device_denials
WHEN NEW.rowid < 1
BEGIN
 SELECT RAISE(ABORT, 'space_device_denial_immutable');
END;

CREATE TRIGGER IF NOT EXISTS coordinator_space_device_denial_no_update
BEFORE UPDATE ON coordinator_space_device_denials
BEGIN
 SELECT RAISE(ABORT, 'space_device_denial_immutable');
END;

CREATE TRIGGER IF NOT EXISTS coordinator_space_device_denial_no_delete
BEFORE DELETE ON coordinator_space_device_denials
BEGIN
 SELECT RAISE(ABORT, 'space_device_denial_immutable');
END;

CREATE TABLE IF NOT EXISTS coordinator_access_commits (
 commit_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(commit_id)) > 0 AND length(commit_id) <= 128 AND instr(commit_id, char(0)) = 0),
 group_id TEXT NOT NULL REFERENCES groups(group_id),
 kind TEXT NOT NULL CHECK (kind IN ('freeze', 'freeze_cancel', 'adoption', 'audience_edit', 'team_edit', 'event')),
 subject_id TEXT NOT NULL CHECK (length(trim(subject_id)) > 0 AND length(subject_id) <= 256 AND instr(subject_id, char(0)) = 0),
 event TEXT CHECK (length(trim(event)) > 0 AND length(event) <= 64 AND instr(event, char(0)) = 0),
 revision INTEGER CHECK (revision BETWEEN 0 AND 9007199254740991),
 plan_digest TEXT CHECK (length(plan_digest) = 64 AND plan_digest NOT GLOB '*[^a-f0-9]*' AND instr(plan_digest, char(0)) = 0),
 signed_by_device_id TEXT CHECK (length(trim(signed_by_device_id)) > 0 AND length(signed_by_device_id) <= 256 AND instr(signed_by_device_id, char(0)) = 0),
 created_at TEXT NOT NULL,
 CHECK ((kind = 'event') = (event IS NOT NULL)),
 CHECK ((kind IN ('audience_edit', 'team_edit')) = (revision IS NOT NULL)),
 CHECK ((kind IN ('adoption', 'audience_edit', 'team_edit')) = (plan_digest IS NOT NULL)),
 CHECK (kind = 'event' OR signed_by_device_id IS NOT NULL)
) STRICT;

CREATE UNIQUE INDEX IF NOT EXISTS coordinator_access_commits_by_revision
 ON coordinator_access_commits (kind, subject_id, revision) WHERE revision IS NOT NULL;

CREATE INDEX IF NOT EXISTS coordinator_access_commits_by_group
 ON coordinator_access_commits (group_id, created_at);

CREATE TRIGGER IF NOT EXISTS coordinator_access_commit_insert_collision
BEFORE INSERT ON coordinator_access_commits
WHEN EXISTS (SELECT 1 FROM coordinator_access_commits WHERE rowid = NEW.rowid OR commit_id = NEW.commit_id
 OR (kind = NEW.kind AND subject_id = NEW.subject_id AND revision = NEW.revision))
BEGIN
 SELECT RAISE(ABORT, 'access_commit_immutable');
END;

CREATE TRIGGER IF NOT EXISTS coordinator_access_commit_rowid
AFTER INSERT ON coordinator_access_commits
WHEN NEW.rowid < 1
BEGIN
 SELECT RAISE(ABORT, 'access_commit_immutable');
END;

CREATE TRIGGER IF NOT EXISTS coordinator_access_commit_no_update
BEFORE UPDATE ON coordinator_access_commits
BEGIN
 SELECT RAISE(ABORT, 'access_commit_immutable');
END;

CREATE TRIGGER IF NOT EXISTS coordinator_access_commit_no_delete
BEFORE DELETE ON coordinator_access_commits
BEGIN
 SELECT RAISE(ABORT, 'access_commit_immutable');
END;

SELECT CASE WHEN (SELECT
 (count(*) = 19 AND 19 = (
  SELECT count(*) FROM main.sqlite_schema WHERE lower(tbl_name) IN ('coordinator_group_access', 'coordinator_space_audience_entries', 'coordinator_space_device_denials', 'coordinator_access_commits') AND sql IS NOT NULL
 )) AS present
 FROM main.sqlite_schema WHERE (type, name, sql) IN (VALUES ('table', 'coordinator_group_access', 'CREATE TABLE coordinator_group_access (
 group_id TEXT PRIMARY KEY NOT NULL REFERENCES groups(group_id),
 state TEXT NOT NULL CHECK (state IN (''frozen'', ''adopted'')),
 coordinator_id TEXT NOT NULL CHECK (length(trim(coordinator_id)) > 0 AND length(coordinator_id) <= 256 AND instr(coordinator_id, char(0)) = 0),
 frozen_by_device_id TEXT NOT NULL CHECK (length(trim(frozen_by_device_id)) > 0 AND length(frozen_by_device_id) <= 256 AND instr(frozen_by_device_id, char(0)) = 0),
 frozen_at TEXT NOT NULL,
 adopted_by_device_id TEXT CHECK (length(trim(adopted_by_device_id)) > 0 AND length(adopted_by_device_id) <= 256 AND instr(adopted_by_device_id, char(0)) = 0),
 adopted_at TEXT,
 plan_digest TEXT CHECK (length(plan_digest) = 64 AND plan_digest NOT GLOB ''*[^a-f0-9]*'' AND instr(plan_digest, char(0)) = 0),
 CHECK ((state = ''adopted'') = (adopted_by_device_id IS NOT NULL)),
 CHECK ((state = ''adopted'') = (adopted_at IS NOT NULL)),
 CHECK ((state = ''adopted'') = (plan_digest IS NOT NULL))
) STRICT'),
('trigger', 'coordinator_group_access_starts_frozen', 'CREATE TRIGGER coordinator_group_access_starts_frozen
BEFORE INSERT ON coordinator_group_access
WHEN NEW.state IS NOT ''frozen'' OR EXISTS (
 SELECT 1 FROM coordinator_group_access WHERE rowid = NEW.rowid OR group_id = NEW.group_id)
BEGIN
 SELECT RAISE(ABORT, ''group_access_must_start_frozen'');
END'),
('trigger', 'coordinator_group_access_rowid', 'CREATE TRIGGER coordinator_group_access_rowid
AFTER INSERT ON coordinator_group_access
WHEN NEW.rowid < 1
BEGIN
 SELECT RAISE(ABORT, ''group_access_immutable'');
END'),
('trigger', 'coordinator_group_access_only_adopts', 'CREATE TRIGGER coordinator_group_access_only_adopts
BEFORE UPDATE ON coordinator_group_access
WHEN OLD.state IS NOT ''frozen'' OR NEW.state IS NOT ''adopted''
 OR NEW.rowid IS NOT OLD.rowid OR NEW.group_id IS NOT OLD.group_id
 OR NEW.coordinator_id IS NOT OLD.coordinator_id
 OR NEW.frozen_by_device_id IS NOT OLD.frozen_by_device_id OR NEW.frozen_at IS NOT OLD.frozen_at
BEGIN
 SELECT RAISE(ABORT, ''group_access_immutable'');
END'),
('trigger', 'coordinator_group_access_keeps_adopted', 'CREATE TRIGGER coordinator_group_access_keeps_adopted
BEFORE DELETE ON coordinator_group_access
WHEN OLD.state IS NOT ''frozen''
BEGIN
 SELECT RAISE(ABORT, ''group_access_immutable'');
END'),
('table', 'coordinator_space_audience_entries', 'CREATE TABLE coordinator_space_audience_entries (
 scope_id TEXT NOT NULL REFERENCES coordinator_managed_scopes(scope_id),
 kind TEXT NOT NULL CHECK (kind IN (''device'', ''identity'', ''team'')),
 subject_id TEXT NOT NULL CHECK (length(trim(subject_id)) > 0 AND length(subject_id) <= 256 AND instr(subject_id, char(0)) = 0),
 key_fingerprint TEXT CHECK (length(key_fingerprint) = 64 AND key_fingerprint NOT GLOB ''*[^a-f0-9]*'' AND instr(key_fingerprint, char(0)) = 0),
 ownership_binding_id TEXT CHECK (length(trim(ownership_binding_id)) > 0 AND length(ownership_binding_id) <= 256 AND instr(ownership_binding_id, char(0)) = 0),
 PRIMARY KEY (scope_id, kind, subject_id),
 CHECK ((kind = ''device'') = (key_fingerprint IS NOT NULL)),
 CHECK (kind = ''device'' OR ownership_binding_id IS NULL)
) STRICT'),
('index', 'coordinator_space_audience_entries_by_subject', 'CREATE INDEX coordinator_space_audience_entries_by_subject
 ON coordinator_space_audience_entries (kind, subject_id)'),
('table', 'coordinator_space_device_denials', 'CREATE TABLE coordinator_space_device_denials (
 scope_id TEXT NOT NULL REFERENCES coordinator_scopes(scope_id),
 device_id TEXT NOT NULL CHECK (length(trim(device_id)) > 0 AND length(device_id) <= 256 AND instr(device_id, char(0)) = 0),
 source TEXT NOT NULL CHECK (length(trim(source)) > 0 AND length(source) <= 64 AND instr(source, char(0)) = 0),
 recorded_by_device_id TEXT NOT NULL CHECK (length(trim(recorded_by_device_id)) > 0 AND length(recorded_by_device_id) <= 256 AND instr(recorded_by_device_id, char(0)) = 0),
 recorded_at TEXT NOT NULL,
 PRIMARY KEY (scope_id, device_id)
) STRICT'),
('trigger', 'coordinator_space_device_denial_insert_collision', 'CREATE TRIGGER coordinator_space_device_denial_insert_collision
BEFORE INSERT ON coordinator_space_device_denials
WHEN EXISTS (SELECT 1 FROM coordinator_space_device_denials WHERE rowid = NEW.rowid OR (scope_id = NEW.scope_id AND device_id = NEW.device_id))
BEGIN
 SELECT RAISE(ABORT, ''space_device_denial_immutable'');
END'),
('trigger', 'coordinator_space_device_denial_rowid', 'CREATE TRIGGER coordinator_space_device_denial_rowid
AFTER INSERT ON coordinator_space_device_denials
WHEN NEW.rowid < 1
BEGIN
 SELECT RAISE(ABORT, ''space_device_denial_immutable'');
END'),
('trigger', 'coordinator_space_device_denial_no_update', 'CREATE TRIGGER coordinator_space_device_denial_no_update
BEFORE UPDATE ON coordinator_space_device_denials
BEGIN
 SELECT RAISE(ABORT, ''space_device_denial_immutable'');
END'),
('trigger', 'coordinator_space_device_denial_no_delete', 'CREATE TRIGGER coordinator_space_device_denial_no_delete
BEFORE DELETE ON coordinator_space_device_denials
BEGIN
 SELECT RAISE(ABORT, ''space_device_denial_immutable'');
END'),
('table', 'coordinator_access_commits', 'CREATE TABLE coordinator_access_commits (
 commit_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(commit_id)) > 0 AND length(commit_id) <= 128 AND instr(commit_id, char(0)) = 0),
 group_id TEXT NOT NULL REFERENCES groups(group_id),
 kind TEXT NOT NULL CHECK (kind IN (''freeze'', ''freeze_cancel'', ''adoption'', ''audience_edit'', ''team_edit'', ''event'')),
 subject_id TEXT NOT NULL CHECK (length(trim(subject_id)) > 0 AND length(subject_id) <= 256 AND instr(subject_id, char(0)) = 0),
 event TEXT CHECK (length(trim(event)) > 0 AND length(event) <= 64 AND instr(event, char(0)) = 0),
 revision INTEGER CHECK (revision BETWEEN 0 AND 9007199254740991),
 plan_digest TEXT CHECK (length(plan_digest) = 64 AND plan_digest NOT GLOB ''*[^a-f0-9]*'' AND instr(plan_digest, char(0)) = 0),
 signed_by_device_id TEXT CHECK (length(trim(signed_by_device_id)) > 0 AND length(signed_by_device_id) <= 256 AND instr(signed_by_device_id, char(0)) = 0),
 created_at TEXT NOT NULL,
 CHECK ((kind = ''event'') = (event IS NOT NULL)),
 CHECK ((kind IN (''audience_edit'', ''team_edit'')) = (revision IS NOT NULL)),
 CHECK ((kind IN (''adoption'', ''audience_edit'', ''team_edit'')) = (plan_digest IS NOT NULL)),
 CHECK (kind = ''event'' OR signed_by_device_id IS NOT NULL)
) STRICT'),
('index', 'coordinator_access_commits_by_revision', 'CREATE UNIQUE INDEX coordinator_access_commits_by_revision
 ON coordinator_access_commits (kind, subject_id, revision) WHERE revision IS NOT NULL'),
('index', 'coordinator_access_commits_by_group', 'CREATE INDEX coordinator_access_commits_by_group
 ON coordinator_access_commits (group_id, created_at)'),
('trigger', 'coordinator_access_commit_insert_collision', 'CREATE TRIGGER coordinator_access_commit_insert_collision
BEFORE INSERT ON coordinator_access_commits
WHEN EXISTS (SELECT 1 FROM coordinator_access_commits WHERE rowid = NEW.rowid OR commit_id = NEW.commit_id
 OR (kind = NEW.kind AND subject_id = NEW.subject_id AND revision = NEW.revision))
BEGIN
 SELECT RAISE(ABORT, ''access_commit_immutable'');
END'),
('trigger', 'coordinator_access_commit_rowid', 'CREATE TRIGGER coordinator_access_commit_rowid
AFTER INSERT ON coordinator_access_commits
WHEN NEW.rowid < 1
BEGIN
 SELECT RAISE(ABORT, ''access_commit_immutable'');
END'),
('trigger', 'coordinator_access_commit_no_update', 'CREATE TRIGGER coordinator_access_commit_no_update
BEFORE UPDATE ON coordinator_access_commits
BEGIN
 SELECT RAISE(ABORT, ''access_commit_immutable'');
END'),
('trigger', 'coordinator_access_commit_no_delete', 'CREATE TRIGGER coordinator_access_commit_no_delete
BEFORE DELETE ON coordinator_access_commits
BEGIN
 SELECT RAISE(ABORT, ''access_commit_immutable'');
END'))) THEN 1
 ELSE json('space_audience_schema_conflict') END AS installed;
