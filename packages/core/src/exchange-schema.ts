import type { Database } from "./db.js";
import { columnExists } from "./schema-lookups.js";

/*
 * Tables for the sync exchange that will replace today's direct and relay passes. Nothing outside
 * tests reads or writes positions yet.
 *
 * The triggers find out that an earlier codemem synced this store after the exchange had run here.
 * Such a version moves and clears only its own positions, so the exchange's could then skip changes.
 * They do nothing before the exchange's first run, and they also run when an earlier release writes.
 */

/**
 * Everything that an earlier release writes when received copies have to be read again. Its other
 * progress isn't watched: a page of a merged snapshot only adds copies or replaces them at once.
 */
const WATCHED = [
	{ table: "replication_cursors_v2", only: null },
	{ table: "sync_reset_state_v2", only: null },
	// The one row that counts answers about devices (device-answers.ts).
	{
		table: "authorship_recovery",
		only: "peer_device_id = '' AND ROW.pairing_instance_id = '' AND ROW.scope_id = ''",
	},
];

const TRIGGERS = WATCHED.flatMap(({ table, only }) =>
	(["INSERT", "UPDATE", "DELETE"] as const).map((event) => ({
		name: `exchange_sees_${table}_${event.toLowerCase()}`,
		event,
		table,
		when: only && `WHEN ROW.${only}`.replaceAll("ROW", event === "DELETE" ? "OLD" : "NEW"),
	})),
);

/** Creates the triggers that are missing. */
export function addExchangeTriggers(db: Database): void {
	for (const { name, event, table, when } of TRIGGERS)
		db.exec(`CREATE TRIGGER IF NOT EXISTS ${name} AFTER ${event} ON ${table} ${when ?? ""}
			BEGIN
				UPDATE exchange_log SET older_wrote_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
				WHERE started_at IS NOT NULL AND own_write = 0 AND older_wrote_at IS NULL;
			END`);
}

/** SQL that is true while all triggers exist. Without one of them, nothing is known about writes. */
export const EXCHANGE_TRIGGERS_PRESENT_SQL = `(SELECT COUNT(*) FROM sqlite_master
	WHERE type = 'trigger' AND name IN (${TRIGGERS.map(({ name }) => `'${name}'`).join(", ")}))
	= ${TRIGGERS.length}`;

/**
 * Adds the tables for changes and cleanup notices that wait. Running it again changes nothing.
 * Earlier releases ignore them.
 */
export function addExchangeWaitingSchema(db: Database): void {
	db.exec(`
		-- One row per memory of a stream, for its first change that can't be applied yet. A row is
		-- never a permission: the change is fetched and checked again.
		CREATE TABLE IF NOT EXISTS exchange_waiting (
			peer_device_id TEXT NOT NULL,
			stream TEXT NOT NULL,
			memory_key TEXT NOT NULL,
			op_id TEXT NOT NULL,
			op_type TEXT NOT NULL,
			reason TEXT NOT NULL,
			tried_at TEXT NOT NULL,
			PRIMARY KEY (peer_device_id, stream, memory_key)
		) STRICT, WITHOUT ROWID;
		-- Notices that a peer didn't get with the list: held back because the memory is shared there
		-- again, too large for a request, or not one that a peer can apply.
		CREATE TABLE IF NOT EXISTS withheld_notices (
			peer_device_id TEXT NOT NULL,
			op_id TEXT NOT NULL,
			memory_key TEXT NOT NULL,
			scope_id TEXT NOT NULL,
			withheld_at TEXT NOT NULL,
			PRIMARY KEY (peer_device_id, op_id)
		) STRICT, WITHOUT ROWID;
	`);
}

/**
 * Adds the list of Projects whose changes were passed over. Running it again changes nothing.
 * Earlier releases ignore it.
 */
export function addExchangePassedSchema(db: Database): void {
	db.exec(`
		-- A Project that the records didn't put in the Space when its changes were passed over.
		CREATE TABLE IF NOT EXISTS passed_projects (
			scope_id TEXT NOT NULL,
			project TEXT NOT NULL,
			-- The last memory that was written to the log again, or 0.
			written_through INTEGER NOT NULL DEFAULT 0,
			PRIMARY KEY (scope_id, project)
		) STRICT, WITHOUT ROWID;
	`);
}

/**
 * Adds how often a change failed, and whether reading ahead has to return to the position. Running
 * it again changes nothing. Earlier releases ignore both.
 */
export function addExchangeFailureSchema(db: Database): void {
	db.exec(`
		-- One row per change of a peer that failed by itself. No title or text.
		CREATE TABLE IF NOT EXISTS exchange_failures (
			peer_device_id TEXT NOT NULL,
			stream TEXT NOT NULL,
			-- As the writer made it, without what a log adds when the ID is taken.
			op_id TEXT NOT NULL,
			memory_key TEXT NOT NULL,
			op_type TEXT NOT NULL,
			clock_rev INTEGER NOT NULL,
			tries INTEGER NOT NULL,
			first_failed_at TEXT NOT NULL,
			last_failed_at TEXT NOT NULL,
			PRIMARY KEY (peer_device_id, stream, op_id, memory_key, op_type, clock_rev)
		) STRICT, WITHOUT ROWID;
	`);
	const columns = db.pragma("table_info(exchange_positions)") as { name: string }[];
	// 1 when a waiting change was stored, so what was left out behind it has to be read again.
	if (!columns.some(({ name }) => name === "go_back"))
		db.exec(`ALTER TABLE exchange_positions
			ADD COLUMN go_back INTEGER NOT NULL DEFAULT 0 CHECK (go_back IN (0, 1))`);
}

/**
 * Adds the table that counts how often a Space is read again from its start. Running it again
 * changes nothing. Earlier releases ignore it.
 */
export function addExchangeStartsSchema(db: Database): void {
	db.exec(`
		-- The times of the last starts, per peer and stream. A writer counts what it serves and a
		-- reader what it asks for. Unpairing keeps the rows.
		CREATE TABLE IF NOT EXISTS exchange_starts (
			peer_device_id TEXT NOT NULL,
			stream TEXT NOT NULL,
			role TEXT NOT NULL CHECK (role IN ('writer', 'reader')),
			started_at TEXT NOT NULL CHECK (json_valid(started_at)),
			PRIMARY KEY (peer_device_id, stream, role)
		) STRICT, WITHOUT ROWID;
	`);
}

/**
 * Adds what shows that a peer has a withheld notice. Running it again changes nothing. Earlier
 * releases ignore both columns.
 */
export function addWithheldDeliverySchema(db: Database): void {
	// The position sealed with the last answer that carried the notice.
	if (!columnExists(db, "withheld_notices", "sent_position"))
		db.exec("ALTER TABLE withheld_notices ADD COLUMN sent_position TEXT");
	if (!columnExists(db, "withheld_notices", "delivered_at"))
		db.exec("ALTER TABLE withheld_notices ADD COLUMN delivered_at TEXT");
}

/**
 * Adds what reading a Space again for a change that was left out needs. Running it again changes
 * nothing. Earlier releases ignore the columns.
 */
export function addReadAgainSchema(db: Database): void {
	// A hash of the copies that were stored when the change was left out (exchange-skipped.ts).
	if (!columnExists(db, "unapplied_changes", "copies_state"))
		db.exec("ALTER TABLE unapplied_changes ADD COLUMN copies_state TEXT");
	// A hash of the version that was left out, exactly as it was written. Null before this step.
	if (!columnExists(db, "unapplied_changes", "version_token"))
		db.exec("ALTER TABLE unapplied_changes ADD COLUMN version_token TEXT");
	// Why the start over that is being read began. Anything unknown is a normal one.
	if (!columnExists(db, "exchange_positions", "start_kind"))
		db.exec("ALTER TABLE exchange_positions ADD COLUMN start_kind TEXT");
	// When this device last asked for one of that kind. The other starts don't wait for it.
	if (!columnExists(db, "exchange_starts", "read_again_at"))
		db.exec("ALTER TABLE exchange_starts ADD COLUMN read_again_at TEXT");
}

/** Adds the two tables and the triggers. Running it again changes nothing. */
export function addExchangeSchema(db: Database): void {
	db.exec(`
		CREATE TABLE IF NOT EXISTS exchange_log (
			id INTEGER PRIMARY KEY CHECK (id = 1),
			-- Names this device's log to its readers. Made together with the key.
			log_id TEXT,
			sealing_key BLOB CHECK (sealing_key IS NULL OR length(sealing_key) = 32),
			-- When the exchange first ran on this store. Nothing takes it back.
			started_at TEXT,
			-- When an earlier codemem first wrote after that. Only starting over clears it.
			older_wrote_at TEXT,
			-- 1 only inside a transaction in which the exchange itself writes to a watched table.
			own_write INTEGER NOT NULL DEFAULT 0 CHECK (own_write IN (0, 1)),
			-- 1 until the store starts over. Positions of earlier releases don't count after that.
			older_positions_count INTEGER NOT NULL DEFAULT 1 CHECK (older_positions_count IN (0, 1)),
			CHECK ((log_id IS NULL) = (sealing_key IS NULL))
		) STRICT;
		INSERT OR IGNORE INTO exchange_log (id) VALUES (1);
		CREATE TABLE IF NOT EXISTS exchange_positions (
			peer_device_id TEXT NOT NULL,
			-- A Space, or the list of cleanup notices (exchange-positions.ts).
			stream TEXT NOT NULL,
			pairing_instance_id TEXT NOT NULL,
			-- The peer's log that the position belongs to.
			writer_log_id TEXT NOT NULL,
			-- What this device accepted from the peer when it last started reading.
			accept_filter_hash TEXT NOT NULL,
			-- Goes up whenever the positions below are forgotten, so a late page can't be saved.
			attempt INTEGER NOT NULL DEFAULT 1,
			-- Goes up with every saved page, also when the first change waits and no position moves.
			saved_pages INTEGER NOT NULL DEFAULT 0,
			-- 1 while the first contact may go on at an earlier release's position.
			continues_older INTEGER NOT NULL CHECK (continues_older IN (0, 1)),
			position TEXT,
			snapshot_page TEXT,
			snapshot_others_page TEXT,
			look_ahead TEXT,
			PRIMARY KEY (peer_device_id, stream)
		) STRICT, WITHOUT ROWID;
	`);
	addExchangeTriggers(db);
}
