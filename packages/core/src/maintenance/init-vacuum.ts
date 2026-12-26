/* Database init + vacuum — bootstrap schema, run relink, vacuum on demand.
 */

import { statSync } from "node:fs";
import {
	assertSchemaReady,
	connectUpgraded,
	ensureAdditiveSchemaCompatibility,
	getSchemaVersion,
	repairAndCheck,
	resolveDbPath,
} from "../db.js";
import { ensureMaintenanceJobsSchema } from "../maintenance-jobs.js";
import { applyRawEventRelinkPlanWithDb } from "./relink.js";
import { withWritableDb } from "./with-db.js";

export function initDatabase(dbPath?: string): { path: string; sizeBytes: number } {
	const resolvedPath = resolveDbPath(dbPath);
	const db = connectUpgraded(resolvedPath);
	try {
		if (getSchemaVersion(db) === 0) {
			throw new Error(
				`Refusing to initialize ${resolvedPath}: file exists and contains a non-codemem schema. ` +
					"Choose a new --db-path or move the existing SQLite file before retrying.",
			);
		}
		assertSchemaReady(db);
		ensureAdditiveSchemaCompatibility(db);
		repairAndCheck(db, ensureMaintenanceJobsSchema);
		applyRawEventRelinkPlanWithDb(db);
		const stats = statSync(resolvedPath);
		return { path: resolvedPath, sizeBytes: stats.size };
	} finally {
		db.close();
	}
}

export function vacuumDatabase(dbPath?: string): { path: string; sizeBytes: number } {
	return withWritableDb(dbPath, (db, resolvedPath) => {
		db.exec("VACUUM");
		const stats = statSync(resolvedPath);
		return { path: resolvedPath, sizeBytes: stats.size };
	});
}
