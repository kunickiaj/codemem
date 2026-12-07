import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { registerCoordinatorPresence } from "./coordinator-runtime.js";
import { createLongTickPresenceRenewal, scheduledDaemonTick } from "./sync-daemon.js";

type Register = typeof registerCoordinatorPresence;

let directory: string;
let dbPath: string;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "presence-renewal-"));
	dbPath = join(directory, "mem.sqlite");
});

afterEach(() => {
	rmSync(directory, { recursive: true, force: true });
});

it.each([
	["starts a tick when none is running", true, 0],
	["renews presence while the last tick still runs", false, 1],
])("%s", (_case, started, renewals) => {
	const renew = vi.fn();
	scheduledDaemonTick(() => started, dbPath, undefined, renew)();
	expect(renew).toHaveBeenCalledTimes(renewals);
});

it("registers presence on its own connection and doesn't overlap renewals", async () => {
	let finish = () => {};
	const register = vi.fn<Register>(async (store) => {
		expect(store.dbPath).toBe(dbPath);
		expect(store.db.open).toBe(true);
		await new Promise<void>((resolve) => {
			finish = resolve;
		});
		return null;
	});
	const renew = createLongTickPresenceRenewal(dbPath, "keys", register);

	const first = renew();
	const second = renew();
	await vi.waitFor(() => expect(register).toHaveBeenCalledOnce());
	expect(second).toBe(first);
	expect(register.mock.calls[0]?.[2]).toEqual({ keysDir: "keys" });
	finish();
	await first;

	// A finished renewal lets the next interval renew again.
	const third = renew();
	await vi.waitFor(() => expect(register).toHaveBeenCalledTimes(2));
	finish();
	await third;
});

it.each([
	["a rejected request", () => Promise.reject(new Error("coordinator presence failed (503)"))],
	[
		"a failure before any await",
		() => {
			throw new Error("database is locked");
		},
	],
])("keeps renewing after %s", async (_case, failure) => {
	const register = vi
		.fn<Register>()
		.mockImplementationOnce(failure as Register)
		.mockResolvedValueOnce(null);
	const renew = createLongTickPresenceRenewal(dbPath, undefined, register);

	await expect(renew()).resolves.toBeUndefined();
	await renew();
	expect(register).toHaveBeenCalledTimes(2);
});
