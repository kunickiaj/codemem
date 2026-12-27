import type { MemoryStore } from "@codemem/core";
import { afterEach, expect, it, vi } from "vitest";
import {
	FORGETTABLE,
	forgettableAtEachPoint,
	LAPTOP,
	NAMED,
	NOT_COUNTED_AS_HERS,
	NOT_YOURS_REFUSAL,
	openAdasStore,
} from "../../../core/src/reassigned-device-test-fixtures.js";
import { createApp } from "../index.js";

const check = vi.hoisted(() => ({ on: true }));
vi.mock("../../../core/src/memory-author-switch.js", () => ({
	get MEMORY_AUTHOR_CHECK_ENABLED() {
		return check.on;
	},
}));

const PROJECT = "https://git.example.invalid/ada/shop.git";
let close = () => {};
afterEach(() => close());

const givenToMia = ({ db }: MemoryStore) =>
	void db
		.prepare("UPDATE identity_devices SET identity_id = 'mia' WHERE device_id = ?")
		.run(LAPTOP);

/** Ada's store after another system gave her laptop to Mia, or after the given change. */
async function open(on: boolean, change = givenToMia) {
	check.on = on;
	const fixture = await openAdasStore();
	close = fixture.close;
	const { db } = fixture.store;
	change(fixture.store);
	db.prepare("UPDATE sessions SET git_remote = ?, project = 'shop'").run(PROJECT);
	const app = createApp({ storeFactory: () => fixture.store });
	const post = async (url: string, body: object) => {
		const headers = { "content-type": "application/json" };
		const response = await app.request(url, {
			method: "POST",
			headers,
			body: JSON.stringify(body),
		});
		return { status: response.status, body: (await response.json()) as Record<string, unknown> };
	};
	return { store: fixture.store, post };
}

const forgotten = ({ store }: Awaited<ReturnType<typeof open>>) =>
	store.db.prepare("SELECT id FROM memory_items WHERE active = 0 ORDER BY id").pluck().all();
const sentDeletions = ({ store }: Awaited<ReturnType<typeof open>>) =>
	store.db.prepare("SELECT COUNT(*) FROM replication_ops WHERE op_type = 'delete'").pluck().get();

it("refuses to forget a memory of the laptop that only a confirmation made Ada's, and says why", async () => {
	const opened = await open(true);
	const from = (device: string, title: string) =>
		opened.store.db
			.prepare("SELECT id FROM memory_items WHERE origin_device_id = ? AND title = ? ORDER BY id")
			.pluck()
			.all(device, title) as number[];
	const memories = from(LAPTOP, "New title");
	const [namedAda, namedNobody] = [memories[0], memories.at(-1)];
	expect(await opened.post("/api/memories/forget", { memory_id: namedNobody })).toEqual({
		status: 403,
		body: { error: NOT_YOURS_REFUSAL.message, code: NOT_YOURS_REFUSAL.code },
	});
	expect([forgotten(opened), sentDeletions(opened)]).toEqual([[], 0]);
	expect((await opened.post("/api/memories/forget", { memory_id: namedAda })).status).toBe(200);
	expect([forgotten(opened), sentDeletions(opened)]).toEqual([[namedAda], 1]);
});

/** What Forget of the whole Project counts, deletes and sends. */
async function forgetProject(on: boolean, change: typeof givenToMia) {
	const opened = await open(on, change);
	const route = "/api/sync/projects/forget";
	const { body } = await opened.post(route, { workspace_identity: PROJECT });
	const { confirmation_token, ...preview } = body.preview as Record<string, unknown>;
	const confirmed = { workspace_identity: PROJECT, confirmed: true, confirmation_token };
	const { status } = await opened.post(route, confirmed);
	const result = { preview, status, ids: forgotten(opened), sent: sentDeletions(opened) };
	close();
	close = () => {};
	return result;
}

it.each([
	["is Mia's", givenToMia],
	["is nobody's", NOT_COUNTED_AS_HERS["no assignment"]],
])(
	"forgets the same memories of a Project as without the check while the laptop %s",
	{ timeout: 20_000 },
	async (_, change) => {
		const off = await forgetProject(false, change);
		expect(await forgetProject(true, change)).toEqual(off);
		const count = NAMED.length * 4;
		expect(off).toMatchObject({ status: 200, sent: count - 6 });
		expect(off.preview).toMatchObject({
			local_owned_memory_count: count - 6,
			peer_owned_memory_count: 6,
		});
	},
);

it.each([false, true])(
	"forgets the same memories at every point, with the check %s",
	{
		timeout: 20_000,
	},
	async (on) => {
		check.on = on;
		const answers = await forgettableAtEachPoint(async (store, memory_id) => {
			const app = createApp({ storeFactory: () => store });
			const { status } = await app.request("/api/memories/forget", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ memory_id }),
			});
			expect([200, 403]).toContain(status);
			return status === 200;
		});
		expect(answers).toEqual(FORGETTABLE);
	},
);
