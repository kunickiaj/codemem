import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { connectCoordinator } from "./better-sqlite-coordinator-store.js";
import { D1CoordinatorStore, type D1DatabaseLike } from "./d1-coordinator-store.js";

// Use the Worker's own local runtime, as the other native D1 tests in core do.
const requireWorker = createRequire(
	new URL("../../cloudflare-coordinator-worker/package.json", import.meta.url),
);
const requireRuntime = createRequire(requireWorker.resolve("wrangler/package.json"));
const { Miniflare, convertV4MiniflareOptions } = requireRuntime("miniflare");

let directory: string;
let runtime: { dispose(): Promise<void>; getD1Database(name: string): Promise<D1DatabaseLike> };

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "coord-native-revoked-grant-"));
});
afterEach(async () => {
	await runtime?.dispose();
	rmSync(directory, { recursive: true, force: true });
});

async function startRuntime() {
	runtime = new Miniflare({
		...convertV4MiniflareOptions({
			modules: true,
			script: "export default { fetch() { return new Response(null,{status:404}); } };",
			compatibilityDate: "2026-03-28",
			compatibilityFlags: ["nodejs_compat"],
			d1Databases: { DB: "synthetic-membership-revocation" },
			cf: false,
			host: "127.0.0.1",
			port: 0,
			outboundService: () => {
				throw new Error("External network forbidden");
			},
		}),
		// The installed Miniflare forwards this option instead of d1Persist.
		resourcePersistencePath: directory,
	});
	return runtime.getD1Database("DB");
}

async function copyCoordinatorSchema(db: D1DatabaseLike) {
	const source = connectCoordinator(":memory:");
	try {
		const objects = source
			.prepare(
				"SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END",
			)
			.all() as { sql: string }[];
		for (const { sql } of objects) await db.prepare(sql).run();
	} finally {
		source.close();
	}
}

async function membershipRecords(db: D1DatabaseLike) {
	const read = async (table: string) =>
		(await db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()).results;
	return {
		memberships: await read("coordinator_scope_memberships"),
		receipts: await read("coordinator_scope_membership_effect_receipts"),
		audit: await read("coordinator_scope_membership_audit_log"),
	};
}

it("native D1 still refuses a revoked device after the runtime restarts from saved storage", async () => {
	// Arrange
	const db = await startRuntime();
	await copyCoordinatorSchema(db);
	const store = new D1CoordinatorStore(db);
	await store.createGroup("g1", "Acme");
	for (const deviceId of ["device-a", "device-b"]) {
		await store.enrollDevice("g1", { deviceId, fingerprint: deviceId, publicKey: deviceId });
	}
	await store.createScope({ scopeId: "scope-acme", label: "Acme Work", groupId: "g1" });
	const original = { effectId: "original", scopeId: "scope-acme", deviceId: "device-a" };
	expect(await store.grantScopeMembership(original)).toMatchObject({ status: "active" });
	expect(await store.revokeScopeMembership({ ...original, effectId: "revoke" })).toBe(true);
	const revoked = await membershipRecords(db);
	expect(revoked.memberships).toMatchObject([{ device_id: "device-a", status: "revoked" }]);
	// Act
	await runtime.dispose();
	const reopenedDb = await startRuntime();
	const reopened = new D1CoordinatorStore(reopenedDb);
	// Assert
	expect(await membershipRecords(reopenedDb)).toEqual(revoked);
	for (const grant of [
		original,
		{ ...original, effectId: "again" },
		{ ...original, effectId: "later", membershipEpoch: 50 },
	]) {
		await expect(reopened.grantScopeMembership(grant)).rejects.toMatchObject({
			code: "scope_membership_revoked",
		});
	}
	expect(await membershipRecords(reopenedDb)).toEqual(revoked);
	expect(
		await reopened.grantScopeMembership({ ...original, effectId: "peer", deviceId: "device-b" }),
	).toMatchObject({ device_id: "device-b", status: "active" });
}, 30_000);
