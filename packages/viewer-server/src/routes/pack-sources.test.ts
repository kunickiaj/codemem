/* A plugin gets a token for each memory of a pack, and asks with them whether the pack still holds. */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type DeniableStore,
	openDeniableStore,
} from "../../../core/src/space-denial-test-fixtures.js";
import { createApp } from "../index.js";

const ORIGIN = "http://127.0.0.1:38888";
const TOKEN = /\.pack\.[0-9a-f]{64}/;
let dir: string;
let fixture: DeniableStore;
let app: ReturnType<typeof createApp>;
let target: { db_path: string; identity_target: Record<string, unknown> };

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-pack-sources-"));
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	fixture = await openDeniableStore(dir);
	// The session doesn't tell its Project any more once one of its memories is withheld.
	fixture.store.db.exec("UPDATE memory_items SET project = 'mixed-domain-fixture'");
	app = createApp({ storeFactory: () => fixture.store });
	const profile = await (await app.request(`${ORIGIN}/api/prompt-pack-profile`)).json();
	target = { db_path: fixture.store.dbPath, identity_target: profile.identity_target };
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	fixture.store.close();
	rmSync(dir, { recursive: true, force: true });
});

const post = (path: string, body: object, headers: Record<string, string> = {}) =>
	app.request(`${ORIGIN}${path}`, {
		method: "POST",
		headers: { "Content-Type": "application/json", ...headers },
		body: JSON.stringify(body),
	});
const attempt = () => ({ attempt_id: randomUUID(), source: "fixture" });
const request = () => ({
	context: fixture.spaces.query,
	project: "mixed-domain-fixture",
	...target,
});
const ASKS = { "X-Codemem-Sources": "tokens" };
const check = (source_tokens: unknown, more: object = {}) =>
	post("/api/pack/check", { ...target, source_tokens, ...more });
const held = async (tokens: string[]) => (await (await check(tokens)).json()).held as string[];

describe("the tokens of a pack", () => {
	it.each([
		["with an attempt", () => ({ attempt: attempt() })],
		["without an attempt", () => ({})],
	])("are sent, one per memory, to a plugin that asks %s", async (_name, more) => {
		const pack = await (await post("/api/pack", { ...request(), ...more() }, ASKS)).json();
		const ids = pack.source_tokens.map((token: string) => Number(token.split(".")[0]));
		expect(ids.sort()).toEqual([...pack.item_ids].sort());
		expect(ids).toContain(fixture.spaces.unauthorizedId);
		expect(JSON.stringify({ ...pack, source_tokens: [] })).not.toMatch(TOKEN);
	});

	it("are an empty list when the pack has no memory", async () => {
		const nothing = { ...request(), project: "another-project" };
		const pack = await (await post("/api/pack", nothing, ASKS)).json();
		expect(pack.item_ids).toEqual([]);
		expect(pack.source_tokens).toEqual([]);
	});

	it("leave out memories that were considered and didn't fit", async () => {
		const small = { ...request(), attempt: attempt(), token_budget: 1 };
		const pack = await (await post("/api/pack", small, ASKS)).json();
		const ids = pack.source_tokens.map((token: string) => Number(token.split(".")[0]));
		const all = await (await post("/api/pack", request(), ASKS)).json();
		expect(pack.item_ids.length).toBeLessThan(all.item_ids.length);
		expect(ids.sort()).toEqual([...pack.item_ids].sort());
	});

	it("are never kept by a cache", async () => {
		const cached = async (headers: object) =>
			(await post("/api/pack", request(), headers as never)).headers.get("Cache-Control");
		expect(await cached(ASKS)).toBe("no-store");
	});

	it.each([
		["the Viewer's own page", { Origin: ORIGIN }],
		["a browser that sends no origin", { "Sec-Fetch-Site": "same-origin" }],
	])("aren't given to %s", async (_name, headers) => {
		const refused = await post("/api/pack", request(), { ...ASKS, ...headers });
		expect(refused.status).toBe(403);
		expect(await refused.text()).toBe("");
		expect((await post("/api/pack", request(), headers)).status).toBe(200);
		const tokens = { ...target, source_tokens: [] };
		expect((await post("/api/pack/check", tokens, headers)).status).toBe(403);
	});

	it("can't be asked for with a release, whose text is another one", async () => {
		const release = { session_id: "talk", attempt_id: randomUUID(), ordinary_digest: "a" };
		const refused = await post(
			"/api/pack",
			{ ...target, release },
			{
				...ASKS,
				"X-Codemem-Pack": "release",
			},
		);
		expect(refused.status).toBe(400);
	});

	it.each([
		["a pack", () => post("/api/pack", request())],
		["a pack with an attempt", () => post("/api/pack", { ...request(), attempt: attempt() })],
		[
			"a pack for the Viewer's page",
			() => app.request(`${ORIGIN}/api/pack?context=mixedscopeleak`),
		],
		[
			"a pack trace",
			() => post("/api/pack/trace", { context: "mixedscopeleak" }, { ...ASKS, Origin: ORIGIN }),
		],
	])("aren't in %s that nobody asked them for", async (_name, ask) => {
		const text = await (await ask()).text();
		expect(text).toContain(fixture.spaces.unauthorizedTitle);
		expect(text).not.toMatch(TOKEN);
		expect(text).not.toContain("source_tokens");
	});

	it("aren't stored in the database", async () => {
		const { store } = fixture;
		await post("/api/pack", { ...request(), attempt: attempt() }, ASKS);
		store.latePackRecords().storeNow("");
		const tables = store.db
			.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE '%VIRTUAL%'")
			.pluck()
			.all() as string[];
		for (const table of tables) {
			const rows = store.db.prepare(`SELECT * FROM "${table}"`).all();
			expect(JSON.stringify(rows), table).not.toMatch(TOKEN);
		}
	});
});

describe("the check", () => {
	let tokens: string[];
	const of = (id: number) => tokens.find((token) => token.startsWith(`${id}.`)) as string;

	beforeEach(async () => {
		tokens = (await (await post("/api/pack", request(), ASKS)).json()).source_tokens;
		expect(tokens.length).toBeGreaterThan(1);
	});

	it("names the tokens that hold, and never the reason why another doesn't", async () => {
		const { store, spaces, deny } = fixture;
		expect((await held(tokens)).sort()).toEqual([...tokens].sort());
		deny();
		const others = tokens.filter((token) => token !== of(spaces.unauthorizedId));
		const denied = await check(tokens);
		expect(denied.headers.get("Cache-Control")).toBe("no-store");
		expect(Object.keys(await denied.json())).toEqual(["held"]);
		expect((await held(tokens)).sort()).toEqual([...others].sort());
		store.db
			.prepare("UPDATE memory_items SET body_text = 'x' WHERE id = ?")
			.run(spaces.authorizedId);
		expect(await held(tokens)).not.toContain(of(spaces.authorizedId));
		expect(await held(["nonsense", ""])).toEqual([]);
	});

	it.each([
		["another database", { db_path: "/nowhere/mem.sqlite" }, 409],
		["another Identity", { identity_target: { actor_id: "x" } }, 409],
		["no database", { db_path: undefined }, 400],
		["no Identity", { identity_target: undefined }, 400],
		["a field it doesn't know", { more: 1 }, 400],
		["a token that isn't text", { source_tokens: [1] }, 400],
		["a token that is too long", { source_tokens: ["1".repeat(129)] }, 400],
		["too many tokens", { source_tokens: Array(10_001).fill("1") }, 400],
	])("confirms nothing for a request with %s", async (_name, more, status) => {
		const response = await check(tokens, more);
		expect(response.status).toBe(status);
		expect(await response.text()).not.toMatch(TOKEN);
	});

	it("stops reading a request that is too large, without opening the store", async () => {
		const open = vi.spyOn(fixture.store, "hasCurrentIdentity");
		let read = 0;
		const body = new ReadableStream({
			pull(controller) {
				read += 1;
				controller.enqueue(new Uint8Array(65_536).fill(32));
				if (read === 1000) controller.close();
			},
		});
		const init = { method: "POST", body, duplex: "half" } as RequestInit;
		const response = await app.request(`${ORIGIN}/api/pack/check`, init);
		expect(response.status).toBe(413);
		expect(read).toBeLessThan(30);
		expect(open).not.toHaveBeenCalled();
	});

	it("has room for the largest list", async () => {
		const longest = `${"9".repeat(16)}.pack.${"a".repeat(64)}`;
		const response = await check(Array(10_000).fill(longest));
		expect(await response.json()).toEqual({ held: [] });
	});

	it("confirms nothing when the store can't be used", async () => {
		vi.spyOn(fixture.store, "hasCurrentIdentity").mockImplementation(() => {
			throw new Error("broken");
		});
		const response = await check(tokens);
		expect(response.status).toBe(500);
		expect(await response.text()).not.toMatch(TOKEN);
	});
});

describe("the profile", () => {
	it("always lists the check, or is no profile at all", async () => {
		const profile = () => app.request(`${ORIGIN}/api/prompt-pack-profile`);
		expect((await (await profile()).json()).capabilities).toContain("pack_source_check");
		vi.spyOn(fixture.store, "hasCurrentIdentity").mockImplementation(() => {
			throw new Error("broken");
		});
		const broken = await profile();
		expect(broken.status).toBe(500);
		expect(await broken.json()).not.toHaveProperty("service");
	});
});
