import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";
import { type AuthorDecision, decideMemoryAuthor } from "./memory-author-decision.js";
import { confirmOwnDevice } from "./own-device-grants.js";
import { MemoryStore } from "./store.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import { updatePeerAddresses } from "./sync-peer-addresses.js";
import { pairedSender } from "./test-utils.js";

/** A store of one person, with pairings to `laptop` and `phone` of the same person and to `mia`. */
export interface AuthorFixture {
	store: MemoryStore;
	close(): void;
}

export const keyOf = (name: string) => `ssh-ed25519 fixture-key-of-${name}`;
export const fingerprintOf = (name: string) => fingerprintPublicKey(keyOf(name));

export function openAuthorStore(): AuthorFixture {
	const directory = mkdtempSync(join(tmpdir(), "memory-author-"));
	writeFileSync(join(directory, "config.json"), "{}");
	vi.stubEnv("CODEMEM_CONFIG", join(directory, "config.json"));
	vi.stubEnv("CODEMEM_KEYS_DIR", join(directory, "keys"));
	vi.stubEnv("CODEMEM_DEVICE_ID", "desktop");
	const store = new MemoryStore(join(directory, "mem.sqlite"));
	store.db
		.prepare(`INSERT OR IGNORE INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
			VALUES (?, 'Ada', 1, 'active', '2026-01-01', '2026-01-01')`)
		.run(store.actorId);
	for (const device of ["laptop", "phone"]) {
		pair(store, device);
		assign(store, device);
	}
	pair(store, "mia");
	return {
		store,
		close() {
			store.close();
			vi.unstubAllEnvs();
			rmSync(directory, { recursive: true, force: true });
		},
	};
}

/** Pairs as a person does with `sync pair`. Another key replaces the pinned one. */
export function pair(store: MemoryStore, device: string, key = keyOf(device)): void {
	updatePeerAddresses(store.db, device, ["127.0.0.1:7337"], {
		pinnedFingerprint: fingerprintPublicKey(key),
		publicKey: key,
		replaceTrust: true,
	});
}

/** What the confirmation helpers need of a store, so a test that only has a database can use them. */
type PersonStore = Pick<MemoryStore, "db" | "actorId">;

export function assign(store: PersonStore, device: string, actorId = store.actorId): void {
	store.db
		.prepare(`INSERT INTO identity_devices(device_id, identity_id, display_name, status, provenance,
				revision, migration_state, idempotency_key, created_at, updated_at)
			VALUES (?, ?, ?, 'active', 'user_confirmed_identity_setup', '1', 'none', ?, '2026-01-01', '2026-01-01')
			ON CONFLICT(device_id) DO UPDATE SET identity_id = excluded.identity_id, status = 'active'`)
		.run(device, actorId, device, `assign-${device}`);
}

/** The record that a person made this assignment in Devices. */
export function recordBinding(db: MemoryStore["db"], device: string): void {
	const commit = `commit-${device}`;
	db.prepare(`INSERT OR IGNORE INTO device_identity_binding_commits(commit_digest,
			reviewed_inventory_digest, request_json, outcomes_json, write_count, decided_by_identity_id,
			decided_by_device_id, created_at)
		VALUES (?, 'inventory', '{}', '[]', 1, 'person', 'device', '2026-01-01')`).run(commit);
	db.prepare(`INSERT OR REPLACE INTO device_identity_binding_audit(event_id, commit_digest, device_id,
			target_identity_id, action, resulting_assignment_version, decided_by_identity_id,
			decided_by_device_id, created_at)
		SELECT 'event-' || device_id, ?, device_id, identity_id, 'bind', assignment_version, identity_id,
			device_id, '2026-01-01' FROM identity_devices WHERE device_id = ?`).run(commit, device);
}

export function confirm(store: PersonStore, device: string, shownFingerprint?: string): boolean {
	return confirmOwnDevice(store.db, {
		deviceId: device,
		localActorId: store.actorId,
		shownFingerprint: shownFingerprint ?? fingerprintOf(device),
	});
}

/**
 * What sync passes with changes from a paired device that the person confirmed as their own. For a
 * store that `openAuthorStore` didn't open.
 */
export function confirmedOwnSender(store: PersonStore, device: string) {
	const sender = pairedSender(store.db, device);
	store.db
		.prepare(`INSERT OR IGNORE INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
			VALUES (?, 'Local', 1, 'active', '2026-01-01', '2026-01-01')`)
		.run(store.actorId);
	assign(store, device);
	if (!confirm(store, device, sender.admittedFingerprint))
		throw new Error("Fixture confirmation failed");
	return sender;
}

/** An ID that names the device that created the memory. */
export const newId = (device: string) =>
	`memory-source-v1:${Buffer.from(device).toString("base64url")}:11111111-1111-4111-8111-111111111111`;

export const OLD_ID = "memory-without-a-creator";

export interface Arrival {
	id: string;
	from: string;
	claimedOrigin?: string | null;
	key?: string;
	pairingInstanceId?: string;
}

export function pairingInstance(store: MemoryStore, device: string): string {
	return store.db
		.prepare("SELECT pairing_instance_id FROM sync_peers WHERE peer_device_id = ?")
		.pluck()
		.get(device) as string;
}

/** Decides about text as it would arrive over the device's current pairing. */
export function decide(store: MemoryStore, arrival: Arrival): AuthorDecision {
	const { from } = arrival;
	return store.db.transaction(() =>
		decideMemoryAuthor(
			store.db,
			{ deviceId: store.deviceId, actorId: store.actorId },
			{
				entityId: arrival.id,
				claimedOriginDeviceId: arrival.claimedOrigin ?? null,
				sender: {
					deviceId: from,
					fingerprint: fingerprintPublicKey(arrival.key ?? keyOf(from)),
					pairingInstanceId: arrival.pairingInstanceId ?? pairingInstance(store, from),
				},
			},
		),
	)();
}

/** The kind of evidence, or the reason of the refusal. */
export function outcome(store: MemoryStore, arrival: Arrival): string {
	const decision = decide(store, arrival);
	return decision.accepted ? decision.kind : decision.reason;
}

/** Writes a row again as an earlier tool might, which deletes the old one and runs no trigger for it. */
export function replaceRow(store: MemoryStore, table: string, where: string, changes = {}): void {
	const row = store.db.prepare(`SELECT * FROM ${table} WHERE ${where}`).get() as object;
	const columns = Object.keys(row);
	store.db
		.prepare(`INSERT OR REPLACE INTO ${table}(${columns})
			VALUES (${columns.map((name) => `@${name}`)})`)
		.run({ ...row, ...changes });
}

/** Stores a copy the way sync would, without any evidence. */
export function storeCopy(
	store: MemoryStore,
	id: string,
	origin: string | null,
	changes: { title?: string; body?: string; active?: number; scope?: string } = {},
): number {
	const session = store.db
		.prepare("INSERT INTO sessions(started_at, project, user, tool_version) VALUES (?, ?, ?, ?)")
		.run("2026-01-01", "fixture", "fixture", "fixture");
	const { title = "Title", body = "Body", active = 1, scope = "local-default" } = changes;
	const row = store.db
		.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, active, created_at,
				updated_at, metadata_json, import_key, origin_device_id, scope_id, rev)
			VALUES (?, 'discovery', ?, ?, ?, '2026-01-01', '2026-01-02', '{}', ?, ?, ?, 3)`)
		.run(session.lastInsertRowid, title, body, active, id, origin, scope);
	return Number(row.lastInsertRowid);
}
