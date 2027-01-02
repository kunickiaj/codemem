import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import SqliteDatabase from "better-sqlite3";
import { afterEach, beforeEach, vi } from "vitest";
import { createCoordinatorApp } from "./coordinator-api.js";
import { type Backend, type Store, setupStore } from "./coordinator-auth-store-test-fixtures.js";
import type { Database } from "./db.js";
import { buildAuthHeaders, verifySignature } from "./sync-auth.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import { ensureDeviceIdentity, loadPublicKey } from "./sync-identity.js";
import { initTestSchema } from "./test-utils.js";

export const GROUP = "group-a";
export const SPACE = "space-a";
export const COORDINATOR = "https://coordinator.example.test";
export const ADMIN = { "X-Codemem-Coordinator-Admin": "fixture-admin" };

let directory: string;
const cleanups: (() => unknown)[] = [];
/** The current test's own folder. */
export const testDirectory = () => directory;
beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "codemem-device-names-"));
});
afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	rmSync(directory, { recursive: true, force: true });
});

export interface Device {
	readonly db: Database;
	readonly keysDir: string;
	readonly deviceId: string;
	readonly publicKey: string;
	readonly fingerprint: string;
}

export function newDevice(name: string): Device {
	const keysDir = join(testDirectory(), name);
	const db = new SqliteDatabase(":memory:");
	cleanups.push(() => db.close());
	initTestSchema(db);
	const [deviceId] = ensureDeviceIdentity(db, { keysDir });
	const publicKey = loadPublicKey(keysDir) ?? "";
	return { db, keysDir, deviceId, publicKey, fingerprint: fingerprintPublicKey(publicKey) };
}

interface Answer {
	readonly status: number;
	readonly body: Record<string, unknown>;
}

export interface World {
	readonly app: ReturnType<typeof createCoordinatorApp>;
	readonly store: Store;
	readonly db: Database;
	readonly post: (path: string, body: object, headers?: Record<string, string>) => Promise<Answer>;
	readonly storedName: (table: string, device: Device) => unknown;
}

/** The coordinator, which answers `fetch`, with one group and one Space. */
export async function coordinator(backend: Backend): Promise<World> {
	const { store, db } = setupStore(backend);
	const close = store.close.bind(store);
	vi.spyOn(store, "close").mockResolvedValue(undefined);
	cleanups.push(async () => {
		await close();
		if (db.open) db.close();
	});
	const app = createCoordinatorApp({
		storeFactory: () => store,
		runtime: { now: () => new Date().toISOString(), adminSecret: () => "fixture-admin" },
		requestVerifier: async (input) =>
			verifySignature({ ...input, bodyBytes: Buffer.from(input.bodyBytes) }),
	});
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const url = new URL(String(input));
		return app.request(`${url.pathname}${url.search}`, init);
	});
	await store.createGroup(GROUP);
	await store.createScope({ scopeId: SPACE, label: SPACE, groupId: GROUP, membershipEpoch: 1 });
	const post = async (path: string, body: object, headers = {}) => {
		const answer = await app.request(path, {
			method: "POST",
			headers: { "Content-Type": "application/json", ...headers },
			body: JSON.stringify(body),
		});
		return { status: answer.status, body: (await answer.json()) as Record<string, unknown> };
	};
	const storedName = (table: string, { deviceId }: Device) =>
		db.prepare(`SELECT display_name FROM ${table} WHERE device_id = ?`).pluck().get(deviceId);
	return { app, store, db, post, storedName };
}

export const keyFields = ({ deviceId, publicKey, fingerprint }: Device) => ({
	device_id: deviceId,
	public_key: publicKey,
	fingerprint,
});

interface SpaceWithTwoMembers extends World {
	readonly reader: Device;
	readonly other: Device;
	readonly damage: (device: Device, name: string | Buffer) => unknown;
	/** Sends a signed request from `reader`. */
	readonly get: (path: string) => Promise<Answer>;
}

/** Two devices in the Space. `damage` stores a name as no route does any more. */
export async function spaceWithTwoMembers(backend: Backend): Promise<SpaceWithTwoMembers> {
	const w = await coordinator(backend);
	const [reader, other] = [newDevice("reader"), newDevice("other")];
	for (const device of [reader, other]) {
		const { deviceId, publicKey, fingerprint } = device;
		await w.store.enrollDevice(GROUP, { deviceId, publicKey, fingerprint, displayName: "Laptop" });
		const effectId = `grant-${deviceId}`;
		await w.store.grantScopeMembership({ scopeId: SPACE, deviceId, effectId });
	}
	const damage = ({ deviceId }: Device, name: string | Buffer) =>
		w.db
			.prepare("UPDATE enrolled_devices SET display_name = ? WHERE device_id = ?")
			.run(name, deviceId);
	const get = async (path: string) => {
		const url = `${COORDINATOR}${path}?group_id=${GROUP}`;
		const headers = buildAuthHeaders({
			deviceId: reader.deviceId,
			method: "GET",
			url,
			bodyBytes: Buffer.alloc(0),
			keysDir: reader.keysDir,
		});
		const answer = await w.app.request(`${path}?group_id=${GROUP}`, { headers });
		return { status: answer.status, body: (await answer.json()) as Record<string, unknown> };
	};
	return { ...w, reader, other, damage, get };
}
