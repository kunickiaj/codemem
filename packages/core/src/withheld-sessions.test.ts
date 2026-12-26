/* A conversation in which an unreadable memory was used isn't sent to the observer model. */
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { connect, type Database } from "./db.js";
import { replayBatchExtraction } from "./extraction-replay.js";
import { assertMayAsk } from "./held-sources.js";
import type { IngestOptions } from "./ingest-pipeline.js";
import type { ObserverClient } from "./observer-client.js";
import { withShortPackWriteWait } from "./pack.js";
import { recordPromptPackArtifacts, recordPromptPackTerminal } from "./prompt-pack-ledger.js";
import { recoverOneMissingAuthWindow } from "./raw-event-auth-recovery.js";
import { flushRawEvents } from "./raw-event-flush.js";
import { purgeExpiredRetrievalAttempts } from "./retrieval-ledger.js";
import { runLedgerRetentionPass } from "./retrieval-ledger-retention.js";
import { recordRetrievalSurface } from "./retrieval-surface-ledger.js";
import {
	type DeniableStore,
	openDeniableStore,
	writeAfterCommit,
	writeBefore,
	writeBeforeLock,
} from "./space-denial-test-fixtures.js";
import { MemoryStore } from "./store.js";
import { acquireViewerWriterLock, isViewerRunningElsewhere } from "./viewer-writer-lock.js";
import { holdViewerLockInAnotherProcess } from "./viewer-writer-lock-test-holder.js";
import { waitingUses } from "./waiting-uses.js";
import { extractionCheck, isSessionWithheld, withheldSessionReport } from "./withheld-sessions.js";

vi.mock("./viewer-writer-lock.js", async (original) => {
	const actual = await original<typeof import("./viewer-writer-lock.js")>();
	return { ...actual, isViewerRunningElsewhere: vi.fn(actual.isViewerRunningElsewhere) };
});

vi.mock("./vectors.js", async (original) => ({
	...(await original<typeof import("./vectors.js")>()),
	storeVectors: vi.fn(async () => {}),
}));

const FOUND =
	"<observation><type>discovery</type><title>Watering</title><narrative>The garden is watered twice a week in summer.</narrative></observation>";
const TALK = { source: "opencode", streamId: "talk" };
const LONG_AGO = "2020-01-01T00:00:00.000Z";

let dir: string;
let fixture: DeniableStore;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-withheld-"));
	fixture = await openDeniableStore(dir);
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.mocked(isViewerRunningElsewhere).mockReset();
	vi.unstubAllEnvs();
	fixture.store.close();
	rmSync(dir, { recursive: true, force: true });
});

function capture(streamId = "talk", tool: Record<string, unknown> = {}) {
	const { store } = fixture;
	const events = [
		{ type: "user_prompt", prompt_text: "How is the garden watered in summer?" },
		{
			type: "tool.execute.after",
			tool: "read",
			args: { filePath: "garden.md" },
			result: "tool-result-marker",
			...tool,
		},
	];
	for (const [index, payload] of events.entries())
		store.recordRawEvent({
			opencodeSessionId: streamId,
			eventId: `${streamId}-${index}`,
			eventType: payload.type,
			payload,
			tsWallMs: Date.now() - 1000 + index,
		});
	store.updateRawEventSessionMeta({ opencodeSessionId: streamId, lastSeenTsWallMs: Date.now() });
}

function use(
	memoryId: number,
	fields: Partial<Parameters<typeof recordRetrievalSurface>[1]> = {},
): string {
	const attemptId = randomUUID();
	const at = new Date().toISOString();
	const outcome = recordRetrievalSurface(fixture.store.db, {
		attemptId,
		surface: "prompt_pack",
		trigger: "automatic",
		startedAt: at,
		completedAt: at,
		retrievalStatus: "succeeded",
		deliveryStatus: "handed_off",
		selectedIds: [memoryId],
		recorderVersion: "test",
		source: "opencode",
		streamId: "talk",
		...fields,
	});
	expect(outcome).toMatchObject({ ok: true });
	return attemptId;
}

/** Stands for the real client, which asks for permission right before each request. */
function observer(answer: () => string = () => FOUND) {
	const sent: string[] = [];
	const settings = {
		observer: {
			observe: async (_system: string, user: string) => {
				assertMayAsk();
				sent.push(user);
				return { raw: answer(), parsed: null, provider: "test", model: "test" };
			},
			getStatus: () => ({
				provider: "test",
				model: "test",
				runtime: "api_http",
				auth: { source: "test", type: "test", hasToken: true },
			}),
		},
	} as unknown as IngestOptions;
	return { sent, settings };
}

const flush = (settings: IngestOptions, streamId = "talk") =>
	flushRawEvents(fixture.store, settings, { opencodeSessionId: streamId, maxEvents: 100 });

const batches = () =>
	fixture.store.db
		.prepare("SELECT status, attempt_count, error_type FROM raw_event_flush_batches")
		.all();

const extracted = () =>
	fixture.store.db
		.prepare("SELECT COUNT(*) FROM memory_items WHERE title = 'Watering'")
		.pluck()
		.get();

const lift = () => fixture.store.db.exec("DELETE FROM space_read_denials");

it("waits without a request, a batch or an attempt, and is sent after access returns", async () => {
	const { store, spaces, deny } = fixture;
	capture();
	use(spaces.unauthorizedId);
	deny();
	const { sent, settings } = observer();
	expect(await flush(settings)).toEqual({ flushed: 0, updatedState: 0 });
	expect(sent).toEqual([]);
	expect(batches()).toEqual([]);
	expect(store.rawEventFlushState("talk")).toBe(-1);
	expect(store.rawEventsSinceBySeq("talk")).toHaveLength(2);
	lift();
	expect(await flush(settings)).toEqual({ flushed: 2, updatedState: 1 });
	expect(sent).toHaveLength(1);
	expect(extracted()).toBe(1);
});

it("waits as well while the uses of a pack aren't stored yet", async () => {
	const { store, deny } = fixture;
	capture();
	capture("another talk");
	const artifacts = store.buildMemoryPackWithTrace("Unauthorized", 5);
	const at = new Date().toISOString();
	const other = connect(store.dbPath);
	other.exec("BEGIN IMMEDIATE");
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	withShortPackWriteWait(store.db, () =>
		recordPromptPackArtifacts(
			store.db,
			{
				attemptId: randomUUID(),
				startedAt: at,
				completedAt: at,
				source: "opencode",
				streamId: "talk",
			},
			"Unauthorized",
			undefined,
			artifacts,
			{ onNotStored: (record) => store.latePackRecords().add(record) },
		),
	);
	other.close();
	expect(store.latePackRecords().size).toBe(1);
	const { sent, settings } = observer();
	expect(isSessionWithheld(store, { source: "opencode", streamId: "talk" })).toBe(false);
	deny();
	expect(
		store.rawEventSessionsPendingIdleFlush(Date.now() + 1000, 10).map((s) => s.streamId),
	).toEqual(["another talk"]);
	await flush(settings);
	expect(sent).toEqual([]);
	expect(withheldSessionReport(store)).toMatchObject([{ space_id: null, sessions: 1 }]);
	vi.advanceTimersByTime(5_000);
	vi.useRealTimers();
	expect(store.latePackRecords().size).toBe(0);
	expect(waitingUses(store.db)).toEqual([]);
	await flush(settings);
	expect(sent).toEqual([]);
	await flush(settings, "another talk");
	expect(sent).toHaveLength(1);
});

it("leaves extraction to a Viewer in another process while a refusal is stored", async () => {
	const { store, spaces, dbPath, deny } = fixture;
	capture();
	use(spaces.authorizedId);
	const { sent, settings } = observer();
	const viewer = await holdViewerLockInAnotherProcess(dbPath);
	try {
		// Without a refusal there is nothing that a waiting record could tell.
		expect(isSessionWithheld(store, TALK)).toBe(false);
		expect(isViewerRunningElsewhere).not.toHaveBeenCalled();
		deny();
		expect(await flush(settings)).toEqual({ flushed: 0, updatedState: 0 });
		expect(sent).toEqual([]);
		expect(store.rawEventsSinceBySeq("talk")).toHaveLength(2);
		// The counts don't call every conversation withheld because of it.
		expect(withheldSessionReport(store)).toEqual([]);
	} finally {
		viewer.kill();
		await once(viewer, "exit");
	}
	expect(await flush(settings)).toEqual({ flushed: 2, updatedState: 1 });
	expect(sent).toHaveLength(1);
	const lock = acquireViewerWriterLock(dbPath);
	expect(isSessionWithheld(store, TALK)).toBe(false);
	lock.release();
});

it("waits for the next try when a refusal is stored while it is being checked", () => {
	const { store, spaces, deny } = fixture;
	capture();
	use(spaces.authorizedId);
	const transaction = store.db.transaction.bind(store.db);
	vi.spyOn(store.db, "transaction").mockImplementationOnce(((run: () => unknown) => {
		deny();
		return transaction(run);
	}) as never);
	expect(isSessionWithheld(store, TALK)).toBe(true);
	expect(isSessionWithheld(store, TALK)).toBe(false);
});

it("stops extraction and replay in another process when a Viewer starts before the request", async () => {
	const { store, spaces, dbPath, deny } = fixture;
	capture();
	use(spaces.authorizedId);
	deny();
	const { sent, settings } = observer();
	const { observe } = settings.observer;
	const running = vi.mocked(isViewerRunningElsewhere);
	settings.observer.observe = (...args) => {
		// Only the first lookup counts, because it comes before the snapshot.
		running.mockReset().mockReturnValueOnce(true).mockReturnValue(false);
		return observe(...args);
	};
	await flush(settings);
	expect(sent).toEqual([]);
	await flush(observer().settings);
	const batchId = Number(store.db.prepare("SELECT id FROM raw_event_flush_batches").pluck().get());
	const replay = () =>
		replayBatchExtraction(dbPath, settings.observer, { batchId, scenarioId: "simple-batch-shape" });
	await expect(replay()).rejects.toMatchObject({ code: "sources_unavailable" });
	running.mockReturnValue(true);
	await expect(replay()).rejects.toThrow("Stop the Viewer");
	expect(sent).toEqual([]);
});

/** A Viewer stores the use that waited and stops, right before step `step` of what `db` does. */
function viewerStopsBefore(step: number, db: Database): () => number {
	const running = vi.mocked(isViewerRunningElsewhere).mockReturnValue(true);
	const prepare = db.prepare.bind(db);
	let steps = 0;
	vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
		steps++;
		if (steps === step) {
			use(fixture.spaces.unauthorizedId);
			running.mockReturnValue(false);
		}
		return prepare(sql);
	}) as never);
	return () => steps;
}

it.each([1, 2, 3, 4, 5])("finds a use that a Viewer stored and stopped before step %i", (step) => {
	const { dbPath, deny } = fixture;
	capture();
	deny();
	const cli = new MemoryStore(dbPath, { keysDir: join(dir, "keys") });
	const steps = viewerStopsBefore(step, cli.db);
	const check = step % 2 ? () => !isSessionWithheld(cli, TALK) : extractionCheck(cli, TALK, []);
	expect(check()).toBe(false);
	expect(steps()).toBeGreaterThan(0);
	cli.close();
});

it("sends a session in which only readable memories were used", async () => {
	const { spaces, deny } = fixture;
	capture();
	use(spaces.authorizedId);
	use(spaces.unauthorizedId, {
		selectedIds: [],
		deliveryStatus: "not_attempted",
		candidateIds: [spaces.unauthorizedId],
	});
	use(spaces.unauthorizedId, { streamId: "another talk" });
	deny();
	const { sent, settings } = observer();
	await flush(settings);
	expect(sent).toHaveLength(1);
});

it("changes nothing for a Space without access while no refusal is stored", async () => {
	const { store, spaces } = fixture;
	capture();
	use(spaces.unauthorizedId);
	store.db
		.prepare("DELETE FROM scope_memberships WHERE scope_id = ?")
		.run(spaces.unauthorizedScopeId);
	expect(store.get(spaces.unauthorizedId)).toBeNull();
	const { sent, settings } = observer();
	await flush(settings);
	expect(sent).toHaveLength(1);
});

it.each([
	["whose memory is deleted", "DELETE FROM memory_items WHERE id = ?"],
	[
		"whose memory moved elsewhere",
		"UPDATE memory_items SET scope_id = 'local-default' WHERE id = ?",
	],
])("goes by the Space at the time of a use %s", (_name, change) => {
	const { store, spaces, deny } = fixture;
	capture();
	use(spaces.unauthorizedId);
	store.db.prepare(change).run(spaces.unauthorizedId);
	expect(isSessionWithheld(store, { source: "opencode", streamId: "talk" })).toBe(false);
	deny();
	expect(isSessionWithheld(store, { source: "opencode", streamId: "talk" })).toBe(true);
});

it("goes by the Space of now for a memory that moved to a refused one", () => {
	const { store, spaces, deny } = fixture;
	capture();
	use(spaces.personalId);
	deny();
	expect(isSessionWithheld(store, { source: "opencode", streamId: "talk" })).toBe(false);
	store.db
		.prepare("UPDATE memory_items SET scope_id = ? WHERE id = ?")
		.run(spaces.unauthorizedScopeId, spaces.personalId);
	expect(isSessionWithheld(store, { source: "opencode", streamId: "talk" })).toBe(true);
});

it.each([
	["forgotten", "UPDATE memory_items SET active = 0, deleted_at = '2026-04-03' WHERE id = ?"],
	["removed by cleanup", "DELETE FROM memory_items WHERE id = ?"],
])("isn't sent when a memory that moved to a refused Space is %s", async (_name, remove) => {
	const { store, spaces, deny } = fixture;
	const talk = { source: "opencode", streamId: "talk" };
	capture();
	use(spaces.personalId);
	deny();
	store.db
		.prepare("UPDATE memory_items SET scope_id = ?, import_key = 'moved' WHERE id = ?")
		.run(spaces.unauthorizedScopeId, spaces.personalId);
	store.db.prepare("UPDATE retrieval_exposures SET memory_import_key = 'moved'").run();
	expect(isSessionWithheld(store, talk)).toBe(true);
	store.db.prepare(remove).run(spaces.personalId);
	expect(isSessionWithheld(store, talk)).toBe(true);
	const { sent, settings } = observer();
	await flush(settings);
	expect(sent).toEqual([]);
	lift();
	await flush(settings);
	expect(sent).toHaveLength(1);
});

it("is sent when a memory of a readable Space is forgotten, and not when no row of it is left", () => {
	const { store, spaces, deny } = fixture;
	const talk = { source: "opencode", streamId: "talk" };
	store.db
		.prepare("UPDATE memory_items SET import_key = 'kept' WHERE id = ?")
		.run(spaces.personalId);
	capture();
	use(spaces.personalId);
	deny();
	store.db
		.prepare("UPDATE memory_items SET active = 0, deleted_at = '2026-04-03' WHERE id = ?")
		.run(spaces.personalId);
	expect(isSessionWithheld(store, talk)).toBe(false);
	store.db.prepare("DELETE FROM memory_items WHERE id = ?").run(spaces.personalId);
	expect(isSessionWithheld(store, talk)).toBe(true);
	expect(withheldSessionReport(store)).toEqual([
		{ space_id: null, sessions: 1, reason: "uses_unknown" },
	]);
});

it("finds a use that names the conversation in another way", () => {
	const { store, spaces, deny } = fixture;
	const talk = { source: "opencode", streamId: "talk" };
	capture();
	deny();
	const bySession = use(spaces.unauthorizedId, {
		source: "test",
		streamId: null,
		sessionId: store.getOrCreateSessionForOpencodeSession({
			opencodeSessionId: "talk",
			source: "opencode",
			cwd: dir,
			project: null,
			metadata: {},
			startedAt: LONG_AGO,
			toolVersion: "test",
		}),
	});
	expect(isSessionWithheld(store, talk)).toBe(true);
	store.db.prepare("DELETE FROM retrieval_attempts WHERE attempt_id = ?").run(bySession);
	expect(isSessionWithheld(store, talk)).toBe(false);
	use(spaces.unauthorizedId, { source: "mcp" });
	expect(isSessionWithheld(store, talk)).toBe(true);
});

it("drops the answer and counts no attempt when access ends during the request", async () => {
	const { store, spaces, deny } = fixture;
	capture();
	use(spaces.unauthorizedId);
	const { sent, settings } = observer(() => {
		deny();
		return FOUND;
	});
	expect(await flush(settings)).toEqual({ flushed: 0, updatedState: 0 });
	expect(sent).toHaveLength(1);
	expect(extracted()).toBe(0);
	expect(batches()).toEqual([
		{ status: "failed", attempt_count: 0, error_type: "SessionWithheldError" },
	]);
	expect(store.rawEventFlushState("talk")).toBe(-1);
	lift();
	expect(await flush(observer().settings)).toEqual({ flushed: 2, updatedState: 1 });
	expect(extracted()).toBe(1);
});

it("doesn't ask again when access ends before a repeat", async () => {
	const { spaces, deny } = fixture;
	const lossy = "<observation><type>discovery</type><title>Watering</title><narrative>The garden";
	capture("other talk");
	const readable = observer(() => lossy);
	await flush(readable.settings, "other talk").catch(() => {});
	expect(readable.sent.length).toBeGreaterThan(1);
	capture();
	use(spaces.unauthorizedId);
	const { sent, settings } = observer(() => {
		if (sent.length === 1) deny();
		return lossy;
	});
	expect(await flush(settings)).toEqual({ flushed: 0, updatedState: 0 });
	expect(sent).toHaveLength(1);
});

it("doesn't store what was extracted when access ends right before it is saved", async () => {
	const { store, spaces, deny } = fixture;
	capture();
	use(spaces.unauthorizedId);
	const { settings } = observer();
	const writable = store.assertSessionScopeWritable.bind(store);
	let checks = 0;
	vi.spyOn(store, "assertSessionScopeWritable").mockImplementation((sessionId) => {
		writable(sessionId);
		// The second check is the one in the transaction that saves the memories.
		checks += 1;
		if (checks === 2) deny();
	});
	expect(await flush(settings)).toEqual({ flushed: 0, updatedState: 0 });
	expect(checks).toBe(2);
	expect(extracted()).toBe(0);
});

it("leaves withheld sessions out of the lists that extraction works through", async () => {
	const { store, spaces, deny } = fixture;
	const failing = observer(() => {
		throw new Error("no answer");
	});
	for (const talk of ["talk", "other talk"]) {
		capture(talk);
		await flush(failing.settings, talk).catch(() => {});
	}
	use(spaces.unauthorizedId);
	const streams = (rows: Array<{ streamId: string }>) => rows.map((row) => row.streamId).sort();
	const waiting = () => [
		streams(store.rawEventSessionsPendingFlush()),
		streams(store.rawEventSessionsPendingFlush(null, "opencode")),
		streams(store.rawEventSessionsPendingIdleFlush(Date.now() + 1000)),
		streams(store.rawEventSessionsWithPendingQueue()),
	];
	expect(waiting()).toEqual(Array(4).fill(["other talk", "talk"]));
	deny();
	expect(waiting()).toEqual(Array(4).fill(["other talk"]));
	expect(store.rawEventSessionsPendingFlush(1)).toHaveLength(1);
});

it("keeps a session withheld after its record of uses expired", async () => {
	const { store, spaces, deny } = fixture;
	const now = new Date().toISOString();
	const remaining = () =>
		store.db.prepare("SELECT attempt_id FROM retrieval_attempts").pluck().all();
	capture();
	const kept = use(spaces.unauthorizedId, { startedAt: LONG_AGO, completedAt: LONG_AGO });
	const alsoKept = use(spaces.authorizedId, { startedAt: LONG_AGO, completedAt: LONG_AGO });
	use(spaces.unauthorizedId, {
		streamId: "nothing captured",
		startedAt: LONG_AGO,
		completedAt: LONG_AGO,
	});
	deny();
	await runLedgerRetentionPass(store.db, { now });
	expect(remaining().sort()).toEqual([kept, alsoKept].sort());
	const { sent, settings } = observer();
	await flush(settings);
	expect(sent).toEqual([]);
	lift();
	await flush(settings);
	expect(sent).toHaveLength(1);
	deny();
	await runLedgerRetentionPass(store.db, { now });
	expect(remaining()).toEqual([]);
});

it("counts withheld sessions per Space with the reason", () => {
	const { store, spaces, deny } = fixture;
	const spaceId = spaces.unauthorizedScopeId;
	for (const streamId of ["talk", "other talk"]) {
		capture(streamId);
		use(spaces.unauthorizedId, { streamId });
		use(spaces.unauthorizedId, { streamId });
	}
	expect(withheldSessionReport(store)).toEqual([]);
	deny();
	expect(withheldSessionReport(store)).toEqual([
		{ space_id: spaceId, sessions: 2, reason: "device_removed" },
	]);
	store.db.prepare("DELETE FROM scope_memberships WHERE scope_id = ?").run(spaceId);
	expect(withheldSessionReport(store)).toEqual([
		{ space_id: spaceId, sessions: 2, reason: "no_access" },
	]);
	store.updateRawEventFlushState("other talk", 1);
	expect(withheldSessionReport(store)).toMatchObject([{ sessions: 1 }]);
});

it("doesn't recover an earlier failed extraction while the session is withheld", async () => {
	const { store, spaces, deny } = fixture;
	capture();
	const kept = use(spaces.unauthorizedId, { startedAt: LONG_AGO, completedAt: LONG_AGO });
	store.getOrCreateSessionForOpencodeSession({
		opencodeSessionId: "talk",
		source: "opencode",
		cwd: dir,
		project: null,
		metadata: {},
		startedAt: LONG_AGO,
		toolVersion: "raw_events",
	});
	const { batchId } = store.getOrCreateRawEventFlushBatch(
		"talk",
		"opencode",
		0,
		1,
		"raw_events_v1",
	);
	store.db
		.prepare(`UPDATE raw_event_flush_batches SET status = 'gave_up',
			observer_error_code = 'auth_missing' WHERE id = ?`)
		.run(batchId);
	store.updateRawEventFlushState("talk", 1);
	deny();
	const { sent, settings } = observer();
	expect(await recoverOneMissingAuthWindow(store, settings)).toBe(false);
	expect(batches()).toHaveLength(1);
	await runLedgerRetentionPass(store.db);
	expect(store.db.prepare("SELECT attempt_id FROM retrieval_attempts").pluck().all()).toEqual([
		kept,
	]);
	lift();
	const ending = observer(() => {
		deny();
		return FOUND;
	});
	await expect(recoverOneMissingAuthWindow(store, ending.settings)).rejects.toMatchObject({
		code: "sources_unavailable",
	});
	expect(batches()).toContainEqual({
		status: "failed",
		attempt_count: 0,
		error_type: "SessionWithheldError",
	});
	lift();
	expect(await recoverOneMissingAuthWindow(store, settings)).toBe(true);
	expect(sent).toHaveLength(1);
});

it.each([
	[
		"a command of codemem",
		{ tool: "bash", args: { command: "cd garden && codemem search water" } },
	],
	["a tool that runs others", { tool: "execute", execution_wrapper: true }],
])("leaves out the output of %s once a refusal is stored", async (_name, tool) => {
	const { deny } = fixture;
	const { sent, settings } = observer();
	capture("before", tool);
	await flush(settings, "before");
	expect(sent.at(-1)).toContain("tool-result-marker");
	deny();
	capture("after", tool);
	await flush(settings, "after");
	expect(sent).toHaveLength(2);
	expect(sent.at(-1)).toContain("How is the garden watered");
	expect(sent.at(-1)).not.toContain("tool-result-marker");
	capture("unrelated", { tool: "bash", args: { command: "cat ../codemem-notes.md" } });
	await flush(settings, "unrelated");
	expect(sent.at(-1)).toContain("tool-result-marker");
});

it("replays an extraction only when the record of uses shows readable memories", async () => {
	const { store, spaces, dbPath, deny } = fixture;
	capture("talk", { tool: "bash", args: { command: "codemem recent" } });
	await flush(observer().settings);
	const batchId = Number(store.db.prepare("SELECT id FROM raw_event_flush_batches").pluck().get());
	const { sent, settings } = observer();
	const replay = (asked: ObserverClient = settings.observer) =>
		replayBatchExtraction(dbPath, asked, { batchId, scenarioId: "simple-batch-shape" });
	await replay();
	expect(sent).toHaveLength(1);
	deny();
	await expect(replay()).rejects.toThrow("Nothing records which memories were used");
	use(spaces.authorizedId);
	await replay();
	expect(sent).toHaveLength(2);
	expect(sent[0]).toContain("tool-result-marker");
	expect(sent[1]).not.toContain("tool-result-marker");
	use(spaces.unauthorizedId);
	await expect(replay()).rejects.toThrow("may not read any more");
	lift();
	const ending = observer(() => {
		deny();
		return FOUND;
	});
	await expect(replay(ending.settings.observer)).rejects.toMatchObject({
		code: "sources_unavailable",
	});
	expect(sent).toHaveLength(2);
});

it("isn't sent when more memories were returned than recorded", async () => {
	const { store, spaces, deny } = fixture;
	const { sent, settings } = observer();
	const session = Number(store.db.prepare("SELECT MIN(id) FROM sessions").pluck().get());
	const readable = Array.from({ length: 50 }, (_, index) =>
		store.remember(session, "discovery", `Garden ${index}`, `Bed number ${index}.`, 0.8),
	);
	for (const streamId of ["fifty", "more"]) capture(streamId);
	use(0, { selectedIds: readable, streamId: "fifty", source: "mcp", surface: "mcp_recent" });
	use(0, {
		selectedIds: [...readable, spaces.unauthorizedId],
		streamId: "more",
		source: "mcp",
		surface: "mcp_recent",
	});
	deny();
	await flush(settings, "fifty");
	expect(sent).toHaveLength(1);
	await flush(settings, "more");
	expect(sent).toHaveLength(1);
	expect(withheldSessionReport(store)).toEqual([
		{ space_id: null, sessions: 1, reason: "uses_unknown" },
	]);
	lift();
	await flush(settings, "more");
	expect(sent).toHaveLength(2);
});

const SHELL = { tool: "bash", args: { command: "codemem recent" } };

it.each([
	["before the request", { early: true, answer: FOUND }, 0],
	[
		"before a repeat",
		{
			early: false,
			answer: "<observation><type>discovery</type><title>Watering</title><narrative>",
		},
		1,
	],
	["with the answer", { early: false, answer: FOUND }, 1],
])("doesn't use untraced output when the first refusal comes %s", async (_name, when, requests) => {
	const { store, spaces, deny } = fixture;
	capture("talk", SHELL);
	use(spaces.authorizedId);
	const { sent, settings } = observer(() => {
		if (sent.length === 1 && !when.early) deny();
		return when.answer;
	});
	const { observe } = settings.observer;
	settings.observer.observe = (...args) => {
		if (when.early) deny();
		return observe(...args);
	};
	expect(await flush(settings)).toEqual({ flushed: 0, updatedState: 0 });
	expect(sent).toHaveLength(requests);
	expect(extracted()).toBe(0);
	expect(store.rawEventFlushState("talk")).toBe(-1);
	expect(batches()).toMatchObject([{ attempt_count: 0 }]);
	const later = observer();
	expect(await flush(later.settings)).toEqual({ flushed: 2, updatedState: 1 });
	expect(later.sent).toHaveLength(1);
	expect(later.sent[0]).not.toContain("tool-result-marker");
});

it("doesn't store what untraced output led to when the first refusal comes before it is saved", async () => {
	const { store, spaces, deny } = fixture;
	capture("talk", SHELL);
	use(spaces.authorizedId);
	const writable = store.assertSessionScopeWritable.bind(store);
	let checks = 0;
	vi.spyOn(store, "assertSessionScopeWritable").mockImplementation((sessionId) => {
		writable(sessionId);
		checks += 1;
		if (checks === 2) deny();
	});
	expect(await flush(observer().settings)).toEqual({ flushed: 0, updatedState: 0 });
	expect(extracted()).toBe(0);
});

it("keeps the events when access ends before an answer without memories is recorded", async () => {
	const { store, spaces, deny } = fixture;
	capture();
	use(spaces.unauthorizedId);
	const writable = store.assertSessionScopeWritable.bind(store);
	let checks = 0;
	const spy = vi.spyOn(store, "assertSessionScopeWritable").mockImplementation((sessionId) => {
		writable(sessionId);
		checks += 1;
		if (checks === 2) deny();
	});
	const { settings } = observer(() => '<skip_summary reason="low-signal"/>');
	expect(await flush(settings)).toEqual({ flushed: 0, updatedState: 0 });
	expect(checks).toBe(2);
	expect(store.rawEventFlushState("talk")).toBe(-1);
	spy.mockRestore();
	lift();
	expect(await flush(settings)).toEqual({ flushed: 2, updatedState: 1 });
});

it.each([
	["has nothing to extract", "started", 0],
	["failed too often", "failed", 50],
] as const)(
	"keeps events of a session that %s when access ends first",
	async (_name, status, attempts) => {
		const { store, dbPath, spaces, deny } = fixture;
		if (attempts > 0) capture();
		else {
			store.recordRawEvent({
				opencodeSessionId: "talk",
				eventId: "idle",
				eventType: "session.idle",
				payload: { type: "session.idle" },
				tsWallMs: Date.now(),
			});
		}
		use(spaces.unauthorizedId);
		const last = store.rawEventsSinceBySeq("talk").length - 1;
		const { batchId } = store.getOrCreateRawEventFlushBatch(
			"talk",
			"opencode",
			0,
			last,
			"raw_events_v1",
		);
		store.db
			.prepare("UPDATE raw_event_flush_batches SET status = ?, attempt_count = ? WHERE id = ?")
			.run(status, attempts, batchId);
		const { sent, settings } = observer();
		const denied = writeBefore("FROM raw_event_flush_batches", dbPath, (db) => deny(undefined, db));
		expect(await flush(settings)).toEqual({ flushed: 0, updatedState: 0 });
		expect(denied()).toBe(true);
		expect(store.rawEventFlushState("talk")).toBe(-1);
		expect(batches()).toMatchObject([{ status }]);
		lift();
		await flush(settings);
		expect(store.rawEventFlushState("talk")).toBe(last);
		expect(sent).toEqual([]);
	},
);

it("makes no batch when access ends right before it would", async () => {
	const { store, dbPath, spaces, deny } = fixture;
	capture();
	use(spaces.unauthorizedId);
	const denied = writeBeforeLock(store.db, dbPath, (db) => deny(undefined, db));
	const { sent, settings } = observer();
	expect(await flush(settings)).toEqual({ flushed: 0, updatedState: 0 });
	expect(denied()).toBe(true);
	expect(batches()).toEqual([]);
	expect(sent).toEqual([]);
	lift();
	expect(await flush(settings)).toEqual({ flushed: 2, updatedState: 1 });
});

it("doesn't move on past a finished batch when access ends right before", async () => {
	const { store, dbPath, spaces, deny } = fixture;
	capture();
	use(spaces.unauthorizedId);
	const { batchId } = store.getOrCreateRawEventFlushBatch(
		"talk",
		"opencode",
		0,
		1,
		"raw_events_v1",
	);
	store.updateRawEventFlushBatchStatus(batchId, "completed");
	// The batch is looked up in a transaction of its own, before the one that moves on.
	const denied = writeAfterCommit(store.db, dbPath, (db) => deny(undefined, db));
	const { settings } = observer();
	expect(await flush(settings)).toEqual({ flushed: 0, updatedState: 0 });
	expect(denied()).toBe(true);
	expect(store.rawEventFlushState("talk")).toBe(-1);
	lift();
	expect(await flush(settings)).toEqual({ flushed: 0, updatedState: 1 });
	expect(store.rawEventFlushState("talk")).toBe(1);
});

it("removes an old record completely while another Space is refused", async () => {
	const { store, spaces, deny } = fixture;
	const count = (table: string) => store.db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get();
	capture();
	use(spaces.authorizedId, { startedAt: LONG_AGO, completedAt: LONG_AGO });
	deny();
	expect(purgeExpiredRetrievalAttempts(store.db)).toBe(1);
	expect(count("retrieval_attempts")).toBe(0);
	expect(count("retrieval_exposures")).toBe(0);
	const { sent, settings } = observer();
	await flush(settings);
	expect(sent).toHaveLength(1);
});

it("doesn't wait for access with nothing left to recover", async () => {
	const { store, spaces, deny } = fixture;
	capture();
	use(spaces.unauthorizedId, { startedAt: LONG_AGO, completedAt: LONG_AGO });
	const batch = (version: string) =>
		store.getOrCreateRawEventFlushBatch("talk", "opencode", 0, 1, version).batchId;
	store.db
		.prepare(`UPDATE raw_event_flush_batches SET status = 'gave_up',
			observer_error_code = 'auth_missing' WHERE id = ?`)
		.run(batch("raw_events_v1"));
	store.updateRawEventFlushBatchStatus(batch("raw_events_auth_recovery_v1"), "completed");
	store.updateRawEventFlushState("talk", 1);
	deny();
	expect(withheldSessionReport(store)).toHaveLength(1);
	const { sent, settings } = observer();
	expect(await recoverOneMissingAuthWindow(store, settings)).toBe(false);
	expect(withheldSessionReport(store)).toEqual([]);
	expect(purgeExpiredRetrievalAttempts(store.db)).toBe(1);
	expect(sent).toEqual([]);
});

it("keeps the record of a use when access ends right before old records are removed", () => {
	const { store, spaces, deny } = fixture;
	capture();
	const kept = use(spaces.unauthorizedId, { startedAt: LONG_AGO, completedAt: LONG_AGO });
	const transaction = store.db.transaction.bind(store.db);
	const spy = vi.spyOn(store.db, "transaction").mockImplementation(((work: () => unknown) => {
		deny();
		return transaction(work);
	}) as never);
	expect(purgeExpiredRetrievalAttempts(store.db)).toBe(0);
	expect(spy).toHaveBeenCalledOnce();
	expect(store.db.prepare("SELECT attempt_id FROM retrieval_attempts").pluck().get()).toBe(kept);
});

it("stays withheld when access to one Space returns while that to another ends", async () => {
	const { store, spaces, deny } = fixture;
	const talk = { source: "opencode", streamId: "talk" };
	const { authorizedId, unauthorizedId } = spaces;
	capture();
	for (const id of [authorizedId, unauthorizedId])
		use(id, { startedAt: LONG_AGO, completedAt: LONG_AGO });
	const other = String(
		store.db.prepare("SELECT scope_id FROM memory_items WHERE id = ?").pluck().get(authorizedId),
	);
	deny();
	await runLedgerRetentionPass(store.db);
	deny(other);
	store.db.prepare("DELETE FROM space_read_denials WHERE scope_id <> ?").run(other);
	expect(store.get(unauthorizedId)).not.toBeNull();
	expect(isSessionWithheld(store, talk)).toBe(true);
});

it.each(["failed", "skipped"] as const)(
	"doesn't replay after a lookup that %s only",
	async (status) => {
		const { store, dbPath, spaces, deny } = fixture;
		capture();
		await flush(observer().settings);
		const batchId = Number(
			store.db.prepare("SELECT id FROM raw_event_flush_batches").pluck().get(),
		);
		const at = new Date().toISOString();
		const attempt = {
			attemptId: randomUUID(),
			source: "opencode",
			streamId: "talk",
			startedAt: at,
		};
		expect(recordPromptPackTerminal(store.db, attempt, status, "timeout", "build")).toMatchObject({
			ok: true,
		});
		deny();
		const { sent, settings } = observer();
		const replay = () =>
			replayBatchExtraction(dbPath, settings.observer, {
				batchId,
				scenarioId: "simple-batch-shape",
			});
		await expect(replay()).rejects.toThrow("Nothing records which memories were used");
		expect(sent).toEqual([]);
		use(spaces.authorizedId);
		await replay();
		expect(sent).toHaveLength(1);
	},
);

it("stops a replay with untraced output when the first refusal comes before the request", async () => {
	const { store, dbPath, spaces, deny } = fixture;
	capture("talk", SHELL);
	await flush(observer().settings);
	use(spaces.authorizedId);
	const batchId = Number(store.db.prepare("SELECT id FROM raw_event_flush_batches").pluck().get());
	const { sent, settings } = observer();
	const { observe } = settings.observer;
	settings.observer.observe = (...args) => {
		deny();
		return observe(...args);
	};
	await expect(
		replayBatchExtraction(dbPath, settings.observer, { batchId, scenarioId: "simple-batch-shape" }),
	).rejects.toMatchObject({ code: "sources_unavailable" });
	expect(sent).toEqual([]);
});
