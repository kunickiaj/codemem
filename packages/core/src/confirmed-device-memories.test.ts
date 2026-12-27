import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	answerDeviceQuestion,
	type DeviceQuestionKind,
	listDeviceQuestions,
} from "./device-questions.js";
import {
	change,
	type Db,
	evidenceFor,
	FINGERPRINT,
	idFrom,
	openCheckedStore,
	pairingOf,
	receive,
	SELF,
	SPACE,
	text,
} from "./memory-author-check-test-fixtures.js";
import { removePeerFromThisDevice } from "./peer-removal.js";
import {
	assignInDevices,
	endAssignment,
	LAPTOP,
	NAMED,
	OUTSIDE_MOVES,
	openFromMemory,
	PHONE,
} from "./reassigned-device-test-fixtures.js";
import { shownAuthors } from "./shown-memory-author.js";
import type { MemoryStore } from "./store.js";
import { mergeBootstrapSnapshot } from "./sync-bootstrap.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import { updatePeerAddresses } from "./sync-peer-addresses.js";
import type { SyncMemorySnapshotItem } from "./types.js";

const check = vi.hoisted(() => ({ on: true }));
vi.mock("./memory-author-switch.js", () => ({
	get MEMORY_AUTHOR_CHECK_ENABLED() {
		return check.on;
	},
}));

let opened: Array<{ close(): void }> = [];
beforeEach(() => {
	opened = [];
});
afterEach(() => {
	for (const { close } of opened) close();
	check.on = true;
});

/** Which of NAMED name Ada or nobody. The others name somebody else, and wait for their next version. */
const HERS_LATER = [true, true, true, true, false, false, true];
const keyOf = (index: number) => `${idFrom(LAPTOP).slice(0, -2)}${index + 10}`;

type Delivery = (db: Db) => void;

const changesAt =
	(clock_rev: number): Delivery =>
	(db) => {
		const ops = NAMED.map((named, index) =>
			change(LAPTOP, keyOf(index), {
				payload: text(LAPTOP, { project: "shop", metadata_json: {}, ...named }),
				clock_rev,
			}),
		);
		expect(receive(db, LAPTOP, ops).applied).toBe(NAMED.length);
	};
const asChanges = changesAt(5);

/** The versions before those, from when this device had no check. */
const beforeTheCheck: Delivery = (db) => {
	check.on = false;
	changesAt(4)(db);
	check.on = true;
};

const asSnapshot: Delivery = (db) => {
	const items = NAMED.map((named, index): SyncMemorySnapshotItem => {
		const op = change(LAPTOP, keyOf(index), {
			payload: text(LAPTOP, {
				project: "shop",
				created_at: "2026-12-01",
				metadata_json: {},
				...named,
			}),
		});
		const { entity_id, clock_rev, clock_updated_at, clock_device_id } = op;
		const clock = { clock_rev, clock_updated_at, clock_device_id };
		return { entity_id, op_type: "upsert", payload_json: op.payload_json, ...clock };
	});
	const sender = {
		...{ deviceId: LAPTOP, fingerprint: FINGERPRINT },
		pairingInstanceId: pairingOf(db, LAPTOP),
	};
	const boundary = {
		...{ reset_required: true as const, reason: "stale_cursor" as const, scope_id: SPACE },
		...{ generation: 1, snapshot_id: "s", baseline_cursor: "2026|op", retained_floor_cursor: null },
	};
	const authorCheck = { localDeviceId: SELF, sender };
	mergeBootstrapSnapshot(db, LAPTOP, items, boundary, undefined, { authorCheck });
	expect(db.prepare("SELECT COUNT(*) FROM memory_items").pluck().get()).toBe(NAMED.length);
};

/** Ada answers a question about the laptop with yes, as the Viewer and the CLI do. */
function answer(db: Db, asked: DeviceQuestionKind): boolean {
	const question = listDeviceQuestions(db, "ada").find(
		({ kind, deviceId }) => kind === asked && deviceId === LAPTOP,
	);
	if (!question) throw new Error(`no question to ${asked}`);
	return answerDeviceQuestion(db, question.revision, "ada");
}
const confirmLaptop = (db: Db) => answer(db, "confirm_own_device");

/** Ada's store, with the laptop assigned to her by a coordinator and not confirmed. */
async function assignedStore(): Promise<Db> {
	const db = await openCheckedStore();
	const add = db.prepare(`INSERT INTO actors(actor_id, display_name, is_local, status, created_at,
		updated_at) VALUES (?, ?, ?, 'active', '2026-01-01', '2026-01-01')`);
	for (const person of ["ada", "mia", "someone"]) add.run(person, person, Number(person === "ada"));
	// Devices doesn't take two devices with one key for one person's.
	const phoneKey = "ssh-ed25519 key-of-the-phone";
	db.prepare(
		"UPDATE sync_peers SET public_key = ?, pinned_fingerprint = ? WHERE peer_device_id = ?",
	).run(phoneKey, fingerprintPublicKey(phoneKey), PHONE);
	expect(assignInDevices(db, LAPTOP, "ada")).toMatchObject({ status: "applied" });
	// As a coordinator's answer leaves it. An assignment made in Devices counts without a person.
	db.exec("UPDATE identity_devices SET provenance = 'coordinator_enrollment'");
	db.exec("DELETE FROM own_device_grants");
	return db;
}

async function open(steps: Delivery[]): Promise<MemoryStore> {
	const db = await assignedStore();
	for (const step of steps) step(db);
	const fixture = openFromMemory(db);
	opened.push(fixture);
	return fixture.store;
}

interface Row extends Record<string, unknown> {
	id: number;
	import_key: string;
}
const rowsOf = ({ db }: MemoryStore) =>
	db.prepare("SELECT * FROM memory_items ORDER BY import_key").all() as Row[];

/** Everything this device keeps and says about each memory of the laptop. */
function state(store: MemoryStore) {
	const { db } = store;
	const one = (sql: string, id: number) => db.prepare(sql).get(id);
	const rows = rowsOf(store);
	const authors = shownAuthors(
		db,
		SELF,
		rows.map(({ id }) => id),
	);
	const mine = store.recent(100, { ownership_scope: "mine" }).map(({ id }) => id);
	return rows.map((row) => ({
		row,
		sent: one(
			`SELECT actor_id, metadata_actor_id, unknown FROM sent_memory_persons
				JOIN memory_copy_identities USING (copy_id) WHERE memory_id = ?`,
			row.id,
		),
		evidence: evidenceFor(db as Db, row.import_key),
		owned: store.memoryOwnedBySelf(row),
		listed: mine.includes(row.id),
		mayChange: store.mayChangeForOthers(row.id),
		shown: authors.get(row.id),
	}));
}

const confirm: Delivery = (db) => expect(confirmLaptop(db)).toBe(true);
const hersLater = <T>(states: T[]) => states.filter((_, index) => HERS_LATER[index]);

const AFTERWARDS: Record<string, (store: MemoryStore) => void> = {
	"nothing else": () => {},
	"the laptop is unpaired": ({ db }) =>
		void removePeerFromThisDevice(db, { localDeviceId: SELF, peerDeviceId: LAPTOP }),
	"its assignment ends": (store) => void endAssignment(store),
	"it is assigned to Mia in Devices": ({ db }) => {
		expect(assignInDevices(db as Db, LAPTOP, "mia")).toMatchObject({ status: "applied" });
	},
	"it comes back with another key": ({ db }) => {
		const publicKey = "ssh-ed25519 another-key";
		const pinned = { pinnedFingerprint: fingerprintPublicKey(publicKey), publicKey };
		updatePeerAddresses(db, LAPTOP, ["127.0.0.1:7337"], { ...pinned, replaceTrust: true });
	},
	...OUTSIDE_MOVES,
};

describe.each([
	["changes", asChanges],
	["a snapshot", asSnapshot],
])("a device confirmed after its memories arrived as %s", (_, deliver) => {
	it.each(Object.entries(AFTERWARDS))(
		"has what it would have if it was confirmed first, after %s",
		async (_name, afterwards) => {
			const first = await open([confirm, deliver]);
			const later = await open([deliver, confirm]);
			for (const store of [first, later]) afterwards(store);
			const expected = hersLater(state(first));
			expect(expected).toHaveLength(5);
			expect(hersLater(state(later))).toEqual(expected);
		},
	);

	it("makes them Ada's, except the ones that name somebody else", async () => {
		const before = state(await open([deliver]));
		expect(before.map(({ owned }) => owned)).not.toContain(true);
		const after = state(await open([deliver, confirm]));
		expect(after.map(({ owned }) => owned)).toEqual(HERS_LATER);
		const others = <T>(states: T[]) => states.filter((_state, index) => !HERS_LATER[index]);
		const kept = ({ row, sent, evidence }: ReturnType<typeof state>[number]) => ({
			...{ row, sent, evidence },
		});
		expect(others(after).map(kept)).toEqual(others(before).map(kept));
	});
});

it("names memories without tags whose next version arrived before the confirmation", async () => {
	const first = state(await open([beforeTheCheck, confirm, asChanges]));
	const later = state(await open([beforeTheCheck, asChanges, confirm]));
	expect(later.map(({ evidence }) => evidence)).not.toContain(null);
	expect(later.map(({ owned }) => owned)).toEqual(HERS_LATER);
	expect(hersLater(later)).toEqual(hersLater(first));
});

describe("what a confirmation leaves alone", () => {
	/** The person that each memory has once the laptop is confirmed, after this happened to all of them. */
	async function peopleAfter(happened: Delivery): Promise<unknown[]> {
		const store = await open([asChanges, happened, confirm]);
		return rowsOf(store).map(({ actor_id }) => actor_id);
	}
	const nobody = NAMED.map(() => null);

	it("a memory that got a person while the laptop was Mia's", async () => {
		const store = await open([
			(db) => void assignInDevices(db, LAPTOP, "mia"),
			asChanges,
			(db) =>
				void db.exec(`UPDATE identity_devices SET identity_id = 'ada',
					provenance = 'coordinator_enrollment', assignment_version = assignment_version + 1`),
		]);
		const before = state(store);
		confirm(store.db as Db);
		expect(before.every(({ row, evidence }) => row.actor_id === "mia" && evidence)).toBe(true);
		expect(rowsOf(store)).toEqual(before.map(({ row }) => row));
	});

	it.each([
		["was changed here", "UPDATE memory_items SET title = 'Changed here'"],
		["came with another key", "UPDATE received_memory_evidence SET voucher_fingerprint = 'other'"],
		[
			"came from another device",
			`UPDATE received_memory_evidence SET voucher_device_id = '${PHONE}'`,
		],
		["has no evidence", "DELETE FROM received_memory_evidence"],
		["is filed elsewhere now", "UPDATE received_memory_evidence SET placement_id = 'other'"],
		[
			"isn't what the evidence covers",
			"UPDATE received_memory_evidence SET content_digest = 'other'",
		],
		[
			"may have named anybody",
			"INSERT OR REPLACE INTO sent_memory_persons(copy_id, unknown) SELECT copy_id, 1 FROM memory_copy_identities",
		],
	])("a memory that %s", async (_, sql) => {
		expect(await peopleAfter((db) => void db.exec(sql))).toEqual(nobody);
	});

	it("everything, when a memory can't be changed", async () => {
		const store = await open([asChanges]);
		store.db.exec(`CREATE TRIGGER full BEFORE UPDATE OF actor_id ON memory_items
			BEGIN SELECT RAISE(ABORT, 'no space left'); END`);
		const before = state(store);
		expect(() => confirmLaptop(store.db as Db)).toThrow("no space left");
		expect(state(store)).toEqual(before);
		expect(store.db.prepare("SELECT * FROM own_device_grants").all()).toEqual([]);
	});

	it.each([
		["say whom they named", "sent_memory_persons_forget"],
		["tell whether they changed", "received_memory_evidence_end"],
	])("every memory while this store can't %s", async (_, trigger) => {
		const store = await open([asChanges]);
		store.db.exec(`DROP TRIGGER ${trigger}`);
		confirm(store.db as Db);
		expect(rowsOf(store).map(({ actor_id }) => actor_id)).toEqual(nobody);
	});

	it("every memory while the check is off", async () => {
		const store = await open([asChanges]);
		const before = rowsOf(store);
		check.on = false;
		expect(confirmLaptop(store.db as Db)).toBe(true);
		expect(rowsOf(store)).toEqual(before);
	});
});

it("fills the memories of a device that was paired again with the same key", async () => {
	const store = await open([asChanges]);
	store.db
		.prepare("UPDATE sync_peers SET pairing_instance_id = 'again' WHERE peer_device_id = ?")
		.run(LAPTOP);
	confirm(store.db as Db);
	expect(state(store).map(({ owned }) => owned)).toEqual(HERS_LATER);
	expect(state(store).every(({ evidence }) => evidence !== null)).toBe(true);
});

it("leaves a memory whose metadata alone names somebody else", async () => {
	const inMetadata = { actor_id: null, metadata_json: { actor_id: "mia" } };
	const store = await open([
		(db) => {
			const payload = text(LAPTOP, { project: "shop", ...inMetadata });
			expect(receive(db, LAPTOP, [change(LAPTOP, keyOf(0), { payload })]).applied).toBe(1);
		},
		confirm,
	]);
	expect(rowsOf(store).map(({ actor_id }) => actor_id)).toEqual([null]);
});

it("fills a memory that names an Identity which was merged into Ada's", async () => {
	const merge = (db: Db) =>
		void db.exec(
			"UPDATE actors SET status = 'merged', merged_into_actor_id = 'ada' WHERE actor_id = 'mia'",
		);
	const store = await open([asChanges, merge, confirm]);
	const named = NAMED.findIndex(({ actor_id }) => actor_id === "mia");
	expect(rowsOf(store)[named]?.actor_id).toBe("ada");
});

describe("a laptop back with a key that needs a new approval", () => {
	const anotherKeyApproved: Delivery = (db) =>
		void db.exec("UPDATE memory_author_keys SET fingerprint = 'other', public_key = 'other'");

	it.each<[DeviceQuestionKind, DeviceQuestionKind]>([
		["confirm_own_device", "approve_key"],
		["approve_key", "confirm_own_device"],
	])("gives Ada its earlier memories only after both answers: %s, then %s", async (one, two) => {
		const store = await open([asChanges, anotherKeyApproved]);
		const before = rowsOf(store);
		expect(answer(store.db as Db, one)).toBe(true);
		expect(rowsOf(store)).toEqual(before);
		expect(before.some(({ id }) => store.mayChangeForOthers(id))).toBe(false);
		expect(answer(store.db as Db, two)).toBe(true);
		const expected = hersLater(state(await open([confirm, asChanges])));
		expect(hersLater(state(store))).toEqual(expected);
	});
});
