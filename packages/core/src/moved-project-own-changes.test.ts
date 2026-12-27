import { afterEach, describe, expect, it, vi } from "vitest";
import { prepareLocalCopyRemoval, removeLocalCopy } from "./local-copy-removal.js";
import {
	BOUNDARY,
	change,
	type Db,
	FINGERPRINT,
	hold,
	idFrom,
	moveSide,
	openCheckedStore,
	pairingOf,
	receive,
	recordPair,
	SELF,
	SPACE,
	TOM,
	text,
} from "./memory-author-check-test-fixtures.js";
import { assignInDevices, LAPTOP, openFromMemory } from "./reassigned-device-test-fixtures.js";
import { recordReceivedEvidence } from "./received-memory-evidence.js";
import { LEGACY_SHARED_REVIEW_SCOPE_ID } from "./reserved-space-ids.js";
import type { MemoryStore } from "./store.js";
import { applyBootstrapSnapshot, mergeBootstrapSnapshot } from "./sync-bootstrap.js";
import type { ReplicationOp, SyncMemorySnapshotItem } from "./types.js";

/*
 * In a Project that moved to another Space, Ada hides or withdraws a memory that her laptop wrote.
 * The laptop hasn't applied that yet, and one of the two Spaces is read from the start again.
 */

vi.mock("./memory-author-switch.js", () => ({ MEMORY_AUTHOR_CHECK_ENABLED: true }));

const ID = idFrom(LAPTOP);
const VERSION = 5;
let close = () => {};
afterEach(() => {
	close();
	close = () => {};
});

function sent(space: string, rev = VERSION, person = "ada", fields = {}): ReplicationOp {
	const payload = text(LAPTOP, {
		created_at: "2026-12-01",
		metadata_json: {},
		scope_id: space,
		actor_id: person,
		...fields,
	});
	return change(LAPTOP, ID, { scope_id: space, clock_rev: rev, payload });
}

/** The memory arrived in this Space, and the Project's move is recorded. */
async function open(space: string, { assigned = true } = {}): Promise<MemoryStore> {
	const db = await openCheckedStore();
	db.prepare(`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
		VALUES ('ada', 'Ada', 1, 'active', '2026-01-01', '2026-01-01')`).run();
	// Devices doesn't take two devices with one key for one person's.
	db.prepare("DELETE FROM sync_peers WHERE peer_device_id = ?").run(TOM);
	if (assigned) expect(assignInDevices(db, LAPTOP, "ada").status).toBe("applied");
	recordPair(db);
	const person = assigned ? "ada" : "mia";
	expect(receive(db, LAPTOP, [sent(space, VERSION, person)]).applied).toBe(1);
	const opened = openFromMemory(db);
	close = opened.close;
	return opened.store;
}

const memoryId = ({ db }: MemoryStore) =>
	db.prepare("SELECT id FROM memory_items ORDER BY id LIMIT 1").pluck().get() as number;

/** Changing a memory needs a proof of access that this fixture has no key for. */
function changedByAda(store: MemoryStore, act: (id: number) => unknown): void {
	const authority = (type: string, coordinator: string | null, group: string | null) => {
		const ids = [coordinator, group];
		store.db
			.prepare("UPDATE replication_scopes SET authority_type = ?, coordinator_id = ?, group_id = ?")
			.run(type, ...ids);
		store.db.prepare("UPDATE scope_memberships SET coordinator_id = ?, group_id = ?").run(...ids);
	};
	authority("local", null, null);
	act(memoryId(store));
	authority("coordinator", "coordinator-1", "group-1");
}

/** What Ada does to the copy in a Space. Only the last one is about somebody else's memory. */
const CHANGES: Record<string, (space: string) => Promise<MemoryStore>> = {
	forgets: async (space) => {
		const store = await open(space);
		changedByAda(store, (id) => expect(store.forgetForUser(id)).toBe(true));
		return store;
	},
	"makes private": async (space) => {
		const store = await open(space);
		changedByAda(store, (id) => store.updateMemoryVisibility(id, "private"));
		return store;
	},
	"removes from this device": async (space) => {
		const store = await open(BOUNDARY, { assigned: false });
		// Only a copy in the review can be removed. Sorting files it into its Space later.
		const file = store.db.prepare("UPDATE memory_items SET scope_id = ?");
		file.run(LEGACY_SHARED_REVIEW_SCOPE_ID);
		changedByAda(store, (id) => {
			const prepared = prepareLocalCopyRemoval(store, id);
			if (prepared.status !== "ready") throw new Error(prepared.status);
			expect(removeLocalCopy(store, id, prepared.confirmation).status).toBe("removed");
		});
		file.run(space);
		return store;
	},
};
/** The store after Ada's change, with the history pruned, or only without the memory's arrival. */
async function changed(name: string, space: string, pruned = true): Promise<MemoryStore> {
	const store = await CHANGES[name]?.(space);
	if (!store) throw new Error(name);
	store.db.exec(`DELETE FROM replication_ops ${pruned ? "" : "WHERE op_type = 'upsert'"}`);
	return store;
}

type Delivery = (store: MemoryStore, op: ReplicationOp) => unknown;
const asSnapshot =
	(apply: typeof applyBootstrapSnapshot): Delivery =>
	({ db }, op) => {
		const { entity_id, clock_rev, clock_updated_at, clock_device_id, payload_json } = op;
		const clock = { clock_rev, clock_updated_at, clock_device_id };
		const item: SyncMemorySnapshotItem = { entity_id, op_type: "upsert", payload_json, ...clock };
		const pairingInstanceId = pairingOf(db as Db, LAPTOP);
		const sender = { deviceId: LAPTOP, fingerprint: FINGERPRINT, pairingInstanceId };
		const page = {
			...{ reset_required: true as const, reason: "stale_cursor" as const },
			...{ scope_id: String(op.scope_id), generation: 1, snapshot_id: "s" },
			...{ baseline_cursor: "2026|op", retained_floor_cursor: null },
		};
		const authorCheck = { localDeviceId: SELF, sender };
		return apply(db, LAPTOP, [item], page, undefined, { authorCheck });
	};
const DELIVERIES: Record<string, Delivery> = {
	"a change": ({ db }, op) =>
		receive(db as Db, LAPTOP, [op], { unappliedStream: String(op.scope_id) }),
	"a merged snapshot": asSnapshot(mergeBootstrapSnapshot),
	"a first snapshot": asSnapshot(applyBootstrapSnapshot),
};

const rows = ({ db }: MemoryStore) =>
	db
		.prepare(`SELECT id, scope_id, active, deleted_at, rev, updated_at, visibility, title, metadata_json
			FROM memory_items ORDER BY id`)
		.all();
const listed = ({ db }: MemoryStore) =>
	db.prepare("SELECT reason FROM unapplied_changes").pluck().all();
/** What this device would send or keep as a deletion. */
const deletions = ({ db }: MemoryStore) => ({
	ops: db.prepare("SELECT * FROM replication_ops WHERE op_type <> 'upsert' ORDER BY op_id").all(),
	tombstones: db.prepare("SELECT * FROM memory_tombstones").all(),
});
const HIDDEN_AT = "2026-12-20T00:00:00.000Z";
/** Hides the copy as this device's own change, like a cleanup or a move, without any history. */
function hide(
	store: MemoryStore,
	{ deletedAt, metadata = {} }: { deletedAt: string | null; metadata?: object },
): void {
	const written = JSON.stringify({ clock_device_id: SELF, ...metadata });
	store.db
		.prepare(`UPDATE memory_items SET active = 0, deleted_at = ?, rev = rev + 1, updated_at = ?,
			metadata_json = ?`)
		.run(deletedAt, HIDDEN_AT, written);
	store.db.exec("DELETE FROM replication_ops");
}

const matrix = Object.keys(DELIVERIES).flatMap((delivery) =>
	[SPACE, BOUNDARY].flatMap((from) =>
		[SPACE, BOUNDARY].flatMap((to) =>
			[true, false].map((pruned) => ({ delivery, from, to, pruned })),
		),
	),
);

describe.each(Object.keys(CHANGES))("a memory that Ada %s", (name) => {
	const person = name === "removes from this device" ? "mia" : "ada";

	it.each(matrix)(
		"stays like that after $delivery in $to, held in $from (pruned: $pruned)",
		async ({ delivery, from, to, pruned }) => {
			const store = await changed(name, from, pruned);
			const before = { rows: rows(store), deletions: deletions(store) };
			for (const _time of [1, 2]) DELIVERIES[delivery]?.(store, sent(to, VERSION, person));
			expect({ rows: rows(store), deletions: deletions(store) }).toEqual(before);
		},
	);

	it.each(Object.keys(DELIVERIES))("stays when %s names no creator", async (delivery) => {
		const store = await changed(name, BOUNDARY);
		const before = rows(store);
		for (const to of [SPACE, BOUNDARY])
			DELIVERIES[delivery]?.(store, sent(to, VERSION, person, { origin_device_id: null }));
		expect(rows(store)).toEqual(before);
	});

	it.each(Object.keys(DELIVERIES))("gives way to a later version in %s", async (delivery) => {
		const store = await changed(name, BOUNDARY);
		DELIVERIES[delivery]?.(store, sent(BOUNDARY, 9, person));
		expect(rows(store)).toContainEqual(
			expect.objectContaining({ active: 1, rev: 9, visibility: "shared", scope_id: BOUNDARY }),
		);
	});
});

describe.each(Object.keys(DELIVERIES))("a hidden copy, after %s", (delivery) => {
	it("isn't joined by a shared copy when it is private outside that Project's Spaces", async () => {
		const store = await changed("makes private", BOUNDARY);
		store.db.exec("UPDATE memory_items SET scope_id = 'local-default'");
		const before = rows(store);
		DELIVERIES[delivery]?.(store, sent(BOUNDARY));
		expect(rows(store)).toEqual(before);
		expect(listed(store)).toEqual([]);
	});

	it("comes back when the deletion arrived from somebody else and only claims to be Ada's", async () => {
		const store = await open(BOUNDARY, { assigned: false });
		hide(store, { deletedAt: HIDDEN_AT });
		const pairingInstanceId = String(pairingOf(store.db as Db, LAPTOP));
		const creator = { creatorDeviceId: LAPTOP, creatorFingerprint: FINGERPRINT };
		const voucher = { voucherDeviceId: LAPTOP, voucherFingerprint: FINGERPRINT };
		const evidence = { accepted: true, kind: "creator", ...creator, ...voucher } as const;
		store.db.transaction(() =>
			recordReceivedEvidence(store.db, memoryId(store), { ...evidence, pairingInstanceId }),
		)();
		DELIVERIES[delivery]?.(store, sent(BOUNDARY, VERSION, "mia"));
		expect(rows(store)).toEqual([expect.objectContaining({ active: 1, rev: VERSION })]);
	});

	it("stays forgotten when the device that sent it isn't confirmed as Ada's", async () => {
		const store = await changed("forgets", BOUNDARY);
		store.db.exec("DELETE FROM own_device_grants");
		const before = rows(store);
		DELIVERIES[delivery]?.(store, sent(BOUNDARY));
		expect(rows(store)).toEqual(before);
	});

	it.each([SPACE, BOUNDARY])(
		"stays forgotten when this device wrote it and nothing names that, sent to %s",
		async (to) => {
			const store = await open(BOUNDARY);
			store.db.exec("DELETE FROM memory_items");
			const mine = idFrom(SELF);
			hold(store.db as Db, mine, { scope_id: BOUNDARY, actor_id: "ada", origin_device_id: SELF });
			changedByAda(store, (id) => expect(store.forgetForUser(id)).toBe(true));
			const before = rows(store);
			const op = sent(to, 1, "ada", { origin_device_id: null });
			DELIVERIES[delivery]?.(store, { ...op, entity_id: mine });
			expect(rows(store)).toEqual(before);
		},
	);

	it("comes back when nothing shows how another device hid it", async () => {
		const store = await open(BOUNDARY);
		hide(store, { deletedAt: HIDDEN_AT, metadata: { clock_device_id: TOM } });
		DELIVERIES[delivery]?.(store, sent(BOUNDARY));
		expect(rows(store)).toEqual([expect.objectContaining({ active: 1, rev: VERSION })]);
	});

	it("comes back when a cleanup hid it", async () => {
		const store = await open(BOUNDARY);
		hide(store, { deletedAt: null });
		DELIVERIES[delivery]?.(store, sent(BOUNDARY));
		expect(rows(store)).toEqual([expect.objectContaining({ active: 1, rev: VERSION })]);
	});

	it("comes back when a move left it behind", async () => {
		const store = await open(SPACE);
		const project_move_retraction_clock = [VERSION + 1, HIDDEN_AT, SELF];
		hide(store, { deletedAt: HIDDEN_AT, metadata: { project_move_retraction_clock } });
		DELIVERIES[delivery]?.(store, sent(SPACE));
		expect(rows(store)).toEqual([expect.objectContaining({ active: 1, rev: VERSION })]);
	});

	it("stays forgotten in the old Space once this device lost the new one", async () => {
		const store = await changed("forgets", BOUNDARY);
		store.db.prepare("DELETE FROM scope_memberships WHERE scope_id = ?").run(BOUNDARY);
		const before = rows(store);
		DELIVERIES[delivery]?.(store, sent(SPACE));
		expect(rows(store)).toEqual(before);
	});
});

// A change can't tell the two copies apart, and is listed instead.
it.each(["a merged snapshot", "a first snapshot"])(
	"still updates a shared copy beside a later private one when nothing names the creator, in %s",
	async (delivery) => {
		const store = await open(SPACE);
		store.db.exec("UPDATE memory_items SET origin_device_id = NULL");
		const metadata_json = JSON.stringify({ clock_device_id: SELF });
		const own = { scope_id: BOUNDARY, visibility: "private", rev: 12, metadata_json };
		hold(store.db as Db, ID, { ...own, origin_device_id: null });
		DELIVERIES[delivery]?.(store, sent(SPACE, 9, "ada", { origin_device_id: null }));
		expect(rows(store)).toContainEqual(
			expect.objectContaining({ scope_id: SPACE, active: 1, rev: 9 }),
		);
	},
);

describe.each([
	["with a creator", LAPTOP],
	["without one", null],
])("a move between other Spaces, %s", (_name, origin_device_id) => {
	it.each([
		["forgets", SPACE, VERSION],
		["forgets", SPACE, 9],
		["makes private", SPACE, VERSION],
		["makes private", "local-default", VERSION],
	])("is listed after Ada %s the memory in %s (version %i)", async (name, space, rev) => {
		const store = await changed(name, SPACE);
		store.db.prepare("UPDATE memory_items SET scope_id = ?").run(space);
		const before = rows(store);
		const from = { old_scope_id: "space-other", scope_id: BOUNDARY, origin_device_id };
		const payload = { ...text(LAPTOP, { actor_id: "ada", metadata_json: {} }), ...from };
		const move = moveSide(LAPTOP, ID, "new", { op_id: "elsewhere", clock_rev: rev, payload });
		receive(store.db as Db, LAPTOP, [move], { unappliedStream: BOUNDARY });
		const recorded = store.db.prepare("SELECT op_id FROM replication_ops").pluck().all();
		expect({ rows: rows(store), listed: listed(store), recorded }).toEqual({
			rows: before,
			listed: ["unclear_move"],
			recorded: [],
		});
	});
});
