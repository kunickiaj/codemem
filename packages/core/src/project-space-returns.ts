/**
 * SQL for every Project whose record names a Space that the Project left before, once this device
 * has applied that removal notice. Applying it dropped the copies from other devices, and an author
 * whose device reads both changes together sends nothing again. So the Space has to be read from its
 * start when a Project comes back. The notice doesn't say whether there were copies.
 */
export const RETURNED_PROJECTS_SQL = `SELECT record.coordinator_id, record.group_id,
		record.project_name, record.scope_id
	FROM project_space_records AS record
	WHERE EXISTS (SELECT 1 FROM project_space_removals AS removal
		WHERE removal.coordinator_id = record.coordinator_id AND removal.group_id = record.group_id
			AND removal.project_name = record.project_name AND removal.scope_id = record.scope_id
			AND removal.applied_at IS NOT NULL)`;
