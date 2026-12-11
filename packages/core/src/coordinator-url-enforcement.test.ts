import { afterEach, describe, expect, it, vi } from "vitest";
import { coordinatorCreateInviteAction } from "./coordinator-actions.js";
import { decodeInviteForImport } from "./coordinator-invite-review.js";
import { encodeInvitePayload, type InvitePayload } from "./coordinator-invites.js";
import { readCoordinatorSyncConfig } from "./coordinator-sync-config.js";
import { CoordinatorUrlRefusedError } from "./coordinator-url-policy.js";
import { requestJson } from "./sync-http-client.js";

const SWITCH = "CODEMEM_ALLOW_INSECURE_COORDINATOR_HTTP";
const ADMIN = { "X-Codemem-Coordinator-Admin": "disposable-test-credential" };

afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
});

function stubFetch() {
	const fetch = vi.fn(async () => new Response("{}", { status: 200 }));
	vi.stubGlobal("fetch", fetch);
	return fetch;
}

describe("the admin secret", () => {
	it.each(["http://coordinator.example.test/v1/admin/devices", "http://192.168.1.20:7347/v1/x"])(
		"is not sent to %s",
		async (url) => {
			const fetch = stubFetch();

			await expect(requestJson("GET", url, { headers: ADMIN })).rejects.toBeInstanceOf(
				CoordinatorUrlRefusedError,
			);
			expect(fetch).not.toHaveBeenCalled();
		},
	);

	it("is not sent under another spelling of the header name", async () => {
		const fetch = stubFetch();
		const headers = { "x-codemem-coordinator-admin": "disposable-test-credential" };

		await expect(
			requestJson("GET", "http://coordinator.example.test/v1/x", { headers }),
		).rejects.toBeInstanceOf(CoordinatorUrlRefusedError);
		expect(fetch).not.toHaveBeenCalled();
	});

	it.each([
		"https://coordinator.example.test/v1/admin/devices",
		"http://127.0.0.1:7347/v1/admin/devices",
	])("is sent to %s", async (url) => {
		const fetch = stubFetch();

		await requestJson("GET", url, { headers: ADMIN });

		expect(fetch).toHaveBeenCalledTimes(1);
	});

	it("is sent over plain http to another host once the switch is on", async () => {
		vi.stubEnv(SWITCH, "1");
		const fetch = stubFetch();

		await requestJson("GET", "http://coordinator.example.test/v1/x", { headers: ADMIN });

		expect(fetch).toHaveBeenCalledTimes(1);
	});

	it("leaves a request without the admin secret alone, as peers are reached over http", async () => {
		const fetch = stubFetch();

		await requestJson("GET", "http://peer.example.test:7337/v1/status");

		expect(fetch).toHaveBeenCalledTimes(1);
	});
});

describe("readCoordinatorSyncConfig", () => {
	it.each([
		["http://coordinator.example.test", "coordinator_url_https_required"],
		["coordinator.example.test", "coordinator_url_scheme_required"],
		["https://user:secret@coordinator.example.test", "coordinator_url_invalid"],
	])("treats %s as no coordinator and says why", (url, refusal) => {
		const config = readCoordinatorSyncConfig({
			sync_coordinator_url: url,
			sync_coordinator_group: "group-a",
			sync_coordinator_admin_secret: "disposable-test-credential",
		});

		expect(config.syncCoordinatorUrl).toBe("");
		expect(config.syncCoordinatorUrlRefusal).toBe(refusal);
	});

	it.each(["https://coordinator.example.test", "http://localhost:7347"])("keeps %s", (url) => {
		const config = readCoordinatorSyncConfig({ sync_coordinator_url: url });

		expect(config.syncCoordinatorUrl).toBe(url);
		expect(config.syncCoordinatorUrlRefusal).toBeNull();
	});

	it("reports no refusal when no coordinator is configured", () => {
		expect(readCoordinatorSyncConfig({}).syncCoordinatorUrlRefusal).toBeNull();
	});

	it("keeps a plain-http coordinator on another host once the switch is on", () => {
		vi.stubEnv(SWITCH, "1");

		const config = readCoordinatorSyncConfig({
			sync_coordinator_url: "http://coordinator.example.test",
		});

		expect(config.syncCoordinatorUrl).toBe("http://coordinator.example.test");
	});
});

describe("an invitation", () => {
	const invite = (coordinatorUrl: string): string =>
		encodeInvitePayload({
			v: 1,
			kind: "coordinator_team_invite",
			coordinator_url: coordinatorUrl,
			group_id: "group-a",
			policy: "auto_admit",
			token: "disposable-test-token",
			expires_at: "2099-01-01T00:00:00Z",
			team_name: null,
		} satisfies InvitePayload);

	it.each(["http://coordinator.example.test", "coordinator.example.test"])(
		"from %s is refused before anything is sent",
		(url) => {
			expect(() => decodeInviteForImport(invite(url))).toThrow("invite_coordinator_url_refused");
		},
	);

	it.each(["https://coordinator.example.test", "http://127.0.0.1:7347"])(
		"from %s is decoded",
		(url) => {
			expect(decodeInviteForImport(invite(url)).coordinator_url).toBe(url);
		},
	);

	it("is not created for an address the receiving devices would refuse", async () => {
		const fetch = stubFetch();

		await expect(
			coordinatorCreateInviteAction({
				groupId: "group-a",
				policy: "auto_admit",
				ttlHours: 24,
				remoteUrl: "https://coordinator.example.test",
				adminSecret: "disposable-test-credential",
				coordinatorUrl: "http://coordinator.example.test",
			}),
		).rejects.toBeInstanceOf(CoordinatorUrlRefusedError);
		expect(fetch).not.toHaveBeenCalled();
	});
});
