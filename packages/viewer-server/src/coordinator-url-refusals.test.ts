import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initTestSchema, MemoryStore, readCoordinatorSyncConfig } from "@codemem/core";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeInvitePayload } from "../../core/src/coordinator-invites.js";
import { createApp } from "./index.js";
import { hasNoRemovalCoordinator } from "./routes/device-removal-local.js";

// Invitations to specific Projects are paused. The tests here that use them cover how they work
// without the pause, which has its own tests.
vi.mock("../../core/src/project-share-policy.js", async (original) => ({
	...(await original<typeof import("../../core/src/project-share-policy.js")>()),
	EXACT_PROJECT_SHARES_PAUSED: false,
}));

let dir = "";

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "codemem-coordinator-url-refusals-"));
	writeFileSync(join(dir, "index.html"), "<!doctype html><title>test</title>");
	vi.stubEnv("CODEMEM_VIEWER_STATIC_DIR", dir);
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	vi.stubEnv("CODEMEM_KEYS_DIR", join(dir, "keys"));
	vi.stubEnv("CODEMEM_CONFIG", join(dir, "config.json"));
});

afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	rmSync(dir, { recursive: true, force: true });
});

describe("POST /api/sync/invites/inspect", () => {
	function invite(kind: string, coordinatorUrl: string): string {
		return encodeInvitePayload({
			v: 1,
			kind,
			coordinator_url: coordinatorUrl,
			group_id: "group-a",
			policy: "auto_admit",
			token: "disposable-test-token",
			expires_at: "2099-01-01T00:00:00Z",
			team_name: null,
			operation_id: `share_${"a".repeat(40)}`,
		});
	}

	const inspect = (value: string) => send("inspect", { invite: value });

	async function send(action: "inspect" | "import", body: Record<string, unknown>) {
		const dbPath = join(dir, "mem.sqlite");
		const raw = new Database(dbPath);
		initTestSchema(raw);
		raw.close();
		const store = new MemoryStore(dbPath);
		const fetch = vi.fn(async () => Response.json({ error: "invite_invalid" }, { status: 404 }));
		vi.stubGlobal("fetch", fetch);
		try {
			const response = await createApp({ storeFactory: () => store }).request(
				`/api/sync/invites/${action}`,
				{
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(body),
				},
			);
			return { status: response.status, body: await response.json(), fetch };
		} finally {
			store.close();
		}
	}

	it.each(["coordinator_team_invite", "team_member"])(
		"refuses a %s invitation from a plain-http coordinator and sends its token nowhere",
		async (kind) => {
			const result = await inspect(invite(kind, "http://coordinator.example.test"));

			expect(result.status).toBe(400);
			expect(result.body).toEqual({ error: "invite_coordinator_url_refused" });
			expect(result.fetch).not.toHaveBeenCalled();
		},
	);

	it.each(["coordinator_team_invite", "team_member"])(
		"refuses a %s invitation while the admin secret variable is set without a saved address",
		async (kind) => {
			vi.stubEnv("CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET", "test-admin-secret");

			const result = await inspect(invite(kind, "https://coordinator.example.test"));

			expect(result.status).toBe(400);
			expect(result.body).toEqual({ error: "invite_admin_secret_variable_set" });
			expect(result.fetch).not.toHaveBeenCalled();
		},
	);

	it.each([
		["isn't text", ["https://coordinator.example.test"]],
		["has no https://", "coordinator.example.test"],
		["codemem doesn't use", "http://coordinator.example.test"],
	])("refuses it with the variable set and a saved address that %s", async (_name, saved) => {
		vi.stubEnv("CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET", "test-admin-secret");
		writeFileSync(join(dir, "config.json"), JSON.stringify({ sync_coordinator_url: saved }));

		const result = await inspect(invite("team_member", "https://coordinator.example.test"));

		expect(result.body).toEqual({ error: "invite_admin_secret_variable_set" });
		expect(result.fetch).not.toHaveBeenCalled();
	});

	it("says what to do when a Project invitation is accepted with the variable set", async () => {
		vi.stubEnv("CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET", "test-admin-secret");

		const result = await send("import", {
			invite: invite("coordinator_team_invite", "https://coordinator.example.test"),
			recipient_name: "Ada",
			device_name: "Laptop",
			confirm_coordinator_join: true,
		});

		expect(result.body).toEqual({
			error: "invite_admin_secret_variable_set",
			detail: expect.stringContaining("Unset the variable"),
		});
		expect(result.fetch).not.toHaveBeenCalled();
	});

	it("asks an https coordinator about the invitation", async () => {
		const result = await inspect(
			invite("coordinator_team_invite", "https://coordinator.example.test"),
		);

		expect(result.fetch).toHaveBeenCalledTimes(1);
		expect(String(result.fetch.mock.calls[0]?.[0])).toBe(
			"https://coordinator.example.test/v1/invites/inspect",
		);
	});
});

describe("hasNoRemovalCoordinator", () => {
	const configured = (url: string) => () =>
		readCoordinatorSyncConfig({ sync_coordinator_url: url });

	it("is true when no coordinator is configured anywhere", () => {
		expect(hasNoRemovalCoordinator(configured(""))).toBe(true);
		expect(hasNoRemovalCoordinator()).toBe(true);
	});

	it.each(["http://coordinator.example.test", "coordinator.example.test"])(
		"is false for the refused coordinator URL %s in the effective settings",
		(url) => {
			expect(hasNoRemovalCoordinator(configured(url))).toBe(false);
		},
	);

	it("is false for a refused coordinator URL in the config file", () => {
		writeFileSync(
			join(dir, "config.json"),
			JSON.stringify({ sync_coordinator_url: "http://coordinator.example.test" }),
		);

		expect(hasNoRemovalCoordinator()).toBe(false);
		expect(hasNoRemovalCoordinator(configured(""))).toBe(false);
	});

	it("is false for a coordinator this device uses", () => {
		expect(hasNoRemovalCoordinator(configured("https://coordinator.example.test"))).toBe(false);
	});
});
