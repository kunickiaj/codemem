import { connect, type Database } from "./db.js";
import {
	EXCLUSIVE_UPGRADE_STEP,
	SCHEMA_MIGRATIONS,
	type SchemaMigration,
} from "./schema-migrations.js";

/** Where an earlier release's list of steps ends. */
export const exclusiveUpgradeIndex = SCHEMA_MIGRATIONS.findIndex(
	(step) => step.name === EXCLUSIVE_UPGRADE_STEP,
);

/** Runs synchronous `work` as an earlier release, which knows only the first `knownSteps`. */
export function asEarlierRelease<T>(work: () => T, knownSteps = exclusiveUpgradeIndex): T {
	const steps = SCHEMA_MIGRATIONS as SchemaMigration[];
	const later = steps.splice(knownSteps);
	try {
		return work();
	} finally {
		steps.push(...later);
	}
}

/** Opens or creates a store as an earlier release's Viewer or MCP server would. */
export function connectAsEarlierRelease(path: string, knownSteps?: number): Database {
	const db = asEarlierRelease(() => connect(path), knownSteps);
	// The connection that creates a store holds no lock until its next read, which those
	// clients do as they start.
	db.prepare("SELECT 1 FROM sessions").get();
	return db;
}
