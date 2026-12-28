import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it } from "vitest";
import { captureScannerFromConfig, createCaptureScanner } from "./capture-secrets.js";
import { connect } from "./db.js";
import {
	ingestRawEvents,
	RawEventIngestValidationError,
	validateRawEvents,
} from "./raw-event-ingest.js";
import { MemoryStore } from "./store.js";
import { initTestSchema } from "./test-utils.js";

const cleanupPaths: string[] = [];
const requireFromCore = createRequire(import.meta.url);
const betterSqlitePath = requireFromCore.resolve("better-sqlite3");

function createStore(): MemoryStore {
	return new MemoryStore(createDbPath());
}

function createDbPath(): string {
	const dir = mkdtempSync(join(tmpdir(), "codemem-raw-event-ingest-"));
	cleanupPaths.push(dir);
	const dbPath = join(dir, "test.sqlite");
	const db = connect(dbPath);
	initTestSchema(db);
	db.close();
	return dbPath;
}

function persistedRows(store: MemoryStore): unknown[] {
	return store.db
		.prepare(
			`SELECT source, stream_id, opencode_session_id, event_id, event_seq,
				event_type, ts_wall_ms, ts_mono_ms, payload_json
			 FROM raw_events ORDER BY source, stream_id, event_seq`,
		)
		.all();
}

function startCompetingRawEventBatch(dbPath: string, sessionId: string): Worker {
	return new Worker(
		`
			const { parentPort, workerData } = require("node:worker_threads");
			const Database = require(workerData.betterSqlitePath);
			const db = new Database(workerData.dbPath);
			db.pragma("busy_timeout = 5000");
			db.exec("BEGIN IMMEDIATE");
			const now = new Date().toISOString();
			db.prepare(
				"INSERT INTO raw_event_sessions(source, stream_id, opencode_session_id, last_received_event_seq, updated_at) VALUES ('opencode', ?, ?, 1, ?)",
			).run(workerData.sessionId, workerData.sessionId, now);
			const insert = db.prepare(
				"INSERT INTO raw_events(source, stream_id, opencode_session_id, event_id, event_seq, event_type, payload_json, created_at) VALUES ('opencode', ?, ?, ?, ?, 'prompt', '{}', ?)",
			);
			insert.run(workerData.sessionId, workerData.sessionId, "event-shared", 0, now);
			insert.run(workerData.sessionId, workerData.sessionId, "event-worker", 1, now);
			parentPort.postMessage("locked");
			setTimeout(() => {
				db.exec("COMMIT");
				db.close();
			}, 100);
		`,
		{ eval: true, workerData: { betterSqlitePath, dbPath, sessionId } },
	);
}

function waitForWorker(worker: Worker, event: "message" | "exit"): Promise<unknown[]> {
	return new Promise((resolve, reject) => {
		worker.once(event, (...args) => resolve(args));
		worker.once("error", reject);
	});
}

afterEach(() => {
	for (const path of cleanupPaths.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe("OpenCode V2 stream attribution", () => {
	it.each(["cwd", "project"])(
		"captures a moved session's changed %s without relabeling retained events",
		(field) => {
			const store = createStore();
			const original = {
				source: "opencode",
				session_id: "moving-session",
				event_id: "first",
				event_type: "user_prompt",
				host_generation: "v2",
				cwd: "/synthetic/private",
				project: "private",
				payload: { prompt_text: "Synthetic private finding" },
			};
			try {
				const first = ingestRawEvents(store, original).sessions[0].streamId;
				const moved = {
					...original,
					event_id: "second",
					[field]: field === "cwd" ? "/synthetic/shared" : "shared",
				};
				expect(ingestRawEvents(store, moved)).toMatchObject({
					inserted: 1,
					skipped: 0,
					received: 1,
				});
				expect(
					store.db
						.prepare("SELECT skipped_conflict FROM raw_event_ingest_stats WHERE id = 1")
						.get(),
				).toEqual({ skipped_conflict: 0 });
				expect(persistedRows(store)).toHaveLength(2);
				expect(
					store.db
						.prepare("SELECT cwd, project FROM raw_event_sessions WHERE stream_id = ?")
						.get(first),
				).toEqual({ cwd: original.cwd, project: original.project });
			} finally {
				store.close();
			}
		},
	);

	it.each(["v2", undefined])(
		"separates locations within a V2 batch (first host=%s)",
		(firstHost) => {
			const store = createStore();
			const event = {
				session_id: "moving-session",
				event_type: "user_prompt",
				host_generation: "v2",
				payload: { prompt_text: "Synthetic finding" },
			};
			try {
				expect(
					ingestRawEvents(store, {
						source: "opencode",
						events: [
							{
								...event,
								host_generation: firstHost,
								event_id: "first",
								cwd: "/synthetic/private",
								project: "private",
							},
							{ ...event, event_id: "second", cwd: "/synthetic/shared", project: "shared" },
						],
					}),
				).toMatchObject({ inserted: 2, skipped: 0, received: 2 });
				expect(persistedRows(store)).toHaveLength(2);
			} finally {
				store.close();
			}
		},
	);
});

describe("ingestRawEvents schema compatibility", () => {
	it("retains V2 host provenance without changing the stream source", () => {
		const dbPath = createDbPath();
		const db = connect(dbPath);
		try {
			const event = {
				source: "opencode",
				session_id: "mixed-client",
				event_id: "v2-event",
				event_type: "user_prompt",
				payload: { prompt_text: "synthetic" },
				host_generation: "v2",
			};
			ingestRawEvents({ db, captureScanner: captureScannerFromConfig() }, event);
			const stored = db
				.prepare("SELECT source, payload_json FROM raw_events WHERE event_id = ?")
				.get("v2-event") as { source: string; payload_json: string };
			expect(stored.source).toBe("opencode");
			expect(JSON.parse(stored.payload_json).codemem_host_generation).toBe("v2");
			ingestRawEvents(
				{ db, captureScanner: captureScannerFromConfig() },
				{
					...event,
					event_id: "spoofed-v1-event",
					host_generation: undefined,
					payload: { codemem_host_generation: "v2", prompt_text: "synthetic" },
				},
			);
			const legacy = db
				.prepare("SELECT payload_json FROM raw_events WHERE event_id = ?")
				.get("spoofed-v1-event") as { payload_json: string };
			expect(JSON.parse(legacy.payload_json)).not.toHaveProperty("codemem_host_generation");
			ingestRawEvents(
				{ db, captureScanner: captureScannerFromConfig() },
				{
					...event,
					event_id: "top-level-wins",
					payload: { codemem_host_generation: "v1", prompt_text: "synthetic" },
				},
			);
			const marked = db
				.prepare("SELECT payload_json FROM raw_events WHERE event_id = ?")
				.get("top-level-wins") as { payload_json: string };
			expect(JSON.parse(marked.payload_json).codemem_host_generation).toBe("v2");
			expect(() =>
				ingestRawEvents(
					{ db, captureScanner: captureScannerFromConfig() },
					{ ...event, event_id: "bad", host_generation: "v1" },
				),
			).toThrow("host_generation must be v2 on an opencode event");
		} finally {
			db.close();
		}
	});

	it("adds capture context storage before ingesting into an existing database", () => {
		const dbPath = createDbPath();
		const db = connect(dbPath);
		try {
			db.exec("DROP INDEX idx_raw_events_capture_context");
			db.exec("ALTER TABLE raw_events DROP COLUMN capture_context_json");

			expect(
				ingestRawEvents(
					{ db, captureScanner: captureScannerFromConfig() },
					{
						source: "opencode",
						session_id: "session-legacy-sidecar",
						event_id: "event-legacy-sidecar-1",
						event_type: "user_prompt",
						payload: { prompt_text: "ordinary prompt" },
					},
				),
			).toMatchObject({ inserted: 1, skipped: 0 });

			const brief = "delegated task";
			ingestRawEvents(
				{ db, captureScanner: captureScannerFromConfig() },
				{
					source: "opencode",
					session_id: "session-legacy-sidecar",
					event_id: "event-legacy-sidecar-2",
					event_type: "user_prompt",
					payload: { prompt_text: brief },
					capture_context: {
						version: 1,
						host: "opencode-v1",
						origin: "delegated_brief",
						parent_session_id: "session-parent",
						child_session_id: "session-legacy-sidecar",
						task_call_id: "task-call-1",
						message_id: "message-1",
						requested_agent: "explore",
						current_agent: "explore",
						brief_sha256: createHash("sha256").update(brief).digest("hex"),
					},
				},
			);
			const row = db
				.prepare("SELECT capture_context_json FROM raw_events WHERE event_id = ?")
				.get("event-legacy-sidecar-2") as {
				capture_context_json: string;
			};
			expect(JSON.parse(row.capture_context_json)).toMatchObject({
				origin: "delegated_brief",
				parent_session_id: "session-parent",
			});
		} finally {
			db.close();
		}
	});
});

describe("MemoryStore.recordRawEventsBatch", () => {
	it("reconciles the session sequence inside the transaction after insert conflicts", () => {
		const store = createStore();
		const sessionId = "session-batch-conflict";
		try {
			store.db.exec(`
				CREATE TRIGGER inject_raw_event_batch_conflict
				AFTER UPDATE OF last_received_event_seq ON raw_event_sessions
				WHEN NEW.source = 'opencode'
					AND NEW.stream_id = '${sessionId}'
					AND NEW.last_received_event_seq = 1
				BEGIN
					INSERT INTO raw_events(
						source, stream_id, opencode_session_id, event_id, event_seq,
						event_type, payload_json, created_at
					) VALUES (
						'opencode', '${sessionId}', '${sessionId}', 'event-tail-conflict', 0,
						'prompt', '{}', '2026-09-17T00:00:00.000Z'
					);
				END
			`);

			const conflicted = store.recordRawEventsBatch(sessionId, [
				{ event_id: "event-sequence-conflict", event_type: "prompt", payload: {} },
				{ event_id: "event-tail-conflict", event_type: "prompt", payload: {} },
			]);
			expect(conflicted).toEqual({ inserted: 0, skipped: 2 });
			expect(store.rawEventSessionMeta(sessionId)).toMatchObject({
				last_received_event_seq: 0,
			});

			store.db.exec("DROP TRIGGER inject_raw_event_batch_conflict");
			expect(
				store.recordRawEventsBatch(sessionId, [
					{ event_id: "event-after-conflict", event_type: "assistant", payload: {} },
					{ event_id: "event-tail-conflict", event_type: "prompt", payload: {} },
				]),
			).toEqual({ inserted: 1, skipped: 1 });

			const rows = store.db
				.prepare("SELECT event_id, event_seq FROM raw_events ORDER BY event_seq")
				.all();
			expect(rows).toEqual([
				{ event_id: "event-tail-conflict", event_seq: 0 },
				{ event_id: "event-after-conflict", event_seq: 1 },
			]);
			store.updateRawEventSessionMeta({
				opencodeSessionId: sessionId,
				lastSeenTsWallMs: 1_789_603_200_000,
			});
			expect(store.rawEventSessionsPendingFlush()).toContainEqual({
				source: "opencode",
				streamId: sessionId,
			});
		} finally {
			store.close();
		}
	});
});

describe("MemoryStore.recordRawEventsBatch retention", () => {
	it("never reconciles below a pruned flush watermark", () => {
		const store = createStore();
		const sessionId = "session-pruned-watermark";
		try {
			const seeded = Array.from({ length: 6 }, (_, index) => ({
				event_id: `event-seed-${index}`,
				event_type: "prompt",
				payload: {},
			}));
			expect(store.recordRawEventsBatch(sessionId, seeded)).toEqual({ inserted: 6, skipped: 0 });
			store.updateRawEventFlushState(sessionId, 5);
			store.db
				.prepare("UPDATE raw_events SET ts_wall_ms = CASE WHEN event_seq = 0 THEN NULL ELSE 0 END")
				.run();
			expect(store.purgeRawEvents(1)).toBe(5);

			store.db.exec(`
				CREATE TRIGGER inject_pruned_watermark_conflict
				AFTER UPDATE OF last_received_event_seq ON raw_event_sessions
				WHEN NEW.stream_id = '${sessionId}' AND NEW.last_received_event_seq = 7
				BEGIN
					INSERT INTO raw_events(
						source, stream_id, opencode_session_id, event_id, event_seq,
						event_type, payload_json, created_at
					) VALUES (
						'opencode', '${sessionId}', '${sessionId}', 'event-pruned-tail', 1,
						'prompt', '{}', '2026-09-17T00:00:00.000Z'
					);
				END
			`);
			expect(
				store.recordRawEventsBatch(sessionId, [
					{ event_id: "event-after-prune", event_type: "assistant", payload: {} },
					{ event_id: "event-pruned-tail", event_type: "prompt", payload: {} },
				]),
			).toEqual({ inserted: 1, skipped: 1 });
			expect(store.rawEventSessionMeta(sessionId)).toMatchObject({
				last_flushed_event_seq: 5,
				last_received_event_seq: 6,
			});

			store.db.exec("DROP TRIGGER inject_pruned_watermark_conflict");
			expect(
				store.recordRawEventsBatch(sessionId, [
					{ event_id: "event-after-watermark", event_type: "assistant", payload: {} },
				]),
			).toEqual({ inserted: 1, skipped: 0 });
			store.updateRawEventSessionMeta({
				opencodeSessionId: sessionId,
				lastSeenTsWallMs: Date.now(),
			});

			const pendingRows = store.db
				.prepare(
					"SELECT event_id, event_seq FROM raw_events WHERE event_seq > 5 ORDER BY event_seq",
				)
				.all();
			expect(pendingRows).toEqual([
				{ event_id: "event-after-prune", event_seq: 6 },
				{ event_id: "event-after-watermark", event_seq: 7 },
			]);
			expect(store.rawEventSessionsPendingFlush()).toContainEqual({
				source: "opencode",
				streamId: sessionId,
			});
		} finally {
			store.close();
		}
	});
});

describe("MemoryStore.recordRawEventsBatch concurrency", () => {
	it("waits for an overlapping writer before deduplicating and allocating", async () => {
		const dbPath = createDbPath();
		const store = new MemoryStore(dbPath);
		const sessionId = "session-overlapping-batches";
		const worker = startCompetingRawEventBatch(dbPath, sessionId);
		try {
			const completed = waitForWorker(worker, "exit");
			expect(await waitForWorker(worker, "message")).toEqual(["locked"]);
			expect(
				store.recordRawEventsBatch(sessionId, [
					{ event_id: "event-shared", event_type: "prompt", payload: {} },
					{ event_id: "event-second", event_type: "assistant", payload: {} },
				]),
			).toEqual({ inserted: 1, skipped: 1 });
			expect(await completed).toEqual([0]);

			const rows = store.db
				.prepare("SELECT event_id, event_seq FROM raw_events ORDER BY event_seq")
				.all();
			expect(rows).toEqual([
				{ event_id: "event-shared", event_seq: 0 },
				{ event_id: "event-worker", event_seq: 1 },
				{ event_id: "event-second", event_seq: 2 },
			]);
			expect(store.rawEventSessionMeta(sessionId)).toMatchObject({
				last_received_event_seq: 2,
			});
			expect(
				store.db
					.prepare(
						"SELECT inserted_events, skipped_duplicate, skipped_conflict FROM raw_event_ingest_stats WHERE id = 1",
					)
					.get(),
			).toEqual({ inserted_events: 1, skipped_duplicate: 1, skipped_conflict: 0 });
		} finally {
			await worker.terminate();
			store.close();
		}
	});
});

describe("ingestRawEvents", () => {
	it("matches the current MemoryStore batch and metadata persistence behavior", () => {
		const directStore = createStore();
		const referenceStore = createStore();
		try {
			const event = {
				source: "OpenCode",
				session_stream_id: "session-equivalent",
				session_id: "session-equivalent",
				event_id: "event-equivalent-1",
				event_type: "prompt",
				ts_wall_ms: 1_786_742_400_000,
				ts_mono_ms: 42.5,
				payload: { text: "same row" },
				cwd: "/tmp/project",
				project: "project",
			};

			const direct = ingestRawEvents(directStore, event);
			const reference = referenceStore.recordRawEventsBatch("session-equivalent", [event]);
			referenceStore.updateRawEventSessionMeta({
				opencodeSessionId: "session-equivalent",
				cwd: event.cwd,
				project: event.project,
				lastSeenTsWallMs: event.ts_wall_ms,
			});

			expect(direct).toEqual({
				...reference,
				received: 1,
				sessions: [{ source: "opencode", streamId: "session-equivalent" }],
			});
			expect(persistedRows(directStore)).toEqual(persistedRows(referenceStore));
			const session = directStore.db
				.prepare(
					`SELECT source, stream_id, cwd, project, last_seen_ts_wall_ms,
						last_received_event_seq
					 FROM raw_event_sessions`,
				)
				.get();
			expect(session).toEqual({
				source: "opencode",
				stream_id: "session-equivalent",
				cwd: "/tmp/project",
				project: "project",
				last_seen_ts_wall_ms: 1_786_742_400_000,
				last_received_event_seq: 0,
			});
		} finally {
			directStore.close();
			referenceStore.close();
		}
	});

	it("reports duplicate retries as skipped without allocating another sequence", () => {
		const store = createStore();
		try {
			const base = {
				source: "codex",
				session_id: "session-dedup",
				event_id: "event-dedup-1",
				event_type: "codex.hook",
				payload: { value: 1 },
			};
			expect(ingestRawEvents(store, base).inserted).toBe(1);
			expect(ingestRawEvents(store, base)).toMatchObject({ inserted: 0, skipped: 1 });
			expect(ingestRawEvents(store, { ...base, event_id: "event-dedup-2" })).toMatchObject({
				inserted: 1,
				skipped: 0,
			});

			const rows = store.db
				.prepare("SELECT event_id, event_seq FROM raw_events ORDER BY event_seq")
				.all() as Array<{ event_id: string; event_seq: number }>;
			expect(rows).toEqual([
				{ event_id: "event-dedup-1", event_seq: 0 },
				{ event_id: "event-dedup-2", event_seq: 1 },
			]);
		} finally {
			store.close();
		}
	});

	it("deduplicates candidate ids across bounded query chunks", () => {
		const store = createStore();
		try {
			const events = Array.from({ length: 501 }, (_, index) => ({
				event_id: `event-chunk-${index.toString().padStart(4, "0")}`,
				event_type: "tool_call",
				payload: { index },
			}));
			expect(
				ingestRawEvents(store, {
					source: "opencode",
					session_id: "session-chunks",
					events,
				}),
			).toMatchObject({ inserted: 501, skipped: 0 });
			expect(
				ingestRawEvents(store, {
					source: "opencode",
					session_id: "session-chunks",
					events,
				}),
			).toMatchObject({ inserted: 0, skipped: 501 });
		} finally {
			store.close();
		}
	});

	it("uses supplied sequences only for legacy identity and assigns contiguous DB sequences", () => {
		const store = createStore();
		try {
			const numeric = ingestRawEvents(store, {
				source: "opencode",
				session_id: "session-sequences",
				event_type: "prompt",
				event_seq: 7,
				payload: { text: "supplied" },
			});
			const string = ingestRawEvents(store, {
				source: "opencode",
				session_id: "session-sequences",
				event_type: "prompt",
				event_seq: "7",
				payload: { text: "supplied" },
			});
			ingestRawEvents(store, {
				source: "opencode",
				session_id: "session-sequences",
				event_id: "event-sequence-next",
				event_type: "assistant",
				payload: { text: "next" },
			});

			const rows = store.db
				.prepare("SELECT event_id, event_seq FROM raw_events ORDER BY event_seq")
				.all() as Array<{ event_id: string; event_seq: number }>;
			expect(numeric).toMatchObject({ inserted: 1, skipped: 0 });
			expect(string).toMatchObject({ inserted: 0, skipped: 1 });
			expect(rows).toHaveLength(2);
			expect(rows[0]).toMatchObject({ event_seq: 0 });
			expect(rows[0]?.event_id).toMatch(/^legacy-seq-7-/);
			expect(rows[1]).toEqual({ event_id: "event-sequence-next", event_seq: 1 });
		} finally {
			store.close();
		}
	});

	it("deduplicates a string sequence against its pre-cutover legacy event ID", () => {
		const store = createStore();
		try {
			const payload = { text: "supplied" };
			const digest = createHash("sha256")
				.update(JSON.stringify({ p: payload, s: "7", t: "prompt" }), "utf8")
				.digest("hex")
				.slice(0, 16);
			store.recordRawEvent({
				opencodeSessionId: "session-legacy-string-sequence",
				eventId: `legacy-seq-7-${digest}`,
				eventType: "prompt",
				payload,
			});

			expect(
				ingestRawEvents(store, {
					source: "opencode",
					session_id: "session-legacy-string-sequence",
					event_type: "prompt",
					event_seq: "7",
					payload,
				}),
			).toMatchObject({ inserted: 0, skipped: 1 });
		} finally {
			store.close();
		}
	});

	it("assigns unique contiguous sequences across two connections", () => {
		const dbPath = createDbPath();
		const firstStore = new MemoryStore(dbPath);
		const secondStore = new MemoryStore(dbPath);
		try {
			ingestRawEvents(firstStore, {
				source: "claude",
				session_id: "session-two-connections",
				event_id: "cld_evt_first0001",
				event_type: "claude.hook",
				payload: {},
			});
			ingestRawEvents(secondStore, {
				source: "claude",
				session_id: "session-two-connections",
				event_id: "cld_evt_second002",
				event_type: "claude.hook",
				payload: {},
			});

			const rows = firstStore.db
				.prepare("SELECT event_id, event_seq FROM raw_events ORDER BY event_seq")
				.all() as Array<{ event_id: string; event_seq: number }>;
			expect(rows).toEqual([
				{ event_id: "cld_evt_first0001", event_seq: 0 },
				{ event_id: "cld_evt_second002", event_seq: 1 },
			]);
		} finally {
			firstStore.close();
			secondStore.close();
		}
	});

	it.each([
		{
			source: "claude",
			eventId: "cld_evt_0123456789abcdef01234567",
			eventType: "claude.hook",
		},
		{
			source: "codex",
			eventId: "cdx_evt_0123456789abcdef01234567",
			eventType: "codex.hook",
		},
		{
			source: "opencode",
			eventId: "oc:session.fixture:tool_call:0123456789abcdef0123",
			eventType: "tool_call",
		},
	])("accepts real $source adapter event id and type forms", ({ source, eventId, eventType }) => {
		const store = createStore();
		try {
			expect(
				ingestRawEvents(store, {
					source,
					session_id: `session-${source}-fixture`,
					event_id: eventId,
					event_type: eventType,
					payload: {},
				}),
			).toMatchObject({ inserted: 1, skipped: 0 });
		} finally {
			store.close();
		}
	});

	it.each(["tool.execute.after", "message.part.updated", "session.idle"])(
		"accepts OpenCode wire event type %s",
		(eventType) => {
			const store = createStore();
			try {
				expect(
					ingestRawEvents(store, {
						source: "opencode",
						session_id: "session-opencode-wire-types",
						event_id: `event-${eventType}`,
						event_type: eventType,
						payload: {},
					}),
				).toMatchObject({ inserted: 1, skipped: 0 });
			} finally {
				store.close();
			}
		},
	);

	it("accepts legacy signed and zero-padded integer sequences without trusting them", () => {
		const store = createStore();
		try {
			const first = ingestRawEvents(store, {
				source: "opencode",
				session_id: "session-legacy-sequences",
				event_type: "message.updated",
				event_seq: "-1",
				payload: { text: "first" },
			});
			const second = ingestRawEvents(store, {
				source: "opencode",
				session_id: "session-legacy-sequences",
				event_type: "message.updated",
				event_seq: "07",
				payload: { text: "second" },
			});
			expect({ first, second }).toMatchObject({
				first: { inserted: 1 },
				second: { inserted: 1 },
			});
			const rows = store.db
				.prepare("SELECT event_id, event_seq FROM raw_events ORDER BY event_seq")
				.all() as Array<{ event_id: string; event_seq: number }>;
			expect(rows.map((row) => row.event_seq)).toEqual([0, 1]);
			expect(rows[0]?.event_id).toMatch(/^legacy-seq--1-/);
			expect(rows[1]?.event_id).toMatch(/^legacy-seq-7-/);
		} finally {
			store.close();
		}
	});

	it("supports per-event stream overrides with event metadata taking precedence", () => {
		const store = createStore();
		try {
			ingestRawEvents(store, {
				source: "codex",
				stream_id: "stream-default",
				cwd: "/request",
				project: "request-project",
				events: [
					{
						event_id: "cdx_evt_default001",
						event_type: "codex.hook",
						payload: {},
						cwd: "/event",
						project: "event-project",
					},
					{
						stream_id: "stream-override",
						event_id: "cdx_evt_override01",
						event_type: "codex.hook",
						payload: {},
					},
				],
			});

			const sessions = store.db
				.prepare("SELECT stream_id, cwd, project FROM raw_event_sessions ORDER BY stream_id")
				.all();
			expect(sessions).toEqual([
				{ stream_id: "stream-default", cwd: "/event", project: "event-project" },
				{ stream_id: "stream-override", cwd: null, project: null },
			]);
		} finally {
			store.close();
		}
	});

	it("discards failed Git discovery output and preserves valid fallback metadata", () => {
		const store = createStore();
		try {
			ingestRawEvents(store, {
				source: "opencode",
				session_id: "session-failed-discovery",
				cwd: "/workspace/valid",
				project: "valid-project",
				events: [
					{
						event_id: "event-failed-discovery",
						event_type: "prompt",
						payload: {},
						cwd: "fatal: not a git repository (or any of the parent directories): .git",
						project: "Command failed: git rev-parse --show-toplevel",
					},
				],
			});

			store.updateRawEventSessionMeta({
				opencodeSessionId: "session-failed-discovery",
				cwd: "fatal: not a git repository (or any of the parent directories): .git",
				project: "error: failed to discover project",
			});

			const session = store.db.prepare("SELECT cwd, project FROM raw_event_sessions").get();
			expect(session).toEqual({ cwd: "/workspace/valid", project: "valid-project" });
		} finally {
			store.close();
		}
	});

	it.each(["claude", "codex"])("starts a fresh %s stream at sequence zero", (source) => {
		const store = createStore();
		try {
			ingestRawEvents(store, {
				source,
				session_id: `session-${source}`,
				event_id: `event-${source}-first`,
				event_type: `${source}.hook`,
				payload: {},
			});
			const row = store.db.prepare("SELECT event_seq FROM raw_events").get() as {
				event_seq: number;
			};
			expect(row.event_seq).toBe(0);
		} finally {
			store.close();
		}
	});

	it.each([
		{
			name: "a malformed source",
			request: {
				source: "../claude",
				session_id: "session-invalid",
				event_id: "event-invalid-source",
				event_type: "prompt",
				payload: {},
			},
		},
		{
			name: "conflicting session aliases",
			request: {
				source: "claude",
				session_id: "session-one",
				stream_id: "session-two",
				event_id: "event-invalid-session",
				event_type: "prompt",
				payload: {},
			},
		},
		{
			name: "a malformed event id",
			request: {
				source: "claude",
				session_id: "session-invalid",
				event_id: "contains spaces",
				event_type: "prompt",
				payload: {},
			},
		},
		{
			name: "a malformed supplied sequence",
			request: {
				source: "opencode",
				session_id: "session-invalid",
				event_id: "event-invalid-sequence",
				event_type: "prompt",
				event_seq: " ",
				payload: {},
			},
		},
	])("rejects $name before any writes", ({ request }) => {
		const store = createStore();
		try {
			expect(() => ingestRawEvents(store, request)).toThrow(RawEventIngestValidationError);
			const rawCount = store.db.prepare("SELECT COUNT(*) AS count FROM raw_events").get() as {
				count: number;
			};
			const sessionCount = store.db
				.prepare("SELECT COUNT(*) AS count FROM raw_event_sessions")
				.get() as { count: number };
			const statsCount = store.db
				.prepare("SELECT COUNT(*) AS count FROM raw_event_ingest_stats")
				.get() as { count: number };
			expect({
				raw: rawCount.count,
				sessions: sessionCount.count,
				stats: statsCount.count,
			}).toEqual({
				raw: 0,
				sessions: 0,
				stats: 0,
			});
		} finally {
			store.close();
		}
	});

	it("strips private content and redacts sensitive fields before persistence", () => {
		const store = createStore();
		try {
			ingestRawEvents(store, {
				source: "claude",
				session_id: "session-private",
				event_id: "event-private-1",
				event_type: "assistant",
				payload: {
					text: "public <private>do not persist</private> visible",
					api_key: "do-not-persist",
					nested: { password: "also-private" },
				},
			});
			const row = store.db.prepare("SELECT payload_json FROM raw_events").get() as {
				payload_json: string;
			};
			const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
			expect(payload).toEqual({
				text: "public  visible",
				api_key: "[REDACTED]",
				nested: { password: "[REDACTED]" },
			});
			expect(row.payload_json).not.toContain("do not persist");
			expect(row.payload_json).not.toContain("also-private");
		} finally {
			store.close();
		}
	});
});

describe("per-event stream resolution", () => {
	it("ignores an unusable request stream when every event supplies a valid stream", () => {
		const store = createStore();
		try {
			expect(
				ingestRawEvents(store, {
					source: "opencode",
					session_id: "msg_request_default",
					events: [
						{
							session_id: "session-event-one",
							event_id: "event-valid-stream-one",
							event_type: "prompt",
							payload: {},
						},
						{
							stream_id: "session-event-two",
							event_id: "event-valid-stream-two",
							event_type: "assistant",
							payload: {},
						},
					],
				}),
			).toMatchObject({ inserted: 2, received: 2, skipped: 0 });

			expect(persistedRows(store)).toEqual([
				expect.objectContaining({ stream_id: "session-event-one" }),
				expect.objectContaining({ stream_id: "session-event-two" }),
			]);
		} finally {
			store.close();
		}
	});

	it.each([
		{
			name: "an unusable request default needed by an event",
			request: {
				source: "opencode",
				session_id: "msg_request_default",
				events: [{ event_id: "event-needs-default", event_type: "prompt", payload: {} }],
			},
			error: "invalid session id",
		},
		{
			name: "an invalid per-event stream",
			request: {
				source: "opencode",
				session_id: "session-valid-default",
				events: [
					{
						session_id: "msg_event_stream",
						event_id: "event-invalid-stream",
						event_type: "prompt",
						payload: {},
					},
				],
			},
			error: "invalid session id",
		},
		{
			name: "conflicting per-event aliases",
			request: {
				source: "opencode",
				events: [
					{
						session_id: "session-one",
						stream_id: "session-two",
						event_id: "event-conflicting-stream",
						event_type: "prompt",
						payload: {},
					},
				],
			},
			error: "conflicting session id fields",
		},
		{
			name: "conflicting request aliases even with a valid event stream",
			request: {
				source: "opencode",
				session_id: "session-one",
				stream_id: "session-two",
				events: [
					{
						session_id: "session-event",
						event_id: "event-valid-stream",
						event_type: "prompt",
						payload: {},
					},
				],
			},
			error: "conflicting session id fields",
		},
		{
			name: "a missing request and event stream",
			request: {
				source: "opencode",
				events: [{ event_id: "event-missing-stream", event_type: "prompt", payload: {} }],
			},
			error: "session id required",
		},
	])("rejects $name", ({ request, error }) => {
		expect(() => validateRawEvents(request, createCaptureScanner())).toThrow(error);
	});
});

describe("validateRawEvents", () => {
	it("returns a sanitized request for durable pre-ingest storage", () => {
		const result = validateRawEvents(
			{
				source: "claude",
				session_id: "session-private-queue",
				event_id: "event-private-queue",
				event_type: "assistant",
				payload: {
					text: "public <private>do not queue</private> visible",
					api_key: "queue-secret",
					nested: { password: "nested-secret" },
				},
			},
			createCaptureScanner(),
		);

		expect(result.request).toMatchObject({
			payload: {
				text: "public  visible",
				api_key: "[REDACTED]",
				nested: { password: "[REDACTED]" },
			},
		});
		expect(JSON.stringify(result.request)).not.toContain("do not queue");
		expect(JSON.stringify(result.request)).not.toContain("queue-secret");
		expect(JSON.stringify(result.request)).not.toContain("nested-secret");
	});
});
