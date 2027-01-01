import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fingerprintPublicKey, MemoryStore } from "@codemem/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "../../core/src/coordinator-ed25519-key-id-test-fixtures.js";
import { refreshTestScopeRows } from "../../core/src/scope-membership-cache-test-fixtures.js";
import { createApp } from "./index.js";

const STAMP = "2026-11-01T10:00:00.000Z";
const SENTENCE =
	"1 deletion from Work laptop was not applied, because this device has two copies of the same memory. The memory is still on this device.";

let directory = "";
let store: MemoryStore;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "viewer-unapplied-"));
	store = new MemoryStore(join(directory, "mem.sqlite"));
	vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network disabled"));
	const session = store.startSession({ cwd: directory, user: "fixture", toolVersion: "test" });
	const ids = [1, 2].map(() => store.remember(session, "discovery", "Release checklist", "body"));
	store.db.prepare("UPDATE memory_items SET scope_id = 'team' WHERE id IN (?, ?)").run(...ids);
	store.db
		.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type,
			membership_epoch, status, created_at, updated_at)
			VALUES ('team', 'Team notes', 'team', 'local', 0, 'active', ?, ?)`)
		.run(STAMP, STAMP);
	store.db
		.prepare(`INSERT INTO sync_peers(peer_device_id, name, pairing_instance_id, created_at)
			VALUES ('peer', 'Work laptop', 'now', ?)`)
		.run(STAMP);
	const record = store.db.prepare(`INSERT INTO unapplied_changes (peer_device_id,
		pairing_instance, stream, change_token, kind, reason, path, copy_ids, first_seen_at,
		last_seen_at) VALUES ('peer', ?, 'team', ?, 'deletion', 'two_copies', 'pull', ?, ?, ?)`);
	for (const pairing of ["now", "before"])
		record.run(pairing, `change-${pairing}`, JSON.stringify(ids), STAMP, STAMP);
});

afterEach(() => {
	store.close();
	rmSync(directory, { recursive: true, force: true });
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

async function read(path: string) {
	const app = createApp({ storeFactory: () => store });
	const response = await app.request(path);
	expect(response.status).toBe(200);
	const text = await response.text();
	const body = JSON.parse(text) as {
		peers?: Record<string, unknown>[];
		items?: Record<string, unknown>[];
		unapplied_note?: string;
		unapplied_incomplete?: boolean;
		waiting_spaces_notes?: string[];
		sync_health?: { attention_count: number; choice_count: number };
	};
	const peer = (body.peers ?? body.items)?.find((item) => item.peer_device_id === "peer");
	return { body, peer, text };
}

it.each(["/api/sync/status", "/api/sync/peers"])(
	"tells %s what a peer's sync left out",
	async (path) => {
		const { peer, text } = await read(path);

		expect(peer).toMatchObject({
			unapplied: {
				state: "incomplete",
				label: "Incomplete",
				message: SENTENCE,
				spaces: [{ label: "Team notes", open: 1, since: STAMP }],
			},
			unapplied_earlier: `From an earlier pairing: ${SENTENCE}`,
		});
		// Only the worded summary leaves the server, never a stored row.
		expect(text).not.toMatch(/change-now|change_token|copy_ids|two_copies/);
	},
);

it.each(["/api/sync/status", "/api/sync/peers"])(
	"gives %s nothing about a Space once access to it has ended",
	async (path) => {
		store.db.prepare("UPDATE replication_scopes SET authority_type = 'coordinator'").run();

		const { body, peer } = await read(path);

		expect(peer).not.toHaveProperty("unapplied");
		expect(peer).not.toHaveProperty("unapplied_earlier");
		expect(body.unapplied_note ?? "").not.toMatch(/Work laptop|Team notes|two copies|2026-/);
		if (path === "/api/sync/status")
			expect(body.unapplied_note).toBe(
				"Sync is incomplete. 2 changes were not applied in Spaces not available on this device. They will not arrive by themselves, and this version cannot fix that yet.",
			);
	},
);

it("tells the sync status why a Space's content waits, without naming the Space", async () => {
	vi.stubEnv("CODEMEM_CONFIG", join(directory, "missing.json"));
	expect((await read("/api/sync/status")).body.waiting_spaces_notes).toBeUndefined();

	store.db.prepare("DELETE FROM unapplied_changes").run();
	store.db.prepare("UPDATE replication_scopes SET authority_type = 'coordinator'").run();
	store.db
		.prepare(`INSERT OR IGNORE INTO sync_device(device_id, public_key, fingerprint, created_at)
			VALUES (?, 'key', 'pin', ?)`)
		.run(store.deviceId, STAMP);
	store.db
		.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch,
			updated_at) VALUES ('team', ?, 'member', 'active', 0, ?)`)
		.run(store.deviceId, STAMP);
	const { body } = await read("/api/sync/status");

	expect(body.waiting_spaces_notes).toEqual([
		"New memories and changes in 1 Space are waiting to sync because no coordinator is configured on this device. Some deletions may be waiting too. Add the coordinator URL and group to the codemem config file on this device, or to the environment codemem starts with, and restart codemem.",
	]);
	expect(body.unapplied_incomplete).toBe(true);
});

describe("a change that waits", () => {
	beforeEach(() => {
		store.db.prepare("DELETE FROM unapplied_changes").run();
		store.db.prepare("UPDATE memory_items SET import_key = 'key'").run();
		// The fixture's two memories have the same text, so codemem stored them as one.
		store.db.exec(`INSERT INTO memory_items (session_id, kind, title, body_text, created_at, updated_at,
			import_key, scope_id, visibility, active, rev, metadata_json)
			SELECT session_id, kind, title, body_text, created_at, updated_at, import_key, scope_id,
				visibility, active, rev, metadata_json FROM memory_items`);
		store.db
			.prepare(`INSERT INTO exchange_waiting (peer_device_id, stream, memory_key, op_id, op_type,
				reason, tried_at) VALUES ('peer', 'space:team', 'key', 'op-1', 'upsert', 'two_copies', ?)`)
			.run(STAMP);
	});

	it.each(["/api/sync/status", "/api/sync/peers"])("is told to %s in words", async (path) => {
		const { peer, text } = await read(path);
		expect(peer?.waiting).toMatchObject({
			label: "Waiting for your choice",
			spaces: [
				{
					label: "Team notes",
					changes: [
						{
							count: 1,
							message:
								'An update to "Release checklist" from Work laptop is waiting, because this device has two copies of this memory.',
						},
					],
					note: "Newer updates from Work laptop in Team notes are waiting too. Deletions still arrive.",
				},
			],
		});
		expect(text).not.toMatch(/op-1|memory_key|tried_at/);
	});

	it.each<[string, string, { label: string; choices: number }]>([
		["waits for a choice", "", { label: "Waiting for your choice", choices: 1 }],
		[
			"only waits for the next try",
			"UPDATE exchange_waiting SET reason = 'apply_failed'",
			{ label: "Incomplete", choices: 0 },
		],
		[
			"has only forgotten copies, so that every choice is refused",
			"UPDATE memory_items SET active = 0",
			{ label: "Incomplete", choices: 0 },
		],
	])("counts the device by whether it %s", async (_case, sql, { label, choices }) => {
		store.db.prepare("UPDATE sync_peers SET pinned_fingerprint = 'pin'").run();
		store.db.exec(sql);
		const { body, peer } = await read("/api/sync/status");
		expect(peer?.waiting).toMatchObject({ label, needs_choice: choices === 1 });
		expect(body.sync_health).toMatchObject({ attention_count: 0, choice_count: choices });
	});

	it("asks for no choice while access to the Space of a third copy isn't known", async () => {
		store.db
			.prepare("UPDATE sync_peers SET public_key = ?, pinned_fingerprint = ?")
			.run(CANONICAL_PUBLIC_KEY, fingerprintPublicKey(CANONICAL_PUBLIC_KEY));
		store.db.exec(`INSERT INTO memory_items (session_id, kind, title, body_text, created_at, updated_at,
				import_key, scope_id, visibility, active, rev, metadata_json)
				SELECT session_id, kind, 'Hidden', body_text, created_at, updated_at, import_key, 'unknown',
					visibility, active, rev, metadata_json FROM memory_items LIMIT 1;
			INSERT INTO replication_scopes(scope_id, label, kind, authority_type, coordinator_id,
				group_id, membership_epoch, status, created_at, updated_at) VALUES ('unknown', 'Third Space',
				'team', 'coordinator', 'coordinator', 'group', 1, 'active', '${STAMP}', '${STAMP}');`);
		// The author is in that Space. Of this device's own access, only the proof is missing.
		for (const device of ["peer", store.deviceId])
			store.db
				.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status,
					membership_epoch, updated_at) VALUES ('unknown', ?, 'member', 'active', 1, ?)`)
				.run(device, STAMP);
		await refreshTestScopeRows(store.db, {}, { keysDir: join(directory, "keys") });
		store.db
			.prepare("DELETE FROM scope_membership_authorization_evidence WHERE device_id = ?")
			.run(store.deviceId);
		const { body, peer, text } = await read("/api/sync/status");
		expect(peer).not.toHaveProperty("waiting");
		expect(text).not.toMatch(/two copies|Hidden|choice"/);
		expect(body.sync_health).toMatchObject({ attention_count: 0, choice_count: 0 });
		expect(body.unapplied_note).toBe(
			"Sync is incomplete. 1 change is waiting in a Space not available on this device.",
		);

		store.db
			.prepare("UPDATE scope_memberships SET status = 'revoked' WHERE device_id = ?")
			.run(store.deviceId);
		const ended = await read("/api/sync/status");
		expect(ended.body.sync_health).toMatchObject({ attention_count: 0, choice_count: 1 });
		expect(ended.text).not.toContain("Hidden");
	});

	it.each(["/api/sync/status", "/api/sync/peers"])(
		"is told to %s only as a number once access to its Space has ended",
		async (path) => {
			store.db.prepare("UPDATE replication_scopes SET authority_type = 'coordinator'").run();
			const { body, peer, text } = await read(path);
			expect(peer).not.toHaveProperty("waiting");
			expect(text).not.toMatch(/Release checklist|two copies/);
			if (path !== "/api/sync/status") return;
			expect(body.unapplied_incomplete).toBe(true);
			expect(body.unapplied_note).toBe(
				"Sync is incomplete. 1 change is waiting in a Space not available on this device.",
			);
		},
	);
});
