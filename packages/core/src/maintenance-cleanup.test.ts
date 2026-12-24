/* What the cleanups do to the memories they hide. No old deletion time stays on one, and a memory
 * that was forgotten or changed after a cleanup read it is left as it is and not counted. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { importMemories } from "./export-import.js";
import { type DedupNearDuplicatesResult, dedupNearDuplicateMemories } from "./maintenance/dedup.js";
import { deactivateLowSignalMemories } from "./maintenance/low-signal.js";
import { cacheTime, recordTestLocalIdentity } from "./scope-membership-cache-test-fixtures.js";
import { MemoryStore } from "./store.js";
import { applyReplicationOps } from "./sync-replication.js";

const DEVICE = "device-author";
const PEER = "device-peer";
const LOW_SIGNAL = "No new deliverables";

let directory: string;
let dbPath: string;
let store: MemoryStore;

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"], now: new Date(cacheTime) });
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	vi.stubEnv("CODEMEM_DEVICE_ID", DEVICE);
	directory = mkdtempSync(join(tmpdir(), "codemem-maintenance-cleanup-"));
	dbPath = join(directory, "test.sqlite");
	store = new MemoryStore(dbPath, {
		runtimeSigningKey: { deviceId: DEVICE, publicKey: CANONICAL_PUBLIC_KEY },
	});
	recordTestLocalIdentity(store.db, DEVICE);
});

afterEach(() => {
	store.close();
	rmSync(directory, { recursive: true, force: true });
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

const row = (id: number) =>
	store.db.prepare("SELECT * FROM memory_items WHERE id = ?").get(id) as Record<
		"active" | "rev" | "deleted_at" | "updated_at" | "import_key" | "scope_id",
		unknown
	>;
const allOps = () => store.db.prepare("SELECT * FROM replication_ops ORDER BY op_id").all();

/** Saves a memory in a session of its own. Duplicates are found across sessions. */
function save(kind: string, title: string, confidence: number, body = "Read the notes."): number {
	const session = store.startSession({ cwd: "/fixture", project: "fixture" });
	return store.remember(session, kind, title, body, confidence, [], { visibility: "shared" });
}
/** Saves a memory that either cleanup hides, and the better one that the duplicate cleanup keeps. */
function saveUnwanted(title: string) {
	const id = save("discovery", title, 0.2, "");
	return { id, title, betterId: save("decision", title, 0.99) };
}

type Cleanup = () => { deactivated: number; pairs?: DedupNearDuplicatesResult["pairs"] };
const cleanups: Record<string, Cleanup> = {
	"low-signal": () => deactivateLowSignalMemories(store.db),
	duplicate: () => dedupNearDuplicateMemories(store.db),
};

/** Imports a memory that is active and has an old deletion time, as releases before 0.20 kept it. */
function importWithOldDeletion(): number {
	const now = new Date().toISOString();
	const memory = {
		id: 1,
		session_id: 1,
		kind: "discovery",
		title: "Maintenance",
		body_text: LOW_SIGNAL,
		confidence: 0.2,
		active: 1,
		rev: 5,
		actor_id: store.actorId,
		created_at: now,
		updated_at: now,
		deleted_at: "2026-01-01T00:00:00.000Z",
		import_key: "imported",
	};
	const file = {
		version: "1.0",
		sessions: [{ id: 1, started_at: now, project: "fixture", cwd: "/fixture" }],
		memory_items: [memory],
		session_summaries: [],
		user_prompts: [],
	};
	importMemories(file as unknown as Parameters<typeof importMemories>[0], { dbPath });
	const id = store.db.prepare("SELECT id FROM memory_items").pluck().get() as number;
	expect(row(id)).toMatchObject({ active: 1, rev: 5, deleted_at: memory.deleted_at });
	return id;
}

it.each(Object.entries(cleanups))(
	"clears the old deletion time of an active import that the %s cleanup hides",
	(_name, cleanUp) => {
		const id = importWithOldDeletion();
		const betterId = save("decision", "Maintenance", 0.99);

		expect(cleanUp()).toMatchObject({ deactivated: 1 });

		// Another device wrote this copy, so hiding it here takes no new revision.
		expect(row(id)).toMatchObject({ active: 0, rev: 5, deleted_at: null });
		expect(row(betterId)).toMatchObject({ active: 1, rev: 1 });
	},
);

it.each(["first", "second"])("hides the worse of two duplicates when it was saved %s", (saved) => {
	const saveWorse = () => save("discovery", "release notes", 0.2);
	const early = saved === "first" ? saveWorse() : undefined;
	const better = save("decision", "Release notes", 0.9);
	const worse = early ?? saveWorse();
	// The two differ in revision as well as in title, so neither can stand in for the other.
	store.updateMemoryVisibilityForUser(better, "private");
	expect([row(better).rev, row(worse).rev]).toEqual([2, 1]);

	const title = saved === "first" ? "release notes" : "Release notes";
	expect(dedupNearDuplicateMemories(store.db)).toEqual({
		checked: 1,
		deactivated: 1,
		pairs: [{ kept_id: better, deactivated_id: worse, title }],
	});

	expect(row(better)).toMatchObject({ active: 1, rev: 2 });
	expect(row(worse)).toMatchObject({ active: 0, rev: 2, deleted_at: null });
});

it("hides and counts a duplicate once when it is worse than two others", () => {
	const title = "Release notes";
	const [best, middle, worst] = [0.9, 0.5, 0.2].map((confidence, index) => {
		// Pairs are read newest first.
		vi.setSystemTime(Date.now() + 1000);
		return save(["decision", "change", "discovery"][index] as string, title, confidence);
	});

	expect(dedupNearDuplicateMemories(store.db)).toEqual({
		checked: 3,
		deactivated: 2,
		pairs: [
			{ kept_id: middle, deactivated_id: worst, title },
			{ kept_id: best, deactivated_id: middle, title },
		],
	});

	expect([best, middle, worst].map((id) => row(Number(id)).rev)).toEqual([1, 2, 2]);
});

/** Another device's delete at the memory's own revision. It is newer, so it applies. */
function receiveDeletion(id: number): void {
	const { import_key, scope_id, rev } = row(id);
	const now = new Date().toISOString();
	const deletion = {
		op_id: "received-deletion",
		entity_type: "memory_item",
		entity_id: String(import_key),
		op_type: "delete",
		payload_json: null,
		clock_rev: Number(rev),
		clock_updated_at: now,
		clock_device_id: PEER,
		device_id: PEER,
		created_at: now,
		scope_id: String(scope_id),
	};
	expect(applyReplicationOps(store.db, [deletion], DEVICE)).toMatchObject({ applied: 1 });
	expect(row(id)).toMatchObject({ active: 0, rev, deleted_at: now, updated_at: now });
}

const setColumn = (column: string, value: string) => (id: number) =>
	store.db.prepare(`UPDATE memory_items SET ${column} = ? WHERE id = ?`).run(value, id);
const changes: Record<string, (id: number) => unknown> = {
	forgotten: (id) => store.forgetForUser(id),
	"deleted by another device at the same revision": receiveDeletion,
	"made Only me": (id) => store.updateMemoryVisibilityForUser(id, "private"),
	// These take no revision, as an edit to a copy from another device doesn't.
	"given a title": setColumn("title", "Use newtool"),
	"given a body": setColumn("body_text", "Use newtool."),
};
const interruptedCleanups = Object.entries(changes).flatMap(([change, apply]) =>
	Object.entries(cleanups)
		// Duplicates are found by title alone.
		.filter(([cleanup]) => cleanup === "low-signal" || change !== "given a body")
		.map(([cleanup, cleanUp]) => ({ change, apply, cleanup, cleanUp })),
);

/** A cleanup reads the memories first, then opens the transaction that hides them. */
function cleanUpDuring(cleanUp: Cleanup, change: () => void): ReturnType<Cleanup> {
	vi.setSystemTime(Date.now() + 1000);
	const transaction = store.db.transaction.bind(store.db);
	vi.spyOn(store.db, "transaction").mockImplementationOnce((write) => {
		change();
		return transaction(write);
	});
	return cleanUp();
}

it.each(interruptedCleanups)(
	"leaves a memory as it is when it was $change while the $cleanup cleanup ran",
	({ apply, cleanUp }) => {
		const { id } = saveUnwanted(LOW_SIGNAL);
		let changed: unknown;

		const result = cleanUpDuring(cleanUp, () => {
			apply(id);
			changed = { row: row(id), ops: allOps() };
		});

		expect(changed).toBeDefined();
		expect({ row: row(id), ops: allOps() }).toEqual(changed);
		expect(result).toMatchObject({ deactivated: 0 });
		expect(result.pairs ?? []).toEqual([]);
	},
);

it.each(Object.entries(cleanups))(
	"counts only the memories that the %s cleanup hid when one was forgotten meanwhile",
	(name, cleanUp) => {
		const forgotten = saveUnwanted(LOW_SIGNAL);
		const hidden = saveUnwanted("No code changes were made");

		const result = cleanUpDuring(cleanUp, () => store.forgetForUser(forgotten.id));

		const { id, title, betterId } = hidden;
		const pairs = [{ kept_id: betterId, deactivated_id: id, title }];
		expect(result).toEqual(
			name === "duplicate" ? { checked: 2, deactivated: 1, pairs } : { checked: 4, deactivated: 1 },
		);
		expect(row(forgotten.id)).toMatchObject({ active: 0, rev: 2 });
		expect(row(forgotten.id).deleted_at).not.toBeNull();
		expect(row(id)).toMatchObject({ active: 0, rev: 2, deleted_at: null });
	},
);
