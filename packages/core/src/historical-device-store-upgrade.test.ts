import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SCHEMA_VERSION } from "./db.js";
import { SCHEMA_MIGRATIONS, StoreUpgradeNeedsCopyError } from "./schema-migrations.js";
import { MemoryStore } from "./store.js";

const schema = readFileSync(
	new URL("./fixtures/project-migration-v0.19.sql", import.meta.url),
	"utf8",
);
const createdAt = "2025-01-01T00:00:00.000Z";

function restoreHistoricalStore(path: string, journalMode: "delete" | "wal"): void {
	const db = new Database(path);
	try {
		db.pragma(`journal_mode = ${journalMode}`);
		db.exec(schema);
		db.prepare("INSERT INTO sessions (id, started_at, project) VALUES (1, ?, ?)").run(
			createdAt,
			"fixture-project",
		);
		db.prepare(
			`INSERT INTO memory_items
				(id, session_id, kind, title, body_text, created_at, updated_at, visibility)
			 VALUES (41, 1, 'decision', 'Historical note', 'Kept across the upgrade', ?, ?, 'private')`,
		).run(createdAt, createdAt);
	} finally {
		db.close();
	}
}

describe("upgrading a restored v0.19.0 device store", () => {
	let directory: string;
	let path: string;

	beforeEach(() => {
		directory = mkdtempSync(join(tmpdir(), "historical-device-store-"));
		path = join(directory, "device.sqlite");
		// The historical fixture does not contain a vector index.
		vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		rmSync(directory, { recursive: true, force: true });
	});

	it("applies every numbered step and preserves the historical memory and its session", () => {
		restoreHistoricalStore(path, "wal");

		const store = new MemoryStore(path);
		try {
			const { db } = store;
			expect(db.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
			expect(db.prepare("SELECT id, name FROM schema_migrations ORDER BY id").all()).toEqual(
				SCHEMA_MIGRATIONS.map(({ id, name }) => ({ id, name })),
			);
			expect(
				db
					.prepare(
						`SELECT m.id, m.session_id, m.title, m.body_text, m.visibility, s.project
						   FROM memory_items m JOIN sessions s ON s.id = m.session_id`,
					)
					.all(),
			).toEqual([
				{
					id: 41,
					session_id: 1,
					title: "Historical note",
					body_text: "Kept across the upgrade",
					visibility: "private",
					project: "fixture-project",
				},
			]);
			expect(db.pragma("foreign_key_check")).toEqual([]);
		} finally {
			store.close();
		}
	});

	it("leaves a restored database without WAL unchanged when it cannot upgrade safely", () => {
		restoreHistoricalStore(path, "delete");
		const before = readFileSync(path);

		expect(() => new MemoryStore(path)).toThrow(StoreUpgradeNeedsCopyError);

		expect(readFileSync(path)).toEqual(before);
	});
});
