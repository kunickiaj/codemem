/* Forget on a copy that is already deleted. It succeeds without a newer deletion, which would
 * hide what another of the person's devices did to the memory after the first one. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { deactivateLowSignalMemories } from "./maintenance/low-signal.js";
import {
	openSamePersonDevices,
	type SamePersonDevices,
	SHARED_TEXT,
	storedState,
} from "./memory-sharing-test-fixtures.js";
import { backfillScopeIds } from "./scope-backfill.js";
import { refreshScopeMembershipCache } from "./scope-membership-cache.js";
import {
	cacheMember,
	cacheScope,
	cacheWireSnapshot,
} from "./scope-membership-cache-test-fixtures.js";
import type { MemoryStore } from "./store.js";
import { mergeBootstrapSnapshot } from "./sync-bootstrap.js";
import { setSyncDaemonPhase } from "./sync-daemon.js";
import {
	applyReplicationOps,
	backfillReplicationOps,
	filterReplicationOpsForSync,
	getSyncResetState,
	loadReplicationOpsSince,
	pruneReplicationOps,
	recordScopeReassignment,
} from "./sync-replication.js";
import type { ReplicationOp } from "./types.js";

vi.mock("./project.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./project.js")>()),
	resolveGitRepositoryIdentity: () => null,
}));
vi.mock("./vectors.js", () => ({ storeVectors: vi.fn(async () => {}) }));

const DAY = 24 * 60 * 60;
let devices: SamePersonDevices;
let start: number;

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	start = Date.now();
	devices = await openSamePersonDevices();
});

afterEach(() => {
	devices.close();
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

/** Moves the clock to this many seconds after the memory was saved. */
const at = (seconds: number) => vi.setSystemTime(start + seconds * 1000);

/** One device's store and the memory's id in it. */
interface Held {
	store: MemoryStore;
	id: number;
}
const FORGETTERS = ["the creator", "my other device"] as const;
type Forgetter = (typeof FORGETTERS)[number];

function heldBy(forgetter: Forgetter): { forgetting: Held; other: Held } {
	const creator = { store: devices.author, id: devices.authoredId };
	const second = { store: devices.second, id: devices.copyId };
	return forgetter === "the creator"
		? { forgetting: creator, other: second }
		: { forgetting: second, other: creator };
}

type Row = Record<
	"active" | "rev" | "deleted_at" | "updated_at" | "scope_id" | "import_key" | "metadata_json",
	unknown
>;
const row = ({ store, id }: Held) =>
	store.db.prepare("SELECT * FROM memory_items WHERE id = ?").get(id) as Row;

/** What a Forget returned, or its error's code, and whether it wrote anything at all. */
function forgetAndCompare({ store, id }: Held) {
	const before = storedState(store);
	let forgotten: unknown;
	try {
		forgotten = store.forgetForUser(id);
	} catch (error) {
		forgotten = (error as { code?: string }).code ?? String(error);
	}
	const after = storedState(store);
	return {
		forgotten,
		rowsWritten: Number(after.written) - Number(before.written),
		sameBytes: after.bytes === before.bytes,
	};
}
const SUCCEEDS_UNCHANGED = { forgotten: true, rowsWritten: 0, sameBytes: true };
const DENIED_UNCHANGED = { ...SUCCEEDS_UNCHANGED, forgotten: false };
const UNCERTAIN_UNCHANGED = { ...SUCCEEDS_UNCHANGED, forgotten: "forget_history_uncertain" };
const MOVED_UNCHANGED = { ...SUCCEEDS_UNCHANGED, forgotten: "forget_memory_moved" };

/** Applies ops as they arrive from the other device. */
function receive({ store: to }: Held, { store: from }: Held, ops: ReplicationOp[]) {
	const { applied, conflicts, skipped, errors } = applyReplicationOps(
		to.db,
		ops,
		to.deviceId,
		to.scanner,
		{ inboundScopeValidation: { peerDeviceId: from.deviceId } },
	);
	expect(errors).toEqual([]);
	return { revisions: ops.map(({ clock_rev }) => clock_rev), applied, conflicts, skipped };
}

/** Sends the ops this device may offer the other one, as ordinary sync does. */
function send(from: Held, to: Held, stored: ReplicationOp[]) {
	const { db, deviceId: localDeviceId } = from.store;
	const options = { localDeviceId, supportsReassignScope: true };
	const [offered] = filterReplicationOpsForSync(db, stored, to.store.deviceId, options);
	return receive(to, from, offered);
}

/** Sends every deletion this device offers the other one. */
function sendDeletions(from: Held, to: Held) {
	const { db, deviceId } = from.store;
	const [stored] = loadReplicationOpsSince(db, null, 100, deviceId, String(row(from).scope_id));
	return send(
		from,
		to,
		stored.filter(({ op_type }) => op_type === "delete"),
	);
}

/** Replaces "oldtool" in the memory's text. */
function correct({ store, id }: Held): void {
	const { body, revision, visibility, audience } = store.memoryCorrectionForUser(id);
	const span = { start: 4, end: body.indexOf("."), replacement: "newtool" };
	const audienceToken = audience?.token;
	store.memoryCorrectionForUser(id, { body, revision, visibility, audienceToken, ...span });
}

const laterChanges: [string, Forgetter, (held: Held) => unknown, object][] = [
	[
		"Only me on my other device",
		"the creator",
		({ store, id }) => store.updateMemoryVisibilityForUser(id, "private"),
		{ visibility: "private", body_text: SHARED_TEXT },
	],
	[
		"a correction on the creator",
		"my other device",
		correct,
		{ visibility: "shared", body_text: "Use newtool." },
	],
];

it.each(laterChanges)(
	"keeps %s when Forget is repeated on %s",
	(_name, forgetter, change, kept) => {
		const { forgetting, other } = heldBy(forgetter);
		at(1);
		expect(forgetting.store.forgetForUser(forgetting.id)).toBe(true);
		at(2);
		change(other);
		// The change is newer than the deletion, so the memory stays.
		expect(sendDeletions(forgetting, other)).toMatchObject({ revisions: [2], conflicts: 1 });
		at(3);

		const repeated = forgetAndCompare(forgetting);
		const sent = sendDeletions(forgetting, other);

		expect(row(other)).toMatchObject({ active: 1, deleted_at: null, ...kept });
		expect(sent).toMatchObject({ revisions: [2], applied: 0 });
		expect(repeated).toEqual(SUCCEEDS_UNCHANGED);
	},
);

it.each(FORGETTERS)("sends one deletion when nothing changed after Forget on %s", (forgetter) => {
	const { forgetting, other } = heldBy(forgetter);
	// In the moment the memory was saved, so only the revision tells the two apart.
	expect(forgetting.store.forgetForUser(forgetting.id)).toBe(true);
	expect(sendDeletions(forgetting, other)).toMatchObject({ revisions: [2], applied: 1 });
	at(2);

	expect(forgetAndCompare(forgetting)).toEqual(SUCCEEDS_UNCHANGED);
	// Sync already deleted this copy.
	expect(forgetAndCompare(other)).toEqual(SUCCEEDS_UNCHANGED);

	expect(sendDeletions(forgetting, other)).toMatchObject({ revisions: [2], applied: 0 });
	expect(sendDeletions(other, forgetting).revisions).toEqual([]);
	expect(row(other)).toMatchObject({ active: 0, rev: 2 });
});

/** Prunes the ops of the memory's Space after they have passed their retention. */
function pruneOps(held: Held): void {
	at(35 * DAY);
	const scopeId = String(row(held).scope_id);
	const { deleted } = pruneReplicationOps(held.store.db, { scopeId, maxAgeDays: 30 });
	expect(deleted).toBeGreaterThan(0);
}

/** Inactive or deleted-looking rows that no Forget has handled yet. */
const notYetDeleted: Record<string, (held: Held) => void> = {
	"maintenance only hid": ({ store }) => {
		expect(deactivateLowSignalMemories(store.db).deactivated).toBe(1);
	},
	// An import keeps both values as the file has them, and reads go by active.
	"is active with an old deletion time": ({ store, id }) => {
		store.db
			.prepare("UPDATE memory_items SET rev = 2, deleted_at = updated_at WHERE id = ?")
			.run(id);
	},
};

it.each(Object.entries(notYetDeleted))("still forgets a memory that %s", (_name, prepare) => {
	const { author } = devices;
	const session = author.startSession({ cwd: "/fixture", project: "fixture" });
	const id = author.remember(session, "discovery", "Maintenance", "No new deliverables", 0.8);
	const held = { store: author, id };
	prepare(held);
	expect(row(held).rev).toBe(2);
	at(1);

	expect(author.forgetForUser(id)).toBe(true);

	const now = new Date().toISOString();
	expect(row(held)).toMatchObject({ active: 0, deleted_at: now, updated_at: now, rev: 3 });
	const newest = author.db.prepare(`SELECT op_type, clock_rev FROM replication_ops
		WHERE entity_id = (SELECT import_key FROM memory_items WHERE id = ?)
		ORDER BY clock_rev DESC LIMIT 1`);
	expect(newest.get(id)).toEqual({ op_type: "delete", clock_rev: 3 });
	at(2);
	expect(forgetAndCompare(held)).toEqual(SUCCEEDS_UNCHANGED);
});

const denials: Record<string, (held: Held) => Held> = {
	"another person's memory": ({ store, id }) => {
		store.db
			.prepare(`UPDATE memory_items SET actor_id = 'foreign-actor',
				origin_device_id = 'foreign-peer' WHERE id = ?`)
			.run(id);
		return { store, id };
	},
	"a Space this device was removed from": ({ store, id }) => {
		store.db.prepare("UPDATE scope_memberships SET status = 'revoked'").run();
		return { store, id };
	},
	"a memory that doesn't exist": ({ store }) => ({ store, id: 99_999 }),
};

/** A copy left by a move or forgotten here, with the op that shows it unless that's uncertain. */
async function hiddenCopy(history: string): Promise<Held> {
	if (history === "moved") return (await receiveRemoval("my other device", moveOps)).forgetting;
	const { forgetting } = heldBy(history === "known" ? "the creator" : "my other device");
	expect(forgetting.store.forgetForUser(forgetting.id)).toBe(true);
	if (history === "uncertain") pruneOps(forgetting);
	return forgetting;
}
const HISTORIES = ["known", "uncertain", "moved"] as const;

it.each(
	HISTORIES.flatMap((history) =>
		Object.entries(denials).map(([name, deny]) => ({ name, deny, history })),
	),
)("still refuses a repeated Forget for $name with $history history", async ({ deny, history }) => {
	const denied = deny(await hiddenCopy(history));

	expect(forgetAndCompare(denied)).toEqual(DENIED_UNCHANGED);
});

it.each(HISTORIES)(
	"still pauses a repeated Forget of a shared memory with %s history while sync needs attention",
	async (history) => {
		const { store, id } = await hiddenCopy(history);
		const session = store.startSession({ cwd: "/fixture", project: "fixture" });
		const privateId = store.remember(session, "discovery", "Mine", "Private body", 0.8, [], {
			visibility: "private",
		});
		expect(store.forgetForUser(privateId)).toBe(true);
		setSyncDaemonPhase(store.db, "needs_attention");
		const before = storedState(store);

		expect(() => store.forgetForUser(id)).toThrow("sync_rebootstrap_in_progress");

		expect(storedState(store)).toEqual(before);
		expect(forgetAndCompare({ store, id: privateId })).toEqual(SUCCEEDS_UNCHANGED);
	},
);

/** Lets both devices use a second Space. */
async function addSecondSpace(): Promise<void> {
	const spaces = [cacheScope(), cacheScope({ scope_id: "scope-b" })];
	const stores = [devices.author, devices.second];
	for (const { db } of stores) {
		const { status } = await refreshScopeMembershipCache(db, {
			coordinatorId: "server-a",
			groupIds: ["group-a"],
			now: new Date(),
			fetchers: {
				listScopes: async () => ({ version: 1, items: spaces }),
				getScopeSnapshot: async (_group, id) => {
					const space = spaces.find(({ scope_id }) => scope_id === id);
					return cacheWireSnapshot(
						space,
						stores.map(({ deviceId }) => cacheMember(space, deviceId)),
					);
				},
			},
		});
		expect(status).toBe("refreshed");
	}
}

/** A deletion that another device made just now, at this revision. */
function deletionOf(held: Held, revision: number, device = "device-newcomer"): ReplicationOp {
	const { import_key, scope_id } = row(held);
	const now = new Date().toISOString();
	return {
		op_id: "later-deletion",
		entity_type: "memory_item",
		entity_id: String(import_key),
		op_type: "delete",
		payload_json: null,
		clock_rev: revision,
		clock_updated_at: now,
		clock_device_id: device,
		device_id: device,
		created_at: now,
		scope_id: String(scope_id),
	};
}

type Change = (held: Held) => unknown;
const moveOps: Change = ({ store: { db, deviceId }, id }) =>
	recordScopeReassignment(db, {
		operationId: "move",
		memoryId: id,
		oldScopeId: "scope-a",
		newScopeId: "scope-b",
		deviceId,
	});
/** The older form of a move. A device now withholds its delete, but a peer may already have it. */
const deleteAndSave: Change = ({ store, id }) => store.reassignMemoryScope(id, "scope-b");

/** Moves or forgets the memory, and returns the op that takes it out, then a move's other one. */
function removeFromFirstSpace(change: Change, held: Held): [ReplicationOp, ReplicationOp] {
	change(held);
	const ops = held.store.db.prepare(
		"SELECT * FROM replication_ops WHERE clock_rev > 1 ORDER BY scope_id",
	);
	return ops.all() as [ReplicationOp, ReplicationOp];
}

/** Removes the memory on the other device, and sends this one only the op that takes it out. */
async function receiveRemoval(forgetter: Forgetter, change: Change) {
	await addSecondSpace();
	const { forgetting, other } = heldBy(forgetter);
	at(1);
	const [leaving, arriving] = removeFromFirstSpace(change, other);
	expect(receive(forgetting, other, [leaving])).toMatchObject({ applied: 1 });
	const { clock_updated_at: updated_at } = leaving;
	expect(row(forgetting)).toMatchObject({ active: 0, rev: 2, updated_at, scope_id: "scope-a" });
	return { forgetting, other, arriving };
}

const interruptedMoves: [string, Forgetter, Change][] = [
	["move ops from the creator", "my other device", moveOps],
	["a delete and a save from the creator", "my other device", deleteAndSave],
	["a delete and a save from my other device", "the creator", deleteAndSave],
];

it.each(interruptedMoves)(
	"leaves a memory alone between %s, and forgets it once the second one arrives",
	async (_name, forgetter, move) => {
		const { forgetting, other, arriving } = await receiveRemoval(forgetter, move);
		at(2);

		expect(forgetAndCompare(forgetting)).toEqual(MOVED_UNCHANGED);

		expect(receive(forgetting, other, [arriving])).toMatchObject({ applied: 1, conflicts: 0 });
		const arrived = { active: 1, rev: arriving.clock_rev, deleted_at: null, scope_id: "scope-b" };
		expect(row(forgetting)).toMatchObject(arrived);
		at(3);
		expect(forgetting.store.forgetForUser(forgetting.id)).toBe(true);
		const forgotten = { active: 0, rev: arriving.clock_rev + 1, scope_id: "scope-b" };
		expect(row(forgetting)).toMatchObject(forgotten);
		expect(sendDeletions(forgetting, other)).toMatchObject({ applied: 1 });
		expect(row(other)).toMatchObject(forgotten);
		expect(forgetAndCompare(forgetting)).toEqual(SUCCEEDS_UNCHANGED);
	},
);

/** Earlier releases hid a copy they had not created with this change alone. */
const hideAsBefore = ({ store, id }: Held) =>
	store.db.prepare("UPDATE memory_items SET active = 0 WHERE id = ?").run(id);

it.each([
	["move ops", moveOps],
	["a delete and a save", deleteAndSave],
])("forgets a memory that %s took to this Space before a cleanup hid it", async (_name, move) => {
	await addSecondSpace();
	const { forgetting: held } = heldBy("the creator");
	// An import can be active with an old deletion time, and a move keeps it.
	held.store.db.prepare("UPDATE memory_items SET deleted_at = created_at").run();
	move(held);
	hideAsBefore(held);
	expect(row(held)).toMatchObject({ active: 0, scope_id: "scope-b" });
	expect(row(held).deleted_at).not.toBeNull();
	at(1);

	expect(held.store.forgetForUser(held.id)).toBe(true);

	expect(row(held)).toMatchObject({ active: 0, deleted_at: new Date().toISOString() });
	expect(forgetAndCompare(held)).toEqual(SUCCEEDS_UNCHANGED);
});

it("is uncertain when a move and a deletion have the copy's exact revision", async () => {
	const { forgetting, other } = await receiveRemoval("my other device", moveOps);
	const { db, deviceId } = forgetting.store;
	const equal = deletionOf(forgetting, 2, other.store.deviceId);
	expect(applyReplicationOps(db, [equal], deviceId)).toMatchObject({ applied: 0, conflicts: 1 });

	expect(forgetAndCompare(forgetting)).toEqual(UNCERTAIN_UNCHANGED);
});

it("is uncertain about a copy left behind when the move's other side is stored but not applied", async () => {
	const { forgetting, arriving } = await receiveRemoval("my other device", moveOps);
	const columns = Object.keys(arriving);
	const store = forgetting.store.db.prepare(`INSERT INTO replication_ops (${columns})
		VALUES (${columns.map((column) => `@${column}`)})`);
	expect(store.run(arriving).changes).toBe(1);

	expect(forgetAndCompare(forgetting)).toEqual(UNCERTAIN_UNCHANGED);
});

/** Adds a second copy in the Space a memory moved to, as a snapshot of that Space does. */
function receiveSnapshotCopy(held: Held, mover: Held, arrived: ReplicationOp): Held {
	const { db } = held.store;
	const { entity_id, payload_json, clock_rev, clock_updated_at, clock_device_id } = arrived;
	const clock = { clock_rev, clock_updated_at, clock_device_id };
	const payload = { op_type: "upsert" as const, payload_json: String(payload_json) };
	const item = { entity_id, ...payload, ...clock };
	const boundary = { ...getSyncResetState(db, "scope-b"), scope_id: "scope-b" };
	const reset = { ...boundary, reset_required: true, reason: "missing_scope" } as const;
	const merged = mergeBootstrapSnapshot(db, mover.store.deviceId, [item], reset);
	expect(merged).toMatchObject({ ok: true, applied: 1 });
	const find = db.prepare("SELECT id FROM memory_items WHERE scope_id = 'scope-b'").pluck();
	return { store: held.store, id: find.get() as number };
}

/** Ops from the device that moved a memory, at the revision of the half that takes it out. */
const savesByMove: Record<string, (mover: Held, arriving: ReplicationOp) => ReplicationOp> = {
	"the move's other half": (_mover, arriving) => arriving,
	"a backfilled save": ({ store: { db } }) => {
		expect(backfillReplicationOps(db)).toBe(1);
		const find = db.prepare("SELECT * FROM replication_ops WHERE op_id GLOB 'backfill:*'");
		return find.get() as ReplicationOp;
	},
};

it.each(Object.entries(savesByMove))(
	"doesn't take %s for a save of the copy left behind after the other copy changed",
	async (_name, saveOf) => {
		await addSecondSpace();
		const { forgetting: left, other: mover } = heldBy("my other device");
		at(1);
		const [leaving, arriving] = removeFromFirstSpace(moveOps, mover);
		const kept = receiveSnapshotCopy(left, mover, arriving);
		expect(receive(left, mover, [leaving])).toMatchObject({ applied: 1 });
		const save = saveOf(mover, arriving);
		expect(send(mover, left, [save])).toMatchObject({ revisions: [2], conflicts: 1 });
		at(2);
		correct(mover);
		const edit = mover.store.db.prepare("SELECT * FROM replication_ops WHERE clock_rev = 3");
		expect(send(mover, left, edit.all() as ReplicationOp[])).toMatchObject({ applied: 1 });
		expect(forgetAndCompare(left)).toEqual(UNCERTAIN_UNCHANGED);

		pruneOps(left);
		const { db } = left.store;
		const remaining = db.prepare("SELECT op_id FROM replication_ops WHERE clock_rev = 2").pluck();
		expect(remaining.all()).toEqual([save.op_id]);
		const { rev, updated_at } = row(left);
		expect({ rev, updated_at }).toEqual({ rev: 2, updated_at: save.clock_updated_at });

		expect(forgetAndCompare(left)).toEqual(UNCERTAIN_UNCHANGED);
		expect(row(kept)).toMatchObject({ active: 1, rev: 3, scope_id: "scope-b" });
	},
);

it("doesn't take a backfilled deletion for a Forget after it is sent again in its Space", () => {
	const { forgetting, other } = heldBy("my other device");
	at(1);
	expect(forgetting.store.forgetForUser(forgetting.id)).toBe(true);
	pruneOps(forgetting);
	const { db } = forgetting.store;
	expect(backfillReplicationOps(db)).toBe(1);
	// Releases through 0.29 added it without a Space, and before ops named a copy.
	db.prepare("UPDATE replication_ops SET scope_id = NULL").run();
	db.prepare("DELETE FROM replication_op_copies").run();

	expect(backfillScopeIds(db)).toMatchObject({ updatedReplicationOps: 1 });

	const backfilled = `backfill:memory_item:${row(forgetting).import_key}:2:delete`;
	const ids = db.prepare("SELECT op_id FROM replication_ops ORDER BY op_id").pluck();
	expect(ids.all()).toEqual([backfilled, `rescoped:${backfilled}`]);
	expect(forgetAndCompare(forgetting)).toEqual(UNCERTAIN_UNCHANGED);
	expect(sendDeletions(forgetting, other)).toMatchObject({ revisions: [2, 2], applied: 1 });
	expect(forgetAndCompare(other)).toEqual(UNCERTAIN_UNCHANGED);
});
