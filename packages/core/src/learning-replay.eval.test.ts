import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connect } from "./db.js";
import {
	replayBaseline,
	replayProbes,
	scoreReplay,
	seedReplay,
} from "./learning-replay-fixtures.js";
import { MemoryStore } from "./store.js";
import { initTestSchema } from "./test-utils.js";

async function replay() {
	const directory = mkdtempSync(join(tmpdir(), "learning-replay-"));
	const path = join(directory, "fixture.sqlite");
	const db = connect(path);
	initTestSchema(db);
	db.close();
	const store = new MemoryStore(path);
	try {
		seedReplay(store);
		const results = [];
		for (const probe of replayProbes) results.push(await replayBaseline(store, probe));
		return results;
	} finally {
		store.close();
		rmSync(directory, { recursive: true, force: true });
	}
}

describe("chronological learning baseline", () => {
	beforeEach(() => {
		vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-01-10T00:00:00Z"));
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllEnvs();
	});

	it("replays independent stores identically without the future reversal", async () => {
		const results = await replay();
		expect(await replay()).toEqual(results);
		expect(new Set(results.map((row) => row.identity)).size).toBe(replayProbes.length);
		expect(results.map((row) => row.corpus)).toEqual([4, 4, 4, 1]);
		for (const result of results) {
			expect(result.text).not.toContain("version three");
			expect(result.score.tokens).toBeLessThanOrEqual(result.budget);
			expect(result.suggestions.flat()).not.toContain(4);
		}
		expect(results[0].suggestions).toEqual([[1, 2]]);
		expect(results[0].score.obsolete).toEqual([1, 1]);
		expect(results[1].score.obsolete).toEqual([0, 0]);
		expect(results[2].score.useful).toEqual([1, 1]);
		expect(results[3].score.useful).toEqual([1, 1]);
		expect(results[3].score.obsolete).toEqual([0, 1]);
	});

	it("separates missing delivery from a known empty response", () => {
		expect(scoreReplay(replayProbes[0], null)).toMatchObject({
			unknown: 3,
			misses: [],
			tokens: null,
		});
		expect(scoreReplay(replayProbes[0], "").misses).toHaveLength(2);
	});
});
