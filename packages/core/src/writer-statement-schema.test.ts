import { describe, expect, it, onTestFinished } from "vitest";
import { connect } from "./db.js";
import { SCHEMA_MIGRATIONS } from "./schema-migrations.js";
import { initTestSchema } from "./test-utils.js";
import { removeWriterStatement, storeWriterStatement } from "./writer-statement-schema.js";

function store() {
	const db = connect(":memory:");
	onTestFinished(() => {
		db.close();
	});
	initTestSchema(db);
	db.prepare(
		"INSERT INTO memory_copy_identities(memory_id, copy_id, created_at) VALUES (1, 'copy', 'now')",
	).run();
	return db;
}

const stored = (db: ReturnType<typeof store>) =>
	db
		.prepare("SELECT copy_id, payload, signature, by_statement FROM memory_writer_statements")
		.all();

describe("memory_writer_statements", () => {
	it("keeps one statement per copy, the latest", () => {
		const db = store();

		storeWriterStatement(db, "copy", { payload: "first", signature: "a" });
		storeWriterStatement(db, "copy", { payload: "second", signature: "b" });

		expect(stored(db)).toEqual([
			{ copy_id: "copy", payload: "second", signature: "b", by_statement: 0 },
		]);
	});

	it("drops the statement when it is removed or its copy goes", () => {
		const db = store();
		storeWriterStatement(db, "copy", { payload: "p", signature: "s" });

		removeWriterStatement(db, "copy");
		expect(stored(db)).toEqual([]);

		storeWriterStatement(db, "copy", { payload: "p", signature: "s" });
		db.prepare("DELETE FROM memory_copy_identities WHERE copy_id = 'copy'").run();
		expect(stored(db)).toEqual([]);
	});

	it("doesn't stop an earlier release from opening the store", () => {
		const step = SCHEMA_MIGRATIONS.find((entry) => entry.name === "memory_writer_statements");

		expect(step?.blocksOlderReleases).toBeUndefined();
		expect(step?.needsExclusiveStore).toBeUndefined();
	});
});
