/**
 * Whether a table or a column exists, remembered per connection.
 *
 * Code that still supports older stores asks this before it reads a table, and read paths
 * ask it many times over. One prompt pack asked about 5,400 times for a table and 2,600
 * times for a column. Each question compiled and ran a statement, about 85 ms per pack.
 *
 * The answers are kept until the schema changes. SQLite counts schema changes in
 * `PRAGMA schema_version`, whichever connection or process makes them, so every lookup
 * reads that counter, which takes under a microsecond, and forgets the answers when it has
 * moved.
 *
 * No answers are kept past a transaction. A rolled-back schema change puts the counter back, and
 * the next change then brings it to the value the rolled-back answers were stored under. Inside a
 * transaction, answers are remembered only for the length of one `rememberingSchemaLookups` call,
 * and only while the counter reads what it read when that call began. That value means the schema
 * of that moment, because the counter can only return to it when every later change was undone.
 */
import type { Database, Statement } from "better-sqlite3";

interface SchemaLookups {
	schemaVersion: number;
	readSchemaVersion: Statement<[], number>;
	answers: Map<string, boolean>;
}

const lookupsByConnection = new WeakMap<Database, SchemaLookups>();
/** Set while `rememberingSchemaLookups` runs: answers for the schema it began with. */
const lookupsForThisCall = new WeakMap<Database, SchemaLookups>();

function emptyLookups(db: Database): SchemaLookups {
	return {
		schemaVersion: -1,
		readSchemaVersion: db.prepare<[], number>("PRAGMA schema_version").pluck(),
		answers: new Map(),
	};
}

/**
 * Runs `work`, and asks each table or column question once inside its transactions. Applying
 * received changes asks the same ones for every change.
 *
 * `work` must not yield, and must not roll back a transaction or savepoint that its caller opened,
 * because the schema it began with could then be gone while the counter reads the same again.
 */
export function rememberingSchemaLookups<T>(db: Database, work: () => T): T {
	if (lookupsForThisCall.has(db)) return work();
	const lookups = emptyLookups(db);
	lookups.schemaVersion = Number(lookups.readSchemaVersion.get());
	lookupsForThisCall.set(db, lookups);
	try {
		return work();
	} finally {
		lookupsForThisCall.delete(db);
	}
}

// Only the compiled query survives a transaction. Each get reads the current snapshot.
function transactionLookup(sql: string) {
	const statements = new WeakMap<Database, Statement>();
	return (db: Database) => {
		if (!db.inTransaction) return db.prepare(sql);
		let statement = statements.get(db);
		if (!statement) {
			statement = db.prepare(sql);
			statements.set(db, statement);
		}
		return statement;
	};
}

const tableQuery = transactionLookup(
	"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
);
const columnQuery = transactionLookup("SELECT 1 FROM pragma_table_info(?) WHERE name = ? LIMIT 1");

/** The answers that hold for the schema as it is now, or null when none may be kept. */
function currentAnswers(db: Database): Map<string, boolean> | null {
	if (db.inTransaction) {
		const scoped = lookupsForThisCall.get(db);
		if (!scoped || Number(scoped.readSchemaVersion.get()) !== scoped.schemaVersion) return null;
		return scoped.answers;
	}
	let lookups = lookupsByConnection.get(db);
	if (!lookups) {
		lookups = emptyLookups(db);
		lookupsByConnection.set(db, lookups);
	}
	const schemaVersion = Number(lookups.readSchemaVersion.get());
	if (schemaVersion !== lookups.schemaVersion) {
		lookups.answers.clear();
		lookups.schemaVersion = schemaVersion;
	}
	return lookups.answers;
}

function remembered(db: Database, key: string, read: () => boolean): boolean {
	const answers = currentAnswers(db);
	if (!answers) return read();
	const known = answers.get(key);
	if (known !== undefined) return known;
	const answer = read();
	answers.set(key, answer);
	return answer;
}

/** Check if a table exists in the database. */
export function tableExists(db: Database, table: string): boolean {
	return remembered(db, JSON.stringify([table]), () => tableQuery(db).get(table) !== undefined);
}

/** Check if an index or trigger with this name exists. */
export function schemaObjectExists(db: Database, type: "index" | "trigger", name: string): boolean {
	return remembered(
		db,
		// Three parts, so a key never matches a table or column lookup.
		JSON.stringify(["sqlite_master", type, name]),
		() =>
			db.prepare("SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?").get(type, name) !==
			undefined,
	);
}

/** Check if a column exists in a table. */
export function columnExists(db: Database, table: string, column: string): boolean {
	if (!tableExists(db, table)) return false;
	return remembered(
		db,
		JSON.stringify([table, column]),
		() => columnQuery(db).get(table, column) !== undefined,
	);
}
