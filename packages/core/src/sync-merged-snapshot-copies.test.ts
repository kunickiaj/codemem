/* What a snapshot merged into a Space does to the copies already there. A device that held the
 * memory keeps its row when the device that deleted it sends the snapshot, as when the op arrives.
 * A creator's private copy gets no echo of its own shared version beside it, and anything else is
 * added. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { backfillTagsText } from "./maintenance/backfill-tags.js";
import { scanSecretsRetroactive } from "./maintenance/scan-secrets.js";
import { getMaintenanceJob } from "./maintenance-jobs.js";
import { copyRemovedHere, recordCopyRemovedHere, storedCopyId } from "./memory-copy-provenance.js";
import { storedPlacementId, storePlacementId } from "./memory-placement.js";
import { writeMemoryRevision } from "./memory-revision-writes.js";
import {
	confirmAsOwnDevice,
	deliver,
	mergeSnapshot,
	OTHER_SPACE,
	offeredToNewcomer,
	openHolder,
	openSamePersonDevices,
	PERSONAL_SPACE,
	replaceSnapshot,
	type SamePersonDevices,
	SHARED_TEXT,
} from "./memory-sharing-test-fixtures.js";
import { runReplicationBackfillSlice } from "./replication-backfill.js";
import { readBackfillState } from "./replication-backfill-state.js";
import { SecretScanner } from "./secret-scanner.js";
import type { MemoryStore } from "./store.js";
import {
	applyReplicationOps,
	filterReplicationOpsForSync,
	hasUnsyncedSharedMemoryChanges,
	loadReplicationOpsSince,
} from "./sync-replication.js";
import { pairedSender } from "./test-utils.js";
import type { SyncMemorySnapshotItem } from "./types.js";
import { VECTOR_MODEL_MIGRATION_JOB } from "./vector-migration.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("./coordinator-settings.js", () => ({ coordinatorGap: () => null }));

vi.mock("./project.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./project.js")>()),
	resolveGitRepositoryIdentity: () => null,
}));
vi.mock("./vectors.js", () => ({ storeVectors: vi.fn(async () => {}) }));

const PLACEMENT = "00000000-0000-4000-8000-000000000001";
const HOUR = 60 * 60_000;
let devices: SamePersonDevices;

beforeEach(async () => {
	devices = await openSamePersonDevices();
});

afterEach(() => {
	devices.close();
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

const rows = ({ db }: MemoryStore) =>
	db
		.prepare(`SELECT id, scope_id, active, deleted_at, rev, updated_at, visibility, title, body_text,
			origin_device_id, json_extract(metadata_json, '$.clock_device_id') AS writer
			FROM memory_items ORDER BY id`)
		.all() as Array<Record<string, unknown> & { id: number }>;
const storedTags = ({ db }: MemoryStore) =>
	db.prepare("SELECT tags_text FROM memory_items").pluck().all();
const receipts = ({ db }: MemoryStore) =>
	db.prepare("SELECT COUNT(*) FROM sync_transfer_receipts").pluck().get();

/** A second row for a store's one memory, which differs from the first in these columns. */
function addSibling({ db }: MemoryStore, columns: Record<string, unknown>): number {
	const { id: _, ...row } = db.prepare("SELECT * FROM memory_items").get() as { id: number };
	// Only one active memory of a session may hold a dedup key.
	const sibling = { ...row, dedup_key: null, ...columns };
	const names = Object.keys(sibling);
	const insert = db.prepare(`INSERT INTO memory_items(id, ${names})
		VALUES ((SELECT MAX(id) + 1 FROM memory_items), ${names.map((name) => `@${name}`)})`);
	return Number(insert.run(sibling).lastInsertRowid);
}

/** A third device of the same person, which also received the author's memory. */
let holder: MemoryStore;
let heldId: number;

function withHolder(): void {
	beforeEach(async () => {
		({ holder, id: heldId } = await openHolder(devices.author));
		for (const { deviceId } of [devices.author, devices.second])
			confirmAsOwnDevice(holder, deviceId);
	});

	afterEach(() => holder.close());
}

/** The second device deletes the memory that the author created. */
const forgetOnSecond = () => expect(devices.second.forgetForUser(devices.copyId)).toBe(true);
const editOnAuthor = () =>
	writeMemoryRevision(devices.author.db, {
		memoryId: devices.authoredId,
		changes: { body_text: "New text." },
	});

describe("a deletion in a merged snapshot", () => {
	withHolder();

	it("leaves the stored row in place, inactive, when the device that deleted it sends it", () => {
		storePlacementId(holder.db, heldId, PLACEMENT);
		const [held] = rows(holder);
		const copyId = storedCopyId(holder.db, heldId);
		forgetOnSecond();
		const [deleted] = rows(devices.second);

		expect(mergeSnapshot(devices.second, holder)).toMatchObject({ applied: 1, deleted: 0 });

		expect(rows(holder)).toEqual([
			{
				...held,
				active: 0,
				deleted_at: deleted?.updated_at,
				rev: 2,
				updated_at: deleted?.updated_at,
				writer: devices.second.deviceId,
			},
		]);
		expect(held).toMatchObject({ id: heldId, body_text: SHARED_TEXT });
		expect(storedCopyId(holder.db, heldId)).toBe(copyId);
		expect(storedPlacementId(holder.db, heldId)).toBe(PLACEMENT);
		expect(receipts(holder)).toBe(1);
		expect(holder.search("oldtool")).toEqual([]);
	});

	it("changes nothing more when the same snapshot and then the op arrive", () => {
		forgetOnSecond();
		mergeSnapshot(devices.second, holder);
		const before = rows(holder);

		expect(mergeSnapshot(devices.second, holder)).toMatchObject({ applied: 0, deleted: 0 });
		const opsIn = ({ db }: MemoryStore) =>
			loadReplicationOpsSince(db, null, 100, devices.second.deviceId)[0];
		expect(opsIn(holder)).toEqual([]);
		const sent = opsIn(devices.second);
		const sender = pairedSender(holder.db, devices.second.deviceId);
		expect(applyReplicationOps(holder.db, sent, holder.deviceId, undefined, sender)).toMatchObject({
			applied: 0,
			conflicts: 1,
		});

		expect(opsIn(holder)).toMatchObject([{ op_id: sent[0]?.op_id, op_type: "delete" }]);
		expect(rows(holder)).toEqual(before);
	});

	it("doesn't touch a newer version", () => {
		forgetOnSecond();
		holder.db.prepare("UPDATE memory_items SET rev = 3, title = 'edited'").run();
		const before = rows(holder);

		expect(mergeSnapshot(devices.second, holder)).toMatchObject({ applied: 0, deleted: 0 });

		expect(rows(holder)).toEqual(before);
	});

	it("leaves a copy in another Space active", () => {
		const siblingId = addSibling(holder, { scope_id: PERSONAL_SPACE });
		const before = rows(holder);
		forgetOnSecond();

		mergeSnapshot(devices.second, holder);

		expect(rows(holder)).toMatchObject([{ id: heldId, active: 0 }, { id: siblingId }]);
		expect(rows(holder)[1]).toEqual(before[1]);
	});

	/** Deletions after which this device may not keep the text, or can't tell whether it may. */
	const cleared: Record<string, { from(): MemoryStore; change?: typeof retracted }> = {
		// Moving a memory to another Space also writes a deletion for the Space it leaves.
		"another device passes it on": {
			from: () => {
				deliver(devices.second, devices.author);
				return devices.author;
			},
		},
		"the memory left the Space": { from: () => devices.second, change: retracted },
	};

	it.each(Object.entries(cleared))("keeps none of the text when %s", (_name, { from, change }) => {
		forgetOnSecond();

		expect(mergeSnapshot(from(), holder, change)).toMatchObject({ applied: 1, deleted: 1 });

		expect(rows(holder)).toMatchObject([{ active: 0, rev: 2, title: "", body_text: "" }]);
	});

	it("still replaces several copies in the Space with one", () => {
		addSibling(holder, { title: "duplicate" });
		forgetOnSecond();

		expect(mergeSnapshot(devices.second, holder)).toMatchObject({ applied: 1, deleted: 2 });

		expect(rows(holder)).toMatchObject([{ active: 0, title: "", body_text: "" }]);
	});
});

describe("the log entry of a copy that a merged snapshot changed", () => {
	withHolder();
	const catchUp = () => runReplicationBackfillSlice(holder.db, { maxRuntimeMs: HOUR });
	const unsynced = () => hasUnsyncedSharedMemoryChanges(holder.db).dirty;

	/** Has the backfill get past the time of the change before the snapshot brings it. */
	function changedBeforeLastCheck(change: () => void) {
		vi.useFakeTimers({ toFake: ["Date"] });
		change();
		vi.setSystemTime(Date.now() + HOUR);
		expect(catchUp().complete).toBe(true);
		expect(unsynced()).toBe(false);
	}

	it.each([
		["deletion", () => devices.second, forgetOnSecond, "delete"],
		["newer text", () => devices.author, editOnAuthor, "upsert"],
	])("is written for a %s older than the last check", (_what, from, change, op_type) => {
		changedBeforeLastCheck(change);
		mergeSnapshot(from(), holder);
		catchUp();

		const [copy] = rows(holder);
		expect(copy).toMatchObject({ id: heldId, rev: 2 });
		expect(
			holder.db
				.prepare(`SELECT op_type, clock_rev, clock_updated_at, clock_device_id, scope_id
					FROM replication_ops WHERE clock_rev = 2`)
				.all(),
		).toEqual([
			{
				op_type,
				clock_rev: 2,
				clock_updated_at: copy?.updated_at,
				clock_device_id: from().deviceId,
				scope_id: copy?.scope_id,
			},
		]);
		// Unsynced changes would refuse the next snapshot that replaces what is stored.
		expect(unsynced()).toBe(false);
		replaceSnapshot(from(), holder);
		expect(rows(holder)).toMatchObject([{ rev: 2, active: copy?.active }]);
	});

	/** What the store's log offers a peer of the new text. */
	function offeredNewText({ db, deviceId }: MemoryStore, peer: string) {
		const [logged] = loadReplicationOpsSince(db, null);
		const [ops] = filterReplicationOpsForSync(db, logged, peer, { localDeviceId: deviceId });
		return ops.filter((op) => op.clock_rev === 2);
	}

	it("brings the version to a third device", () => {
		changedBeforeLastCheck(editOnAuthor);
		mergeSnapshot(devices.author, holder);
		catchUp();
		const { db, deviceId } = devices.second;
		// The third device takes what the holder passes on, because all three are one person's.
		for (const own of [devices.author, holder]) confirmAsOwnDevice(devices.second, own.deviceId);

		const sender = pairedSender(db, holder.deviceId);
		applyReplicationOps(db, offeredNewText(holder, deviceId), deviceId, undefined, sender);

		expect(rows(devices.second)).toMatchObject([{ rev: 2, body_text: "New text." }]);
	});

	it("isn't looked for again when the same snapshot arrives again", () => {
		changedBeforeLastCheck(editOnAuthor);
		mergeSnapshot(devices.author, holder);
		expect(readBackfillState(holder.db)?.updatedAt).toBe(rows(holder)[0]?.updated_at);
		catchUp();
		const position = readBackfillState(holder.db);

		mergeSnapshot(devices.author, holder);

		expect(readBackfillState(holder.db)).toEqual(position);
	});

	it("is offered to the devices that the author offers the change to, and to no others", () => {
		changedBeforeLastCheck(editOnAuthor);
		mergeSnapshot(devices.author, holder);
		catchUp();

		const member = devices.second.deviceId;
		const outsideTheSpace = "device-grantee";
		for (const store of [devices.author, holder]) {
			expect(offeredNewText(store, member)).toHaveLength(1);
			expect(offeredNewText(store, outsideTheSpace)).toEqual([]);
			store.db.exec(`UPDATE sync_peers SET projects_exclude_json = '["fixture"]'`);
			expect(offeredNewText(store, member)).toEqual([]);
		}
	});
});

describe("what a merged deletion records", () => {
	withHolder();

	it("queues the removal of the row's vectors", () => {
		forgetOnSecond();

		mergeSnapshot(devices.second, holder);

		const job = getMaintenanceJob(holder.db, VECTOR_MODEL_MIGRATION_JOB);
		expect(job?.metadata).toMatchObject({ pending_delete_memory_ids: [heldId] });
	});

	it("records the creator's own deletion as proof for a later move between Spaces", () => {
		const { author, authoredId } = devices;
		expect(author.forgetForUser(authoredId)).toBe(true);
		const [deleted] = rows(author);

		mergeSnapshot(author, holder);

		const clock = JSON.stringify([2, deleted?.updated_at, author.deviceId]);
		const stored = (sql: string) => holder.db.prepare(sql).pluck().all();
		expect(rows(holder)).toMatchObject([{ id: heldId, active: 0, body_text: SHARED_TEXT }]);
		expect(
			stored(`SELECT json_extract(metadata_json, '$.project_move_delete_clock') FROM memory_items`),
		).toEqual([clock]);
		expect(stored("SELECT person_delete_clock FROM memory_tombstones")).toEqual([clock]);
	});

	it("takes the place of an earlier removal from this device only", () => {
		const { db } = holder;
		db.prepare(`UPDATE memory_items SET active = 0, deleted_at = updated_at, rev = 2,
			updated_at = '2020-01-01T00:00:00.000Z'`).run();
		db.transaction(() => recordCopyRemovedHere(db, heldId))();
		expect(copyRemovedHere(db, heldId)).toBe(true);
		forgetOnSecond();

		expect(mergeSnapshot(devices.second, holder)).toMatchObject({ applied: 1, deleted: 0 });

		// Such a removal is never sent, and the deletion is.
		expect(copyRemovedHere(db, heldId)).toBe(false);
	});

	it("counts as another device's change to a copy created here, also after a backfill", () => {
		const { author, authoredId } = devices;
		forgetOnSecond();

		mergeSnapshot(devices.second, author);
		runReplicationBackfillSlice(author.db, { maxRuntimeMs: HOUR });

		expect(rows(author)).toMatchObject([{ id: authoredId, active: 0, body_text: SHARED_TEXT }]);
		const stored = (sql: string) => author.db.prepare(sql).pluck().all();
		expect(stored("SELECT op_id FROM memory_copy_foreign_writes")).toEqual([""]);
		expect(stored("SELECT write_path FROM memory_foreign_revisions")).toEqual(["bootstrap"]);
	});
});

describe("maintenance on a memory the creator holds as another device deleted it", () => {
	const DELETE_OPS = `SELECT op_type, clock_rev, clock_updated_at, clock_device_id, device_id, scope_id
		FROM replication_ops WHERE op_type = 'delete'`;
	const prepareOp = ({ db }: MemoryStore) =>
		runReplicationBackfillSlice(db, { maxRuntimeMs: HOUR });
	const tagInactive = ({ db }: MemoryStore) => backfillTagsText(db, { activeOnly: false });

	const orders: Record<string, Array<(store: MemoryStore) => unknown>> = {
		after: [prepareOp, tagInactive],
		before: [tagInactive, prepareOp],
	};

	it.each(Object.entries(orders))("stays here %s the deletion's op is prepared", (_name, steps) => {
		const { author, authoredId, second } = devices;
		forgetOnSecond();
		const [deleted] = rows(second);
		mergeSnapshot(second, author);
		const merged = rows(author);
		const offeredBefore = offeredToNewcomer(author);
		expect(storedTags(author)).toEqual([""]);

		for (const step of [...steps, prepareOp]) step(author);

		expect(storedTags(author)).toEqual(["discovery"]);
		expect(rows(author)).toEqual(merged);
		expect(merged).toMatchObject([{ id: authoredId, rev: 2, writer: second.deviceId }]);
		// One op, which is still the other device's own deletion.
		expect(author.db.prepare(DELETE_OPS).all()).toEqual([
			{
				op_type: "delete",
				clock_rev: 2,
				clock_updated_at: deleted?.updated_at,
				clock_device_id: second.deviceId,
				device_id: second.deviceId,
				scope_id: merged[0]?.scope_id,
			},
		]);
		expect(author.db.prepare("SELECT * FROM memory_tombstones").all()).toEqual([]);
		expect(offeredToNewcomer(author)).toEqual(offeredBefore);
	});

	it("is not redacted from what a scan read before the deletion arrived", () => {
		const { author, authoredId: memoryId, second } = devices;
		const secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
		// The creator's edit and the other device's later deletion both take revision 2.
		const now = "2026-01-01T00:00:00.000Z";
		writeMemoryRevision(author.db, { memoryId, changes: { body_text: `Use ${secret}.` }, now });
		forgetOnSecond();
		const [deleted] = rows(second);
		const opsOf = (deviceId: string) =>
			author.db
				.prepare("SELECT op_type, clock_rev FROM replication_ops WHERE clock_device_id = ?")
				.all(deviceId);
		const ownOps = opsOf(author.deviceId);
		let merged: ReturnType<typeof rows> = [];
		class MergingScanner extends SecretScanner {
			override scan(text: string) {
				if (merged.length === 0 && text.includes(secret)) {
					mergeSnapshot(second, author);
					merged = rows(author);
				}
				return super.scan(text);
			}
		}

		const result = scanSecretsRetroactive(author.db, { scanner: new MergingScanner() });
		prepareOp(author);

		const { updated_at, deleted_at } = deleted ?? {};
		const deletion = { rev: 2, active: 0, updated_at, deleted_at, writer: second.deviceId };
		expect(merged).toMatchObject([{ id: memoryId, ...deletion }]);
		expect(rows(author)).toEqual(merged);
		expect(result).toMatchObject({ updated: 0, staleWrites: 1, detections: [], samples: [] });
		const expectOnlyTheirDeletion = () => {
			expect(author.db.prepare(DELETE_OPS).all()).toEqual([
				{
					op_type: "delete",
					clock_rev: 2,
					clock_updated_at: updated_at,
					clock_device_id: second.deviceId,
					device_id: second.deviceId,
					scope_id: deleted?.scope_id,
				},
			]);
			expect(opsOf(author.deviceId)).toEqual(ownOps);
			expect(author.db.prepare("SELECT * FROM memory_tombstones").all()).toEqual([]);
		};
		expectOnlyTheirDeletion();

		// The next scan reads the deletion, so it redacts the text and leaves the clock.
		expect(scanSecretsRetroactive(author.db)).toMatchObject({ updated: 1, staleWrites: 0 });
		prepareOp(author);

		const [redacted] = rows(author);
		expect(redacted).toEqual({ ...merged[0], body_text: redacted?.body_text });
		expect(redacted?.body_text).not.toContain(secret);
		expectOnlyTheirDeletion();
	});
});

/** The item as a device sends it for the side of a move that a memory left. */
function retracted(item: SyncMemorySnapshotItem): SyncMemorySnapshotItem {
	const payload = { ...JSON.parse(item.payload_json ?? "{}"), inactive_kind: "retracted" };
	return { ...item, payload_json: JSON.stringify(payload) };
}

type ItemChange = (item: SyncMemorySnapshotItem) => SyncMemorySnapshotItem;
/** The same item as another version. */
const atClock =
	(clock_rev: number, clock_updated_at: string, clock_device_id: string): ItemChange =>
	(item) => ({ ...item, clock_rev, clock_updated_at, clock_device_id });
const LATER = "2036-01-01T00:00:00.000Z";
const NOTHING_CHANGED = { applied: 0, deleted: 0 };
const historyOf = ({ db }: MemoryStore) => db.prepare("DELETE FROM replication_ops");

/*
 * The second device only received the memory. An older version that a snapshot brings must not
 * appear beside a copy that this device made private or moved, also once the history is gone.
 */
describe("an older version than the copy that this device changed", () => {
	const changes: Record<string, (devices: SamePersonDevices) => unknown> = {
		"made private": ({ second, copyId }) => second.updateMemoryVisibility(copyId, "private"),
		"moved to another Space": ({ second, copyId }) =>
			second.reassignMemoryScope(copyId, OTHER_SPACE),
		"moved, then forgotten": ({ second, copyId }) => {
			second.reassignMemoryScope(copyId, OTHER_SPACE);
			second.forgetForUser(copyId);
		},
		"made private, then forgotten": ({ second, copyId }) => {
			second.updateMemoryVisibility(copyId, "private");
			second.forgetForUser(copyId);
		},
	};
	const snapshots = {
		merged: (change?: ItemChange) => mergeSnapshot(devices.author, devices.second, change),
		"read for the first time": (change?: ItemChange) =>
			replaceSnapshot(devices.author, devices.second, change),
	};
	const cases = Object.entries(changes).flatMap(([name, change]) =>
		Object.entries(snapshots).flatMap(([how, snapshot]) =>
			[false, true].map((pruned) => ({ name, change, how, snapshot, pruned })),
		),
	);

	it.each(cases)(
		"isn't added when it was $name and the snapshot is $how (history pruned: $pruned)",
		({ change, snapshot, pruned }) => {
			const { second } = devices;
			change(devices);
			if (pruned) historyOf(second).run();
			const before = rows(second);
			const received = receipts(second);

			expect(snapshot()).toMatchObject(NOTHING_CHANGED);

			expect(rows(second)).toEqual(before);
			expect(receipts(second)).toBe(received);
		},
	);

	it("isn't added either when another device wrote it", () => {
		const { author, second, copyId } = devices;
		second.updateMemoryVisibility(copyId, "private");
		const before = rows(second);
		expect(before).toMatchObject([{ rev: 2, writer: second.deviceId }]);

		const theirs = atClock(1, LATER, "device-newcomer");
		expect(mergeSnapshot(author, second, theirs)).toMatchObject(NOTHING_CHANGED);

		expect(rows(second)).toEqual(before);
	});

	it("isn't added at the same revision unless its time or then its device is later", () => {
		const { author, second, copyId } = devices;
		second.updateMemoryVisibility(copyId, "private");
		const [mine] = rows(second);
		const at = String(mine?.updated_at);
		for (const same of [
			atClock(2, "2020-01-01T00:00:00.000Z", "zz-later-device"),
			atClock(2, at, "a-device"),
			atClock(2, at, second.deviceId),
		])
			expect(mergeSnapshot(author, second, same)).toMatchObject(NOTHING_CHANGED);
		expect(rows(second)).toEqual([mine]);

		const winner = atClock(2, at, "zz-later-device");
		expect(mergeSnapshot(author, second, winner)).toMatchObject({ applied: 1, deleted: 0 });
		const later = atClock(2, LATER, "a-device");
		expect(mergeSnapshot(author, second, later)).toMatchObject({ applied: 1, deleted: 0 });
	});

	it("isn't added beside a private copy that another device of the user changed last", () => {
		const { author, second, copyId } = devices;
		second.updateMemoryVisibility(copyId, "private");
		second.db
			.prepare(
				"UPDATE memory_items SET metadata_json = json_set(metadata_json, '$.clock_device_id', ?)",
			)
			.run("device-newcomer");
		const before = rows(second);

		expect(mergeSnapshot(author, second)).toMatchObject(NOTHING_CHANGED);

		expect(rows(second)).toEqual(before);
	});

	it("isn't added beside the creator's private copy, who can share it again", () => {
		const { author, authoredId, second } = devices;
		author.updateMemoryVisibility(authoredId, "private");
		historyOf(author).run();
		const before = rows(author);

		expect(mergeSnapshot(second, author)).toMatchObject(NOTHING_CHANGED);

		expect(rows(author)).toEqual(before);
		expect(author.updateMemoryVisibility(authoredId, "shared").visibility).toBe("shared");
	});
});

it("leaves a memory created here in its session when another device sends a newer version", () => {
	const { author, second, authoredId } = devices;
	const session = author.db.prepare(`SELECT m.id, m.rev, s.cwd FROM memory_items m
		JOIN sessions s ON s.id = m.session_id`);

	mergeSnapshot(second, author, (item) => ({ ...item, clock_rev: 3 }));

	expect(session.all()).toEqual([{ id: authoredId, rev: 3, cwd: "/fixture" }]);
});

describe("a snapshot after this device changed its copy", () => {
	const added = { rev: 1, active: 1, visibility: "shared", body_text: SHARED_TEXT };

	it.each(["private", "moved"])("replaces the %s copy with a later version", (state) => {
		const { author, second, copyId } = devices;
		if (state === "private") second.updateMemoryVisibility(copyId, "private");
		else second.reassignMemoryScope(copyId, OTHER_SPACE);
		const [mine] = rows(second);

		const later = atClock(9, LATER, author.deviceId);
		mergeSnapshot(author, second, later);

		expect(rows(second)).toEqual([expect.objectContaining({ ...added, id: mine?.id, rev: 9 })]);
	});

	it("lists a version that could be for one of two copies", () => {
		const { author, second, copyId } = devices;
		second.updateMemoryVisibility(copyId, "private");
		second.db.prepare("UPDATE memory_items SET rev = 5").run();
		addSibling(second, { rev: 1, visibility: "shared" });
		const before = rows(second);

		const between = atClock(3, LATER, author.deviceId);
		expect(mergeSnapshot(author, second, between)).toMatchObject({ applied: 0, deleted: 0 });

		expect(rows(second)).toEqual(before);
		const listed = second.db.prepare("SELECT reason FROM unapplied_changes").pluck().all();
		expect(listed).toEqual(["two_copies"]);
	});

	it("gives the shared copy a version older than the private one when it replaces the Space", () => {
		const { author, second, copyId } = devices;
		second.updateMemoryVisibility(copyId, "private");
		second.db.prepare("UPDATE memory_items SET rev = 5").run();
		addSibling(second, { rev: 1, visibility: "shared" });
		const [mine] = rows(second);

		const between = atClock(3, LATER, author.deviceId);
		expect(replaceSnapshot(author, second, between)).toMatchObject({ applied: 1, deleted: 1 });

		expect(rows(second)).toEqual([mine, expect.objectContaining({ ...added, rev: 3 })]);
	});

	it("adds another device's deletion that is older than the private copy", () => {
		const { author, authoredId, second, copyId } = devices;
		second.forget(copyId);
		author.updateMemoryVisibility(authoredId, "private");
		writeMemoryRevision(author.db, { memoryId: authoredId, changes: { body_text: "Mine." } });
		const [mine] = rows(author);
		const [deleted] = rows(second);

		expect(mergeSnapshot(second, author)).toMatchObject({ applied: 1, deleted: 0 });

		const { updated_at } = deleted ?? {};
		const deletion = { active: 0, rev: 2, updated_at, writer: second.deviceId, body_text: "" };
		expect(rows(author)).toEqual([mine, expect.objectContaining(deletion)]);
	});

	/** The copy in another Space has a newer version, though no move by this device put it there. */
	it.each<[string, string]>([
		["was never moved", "json_remove(metadata_json, '$.last_scope_reassignment')"],
		[
			"was last changed by another device",
			"json_set(metadata_json, '$.clock_device_id', 'device-newcomer')",
		],
	])("adds no older version when the copy elsewhere %s", (_name, metadata) => {
		const { author, second, copyId } = devices;
		second.reassignMemoryScope(copyId, OTHER_SPACE);
		second.db.prepare(`UPDATE memory_items SET metadata_json = ${metadata}`).run();
		const [elsewhere] = rows(second);

		expect(mergeSnapshot(author, second)).toMatchObject({ applied: 0, deleted: 0 });

		expect(rows(second)).toEqual([elsewhere]);
	});

	it("adds another memory", () => {
		const { author, second, copyId } = devices;
		second.updateMemoryVisibility(copyId, "private");
		const [mine] = rows(second);

		const another: ItemChange = (item) => ({ ...item, entity_id: `${item.entity_id}-other` });
		expect(mergeSnapshot(author, second, another)).toMatchObject({ applied: 1, deleted: 0 });

		expect(rows(second)).toEqual([mine, expect.objectContaining(added)]);
	});
});
