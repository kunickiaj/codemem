import { mkdtempSync, rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connect, loadSqliteVec } from "../db.js";
import { initDatabase } from "../maintenance.js";
import { upgradeVectorIndex } from "../vector-index-upgrade.js";
import { createVectorReadahead } from "./vector-readahead.js";

const READERS = Math.min(8, availableParallelism());

describe("createVectorReadahead", () => {
	let dir: string;
	let path: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "codemem-readahead-"));
		path = join(dir, "test.sqlite");
		initDatabase(path);
		const db = connect(path);
		loadSqliteVec(db);
		const insert = db.prepare(`INSERT INTO memory_vectors
			(embedding, memory_id, chunk_index, content_hash, model) VALUES (?, ?, ?, ?, ?)`);
		for (let id = 1n; id <= 20n; id++)
			insert.run(new Float32Array(384), id, 0n, `hash-${id}`, "a model name past twelve bytes");
		upgradeVectorIndex(db, { configuredModel: "a model name past twelve bytes" });
		db.close();
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	it("reads every share of a real vector table without an error", async () => {
		const codes: number[] = [];
		const readahead = createVectorReadahead(path, { onReaderExit: (code) => codes.push(code) });

		readahead.start(80_000);

		await vi.waitFor(() => expect(codes).toHaveLength(READERS), 10_000);
		expect(new Set(codes)).toEqual(new Set([0]));
	});

	it("runs again only after a minute without a search", async () => {
		let now = 0;
		const codes: number[] = [];
		const readahead = createVectorReadahead(path, {
			now: () => now,
			onReaderExit: (code) => codes.push(code),
		});
		readahead.start(80_000);
		await vi.waitFor(() => expect(codes).toHaveLength(READERS), 10_000);

		now = 59_000;
		readahead.start(80_000);
		now = 118_000;
		readahead.start(80_000);
		await readahead.close();
		expect(codes).toHaveLength(READERS);

		now = 178_000;
		readahead.start(80_000);
		await vi.waitFor(() => expect(codes).toHaveLength(READERS * 2), 10_000);
	});

	it("starts nothing for a small store", async () => {
		const codes: number[] = [];
		const readahead = createVectorReadahead(path, { onReaderExit: (code) => codes.push(code) });

		readahead.start(7_999);

		await readahead.close();
		expect(codes).toEqual([]);
	});
});
