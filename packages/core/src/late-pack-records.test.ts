/* A record of uses that the database didn't take in time is written later, as the pack was. */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { connect, type Database } from "./db.js";
import { MAX_LATE_PACK_RECORDS } from "./late-pack-records.js";
import { buildMemoryPackWithTrace, withShortPackWriteWait } from "./pack.js";
import { recordPromptPackArtifacts } from "./prompt-pack-ledger.js";
import { getRetrievalAttempt } from "./retrieval-ledger.js";
import { MemoryStore } from "./store.js";

const PACK_TIME = "2026-04-01T10:00:00.000Z";
const TITLE = "Gateway decision";

let dir: string;
let store: MemoryStore;
let other: Database;
let memoryId: number;
let warnings: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "codemem-late-records-"));
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	vi.useFakeTimers({ now: new Date(PACK_TIME) });
	warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
	const path = join(dir, "mem.sqlite");
	store = new MemoryStore(path, { keysDir: join(dir, "keys") });
	memoryId = store.remember(store.startSession({ cwd: dir }), "decision", TITLE, "Use port 7443");
	// The Viewer doesn't wait for the database either when it gives out a pack.
	store.db.pragma("busy_timeout = 0");
	other = connect(path);
});

afterEach(() => {
	vi.useRealTimers();
	if (other.inTransaction) other.exec("ROLLBACK");
	other.close();
	store.close();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	rmSync(dir, { recursive: true, force: true });
});

/** Gives out a pack and tries to record it, as the Viewer does. */
function givePack(query = "gateway", attemptId: string = randomUUID()): string {
	const artifacts = buildMemoryPackWithTrace(store, query);
	withShortPackWriteWait(store.db, () =>
		recordPromptPackArtifacts(
			store.db,
			{
				attemptId,
				startedAt: PACK_TIME,
				completedAt: PACK_TIME,
				source: "claude",
				streamId: "conversation",
				sourceSessionId: "conversation",
			},
			query,
			undefined,
			artifacts,
			{ onNotStored: (record) => store.latePackRecords().add(record) },
		),
	);
	return attemptId;
}

const uses = (attemptId: string) =>
	getRetrievalAttempt(store.db, attemptId)?.exposures.filter(
		({ disposition }) => disposition === "selected",
	);
const attempts = () => store.db.prepare("SELECT COUNT(*) FROM retrieval_attempts").pluck().get();

it("stores a late record once the database is free, with the time and state of the pack", () => {
	const { rev, scope_id } = store.get(memoryId) ?? {};
	other.exec("BEGIN IMMEDIATE");
	const id = givePack();
	vi.advanceTimersByTime(60_000);
	expect(attempts()).toBe(0);
	other.exec(`UPDATE memory_items SET scope_id = 'another-space', rev = rev + 1; COMMIT`);
	vi.advanceTimersByTime(5_000);
	expect(getRetrievalAttempt(store.db, id)).toMatchObject({
		startedAt: PACK_TIME,
		completedAt: PACK_TIME,
		source: "claude",
		streamId: "conversation",
	});
	expect(uses(id)).toMatchObject([{ memoryId, memoryRev: rev, memoryScopeId: scope_id }]);
	expect(store.latePackRecords().size).toBe(0);
	expect(warnings).not.toHaveBeenCalled();
});

it("keeps the key of a memory that was removed before the record was stored", () => {
	const key = store.get(memoryId)?.import_key;
	other.exec("BEGIN IMMEDIATE");
	const id = givePack();
	other.exec("DELETE FROM memory_items; COMMIT");
	vi.advanceTimersByTime(5_000);
	expect(key).toBeTruthy();
	expect(uses(id)).toMatchObject([{ memoryId: null, memoryImportKey: key }]);
});

it("doesn't write a record twice when the first attempt was stored after all", () => {
	const id = givePack();
	const stored = getRetrievalAttempt(store.db, id);
	const artifacts = buildMemoryPackWithTrace(store, "gateway");
	other.exec("BEGIN IMMEDIATE");
	givePack("gateway", id);
	other.exec("ROLLBACK");
	expect(artifacts.response.item_ids).toEqual([memoryId]);
	vi.advanceTimersByTime(5_000);
	expect(attempts()).toBe(1);
	expect(getRetrievalAttempt(store.db, id)).toEqual(stored);
	expect(store.latePackRecords().size).toBe(0);
	expect(warnings).not.toHaveBeenCalled();
});

it("stores the first record of an attempt before anything else is written about it", () => {
	other.exec("BEGIN IMMEDIATE");
	const id = givePack();
	const unrelated = givePack();
	other.exec("ROLLBACK");
	store.latePackRecords().storeNow(randomUUID());
	expect(attempts()).toBe(0);
	store.latePackRecords().storeNow(id);
	expect(uses(id)).toHaveLength(1);
	expect(uses(unrelated)).toHaveLength(1);
});

it("keeps nothing for a pack without a memory", () => {
	store.forget(memoryId);
	other.exec("BEGIN IMMEDIATE");
	givePack();
	expect(store.latePackRecords().size).toBe(0);
});

it("keeps a limited number of records, and logs a lost one without its text or IDs", () => {
	other.exec("BEGIN IMMEDIATE");
	const first = givePack();
	const late = store.latePackRecords();
	recordAgain(MAX_LATE_PACK_RECORDS);
	expect(late.size).toBe(MAX_LATE_PACK_RECORDS);
	other.exec("ROLLBACK");
	vi.advanceTimersByTime(5_000);
	expect(uses(first)).toBeUndefined();
	expect(attempts()).toBe(MAX_LATE_PACK_RECORDS);
	const logged = warnings.mock.calls.flat().join("\n");
	expect(logged).toContain("dropped the oldest record");
	for (const word of [TITLE, "7443", first, "conversation", store.get(memoryId)?.import_key])
		expect(logged).not.toContain(word);
});

/** Records the same pack for many attempts. */
function recordAgain(count: number): void {
	const artifacts = buildMemoryPackWithTrace(store, "gateway");
	for (let index = 0; index < count; index++) {
		recordPromptPackArtifacts(
			store.db,
			{ attemptId: randomUUID(), startedAt: PACK_TIME, completedAt: PACK_TIME, source: "claude" },
			"gateway",
			undefined,
			artifacts,
			{ onNotStored: (record) => store.latePackRecords().add(record) },
		);
	}
}

it.each(["close", "closeAsync"] as const)("stores what still waits in %s", async (close) => {
	other.exec("BEGIN IMMEDIATE");
	const id = givePack();
	other.exec("ROLLBACK");
	await store[close]();
	expect(
		other.prepare("SELECT COUNT(*) FROM retrieval_exposures WHERE attempt_id = ?").pluck().get(id),
	).toBe(1);
	store = new MemoryStore(join(dir, "mem.sqlite"), { keysDir: join(dir, "keys") });
});

it("closes in limited time when the database stays busy, and says what was lost", () => {
	vi.useRealTimers();
	other.exec("BEGIN IMMEDIATE");
	givePack();
	givePack();
	const start = performance.now();
	store.close();
	expect(performance.now() - start).toBeLessThan(3_500);
	expect(warnings.mock.calls.flat().join()).toContain("lost 2 records of packs");
	other.exec("ROLLBACK");
	store = new MemoryStore(join(dir, "mem.sqlite"), { keysDir: join(dir, "keys") });
});
