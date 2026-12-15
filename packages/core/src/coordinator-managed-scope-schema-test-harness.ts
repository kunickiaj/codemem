import { expect } from "vitest";

export const MANAGED_TABLES = [
	"coordinator_managed_scopes",
	"coordinator_team_recovery_denials",
	"coordinator_preserved_scope_vetoes",
] as const;
const TABLE_NAMES = MANAGED_TABLES.map((table) => `'${table}'`).join(",");
const SCHEMA_OBJECTS = "SELECT name, type, sql FROM sqlite_schema";

export const MANAGED_DEFINITIONS_SQL = `${SCHEMA_OBJECTS}
 WHERE tbl_name IN (${TABLE_NAMES}) AND sql IS NOT NULL ORDER BY name`;
export const PRIOR_DEFINITIONS_SQL = `${SCHEMA_OBJECTS}
 WHERE tbl_name NOT IN (${TABLE_NAMES}, 'coordinator_managed_transfer_windows',
 'coordinator_managed_member_revocation_approvals', 'coordinator_managed_transfer_drains',
 'coordinator_managed_transfer_permits', 'd1_migrations', 'sqlite_sequence') ORDER BY name`;
export const EMPTY_STORAGE_QUERIES = MANAGED_TABLES.map((table) => `SELECT * FROM ${table}`);

export const SEED_PRIOR_ROWS = [
	"INSERT INTO groups (group_id, created_at) VALUES ('group-a', 'then'), ('group-b', 'then')",
	`INSERT INTO coordinator_team_group_bindings (team_id, group_id, bound_at, source)
	 VALUES ('team-a', 'group-a', 'then', 'admin')`,
	`INSERT INTO coordinator_teams (team_id, revision, device_mode, adopted_by_device_id, adopted_at)
	 VALUES ('team-a', 1, 'reviewed_allowlist', 'device-admin', 'then')`,
	`INSERT INTO coordinator_team_members (team_id, identity_id) VALUES ('team-a', 'identity-a')`,
	`INSERT INTO enrolled_devices (group_id, device_id, public_key, fingerprint, identity_id, created_at, key_id)
	 VALUES ('group-a', 'device-a', 'old-key', 'old-fingerprint', 'identity-a', 'then', '')`,
	`INSERT INTO coordinator_scopes (scope_id, label, coordinator_id, group_id, created_at, updated_at)
	 VALUES ('space-a', 'Space A', 'coord-a', 'group-a', 'then', 'then'),
	        ('space-b', 'Space B', 'coord-a', 'group-a', 'then', 'then')`,
	`INSERT INTO coordinator_scope_memberships (scope_id, device_id, coordinator_id, group_id, updated_at)
	 VALUES ('space-a', 'device-a', 'coord-a', 'group-a', 'then'),
	        ('space-b', 'device-a', 'coord-a', 'group-a', 'then')`,
];

const PRIOR_MEMBERSHIPS_SQL =
	"SELECT * FROM coordinator_scope_memberships ORDER BY scope_id, device_id";
export const PRIOR_ROWS_QUERIES = [
	PRIOR_DEFINITIONS_SQL,
	"SELECT * FROM groups ORDER BY group_id",
	"SELECT * FROM coordinator_team_group_bindings ORDER BY team_id",
	"SELECT * FROM coordinator_teams ORDER BY team_id",
	"SELECT * FROM coordinator_team_members ORDER BY team_id, identity_id",
	"SELECT * FROM enrolled_devices ORDER BY group_id, device_id",
	"SELECT * FROM coordinator_scopes ORDER BY scope_id",
	PRIOR_MEMBERSHIPS_SQL,
];

type RunBatch = (statements: readonly string[]) => Promise<unknown[][]>;
const evidence = "a".repeat(64);
const fingerprint = "b".repeat(64);
const marker = (scope: string, revision: number) => `INSERT INTO coordinator_managed_scopes
 (scope_id, coordinator_id, group_id, revision) VALUES ('${scope}', 'coord-a', 'group-a', ${revision})`;
const history = (device: string, digest: string) => `INSERT INTO coordinator_team_recovery_denials
 (coordinator_id, group_id, team_id, device_id, evidence_digest, original_key_fingerprint)
 VALUES ('coord-a', 'group-a', 'team-a', '${device}', '${digest}', '${fingerprint}')`;
const veto = (device: string, revision: number, group = "group-a") =>
	`INSERT INTO coordinator_preserved_scope_vetoes
	 (scope_id, coordinator_id, group_id, device_id, team_id, evidence_digest, preserved_at_revision)
	 VALUES ('space-a', 'coord-a', '${group}', '${device}', 'team-a', '${evidence}', ${revision})`;
const appliedVeto = veto("device-a", 1);
const expectedVeto = { scope_id: "space-a", device_id: "device-a", preserved_at_revision: 1 };
const findVetoes = `SELECT scope_id, device_id, preserved_at_revision FROM coordinator_preserved_scope_vetoes
 WHERE device_id = 'device-a' ORDER BY scope_id`;

export async function checkVetoConstraints(batch: RunBatch): Promise<void> {
	await expect(batch([marker("missing-space", 1)])).rejects.toThrow(/FOREIGN KEY constraint/u);
	for (const invalid of [0, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
		await expect(batch([marker("space-a", invalid)])).rejects.toThrow(/constraint|INTEGER/u);
	}
	await expect(batch([marker("space-a", 1), appliedVeto])).rejects.toThrow(
		/FOREIGN KEY constraint/u,
	);
	// A failed provenance write must leave no authority marker behind.
	expect(await batch(EMPTY_STORAGE_QUERIES)).toEqual([[], [], []]);

	await batch([marker("space-a", 1), history("device-a", evidence)]);
	await expect(batch([veto("other-device", 1)])).rejects.toThrow(/FOREIGN KEY constraint/u);
	await expect(batch([veto("device-a", 1, "group-b")])).rejects.toThrow(/FOREIGN KEY constraint/u);
	await expect(batch([veto("device-a", Number.MAX_SAFE_INTEGER + 1)])).rejects.toThrow(
		/CHECK constraint/u,
	);
	await expect(batch([history("device-a", "g".repeat(64))])).rejects.toThrow(/CHECK constraint/u);
	expect(await batch([findVetoes])).toEqual([[]]);
}

export async function checkVetoPersistence(batch: RunBatch): Promise<void> {
	const membership = await batch([PRIOR_MEMBERSHIPS_SQL]);
	await batch([appliedVeto, marker("space-b", 1)]);
	await batch([
		"UPDATE coordinator_managed_scopes SET revision = 2 WHERE scope_id = 'space-a'",
		"UPDATE coordinator_teams SET revision = 2 WHERE team_id = 'team-a'",
		"DELETE FROM coordinator_team_members WHERE team_id = 'team-a'",
		`UPDATE enrolled_devices SET public_key = 'new-key', fingerprint = 'new-fingerprint',
		 identity_id = 'identity-b' WHERE group_id = 'group-a' AND device_id = 'device-a'`,
	]);

	expect(await batch([findVetoes])).toEqual([[expectedVeto]]);
	await expect(batch([appliedVeto])).rejects.toThrow(/UNIQUE constraint/u);
	await expect(batch(["DELETE FROM coordinator_team_recovery_denials"])).rejects.toThrow(
		/FOREIGN KEY constraint/u,
	);
	const readHistory = "SELECT original_key_fingerprint FROM coordinator_team_recovery_denials";
	expect(await batch([readHistory])).toEqual([[{ original_key_fingerprint: fingerprint }]]);

	// Only the projection is removed by this simulated, separately reviewed lift.
	await batch([
		"DELETE FROM coordinator_preserved_scope_vetoes WHERE scope_id = 'space-a' AND device_id = 'device-a'",
	]);
	expect(await batch([findVetoes, readHistory, PRIOR_MEMBERSHIPS_SQL])).toEqual([
		[],
		[{ original_key_fingerprint: fingerprint }],
		membership[0],
	]);
}
