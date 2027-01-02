/* What marks a copy created here as changed by another device: each write path, what must leave
 * it unmarked, the schema step that introduced the mark, and the writes of an earlier release. */
import { join } from "node:path";
import Database from "better-sqlite3";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { asEarlierRelease, stepsForOpenStore } from "./exclusive-store-upgrade-test-fixtures.js";
import { rewindCopyWrites } from "./learning-capture-fixtures.js";
import { confirmedOwnSender } from "./memory-author-test-fixtures.js";
import { now, reset, useLocalCaptureFixture } from "./memory-local-capture-test-fixtures.js";
import { SHARING_REFUSAL } from "./memory-sharing-test-fixtures.js";
import { recordProjectBoundaryMigration } from "./project-boundary-migration-records.js";
import { keepMoveCopy } from "./project-move-arrival.js";
import { applySchemaMigrations } from "./schema-migrations.js";
import { refreshTestScopeRows } from "./scope-membership-cache-test-fixtures.js";
import { MemoryStore } from "./store.js";
import { applyBootstrapSnapshot, mergeBootstrapSnapshot } from "./sync-bootstrap.js";
import { applyReplicationOps, backfillReplicationOps } from "./sync-replication.js";
import { pairedSender, pairedSnapshotSender } from "./test-utils.js";
import type { ReplicationOp, SyncMemorySnapshotItem } from "./types.js";

/** An earlier release doesn't check who wrote an arriving memory. */
const check = vi.hoisted(() => ({ on: true }));
vi.mock("./memory-author-switch.js", () => ({
	get MEMORY_AUTHOR_CHECK_ENABLED() {
		return check.on;
	},
}));

const { fixture, remember, captureOp, row, enroll, factRows } = useLocalCaptureFixture();
const DEVICE = "capture-device";
const PEER = "peer";
/** Spaces that this device and the peer are proven members of. */
const SPACE = "local-space";
const OTHER_SPACE = "other-local-space";
const marks = () =>
	(factRows("memory_copy_foreign_writes") as { op_id: string | null }[]).filter(
		({ op_id }) => op_id !== null,
	);

beforeEach(() => {
	const { db } = fixture.store;
	const space = db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type,
		coordinator_id, group_id, membership_epoch, status, created_at, updated_at)
		VALUES (?, 'Space', 'team', 'coordinator', 'coordinator', 'group', 1, 'active', ?, ?)`);
	const member = db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status,
		membership_epoch, updated_at) VALUES (?, ?, 'member', 'active', 1, ?)`);
	for (const id of [SPACE, OTHER_SPACE]) {
		space.run(id, now, now);
		for (const device of [DEVICE, PEER]) member.run(id, device, now);
	}
	db.prepare(`INSERT INTO project_scope_mappings(workspace_identity, project_pattern, scope_id,
		priority, source, created_at, updated_at)
		VALUES ('/tmp/test', '/tmp/test', ?, 100, 'user', ?, ?)`).run(SPACE, now, now);
});

/** Enrolls this device, which makes the Spaces readable, and confirms the peer as the person's own. */
async function enrollWithPeer(): Promise<void> {
	const publicKey = enroll(DEVICE);
	const { store, keysDir } = fixture;
	confirmedOwnSender(store, PEER);
	await refreshTestScopeRows(store.db, { [DEVICE]: publicKey }, { keysDir });
}

/** Applies ops as the peer sent them. */
const receive = (ops: ReplicationOp[]) =>
	applyReplicationOps(
		fixture.store.db,
		ops,
		fixture.store.deviceId,
		undefined,
		pairedSender(fixture.store.db, PEER),
	);

/** Applies a snapshot as the peer sent it. */
const receiveSnapshot = (
	write: typeof applyBootstrapSnapshot,
	items: SyncMemorySnapshotItem[],
	scope_id: string,
) =>
	write(
		fixture.store.db,
		PEER,
		items,
		{ ...reset, scope_id },
		undefined,
		pairedSnapshotSender(fixture.store.db, fixture.store.deviceId, PEER),
	);

function peerOp(id: number, change: Partial<ReplicationOp> = {}): ReplicationOp {
	const op = captureOp(id);
	return {
		...op,
		op_id: `peer-${op.op_id}`,
		device_id: PEER,
		clock_device_id: PEER,
		clock_rev: op.clock_rev + 100,
		...change,
	};
}

function reassignment(id: number, side: "old" | "new", clock: string): ReplicationOp {
	const op = peerOp(id, { clock_device_id: clock });
	const move = {
		...(side === "new" && JSON.parse(op.payload_json ?? "{}")),
		operation_id: "peer-move",
		memory_id: op.entity_id,
		old_scope_id: SPACE,
		new_scope_id: OTHER_SPACE,
		revision: op.clock_rev,
		side,
		...(side === "new" && { scope_id: OTHER_SPACE }),
	};
	const scope = side === "new" ? OTHER_SPACE : SPACE;
	return { ...op, op_type: "reassign_scope", scope_id: scope, payload_json: JSON.stringify(move) };
}

function snapshotItem(op: ReplicationOp): SyncMemorySnapshotItem {
	const { payload_json } = op;
	if (payload_json === null) throw new Error("Fixture op has no payload");
	return { ...op, op_type: "upsert", payload_json };
}

function apply(op: ReplicationOp): void {
	const result = receive([op]);
	expect(result).toMatchObject({ applied: 1, errors: [] });
}

/** Files a synced copy beside the hidden one, then removes it with a Space that shares nothing. */
function visitBySeparateCopy(id: number): void {
	const { store } = fixture;
	const item = snapshotItem(peerOp(id));
	const held = store.db.prepare("SELECT id FROM memory_items").pluck().all() as number[];
	for (const each of held) store.updateMemoryVisibility(each, "private");
	expect(receiveSnapshot(applyBootstrapSnapshot, [item], SPACE)).toMatchObject({ applied: 1 });
	expect(receiveSnapshot(applyBootstrapSnapshot, [], SPACE)).toMatchObject({ deleted: 1 });
}

/** Whether Only me then Share works, on a copy an earlier delete may have hidden. */
function canShare(id: number): boolean {
	const { store } = fixture;
	store.db.prepare("UPDATE memory_items SET active = 1, deleted_at = NULL WHERE id = ?").run(id);
	store.updateMemoryVisibility(id, "private");
	try {
		return store.updateMemoryVisibility(id, "shared").visibility === "shared";
	} catch (error) {
		expect(error).toMatchObject({ message: SHARING_REFUSAL });
		return false;
	}
}

/** Gives the copy a revision whose op was never recorded. */
function leaveUnrecorded(
	id: number,
	{ clock_rev, clock_updated_at }: Pick<ReplicationOp, "clock_rev" | "clock_updated_at">,
): void {
	fixture.store.db
		.prepare("UPDATE memory_items SET rev = ?, updated_at = ? WHERE id = ?")
		.run(clock_rev, clock_updated_at, id);
}

function reopen(): void {
	fixture.store.close();
	fixture.store = new MemoryStore(join(fixture.dir, "memory.sqlite"), { keysDir: fixture.keysDir });
}

const changesInPlace: Record<string, (id: number, clock: string) => ReplicationOp> = {
	"an update": (id, clock) => peerOp(id, { clock_device_id: clock }),
	"a delete": (id, clock) => peerOp(id, { clock_device_id: clock, op_type: "delete" }),
	"a move out of its Space": (id, clock) => reassignment(id, "old", clock),
	"a move into a Space": (id, clock) => reassignment(id, "new", clock),
};
// The path decides, whatever the clock says.
const matrix = Object.entries(changesInPlace).flatMap(([name, change]) =>
	(["its sender", "this device"] as const).map((clock) => ({ name, change, clock })),
);

it.each(matrix)(
	"marks a copy that $name changes, with the clock of $clock",
	async ({ change, clock }) => {
		await enrollWithPeer();
		const [id, other] = [remember(), remember("Another capture")];
		visitBySeparateCopy(id);
		expect(marks()).toEqual([]);

		apply(change(id, clock === "its sender" ? PEER : fixture.store.deviceId));

		expect(marks()).toHaveLength(1);
		reopen();
		expect(canShare(id)).toBe(false);
		expect(canShare(other)).toBe(true);
		for (const erase of [
			"DELETE FROM memory_copy_foreign_writes",
			"UPDATE memory_copy_foreign_writes SET op_id = NULL",
		])
			expect(() => fixture.store.db.exec(erase)).toThrow("memory_copy_identity_immutable");
	},
);

it("marks a summary that a delete changes", async () => {
	await enrollWithPeer();
	const { store, sessionId } = fixture;
	const id = store.remember(sessionId, "session_summary", "Summary", "Summary body", 0.8);

	apply(peerOp(id, { op_type: "delete" }));

	expect(row(id).active).toBe(0);
	expect(marks()).toHaveLength(1);
	expect(canShare(id)).toBe(false);
});

it("records nothing for a copy received from another device", async () => {
	await enrollWithPeer();
	const sent = peerOp(remember(), { entity_id: "received" });
	const payload = { ...JSON.parse(sent.payload_json ?? "{}"), origin_device_id: PEER };
	const op = { ...sent, payload_json: JSON.stringify(payload) };
	apply({ ...op, op_id: "received" });
	const { db } = fixture.store;
	const received = db.prepare("SELECT id FROM memory_items WHERE import_key = 'received'");
	// An op recorded here gives the copy an identity.
	captureOp(received.pluck().get() as number);
	apply({ ...op, op_id: "update", clock_rev: op.clock_rev + 1 });

	expect(factRows("memory_copy_foreign_writes")).toEqual([]);
});

it("leaves the copy unmarked when the update is stale or fails", async () => {
	await enrollWithPeer();
	const id = remember();
	const { db } = fixture.store;
	const stale = peerOp(id, { clock_rev: 0 });
	expect(receive([stale])).toMatchObject({ applied: 0, conflicts: 1 });
	// An echo of this device's own revision.
	const echo = { ...captureOp(id), op_id: "echo", device_id: PEER };
	expect(receive([echo])).toMatchObject({ applied: 0, conflicts: 1 });
	db.exec(`CREATE TRIGGER fail_apply BEFORE INSERT ON replication_ops WHEN NEW.device_id = 'peer'
		BEGIN SELECT RAISE(ABORT, 'apply_failed'); END`);
	const failed = receive([{ ...peerOp(id), op_id: "failed" }]);
	expect(failed).toMatchObject({ applied: 0, errors: [expect.stringContaining("apply_failed")] });
	db.exec("DROP TRIGGER fail_apply");

	expect(marks()).toEqual([]);
	expect(canShare(id)).toBe(true);
});

it("doesn't take another op for a revision that has no recorded op", async () => {
	await enrollWithPeer();
	const [id, other] = [remember(), remember("Another capture")];
	const { store } = fixture;
	store.updateMemoryVisibility(id, "private");
	const [late, otherOp] = [peerOp(id), peerOp(other)];
	const revision = { clock_rev: 5, clock_updated_at: "2026-12-01T00:00:00.000Z" };
	leaveUnrecorded(id, revision);

	const stale = [
		{ ...late, ...revision, op_id: "older-revision", clock_rev: 4 },
		{ ...late, ...revision, op_id: "older-time", clock_updated_at: "2020-01-01T00:00:00.000Z" },
	];
	expect(receive(stale)).toMatchObject({ conflicts: 2 });
	// Another memory, at the same revision and time.
	apply({ ...otherOp, ...revision });

	expect(marks()).toHaveLength(1);
	expect(store.updateMemoryVisibility(id, "shared").visibility).toBe("shared");
	expect(canShare(other)).toBe(false);
});

it.each([
	["its op", "replication_ops"],
	["the copy its op names", "replication_op_copies"],
])("keeps a copy shareable when Only me can't record %s", async (_name, table) => {
	await enrollWithPeer();
	const [id, changed, other] = [remember(), remember("Changed"), remember("Other")];
	const { store } = fixture;
	const late = { ...peerOp(id), op_id: "late", clock_device_id: "another-device" };
	apply(peerOp(changed));
	leaveUnrecorded(other, { clock_rev: 5, clock_updated_at: now });
	const before = factRows("memory_copy_foreign_writes");
	expect(before).toHaveLength(2);

	store.db.exec(`CREATE TRIGGER fail_record BEFORE INSERT ON ${table}
		BEGIN SELECT RAISE(ABORT, 'record_failed'); END`);
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	for (const each of [id, changed]) store.updateMemoryVisibility(each, "private");
	expect(warn.mock.calls.flat().filter((line) => line.includes("record_failed"))).toHaveLength(2);
	warn.mockRestore();
	store.db.exec("DROP TRIGGER fail_record");

	// At the same revision and time, from a device whose ID sorts first, so the edit stands.
	const { rev, updated_at } = row(id) as { rev: number; updated_at: string };
	const tied = { ...late, clock_rev: rev, clock_updated_at: updated_at };
	expect(receive([tied])).toMatchObject({ conflicts: 1 });

	expect(row(id).visibility).toBe("private");
	expect(factRows("memory_copy_foreign_writes")).toEqual(before);
	expect(store.updateMemoryVisibility(id, "shared").visibility).toBe("shared");
	expect(canShare(changed)).toBe(false);
});

it("doesn't take an echo of its own revision for a change once its ops are pruned", async () => {
	await enrollWithPeer();
	const id = remember();
	const { store } = fixture;
	store.updateMemoryVisibility(id, "private");
	const echo = { ...captureOp(id), op_id: "echo", device_id: PEER };
	store.db.exec("DELETE FROM replication_ops");

	expect(receive([echo])).toMatchObject({ conflicts: 1 });

	expect(marks()).toEqual([]);
	expect(canShare(id)).toBe(true);
});

it("keeps the mark when this device records the pruned op again under the same ID", async () => {
	await enrollWithPeer();
	const id = remember();
	const { store } = fixture;
	const op = peerOp(id);
	// The ID every release gives an op it records late, for whichever device wrote the revision.
	const op_id = `backfill:memory_item:${op.entity_id}:${op.clock_rev}:upsert`;
	apply({ ...op, op_id });
	store.db.exec("DELETE FROM replication_ops");

	expect(backfillReplicationOps(store.db)).toBe(1);

	const linked = store.db.prepare("SELECT 1 FROM replication_op_copies WHERE op_id = ?").get(op_id);
	expect(linked).toBeDefined();
	expect(marks()).toHaveLength(1);
	expect(canShare(id)).toBe(false);
});

it("doesn't mark an edit made here while the store runs under another device ID", async () => {
	await enrollWithPeer();
	const id = remember();
	const { store } = fixture;
	const { deviceId } = store;
	// A Space of this store only stays readable under the other ID.
	store.db.exec("UPDATE replication_scopes SET authority_type = 'local'");
	store.deviceId = "configured-later";
	store.updateMemoryVisibility(id, "private");
	store.deviceId = deviceId;

	expect(row(id).metadata_json).toContain("configured-later");
	expect(marks()).toEqual([]);
	expect(canShare(id)).toBe(true);
});

describe("a Project move that another device's older revision brings", () => {
	type Arrive = (op: ReplicationOp) => { ok?: boolean; errors?: string[] };
	const snapshot =
		(write: typeof applyBootstrapSnapshot): Arrive =>
		(op) =>
			receiveSnapshot(write, [snapshotItem(op)], op.scope_id ?? "");
	const paths: [string, Arrive][] = [
		["an op", (op) => receive([op])],
		["a snapshot", snapshot(applyBootstrapSnapshot)],
		["a merged snapshot", snapshot(mergeBootstrapSnapshot)],
	];

	/** The creator's first revision, sent from a Space after the creator changed it twice more. */
	function olderRevision(id: number, scope_id: string): ReplicationOp {
		const op = peerOp(id, { clock_rev: 1, scope_id });
		const payload = { ...JSON.parse(op.payload_json ?? "{}"), scope_id, visibility: "shared" };
		for (const visibility of ["private", "shared"])
			fixture.store.updateMemoryVisibility(id, visibility);
		return { ...op, payload_json: JSON.stringify(payload) };
	}

	const stored = () => fixture.store.db.prepare("SELECT id FROM memory_items ORDER BY id").all();
	const content = (id: number) => {
		const { rev, body_text, updated_at, user_prompt_id } = row(id);
		return { rev, body_text, updated_at, user_prompt_id };
	};

	beforeEach(async () => {
		await enrollWithPeer();
		recordProjectBoundaryMigration(fixture.store.db, {
			sourceScopeId: SPACE,
			boundaryScopeId: OTHER_SPACE,
			state: "committed",
			generation: 1,
			additionalSourceScopeIds: [],
		});
	});

	it.each(paths)("marks the creator's copy that %s moves in place", (_name, arrive) => {
		const [id, other] = [remember(), remember("Another capture")];
		const op = olderRevision(id, OTHER_SPACE);
		const [before, held] = [content(id), stored()];

		expect(arrive(op)).not.toMatchObject({ ok: false });

		expect(row(id).scope_id).toBe(OTHER_SPACE);
		expect([content(id), stored()]).toEqual([before, held]);
		expect(marks()).toHaveLength(1);
		expect([id, other].map(canShare)).toEqual([false, true]);
	});

	it("marks a copy it moves whose last revision has no recorded op", () => {
		const id = remember();
		const op = olderRevision(id, OTHER_SPACE);
		leaveUnrecorded(id, { clock_rev: 9, clock_updated_at: now });

		receive([op]);

		expect(row(id)).toMatchObject({ scope_id: OTHER_SPACE, rev: 9 });
		expect(marks()).toHaveLength(1);
		expect(canShare(id)).toBe(false);
	});

	it("records nothing for a received copy it moves", () => {
		const { store } = fixture;
		const { payload_json, ...op } = peerOp(remember(), { entity_id: "received", clock_rev: 5 });
		const send = (scope_id: string, change: Partial<ReplicationOp>) => {
			const payload = { ...JSON.parse(payload_json ?? "{}"), scope_id, origin_device_id: PEER };
			const sent = { ...op, scope_id, payload_json: JSON.stringify(payload), ...change };
			expect(receive([sent]).errors).toEqual([]);
		};
		send(SPACE, { op_id: "received" });
		const received = store.db.prepare("SELECT id FROM memory_items WHERE import_key = 'received'");
		const id = received.pluck().get() as number;
		captureOp(id);

		send(OTHER_SPACE, { op_id: "older", clock_rev: 1 });

		expect(row(id)).toMatchObject({ scope_id: OTHER_SPACE, rev: 5 });
		expect(factRows("memory_copy_foreign_writes")).toEqual([]);
	});

	it.each(paths)("doesn't mark a copy already moved here when %s arrives", (_name, arrive) => {
		const id = remember();
		const op = olderRevision(id, SPACE);
		fixture.store.reassignMemoryScope(id, OTHER_SPACE);
		const before = row(id);

		expect(arrive(op)).not.toMatchObject({ ok: false });

		expect(row(id)).toEqual(before);
		expect(marks()).toEqual([]);
		expect(canShare(id)).toBe(true);
	});

	it.each(paths)(
		"doesn't mark a private copy when %s arrives, and files none beside it",
		(_name, arrive) => {
			const id = remember();
			const op = olderRevision(id, OTHER_SPACE);
			fixture.store.updateMemoryVisibility(id, "private");
			const before = row(id);

			expect(arrive(op)).not.toMatchObject({ ok: false });

			expect(stored()).toHaveLength(1);
			expect(row(id)).toEqual(before);
			expect(marks()).toEqual([]);
			expect(canShare(id)).toBe(true);
		},
	);

	it("doesn't mark a copy that a plan leaves where it is", () => {
		const id = remember();
		const plan = { action: "move" as const, scopeId: SPACE, copyId: id, copyScopeId: SPACE };

		keepMoveCopy(fixture.store.db, plan);

		expect(marks()).toEqual([]);
	});
});

/** Takes the store back to the step before copies were marked. */
function rewind(): void {
	fixture.store.db.exec(`${rewindCopyWrites} DELETE FROM schema_migrations WHERE id >= 35`);
}

describe("upgrading a store", () => {
	it("keeps clean copies shareable and earlier uncertain ones as they are", async () => {
		await enrollWithPeer();
		const [clean, visited, changed] = ["Clean", "Visited", "Changed"].map((title) =>
			remember(title),
		) as [number, number, number];
		rewind();
		// The earlier release recorded both of these the same way.
		check.on = false;
		asEarlierRelease(() => {
			visitBySeparateCopy(visited);
			apply(peerOp(changed));
		});
		check.on = true;
		const before = [clean, visited, changed].map(row);

		expect(applySchemaMigrations(fixture.store.db, stepsForOpenStore)).toEqual([
			35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57,
			58, 59, 60, 61, 62,
		]);
		expect(applySchemaMigrations(fixture.store.db)).toEqual([]);

		expect(marks()).toHaveLength(2);
		expect([clean, visited, changed].map(row)).toEqual(before);
		expect(canShare(clean)).toBe(true);
		confirmedOwnSender(fixture.store, PEER);
		visitBySeparateCopy(clean);
		expect([clean, visited, changed].map(canShare)).toEqual([true, false, false]);
	});

	it("trusts no existing copy when the earlier history is missing", async () => {
		await enrollWithPeer();
		const id = remember();
		rewind();
		fixture.store.db.exec("DROP TABLE memory_foreign_revisions");

		applySchemaMigrations(fixture.store.db, stepsForOpenStore);

		expect(marks()).toHaveLength(1);
		expect(canShare(id)).toBe(false);
	});
});

/* Step 34 makes such a process less likely but can't rule it out. The rewind here leaves that step
 * recorded, so these check how the triggers judge its writes. */
describe("a process of an earlier release that has the store open", () => {
	interface EarlierWrite {
		/** The sender of an applied op, or this device for its own edit. */
		by: string;
		clock?: string;
		set?: string;
		linked?: boolean;
		/** False when it fails to record the op, which doesn't undo its edit. */
		recorded?: boolean;
	}

	/** Its handle and statements from before the upgrade, in the order it writes. */
	function openEarlier() {
		const db = new Database(fixture.store.dbPath);
		const op = db.prepare(`INSERT INTO replication_ops(op_id, entity_type, entity_id, op_type,
			clock_rev, clock_updated_at, clock_device_id, device_id, created_at)
			SELECT ?, 'memory_item', import_key, 'upsert', rev, updated_at,
				json_extract(metadata_json, '$.clock_device_id'), ?, ? FROM memory_items WHERE id = ?`);
		const link = db.prepare(`INSERT INTO replication_op_copies(op_id, copy_id)
			SELECT ?, copy_id FROM memory_copy_identities WHERE memory_id = ?`);
		let ops = 0;
		const write = (id: number, change: EarlierWrite) => {
			const { by, clock = by, set = "", linked = false, recorded = true } = change;
			const opId = `earlier-${++ops}`;
			db.prepare(`UPDATE memory_items SET ${set} rev = rev + 1, updated_at = ?,
				metadata_json = json_set(metadata_json, '$.clock_device_id', ?) WHERE id = ?`).run(
				new Date().toISOString(),
				clock,
				id,
			);
			if (recorded) op.run(opId, by, now, id);
			if (linked) link.run(opId, id);
		};
		return { db, write };
	}

	function withEarlier(work: (earlier: ReturnType<typeof openEarlier>) => void): void {
		rewind();
		const earlier = openEarlier();
		try {
			applySchemaMigrations(fixture.store.db, stepsForOpenStore);
			// The rewind took the person's answer about the peer away too.
			confirmedOwnSender(fixture.store, PEER);
			work(earlier);
		} finally {
			earlier.db.close();
		}
	}

	it.each(["its sender", "this device"])(
		"marks an applied update with the clock of %s",
		async (name) => {
			await enrollWithPeer();
			const [changed, rolledBack] = [remember("Changed"), remember("Rolled back")];
			const clock = name === "its sender" ? PEER : fixture.store.deviceId;
			withEarlier(({ db, write }) => {
				// Already recorded for the memory, so the earlier release records nothing more.
				visitBySeparateCopy(changed);
				write(changed, { by: PEER, clock });
				db.exec("BEGIN IMMEDIATE");
				write(rolledBack, { by: PEER, clock });
				db.exec("ROLLBACK");
			});

			expect(marks()).toHaveLength(1);
			expect([changed, rolledBack].map(canShare)).toEqual([false, true]);
		},
	);

	it("marks a copy its import links to a prompt, though it records its own op", async () => {
		await enrollWithPeer();
		const id = remember();
		const by = fixture.store.deviceId;
		withEarlier(({ write }) => {
			write(id, { by, recorded: false });
			write(id, { by, set: "user_prompt_id = 7,", linked: true });
		});

		expect(marks()).toHaveLength(1);
		expect(canShare(id)).toBe(false);
	});

	it("doesn't mark its own edits, from before this device enrolled or since", () => {
		const id = remember();
		expect(factRows("memory_copy_creations")).toHaveLength(1);
		withEarlier(({ write }) => {
			write(id, { by: "configured-device", linked: true });
			enroll();
			write(id, { by: fixture.store.deviceId, linked: true });
			// It keeps the name every store has before enrollment until it restarts.
			write(id, { by: "local", linked: true });
		});

		expect(marks()).toEqual([]);
	});
});

it("marks the creator's copy that a merged snapshot takes to another Space", async () => {
	await enrollWithPeer();
	const id = remember();
	const op = snapshotItem(peerOp(id, { scope_id: OTHER_SPACE }));
	const payload = { ...JSON.parse(op.payload_json), scope_id: OTHER_SPACE };
	const item = { ...op, payload_json: JSON.stringify(payload) };

	receiveSnapshot(mergeBootstrapSnapshot, [item], OTHER_SPACE);

	expect(factRows("memory_foreign_revisions")).toHaveLength(1);
	expect(marks()).toHaveLength(1);
	expect(canShare(id)).toBe(false);
});
