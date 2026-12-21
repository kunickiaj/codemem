import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { scanSecretsRetroactive } from "./maintenance/scan-secrets.js";
import { getMaintenanceJob } from "./maintenance-jobs.js";
import { recordTestLocalIdentity } from "./scope-membership-cache-test-fixtures.js";
import { SecretScanner } from "./secret-scanner.js";
import { MemoryStore } from "./store.js";
import { VECTOR_MODEL_MIGRATION_JOB } from "./vector-backfill-queue.js";

vi.mock("./vectors.js", () => ({ storeVectors: vi.fn(async () => {}) }));
let store: MemoryStore;
let id: number;
beforeEach(() => {
	const deviceId = "device-local";
	vi.stubEnv("CODEMEM_DEVICE_ID", deviceId);
	store = new MemoryStore(":memory:", {
		runtimeSigningKey: { deviceId, publicKey: CANONICAL_PUBLIC_KEY },
	});
	recordTestLocalIdentity(store.db, deviceId);
	const session = store.startSession({ cwd: "/fixture", project: "fixture" });
	id = store.remember(session, "discovery", "Build", "Use oldtool.", 0.8, [], {
		visibility: "shared",
		narrative: "Use oldtool.",
		facts: ["Keep logs."],
	});
});
afterEach(() => {
	store.close();
	vi.unstubAllEnvs();
});

it("refuses a copy without verified local creation", () => {
	const edit = draft();
	store.db.exec("DELETE FROM memory_copy_creations");
	expect(() => draft()).toThrow("memory not found");
	expect(() => store.memoryCorrectionForUser(id, edit)).toThrow("memory not found");
});

function draft() {
	const { body, revision, visibility } = store.memoryCorrectionForUser(id);
	return { body, revision, visibility, start: 4, end: 11, replacement: "newtool" };
}

it("filters both sides of history on reads and saves under new scanner rules", () => {
	store.memoryCorrectionForUser(id, draft());
	store.memoryCorrectionForUser(id, { ...draft(), replacement: "safeone" });
	store.scanner = new SecretScanner({ rules: [{ kind: "fixture", pattern: /newtool/g }] });
	expect(store.memoryCorrectionForUser(id).history).toEqual([]);
	const saved = store.memoryCorrectionForUser(id, { ...draft(), replacement: "safetwo" });
	expect(saved.history).toHaveLength(1);
	expect(saved.history[0]?.before).toContain("safeone");
});

it.each([undefined, 1])(
	"clears older history without revising the live memory (maxRowBytes: %s)",
	(maxRowBytes) => {
		for (let index = 0; index < 12; index++) {
			store.memoryCorrectionForUser(id, { ...draft(), replacement: `tool00${index % 10}` });
		}
		const scanner = new SecretScanner({ rules: [{ kind: "fixture", pattern: /oldtool/g }] });
		const sweep = (dryRun: boolean) =>
			scanSecretsRetroactive(store.db, { scanner, dryRun, maxRowBytes });
		const prior = draft();
		const ops = () => store.db.prepare("SELECT COUNT(*) FROM replication_ops").pluck().get();
		const before = ops();
		const preview = sweep(true);
		expect(preview).toMatchObject({ updated: 1, detections: [{ kind: "fixture", count: 1 }] });
		if (maxRowBytes === 1)
			expect(preview).toMatchObject({ skippedOversized: 1, samples: [{ redactedTitle: null }] });
		expect(store.memoryCorrectionForUser(id).history).toHaveLength(10);
		expect(sweep(false)).toMatchObject({ updated: 1, unpropagatedRedactions: [] });
		expect(store.memoryCorrectionForUser(id).history).toEqual([]);
		expect(draft()).toEqual(prior);
		expect(ops()).toBe(before);
		expect(sweep(false).updated).toBe(0);
	},
);

it("persists a fresh semantic repair even when the initial embedding is pending", () => {
	const job = () => getMaintenanceJob(store.db, VECTOR_MODEL_MIGRATION_JOB)?.metadata;
	const previous = Number(job()?.queue_revision ?? 0);
	store.memoryCorrectionForUser(id, draft());
	expect(Number(job()?.queue_revision)).toBeGreaterThan(previous);
	expect(job()?.pending_upsert_memory_ids).toContain(id);
});

it("treats invalid structured facts as an unavailable memory", () => {
	store.db.prepare("UPDATE memory_items SET facts='invalid' WHERE id=?").run(id);
	expect(() => draft()).toThrow("memory not found");
});

it("corrects a selected passage and retains independent facts, searchability and local history", () => {
	const edit = draft();
	expect(edit.visibility).toBe("shared");
	const result = store.memoryCorrectionForUser(id, edit);
	expect(result.body).toBe("Use newtool.\n- Keep logs.");
	expect(result.revision).toBe(edit.revision + 1);
	expect(result.history).toEqual([
		{ before: edit.body, after: result.body, changedAt: expect.any(String) },
	]);
	expect(store.get(id)).toMatchObject({ body_text: result.body });
	const search = store.db.prepare("SELECT rowid FROM memory_fts WHERE memory_fts MATCH ?");
	expect(search.all("oldtool")).toHaveLength(0);
	expect(search.all("newtool")).toHaveLength(1);
	expect(
		store.db
			.prepare("SELECT 1 FROM replication_ops WHERE clock_rev=? AND op_type='upsert'")
			.get(result.revision),
	).toBeTruthy();
	expect(() => store.memoryCorrectionForUser(id, edit)).toThrow("stale memory");
});

it("keeps private edits private and clears history on forget", () => {
	store.updateMemoryVisibilityForUser(id, "private");
	expect(store.memoryCorrectionForUser(id, draft()).visibility).toBe("private");
	expect(store.forgetForUser(id)).toBe(true);
	expect(store.db.prepare("SELECT * FROM local_memory_corrections").all()).toHaveLength(0);
	expect(() => draft()).toThrow("memory not found");
});

it("keeps consecutive edits but drops the history on a separate redaction", () => {
	store.memoryCorrectionForUser(id, draft());
	const next = store.memoryCorrectionForUser(id, { ...draft(), replacement: "latest" });
	expect(next.history.map((entry) => entry.after)).toEqual([
		next.body,
		"Use newtool.\n- Keep logs.",
	]);
	store.db.prepare("UPDATE memory_items SET body_text='redacted' WHERE id=?").run(id);
	expect(store.memoryCorrectionForUser(id).history).toEqual([]);
});

it("rejects a stale preview after sharing changes", () => {
	const edit = draft();
	store.updateMemoryVisibilityForUser(id, "private");
	expect(() => store.memoryCorrectionForUser(id, edit)).toThrow("stale memory");
	expect(store.memoryCorrectionForUser(id).history).toEqual([]);
});

it.each(["canMutateMemory", "memoryOwnedBySelf"] as const)(
	"requires %s for both reads and commits",
	(method) => {
		const edit = draft();
		vi.spyOn(store, method).mockReturnValue(false);
		expect(() => draft()).toThrow("memory not found");
		expect(() => store.memoryCorrectionForUser(id, edit)).toThrow("memory not found");
	},
);

it("rolls back history and content together if replication fails", () => {
	const edit = draft();
	store.db.exec(`CREATE TRIGGER refuse_op BEFORE INSERT ON replication_ops
		BEGIN SELECT RAISE(ABORT,'op failed'); END;`);
	expect(() => store.memoryCorrectionForUser(id, edit)).toThrow("op failed");
	expect(store.memoryCorrectionForUser(id)).toMatchObject({ body: edit.body, history: [] });
});

it.each([
	{ start: -1 },
	{ end: 999 },
	{ end: 4 },
	{ replacement: " " },
	{ replacement: "oldtool" },
	{ replacement: "\ud800" },
])("rejects invalid selection or replacement %j", (change) => {
	const edit = { ...draft(), ...change };
	expect(() => store.memoryCorrectionForUser(id, edit)).toThrow("invalid correction");
});
