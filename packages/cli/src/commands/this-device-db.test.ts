import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, initDatabase } from "@codemem/core";
import { expect, it, vi } from "vitest";
import { enableDeviceHere } from "./this-device-db.js";

const paths = vi.hoisted(() => ({ requested: "", store: "" }));
const enable = vi.hoisted(() => vi.fn(async (_input: { deviceDb: unknown }) => true));

vi.mock("@codemem/core", async (load) => ({
	...(await load<typeof import("@codemem/core")>()),
	coordinatorEnableDeviceAction: enable,
	requestedDbPath: () => paths.requested,
	resolveDbPath: () => paths.store,
}));

it("checks an older install's store, which stands in for a missing default one", async () => {
	const directory = mkdtempSync(join(tmpdir(), "codemem-older-store-"));
	paths.requested = join(directory, "mem.sqlite");
	paths.store = join(directory, "older.sqlite");
	initDatabase(paths.store);
	try {
		await enableDeviceHere({ groupId: "group", deviceId: "device" });

		expect(enable.mock.lastCall?.[0].deviceDb).not.toBeNull();
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

it("brings a store from an earlier release up to date before the check reads it", async () => {
	const directory = mkdtempSync(join(tmpdir(), "codemem-earlier-store-"));
	paths.requested = join(directory, "mem.sqlite");
	paths.store = paths.requested;
	initDatabase(paths.store);
	const earlier = connect(paths.store);
	earlier.exec(`DROP TABLE adopted_coordinator_groups;
		DELETE FROM schema_migrations
			WHERE id >= (SELECT id FROM schema_migrations WHERE name = 'adopted_coordinator_groups')`);
	earlier.close();
	let adopted: unknown;
	enable.mockImplementationOnce(async ({ deviceDb }) => {
		const db = deviceDb as ReturnType<typeof connect>;
		adopted = db.prepare("SELECT count(*) FROM adopted_coordinator_groups").pluck().get();
		return true;
	});
	try {
		await enableDeviceHere({ groupId: "group", deviceId: "device" });

		expect(adopted).toBe(0);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
