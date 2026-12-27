import type { Database } from "./db.js";
import { type KeptPerson, keptPerson, type ReadVersion } from "./sent-memory-person.js";

/** What a copy named when it arrived, for the version that is stored now. */
export function keptPersonNow(db: Database, memoryId: number): KeptPerson {
	const stored = db
		.prepare("SELECT rev, updated_at, metadata_json FROM memory_items WHERE id = ?")
		.get(memoryId) as ReadVersion;
	return keptPerson(db, memoryId, stored);
}
