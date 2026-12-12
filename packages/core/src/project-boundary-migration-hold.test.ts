import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	getProjectBoundaryMigrationHold,
	type MigrationHoldClearReason,
} from "./project-boundary-migration-hold.js";
import {
	listProjectBoundaryMigrationRecords,
	type ProjectBoundaryMigrationState,
	recordProjectBoundaryMigration,
} from "./project-boundary-migration-records.js";
import { initTestSchema } from "./test-utils.js";

const NOW = "2026-11-18T00:00:00.000Z";
const LATER = "2026-11-18T01:00:00.000Z";
const SOURCE = "team:group-a:default";
const BOUNDARY = "managed-project:project-p";
const OTHER_BOUNDARY = "managed-project:project-q";
let db: InstanceType<typeof Database>;

function store(generation: number, state: ProjectBoundaryMigrationState = "committed") {
	recordProjectBoundaryMigration(db, {
		boundaryScopeId: BOUNDARY,
		sourceScopeId: SOURCE,
		state,
		generation,
		now: NOW,
	});
}

function hold(boundaryScopeId = BOUNDARY) {
	return getProjectBoundaryMigrationHold(db, boundaryScopeId);
}

/** A hold an earlier release cleared at this generation. Nothing clears holds anymore. */
function cleared(generation: number, reason: MigrationHoldClearReason = "empty_plan") {
	db.prepare(`UPDATE project_boundary_migrations
		SET hold_cleared_generation = ?, hold_cleared_reason = ?, hold_cleared_at = ?
		WHERE boundary_scope_id = ?`).run(generation, reason, LATER, BOUNDARY);
}

beforeEach(() => {
	db = new Database(":memory:");
	initTestSchema(db);
});

afterEach(() => db.close());

describe("the hold on a migrated Project", () => {
	it("does not exist for a boundary with no migration record", () => {
		store(1);

		expect(hold(OTHER_BOUNDARY)).toBeNull();
	});

	it("does not exist in a database without the table", () => {
		db.exec("DROP TABLE project_boundary_migrations");

		expect(hold()).toBeNull();
	});

	it.each(["committed", "rolled_back", "detached"] as const)(
		"is set as soon as a %s record is stored",
		(state) => {
			store(1, state);

			expect(hold()).toEqual({
				boundaryScopeId: BOUNDARY,
				generation: 1,
				held: true,
				clearedReason: null,
				clearedAt: null,
			});
		},
	);

	it.each([
		"empty_plan",
		"summary_confirmed",
		"recipients_changed",
		"migration_recipients_recorded",
	] as const)("reads a hold an earlier release cleared for %s", (reason) => {
		store(1);
		cleared(1, reason);

		expect(hold()).toMatchObject({
			generation: 1,
			held: false,
			clearedReason: reason,
			clearedAt: LATER,
		});
	});

	it("is set again when a record with a newer generation is stored", () => {
		store(1);
		cleared(1);

		store(2, "rolled_back");

		expect(hold()).toMatchObject({
			generation: 2,
			held: true,
			clearedReason: null,
			clearedAt: null,
		});
	});

	it("stays clear when the same record is stored again", () => {
		store(1);
		cleared(1);

		store(1);

		expect(hold()).toMatchObject({ generation: 1, held: false });
	});
});

describe("a stored row that cannot be read", () => {
	it.each([
		{ name: "a row that is not a valid record", set: "state = 'anything'" },
		{ name: "a cleared generation ahead of the record", set: "hold_cleared_generation = 5" },
		{ name: "a cleared generation behind the record", set: "hold_cleared_generation = 0" },
		{
			name: "an unknown reason for clearing",
			set: "hold_cleared_generation = generation, hold_cleared_reason = 'because'",
		},
		{
			name: "a cleared generation with no reason",
			set: "hold_cleared_generation = generation, hold_cleared_reason = NULL",
		},
	])("stays held: $name", ({ set }) => {
		store(1);
		cleared(1);
		db.exec(`UPDATE project_boundary_migrations SET ${set}`);

		expect(hold()).toMatchObject({ boundaryScopeId: BOUNDARY, held: true, clearedReason: null });
	});

	it("has no generation when the row is not a valid record", () => {
		store(1);
		db.exec("UPDATE project_boundary_migrations SET generation = 0");

		expect(hold()).toMatchObject({ generation: null, held: true });
	});
});

it("holds reconciliation without treating a request as a completed migration", () => {
	store(1);
	db.exec("UPDATE project_boundary_migrations SET state = 'requested'");
	expect(listProjectBoundaryMigrationRecords(db)).toEqual([]);
	expect(hold()?.held).toBe(true);
});
