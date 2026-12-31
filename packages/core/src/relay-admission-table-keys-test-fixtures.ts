/**
 * Primary keys of the WITHOUT ROWID tables from coordinator migrations 0041
 * and 0042 (relay admission) and 0043 (headless account linking), and from the
 * account-management extension.
 * Whole-database snapshots order these tables by key,
 * because they have no rowid. Core owns this map so core tests never import the
 * worker package; the worker test helper re-exports it.
 *
 * Keep this file free of imports: the worker's native Node tests load it directly
 * with type stripping.
 */
export const RELAY_ADMISSION_TABLE_KEYS: Readonly<Record<string, readonly string[]>> = {
	relay_admission_authority_policy: ["authority_id"],
	relay_admission_audiences: ["authority_id", "audience_id"],
	relay_admission_realms: ["authority_id", "group_id"],
	relay_admission_readiness: ["authority_id", "scope", "group_id"],
	admission_budget_allocations: ["authority_id", "pool", "audience_id", "group_id"],
	admission_budget_buckets: ["authority_id", "pool", "audience_id", "group_id", "device_id"],
	coordinator_headless_link_code_limits: ["coordinator_id", "scope", "key_hash"],
	coordinator_headless_link_provenance: ["coordinator_id", "link_id"],
	coordinator_auth_account_connection_orders: ["coordinator_id"],
};

// Keep rowid ordering for ordinary tables, including those with a separate primary key.
const SNAPSHOT_PRIMARY_KEY_SQL = `
	SELECT name FROM pragma_table_info(?, 'main')
	WHERE pk > 0 AND EXISTS (
		SELECT 1 FROM pragma_table_list(?) WHERE schema = 'main' AND wr = 1
	)
	ORDER BY pk`;
type KeyColumn = { name: string };

export function sqliteSnapshotKeyColumns(
	db: { prepare(sql: string): { all(...params: string[]): unknown[] } },
	table: string,
): readonly string[] {
	const known = RELAY_ADMISSION_TABLE_KEYS[table];
	if (known) return known;
	const columns = db.prepare(SNAPSHOT_PRIMARY_KEY_SQL).all(table, table) as KeyColumn[];
	return columns.map(({ name }) => name);
}

export async function d1SnapshotKeyColumns(
	db: {
		prepare(sql: string): {
			bind(...params: string[]): { all<T>(): Promise<{ results: T[] }> };
		};
	},
	table: string,
): Promise<readonly string[]> {
	const known = RELAY_ADMISSION_TABLE_KEYS[table];
	if (known) return known;
	const { results } = await db
		.prepare(SNAPSHOT_PRIMARY_KEY_SQL)
		.bind(table, table)
		.all<KeyColumn>();
	return results.map(({ name }) => name);
}

export function snapshotOrderBy(columns: readonly string[]): string {
	return columns.length
		? columns.map((name) => `"${name.replaceAll('"', '""')}"`).join(", ")
		: "rowid";
}
