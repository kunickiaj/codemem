import { resolveDbPath } from "@codemem/core";
import { afterEach, expect, it, vi } from "vitest";
import { createDeviceExchangeServer } from "../../../core/src/exchange-device-server.js";
import { installTestPendingSpaceMove } from "../../../core/src/project-space-test-fixtures.js";
import { ensureDeviceIdentity } from "../../../core/src/sync-identity.js";
import { runSyncPass } from "../../../core/src/sync-orchestration.js";
import {
	listen,
	runCleanups,
	twoDevices,
} from "../../../viewer-server/src/exchange-test-fixtures.js";
import { SCOPE } from "../../../viewer-server/src/sync-channel-dispatch-test-fixtures.js";
import { syncCommand } from "./sync.js";
import { runSyncBootstrap } from "./sync-bootstrap.js";

/** What reading the Project records throws, before a pass contacts the peer. */
const records = vi.hoisted(() => ({ error: null as Error | null }));

// The fixture's devices share a Space and set up only what the exchange checks of a coordinator.
vi.mock("../../../core/src/exchange-peer-kind.js", async (original) => ({
	...(await original<object>()),
	exchangeClosedTo: () => null,
	syncsOverExchange: () => true,
}));
vi.mock("../../../core/src/coordinator-settings.js", () => ({ coordinatorGap: () => null }));
vi.mock("../../../core/src/project-space-sync-refresh.js", async (original) => ({
	...(await original<object>()),
	refreshProjectSpacesForSync: async () => {
		if (records.error) throw records.error;
	},
	refreshRequestedProjectSpaces: async () => {},
}));

afterEach(async () => {
	await runCleanups();
	records.error = null;
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	process.exitCode = undefined;
});

/** Devices A, which calls, and B. Both have read one change of the other under an earlier release. */
async function devices({ laterAnswers = 0, laterOnceHere = "" } = {}) {
	const f = await twoDevices();
	f.client.db.prepare("DELETE FROM sync_device").run();
	ensureDeviceIdentity(f.client.db, {
		keysDir: f.remote.peerKeysDir,
		deviceId: f.remote.peerDeviceId,
	});
	const server = createDeviceExchangeServer(f.remote.store, { keysDir: f.serverKeys });
	let later = laterAnswers;
	const arrived = (title: string) =>
		f.client.db.prepare("SELECT 1 FROM memory_items WHERE title = ?").get(title) !== undefined;
	// B answers `later`, as it does when A asked more in a minute than one device may.
	const limited: typeof server =
		server &&
		((...asked) =>
			later-- > 0 || arrived(laterOnceHere)
				? Promise.resolve({ status: 200, body: { answer: "later" } })
				: server(...asked));
	const port = await listen(f, limited);
	f.client.db
		.prepare("UPDATE sync_peers SET addresses_json = ? WHERE peer_device_id = ?")
		.run(JSON.stringify([`127.0.0.1:${port}`]), f.remote.localDeviceId);
	const output: string[] = [];
	vi.spyOn(console, "log").mockImplementation((line: unknown) => {
		output.push(String(line));
	});
	const bootstrap = async (bootstrapGrant?: string) => {
		await runSyncBootstrap(f.remote.localDeviceId, {
			pageSize: "100",
			dbPath: resolveDbPath(f.client.db.name),
			keysDir: f.remote.peerKeysDir,
			json: true,
			bootstrapGrant,
			waitMs: 1,
		});
		return JSON.parse(output.at(-1) ?? "{}") as Record<string, unknown>;
	};
	const sync = () =>
		runSyncPass(f.client.db, f.remote.localDeviceId, {
			keysDir: f.remote.peerKeysDir,
			scanner: f.client.scanner,
		});
	const titles = () => f.client.db.prepare("SELECT title FROM memory_items").pluck().all();
	const lose = (title: string) =>
		f.client.db.prepare("DELETE FROM memory_items WHERE title = ?").run(title);
	const once = async () => {
		vi.stubEnv("CODEMEM_KEYS_DIR", f.remote.peerKeysDir);
		const running = syncCommand.parseAsync(["once", "--db-path", f.client.db.name, "--json"], {
			from: "user",
		});
		// The command has read it by now. The listener in this process needs B's keys there.
		vi.stubEnv("CODEMEM_KEYS_DIR", f.serverKeys);
		await running;
		const printed = JSON.parse(output.at(-1) ?? "{}") as { results: object[] };
		return printed.results[0];
	};
	/** This device's changes go nowhere, and it can't take the peer's, while it refuses to write. */
	const refuseToStore = () =>
		f.client.db.exec(`CREATE TRIGGER nothing_stored BEFORE INSERT ON memory_items
			BEGIN SELECT RAISE(ABORT, 'not now'); END`);
	const pendingGrant = () =>
		f.client.db
			.prepare("SELECT pending_bootstrap_grant_id FROM sync_peers WHERE peer_device_id = ?")
			.pluck()
			.get(f.remote.localDeviceId);
	return { f, sync, once, bootstrap, titles, lose, refuseToStore, pendingGrant };
}

it("copies a group peer's Spaces from their start, also past an earlier release's position", async () => {
	const { f, bootstrap, titles, pendingGrant } = await devices();
	f.seed("remote", "from B");

	const result = await bootstrap("grant-1");

	expect(result).toMatchObject({ ok: true, error: null });
	expect(titles()).toEqual(expect.arrayContaining(["0 before, remote", "from B"]));
	expect(pendingGrant()).toBeNull();
}, 60_000);

it("starts over each time a person asks, after an ordinary pass wouldn't", async () => {
	const { f, sync, bootstrap, titles, lose } = await devices();
	f.seed("remote", "from B");
	await sync();
	// The first pass goes on where the earlier release stopped.
	expect(titles()).not.toContain("0 before, remote");

	await bootstrap();
	lose("from B");
	await sync();
	expect(titles()).not.toContain("from B");
	const again = await bootstrap();

	expect(again).toMatchObject({ ok: true });
	expect(titles()).toEqual(expect.arrayContaining(["0 before, remote", "from B"]));
}, 60_000);

it("says in sync once that changes are held back while one waits on this device", async () => {
	const { f, once, refuseToStore } = await devices();
	await once();
	f.seed("remote", "from B");
	refuseToStore();

	expect(await once()).toMatchObject({ ok: true, held_back: true });
}, 60_000);

it("says in sync once that changes are held back while one waits at the peer", async () => {
	const { f, once } = await devices();
	expect(await once()).not.toHaveProperty("held_back");
	f.remote.store.db.exec(`CREATE TRIGGER nothing_stored BEFORE INSERT ON memory_items
		BEGIN SELECT RAISE(ABORT, 'not now'); END`);
	f.seed("client", "from A");

	expect(await once()).toMatchObject({ ok: true, held_back: true });
}, 60_000);

it("doesn't call a copy done while the peer holds something back", async () => {
	const { f, bootstrap } = await devices();
	f.seed("remote", "from B");
	// A Space move that B hasn't seen finished keeps that Project's content with B.
	installTestPendingSpaceMove(f.remote.store.db, {
		coordinatorId: "fixture-coordinator",
		groupId: "fixture-group",
		sourceScopeId: SCOPE,
		projectName: "fixture",
		deviceId: f.remote.localDeviceId,
	});

	const result = await bootstrap();

	expect(result).toMatchObject({
		ok: false,
		error: expect.stringContaining("The other device is still holding them back."),
	});
}, 60_000);

it("names sync doctor for a copy while a change waits on this device", async () => {
	const { f, bootstrap } = await devices();
	f.seed("remote", "from B");
	// Starting over forgets what waited, so the row has to come during the copy. It stands for a
	// change that this device keeps, here for a Space that isn't shared any more.
	f.client.db.exec(`CREATE TRIGGER one_waits AFTER INSERT ON memory_items
		BEGIN INSERT OR IGNORE INTO exchange_waiting
			(peer_device_id, stream, memory_key, op_id, op_type, reason, tried_at)
		VALUES ('${f.remote.localDeviceId}', 'space:elsewhere', 'memory', 'op', 'upsert',
			'two_copies', '2000-01-01T00:00:00.000Z'); END`);

	const result = await bootstrap();

	expect(result).toMatchObject({
		ok: false,
		error: expect.stringContaining("Run `codemem sync doctor` to see why."),
	});
}, 60_000);

it("names sync once for a copy that stopped, and sync once finishes it", async () => {
	const { f, bootstrap, once, titles } = await devices();
	f.seed("remote", "from B");
	const addresses = f.client.db.prepare("SELECT addresses_json FROM sync_peers").pluck().get();
	const reach = (value: unknown) =>
		f.client.db.prepare("UPDATE sync_peers SET addresses_json = ?").run(value);
	// Nothing listens there, so the copy stops before it has brought anything.
	reach(JSON.stringify(["127.0.0.1:1"]));

	const stopped = await bootstrap();

	expect(stopped).toMatchObject({
		ok: false,
		error: expect.stringContaining(`codemem sync once --peer ${f.remote.localDeviceId}`),
	});
	reach(addresses);
	await once();
	// Only a read from the start brings the change from before the earlier release's position.
	expect(titles()).toEqual(expect.arrayContaining(["0 before, remote", "from B"]));
}, 60_000);

it("reports each Space of a copy in --json, as for other devices", async () => {
	const { f, bootstrap } = await devices();
	f.seed("remote", "gone later");
	f.seed("remote", "kept");

	const first = await bootstrap();

	expect(first).toMatchObject({ ok: true, deleted: 0, spaces: [{ scopeId: SCOPE, removed: 0 }] });
	expect((first.spaces as { applied: number }[])[0]?.applied).toBe(first.applied);
	expect(first.applied).toBeGreaterThanOrEqual(2);
	expect(first.spaces).not.toContainEqual(expect.objectContaining({ skipped: expect.anything() }));
	const gone = f.remote.store.db
		.prepare("SELECT id FROM memory_items WHERE title = 'gone later'")
		.pluck()
		.get() as number;
	f.remote.store.forget(gone);

	expect(await bootstrap()).toMatchObject({
		ok: true,
		deleted: 1,
		spaces: [{ scopeId: SCOPE, removed: 1 }],
	});
}, 60_000);

it("waits while the peer asks it to, and finishes the copy", async () => {
	const { f, bootstrap, titles } = await devices({ laterAnswers: 3 });
	f.seed("remote", "from B");

	expect(await bootstrap()).toMatchObject({ ok: true, error: null });

	expect(titles()).toEqual(expect.arrayContaining(["0 before, remote", "from B"]));
}, 60_000);

it("reports what a copy stored before the peer stopped answering", async () => {
	const { f, bootstrap } = await devices({ laterOnceHere: "from B" });
	f.seed("remote", "from B");

	const result = await bootstrap();

	expect(result).toMatchObject({
		ok: false,
		spaces: [{ scopeId: SCOPE, skipped: "failed" }],
	});
	expect(result.applied).toBeGreaterThanOrEqual(1);
}, 60_000);

it("fails a copy with a plain message when an error ends its pass", async () => {
	const { f, bootstrap } = await devices();
	f.seed("remote", "from B");
	records.error = new Error("unexpected");

	expect(await bootstrap()).toMatchObject({
		ok: false,
		error: expect.stringContaining("Not copied completely: unexpected."),
	});
	expect(process.exitCode).toBe(1);

	process.exitCode = undefined;
	const printed: string[] = [];
	vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
		printed.push(String(chunk));
		return true;
	});
	await runSyncBootstrap(f.remote.localDeviceId, {
		pageSize: "100",
		dbPath: resolveDbPath(f.client.db.name),
		keysDir: f.remote.peerKeysDir,
	});
	expect(printed.join("")).toContain("Not copied completely: unexpected.");
	expect(printed.join("")).not.toMatch(/^\s+at /mu);
	expect(process.exitCode).toBe(1);
}, 60_000);
