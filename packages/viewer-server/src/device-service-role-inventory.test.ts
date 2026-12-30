import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	ensureDeviceIdentity,
	fingerprintPublicKey,
	initTestSchema,
	MemoryStore,
} from "@codemem/core";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateDeviceKey } from "../../cloudflare-coordinator-worker/test/device-rejoin-ceremony-fixture.js";
import { createApp } from "./index.js";

type DeviceKey = ReturnType<typeof generateDeviceKey>;
type Listing = Record<string, Array<Record<string, unknown>>>;
type Inventory = {
	items: Array<Record<string, unknown>>;
	coordinatorEvidence: { availability: string; safeErrorCode: string | null };
};

const PROBE = "relay-probe";
const COORDINATOR = "https://coordinator.example.test";

let directory: string;
let store: MemoryStore;
let requests: Headers[];

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "codemem-service-role-test-"));
	vi.stubEnv("CODEMEM_KEYS_DIR", join(directory, "keys"));
	vi.stubEnv("CODEMEM_CONFIG", join(directory, "config.json"));
	for (const name of ["URL", "GROUP", "GROUPS", "ADMIN_SECRET"])
		vi.stubEnv(`CODEMEM_SYNC_COORDINATOR_${name}`, undefined);
	const dbPath = join(directory, "test.sqlite");
	const db = new Database(dbPath);
	initTestSchema(db);
	ensureDeviceIdentity(db, { deviceId: "local-device", keysDir: join(directory, "keys") });
	db.close();
	store = new MemoryStore(dbPath);
	requests = [];
});

afterEach(() => {
	store.close();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

function listed(key: DeviceKey, overrides: Record<string, unknown> = {}) {
	return {
		device_id: PROBE,
		public_key: key.publicKey,
		fingerprint: key.fingerprint,
		display_name: "Relay health probe",
		capabilities: {},
		stale: true,
		...overrides,
	};
}

const SERVICE = { service_role: "relay_health_probe" };

function pin(key: DeviceKey, trustProvenance: string): void {
	store.db
		.prepare(`INSERT INTO sync_peers
			(peer_device_id, name, public_key, pinned_fingerprint, trust_provenance, created_at)
			VALUES (?, 'Relay health probe', ?, ?, ?, 'then')`)
		.run(PROBE, key.publicKey, key.fingerprint, trustProvenance);
}

/** Reads the inventory on a device without the admin secret, for the peers each group lists. */
async function readInventory(listing: Listing): Promise<Inventory> {
	writeFileSync(
		join(directory, "config.json"),
		JSON.stringify({
			sync_enabled: true,
			sync_coordinator_url: COORDINATOR,
			sync_coordinator_groups: Object.keys(listing),
		}),
	);
	vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
		const url = new URL(input);
		expect(`${url.origin}${url.pathname}`).toBe(`${COORDINATOR}/v1/peers`);
		requests.push(new Headers(init?.headers));
		return Response.json({ items: listing[url.searchParams.get("group_id") ?? ""] ?? [] });
	});
	const app = createApp({ storeFactory: () => store });
	const response = await app.request("/api/sync/recipient-policy/v1/device-inventory");
	expect(response.status).toBe(200);
	return await response.json<Inventory>();
}

const probeRow = (inventory: Inventory) => inventory.items.find((item) => item.deviceId === PROBE);

describe("coordinator service devices on a device without the admin secret", () => {
	it.each([
		["paired by automatic discovery", "coordinator_policy"],
		["not paired", null],
	])("lists the probe the coordinator labels when it is %s", async (_label, provenance) => {
		const key = generateDeviceKey();
		if (provenance) pin(key, provenance);

		const inventory = await readInventory({ "group-a": [listed(key, SERVICE)] });

		expect(probeRow(inventory)).toMatchObject({
			state: "service",
			displayName: "Relay health probe",
			identityId: null,
		});
		expect(requests.map((headers) => headers.has("x-codemem-coordinator-admin"))).toEqual([false]);
		expect(JSON.stringify(inventory)).not.toContain(key.publicKey);
	});

	it("doesn't believe a device that calls itself a service", async () => {
		const key = generateDeviceKey();
		pin(key, "coordinator_policy");

		const inventory = await readInventory({
			"group-a": [listed(key, { capabilities: SERVICE })],
		});

		expect(probeRow(inventory)).toMatchObject({ state: "pairing_required" });
	});

	it("keeps a device in review when another group lists its ID without the label", async () => {
		const key = generateDeviceKey();
		pin(key, "coordinator_policy");

		const inventory = await readInventory({
			"group-a": [listed(key, SERVICE)],
			"group-b": [listed(generateDeviceKey())],
		});

		expect(probeRow(inventory)).toMatchObject({ state: "pairing_required" });
	});

	it.each([
		["the same key", (text: string) => text],
		["the same key with a comment", (text: string) => `${text} laptop`],
		// Node ignores the extra character, so the coordinator reads the same key.
		["the same key in another encoding", (text: string) => text.replace(" ", " !")],
	])("keeps a device in review when another listed device has %s", async (_label, rewrite) => {
		const key = generateDeviceKey();
		const publicKey = rewrite(key.publicKey);
		const other = { publicKey, fingerprint: fingerprintPublicKey(publicKey) } as DeviceKey;
		pin(key, "coordinator_policy");

		const inventory = await readInventory({
			"group-a": [listed(key, SERVICE), listed(other, { device_id: "laptop" })],
		});

		expect(probeRow(inventory)).toMatchObject({ state: "pairing_required" });
	});

	it("keeps a device that a person paired out of the services", async () => {
		const key = generateDeviceKey();
		pin(key, "manual_pairing");

		const inventory = await readInventory({ "group-a": [listed(key, SERVICE)] });

		expect(probeRow(inventory)).toMatchObject({ state: "setup_required" });
	});

	it("shows a conflict when the labeled device has another key than the saved pairing", async () => {
		pin(generateDeviceKey(), "coordinator_policy");

		const inventory = await readInventory({ "group-a": [listed(generateDeviceKey(), SERVICE)] });

		expect(probeRow(inventory)).toMatchObject({
			state: "conflicted",
			conflictCodes: ["fingerprint_conflict"],
		});
	});

	it("ignores the label on a listing whose key doesn't match its fingerprint", async () => {
		const key = generateDeviceKey();
		pin(key, "coordinator_policy");

		const inventory = await readInventory({
			"group-a": [listed(generateDeviceKey(), { ...SERVICE, fingerprint: key.fingerprint })],
		});

		expect(probeRow(inventory)).toMatchObject({ state: "pairing_required" });
	});

	it("reports the missing admin secret and still refuses to set up an Identity", async () => {
		const inventory = await readInventory({ "group-a": [] });
		const preview = await createApp({ storeFactory: () => store }).request(
			"/api/sync/recipient-policy/v1/device-bindings/preview",
			{
				method: "POST",
				body: JSON.stringify({
					bindings: [
						{ deviceId: store.deviceId, targetIdentityId: store.actorId, confirmed: true },
					],
				}),
			},
		);

		expect(inventory.coordinatorEvidence).toEqual({
			availability: "unavailable",
			safeErrorCode: "coordinator_admin_secret_missing",
		});
		expect(preview.status).toBe(409);
		expect(await preview.json()).toMatchObject({ errorCode: "device_inventory_incomplete" });
	});
});
