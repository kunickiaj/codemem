import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectReadOnly } from "./db.js";
import { openDeviceDatabase } from "./device-database-open.js";
import { MemoryStore } from "./store.js";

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
