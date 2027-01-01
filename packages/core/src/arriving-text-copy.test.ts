import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getMaintenanceJob } from "./maintenance-jobs.js";
import {
	BOUNDARY,
	change,
	type Db,
	FINGERPRINT,
	hold,
	idFrom,
	MIA,
	openCheckedStore,
	pairingOf,
	receive,
	SELF,
	SPACE,
	TOM,
	text,
} from "./memory-author-check-test-fixtures.js";
import { recordCopyRemovedHere } from "./memory-copy-provenance.js";
import { storePlacementId } from "./memory-placement.js";
import { recordProjectScopeWithdrawal } from "./project-scope-withdrawal.js";
import { COPY_UNCLEAR_ERROR, mergeBootstrapSnapshot } from "./sync-bootstrap.js";
import type { ReplicationOp, SyncMemorySnapshotItem } from "./types.js";
import {
	noteUnappliedOp,
	recordingUnappliedWithin,
	type WhenListIsFull,
} from "./unapplied-changes.js";
import { VECTOR_MODEL_MIGRATION_JOB } from "./vector-migration.js";

/*
 * Mia's text arrives in SPACE at revision 5, as a change or in a snapshot. Both have to pick the
 * same stored copy for it, or leave it out for the same reason.
 */

const HERS = idFrom(MIA);
const OLD_KEY = "memory-without-a-creator";
const LOCAL_ONLY = "local-default";
const deletedAt = (rev: number) => ({ project_move_delete_clock: [rev, at(rev), MIA] });
const MOVED_AWAY = { project_move_retraction_clock: [6, "2026-12-06T00:00:00.000Z", MIA] };
const at = (rev: number) => `2026-12-0${rev}T00:00:00.000Z`;

let db: Db;
beforeEach(async () => {
	db = await openCheckedStore();
});
afterEach(() => db.close());

interface Held {
	scopeId?: string;
	rev?: number;
	state?: "live" | "deleted" | "blank";
	visibility?: string;
	writer?: string;
	metadata?: object;
}

function store(
	key: string,
	{ scopeId = SPACE, rev = 3, state = "live", writer = MIA, ...row }: Held,
) {
	const inactive = state === "live" ? {} : { active: 0, deleted_at: at(rev) };
	return hold(db, key, {
		scope_id: scopeId,
		rev,
		updated_at: at(rev),
		visibility: row.visibility ?? "shared",
		origin_device_id: MIA,
		metadata_json: JSON.stringify({ clock_device_id: writer, ...row.metadata }),
		...inactive,
		...(state === "blank" ? { title: "", body_text: "" } : {}),
	});
}

interface Sent {
	writer?: string;
	fields?: object;
}

const version = (key: string, { writer = MIA, fields }: Sent) =>
	change(MIA, key, {
		clock_device_id: writer,
		payload: text(MIA, { deleted_at: null, ...fields }),
	});

function asChange(key: string, sent: Sent = {}) {
	const source = { peerDeviceId: MIA, admittedPairing: pairingOf(db, MIA), stream: SPACE };
	receive(db, MIA, [version(key, sent)], {
		// The apply only reports this one, and the exchange lists it.
		onUnapplied: (reason, op) => {
			// A row of a version that this Space already holds isn't listed, as every start over sends it.
			const held = db
				.prepare(`SELECT 1 FROM memory_items
					WHERE import_key = ? AND scope_id = ? AND active = 1 AND rev >= ?`)
				.get(key, SPACE, op.clock_rev);
			if (reason === "copy_in_unshared_space" && !held)
				noteUnappliedOp(db, { ...source, path: "pull" }, op, reason);
		},
	});
}

function mergeText(key: string, sent: Sent = {}, whenListIsFull?: WhenListIsFull) {
	const arriving = version(key, sent);
	const { entity_id, payload_json, clock_rev, clock_updated_at, clock_device_id } = arriving;
	const clock = { clock_rev, clock_updated_at, clock_device_id };
	const item: SyncMemorySnapshotItem = { entity_id, op_type: "upsert", payload_json, ...clock };
	const reset = {
		...{ reset_required: true as const, reason: "stale_cursor" as const, scope_id: SPACE },
		...{ generation: 1, snapshot_id: "s", baseline_cursor: "2026|op", retained_floor_cursor: null },
	};
	const sender = { deviceId: MIA, fingerprint: FINGERPRINT, pairingInstanceId: pairingOf(db, MIA) };
	const authorCheck = { localDeviceId: SELF, sender };
	return mergeBootstrapSnapshot(db, MIA, [item], reset, undefined, { authorCheck, whenListIsFull });
}

function asSnapshot(key: string, sent: Sent = {}) {
	expect(mergeText(key, sent).ok).toBe(true);
}

/** Space, revision and state of every row. The arriving text is the one at revision 5. */
const stored = () =>
	db
		.prepare(`SELECT scope_id || ' ' || rev || iif(active, '', ' off') FROM memory_items
			ORDER BY scope_id, rev, active`)
		.pluck()
		.all();
const reasons = () => db.prepare("SELECT reason FROM unapplied_changes").pluck().all();
const refused = () => db.prepare("SELECT reason FROM sync_scope_rejections").pluck().all();

function recordDeletion(key: string, rev: number, { by = MIA, person = false, scopeId = SPACE }) {
	const clock = [rev, at(rev), by];
	db.prepare(`INSERT INTO memory_tombstones(import_key, scope_id, author_device_id, clock_rev,
			clock_updated_at, clock_device_id, verified, person_delete_clock)
		VALUES (?, ?, ?, ?, ?, ?, 1, ?)`).run(
		...[key, scopeId, by, ...clock, person ? JSON.stringify(clock) : null],
	);
}

describe.each([
	["a change", asChange],
	["a snapshot", asSnapshot],
])("a text that arrives in %s", (_, arrive) => {
	it.each<[string, Held[], string[]]>([
		["takes an older copy along from another Space", [{ scopeId: BOUNDARY }], [`${SPACE} 5`]],
		["leaves a newer copy in another Space", [{ scopeId: BOUNDARY, rev: 6 }], [`${BOUNDARY} 6`]],
		["replaces an older private copy", [{ visibility: "private" }], [`${SPACE} 5`]],
		["replaces two older copies in its Space together", [{}, { rev: 4 }], [`${SPACE} 5`]],
		[
			"ignores a row without text in another Space",
			[{}, { scopeId: BOUNDARY, rev: 4, state: "blank" }],
			[`${BOUNDARY} 4 off`, `${SPACE} 5`],
		],
		[
			"doesn't bring back its own version, deleted in its Space",
			[{ rev: 5, state: "deleted" }],
			[`${SPACE} 5 off`],
		],
		[
			"doesn't bring back its own version, deleted in another Space",
			[{ scopeId: BOUNDARY, rev: 5, state: "deleted", metadata: deletedAt(5) }],
			[`${BOUNDARY} 5 off`],
		],
		[
			"isn't stored again beside its own version in another Space",
			[{ scopeId: BOUNDARY, rev: 5 }],
			[`${BOUNDARY} 5`],
		],
		[
			"takes the row without text that is in its Space",
			[{ scopeId: BOUNDARY, state: "blank" }, { state: "blank" }],
			[`${BOUNDARY} 3 off`, `${SPACE} 5`],
		],
		[
			"goes past a newer row without text that a move left in another Space",
			[{}, { scopeId: BOUNDARY, rev: 6, state: "blank", metadata: MOVED_AWAY }],
			[`${BOUNDARY} 6 off`, `${SPACE} 5`],
		],
	])("%s", (_name, copies, expected) => {
		for (const copy of copies) store(HERS, copy);
		arrive(HERS);
		expect(stored()).toEqual(expected);
		expect(reasons()).toEqual([]);
	});

	it("keeps the newest of the copies that it replaces together", () => {
		store(HERS, {});
		const newest = store(HERS, { rev: 4 });
		arrive(HERS);
		expect(db.prepare("SELECT id FROM memory_items").pluck().all()).toEqual([newest]);
	});

	// Picking a copy settles nothing when none is in the text's Space.
	it.each<[string, Held[], string]>([
		["are in two Spaces", [{}, { scopeId: BOUNDARY }], "two_copies"],
		[
			"are both in another Space",
			[{ scopeId: BOUNDARY }, { scopeId: BOUNDARY }],
			"copies_not_settled",
		],
		["include a newer one", [{}, { rev: 6 }], "two_copies"],
	])("waits when two copies %s", (_name, copies, reason) => {
		for (const copy of copies) store(HERS, copy);
		const before = stored();
		arrive(HERS);
		expect(stored()).toEqual(before);
		expect(reasons()).toEqual([reason]);
	});

	it("is stopped if older than a row without text that gives no reason", () => {
		store(HERS, {});
		store(HERS, { scopeId: BOUNDARY, rev: 6, state: "blank" });
		arrive(HERS);
		expect(stored()).toEqual([`${BOUNDARY} 6 off`, `${SPACE} 3`]);
		expect(reasons()).toEqual(["two_copies"]);
	});

	it("is stored when it comes again after one of two copies is gone, and isn't listed any more", () => {
		store(HERS, {});
		const extra = store(HERS, { scopeId: BOUNDARY });
		arrive(HERS);
		const listed = db.prepare("SELECT stream, reason, copy_ids FROM unapplied_changes").all();
		expect(listed).toEqual([
			{ stream: SPACE, reason: "two_copies", copy_ids: expect.stringContaining(String(extra)) },
		]);

		db.prepare("DELETE FROM memory_items WHERE id = ?").run(extra);
		arrive(HERS);

		expect(stored()).toEqual([`${SPACE} 5`]);
		expect(reasons()).toEqual([]);
	});

	it.each([
		["says that it isn't deleted", {}],
		["doesn't say whether it is deleted", { deleted_at: undefined }],
	])("keeps the live one of two older copies when it %s", (_, fields) => {
		const live = store(HERS, { rev: 3 });
		store(HERS, { rev: 4, state: "deleted" });
		arrive(HERS, { fields });
		expect(stored()).toEqual([`${SPACE} 5`]);
		expect(db.prepare("SELECT id FROM memory_items").pluck().all()).toEqual([live]);
	});

	it("replaces no copies without a text", () => {
		for (const rev of [3, 4]) store(HERS, { rev });
		arrive(HERS, { fields: { body_text: undefined } });
		expect(stored()).toEqual([`${SPACE} 3`, `${SPACE} 4`]);
	});
});

describe.each([
	["a change", asChange],
	["a snapshot", asSnapshot],
])("what was decided here about a text that arrives in %s", (_, arrive) => {
	it("doesn't undo that the user removed the same version here", () => {
		const id = store(HERS, { scopeId: BOUNDARY, rev: 5, state: "deleted" });
		db.transaction(() => recordCopyRemovedHere(db, id))();
		arrive(HERS);
		expect(stored()).toEqual([`${BOUNDARY} 5 off`]);
	});

	it.each([
		[4, [`${BOUNDARY} 4 off`, `${SPACE} 5`]],
		[5, [`${SPACE} 3`, `${BOUNDARY} 5 off`].sort()],
		[6, [`${SPACE} 3`, `${BOUNDARY} 6 off`].sort()],
	])("goes by a deletion in a row without text at revision %i", (rev, expected) => {
		store(HERS, {});
		store(HERS, { scopeId: BOUNDARY, rev, state: "blank", metadata: deletedAt(rev) });
		arrive(HERS);
		expect(stored()).toEqual(expected);
	});

	describe("from a sender who isn't in the copy's Space", () => {
		beforeEach(async () => {
			db.close();
			db = await openCheckedStore({ miaIsIn: [SPACE] });
		});

		it("is refused when the ID doesn't show that the sender created the memory", () => {
			store(OLD_KEY, { scopeId: BOUNDARY });
			arrive(OLD_KEY);
			expect(stored()).toEqual([`${BOUNDARY} 3`]);
			expect(refused()).toEqual(["sender_not_member"]);
		});

		it("is stored beside the copy when the sender created the memory", () => {
			store(HERS, { scopeId: BOUNDARY });
			arrive(HERS);
			expect(stored()).toEqual([`${BOUNDARY} 3`, `${SPACE} 5`]);
		});

		it.each([
			[4, [`${BOUNDARY} 4`, `${SPACE} 5`]],
			[6, [`${BOUNDARY} 6`]],
		])("compares with revision %i that the user made private here", (rev, expected) => {
			store(HERS, { scopeId: BOUNDARY, rev, visibility: "private", writer: SELF });
			arrive(HERS);
			expect(stored()).toEqual(expected);
		});
	});

	it("replaces an older copy beside a newer one that the user made private here", async () => {
		db.close();
		db = await openCheckedStore({ miaIsIn: [SPACE] });
		store(HERS, {});
		store(HERS, { scopeId: BOUNDARY, rev: 6, visibility: "private", writer: SELF });
		arrive(HERS);
		expect(stored()).toEqual([`${BOUNDARY} 6`, `${SPACE} 5`]);
	});

	it("isn't listed for two possible copies when a recorded deletion stops it anyway", () => {
		store(HERS, {});
		store(HERS, { scopeId: BOUNDARY });
		recordDeletion(HERS, 6, { by: MIA });
		arrive(HERS);
		expect(stored()).toEqual([`${BOUNDARY} 3`, `${SPACE} 3`]);
		expect(reasons()).toEqual([]);
	});

	it("is compared with a deletion by the person who wrote the text", () => {
		recordDeletion(HERS, 6, { by: TOM });
		arrive(HERS, { writer: TOM });
		expect(stored()).toEqual([]);
	});

	it.each([
		["another device's deletion, when the ID names no creator", OLD_KEY, { by: TOM }, 0],
		["a deletion by the sender", HERS, { by: MIA }, 0],
		["a deletion by someone who isn't the creator", HERS, { by: TOM }, 1],
	])("is compared with %s", (_name, key, deletion, copies) => {
		recordDeletion(key, 6, deletion);
		arrive(key);
		expect(stored()).toHaveLength(copies);
	});
});

describe.each([
	["copies in two Spaces", () => store(HERS, { scopeId: BOUNDARY })],
	[
		"a copy with a placement",
		() => storePlacementId(db, store(HERS, {}), "11111111-1111-4111-8111-111111111111"),
	],
])("a snapshot that leaves out a text for %s while the list is full", (_, storeSecond) => {
	const position = () => db.prepare("SELECT * FROM replication_cursors_v2").all();
	const marked = () =>
		db.prepare("SELECT peer_device_id FROM unapplied_change_marks WHERE since IS NOT NULL").pluck();

	beforeEach(() => {
		store(HERS, {});
		storeSecond();
		db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000)
			INSERT INTO unapplied_changes (peer_device_id, pairing_instance, stream, change_token, kind,
				reason, path, copy_ids, first_seen_at, last_seen_at)
			SELECT ?, '', '', i, 'content', 'unreadable', 'pull', '[]', '', '' FROM n`).run(MIA);
	});

	it("is refused and keeps its read position", () => {
		const [copies, before] = [stored(), position()];
		expect(mergeText(HERS)).toMatchObject({ ok: false, error: COPY_UNCLEAR_ERROR });
		expect([stored(), position()]).toEqual([copies, before]);
	});

	it("goes on and says that more isn't listed when the caller asks for that", () => {
		const [copies, before] = [stored(), position()];
		expect(mergeText(HERS, {}, "mark").ok).toBe(true);
		expect(stored()).toEqual(copies);
		expect(position()).not.toEqual(before);
		expect(marked().all()).toEqual([MIA]);
	});

	it("is refused when that can't be recorded either", () => {
		const before = position();
		db.exec("DROP TABLE unapplied_change_marks");
		expect(mergeText(HERS, {}, "mark").ok).toBe(false);
		expect(position()).toEqual(before);
	});
});

it("lists a text refused over a copy elsewhere without stopping at a full list", async () => {
	db.close();
	db = await openCheckedStore({ miaIsIn: [SPACE] });
	store(OLD_KEY, { scopeId: BOUNDARY });
	db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000)
		INSERT INTO unapplied_changes (peer_device_id, pairing_instance, stream, change_token, kind,
			reason, path, copy_ids, first_seen_at, last_seen_at)
		SELECT ?, '', '', i, 'content', 'unreadable', 'pull', '[]', '', '' FROM n`).run(MIA);
	const copies = stored();

	expect(mergeText(OLD_KEY).ok).toBe(true);

	expect(stored()).toEqual(copies);
	expect(
		db.prepare("SELECT peer_device_id FROM unapplied_change_marks WHERE since IS NOT NULL").all(),
	).toHaveLength(1);
});

/** The memory left `from` for `to` with a move that this device recorded. */
const movedTo = (to: string, { from = BOUNDARY, rev = 5, key = HERS } = {}) => {
	const move = { operation_id: "move", memory_id: key, revision: rev, side: "old" };
	return { last_scope_reassignment: { ...move, old_scope_id: from, new_scope_id: to } };
};
const left = (metadata: object, rev = 5): Held => ({
	scopeId: BOUNDARY,
	rev,
	state: "deleted",
	metadata,
});

describe("a change with the version that a move took out of another Space", () => {
	it.each<[string, Held[]]>([
		["into its Space", [left(movedTo(SPACE))]],
		[
			"into its Space, after an earlier move",
			[left(movedTo(SPACE)), left(movedTo(SPACE, { rev: 3 }), 3)],
		],
	])("is stored when a move %s is recorded", (_, rows) => {
		for (const row of rows) store(HERS, row);
		const before = stored();
		for (let time = 0; time < 2; time++) asChange(HERS);
		expect(stored()).toEqual([...before, `${SPACE} 5`]);
		expect(reasons()).toEqual([]);
	});

	it.each<[string, Held[]]>([
		["the move went to a different Space", [left(movedTo(LOCAL_ONLY))]],
		["the move left a different Space", [left(movedTo(SPACE, { from: LOCAL_ONLY }))]],
		["the move had another version", [left(movedTo(SPACE, { rev: 4 }))]],
		["no move is recorded", [left({})]],
		["the author deleted it", [left(deletedAt(5))]],
		[
			"it moved on with a newer version",
			[left(movedTo(SPACE)), left(movedTo(LOCAL_ONLY, { rev: 6 }), 6)],
		],
	])("isn't stored when %s", (_, rows) => {
		for (const row of rows) store(HERS, row);
		const before = stored();
		for (let time = 0; time < 2; time++) asChange(HERS);
		expect(stored()).toEqual(before);
	});

	it("isn't stored when a deletion is recorded or the copy was removed here", () => {
		const id = store(HERS, left(movedTo(SPACE)));
		db.exec("SAVEPOINT recorded");
		recordDeletion(HERS, 5, { person: true });
		asChange(HERS);
		expect(stored()).toEqual([`${BOUNDARY} 5 off`]);
		db.exec("ROLLBACK TO recorded; RELEASE recorded");
		db.transaction(() => recordCopyRemovedHere(db, id))();
		asChange(HERS);
		expect(stored()).toEqual([`${BOUNDARY} 5 off`]);
	});
});

/** The one exception: a change stays strict when no move into its Space is recorded. */
const mayBeLeftBehind = ({ scopeId, rev, state, metadata }: Held) =>
	scopeId !== SPACE && rev === 5 && state !== "live" && !metadata;

it.each<[string, Held[], string[], string[]]>([
	["an inactive copy", [{ scopeId: BOUNDARY, rev: 5, state: "deleted" }], [], []],
	[
		"a row without text",
		[{}, { scopeId: BOUNDARY, rev: 5, state: "blank" }],
		[`${SPACE} 3`],
		["two_copies"],
	],
])(
	"goes past %s with its own version in another Space only in a snapshot",
	(_, rows, kept, listed) => {
		for (const row of rows) store(HERS, row);
		asChange(HERS);
		expect(stored()).toEqual([`${BOUNDARY} 5 off`, ...kept]);
		expect(reasons()).toEqual(listed);
		asSnapshot(HERS);
		expect(stored()).toEqual([`${BOUNDARY} 5 off`, `${SPACE} 5`]);
	},
);

it.each<[string, Held[]]>([
	["passed by its own version in", [{ scopeId: BOUNDARY, rev: 5, state: "blank" }]],
	[
		"listed beside an older copy for a newer version in",
		[{}, { scopeId: BOUNDARY, rev: 6, state: "blank" }],
	],
])("is %s a Space that the sender isn't in, if the row there has no text", async (_, rows) => {
	db.close();
	db = await openCheckedStore({ miaIsIn: [SPACE] });
	for (const row of rows) store(HERS, row);
	asChange(HERS);
	const passes = rows.length === 1;
	expect(stored()).toContain(passes ? `${SPACE} 5` : `${SPACE} 3`);
	expect(reasons()).toEqual(passes ? [] : ["two_copies"]);
});

it("waits as a change when one of two copies in its Space has a placement", () => {
	store(HERS, {});
	storePlacementId(db, store(HERS, {}), "11111111-1111-4111-8111-111111111111");
	asChange(HERS);
	expect(stored()).toEqual([`${SPACE} 3`, `${SPACE} 3`]);
	expect(reasons()).toEqual(["two_copies"]);
});

/** Every way a change can still end without its text being stored, once its copies are picked. */
const REFUSALS: Record<string, (newer: ReplicationOp) => object | undefined> = {
	"this device wrote it": () => ({ op: { device_id: SELF } }),
	"the memory's place in the Space is retired": () => {
		db.prepare(`INSERT INTO memory_scope_retirements(entity_id, source_device_id, retired_scope_id,
			retired_at) VALUES (?, ?, ?, ?)`).run(HERS, SELF, SPACE, at(4));
		return undefined;
	},
	"the Space's Project was withdrawn": () => {
		const project = { canonicalProjectIdentity: "project", groupId: "group", now: at(4) };
		recordProjectScopeWithdrawal(db, { scopeId: SPACE, ...project });
		return undefined;
	},
	"a deletion of it is recorded": () => void recordDeletion(HERS, 6, {}),
	"it may have been deleted": () =>
		void store(HERS, { scopeId: LOCAL_ONLY, rev: 6, state: "blank", visibility: "private" }),
	"it was applied before": (newer) => {
		const rows = db.prepare("SELECT id FROM memory_items").pluck().all();
		db.exec("CREATE TEMP TABLE kept AS SELECT * FROM memory_items; DELETE FROM memory_items");
		receive(db, MIA, [newer]);
		db.exec(`DELETE FROM memory_items; INSERT INTO memory_items SELECT * FROM kept`);
		expect(rows).toHaveLength(2);
		return undefined;
	},
	"it has no text": () => ({ op: { payload_json: JSON.stringify({ ...text(MIA), title: null }) } }),
	"it can't be read": () => ({ op: { payload_json: "{" } }),
	"only another Space may be written": () => ({ options: { requiredInboundWriteScope: BOUNDARY } }),
	"the row can't be updated": () => void failOn("BEFORE UPDATE ON memory_items"),
	"the change can't be logged": () => void failOn("BEFORE INSERT ON replication_ops"),
};
const failOn = (event: string) =>
	db.exec(`CREATE TRIGGER fails ${event} BEGIN SELECT RAISE(ABORT, 'write failed'); END`);

describe("several older copies that a text would replace", () => {
	const copies = () => db.prepare("SELECT id, rev, body_text FROM memory_items ORDER BY id").all();
	const queued = () => getMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB)?.metadata;

	it.each(Object.entries(REFUSALS))("all stay when %s", (_, refuse) => {
		for (const rev of [3, 4]) store(HERS, { rev });
		const newer = version(HERS, {});
		const changed = refuse(newer) as { op?: object; options?: object } | undefined;
		const before = copies();
		const result = receive(db, MIA, [{ ...newer, ...changed?.op }], changed?.options);
		expect(result).toMatchObject({ applied: 0, vectorWork: { deleteMemoryIds: [] } });
		expect(copies()).toEqual(before);
	});

	it("lose their search vectors with a change", () => {
		const [older, newest] = [3, 4].map((rev) => store(HERS, { rev }));
		const { vectorWork } = receive(db, MIA, [version(HERS, {})]);
		expect(vectorWork).toEqual({ upsertMemoryIds: [newest], deleteMemoryIds: [older] });
	});

	it("lose their search vectors with a snapshot, whose own scan keeps that work", () => {
		const [older, newest] = [3, 4].map((rev) => store(HERS, { rev }));
		asSnapshot(HERS);
		expect(queued()).toMatchObject({
			trigger: "sync_bootstrap",
			pending_upsert_memory_ids: [newest],
			pending_delete_memory_ids: [older],
		});
	});
});

interface Situation {
	rows: Held[];
	deletedBy?: string;
	person?: boolean;
}

function situations(key: string): Record<string, Situation[]> {
	const one = [SPACE, BOUNDARY, LOCAL_ONLY].flatMap((scopeId) =>
		(["live", "deleted", "blank"] as const).flatMap((state) =>
			[3, 5, 6].flatMap((rev) =>
				["shared", "private"].flatMap((visibility) =>
					[MIA, SELF].map((writer): Held => ({ scopeId, state, rev, visibility, writer })),
				),
			),
		),
	);
	const simple = one.filter(
		(row) => row.writer === MIA && row.visibility === "shared" && row.scopeId !== LOCAL_ONLY,
	);
	const two = simple.flatMap((first, i) => simple.slice(i).map((second) => [first, second]));
	const deletions = [MIA, TOM].flatMap((deletedBy) =>
		[true, false].flatMap((person) =>
			[[], ...simple.map((row) => [row])].map((rows) => ({ rows, deletedBy, person })),
		),
	);
	return {
		"at most one row": [[], ...one.map((row) => [row])].map((rows) => ({ rows })),
		"two rows": two.map((rows) => ({ rows })),
		"a recorded deletion": deletions,
		"a recorded move": [[], ...simple.map((row) => [row])].map((rows) => ({
			rows: [left(movedTo(SPACE, { key })), ...rows],
		})),
	};
}

const comparisons = [HERS, OLD_KEY].flatMap((key) =>
	Object.entries(situations(key)).flatMap(([name, compared]) =>
		[[SPACE, BOUNDARY], [SPACE]].map((miaIsIn) => ({ name, compared, key, miaIsIn })),
	),
);

it.each(comparisons)(
	"ends the same as a change and in a snapshot, with $name for $key, from a sender in $miaIsIn",
	async ({ compared, key, miaIsIn }) => {
		db.close();
		db = await openCheckedStore({ miaIsIn });
		const different: unknown[] = [];
		for (const { rows, deletedBy, person } of compared) {
			const [first, second] = [asChange, asSnapshot].map((arrive) => {
				db.exec("SAVEPOINT situation");
				for (const row of rows) store(key, row);
				const before = stored();
				if (deletedBy) recordDeletion(key, 5, { by: deletedBy, person });
				// Lists what is left out, which otherwise waits for the end of the savepoint.
				recordingUnappliedWithin(db, () => arrive(key), { isWaiting: () => false });
				const result = { before, stored: stored(), reasons: reasons(), refused: refused() };
				if (result.stored.length < before.length) expect(result.stored).toContain(`${SPACE} 5`);
				db.exec("ROLLBACK TO situation; RELEASE situation");
				return result;
			});
			if (JSON.stringify(first) === JSON.stringify(second)) continue;
			const stricter = JSON.stringify(first?.stored) === JSON.stringify(first?.before);
			if (!rows.some(mayBeLeftBehind) || !stricter)
				different.push({ rows, deletedBy, person, first, second });
		}
		expect(different).toEqual([]);
	},
);
