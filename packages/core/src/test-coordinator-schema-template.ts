import type { Database } from "better-sqlite3";
import { readStoreCopy, type StoreCopy, writeStoreCopy } from "./test-schema-template.js";

/**
 * Speeds up creating a SQLite coordinator store in tests. Its schema startup costs about
 * 70 ms, and most coordinator tests create a store for each case.
 *
 * The first empty store of a test file is started by the real code, and later empty
 * stores get a copy of its finished schema. A store that already has tables always gets
 * the real startup. `test-coordinator-schema-template.test.ts` checks that a copy equals
 * a started store.
 */
type Startup = typeof import("./coordinator-schema-startup.js");

const isEmpty = (db: Database) =>
	db.prepare("SELECT count(*) FROM sqlite_master").pluck().get() === 0;

/** The startup stamps its one metadata row with the time it ran. */
function renewStartupTime(db: Database): void {
	db.prepare("UPDATE coordinator_metadata SET updated_at = ?").run(new Date().toISOString());
}

export function withCoordinatorSchemaTemplate(real: Startup): Startup {
	let template: StoreCopy | undefined;
	return {
		startCoordinatorSchema(db, initialize) {
			if (db.readonly || db.inTransaction || !isEmpty(db)) {
				real.startCoordinatorSchema(db, initialize);
				return;
			}
			if (!template) {
				real.startCoordinatorSchema(db, initialize);
				template = readStoreCopy(db);
				return;
			}
			const copy = template;
			const copied = db
				.transaction(() => {
					// Another connection can have started the store since the check above.
					if (!isEmpty(db)) return false;
					writeStoreCopy(db, copy, renewStartupTime);
					return true;
				})
				.immediate();
			if (!copied) real.startCoordinatorSchema(db, initialize);
		},
	};
}
