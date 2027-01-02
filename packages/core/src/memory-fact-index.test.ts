import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { connect } from "./db.js";
import {
	asEarlierRelease,
	connectAsEarlierRelease,
} from "./exclusive-store-upgrade-test-fixtures.js";
import {
	FactIndexBackfillRunner,
	indexMissingFactsBatch,
	runFactIndexBackfillPass,
} from "./memory-fact-index-backfill.js";
import { applySchemaMigrations, SCHEMA_MIGRATIONS } from "./schema-migrations.js";
import { refreshTestScopeRows } from "./scope-membership-cache-test-fixtures.js";
import { MemoryStore } from "./store.js";
import { seedMixedScopeFixture } from "./test-utils.js";

type Db = InstanceType<typeof Database>;

const NOW = "2026-03-01T00:00:00.000Z";
const FACT = "Walrus deploys need a thawed cache.";

function addMemory(db: Db, values: Record<string, unknown> = {}): number {
	const row: Record<string, unknown> = {
		session_id: 1,
		kind: "discovery",
		title: "Deploys",
		body_text: "How the service ships.",
		confidence: 0.5,
		tags_text: "release",
		active: 1,
		created_at: NOW,
		updated_at: NOW,
		metadata_json: "{}",
		rev: 1,
		visibility: "shared",
		scope_id: "local-default",
		facts: JSON.stringify([FACT]),
		...values,
	};
	const names = Object.keys(row);
	const sql = `INSERT INTO memory_items(${names}) VALUES (${names.map(() => "?")})`;
	return Number(db.prepare(sql).run(...Object.values(row)).lastInsertRowid);
}

const addSession = (db: Db) =>
	db.prepare("INSERT INTO sessions(id, started_at, project) VALUES (1, ?, 'alpha')").run(NOW);
const found = (db: Db, word: string) =>
	db.prepare("SELECT rowid FROM memory_fts WHERE memory_fts MATCH ?").pluck().all(word);

/** Each word of an index with its memory, column and place, and the lengths that scores use. */
function contents(db: Db, table: string) {
	db.exec(`CREATE VIRTUAL TABLE temp.${table}_words USING fts5vocab(main, ${table}, instance)`);
	const words = db
		.prepare(`SELECT * FROM temp.${table}_words ORDER BY term, doc, col, offset`)
		.all();
	db.exec(`DROP TABLE temp.${table}_words`);
	return { words, lengths: db.prepare(`SELECT * FROM ${table}_docsize ORDER BY id`).all() };
}

interface Row {
	id: number;
	title: string;
	body_text: string;
	tags_text: string | null;
	facts: string | null;
	hasFacts: number;
}

/** The text that the index should hold for a row, worked out without the triggers' SQL. */
function expectedBody({ body_text, facts, hasFacts }: Row): string {
	if (!hasFacts) return body_text;
	const missing = (JSON.parse(facts ?? "[]") as unknown[]).filter(
		(fact) => typeof fact === "string" && !body_text.includes(fact),
	);
	return [body_text, ...missing].join("\n");
}

/** Builds a second index from today's rows. Words left behind or lost in the first show up. */
function expectExactIndex(db: Db) {
	db.exec("CREATE VIRTUAL TABLE fresh_fts USING fts5(title, body_text, tags_text)");
	const add = db.prepare(
		"INSERT INTO fresh_fts(rowid, title, body_text, tags_text) VALUES (?, ?, ?, ?)",
	);
	const rows = db.prepare(`SELECT *, EXISTS (SELECT 1 FROM memory_fact_index JOIN memory_fts_docsize
		ON sz = word_counts AND memory_fts_docsize.id = memory_id WHERE memory_id = memory_items.id)
		AS hasFacts FROM memory_items`);
	for (const row of rows.all() as Row[])
		add.run(row.id, row.title, expectedBody(row), row.tags_text);
	expect(contents(db, "memory_fts")).toEqual(contents(db, "fresh_fts"));
	db.exec("DROP TABLE fresh_fts; INSERT INTO memory_fts(memory_fts) VALUES('integrity-check')");
	expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
}

describe("with the triggers in place", () => {
	let store: MemoryStore;
	let directory: string;
	beforeEach(() => {
		directory = mkdtempSync(join(tmpdir(), "fact-index-"));
		store = new MemoryStore(join(directory, "mem.sqlite"));
		addSession(store.db);
	});
	afterEach(() => {
		store.close();
		rmSync(directory, { recursive: true, force: true });
	});

	it("finds a memory by a fact that its text lacks, and leaves its text alone", () => {
		const id = addMemory(store.db);
		expect(store.search("walrus thawed").map((item) => item.id)).toEqual([id]);
		expect(store.get(id)?.body_text).toBe("How the service ships.");
		expectExactIndex(store.db);
	});

	it.each([
		["a fact that the body already has", { body_text: `Ships. ${FACT}` }, 1],
		[
			"several facts, of which the body has the first",
			{ body_text: FACT, facts: `["${FACT}","Otters"]` },
			1,
		],
		["an inactive memory", { active: 0 }, 0],
		["broken facts", { facts: "[walrus" }, 0],
		["no facts", { facts: null }, 0],
		["facts that aren't a list", { facts: '{"other":"walrus"}' }, 0],
		["facts that aren't text", { facts: '[1,null,{"walrus":2},""]' }, 0],
	])("indexes %s", (_case, values, matches) => {
		addMemory(store.db, values);
		expect(found(store.db, "walrus")).toHaveLength(matches);
		expectExactIndex(store.db);
	});

	it.each([
		["the fact moves into the body", `body_text = 'Ships. ${FACT}'`, 1],
		["the facts are replaced", `facts = '["Otters need no cache."]'`, 0],
		["the facts are removed", "facts = NULL", 0],
		["the body and facts are redacted", "body_text = '[redacted]', facts = '[\"[redacted]\"]'", 0],
		["the memory is hidden", "active = 0", 0],
		["only the title changes", "title = 'Shipping'", 1],
		["only the tags change", "tags_text = 'ship'", 1],
		["the row gets another ID", "id = 99", 1],
		["nothing that is indexed changes", "rev = 2", 1],
	])("keeps exactly the right words when %s", (_case, change, matches) => {
		const id = addMemory(store.db);
		addMemory(store.db, { title: "Other", facts: null });
		store.db.prepare(`UPDATE memory_items SET ${change} WHERE id = ?`).run(id);
		expect(found(store.db, "walrus")).toHaveLength(matches);
		expectExactIndex(store.db);
	});

	it("indexes a fact again when it is cut from the body", () => {
		const id = addMemory(store.db, { body_text: `Ships. ${FACT}` });
		store.db.prepare("UPDATE memory_items SET body_text = 'Ships.' WHERE id = ?").run(id);
		expect(found(store.db, "walrus")).toEqual([id]);
		expectExactIndex(store.db);
	});

	it("drops a memory's fact words when it is forgotten, corrected or deleted", () => {
		const session = store.startSession({ cwd: directory, project: "alpha" });
		const [forgotten, corrected, deleted] = [1, 2, 3].map((number) =>
			store.remember(session, "discovery", `Deploys ${number}`, "Ships.", 0.5, [], {
				facts: [FACT],
			}),
		) as [number, number, number];
		expect(found(store.db, "walrus")).toEqual([forgotten, corrected, deleted]);
		store.forget(forgotten);
		const draft = store.memoryCorrectionForUser(corrected);
		const { body, revision, visibility } = draft;
		const audienceToken = draft.audience?.token;
		const start = body.indexOf("Walrus");
		const range = { start, end: start + "Walrus".length, replacement: "Service" };
		store.memoryCorrectionForUser(corrected, {
			body,
			revision,
			visibility,
			audienceToken,
			...range,
		});
		store.db.prepare("DELETE FROM memory_items WHERE id = ?").run(deleted);
		expect(found(store.db, "walrus")).toEqual([]);
		expect(found(store.db, "thawed")).toEqual([corrected]);
		expectExactIndex(store.db);
	});

	it("finds facts only in memories that this device may read", async () => {
		const scopes = seedMixedScopeFixture(store.db, store.deviceId);
		await refreshTestScopeRows(store.db, { [store.deviceId]: CANONICAL_PUBLIC_KEY });
		vi.spyOn(store, "scopeResolutionDeviceContext").mockReturnValue({
			expectedPublicKey: CANONICAL_PUBLIC_KEY,
		});
		const setFacts = store.db.prepare("UPDATE memory_items SET facts = ? WHERE id = ?");
		for (const id of scopes.allIds) setFacts.run(JSON.stringify([FACT]), id);
		const others = { visibility: "private", actor_id: "someone-else", origin_device_id: "other" };
		addMemory(store.db, { ...others, scope_id: scopes.unauthorizedScopeId });
		const own = addMemory(store.db, { visibility: "private", actor_id: store.actorId });

		const ids = store.search("walrus", 50).map((item) => item.id);

		expect(found(store.db, "walrus")).toHaveLength(5);
		expect(ids.toSorted()).toEqual([...scopes.visibleIds, own].toSorted());
	});
});

const step = SCHEMA_MIGRATIONS.findIndex(({ name }) => name === "facts_in_keyword_index");
let db: Db;
let path: string;

function openEarlierStore() {
	path = join(mkdtempSync(join(tmpdir(), "fact-index-")), "mem.sqlite");
	db = connectAsEarlierRelease(path, step);
	addSession(db);
}

function removeEarlierStore() {
	db.close();
	rmSync(dirname(path), { recursive: true, force: true });
}

const upgrade = () => applySchemaMigrations(db, SCHEMA_MIGRATIONS.slice(0, step + 1));

function finish(batch: number): number {
	let indexed = 0;
	for (;;) {
		const added = indexMissingFactsBatch(db, batch);
		if (added === null) return indexed;
		indexed += added;
	}
}

describe("on a store from an earlier release", () => {
	beforeEach(openEarlierStore);
	afterEach(removeEarlierStore);

	it("indexes older facts after the step, and not within it", () => {
		const ids = [1, 2, 3, 4, 5].map(() => addMemory(db));
		addMemory(db, { active: 0 });
		expect(upgrade()).toEqual([step + 1]);
		expect(found(db, "walrus")).toEqual([]);
		expectExactIndex(db);

		expect(finish(2)).toBe(5);

		expect(found(db, "walrus")).toEqual(ids);
		expectExactIndex(db);
		expect(indexMissingFactsBatch(db)).toBeNull();
	});

	it("lets an earlier release open, search and change the store, and upgrades again", () => {
		const [edited, deleted, forgotten] = [1, 2, 3].map(() => addMemory(db));
		upgrade();
		indexMissingFactsBatch(db, 1);
		db.close();

		const older = asEarlierRelease(() => new MemoryStore(path), step);
		expect(older.search("walrus").map((item) => item.id)).toEqual([edited]);
		older.db
			.prepare("UPDATE memory_items SET facts = '[\"Otters swim.\"]' WHERE id = ?")
			.run(edited);
		older.db.prepare("DELETE FROM memory_items WHERE id = ?").run(deleted);
		older.forget(forgotten as number);
		const added = addMemory(older.db);
		expect(found(older.db, "walrus")).toEqual([added]);
		expectExactIndex(older.db);
		older.close();

		db = connect(path);
		finish(10);
		expect(found(db, "walrus")).toEqual([added]);
		expect(found(db, "otters")).toEqual([edited]);
		expectExactIndex(db);
	});

	it("has nothing to do on an empty store", () => {
		upgrade();
		expect(indexMissingFactsBatch(db)).toBeNull();
	});

	it("stays exact when memories change before, between and after the batches", () => {
		const texts = ["Ships.", `Ships. ${FACT}`];
		const facts = [null, "[]", JSON.stringify([FACT]), JSON.stringify([FACT, "Otters swim."])];
		let state = 61;
		const next = (limit: number) => {
			state = (state * 48271) % 2147483647;
			return state % limit;
		};
		const row = () => ({
			body_text: texts[next(2)],
			facts: facts[next(4)],
			active: next(4) ? 1 : 0,
		});
		for (let count = 0; count < 40; count++) addMemory(db, row());
		upgrade();
		const change = db.prepare(
			"UPDATE memory_items SET body_text = @body_text, facts = @facts, active = @active WHERE id = @id",
		);
		for (let round = 0; round < 60; round++) {
			const id = 1 + next(50);
			if (next(5) === 0) db.prepare("DELETE FROM memory_items WHERE id = ?").run(id);
			else if (next(4) === 0) addMemory(db, row());
			else change.run({ ...row(), id });
			if (next(3) === 0) indexMissingFactsBatch(db, 3);
			expectExactIndex(db);
		}
		finish(3);
		expectExactIndex(db);
		expect(found(db, "otters").length).toBeGreaterThan(0);
	});
});

describe("the backfill of an earlier store", () => {
	beforeEach(openEarlierStore);
	afterEach(removeEarlierStore);

	it("keeps finished batches and goes on after one fails", () => {
		for (let count = 0; count < 4; count++) addMemory(db);
		upgrade();
		expect(indexMissingFactsBatch(db, 2)).toBe(2);
		db.exec(`CREATE TEMP TRIGGER crash BEFORE UPDATE ON main.memory_fact_index_backfill
			BEGIN SELECT RAISE(ABORT, 'crash'); END;
			CREATE TEMP TRIGGER crash_end BEFORE DELETE ON main.memory_fact_index_backfill
			BEGIN SELECT RAISE(ABORT, 'crash'); END;`);
		expect(() => indexMissingFactsBatch(db, 2)).toThrow("crash");
		expect(found(db, "walrus")).toEqual([1, 2]);
		expectExactIndex(db);
		db.exec("DROP TRIGGER crash; DROP TRIGGER crash_end");
		expect(finish(2)).toBe(2);
		expectExactIndex(db);
	});

	it("isn't damaged when somebody runs SQLite's own rebuild", () => {
		for (let count = 0; count < 4; count++) addMemory(db);
		upgrade();
		finish(10);
		db.exec("INSERT INTO memory_fts(memory_fts) VALUES('rebuild')");
		expect(found(db, "walrus")).toEqual([]);

		db.exec(`DELETE FROM memory_items WHERE id = 1;
			UPDATE memory_items SET body_text = 'Redacted.', facts = NULL WHERE id = 2;
			UPDATE memory_items SET title = 'Shipping' WHERE id = 3;`);

		expect(found(db, "walrus")).toEqual([3]);
		expectExactIndex(db);
	});

	it("can be rebuilt by the documented statements", () => {
		for (let count = 0; count < 3; count++) addMemory(db);
		upgrade();
		finish(10);
		const guide = readFileSync(new URL("../../../docs/architecture.md", import.meta.url), "utf8");
		const statements = /```sql\n(BEGIN IMMEDIATE;\nINSERT INTO memory_fts.*?)```/s.exec(guide)?.[1];
		db.exec(statements as string);
		expect(finish(10)).toBe(3);
		expect(found(db, "walrus")).toEqual([1, 2, 3]);
		expectExactIndex(db);
	});

	it("doesn't index old facts when a memory changes just before the batch is saved", () => {
		const [redacted, deleted, kept] = [1, 2, 3].map(() => addMemory(db));
		upgrade();
		const other = new Database(path);
		const { transaction } = db;
		vi.spyOn(db, "transaction").mockImplementationOnce((work) => {
			other
				.prepare("UPDATE memory_items SET facts = '[\"[redacted]\"]' WHERE id = ?")
				.run(redacted);
			other.prepare("DELETE FROM memory_items WHERE id = ?").run(deleted);
			return transaction.call(db, work);
		});

		expect(indexMissingFactsBatch(db)).toBe(1);

		other.close();
		expect(found(db, "walrus")).toEqual([kept]);
		expect(found(db, "redacted")).toEqual([redacted]);
		expectExactIndex(db);
	});

	it("leaves a batch alone that another process saved first", () => {
		for (let count = 0; count < 4; count++) addMemory(db);
		upgrade();
		const other = new Database(path);
		const { transaction } = db;
		vi.spyOn(db, "transaction").mockImplementationOnce((work) => {
			expect(indexMissingFactsBatch(other, 2)).toBe(2);
			return transaction.call(db, work);
		});
		expect(indexMissingFactsBatch(db, 2)).toBe(0);
		other.close();
		expect(finish(2)).toBe(2);
		expectExactIndex(db);
	});

	it("stops at its time limit and reports what is left", async () => {
		for (let count = 0; count < 3; count++) addMemory(db);
		upgrade();
		expect(await runFactIndexBackfillPass(db, { maxRuntimeMs: 0 })).toEqual({
			indexed: 0,
			complete: false,
		});
		expect(await runFactIndexBackfillPass(db)).toEqual({ indexed: 3, complete: true });
	});
});

it("is finished by the worker's runner", async () => {
	const directory = mkdtempSync(join(tmpdir(), "fact-index-"));
	const path = join(directory, "mem.sqlite");
	const store = new MemoryStore(path);
	try {
		addSession(store.db);
		const id = addMemory(store.db);
		// As the step leaves a store with an older memory.
		store.db.exec(`DELETE FROM memory_fact_index;
			INSERT INTO memory_fts(memory_fts) VALUES('rebuild');
			INSERT INTO memory_fact_index_backfill VALUES (1, 0, ${id});`);
		const runner = () =>
			new FactIndexBackfillRunner({ dbPath: path, logger: { step() {}, warn() {} } });
		expect(await Promise.all([runner().runOnce(), runner().runOnce()])).toEqual([false, false]);
		expect(found(store.db, "walrus")).toEqual([id]);
		expectExactIndex(store.db);
	} finally {
		store.close();
		rmSync(directory, { recursive: true, force: true });
	}
});
