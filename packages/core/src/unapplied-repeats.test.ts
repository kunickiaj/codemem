import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	change,
	type Db,
	FINGERPRINT,
	idFrom,
	MIA,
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
import { syncDaemonTick } from "./sync-daemon.js";
import type { SyncMemorySnapshotItem } from "./types.js";
import { endRepeatedEntries } from "./unapplied-repeats.js";

/* A refused version that repeats what is stored here is neither listed nor left on the list. */

vi.mock("./memory-author-switch.js", () => ({ MEMORY_AUTHOR_CHECK_ENABLED: true }));
vi.mock("./sync-orchestration.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./sync-orchestration.js")>()),
	runSyncPass: vi.fn(async () => ({ ok: true, opsIn: 0, opsOut: 0, addressErrors: [] })),
}));

let db: Db;
beforeEach(async () => {
	db = await openCheckedStore();
});
afterEach(() => {
	db.close();
});

const TOMS = idFrom(TOM);

// With the fields that a device always sends, so that it can repeat a stored copy exactly.
const SENT = { confidence: 0.5, created_at: "2026-12-05T00:00:00.000Z", metadata_json: {} };

const version = (more: Parameters<typeof change>[2] = {}, project: string | null = null) =>
	change(TOM, TOMS, { payload: text(TOM, { ...SENT, project }), ...more });
const removal = (more: Parameters<typeof change>[2] = {}) =>
	change(TOM, TOMS, { op_type: "delete", payload: undefined, ...more });

/** A deletion as a snapshot row, which is how another device's deletion gets listed. */
function fromMiaSnapshot(
	rev: number,
	more: Record<string, unknown> = {},
	extra: Record<string, unknown> = {},
): void {
	const { clock_rev, clock_updated_at, clock_device_id } = removal({ clock_rev: rev });
	const payload = { active: 0, deleted_at: clock_updated_at, scope_id: SPACE, ...more };
	const item: SyncMemorySnapshotItem = {
		entity_id: TOMS,
		op_type: "delete",
		payload_json: JSON.stringify(payload),
		clock_rev,
		clock_updated_at,
		clock_device_id,
		...extra,
	};
	const boundary = { generation: 1, snapshot_id: "s", baseline_cursor: null, scope_id: SPACE };
	const reset = { ...boundary, retained_floor_cursor: null, reset_required: true as const };
	const sender = {
		deviceId: MIA,
		fingerprint: FINGERPRINT,
		pairingInstanceId: pairingOf(db, MIA),
	};
	mergeBootstrapSnapshot(db, MIA, [item], { ...reset, reason: "stale_cursor" }, undefined, {
		authorCheck: { localDeviceId: SELF, sender },
	});
}

const fromTom = (op: ReturnType<typeof version>) => receive(db, TOM, [op]);
const fromMia = (op: ReturnType<typeof version>) =>
	receive(db, MIA, [{ ...op, device_id: MIA, op_id: `${op.op_id}:mia` }]);
const listed = () => db.prepare("SELECT kind FROM unapplied_changes ORDER BY id").pluck().all();
const giveProject = () => db.exec("UPDATE memory_items SET project = 'garden'");

describe("a version without a Project that another device passes on", () => {
	beforeEach(() => {
		fromTom(version());
		giveProject();
	});

	it("isn't listed when only the stored copy has a Project", () => {
		fromMia(version());

		expect(listed()).toEqual([]);
	});

	it("is listed when it names another Project", () => {
		fromMia(version({}, "shed"));

		expect(listed()).toEqual(["content"]);
	});

	it("is listed when it names a Project and the stored copy has none", () => {
		db.exec("UPDATE memory_items SET project = NULL");

		fromMia(version({}, "shed"));

		expect(listed()).toEqual(["content"]);
	});

	it("keeps the stored Project when it is accepted", () => {
		fromTom(version({ clock_rev: 9 }));

		expect(db.prepare("SELECT project, rev FROM memory_items").all()).toEqual([
			{ project: "garden", rev: 9 },
		]);
	});
});

describe("a deletion that another device passes on", () => {
	beforeEach(() => {
		fromTom(version());
		fromTom(removal({ clock_rev: 6 }));
	});

	it("isn't listed when a recorded deletion is at least as new", () => {
		fromMiaSnapshot(4);

		expect(listed()).toEqual([]);
	});

	it("is listed when it is newer than the recorded one", () => {
		fromMiaSnapshot(8);

		expect(listed()).toEqual(["deletion"]);
	});

	it("is listed while a copy in the Space is in use", () => {
		db.exec("UPDATE memory_items SET active = 1, deleted_at = NULL");

		fromMiaSnapshot(4);

		expect(listed()).toEqual(["deletion"]);
	});

	it("is listed for a memory that only moved away", () => {
		fromMiaSnapshot(4, { inactive_kind: "retracted" });

		expect(listed()).toEqual(["deletion"]);
	});
});

describe("an entry that is listed already", () => {
	beforeEach(() => {
		fromTom(version());
	});

	// Other text under the stored version. The list keeps no text, so the version is what counts.
	const listOtherText = () => {
		const payload = text(TOM, { ...SENT, title: "Other title" });
		fromMia(version({ payload_json: JSON.stringify(payload) }));
		expect(listed()).toEqual(["content"]);
	};
	const deleteHere = () => db.exec("UPDATE memory_items SET active = 0, deleted_at = updated_at");

	it("ends when the exact version is stored and vouched for", () => {
		listOtherText();

		endRepeatedEntries(db);

		expect(listed()).toEqual([]);
	});

	it.each([
		["the version differs", "UPDATE memory_items SET rev = rev + 1"],
		["nothing vouches for the copy", "DELETE FROM received_memory_evidence"],
		["the copy isn't in use", "UPDATE memory_items SET active = 0"],
		["it was marked as seen", "UPDATE unapplied_changes SET dismissed_at = '2027-01-01'"],
		["it is for another Space", "UPDATE unapplied_changes SET stream = 'space-elsewhere'"],
	])("stays when %s", (_case, sql) => {
		listOtherText();
		db.exec(sql);

		endRepeatedEntries(db);

		expect(listed()).toEqual(["content"]);
	});

	it("stays for a version that isn't the very one stored", () => {
		const payload = text(TOM, { ...SENT, title: "Other title" });
		const other = { payload_json: JSON.stringify(payload) };
		fromMia(version({ ...other, clock_updated_at: "2026-12-05T00:00:00Z" }));

		endRepeatedEntries(db);

		expect(listed()).toEqual(["content"]);
	});

	it("ends for a clearly earlier deletion at the recorded revision", () => {
		fromMiaSnapshot(6, {}, { clock_updated_at: "2026-12-05T00:00:00.000Z" });
		fromTom(removal({ clock_rev: 6 }));
		expect(listed()).toEqual(["deletion"]);

		endRepeatedEntries(db);

		expect(listed()).toEqual([]);
	});

	it("ends for a deletion of the version that is deleted here", () => {
		fromMiaSnapshot(5);
		deleteHere();
		expect(listed()).toEqual(["deletion"]);

		endRepeatedEntries(db);

		expect(listed()).toEqual([]);
	});

	it("ends for a deletion that a recorded one is at least as new as", () => {
		fromMiaSnapshot(4);
		fromTom(removal({ clock_rev: 6 }));
		expect(listed()).toEqual(["deletion"]);

		endRepeatedEntries(db);

		expect(listed()).toEqual([]);
	});

	it("stays for a deletion that is newer than the recorded one", () => {
		fromMiaSnapshot(8);
		fromTom(removal({ clock_rev: 6 }));

		endRepeatedEntries(db);

		expect(listed()).toEqual(["deletion"]);
	});

	it("stays for a deletion while the memory is in use", () => {
		fromMiaSnapshot(5);

		endRepeatedEntries(db);

		expect(listed()).toEqual(["deletion"]);
	});

	it("ends at the end of a sync daemon tick", async () => {
		listOtherText();

		await syncDaemonTick(db);

		expect(listed()).toEqual([]);
	});

	it("ends for a copy that this device wrote, without received evidence", () => {
		listOtherText();
		const id = db.prepare("SELECT id FROM memory_items").pluck().get() as number;
		// The same copy, as if it had been created and written here.
		db.prepare("UPDATE sync_device SET device_id = ?").run(TOM);
		db.exec("DELETE FROM received_memory_evidence");
		db.prepare(`INSERT OR REPLACE INTO memory_source_bindings(entity_id, source_device_id, evidence,
			created_at) VALUES (?, ?, 'local_creation', '2026-12-01')`).run(TOMS, TOM);
		db.transaction(() => recordCopyCreatedHere(db, id))();

		endRepeatedEntries(db);

		expect(listed()).toEqual([]);
	});

	it("stays for a memory that only moved away", () => {
		fromMiaSnapshot(4, { inactive_kind: "retracted" });
		fromTom(removal({ clock_rev: 6 }));

		endRepeatedEntries(db);

		expect(listed()).toEqual(["deletion"]);
	});
});

describe("what doesn't count as a deletion here", () => {
	beforeEach(() => {
		fromTom(version());
		fromTom(removal({ clock_rev: 6 }));
	});

	const retractCopy = () =>
		db.exec(`UPDATE memory_items SET metadata_json = json_set(metadata_json,
			'$.project_move_retraction_clock', json_array(rev, updated_at,
				json_extract(metadata_json, '$.clock_device_id')))`);

	it.each([
		["the stored copy only moved away", retractCopy],
		[
			"no person's deletion is recorded",
			() => db.exec("UPDATE memory_tombstones SET person_delete_clock = NULL"),
		],
	])("lists a deletion when %s", (_case, arrange) => {
		arrange();

		fromMiaSnapshot(4);
		endRepeatedEntries(db);

		expect(listed()).toEqual(["deletion"]);
	});

	it("lists another writer's deletion at the recorded revision", () => {
		fromMiaSnapshot(6, {}, { clock_device_id: "device-zed" });
		endRepeatedEntries(db);

		expect(listed()).toEqual(["deletion"]);
	});

	it("lists a deletion at the recorded revision that isn't the recorded one", () => {
		const later = "2026-12-06T00:00:00.500Z";
		db.prepare("UPDATE memory_items SET updated_at = ?").run(later);
		db.prepare(`UPDATE memory_tombstones SET clock_updated_at = ?,
			person_delete_clock = json_set(person_delete_clock, '$[1]', ?)`).run(later, later);

		fromMiaSnapshot(6, {}, { clock_updated_at: "2026-12-06T00:00:00Z" });
		endRepeatedEntries(db);

		expect(listed()).toEqual(["deletion"]);
	});

	it("lists a later revision whatever its time looks like", () => {
		fromMiaSnapshot(8, {}, { clock_updated_at: "2026-12-08" });
		endRepeatedEntries(db);

		expect(listed()).toEqual(["deletion"]);
	});

	it("takes a snapshot row with an unexpected field", () => {
		expect(() => fromMiaSnapshot(4, {}, { op_id: 7 })).not.toThrow();
		expect(listed()).toEqual([]);
	});
});

it("leaves an entry that changed after it was looked up", () => {
	fromTom(version());
	const payload = text(TOM, { ...SENT, title: "Other title" });
	fromMia(version({ payload_json: JSON.stringify(payload) }));
	const transaction = db.transaction.bind(db);
	vi.spyOn(db, "transaction").mockImplementationOnce((work) => {
		db.exec("UPDATE unapplied_changes SET reason = 'copies_not_settled'");
		return transaction(work);
	});

	endRepeatedEntries(db);

	expect(listed()).toEqual(["content"]);
});
