import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectReadOnly } from "./db.js";
import { openDeviceDatabase } from "./device-database-open.js";
import { tableExists } from "./schema-lookups.js";
import { MemoryStore } from "./store.js";

/** No diagnosis needs the links of open Team invitations, and a stopped process leaves its copy behind. */
function removeInvitationLinks(snapshotPath: string): void {
	const snapshot = openDeviceDatabase(snapshotPath);
	try {
		if (!tableExists(snapshot, "accepted_person_invitations")) return;
		snapshot.pragma("secure_delete = ON");
		snapshot.exec("DELETE FROM accepted_person_invitations");
	} finally {
		// Also writes the changed pages over the old ones in the main file.
		snapshot.close();
	}
}

/** Run initialization and diagnostics on a private SQLite backup, never on the source. */
export async function withDiagnosticStoreSnapshot<T>(
	dbPath: string,
	diagnose: (store: MemoryStore) => Promise<T>,
): Promise<T> {
	const directory = mkdtempSync(join(tmpdir(), "codemem-diagnosis-"));
	const snapshotPath = join(directory, "mem.sqlite");
	try {
		const source = connectReadOnly(dbPath);
		try {
			// A new file made in WAL mode keeps it through the backup, whatever the source uses.
			// The snapshot can then be upgraded, because nothing else can have it open.
			const snapshot = openDeviceDatabase(snapshotPath);
			snapshot.pragma("journal_mode = WAL");
			snapshot.close();
			// SQLite backup includes committed WAL pages. A filesystem copy does not.
			await source.backup(snapshotPath);
			removeInvitationLinks(snapshotPath);
		} finally {
			source.close();
		}
		const store = new MemoryStore(snapshotPath);
		try {
			return await diagnose(store);
		} finally {
			store.close();
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}
