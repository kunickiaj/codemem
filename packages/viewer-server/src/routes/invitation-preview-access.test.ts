import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	type AdoptedCoordinator,
	adoptedCoordinator,
} from "../../../core/src/adopted-coordinator-test-fixture.js";
import { createApp } from "../index.js";

let directory: string;
let store: MemoryStore;
let coordinator: AdoptedCoordinator;

beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "invite-preview-"));
	const config = join(directory, "config.json");
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	vi.stubEnv("CODEMEM_CONFIG", config);
	coordinator = await adoptedCoordinator({
		directory,
		groupId: "group-a",
		deviceIds: [],
		spaces: {},
	});
	const { device, remoteUrl, adminSecret } = coordinator.target;
	writeFileSync(
		config,
		JSON.stringify({
			sync_coordinator_url: remoteUrl,
			sync_coordinator_admin_secret: adminSecret,
			sync_coordinator_group: "group-a",
		}),
	);
	vi.stubEnv("CODEMEM_KEYS_DIR", device.keysDir);
	store = new MemoryStore(device.dbPath);
	store.db
		.prepare(
			`INSERT INTO policy_teams(team_id, display_name, status, provenance, revision,
			 migration_state, idempotency_key, created_at, updated_at)
			 VALUES ('team-a', 'Team', 'active', 'test', 'r', 'user_managed', 'k', 'then', 'then')`,
		)
		.run();
});

afterEach(() => {
	store.close();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

async function preview(groupId?: string) {
	const response = await createApp({ storeFactory: () => store }).request(
		"http://127.0.0.1:7337/api/sync/recipient-policy/v1/invites/preview",
		{
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				host: "127.0.0.1:7337",
				origin: "http://127.0.0.1:7337",
			},
			body: JSON.stringify({ kind: "team_member", policy_team_id: "team-a", group_id: groupId }),
		},
	);
	return response.json();
}

it("says that an admin adds access after an invitation to an adopted group", async () => {
	await expect(preview()).resolves.toMatchObject({ admin_adds_access: true });
});

it("doesn't say so for a group that isn't adopted", async () => {
	await expect(preview("group-open")).resolves.toMatchObject({ admin_adds_access: false });
});

it("still previews a Team whose group this device can't use", async () => {
	store.db
		.prepare(
			`INSERT INTO policy_team_coordinator_links(team_id, coordinator_id, group_id, source,
			 recorded_at) VALUES ('team-a', ?, 'group-elsewhere', 'test', 'then')`,
		)
		.run(coordinator.target.remoteUrl);

	await expect(preview()).resolves.toMatchObject({
		kind: "team_member",
		admin_adds_access: false,
	});
});
