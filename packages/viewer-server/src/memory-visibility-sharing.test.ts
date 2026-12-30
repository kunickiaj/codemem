import { Hono } from "hono";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	offeredToNewcomer,
	openSamePersonDevices,
	type SamePersonDevices,
	SHARING_REFUSAL,
	storedState,
} from "../../core/src/memory-sharing-test-fixtures.js";
import { memoryRoutes } from "./routes/memory.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("../../core/src/coordinator-settings.js", () => ({ coordinatorGap: () => null }));

let devices: SamePersonDevices;

beforeEach(async () => {
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	devices = await openSamePersonDevices();
});

afterEach(() => {
	devices.close();
	vi.unstubAllEnvs();
});

async function post(device: "author" | "second", action: string, body: Record<string, unknown>) {
	const app = new Hono().route(
		"/",
		memoryRoutes(() => devices[device]),
	);
	const response = await app.request(`/api/memories/${action}`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	return { status: response.status, body: await response.json() };
}

it("answers a repeated share of a copy from my other device with the unchanged copy", async () => {
	const { second, copyId } = devices;
	const before = storedState(second);

	const answer = await post("second", "visibility", { memory_id: copyId, visibility: "shared" });

	expect(answer).toMatchObject({
		status: 200,
		body: { item: { id: copyId, visibility: "shared", rev: 1 } },
	});
	expect(storedState(second)).toEqual(before);
});

it("says where to share a copy that Only me stopped sharing", async () => {
	const { second, copyId } = devices;
	const hidden = await post("second", "visibility", { memory_id: copyId, visibility: "private" });
	expect(hidden).toMatchObject({ status: 200, body: { item: { visibility: "private", rev: 2 } } });
	const before = storedState(second);

	const answer = await post("second", "visibility", { memory_id: copyId, visibility: "shared" });

	expect(answer).toEqual({
		status: 403,
		body: { error: SHARING_REFUSAL, code: "memory_sharing_unavailable" },
	});
	expect(storedState(second)).toEqual(before);
	expect(offeredToNewcomer(second)).toEqual([]);
	expect(await post("second", "forget", { memory_id: copyId })).toEqual({
		status: 200,
		body: { status: "ok" },
	});
});

it("shares the memory again on the device that created it", async () => {
	const { authoredId } = devices;
	await post("author", "visibility", { memory_id: authoredId, visibility: "private" });

	const answer = await post("author", "visibility", {
		memory_id: authoredId,
		visibility: "shared",
	});

	expect(answer).toMatchObject({ status: 200, body: { item: { visibility: "shared", rev: 3 } } });
});

it("keeps the earlier answers for another person's memory and a missing one", async () => {
	const { second, copyId } = devices;
	second.updateMemoryVisibility(copyId, "private");
	second.db.prepare("DELETE FROM identity_devices").run();

	const [foreign, missing] = [
		await post("second", "visibility", { memory_id: copyId, visibility: "shared" }),
		await post("second", "visibility", { memory_id: 999, visibility: "shared" }),
	];

	expect(foreign).toEqual({ status: 403, body: { error: "memory not owned by this device" } });
	expect(missing).toEqual({ status: 404, body: { error: "memory not found" } });
});
