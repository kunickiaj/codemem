import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as p from "@clack/prompts";
import { connect, initDatabase, MemoryStore } from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@clack/prompts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@clack/prompts")>();
	return { ...actual, intro: vi.fn(), outro: vi.fn() };
});

import { createMemoryRedactSecretsCommand } from "./db.js";

const SECRET = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
const RESCAN =
	"Couldn't finish redacting 1 memory because it changed during the scan. Run this command again to retry what remains.";

let directory: string;
let dbPath: string;
let scanner: MemoryStore["scanner"];

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "codemem-redact-secrets-"));
	dbPath = join(directory, "test.sqlite");
	initDatabase(dbPath);
	const store = new MemoryStore(dbPath);
	const session = store.startSession({ project: "test" });
	const id = store.remember(session, "discovery", "title", "body");
	store.db
		.prepare("UPDATE memory_items SET title = ?, body_text = ? WHERE id = ?")
		.run(SECRET, SECRET, id);
	scanner = Object.getPrototypeOf(store.scanner);
	store.close();
});

afterEach(() => {
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

/** Another writer deletes the memory, at the same revision, while the first scan reads it. */
function deleteDuringScan(): void {
	const scan = scanner.scan;
	let changed = false;
	vi.spyOn(scanner, "scan").mockImplementation(function (this: typeof scanner, text) {
		if (!changed && text.includes(SECRET)) {
			changed = true;
			const other = connect(dbPath);
			other.exec(`UPDATE memory_items SET active = 0, metadata_json = '{"deleted_by":"other"}'`);
			other.close();
		}
		return scan.call(this, text);
	});
}

async function redact(...args: string[]): Promise<void> {
	await createMemoryRedactSecretsCommand().parseAsync(["--db-path", dbPath, ...args], {
		from: "user",
	});
}

function stored(): { active: number; body_text: string } {
	const db = connect(dbPath);
	try {
		return db.prepare("SELECT active, body_text FROM memory_items").get() as {
			active: number;
			body_text: string;
		};
	} finally {
		db.close();
	}
}

it("tells the operator to scan again when a memory changed during the scan", async () => {
	// Arrange
	const warn = vi.spyOn(p.log, "warn").mockImplementation(() => {});
	const success = vi.spyOn(p.log, "success").mockImplementation(() => {});
	const info = vi.spyOn(p.log, "info").mockImplementation(() => {});
	deleteDuringScan();

	// Act
	await redact();

	// Assert: nothing is overwritten, and no text is printed.
	expect(warn).toHaveBeenCalledWith(RESCAN);
	expect(success).toHaveBeenCalledWith("Redacted 0 of 1 memories");
	expect(JSON.stringify([warn.mock.calls, info.mock.calls])).not.toContain(SECRET);
	expect(stored()).toEqual({ active: 0, body_text: SECRET });

	// Act: the second run redacts the text and leaves the deletion in place.
	warn.mockClear();
	await redact();

	// Assert: neither run printed the secret.
	expect(JSON.stringify([warn.mock.calls, info.mock.calls])).not.toContain(SECRET);
	expect(warn).not.toHaveBeenCalledWith(RESCAN);
	expect(success).toHaveBeenLastCalledWith("Redacted 1 of 1 memories");
	expect(stored()).toMatchObject({ active: 0 });
	expect(stored().body_text).not.toContain(SECRET);
});

it("keeps the skipped count in JSON output", async () => {
	const log = vi.spyOn(console, "log").mockImplementation(() => {});
	deleteDuringScan();

	await redact("--json");

	expect(JSON.parse(log.mock.calls[0]?.[0] as string)).toMatchObject({
		staleWrites: 1,
		updated: 0,
	});
});
