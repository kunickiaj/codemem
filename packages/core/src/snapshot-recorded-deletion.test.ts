/*
 * A snapshot item is an older or newer version of a memory like any received change, so a deletion
 * this device recorded decides about it in the same way, whichever member serves the snapshot.
 */
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { storeTombstone } from "./memory-tombstones.js";
import {
	applyBootstrapSnapshot as applySnapshot,
	mergeBootstrapSnapshot as mergeSnapshot,
} from "./sync-bootstrap.js";
import { applyReplicationOps } from "./sync-replication.js";
import {
	initTestSchemaWithPeers,
	insertTestSession,
	pairedSender,
	pairedSnapshotSender,
} from "./test-utils.js";
import type { ReplicationOp, SyncMemorySnapshotItem } from "./types.js";

/** Each snapshot names the paired peer that sends it, as a sync pass does. */
const fromPairedPeer =
	(apply: typeof applySnapshot): typeof applySnapshot =>
	(target, sender, items, info, scanner, options) =>
		apply(target, sender, items, info, scanner, {
			...pairedSnapshotSender(target, LOCAL, sender),
			...options,
		});
const applyBootstrapSnapshot = fromPairedPeer(applySnapshot);
const mergeBootstrapSnapshot = fromPairedPeer(mergeSnapshot);

const LOCAL = "local";
const CREATOR = "device-creator";
const MEMBER = "device-member";
const SPACE = "space-a";
const UUID = "00000000-0000-4000-8000-000000000001";
/** The key names the device that created the memory. */
const KEY = `memory-source-v1:${Buffer.from(CREATOR).toString("base64url")}:${UUID}`;
/** A key from before keys named their creator. */
const OLD_KEY = "key:old";

let db: InstanceType<typeof Database>;

beforeEach(() => {
	db = new Database(":memory:");
	initTestSchemaWithPeers(db, [CREATOR, MEMBER]);
});
afterEach(() => db.close());

const clockAt = (rev: number) => `2026-11-28T12:0${rev}:00.000Z`;

interface Version {
	key?: string;
	scope?: string;
	writer?: string;
	origin?: string;
}

function content(rev: number, { scope = SPACE, writer = CREATOR, origin = writer }: Version) {
	return JSON.stringify({
		kind: "discovery",
		title: "Title",
		body_text: `Revision ${rev}`,
		visibility: "shared",
		scope_id: scope,
		origin_device_id: origin,
	});
}

/** The author of a deletion sends it to this device as a change. */
function receiveDeletion(
	rev: number,
	{ key = KEY, scope = SPACE, writer = CREATOR }: Version = {},
): void {
	const op: ReplicationOp = {
		op_id: `delete-${rev}-${writer}-${scope}-${key}`,
		entity_type: "memory_item",
		entity_id: key,
		op_type: "delete",
		payload_json: null,
		clock_rev: rev,
		clock_updated_at: clockAt(rev),
		clock_device_id: writer,
		device_id: writer,
		created_at: clockAt(rev),
		scope_id: scope,
	};
	applyReplicationOps(db, [op], LOCAL, undefined, pairedSender(db, writer));
}

function version(rev: number, options: Version = {}): SyncMemorySnapshotItem {
	return {
		entity_id: options.key ?? KEY,
		op_type: "upsert",
		payload_json: content(rev, options),
		clock_rev: rev,
		clock_updated_at: clockAt(rev),
		clock_device_id: options.writer ?? CREATOR,
	};
}

const stored = () =>
	db
		.prepare("SELECT body_text FROM memory_items WHERE active = 1 AND deleted_at IS NULL")
		.pluck()
		.all();

function insertCopy(key: string, rev: number, origin: string): void {
	db.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
		import_key, rev, active, visibility, scope_id, origin_device_id, metadata_json)
		VALUES (?, 'discovery', 'Title', ?, ?, ?, ?, ?, 1, 'shared', ?, ?, ?)`).run(
		insertTestSession(db),
		`Revision ${rev}`,
		clockAt(rev),
		clockAt(rev),
		key,
		rev,
		SPACE,
		origin,
		JSON.stringify({ clock_device_id: origin }),
	);
}

/** A deletion of revision 4 that was recorded while this device held the memory. */
function recordDeletion(author: string): void {
	const clock = { clock_rev: 4, clock_updated_at: clockAt(4), clock_device_id: author };
	storeTombstone(
		db,
		{ import_key: KEY, scope_id: SPACE, author_device_id: author, ...clock, verified: true },
		{ replaceClock: true },
	);
}

const SNAPSHOTS = [
	{ kind: "a first snapshot", apply: applyBootstrapSnapshot },
	{ kind: "a merged snapshot", apply: mergeBootstrapSnapshot },
];

/** Receives a snapshot of SPACE in one of the two ways it can be applied. */
const receiverOf =
	(apply: typeof mergeBootstrapSnapshot) =>
	(items: SyncMemorySnapshotItem[], from = CREATOR) => {
		const result = apply(db, from, items, {
			scope_id: SPACE,
			generation: 1,
			snapshot_id: "snapshot",
			baseline_cursor: `${clockAt(9)}|baseline`,
			retained_floor_cursor: null,
			reset_required: true,
			reason: "initial_bootstrap",
		});
		expect(result.error).toBeUndefined();
		return result;
	};

describe.each(SNAPSHOTS)("$kind after a recorded deletion", ({ apply }) => {
	const receiveSnapshot = receiverOf(apply);

	it.each([
		{ name: "an older version", rev: 3, kept: [] },
		{ name: "the version that was deleted", rev: 4, kept: [] },
		{ name: "a newer version", rev: 5, kept: ["Revision 5"] },
	])("treats $name as a change does", ({ rev, kept }) => {
		receiveDeletion(4);
		const asChange = version(rev);
		receiveSnapshot([asChange]);
		expect(stored()).toEqual(kept);

		db.prepare("DELETE FROM memory_items").run();
		applyReplicationOps(
			db,
			[
				{
					...asChange,
					op_id: `upsert-${rev}`,
					entity_type: "memory_item",
					device_id: CREATOR,
					created_at: clockAt(rev),
					scope_id: SPACE,
				} as ReplicationOp,
			],
			LOCAL,
			undefined,
			pairedSender(db, CREATOR),
		);
		expect(stored()).toEqual(kept);
	});

	it("leaves the memory out after the deletion's change was pruned", () => {
		receiveDeletion(4);
		db.prepare("DELETE FROM replication_ops").run();

		expect(receiveSnapshot([version(3)]).applied).toBe(0);
		expect(stored()).toEqual([]);
	});

	it("goes by the creator in the memory's key, whichever writer or origin the item names", () => {
		receiveDeletion(4);

		receiveSnapshot([version(3, { writer: MEMBER, origin: MEMBER })]);

		expect(stored()).toEqual([]);
	});

	it("stores the other memories of the same snapshot", () => {
		receiveDeletion(4);

		const result = receiveSnapshot([version(3), version(1, { key: "key:other" })]);

		expect(result).toMatchObject({ ok: true, applied: 1 });
		expect(stored()).toEqual(["Revision 1"]);
	});

	it("ignores a deletion of the creator's memory that another member sent", () => {
		receiveDeletion(4, { writer: MEMBER });

		receiveSnapshot([version(3)]);

		expect(stored()).toEqual(["Revision 3"]);
	});

	it.each([
		{
			named: "writer",
			item: { writer: MEMBER, origin: CREATOR },
			// Only a merge follows the rules of a change.
			kept: apply === mergeBootstrapSnapshot ? [] : ["Revision 3"],
		},
		{ named: "origin", item: { writer: CREATOR, origin: MEMBER }, kept: ["Revision 3"] },
	])("applies a member's deletion only to that member's own text ($named)", ({ item, kept }) => {
		receiveDeletion(4, { writer: MEMBER });

		receiveSnapshot([version(3, item)]);

		expect(stored()).toEqual(kept);
	});

	it.each([
		{ clock: "a revision that is text", fields: { clock_rev: "9" as unknown as number } },
		{ clock: "a time that is no date", fields: { clock_rev: 4, clock_updated_at: "z" } },
		{
			clock: "an earlier moment whose text sorts later",
			fields: { clock_rev: 4, clock_updated_at: "2026-11-28T13:00:00.000+05:00" },
		},
		{
			clock: "a writer that is no text",
			fields: {
				clock_rev: 4,
				clock_updated_at: clockAt(4),
				clock_device_id: ["zzz"] as unknown as string,
			},
		},
		{
			clock: "a missing time",
			fields: { clock_rev: 9, clock_updated_at: null as unknown as string },
		},
	])("never counts as newer than the deletion: $clock", ({ fields }) => {
		receiveDeletion(4);

		receiveSnapshot([{ ...version(3), ...fields }]);

		expect(stored()).toEqual([]);
	});

	it("ignores a stored record that names another device than the memory's creator", () => {
		recordDeletion(MEMBER);

		receiveSnapshot([version(3)]);

		expect(stored()).toEqual(["Revision 3"]);
	});

	it("ignores a deletion in another Space", () => {
		receiveDeletion(4, { scope: "space-b" });

		receiveSnapshot([version(3)]);

		expect(stored()).toEqual(["Revision 3"]);
	});

	describe("for a key that names no creator", () => {
		it("leaves out a memory whose stored copy its author deleted, whoever the item names", () => {
			insertCopy(OLD_KEY, 2, CREATOR);
			receiveDeletion(4, { key: OLD_KEY });
			db.prepare("DELETE FROM memory_items").run();

			receiveSnapshot([version(3, { key: OLD_KEY, writer: MEMBER, origin: MEMBER })], MEMBER);

			expect(stored()).toEqual([]);
		});

		it.each([
			{ named: "writer", item: { writer: CREATOR, origin: MEMBER } },
			{ named: "origin", item: { writer: MEMBER, origin: CREATOR } },
		])("leaves out a version whose $named sent the deletion", ({ item }) => {
			receiveDeletion(4, { key: OLD_KEY });

			receiveSnapshot([version(3, { key: OLD_KEY, ...item })], item.origin);

			expect(stored()).toEqual([]);
		});

		it("ignores a deletion of a memory never held here by a device the item does not name", () => {
			receiveDeletion(4, { key: OLD_KEY, writer: MEMBER });

			receiveSnapshot([version(3, { key: OLD_KEY })]);

			expect(stored()).toEqual(["Revision 3"]);
		});
	});
});

it("keeps the stored copy when a merged snapshot offers a version that was deleted", () => {
	insertCopy(KEY, 1, CREATOR);
	recordDeletion(CREATOR);
	const rows = db.prepare("SELECT * FROM memory_items");
	const before = rows.all();

	const result = receiverOf(mergeBootstrapSnapshot)([version(3)]);

	expect(result).toMatchObject({ ok: true, applied: 0, deleted: 0 });
	expect(rows.all()).toEqual(before);
});
