import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
	receive,
	recordPair,
	refusals,
	SELF,
	TOM,
	text,
} from "./memory-author-check-test-fixtures.js";
import { certifiedContentSql } from "./memory-author-schema.js";
import { assign, confirm } from "./memory-author-test-fixtures.js";
import type { MemoryStore } from "./store.js";
import type { ReplicationOp } from "./types.js";

/* What this device remembers about who vouched for the text it took. */

const check = vi.hoisted(() => ({ on: true }));
vi.mock("./memory-author-switch.js", () => ({
	get MEMORY_AUTHOR_CHECK_ENABLED() {
		return check.on;
	},
}));

const MIAS = idFrom(MIA);
const OLD_ID = "memory-without-a-creator";
const BY_MIA = { voucherDeviceId: MIA, voucherFingerprint: FINGERPRINT };
const FROM_MIA = {
	...{ kind: "creator", creatorDeviceId: MIA, creatorFingerprint: FINGERPRINT },
	...BY_MIA,
};
const CLAIMED = {
	...{ kind: "provisional", creatorDeviceId: null, creatorFingerprint: null },
	...BY_MIA,
};

let db: Db;

beforeEach(async () => {
	check.on = true;
	db = await openCheckedStore();
});

afterEach(() => db.close());

const upsert = (id: string, fields = {}, changes: Partial<ReplicationOp> = {}) =>
	change(MIA, id, { payload: text(MIA, fields), ...changes });

/** A person confirms that these devices are their own, like this one. */
function confirmAsOwn(...devices: string[]): void {
	const person = { db, actorId: "ada" } as unknown as MemoryStore;
	db.prepare(`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
		VALUES ('ada', 'Ada', 1, 'active', '2026-01-01', '2026-01-01')`).run();
	for (const device of devices) {
		assign(person, device);
		confirm(person, device, FINGERPRINT);
	}
}

const knownKeys = () =>
	db.prepare("SELECT device_id, fingerprint, source FROM memory_author_keys").all();
const MIAS_KEY = { device_id: MIA, fingerprint: FINGERPRINT, source: "coordinator" };

describe("text for a new copy", () => {
	it("from its creator is recorded with the key that device used first", () => {
		expect(receive(db, MIA, [upsert(MIAS)])).toMatchObject({ applied: 1 });
		expect(evidenceFor(db, MIAS)).toEqual(FROM_MIA);
		expect(knownKeys()).toEqual([MIAS_KEY]);
	});

	it("says whether a person paired that key", () => {
		db.exec("UPDATE sync_peers SET explicit_pairing_fingerprint = pinned_fingerprint");
		receive(db, MIA, [upsert(MIAS)]);
		expect(knownKeys()).toEqual([{ ...MIAS_KEY, source: "paired" }]);
	});

	it("proves no creator when the ID names none", () => {
		receive(db, MIA, [upsert(OLD_ID)]);
		expect(evidenceFor(db, OLD_ID)).toEqual(CLAIMED);
	});

	it("from an own device names both, and accepts no key", () => {
		confirmAsOwn(MIA);
		const id = idFrom(SELF);
		expect(receive(db, MIA, [change(MIA, id, { payload: text(SELF) })])).toMatchObject({
			applied: 1,
		});
		expect(evidenceFor(db, id)).toEqual({
			kind: "own_device",
			creatorDeviceId: SELF,
			creatorFingerprint: null,
			...BY_MIA,
		});
		expect(knownKeys()).toEqual([]);
	});

	it("covers the placement that its creator names", () => {
		const placement_id = "11111111-1111-4111-8111-222222222222";
		receive(db, MIA, [upsert(MIAS, { placement_id })]);
		expect(db.prepare("SELECT placement_id FROM received_memory_evidence").all()).toEqual([
			{ placement_id },
		]);
		expect(evidenceFor(db, MIAS)).toEqual(FROM_MIA);
	});

	it("isn't recorded when storing it fails", () => {
		db.exec(`CREATE TEMP TRIGGER fail BEFORE INSERT ON replication_ops
			BEGIN SELECT RAISE(ABORT, 'fixture'); END`);
		expect(receive(db, MIA, [upsert(MIAS)]).errors).toHaveLength(1);
		expect(db.prepare("SELECT * FROM received_memory_evidence").all()).toEqual([]);
		expect(knownKeys()).toEqual([]);
	});

	it("isn't recorded while the check is off", () => {
		check.on = false;
		expect(receive(db, MIA, [upsert(MIAS)])).toMatchObject({ applied: 1 });
		expect(evidenceFor(db, MIAS)).toBeNull();
		expect(knownKeys()).toEqual([]);
	});
});

it("stays with a memory that its creator moved, for the place it was filed in", () => {
	recordPair(db);
	hold(db, MIAS, { origin_device_id: MIA });
	const moved = moveSide(MIA, MIAS, "new", { payload: text(MIA, { scope_id: BOUNDARY }) });
	expect(receive(db, MIA, [moveSide(MIA, MIAS, "old"), moved])).toMatchObject({ errors: [] });
	expect(
		db.prepare("SELECT scope_id FROM memory_items WHERE import_key = ? AND active = 1").all(MIAS),
	).toEqual([{ scope_id: BOUNDARY }]);
	expect(evidenceFor(db, MIAS)).toEqual(FROM_MIA);
});

it("knows a creator again, so a later key needs a person's approval", () => {
	receive(db, MIA, [upsert(MIAS)]);
	db.exec("UPDATE memory_author_keys SET fingerprint = 'the key she had', public_key = 'earlier'");
	const next = upsert(MIAS, { title: "Another title" }, { clock_rev: 6 });
	expect(receive(db, MIA, [next])).toMatchObject({ applied: 0, refused: 1 });
	expect(refusals(db)).toMatchObject([{ reason: "key_not_approved" }]);
	expect(evidenceFor(db, MIAS)).toEqual(FROM_MIA);
});

describe("text for a copy that nobody vouched for yet", () => {
	const holdMias = (changes = {}) => hold(db, MIAS, { origin_device_id: MIA, ...changes });

	it("covers the copy when it replaces everything that evidence is about", () => {
		holdMias();
		expect(receive(db, MIA, [upsert(MIAS)])).toMatchObject({ applied: 1 });
		expect(evidenceFor(db, MIAS)).toEqual(FROM_MIA);
	});

	it.each([
		["title", "Held title"],
		["body_text", "Held body"],
		["tags_text", "held"],
		["tags_text", "held", " "],
		["visibility", "shared"],
		["workspace_id", "shared:held"],
		["workspace_kind", "shared"],
		["origin_source", "held"],
		["trust_state", "trusted"],
	])(
		"doesn't cover a held %s that it leaves out, and still records the key",
		(field, held, sent = null) => {
			holdMias({ [field]: held });
			const partial = upsert(MIAS, { [field]: sent });
			expect(receive(db, MIA, [partial])).toMatchObject({ applied: 1 });
			const kept = db.prepare(`SELECT ${field} FROM memory_items WHERE import_key = ?`).pluck();
			expect(kept.get(MIAS)).toBe(held);
			expect(evidenceFor(db, MIAS)).toBeNull();
			expect(knownKeys()).toEqual([MIAS_KEY]);
		},
	);

	it.each([
		["actor_id", "somebody"],
		["actor_display_name", "Somebody"],
		["origin_device_id", TOM],
	])("covers a copy whose %s it replaced with what was checked here", (field, held) => {
		holdMias({ [field]: held });
		expect(receive(db, MIA, [upsert(MIAS)])).toMatchObject({ applied: 1 });
		expect(evidenceFor(db, MIAS)).toEqual(FROM_MIA);
	});

	it("covers a copy whose origin wasn't known", () => {
		holdMias({ origin_device_id: "local" });
		receive(db, MIA, [upsert(MIAS)]);
		expect(evidenceFor(db, MIAS)).toEqual(FROM_MIA);
	});

	it("isn't recorded when the held version is newer", () => {
		holdMias();
		const older = upsert(MIAS, {}, { clock_rev: 2 });
		expect(receive(db, MIA, [older])).toMatchObject({ applied: 0, conflicts: 1 });
		expect(evidenceFor(db, MIAS)).toBeNull();
		expect(knownKeys()).toEqual([]);
	});
});

describe("text without tags for a copy that arrived before the check", () => {
	/** Receives a version with the check off. Without tags, this device derives some itself. */
	function arrivedBefore(fields = {}, id = MIAS): void {
		check.on = false;
		expect(receive(db, MIA, [upsert(id, fields, { clock_rev: 4 })])).toMatchObject({ applied: 1 });
		check.on = true;
		expect(evidenceFor(db, id)).toBeNull();
	}
	const tagsOf = (id = MIAS) =>
		db.prepare("SELECT tags_text FROM memory_items WHERE import_key = ?").pluck().get(id);
	const covered = (of: Db, id = MIAS) =>
		of
			.prepare(`SELECT ${certifiedContentSql("memory")} FROM memory_items AS memory
				WHERE import_key = ?`)
			.pluck()
			.get(id);
	const LISTS = {
		concepts: ["Sync"],
		files_read: ["packages/core/a.ts"],
		files_modified: ["docs/b.md"],
	};

	it.each([
		["nothing but its kind", {}, "discovery"],
		["its lists", LISTS, "discovery sync a-ts core packages b-md docs"],
		["its title", { kind: "the", title: "Relay limits" }, "relay limits"],
	])("covers tags that come from %s", async (_, fields, derived) => {
		arrivedBefore(fields);
		expect(tagsOf()).toBe(derived);
		receive(db, MIA, [upsert(MIAS, { ...fields, body_text: "Newer" })]);
		expect(evidenceFor(db, MIAS)).toEqual(FROM_MIA);
		// The copy is the one that a device has which gets this version first.
		const fresh = await openCheckedStore();
		receive(fresh, MIA, [upsert(MIAS, { ...fields, body_text: "Newer" })]);
		expect(evidenceFor(fresh, MIAS)).toEqual(FROM_MIA);
		expect(covered(db)).toBe(covered(fresh));
		fresh.close();
	});

	it("covers them when an own device sends its next version", () => {
		confirmAsOwn(MIA);
		arrivedBefore();
		receive(db, MIA, [upsert(MIAS, { body_text: "Newer" })]);
		expect(evidenceFor(db, MIAS)).toEqual(FROM_MIA);
		expect(db.prepare("SELECT actor_id FROM memory_items").pluck().get()).toBe("ada");
	});

	it("covers them when an own device passes the version on", () => {
		confirmAsOwn(MIA, TOM);
		arrivedBefore();
		receive(db, TOM, [change(TOM, MIAS, { payload: text(MIA, { body_text: "Newer" }) })]);
		expect(evidenceFor(db, MIAS)).toMatchObject({
			...{ kind: "own_device", creatorDeviceId: MIA, voucherDeviceId: TOM },
		});
	});

	it("proves no creator when the ID names none", () => {
		arrivedBefore({}, OLD_ID);
		receive(db, MIA, [upsert(OLD_ID, { body_text: "Newer" })]);
		expect(evidenceFor(db, OLD_ID)).toEqual(CLAIMED);
	});

	it("covers tags that the version brings, whatever was held", () => {
		arrivedBefore({ tags_text: "held" });
		receive(db, MIA, [upsert(MIAS, { tags_text: "sent" })]);
		expect(tagsOf()).toBe("sent");
		expect(evidenceFor(db, MIAS)).toEqual(FROM_MIA);
	});

	it.each([
		["set", { tags_text: "relay" }, {}],
		["set beside the kind", { tags_text: "discovery relay" }, {}],
		["set in another case", { tags_text: "Discovery" }, {}],
		["set in another order", { tags_text: "sync discovery" }, { concepts: ["Sync"] }],
		["derived from concepts it no longer has", { concepts: ["Relay"] }, {}],
		["derived from a file it no longer has", { files_read: ["relay.ts"] }, {}],
		["derived before it had these concepts", {}, { concepts: ["Relay"] }],
		["derived from another kind", { kind: "decision" }, {}],
		["derived from a kind it leaves out", {}, { kind: null }],
	])("doesn't cover tags that were %s", (_, earlier, later) => {
		arrivedBefore(earlier);
		const held = tagsOf();
		expect(receive(db, MIA, [upsert(MIAS, later)])).toMatchObject({ applied: 1 });
		expect(tagsOf()).toBe(held);
		expect(evidenceFor(db, MIAS)).toBeNull();
	});

	it("goes by the entries that are text when the version has others", () => {
		arrivedBefore({ concepts: ["Sync"] });
		const concepts = [{ toString: null }, "Sync"];
		const version = upsert(MIAS, { body_text: "Newer", concepts });
		expect(receive(db, MIA, [version])).toMatchObject({ applied: 1 });
		expect(db.prepare("SELECT body_text FROM memory_items").pluck().get()).toBe("Newer");
		expect(tagsOf()).toBe("discovery sync");
		expect(evidenceFor(db, MIAS)).toEqual(FROM_MIA);
	});

	it("doesn't cover another field that the version leaves out", () => {
		arrivedBefore({ trust_state: "trusted" });
		receive(db, MIA, [upsert(MIAS)]);
		expect(tagsOf()).toBe("discovery");
		expect(evidenceFor(db, MIAS)).toBeNull();
	});
});

describe("text for a copy with evidence", () => {
	beforeEach(() => receive(db, MIA, [upsert(MIAS, { trust_state: "trusted" })]));

	it("covers what it leaves out", () => {
		const partial = upsert(MIAS, { title: null, body_text: "Newer" }, { clock_rev: 6 });
		expect(receive(db, MIA, [partial])).toMatchObject({ applied: 1 });
		expect(db.prepare("SELECT title, body_text, trust_state FROM memory_items").all()).toEqual([
			{ title: "New title", body_text: "Newer", trust_state: "trusted" },
		]);
		expect(evidenceFor(db, MIAS)).toEqual(FROM_MIA);
	});

	it("doesn't cover what something else changed since", () => {
		db.exec("UPDATE memory_items SET title = 'Changed here'");
		const partial = upsert(MIAS, { title: null, body_text: "Newer" }, { clock_rev: 6 });
		expect(receive(db, MIA, [partial])).toMatchObject({ applied: 1 });
		expect(evidenceFor(db, MIAS)).toBeNull();
	});

	it.each([
		["voucher", "voucher_device_id = 'device-tom'"],
		["kind of evidence", "kind = 'own_device'"],
		["creator", "creator_device_id = 'device-tom'"],
		["key", "voucher_fingerprint = 'the key she had'"],
		["creator's key", "creator_fingerprint = 'the key she had'"],
		["pairing", "pairing_instance_id = 'the pairing before'"],
	])("doesn't cover what it leaves out when that came with another %s", (_, earlier) => {
		db.exec(`UPDATE received_memory_evidence SET ${earlier}`);
		const partial = upsert(MIAS, { title: null, body_text: "Newer" }, { clock_rev: 6 });
		expect(receive(db, MIA, [partial])).toMatchObject({ applied: 1 });
		expect(evidenceFor(db, MIAS)).toBeNull();
	});

	it("covers the copy with other evidence when it leaves nothing out", () => {
		confirmAsOwn(MIA, TOM);
		const kept = { trust_state: "trusted", tags_text: "discovery" };
		const whole = text(MIA, { body_text: "Newer", ...kept });
		const next = change(TOM, MIAS, { payload: whole, clock_rev: 6 });
		expect(receive(db, TOM, [next])).toMatchObject({ applied: 1 });
		expect(evidenceFor(db, MIAS)).toEqual({
			kind: "own_device",
			creatorDeviceId: MIA,
			creatorFingerprint: FINGERPRINT,
			voucherDeviceId: TOM,
			voucherFingerprint: FINGERPRINT,
		});
	});
});
