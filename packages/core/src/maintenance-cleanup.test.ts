/* What the cleanups do to the memories they hide. No old deletion time stays on one, and a memory
 * that was forgotten or changed after a cleanup read it is left as it is and not counted. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { connect } from "./db.js";
import { importMemories } from "./export-import.js";
import { type DedupNearDuplicatesResult, dedupNearDuplicateMemories } from "./maintenance/dedup.js";
import { deactivateLowSignalMemories } from "./maintenance/low-signal.js";
import { enrollFixtureSigningKey } from "./managed-scope-test-fixtures.js";
import { confirmedOwnSender } from "./memory-author-test-fixtures.js";
import { cacheTime, shareTestProject } from "./scope-membership-cache-test-fixtures.js";
import { MemoryStore } from "./store.js";
import { applyReplicationOps } from "./sync-replication.js";
import { insertTestPeer } from "./test-utils.js";
import type { ReplicationOp } from "./types.js";

const DEVICE = "device-author";
const PEER = "device-peer";
const LOW_SIGNAL = "No new deliverables";

let directory: string;
let dbPath: string;
let store: MemoryStore;

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"], now: new Date(cacheTime) });
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	vi.stubEnv("CODEMEM_DEVICE_ID", DEVICE);
	directory = mkdtempSync(join(tmpdir(), "codemem-maintenance-cleanup-"));
	dbPath = join(directory, "test.sqlite");
	const keysDir = join(directory, "keys");
	vi.stubEnv("CODEMEM_KEYS_DIR", keysDir);
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	store = new MemoryStore(dbPath, { keysDir });
	const publicKeys = { [DEVICE]: enrollFixtureSigningKey(store.db, keysDir, DEVICE) };
	insertTestPeer(store.db, PEER);
	await shareTestProject(store.db, "/fixture", [DEVICE, PEER], { keysDir, publicKeys });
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
function importWithOldDeletion(confidence = 0.2): number {
	const now = new Date().toISOString();
	const memory = {
		id: 1,
		session_id: 1,
		kind: "discovery",
		title: "Maintenance",
		body_text: LOW_SIGNAL,
		confidence,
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
		skipped: 0,
		unreadable: 0,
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
		skipped: 0,
		unreadable: 0,
		pairs: [
			{ kept_id: middle, deactivated_id: worst, title },
			{ kept_id: best, deactivated_id: middle, title },
		],
	});

	expect([best, middle, worst].map((id) => row(Number(id)).rev)).toEqual([1, 2, 2]);
});

/** Applies an op that this person's other device sent. */
const receiveFromOwnDevice = (op: ReplicationOp) =>
	applyReplicationOps(store.db, [op], DEVICE, undefined, confirmedOwnSender(store, PEER));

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
	expect(receiveFromOwnDevice(deletion)).toMatchObject({ applied: 1 });
	expect(row(id)).toMatchObject({ active: 0, rev, deleted_at: now, updated_at: now });
}

/** Another device's edit at the memory's own revision. A newer time or its device ID wins. */
const receiveEdit = (updatedAt: "newer" | "equal") => (id: number) => {
	const saved = store.db
		.prepare("SELECT * FROM replication_ops WHERE entity_id = ?")
		.get(row(id).import_key) as ReplicationOp;
	const edit = {
		...saved,
		op_id: "received-edit",
		payload_json: JSON.stringify({ ...JSON.parse(String(saved.payload_json)), confidence: 0.7 }),
		clock_updated_at: updatedAt === "newer" ? new Date().toISOString() : saved.clock_updated_at,
		clock_device_id: PEER,
		device_id: PEER,
	};
	expect(receiveFromOwnDevice(edit)).toMatchObject({ applied: 1 });
	const updated_at = edit.clock_updated_at;
	expect(row(id)).toMatchObject({ active: 1, rev: 1, confidence: 0.7, updated_at });
};

const setColumn = (column: string, value: string | number) => (id: number) =>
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

/** What a duplicate cleanup writes to, as it is now. */
const stored = () => ({
	rows: store.db.prepare("SELECT * FROM memory_items ORDER BY id").all(),
	ops: allOps(),
});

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
			name === "duplicate"
				? { checked: 2, deactivated: 1, skipped: 1, unreadable: 0, pairs }
				: { checked: 4, deactivated: 1 },
		);
		expect(row(forgotten.id)).toMatchObject({ active: 0, rev: 2 });
		expect(row(forgotten.id).deleted_at).not.toBeNull();
		expect(row(id)).toMatchObject({ active: 0, rev: 2, deleted_at: null });
	},
);

const staleChanges: Record<string, (id: number) => unknown> = {
	...changes,
	"edited by another device at the same revision": receiveEdit("newer"),
	"edited by another device at the same revision and time": receiveEdit("equal"),
	// Each of these is the only sign of the change.
	"given a newer time": setColumn("updated_at", "2099-01-01T00:00:00.000Z"),
	"given a new confidence": setColumn("confidence", 0.7),
	"given another writer": setColumn("metadata_json", `{"clock_device_id":"${PEER}"}`),
	"hidden by another cleanup": setColumn("active", 0),
	"changed in the moment it was saved": setColumn("rev", 2),
};
const stalePairs = Object.entries(staleChanges).flatMap(([change, apply]) =>
	(["better", "worse"] as const).map((changed) => ({ changed, change, apply })),
);

it.each(stalePairs)(
	"skips a pair when the $changed memory was $change while the cleanup ran",
	({ changed, apply }) => {
		const { id, title, betterId } = saveUnwanted("Release notes");
		const pairs = [{ kept_id: betterId, deactivated_id: id, title }];
		const planned = { checked: 1, deactivated: 1, skipped: 0, unreadable: 0, pairs };
		expect(dedupNearDuplicateMemories(store.db, { dryRun: true })).toEqual(planned);
		let afterChange: unknown;

		const result = cleanUpDuring(
			() => dedupNearDuplicateMemories(store.db),
			() => {
				apply(changed === "better" ? betterId : id);
				afterChange = stored();
			},
		);

		expect(afterChange).toBeDefined();
		expect(stored()).toEqual(afterChange);
		expect(row(changed === "better" ? id : betterId)).toMatchObject({ active: 1, rev: 1 });
		expect(result).toEqual({ checked: 1, deactivated: 0, skipped: 1, unreadable: 0, pairs: [] });
	},
);

const MINUTE = 60_000;
/** Pairs are read by the time of the memory saved first, so the save times set their order. */
const chainOrders = {
	"the worst first": { minutes: [0, 1, 2], checked: 3 },
	// The best and the worst are too far apart to be a pair.
	"the middle one first": { minutes: [100, 50, 0], checked: 2 },
};
const chainOutcomes = [
	{ forgotten: "none", hidden: ["middle", "worst"], readable: ["best"] },
	{ forgotten: "best", hidden: ["worst"], readable: ["middle"] },
	{ forgotten: "middle", hidden: [], readable: ["best", "worst"] },
	{ forgotten: "worst", hidden: ["middle"], readable: ["best"] },
] as const;
const chains = Object.entries(chainOrders).flatMap(([order, times]) =>
	chainOutcomes.map((outcome) => ({ order, ...times, ...outcome })),
);

/** Saves three memories with one title, each better than the next. */
function saveChain(minutes: number[]) {
	const start = Date.now();
	const [best, middle, worst] = [0.9, 0.5, 0.2].map((confidence, index) => {
		vi.setSystemTime(start + Number(minutes[index]) * MINUTE);
		// Saving a second memory of the same kind and title returns the first one.
		return save(["decision", "change", "discovery"][index] as string, "Release notes", confidence);
	}) as [number, number, number];
	return { best, middle, worst };
}

it.each(chains)(
	"leaves a readable memory of three when it hides $order and $forgotten was forgotten meanwhile",
	({ minutes, checked, forgotten, hidden, readable }) => {
		const ids = saveChain(minutes);
		const preview = dedupNearDuplicateMemories(store.db, { dryRun: true });
		expect(preview).toMatchObject({ checked, deactivated: 2, skipped: 0 });
		expect(preview.pairs).toHaveLength(2);

		const result = cleanUpDuring(
			() => dedupNearDuplicateMemories(store.db),
			() => forgotten !== "none" && store.forgetForUser(ids[forgotten]),
		);

		const hiddenIds = hidden.map((name) => ids[name]);
		const active = store.db.prepare("SELECT id FROM memory_items WHERE active = 1").pluck().all();
		expect(new Set(active)).toEqual(new Set(readable.map((name) => ids[name])));
		expect(result).toEqual({
			checked,
			deactivated: hidden.length,
			skipped: 2 - hidden.length,
			unreadable: 0,
			pairs: preview.pairs.filter(({ deactivated_id }) => hiddenIds.includes(deactivated_id)),
		});
		if (forgotten === "none") return;
		// The Forget is still the last thing that happened to this memory.
		expect(row(ids[forgotten])).toMatchObject({ active: 0, rev: 2 });
		expect(row(ids[forgotten]).deleted_at).not.toBeNull();
	},
);

it("lets no other process change a memory between the check and the write", () => {
	const { id } = saveUnwanted("Release notes");
	const other = connect(dbPath);
	other.pragma("busy_timeout = 0");
	const transaction = store.db.transaction.bind(store.db);
	let attempt: (() => unknown) | undefined;
	vi.spyOn(store.db, "transaction").mockImplementationOnce((write) =>
		transaction(() => {
			attempt = () => other.prepare("UPDATE memory_items SET active = 0").run();
			expect(attempt).toThrow("database is locked");
			return write();
		}),
	);
	try {
		expect(dedupNearDuplicateMemories(store.db)).toMatchObject({ deactivated: 1 });
	} finally {
		other.close();
	}
	expect(attempt).toBeDefined();
	expect(row(id)).toMatchObject({ active: 0 });
});

/** Packs leave out an active memory with any deletion time, even a blank one. */
const markDeleted = setColumn("deleted_at", "2026-01-01T00:00:00.000Z");
const deliverable = () =>
	store.db
		.prepare("SELECT id FROM memory_items WHERE active = 1 AND deleted_at IS NULL ORDER BY id")
		.pluck()
		.all();

it("hides nothing for a better import that is marked deleted", () => {
	importWithOldDeletion(0.99);
	const readable = save("decision", "Maintenance", 0.2);
	const before = stored();
	const nothing = { checked: 1, deactivated: 0, skipped: 0, unreadable: 0, pairs: [] };

	expect(dedupNearDuplicateMemories(store.db, { dryRun: true })).toEqual(nothing);
	expect(dedupNearDuplicateMemories(store.db)).toEqual(nothing);

	expect(stored()).toEqual(before);
	expect(deliverable()).toEqual([readable]);
});

it("hides nothing for a better memory with a blank deletion time", () => {
	const { id, betterId } = saveUnwanted("Release notes");
	setColumn("deleted_at", "")(betterId);

	const nothing = { checked: 1, deactivated: 0, skipped: 0, unreadable: 0, pairs: [] };

	expect(dedupNearDuplicateMemories(store.db, { dryRun: true })).toEqual(nothing);
	expect(dedupNearDuplicateMemories(store.db)).toEqual(nothing);

	expect(deliverable()).toEqual([id]);
});

const markedChains = [
	// The worst was to be hidden for the marked best one, and no other reason is chosen for it.
	{ marked: "best", minutes: [2, 1, 0], hidden: {}, readable: ["middle", "worst"] },
	{ marked: "best", minutes: [100, 50, 0], hidden: { worst: "middle" }, readable: ["middle"] },
	{
		marked: "middle",
		minutes: [0, 1, 2],
		hidden: { middle: "best" },
		readable: ["best", "worst"],
	},
	// The best and the worst are too far apart to be a pair.
	{
		marked: "middle",
		minutes: [100, 50, 0],
		hidden: { middle: "best" },
		readable: ["best", "worst"],
	},
] as const;

it.each(markedChains)(
	"hides memories only for readable ones when the $marked of three at $minutes is marked deleted",
	({ marked, minutes, hidden, readable }) => {
		const ids = saveChain([...minutes]);
		markDeleted(ids[marked]);
		const expected = Object.entries(hidden).map(([worse, better]) => ({
			kept_id: ids[better as keyof typeof ids],
			deactivated_id: ids[worse as keyof typeof ids],
			title: "Release notes",
		}));

		const preview = dedupNearDuplicateMemories(store.db, { dryRun: true });
		const result = dedupNearDuplicateMemories(store.db);

		expect(result).toEqual(preview);
		expect(result).toMatchObject({ deactivated: expected.length, skipped: 0 });
		expect(new Set(result.pairs)).toEqual(new Set(expected));
		expect(deliverable()).toEqual(readable.map((name) => ids[name]));
	},
);

it("chooses no other better memory when the marked one changes while the cleanup runs", () => {
	const { best, middle, worst } = saveChain([2, 1, 0]);
	markDeleted(best);
	let afterChange: unknown;

	const result = cleanUpDuring(
		() => dedupNearDuplicateMemories(store.db),
		() => {
			setColumn("body_text", "Edited.")(best);
			afterChange = stored();
		},
	);

	expect(result).toMatchObject({ deactivated: 0, skipped: 0, unreadable: 0, pairs: [] });
	expect(deliverable()).toEqual([middle, worst].sort((a, b) => a - b));
	// With nothing to hide, cleanup never takes the write lock, so the change never ran.
	expect(afterChange).toBeUndefined();
});

it.each(["2026-01-01T00:00:00.000Z", ""])(
	"skips a pair when the better memory got the deletion time '%s' while the cleanup ran",
	(deletedAt) => {
		const { id, betterId } = saveUnwanted("Release notes");

		const result = cleanUpDuring(
			() => dedupNearDuplicateMemories(store.db),
			() => setColumn("deleted_at", deletedAt)(betterId),
		);

		expect(result).toEqual({ checked: 1, deactivated: 0, skipped: 1, unreadable: 0, pairs: [] });
		expect(deliverable()).toEqual([id]);
	},
);

it.each(Object.entries(chainOrders))(
	"hides nothing for the middle of three marked deleted while the cleanup ran, with %s",
	(_order, { minutes, checked }) => {
		const { best, middle, worst } = saveChain(minutes);

		const result = cleanUpDuring(
			() => dedupNearDuplicateMemories(store.db),
			() => markDeleted(middle),
		);

		// The middle one is still hidden for the best one, and is no reason to hide the worst.
		const pairs = [{ kept_id: best, deactivated_id: middle, title: "Release notes" }];
		expect(result).toEqual({ checked, deactivated: 1, skipped: 1, unreadable: 0, pairs });
		expect(deliverable()).toEqual([best, worst]);
	},
);

it("counts a pair with a better memory marked deleted toward the limit", () => {
	const older = saveUnwanted("Older notes");
	vi.setSystemTime(Date.now() + MINUTE);
	const newer = saveUnwanted("Newer notes");
	markDeleted(newer.betterId);

	const result = dedupNearDuplicateMemories(store.db, { limit: 1 });

	expect(result).toEqual({ checked: 1, deactivated: 0, skipped: 0, unreadable: 0, pairs: [] });
	expect(deliverable()).toEqual([older.id, older.betterId, newer.id]);
});
