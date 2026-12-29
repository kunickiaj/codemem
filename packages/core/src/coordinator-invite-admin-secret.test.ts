import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { coordinatorImportInviteAction } from "./coordinator-actions.js";
import { encodeInvitePayload } from "./coordinator-invites.js";

let directory: string;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "invite-admin-secret-"));
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => Response.json({ ok: true, status: "enrolled" })),
	);
});

afterEach(() => {
	vi.unstubAllGlobals();
	rmSync(directory, { recursive: true, force: true });
});

it.each([
	{ saved: undefined, removed: true },
	{ saved: "", removed: true },
	{ saved: "https://coord.example.test/", removed: false },
])(
	"accepts an invitation with the saved address $saved and the admin secret removed: $removed",
	async ({ saved, removed }) => {
		// Arrange
		const configPath = join(directory, "config.json");
		const address = saved === undefined ? {} : { sync_coordinator_url: saved };
		writeFileSync(
			configPath,
			JSON.stringify({ ...address, sync_coordinator_admin_secret: "test-admin-secret" }),
		);
		const inviteValue = encodeInvitePayload({
			v: 1,
			kind: "coordinator_team_invite",
			coordinator_url: "https://coord.example.test",
			group_id: "team-a",
			policy: "auto_admit",
			token: "invite-token",
			expires_at: "2099-01-01T00:00:00.000Z",
			team_name: "Team A",
		});

		// Act
		const result = await coordinatorImportInviteAction({
			inviteValue,
			dbPath: join(directory, "mem.sqlite"),
			keysDir: join(directory, "keys"),
			configPath,
			confirmCoordinatorJoin: true,
		});

		// Assert
		const config = JSON.parse(readFileSync(configPath, "utf8"));
		expect(config.sync_coordinator_url).toBe("https://coord.example.test");
		expect(config.sync_coordinator_admin_secret).toBe(removed ? undefined : "test-admin-secret");
		expect(result.admin_secret_removed).toBe(removed ? true : undefined);
	},
);
