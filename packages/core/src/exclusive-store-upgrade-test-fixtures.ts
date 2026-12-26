import { connect, type Database } from "./db.js";
import { memoryItems } from "./schema.js";
import {
	EXCLUSIVE_UPGRADE_STEP,
	SCHEMA_MIGRATIONS,
	type SchemaMigration,
} from "./schema-migrations.js";

/** Where an earlier release's list of steps ends. */
export const exclusiveUpgradeIndex = SCHEMA_MIGRATIONS.findIndex(
	(step) => step.name === EXCLUSIVE_UPGRADE_STEP,
);

/** Every step, for tests that upgrade a store they keep open. A real upgrade refuses to. */
export const stepsForOpenStore = SCHEMA_MIGRATIONS.map((step) => ({
	...step,
	needsExclusiveStore: false,
}));

const releasedSteps = SCHEMA_MIGRATIONS.length;

/** Adds a step after the last one, so that opening a store has something to run. */
export function addLaterStep(up: SchemaMigration["up"]): void {
	(SCHEMA_MIGRATIONS as SchemaMigration[]).push({
		id: SCHEMA_MIGRATIONS.length + 1,
		name: "later step",
		up,
	});
}

/** Takes away what `addLaterStep` added. */
export function removeLaterSteps(): void {
	(SCHEMA_MIGRATIONS as SchemaMigration[]).splice(releasedSteps);
}

/** Runs synchronous `work` as an earlier release, which knows only the first `knownSteps`. */
export function asEarlierRelease<T>(work: () => T, knownSteps = exclusiveUpgradeIndex): T {
	const steps = SCHEMA_MIGRATIONS as SchemaMigration[];
	const later = steps.splice(knownSteps);
	const memoryId = memoryItems.id as { defaultFn: unknown };
	const { defaultFn } = memoryId;
	// Before this step, SQLite picked the number of a new memory.
	if (later.some((step) => step.name === "memory_numbers_used_once"))
		memoryId.defaultFn = undefined;
	try {
		return work();
	} finally {
		memoryId.defaultFn = defaultFn;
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
