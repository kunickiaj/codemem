import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { recordBinding } from "./memory-author-test-fixtures.js";
import { recordReceivedEvidence } from "./received-memory-evidence.js";
import { MemoryStore } from "./store.js";

/* How pack text marks who wrote a memory from another device. */

const TIME = "2026-12-01T00:00:00.000Z";
const MIA = "device-of-mia";

let store: MemoryStore;

beforeEach(() => {
	vi.stubEnv("CODEMEM_DEVICE_ID", "device-of-ada");
	vi.stubEnv("CODEMEM_ACTOR_ID", "ada");
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	store = new MemoryStore(":memory:");
	store.db
		.prepare(`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
			VALUES ('mia', 'Mia', 0, 'active', ?, ?)`)
		.run(TIME, TIME);
});

afterEach(() => {
	store.close();
	vi.unstubAllEnvs();
});

/** A memory from the other device that claims to be this person's. */
function hold(): number {
	const session = store.db
		.prepare("INSERT INTO sessions(started_at, user) VALUES (?, 'sync')")
		.run(TIME).lastInsertRowid;
	return Number(
		store.db
			.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at,
				updated_at, metadata_json, actor_id, origin_device_id, active)
				VALUES (?, 'discovery', 'Harbor crane schedule', 'The harbor crane runs at noon', ?, ?,
					'{}', 'ada', ?, 1)`)
			.run(session, TIME, TIME, MIA).lastInsertRowid,
	);
}

const packText = () => store.buildMemoryPack("harbor crane schedule").pack_text;

it("says not verified until somebody confirms the device, then says it isn't yours", () => {
	const id = hold();
	// From before author checks: the ownership rule still answers.
	expect(packText()).not.toContain("author not");

	store.db.transaction(() =>
		recordReceivedEvidence(store.db, id, {
			accepted: true,
			kind: "creator",
			creatorDeviceId: MIA,
			creatorFingerprint: "fingerprint",
			voucherDeviceId: MIA,
			voucherFingerprint: "fingerprint",
			pairingInstanceId: "pairing",
		}),
	)();
	expect(packText()).toContain("[from another device, author not verified] Harbor crane");

	store.db
		.prepare(`INSERT INTO identity_devices(device_id, identity_id, display_name, status, provenance,
			revision, migration_state, idempotency_key, created_at, updated_at)
			VALUES (?, 'mia', 'Laptop', 'active', 'user_confirmed_identity_setup', '1', 'user_managed',
				'key', ?, ?)`)
		.run(MIA, TIME, TIME);
	recordBinding(store.db, MIA);
	expect(packText()).toContain("[author not confirmed as the current user] Harbor crane");
});
