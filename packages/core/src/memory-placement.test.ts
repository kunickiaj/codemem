/* Where placement IDs are stored (schema step 37), and what a stored one is tied to. */
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stepsForOpenStore } from "./exclusive-store-upgrade-test-fixtures.js";
import { rewindMemoryAuthor } from "./learning-capture-fixtures.js";
import { memoryCopyId } from "./memory-copy-provenance.js";
import {
	allAreCreator,
	copyWithPlacementId,
	namedPlacementId,
	placementField,
	storedPlacementId,
	storedPlacements,
	storePlacementId,
} from "./memory-placement.js";
import { applySchemaMigrations } from "./schema-migrations.js";
import { initTestSchema, insertTestMemoryForOp } from "./test-utils.js";

const ID = "00000000-0000-4000-8000-000000000001";
const OTHER_ID = "00000000-0000-4000-8000-000000000002";
const SPACE = "space-1";

let db: InstanceType<typeof Database>;
let memoryId: number;

const store = (importKey: string, scopeId = SPACE) =>
	insertTestMemoryForOp(db, { entity_id: importKey, scope_id: scopeId });
const stored = () => db.prepare("SELECT * FROM memory_copy_placements").all();

const beforeStep37 = `${rewindMemoryAuthor}
	DROP TRIGGER memory_copy_placements_end;
	DROP TRIGGER memory_copy_placements_forget; DROP TABLE memory_copy_placements;
	DROP TABLE space_read_denials; DELETE FROM schema_migrations WHERE id >= 37;`;

beforeEach(() => {
	db = new Database(":memory:");
	initTestSchema(db);
	memoryId = store("memory-1");
});

afterEach(() => {
	db.close();
});

it("starts empty on an existing store, whatever a memory's metadata says", () => {
	db.exec(beforeStep37);
	db.prepare("UPDATE memory_items SET metadata_json = ?").run(
		JSON.stringify({ space_placement_id: ID, placement_id: ID }),
	);
	const copyId = memoryCopyId(db, memoryId);
	const before = db.prepare("SELECT * FROM memory_items").all();

	expect(applySchemaMigrations(db, stepsForOpenStore)).toEqual([
		37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60,
		61, 62,
	]);

	expect(stored()).toEqual([]);
	expect(db.prepare("SELECT * FROM memory_items").all()).toEqual(before);
	expect(memoryCopyId(db, memoryId)).toBe(copyId);
});

it("reads none from a store that has not taken the step yet", () => {
	db.exec(beforeStep37);

	expect(storedPlacementId(db, memoryId)).toBeNull();
	expect(storedPlacements(db, SPACE, ["memory-1"])).toEqual(new Map());
	const named = { importKey: "memory-1", scopeId: SPACE, placementId: ID };
	expect(copyWithPlacementId(db, named)).toBeNull();
});

describe("a stored placement", () => {
	beforeEach(() => {
		storePlacementId(db, memoryId, ID);
	});

	it("can be replaced and removed", () => {
		storePlacementId(db, memoryId, OTHER_ID);
		expect(storedPlacementId(db, memoryId)).toBe(OTHER_ID);

		storePlacementId(db, memoryId, null);
		expect(stored()).toEqual([]);
	});

	it("stays while the copy is edited in its Space", () => {
		db.prepare("UPDATE memory_items SET title = 'edited', rev = 9, scope_id = ?").run(SPACE);

		expect(storedPlacementId(db, memoryId)).toBe(ID);
	});

	it.each([
		["the copy is removed", "DELETE FROM memory_items"],
		["the copy changes Space", "UPDATE memory_items SET scope_id = 'space-2'"],
		["the copy loses its Space", "UPDATE memory_items SET scope_id = NULL"],
	])("goes when %s, and only that copy's", (_when, change) => {
		const other = store("memory-2");
		storePlacementId(db, other, OTHER_ID);

		db.prepare(`${change} WHERE id = ?`).run(memoryId);

		expect(stored()).toEqual([{ copy_id: memoryCopyId(db, other), placement_id: OTHER_ID }]);
	});

	it("is found only by its own memory, Space and ID, and only on one copy", () => {
		const copy = { importKey: "memory-1", scopeId: SPACE, placementId: ID };
		expect(copyWithPlacementId(db, copy)).toBe(memoryId);
		expect(copyWithPlacementId(db, { ...copy, importKey: "memory-2" })).toBeNull();
		expect(copyWithPlacementId(db, { ...copy, scopeId: "space-2" })).toBeNull();
		expect(copyWithPlacementId(db, { ...copy, placementId: OTHER_ID })).toBeNull();

		storePlacementId(db, store("memory-1"), ID);

		expect(copyWithPlacementId(db, copy)).toBeNull();
	});
});

it.each([undefined, null, "", "space-1", 7, { id: ID }, ` ${ID}`, `${ID}\n`, ID.replace("4", "g")])(
	"does not read %j as a placement ID",
	(value) => {
		expect(namedPlacementId({ placement_id: value })).toBeNull();
	},
);

it("finds no creator in a memory whose key names none, whoever asks", () => {
	expect(allAreCreator(db, "memory-1", ["dev-1"])).toBe(false);
	expect(allAreCreator(db, "memory-1", [null])).toBe(false);
});

it("reads back the ID it names in a payload", () => {
	expect(namedPlacementId(placementField(ID))).toBe(ID);
	expect(placementField(null)).toEqual({});
	expect(namedPlacementId(null)).toBeNull();
});
