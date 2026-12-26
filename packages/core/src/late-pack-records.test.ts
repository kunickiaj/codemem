/* A record of uses that the database didn't take in time is written later, as the pack was. */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { connect, type Database } from "./db.js";
import { MAX_LATE_PACK_RECORDS } from "./late-pack-records.js";
import { buildMemoryPackWithTrace, withShortPackWriteWait } from "./pack.js";
import { recordPromptPackArtifacts, recordPromptPackTerminal } from "./prompt-pack-ledger.js";
import { getRetrievalAttempt, type RecordRetrievalAttemptInput } from "./retrieval-ledger.js";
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
	// The host waits for this, so the others are left to the next retry.
	expect(uses(unrelated)).toBeUndefined();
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

const allUses = () =>
	store.db
		.prepare("SELECT memory_id FROM retrieval_exposures WHERE disposition = 'selected' ORDER BY 1")
		.pluck()
		.all();

it("stores the memories under another attempt when something else was stored about theirs", () => {
	other.exec("BEGIN IMMEDIATE");
	const id = givePack();
	other.exec("ROLLBACK");
	const metadata = { attemptId: id, startedAt: PACK_TIME, completedAt: PACK_TIME };
	const failure = recordPromptPackTerminal(store.db, metadata, "failed", "timeout", "retrieval");
	expect(failure.ok).toBe(true);
	vi.advanceTimersByTime(5_000);
	expect(uses(id)).toEqual([]);
	expect(allUses()).toEqual([memoryId]);
	expect(store.latePackRecords().size).toBe(0);
});

it.each([
	["doesn't repeat uses that were stored for the attempt at another time", "conversation", 1],
	["stores the uses again when the stored ones name no conversation", null, 2],
	["stores the uses again when the stored ones name another conversation", "other", 2],
] as const)("%s", (_name, streamId, count) => {
	other.exec("BEGIN IMMEDIATE");
	const id = givePack();
	other.exec("ROLLBACK");
	const metadata = {
		attemptId: id,
		startedAt: PACK_TIME,
		completedAt: "2026-04-01T10:00:09.000Z",
		source: "claude",
		streamId,
	};
	const artifacts = buildMemoryPackWithTrace(store, "gateway");
	const outcome = recordPromptPackArtifacts(store.db, metadata, "gateway", undefined, artifacts);
	expect(outcome.ok).toBe(true);
	vi.advanceTimersByTime(5_000);
	expect(allUses()).toHaveLength(count);
	const inConversation = store.db
		.prepare("SELECT COUNT(*) FROM retrieval_attempts WHERE stream_id = 'conversation'")
		.pluck();
	expect(inConversation.get()).toBe(1);
	expect(store.latePackRecords().size).toBe(0);
});

it("keeps both Spaces of a memory that moved between two packs of an attempt", () => {
	const artifacts = buildMemoryPackWithTrace(store, "gateway");
	const give = (attemptId: string) =>
		recordPromptPackArtifacts(
			store.db,
			{ attemptId, startedAt: PACK_TIME, completedAt: PACK_TIME, source: "claude" },
			"gateway",
			undefined,
			artifacts,
			{ onNotStored: (record) => store.latePackRecords().add(record) },
		);
	const before = store.get(memoryId)?.scope_id;
	const id = randomUUID();
	other.exec("BEGIN IMMEDIATE");
	give(id);
	other.exec("ROLLBACK");
	other.exec("UPDATE memory_items SET scope_id = 'another-space', rev = rev + 1");
	other.exec("BEGIN IMMEDIATE");
	give(id);
	give(id);
	expect(store.latePackRecords().size).toBe(2);
	other.exec("ROLLBACK");
	vi.advanceTimersByTime(5_000);
	const spaces = store.db.prepare("SELECT memory_scope_id FROM retrieval_exposures").pluck().all();
	expect(spaces).toEqual([before, "another-space"]);
});

it("keeps the uses of two copies of a memory apart", () => {
	const late = store.latePackRecords();
	const copy = (id: number) =>
		({
			attemptId: "018f2db4-f9d3-7a22-8d18-000000000001",
			selectedCount: 1,
			exposures: [
				{
					memoryId: id,
					memoryImportKey: "same key",
					memoryScopeId: "space",
					disposition: "selected",
				},
			],
		}) as unknown as RecordRetrievalAttemptInput;
	for (const id of [1, 2, 1, 2]) late.add(copy(id));
	expect(late.size).toBe(2);
});

it("keeps a record that says more memories were given out than it lists", () => {
	const late = store.latePackRecords();
	const record = {
		attemptId: randomUUID(),
		selectedCount: 1,
		exposures: [{ memoryId, rank: 1, disposition: "selected" }],
	} as unknown as RecordRetrievalAttemptInput;
	late.add(record);
	late.add(record);
	expect(late.size).toBe(1);
	late.add({ ...record, selectedCount: 2 });
	expect(late.size).toBe(2);
});

it("keeps one record of an attempt, and a second one only for other memories", () => {
	other.exec("BEGIN IMMEDIATE");
	const id = givePack();
	givePack("gateway", id.toUpperCase());
	expect(store.latePackRecords().size).toBe(1);
	other.exec("ROLLBACK");
	const second = store.remember(
		store.startSession({ cwd: dir }),
		"decision",
		"Gateway name",
		"Ada",
	);
	other.exec("BEGIN IMMEDIATE");
	givePack("gateway", id);
	givePack("gateway", id);
	givePack("gateway", id);
	expect(store.latePackRecords().size).toBe(2);
	other.exec("ROLLBACK");
	vi.advanceTimersByTime(5_000);
	expect(uses(id)).toHaveLength(1);
	expect(allUses()).toEqual([memoryId, memoryId, second]);
});

it("tries the other records when the database keeps refusing some, and still drops the oldest", () => {
	other.exec("BEGIN IMMEDIATE");
	const refused = [givePack(), givePack()];
	const next = givePack();
	// Until each was refused at least once.
	vi.advanceTimersByTime(10_000);
	other.exec("ROLLBACK");
	store.db.exec(`CREATE TEMP TRIGGER refuse BEFORE INSERT ON main.retrieval_attempts
		WHEN NEW.attempt_id IN ('${refused.join("', '")}')
		BEGIN SELECT RAISE(ABORT, 'disk trouble'); END`);
	vi.advanceTimersByTime(10_000);
	expect(refused.map(uses)).toEqual([undefined, undefined]);
	expect(uses(next)).toHaveLength(1);
	other.exec("BEGIN IMMEDIATE");
	recordAgain(MAX_LATE_PACK_RECORDS);
	store.db.exec("DROP TRIGGER refuse");
	other.exec("ROLLBACK");
	vi.advanceTimersByTime(10_000);
	expect(refused.map(uses)).toEqual([undefined, undefined]);
	expect(attempts()).toBe(MAX_LATE_PACK_RECORDS + 1);
});

it("writes a record at most twice in a retry when the database keeps reporting a conflict", () => {
	other.exec("BEGIN IMMEDIATE");
	givePack();
	other.exec("ROLLBACK");
	let writes = 0;
	store.db.function("count_write", () => {
		writes++;
		return null;
	});
	store.db.exec(`CREATE TEMP TRIGGER refuse BEFORE INSERT ON main.retrieval_attempts
		BEGIN SELECT count_write(); SELECT RAISE(ABORT, 'conflict'); END`);
	vi.advanceTimersByTime(100);
	expect(writes).toBe(2);
	expect(store.latePackRecords().size).toBe(1);
	store.db.exec("DROP TRIGGER refuse");
	vi.advanceTimersByTime(5_000);
	expect(allUses()).toEqual([memoryId]);
});

it("leaves the rest to the next retry when one has worked long enough", () => {
	other.exec("BEGIN IMMEDIATE");
	recordAgain(5);
	other.exec("ROLLBACK");
	const clock = vi.spyOn(performance, "now");
	let now = 0;
	clock.mockImplementation(() => {
		now += 20;
		return now;
	});
	vi.advanceTimersByTime(100);
	expect(attempts()).toBe(2);
	vi.advanceTimersByTime(5_000);
	expect(attempts()).toBe(5);
});

it("goes on after an unexpected error in a retry, and says when a record couldn't be made", () => {
	other.exec("BEGIN IMMEDIATE");
	const id = givePack();
	other.exec("ROLLBACK");
	vi.spyOn(store.db, "pragma").mockImplementationOnce(() => {
		throw new Error(TITLE);
	});
	vi.advanceTimersByTime(5_000);
	expect(uses(id)).toHaveLength(1);

	store.db.exec("ALTER TABLE retrieval_attempts RENAME TO away");
	vi.spyOn(store.db, "prepare").mockImplementation(() => {
		throw new Error(TITLE);
	});
	const artifacts = { response: { item_ids: [memoryId] } } as never;
	const metadata = { attemptId: randomUUID(), startedAt: PACK_TIME, completedAt: PACK_TIME };
	recordPromptPackArtifacts(store.db, metadata, "gateway", undefined, artifacts, {
		onNotStored: (record) => store.latePackRecords().add(record),
	});
	const logged = warnings.mock.calls.flat().join("\n");
	expect(logged).toContain("trying again");
	expect(logged).toContain("a pack was given out without a record");
	expect(logged).not.toContain(TITLE);
	vi.mocked(store.db.prepare).mockRestore();
	store.db.exec("ALTER TABLE away RENAME TO retrieval_attempts");
});
