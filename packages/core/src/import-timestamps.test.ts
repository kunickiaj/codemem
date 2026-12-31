import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ExportPayload, importMemories } from "./export-import.js";
import { initTestSchema } from "./test-utils.js";

const TIME = "2026-03-01T00:00:01Z";

let dir: string;
let dbPath: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "codemem-import-times-"));
	dbPath = join(dir, "target.sqlite");
	const db = new Database(dbPath);
	try {
		initTestSchema(db);
	} finally {
		db.close();
	}
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function payload(times: Record<string, unknown>): ExportPayload {
	return {
		version: "1.0",
		exported_at: TIME,
		export_metadata: {},
		sessions: [{ id: 1, started_at: TIME, project: "codemem", import_key: "session-1" }],
		memory_items: [
			{
				id: 100,
				session_id: 1,
				kind: "discovery",
				title: "Timed",
				body_text: "Body",
				created_at: TIME,
				updated_at: TIME,
				import_key: "memory-1",
				...times,
			},
		],
		session_summaries: [],
		user_prompts: [],
	};
}

function stored(): { sessions: unknown; memories: unknown[] } {
	const db = new Database(dbPath, { readonly: true });
	try {
		return {
			sessions: db.prepare("SELECT COUNT(*) FROM sessions").pluck().get(),
			memories: db.prepare("SELECT created_at, updated_at, deleted_at FROM memory_items").all(),
		};
	} finally {
		db.close();
	}
}

describe("the time fields of an imported memory", () => {
	it.each(["created_at", "updated_at", "deleted_at"])(
		"refuses the whole file when %s is not a timestamp",
		(field) => {
			const values = [
				"soon",
				"2026",
				"2026-03-01",
				"March 1, 2026",
				"2026-13-01T00:00:00Z",
				"2026-03-01T00:00:00Z later",
				" 2026-03-01T00:00:00Z",
				1_772_323_201,
				// SQLite reads none of these, or reads another day than the text says.
				"2026-03-01T02:00:01+0200",
				"2026-03-01T00:00:01+15:00",
				"2026-02-30T12:00:00Z",
				"2026-02-29T12:00:00Z",
				"2026-04-31 12:00:00",
				"2026-03-01T24:00:00Z",
				"9999-12-31T23:59:59-01:00",
				`2026-03-01T00:00:01.${"1".repeat(400)}Z`,
			];
			for (const value of values) {
				expect(() => importMemories(payload({ [field]: value }), { dbPath }), `${value}`).toThrow(
					`invalid_timestamp: memory 100 has an unreadable ${field}`,
				);
			}
			expect(stored()).toEqual({ sessions: 0, memories: [] });
		},
	);

	it.each(["created_at", "updated_at"])("refuses a blank %s", (field) => {
		expect(() => importMemories(payload({ [field]: "" }), { dbPath })).toThrow(field);
	});

	it("reports an unreadable time on a dry run", () => {
		expect(() => importMemories(payload({ updated_at: "soon" }), { dbPath, dryRun: true })).toThrow(
			"invalid_timestamp",
		);
	});

	it("leaves no database behind when it refuses a file", () => {
		const target = join(dir, "never-created.sqlite");

		expect(() => importMemories(payload({ created_at: "soon" }), { dbPath: target })).toThrow();

		expect(existsSync(target)).toBe(false);
	});

	it.each([
		["2026-03-01T00:00:01Z"],
		["2026-03-01T00:00:01.123Z"],
		["2026-03-01T00:00:01.123456+00:00"],
		["2024-02-29T23:59:59Z"],
		["2026-03-01T02:00:01+02:00", "2026-03-01T00:00:01.000Z"],
		["2026-02-28T16:00:01-08:00", "2026-03-01T00:00:01.000Z"],
		["2026-03-01 00:00:01", "2026-03-01T00:00:01.000Z"],
		["2026-03-01T00:00", "2026-03-01T00:00:00.000Z"],
	])("stores %s, in UTC when it's written in another way", (time, written = time) => {
		importMemories(payload({ created_at: time, updated_at: time, deleted_at: time }), { dbPath });

		expect(stored().memories).toEqual([
			{ created_at: written, updated_at: written, deleted_at: written },
		]);
		// Search ranking and date filters read the stored text with SQLite.
		const db = new Database(dbPath, { readonly: true });
		expect(
			db.prepare("SELECT julianday(created_at) FROM memory_items").pluck().get(),
		).not.toBeNull();
		db.close();
	});

	it("takes a blank deletion time to mean that the memory was not deleted", () => {
		importMemories(payload({ deleted_at: "  " }), { dbPath });

		expect(stored().memories).toEqual([{ created_at: TIME, updated_at: TIME, deleted_at: null }]);
	});

	it("fills in a time that the file leaves out", () => {
		importMemories(payload({ created_at: null, updated_at: undefined }), { dbPath });

		expect(stored().memories).toEqual([
			{ created_at: expect.any(String), updated_at: expect.any(String), deleted_at: null },
		]);
	});
});
