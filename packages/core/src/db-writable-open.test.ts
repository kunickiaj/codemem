import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	connect,
	connectForWrite,
	connectReadOnly,
	type Database,
	getSchemaVersion,
	MIN_COMPATIBLE_SCHEMA,
	SCHEMA_VERSION,
	tableExists,
} from "./db.js";
import { openDeviceDatabase } from "./device-database-open.js";
import { verifyRawEventFlushClaimSchema } from "./raw-event-flush-claim-schema.js";
import { SCHEMA_MIGRATIONS, type SchemaMigration } from "./schema-migrations.js";

const steps = SCHEMA_MIGRATIONS as SchemaMigration[];
const releasedSteps = steps.length;
let directory: string;
let path: string;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "codemem-writable-open-"));
	path = join(directory, "store.sqlite");
	const db = connect(path);
	try {
		db.exec("DROP TABLE project_boundary_migrations");
		db.pragma(`user_version = ${MIN_COMPATIBLE_SCHEMA}`);
	} finally {
		db.close();
	}
});

afterEach(() => {
	steps.splice(releasedSteps);
	rmSync(directory, { recursive: true, force: true });
});

function addStep(up: SchemaMigration["up"]): number {
	const id = steps.length + 1;
	steps.push({ id, name: `test_writable_open_${id}`, up });
	return id;
}

it("repairs the baseline before applying and recording a pending step", () => {
	const id = addStep((db) => {
		expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);
		db.exec("CREATE TABLE test_migrated AS SELECT * FROM project_boundary_migrations");
	});
	const db = connectForWrite(path);
	try {
		expect(tableExists(db, "test_migrated")).toBe(true);
		expect(db.prepare("SELECT name FROM schema_migrations WHERE id = ?").pluck().get(id)).toBe(
			`test_writable_open_${id}`,
		);
	} finally {
		db.close();
	}
});

it("skips the baseline repair and the step when reopening a migrated store", () => {
	const up = vi.fn((db: Database) => {
		db.exec("SELECT 1 FROM project_boundary_migrations");
	});
	addStep(up);
	const first = connectForWrite(path);
	try {
		first.exec("DROP TABLE project_boundary_migrations");
	} finally {
		first.close();
	}
	const reopened = connectForWrite(path);
	try {
		expect(tableExists(reopened, "project_boundary_migrations")).toBe(false);
		expect(up).toHaveBeenCalledTimes(1);
	} finally {
		reopened.close();
	}
});

it("closes the writer connection and rolls back the pending step when it fails", () => {
	const up = vi.fn((db: Database) => {
		db.exec("CREATE TABLE test_uncommitted AS SELECT * FROM project_boundary_migrations");
		throw new Error("test step failed");
	});
	const id = addStep(up);
	expect(() => connectForWrite(path)).toThrow(/schema_migration_failed:.*test step failed/);
	expect(up.mock.calls[0]?.[0].open).toBe(false);

	const db = connectReadOnly(path);
	try {
		expect(tableExists(db, "test_uncommitted")).toBe(false);
		if (tableExists(db, "schema_migrations")) {
			expect(db.prepare("SELECT id FROM schema_migrations WHERE id = ?").get(id)).toBeUndefined();
		}
	} finally {
		db.close();
	}
});

it("rejects an unsupported schema before any existing-store repair or numbered step", () => {
	const legacy = openDeviceDatabase(path);
	try {
		legacy.exec("ALTER TABLE raw_event_flush_batches DROP COLUMN claim_generation");
		legacy.pragma(`user_version = ${MIN_COMPATIBLE_SCHEMA - 1}`);
	} finally {
		legacy.close();
	}
	const up = vi.fn();
	addStep(up);
	expect(() => connectForWrite(path)).toThrow(/older than minimum compatible/);

	const db = openDeviceDatabase(path, { readonly: true });
	try {
		expect(getSchemaVersion(db)).toBe(MIN_COMPATIBLE_SCHEMA - 1);
		expect(verifyRawEventFlushClaimSchema(db)).toBe(false);
		expect(tableExists(db, "project_boundary_migrations")).toBe(false);
		expect(up).not.toHaveBeenCalled();
	} finally {
		db.close();
	}
});

it("leaves the baseline unchanged and closes when a caller's pre-repair check refuses the store", () => {
	const up = vi.fn();
	addStep(up);
	const beforeSchemaRepair = vi.fn((db: Database) => {
		expect(tableExists(db, "project_boundary_migrations")).toBe(false);
		throw new Error("profile is not fresh");
	});
	expect(() => connectForWrite(path, { beforeSchemaRepair })).toThrow("profile is not fresh");
	expect(beforeSchemaRepair.mock.calls[0]?.[0].open).toBe(false);
	expect(up).not.toHaveBeenCalled();

	const db = connectReadOnly(path);
	try {
		expect(getSchemaVersion(db)).toBe(MIN_COMPATIBLE_SCHEMA);
		expect(tableExists(db, "project_boundary_migrations")).toBe(false);
	} finally {
		db.close();
	}
});

it("leaves pending steps unapplied on plain and read-only opens of existing stores", () => {
	const up = vi.fn();
	addStep(up);
	for (const open of [connect, connectReadOnly]) {
		const db = open(path);
		try {
			expect(tableExists(db, "project_boundary_migrations")).toBe(false);
		} finally {
			db.close();
		}
	}
	expect(up).not.toHaveBeenCalled();
});
