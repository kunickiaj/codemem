import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "@codemem/core";
import type { FeedListItem } from "@codemem/core/feed-contract";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { recordBinding } from "../../core/src/memory-author-test-fixtures.js";
import { recordReceivedEvidence } from "../../core/src/received-memory-evidence.js";
import { memoryRoutes } from "./routes/memory.js";
import { memoryToolRoutes } from "./routes/memory-tools.js";
import { countUnlessUnchanged } from "./unchecked-author-count.js";

/* What the Feed is told about who wrote memories from another device. */

const check = vi.hoisted(() => ({ on: true }));
vi.mock("../../core/src/memory-author-switch.js", () => ({
	get MEMORY_AUTHOR_CHECK_ENABLED() {
		return check.on;
	},
}));

const TIME = "2026-12-01T00:00:00.000Z";
const MIA = "device-of-mia";

let store: MemoryStore;
let app: ReturnType<typeof memoryRoutes>;

beforeEach(() => {
	check.on = true;
	vi.stubEnv("CODEMEM_DEVICE_ID", "device-of-ada");
	vi.stubEnv("CODEMEM_ACTOR_ID", "ada");
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	store = new MemoryStore(":memory:");
	store.db
		.prepare(`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
			VALUES ('mia', 'Mia', 0, 'active', ?, ?)`)
		.run(TIME, TIME);
	app = memoryRoutes(() => store);
});

afterEach(() => {
	store.close();
	vi.unstubAllEnvs();
});

/** A memory that names Mia, as a sender would write it. */
function hold({ kind = "discovery", device = MIA } = {}): number {
	const session = store.db
		.prepare("INSERT INTO sessions(started_at, user) VALUES (?, 'sync')")
		.run(TIME).lastInsertRowid;
	return Number(
		store.db
			.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at,
				updated_at, metadata_json, actor_id, actor_display_name, origin_device_id, active)
				VALUES (?, ?, 'A title', 'Some text', ?, ?, '{}', 'mia', 'Mia', ?, 1)`)
			.run(session, kind, TIME, TIME, device).lastInsertRowid,
	);
}

const vouch = (id: number) =>
	store.db.transaction(() =>
		recordReceivedEvidence(store.db, id, {
			accepted: true,
			kind: "creator",
			creatorDeviceId: MIA,
			creatorFingerprint: "fingerprint",
			voucherDeviceId: MIA,
			voucherFingerprint: "fingerprint",
			pairingInstanceId: "pairing",
		}),
	)();

/** Somebody assigned the device to Mia in Devices. */
function assignToMia(): void {
	store.db
		.prepare(`INSERT INTO identity_devices(device_id, identity_id, display_name, status, provenance,
			revision, migration_state, idempotency_key, created_at, updated_at)
			VALUES (?, 'mia', 'Laptop', 'active', 'user_confirmed_identity_setup', '1', 'user_managed',
				'key', ?, ?)`)
		.run(MIA, TIME, TIME);
	recordBinding(store.db, MIA);
}

type Page = { items: FeedListItem[]; unchecked_authors?: number };

async function page(path = "/api/observations?view=feed"): Promise<Page> {
	const response = await app.request(path);
	expect(response.status).toBe(200);
	return response.json() as Promise<Page>;
}

const LISTS = [
	"/api/observations?view=feed",
	"/api/observations",
	"/api/observations?view=feed&paging=cursor",
	"/api/memory",
];

it.each(LISTS)("%s gives no name for a memory without a check", async (path) => {
	hold();
	const [item] = (await page(path)).items;
	expect(item).toMatchObject({ author_check: "unchecked" });
	expect(item).not.toHaveProperty("resolved_actor_display_name");
});

it.each(LISTS)("%s gives the name only once somebody confirmed the device", async (path) => {
	vouch(hold());
	const [before] = (await page(path)).items;
	expect(before).toMatchObject({ author_check: "unconfirmed" });
	expect(before).not.toHaveProperty("resolved_actor_display_name");
	assignToMia();
	expect((await page(path)).items).toMatchObject([
		{ author_check: "confirmed", resolved_actor_display_name: "Mia" },
	]);
});

it.each(LISTS)(
	"%s says whose device it is now, whoever is stored with the memory",
	async (path) => {
		const id = hold();
		vouch(id);
		assignToMia();
		store.db.prepare("UPDATE memory_items SET actor_id = 'ada' WHERE id = ?").run(id);
		vouch(id);
		const [item] = (await page(path)).items;
		expect(item).toMatchObject({
			author_check: "confirmed",
			author_is_self: false,
			resolved_actor_display_name: "Mia",
		});
	},
);

it("counts memories without a check on the first page, whatever the Feed is filtered by", async () => {
	hold();
	hold();
	vouch(hold());
	hold({ device: "device-of-ada" });
	hold({ kind: "session_summary" });
	expect(await page()).toMatchObject({ unchecked_authors: 2 });
	expect(await page("/api/summaries?view=feed")).toMatchObject({ unchecked_authors: 1 });
	expect(await page("/api/observations?view=feed&project=other&q=nothing")).toMatchObject({
		items: [],
		unchecked_authors: 2,
	});
	expect(await page("/api/observations?view=feed&offset=1")).not.toHaveProperty(
		"unchecked_authors",
	);
});

/** How often `read` counts the unchecked memories of the whole store. */
async function countsDuring(read: () => Promise<unknown>): Promise<number> {
	const prepare = vi.spyOn(store.db, "prepare");
	await read();
	const counts = prepare.mock.calls.filter(([sql]) => sql.includes("AS summaries")).length;
	prepare.mockRestore();
	return counts;
}

it("counts once for both lists, and again only after a write", async () => {
	hold();
	const bothLists = async () => {
		const observations = await page();
		const summaries = await page("/api/summaries?view=feed");
		return [observations.unchecked_authors, summaries.unchecked_authors];
	};
	expect(await countsDuring(bothLists)).toBe(1);
	expect(await countsDuring(bothLists)).toBe(0);
	const id = hold({ kind: "session_summary" });
	expect(await countsDuring(bothLists)).toBe(1);
	expect(await bothLists()).toEqual([1, 1]);
	vouch(id);
	expect(await bothLists()).toEqual([1, 0]);
});

it("counts again after another connection's write", async () => {
	const dir = mkdtempSync(join(tmpdir(), "codemem-feed-count-"));
	store.close();
	store = new MemoryStore(join(dir, "mem.sqlite"));
	const other = new MemoryStore(join(dir, "mem.sqlite"));
	try {
		const id = hold();
		expect(await page()).toMatchObject({ unchecked_authors: 1 });
		other.db.prepare("UPDATE memory_items SET active = 0 WHERE id = ?").run(id);
		expect(await page()).toMatchObject({ unchecked_authors: 0 });
	} finally {
		other.close();
		store.close();
		rmSync(dir, { recursive: true, force: true });
		store = new MemoryStore(":memory:");
	}
});

it("keeps no count of writes that were rolled back", async () => {
	hold();
	const { db } = store;
	db.exec("BEGIN");
	hold();
	const query = { sql: "SELECT COUNT(*) AS total, 0 AS summaries FROM memory_items", params: [] };
	expect(countUnlessUnchanged(db, query).total).toBe(2);
	db.exec("ROLLBACK");
	expect(countUnlessUnchanged(db, query).total).toBe(1);
});

it("shows names as before while the check is off", async () => {
	check.on = false;
	hold();
	const result = await page();
	expect(result.items).toMatchObject([{ resolved_actor_display_name: "Mia" }]);
	expect(result.items[0]).not.toHaveProperty("author_check");
	expect(result).not.toHaveProperty("unchecked_authors");
});

it("gives the tools Pi reads no name for a memory without a verified author", async () => {
	const id = hold();
	const tools = memoryToolRoutes(() => store);
	const answers = [
		(await page("/api/memory")).items[0],
		(await (await tools.request(`/api/memories/timeline?memory_id=${id}`)).json()).items[0],
		(
			await (
				await tools.request("/api/memories/expand", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ ids: [id], include_observations: true }),
				})
			).json()
		).observations[0],
	];

	for (const answer of answers) {
		expect(answer).toMatchObject({ author_check: "unchecked", actor_display_name: null });
		expect(JSON.stringify(answer)).not.toContain("Mia");
	}
});

it("says not verified in pack text exactly where the Feed does", async () => {
	const hands = (id: number, device: string) =>
		store.db.transaction(() =>
			recordReceivedEvidence(store.db, id, {
				accepted: true,
				kind: "creator",
				creatorDeviceId: device,
				creatorFingerprint: "fingerprint",
				voucherDeviceId: device,
				voucherFingerprint: "fingerprint",
				pairingInstanceId: "pairing",
			}),
		)();
	const titled = (title: string, device: string) => {
		const id = hold({ device });
		store.db.prepare("UPDATE memory_items SET title = ? WHERE id = ?").run(title, id);
		return id;
	};
	const failed = titled("Quasar failed", "device-of-leo");
	hands(failed, "device-of-leo");
	const passed = titled("Quasar passed", MIA);
	hands(passed, MIA);
	assignToMia();
	const never = titled("Quasar never checked", "device-of-kim");
	const ids = [failed, passed, never];

	const { items } = await page();
	const feed = new Map(items.map((item) => [item.id, item.author_check]));
	const pack = store.buildMemoryPack("quasar");
	const marked = ids.map((id) => pack.pack_text.match(new RegExp(`\\[${id}\\] .*`))?.[0]);

	expect(ids.map((id) => feed.get(id))).toEqual(["unconfirmed", "confirmed", "unchecked"]);
	expect(marked.map((line) => line?.includes("author not verified"))).toEqual(
		ids.map((id) => feed.get(id) === "unconfirmed"),
	);
});
