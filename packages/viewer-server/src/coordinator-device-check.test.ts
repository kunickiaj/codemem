import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDatabase, MemoryStore } from "@codemem/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { syncRoutes } from "./routes/sync.js";

const ENABLE = "/api/coordinator/admin/devices/device-1/enable";

let directory: string;
let store: MemoryStore;
let enables: number;
let grants: number;

/** A hosted coordinator with one Space, in which the device has access. */
async function coordinator(input: RequestInfo | URL, init?: RequestInit) {
	const { pathname } = new URL(String(input));
	if (pathname.endsWith("/members") && init?.method === "POST") {
		grants += 1;
		return Response.json({ membership: { scope_id: "scope-1", device_id: "device-1" } });
	}
	if (pathname.endsWith("/members"))
		return Response.json({ items: [{ device_id: "device-1", status: "active" }] });
	if (pathname.endsWith("/scopes"))
		return Response.json({ items: [{ scope_id: "scope-1", label: "Work", status: "active" }] });
	enables += 1;
	return Response.json({ ok: true });
}

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "codemem-device-check-"));
	const config = join(directory, "config.json");
	writeFileSync(
		config,
		JSON.stringify({
			sync_coordinator_url: "https://coordinator.example.invalid",
			sync_coordinator_group: "group-1",
			sync_coordinator_admin_secret: "fixture",
		}),
	);
	vi.stubEnv("CODEMEM_CONFIG", config);
	vi.stubGlobal("fetch", vi.fn(coordinator));
	const path = join(directory, "device.sqlite");
	initDatabase(path);
	store = new MemoryStore(path);
	enables = 0;
	grants = 0;
});

afterEach(() => {
	store.close();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

describe("turning a device on in Viewer", () => {
	it("saves nothing when this device's records exclude it", async () => {
		store.db
			.prepare(
				`INSERT INTO recipient_policy_deny_overlays (canonical_project_identity, scope_id,
				 device_id, generation, reason_code, created_at, updated_at)
				 VALUES ('project', 'scope-1', 'device-1', 1, 'revoked', 'then', 'then')`,
			)
			.run();

		const response = await syncRoutes(() => store).request(ENABLE, { method: "POST" });

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			error: expect.stringMatching(/^Nothing was saved\..*Device device-1, Space "Work"/su),
		});
		expect(enables).toBe(0);
	});

	it("says that it couldn't check on a device without sharing records", async () => {
		const response = await syncRoutes(() => store).request(ENABLE, { method: "POST" });

		expect(await response.json()).toMatchObject({ ok: true, local_check: "no_records" });
		expect(enables).toBe(1);
	});
});

describe("a direct grant in Viewer", () => {
	const GRANT = "/api/coordinator/admin/groups/group-1/scopes/scope-1/members";
	const grant = () =>
		syncRoutes(() => store).request(GRANT, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ device_id: "device-1", effect_id: "grant-1" }),
		});

	it("saves nothing when this device's records exclude it", async () => {
		store.db
			.prepare(
				`INSERT INTO recipient_policy_deny_overlays (canonical_project_identity, scope_id,
				 device_id, generation, reason_code, created_at, updated_at)
				 VALUES ('project', 'scope-1', 'device-1', 1, 'revoked', 'then', 'then')`,
			)
			.run();

		const response = await grant();

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			error: expect.stringMatching(/^Nothing was saved\..* device device-1 out of Space "Work"/su),
		});
		expect(grants).toBe(0);
	});

	it("says that it couldn't check on a device without sharing records", async () => {
		const response = await grant();

		expect(await response.json()).toMatchObject({ ok: true, local_check: "no_records" });
		expect(grants).toBe(1);
	});
});
