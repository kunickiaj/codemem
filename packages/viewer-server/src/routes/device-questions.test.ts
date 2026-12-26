import { listDeviceQuestions } from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	type AuthorFixture,
	assign,
	openAuthorStore,
	pair,
} from "../../../core/src/memory-author-test-fixtures.js";
import { createApp } from "../index.js";
import type { ViewerAuthorityOptions } from "../viewer-authority.js";

const check = vi.hoisted(() => ({ enabled: true }));
vi.mock("../../../core/src/memory-author-switch.js", () => ({
	get MEMORY_AUTHOR_CHECK_ENABLED() {
		return check.enabled;
	},
}));

const PATH = "/api/sync/devices/questions";
let fixture: AuthorFixture;
let app: ReturnType<typeof createApp>;

const PORT = 38_888;
type Listener = ReturnType<ViewerAuthorityOptions["getListenerAddress"]>;
const HERE: Listener = { host: "127.0.0.1", port: PORT, address: "127.0.0.1" };
const NETWORK: Listener = { host: "0.0.0.0", port: PORT, address: "0.0.0.0" };

const viewer = (listener: Listener) =>
	createApp({
		storeFactory: () => fixture.store,
		viewerAuthority: { getListenerAddress: () => listener },
	});

beforeEach(() => {
	check.enabled = true;
	fixture = openAuthorStore();
	app = viewer(HERE);
});
afterEach(() => fixture.close());

const LOCAL_HOST = `127.0.0.1:${PORT}`;
const read = (path: string) =>
	app.request(`http://${LOCAL_HOST}${path}`, { headers: { Host: LOCAL_HOST } });

async function items(): Promise<Array<Record<string, unknown>>> {
	return (await (await read(PATH)).json()).items;
}

const send = (body: unknown, headers: Record<string, string> = {}, host = LOCAL_HOST) =>
	app.request(`http://${host}${PATH}`, {
		method: "POST",
		headers: { "content-type": "application/json", Host: host, ...headers },
		body: JSON.stringify(body),
	});

async function laptop() {
	const [question] = await items();
	return { revision: question?.revision };
}

const waiting = () =>
	listDeviceQuestions(fixture.store.db, fixture.store.actorId).map(({ deviceId }) => deviceId);

it("lists the open questions and stores the answer to one", async () => {
	expect(await items()).toEqual([
		expect.objectContaining({ kind: "confirm_own_device", device_id: "laptop", name: null }),
		expect.objectContaining({ kind: "confirm_own_device", device_id: "phone" }),
	]);
	expect((await send(await laptop())).status).toBe(200);
	expect(waiting()).toEqual(["phone"]);
});

it("refuses an answer for a key that changed since", async () => {
	const answer = await laptop();
	pair(fixture.store, "laptop", "ssh-ed25519 another-fixture-key");
	const response = await send(answer);
	expect(response.status).toBe(409);
	expect(await response.json()).toEqual({ error: "device_changed" });
	expect(waiting()).toEqual(["laptop", "phone"]);
});

it("refuses incomplete answers and answers from another site", async () => {
	const answer = await laptop();
	expect((await send({ revision: "laptop" })).status).toBe(400);
	expect((await send({ ...answer, all: true })).status).toBe(400);
	expect((await send(null)).status).toBe(400);
	expect((await send(answer, { Origin: "https://example.com" })).status).toBe(403);
	expect(waiting()).toEqual(["laptop", "phone"]);
});

it("refuses an answer to the pairing from before, although the key is the same", async () => {
	const answer = await laptop();
	fixture.store.db.prepare("DELETE FROM sync_peers WHERE peer_device_id = 'laptop'").run();
	pair(fixture.store, "laptop");
	expect((await send(answer)).status).toBe(409);
	expect(waiting()).toEqual(["laptop", "phone"]);
	expect((await send(await laptop())).status).toBe(200);
});

it.each([
	["", "viewer_network_admin_disabled"],
	["1", "local_viewer_required"],
])("refuses answers on the network with the admin switch at '%s'", async (allowed, error) => {
	const answer = await laptop();
	vi.stubEnv("CODEMEM_VIEWER_ALLOW_NETWORK_ADMIN", allowed);
	app = viewer(NETWORK);
	const response = await send(answer, {}, `192.0.2.1:${PORT}`);
	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ error });
	expect(waiting()).toEqual(["laptop", "phone"]);
});

it("refuses answers when it doesn't know its listener", async () => {
	const answer = await laptop();
	app = createApp({ storeFactory: () => fixture.store });
	const response = await send(answer);
	expect(await response.json()).toEqual({ error: "local_viewer_required" });
	expect(waiting()).toEqual(["laptop", "phone"]);
});

it("answers about a device with an ID of any length, and refuses an oversized answer", async () => {
	const long = "d".repeat(100_000);
	pair(fixture.store, long);
	assign(fixture.store, long);
	const question = (await items()).find((item) => item.device_id === long);
	expect((await send({ revision: "x".repeat(2_000) })).status).toBe(413);
	expect((await send({ revision: question?.revision })).status).toBe(200);
	expect(waiting()).toEqual(["laptop", "phone"]);
});

it("doesn't let another site show the page in a frame", async () => {
	const page = await read("/");
	expect(page.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
});

it("lists nothing and refuses an answer while the check is off", async () => {
	const answer = await laptop();
	check.enabled = false;

	expect(await items()).toEqual([]);
	expect((await send(answer)).status).toBe(409);

	const grants = fixture.store.db.prepare("SELECT COUNT(*) FROM own_device_grants").pluck().get();
	expect(grants).toBe(0);
});
