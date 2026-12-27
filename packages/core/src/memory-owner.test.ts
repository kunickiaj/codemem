import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildFilterClausesWithContext } from "./filters.js";
import { snapshotOwnershipPredicate } from "./memory-reads.js";
import { initTestSchema, insertTestSession } from "./test-utils.js";

/*
 * Lists ask in SQL whether a memory is this person's, and actions ask in code. Both have to give the
 * same answer for whatever a row holds, or a list shows something as theirs that an action refuses.
 */

const OWN = "own-id";
const OTHER = "other-id";
const TIME = "2026-12-01T00:00:00.000Z";

let db: InstanceType<typeof Database>;
beforeEach(() => {
	db = new Database(":memory:");
	initTestSchema(db);
});
afterEach(() => {
	vi.restoreAllMocks();
	db.close();
});

type Field = "actor_id" | "origin_device_id";

interface Row {
	column: string | Buffer | null;
	/** The metadata as text, or what it has in this field. */
	metadata?: string | Buffer | { value: unknown };
}

const reader = { actorId: OWN, deviceId: OWN, sameActorPeerIds: () => [] as string[] };

/** What each rule says about a row that holds this in one field and names somebody else in the other. */
function answers(field: Field, { column, metadata }: Row, by = reader) {
	const text =
		typeof metadata === "string" || Buffer.isBuffer(metadata)
			? metadata
			: JSON.stringify(metadata ? { [field]: metadata.value } : {});
	const names = { actor_id: OTHER, origin_device_id: OTHER, [field]: column };
	const id = db
		.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, active, created_at,
			updated_at, metadata_json, actor_id, origin_device_id)
			VALUES (?, 'discovery', 'Title', 'Text', 1, ?, ?, ?, ?, ?)`)
		.run(
			insertTestSession(db),
			TIME,
			TIME,
			text,
			names.actor_id,
			names.origin_device_id,
		).lastInsertRowid;
	const row = db.prepare("SELECT * FROM memory_items WHERE id = ?").get(id) as never;
	const peers = by.sameActorPeerIds();
	const listed = (ownership_scope: string) => {
		const { clauses, params } = buildFilterClausesWithContext(
			{ ownership_scope },
			{
				...{ actorId: by.actorId, deviceId: by.deviceId, claimedDeviceIds: peers },
				legacyActorIds: peers.map((peer) => `legacy-sync:${peer}`),
			},
		);
		return db
			.prepare(`SELECT 1 FROM memory_items WHERE id = ? AND ${clauses.join(" AND ")}`)
			.get(id, ...params);
	};
	return {
		code: snapshotOwnershipPredicate(by)(row),
		mine: listed("mine") !== undefined,
		theirs: listed("theirs") !== undefined,
	};
}

const saying = (mine: boolean) => ({ code: mine, mine, theirs: !mine });

const nested = (levels: number, field: Field) => {
	const inner = levels - 1;
	return `{"${field}":"${OWN}","deep":${"[".repeat(inner)}${"]".repeat(inner)}}`;
};

// Only U+0020 is stripped. SQLite strips nothing else, and codemem writes its own IDs without spaces.
const NOT_STRIPPED = ["\t", "\n", "\u00a0", "\u2003", "\ufeff", "\0"];

const ROWS: Array<[string, boolean, Row]> = [
	["the ID", true, { column: OWN }],
	["the ID between spaces", true, { column: `  ${OWN} ` }],
	["the ID in the metadata only", true, { column: null, metadata: { value: OWN } }],
	[
		"the ID between spaces in the metadata",
		true,
		{ column: null, metadata: { value: ` ${OWN} ` } },
	],
	["an empty column", true, { column: "", metadata: { value: OWN } }],
	["a column with spaces only", true, { column: "  ", metadata: { value: OWN } }],
	["another ID in the column", false, { column: OTHER, metadata: { value: OWN } }],
	["nothing", false, { column: null }],
	["the ID in another case", false, { column: OWN.toUpperCase() }],
	["the ID as bytes", false, { column: Buffer.from(OWN) }],
	[
		"bytes over the ID in the metadata",
		false,
		{ column: Buffer.from("x"), metadata: { value: OWN } },
	],
	[
		"metadata stored as bytes",
		false,
		{
			column: null,
			metadata: Buffer.from(JSON.stringify({ actor_id: OWN, origin_device_id: OWN })),
		},
	],
	["metadata that isn't JSON", false, { column: null, metadata: `{"actor_id":"${OWN}"` }],
	["metadata that is a list", false, { column: null, metadata: `["${OWN}"]` }],
	...[[OWN], { id: OWN }, 0, true, null].map((value): [string, boolean, Row] => [
		`${JSON.stringify(value)} in the metadata`,
		false,
		{ column: null, metadata: { value } },
	]),
	...NOT_STRIPPED.flatMap((space): Array<[string, boolean, Row]> => {
		const name = JSON.stringify(space);
		return [
			[`${name} before the ID`, false, { column: space + OWN }],
			[`${name} after the ID`, false, { column: OWN + space }],
			[`only ${name} in the column`, false, { column: space, metadata: { value: OWN } }],
			[
				`${name} before the ID in the metadata`,
				false,
				{ column: null, metadata: { value: space + OWN } },
			],
			[
				`${name} after the ID in the metadata`,
				false,
				{ column: null, metadata: { value: OWN + space } },
			],
		];
	}),
];

describe.each(["actor_id", "origin_device_id"] as const)("%s", (field) => {
	beforeEach(() => void vi.spyOn(console, "warn").mockImplementation(() => {}));

	it.each(ROWS)("with %s, is this person's in both rules: %s", (_, mine, row) => {
		expect(answers(field, row)).toEqual(saying(mine));
	});

	// SQLite reads no JSON that is nested deeper.
	it.each([
		[1000, true],
		[1001, false],
		[1100, false],
	])("in metadata with %i levels, counts in both rules: %s", (levels, mine) => {
		const metadata = nested(levels, field);
		expect(answers(field, { column: null, metadata })).toEqual(saying(mine));
	});

	it("doesn't take a number for an ID that looks like one", () => {
		const by = { ...reader, actorId: "7", deviceId: "7" };
		expect(answers(field, { column: null, metadata: { value: 7 } }, by)).toEqual(saying(false));
		expect(answers(field, { column: null, metadata: { value: "7" } }, by)).toEqual(saying(true));
	});
});

it("counts this person's other devices in both rules", () => {
	const by = { ...reader, sameActorPeerIds: () => ["laptop"] };
	expect(answers("origin_device_id", { column: "laptop " }, by)).toEqual(saying(true));
	expect(answers("actor_id", { column: "legacy-sync:laptop" }, by)).toEqual(saying(true));
	expect(answers("origin_device_id", { column: "laptop\t" }, by)).toEqual(saying(false));
	expect(answers("actor_id", { column: "laptop" }, by)).toEqual(saying(false));
});
