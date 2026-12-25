import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { connectCoordinator } from "./better-sqlite-coordinator-store.js";
import * as mocked from "./coordinator-schema-startup.js";

const real = await vi.importActual<typeof import("./coordinator-schema-startup.js")>(
	"./coordinator-schema-startup.js",
);
const open: Database.Database[] = [];
const directory = mkdtempSync(join(tmpdir(), "codemem-coordinator-template-"));

function contents(db: Database.Database) {
	open.push(db);
	const objects = db
		.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name")
		.all() as { type: string; name: string }[];
	const rows = objects
		.filter(({ type }) => type === "table")
		.map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()] as const);
	return { objects, rows: Object.fromEntries(rows), version: db.pragma("user_version") };
}

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	for (const db of open.splice(0)) db.close();
});
afterAll(() => rmSync(directory, { recursive: true, force: true }));

it("gives a later store the same schema and rows as a started one", () => {
	vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-01T00:00:00.000Z") });
	connectCoordinator(":memory:").close();
	const started = vi.spyOn(real, "startCoordinatorSchema");

	const copied = contents(connectCoordinator(join(directory, "copied.sqlite")));

	expect(started).not.toHaveBeenCalled();
	vi.spyOn(mocked, "startCoordinatorSchema").mockImplementation(real.startCoordinatorSchema);
	expect(copied).toEqual(contents(connectCoordinator(join(directory, "started.sqlite"))));
	expect(open[0]?.pragma("integrity_check", { simple: true })).toBe("ok");
});

it("runs the real startup on a store that already has tables", () => {
	connectCoordinator(":memory:").close();
	const path = join(directory, "existing.sqlite");
	const existing = new Database(path);
	existing.exec("CREATE TABLE groups (group_id TEXT PRIMARY KEY)");
	existing.close();

	const tables = contents(connectCoordinator(path)).objects.map(({ name }) => name);

	expect(tables).toContain("coordinator_metadata");
});
