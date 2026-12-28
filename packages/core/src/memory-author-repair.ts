import {
	type DatabaseFileIdentity,
	databaseFileAt,
	databaseFileOpened,
} from "./database-file-identity.js";
import {
	type Database,
	hasNewerSchemaVersion,
	locateStoreForRepair,
	openStoreForRepair,
	resolveDbPath,
	upgradeOpenStore,
} from "./db.js";
import { assertNoPreparedServingGroups, assertOrdinaryStorage } from "./device-storage-format.js";
import {
	AUTHOR_RECORD_FAMILIES,
	AUTHOR_WATCHED_TABLES,
	type AuthorRecordFamily,
	assertMemoryAuthorTriggers,
	authorRepairAdvice,
	createMissingAuthorTables,
	exportToNewStoreAdvice,
	irreplaceableTables,
	missingMemoryAuthorTriggers,
	rebuildAuthorRecordFamily,
	restoreSentPersonTrigger,
} from "./memory-author-schema.js";
import { tableExists } from "./schema-lookups.js";
import { hasPendingExclusiveMigration, knownRecordedSteps } from "./schema-migrations.js";

/*
 * The way back for a store that lost one of the triggers that end a confirmation or a piece of
 * evidence. What changed while a trigger was gone was never seen, so every record of its family
 * ends before the trigger returns. Only a person runs this.
 */

export interface AuthorRecordRepair {
	/** The family had lost its table or a trigger, so its records end. */
	rebuilt: boolean;
	tableMissing: boolean;
	missingTriggers: string[];
	before: number;
	after: number;
}

export interface AuthorTriggerRepair {
	path: string;
	nothingToRepair: boolean;
	confirmations: AuthorRecordRepair;
	evidence: AuthorRecordRepair;
	statements: AuthorRecordRepair;
	/** Other tables of the same step that were gone and are created empty. */
	otherTablesCreated: string[];
	/** Triggers that come back without ending any record. */
	otherTriggers: string[];
	/** Set when the triggers were repaired and the schema upgrade after that failed. */
	upgradeError?: string;
}

/** What a repair would do. Reads only. */
export function planAuthorTriggerRepair(dbPath?: string): AuthorTriggerRepair {
	const path = locateStoreForRepair(resolveDbPath(dbPath));
	const db = openStoreForRepair(path, { readonly: true });
	try {
		return db.transaction(() => inspect(db))();
	} finally {
		db.close();
	}
}

/**
 * Puts lost triggers back after ending the records they no longer watched, then runs the pending
 * schema steps. With nothing missing it writes nothing and upgrades nothing.
 */
export function repairAuthorTriggers(dbPath?: string): AuthorTriggerRepair {
	const planned = planAuthorTriggerRepair(dbPath);
	if (planned.nothingToRepair) return planned;
	const before = databaseFileAt(planned.path);
	const db = openStoreForRepair(planned.path, { readonly: false });
	try {
		const file = databaseFileOpened(before, planned.path);
		const repaired = rebuild(db);
		if (repaired.nothingToRepair) return repaired;
		const upgradeError = upgrade(db, file);
		return upgradeError === undefined ? repaired : { ...repaired, upgradeError };
	} finally {
		db.close();
	}
}

/** Throws when the store can't be repaired. */
function assertRepairable(db: Database): void {
	assertOrdinaryStorage(db);
	assertNoPreparedServingGroups(db);
	if (hasNewerSchemaVersion(db))
		throw new Error("A newer codemem changed this store. Run the command with that version.");
	if (!knownRecordedSteps(db).has(44))
		throw new Error(
			"This store hasn't run step 44, which added what the repair restores, so there is nothing to repair.",
		);
	const gone = AUTHOR_WATCHED_TABLES.filter((table) => !tableExists(db, table));
	if (gone.length > 0)
		throw new Error(
			`The repair can't restore the missing table ${gone.join(", ")}. ${exportToNewStoreAdvice(db.name)}`,
		);
	const irreplaceable = irreplaceableTables(missingMemoryAuthorTriggers(db));
	if (irreplaceable.length > 0) throw new Error(authorRepairAdvice(irreplaceable, db.name));
}

function inspect(db: Database): AuthorTriggerRepair {
	assertRepairable(db);
	const missing = missingMemoryAuthorTriggers(db);
	const [confirmations, evidence, statements] = AUTHOR_RECORD_FAMILIES.map((family) =>
		inspectFamily(db, family, missing),
	) as [AuthorRecordRepair, AuthorRecordRepair, AuthorRecordRepair];
	const familyTables: string[] = AUTHOR_RECORD_FAMILIES.map(({ table }) => table);
	const ofFamilies = [confirmations, evidence, statements].flatMap(
		(family) => family.missingTriggers,
	);
	return {
		path: db.name,
		nothingToRepair: missing.length === 0,
		confirmations,
		evidence,
		statements,
		otherTablesCreated: missing.filter(
			(name) => !name.includes(".") && !familyTables.includes(name),
		),
		otherTriggers: missing.filter((name) => name.includes(".") && !ofFamilies.includes(name)),
	};
}

const countRecords = (db: Database, { table }: AuthorRecordFamily) =>
	db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get() as number;

function inspectFamily(
	db: Database,
	family: AuthorRecordFamily,
	missing: readonly string[],
): AuthorRecordRepair {
	const tableMissing = missing.includes(family.table);
	const missingTriggers = missing.filter(
		(name) => name.includes(".") && new RegExp(` ${name.split(".")[1]}\\s`).test(family.sql),
	);
	const rebuilt = tableMissing || missingTriggers.length > 0;
	// A store from before the step that added a family's table has none of its records.
	const before = tableExists(db, family.table) ? countRecords(db, family) : 0;
	return { rebuilt, tableMissing, missingTriggers, before, after: rebuilt ? 0 : before };
}

function rebuild(db: Database): AuthorTriggerRepair {
	return db
		.transaction(() => {
			// Everything is checked again, now that no other process can change the store.
			const report = inspect(db);
			if (report.nothingToRepair) return report;
			createMissingAuthorTables(db);
			restoreSentPersonTrigger(db, report.otherTriggers);
			for (const family of AUTHOR_RECORD_FAMILIES) {
				if (!report[family.name].rebuilt) continue;
				rebuildAuthorRecordFamily(db, family);
				report[family.name].after = countRecords(db, family);
			}
			assertMemoryAuthorTriggers(db);
			return report;
		})
		.immediate();
}

/**
 * Upgrades the repaired file on the connection that repaired it, so that a file put at the path
 * meanwhile is left as it is. Returns why the upgrade failed or what happened to the file.
 */
function upgrade(db: Database, repaired: DatabaseFileIdentity | null): string | undefined {
	let failure: string | undefined;
	try {
		// A step that must run alone waits for the next command that opens the store.
		if (!hasPendingExclusiveMigration(db)) upgradeOpenStore(db);
	} catch (error) {
		failure = error instanceof Error ? error.message : String(error);
	}
	const now = repaired && databaseFileAt(repaired.path);
	if (now && now.fileIdentity === repaired?.fileIdentity) return failure;
	return `The database file ${db.name} was moved or replaced during the repair. Check which file is there, then run the command again.`;
}
