import type { Database } from "./db.js";
import { columnExists, tableExists } from "./schema-lookups.js";

/** What the membership state records about this device's access to the group. */
const COLUMNS = {
	/** Counts the group's answers about this device's access (`readAccessRevision`). */
	access_revision: "INTEGER NOT NULL DEFAULT 0",
	/** When the group's refusal of this device was last lifted, until the next refusal. */
	access_restored_at: "TEXT",
};

/** Adds the columns. A store without the table gets them when a refresh creates it. */
export function addAccessStateColumns(db: Database): void {
	if (!tableExists(db, "scope_membership_cache_state")) return;
	for (const [name, type] of Object.entries(COLUMNS))
		if (!columnExists(db, "scope_membership_cache_state", name))
			db.exec(`ALTER TABLE scope_membership_cache_state ADD COLUMN ${name} ${type}`);
}
