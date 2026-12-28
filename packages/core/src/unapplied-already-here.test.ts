import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	BOUNDARY,
	change,
	type Db,
	FINGERPRINT,
	hold,
	idFrom,
	MIA,
	moveSide,
	openCheckedStore,
	pairingOf,
	receive,
	SELF,
	SPACE,
	TOM,
	text,
} from "./memory-author-check-test-fixtures.js";
import { recordCopyCreatedHere } from "./memory-copy-provenance.js";
import { mergeBootstrapSnapshot } from "./sync-bootstrap.js";
import type { ReplicationOp, SyncMemorySnapshotItem } from "./types.js";
import {
	endAlreadyHere,
	noteUnappliedOp,
	noteUnappliedSnapshotItem,
	recordingUnapplied,
} from "./unapplied-changes.js";

/* Which entries of sync unapplied end when a memory of Tom's is here after all. */

vi.mock("./memory-author-switch.js", () => ({ MEMORY_AUTHOR_CHECK_ENABLED: true }));

let db: Db;
beforeEach(async () => {
	db = await openCheckedStore();
});
afterEach(() => {
	db.close();
});

const TOMS = idFrom(TOM);
const NEVER_ARRIVES = idFrom(TOM, 2);

type Kind = "upsert" | "delete";
type Delivery = (from: string, kind: Kind, id?: string) => void;

const toms = (from: string, op_type: Kind, id: string) =>
	change(TOM, id, {
		op_type,
		device_id: from,
		payload: op_type === "delete" ? undefined : text(TOM, { metadata_json: {} }),
	});

const asChange: Delivery = (from, kind, id = TOMS) => {
	receive(db, from, [toms(from, kind, id)]);
};
const asSnapshot: Delivery = (from, kind, id = TOMS) => {
	fromSnapshot(from, asItem(toms(from, kind, id)));
};

function asItem(op: ReplicationOp): SyncMemorySnapshotItem {
	const { entity_id, clock_rev, clock_updated_at, clock_device_id, payload_json } = op;
	const clock = { clock_rev, clock_updated_at, clock_device_id };
	const deletion = JSON.stringify({ active: 0, deleted_at: clock_updated_at, scope_id: SPACE });
	const op_type = op.op_type === "delete" ? "delete" : "upsert";
	return { entity_id, op_type, payload_json: payload_json ?? deletion, ...clock };
}

function fromSnapshot(from: string, item: SyncMemorySnapshotItem): void {
	const boundary = { generation: 1, snapshot_id: "s", baseline_cursor: null, scope_id: SPACE };
	const reset = { ...boundary, retained_floor_cursor: null, reset_required: true as const };
	const sender = {
		deviceId: from,
		fingerprint: FINGERPRINT,
		pairingInstanceId: pairingOf(db, from),
	};
	mergeBootstrapSnapshot(db, from, [item], { ...reset, reason: "stale_cursor" }, undefined, {
		authorCheck: { localDeviceId: SELF, sender },
	});
}

const changeKey = () =>
	db
		.prepare(`INSERT OR REPLACE INTO memory_author_keys(device_id, public_key, fingerprint, source,
			accepted_at) VALUES (?, 'other', 'other', 'paired', '2026-01-01')`)
		.run(TOM);
const approveKey = () => db.prepare("DELETE FROM memory_author_keys WHERE device_id = ?").run(TOM);

const listed = () =>
	db
		.prepare("SELECT peer_device_id, kind FROM unapplied_changes ORDER BY peer_device_id, id")
		.raw()
		.all();

describe.each([
	["a change", asChange],
	["a snapshot", asSnapshot],
])("the author's own version, sent as %s", (_, deliver) => {
	it.each([
		["edited", "title = 'Edited since'"],
		["made private", "visibility = 'private'"],
	])("ends his entry when the memory was %s here before his key changed", (_change, set) => {
		deliver(TOM, "upsert");
		db.exec(`UPDATE memory_items SET ${set}, rev = 6`);
		changeKey();
		deliver(TOM, "upsert");
		deliver(TOM, "upsert", NEVER_ARRIVES);
		expect(listed()).toHaveLength(2);
		approveKey();
		deliver(TOM, "upsert");
		expect(listed()).toEqual([[TOM, "content"]]);
	});

	it("ends the entries of both devices that offered it before his key was approved", () => {
		changeKey();
		asSnapshot(MIA, "upsert");
		deliver(TOM, "upsert");
		expect(listed()).toHaveLength(2);
		approveKey();
		deliver(TOM, "upsert");
		expect(listed()).toEqual([]);
	});

	it.each<[Kind, string]>([
		["upsert", "content"],
		["delete", "deletion"],
	])("ends the entry of a device that passed it on first (%s)", (kind, entry) => {
		asSnapshot(MIA, kind);
		asSnapshot(MIA, kind, NEVER_ARRIVES);
		expect(listed()).toEqual([
			[MIA, entry],
			[MIA, entry],
		]);
		deliver(TOM, kind);
		expect(listed()).toEqual([[MIA, entry]]);
	});
});

const version = (rev: number, writer = TOM) =>
	change(TOM, TOMS, {
		clock_rev: rev,
		clock_device_id: writer,
		payload: text(TOM, { title: `Version ${rev}` }),
	});

describe("an earlier version that another device passes on", () => {
	const fromMia = (rev: number, writer?: string) =>
		receive(db, MIA, [{ ...version(rev, writer), device_id: MIA }]);
	const fromTom = (rev: number) =>
		expect(receive(db, TOM, [version(rev)])).toMatchObject({ applied: 1 });

	it("leaves the list when the author's later version arrives", () => {
		fromMia(3);
		expect(listed()).toEqual([[MIA, "content"]]);
		fromTom(5);
		expect(listed()).toEqual([]);
	});

	it("isn't listed when the author's later version is here", () => {
		fromTom(5);
		expect(fromMia(3)).toMatchObject({ applied: 0, refused: 1 });
		expect(listed()).toEqual([]);
	});

	it.each<[string, number, string]>([
		["a version that is later than the author's", 6, TOM],
		["another device's own earlier edit", 3, MIA],
	])("stays listed when it is %s", (_, rev, writer) => {
		fromMia(rev, writer);
		fromTom(5);
		expect(listed()).toEqual([[MIA, "content"]]);
		db.exec("DELETE FROM unapplied_changes");
		fromMia(rev, writer);
		expect(listed()).toEqual([[MIA, "content"]]);
	});

	it.each([
		[
			"another device wrote the version here",
			`metadata_json = json_set(metadata_json, '$.clock_device_id', '${MIA}')`,
		],
		["nothing vouches for the version here", "body_text = 'Changed since'"],
		[
			"nothing vouches for the text here at the same revision",
			"rev = 5, updated_at = '2026-12-06', body_text = 'Changed since'",
		],
	])("stays listed when the author's later version loses and %s", (_, set) => {
		fromTom(4);
		db.exec(`UPDATE memory_items SET rev = 7`);
		db.exec(`UPDATE memory_items SET ${set}`);
		fromMia(3);
		expect(listed()).toEqual([[MIA, "content"]]);
		expect(receive(db, TOM, [version(5)])).toMatchObject({ applied: 0, conflicts: 1 });
		expect(listed()).toEqual([[MIA, "content"]]);
	});

	it("leaves the list when the author's later version loses to one that he wrote", () => {
		fromTom(6);
		const source = { peerDeviceId: MIA, stream: SPACE, path: "push" as const };
		recordingUnapplied(db, () => noteUnappliedOp(db, source, version(3), "author_not_checked"));
		expect(listed()).toEqual([[MIA, "content"]]);
		expect(receive(db, TOM, [version(5)])).toMatchObject({ applied: 0, conflicts: 1 });
		expect(listed()).toEqual([]);
	});

	it("leaves the list for its sender's later version when the stored metadata can't be read", () => {
		changeKey();
		receive(db, TOM, [version(3)]);
		fromMia(3);
		hold(db, TOMS, { rev: 7, metadata_json: "{" });
		endAlreadyHere(db, { peerDeviceId: MIA, scopeId: SPACE }, version(5));
		expect(listed()).toEqual([[TOM, "content"]]);
	});

	it("stays listed when two copies are stored", () => {
		fromTom(5);
		const source = { peerDeviceId: MIA, stream: SPACE, path: "push" as const };
		recordingUnapplied(db, () => noteUnappliedOp(db, source, version(3), "author_not_checked"));
		hold(db, TOMS, { scope_id: BOUNDARY });
		endAlreadyHere(db, { peerDeviceId: TOM, scopeId: SPACE }, version(5));
		expect(listed()).toEqual([[MIA, "content"]]);
	});

	it.each([
		["time", { clock_updated_at: "no time" }],
		["revision", { clock_rev: 3.5 }],
	])("stays listed when its %s can't be read", (_, unreadableClock) => {
		const unreadable = { ...asItem(version(3)), ...unreadableClock };
		fromSnapshot(MIA, unreadable);
		expect(listed()).toEqual([[MIA, "content"]]);
		fromTom(5);
		expect(listed()).toEqual([[MIA, "content"]]);
		db.exec("DELETE FROM unapplied_changes");
		fromSnapshot(MIA, unreadable);
		expect(listed()).toEqual([[MIA, "content"]]);
	});

	it.each([
		["nothing vouches for the later version here", "body_text = 'Changed since'"],
		["the later version was forgotten", "active = 0, deleted_at = '2026-12-06'"],
	])("is listed when %s", (_, set) => {
		fromTom(5);
		db.exec(`UPDATE memory_items SET ${set}`);
		fromMia(3);
		expect(listed()).toEqual([[MIA, "content"]]);
	});
});

it.each([
	["isn't listed when this device created it", true, []],
	["is listed when only its text says so", false, [[MIA, "content"]]],
])("an earlier version of this device's own memory %s", (_, created, expected) => {
	const own = idFrom(SELF);
	const metadata_json = JSON.stringify({ clock_device_id: SELF });
	const id = hold(db, own, { origin_device_id: SELF, metadata_json });
	if (created) {
		db.prepare(`INSERT INTO memory_source_bindings(entity_id, source_device_id, evidence, created_at)
			VALUES (?, ?, 'local_creation', '2026-12-01')`).run(own, SELF);
		db.transaction(() => recordCopyCreatedHere(db, id))();
	}
	receive(db, MIA, [
		change(MIA, own, { clock_rev: 2, clock_device_id: SELF, payload: text(SELF) }),
	]);
	expect(listed()).toEqual(expected);
});

describe("a refused memory that a device offers more than once", () => {
	const versions = () =>
		db.prepare("SELECT version FROM unapplied_changes ORDER BY id").pluck().all();
	const offer = (
		rev: number,
		{ from = MIA, writer = TOM, at = `2026-12-0${rev}T00:00:00.000Z` } = {},
	) =>
		receive(db, from, [
			change(from, TOMS, {
				clock_rev: rev,
				clock_updated_at: at,
				clock_device_id: writer,
				payload: text(TOM),
			}),
		]);

	it.each([
		["a change and then in a snapshot", asChange, asSnapshot],
		["a snapshot and then as a change", asSnapshot, asChange],
		["two changes", asChange, asChange],
	])("is listed once when it comes as %s", (_, first, second) => {
		first(MIA, "upsert");
		second(MIA, "upsert");
		expect(listed()).toEqual([[MIA, "content"]]);
		second(MIA, "upsert", NEVER_ARRIVES);
		expect(listed()).toHaveLength(2);
	});

	it("is listed once for its text and once for its deletion", () => {
		for (const deliver of [asChange, asSnapshot])
			for (const kind of ["upsert", "delete"] as const) deliver(MIA, kind);
		expect(listed()).toEqual([
			[MIA, "content"],
			[MIA, "deletion"],
		]);
	});

	it("is listed once when a move and a snapshot bring the same version", () => {
		const moved = { clock_device_id: TOM, device_id: MIA };
		receive(db, MIA, [moveSide(MIA, TOMS, "new", moved)], { unappliedStream: BOUNDARY });
		const item = { ...asItem(version(5)), payload_json: JSON.stringify(text(TOM)) };
		recordingUnapplied(db, () =>
			noteUnappliedSnapshotItem(
				db,
				{ peerDeviceId: MIA, stream: BOUNDARY, path: "snapshot" },
				item,
				"author_not_checked",
			),
		);
		expect(listed()).toEqual([[MIA, "move_new"]]);
	});

	it("is listed once, at its latest version", () => {
		for (const rev of [3, 4, 3]) offer(rev);
		expect(versions()).toEqual([4]);
	});

	it("stays marked as seen until a later version comes", () => {
		offer(4);
		db.exec("UPDATE unapplied_changes SET dismissed_at = '2026-12-10', last_seen_at = 'then'");
		offer(3);
		expect(db.prepare("SELECT last_seen_at FROM unapplied_changes").pluck().get()).toBe("then");
		offer(4);
		expect(versions()).toEqual([4]);
		offer(5);
		expect(versions()).toEqual([4, 5]);
	});

	it("isn't hidden by an entry marked as seen that has the same time in another form", () => {
		offer(4);
		db.exec("UPDATE unapplied_changes SET dismissed_at = '2026-12-10'");
		offer(4, { at: "2026-12-04T01:00:00.000+01:00" });
		expect(versions()).toEqual([4, 4]);
	});

	it("isn't listed again when 0.53.0 listed the same change by its own ID", () => {
		const op = version(4);
		db.prepare(`INSERT INTO unapplied_changes(peer_device_id, pairing_instance, stream, change_token,
				key_token, writer_token, kind, reason, path, version, changed_at, copy_ids, first_seen_at,
				last_seen_at) VALUES (?, ?, ?, ?, 'key', 'writer', 'content', 'author_not_checked', 'push', 4,
				?, '[]', ?, ?)`).run(
			...[MIA, pairingOf(db, MIA), SPACE],
			createHash("sha256").update(`codemem:unapplied:change\0${op.op_id}`).digest("hex"),
			...[op.clock_updated_at, op.clock_updated_at, op.clock_updated_at],
		);
		receive(db, MIA, [{ ...op, device_id: MIA }]);
		expect(versions()).toEqual([4]);
	});

	it("is listed for each time that one version comes with", () => {
		offer(4);
		offer(4, { at: "2026-12-04T01:00:00+02:00" });
		offer(4, { at: "2026-12-04T03:00:00.000Z" });
		expect(versions()).toEqual([4, 4, 4]);
	});

	it("gets another ID when a later version takes its place", () => {
		const id = () => db.prepare("SELECT change_token FROM unapplied_changes").pluck().all();
		offer(3);
		const [before] = id();
		offer(4);
		expect(id()).toEqual([expect.not.stringMatching(String(before))]);
	});

	it("is listed for each writer, each device and each Space", () => {
		offer(4);
		offer(5, { writer: MIA });
		changeKey();
		offer(4, { from: TOM });
		const elsewhere = { payload: text(TOM, { scope_id: BOUNDARY }), scope_id: BOUNDARY };
		const moved = change(MIA, TOMS, { clock_rev: 4, clock_device_id: TOM, ...elsewhere });
		receive(db, MIA, [moved], { unappliedStream: BOUNDARY });
		expect(versions()).toEqual([4, 5, 4, 4]);
	});

	it("doesn't hide a change that was skipped for another reason", () => {
		offer(4);
		const source = { peerDeviceId: MIA, stream: SPACE, path: "pull" as const };
		const skipped = change(TOM, TOMS, { clock_rev: 3 });
		recordingUnapplied(db, () => noteUnappliedOp(db, source, skipped, "two_copies"));
		expect(versions()).toEqual([4, 3]);
	});
});
