import "./exchange-off-test-fixtures.js";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordCoordinatorDeviceRemoved } from "./coordinator-removal-notice.js";
import { refreshProjectSpacesForSync } from "./project-space-sync-refresh.js";
import { runSyncPass } from "./sync-orchestration.js";
import { syncOnce } from "./sync-pass.js";
import { initTestSchema } from "./test-utils.js";

const calls = vi.hoisted(() => [] as string[]);

vi.mock("./project-space-sync-refresh.js", () => ({
	refreshProjectSpacesForSync: vi.fn(async () => {
		calls.push("refresh");
	}),
}));

vi.mock("./sync-pass.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./sync-pass.js")>()),
	syncOnce: vi.fn(async () => {
		calls.push("sync");
		return { ok: true, opsIn: 0, opsOut: 0, addressErrors: [] };
	}),
}));

describe("a sync pass and the Project records", () => {
	it("refreshes the records before it exchanges anything, so it sends only what it confirmed", async () => {
		const db = new Database(":memory:");
		initTestSchema(db);
		await runSyncPass(db, "dev-peer", { keysDir: "/keys", dbPath: "/db.sqlite" });
		expect(calls).toEqual(["refresh", "sync"]);
		expect(refreshProjectSpacesForSync).toHaveBeenCalledWith(db, {
			keysDir: "/keys",
			dbPath: "/db.sqlite",
		});
		expect(syncOnce).toHaveBeenCalledOnce();
		db.close();
	});
});

describe("a sync pass while this device is removed from sharing", () => {
	const COORDINATOR = "https://coordinator.example.test";
	let db: InstanceType<typeof Database>;
	const removeThisDevice = () =>
		recordCoordinatorDeviceRemoved(db, { coordinatorId: COORDINATOR, groupIds: ["group-a"] });

	beforeEach(() => {
		vi.mocked(syncOnce).mockClear();
		vi.stubEnv("CODEMEM_SYNC_COORDINATOR_URL", COORDINATOR);
		vi.stubEnv("CODEMEM_SYNC_COORDINATOR_GROUP", "group-a");
		db = new Database(":memory:");
		initTestSchema(db);
		const insert = db.prepare(
			`INSERT INTO sync_peers(peer_device_id, pinned_fingerprint, discovered_via_coordinator_id, created_at)
			 VALUES (?, 'fp', ?, '2026-01-01')`,
		);
		insert.run("coordinator-peer", COORDINATOR);
		insert.run("manual-peer", null);
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		db.close();
	});

	it("contacts only a peer the coordinator did not provide, and says why", async () => {
		removeThisDevice();

		expect(await runSyncPass(db, "coordinator-peer")).toEqual({
			ok: false,
			error: "this device was removed from sharing",
			opsIn: 0,
			opsOut: 0,
			addressErrors: [],
		});
		expect(syncOnce).not.toHaveBeenCalled();
		expect(await runSyncPass(db, "manual-peer")).toMatchObject({ ok: true });
	});

	it("contacts nobody when the removal arrives while the pass prepares", async () => {
		vi.mocked(refreshProjectSpacesForSync).mockImplementationOnce(async () => {
			removeThisDevice();
			return undefined as never;
		});

		expect(await runSyncPass(db, "coordinator-peer")).toMatchObject({ ok: false });
		expect(syncOnce).not.toHaveBeenCalled();
	});

	it("contacts the peer while this device takes part in sharing", async () => {
		expect(await runSyncPass(db, "coordinator-peer")).toMatchObject({ ok: true });
	});
});
