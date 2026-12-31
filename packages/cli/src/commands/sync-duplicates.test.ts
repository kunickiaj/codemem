import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, initTestSchema, insertTestSession } from "@codemem/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildSyncDuplicatesCommand } from "./sync-duplicates.js";

let dir: string;
let dbPath: string;
let defaultDbPath: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "codemem-sync-duplicates-"));
	dbPath = join(dir, "mem.sqlite");
	// The store a command opens without --db. No test here may create it.
	defaultDbPath = join(dir, "default-store-must-not-open.sqlite");
	vi.stubEnv("CODEMEM_DB", defaultDbPath);
	const db = connect(dbPath);
	initTestSchema(db);
	const session = insertTestSession(db);
	const insert = db.prepare(
		`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at, import_key, scope_id)
		 VALUES (?, 'discovery', 'Title', 'Body', 'now', 'now', ?, ?)`,
	);
	insert.run(session, "key:twice", "scope-a");
	insert.run(session, "key:twice", "scope-a");
	insert.run(session, "key:once", "scope-a");
	insert.run(session, "key:twice", "scope-b");
	db.close();
});

afterEach(() => {
	expect(existsSync(defaultDbPath)).toBe(false);
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	rmSync(dir, { recursive: true, force: true });
});

it("lists each memory stored more than once in one scope, by row ID", async () => {
	const log = vi.spyOn(console, "log").mockImplementation(() => {});

	await buildSyncDuplicatesCommand().parseAsync(["--db", dbPath, "--json"], { from: "user" });

	expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toEqual({
		count: 1,
		duplicates: [{ scope_id: "scope-a", memory_ids: [1, 2] }],
	});
});

it("drops a memory from the listing once only one copy is left", async () => {
	const log = vi.spyOn(console, "log").mockImplementation(() => {});
	const db = connect(dbPath);
	db.prepare("DELETE FROM memory_items WHERE id = 2").run();
	db.close();

	await buildSyncDuplicatesCommand().parseAsync(["--db", dbPath, "--json"], { from: "user" });

	expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toEqual({ count: 0, duplicates: [] });
});

it("reports a store that cannot be opened as a JSON error", async () => {
	const log = vi.spyOn(console, "log").mockImplementation(() => {});
	vi.spyOn(console, "error").mockImplementation(() => {});

	// A directory cannot be opened as a store.
	await buildSyncDuplicatesCommand().parseAsync(["--db", dir, "--json"], { from: "user" });

	const output = [...log.mock.calls].map(([line]) => String(line)).join("\n");
	expect(output).toContain('"error"');
	expect(process.exitCode).toBe(1);
	process.exitCode = undefined;
});

describe("--all-spaces", () => {
	const ESCAPE = String.fromCharCode(27);

	/** Two copies this device may read, and two in a Space it knows nothing about. */
	beforeEach(() => {
		const db = connect(dbPath);
		const session = insertTestSession(db);
		const insert = db.prepare(
			`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
				import_key, scope_id, visibility)
			 VALUES (?, 'discovery', ?, 'Body', 'now', 'now', 'key:spaces', ?, ?)`,
		);
		insert.run(session, "Deploy steps", "local-default", "shared");
		insert.run(session, `Deploy${ESCAPE}[2J steps, edited`, "legacy-shared-review", "shared");
		insert.run(session, "Hidden title", "scope-a", "shared");
		insert.run(session, "Hidden title", "scope-b", "shared");
		db.close();
	});

	it("lists the readable copies as JSON", async () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => {});

		await buildSyncDuplicatesCommand().parseAsync(["--all-spaces", "--db-path", dbPath, "--json"], {
			from: "user",
		});

		expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toEqual({
			count: 1,
			memories: [
				{
					withheld_from_sending: false,
					copies: [
						{
							id: 5,
							title: "Deploy steps",
							state: "live",
							written_here: false,
							space: { id: "local-default", label: "Local only" },
						},
						{
							id: 6,
							title: `Deploy${ESCAPE}[2J steps, edited`,
							state: "live",
							written_here: false,
							space: { id: "legacy-shared-review", label: "Legacy shared review" },
						},
					],
				},
			],
		});
	});

	it("prints each copy, and keeps a title from controlling the terminal", async () => {
		const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

		await buildSyncDuplicatesCommand().parseAsync(["--all-spaces", "--db-path", dbPath], {
			from: "user",
		});

		const output = write.mock.calls.map(([chunk]) => String(chunk)).join("");
		expect(output).toContain("1 memory has more than one copy");
		expect(output).toContain("#5 Deploy steps");
		expect(output).toContain("Local only: in use; not written on this device");
		expect(output).toContain("#6 Deploy [2J steps, edited");
		expect(output).not.toContain(`${ESCAPE}[2J`);
		expect(output).not.toMatch(/Hidden|scope-a|scope-b/);
	});

	it("says that a copy the person set aside isn't shown here", async () => {
		const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
		const db = connect(dbPath);
		db.exec(`INSERT INTO memory_copy_identities(memory_id, copy_id, created_at)
			VALUES (6, 'copy-six', 'now') ON CONFLICT DO NOTHING;
			INSERT INTO memory_copies_set_aside(copy_id, set_aside_at)
			SELECT copy_id, 'now' FROM memory_copy_identities WHERE memory_id = 6`);
		db.close();

		await buildSyncDuplicatesCommand().parseAsync(["--all-spaces", "--db-path", dbPath], {
			from: "user",
		});

		const output = write.mock.calls.map(([chunk]) => String(chunk)).join("");
		expect(output).toContain("Local only: in use;");
		expect(output).toContain(
			"Legacy shared review: not shown on this device, because you use another copy;",
		);
	});

	it("says so when there is nothing to show", async () => {
		const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
		const db = connect(dbPath);
		db.prepare("DELETE FROM memory_items WHERE id = 6").run();
		db.close();

		await buildSyncDuplicatesCommand().parseAsync(["--all-spaces", "--db-path", dbPath], {
			from: "user",
		});

		expect(write.mock.calls.map(([chunk]) => String(chunk)).join("")).toContain(
			"No memory you can read on this device has more than one copy.",
		);
	});
});
