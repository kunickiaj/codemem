import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	beginAttemptCapture,
	expectViewerAssembly,
	matchesCapturedAttempt,
	matchesTaskCapture,
} from "./learning-attempt-capture.js";
import { buildMemoryPackWithTraceAsync, type PackArtifacts } from "./pack.js";
import type { PackCheckout } from "./pack-checkout.js";
import { recordPromptPackArtifacts } from "./prompt-pack-ledger.js";
import { MemoryStore } from "./store.js";

const attemptId = "018f2db4-f9d3-7a22-8d18-000000000001";
const session = "fixture-session";
const metadata = {
	attemptId,
	source: "opencode",
	sourceSessionId: session,
	startedAt: "2026-08-03T10:00:00.000Z",
	completedAt: "2026-08-03T10:00:00.025Z",
};
const layout = { rendering: { compressionMode: "off" } as const, workingSetPaths: ["src/task.ts"] };
const context = (hostSessionId = session) => ({ source: "opencode" as const, hostSessionId });
let store: MemoryStore;

beforeEach(() => {
	store = new MemoryStore(":memory:");
	vi.spyOn(store, "semanticSearchAsync").mockResolvedValue([]);
	const id = store.getOrCreateSessionForOpencodeSession({
		opencodeSessionId: session,
		project: "fixture",
	});
	store.remember(id, "decision", "Quasar checks", "Use the quasar wrapper.", 0.9);
});

afterEach(() => {
	vi.restoreAllMocks();
	store.close();
});

function assemble(request: ReturnType<typeof context>, checkout?: PackCheckout) {
	return buildMemoryPackWithTraceAsync(
		store,
		"quasar",
		10,
		512,
		{ working_set_paths: layout.workingSetPaths, checkout },
		layout.rendering,
		request,
	);
}

function record(pack: PackArtifacts, attempt = metadata, checkout?: PackCheckout) {
	return recordPromptPackArtifacts(
		store.db,
		attempt,
		"quasar",
		{ working_set_paths: layout.workingSetPaths, checkout },
		pack,
	);
}

it("binds the recorded output and layout, and consumes a Viewer request only once", async () => {
	const request = context();
	const consume = expectViewerAssembly(store.db, request, attemptId);
	beginAttemptCapture(store.db, attemptId, session);
	const pack = await assemble(request);
	expect(pack.response.item_ids.length).toBeGreaterThan(0);
	expect(consume(pack)).toBeUndefined();
	expect(matchesCapturedAttempt(store.db, attemptId, pack, layout)).toBeFalsy();
	expect(record(pack)).toMatchObject({ ok: true, value: { inserted: true } });
	expect(consume(structuredClone(pack))).toBeUndefined();
	const proof = consume(pack);
	expect(proof?.matches(pack, layout)).toBe(true);
	expect(consume(pack)).toBeUndefined();
	expect(matchesCapturedAttempt(store.db, attemptId, structuredClone(pack), layout)).toBe(true);
	expect(
		matchesCapturedAttempt(store.db, attemptId, pack, { ...layout, workingSetPaths: [] }),
	).toBe(false);
	expect(proof?.matches(pack, { ...layout, rendering: { compressionMode: "ids" } })).toBe(false);
	const changed = structuredClone(pack);
	changed.response.pack_text += "changed";
	expect(matchesCapturedAttempt(store.db, attemptId, changed, layout)).toBe(false);
	expect(proof?.matches(changed, layout)).toBe(false);
	const altered = structuredClone(pack);
	const item = altered.response.items[0];
	if (!item) throw new Error("Missing captured item");
	item.duplicate_ids = [item.id + 1];
	expect(matchesCapturedAttempt(store.db, attemptId, altered, layout)).toBe(false);
	expect(proof?.matches(altered, layout)).toBe(false);
	expect(matchesTaskCapture(store.db, attemptId, "another-session", "2")).toBe(false);
	beginAttemptCapture(store.db, attemptId, session);
	expect(matchesCapturedAttempt(store.db, attemptId, pack, layout)).toBeFalsy();
});

it("does not bind a new assembly to an idempotent retry", async () => {
	const original = await assemble(context());
	expect(record(original)).toMatchObject({ ok: true, value: { inserted: true } });
	const request = context();
	const consume = expectViewerAssembly(store.db, request, attemptId);
	beginAttemptCapture(store.db, attemptId, session);
	const retry = await assemble(request);
	expect(record(retry)).toMatchObject({ ok: true, value: { inserted: false } });
	expect(consume(retry)).toBeUndefined();
	expect(matchesTaskCapture(store.db, attemptId, session, "2")).toBeFalsy();
});

it.each(["session", "attempt", "copy", "mutation"])(
	"rejects a ledger %s mismatch",
	async (kind) => {
		const request = context();
		const consume = expectViewerAssembly(store.db, request, attemptId);
		beginAttemptCapture(store.db, attemptId, session);
		const pack = await assemble(request);
		const attempt = { ...metadata };
		if (kind === "session") attempt.sourceSessionId = "different";
		if (kind === "attempt") attempt.attemptId = "018f2db4-f9d3-7a22-8d18-000000000002";
		if (kind === "mutation") pack.response.pack_text += "changed";
		expect(record(kind === "copy" ? structuredClone(pack) : pack, attempt).ok).toBe(true);
		expect(consume(pack)).toBeUndefined();
		expect(matchesTaskCapture(store.db, attemptId, session, "2")).toBeFalsy();
	},
);

it.each(["query", "filters"])(
	"rejects a different ledger %s even with the original artifacts",
	async (kind) => {
		const request = context();
		const consume = expectViewerAssembly(store.db, request, attemptId);
		const pack = await assemble(request);
		const result = recordPromptPackArtifacts(
			store.db,
			metadata,
			kind === "query" ? "other" : "quasar",
			{ working_set_paths: kind === "filters" ? [] : layout.workingSetPaths },
			pack,
		);
		expect(result.ok).toBe(true);
		expect(consume(pack)).toBeUndefined();
	},
);

it("rejects a Viewer request armed on another connection", async () => {
	const other = new MemoryStore(":memory:");
	try {
		const request = context();
		const consume = expectViewerAssembly(other.db, request, attemptId);
		const pack = await assemble(request);
		expect(record(pack).ok).toBe(true);
		expect(consume(pack)).toBeUndefined();
	} finally {
		other.close();
	}
});

it("rejects a Viewer context whose session changed before assembly", async () => {
	const request = context("original");
	const consume = expectViewerAssembly(store.db, request, attemptId);
	request.hostSessionId = session;
	const pack = await assemble(request);
	expect(record(pack).ok).toBe(true);
	expect(consume(pack)).toBeUndefined();
});

it("does not accept a different Viewer request in the same session", async () => {
	const consume = expectViewerAssembly(store.db, context(), attemptId);
	const pack = await assemble(context());
	expect(record(pack).ok).toBe(true);
	expect(consume(pack)).toBeUndefined();
});

it.each([{ tool_version: "2" }, { branch: "main" }])(
	"treats checkout hints as constraints only: %j",
	async (checkout) => {
		const request = context();
		const consume = expectViewerAssembly(store.db, request, attemptId);
		beginAttemptCapture(store.db, attemptId, session);
		const pack = await assemble(request, checkout);
		expect(record(pack, metadata, checkout).ok).toBe(true);
		expect(consume(pack)).toBeUndefined();
		expect(matchesTaskCapture(store.db, attemptId, session, "2")).toBe("tool_version" in checkout);
		expect(matchesTaskCapture(store.db, attemptId, session, "3")).toBe(false);
	},
);
