import Database from "better-sqlite3";

/**
 * Reuses compiled statements for very long SELECTs in tests. The coordinator checks its whole
 * authentication schema before each authentication statement, with one SELECT of tens of
 * kilobytes, and compiling it again each time took about a third of the coordinator tests' time.
 *
 * The check itself still runs every time. SQLite recompiles a statement by itself when the
 * schema has changed since it was compiled, so a reused one sees the same schema as a new one.
 */
const MIN_LENGTH = 8_000;
const INSTALLED = Symbol.for("codemem.test.statement-cache");
type Prepare = typeof Database.prototype.prepare;

export function installStatementCache(): void {
	const prototype = Database.prototype as typeof Database.prototype & { [INSTALLED]?: true };
	if (prototype[INSTALLED]) return;
	prototype[INSTALLED] = true;
	const prepare = prototype.prepare;
	const cache = new WeakMap<Database.Database, Map<string, Database.Statement>>();
	prototype.prepare = function cachedPrepare(this: Database.Database, sql: string) {
		if (typeof sql !== "string" || sql.length < MIN_LENGTH || !/^\s*SELECT\b/iu.test(sql)) {
			return prepare.call(this, sql);
		}
		const statements = cache.get(this) ?? new Map<string, Database.Statement>();
		cache.set(this, statements);
		const known = statements.get(sql);
		// An earlier caller can have bound it, changed its result form or still be reading it.
		if (known && this.open && !known.busy) return known.raw(false).pluck(false).expand(false);
		const statement = prepare.call(this, sql);
		statements.set(sql, statement);
		return statement;
	} as Prepare;
}
