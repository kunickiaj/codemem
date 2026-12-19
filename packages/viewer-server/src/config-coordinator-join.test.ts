import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	ensureDeviceIdentity,
	fingerprintPublicKey,
	MemoryStore,
	updatePeerAddresses,
} from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp } from "./index.js";

const LAPTOP_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILaptopFixtureKeyNotARealKey00000000000000";
const DETAIL =
	"Joining a coordinator permanently turns off syncing without a coordinator for this device's key, including other codemem profiles that use the same key.";

let directory: string;
let store: MemoryStore;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "codemem-viewer-config-join-"));
	writeFileSync(join(directory, "config.json"), "{}");
	vi.stubEnv("CODEMEM_CONFIG", join(directory, "config.json"));
	vi.stubEnv("CODEMEM_KEYS_DIR", join(directory, "keys"));
	vi.stubEnv("CODEMEM_SYNC_COORDINATOR_URL", undefined);
	vi.stubEnv("CODEMEM_SYNC_COORDINATOR_GROUP", undefined);
	vi.stubEnv("CODEMEM_SYNC_COORDINATOR_GROUPS", undefined);
	store = new MemoryStore(join(directory, "mem.sqlite"));
});

afterEach(() => {
	store.close();
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

/** A device paired with laptop that wrote one shared memory in the docs Project. */
function pairWithLaptop() {
	// Reopen once the device has its identity, so its memories carry it as their origin.
	ensureDeviceIdentity(store.db, { keysDir: join(directory, "keys") });
	store.close();
	store = new MemoryStore(join(directory, "mem.sqlite"));
	updatePeerAddresses(store.db, "laptop-id", ["127.0.0.1:7337"], {
		pinnedFingerprint: fingerprintPublicKey(LAPTOP_KEY),
		publicKey: LAPTOP_KEY,
		replaceTrust: true,
	});
	store.db
		.prepare("UPDATE sync_peers SET name = 'laptop' WHERE peer_device_id = 'laptop-id'")
		.run();
	const session = store.startSession({ cwd: directory, project: "docs" });
	store.remember(session, "discovery", "Docs note", "Docs body", 0.5, [], { visibility: "shared" });
}

function save(body: Record<string, unknown>) {
	return createApp({ storeFactory: () => store }).request("/api/config", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
}

const savedConfig = () =>
	JSON.parse(readFileSync(join(directory, "config.json"), "utf8")) as Record<string, unknown>;

it("refuses a coordinator group that would stop delivery to paired devices and lists them", async () => {
	pairWithLaptop();

	const response = await save({ config: { sync_coordinator_group: "docs-group" } });

	expect(response.status).toBe(409);
	expect(await response.json()).toEqual({
		error: "coordinator_join_confirmation_required",
		detail: DETAIL,
		paired_devices: [
			{
				device_id: "laptop-id",
				name: "laptop",
				memories: 1,
				projects: [{ project: "docs", memories: 1 }],
			},
		],
	});
	expect(savedConfig().sync_coordinator_group).toBeUndefined();
});

it("saves the coordinator group once the save carries the confirm field", async () => {
	pairWithLaptop();

	const response = await save({
		config: { sync_coordinator_group: "docs-group" },
		confirm_coordinator_join: true,
	});

	expect(response.status).toBe(200);
	expect(savedConfig().sync_coordinator_group).toBe("docs-group");
});

it.each([
	["a truthy value that isn't true", { confirm_coordinator_join: "yes" }],
	["the field inside the config", { config: { confirm_coordinator_join: true } }],
])("refuses a confirmation given as %s", async (_name, extra) => {
	pairWithLaptop();
	const config = { sync_coordinator_group: "docs-group", ...(extra.config ?? {}) };

	const response = await save({ ...extra, config });

	expect(response.status).toBe(409);
	expect(savedConfig().sync_coordinator_group).toBeUndefined();
});

it("saves a coordinator group without asking when no paired device is affected", async () => {
	const response = await save({ config: { sync_coordinator_group: "docs-group" } });

	expect(response.status).toBe(200);
	expect(savedConfig().sync_coordinator_group).toBe("docs-group");
});

it("saves other settings without asking while paired devices still receive memories", async () => {
	pairWithLaptop();

	const response = await save({ config: { sync_interval_s: 60 } });

	expect(response.status).toBe(200);
	expect(savedConfig().sync_interval_s).toBe(60);
});
