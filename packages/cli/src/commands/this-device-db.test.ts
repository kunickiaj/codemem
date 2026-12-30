import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDatabase } from "@codemem/core";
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
