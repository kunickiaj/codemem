import type { Database } from "./db.js";
import { tableExists } from "./schema-lookups.js";
import { WRITER_STATEMENT_TABLE, WRITER_STATEMENT_TRIGGERS } from "./writer-statement-schema.js";

/*
 * The tables that say who wrote a received memory. Only the check of arriving
 * changes writes them, and it is off (memory-author-switch.ts).
 *
 * Triggers end a confirmation or a piece of evidence as soon as what it was given for changes.
 * They live in the store, so they also hold while an earlier codemem writes to it, and changing a
 * value back doesn't restore anything.
 */

/** Where a memory's metadata repeats text that readers fall back to. */
const METADATA_TEXT = [
	"subtitle",
	"narrative",
	"facts",
	"concepts",
	"files_read",
	"files_modified",
	"request",
	"request_original",
	"outcome",
	"plan",
	"completed",
	"learned",
	"investigated",
	"next",
	"next_steps",
	"notes",
	"summary",
	// An imported memory keeps its earlier metadata here, and readers fall back to all of it.
	"import_metadata",
];

/** The same, with the names and visibility that readers fall back to. */
const CERTIFIED_METADATA = [
	...METADATA_TEXT,
	"actor_id",
	"actor_display_name",
	"origin_device_id",
	"origin_source",
	"visibility",
	"workspace_id",
	"workspace_kind",
	"trust_state",
];

const CERTIFIED_COLUMNS = [
	"import_key",
	"scope_id",
	"title",
	"subtitle",
	"body_text",
	"narrative",
	"tags_text",
	"facts",
	"concepts",
	"files_read",
	"files_modified",
	"actor_id",
	"actor_display_name",
	"origin_device_id",
	"origin_source",
	"visibility",
	"workspace_id",
	"workspace_kind",
	"trust_state",
];

const metadataFields = (row: string, keys: readonly string[]) =>
	`json_each(CASE WHEN json_valid(${row}.metadata_json) THEN ${row}.metadata_json END)
		WHERE key IN (${keys.map((key) => `'${key}'`).join(", ")})`;

/**
 * SQL for everything that evidence covers in the `memory_items` row under this alias: its place,
 * text, attribution and visibility. It leaves out versions, activity and local bookkeeping. A
 * metadata key that occurs twice counts twice, because readers differ in which one they take.
 */
export function certifiedContentSql(row: string, metadataKeys = CERTIFIED_METADATA): string {
	const metadata = `(SELECT json_group_array(json_array(key, type, value)) FROM (
		SELECT key, type, value FROM ${metadataFields(row, metadataKeys)} ORDER BY key, id))`;
	const columns = CERTIFIED_COLUMNS.map((column) => `${row}.${column}`);
	return `json_array(${[...columns, metadata].join(", ")})`;
}

/** Every character that JavaScript's `trim` removes in ASCII. SQLite's own removes only spaces. */
const SPACES = "char(9, 10, 11, 12, 13, 32)";

/**
 * SQL for whether the `memory_items` row under this alias is a blank placeholder: an inactive copy
 * without any text, which keeps a deletion's version and proves nothing about who wrote a memory.
 * The kind as its only tag doesn't count, because sync adds that by itself.
 */
export function blankPlaceholderSql(row: string): string {
	const text = ["title", "subtitle", "body_text", "narrative"];
	const lists = ["facts", "concepts", "files_read", "files_modified"];
	const trimmed = (sql: string) => `trim(COALESCE(${sql}, ''), ${SPACES})`;
	return `(COALESCE(${row}.active, 1) = 0
		AND ${text.map((column) => `${trimmed(`${row}.${column}`)} = ''`).join(" AND ")}
		AND ${lists.map((column) => `${trimmed(`${row}.${column}`)} IN ('', '[]', 'null')`).join(" AND ")}
		AND ${trimmed(`${row}.tags_text`)} IN ('', ${row}.kind)
		AND NOT EXISTS (SELECT 1 FROM ${metadataFields(row, METADATA_TEXT)}
			AND NOT (type = 'null' OR (type = 'text' AND ${trimmed("value")} = '')
				OR (type IN ('array', 'object') AND value IN ('[]', '{}')))))`;
}

const TABLES = `
	CREATE TABLE IF NOT EXISTS memory_author_keys (
		device_id TEXT PRIMARY KEY NOT NULL,
		public_key TEXT NOT NULL,
		fingerprint TEXT NOT NULL,
		-- paired: a person paired this key here. coordinator: only a coordinator supplied it.
		-- approved: a person approved the change to this key here.
		source TEXT NOT NULL CHECK (source IN ('paired', 'coordinator', 'approved')),
		accepted_at TEXT NOT NULL
	) STRICT;
	CREATE TABLE IF NOT EXISTS own_device_grants (
		device_id TEXT PRIMARY KEY NOT NULL,
		identity_id TEXT NOT NULL,
		-- How often this device had switched its own Identity. A later switch ends the grant.
		identity_generation INTEGER NOT NULL,
		assignment_version INTEGER NOT NULL,
		fingerprint TEXT NOT NULL,
		pairing_instance_id TEXT NOT NULL,
		confirmed_at TEXT NOT NULL
	) STRICT;
	CREATE TABLE IF NOT EXISTS received_memory_evidence (
		copy_id TEXT PRIMARY KEY NOT NULL,
		kind TEXT NOT NULL CHECK (kind IN ('creator', 'own_device', 'provisional')),
		-- Empty for provisional evidence, which proves no creator.
		creator_device_id TEXT,
		creator_fingerprint TEXT,
		voucher_device_id TEXT NOT NULL,
		voucher_fingerprint TEXT NOT NULL,
		pairing_instance_id TEXT NOT NULL,
		-- The copy's stay in its Space, as memory_copy_placements names it. Empty without one.
		placement_id TEXT,
		rev INTEGER NOT NULL,
		updated_at TEXT NOT NULL,
		content_digest TEXT NOT NULL,
		recorded_at TEXT NOT NULL,
		CHECK ((kind = 'provisional') = (creator_device_id IS NULL))
	) STRICT;
	CREATE TABLE IF NOT EXISTS refused_memory_text (
		peer_device_id TEXT NOT NULL,
		scope_id TEXT NOT NULL,
		-- Empty in the one row per peer and Space that counts all refusals.
		entity_id TEXT NOT NULL,
		clock_rev INTEGER NOT NULL,
		clock_updated_at TEXT NOT NULL,
		clock_device_id TEXT NOT NULL,
		reason TEXT NOT NULL,
		refusals INTEGER NOT NULL DEFAULT 1,
		refused_at TEXT NOT NULL,
		PRIMARY KEY (peer_device_id, scope_id, entity_id, clock_rev, clock_updated_at, clock_device_id)
	) STRICT, WITHOUT ROWID;
	CREATE TABLE IF NOT EXISTS authorship_recovery (
		peer_device_id TEXT NOT NULL,
		pairing_instance_id TEXT NOT NULL,
		-- Empty until the request is split into the Spaces shared with the peer.
		scope_id TEXT NOT NULL,
		cause TEXT NOT NULL CHECK (cause IN ('device_confirmed', 'key_approved')),
		next_page TEXT,
		requested_at TEXT NOT NULL,
		finished_at TEXT,
		PRIMARY KEY (peer_device_id, pairing_instance_id, scope_id)
	) STRICT, WITHOUT ROWID;
`;

/*
 * Replacing a row deletes the old one without running its delete triggers. So a new row also ends
 * what was given for an earlier row of the same device, or of the same memory number.
 */

const GRANT_TRIGGERS = `
	CREATE TRIGGER IF NOT EXISTS own_device_grants_end_new_pairing AFTER INSERT ON sync_peers
	BEGIN DELETE FROM own_device_grants WHERE device_id = NEW.peer_device_id; END;
	CREATE TRIGGER IF NOT EXISTS own_device_grants_end_new_assignment
	AFTER INSERT ON identity_devices
	BEGIN DELETE FROM own_device_grants WHERE device_id = NEW.device_id; END;
	CREATE TRIGGER IF NOT EXISTS own_device_grants_end_pairing
	AFTER UPDATE OF pinned_fingerprint, public_key, pairing_instance_id ON sync_peers
	WHEN OLD.pinned_fingerprint IS NOT NEW.pinned_fingerprint
		OR OLD.public_key IS NOT NEW.public_key
		OR OLD.pairing_instance_id IS NOT NEW.pairing_instance_id
	BEGIN DELETE FROM own_device_grants WHERE device_id = NEW.peer_device_id; END;
	CREATE TRIGGER IF NOT EXISTS own_device_grants_end_unpaired AFTER DELETE ON sync_peers
	BEGIN DELETE FROM own_device_grants WHERE device_id = OLD.peer_device_id; END;
	CREATE TRIGGER IF NOT EXISTS own_device_grants_end_assignment
	AFTER UPDATE OF identity_id, status, assignment_version ON identity_devices
	WHEN OLD.identity_id IS NOT NEW.identity_id
		OR OLD.status IS NOT NEW.status
		OR OLD.assignment_version IS NOT NEW.assignment_version
	BEGIN DELETE FROM own_device_grants WHERE device_id = NEW.device_id; END;
	CREATE TRIGGER IF NOT EXISTS own_device_grants_end_unassigned AFTER DELETE ON identity_devices
	BEGIN DELETE FROM own_device_grants WHERE device_id = OLD.device_id; END;
`;

/** Ends evidence when what it covers changes. */
const contentTrigger = (create: string, metadataKeys: string[]) => `
	${create}received_memory_evidence_end
	AFTER UPDATE OF ${[...CERTIFIED_COLUMNS, "metadata_json"].join(", ")} ON memory_items
	WHEN EXISTS (SELECT 1 FROM memory_copy_identities AS copy
			JOIN received_memory_evidence USING (copy_id) WHERE copy.memory_id = NEW.id)
		AND ${certifiedContentSql("OLD", metadataKeys)} IS NOT ${certifiedContentSql("NEW", metadataKeys)}
	BEGIN
		DELETE FROM received_memory_evidence WHERE copy_id =
			(SELECT copy_id FROM memory_copy_identities WHERE memory_id = NEW.id);
	END;
`;

/** The keys step 44's trigger compares. Step 45 adds the one it left out. */
const STEP_44_METADATA = CERTIFIED_METADATA.filter((key) => key !== "request_original");

/** The evidence triggers but the one that compares a copy's content. */
const EVIDENCE_COPY_TRIGGERS = `
	CREATE TRIGGER IF NOT EXISTS received_memory_evidence_end_replaced
	AFTER INSERT ON memory_items
	WHEN EXISTS (SELECT 1 FROM memory_copy_identities WHERE memory_id = NEW.id)
	BEGIN
		DELETE FROM received_memory_evidence WHERE copy_id =
			(SELECT copy_id FROM memory_copy_identities WHERE memory_id = NEW.id);
	END;
	CREATE TRIGGER IF NOT EXISTS received_memory_evidence_end_new_placement
	AFTER INSERT ON memory_copy_placements
	BEGIN DELETE FROM received_memory_evidence
		WHERE copy_id = NEW.copy_id AND placement_id IS NOT NEW.placement_id; END;
	CREATE TRIGGER IF NOT EXISTS received_memory_evidence_end_other_placement
	AFTER UPDATE OF copy_id, placement_id ON memory_copy_placements
	WHEN OLD.copy_id IS NOT NEW.copy_id OR OLD.placement_id IS NOT NEW.placement_id
	BEGIN DELETE FROM received_memory_evidence WHERE copy_id IN (OLD.copy_id, NEW.copy_id); END;
	CREATE TRIGGER IF NOT EXISTS received_memory_evidence_end_placement
	AFTER DELETE ON memory_copy_placements
	BEGIN DELETE FROM received_memory_evidence WHERE copy_id = OLD.copy_id; END;
	CREATE TRIGGER IF NOT EXISTS received_memory_evidence_forget
	AFTER DELETE ON memory_copy_identities
	BEGIN DELETE FROM received_memory_evidence WHERE copy_id = OLD.copy_id; END;
`;

const EVIDENCE_TRIGGERS = `${EVIDENCE_COPY_TRIGGERS}
${contentTrigger("CREATE TRIGGER IF NOT EXISTS ", STEP_44_METADATA)}`;

/*
 * The person IDs that a received memory named, while others or none are stored with it
 * (sent-memory-person.ts). An imported copy can have a row that says only that its person is
 * unknown. A row goes when its copy does. Losing the table loses what the copies
 * named, so it can't be put back empty.
 */
const SENT_PERSON_TABLE = `
	CREATE TABLE IF NOT EXISTS sent_memory_persons (
		copy_id TEXT PRIMARY KEY NOT NULL,
		actor_id TEXT,
		metadata_actor_id TEXT,
		unknown INTEGER NOT NULL DEFAULT 0 CHECK (unknown IN (0, 1))
	) STRICT, WITHOUT ROWID;
`;

const SENT_PERSON_TRIGGERS = `
	CREATE TRIGGER IF NOT EXISTS sent_memory_persons_forget
	AFTER DELETE ON memory_copy_identities
	BEGIN DELETE FROM sent_memory_persons WHERE copy_id = OLD.copy_id; END;
`;

/** Each trigger in this SQL, after the table it watches. */
const triggersIn = (sql: string) =>
	[...sql.matchAll(/CREATE TRIGGER IF NOT EXISTS (\w+)\s[\s\S]*?\sON (\w+)/g)].map(
		([, name, table]) => `${table}.${name}`,
	);

/** The triggers, as `table.name`, that are not on their table now. */
function missingFrom(db: Database, expected: readonly string[]): string[] {
	const present = new Set(
		db
			.prepare("SELECT tbl_name || '.' || name FROM sqlite_schema WHERE type = 'trigger'")
			.pluck()
			.all() as string[],
	);
	return expected.filter((trigger) => !present.has(trigger));
}

/** Whether every trigger that ends a confirmation is there. Without one, no confirmation counts. */
export function ownDeviceGrantTriggersPresent(db: Database): boolean {
	return missingFrom(db, triggersIn(GRANT_TRIGGERS)).length === 0;
}

/** SQL for the same, to read along with a confirmation. */
export function ownDeviceGrantTriggersPresentSql(): string {
	return triggersPresentSql(GRANT_TRIGGERS);
}

/** SQL for whether every trigger that ends a piece of evidence is there, to read along with it. */
export function evidenceTriggersPresentSql(): string {
	return triggersPresentSql(EVIDENCE_TRIGGERS);
}

/** SQL for whether the trigger that removes what a received memory named is there. */
export function sentPersonRecordPresentSql(): string {
	return `(${triggersPresentSql(SENT_PERSON_TRIGGERS)})`;
}

/** One statement with the read it guards, so no other connection can drop a trigger in between. */
function triggersPresentSql(sql: string): string {
	const triggers = triggersIn(sql);
	return `(SELECT COUNT(*) FROM sqlite_schema WHERE type = 'trigger'
		AND tbl_name || '.' || name IN (${triggers.map((trigger) => `'${trigger}'`).join(", ")})) = ${triggers.length}`;
}

/** Each kind of record with its table and the triggers that end it, as they are defined now. */
export const AUTHOR_RECORD_FAMILIES = [
	{ name: "confirmations", table: "own_device_grants", sql: GRANT_TRIGGERS },
	{
		name: "evidence",
		table: "received_memory_evidence",
		sql: `${EVIDENCE_COPY_TRIGGERS}
${contentTrigger("CREATE TRIGGER IF NOT EXISTS ", CERTIFIED_METADATA)}`,
	},
	{ name: "statements", table: "memory_writer_statements", sql: WRITER_STATEMENT_TRIGGERS },
] as const;

export type AuthorRecordFamily = (typeof AUTHOR_RECORD_FAMILIES)[number];

/** The tables the triggers are on. */
export const AUTHOR_WATCHED_TABLES = [
	...new Set(triggersIn(`${GRANT_TRIGGERS}${EVIDENCE_TRIGGERS}`).map((name) => name.split(".")[0])),
] as string[];

/** Creates the tables of the record families that are gone, empty. */
export function createMissingAuthorTables(db: Database): void {
	db.exec(TABLES);
	// Before step 48 the table is that step's to add, together with its triggers.
	if (ranStep(db, 48)) db.exec(WRITER_STATEMENT_TABLE);
}

/** Ends every record of a family and puts all its triggers back. */
export function rebuildAuthorRecordFamily(db: Database, { table, sql }: AuthorRecordFamily): void {
	if (!db.inTransaction) throw new Error("memory_author_transaction_required");
	db.prepare(`DELETE FROM main.${table}`).run();
	// A record that stayed would count again once the triggers are back.
	if (db.prepare(`SELECT 1 FROM main.${table} LIMIT 1`).get())
		throw new Error(`memory_author_repair_rows_left: ${table}`);
	for (const trigger of triggersIn(sql))
		db.exec(`DROP TRIGGER IF EXISTS main.${trigger.split(".")[1]}`);
	// Plain, so that it fails over a trigger of the same name, and in `main`, so that no temporary
	// table of the same name takes it.
	db.exec(sql.replaceAll("CREATE TRIGGER IF NOT EXISTS ", "CREATE TRIGGER main."));
}

export const SENT_PERSON_TRIGGER = triggersIn(SENT_PERSON_TRIGGERS)[0] as string;

/**
 * Puts the trigger back that removes what a deleted copy named. The rows of other copies stay,
 * because they hold memories back and nothing changed them while it was gone.
 */
export function restoreSentPersonTrigger(db: Database, missing: readonly string[]): void {
	if (!missing.includes(SENT_PERSON_TRIGGER)) return;
	db.exec(
		"DELETE FROM main.sent_memory_persons WHERE copy_id NOT IN (SELECT copy_id FROM main.memory_copy_identities)",
	);
	db.exec("DROP TRIGGER IF EXISTS main.sent_memory_persons_forget");
	db.exec(SENT_PERSON_TRIGGERS.replace("CREATE TRIGGER IF NOT EXISTS ", "CREATE TRIGGER main."));
}

/** Tables whose content only this store had, with what losing each means. */
const IRREPLACEABLE: Record<string, string> = {
	memory_author_keys:
		"The record of accepted device keys is gone, which can't be repaired without forgetting those keys.",
	sent_memory_persons:
		"The record of who received memories named is gone, which can't be repaired. Without it, received memories aren't sent on to other devices.",
};

const STATEMENT_PARTS = ["memory_writer_statements", ...triggersIn(WRITER_STATEMENT_TRIGGERS)];

/** Whether a missing table or trigger is one of the stored writer statements. */
export function isWriterStatementPart(name: string): boolean {
	return STATEMENT_PARTS.includes(name);
}

/** The missing tables that a repair can't put back. */
export function irreplaceableTables(missing: readonly string[]): string[] {
	return missing.filter((name) => name in IRREPLACEABLE);
}

/**
 * The path as one argument of a command line, read the same by POSIX shells and fish: a quote or a
 * backslash goes outside the quotes, escaped. Windows paths can't hold a double quote.
 */
function quotedPath(path: string): string {
	if (process.platform === "win32") return `"${path}"`;
	return `'${path.replaceAll(/['\\]/g, "'\\$&'")}'`;
}

export function authorRepairCommand(storePath: string): string {
	return `codemem maintenance database repair-triggers --db-path ${quotedPath(storePath)}`;
}

/** The way on from a store that can't be repaired: its memories, in a new database. */
export function exportToNewStoreAdvice(storePath: string): string {
	return `Export your memories with \`codemem memory export --all-projects <file> --db-path ${quotedPath(storePath)}\`, import them with \`codemem memory import <file> --db-path <new database file>\`, then point codemem at the new file with CODEMEM_DB.`;
}

/** What the repair deletes for these losses, as sentences of the advice. */
function removedByRepair(missing: readonly string[]): string {
	const records = missing.some(
		(name) => name !== SENT_PERSON_TRIGGER && !isWriterStatementPart(name),
	);
	const statements = missing.some(isWriterStatementPart);
	return [
		records
			? " It removes any device confirmations or received-memory records that stopped counting when the trigger was lost."
			: "",
		statements ? " It removes the kept statements of who wrote received memories." : "",
	].join("");
}

/** What a person can do about a store that lost one of these triggers or tables. */
export function authorRepairAdvice(missing: readonly string[], storePath: string): string {
	const lost = irreplaceableTables(missing).map((table) => IRREPLACEABLE[table]);
	if (lost.length > 0) return `${lost.join(" ")} ${exportToNewStoreAdvice(storePath)}`;
	return `Run \`${authorRepairCommand(storePath)}\`, then start codemem again.${removedByRepair(missing)} Memories and pairings are kept.`;
}

/** What status and doctor say about a store that lost one of these triggers or tables. */
export function authorTriggerWarning(missing: readonly string[], storePath: string): string {
	const advice = authorRepairAdvice(missing, storePath);
	// The advice already says what such a loss means.
	if (irreplaceableTables(missing).length > 0) return advice;
	const effects = [
		...(missing.some((name) => name !== SENT_PERSON_TRIGGER && !isWriterStatementPart(name))
			? ["some device confirmations and records about received memories don't count"]
			: []),
		...(missing.some(isWriterStatementPart)
			? ["writers' statements about received memories may be out of date"]
			: []),
		...(missing.includes(SENT_PERSON_TRIGGER)
			? ["received memories aren't sent on to other devices"]
			: []),
	];
	return `The database is missing something codemem added, so ${effects.join(", and ")}. ${advice}`;
}

/** Whether the store recorded the step that added these tables and triggers. */
function ranStep(db: Database, id: number): boolean {
	if (!tableExists(db, "schema_migrations")) return false;
	return db.prepare("SELECT 1 FROM schema_migrations WHERE id = ?").get(id) !== undefined;
}

/**
 * The triggers that end a confirmation or a piece of evidence, and the tables of that step, that are
 * gone. A later step or repair that rebuilds a table loses them, and the step that added them doesn't
 * run again. A store from before that step is not checked.
 */
export function missingMemoryAuthorTriggers(db: Database): string[] {
	if (!ranStep(db, 44)) return [];
	let tableSql = TABLES;
	let triggerSql = `${GRANT_TRIGGERS}${EVIDENCE_TRIGGERS}`;
	if (ranStep(db, 46)) {
		tableSql += SENT_PERSON_TABLE;
		triggerSql += SENT_PERSON_TRIGGERS;
	}
	if (ranStep(db, 48)) {
		tableSql += WRITER_STATEMENT_TABLE;
		triggerSql += WRITER_STATEMENT_TRIGGERS;
	}
	const tables = [...tableSql.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g)].map(
		([, name]) => name,
	);
	return [
		...tables.filter((table): table is string => !!table && !tableExists(db, table)),
		...missingFrom(db, triggersIn(triggerSql)),
	];
}

/** For the end of a run that changed the schema, so that a change that drops one is noticed. */
export function assertMemoryAuthorTriggers(db: Database, { removedByUpgrade = false } = {}): void {
	const missing = missingMemoryAuthorTriggers(db);
	if (missing.length === 0) return;
	const next = removedByUpgrade
		? "This upgrade removed them, so it was undone. Keep using your previous codemem version and report this."
		: authorRepairAdvice(missing, db.name);
	throw new Error(`memory_author_triggers_missing: ${missing.join(", ")}. ${next}`);
}

/**
 * Replaces the trigger that compares a copy's content, so that a store which ran the step before
 * `request_original` was listed ends with the trigger of a new store. It fails when the trigger is
 * gone, because putting it back would hide that.
 */
export function replaceEvidenceContentTrigger(db: Database): void {
	const trigger = "memory_items.received_memory_evidence_end";
	if (missingFrom(db, [trigger]).length > 0)
		throw new Error(`memory_author_triggers_missing: ${trigger}`);
	// Both name their schema, because a temporary trigger or table of the same name comes first.
	db.exec("DROP TRIGGER main.received_memory_evidence_end");
	db.exec(contentTrigger("CREATE TRIGGER main.", CERTIFIED_METADATA));
}

/** Adds the table and trigger for what a received memory named, empty. */
export function addSentPersonSchema(db: Database): void {
	db.exec(SENT_PERSON_TABLE);
	db.exec(SENT_PERSON_TRIGGERS);
}

/** Adds the tables and triggers, all empty. Running it again changes nothing. */
export function addMemoryAuthorSchema(db: Database): void {
	db.exec(TABLES);
	db.exec(GRANT_TRIGGERS);
	db.exec(EVIDENCE_TRIGGERS);
}
