CREATE TABLE IF NOT EXISTS coordinator_project_spaces (
 group_id TEXT NOT NULL CHECK (length(group_id) BETWEEN 1 AND 256 AND instr(group_id, char(0)) = 0),
 project_name TEXT NOT NULL CHECK (length(project_name) BETWEEN 1 AND 256 AND instr(project_name, char(0)) = 0),
 scope_id TEXT NOT NULL REFERENCES coordinator_scopes(scope_id),
 approved_remotes_json TEXT NOT NULL CHECK (json_valid(approved_remotes_json) AND json_type(approved_remotes_json) = 'array'),
 revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
 updated_at TEXT NOT NULL,
 PRIMARY KEY (group_id, project_name)
) STRICT;
CREATE INDEX IF NOT EXISTS coordinator_project_spaces_by_scope
 ON coordinator_project_spaces (group_id, scope_id);
CREATE TABLE IF NOT EXISTS coordinator_project_space_changes (
 group_id TEXT NOT NULL CHECK (length(group_id) BETWEEN 1 AND 256 AND instr(group_id, char(0)) = 0),
 revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
 effect_id TEXT NOT NULL UNIQUE CHECK (length(effect_id) BETWEEN 1 AND 128 AND instr(effect_id, char(0)) = 0),
 project_name TEXT NOT NULL CHECK (length(project_name) BETWEEN 1 AND 256 AND instr(project_name, char(0)) = 0),
 from_scope_id TEXT REFERENCES coordinator_scopes(scope_id),
 to_scope_id TEXT REFERENCES coordinator_scopes(scope_id),
 source_scope_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(source_scope_ids_json) AND json_type(source_scope_ids_json) = 'array'),
 approved_remotes_json TEXT NOT NULL CHECK (json_valid(approved_remotes_json) AND json_type(approved_remotes_json) = 'array'),
 actor_type TEXT NOT NULL CHECK (actor_type = 'admin'),
 actor_id TEXT,
 created_at TEXT NOT NULL,
 PRIMARY KEY (group_id, revision),
 CHECK (from_scope_id IS NOT NULL OR to_scope_id IS NOT NULL)
) STRICT;
CREATE INDEX IF NOT EXISTS coordinator_project_space_changes_from
 ON coordinator_project_space_changes (group_id, from_scope_id, revision) WHERE from_scope_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS coordinator_project_space_changes_to
 ON coordinator_project_space_changes (group_id, to_scope_id, revision) WHERE to_scope_id IS NOT NULL;
