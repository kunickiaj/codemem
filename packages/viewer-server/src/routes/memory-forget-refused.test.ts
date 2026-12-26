/* Forget in the Viewer while a coordinator group refuses this device. */
import type { MemoryStore } from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	openSamePersonDevices,
	returnCopy,
	type SamePersonDevices,
	storedState,
} from "../../../core/src/memory-sharing-test-fixtures.js";
import { refuseDevice } from "../../../core/src/space-denial-test-fixtures.js";
import { memoryRoutes } from "./memory.js";

const GROUP = { coordinatorId: "server-a", groupId: "group-a" };
const MATCHING = { kind: "discovery", project: "fixture" };
let devices: SamePersonDevices;

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	devices = await openSamePersonDevices();
	vi.setSystemTime(Date.now() + 1000);
});

afterEach(() => {
	devices.close();
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

async function post(store: MemoryStore, path: string, body: Record<string, unknown>) {
	const { written } = storedState(store);
	const response = await memoryRoutes(() => store).request(`/api/memories/${path}`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	const wrote = storedState(store).written !== written;
	return { status: response.status, body: await response.json(), wrote };
}
const forgotten = { status: 200, body: { status: "ok" }, wrote: true };
const notFound = (error: string) => ({ status: 404, body: { error }, wrote: false });

it.each([
	["without filters", {}],
	["with filters that match", MATCHING],
])("forgets a memory that was created here, %s", async (_name, filters) => {
	const { author, authoredId } = devices;
	refuseDevice(author, GROUP);
	expect(await post(author, "forget", { memory_id: authoredId, ...filters })).toEqual(forgotten);
});

it("forgets one that another device changed by its ID only, and never shows its text", async () => {
	const { author, authoredId } = devices;
	returnCopy(devices);
	refuseDevice(author, GROUP);
	const filtered = await post(author, "forget", { memory_id: authoredId, ...MATCHING });
	expect(filtered).toEqual(notFound("not_found"));
	expect(await post(author, "forget", { memory_id: authoredId })).toEqual(forgotten);
});

it.each([
	["without filters", {}, "memory not found"],
	["with filters that match", MATCHING, "not_found"],
])("doesn't forget a received copy, %s", async (_name, filters, error) => {
	const { second, copyId } = devices;
	refuseDevice(second, GROUP);
	const answer = await post(second, "forget", { memory_id: copyId, ...filters });
	expect(answer).toEqual(notFound(error));
});

it.each([
	["visibility", { visibility: "private" }],
	["project", { project: "other" }],
])("changes no %s of a memory that was created here", async (path, change) => {
	const { author, authoredId } = devices;
	refuseDevice(author, GROUP);
	const answer = await post(author, path, { memory_id: authoredId, ...change });
	expect(answer).toEqual(notFound("memory not found"));
});
