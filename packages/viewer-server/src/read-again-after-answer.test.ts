import "../../core/src/exchange-off-test-fixtures.js";
import { MemoryStore } from "@codemem/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { recordProjectBoundaryMigration } from "../../core/src/project-boundary-migration-records.js";
import { syncScopedChannelOnce } from "../../core/src/sync-channel-pass.js";
import { getSyncChannelProgress } from "../../core/src/sync-channel-progress.js";
import {
	applyReplicationOps,
	getReplicationCursor,
	pruneReplicationOps,
} from "../../core/src/sync-replication.js";
import { deviceQuestionRoutes } from "./routes/device-questions.js";
import { SCOPE } from "./sync-channel-dispatch-test-fixtures.js";
import { passFixture } from "./sync-channel-pass-test-fixtures.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("../../core/src/coordinator-settings.js", () => ({ coordinatorGap: () => null }));

/*
 * This device refused memories of the other one, because its key had changed. After a person approves
 * the key, it reads the Space again over the relay's channel, from the other device's real server.
 */

const check = vi.hoisted(() => ({ on: true }));
vi.mock("../../core/src/memory-author-switch.js", () => ({
	get MEMORY_AUTHOR_CHECK_ENABLED() {
		return check.on;
	},
}));

/** The fixtures store memories as if they had arrived, but from no sender. */
function unchecked<T>(store: () => T): T {
	check.on = false;
	try {
		return store();
	} finally {
		check.on = true;
	}
}

type Fixture = Awaited<ReturnType<typeof passFixture>>;
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

async function fixture(): Promise<Fixture> {
	const f = await passFixture();
	cleanups.push(f.cleanup);
	return { ...f, seed: (...memory) => unchecked(() => f.seed(...memory)) };
}

const sync = async (f: Fixture) =>
	expect(await syncScopedChannelOnce(f.options)).toMatchObject({ ok: true });

function replaceKnownKey({ client, remote }: Fixture): void {
	client.db
		.prepare(`INSERT OR REPLACE INTO memory_author_keys(device_id, public_key, fingerprint, source,
			accepted_at) VALUES (?, 'other', 'other', 'paired', '2026-01-01')`)
		.run(remote.localDeviceId);
}

/** The other device is this user's too, so they may forget its memories and make them private. */
function assignToSelf({ client, remote }: Fixture): void {
	client.db
		.prepare(`INSERT OR IGNORE INTO actors(actor_id, display_name, is_local, status, created_at,
			updated_at) VALUES (?, 'Me', 1, 'active', '2026-01-01', '2026-01-01')`)
		.run(client.actorId);
	client.db
		.prepare(`INSERT INTO identity_devices(device_id, identity_id, display_name, status, provenance,
			revision, migration_state, idempotency_key, created_at, updated_at) VALUES (?, ?, 'Other', 'active',
			'user_confirmed_identity_setup', '1', 'none', 'one', '2026-01-01', '2026-01-01')`)
		.run(remote.localDeviceId, client.actorId);
}

function recordMoveToSpace({ client }: Fixture): void {
	recordProjectBoundaryMigration(client.db, {
		sourceScopeId: "space-before",
		boundaryScopeId: SCOPE,
		state: "committed",
		generation: 1,
		additionalSourceScopeIds: [],
	});
}

/** A person approves the key in Devices. */
async function approveKey({ client }: Fixture): Promise<void> {
	const listener = { host: "127.0.0.1", port: 38888, address: "127.0.0.1" };
	const devices = deviceQuestionRoutes(() => client, { getListenerAddress: () => listener });
	const path = "/api/sync/devices/questions";
	const { items } = await (await devices.request(path)).json();
	const { revision } = items.find(({ kind }: { kind: string }) => kind === "approve_key");
	const body = JSON.stringify({ revision });
	const headers = { "Content-Type": "application/json" };
	expect((await devices.request(path, { method: "POST", headers, body })).status).toBe(200);
}

/** Removes the history of both sides, as a daily prune does once it is old enough. */
function pruneBoth({ client, remote }: Fixture): void {
	const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2036-01-01T00:00:00Z"));
	const prune = ({ db }: MemoryStore) =>
		pruneReplicationOps(db, { scopeId: SCOPE, maxAgeDays: 1 }).deleted;
	prune(client);
	expect(prune(remote.store)).toBeGreaterThan(0);
	clock.mockRestore();
}

const rows = ({ db }: MemoryStore) =>
	db
		.prepare(`SELECT title, body_text, active, visibility, scope_id, rev, updated_at, metadata_json
			FROM memory_items ORDER BY import_key, scope_id`)
		.all() as Array<Record<string, unknown> & { title: string }>;
const live = (store: MemoryStore) =>
	rows(store)
		.filter(({ active }) => active === 1)
		.map(({ title }) => title)
		.sort();

describe.each([false, true])("over the relay, with history pruned: %s", (pruned) => {
	it("brings what was refused, and only after the answer", async () => {
		const f = await fixture();
		f.seed("remote", "early");
		await sync(f);
		replaceKnownKey(f);
		for (const title of ["late 1", "late 2"]) f.seed("remote", title);
		for (const _pass of [1, 2]) await sync(f);
		if (pruned) pruneBoth(f);
		expect(live(f.client)).toEqual(["early"]);

		await approveKey(f);
		for (const _pass of [1, 2]) await sync(f);
		expect(live(f.client)).toEqual(["early", "late 1", "late 2"]);
	});

	it.each([
		["", false],
		[" in a Project that moved to the Space", true],
	])("leaves every memory as it is here now%s", async (_where, moved) => {
		const f = await fixture();
		if (moved) recordMoveToSpace(f);
		const { client, remote } = f;
		assignToSelf(f);
		const ops = ["newer", "forgotten", "private", "changed", "untouched"].map((title) =>
			f.seed("remote", title),
		);
		await sync(f);
		replaceKnownKey(f);
		f.seed("remote", "late");
		await sync(f);

		const idOf = (title: string) =>
			client.db.prepare("SELECT id FROM memory_items WHERE title = ?").pluck().get(title) as number;
		vi.stubEnv("CODEMEM_KEYS_DIR", f.options.keysDir);
		const app = new MemoryStore(f.options.dbPath);
		app.forget(idOf("forgotten"));
		app.updateMemoryVisibility(idOf("private"), "private");
		app.close();
		// Maintenance changes another device's memory like this, without a new version.
		client.db.exec("UPDATE memory_items SET body_text = 'Changed here' WHERE title = 'changed'");
		const [newer] = ops;
		if (!newer) throw new Error("nothing seeded");
		const at = "2026-02-01T00:00:00Z";
		const payload = { ...JSON.parse(newer.payload_json), body_text: "Newer here", updated_at: at };
		const update = { op_id: "newer-2", clock_rev: 2, clock_updated_at: at, created_at: at };
		const newest = { ...newer, ...update, payload_json: JSON.stringify(payload) };
		const stored = unchecked(() =>
			applyReplicationOps(client.db, [newest], remote.peerDeviceId, client.scanner),
		);
		expect(stored.applied).toBe(1);
		if (pruned) pruneBoth(f);
		const before = rows(client);

		await approveKey(f);
		for (const _pass of [1, 2]) await sync(f);
		const after = rows(client);
		expect(after.filter(({ title }) => title !== "late")).toEqual(before);
		expect(live(client)).toContain("late");
	});
});

it("reads again when the answer comes while a pass runs, and then sends as well", async () => {
	const f = await fixture();
	replaceKnownKey(f);
	f.seed("remote", "late 1");
	await sync(f);
	f.seed("remote", "late 2");
	f.seed("client", "mine");
	f.control.afterDispatch = async ({ url }, response) => {
		if (new URL(url).pathname.endsWith("/ops")) {
			f.control.afterDispatch = undefined;
			await approveKey(f);
		}
		return response;
	};
	await sync(f);
	const { localDeviceId } = f.remote;
	expect(getReplicationCursor(f.client.db, localDeviceId, SCOPE)).toEqual([null, null]);
	expect(getSyncChannelProgress(f.client.db, localDeviceId, SCOPE)).toBeNull();
	for (const _pass of [1, 2]) await sync(f);
	expect(live(f.client)).toEqual(["late 1", "late 2", "mine"]);
	expect(live(f.remote.store)).toContain("mine");
});
