import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { connect } from "./db.js";

/**
 * Modules that may construct a SQLite connection, and why it is not a device store
 * connection. Everything else opens device stores through `device-database-open.ts`.
 */
const reviewedConstructors: Record<string, string> = {
	"core/src/device-database-open.ts": "Refuses a store with renamed tables on every device handle.",
	"core/src/viewer-writer-lock.ts": "Opens the separate `.viewer-lock` file.",
	"core/src/native-runtime.ts": "Probes the native binding with an in-memory database.",
	"core/src/vector-metadata-snapshot.ts": "Builds an in-memory snapshot.",
	"core/src/better-sqlite-coordinator-store.ts": "Opens the coordinator database.",
	"core/src/coordinator-auth-schema-operator.ts": "Upgrades a selected coordinator database.",
	"core/src/coordinator-legacy-owner-resolution-upgrade.ts":
		"Upgrades a selected coordinator database.",
	"viewer-server/src/device-harness/relay-host.ts":
		"Opens the coordinator database of the device model test.",
};

const packagesRoot = join(import.meta.dirname, "..", "..");
const sqliteImport =
	/^\s*import\s+(?!type\b)[^;]*from\s+["'](?:better-sqlite3|node:sqlite)["']|\b(?:require|import)\(\s*["'](?:better-sqlite3|node:sqlite)["']\s*\)(?!\.)/m;

function sourceFiles(dir: string): string[] {
	return readdirSync(dir).flatMap((entry) => {
		if (entry === "node_modules" || entry === "dist") return [];
		const path = join(dir, entry);
		if (statSync(path).isDirectory()) return sourceFiles(path);
		if (!/\.(?:ts|tsx|js|mjs|cjs)$/.test(entry)) return [];
		if (/\.test\.|test-|-test|fixture|harness|\.d\.ts$/.test(entry)) return [];
		return [path];
	});
}

describe("device store connections", () => {
	it("are constructed only by the device store opener or a reviewed non-device module", () => {
		const roots = readdirSync(packagesRoot)
			.map((name) => join(packagesRoot, name, "src"))
			.filter((path) => statSync(path, { throwIfNoEntry: false })?.isDirectory());
		const constructors = roots
			.flatMap(sourceFiles)
			.filter((path) => sqliteImport.test(readFileSync(path, "utf8")))
			.map((path) => relative(packagesRoot, path));
		expect(constructors).toContain("core/src/device-database-open.ts");
		expect(constructors.filter((path) => !Object.hasOwn(reviewedConstructors, path))).toEqual([]);
	});

	it("runs both owner pilot writes through the writer opener after checking profile freshness", () => {
		const source = readFileSync(
			join(import.meta.dirname, "coordinator-owner-enrollment-client.ts"),
			"utf8",
		);
		const opens = source.match(/\b(?:connect|connectForWrite)\(paths\.db[^;\n]*/g);
		expect(opens).toEqual([
			"connectForWrite(paths.db, { beforeSchemaRepair: assertFresh })",
			"connectForWrite(paths.db, { beforeSchemaRepair: assertFresh })",
		]);
	});

	describe("shape", () => {
		let home: string;
		let path: string;
		beforeEach(() => {
			home = mkdtempSync(join(tmpdir(), "device-shape-"));
			path = join(home, "device.sqlite");
			connect(path).close();
		});
		afterEach(() => rmSync(home, { recursive: true, force: true }));

		const rename = () => {
			const db = connect(path);
			db.exec("CREATE TABLE project_memory_items(id INTEGER)");
			db.pragma("wal_checkpoint(TRUNCATE)");
			db.close();
		};

		it("reads the names a store uses without changing it", async () => {
			const { readDeviceStorageShape } = await import("./device-database-open.js");
			expect(readDeviceStorageShape(path)).toBe("legacy");
			rename();
			const before = readFileSync(path);
			expect(readDeviceStorageShape(path)).toBe("transitioned");
			// Buffer.equals: a deep toEqual walks the 1.4 MB file byte by byte and takes over a second.
			expect(readFileSync(path).equals(before), "store file changed").toBe(true);
		});

		it("refuses to open a store with renamed tables, and changes nothing", async () => {
			const { openDeviceDatabase } = await import("./device-database-open.js");
			rename();
			const before = readFileSync(path);
			for (const open of [() => openDeviceDatabase(path), () => connect(path)])
				expect(open).toThrow("per-Project storage, which this version of codemem can't open");
			expect(readFileSync(path).equals(before), "store file changed").toBe(true);
		});
	});
});
