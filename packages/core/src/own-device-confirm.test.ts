import { afterEach, describe, expect, it, vi } from "vitest";
import {
	answerDeviceQuestion,
	countDeviceQuestions,
	listDeviceQuestions,
} from "./device-questions.js";
import { assignIdentityDeviceInTransaction } from "./identity-device-assignment.js";
import {
	change,
	type Db,
	everything,
	hold,
	idFrom,
	MIA,
	openCheckedStore,
	receive,
	SELF,
	SPACE,
	TOM,
	text,
} from "./memory-author-check-test-fixtures.js";
import { confirmedOwnDevice } from "./own-device-grants.js";
import { removePeerFromThisDevice } from "./peer-removal.js";
import { openFromMemory } from "./reassigned-device-test-fixtures.js";
import { shownAuthors } from "./shown-memory-author.js";
import { loadMemorySnapshotPageForPeer, setSyncResetState } from "./sync-replication.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("./coordinator-settings.js", () => ({ coordinatorGap: () => null }));

/*
 * Ada's store. Her laptop is paired, and nothing here assigns it to anybody: it joined with an
 * account or an invitation, and this computer has no coordinator admin secret.
 */

const check = vi.hoisted(() => ({ on: true }));
vi.mock("./memory-author-switch.js", () => ({
	get MEMORY_AUTHOR_CHECK_ENABLED() {
		return check.on;
	},
}));

const LAPTOP = MIA;
const PHONE = TOM;
let opened: Array<{ close(): void }> = [];
afterEach(() => {
	for (const { close } of opened) close();
	opened = [];
	check.on = true;
});

async function openAdas(): Promise<Db> {
	const db = await openCheckedStore();
	const add = db.prepare(`INSERT INTO actors(actor_id, display_name, is_local, status,
		merged_into_actor_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, '2026-01-01', '2026-01-01')`);
	add.run("ada", "Ada", 1, "active", null);
	add.run("mia", "Mia", 0, "active", null);
	add.run("old-ada", "Ada", 0, "merged", "ada");
	return db;
}

const assign = (db: Db, person: string, deviceId = LAPTOP) =>
	db.transaction(() =>
		assignIdentityDeviceInTransaction(db, {
			deviceId,
			targetIdentityId: person,
			expectation: { kind: "absent" },
			insert: {
				displayName: "Laptop",
				provenance: "coordinator_enrollment",
				revision: "r1",
				migrationState: "user_managed",
				sourceFingerprint: "source",
				idempotencyKey: `${deviceId} ${person}`,
			},
		}),
	)();

const endAssignment = (db: Db) => db.exec("UPDATE identity_devices SET status = 'removed'");

const olderSetting = (db: Db, actorId: string | null, claimed = 0) =>
	db
		.prepare("UPDATE sync_peers SET actor_id = ?, claimed_local_actor = ? WHERE peer_device_id = ?")
		.run(actorId, claimed, LAPTOP);

const question = (db: Db, deviceId = LAPTOP) =>
	listDeviceQuestions(db, "ada").find(
		(open) => open.kind === "confirm_own_device" && open.deviceId === deviceId,
	);

function confirm(db: Db, deviceId = LAPTOP): void {
	const open = question(db, deviceId);
	if (!open || !answerDeviceQuestion(db, open.revision, "ada")) throw new Error("not confirmed");
}

const isConfirmed = (db: Db) => confirmedOwnDevice(db, LAPTOP, "ada") !== null;

describe("whether this device asks about a paired device", () => {
	it.each([
		{ here: "nothing assigns it", set: () => {}, asked: "apart" },
		{ here: "it has the older mark", set: (db: Db) => olderSetting(db, null, 1), asked: "apart" },
		{ here: "its pairing names me", set: (db: Db) => olderSetting(db, "ada"), asked: "apart" },
		{
			here: "its pairing names an ID merged into mine",
			set: (db: Db) => olderSetting(db, "old-ada"),
			asked: "apart",
		},
		{ here: "its pairing names Mia", set: (db: Db) => olderSetting(db, "mia"), asked: "no" },
		{ here: "it is assigned to me", set: (db: Db) => assign(db, "ada"), asked: "as mine" },
		{ here: "it is assigned to Mia", set: (db: Db) => assign(db, "mia"), asked: "no" },
		{
			here: "its assignment to me ended",
			set: (db: Db) => {
				assign(db, "ada");
				endAssignment(db);
			},
			asked: "apart",
		},
		{
			here: "its assignment to Mia ended",
			set: (db: Db) => {
				assign(db, "mia");
				endAssignment(db);
			},
			asked: "apart",
		},
		{
			here: "its assignment ended and its pairing names Mia",
			set: (db: Db) => {
				assign(db, "mia");
				endAssignment(db);
				olderSetting(db, "mia");
			},
			asked: "no",
		},
	])("$here: $asked", async ({ set, asked }) => {
		const db = await openAdas();
		set(db);

		const open = question(db);

		const shown = open && (open.assigned ? "as mine" : "apart");
		expect(shown ?? "no").toBe(asked);
		if (!open) return;
		expect(answerDeviceQuestion(db, open.revision, "ada")).toBe(true);
		expect(isConfirmed(db)).toBe(true);
	});

	it("counts a warning only for a device that is assigned to me", async () => {
		const db = await openAdas();

		expect(countDeviceQuestions(db).confirm_own_device).toBe(0);
		assign(db, "ada");
		expect(countDeviceQuestions(db).confirm_own_device).toBe(1);
	});

	it("stores the answer alone: no assignment, and nothing about the pairing or any Project", async () => {
		const db = await openAdas();
		// The request to read from other devices again is what every answer stores.
		const kept = () => ({ ...everything(db), own_device_grants: [], authorship_recovery: [] });
		const before = kept();

		confirm(db);

		expect(kept()).toEqual(before);
	});

	it("refuses an answer to the question as it was before the pairing named me", async () => {
		const db = await openAdas();
		const before = question(db);
		olderSetting(db, "ada");

		expect(before && answerDeviceQuestion(db, before.revision, "ada")).toBe(false);
	});

	it.each([
		{ later: "assigned to Mia", set: (db: Db) => assign(db, "mia"), asks: false },
		{ later: "assigned to me", set: (db: Db) => assign(db, "ada"), asks: true },
		{ later: "paired as Mia's", set: (db: Db) => olderSetting(db, "mia"), asks: false },
	])("ends the answer when the device is $later", async ({ set, asks }) => {
		const db = await openAdas();
		confirm(db);

		set(db);

		expect(isConfirmed(db)).toBe(false);
		expect(question(db) !== undefined).toBe(asks);
	});

	it("reads an assignment to Mia over a confirmation that should have ended", async () => {
		const db = await openAdas();
		confirm(db);
		const grant = db.prepare("SELECT * FROM own_device_grants").get() as Record<string, unknown>;
		assign(db, "mia");
		const columns = Object.keys(grant);
		db.prepare(
			`INSERT INTO own_device_grants(${columns}) VALUES (${columns.map((name) => `@${name}`)})`,
		).run(grant);

		expect(isConfirmed(db)).toBe(false);
	});
});

const memoryId = idFrom(LAPTOP);

function arrive(db: Db, sent: Record<string, unknown>, from = LAPTOP, id = memoryId): number {
	const writer = { [memoryId]: LAPTOP, [idFrom(SELF)]: SELF }[id] ?? PHONE;
	const payload = text(writer, { project: "shop", metadata_json: {}, ...sent });
	return receive(db, from, [change(from, id, { payload })]).applied;
}

/** What Ada can do with the stored memory, by trying it, and whose it is. */
function rights(db: Db) {
	// Writable without a coordinator's key, so that Only me and Forget can really be tried.
	db.exec("UPDATE replication_scopes SET authority_type = 'local'");
	const { store, close } = openFromMemory(db);
	opened.push({ close });
	const row = store.db
		.prepare("SELECT id, actor_id FROM memory_items WHERE import_key = ?")
		.get(memoryId) as { id: number; actor_id: string | null };
	const allowed = (act: () => unknown) => {
		try {
			return act() !== false;
		} catch {
			return false;
		}
	};
	const shown = shownAuthors(store.db, store.deviceId, [row.id]).get(row.id);
	// A move to another Space asks the same as this.
	const move = store.mayChangeForOthers(row.id);
	const onlyMe = allowed(() => store.updateMemoryVisibilityForUser(row.id, "private"));
	const forget = allowed(() => store.forgetForUser(row.id));
	return { person: row.actor_id, shown: shown?.check, actions: { onlyMe, forget, move } };
}

const all = (allowed: boolean) => ({ onlyMe: allowed, forget: allowed, move: allowed });

/** What a sender can name as the person of a memory, and what Ada may then do with it. */
const SENT = [
	{ names: "me", sent: { actor_id: "ada" }, may: true },
	{ names: "me twice", sent: { actor_id: "ada", metadata_json: { actor_id: "ada" } }, may: true },
	{ names: "me in metadata alone", sent: { metadata_json: { actor_id: "ada" } }, may: true },
	{
		names: "me, and Mia in metadata",
		sent: { actor_id: "ada", metadata_json: { actor_id: "mia" } },
		may: true,
	},
	{ names: "an ID merged into mine", sent: { actor_id: "old-ada" }, may: false },
	{ names: "Mia", sent: { actor_id: "mia" }, may: false },
	{ names: "nobody", sent: { actor_id: null }, may: false },
];

describe.each(["before the memory arrives", "after it arrived"])(
	"a device that nothing assigns, confirmed %s",
	(when) => {
		async function received(sent: Record<string, unknown>, prepare?: (db: Db) => void) {
			const db = await openAdas();
			prepare?.(db);
			if (when === "before the memory arrives") confirm(db);
			expect(arrive(db, sent)).toBe(1);
			if (when === "after it arrived") confirm(db);
			return db;
		}

		/** The same memory on a device without the author check, which is what main does. */
		async function unchecked(sent: Record<string, unknown>, prepare?: (db: Db) => void) {
			check.on = false;
			const db = await openAdas();
			prepare?.(db);
			expect(arrive(db, sent)).toBe(1);
			return rights(db).actions;
		}

		it.each(SENT)("lets me change a memory that names $names: $may", async ({ sent, may }) => {
			const now = rights(await received(sent));

			expect(now.actions).toEqual(all(may));
			expect(now.actions).toEqual(await unchecked(sent));
		});

		it.each(SENT)("shows whose a memory is that names $names", async ({ names, sent }) => {
			// One that already arrived and names Mia waits for its next version to be stored as mine.
			const waits = when === "after it arrived" && names === "Mia";

			const now = rights(await received(sent));

			expect([now.person, now.shown]).toEqual([waits ? null : "ada", "confirmed"]);
		});

		it("keeps what the older mark allows", async () => {
			const marked = (db: Db) => olderSetting(db, null, 1);
			const sent = { actor_id: null };

			const now = rights(await received(sent, marked));

			expect(now.actions).toEqual(await unchecked(sent, marked));
		});
	},
);

it.each([
	{ what: "a memory written here", id: idFrom(SELF) },
	{ what: "a memory that my other confirmed device wrote", id: idFrom(PHONE) },
])("takes $what from the device only once I confirmed it", async ({ id }) => {
	const db = await openAdas();
	confirm(db, PHONE);

	expect(arrive(db, { actor_id: "ada" }, LAPTOP, id)).toBe(0);
	confirm(db);
	expect(arrive(db, { actor_id: "ada" }, LAPTOP, id)).toBe(1);
});

it.each([
	{ what: "a memory written here", id: idFrom(SELF) },
	{ what: "a memory that my other confirmed device wrote", id: idFrom(PHONE) },
])("takes $what from a device with a new key only once I approved the key", async ({ id }) => {
	const db = await openAdas();
	// The laptop was known by another key, and Ada confirms it before approving the new one.
	db.prepare(`INSERT INTO memory_author_keys(device_id, public_key, fingerprint, source,
		accepted_at) VALUES (?, 'key-before', 'fingerprint-before', 'paired', 'now')`).run(LAPTOP);
	confirm(db);
	confirm(db, PHONE);

	expect(arrive(db, { actor_id: "ada" }, LAPTOP, id)).toBe(0);
	const approval = listDeviceQuestions(db, "ada").find((open) => open.kind === "approve_key");
	expect(approval && answerDeviceQuestion(db, approval.revision, "ada")).toBe(true);
	expect(arrive(db, { actor_id: "ada" }, LAPTOP, id)).toBe(1);
});

// Stated on purpose: a wrong yes gives the device what a confirmed own device has, and unpairing
// stops it from then on without undoing what it changed.
it("sends on a wrongly confirmed device's newer version of my memory until I unpair it", async () => {
	const db = await openAdas();
	const id = idFrom(SELF);
	hold(db, id, { origin_device_id: SELF, actor_id: "ada", metadata_json: "{}" });
	const newer = (revision: number, body: string) =>
		receive(db, LAPTOP, [
			change(LAPTOP, id, {
				clock_rev: revision,
				payload: text(SELF, { actor_id: "mia", body_text: body }),
			}),
		]).applied;
	/** What the next snapshot for another member of the Space carries for the memory. */
	const sentOn = () => {
		const boundary = {
			generation: 1,
			snapshot_id: "snapshot-1",
			baseline_cursor: "2026-12-10T00:00:00.000Z|op-1",
		};
		setSyncResetState(db, boundary, SPACE);
		const page = loadMemorySnapshotPageForPeer(db, {
			peerDeviceId: PHONE,
			localDeviceId: SELF,
			scopeId: SPACE,
			generation: boundary.generation,
			snapshotId: boundary.snapshot_id,
			baselineCursor: boundary.baseline_cursor,
		});
		return page.items.map((item) => JSON.parse(item.payload_json ?? "{}").body_text);
	};

	expect(newer(5, "Laptop's version")).toBe(0);
	confirm(db);
	expect(newer(5, "Laptop's version")).toBe(1);
	expect(sentOn()).toEqual(["Laptop's version"]);

	removePeerFromThisDevice(db, { localDeviceId: SELF, peerDeviceId: LAPTOP });

	expect(newer(6, "Laptop's next version")).toBe(0);
	expect(sentOn()).toEqual(["Laptop's version"]);
});
