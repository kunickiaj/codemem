import type { AuthLinkStatement } from "./coordinator-auth-link.js";

/** Tables that one migration adds, and how to tell whether they are installed as it wrote them. */
export interface GuardedStorage {
	migration: string;
	/** SQL that is true when every object matches its definition. */
	present: string;
	/** Lowercase names of every object the migration installs. */
	objects: readonly string[];
	/** Lowercase names of its tables. */
	tables: readonly string[];
}

export interface StorageLayoutOptions {
	/** SQLite connections can shadow a main table with a temporary object. D1 has none. */
	checkTemp?: true;
}

const list = (names: readonly string[]) =>
	`(${names.map((name) => `'${name.replaceAll("'", "''")}'`).join(", ")})`;

/**
 * `present`, `absent` (no object of the migration exists), `ledger` (the same, on a database
 * that records its D1 migrations) or `invalid`. A colliding view, index or trigger is evidence
 * of broken storage, even if no table exists.
 */
export function storageLayoutSql(
	storage: GuardedStorage,
	options: StorageLayoutOptions = {},
): string {
	const named = `lower(name) IN ${list(storage.objects)} OR lower(tbl_name) IN ${list(storage.tables)}`;
	const tempCollision = options.checkTemp
		? `WHEN EXISTS (SELECT 1 FROM temp.sqlite_schema WHERE ${named}) THEN 'invalid'`
		: "";
	return `SELECT CASE ${tempCollision}
	 WHEN ${storage.present} THEN 'present'
	 WHEN EXISTS (SELECT 1 FROM main.sqlite_schema WHERE ${named}) THEN 'invalid'
	 WHEN EXISTS (SELECT 1 FROM main.sqlite_schema WHERE lower(name) = 'd1_migrations'
	  AND (type != 'table' OR name != 'd1_migrations')) THEN 'invalid'
	 WHEN EXISTS (SELECT 1 FROM main.sqlite_schema WHERE name = 'd1_migrations') THEN 'ledger'
	 ELSE 'absent' END AS storage`;
}

/**
 * The verdict query for the layout that was read, or null when that layout can't be used.
 *
 * A query for absent storage must not mention its tables: SQLite resolves table names even in
 * untaken CASE branches. The chosen query checks the layout again, so a migration that runs
 * between reading the layout and the write answers `invalid` instead of `whenAbsent`.
 */
export function storageVerdict(
	storage: GuardedStorage,
	layout: unknown,
	verdict: { whenAbsent: string; whenPresent: AuthLinkStatement },
	options: StorageLayoutOptions = {},
): AuthLinkStatement | null {
	const current = `(${storageLayoutSql(storage, options)})`;
	const { whenAbsent, whenPresent } = verdict;
	if (layout === "absent")
		return {
			sql: `SELECT CASE WHEN ${current} = 'absent' THEN '${whenAbsent}' ELSE 'invalid' END AS verdict`,
			values: [],
		};
	if (layout === "ledger")
		return {
			sql: `SELECT CASE WHEN ${current} = 'ledger' AND NOT EXISTS (
			 SELECT 1 FROM main.d1_migrations WHERE name = ?
			) THEN '${whenAbsent}' ELSE 'invalid' END AS verdict`,
			values: [storage.migration],
		};
	if (layout !== "present") return null;
	return {
		sql: `SELECT CASE WHEN ${current} != 'present' THEN 'invalid' ELSE ${whenPresent.sql} END AS verdict`,
		values: whenPresent.values,
	};
}
