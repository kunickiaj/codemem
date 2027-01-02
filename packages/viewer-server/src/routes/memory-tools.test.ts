/**
 * Route tests for pi-hooks ingest + memory tool-support HTTP twins.
 *
 * Contracts mirror packages/mcp-server tool handlers against MemoryStore.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	initTestSchema,
	insertTestSession,
	MemoryStore,
	ObserverClient,
	PROJECT_NAME_SOURCE_METADATA_KEY,
	type RawEventSweeper,
} from "@codemem/core";
import Database from "better-sqlite3";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../index.js";

// Keep route tests hermetic: no embedding model downloads on the hot path.
// Save/restore so sibling suites in a shared worker are unaffected.
let savedEmbeddingDisabled: string | undefined;
beforeAll(() => {
	savedEmbeddingDisabled = process.env.CODEMEM_EMBEDDING_DISABLED;
	process.env.CODEMEM_EMBEDDING_DISABLED = "1";
});
afterAll(() => {
	if (savedEmbeddingDisabled === undefined) delete process.env.CODEMEM_EMBEDDING_DISABLED;
	else process.env.CODEMEM_EMBEDDING_DISABLED = savedEmbeddingDisabled;
});
function createTestStore(): { store: MemoryStore; cleanup: () => void } {
	const tmpDir = mkdtempSync(join(tmpdir(), "codemem-memory-tools-test-"));
	const dbPath = join(tmpDir, "test.sqlite");
	const rawDb = new Database(dbPath);
	initTestSchema(rawDb);
	rawDb
		.prepare(
			"INSERT INTO sync_device(device_id, public_key, fingerprint, created_at) VALUES (?, ?, ?, ?)",
		)
		.run("test-device-001", "test-public-key", "test-fingerprint", new Date().toISOString());
	rawDb.close();
	const store = new MemoryStore(dbPath);
	return {
		store,
		cleanup: () => {
			store.close();
			rmSync(tmpDir, { recursive: true, force: true });
		},
	};
}

function createTestApp(opts?: { sweeper?: Partial<RawEventSweeper> | null }) {
	let store: MemoryStore | null = null;
	let storeCleanup: (() => void) | null = null;
	const staticDir = mkdtempSync(join(tmpdir(), "codemem-memory-tools-static-"));
	writeFileSync(join(staticDir, "index.html"), "<!doctype html><title>test</title>");
	const previousStaticDir = process.env.CODEMEM_VIEWER_STATIC_DIR;
	process.env.CODEMEM_VIEWER_STATIC_DIR = staticDir;
	const storeFactory = () => {
		if (!store) {
			const created = createTestStore();
			store = created.store;
			storeCleanup = created.cleanup;
		}
		return store;
	};
	const app = createApp({
		storeFactory,
		sweeper: (opts?.sweeper ?? null) as RawEventSweeper | null,
	});
	return {
		app,
		getStore: () => store,
		ensureStore: () => storeFactory(),
		cleanup: () => {
			storeCleanup?.();
			store = null;
			storeCleanup = null;
			if (previousStaticDir == null) delete process.env.CODEMEM_VIEWER_STATIC_DIR;
			else process.env.CODEMEM_VIEWER_STATIC_DIR = previousStaticDir;
			rmSync(staticDir, { recursive: true, force: true });
		},
	};
}

function jsonHeaders(): Record<string, string> {
	return {
		"Content-Type": "application/json",
		Origin: "http://localhost",
	};
}

function seedMemories(store: MemoryStore): { sessionId: number; ids: number[] } {
	const sessionId = insertTestSession(store.db);
	// Ensure project matches insertTestSession default so project filters work.
	store.db.prepare("UPDATE sessions SET project = ? WHERE id = ?").run("test-project", sessionId);
	const ids = [
		store.remember(
			sessionId,
			"discovery",
			"Database migration guide",
			"How to run migrations",
			0.9,
		),
		store.remember(sessionId, "feature", "Auth system", "JWT tokens and refresh flow", 0.8),
		store.remember(sessionId, "decision", "Use SQLite", "Pick sqlite for local store", 0.7),
		store.remember(sessionId, "bugfix", "Fix race in cache", "Race on concurrent writes", 0.6),
	];
	return { sessionId, ids };
}

// ---------------------------------------------------------------------------
// 4.1 POST /api/pi-hooks
// ---------------------------------------------------------------------------

describe("POST /api/pi-hooks", () => {
	// hashed id format shared with @codemem/core (pi/1 algo)
	const PI_EVENT_ID = /^pi_evt_[0-9a-f]{24}$/;
	it("records a pi event with source=pi and nudges the sweeper with (stream, pi)", async () => {
		const nudge = vi.fn();
		const { app, getStore, cleanup } = createTestApp({
			sweeper: { nudge } as Partial<RawEventSweeper>,
		});
		try {
			const payload = {
				piEvent: "session_start",
				sessionId: "pi-sess-route-1",
				cwd: "/tmp/pi-proj",
				ts: "2026-04-01T12:00:00.000Z",
			};
			const res = await app.request("/api/pi-hooks", {
				method: "POST",
				headers: jsonHeaders(),
				body: JSON.stringify(payload),
			});
			expect(res.status).toBe(200);
			expect(await res.json()).toEqual({ inserted: 1, skipped: 0 });

			const store = getStore();
			if (!store) throw new Error("store missing");

			const eventRow = store.db
				.prepare(
					"SELECT source, stream_id, event_id, event_type FROM raw_events WHERE stream_id = ?",
				)
				.get("pi-sess-route-1") as {
				source: string;
				stream_id: string;
				event_id: string;
				event_type: string;
			};
			expect(eventRow.source).toBe("pi");
			expect(eventRow.stream_id).toBe("pi-sess-route-1");
			expect(eventRow.event_id).toMatch(PI_EVENT_ID);
			expect(eventRow.event_type).toBe("pi.hook");

			const sessionRow = store.db
				.prepare("SELECT source, stream_id FROM raw_event_sessions WHERE stream_id = ?")
				.get("pi-sess-route-1") as { source: string; stream_id: string };
			expect(sessionRow.source).toBe("pi");

			const opencodeCount = store.db
				.prepare("SELECT COUNT(*) AS n FROM raw_events WHERE source = 'opencode'")
				.get() as { n: number };
			expect(opencodeCount.n).toBe(0);

			expect(nudge).toHaveBeenCalledWith("pi-sess-route-1", "pi");
		} finally {
			cleanup();
		}
	});

	it("dedupes identical pi events on retry", async () => {
		const nudge = vi.fn();
		const { app, getStore, cleanup } = createTestApp({
			sweeper: { nudge } as Partial<RawEventSweeper>,
		});
		try {
			const payload = {
				piEvent: "message_end",
				sessionId: "pi-sess-dedupe",
				entryId: "entry-42",
				role: "user",
				text: "hello from pi",
				ts: "2026-04-01T12:01:00.000Z",
			};
			const first = await app.request("/api/pi-hooks", {
				method: "POST",
				headers: jsonHeaders(),
				body: JSON.stringify(payload),
			});
			expect(await first.json()).toEqual({ inserted: 1, skipped: 0 });

			const second = await app.request("/api/pi-hooks", {
				method: "POST",
				headers: jsonHeaders(),
				body: JSON.stringify(payload),
			});
			expect(await second.json()).toEqual({ inserted: 0, skipped: 1 });

			const store = getStore();
			if (!store) throw new Error("store missing");
			const count = store.db
				.prepare("SELECT COUNT(*) AS n FROM raw_events WHERE source = 'pi' AND stream_id = ?")
				.get("pi-sess-dedupe") as { n: number };
			expect(count.n).toBe(1);
			expect(nudge).toHaveBeenCalledTimes(2);
			expect(nudge).toHaveBeenNthCalledWith(1, "pi-sess-dedupe", "pi");
			expect(nudge).toHaveBeenNthCalledWith(2, "pi-sess-dedupe", "pi");
		} finally {
			cleanup();
		}
	});

	it("skips unsupported / flush-only pi events without writing rows", async () => {
		const nudge = vi.fn();
		const { app, getStore, ensureStore, cleanup } = createTestApp({
			sweeper: { nudge } as Partial<RawEventSweeper>,
		});
		try {
			ensureStore();
			const res = await app.request("/api/pi-hooks", {
				method: "POST",
				headers: jsonHeaders(),
				body: JSON.stringify({
					piEvent: "session_before_compact",
					sessionId: "pi-sess-compact",
				}),
			});
			expect(res.status).toBe(200);
			expect(await res.json()).toEqual({ inserted: 0, skipped: 1 });
			expect(nudge).not.toHaveBeenCalled();

			const store = getStore();
			if (!store) throw new Error("store missing");
			const count = store.db.prepare("SELECT COUNT(*) AS n FROM raw_events").get() as {
				n: number;
			};
			expect(count.n).toBe(0);
		} finally {
			cleanup();
		}
	});

	it("does not duplicate when the same envelope is posted to /api/raw-events", async () => {
		const { app, getStore, cleanup } = createTestApp();
		try {
			const payload = {
				piEvent: "message_end",
				sessionId: "pi-sess-alias",
				entryId: "entry-alias",
				role: "user",
				text: "alias parity",
				ts: "2026-04-01T12:02:00.000Z",
			};
			const first = await app.request("/api/pi-hooks", {
				method: "POST",
				headers: jsonHeaders(),
				body: JSON.stringify(payload),
			});
			expect(await first.json()).toEqual({ inserted: 1, skipped: 0 });

			const envelope = await import("@codemem/core").then((mod) =>
				mod.buildRawEventEnvelopeFromPiEvent(payload),
			);
			expect(envelope).not.toBeNull();
			const second = await app.request("/api/raw-events", {
				method: "POST",
				headers: jsonHeaders(),
				body: JSON.stringify(envelope),
			});
			const secondBody = (await second.json()) as { inserted: number; skipped: number };
			expect(secondBody.inserted).toBe(0);
			expect(secondBody.skipped).toBe(1);

			const store = getStore();
			if (!store) throw new Error("store missing");
			const count = store.db
				.prepare("SELECT COUNT(*) AS n FROM raw_events WHERE source = 'pi'")
				.get() as { n: number };
			expect(count.n).toBe(1);
			const opencode = store.db
				.prepare("SELECT COUNT(*) AS n FROM raw_events WHERE source = 'opencode'")
				.get() as { n: number };
			expect(opencode.n).toBe(0);
		} finally {
			cleanup();
		}
	});

	it("strips db_path and identity_target before persisting a targeted pi event", async () => {
		const { app, getStore, ensureStore, cleanup } = createTestApp();
		try {
			ensureStore();
			const store = getStore();
			if (!store) throw new Error("store missing");
			const profile = (await (await app.request("/api/prompt-pack-profile")).json()) as {
				identity_target: Record<string, unknown>;
			};
			const res = await app.request("/api/pi-hooks", {
				method: "POST",
				headers: jsonHeaders(),
				body: JSON.stringify({
					piEvent: "session_start",
					sessionId: "pi-sess-targeted",
					cwd: "/tmp/pi-proj",
					ts: "2026-04-01T12:03:00.000Z",
					db_path: store.dbPath,
					identity_target: profile.identity_target,
				}),
			});
			expect(res.status).toBe(200);
			expect(await res.json()).toEqual({ inserted: 1, skipped: 0 });

			const row = store.db
				.prepare("SELECT payload_json FROM raw_events WHERE stream_id = ?")
				.get("pi-sess-targeted") as { payload_json: string };
			expect(row.payload_json).not.toContain("db_path");
			expect(row.payload_json).not.toContain("identity_target");
		} finally {
			cleanup();
		}
	});
});
// ---------------------------------------------------------------------------
// 4.2 / 4.3 Memory tool routes vs MCP twins
// ---------------------------------------------------------------------------

function assertRememberedViewerSession(store: MemoryStore, memoryId: number): void {
	const item = store.get(memoryId);
	expect(item?.title).toBe("Adopt HTTP tool routes");
	expect(item?.kind).toBe("decision");
	expect(Number(item?.active)).toBe(1);
	const session = store.db
		.prepare("SELECT project, tool_version, import_key FROM sessions WHERE id = ?")
		.get(item?.session_id) as { project: string; tool_version: string; import_key: string };
	expect(session.project).toBe("codemem");
	expect(session.tool_version).toBe("viewer-api");
	// Capture the actual new row before any export helper can transform its identity.
	expect(session.import_key).toMatch(
		/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/,
	);
}

function seedHistoricalSession(store: MemoryStore): unknown[] {
	const historicalId = insertTestSession(store.db);
	store.db.prepare("UPDATE sessions SET import_key = 'legacy-key' WHERE id = ?").run(historicalId);
	return store.db.prepare("SELECT * FROM sessions ORDER BY id").all();
}

describe("memory tool routes", () => {
	describe("POST /api/memories/remember (memory_remember)", () => {
		it("creates a memory and returns { id }", async () => {
			// Arrange
			const { app, getStore, cleanup } = createTestApp();
			try {
				// Act
				const res = await app.request("/api/memories/remember", {
					method: "POST",
					headers: jsonHeaders(),
					body: JSON.stringify({
						kind: "decision",
						title: "Adopt HTTP tool routes",
						body: "Close the viewer gap so pi can call tools over HTTP.",
						confidence: 0.85,
						project: "codemem",
					}),
				});
				// Assert
				expect(res.status).toBe(200);
				const body = (await res.json()) as { id: number };
				expect(typeof body.id).toBe("number");
				expect(body.id).toBeGreaterThan(0);

				const store = getStore();
				if (!store) throw new Error("store missing");
				assertRememberedViewerSession(store, body.id);
			} finally {
				cleanup();
			}
		});

		it("rejects invalid kind", async () => {
			// Arrange
			const { app, ensureStore, cleanup } = createTestApp();
			try {
				const store = ensureStore();
				const before = seedHistoricalSession(store);
				// Act
				const res = await app.request("/api/memories/remember", {
					method: "POST",
					headers: jsonHeaders(),
					body: JSON.stringify({
						kind: "not-a-kind",
						title: "x",
						body: "y",
					}),
				});
				// Assert: rejected requests must not create sessions or rewrite historical keys.
				expect(res.status).toBe(400);
				const body = (await res.json()) as { error: string };
				expect(body.error).toMatch(/kind must be one of/);
				expect(store.db.prepare("SELECT * FROM sessions ORDER BY id").all()).toEqual(before);
			} finally {
				cleanup();
			}
		});

		it("rejects an oversized remember body", async () => {
			const { app, cleanup } = createTestApp();
			try {
				const res = await app.request("/api/memories/remember", {
					method: "POST",
					headers: { ...jsonHeaders(), "content-length": "9999999" },
					body: JSON.stringify({ kind: "decision", title: "x", body: "y" }),
				});
				expect(res.status).toBe(413);
			} finally {
				cleanup();
			}
		});
	});

	describe("GET /api/memories/timeline (memory_timeline)", () => {
		it("rejects a non-string kind filter", async () => {
			const { app, cleanup } = createTestApp();
			try {
				const res = await app.request(
					`/api/memories/timeline?filters=${encodeURIComponent(JSON.stringify({ kind: { x: 1 } }))}`,
					{ headers: jsonHeaders() },
				);
				expect(res.status).toBe(400);
				const body = (await res.json()) as { error: string };
				expect(body.error).toMatch(/kind must be a string/);
			} finally {
				cleanup();
			}
		});

		it("rejects malformed scalar and array filter values with 400 (MCP contract parity)", async () => {
			const { app, cleanup } = createTestApp();
			try {
				const malformed: Array<Record<string, unknown>> = [
					{ include_scope_ids: false },
					{ widen_shared_min_personal_results: "abc" },
					{ include_visibility: ["private", 3] },
					{ personal_first: 3 },
				];
				for (const filters of malformed) {
					const res = await app.request(
						`/api/memories/timeline?filters=${encodeURIComponent(JSON.stringify(filters))}`,
						{ headers: jsonHeaders() },
					);
					expect(res.status).toBe(400);
					const body = (await res.json()) as { error: string };
					expect(body.error).toMatch(/has an invalid type/);
				}
			} finally {
				cleanup();
			}
		});

		it("accepts boolean union filters like the MCP schema", async () => {
			const { app, ensureStore, cleanup } = createTestApp();
			try {
				const store = ensureStore();
				seedMemories(store);
				const filters = encodeURIComponent(JSON.stringify({ personal_first: true }));
				const res = await app.request(
					`/api/memories/timeline?query=Database&depth_before=5&depth_after=5&filters=${filters}`,
					{ headers: jsonHeaders() },
				);
				expect(res.status).toBe(200);
			} finally {
				cleanup();
			}
		});

		it("returns a chronological window around an anchor id", async () => {
			const { app, ensureStore, cleanup } = createTestApp();
			try {
				const store = ensureStore();
				const { ids } = seedMemories(store);
				const anchor = ids[2];

				const res = await app.request(
					`/api/memories/timeline?memory_id=${anchor}&depth_before=2&depth_after=2`,
				);
				expect(res.status).toBe(200);
				const body = (await res.json()) as { items: Array<{ id: number }> };
				expect(Array.isArray(body.items)).toBe(true);
				expect(body.items.some((item) => item.id === anchor)).toBe(true);
				expect(body.items.length).toBeGreaterThanOrEqual(1);
			} finally {
				cleanup();
			}
		});

		it("anchors via query string like the MCP tool", async () => {
			const { app, ensureStore, cleanup } = createTestApp();
			try {
				const store = ensureStore();
				seedMemories(store);
				const res = await app.request(
					"/api/memories/timeline?query=Database&depth_before=1&depth_after=1",
				);
				expect(res.status).toBe(200);
				const body = (await res.json()) as { items: Array<{ title: string }> };
				expect(body.items.length).toBeGreaterThan(0);
				expect(body.items.some((item) => /Database|migration/i.test(item.title))).toBe(true);
			} finally {
				cleanup();
			}
		});

		it("honors JSON filters.include_visibility (MCP filter surface parity)", async () => {
			const { app, ensureStore, cleanup } = createTestApp();
			try {
				const store = ensureStore();
				const sessionId = insertTestSession(store.db);
				store.db
					.prepare("UPDATE sessions SET project = ? WHERE id = ?")
					.run("test-project", sessionId);
				const sharedId = store.remember(
					sessionId,
					"discovery",
					"Timeline shared visibility row",
					"shared body for timeline filter",
					0.9,
					undefined,
					{ visibility: "shared" },
				);
				const privateId = store.remember(
					sessionId,
					"discovery",
					"Timeline private visibility row",
					"private body for timeline filter",
					0.9,
					undefined,
					{ visibility: "private" },
				);

				const filters = encodeURIComponent(JSON.stringify({ include_visibility: ["private"] }));
				const res = await app.request(
					`/api/memories/timeline?query=Timeline&depth_before=5&depth_after=5&filters=${filters}`,
				);
				expect(res.status).toBe(200);
				const body = (await res.json()) as { items: Array<{ id: number; title: string }> };
				const ids = body.items.map((item) => item.id);
				expect(ids).toContain(privateId);
				expect(ids).not.toContain(sharedId);
			} finally {
				cleanup();
			}
		});

		it("rejects malformed filters JSON with 400", async () => {
			const { app, cleanup } = createTestApp();
			try {
				const res = await app.request("/api/memories/timeline?query=x&filters=not-json");
				expect(res.status).toBe(400);
				expect(await res.json()).toEqual({ error: "filters must be valid JSON" });
			} finally {
				cleanup();
			}
		});
	});

	describe("POST /api/memories/expand (memory_expand)", () => {
		it("returns anchors, timeline, missing_ids, errors, metadata", async () => {
			const { app, ensureStore, cleanup } = createTestApp();
			try {
				const store = ensureStore();
				const { ids } = seedMemories(store);
				const res = await app.request("/api/memories/expand", {
					method: "POST",
					headers: jsonHeaders(),
					body: JSON.stringify({
						ids: [ids[0], ids[1], 999999],
						depth_before: 1,
						depth_after: 1,
						include_observations: true,
					}),
				});
				expect(res.status).toBe(200);
				const body = (await res.json()) as {
					anchors: Array<{ id: number }>;
					timeline: Array<{ id: number }>;
					observations: Array<{ id: number }>;
					missing_ids: number[];
					errors: Array<{ code: string }>;
					metadata: {
						requested_ids_count: number;
						returned_anchor_count: number;
						include_observations: boolean;
					};
				};
				expect(body.anchors.map((a) => a.id).sort()).toEqual([ids[0], ids[1]].sort());
				expect(body.timeline.length).toBeGreaterThanOrEqual(2);
				expect(body.observations.length).toBeGreaterThan(0);
				expect(body.missing_ids).toContain(999999);
				expect(body.errors.some((e) => e.code === "NOT_FOUND")).toBe(true);
				expect(body.metadata.requested_ids_count).toBe(3);
				expect(body.metadata.returned_anchor_count).toBe(2);
				expect(body.metadata.include_observations).toBe(true);
			} finally {
				cleanup();
			}
		});

		it("rejects a non-string include_scope_ids filter with 400", async () => {
			const { app, cleanup } = createTestApp();
			try {
				const res = await app.request("/api/memories/expand", {
					method: "POST",
					headers: jsonHeaders(),
					body: JSON.stringify({
						ids: [1],
						include_scope_ids: { x: 1 },
					}),
				});
				expect(res.status).toBe(400);
				const body = (await res.json()) as { error: string };
				expect(body.error).toMatch(/include_scope_ids/);
			} finally {
				cleanup();
			}
		});
	});

	describe("GET /api/memories/schema (memory_schema)", () => {
		it("returns kinds, kind_descriptions, fields, and filters", async () => {
			const { app, cleanup } = createTestApp();
			try {
				const res = await app.request("/api/memories/schema");
				expect(res.status).toBe(200);
				const body = (await res.json()) as {
					kinds: string[];
					kind_descriptions: Record<string, string>;
					fields: Record<string, string>;
					filters: string[];
				};
				expect(body.kinds).toEqual(
					expect.arrayContaining([
						"discovery",
						"change",
						"feature",
						"bugfix",
						"refactor",
						"decision",
						"exploration",
					]),
				);
				expect(body.kind_descriptions.decision).toMatch(/design/i);
				expect(body.fields.title).toBe("short text");
				expect(body.fields.body).toBe("long text");
				expect(body.filters).toEqual(expect.arrayContaining(["kind", "project", "scope_id"]));
				// Sorted like MCP Object.keys(...).toSorted()
				expect(body.filters).toEqual([...body.filters].toSorted());
			} finally {
				cleanup();
			}
		});
	});

	describe("GET /api/memories/search_index (memory_search_index)", () => {
		it("requires query", async () => {
			const { app, cleanup } = createTestApp();
			try {
				const res = await app.request("/api/memories/search_index");
				expect(res.status).toBe(400);
				expect(await res.json()).toEqual({ error: "query required" });
			} finally {
				cleanup();
			}
		});

		it("honors JSON filters.include_visibility so private rows can be selected", async () => {
			const { app, ensureStore, cleanup } = createTestApp();
			try {
				const store = ensureStore();
				const sessionId = insertTestSession(store.db);
				store.db
					.prepare("UPDATE sessions SET project = ? WHERE id = ?")
					.run("test-project", sessionId);
				// Distinct titles so FTS/search ranking is unambiguous.
				const sharedId = store.remember(
					sessionId,
					"bugfix",
					"IndexAlpha shared row",
					"shared body IndexAlpha",
					0.9,
					undefined,
					{ visibility: "shared" },
				);
				const privateId = store.remember(
					sessionId,
					"bugfix",
					"IndexAlpha private row",
					"private body IndexAlpha",
					0.9,
					undefined,
					{ visibility: "private" },
				);

				// Without filters both (or at least shared) should be findable.
				const unfiltered = await app.request(
					"/api/memories/search_index?query=IndexAlpha&limit=10",
				);
				expect(unfiltered.status).toBe(200);
				const unfilteredBody = (await unfiltered.json()) as {
					items: Array<{ id: number }>;
				};
				const unfilteredIds = unfilteredBody.items.map((i) => i.id);
				expect(unfilteredIds).toContain(sharedId);

				const filters = encodeURIComponent(JSON.stringify({ include_visibility: ["private"] }));
				const res = await app.request(
					`/api/memories/search_index?query=IndexAlpha&limit=10&filters=${filters}`,
				);
				expect(res.status).toBe(200);
				const body = (await res.json()) as { items: Array<{ id: number; title: string }> };
				const ids = body.items.map((item) => item.id);
				expect(ids).toContain(privateId);
				expect(ids).not.toContain(sharedId);
			} finally {
				cleanup();
			}
		});

		it("honors kind inside JSON filters (not only top-level kind)", async () => {
			const { app, ensureStore, cleanup } = createTestApp();
			try {
				const store = ensureStore();
				seedMemories(store);
				const filters = encodeURIComponent(JSON.stringify({ kind: "feature" }));
				const res = await app.request(
					`/api/memories/search_index?query=Auth&limit=10&filters=${filters}`,
				);
				expect(res.status).toBe(200);
				const body = (await res.json()) as { items: Array<{ kind: string; title: string }> };
				expect(body.items.length).toBeGreaterThan(0);
				for (const item of body.items) {
					expect(item.kind).toBe("feature");
				}
			} finally {
				cleanup();
			}
		});
	});

	describe("POST /api/memories/explain (memory_explain)", () => {
		it("returns scored explanation payload for a query", async () => {
			const { app, ensureStore, cleanup } = createTestApp();
			try {
				const store = ensureStore();
				seedMemories(store);
				const res = await app.request("/api/memories/explain", {
					method: "POST",
					headers: jsonHeaders(),
					body: JSON.stringify({ query: "database", limit: 5 }),
				});
				expect(res.status).toBe(200);
				const body = (await res.json()) as {
					items: Array<{ id: number }>;
					errors: unknown[];
				};
				expect(Array.isArray(body.items)).toBe(true);
				expect(Array.isArray(body.errors)).toBe(true);
				expect(body.items.length).toBeGreaterThan(0);
			} finally {
				cleanup();
			}
		});

		it("explains specific ids", async () => {
			const { app, ensureStore, cleanup } = createTestApp();
			try {
				const store = ensureStore();
				const { ids } = seedMemories(store);
				const res = await app.request("/api/memories/explain", {
					method: "POST",
					headers: jsonHeaders(),
					body: JSON.stringify({ ids: [ids[0], ids[1]], limit: 10 }),
				});
				expect(res.status).toBe(200);
				const body = (await res.json()) as { items: Array<{ id: number }> };
				const returned = body.items.map((i) => i.id);
				expect(returned).toEqual(expect.arrayContaining([ids[0], ids[1]]));
			} finally {
				cleanup();
			}
		});
	});

	describe("POST /api/memories/distill_candidates (memory_distill_candidates)", () => {
		it("returns a distill report shape (judge off for determinism)", async () => {
			const { app, ensureStore, cleanup } = createTestApp();
			try {
				const store = ensureStore();
				// Seed recurring-ish content so mining has something to cluster.
				const sessionId = insertTestSession(store.db);
				for (let i = 0; i < 4; i++) {
					store.remember(
						sessionId,
						"discovery",
						`Prefer explicit source attribution ${i}`,
						"Always pass source pi explicitly; never rely on opencode defaults.",
						0.8,
					);
				}
				const res = await app.request("/api/memories/distill_candidates", {
					method: "POST",
					headers: jsonHeaders(),
					body: JSON.stringify({
						limit: 5,
						min_recurrence: 2,
						judge: false,
						all_projects: true,
					}),
				});
				expect(res.status).toBe(200);
				const body = (await res.json()) as {
					candidates: unknown[];
					metadata: Record<string, unknown>;
				};
				expect(Array.isArray(body.candidates)).toBe(true);
				expect(body.metadata).toEqual(expect.any(Object));
			} finally {
				cleanup();
			}
		});

		it("rejects project combined with all_projects", async () => {
			const { app, cleanup } = createTestApp();
			try {
				const res = await app.request("/api/memories/distill_candidates", {
					method: "POST",
					headers: jsonHeaders(),
					body: JSON.stringify({
						all_projects: true,
						project: "codemem",
						judge: false,
					}),
				});
				expect(res.status).toBe(400);
				const body = (await res.json()) as { error: string };
				expect(body.error).toMatch(/project cannot be combined with all_projects/);
			} finally {
				cleanup();
			}
		});
	});
});

it("caps ranked rows and excludes stored metadata and bodies from GET /api/memories/search_index", async () => {
	const { app, ensureStore, cleanup } = createTestApp();
	try {
		const store = ensureStore();
		const { ids } = seedMemories(store);
		const id = ids[0];
		store.db
			.prepare("UPDATE memory_items SET metadata_json = ? WHERE id = ?")
			.run(JSON.stringify({ facts: ["oversized".repeat(10_000)] }), id);
		const [first] = store.search("Database", 1);
		const extra = store.search("Auth", 1);
		if (!first || extra.length !== 1) throw new Error("Missing ranked fixtures");
		vi.spyOn(store, "search").mockReturnValueOnce([first, ...extra]);

		const res = await app.request("/api/memories/search_index?query=Database&limit=1");
		expect(res.status).toBe(200);
		const text = await res.text();
		expect(Buffer.byteLength(text)).toBeLessThanOrEqual(512);
		expect(JSON.parse(text)).toEqual({
			items: [
				{
					id,
					kind: first.kind,
					title: first.title,
					score: first.score,
					created_at: first.created_at,
					session_id: first.session_id,
					metadata: {},
				},
			],
		});
	} finally {
		cleanup();
	}
});

it("records a Project named in a Viewer remember as chosen, so it files by name", async () => {
	const { app, getStore, cleanup } = createTestApp();
	try {
		const res = await app.request("/api/memories/remember", {
			method: "POST",
			headers: jsonHeaders(),
			body: JSON.stringify({
				kind: "decision",
				title: "Named",
				body: "Body",
				confidence: 0.8,
				project: "garden-api",
			}),
		});

		const { id } = (await res.json()) as { id: number };
		expect(getStore()?.get(id)?.metadata_json?.[PROJECT_NAME_SOURCE_METADATA_KEY]).toBe("chosen");
	} finally {
		cleanup();
	}
});

it("leaves out a distill candidate whose memories changed while the model was asked", async () => {
	const { app, ensureStore, cleanup } = createTestApp();
	try {
		const store = ensureStore();
		const sessionId = insertTestSession(store.db);
		for (const lesson of ["watering roses recurring lesson", "invoice rounding pitfall"])
			for (const title of [lesson, `${lesson} again`])
				store.remember(sessionId, "discovery", title, `${title} body`, 0.8);
		const distill = async () => {
			const response = await app.request("/api/memories/distill_candidates", {
				method: "POST",
				headers: jsonHeaders(),
				body: JSON.stringify({ limit: 5, min_recurrence: 2, judge: true, all_projects: true }),
			});
			return (await response.json()) as { candidates: unknown[] };
		};
		const observe = vi
			.spyOn(ObserverClient.prototype, "observe")
			.mockRejectedValue(new Error("no answer"));
		expect((await distill()).candidates).toHaveLength(2);
		// The other candidate was asked about before, and changes only now.
		observe.mockRejectedValueOnce(new Error("no answer"));
		observe.mockImplementationOnce(async (_system, user) => {
			await new Promise((resolve) => setTimeout(resolve, 20));
			store.db
				.prepare("UPDATE memory_items SET title = 'Edited' WHERE instr(?, title) = 0")
				.run(user);
			throw new Error("no answer");
		});
		expect((await distill()).candidates).toHaveLength(1);
	} finally {
		vi.restoreAllMocks();
		cleanup();
	}
});

it("leaves out a distill candidate that changed right after the report was made", async () => {
	const { app, ensureStore, cleanup } = createTestApp();
	try {
		const store = ensureStore();
		const sessionId = insertTestSession(store.db);
		for (const title of [
			"watering roses recurring lesson",
			"watering roses recurring lesson again",
		])
			store.remember(sessionId, "discovery", title, `${title} body`, 0.8);
		const tokens = store.sourceTokens.bind(store);
		vi.spyOn(store, "sourceTokens").mockImplementationOnce((ids) => {
			const held = tokens(ids);
			store.db.exec("UPDATE memory_items SET title = 'Edited'");
			return held;
		});
		const response = await app.request("/api/memories/distill_candidates", {
			method: "POST",
			headers: jsonHeaders(),
			body: JSON.stringify({ limit: 5, min_recurrence: 2, judge: false, all_projects: true }),
		});
		expect(await response.json()).toMatchObject({
			candidates: [],
			metadata: { candidate_count: 0 },
		});
	} finally {
		vi.restoreAllMocks();
		cleanup();
	}
});

describe("memory_expand on a memory with a deletion time", () => {
	it.each(["2027-01-01T00:00:00Z", ""])("says that deletion time %j isn't found", async (at) => {
		const { app, ensureStore, cleanup } = createTestApp();
		try {
			const store = ensureStore();
			const { ids } = seedMemories(store);
			store.db.prepare("UPDATE memory_items SET deleted_at = ? WHERE id = ?").run(at, ids[0]);
			const res = await app.request("/api/memories/expand", {
				method: "POST",
				headers: jsonHeaders(),
				body: JSON.stringify({ ids: [ids[0]] }),
			});
			const body = (await res.json()) as { errors: Array<{ code: string }> };
			expect(body.errors.map((error) => error.code)).toEqual(["NOT_FOUND"]);
		} finally {
			cleanup();
		}
	});
});

describe("the visibility of POST /api/memories/remember", () => {
	it("saves the visibility that is asked for, and refuses any other", async () => {
		const { app, getStore, cleanup } = createTestApp();
		try {
			const post = (visibility: unknown) =>
				app.request("/api/memories/remember", {
					method: "POST",
					headers: jsonHeaders(),
					body: JSON.stringify({ kind: "decision", title: "t", body: "b", visibility }),
				});
			const ids: number[] = [];
			for (const visibility of [undefined, "shared", "private"]) {
				ids.push(((await (await post(visibility)).json()) as { id: number }).id);
			}
			const refused = await post("personal");
			expect((await post(null)).status).toBe(400);

			expect(refused.status).toBe(400);
			expect(await refused.json()).toEqual({ error: "visibility must be private or shared" });
			expect(ids.map((id) => getStore()?.get(id)?.visibility)).toEqual([
				"shared",
				"shared",
				"private",
			]);
			expect(new Set(ids).size).toBe(3 - Number(ids[0] === ids[1]));
		} finally {
			cleanup();
		}
	});
});
