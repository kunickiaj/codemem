/**
 * The only constructors of device store connections. A store with renamed content
 * tables, or with a group prepared for per-Project serving, is refused before any
 * other statement runs (`device-storage-format.ts`).
 * A store that a newer codemem changed in a way this one cannot use is refused
 * here too, so no path opens it. `device-database-open.test.ts` fails when another
 * module constructs a better-sqlite3 or node:sqlite connection outside its reviewed list.
 */
import Database from "better-sqlite3";
import {
	assertNoPreparedServingGroups,
	assertOrdinaryStorage,
	storageShape,
} from "./device-storage-format.js";
import { assertStoreUsableByThisCodemem } from "./schema-migrations.js";

/** Open only. Read-only identity checks must never bootstrap or repair a profile. */
export function openDeviceDatabase(path: string, options?: Database.Options): Database.Database {
	const db = new Database(path, options);
	try {
		assertOrdinaryStorage(db);
		assertNoPreparedServingGroups(db);
		assertStoreUsableByThisCodemem(db);
		return db;
	} catch (error) {
		db.close();
		throw error;
	}
}

/** Which names an existing store uses, read without changing it. */
export function readDeviceStorageShape(path: string): "legacy" | "transitioned" {
	const db = new Database(path, { readonly: true, fileMustExist: true, timeout: 1000 });
	try {
		return storageShape(db);
	} finally {
		db.close();
	}
}

/** Another connection has the device store open, so work that needs it alone can't start. */
export class DeviceStoreInUseError extends Error {
	constructor(options?: ErrorOptions) {
		super("The device store is in use. Stop its clients before preparing it.", options);
		this.name = "DeviceStoreInUseError";
	}
}

/** The maintenance connection must select exclusive locking before reading even sqlite_schema. */
export function withOfflineDeviceDatabase(
	path: string,
	work: (db: Database.Database) => void,
): void {
	const db = new Database(path, { fileMustExist: true, timeout: 0 });
	try {
		if (db.pragma("locking_mode=EXCLUSIVE", { simple: true }) !== "exclusive")
			throw new Error("Could not select exclusive locking for the device store.");
		db.pragma("foreign_keys=ON");
		db.transaction(() => {
			assertOrdinaryStorage(db);
			assertNoPreparedServingGroups(db);
			assertStoreUsableByThisCodemem(db);
			work(db);
		}).exclusive();
	} catch (error) {
		if (error instanceof Database.SqliteError && error.code === "SQLITE_BUSY")
			throw new DeviceStoreInUseError({ cause: error });
		throw error;
	} finally {
		db.close();
	}
}
