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
	deliver,
	mergeSnapshot,
	offeredToNewcomer,
	openHolder,
	openSamePersonDevices,
	PERSONAL_SPACE,
	returnCopy,
	type SamePersonDevices,
	SHARED_TEXT,
} from "./memory-sharing-test-fixtures.js";
import { runReplicationBackfillSlice } from "./replication-backfill.js";
import { SecretScanner } from "./secret-scanner.js";
import { echoesPrivateOriginal } from "./snapshot-private-echo.js";
import type { MemoryStore } from "./store.js";
import {
	applyReplicationOps,
	backfillReplicationOps,
	filterReplicationOpsForSync,
	hasUnsyncedSharedMemoryChanges,
	loadReplicationOpsSince,
	recordScopeReassignment,
} from "./sync-replication.js";
import type { SyncMemorySnapshotItem } from "./types.js";
import { VECTOR_MODEL_MIGRATION_JOB } from "./vector-migration.js";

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
	const sibling = { ...row, ...columns };
	const names = Object.keys(sibling);
	const insert = db.prepare(`INSERT INTO memory_items(id, ${names})
		VALUES ((SELECT MAX(id) + 1 FROM memory_items), ${names.map((name) => `@${name}`)})`);
	return Number(insert.run(sibling).lastInsertRowid);
}

/** A third device, which also received the author's memory. */
let holder: MemoryStore;
let heldId: number;

function withHolder(): void {
	beforeEach(async () => {
		({ holder, id: heldId } = await openHolder(devices.author));
	});

	afterEach(() => holder.close());
}

/** The second device deletes the memory that the author created. */
const forgetOnSecond = () => expect(devices.second.forgetForUser(devices.copyId)).toBe(true);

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
		expect(applyReplicationOps(holder.db, sent, holder.deviceId)).toMatchObject({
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

describe("what a merged deletion records", () => {
	withHolder();

	it("has its op prepared even when the deletion is older than the last check", () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		forgetOnSecond();
		vi.setSystemTime(Date.now() + HOUR);
		expect(runReplicationBackfillSlice(holder.db, { maxRuntimeMs: HOUR }).complete).toBe(true);
		expect(hasUnsyncedSharedMemoryChanges(holder.db).dirty).toBe(false);

		mergeSnapshot(devices.second, holder);
		runReplicationBackfillSlice(holder.db, { maxRuntimeMs: HOUR });

		expect(hasUnsyncedSharedMemoryChanges(holder.db).dirty).toBe(false);
	});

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
/** Changes the item's content and leaves its clock as it was. */
const withContent =
	(content: Record<string, unknown>): ItemChange =>
	(item) => ({
		...item,
		payload_json: JSON.stringify({ ...JSON.parse(item.payload_json ?? "{}"), ...content }),
	});
const onAuthor = (sql: string) => () => devices.author.db.prepare(sql).run();
/** Changes the op for the version that the author shared. */
const inHistory = (assignment: string) =>
	onAuthor(`UPDATE replication_ops SET ${assignment} WHERE clock_rev = 1`);
/** Makes the op for that version name another stored copy. */
function nameCopyInHistory(copyId: string | null): void {
	const { db } = devices.author;
	const opId = db
		.prepare(`SELECT op_id FROM replication_ops WHERE clock_rev = 1
			AND entity_id = (SELECT import_key FROM memory_items WHERE id = ?)`)
		.pluck()
		.get(devices.authoredId);
	db.prepare("DELETE FROM replication_op_copies WHERE op_id = ?").run(opId);
	db.prepare("INSERT INTO replication_op_copies VALUES (?, ?)").run(opId, copyId);
}
const editPrivately = ({ author, authoredId: memoryId }: SamePersonDevices) =>
	writeMemoryRevision(author.db, { memoryId, changes: { body_text: "Private words." } });

/** The memory had these concepts, and the other device derived these tags from it. */
const withConcepts = (concepts: unknown[], tags_text: string) => ({
	happen: inHistory(
		`payload_json = json_set(payload_json, '$.concepts', json('${JSON.stringify(concepts)}'))`,
	),
	change: withContent({ concepts, tags_text }),
});

describe("an echo of what the creator shared before Only me", () => {
	const later: Record<string, { happen?(): unknown; change?: ItemChange }> = {
		"right after Only me": {},
		"after a private edit": { happen: () => editPrivately(devices) },
		"after the creator deleted the private copy": {
			happen: () => devices.author.forgetForUser(devices.authoredId),
		},
		"when the other device left the tags blank": { change: withContent({ tags_text: "" }) },
		"with a concept that isn't text": withConcepts([{ toString: null }, "Sync"], "discovery sync"),
		"with a number that an older release made a tag of": withConcepts(
			[5, "Sync"],
			"discovery 5 sync",
		),
		"when the op's content doesn't name its writer": {
			happen: inHistory(
				"payload_json = json_remove(payload_json, '$.metadata_json.clock_device_id')",
			),
		},
	};

	it.each(Object.entries(later))("adds no second copy %s", (_name, { happen, change }) => {
		const { author, authoredId, second } = devices;
		author.updateMemoryVisibility(authoredId, "private");
		happen?.();
		const before = rows(author);

		// The second device filled in the tags that the memory was saved without.
		expect(storedTags(author)).toEqual([""]);
		expect(storedTags(second)).toEqual(["discovery"]);
		expect(mergeSnapshot(second, author, change)).toMatchObject({ applied: 0, deleted: 0 });

		expect(rows(author)).toEqual(before);
		expect(receipts(author)).toBe(0);
	});

	it("adds no second copy of an edited version with every kind of content", () => {
		const { author, authoredId: memoryId, second } = devices;
		const metadata = author.db.prepare("SELECT metadata_json FROM memory_items").pluck().get();
		const changes = {
			title: "Build steps",
			subtitle: "Which tool",
			narrative: "They switched tools.",
			facts: JSON.stringify(["oldtool builds", "newtool doesn't"]),
			concepts: JSON.stringify(["how-it-works"]),
			files_read: JSON.stringify(["src/build.ts"]),
			files_modified: "[]",
			tags_text: "build tools",
			confidence: 0.35,
			metadata_json: JSON.stringify({ ...JSON.parse(String(metadata)), note: { list: [1, 2] } }),
		};
		writeMemoryRevision(author.db, { memoryId, changes });
		deliver(author, second);
		author.updateMemoryVisibility(memoryId, "private");
		const before = rows(author);
		expect(before).toMatchObject([{ rev: 3, visibility: "private" }]);

		expect(mergeSnapshot(second, author)).toMatchObject({ applied: 0, deleted: 0 });

		expect(rows(author)).toEqual(before);
	});

	it("lets the creator share it again", () => {
		const { author, authoredId, second } = devices;
		author.updateMemoryVisibility(authoredId, "private");

		mergeSnapshot(second, author);

		expect(author.updateMemoryVisibility(authoredId, "shared").visibility).toBe("shared");
	});
});

describe("a snapshot item that isn't shown to be such an echo", () => {
	const NEW_CLOCK = "2026-01-01T00:00:00.000Z";
	const SECOND_WROTE =
		"metadata_json = json_set(metadata_json, '$.clock_device_id', 'device-second')";
	const onSecond = (assignments: string) => () =>
		devices.second.db.prepare(`UPDATE memory_items SET ${assignments}`).run();

	/** What differs from an echo, and what the copy that it adds then holds. */
	const kept: Record<string, { happen?(): unknown; change?: ItemChange; adds?: object }> = {
		"another device's edit that is older than the private one": {
			happen: onSecond(
				`rev = 2, body_text = 'Their words.', updated_at = '${NEW_CLOCK}', ${SECOND_WROTE}`,
			),
			adds: { rev: 2, body_text: "Their words.", writer: "device-second" },
		},
		"other text with the same clock": {
			change: withContent({ body_text: "Other words." }),
			adds: { body_text: "Other words." },
		},
		"other tags with the same clock": { change: withContent({ tags_text: "other" }) },
		"other metadata with the same clock": {
			change: withContent({ metadata_json: { note: "other" } }),
		},
		"a deletion with the same clock": {
			change: (item) => ({ ...item, op_type: "delete" }),
			adds: { active: 0 },
		},
		"another time": { happen: onSecond(`updated_at = '${NEW_CLOCK}'`) },
		"another revision": { happen: onSecond("rev = 2"), adds: { rev: 2 } },
		"another writer": { happen: onSecond(SECOND_WROTE), adds: { writer: "device-second" } },
		"a version that another device wrote": {
			happen: inHistory("clock_device_id = 'device-second'"),
		},
		"a version recorded as a deletion": { happen: inHistory("op_type = 'delete'") },
		"a version whose op was pruned": { happen: onAuthor("DELETE FROM replication_ops") },
		"a version shared in another Space": { happen: inHistory(`scope_id = '${PERSONAL_SPACE}'`) },
		"a version shared in another Space, where the copy is now": {
			happen: () => {
				inHistory(`scope_id = '${PERSONAL_SPACE}'`)();
				onAuthor(`UPDATE memory_items SET scope_id = '${PERSONAL_SPACE}'`)();
			},
		},
		"a version that isn't known to be of this copy": {
			happen: () => nameCopyInHistory("another-copy"),
		},
		"a version of a copy that isn't known to be created here": {
			happen: onAuthor("DELETE FROM memory_copy_creations"),
		},
	};

	it.each(Object.entries(kept))("is added: %s", (_name, { happen, change, adds }) => {
		const { author, authoredId, second } = devices;
		author.updateMemoryVisibility(authoredId, "private");
		editPrivately(devices);
		happen?.();
		const [original] = rows(author);
		expect(original).toMatchObject({ rev: 3, visibility: "private" });

		expect(mergeSnapshot(second, author, change)).toMatchObject({ applied: 1, deleted: 0 });

		const added = { rev: 1, active: 1, visibility: "shared", body_text: SHARED_TEXT, ...adds };
		expect(rows(author)).toEqual([original, expect.objectContaining(added)]);
		expect(receipts(author)).toBe(1);
	});

	it("is added when it is another device's edit that this copy took before Only me", () => {
		const { author, authoredId, second } = devices;
		returnCopy(devices);
		// The op it came with is gone, and a backfill wrote one that names this copy.
		author.db.prepare("DELETE FROM replication_ops").run();
		backfillReplicationOps(author.db);
		author.updateMemoryVisibility(authoredId, "private");
		const [original] = rows(author);

		expect(mergeSnapshot(second, author)).toMatchObject({ applied: 1, deleted: 0 });

		expect(rows(author)).toEqual([original, expect.objectContaining({ rev: 3, active: 1 })]);
	});

	it("records another device's deletion that is older than the private copy", () => {
		const { author, authoredId, second, copyId } = devices;
		second.forget(copyId);
		author.updateMemoryVisibility(authoredId, "private");
		editPrivately(devices);
		const [original] = rows(author);
		const [deleted] = rows(second);

		expect(mergeSnapshot(second, author)).toMatchObject({ applied: 1, deleted: 0 });

		expect(rows(author)).toEqual([
			original,
			expect.objectContaining({
				active: 0,
				rev: 2,
				updated_at: deleted?.updated_at,
				writer: second.deviceId,
				body_text: "",
			}),
		]);
		expect(receipts(author)).toBe(1);
	});

	it("is added to a Space the private copy isn't in", () => {
		const { author, authoredId, second } = devices;
		author.updateMemoryVisibility(authoredId, "private");
		author.reassignMemoryScope(authoredId, PERSONAL_SPACE);
		const [original] = rows(author);

		expect(mergeSnapshot(second, author)).toMatchObject({ applied: 1, deleted: 0 });

		expect(rows(author)).toEqual([original, expect.objectContaining({ visibility: "shared" })]);
	});

	it("is added on a device that only received the memory", () => {
		const { author, second, copyId } = devices;
		second.updateMemoryVisibility(copyId, "private");
		const [received] = rows(second);

		expect(mergeSnapshot(author, second)).toMatchObject({ applied: 1, deleted: 0 });

		expect(rows(second)).toEqual([
			received,
			expect.objectContaining({ rev: 1, visibility: "shared", body_text: SHARED_TEXT }),
		]);
	});
});

/** Moves the author's memory out of the Space and back, and sends the other device both moves. */
function moveAwayAndBack({ author, authoredId: memoryId, second }: SamePersonDevices): void {
	const { deviceId, db } = author;
	const [home] = rows(author);
	const space = String(home?.scope_id);
	for (const [oldScopeId, newScopeId] of [
		[space, PERSONAL_SPACE],
		[PERSONAL_SPACE, space],
	] as const) {
		const operationId = `move-to-${newScopeId}`;
		recordScopeReassignment(db, { operationId, memoryId, oldScopeId, newScopeId, deviceId });
	}
	const [stored] = loadReplicationOpsSince(db, null, 100, deviceId, space);
	const options = { localDeviceId: deviceId, supportsReassignScope: true };
	const [ops] = filterReplicationOpsForSync(db, stored, second.deviceId, options);
	expect(ops.map(({ op_type }) => op_type)).toEqual(["reassign_scope", "reassign_scope"]);
	const result = applyReplicationOps(second.db, ops, second.deviceId, second.scanner, {
		inboundScopeValidation: { peerDeviceId: deviceId },
	});
	expect(result).toMatchObject({ applied: 2, errors: [] });
}

describe("an echo of a version that the creator shared by moving it to the Space", () => {
	/** Changes the content of the op for the move to the Space. */
	const inMove = (change: string) => () => {
		const { author } = devices;
		const [copy] = rows(author);
		const update = author.db.prepare(`UPDATE replication_ops SET ${change}
			WHERE op_type = 'reassign_scope' AND scope_id = ? AND clock_rev = 3`);
		expect(update.run(copy?.scope_id).changes).toBe(1);
	};
	const inEnvelope = (assignments: string) =>
		inMove(`payload_json = json_set(payload_json, ${assignments})`);

	beforeEach(() => {
		moveAwayAndBack(devices);
		devices.author.updateMemoryVisibility(devices.authoredId, "private");
	});

	it.each([
		["right after Only me", () => {}],
		["after a private edit", () => editPrivately(devices)],
	])("adds no second copy %s", (_name, happen) => {
		const { author, second } = devices;
		happen();
		const before = rows(author);
		expect(rows(second)).toMatchObject([{ rev: 3, writer: author.deviceId }]);

		expect(mergeSnapshot(second, author)).toMatchObject({ applied: 0, deleted: 0 });

		expect(rows(author)).toEqual(before);
		expect(receipts(author)).toBe(0);
	});

	const kept: Record<string, { happen?(): unknown; change?: ItemChange; body?: string }> = {
		"other text": { change: withContent({ body_text: "Other words." }), body: "Other words." },
		"an item that names a move itself": { change: withContent({ side: "new" }) },
		"a move with a field nobody knows": { happen: inEnvelope("'$.note', 'other'") },
		"a move of another memory": { happen: inEnvelope("'$.memory_id', 'another-key'") },
		"a move at another revision": { happen: inEnvelope("'$.revision', 2") },
		"a move to another Space": { happen: inEnvelope(`'$.new_scope_id', '${PERSONAL_SPACE}'`) },
		"a move without its operation": {
			happen: inMove("payload_json = json_remove(payload_json, '$.operation_id')"),
		},
		"the side of a move that left the Space": {
			happen: inEnvelope(`'$.side', 'old', '$.old_scope_id', scope_id,
				'$.new_scope_id', '${PERSONAL_SPACE}'`),
		},
		"an ordinary version that names a move": { happen: inMove("op_type = 'upsert'") },
	};

	it.each(Object.entries(kept))("is not assumed for %s", (_name, { happen, change, body }) => {
		const { author, second } = devices;
		happen?.();
		const [original] = rows(author);

		expect(mergeSnapshot(second, author, change)).toMatchObject({ applied: 1, deleted: 0 });

		const added = { rev: 3, active: 1, visibility: "shared", body_text: body ?? SHARED_TEXT };
		expect(rows(author)).toEqual([original, expect.objectContaining(added)]);
	});
});

/* A merge finds a shared copy in the Space before it looks for an echo, so these ask directly. */
describe("the copy that a snapshot item is checked against", () => {
	/** The other device's item, from a merge that changes nothing. */
	function itemFromSecond(): SyncMemorySnapshotItem {
		const items: SyncMemorySnapshotItem[] = [];
		const keep: ItemChange = (item) => {
			items.push(item);
			return item;
		};
		expect(mergeSnapshot(devices.second, devices.author, keep)).toMatchObject({ applied: 0 });
		return items[0] as SyncMemorySnapshotItem;
	}
	const isEcho = (item: SyncMemorySnapshotItem) => {
		const { scope_id } = JSON.parse(item.payload_json ?? "{}");
		return echoesPrivateOriginal(devices.author.db, item, scope_id);
	};

	it.each([["shared"], [null]])("has to be private, and not %s", (visibility) => {
		const { author, authoredId } = devices;
		const item = itemFromSecond();
		author.updateMemoryVisibility(authoredId, "private");
		expect(isEcho(item)).toBe(true);

		author.db.prepare("UPDATE memory_items SET visibility = ?").run(visibility);

		expect(isEcho(item)).toBe(false);
	});

	it("has to be of the same memory", () => {
		const { author, authoredId } = devices;
		const item = itemFromSecond();
		author.updateMemoryVisibility(authoredId, "private");
		const session = author.startSession({ cwd: "/fixture", project: "fixture" });
		const otherId = author.remember(session, "discovery", "Another", "Other words.", 0.8, [], {
			visibility: "private",
		});
		expect(otherId).not.toBe(authoredId);
		author.db
			.prepare(
				"UPDATE memory_items SET scope_id = (SELECT scope_id FROM memory_items WHERE id = ?)",
			)
			.run(authoredId);
		expect(isEcho(item)).toBe(true);

		nameCopyInHistory(storedCopyId(author.db, otherId));

		expect(isEcho(item)).toBe(false);
	});
});
