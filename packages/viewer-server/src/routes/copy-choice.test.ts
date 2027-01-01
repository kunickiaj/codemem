/* Choosing between copies of a memory through the Viewer. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, initTestSchema, insertTestSession, MemoryStore } from "@codemem/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../index.js";
import type { ViewerAuthorityOptions } from "../viewer-authority.js";

const PORT = 38_888;
const LOCAL_HOST = `127.0.0.1:${PORT}`;
type Listener = ReturnType<ViewerAuthorityOptions["getListenerAddress"]>;
const HERE: Listener = { host: "127.0.0.1", port: PORT, address: "127.0.0.1" };
const NETWORK: Listener = { host: "0.0.0.0", port: PORT, address: "0.0.0.0" };

let directory: string;
let store: MemoryStore;
let app: ReturnType<typeof createApp>;
let host: string;

const listenOn = (listener: Listener) => {
	host = listener === NETWORK ? `192.0.2.1:${PORT}` : LOCAL_HOST;
	app = createApp({
		storeFactory: () => store,
		viewerAuthority: { getListenerAddress: () => listener },
	});
};

/** 1 and 2 are copies of one memory. 4 is a copy of 3 that can't be read here. 5 is alone. */
beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "viewer-copy-choice-"));
	const path = join(directory, "mem.sqlite");
	const db = connect(path);
	initTestSchema(db);
	const session = insertTestSession(db);
	const add = db.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at,
		updated_at, import_key, scope_id, visibility)
		VALUES (?, 'discovery', ?, ?, 'now', '2026-12-30T10:00:00Z', ?, ?, 'shared')`);
	add.run(session, "Deploy steps", "Run the script", "key:two", "local-default");
	add.run(session, "Deploy steps", "Check the logs", "key:two", "legacy-shared-review");
	add.run(session, "Half hidden", "Body", "key:hidden", "local-default");
	add.run(session, "Secret title", "Secret body", "key:hidden", "space-secret");
	add.run(session, "Alone", "Body", "key:alone", "local-default");
	db.close();
	store = new MemoryStore(path);
	listenOn(HERE);
});
afterEach(() => {
	store.close();
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

const get = (path: string) => app.request(`http://${host}${path}`, { headers: { Host: host } });
const post = (action: "use" | "show", body: unknown, headers: Record<string, string> = {}) =>
	app.request(`http://${host}/api/memories/copies/${action}`, {
		method: "POST",
		headers: { "content-type": "application/json", Host: host, ...headers },
		body: JSON.stringify(body),
	});
const compare = (id: number | string) => get(`/api/memories/copies?memory_id=${id}`);
const shownFor = async (id: number) => (await (await compare(id)).json()).shown as string;
const use = async (id: number) => post("use", { memory_id: id, shown: await shownFor(id) });
const devices = async () => (await get("/api/sync/devices/copies")).json();
const outcome = async (response: Response) => [response.status, await response.json()];
const setAside = () =>
	store.db.prepare("SELECT COUNT(*) FROM memory_copies_set_aside").pluck().get();

describe("comparing the copies", () => {
	it("gives every readable copy with its full text, and never keeps the answer", async () => {
		const response = await compare(1);
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(await response.json()).toMatchObject({
			status: "copies",
			texts_differ: true,
			copies: [
				{ id: 1, answer: "choice", text: { body_text: "Run the script" } },
				{ id: 2, answer: "choice", text: { body_text: "Check the logs" } },
			],
		});
	});

	it("answers for a copy that can't be read as if there were none", async () => {
		expect(await outcome(await compare(3))).toEqual(await outcome(await compare(5)));
		expect(await outcome(await compare(4))).toEqual(await outcome(await compare(999)));
		expect(await outcome(await compare(3))).toEqual([200, { status: "nothing_to_choose" }]);
	});

	it.each(["", "0", "-1", "1.5", "1e3", "two", "99999999999999999999"])(
		"refuses '%s' as an ID",
		async (id) => {
			expect((await compare(id)).status).toBe(400);
		},
	);
});

describe("choosing a copy, and showing one again", () => {
	it("stores the choice that was shown, lists the other copy, and takes it back", async () => {
		expect(await outcome(await use(1))).toEqual([
			200,
			{ status: "chosen", set_aside: [2], reads_again: false },
		]);
		expect(await devices()).toMatchObject({
			can_choose: true,
			not_used: { total: 1, copies: [{ id: 2, title: "Deploy steps", only_one_left: false }] },
		});
		expect(await outcome(await use(1))).toEqual([409, { error: "already_chosen" }]);

		expect(await outcome(await post("show", { memory_id: 2 }))).toEqual([
			200,
			{ status: "shown", newer_copy: null },
		]);
		expect(setAside()).toBe(0);
		expect(await outcome(await post("show", { memory_id: 2 }))).toEqual([
			409,
			{ error: "not_set_aside" },
		]);
	});

	it("stores nothing when a copy changed after it was shown", async () => {
		const shown = await shownFor(1);
		store.db.prepare("UPDATE memory_items SET body_text = 'edited' WHERE id = 2").run();
		expect(await outcome(await post("use", { memory_id: 1, shown }))).toEqual([
			409,
			{ error: "changed" },
		]);
		expect(setAside()).toBe(0);
	});

	it("answers for a copy that can't be read as for one that doesn't exist", async () => {
		const shown = "a".repeat(64);
		for (const [action, body] of [
			["use", { shown }],
			["show", {}],
		] as const) {
			const hidden = await outcome(await post(action, { ...body, memory_id: 4 }));
			expect(hidden).toEqual([404, { error: "not_found" }]);
			expect(await outcome(await post(action, { ...body, memory_id: 999 }))).toEqual(hidden);
		}
	});

	it.each([
		["use", { memory_id: 1 }],
		["use", { memory_id: 1, shown: "yes" }],
		["use", { memory_id: 1, shown: "a".repeat(64), all: true }],
		["show", { memory_id: "2" }],
		["show", null],
	] as const)("refuses an incomplete request to %s: %j", async (action, body) => {
		expect((await post(action, body)).status).toBe(400);
		expect(setAside()).toBe(0);
	});

	it("refuses a request from another site, and an oversized one", async () => {
		const body = { memory_id: 1, shown: await shownFor(1) };
		for (const headers of [{ Origin: "https://example.com" }, { "Sec-Fetch-Site": "cross-site" }])
			expect((await post("use", body, headers)).status).toBe(403);
		expect((await post("show", { memory_id: 2, note: "x".repeat(2_000) })).status).toBe(413);
		expect(setAside()).toBe(0);
	});
});

describe("a Viewer that other computers can reach", () => {
	beforeEach(async () => {
		await use(1);
		vi.stubEnv("CODEMEM_VIEWER_ALLOW_NETWORK_ADMIN", "1");
	});

	it.each<[string, () => void]>([
		["listens on the network", () => listenOn(NETWORK)],
		[
			"doesn't know its listener",
			() => {
				app = createApp({ storeFactory: () => store });
			},
		],
	])(
		"gives out nothing about unused copies and stores nothing when it %s",
		async (_case, start) => {
			store.db.prepare("UPDATE memory_items SET title = 'Earlier title' WHERE id = 2").run();
			expect(await devices()).toMatchObject({ not_used: { copies: [{ title: "Earlier title" }] } });
			start();
			const refused = [403, { error: "local_viewer_required" }];
			expect(await outcome(await compare(1))).toEqual(refused);
			const body = { memory_id: 2, shown: "a".repeat(64) };
			expect(await outcome(await post("use", body))).toEqual(refused);
			expect(await outcome(await post("show", { memory_id: 2 }))).toEqual(refused);
			expect(setAside()).toBe(1);

			// The Feed here doesn't show the copy any more, so nothing else may name it.
			const nothing = { copies: [], total: 0 };
			expect(await devices()).toEqual({ can_choose: false, devices: [], not_used: nothing });
		},
	);
});

describe("the Feed", () => {
	const marked = async () => {
		const page = await get("/api/observations?view=feed&limit=20");
		const { items } = (await page.json()) as {
			items: Array<{ id: number; feed: { other_copies?: true } }>;
		};
		expect(items.length).toBeGreaterThan(1);
		return items.filter(({ feed }) => feed.other_copies).map(({ id }) => id);
	};

	it("marks the cards whose memory has another copy to choose", async () => {
		expect((await marked()).toSorted()).toEqual([1, 2]);
		await use(1);
		expect(await marked()).toEqual([1]);
	});

	it("marks a memory again once a choice can end the wait of its change", async () => {
		store.db.exec(`INSERT INTO exchange_waiting
			(peer_device_id, stream, memory_key, op_id, op_type, reason, tried_at)
			VALUES ('peer', 'space:local-default', 'key:two', 'op', 'upsert', 'two_copies', 'now');
			INSERT INTO sync_peers(peer_device_id, created_at) VALUES ('peer', 'now');`);
		expect((await marked()).toSorted()).toEqual([1, 2]);
		store.db.exec("UPDATE memory_items SET import_key = 'key:two' WHERE id = 4");
		expect(await marked()).toEqual([]);
		store.db.exec(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type,
			membership_epoch, status, created_at, updated_at)
			VALUES ('space-secret', 'Secret', 'team', 'coordinator', 0, 'archived', 'now', 'now')`);
		expect((await marked()).toSorted()).toEqual([1, 2]);
	});

	it("marks none where nothing can be chosen", async () => {
		vi.stubEnv("CODEMEM_VIEWER_ALLOW_NETWORK_ADMIN", "1");
		listenOn(NETWORK);
		expect(await marked()).toEqual([]);
	});
});
