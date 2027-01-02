import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	BOUNDARY,
	change,
	type Db,
	everything,
	FINGERPRINT,
	hold,
	idFrom,
	MIA,
	moveSide,
	openCheckedStore,
	receive,
	recordPair,
	recordUnmovedSource,
	refusals,
	SELF,
	SPACE,
	TOM,
	text,
} from "./memory-author-check-test-fixtures.js";
import { assign, confirm } from "./memory-author-test-fixtures.js";
import { storePlacementId } from "./memory-placement.js";
import { recordMemoryScopeRetirement } from "./memory-scope-retirement.js";
import { verifyAuthenticatedMemorySource } from "./memory-source-identity.js";
import { retainPersonMoveDelete } from "./project-move-deletion-evidence.js";
import { recordProjectScopeWithdrawal } from "./project-scope-withdrawal.js";
import type { MemoryStore } from "./store.js";
import { applyReplicationOps } from "./sync-replication.js";
import type { ReplicationOp } from "./types.js";
import { readUnappliedChanges } from "./unapplied-changes-status.js";

/* Mia sends changes for memories that Tom created. Only Tom's own device vouches for those. */

const check = vi.hoisted(() => ({ on: true }));
vi.mock("./memory-author-switch.js", () => ({
	get MEMORY_AUTHOR_CHECK_ENABLED() {
		return check.on;
	},
}));

const TOMS = idFrom(TOM);
const MIAS = idFrom(MIA, 9);

let db: Db;

beforeEach(async () => {
	check.on = true;
	vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
	db = await openCheckedStore();
});

afterEach(() => {
	db.close();
	vi.useRealTimers();
});

const listed = () =>
	readUnappliedChanges(db, { visibleScopeIds: () => [SPACE, BOUNDARY] }).entries.map(
		({ kind, reason }) => ({ kind, reason }),
	);

/** Refusals of all kinds, those without a row of their own included. */
const totalRefused = () =>
	db.prepare("SELECT SUM(refusals) FROM refused_memory_text WHERE entity_id = ''").pluck().get();

const live = (id: string) =>
	db
		.prepare("SELECT title, scope_id FROM memory_items WHERE import_key = ? AND active = 1")
		.all(id);

/**
 * A copy that names Mia as its origin, though the memory's ID names Tom. Only such a copy lets sync
 * match her removal with a moved Project.
 */
const holdAsMias = (changes = {}) => hold(db, TOMS, { origin_device_id: MIA, ...changes });

/** Mia's own memory, sent behind the change under test. */
const behind = () => change(MIA, MIAS, { payload: text(MIA) });

/** Nothing stored changes but the record of the refusal, and what comes behind it arrives. */
function expectRefused(op: ReplicationOp, reason = "not_from_creator"): void {
	const before = everything(db);
	const alone = receive(db, MIA, [op]);
	expect(alone).toMatchObject({ applied: 0, skipped: 0, conflicts: 0, rejected: 0, refused: 1 });
	expect(alone.errors).toEqual([]);
	expect(everything(db)).toEqual(before);
	expect(refusals(db)).toEqual([{ peer: MIA, id: op.entity_id, reason, times: 1 }]);

	expect(receive(db, MIA, [op, behind()])).toMatchObject({ applied: 1, errors: [], refused: 1 });
	expect(live(MIAS)).toHaveLength(1);
}

/** What the check itself records about text it let through (memory-author-check-evidence.test.ts). */
const EVIDENCE = {
	memory_author_keys: [],
	received_memory_evidence: [],
	memory_copy_identities: [],
};

const withoutNewIds = (store: Db) =>
	JSON.stringify({ ...everything(store), ...EVIDENCE }, null, 1).replace(
		/[0-9a-f]{8}(-[0-9a-f]{4}){3}-\w{12}/g,
		"id",
	);

/** The same changes on the same store, with the check on and with it off as on main. */
function expectAsWithoutCheck(from: string, ops: ReplicationOp[]) {
	const other = new Database(db.serialize());
	check.on = false;
	const expected = receive(other, from, ops);
	check.on = true;
	expect(receive(db, from, ops)).toEqual(expected);
	expect(withoutNewIds(db)).toBe(withoutNewIds(other));
	expect(refusals(db)).toEqual([]);
	other.close();
	return expected;
}

describe("an upsert that its author didn't send", () => {
	it.each([
		["new text", text(TOM)],
		["less text", text(TOM, { title: "Held", body_text: "" })],
		["a narrower visibility", text(TOM, { visibility: "private" })],
		["another Project and kind", text(TOM, { project: "other", kind: "decision" })],
		["an inactive version", text(TOM, { active: 0 })],
		["a deletion time", text(TOM, { active: 0, deleted_at: "2026-12-05T00:00:00.000Z" })],
		["the sender named as its origin", text(MIA)],
		["text that isn't an object", ["x"]],
	])("changes nothing with %s", (_, payload) => {
		hold(db, TOMS);
		expectRefused(change(MIA, TOMS, { payload }));
		expect(listed()).toEqual([expect.objectContaining({ reason: "author_not_checked" })]);
	});

	it.each([
		["a shared version", "upsert"],
		["a move to another Space", "reassign_scope"],
	])("leaves this device's own private memory private with %s", (_, opType) => {
		const own = idFrom(SELF);
		hold(db, own, { visibility: "private", workspace_kind: "personal", origin_device_id: SELF });
		const shared = { payload: text(SELF) };
		expectRefused(opType === "upsert" ? change(MIA, own, shared) : moveSide(MIA, own, "new"));
	});

	it("adds no memory that isn't here", () => {
		expectRefused(change(MIA, TOMS, { payload: text(TOM) }));
	});

	it("doesn't bring back an inactive copy", () => {
		hold(db, TOMS, { active: 0, deleted_at: "2026-12-03T00:00:00.000Z" });
		expectRefused(change(MIA, TOMS, { payload: text(TOM) }));
	});

	it("leaves a copy in another Space there", () => {
		hold(db, TOMS);
		expectRefused(moveSide(MIA, TOMS, "new"));
		expect(listed()).toEqual([{ kind: "move_new", reason: "author_not_checked" }]);
	});

	it("leaves a copy of a moved Project where it is", () => {
		recordPair(db);
		hold(db, TOMS);
		expectRefused(moveSide(MIA, TOMS, "new"));
	});

	it("is refused for an old ID whose stored origin is another device", () => {
		hold(db, "memory-without-a-creator");
		expectRefused(change(MIA, "memory-without-a-creator", { payload: text(MIA) }));
	});

	it("isn't listed when only its version is newer", () => {
		hold(db, TOMS);
		const held = db.prepare("SELECT * FROM memory_items").get() as Record<string, unknown>;
		const metadata = { ...JSON.parse(String(held.metadata_json)), clock_device_id: MIA };
		const same = { ...held, metadata_json: metadata, rev: 5 };
		expectRefused(change(MIA, TOMS, { payload: same }));
		expect(listed()).toEqual([]);
		receive(db, MIA, [change(MIA, TOMS, { clock_rev: 6, payload: { ...same, facts: ["x"] } })]);
		expect(listed()).toHaveLength(1);
	});

	it("is listed when only the placement it names is another one", () => {
		hold(db, TOMS);
		const held = db.prepare("SELECT * FROM memory_items").get() as Record<string, unknown>;
		const [here, other] = ["1", "2"].map((n) => `${n.repeat(8)}-0000-4000-8000-000000000000`);
		storePlacementId(db, Number(held.id), here ?? null);
		const same = { ...held, metadata_json: JSON.parse(String(held.metadata_json)) };
		const listedAfter = (rev: number, placement: object) => {
			const sent = change(MIA, TOMS, { clock_rev: rev, payload: { ...same, ...placement } });
			expect(receive(db, MIA, [sent])).toMatchObject({ applied: 0, refused: 1 });
			return listed();
		};
		expect(listedAfter(5, {})).toEqual([]);
		expect(listedAfter(6, { placement_id: here })).toEqual([]);
		expect(listedAfter(7, { placement_id: other })).toEqual([
			{ kind: "content", reason: "author_not_checked" },
		]);
	});

	it("doesn't stand in the way of what the author sends later", () => {
		hold(db, TOMS);
		const refused = change(MIA, TOMS, { clock_rev: 7, payload: text(TOM, { title: "Mia's" }) });
		receive(db, MIA, [refused]);
		expect(listed()).toHaveLength(1);

		const lower = change(TOM, TOMS, { clock_rev: 4, payload: text(TOM, { title: "Tom's" }) });
		expect(receive(db, TOM, [lower])).toMatchObject({ applied: 1 });
		expect(live(TOMS)).toEqual([{ title: "Tom's", scope_id: SPACE }]);

		const own = { ...refused, device_id: TOM, clock_device_id: TOM };
		expect(receive(db, TOM, [own])).toMatchObject({ applied: 1 });
		const deletion = change(TOM, TOMS, { op_type: "delete", clock_rev: 8 });
		expect(receive(db, TOM, [deletion])).toMatchObject({ applied: 1 });
		expect(live(TOMS)).toEqual([]);
	});

	it("leaves the list when that sender later delivers the memory with evidence", () => {
		const id = "memory-without-a-creator";
		receive(db, MIA, [change(MIA, id, { payload: text(TOM) })]);
		expect(listed()).toHaveLength(1);
		receive(db, MIA, [change(MIA, id, { clock_rev: 6, payload: text(MIA) })]);
		expect(live(id)).toHaveLength(1);
		expect(listed()).toEqual([]);
	});
});

it("lists a refused change under the Space it names when the request named none", () => {
	hold(db, TOMS, { scope_id: BOUNDARY });
	const spaces = () =>
		readUnappliedChanges(db, { visibleScopeIds: () => [SPACE, BOUNDARY] }).entries.map(
			(entry) => entry.space_id,
		);
	receive(db, MIA, [change(MIA, TOMS, { payload: text(TOM) })], { unappliedStream: undefined });
	expect(spaces()).toEqual([SPACE]);
	const invented = change(MIA, idFrom(TOM, 2), { payload: text(TOM), scope_id: "invented" });
	receive(db, MIA, [invented], { unappliedStream: undefined });
	expect(spaces()).toEqual([SPACE]);
});

it("lets no device count as this person's own while their Identity here is unclear", () => {
	const person = { db, actorId: "ada" } as unknown as MemoryStore;
	const addLocal = db.prepare(`INSERT INTO actors(actor_id, display_name, is_local, status,
		created_at, updated_at) VALUES (?, 'Ada', 1, 'active', '2026-01-01', '2026-01-01')`);
	addLocal.run("ada");
	assign(person, MIA);
	expect(confirm(person, MIA, FINGERPRINT)).toBe(true);
	const forwarded = (digit: number) => change(MIA, idFrom(SELF, digit), { payload: text(SELF) });
	expect(receive(db, MIA, [forwarded(1)])).not.toHaveProperty("refused");
	addLocal.run("ada-again");
	expect(receive(db, MIA, [forwarded(2)])).toMatchObject({ applied: 0, refused: 1 });
});

describe("a version that is here already, passed on by another device", () => {
	const TOMS_NAMES = { actor_id: "person:tom", actor_display_name: "Tom" };
	const NO_NAMES = { actor_id: null, actor_display_name: null };
	const NAMED = { clock_device_id: TOM, ...TOMS_NAMES, import_metadata: TOMS_NAMES };
	const UNNAMED = { clock_device_id: TOM, import_metadata: {} };
	/** The version of the held copy. */
	const HELD = {
		clock_rev: 3,
		clock_updated_at: "2026-12-03T00:00:00.000Z",
		clock_device_id: TOM,
	};
	const OTHER_VERSIONS: Array<[string, Partial<ReplicationOp>]> = [
		["later", { clock_rev: 4 }],
		["earlier", { clock_rev: 2 }],
		["written at another time", { clock_updated_at: "2026-12-03T00:00:01.000Z" }],
		["written by another device", { clock_device_id: MIA }],
	];

	/** What Mia's device sends when it holds the same version with these other fields. */
	function passedOn(sent: Record<string, unknown>, version: Partial<ReplicationOp> = {}) {
		const held = db.prepare("SELECT * FROM memory_items").get() as Record<string, unknown>;
		const metadata_json = JSON.parse(String(held.metadata_json));
		return change(MIA, TOMS, {
			...{ ...HELD, ...version },
			payload: { ...held, metadata_json, ...sent },
		});
	}

	/** Refused and counted either way. Only the list tells them apart. */
	function expectListed(op: ReplicationOp, entries: number): void {
		expect(receive(db, MIA, [op])).toMatchObject({ applied: 0, refused: 1, errors: [] });
		expect(totalRefused()).toBe(1);
		expect(listed()).toHaveLength(entries);
	}

	const REPEATS: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
		["lacks tags that this device derived", { tags_text: "discovery" }, { tags_text: "" }],
		["has tags that its sender derived", { tags_text: "" }, { tags_text: "discovery" }],
		["lacks the names", TOMS_NAMES, NO_NAMES],
		["lacks one of the names", TOMS_NAMES, { actor_id: null }],
		["has a name where none is held", NO_NAMES, TOMS_NAMES],
		[
			"has names in the metadata where none are held",
			{ metadata_json: JSON.stringify(UNNAMED) },
			{ metadata_json: NAMED },
		],
		[
			"lacks the names in the metadata",
			{ metadata_json: JSON.stringify(NAMED) },
			{ metadata_json: UNNAMED },
		],
		[
			"lacks all of these",
			{ ...TOMS_NAMES, tags_text: "discovery", metadata_json: JSON.stringify(NAMED) },
			{ ...NO_NAMES, tags_text: "", metadata_json: UNNAMED },
		],
	];

	it.each(REPEATS)("isn't listed when it %s", (_, held, sent) => {
		hold(db, TOMS, held);
		expectListed(passedOn(sent), 0);
	});

	it.each(
		REPEATS.flatMap(([what, ...row]) => OTHER_VERSIONS.map((v) => [what, ...v, ...row] as const)),
	)("is listed when it %s and is %s", (_, __, version, held, sent) => {
		hold(db, TOMS, held);
		expectListed(passedOn(sent, version), 1);
	});

	it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
		["lacks tags that somebody set", { tags_text: "relay" }, { tags_text: "" }],
		["has tags that somebody set", { tags_text: "" }, { tags_text: "relay" }],
		["has other tags", { tags_text: "discovery" }, { tags_text: "discovery relay" }],
		["names another person", TOMS_NAMES, { ...TOMS_NAMES, actor_id: "person:mia" }],
		["has another name", TOMS_NAMES, { actor_id: null, actor_display_name: "Mia" }],
		[
			"has another name in the metadata",
			{ metadata_json: JSON.stringify(NAMED) },
			{ metadata_json: { ...UNNAMED, actor_display_name: "Mia" } },
		],
		["has other text without the names", TOMS_NAMES, { ...NO_NAMES, body_text: "Other" }],
		["has other text without the tags", { tags_text: "discovery" }, { tags_text: "", title: "x" }],
		["names another device", {}, { origin_device_id: MIA }],
		[
			"has a list that gives no tags",
			{ tags_text: "discovery" },
			{ tags_text: "", concepts: [{ toString: null }] },
		],
	])("is listed when it %s", (_, held, sent) => {
		hold(db, TOMS, held);
		expectListed(passedOn(sent), 1);
	});

	it("is listed when it is in another Space", () => {
		hold(db, TOMS, { ...TOMS_NAMES, scope_id: BOUNDARY });
		expectListed(passedOn({ ...NO_NAMES, scope_id: SPACE }), 1);
	});

	it("is listed when two copies are here", () => {
		hold(db, TOMS, TOMS_NAMES);
		hold(db, TOMS, { ...TOMS_NAMES, visibility: "private" });
		expectListed(passedOn(NO_NAMES), 1);
	});

	it("isn't listed when a new device sends what it got from the author", async () => {
		const sent = [
			change(TOM, TOMS, { payload: text(TOM, { ...TOMS_NAMES, metadata_json: NAMED }) }),
			change(TOM, idFrom(TOM, 2), { payload: text(TOM, { ...TOMS_NAMES, concepts: ["Sync"] }) }),
		];
		check.on = false;
		expect(receive(db, TOM, sent)).toMatchObject({ applied: 2 });
		check.on = true;
		const other = await openCheckedStore();
		expect(receive(other, TOM, sent)).toMatchObject({ applied: 2 });
		const rows = other.prepare("SELECT * FROM memory_items").all() as Record<string, unknown>[];
		other.close();
		const again = rows.map((row) => {
			const metadata_json = JSON.parse(String(row.metadata_json));
			return change(MIA, String(row.import_key), {
				...{ clock_rev: Number(row.rev), clock_updated_at: String(row.updated_at) },
				...{ clock_device_id: metadata_json.clock_device_id },
				payload: { ...row, metadata_json, concepts: JSON.parse(String(row.concepts)) },
			});
		});
		expect(receive(db, MIA, again)).toMatchObject({ applied: 0, refused: 2 });
		expect(listed()).toEqual([]);
	});
});

describe("a change with evidence", () => {
	it.each([
		["new text", () => [change(TOM, TOMS, { payload: text(TOM) })]],
		["a move", () => [moveSide(TOM, TOMS, "old"), moveSide(TOM, TOMS, "new")]],
		["a deletion", () => [change(TOM, TOMS, { op_type: "delete" })]],
		["an older version", () => [change(TOM, TOMS, { clock_rev: 2, payload: text(TOM) })]],
		["a losing deletion", () => [change(TOM, TOMS, { op_type: "delete", clock_rev: 2 })]],
		["a move that can't be read", () => [moveSide(TOM, TOMS, "new", { payload: { side: "x" } })]],
	])("is applied as without the check: %s", (_, ops) => {
		recordPair(db);
		hold(db, TOMS);
		expectAsWithoutCheck(TOM, ops());
	});
});

/** Mia's deletion that loses to the held copy. */
const older = (scope_id: string) =>
	change(MIA, TOMS, { op_type: "delete", clock_rev: 2, scope_id });

/** Mia's move that loses to the held copy, and would still take that copy along. */
const olderMove = (id = TOMS) => moveSide(MIA, id, "old", { clock_rev: 2 });

describe("a removal that the author didn't send", () => {
	const notice = (id: string) =>
		change(MIA, id, {
			op_type: "access_cleanup",
			payload: { cleanup_scope_id: SPACE, target_peer_device_id: SELF },
		});

	it.each([
		["a newer deletion", () => change(MIA, TOMS, { op_type: "delete" })],
		["an older deletion", () => change(MIA, TOMS, { op_type: "delete", clock_rev: 2 })],
		["a move out", () => moveSide(MIA, TOMS, "old")],
		["an older move out", () => moveSide(MIA, TOMS, "old", { clock_rev: 2 })],
		["a cleanup notice", () => notice(TOMS)],
	])("does what it did before: %s", (_, op) => {
		hold(db, TOMS);
		expectAsWithoutCheck(MIA, [op()]);
	});

	it("still deletes the copy", () => {
		hold(db, TOMS);
		expect(receive(db, MIA, [change(MIA, TOMS, { op_type: "delete" })]).applied).toBe(1);
		expect(live(TOMS)).toEqual([]);
	});

	it.each([
		["a newer deletion", SPACE, () => change(MIA, TOMS, { op_type: "delete" })],
		["an older deletion of a moved copy", BOUNDARY, () => older(BOUNDARY)],
		["an older deletion of a copy that hasn't moved", SPACE, () => older(BOUNDARY)],
		["a move out of a moved copy", BOUNDARY, () => moveSide(MIA, TOMS, "old")],
	])("does what it did before in a moved Project: %s", (_, scope_id, op) => {
		recordPair(db);
		holdAsMias({ scope_id });
		expectAsWithoutCheck(MIA, [op()]);
	});

	it.each([
		["a move out", () => moveSide(MIA, TOMS, "old"), "move_old"],
		["an older move out", () => moveSide(MIA, TOMS, "old", { clock_rev: 2 }), "move_old"],
	])("does nothing where it would file the live copy elsewhere: %s", (_, op, kind) => {
		recordPair(db);
		holdAsMias();
		expectRefused(op());
		expect(live(TOMS)).toEqual([{ title: "Held title", scope_id: SPACE }]);
		expect(listed()).toEqual([{ kind, reason: "author_not_checked" }]);
	});
});

describe("a removal in a moved Project", () => {
	describe("from the author under a key that nobody approved", () => {
		beforeEach(() => {
			recordPair(db);
			db.transaction(() =>
				verifyAuthenticatedMemorySource(db, { entityId: MIAS, verifiedPeerDeviceId: MIA }),
			)();
			db.prepare(`INSERT INTO memory_author_keys(device_id, public_key, fingerprint, source, accepted_at)
				VALUES (?, 'earlier', 'earlier', 'paired', '2026-01-01')`).run(MIA);
			hold(db, MIAS, { origin_device_id: MIA });
		});

		it("refuses new text", () => {
			expect(receive(db, MIA, [behind()])).toMatchObject({ applied: 0, refused: 1 });
			expect(refusals(db)).toMatchObject([{ id: MIAS, reason: "key_not_approved" }]);
		});

		it("still deletes both copies of a moved memory", () => {
			hold(db, MIAS, { origin_device_id: MIA, scope_id: BOUNDARY });
			expectAsWithoutCheck(MIA, [change(MIA, MIAS, { op_type: "delete" })]);
			expect(live(MIAS)).toEqual([]);
		});

		it("still removes what a recorded deletion covers, by a move out", () => {
			retainPersonMoveDelete(db, {
				key: MIAS,
				scopeId: SPACE,
				author: MIA,
				clock: [4, "2026-12-04T00:00:00.000Z", MIA],
				verified: true,
			});
			expectAsWithoutCheck(MIA, [moveSide(MIA, MIAS, "old", { clock_rev: 2 })]);
			expect(live(MIAS)).toEqual([]);
		});
	});

	describe("while the copy's Space is a selected source", () => {
		const next = () =>
			change(MIA, MIAS, { payload: text(MIA, { scope_id: BOUNDARY }), scope_id: BOUNDARY });

		it("pauses nothing, though filing the copy elsewhere would", () => {
			recordPair(db);
			holdAsMias();
			const legacySourceInbound = { scopeIds: new Set([SPACE]), scopeId: BOUNDARY };
			const ops = [olderMove(), next()];
			check.on = false;
			expect(() => receive(db, MIA, ops, { legacySourceInbound })).toThrow("transfer_paused");
			check.on = true;
			expect(receive(db, MIA, ops, { legacySourceInbound })).toMatchObject({
				applied: 1,
				errors: [],
				refused: 1,
			});
		});

		it("pauses nothing when only an earlier change of the batch brought it to that", () => {
			recordPair(db);
			recordUnmovedSource(db);
			const id = "memory-without-a-creator";
			const legacySourceInbound = {
				scopeIds: new Set([SPACE]),
				scopeId: SPACE,
				admission: { sourceScopeId: SPACE, generation: 0 },
			};
			const first = change(MIA, id, { payload: text(MIA) });
			// A removal that an earlier release wrote for a move. It files the copy elsewhere too.
			const late = change(MIA, id, {
				...{ op_type: "delete", clock_rev: 2, scope_id: BOUNDARY },
				op_id: "~scope-reassign:late",
			});
			const ops = [first, late, next()];
			check.on = false;
			expect(() => receive(db, MIA, ops, { legacySourceInbound })).toThrow("transfer_paused");
			check.on = true;
			expect(receive(db, MIA, ops, { legacySourceInbound })).toMatchObject({
				applied: 2,
				skipped: 0,
				errors: [],
				refused: 1,
			});
		});
	});

	it("doesn't hold the batch for a sender who may not write where the copy is", async () => {
		db.close();
		db = await openCheckedStore({ miaIsIn: [BOUNDARY] });
		recordPair(db);
		holdAsMias();
		const next = change(MIA, MIAS, {
			payload: text(MIA, { scope_id: BOUNDARY }),
			scope_id: BOUNDARY,
		});
		check.on = false;
		expect(receive(db, MIA, [olderMove(), next])).toMatchObject({ applied: 0, rejected: 1 });
		check.on = true;
		expect(receive(db, MIA, [olderMove(), next])).toMatchObject({
			applied: 1,
			rejected: 0,
			refused: 1,
		});
	});

	it("isn't recorded when the batch applied the same change before", () => {
		recordPair(db);
		const id = "memory-without-a-creator";
		const deletion = change(MIA, id, { op_type: "delete", clock_rev: 2, scope_id: BOUNDARY });
		const ops = [deletion, change(MIA, id, { payload: text(MIA) }), { ...deletion }];
		expect(receive(db, MIA, ops)).not.toHaveProperty("refused");
		expect(totalRefused()).toBeNull();
		expect(live(id)).toEqual([{ title: "New title", scope_id: SPACE }]);
	});

	it("does nothing when an earlier change in the batch makes it file the copy elsewhere", () => {
		recordPair(db);
		// Nothing shows who created this memory, so Mia's text is hers by her own claim.
		const id = "memory-without-a-creator";
		const first = change(MIA, id, { payload: text(MIA) });
		const late = olderMove(id);
		const ops = [first, late, behind()];
		expect(receive(db, MIA, ops)).toMatchObject({ applied: 2, skipped: 0, errors: [], refused: 1 });
		expect(live(id)).toEqual([{ title: "New title", scope_id: SPACE }]);
		expect(live(MIAS)).toHaveLength(1);
		expect(refusals(db)).toEqual([{ peer: MIA, id, reason: "creator_unknown", times: 1 }]);
		const stored = db.prepare("SELECT op_id FROM replication_ops").pluck().all();
		expect(stored).not.toContain(late.op_id);
		expect(db.prepare("SELECT COUNT(*) FROM memory_tombstones").pluck().get()).toBe(0);
	});
});

describe("a change whose evidence depends on an earlier change of the batch", () => {
	const OLD_ID = "memory-without-a-creator";
	const updates = () => [
		change(MIA, OLD_ID, { payload: text(MIA) }),
		change(MIA, OLD_ID, { payload: text(MIA, { title: "Newest title" }), clock_rev: 6 }),
	];
	const stored = () =>
		db.prepare("SELECT title FROM memory_items WHERE import_key = ?").pluck().all(OLD_ID);

	it("is decided by what is stored when its turn comes", () => {
		// Something else in the same transaction gives the memory to Tom after the first change.
		db.exec(`CREATE TEMP TRIGGER give AFTER INSERT ON replication_ops
			BEGIN UPDATE memory_items SET origin_device_id = '${TOM}' WHERE import_key = '${OLD_ID}'; END`);
		const ops = [...updates(), behind()];
		expect(receive(db, MIA, ops)).toMatchObject({ applied: 2, errors: [], refused: 1 });
		expect(stored()).toEqual(["New title"]);
		expect(refusals(db)).toEqual([{ peer: MIA, id: OLD_ID, reason: "not_from_creator", times: 1 }]);
	});

	it("isn't kept for later when only the earlier change names an origin", () => {
		const [first] = updates();
		const next = change(MIA, OLD_ID, {
			payload: text("", { title: "Newest title" }),
			clock_rev: 6,
		});
		expect(receive(db, MIA, [first as ReplicationOp, next])).toMatchObject({
			applied: 1,
			refused: 1,
		});
		expect(stored()).toEqual(["New title"]);
		// With the origin stored, the same change counts as Mia's.
		expect(receive(db, MIA, [next])).toMatchObject({ applied: 1 });
		expect(stored()).toEqual(["Newest title"]);
	});

	it("applies while the earlier change leaves the evidence as it is", () => {
		expect(receive(db, MIA, updates())).toMatchObject({ applied: 2, errors: [] });
		expect(stored()).toEqual(["Newest title"]);
		expect(refusals(db)).toEqual([]);
	});
});

describe("a change without evidence that can't be read", () => {
	const unprintable = { toString: "x" };

	it.each([
		["a move without a side", () => moveSide(MIA, TOMS, "new", { payload: { side: "x" } })],
		["a move of another version", () => moveSide(MIA, TOMS, "old", { payload: { revision: 9 } })],
		["a visibility", () => moveSide(MIA, TOMS, "old", { payload: { visibility: unprintable } })],
		["a version", () => change(MIA, TOMS, { op_type: "delete", clock_rev: "5" as never })],
		["a time", () => change(MIA, TOMS, { op_type: "delete", clock_updated_at: 5 as never })],
		["a change ID", () => change(MIA, TOMS, { op_type: "delete", op_id: {} as never })],
		["a payload", () => change(MIA, TOMS, { op_type: "delete", payload_json: 7 as never })],
	])("changes nothing, whatever is unreadable: %s", (_, op) => {
		recordPair(db);
		hold(db, TOMS);
		const before = everything(db);
		const result = receive(db, MIA, [op(), behind()]);
		expect(result).toMatchObject({ applied: 1, skipped: 0, rejected: 0, errors: [], refused: 1 });
		expect(listed()).toEqual([expect.objectContaining({ reason: "unreadable" })]);
		expect(live(TOMS)).toEqual([{ title: "Held title", scope_id: SPACE }]);
		expect(everything(db).memory_tombstones).toEqual(before.memory_tombstones);
		expect(totalRefused()).toBe(1);
	});

	it.each([
		["a title", { title: unprintable }],
		["a name", { actor_display_name: unprintable }],
	])("is refused and listed when its text has %s that can't be read", (_, fields) => {
		hold(db, TOMS);
		const op = change(MIA, TOMS, { payload: text(TOM, fields) });
		expect(receive(db, MIA, [op, behind()])).toMatchObject({ applied: 1, errors: [], refused: 1 });
		expect(listed()).toHaveLength(1);
		expect(totalRefused()).toBe(1);
	});

	it("doesn't stop the batch when a field is nested too deep to be written as text", () => {
		const nested = JSON.parse(`${"[".repeat(100_000)}${"]".repeat(100_000)}`);
		const op = change(MIA, TOMS, { op_type: "delete", op_id: nested });
		expect(receive(db, MIA, [op, behind()])).toMatchObject({ applied: 1, errors: [], refused: 1 });
		expect(listed()).toEqual([expect.objectContaining({ reason: "unreadable" })]);
		expect(totalRefused()).toBe(1);
	});

	it("is refused when even its memory ID isn't text", () => {
		const op = change(MIA, { a: 1 } as never, { payload: text(TOM) });
		expect(receive(db, MIA, [op, behind()])).toMatchObject({ applied: 1, errors: [], refused: 1 });
		expect(totalRefused()).toBe(1);
	});

	it("reads an empty list as no visibility, and decides about the move", () => {
		recordPair(db);
		holdAsMias();
		expectRefused(moveSide(MIA, TOMS, "old", { payload: { visibility: [] } }));
	});
});

describe("a change that sync skips anyway", () => {
	function expectSkippedSilently(op: ReplicationOp): void {
		const before = everything(db);
		const result = receive(db, MIA, [op, behind()]);
		expect(result).toMatchObject({ applied: 1, errors: [], rejected: 0 });
		expect(result).not.toHaveProperty("refused");
		expect(everything(db).memory_items?.slice(0, -1)).toEqual(before.memory_items);
		expect(totalRefused()).toBeNull();
		expect(listed()).toEqual([]);
	}

	it("isn't recorded when it was applied before", () => {
		const op = change(MIA, TOMS, { payload: text(TOM) });
		db.prepare(`INSERT INTO replication_ops(op_id, entity_type, entity_id, op_type, clock_rev,
				clock_updated_at, clock_device_id, device_id, created_at)
			VALUES (@op_id, @entity_type, @entity_id, @op_type, @clock_rev, @clock_updated_at,
				@clock_device_id, @device_id, @created_at)`).run(op);
		expectSkippedSilently(op);
	});

	it("isn't recorded when this device wrote it", () => {
		expectSkippedSilently(change(SELF, idFrom(SELF), { payload: text(SELF) }));
	});

	it("isn't recorded when the memory was retired here", () => {
		const input = { entityId: TOMS, sourceDeviceId: TOM, retiredScopeId: SPACE };
		db.transaction(() =>
			recordMemoryScopeRetirement(db, input, { authenticatedSourceDeviceId: TOM, now: "now" }),
		)();
		expectSkippedSilently(change(MIA, TOMS, { payload: text(TOM) }));
	});

	it("isn't recorded when this device withdrew from the Space", () => {
		recordProjectScopeWithdrawal(db, {
			scopeId: BOUNDARY,
			canonicalProjectIdentity: "project",
			groupId: "group-1",
			now: "2026-12-01T00:00:00.000Z",
		});
		expectSkippedSilently(change(MIA, TOMS, { payload: text(TOM), scope_id: BOUNDARY }));
	});
});

describe("the sender", () => {
	const ops = () => [change(MIA, TOMS, { payload: text(TOM) }), behind()];

	function expectBatchRejected(options: Parameters<typeof receive>[3]): void {
		const before = { ...everything(db), sync_scope_rejections: [] };
		const result = receive(db, MIA, ops(), options);
		expect(result).toMatchObject({ applied: 0, rejected: 2 });
		expect(result).not.toHaveProperty("refused");
		expect({ ...everything(db), sync_scope_rejections: [] }).toEqual(before);
		expect(totalRefused()).toBeNull();
		expect(listed()).toEqual([]);
	}

	it("must still have the pairing that the exchange started under", () => {
		expectBatchRejected({ admittedPairing: "an earlier pairing" });
	});

	it("must still have the key that the exchange started under", () => {
		const inboundScopeValidation = { peerDeviceId: MIA, pinnedFingerprint: "another key" };
		expectBatchRejected({ inboundScopeValidation });
	});

	it.each([
		["the pairing", { admittedPairing: undefined }],
		["the key", { inboundScopeValidation: { peerDeviceId: MIA } }],
		["the peer", { activityPeerDeviceId: undefined, inboundScopeValidation: undefined }],
	])("must be handed over by the caller: %s", (_, options) => {
		expectBatchRejected(options);
	});

	it("is recorded as a failed receive, as for any rejected batch", () => {
		receive(db, MIA, ops(), { admittedPairing: "an earlier pairing" });
		const failures = db
			.prepare("SELECT error_code FROM sync_transfer_observations WHERE peer_device_id = ?")
			.pluck()
			.all(MIA);
		expect(failures).toEqual(["scope_rejected"]);
	});
});

describe("where the check is made", () => {
	/** Records each field of an item that is read while no transaction is open. */
	function watched(op: ReplicationOp, early: string[]): ReplicationOp {
		return new Proxy(op, {
			get(target, field, receiver) {
				if (!db.inTransaction) early.push(String(field));
				return Reflect.get(target, field, receiver);
			},
		});
	}

	it.each([
		["without a selected source", () => ({})],
		[
			"with one",
			() => ({ legacySourceInbound: { scopeIds: new Set([SPACE]), scopeId: BOUNDARY } }),
		],
	])("is before anything reads an item, %s", (_, options) => {
		const early: string[] = [];
		// Its Space is the selected source, so reading it any further would pause the whole batch.
		const refused = watched(change(MIA, TOMS, { payload: text(TOM) }), early);
		const next = watched(
			change(MIA, MIAS, { payload: text(MIA, { scope_id: BOUNDARY }), scope_id: BOUNDARY }),
			early,
		);
		const result = receive(db, MIA, [refused, next], options());
		expect(early).toEqual([]);
		expect(result).toMatchObject({ applied: 1, errors: [], refused: 1 });
	});

	it("takes a refused change out of the window that a selected source checks", () => {
		const refused = change(MIA, TOMS, { payload: text(TOM) });
		const next = change(MIA, MIAS, {
			payload: text(MIA, { scope_id: BOUNDARY }),
			scope_id: BOUNDARY,
		});
		const selected = { scopeIds: new Set([SPACE]), scopeId: BOUNDARY };
		const window = (originalOps: ReplicationOp[]) => ({
			legacySourceInbound: { ...selected, originalOps },
		});
		expect(receive(db, MIA, [next], window([refused, next]))).toMatchObject({
			applied: 1,
		});
		// It wouldn't have been applied anyway.
		expect(refusals(db)).toEqual([]);
		// A change with evidence stays in that window, also when it isn't among those to apply.
		const own = change(MIA, idFrom(MIA, 8), { payload: text(MIA) });
		expect(() => receive(db, MIA, [next], window([own, next]))).toThrow();
	});
});

it("refuses nothing while it is off", () => {
	check.on = false;
	hold(db, TOMS);
	expect(applyReplicationOps(db, [change(MIA, TOMS, { payload: text(TOM) })], SELF)).toMatchObject({
		applied: 1,
	});
	expect(totalRefused()).toBeNull();
});
