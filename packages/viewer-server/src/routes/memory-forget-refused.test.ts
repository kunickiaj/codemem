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
import { syncRoutes } from "./sync.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("../../../core/src/coordinator-settings.js", () => ({ coordinatorGap: () => null }));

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

/** Has the group refuse the device right before the next write transaction begins. */
function refuseBeforeNextWrite(store: MemoryStore) {
	const begin = store.db.transaction.bind(store.db) as (run: () => unknown) => {
		(): unknown;
		immediate(): unknown;
	};
	const spy = vi.spyOn(store.db, "transaction");
	spy.mockImplementation(((run: () => unknown) => {
		const transaction = begin(run);
		const immediate = () => {
			spy.mockRestore();
			refuseDevice(store, GROUP);
			return transaction.immediate();
		};
		return Object.assign(() => transaction(), { immediate });
	}) as never);
}

it.each([
	["the memory itself", returnCopy],
	[
		"a forgotten one of the same session",
		({ author }: SamePersonDevices) => {
			author.db.exec(`INSERT INTO memory_items(session_id, kind, title, body_text, scope_id,
				import_key, origin_device_id, visibility, active, deleted_at, rev, metadata_json,
				created_at, updated_at)
			SELECT session_id, kind, 'Received', body_text, scope_id, 'received', 'device-second',
				visibility, 0, updated_at, 1, '{}', created_at, updated_at FROM memory_items`);
		},
	],
])("forgets no Project when a refusal hides %s after the confirmation", async (_which, prepare) => {
	const { author } = devices;
	prepare(devices);
	const routes = syncRoutes(() => author);
	const request = async (path: string, body?: object) => {
		const init = { method: "POST", headers: { "Content-Type": "application/json" } };
		const answer = await routes.request(
			`/api/sync/${path}`,
			body && { ...init, body: JSON.stringify(body) },
		);
		return { status: answer.status, body: await answer.json() };
	};
	const [{ workspace_identity }] = (await request("projects")).body.projects;
	const { preview } = (await request("projects/forget", { workspace_identity })).body;
	expect(preview).toMatchObject({ local_owned_memory_count: 1 });
	const { confirmation_token } = preview;
	const confirmed = { workspace_identity, confirmation_token, confirmed: true };

	const { written } = storedState(author);
	refuseBeforeNextWrite(author);
	expect(await request("projects/forget", confirmed)).toEqual({
		status: 404,
		body: { error: "project identity not found" },
	});
	// Only the refusal.
	expect(storedState(author).written).toBe(Number(written) + 1);

	author.db.exec("DELETE FROM space_read_denials");
	expect(await request("projects/forget", confirmed)).toMatchObject({
		body: { ok: true, forgotten_memory_count: 1 },
	});
});

it("returns no memory with its title key", async () => {
	const { author } = devices;
	const routes = memoryRoutes(() => author);
	for (const path of ["memory", "observations"]) {
		const body = await (await routes.request(`/api/${path}`)).text();
		expect(body).toContain("Build");
		expect(body).not.toContain("dedup_key");
	}
});
