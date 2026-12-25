/**
 * The compiled form of a fixed read query, kept for as long as its connection.
 *
 * Every read of memories first works out what the device may see and what it owns. That
 * takes about ten small queries, and each one used to be compiled again on every read.
 * One learning request can ask a few hundred times, and compiling then cost more than
 * running the queries: in `learning-automatic.eval.test.ts`, 19,000 compilations of one
 * query took 5.3 seconds.
 *
 * Use it only for a query that runs with `get` or `all` straight away. A caller must not
 * change the statement with `pluck`, `raw`, `expand`, `safeIntegers` or `bind`, because
 * the next caller gets the same statement.
 *
 * The data is read fresh each time: only compiling is skipped. SQLite compiles a statement
 * again by itself when the schema has changed since.
 */
import type { Database, Statement } from "better-sqlite3";

const byConnection = new WeakMap<Database, Map<string, Statement>>();

export function compiledRead(db: Database, sql: string): Statement {
	let statements = byConnection.get(db);
	if (!statements) {
		statements = new Map();
		byConnection.set(db, statements);
	}
	const known = statements.get(sql);
	// A statement that is still being iterated can't be run again.
	if (known && !known.busy) return known;
	const statement = db.prepare(sql);
	statements.set(sql, statement);
	return statement;
}
