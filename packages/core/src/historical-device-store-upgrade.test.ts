import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SCHEMA_VERSION } from "./db.js";
import {
	describeDeviceSchemaDifferences,
	readDeviceSchema,
} from "./device-store-schema-test-fixture.js";
import { SCHEMA_MIGRATIONS, StoreUpgradeNeedsCopyError } from "./schema-migrations.js";
import { MemoryStore } from "./store.js";

vi.unmock("./schema-bootstrap.js");

const v019Schema = readFileSync(
	new URL("./fixtures/project-migration-v0.19.sql", import.meta.url),
	"utf8",
);
// Captured from the tagged release's writable open and compatibility repair
// with embeddings disabled. SQLite recreates the FTS shadow tables on restore.
const v051 = JSON.parse(
	readFileSync(new URL("./fixtures/device-store-v0.51.schema.json", import.meta.url), "utf8"),
) as { release: string; userVersion: number; statements: string[] };
const historicalSchemas = [
	{ release: "v0.19.0", userVersion: 6, sql: v019Schema },
	{
		release: v051.release,
		userVersion: 26,
		sql: [...v051.statements, `PRAGMA user_version = ${v051.userVersion}`].join(";\n"),
	},
];
const createdAt = "2025-01-01T00:00:00.000Z";

function restoreHistoricalStore(
	path: string,
	{ sql, userVersion }: (typeof historicalSchemas)[number],
	journalMode: "delete" | "wal",
): void {
	const db = new Database(path);
	try {
		db.pragma(`journal_mode = ${journalMode}`);
		db.exec(sql);
		expect(db.pragma("user_version", { simple: true })).toBe(userVersion);
		expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'schema_migrations'").get()).toBe(
			undefined,
		);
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

describe("upgrading a restored historical device store", () => {
	let directory: string;
	let path: string;

	beforeEach(() => {
		directory = mkdtempSync(join(tmpdir(), "historical-device-store-"));
		path = join(directory, "device.sqlite");
		// The historical fixtures do not contain vector indexes.
		vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		rmSync(directory, { recursive: true, force: true });
	});

	it.each(historicalSchemas)(
		"applies every numbered step and preserves the memory and session from $release",
		(schema) => {
			restoreHistoricalStore(path, schema, "wal");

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
		},
	);

	it("leaves the restored v0.19.0 database without WAL unchanged when it cannot upgrade safely", () => {
		restoreHistoricalStore(path, historicalSchemas[0], "delete");
		const before = readFileSync(path);

		expect(() => new MemoryStore(path)).toThrow(StoreUpgradeNeedsCopyError);

		expect(readFileSync(path)).toEqual(before);
	});

	it("records how a fresh store differs from an upgraded v0.19.0 store", async () => {
		restoreHistoricalStore(path, historicalSchemas[0], "wal");
		const upgraded = new MemoryStore(path);
		try {
			const fresh = new MemoryStore(join(directory, "fresh.sqlite"));
			try {
				// Keep exact SQL, including formatting, rather than parsing or rewriting it.
				const differences = describeDeviceSchemaDifferences(
					readDeviceSchema(fresh.db),
					readDeviceSchema(upgraded.db),
				);
				await expect(differences).toMatchFileSnapshot(
					"./fixtures/device-store-v0.19-upgrade-differences.schema.snap",
				);
			} finally {
				fresh.close();
			}
		} finally {
			upgraded.close();
		}
	});
});
