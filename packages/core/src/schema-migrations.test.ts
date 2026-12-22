import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bootstrapSchema } from "./schema-bootstrap.js";
import {
	applySchemaMigrations,
	assertSchemaMigrationsOrdered,
	assertStoreUsableByThisCodemem,
	SCHEMA_MIGRATIONS,
	type SchemaMigration,
	StoreNeedsNewerCodememError,
} from "./schema-migrations.js";
import { TEST_SCHEMA_BASE_DDL } from "./test-schema.generated.js";

let db: InstanceType<typeof Database>;
beforeEach(() => {
	db = new Database(":memory:");
});
afterEach(() => db.close());

const tables = () =>
	db
		.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
		.pluck()
		.all() as string[];
const ledger = () => db.prepare("SELECT id, name FROM schema_migrations ORDER BY id").all();
const createTable = (id: number, table: string): SchemaMigration => ({
	id,
	name: `create_${table}`,
	up: (store) => store.exec(`CREATE TABLE ${table} (id INTEGER PRIMARY KEY)`),
});
const first = createTable(1, "first");
const second = createTable(2, "second");
const third = createTable(3, "third");

it("adds local judgments once to a step 13 store without enabling learning", () => {
	db.exec(TEST_SCHEMA_BASE_DDL);
	const through14 = SCHEMA_MIGRATIONS.slice(0, 14);
	applySchemaMigrations(db, through14.slice(0, 13));
	db.exec("INSERT INTO local_adaptive_learning VALUES (1,0,4)");
	expect(applySchemaMigrations(db, through14)).toEqual([14]);
	expect(applySchemaMigrations(db, through14)).toEqual([]);
	expect(ledger().at(-1)).toEqual({ id: 14, name: "local_learning_judgments" });
	expect(db.prepare("SELECT enabled,version FROM local_adaptive_learning").get()).toEqual({
		enabled: 0,
		version: 4,
	});
});

it("installs comparison reservations once without queuing history", () => {
	db.exec(TEST_SCHEMA_BASE_DDL);
	const through15 = SCHEMA_MIGRATIONS.slice(0, 15);
	applySchemaMigrations(db, through15.slice(0, 14));
	expect(applySchemaMigrations(db, through15)).toEqual([15]);
	expect(applySchemaMigrations(db, through15)).toEqual([]);
	expect(db.prepare("SELECT * FROM project_learning_comparisons").all()).toEqual([]);
});

it("adds discovery without scheduling existing observations or changing the preference", () => {
	db.exec(TEST_SCHEMA_BASE_DDL);
	const through16 = SCHEMA_MIGRATIONS.slice(0, 16);
	applySchemaMigrations(db, through16.slice(0, 15));
	db.exec("INSERT INTO local_adaptive_learning VALUES (1,0,4)");
	expect(applySchemaMigrations(db, through16)).toEqual([16]);
	expect(applySchemaMigrations(db, through16)).toEqual([]);
	expect(db.prepare("SELECT * FROM local_learning_discovery").all()).toEqual([]);
	expect(db.prepare("SELECT * FROM local_learning_pending").all()).toEqual([]);
	expect(db.prepare("SELECT enabled,version FROM local_adaptive_learning").get()).toEqual({
		enabled: 0,
		version: 4,
	});
});

function discoveryFixture() {
	db.exec(`INSERT INTO sessions(id,started_at) VALUES (1,'2026-01-01');
		INSERT INTO memory_items(id,session_id,kind,title,body_text,created_at,updated_at,rev)
		VALUES (1,1,'decision','Original','Local observation','2026-01-01','2026-01-01',1);
		INSERT INTO local_learning_pending(memory_id,revision,owner_stamp) VALUES (1,1,'fixture')`);
}

function discoveryBeforeRechecks() {
	db.exec(TEST_SCHEMA_BASE_DDL);
	db.exec(`CREATE VIRTUAL TABLE memory_fts USING fts5(
		title, body_text, tags_text, content='memory_items', content_rowid='id')`);
	const through17 = SCHEMA_MIGRATIONS.slice(0, 17);
	applySchemaMigrations(db, through17.slice(0, 16));
	discoveryFixture();
	return through17;
}

it("adds local rechecks once without scheduling old edits", () => {
	const through17 = discoveryBeforeRechecks();
	db.exec("UPDATE memory_items SET rev=2");
	expect(applySchemaMigrations(db, through17)).toEqual([17]);
	expect(applySchemaMigrations(db, through17)).toEqual([]);
	expect(db.prepare("SELECT * FROM local_learning_rechecks").all()).toEqual([]);
});

it("removes overlapping rechecks from skipped edits when upgrading step 17", () => {
	const through17 = discoveryBeforeRechecks();
	applySchemaMigrations(db, through17);
	db.exec("UPDATE OR IGNORE memory_items SET title=NULL, rev=2");
	expect(db.prepare("SELECT memory_id FROM local_learning_rechecks").pluck().all()).toEqual([1]);
	const through18 = SCHEMA_MIGRATIONS.slice(0, 18);
	expect(applySchemaMigrations(db, through18)).toEqual([18]);
	expect(applySchemaMigrations(db, through18)).toEqual([]);
	expect(db.prepare("SELECT * FROM local_learning_rechecks").all()).toEqual([]);
	expect(db.prepare("SELECT revision FROM local_learning_pending").pluck().get()).toBe(1);
});

it.each(["upgrade", "insert"])(
	"keeps only the newest 1024 waiting IDs without evicting ready edits on %s",
	(phase) => {
		const through17 = discoveryBeforeRechecks();
		applySchemaMigrations(db, through17);
		const through18 = SCHEMA_MIGRATIONS.slice(0, 18);
		if (phase === "insert") applySchemaMigrations(db, through18);
		db.exec(`UPDATE memory_items SET rev=2;
			WITH RECURSIVE ids(id) AS (VALUES(2) UNION ALL SELECT id+1 FROM ids WHERE id<1026)
			INSERT INTO local_learning_rechecks SELECT id,1 FROM ids`);
		const waiting = db.prepare(`SELECT COUNT(*) AS n, MIN(memory_id) AS oldest
			FROM local_learning_rechecks WHERE waiting=1`);
		if (phase === "upgrade") {
			expect(waiting.get()).toEqual({ n: 1025, oldest: 2 });
			expect(applySchemaMigrations(db, through18)).toEqual([18]);
		}
		expect(waiting.get()).toEqual({ n: 1024, oldest: 3 });
		expect(
			db.prepare("SELECT memory_id FROM local_learning_rechecks WHERE waiting=0").pluck().all(),
		).toEqual([1]);
	},
);

describe("local discovery queue lifetime", () => {
	beforeEach(() => {
		bootstrapSchema(db);
		applySchemaMigrations(db, SCHEMA_MIGRATIONS);
		discoveryFixture();
	});

	it("leaves the original pointer alone when SQLite skips a conflicting edit", () => {
		db.exec("UPDATE OR IGNORE memory_items SET title=NULL, rev=2 WHERE id=1");
		expect(db.prepare("SELECT title,rev FROM memory_items").get()).toEqual({
			title: "Original",
			rev: 1,
		});
		expect(db.prepare("SELECT revision FROM local_learning_pending").pluck().get()).toBe(1);
		expect(db.prepare("SELECT * FROM local_learning_rechecks").all()).toEqual([]);
		db.exec("UPDATE memory_items SET title='Committed', rev=2 WHERE id=1");
		expect(db.prepare("SELECT * FROM local_learning_pending").all()).toEqual([]);
		expect(db.prepare("SELECT * FROM local_learning_rechecks").all()).toEqual([
			{ memory_id: 1, waiting: 0 },
		]);
	});

	it("keeps edits waiting for a repository but drops them on reassignment before processing", () => {
		db.exec(`DELETE FROM local_learning_pending;
			INSERT INTO local_learning_rechecks VALUES (1,1);
			UPDATE memory_items SET rev=2`);
		const waiting = () => db.prepare("SELECT waiting FROM local_learning_rechecks").pluck().get();
		expect(waiting()).toBe(1);
		const assign = db.prepare("UPDATE sessions SET metadata_json=? WHERE id=1");
		assign.run(JSON.stringify({ codemem_repository_identity: "fixture/first" }));
		expect(waiting()).toBe(0);
		assign.run(JSON.stringify({ codemem_repository_identity: "fixture/second" }));
		expect(waiting()).toBeUndefined();
	});
});

it("schedules only already queued pointers when adding local candidate selection", () => {
	const through17 = discoveryBeforeRechecks();
	applySchemaMigrations(db, through17);
	applySchemaMigrations(db, SCHEMA_MIGRATIONS.slice(0, 18));
	const through19 = SCHEMA_MIGRATIONS.slice(0, 19);
	expect(applySchemaMigrations(db, through19)).toEqual([19]);
	expect(applySchemaMigrations(db, through19)).toEqual([]);
	expect(
		db.prepare("SELECT memory_id,ranked,earlier_id FROM local_learning_pending").all(),
	).toEqual([{ memory_id: 1, ranked: 0, earlier_id: null }]);
});

it("orders existing rankings before new searches without reusing a deleted position", () => {
	discoveryBeforeRechecks();
	applySchemaMigrations(db, SCHEMA_MIGRATIONS.slice(0, 19));
	db.exec(`INSERT INTO local_learning_discovery(id,preference,owner,started_at,after_id)
		VALUES(1,1,'fixture','2026-01-01',1);
		UPDATE local_learning_pending SET ranked=1`);
	const through20 = SCHEMA_MIGRATIONS.slice(0, 20);
	expect(applySchemaMigrations(db, through20)).toEqual([20]);
	expect(applySchemaMigrations(db, through20)).toEqual([]);
	const order = db.prepare("SELECT rank_order FROM local_learning_pending").pluck();
	expect(order.get()).toBe(1);
	db.exec(`DELETE FROM local_learning_pending;
		INSERT INTO local_learning_pending(memory_id,revision,owner_stamp) VALUES (1,2,'fixture');
		UPDATE local_learning_pending SET ranked=1`);
	expect(order.get()).toBe(2);
});

it("does not grant provider access to existing discovery positions", () => {
	discoveryBeforeRechecks();
	applySchemaMigrations(db, SCHEMA_MIGRATIONS.slice(0, 20));
	db.exec(`INSERT INTO local_learning_discovery(id,preference,owner,started_at,after_id)
		VALUES(1,1,'fixture','2026-01-01',42)`);
	const through21 = SCHEMA_MIGRATIONS.slice(0, 21);
	expect(applySchemaMigrations(db, through21)).toEqual([21]);
	expect(applySchemaMigrations(db, through21)).toEqual([]);
	expect(
		db.prepare("SELECT comparison_grant,after_id FROM local_learning_discovery").get(),
	).toEqual({ comparison_grant: null, after_id: 42 });
});

it("leaves existing comparison opt-ins without automatic correction permission", () => {
	discoveryBeforeRechecks();
	applySchemaMigrations(db, SCHEMA_MIGRATIONS.slice(0, 24));
	db.exec(`INSERT INTO local_learning_discovery(id,preference,owner,started_at,after_id,comparison_grant)
		VALUES(1,1,'fixture','2026-01-01',42,'existing')`);
	const through25 = SCHEMA_MIGRATIONS.slice(0, 25);
	expect(applySchemaMigrations(db, through25)).toEqual([25]);
	expect(applySchemaMigrations(db, through25)).toEqual([]);
	expect(
		db
			.prepare(
				"SELECT comparison_grant,correction_grant,correction_version,after_id FROM local_learning_discovery",
			)
			.get(),
	).toEqual({
		comparison_grant: "existing",
		correction_grant: null,
		correction_version: 0,
		after_id: 42,
	});
});

it("starts training disabled without importing earlier retrievals or adaptive preferences", () => {
	db.exec(TEST_SCHEMA_BASE_DDL);
	applySchemaMigrations(db, SCHEMA_MIGRATIONS.slice(0, 25));
	db.exec("INSERT INTO local_adaptive_learning VALUES(1,1,3)");
	const through26 = SCHEMA_MIGRATIONS.slice(0, 26);
	expect(applySchemaMigrations(db, through26)).toEqual([26]);
	expect(applySchemaMigrations(db, through26)).toEqual([]);
	expect(db.prepare("SELECT * FROM local_training_preference").get()).toEqual({
		id: 1,
		enabled: 0,
		version: 0,
	});
	expect(db.prepare("SELECT * FROM local_training_attempts").all()).toEqual([]);
	expect(db.prepare("SELECT * FROM local_adaptive_learning").get()).toMatchObject({
		enabled: 1,
		version: 3,
	});
});

it("does not assign pre-history attempts to the owner running the upgrade", () => {
	db.exec(TEST_SCHEMA_BASE_DDL);
	applySchemaMigrations(db, SCHEMA_MIGRATIONS.slice(0, 26));
	db.exec("INSERT INTO local_training_attempts VALUES('old','opaque','request',1)");
	const steps = SCHEMA_MIGRATIONS.slice(0, 27);
	expect(applySchemaMigrations(db, steps)).toEqual([27]);
	expect(applySchemaMigrations(db, steps)).toEqual([]);
	expect(db.prepare("SELECT history_owner FROM local_training_attempts").get()).toEqual({
		history_owner: null,
	});
});

it("keeps existing training on demand until a mode is explicitly selected", () => {
	db.exec(TEST_SCHEMA_BASE_DDL);
	applySchemaMigrations(db, SCHEMA_MIGRATIONS.slice(0, 27));
	db.exec("UPDATE local_training_preference SET enabled=1,version=3");
	const through28 = SCHEMA_MIGRATIONS.slice(0, 28);
	expect(applySchemaMigrations(db, through28)).toEqual([28]);
	expect(applySchemaMigrations(db, through28)).toEqual([]);
	expect(db.prepare("SELECT * FROM local_training_preference").get()).toEqual({
		id: 1,
		enabled: 1,
		version: 3,
		mode: "on_demand",
		mode_version: 0,
	});
});

it("upgrades training erasure once without changing existing ratings or consent", () => {
	db.exec(TEST_SCHEMA_BASE_DDL);
	const previous = SCHEMA_MIGRATIONS.slice(0, 32);
	const current = SCHEMA_MIGRATIONS.slice(0, 33);
	applySchemaMigrations(db, previous);
	// Review, retry and confirmation migrations allowed older clients through step 32.
	for (const step of [2, 3, 4]) {
		const older = SCHEMA_MIGRATIONS.slice(0, step);
		assertStoreUsableByThisCodemem(db, older);
		expect(applySchemaMigrations(db, older)).toEqual([]);
	}
	db.exec(`UPDATE local_training_preference SET enabled=1,mode='intensive',version=3;
		INSERT INTO local_training_attempts(attempt_id,turn_key,request_id,generation) VALUES('a','turn','request',3);
		INSERT INTO local_training_feedback(target,attempt_id,rating) VALUES('t','a','missing')`);
	expect(applySchemaMigrations(db, current)).toEqual([33]);
	expect(applySchemaMigrations(db, current)).toEqual([]);
	expect(() => assertStoreUsableByThisCodemem(db, previous)).toThrow(StoreNeedsNewerCodememError);
	expect(db.prepare("SELECT * FROM local_training_preference").get()).toMatchObject({
		enabled: 1,
		mode: "intensive",
		version: 3,
	});
	expect(db.prepare("SELECT rating FROM local_training_feedback").get()).toEqual({
		rating: "missing",
	});
});

describe("local learning standing intent", () => {
	it.each([0, 1])(
		"upgrades step 12 once and purges only the deleted confirmation with foreign_keys=%i",
		(foreignKeys) => {
			const directory = mkdtempSync(join(tmpdir(), "standing-intent-"));
			const path = join(directory, "store.sqlite");
			db.close();
			db = new Database(path);
			try {
				db.exec(TEST_SCHEMA_BASE_DDL);
				applySchemaMigrations(db, SCHEMA_MIGRATIONS.slice(0, 12));
				db.exec("INSERT INTO local_adaptive_learning VALUES (1, 0, 4)");
				const confirm = db.prepare(`INSERT INTO project_learning_confirmations
				(event_id, root_id, memory_id, memory_rev, field, span_start, span_end, kind,
				owner_stamp, request_digest, binding_digest, revision_token, event_token, root_token, scope_json)
				VALUES ('confirmation:' || @key, @key, @id, 1, 'title', 0, 1, 'correction',
				@key, @key, @key, @key, @key, @key, '{}')`);
				confirm.run({ key: "a".repeat(64), id: 1 });
				confirm.run({ key: "b".repeat(64), id: 2 });
				expect(tables()).not.toContain("project_learning_standing_intent");

				const through13 = SCHEMA_MIGRATIONS.slice(0, 13);
				expect(applySchemaMigrations(db, through13)).toEqual([13]);
				expect(db.prepare("SELECT enabled, version FROM local_adaptive_learning").get()).toEqual({
					enabled: 0,
					version: 4,
				});
				expect(db.prepare("SELECT * FROM project_learning_standing_intent").all()).toEqual([]);
				db.exec(`INSERT INTO project_learning_standing_intent (event_id, owner_stamp, generation, preference, binding)
				SELECT event_id, owner_stamp, 1, 4, binding_digest FROM project_learning_confirmations`);
				db.close();
				db = new Database(path);
				expect(applySchemaMigrations(db, through13)).toEqual([]);
				expect(ledger().at(-1)).toEqual({ id: 13, name: "local_learning_standing_intent" });
				const decisions = db
					.prepare("SELECT event_id FROM project_learning_standing_intent ORDER BY event_id")
					.pluck();
				const keep = `confirmation:${"b".repeat(64)}`;
				expect(decisions.all()).toEqual([`confirmation:${"a".repeat(64)}`, keep]);
				db.pragma(`foreign_keys = ${foreignKeys}`);
				expect(db.pragma("foreign_keys", { simple: true })).toBe(foreignKeys);
				db.exec("DELETE FROM project_learning_confirmations WHERE memory_id = 1");
				expect(decisions.all()).toEqual([keep]);
				db.exec(`INSERT INTO learning_source_refs
					(memory_id, revision_id, owner_stamp, source_stamp, source_token, event_token)
					SELECT memory_id, '', owner_stamp, binding_digest, revision_token, event_token
					FROM project_learning_confirmations WHERE memory_id = 2`);
				expect(decisions.all()).toEqual([keep]);
				db.exec("DELETE FROM learning_source_refs WHERE memory_id = 2");
				expect(db.prepare("SELECT event_id FROM project_learning_confirmations").all()).toEqual([]);
				expect(decisions.all()).toEqual([]);
			} finally {
				db.close();
				rmSync(directory, { recursive: true });
			}
		},
	);
});

describe("applySchemaMigrations", () => {
	it("writes nothing to a store when the list is empty", () => {
		expect(applySchemaMigrations(db, [])).toEqual([]);
		expect(tables()).toEqual([]);
	});

	it("records when each step ran and whether it blocks earlier releases", () => {
		const before = new Date().toISOString();

		applySchemaMigrations(db, [first, { ...second, blocksOlderReleases: true }]);

		const rows = db
			.prepare("SELECT applied_at, blocks_older_releases FROM schema_migrations ORDER BY id")
			.all() as { applied_at: string; blocks_older_releases: number }[];
		expect(rows.map((row) => row.blocks_older_releases)).toEqual([0, 1]);
		for (const row of rows) {
			expect(new Date(row.applied_at).toISOString()).toBe(row.applied_at);
			expect(row.applied_at >= before).toBe(true);
		}
	});

	it("runs every step on a store whose ledger exists and is empty", () => {
		applySchemaMigrations(db, [first]);
		db.exec("DELETE FROM schema_migrations; DROP TABLE first");

		expect(applySchemaMigrations(db, [first, second])).toEqual([1, 2]);
	});

	it("runs every step in order on a store with no ledger and records each", () => {
		const order: number[] = [];
		const tracked = [first, second].map((step) => ({
			...step,
			up: (store: InstanceType<typeof Database>) => {
				order.push(step.id);
				step.up(store);
			},
		}));

		expect(applySchemaMigrations(db, tracked)).toEqual([1, 2]);

		expect(order).toEqual([1, 2]);
		expect(tables()).toEqual(["first", "schema_migrations", "second"]);
		expect(ledger()).toEqual([
			{ id: 1, name: "create_first" },
			{ id: 2, name: "create_second" },
		]);
	});

	it("runs a step once, however often the store is opened", () => {
		applySchemaMigrations(db, [first]);
		const changes = db.prepare("SELECT total_changes()").pluck().get();

		expect(applySchemaMigrations(db, [first])).toEqual([]);
		expect(db.prepare("SELECT total_changes()").pluck().get()).toBe(changes);
	});

	it("runs only the steps a store lacks when a later release adds some", () => {
		applySchemaMigrations(db, [first]);

		expect(applySchemaMigrations(db, [first, second, third])).toEqual([2, 3]);
		expect(tables()).toEqual(["first", "schema_migrations", "second", "third"]);
	});

	it("keeps none of the pending steps when one of them fails", () => {
		applySchemaMigrations(db, [first]);
		const failing: SchemaMigration = {
			id: 3,
			name: "fails",
			up: () => {
				throw new Error("step failed");
			},
		};

		expect(() => applySchemaMigrations(db, [first, second, failing])).toThrow(
			'schema_migration_failed: step 3 "fails": step failed',
		);

		expect(tables()).toEqual(["first", "schema_migrations"]);
		expect(ledger()).toEqual([{ id: 1, name: "create_first" }]);
		expect(applySchemaMigrations(db, [first, second, third])).toEqual([2, 3]);
	});

	it("refuses a store whose record names another change for a number", () => {
		applySchemaMigrations(db, [first]);
		const renamed = { ...first, name: "create_something_else" };

		expect(() => applySchemaMigrations(db, [renamed, second])).toThrow(
			'schema_migrations_ledger_mismatch: step 1 is recorded as "create_first" and this codemem calls it "create_something_else"',
		);
		expect(tables()).toEqual(["first", "schema_migrations"]);
	});

	it("refuses a store whose record skips a number", () => {
		applySchemaMigrations(db, [first, second]);
		db.prepare("DELETE FROM schema_migrations WHERE id = 1").run();

		expect(() => applySchemaMigrations(db, [first, second, third])).toThrow(
			"schema_migrations_ledger_gap: step 1",
		);
		expect(tables()).not.toContain("third");
	});

	it("runs nothing on a store that a later release has taken further", () => {
		applySchemaMigrations(db, [first, second, third]);
		const changes = db.prepare("SELECT total_changes()").pluck().get();

		expect(applySchemaMigrations(db, [first, second])).toEqual([]);
		expect(db.prepare("SELECT total_changes()").pluck().get()).toBe(changes);
	});

	it("keeps the step's own error as the cause of the failure it reports", () => {
		const cause = new Error("no such column: x");
		const failing: SchemaMigration = {
			id: 1,
			name: "fails",
			up: () => {
				throw cause;
			},
		};

		expect(() => applySchemaMigrations(db, [failing])).toThrow(expect.objectContaining({ cause }));
	});

	it("finds nothing to run after another connection ran the steps", () => {
		const directory = mkdtempSync(join(tmpdir(), "schema-migrations-"));
		const one = new Database(join(directory, "store.sqlite"));
		const two = new Database(join(directory, "store.sqlite"));
		try {
			expect(applySchemaMigrations(one, [first, second])).toEqual([1, 2]);
			expect(applySchemaMigrations(two, [first, second])).toEqual([]);
			expect(two.prepare("SELECT COUNT(*) FROM schema_migrations").pluck().get()).toBe(2);
		} finally {
			one.close();
			two.close();
			rmSync(directory, { recursive: true });
		}
	});
});

describe("a store that a newer codemem changed", () => {
	const blocking = { ...third, blocksOlderReleases: true };

	it("refuses to run when a step this list lacks blocks earlier releases", () => {
		applySchemaMigrations(db, [first, second, blocking]);

		expect(() => applySchemaMigrations(db, [first, second])).toThrow(StoreNeedsNewerCodememError);
		expect(() => applySchemaMigrations(db, [first, second])).toThrow(
			"A newer codemem changed this store (schema step 3, create_third) and this version cannot use it. Upgrade this codemem to the newest release.",
		);
	});

	it("refuses even when this list is empty", () => {
		applySchemaMigrations(db, [{ ...first, blocksOlderReleases: true }]);

		expect(() => applySchemaMigrations(db, [])).toThrow(StoreNeedsNewerCodememError);
		expect(() => assertStoreUsableByThisCodemem(db, [])).toThrow(StoreNeedsNewerCodememError);
	});

	it("refuses when the blocking step arrived while this codemem waited to run its own", () => {
		// `every` is the runner's last look at the store before it takes the write lock.
		// The newer codemem runs its steps at that moment.
		const steps = Object.assign([first, second], {
			every(this: SchemaMigration[], test: (step: SchemaMigration) => boolean) {
				applySchemaMigrations(db, [first, second, blocking]);
				return Array.prototype.every.call(this, test);
			},
		});

		expect(() => applySchemaMigrations(db, steps)).toThrow(StoreNeedsNewerCodememError);
	});

	it("accepts the store once this list knows the blocking step", () => {
		applySchemaMigrations(db, [first, second, blocking]);

		expect(() => assertStoreUsableByThisCodemem(db, [first, second, blocking])).not.toThrow();
		expect(applySchemaMigrations(db, [first, second, blocking])).toEqual([]);
	});

	it("accepts a store with newer steps that block nothing, and one with no ledger", () => {
		expect(() => assertStoreUsableByThisCodemem(db, [])).not.toThrow();
		applySchemaMigrations(db, [first, second]);

		expect(() => assertStoreUsableByThisCodemem(db, [first])).not.toThrow();
	});
});

describe("assertSchemaMigrationsOrdered", () => {
	it.each([
		["a list that starts above 1", [second]],
		["a list that skips a number", [first, third]],
		["a list that repeats a number", [first, { ...second, id: 1 }]],
		["a list out of order", [second, first]],
	])("refuses %s before it touches the store", (_name, steps) => {
		expect(() => applySchemaMigrations(db, steps)).toThrow(/^schema_migrations_out_of_order/);
		expect(tables()).toEqual([]);
	});

	it.each([
		["two steps with one name", [first, { ...second, name: first.name }]],
		["a step with no name", [{ ...first, name: "" }]],
	])("refuses %s", (_name, steps) => {
		expect(() => assertSchemaMigrationsOrdered(steps)).toThrow(/^schema_migrations_name_invalid/);
	});

	it("accepts the released list", () => {
		expect(() => assertSchemaMigrationsOrdered(SCHEMA_MIGRATIONS)).not.toThrow();
	});
});
