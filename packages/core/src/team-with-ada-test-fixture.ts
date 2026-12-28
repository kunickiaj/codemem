import type { Database } from "./db.js";
import { linkTeamToCoordinatorGroup } from "./team-member-removal-test-fixtures.js";

const NOW = "2026-07-26T00:00:00.000Z";
const PROJECT = "https://git.example.test/acme/api.git";
const stamps = { created_at: NOW, updated_at: NOW };
const managed = { provenance: "test", revision: "r1", migration_state: "user_managed" };

function row(db: Database, table: string, values: Record<string, unknown>) {
	const columns = Object.keys(values);
	db.prepare(
		`INSERT INTO ${table}(${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
	).run(...Object.values(values));
}

/**
 * A Team whose Project is in the Space `work`, with the person `ada`. Only this device ties `laptop`
 * to her. Returns the Team ID.
 */
export function teamWithAda(
	db: Database,
	group: { coordinatorId: string; groupId: string },
): string {
	const team = linkTeamToCoordinatorGroup(db, { candidateId: "candidate-a", ...group });
	const policy = { idempotency_key: "key", ...managed, ...stamps };
	row(db, "policy_teams", { team_id: team, display_name: "Core", status: "active", ...policy });
	row(db, "actors", {
		actor_id: "ada",
		display_name: "Ada",
		is_local: 0,
		status: "active",
		...stamps,
	});
	row(db, "identity_devices", {
		device_id: "laptop",
		identity_id: "ada",
		display_name: "Laptop",
		status: "active",
		...policy,
	});
	row(db, "policy_team_memberships", {
		team_id: team,
		identity_id: "ada",
		role: "member",
		status: "active",
		...policy,
	});
	row(db, "project_recipients", {
		canonical_project_identity: PROJECT,
		recipient_kind: "team",
		recipient_id: team,
		status: "active",
		idempotency_key: "key",
		provenance: "test",
		policy_revision: "r1",
		migration_state: "user_managed",
		...stamps,
	});
	row(db, "project_scope_mappings", {
		workspace_identity: PROJECT,
		project_pattern: PROJECT,
		scope_id: "work",
		priority: 0,
		source: "user",
		...stamps,
	});
	return team;
}
