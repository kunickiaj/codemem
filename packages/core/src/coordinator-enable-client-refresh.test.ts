import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCoordinatorApp } from "./coordinator-api.js";
import { setupStore } from "./coordinator-auth-store-test-fixtures.js";
import {
	getCachedScopeAuthorization,
	refreshScopeMembershipCache,
} from "./scope-membership-cache.js";
import { verifySignature } from "./sync-auth.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import { ensureDeviceIdentity, loadPublicKey } from "./sync-identity.js";
import { initTestSchema } from "./test-utils.js";

const GROUP = "group-a";
const SPACE = "space-a";
const URL_BASE = "https://coordinator.example.test";

let directory: string;
const cleanups: (() => unknown)[] = [];
beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "codemem-enable-client-"));
});
afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	rmSync(directory, { recursive: true, force: true });
});

/** A coordinator on real routes, and devices that each refresh their own database from it. */
async function world(backend: "SQLite" | "D1") {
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
		requestRateLimit: { limiter: { check: () => ({ allowed: true, retryAfterS: 1 }) } },
	});
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const url = new URL(String(input));
		return app.request(`${url.pathname}${url.search}`, init);
	});
	await store.createGroup(GROUP);
	await store.createScope({ scopeId: SPACE, label: "Space", groupId: GROUP, membershipEpoch: 1 });

	const device = async (name: string) => {
		const keysDir = join(directory, name);
		const cache = new Database(":memory:");
		cleanups.push(() => cache.close());
		initTestSchema(cache);
		const [deviceId] = ensureDeviceIdentity(cache, { keysDir });
		const publicKey = loadPublicKey(keysDir) ?? "";
		await store.enrollDevice(GROUP, {
			deviceId,
			publicKey,
			fingerprint: fingerprintPublicKey(publicKey),
		});
		await store.grantScopeMembership({ scopeId: SPACE, deviceId, effectId: `grant-${name}` });
		const refresh = async () =>
			(
				await refreshScopeMembershipCache(cache, {
					groupIds: [GROUP],
					remoteUrl: URL_BASE,
					coordinatorId: URL_BASE,
					keysDir,
				})
			).status;
		const accepts = (peer: { deviceId: string }) =>
			getCachedScopeAuthorization(cache, { deviceId: peer.deviceId, scopeId: SPACE }).authorized;
		return { deviceId, refresh, accepts };
	};
	const turn = (peer: { deviceId: string }, on: boolean) =>
		store.setDeviceEnabled(GROUP, peer.deviceId, on);
	/** An admin's grant as released clients send it, which always names epoch 1. */
	const grantAtFixedEpoch = async (peer: { deviceId: string }, effect: string) => {
		const answer = await app.request(`/v1/admin/groups/${GROUP}/scopes/${SPACE}/members`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Codemem-Coordinator-Admin": "fixture-admin",
			},
			body: JSON.stringify({
				effect_id: effect,
				device_id: peer.deviceId,
				role: "admin",
				membership_epoch: 1,
			}),
		});
		return { status: answer.status, body: await answer.json() };
	};
	const block = (peer: { deviceId: string }) =>
		db
			.prepare(
				`INSERT INTO coordinator_device_revocations(subject_kind, subject_value, revocation_id,
				 evidence_group_id, evidence_device_id, evidence_public_key, evidence_fingerprint, created_at)
				VALUES ('device_id', ?, 'block', 'group', 'device', 'key', 'fingerprint', 'then')`,
			)
			.run(peer.deviceId);
	return { device, turn, grantAtFixedEpoch, block };
}

describe.each(["SQLite", "D1"] as const)("%s: a device that is turned off and on", (backend) => {
	it("is accepted by a device that refreshed in between, which then accepts new members", async () => {
		const { device, turn } = await world(backend);
		const peer = await device("peer");
		const returning = await device("returning");
		expect(await peer.refresh()).toBe("refreshed");
		await turn(returning, false);
		expect(await peer.refresh()).toBe("refreshed");
		expect(peer.accepts(returning)).toBe(false);

		await turn(returning, true);
		expect(await peer.refresh()).toBe("refreshed");
		expect(peer.accepts(returning)).toBe(true);
		const newcomer = await device("newcomer");
		expect(await peer.refresh()).toBe("refreshed");
		expect([peer, returning, newcomer].map(peer.accepts)).toEqual([true, true, true]);
	});

	it("is still accepted by a device that didn't refresh in between, and refreshes itself", async () => {
		const { device, turn } = await world(backend);
		const peer = await device("peer");
		const returning = await device("returning");
		await peer.refresh();
		await returning.refresh();
		await turn(returning, false);
		await turn(returning, true);

		expect(peer.accepts(returning)).toBe(true);
		for (const each of [peer, returning, peer]) expect(await each.refresh()).toBe("refreshed");
		expect([peer, returning].map(peer.accepts)).toEqual([true, true]);
		expect([peer, returning].map(returning.accepts)).toEqual([true, true]);
	});

	it("can be granted its Space again at the fixed epoch that released clients send", async () => {
		const { device, turn, grantAtFixedEpoch } = await world(backend);
		const peer = await device("peer");
		const returning = await device("returning");
		await turn(returning, false);
		await peer.refresh();
		await turn(returning, true);

		const answer = await grantAtFixedEpoch(returning, "setup");
		expect(answer).toMatchObject({
			status: 201,
			body: { membership: { role: "admin", status: "active", membership_epoch: 2 } },
		});
		expect(await grantAtFixedEpoch(returning, "setup")).toEqual(answer);
		expect(await peer.refresh()).toBe("refreshed");
		expect(peer.accepts(returning)).toBe(true);
	});

	it("gets no access from such a grant once it is blocked", async () => {
		const { device, turn, grantAtFixedEpoch, block } = await world(backend);
		const peer = await device("peer");
		const returning = await device("returning");
		await turn(returning, false);
		await turn(returning, true);
		block(returning);

		await grantAtFixedEpoch(returning, "setup");
		expect(await peer.refresh()).toBe("refreshed");
		expect(peer.accepts(returning)).toBe(false);
		expect(await returning.refresh()).not.toBe("refreshed");
	});
});
