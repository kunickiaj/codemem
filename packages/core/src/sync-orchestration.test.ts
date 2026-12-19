import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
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
