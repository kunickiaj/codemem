import type Database from "better-sqlite3";
import { vi } from "vitest";
import { CONNECTION_BIRTH_COLUMNS } from "./coordinator-account-connection-storage.js";

const HISTORY = "coordinator_auth_account_connection_history";
/** Runs `change` once the event is stored, right before anything looks for access to add. */
export function beforeGrant(
	db: Database.Database,
	change: (prepare: Database.Database["prepare"]) => void,
) {
	const prepare = db.prepare.bind(db);
	const spy = vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
		if (sql.includes("g.state = 'adopted'") && sql.includes("e.enabled = 1")) {
			spy.mockRestore();
			change(prepare);
		}
		return prepare(sql);
	});
}

/** Stores that each person had a link before the one they have now. `subject` is its account. */
export const addEarlierLinks = (subject: string) => (prepare: Database.Database["prepare"]) => {
	// The triggers take only a link that is stored now. They are put back, as events check them.
	const triggers = prepare(
		"SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ?",
	).all(HISTORY) as { name: string; sql: string }[];
	for (const { name } of triggers) prepare(`DROP TRIGGER ${name}`).run();
	const same = CONNECTION_BIRTH_COLUMNS.filter((name) => !["link_id", "subject"].includes(name));
	prepare(
		`INSERT INTO ${HISTORY} (${same.join(", ")}, link_id, subject, original_rowid, ended_at_ms,
		  end_attempt_id, successor_link_id, signin_floor)
		 SELECT ${same.join(", ")}, link_id || '-earlier', ${subject}, rowid + 100, created_at_ms,
		  link_id || '-end', link_id, signin_floor FROM coordinator_auth_account_links`,
	).run();
	for (const { sql } of triggers) prepare(sql).run();
};
