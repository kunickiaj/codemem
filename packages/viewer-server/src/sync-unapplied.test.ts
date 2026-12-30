import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp } from "./index.js";

const STAMP = "2026-11-01T10:00:00.000Z";
const SENTENCE =
	"1 change from Work laptop was not applied, because this device has two copies of the same memory. It will not arrive by itself, and this version cannot fix that yet.";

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
