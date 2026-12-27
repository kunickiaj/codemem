import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	BOUNDARY,
	change,
	type Db,
	FINGERPRINT,
	hold,
	idFrom,
	MIA,
	openCheckedStore,
	pairingOf,
	SELF,
	SPACE,
	TOM,
	text,
} from "./memory-author-check-test-fixtures.js";
import { olderThanPrivateOrMovedCopy } from "./own-copy-change.js";
import { assignInDevices, LAPTOP } from "./reassigned-device-test-fixtures.js";
import { recordReceivedEvidence } from "./received-memory-evidence.js";
import { mergeBootstrapSnapshot } from "./sync-bootstrap.js";
import type { SyncMemorySnapshotItem } from "./types.js";

/*
 * What a device sends about its own memory can look like a change made here. Only a change made here,
 * or on a device that the user confirmed as their own, may keep a version out.
 */

vi.mock("./memory-author-switch.js", () => ({ MEMORY_AUTHOR_CHECK_ENABLED: true }));

const HERS = idFrom(MIA);
const MOVED = { last_scope_reassignment: { old_scope_id: SPACE, new_scope_id: BOUNDARY } };

let db: Db;
afterEach(() => db.close());

function item(
	rev: number,
	writer: string,
	payload: object,
	op_type: "upsert" | "delete" = "upsert",
): SyncMemorySnapshotItem {
	const op = change(MIA, HERS, { clock_rev: rev, clock_device_id: writer, payload });
	const { entity_id, clock_rev, clock_updated_at, clock_device_id, payload_json } = op;
	const clock = { clock_rev, clock_updated_at, clock_device_id };
	return { entity_id, op_type, payload_json, ...clock };
}

function merge(scopeId: string, sent: SyncMemorySnapshotItem) {
	const sender = { deviceId: MIA, fingerprint: FINGERPRINT, pairingInstanceId: pairingOf(db, MIA) };
	const boundary = {
		...{ reset_required: true as const, reason: "stale_cursor" as const, scope_id: scopeId },
		...{ generation: 1, snapshot_id: "s", baseline_cursor: "2026|op", retained_floor_cursor: null },
	};
	const authorCheck = { localDeviceId: SELF, sender };
	return mergeBootstrapSnapshot(db, MIA, [sent], boundary, undefined, { authorCheck });
}

describe.each(["upsert", "delete"] as const)(
	"a copy that says this device moved it, sent as %s",
	(sent) => {
		beforeEach(async () => {
			db = await openCheckedStore();
			const claimed = text(MIA, {
				scope_id: BOUNDARY,
				created_at: "2026-12-01",
				metadata_json: MOVED,
			});
			expect(merge(BOUNDARY, item(5, SELF, claimed, sent))).toMatchObject({ applied: 1 });
		});
		const older = () =>
			item(3, MIA, text(MIA, { created_at: "2026-12-01", metadata_json: {}, title: "Older" }));

		it("doesn't keep an older version out when it arrived like that", () => {
			expect(merge(SPACE, older())).toMatchObject({ applied: 1 });
		});

		it("does once it was changed here", () => {
			db.exec("UPDATE memory_items SET rev = 6, title = 'Changed here'");
			expect(merge(SPACE, older())).toMatchObject({ applied: 0 });
		});
	},
);

it("takes a device's key from the first text it sends, and not from a deletion", async () => {
	db = await openCheckedStore();
	const keys = () => db.prepare("SELECT device_id FROM memory_author_keys").pluck().all();
	const payload = text(MIA, { created_at: "2026-12-01", metadata_json: {} });
	expect(merge(SPACE, item(3, MIA, payload, "delete"))).toMatchObject({ applied: 1 });
	expect(keys()).toEqual([]);
	expect(merge(SPACE, item(4, MIA, payload))).toMatchObject({ applied: 1 });
	expect(keys()).toEqual([MIA]);
});

it("counts a private copy that arrived only when it came from a confirmed own device", async () => {
	db = await openCheckedStore();
	const add = db.prepare(`INSERT INTO actors(actor_id, display_name, is_local, status, created_at,
		updated_at) VALUES ('ada', 'Ada', 1, 'active', '2026-01-01', '2026-01-01')`);
	add.run();
	// Devices doesn't take two devices with one key for one person's.
	db.prepare("DELETE FROM sync_peers WHERE peer_device_id = ?").run(TOM);
	const id = hold(db, HERS, { rev: 5, visibility: "private" });
	const older = { key: HERS, clock: [3, "2026-12-03T00:00:00.000Z", LAPTOP] } as const;
	expect(olderThanPrivateOrMovedCopy(db, older)).toBe(true);

	const device = { creatorDeviceId: LAPTOP, creatorFingerprint: FINGERPRINT };
	const voucher = { voucherDeviceId: LAPTOP, voucherFingerprint: FINGERPRINT };
	const pairingInstanceId = String(pairingOf(db, LAPTOP));
	const evidence = { accepted: true, kind: "creator", ...device, ...voucher } as const;
	db.transaction(() => recordReceivedEvidence(db, id, { ...evidence, pairingInstanceId }))();
	expect(olderThanPrivateOrMovedCopy(db, older)).toBe(false);

	expect(assignInDevices(db, LAPTOP, "ada").status).toBe("applied");
	expect(olderThanPrivateOrMovedCopy(db, older)).toBe(true);
});
