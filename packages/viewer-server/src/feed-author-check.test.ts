import { MemoryStore } from "@codemem/core";
import type { FeedListItem } from "@codemem/core/feed-contract";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { recordBinding } from "../../core/src/memory-author-test-fixtures.js";
import { recordReceivedEvidence } from "../../core/src/received-memory-evidence.js";
import { memoryRoutes } from "./routes/memory.js";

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

it("shows names as before while the check is off", async () => {
	check.on = false;
	hold();
	const result = await page();
	expect(result.items).toMatchObject([{ resolved_actor_display_name: "Mia" }]);
	expect(result.items[0]).not.toHaveProperty("author_check");
	expect(result).not.toHaveProperty("unchecked_authors");
});
