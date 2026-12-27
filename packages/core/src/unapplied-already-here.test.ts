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
import { mergeBootstrapSnapshot } from "./sync-bootstrap.js";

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
	const { entity_id, clock_rev, clock_updated_at, clock_device_id, payload_json } = toms(
		from,
		kind,
		id,
	);
	const clock = { clock_rev, clock_updated_at, clock_device_id };
	const deletion = JSON.stringify({ active: 0, deleted_at: clock_updated_at, scope_id: SPACE });
	const boundary = { generation: 1, snapshot_id: "s", baseline_cursor: null, scope_id: SPACE };
	const reset = { ...boundary, retained_floor_cursor: null, reset_required: true as const };
	const sender = {
		deviceId: from,
		fingerprint: FINGERPRINT,
		pairingInstanceId: pairingOf(db, from),
	};
	mergeBootstrapSnapshot(
		db,
		from,
		[{ entity_id, op_type: kind, payload_json: payload_json ?? deletion, ...clock }],
		{ ...reset, reason: "stale_cursor" },
		undefined,
		{ authorCheck: { localDeviceId: SELF, sender } },
	);
};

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
