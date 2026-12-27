import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyCoordinatorFreeOps } from "./coordinator-free-lane.js";
import { assignIdentityDeviceInTransaction } from "./identity-device-assignment.js";
import {
	BOUNDARY,
	change,
	type Db,
	evidenceFor,
	FINGERPRINT,
	hold,
	idFrom,
	MIA,
	moveSide,
	openCheckedStore,
	pairingOf,
	receive,
	refusals,
	SELF,
	SPACE,
	START,
	TOM,
	text,
} from "./memory-author-check-test-fixtures.js";
import { assign, confirm, recordBinding } from "./memory-author-test-fixtures.js";
import { ensureScopeBackfillScopes } from "./scope-backfill.js";
import { keptPersonNow } from "./sent-memory-person-test-fixtures.js";
import type { MemoryStore } from "./store.js";
import { applyBootstrapSnapshot, mergeBootstrapSnapshot } from "./sync-bootstrap.js";
import { setSyncResetState } from "./sync-replication.js";
import type { ReplicationOp, SyncResetRequired } from "./types.js";

/* Whose name and device are stored with a memory that arrives. Ada uses this device. */

const check = vi.hoisted(() => ({ on: true }));
vi.mock("./memory-author-switch.js", () => ({
	get MEMORY_AUTHOR_CHECK_ENABLED() {
		return check.on;
	},
}));

const MIAS = idFrom(MIA);
const OLD_ID = "memory-without-a-creator";
const LANE = "local-default";
const RESET = { generation: 1, snapshot_id: "snapshot-1", baseline_cursor: null };

/** What a sender can say about who wrote a memory, in every place that a reader looks at. */
const NAMES = { actor_id: "ada", actor_display_name: "Ada", origin_device_id: SELF };
const CLAIMS = {
	...NAMES,
	metadata_json: { ...NAMES, note: "kept", import_metadata: { ...NAMES, source: "kept" } },
};

let db: Db;

beforeEach(() => start());

async function start({ on = true } = {}): Promise<void> {
	check.on = on;
	db = await openCheckedStore();
	setSyncResetState(db, RESET, SPACE);
	addPerson("ada", "Ada", { local: true });
	addPerson("mia", "Mia");
}

afterEach(() => {
	vi.restoreAllMocks();
	db.close();
});

function addPerson(id: string, name: string, { local = false, status = "active" } = {}): void {
	db.prepare(`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?)`).run(id, name, local ? 1 : 0, status, START, START);
}

const ada = () => ({ db, actorId: "ada" }) as unknown as MemoryStore;

/** Somebody assigned the device to this person in Devices. */
function assignTo(person: string, device = MIA): void {
	assign(ada(), device, person);
	recordBinding(db, device);
}

const confirmAsOwn = (...devices: string[]) => {
	for (const device of devices) {
		assign(ada(), device);
		confirm(ada(), device, FINGERPRINT);
	}
};

const upsert = (id: string, fields = {}, changes: Partial<ReplicationOp> = {}) =>
	change(MIA, id, { payload: text(MIA, fields), ...changes });

/** The names, device and metadata that the one live copy has. */
function stored(id: string) {
	const rows = db
		.prepare(`SELECT actor_id AS person, actor_display_name AS name, origin_device_id AS device,
			metadata_json FROM memory_items WHERE import_key = ? AND active = 1`)
		.all(id) as Array<{ metadata_json: string }>;
	expect(rows).toHaveLength(1);
	const [{ metadata_json, ...row } = { metadata_json: "" }] = rows;
	const { clock_device_id: _, ...metadata } = JSON.parse(metadata_json);
	return { ...row, metadata };
}

const NOBODY = { person: null, name: null };
const CLEANED = { note: "kept", import_metadata: { source: "kept" } };

const lane = (ops: ReplicationOp[]) =>
	applyCoordinatorFreeOps(db, ops, {
		localDeviceId: SELF,
		peerDeviceId: MIA,
		peerFingerprint: FINGERPRINT,
		pairingInstanceId: pairingOf(db, MIA),
	});

const LANE_FIELDS = Object.fromEntries(
	[
		"subtitle narrative facts concepts files_read files_modified deleted_at workspace_id",
		"workspace_kind confidence origin_source trust_state",
	]
		.join(" ")
		.split(" ")
		.map((field) => [field, null]),
);

/** What a sync without a coordinator requires of a memory. */
const LANE_TEXT = {
	...LANE_FIELDS,
	...{ tags_text: "", created_at: START, updated_at: START, project: "lane", scope_id: LANE },
};

function snapshot(
	apply: typeof applyBootstrapSnapshot | typeof mergeBootstrapSnapshot,
	id: string,
	fields: object,
) {
	const item = { ...upsert(id, fields), op_type: "upsert" as const };
	const sender = { deviceId: MIA, fingerprint: FINGERPRINT, pairingInstanceId: pairingOf(db, MIA) };
	const reset = { ...RESET, reset_required: true, reason: "initial_bootstrap", scope_id: SPACE };
	return apply(db, MIA, [item], reset as SyncResetRequired, undefined, {
		authorCheck: { localDeviceId: SELF, sender },
	});
}

describe.each([
	["a change", (id: string, fields: object) => receive(db, MIA, [upsert(id, fields)])],
	[
		"a change to a memory held here",
		(id: string, fields: object) => {
			hold(db, id, { ...NAMES, origin_device_id: MIA });
			return receive(db, MIA, [upsert(id, fields)]);
		},
	],
	[
		"a move from another Space",
		(id: string, fields: object) => {
			const moved = text(MIA, { ...fields, scope_id: BOUNDARY });
			return receive(db, MIA, [moveSide(MIA, id, "new", { payload: moved })]);
		},
	],
	[
		"a first snapshot",
		(id: string, fields: object) => snapshot(applyBootstrapSnapshot, id, fields),
	],
	[
		"a merged snapshot",
		(id: string, fields: object) => snapshot(mergeBootstrapSnapshot, id, fields),
	],
	[
		"a sync without a coordinator",
		(id: string, fields: object) => {
			const all = { ...LANE_TEXT, ...fields, origin_device_id: MIA };
			return lane([upsert(id, all, { scope_id: LANE })]);
		},
	],
])("%s", (_, arrive) => {
	it("stores no name that nobody confirmed here", () => {
		expect(arrive(MIAS, CLAIMS)).toMatchObject({ applied: 1 });
		expect(stored(MIAS)).toEqual({ ...NOBODY, device: MIA, metadata: CLEANED });
		expect(evidenceFor(db, MIAS)).toMatchObject({ creatorDeviceId: MIA });
	});

	it.each([{}, { actor_id: "" }, { actor_id: null }, { actor_id: 5 }, { metadata_json: {} }])(
		"keeps the person IDs that would be stored without the check, with %j",
		async (changes) => {
			const sent = { ...CLAIMS, ...changes };
			const idOf = () =>
				db.prepare("SELECT id FROM memory_items WHERE active = 1").pluck().get() as number;
			arrive(MIAS, sent);
			const kept = keptPersonNow(db, idOf());
			db.close();
			await start({ on: false });
			arrive(MIAS, sent);
			const row = db
				.prepare(`SELECT actor_id AS actorId, metadata_json ->> 'actor_id' AS metadataActorId
					FROM memory_items WHERE id = ?`)
				.get(idOf());
			expect(kept ?? { actorId: null, metadataActorId: null }).toEqual(row);
		},
	);

	it("stores no name from an earlier import, however often the memory was imported", () => {
		const second = { ...NAMES, level: 2, import_metadata: { ...NAMES, level: 3 } };
		const metadata_json = { ...NAMES, import_metadata: { ...NAMES, import_metadata: second } };
		expect(arrive(MIAS, { ...CLAIMS, metadata_json })).toMatchObject({ applied: 1 });
		expect(stored(MIAS).metadata).toEqual({
			import_metadata: { import_metadata: { level: 2, import_metadata: { level: 3 } } },
		});
	});

	it.each([
		[
			"an object",
			JSON.stringify({ ...NAMES, source: "kept" }),
			{ import_metadata: { source: "kept" } },
		],
		["a list", JSON.stringify([NAMES]), {}],
		["text", "Ada", {}],
	])(
		"reads %s that was imported as text, and stores no name from it",
		(_, import_metadata, left) => {
			expect(arrive(MIAS, { ...CLAIMS, metadata_json: { import_metadata } })).toMatchObject({
				applied: 1,
			});
			expect(stored(MIAS).metadata).toEqual(left);
		},
	);

	it("stores a key once that the sender wrote twice", () => {
		const write = JSON.stringify;
		const twice = (value: unknown) => write(value).replaceAll('"first"', '"note"');
		vi.spyOn(JSON, "stringify").mockImplementation(twice);
		const metadata_json = { first: "1", note: "2" };
		expect(arrive(MIAS, { ...CLAIMS, metadata_json })).toMatchObject({ applied: 1 });
		const raw = db.prepare("SELECT metadata_json FROM memory_items WHERE active = 1").pluck().get();
		expect(String(raw).match(/"note":"."/g)).toEqual(['"note":"2"']);
	});

	it("stores the person that somebody assigned the device to", () => {
		assignTo("mia");
		expect(arrive(MIAS, CLAIMS)).toMatchObject({ applied: 1 });
		expect(stored(MIAS)).toMatchObject({ person: "mia", name: "Mia", device: MIA });
	});
});

describe("the person", () => {
	const person = () => {
		receive(db, MIA, [upsert(MIAS, CLAIMS)]);
		const { person, name } = stored(MIAS) as unknown as { person: string; name: string };
		return { person, name };
	};

	it.each(["coordinator_enrollment", "team_invite", "reviewed_team_setup", "recipient_invite"])(
		"isn't taken from an assignment with the source %s",
		(source) => {
			assignTo("mia");
			db.prepare("UPDATE identity_devices SET provenance = ?").run(source);
			expect(person()).toEqual(NOBODY);
		},
	);

	it("isn't taken from an assignment that ended", () => {
		assignTo("mia");
		db.exec("UPDATE identity_devices SET status = 'removed'");
		expect(person()).toEqual(NOBODY);
	});

	it("isn't taken from an assignment that something else changed after that", () => {
		const reassign = (identityId: string, targetIdentityId: string) =>
			db.transaction(() => {
				const version = db.prepare("SELECT assignment_version FROM identity_devices").pluck().get();
				assignIdentityDeviceInTransaction(db, {
					deviceId: MIA,
					targetIdentityId,
					expectation: { kind: "existing", identityId, assignmentVersion: Number(version) },
				});
			})();
		addPerson("tom", "Tom");
		assignTo("mia");
		reassign("mia", "tom");
		expect(person()).toEqual(NOBODY);
		reassign("tom", "mia");
		receive(db, MIA, [upsert(MIAS, { ...CLAIMS, title: "Later" }, { clock_rev: 6 })]);
		expect(stored(MIAS)).toMatchObject(NOBODY);
	});

	it("isn't taken from an Identity that was removed", () => {
		assignTo("mia");
		db.exec("UPDATE actors SET status = 'deactivated' WHERE actor_id = 'mia'");
		expect(person()).toEqual(NOBODY);
	});

	it("isn't taken from the pairing", () => {
		db.exec("UPDATE sync_peers SET actor_id = 'mia'");
		expect(person()).toEqual(NOBODY);
	});

	it("isn't Ada for a device assigned to her that she hasn't confirmed", () => {
		assignTo("ada");
		expect(person()).toEqual(NOBODY);
	});

	it("is Ada for a device that she confirmed as hers", () => {
		confirmAsOwn(MIA);
		expect(person()).toEqual({ person: "ada", name: "Ada" });
	});
});

describe("a memory from an own device", () => {
	beforeEach(() => confirmAsOwn(MIA, TOM));

	it("names the device that created it", () => {
		const id = idFrom(TOM);
		expect(receive(db, MIA, [upsert(id, CLAIMS)])).toMatchObject({ applied: 1 });
		expect(stored(id)).toMatchObject({ person: "ada", name: "Ada", device: TOM });
	});

	it("names this device when it was created here", () => {
		const id = idFrom(SELF);
		expect(receive(db, MIA, [upsert(id)])).toMatchObject({ applied: 1 });
		expect(stored(id)).toMatchObject({ person: "ada", name: "Ada", device: SELF });
	});
});

describe("a sync without a coordinator, from an own device", () => {
	beforeEach(() => confirmAsOwn(MIA, TOM));

	it("refuses a memory that another own device created, and applies the one behind it", () => {
		const fields = { ...LANE_TEXT, ...CLAIMS, origin_device_id: MIA };
		const toms = upsert(idFrom(TOM), fields, { scope_id: LANE });
		expect(lane([toms, upsert(MIAS, fields, { scope_id: LANE })])).toMatchObject({ applied: 1 });
		expect(db.prepare("SELECT import_key FROM memory_items").pluck().all()).toEqual([MIAS]);
		expect(refusals(db)).toMatchObject([{ id: idFrom(TOM), reason: "not_from_creator" }]);
		expect(db.prepare("SELECT reason FROM unapplied_changes").pluck().all()).toEqual([
			"author_not_checked",
		]);
	});
});

/*
 * While the check is off, sync holds an edit beside a second copy when the copies and the edit
 * don't name the same person and device. With it on, the copies say only what was checked here.
 */
it("keeps nobody when an update without a coordinator names nobody, as without the check", async () => {
	const update = (actor_id: string | null, clock_rev: number) =>
		lane([
			upsert(
				MIAS,
				{ ...LANE_TEXT, ...NAMES, origin_device_id: MIA, metadata_json: {}, actor_id },
				{ scope_id: LANE, clock_rev },
			),
		]);
	const personNow = () =>
		db.prepare("SELECT id, actor_id FROM memory_items").get() as { id: number; actor_id: string };
	update("tom", 4);
	expect(keptPersonNow(db, personNow().id)).toMatchObject({ actorId: "tom" });
	update(null, 5);
	expect(keptPersonNow(db, personNow().id)).toBeNull();
	db.close();
	await start({ on: false });
	update("tom", 4);
	update(null, 5);
	expect(personNow().actor_id).toBeNull();
});

describe("an edit beside a copy from before Spaces", () => {
	const REVIEW = "legacy-shared-review";

	/** What the copy in the Space says after a first text, an older second copy and an edit. */
	function edited(first: object, later: object, heldPerson: string | null) {
		ensureScopeBackfillScopes(db);
		receive(db, MIA, [upsert(MIAS, first)]);
		hold(db, MIAS, { scope_id: REVIEW, origin_device_id: MIA, actor_id: heldPerson });
		receive(db, MIA, [upsert(MIAS, { ...later, title: "Edited" }, { clock_rev: 6 })]);
		return db
			.prepare("SELECT title, actor_id AS person FROM memory_items WHERE scope_id = ?")
			.get(SPACE);
	}

	describe.each([
		["another person than the first text", { actor_id: "p1" }, { actor_id: "p2" }, null],
		["nobody, when the older copy names another person", { actor_id: "p1" }, {}, "p2"],
		["the same person without the spaces", { actor_id: " p1 " }, { actor_id: "p1" }, null],
		["the right device after a wrong one", { origin_device_id: TOM }, {}, null],
	])("that names %s", (_, first, later, heldPerson) => {
		it("is held while the check is off", () => {
			check.on = false;
			expect(edited(first, later, heldPerson)).toMatchObject({ title: "New title" });
		});

		it("applies while the check is on, and no person is stored", () => {
			expect(edited(first, later, heldPerson)).toEqual({ title: "Edited", person: null });
		});
	});
});

describe("an update", () => {
	it("corrects a name and a device that were stored before", () => {
		hold(db, MIAS, { ...NAMES, origin_device_id: TOM });
		receive(db, MIA, [upsert(MIAS)]);
		expect(stored(MIAS)).toEqual({ ...NOBODY, device: MIA, metadata: {} });
		expect(evidenceFor(db, MIAS)).toMatchObject({ creatorDeviceId: MIA });
	});

	it("replaces the device of a blank placeholder, so the next one is accepted too", () => {
		const blank = { active: 0, title: "", body_text: "", metadata_json: "{}" };
		hold(db, OLD_ID, { ...blank, origin_device_id: TOM });
		expect(receive(db, MIA, [upsert(OLD_ID)])).toMatchObject({ applied: 1 });
		expect(stored(OLD_ID)).toMatchObject({ device: MIA });
		const next = upsert(OLD_ID, { title: "Later" }, { clock_rev: 6 });
		expect(receive(db, MIA, [next])).toMatchObject({ applied: 1 });
	});

	it("doesn't touch the person or device of a copy that already has the right ones", () => {
		assignTo("mia");
		receive(db, MIA, [upsert(MIAS, CLAIMS)]);
		db.exec(`CREATE TABLE changes(field TEXT);
			CREATE TRIGGER watch AFTER UPDATE ON memory_items
			WHEN NEW.actor_id IS NOT OLD.actor_id OR NEW.origin_device_id IS NOT OLD.origin_device_id
			BEGIN INSERT INTO changes VALUES ('author'); END`);
		receive(db, MIA, [upsert(MIAS, { ...CLAIMS, title: "Later" }, { clock_rev: 6 })]);
		expect(db.prepare("SELECT title FROM memory_items").pluck().all()).toEqual(["Later"]);
		expect(db.prepare("SELECT * FROM changes").all()).toEqual([]);
	});

	it("stores what the sender says while the check is off", () => {
		check.on = false;
		receive(db, MIA, [upsert(MIAS, { ...CLAIMS, origin_device_id: MIA })]);
		const { metadata_json: metadata } = CLAIMS;
		expect(stored(MIAS)).toEqual({ person: "ada", name: "Ada", device: MIA, metadata });
	});
});

it("removes names from metadata that is nested too deep for SQLite", () => {
	let deep: unknown = "end";
	for (let level = 0; level < 1100; level++) deep = [deep];
	receive(db, MIA, [upsert(MIAS, { metadata_json: { ...NAMES, deep } })]);
	const metadata = db.prepare("SELECT metadata_json FROM memory_items").pluck().get();
	expect(Object.keys(JSON.parse(String(metadata))).sort()).toEqual(["clock_device_id", "deep"]);
});

it("drops what was imported too many times", () => {
	const chain = (levels: number): object =>
		levels === 0 ? { ...NAMES } : { ...NAMES, import_metadata: chain(levels - 1) };
	const levelsOf = (metadata: { import_metadata?: object }): number =>
		metadata.import_metadata ? 1 + levelsOf(metadata.import_metadata) : 0;
	for (const [id, sent] of [
		[MIAS, 100],
		[idFrom(MIA, 2), 101],
		[idFrom(MIA, 3), 1100],
	] as const) {
		receive(db, MIA, [upsert(id, { metadata_json: chain(sent) })]);
		const { metadata } = stored(id);
		expect(levelsOf(metadata)).toBe(100);
		expect(JSON.stringify(metadata)).not.toMatch(/actor|origin/);
	}
});

it("doesn't list a repeated memory only because its names weren't stored", () => {
	const complete = { ...CLAIMS, tags_text: "discovery", confidence: 0.5, created_at: START };
	receive(db, MIA, [upsert(MIAS, { ...complete, origin_device_id: MIA })]);
	const repeat = (fields = {}) =>
		change(TOM, MIAS, { payload: text(MIA, { ...complete, ...fields }), clock_rev: 6 });
	expect(receive(db, TOM, [repeat()])).toMatchObject({ applied: 0, refused: 1 });
	expect(db.prepare("SELECT * FROM unapplied_changes").all()).toEqual([]);
	receive(db, TOM, [repeat({ title: "Another title" })]);
	expect(db.prepare("SELECT * FROM unapplied_changes").all()).toHaveLength(1);
});

it("lists a refused change that would only correct names stored without a check", () => {
	const complete = { tags_text: "discovery", confidence: 0.5, created_at: START };
	receive(db, MIA, [upsert(MIAS, { ...CLAIMS, ...complete, origin_device_id: MIA })]);
	db.exec("DELETE FROM received_memory_evidence");
	db.exec("UPDATE memory_items SET actor_id = 'ada', actor_display_name = 'Ada'");
	const { metadata_json: metadata } = CLAIMS;
	const payload = text(MIA, { ...complete, metadata_json: metadata, actor_id: "mia" });
	receive(db, TOM, [change(TOM, MIAS, { payload, clock_rev: 6 })]);
	expect(db.prepare("SELECT * FROM unapplied_changes").all()).toHaveLength(1);
});
