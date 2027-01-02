import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { stepsForOpenStore } from "./exclusive-store-upgrade-test-fixtures.js";
import type { AuthorEvidence } from "./memory-author-decision.js";
import { addMemoryAuthorSchema } from "./memory-author-schema.js";
import {
	type AuthorFixture,
	decide,
	fingerprintOf,
	newId,
	OLD_ID,
	openAuthorStore,
	replaceRow,
	storeCopy,
} from "./memory-author-test-fixtures.js";
import { storedCopyId } from "./memory-copy-provenance.js";
import { storePlacementId } from "./memory-placement.js";
import { receivedEvidence, recordReceivedEvidence } from "./received-memory-evidence.js";
import { applySchemaMigrations } from "./schema-migrations.js";
import type { MemoryStore } from "./store.js";

const TRIGGER_TABLES: Record<string, string> = {
	received_memory_evidence_end_replaced: "memory_items",
	received_memory_evidence_end_new_placement: "memory_copy_placements",
	received_memory_evidence_end_other_placement: "memory_copy_placements",
	received_memory_evidence_end_placement: "memory_copy_placements",
	received_memory_evidence_forget: "memory_copy_identities",
	received_memory_evidence_end: "memory_items",
};

let fixture: AuthorFixture;
let store: MemoryStore;
let memoryId: number;

beforeEach(() => {
	fixture = openAuthorStore();
	store = fixture.store;
	memoryId = storeCopy(store, newId("mia"), "mia");
	record(memoryId);
});

afterEach(() => fixture.close());

function record(id: number, entityId = newId("mia")) {
	const evidence = decide(store, { id: entityId, from: "mia", claimedOrigin: "mia" });
	store.db.transaction(() => recordReceivedEvidence(store.db, id, evidence as AuthorEvidence))();
}

const evidenceRows = () =>
	store.db.prepare("SELECT COUNT(*) FROM received_memory_evidence").pluck().get();

it("counts for the copy it was recorded for, and records the author's key", () => {
	expect(receivedEvidence(store.db, memoryId)).toEqual({
		kind: "creator",
		creatorDeviceId: "mia",
		creatorFingerprint: fingerprintOf("mia"),
		voucherDeviceId: "mia",
		voucherFingerprint: fingerprintOf("mia"),
	});
	expect(store.db.prepare("SELECT device_id FROM memory_author_keys").pluck().all()).toEqual([
		"mia",
	]);
	const sibling = storeCopy(store, newId("mia"), "mia", { scope: "another-space" });
	expect(receivedEvidence(store.db, sibling)).toBeNull();
});

it("names no creator when it is provisional", () => {
	const id = storeCopy(store, OLD_ID, "mia");
	record(id, OLD_ID);
	expect(receivedEvidence(store.db, id)).toEqual({
		kind: "provisional",
		creatorDeviceId: null,
		creatorFingerprint: null,
		voucherDeviceId: "mia",
		voucherFingerprint: fingerprintOf("mia"),
	});
});

it.each([
	"title = 'Other'",
	"body_text = 'Other'",
	"tags_text = 'other'",
	"actor_display_name = 'Someone'",
	"origin_device_id = 'laptop'",
	"visibility = 'private'",
	"scope_id = 'another-space'",
	`metadata_json = '{"actor_display_name":"Someone"}'`,
	`metadata_json = '{"summary":{"request":"Other"}}'`,
	`metadata_json = '{"request_original":"Other"}'`,
	`metadata_json = '{"import_metadata":{"request":"Other"}}'`,
	`metadata_json = '{"origin_source":"other"}'`,
	`metadata_json = '{"concepts":["other"]}'`,
])("ends for good with a write that sets %s, also when that is undone", (assignment) => {
	const column = assignment.split(" ")[0];
	const read = store.db.prepare(`SELECT ${column} FROM memory_items WHERE id = ?`).pluck();
	const before = read.get(memoryId);
	store.db.prepare(`UPDATE memory_items SET ${assignment} WHERE id = ?`).run(memoryId);
	expect(receivedEvidence(store.db, memoryId)).toBeNull();
	store.db.prepare(`UPDATE memory_items SET ${column} = ? WHERE id = ?`).run(before, memoryId);
	expect(receivedEvidence(store.db, memoryId)).toBeNull();
});

it.each([
	['{"actor_id":"a"}', '{"actor_id":"a","actor_id":"b"}'],
	['{"summary":{"request":"a"}}', '{"summary":{"request":"a","request":"b"}}'],
	['{"actor_id":"a"}', '{"actor_id":"a","actor\\u005fid":"b"}'],
	['{"facts":1}', '{"facts":true}'],
])("ends when metadata %s becomes %s", (before, after) => {
	const write = store.db.prepare("UPDATE memory_items SET metadata_json = ? WHERE id = ?");
	write.run(before, memoryId);
	record(memoryId);
	write.run(after, memoryId);
	expect(receivedEvidence(store.db, memoryId)).toBeNull();
});

it("ends when the copy gets another placement, or its first or none, for good", () => {
	const place = (id: string | null) =>
		store.db.transaction(() => storePlacementId(store.db, memoryId, id))();
	place("a");
	expect(evidenceRows()).toBe(0);
	record(memoryId);
	place("a");
	expect(receivedEvidence(store.db, memoryId)).not.toBeNull();
	place("b");
	place("a");
	expect(receivedEvidence(store.db, memoryId)).toBeNull();
	record(memoryId);
	place(null);
	place("a");
	expect(receivedEvidence(store.db, memoryId)).toBeNull();
});

/** Leaves the trigger in place and stops it from doing anything, so the read's own checks show. */
function disarm(name: string): void {
	store.db.exec(`DROP TRIGGER ${name};
		CREATE TRIGGER ${name} AFTER DELETE ON ${TRIGGER_TABLES[name]} WHEN 0 BEGIN SELECT 1; END`);
}

it.each(Object.keys(TRIGGER_TABLES))("doesn't count while %s is missing", (name) => {
	expect(receivedEvidence(store.db, memoryId)).not.toBeNull();
	store.db.exec(`DROP TRIGGER ${name}`);
	expect(receivedEvidence(store.db, memoryId)).toBeNull();
});

it("doesn't count for another placement, even if no trigger ran", () => {
	disarm("received_memory_evidence_end_new_placement");
	storePlacementId(store.db, memoryId, "a");
	expect(evidenceRows()).toBe(1);
	expect(receivedEvidence(store.db, memoryId)).toBeNull();
});

it("ends when an equal row replaces its copy", () => {
	replaceRow(store, "memory_items", `id = ${memoryId}`);
	expect(storedCopyId(store.db, memoryId)).not.toBeNull();
	expect(evidenceRows()).toBe(0);
});

it("is read with the text it covers in one statement", () => {
	const prepare = vi.spyOn(store.db, "prepare");
	expect(receivedEvidence(store.db, memoryId)).not.toBeNull();
	expect(prepare).toHaveBeenCalledTimes(1);
	prepare.mockRestore();
});

it("stays with a write that changes none of what it covers", () => {
	store.db
		.prepare(`UPDATE memory_items SET active = 0, title = title, confidence = 0.9, dedup_key = 'x',
			metadata_json = '{"clock_device_id":"mia"}' WHERE id = ?`)
		.run(memoryId);
	expect(receivedEvidence(store.db, memoryId)).not.toBeNull();
});

it("doesn't count when the stored text differs, even if no trigger ran", () => {
	disarm("received_memory_evidence_end");
	store.db.prepare("UPDATE memory_items SET body_text = 'Other' WHERE id = ?").run(memoryId);
	expect(receivedEvidence(store.db, memoryId)).toBeNull();
	expect(evidenceRows()).toBe(1);
});

it("goes with its copy, so an equal row under the same number has none", () => {
	const row = store.db.prepare("SELECT * FROM memory_items WHERE id = ?").get(memoryId) as object;
	const copy = storedCopyId(store.db, memoryId);
	store.db.prepare("DELETE FROM memory_items WHERE id = ?").run(memoryId);
	expect(evidenceRows()).toBe(0);
	const columns = Object.keys(row);
	store.db
		.prepare(`INSERT INTO memory_items(${columns}) VALUES (${columns.map((name) => `@${name}`)})`)
		.run(row);
	expect(copy).not.toBeNull();
	expect(receivedEvidence(store.db, memoryId)).toBeNull();
});

it("is recorded only inside a transaction and for a stored copy", () => {
	const evidence = decide(store, { id: newId("mia"), from: "mia" }) as AuthorEvidence;
	for (const kind of ["creator", "own_device"] as const)
		expect(() => recordReceivedEvidence(store.db, memoryId, { ...evidence, kind })).toThrow(
			"memory_author_transaction_required",
		);
	expect(() =>
		store.db.transaction(() => recordReceivedEvidence(store.db, 9999, evidence))(),
	).toThrow("memory_author_copy_missing");
});

it("has tables that can be added again without losing what they hold", () => {
	addMemoryAuthorSchema(store.db);
	expect(receivedEvidence(store.db, memoryId)).not.toBeNull();
	expect(
		store.db
			.prepare(`SELECT (SELECT COUNT(*) FROM own_device_grants)
				+ (SELECT COUNT(*) FROM refused_memory_text) + (SELECT COUNT(*) FROM authorship_recovery)`)
			.pluck()
			.get(),
	).toBe(0);
});

/** The trigger as step 44 made it, before `request_original` was listed. */
function asStepFortyFourLeftIt(): string {
	const current = contentTrigger();
	store.db.exec("DROP TRIGGER received_memory_evidence_end");
	store.db.exec(current.replaceAll("'request_original', ", ""));
	store.db.exec("DELETE FROM schema_migrations WHERE id >= 45");
	return current;
}

const contentTrigger = () =>
	store.db
		.prepare("SELECT sql FROM sqlite_schema WHERE name = 'received_memory_evidence_end'")
		.pluck()
		.get() as string;

it("gives a store that ran step 44 the trigger of a new one", () => {
	const current = asStepFortyFourLeftIt();
	expect(contentTrigger()).not.toBe(current);
	expect(applySchemaMigrations(store.db, stepsForOpenStore)).toEqual([
		45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62,
	]);
	expect(contentTrigger()).toBe(current);
	store.db
		.prepare(`UPDATE memory_items SET metadata_json = '{"request_original":"Other"}' WHERE id = ?`)
		.run(memoryId);
	expect(evidenceRows()).toBe(0);
});

it("doesn't put a lost trigger back with that step", () => {
	store.db.exec("DROP TRIGGER received_memory_evidence_end");
	store.db.exec("DELETE FROM schema_migrations WHERE id >= 45");
	expect(() => applySchemaMigrations(store.db, stepsForOpenStore)).toThrow(
		"received_memory_evidence_end",
	);
	expect(contentTrigger()).toBeUndefined();
});

it("replaces its own trigger beside a temporary one of the same name", () => {
	const current = asStepFortyFourLeftIt();
	store.db.exec(`CREATE TEMP TRIGGER received_memory_evidence_end
		AFTER DELETE ON main.memory_items BEGIN SELECT 1; END`);
	expect(applySchemaMigrations(store.db, stepsForOpenStore)).toEqual([
		45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62,
	]);
	expect(contentTrigger()).toBe(current);
});

it("doesn't replace a trigger of that name on another table", () => {
	store.db.exec("DROP TRIGGER received_memory_evidence_end");
	store.db.exec(`CREATE TRIGGER received_memory_evidence_end
		AFTER DELETE ON sync_peers BEGIN SELECT 1; END`);
	store.db.exec("DELETE FROM schema_migrations WHERE id >= 45");
	expect(() => applySchemaMigrations(store.db, stepsForOpenStore)).toThrow(
		"received_memory_evidence_end",
	);
	expect(store.db.prepare("SELECT 1 FROM schema_migrations WHERE id = 45").get()).toBeUndefined();
});

it("leaves step 44 with the trigger it had", () => {
	const current = contentTrigger();
	store.db.exec("DROP TRIGGER received_memory_evidence_end");
	addMemoryAuthorSchema(store.db);
	expect(contentTrigger()).not.toContain("request_original");
	store.db.exec("DELETE FROM schema_migrations WHERE id >= 45");
	applySchemaMigrations(store.db, stepsForOpenStore);
	expect(contentTrigger()).toBe(current);
});

it("replaces its trigger beside a temporary table named like the watched one", () => {
	const current = asStepFortyFourLeftIt();
	store.db.exec("CREATE TEMP TABLE memory_items AS SELECT * FROM main.memory_items WHERE 0");
	expect(applySchemaMigrations(store.db, stepsForOpenStore)).toEqual([
		45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62,
	]);
	expect(contentTrigger()).toBe(current);
});

it.each(Object.keys(TRIGGER_TABLES))("is not written while %s is missing", (name) => {
	store.db.exec("DELETE FROM received_memory_evidence");
	store.db.exec(`DROP TRIGGER ${name}`);

	expect(() => record(memoryId)).not.toThrow();

	expect(evidenceRows()).toBe(0);
});
