import { randomUUID } from "node:crypto";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRetrievalAttempt, MemoryStore, withShortPackWriteWait } from "@codemem/core";
import { expect, it, vi } from "vitest";
import { memoryRoutes } from "./memory.js";
import { packTransportRoutes } from "./pack.js";

it.each([0, 10, 750])("restores a %i ms timeout after a failed pack write", (timeout) => {
	const store = new MemoryStore(":memory:");
	const { db } = store;
	try {
		db.pragma(`busy_timeout = ${timeout}`);
		const read = () => db.pragma("busy_timeout", { simple: true });
		expect(() =>
			withShortPackWriteWait(db, () => {
				expect(read()).toBe(Math.min(timeout, 25));
				throw new Error("failed write");
			}),
		).toThrow("failed write");
		expect(read()).toBe(timeout);
	} finally {
		store.close();
	}
});

it("serves traced and ordinary packs during a competing write and resumes recording after release", async () => {
	using temp = mkdtempDisposableSync(join(tmpdir(), "pack-contention-"));
	const path = join(temp.path, "test.sqlite");
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	const store = new MemoryStore(path);
	const writer = new MemoryStore(path);
	const app = packTransportRoutes(() => store);
	app.route(
		"/",
		memoryRoutes(() => store),
	);
	const post = (route: string, body: object) =>
		app.request(`/api/${route}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
	const attempt = { attempt_id: randomUUID(), source: "opencode" };
	const request = { context: "fixture contention", all_projects: true };
	const ledger = {
		...attempt,
		action: "record",
		retrieval_status: "failed",
		failure_code: "pack_command_failed",
		failure_stage: "transport",
	};
	const count = (table: string) => store.db.prepare(`SELECT count(*) FROM ${table}`).pluck().get();
	try {
		store.remember(
			store.startSession({ cwd: temp.path }),
			"feature",
			"fixture contention",
			"sample",
		);
		store.db.pragma("busy_timeout = 750");
		writer.db.exec("BEGIN IMMEDIATE");
		const start = performance.now();
		const legacy = await app.request("/api/pack?context=fixture%20contention");
		expect(legacy.status).toBe(200);
		expect((await legacy.json()).item_ids).toHaveLength(1);
		for (const body of [request, { ...request, attempt }]) {
			const response = await post("pack", body);
			expect(response.status).toBe(200);
			expect((await response.json()).item_ids).toHaveLength(1);
			expect(store.db.pragma("busy_timeout", { simple: true })).toBe(750);
		}
		expect((await post("prompt-pack-ledger", ledger)).status).toBe(503);
		expect(performance.now() - start).toBeLessThan(650);
		expect(count("usage_events")).toBe(0);
		expect(count("retrieval_attempts")).toBe(0);
		writer.db.exec("ROLLBACK");
		expect((await post("pack", { ...request, attempt })).status).toBe(200);
		expect(count("usage_events")).toBe(1);
		expect(count("retrieval_attempts")).toBe(1);
		expect(store.db.pragma("busy_timeout", { simple: true })).toBe(750);
	} finally {
		if (writer.db.inTransaction) writer.db.exec("ROLLBACK");
		await writer.closeAsync();
		await store.closeAsync();
		vi.unstubAllEnvs();
	}
});

it("stores the record of a pack that was given out while the database was busy", async () => {
	using temp = mkdtempDisposableSync(join(tmpdir(), "pack-late-record-"));
	const path = join(temp.path, "test.sqlite");
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	const store = new MemoryStore(path);
	const writer = new MemoryStore(path);
	const app = packTransportRoutes(() => store);
	const post = (route: string, body: object) =>
		app.request(`/api/${route}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
	const giveOut = async (source: string) => {
		const attempt = { attempt_id: randomUUID(), source, source_session_id: "conversation" };
		const response = await post("pack", {
			context: "fixture contention",
			all_projects: true,
			attempt,
		});
		expect((await response.json()).item_ids).toHaveLength(1);
		return attempt.attempt_id;
	};
	const record = (id: string) => getRetrievalAttempt(writer.db, id);
	try {
		store.remember(
			store.startSession({ cwd: temp.path }),
			"feature",
			"fixture contention",
			"sample",
		);
		writer.db.exec("BEGIN IMMEDIATE");
		const ids = [await giveOut("claude"), await giveOut("codex"), await giveOut("pi")];
		expect(ids.map(record)).toEqual([null, null, null]);
		writer.db.exec("ROLLBACK");
		// The host reports about its pack before the next retry.
		const delivery = { action: "delivery", attempt_id: ids[0], delivery_status: "handed_off" };
		expect((await post("prompt-pack-ledger", delivery)).status).toBe(200);
		expect(record(ids[0] ?? "")).toMatchObject({
			sourceSessionId: "conversation",
			selectedCount: 1,
			deliveryStatus: "handed_off",
		});
		await vi.waitFor(() =>
			expect(ids.map((id) => record(id)?.source)).toEqual(["claude", "codex", "pi"]),
		);

		writer.db.exec("BEGIN IMMEDIATE");
		const last = await giveOut("pi");
		writer.db.exec("ROLLBACK");
		await store.closeAsync();
		expect(record(last)).toMatchObject({ source: "pi", sourceSessionId: "conversation" });
	} finally {
		if (writer.db.inTransaction) writer.db.exec("ROLLBACK");
		await writer.closeAsync();
		await store.closeAsync();
		vi.unstubAllEnvs();
	}
});

it("logs where a slow pack request spent its time, and no text of the query or the memory", async () => {
	using temp = mkdtempDisposableSync(join(tmpdir(), "pack-slow-"));
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	const store = new MemoryStore(join(temp.path, "test.sqlite"));
	const app = packTransportRoutes(() => store);
	app.route(
		"/",
		memoryRoutes(() => store),
	);
	const post = (headers: Record<string, string> = {}) =>
		app.request("/api/pack", {
			method: "POST",
			headers: { "content-type": "application/json", ...headers },
			body: JSON.stringify({
				context: "walrus question",
				all_projects: true,
				attempt: { attempt_id: randomUUID(), source: "opencode" },
			}),
		});
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	const slowLines = () =>
		warn.mock.calls.flat().filter((line) => String(line).includes("slow memory lookup"));
	try {
		store.remember(store.startSession({ cwd: temp.path }), "feature", "walrus", "otter");
		expect((await post()).status).toBe(200);
		expect(slowLines()).toEqual([]);

		let now = 0;
		vi.spyOn(performance, "now").mockImplementation(() => {
			now += 1_000;
			return now;
		});
		expect((await post()).status).toBe(200);
		expect((await app.request("/api/pack?context=walrus%20question")).status).toBe(200);
		await post({ "X-Codemem-Pack": "release" });

		expect(slowLines()).toHaveLength(2);
		for (const line of slowLines())
			expect(line).toMatch(
				/^codemem: slow memory lookup: total_ms=\d+( (pack_build|keyword_search|save|other|thread_busy|thread_cpu)_ms=\d+){6} maintenance=\w+$/,
			);
	} finally {
		vi.restoreAllMocks();
		await store.closeAsync();
		vi.unstubAllEnvs();
	}
});
