import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, ensureDeviceIdentity, initTestSchema, MemoryStore } from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

let directory: string;
let keysDir: string;
let store: MemoryStore;
let deviceId: string;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "codemem-sync-enrollment-"));
	keysDir = join(directory, "keys");
	vi.stubEnv("CODEMEM_KEYS_DIR", keysDir);
	vi.stubEnv("CODEMEM_DEVICE_ID", "");
	vi.stubEnv("CODEMEM_ACTOR_ID", "");
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	const dbPath = join(directory, "memory.sqlite");
	const db = connect(dbPath);
	initTestSchema(db);
	db.close();
	// The store starts before enrollment, which persists the identity without adopting it.
	store = new MemoryStore(dbPath, { keysDir });
	expect(store.deviceId).toBe("local");
	[deviceId] = ensureDeviceIdentity(store.db, { keysDir });
	expect(deviceId).not.toBe("local");
	expect(store.deviceId).toBe("local");
});

afterEach(() => {
	store?.close();
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

const keyFile = () => join(keysDir, "device.key");

it("reads the key of the device that the store runs as", () => {
	const current = store.scopeResolutionDeviceContext();
	const enrolledKey = readFileSync(`${keyFile()}.pub`, "utf-8").trim();
	expect(current.loadExpectedPublicKey?.()).toBeUndefined();
	store.adoptEnsuredDeviceIdentity(deviceId);
	expect(current.loadExpectedPublicKey?.()).toBe(enrolledKey);

	const runtimeSigningKey = { deviceId: "injected-device", publicKey: "ssh-ed25519 injected" };
	const injected = new MemoryStore(store.dbPath, { keysDir, runtimeSigningKey });
	expect(injected.scopeResolutionDeviceContext().loadExpectedPublicKey?.()).toBeUndefined();
	injected.close();
});
