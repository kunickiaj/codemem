import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { type ExchangeServer, RELAY_LOGICAL_ORIGIN } from "@codemem/core/internal/relay-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { connect } from "../../core/src/db.js";
import { newExchangeMemory } from "../../core/src/exchange-pass.js";
import {
	type ExchangeAttempt,
	type ExchangePeerSyncOptions,
	syncPeerOverExchange,
	withExchangeRecordRereads,
} from "../../core/src/exchange-peer-sync.js";
import { spaceStream } from "../../core/src/exchange-positions.js";
import { RelayFailure } from "../../core/src/relay-failure-reason.js";
import { simulatedRelayPairPacing } from "../../core/src/relay-pair-pacing-test-fixtures.js";
import { refreshTestScopeRows } from "../../core/src/scope-membership-cache-test-fixtures.js";
import { buildDirectPeerAuthHeaders } from "../../core/src/sync-auth.js";
import { ensureDeviceIdentity } from "../../core/src/sync-identity.js";
import { isOutdatedPeerError } from "../../core/src/sync-outdated-peers.js";
import { readPeerSyncActivity } from "../../core/src/sync-transfer-activity.js";
import { readPeerTransportPolicy } from "../../core/src/sync-transport-policy.js";
import {
	answerOverRelay,
	cleanups,
	type Devices,
	listen,
	runCleanups,
	twoDevices,
} from "./exchange-test-fixtures.js";
import { SCOPE } from "./sync-channel-dispatch-test-fixtures.js";

/** What each pass was told about its connection. */
const passes = vi.hoisted(() => ({ direct: [] as (boolean | undefined)[] }));
const removed = vi.hoisted(() => ({ peers: new Set<string>() }));
const refresh = vi.hoisted(() => ({
	requested: vi.fn(async () => {}),
	due: vi.fn(async () => {}),
}));
const asked = vi.hoisted(() => ({
	status: vi.fn(),
	answer: null as string | null,
	/** The status that every address is said to answer with, in place of asking it. */
	status_of_every_address: null as Record<string, unknown> | null,
	/** Runs once the peer has answered a status. */
	after: null as (() => void) | null,
}));
const protocol = vi.hoisted(() => ({ mismatch: null as string | null }));
/** Runs after a pass, as the search index is updated. */
const searching = vi.hoisted(() => ({ hook: null as (() => void) | null }));
/** Runs as a connection to the peer is opened. */
const opening = vi.hoisted(() => ({ hook: null as (() => void) | null }));
const records = vi.hoisted(() => ({
	read: null as ((options: { signal?: AbortSignal }) => Promise<void>) | null,
	writeAgain: null as (() => void) | null,
}));

vi.mock("../../core/src/exchange-pass.js", async (original) => {
	const real = await original<typeof import("../../core/src/exchange-pass.js")>();
	const runExchangePass: typeof real.runExchangePass = (options) => {
		passes.direct.push(options.peer.direct);
		return real.runExchangePass(options);
	};
	return { ...real, runExchangePass };
});
vi.mock("../../core/src/vector-migration.js", async (original) => {
	const real = await original<typeof import("../../core/src/vector-migration.js")>();
	const queueVectorBackfillForIncrementalSync: typeof real.queueVectorBackfillForIncrementalSync = (
		...args
	) => {
		searching.hook?.();
		return real.queueVectorBackfillForIncrementalSync(...args);
	};
	return { ...real, queueVectorBackfillForIncrementalSync };
});
vi.mock("../../core/src/direct-noise-client.js", async (original) => {
	const real = await original<typeof import("../../core/src/direct-noise-client.js")>();
	const directNoiseConnectionFactory: typeof real.directNoiseConnectionFactory = (endpoint) => {
		const factory = real.directNoiseConnectionFactory(endpoint);
		const open: typeof factory.open = (options) => {
			opening.hook?.();
			return factory.open(options);
		};
		return { ...factory, open };
	};
	return { ...real, directNoiseConnectionFactory };
});
vi.mock("../../core/src/exchange-passed.js", async (original) => ({
	...(await original<object>()),
	writeAllPassedProjectsAgain: async () => {
		records.writeAgain?.();
		return 0;
	},
}));

vi.mock("../../core/src/coordinator-settings.js", () => ({ coordinatorGap: () => null }));
vi.mock("../../core/src/removed-device-peers.js", async (original) => ({
	...(await original<object>()),
	coordinatorPeersWhileRemoved: () => removed.peers,
}));
vi.mock("../../core/src/sync-pass.js", async (original) => {
	const real = await original<typeof import("../../core/src/sync-pass.js")>();
	const readPeerStatus: typeof real.readPeerStatus = (request, baseUrl, limits) => {
		asked.status(request.refreshAuthorization);
		if (asked.answer) return Promise.reject(new Error(asked.answer));
		if (asked.status_of_every_address) return Promise.resolve(asked.status_of_every_address);
		return real.readPeerStatus(request, baseUrl, limits).then((status) => {
			asked.after?.();
			return status;
		});
	};
	return { ...real, readPeerStatus };
});
vi.mock("../../core/src/sync-capability.js", async (original) => {
	const real = await original<typeof import("../../core/src/sync-capability.js")>();
	return {
		...real,
		syncProtocolMismatch: (status: Record<string, unknown>) =>
			protocol.mismatch ?? real.syncProtocolMismatch(status),
	};
});
vi.mock("../../core/src/project-space-sync-refresh.js", async (original) => ({
	...(await original<object>()),
	refreshProjectSpacesForSync: async (_db: unknown, options: { signal?: AbortSignal }) =>
		records.read?.(options),
	refreshRequestedProjectSpaces: refresh.requested,
	rereadDueProjectSpaces: refresh.due,
}));

afterEach(async () => {
	await runCleanups();
	removed.peers.clear();
	protocol.mismatch = null;
	asked.answer = null;
	asked.after = null;
	asked.status_of_every_address = null;
	opening.hook = null;
	searching.hook = null;
	records.read = null;
	records.writeAgain = null;
	passes.direct.length = 0;
	vi.restoreAllMocks();
	refresh.requested.mockClear();
	refresh.due.mockReset();
	vi.unstubAllEnvs();
});

/** An address on which nothing listens. */
const CLOSED = "127.0.0.1:1";

function saveAddresses(f: Devices, ...addresses: (number | string)[]): void {
	const saved = addresses.map((at) => (typeof at === "number" ? `127.0.0.1:${at}` : at));
	f.client.db
		.prepare("UPDATE sync_peers SET addresses_json = ? WHERE peer_device_id = ?")
		.run(JSON.stringify(saved), f.remote.localDeviceId);
}

/** Device A, ready to call B at B's listener. */
async function caller(
	exchange?: (f: Devices) => ExchangeServer,
	devices?: Parameters<typeof twoDevices>[0],
) {
	const f = await twoDevices(devices);
	f.client.db.prepare("DELETE FROM sync_device").run();
	ensureDeviceIdentity(f.client.db, {
		keysDir: f.remote.peerKeysDir,
		deviceId: f.remote.peerDeviceId,
	});
	const port = await listen(f, exchange ? exchange(f) : f.exchange);
	saveAddresses(f, port);
	const sync = (extra: Partial<ExchangePeerSyncOptions> = {}) =>
		syncPeerOverExchange({
			db: f.client.db,
			peerDeviceId: f.remote.localDeviceId,
			memory: newExchangeMemory(),
			keysDir: f.remote.peerKeysDir,
			scanner: f.client.scanner,
			...extra,
		});
	return { f, port, sync };
}

/** What status and Devices find about the attempts with B. */
const attempts = (f: Devices) =>
	f.client.db
		.prepare(
			`SELECT ok, ops_in, ops_out, transport FROM sync_attempts
			WHERE peer_device_id = ? ORDER BY id`,
		)
		.all(f.remote.localDeviceId) as Record<string, unknown>[];

/** A call that never comes back fails the test here and not at its time limit. */
const soon = (call: Promise<ExchangeAttempt>) =>
	Promise.race([call, delay(5_000, "late" as const)]);

/** B removes this device as soon as B has said which Spaces the two share. */
const removedAfterAuthorize =
	(f: Devices): ExchangeServer =>
	async (peer, kind, body) => {
		const answer = await f.exchange(peer, kind, body);
		if (kind === "authorize") opening.hook = () => removed.peers.add(f.remote.localDeviceId);
		return answer;
	};

const peerRow = (f: Devices) =>
	f.client.db
		.prepare("SELECT * FROM sync_peers WHERE peer_device_id = ?")
		.get(f.remote.localDeviceId) as Record<string, unknown>;

/** Memory IDs that wait for their search vectors. */
function queuedForSearch(db: Devices["client"]["db"]): number[] {
	const stored = db.prepare("SELECT metadata_json FROM maintenance_jobs").pluck().all() as string[];
	return stored.flatMap((json) => JSON.parse(json).pending_upsert_memory_ids ?? []);
}

const idOf = (db: Devices["client"]["db"], title: string) =>
	db.prepare("SELECT id FROM memory_items WHERE title = ?").pluck().get(title) as number;

/** A listener that closes on the upgrade, after `seen` ran. */
async function silentListener(seen: () => void): Promise<number> {
	const server = createServer();
	server.on("upgrade", (_request, socket) => {
		seen();
		socket.destroy();
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	cleanups.push(() => new Promise((resolve) => server.close(resolve)));
	return (server.address() as AddressInfo).port;
}

/** A listener of an earlier release, which answers the encrypted upgrade with 400. */
async function earlierListener(): Promise<number> {
	const server = createServer((_request, response) => response.writeHead(404).end());
	server.on("upgrade", (_request, socket) => {
		socket.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	cleanups.push(() => new Promise((resolve) => server.close(resolve)));
	return (server.address() as AddressInfo).port;
}

describe("one call with a peer over the exchange", () => {
	it("syncs both ways at the saved address, and keeps what it learned about the peer", async () => {
		const { f, port, sync } = await caller();
		f.seed("client", "from A");
		f.seed("remote", "from B");
		f.client.db.prepare("UPDATE sync_peers SET pending_bootstrap_grant_id = 'grant-1'").run();

		const attempt = await sync();

		expect(attempt).toMatchObject({ ok: true, transport: "direct", pass: { ended: null } });
		expect(attempt.error).toBeUndefined();
		expect(attempts(f)).toEqual([{ ok: 1, ops_in: 1, ops_out: 1, transport: "direct" }]);
		const id = f.remote.localDeviceId;
		expect(readPeerSyncActivity(f.client.db, [id]).get(id)).toMatchObject({
			send: { operations24h: 1 },
			receive: { operations24h: 1 },
		});
		expect(attempt.pairingInstanceId).toEqual(expect.any(String));
		expect(peerRow(f)).toMatchObject({
			last_success_address: `http://127.0.0.1:${port}`,
			pending_bootstrap_grant_id: null,
			runtime_version_observed_at: expect.any(String),
		});
		expect(queuedForSearch(f.client.db)).toContain(idOf(f.client.db, "from B"));
	}, 60_000);

	it("asks before each page whether its Project records have to be read again", async () => {
		const { f, sync } = await caller();
		const stop = new AbortController();
		const { signal } = stop;

		await sync({ reachability: { scopeId: SCOPE, logicalOrigin: RELAY_LOGICAL_ORIGIN, signal } });

		// One page is read, and one written.
		const calls = refresh.due.mock.calls as unknown as [unknown, { signal: AbortSignal }][];
		expect(calls.map(([db]) => db)).toEqual([f.client.db, f.client.db]);
		expect(calls[0]?.[1].signal.aborted).toBe(false);
		stop.abort();
		expect(calls[0]?.[1].signal.aborted).toBe(true);
	});

	it("passes on that the peer should read its memberships again", async () => {
		const { sync } = await caller();

		await sync({ refreshAuthorization: true });

		expect(asked.status).toHaveBeenLastCalledWith(true);
	}, 60_000);

	it("goes to the next address when one doesn't answer", async () => {
		const { f, port, sync } = await caller();
		saveAddresses(f, CLOSED, port);

		const attempt = await sync();

		expect(attempt).toMatchObject({ ok: true, transport: "direct" });
	}, 60_000);

	it("says why no address could be used", async () => {
		const { f, sync } = await caller();
		saveAddresses(f, CLOSED);

		const attempt = await sync();

		expect(attempt).toMatchObject({ ok: false, transport: "wait", pass: null });
		expect(attempt.error).toContain("all addresses failed | http://127.0.0.1:1: ");
		expect(attempts(f)).toMatchObject([{ ok: 0 }]);
		expect(f.exchange).not.toHaveBeenCalled();
	}, 60_000);

	it("names an earlier release by the text that status and doctor look for", async () => {
		const { f, sync } = await caller();
		saveAddresses(f, await earlierListener());

		const attempt = await sync();

		expect(isOutdatedPeerError(attempt.error ?? null)).toBe(true);
	}, 60_000);

	it("says what the connection threw when a request can't be sent", async () => {
		const { f, sync } = await caller(() => () => Promise.reject(new Error("boom")));

		const attempt = await sync();

		expect(attempt).toMatchObject({ ok: false, transport: "direct" });
		expect(peerRow(f).last_success_address).toBeNull();
	}, 60_000);

	it("doesn't contact a peer while this device is removed from sharing", async () => {
		const { f, sync } = await caller();
		removed.peers.add(f.remote.localDeviceId);

		const attempt = await sync();

		expect(attempt).toMatchObject({ ok: false, error: "this device was removed from sharing" });
		expect(attempts(f)).toEqual([]);
		expect(f.exchange).not.toHaveBeenCalled();
	}, 60_000);

	it("stops at a removal that arrives while an address is tried", async () => {
		const { f, port, sync } = await caller();
		// The first address answers nothing, and the removal is stored meanwhile.
		const silent = await silentListener(() => removed.peers.add(f.remote.localDeviceId));
		saveAddresses(f, silent, port);

		const attempt = await sync();

		expect(attempt).toMatchObject({ error: "this device was removed from sharing" });
		expect(f.exchange).not.toHaveBeenCalled();
	}, 60_000);

	it("runs once at a time for a peer", async () => {
		const { f, sync } = await caller();

		const [first, second] = await Promise.all([sync(), sync()]);

		expect(first).toMatchObject({ ok: true });
		expect(second).toMatchObject({ ok: false, busy: true });
		expect(attempts(f)).toHaveLength(1);
		expect(await sync()).toMatchObject({ ok: true });
	}, 60_000);

	it("records nothing when the caller cancels", async () => {
		const gone = new AbortController();
		const { f, sync } = await caller((f) => async (peer, kind, body) => {
			gone.abort();
			return f.exchange(peer, kind, body);
		});

		const attempt = await sync({
			reachability: { scopeId: SCOPE, logicalOrigin: "", signal: gone.signal },
		});

		expect(attempt.ok).toBe(false);
		expect(attempts(f)).toEqual([]);
	}, 60_000);

	it("runs once at a time for a peer also through a second handle on the store", async () => {
		const { f, sync } = await caller();
		const other = connect(f.client.db.name);
		cleanups.push(() => other.close());
		const read = vi.fn(async () => {});
		records.read = read;

		const [first, second] = await Promise.all([sync(), sync({ db: other })]);

		expect(first).toMatchObject({ ok: true });
		expect(second).toMatchObject({ ok: false, busy: true });
		expect(read).toHaveBeenCalledTimes(1);
	}, 60_000);
});

/** A server that only speaks plain HTTP, and what was asked of it. */
async function plainServer(): Promise<{ port: number; requests: string[] }> {
	const requests: string[] = [];
	const plain = createServer((request, response) => {
		request.on("data", (chunk) => requests.push(String(chunk)));
		requests.push(`${request.method} ${request.url}`);
		response.writeHead(404).end();
	});
	await new Promise<void>((resolve) => plain.listen(0, "127.0.0.1", resolve));
	cleanups.push(() => new Promise((resolve) => plain.close(resolve)));
	return { port: (plain.address() as AddressInfo).port, requests };
}

/** Every setting that let an earlier release sync without encryption. */
function allowPlaintextAsBefore(f: Devices): void {
	const config = join(dirname(f.remote.peerKeysDir), "legacy-config.json");
	writeFileSync(config, JSON.stringify({ sync_allow_legacy_plaintext: true }));
	vi.stubEnv("CODEMEM_CONFIG", config);
	vi.stubEnv("CODEMEM_SYNC_ALLOW_LEGACY_PLAINTEXT", "1");
	expect(readPeerTransportPolicy(f.client.db, f.remote.localDeviceId)).toBe("legacy_plaintext");
}

describe("an address without Noise", () => {
	it.each([
		["the two never synced", { syncedBefore: false, legacy: false }, "legacy_not_allowed"],
		["the two synced over Noise before", { syncedBefore: true, legacy: false }, "noise_required"],
		[
			"legacy settings allow unencrypted sync",
			{ syncedBefore: false, legacy: true },
			"legacy_not_allowed",
		],
	])(
		"gets no exchange request when %s",
		async (_when, { syncedBefore, legacy }, refusal) => {
			const { f, sync } = await caller();
			// So that it isn't only the status that says how the peer is to be reached.
			if (syncedBefore) expect(await sync()).toMatchObject({ ok: true });
			if (legacy) allowPlaintextAsBefore(f);
			const { port, requests } = await plainServer();
			saveAddresses(f, port);
			asked.status_of_every_address = {};
			protocol.mismatch = "";
			f.seed("client", "from A");

			const attempt = await sync();

			expect(attempt).toMatchObject({ ok: false, transport: "direct" });
			expect(attempt.error).toContain(refusal);
			// Only the request for the encrypted connection arrived there.
			expect(requests.length).toBeGreaterThan(0);
			expect(requests.filter((seen) => !seen.startsWith("GET /"))).toEqual([]);
			expect(requests.join()).not.toMatch(/exchange|from A/);
		},
		60_000,
	);

	it("gets no answer to an unencrypted exchange request, also with legacy settings", async () => {
		const { f, port } = await caller();
		allowPlaintextAsBefore(f);

		for (const kind of ["authorize", "notices", "read", "write"]) {
			const url = `http://127.0.0.1:${port}/v3/exchange/${kind}`;
			const signed = buildDirectPeerAuthHeaders({
				deviceId: f.remote.peerDeviceId,
				recipientId: f.remote.localDeviceId,
				method: "POST",
				url,
				bodyBytes: Buffer.from("{}"),
				keysDir: f.remote.peerKeysDir,
			});
			const response = await fetch(url, { method: "POST", headers: signed, body: "{}" });

			expect(response.status).toBe(404);
		}
		expect(f.exchange).not.toHaveBeenCalled();
	}, 60_000);
});

describe("a call that may not go on", () => {
	it("sends nothing more once this device turns the exchange off", async () => {
		const dir = mkdtempSync(join(tmpdir(), "codemem-exchange-off-"));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		const off = join(dir, "config.json");
		writeFileSync(off, JSON.stringify({ sync_exchange: false }));
		const kinds: string[] = [];
		const { f, sync } = await caller((devices) => async (peer, kind, body) => {
			kinds.push(kind);
			const answer = await devices.exchange(peer, kind, body);
			vi.stubEnv("CODEMEM_CONFIG", off);
			return answer;
		});

		expect(await sync()).toMatchObject({ ok: false, pass: { ended: "unpaired" } });
		const after = await sync();

		expect(kinds).toEqual(["authorize"]);
		expect(after.error).toBe("sync over the exchange is turned off on this device");
		expect(asked.status).toHaveBeenCalledTimes(1);
		expect(attempts(f)).toEqual([]);
	}, 60_000);

	it("sends nothing after a removal that arrives while a request's connection opens", async () => {
		const { f, sync } = await caller(removedAfterAuthorize);
		f.seed("client", "from A");

		const attempt = await sync();

		expect(attempt).toMatchObject({ ok: false, pass: { ended: "unpaired" } });
		expect(f.exchange.mock.calls.map(([, kind]) => kind)).toEqual(["authorize"]);
	}, 60_000);

	it("doesn't report success for a Space that has to be read from its start and can't be yet", async () => {
		const { f, sync } = await caller(undefined, { positions: false });
		f.seed("remote", "from B");
		// This device has used up its starts for the Space.
		f.client.db
			.prepare(`INSERT INTO exchange_starts (peer_device_id, stream, role, started_at)
				VALUES (?, ?, 'reader', ?)`)
			.run(
				f.remote.localDeviceId,
				spaceStream(SCOPE),
				JSON.stringify(Array(4).fill(new Date().toISOString())),
			);

		const attempt = await sync();

		expect(attempt).toMatchObject({ ok: false, pass: { spaces: [{ in: "start_over" }] } });
		expect(peerRow(f).last_success_address).toBeNull();
	}, 60_000);

	it("reads a Space from its start for a new pairing", async () => {
		const { f, sync } = await caller(undefined, { positions: false });
		f.seed("remote", "from B");

		const attempt = await sync();

		expect(attempt).toMatchObject({ ok: true, transport: "direct" });
		expect(idOf(f.client.db, "from B")).toEqual(expect.any(Number));
	}, 60_000);

	it("writes passed Projects again before the pass reads what to send", async () => {
		const { f, sync } = await caller();
		records.writeAgain = () => {
			records.writeAgain = null;
			f.seed("client", "written again");
		};

		await sync();

		expect(idOf(f.remote.store.db, "written again")).toEqual(expect.any(Number));
	}, 60_000);

	it.each(["the caller cancels", "its time is up"])(
		"stops the record read when %s, and holds the peer until it has stopped",
		async (why) => {
			const { f, sync } = await caller();
			const gone = new AbortController();
			const stopped = Promise.withResolvers<void>();
			const finished = Promise.withResolvers<void>();
			cleanups.push(() => finished.resolve());
			records.read = async ({ signal }) => {
				signal?.addEventListener("abort", () => stopped.resolve(), { once: true });
				if (why === "the caller cancels") gone.abort();
				await finished.promise;
			};
			const deadlineMs = why === "its time is up" ? performance.now() + 200 : undefined;
			const call = sync({
				reachability: { scopeId: SCOPE, logicalOrigin: "", signal: gone.signal, deadlineMs },
			});

			expect(await Promise.race([stopped.promise, delay(5_000, "late")])).toBeUndefined();
			expect(await sync()).toMatchObject({ busy: true });
			finished.resolve();

			expect(await soon(call)).toMatchObject({
				ok: false,
				error: "sync stopped before contacting the peer",
			});
			expect(f.exchange).not.toHaveBeenCalled();
		},
		60_000,
	);
});

describe("what changes while a connection or an answer is waited for", () => {
	const repair = (f: Devices, column: string) => () => {
		opening.hook = null;
		asked.after = null;
		f.client.db.prepare(`UPDATE sync_peers SET ${column} = 'new'`).run();
	};
	const remove = (f: Devices) => () => removed.peers.add(f.remote.localDeviceId);

	it.each([
		["a removal", remove, "this device was removed from sharing"],
		[
			"a new pairing",
			(f: Devices) => repair(f, "pairing_instance_id"),
			"the pairing changed during sync",
		],
	])(
		"sends no status after %s that arrives while its connection opens",
		async (_what, arrives, said) => {
			const { f, sync } = await caller();
			opening.hook = arrives(f);

			expect(await sync()).toMatchObject({ ok: false, error: said });

			// The caller stores the release that a status answer names.
			expect(peerRow(f).runtime_version_observed_at).toBeNull();
			expect(f.exchange).not.toHaveBeenCalled();
		},
		60_000,
	);

	it.each(["pairing_instance_id", "pinned_fingerprint"])(
		"sends no exchange request when its %s changed while the status was answered",
		async (column) => {
			const { f, sync } = await caller();
			f.seed("client", "from A");
			asked.after = repair(f, column);

			const attempt = await sync();

			expect(attempt).toMatchObject({
				ok: false,
				pass: null,
				error: "the pairing changed during sync",
			});
			expect(f.exchange).not.toHaveBeenCalled();
			expect(attempts(f)).toEqual([]);
		},
		60_000,
	);

	it("sends nothing over the relay after a new pairing as the relay is set up", async () => {
		const { f, sync } = await caller();
		saveAddresses(f, CLOSED);
		const relay = await answerOverRelay(f);
		f.seed("client", "from A");
		const real = relay.factory.bind(relay);
		vi.spyOn(relay, "factory").mockImplementation((...peer) => {
			repair(f, "pairing_instance_id")();
			return real(...peer);
		});

		const attempt = await sync({
			reachability: { scopeId: SCOPE, logicalOrigin: RELAY_LOGICAL_ORIGIN, relay },
		});

		expect(attempt).toMatchObject({ ok: false, pass: { ended: "unpaired" } });
		expect(f.exchange).not.toHaveBeenCalled();
		expect(attempts(f)).toEqual([]);
	}, 60_000);

	it("sends nothing more after a new pairing between two requests", async () => {
		const { f, sync } = await caller((f) => async (peer, kind, body) => {
			const answer = await f.exchange(peer, kind, body);
			if (kind === "authorize") repair(f, "pairing_instance_id")();
			return answer;
		});
		f.seed("client", "from A");

		expect(await sync()).toMatchObject({ ok: false, pass: { ended: "unpaired" } });

		expect(f.exchange.mock.calls.map(([, kind]) => kind)).toEqual(["authorize"]);
	}, 60_000);
});

describe("a peer that was paired again during a call", () => {
	/** As after a new pairing, or a changed pinned key, once the pass has run. */
	const change = (f: Devices, column: string) => () => {
		searching.hook = null;
		f.client.db.prepare(`UPDATE sync_peers SET ${column} = 'new', last_error = 'new'`).run();
	};

	it.each(["pairing_instance_id", "pinned_fingerprint"])(
		"keeps its row after a direct pass when its %s changed",
		async (column) => {
			const { f, sync } = await caller();
			searching.hook = change(f, column);

			expect(await sync()).toMatchObject({ ok: true });

			expect(peerRow(f)).toMatchObject({
				last_success_address: null,
				last_sync_at: null,
				last_error: "new",
			});
			expect(attempts(f)).toEqual([]);
		},
		60_000,
	);

	it("keeps its row after a relay pass", async () => {
		const { f, sync } = await caller();
		saveAddresses(f, CLOSED);
		const relay = await answerOverRelay(f);
		searching.hook = change(f, "pairing_instance_id");

		const attempt = await sync({
			reachability: { scopeId: SCOPE, logicalOrigin: RELAY_LOGICAL_ORIGIN, relay },
		});

		expect(attempt).toMatchObject({ ok: true, transport: "relay" });
		expect(peerRow(f)).toMatchObject({ last_sync_at: null, last_error: "new" });
		expect(attempts(f)).toEqual([]);
	}, 60_000);
});

/** A has only an address that answers nothing, and B waits at the relay. */
async function behindRelay(options?: Parameters<typeof answerOverRelay>[1]) {
	const devices = await caller();
	saveAddresses(devices.f, CLOSED);
	const relay = await answerOverRelay(devices.f, options);
	const gone = new AbortController();
	const reachability = {
		scopeId: SCOPE,
		logicalOrigin: RELAY_LOGICAL_ORIGIN,
		relay,
		signal: gone.signal,
	};
	return { ...devices, relay, gone, sync: () => devices.sync({ reachability }) };
}

describe("one call with a peer that no address reaches", () => {
	it("syncs over the relay", async () => {
		const { f, sync } = await behindRelay();
		f.seed("remote", "from B");

		const attempt = await sync();

		expect(attempt).toMatchObject({ ok: true, transport: "relay", pass: { ended: null } });
		expect(attempt.error).toBeUndefined();
		expect(attempts(f)).toEqual([{ ok: 1, ops_in: 1, ops_out: 0, transport: "relay" }]);
		expect(peerRow(f)).toMatchObject({ last_error: null, relay_rejections: 0 });
		expect(peerRow(f).last_sync_at).toEqual(expect.any(String));
		expect(idOf(f.client.db, "from B")).toEqual(expect.any(Number));
	}, 60_000);

	it("sends nothing over the relay after a removal that arrives as a connection opens", async () => {
		const { f, relay, sync } = await behindRelay();
		const factoryFor = relay.factory.bind(relay);
		vi.spyOn(relay, "factory").mockImplementation((...args) => {
			const factory = factoryFor(...args);
			const open: typeof factory.open = (options) => {
				opening.hook?.();
				return factory.open(options);
			};
			return { ...factory, open };
		});
		const answer = f.exchange.getMockImplementation() as ExchangeServer;
		f.exchange.mockImplementationOnce(async (peer, kind, body) => {
			const first = await answer(peer, kind, body);
			opening.hook = () => removed.peers.add(f.remote.localDeviceId);
			return first;
		});
		f.seed("client", "from A");

		const attempt = await sync();

		expect(attempt).toMatchObject({ ok: false, pass: { ended: "unpaired" } });
		expect(f.exchange.mock.calls.map(([, kind]) => kind)).toEqual(["authorize"]);
	}, 60_000);

	it("stops a request that waits at the relay when the caller cancels", async () => {
		const { f, gone, sync } = await behindRelay();
		const answer = Promise.withResolvers<never>();
		f.exchange.mockImplementationOnce(() => {
			gone.abort();
			return answer.promise;
		});

		const attempt = await soon(sync());

		answer.reject(new Error("test over"));
		expect(attempt).toMatchObject({ ok: false, transport: "relay" });
		expect(f.exchange).toHaveBeenCalledTimes(1);
	}, 60_000);

	it("isn't tried over the relay after a removal that arrived meanwhile", async () => {
		const { f, sync } = await behindRelay();
		saveAddresses(f, await silentListener(() => removed.peers.add(f.remote.localDeviceId)));

		const attempt = await sync();

		expect(attempt).toMatchObject({ error: "this device was removed from sharing" });
		expect(f.exchange).not.toHaveBeenCalled();
	}, 60_000);

	it("backs off from a relay that rejects the peer, and then leaves it alone", async () => {
		const { f, sync } = await behindRelay({ connected: false });

		const first = await sync();
		const second = await sync();

		expect(first).toMatchObject({ ok: false, transport: "relay" });
		expect(first.error).toContain("relay_rejected");
		expect(peerRow(f)).toMatchObject({ relay_rejections: 1 });
		expect(second).toMatchObject({ ok: false, transport: "wait", pass: null });
		expect(second.error).toContain("all addresses failed");
	}, 60_000);

	it("keeps the direct answer of an earlier release when the relay gets none", async () => {
		const { f, sync } = await behindRelay({ connected: false });
		saveAddresses(f, await earlierListener());

		const attempt = await sync();

		expect(attempt.transport).toBe("relay");
		expect(isOutdatedPeerError(attempt.error ?? null)).toBe(true);
	}, 60_000);
});

describe("relay after a failure", () => {
	it("pauses relay only briefly for a refusal right after the peer answered", async () => {
		let answering: { close(): Promise<void> } | undefined;
		const { f, sync } = await behindRelay({ onAnswering: (target) => (answering = target) });
		expect(await sync()).toMatchObject({ ok: true, transport: "relay" });
		await answering?.close();

		const refused = await sync();

		expect(refused.error).toContain("relay_rejected");
		expect(peerRow(f)).toMatchObject({ relay_rejections: 0 });
		expect(Date.parse(peerRow(f).relay_retry_after ?? "") - Date.now()).toBeLessThan(150_000);
	}, 60_000);

	it("skips a peer whose handshake failed on the next call", async () => {
		const { relay, sync } = await behindRelay();
		const factory = vi.spyOn(relay, "factory").mockImplementation(() => ({
			open: async () => {
				throw new Error("handshake failed");
			},
			failureReason: () => "relay_handshake_failed",
		}));

		expect(await sync()).toMatchObject({ ok: false, transport: "relay" });
		const next = await sync();

		expect(next).toMatchObject({ ok: false, transport: "wait" });
		expect(factory).toHaveBeenCalledOnce();
	}, 60_000);

	it("counts an answer in a relay pass that then failed", async () => {
		let answering: { close(): Promise<void> } | undefined;
		const { f, sync } = await behindRelay({ onAnswering: (target) => (answering = target) });
		const answer = f.exchange.getMockImplementation() as ExchangeServer;
		f.exchange.mockImplementationOnce(answer).mockImplementationOnce(async () => {
			throw new Error("the other device failed");
		});
		f.seed("client", "from A");
		expect(await sync()).toMatchObject({ ok: false, transport: "relay" });
		await answering?.close();

		const refused = await sync();

		expect(refused.error).toContain("relay_rejected");
		expect(peerRow(f)).toMatchObject({ relay_rejections: 0 });
	}, 60_000);
});

const PASS_MS = 90_000;
const MORE = ["second", "third", "fourth", "fifth"];

/** Both devices share four more Spaces, which neither has read yet. */
async function shareMore(f: Devices): Promise<void> {
	const keys = {
		[f.remote.localDeviceId]: f.remote.localPublicKey,
		[f.remote.peerDeviceId]: f.remote.peerPublicKey,
	};
	for (const db of [f.client.db, f.remote.store.db]) {
		for (const space of MORE)
			for (const table of ["replication_scopes", "scope_memberships"]) {
				const rows = db.prepare(`SELECT * FROM ${table} WHERE scope_id = ?`).all(SCOPE);
				for (const row of rows as Record<string, unknown>[]) {
					const copy = { ...row, scope_id: space };
					const names = Object.keys(copy);
					db.prepare(
						`INSERT INTO ${table} (${names.join(",")}) VALUES (${names.map(() => "?").join(",")})`,
					).run(...Object.values(copy));
				}
			}
		await refreshTestScopeRows(db, keys);
	}
}

/**
 * B behind a relay that opens a connection for the pair every 6 seconds. Those waits take no real
 * time. The pass's own clock goes on when the next wait would outlast the pass, or when
 * `endsAt` says so. Of the last wait, only half a second is really waited for. `late` is what
 * the relay does with the connections that are asked for from then on. With `ends` as "timeout",
 * the time of that one request runs out and not the pass's.
 */
async function pacedRelay({
	endsAt,
	ends = "deadline",
	late = () => new Promise<void>(() => {}),
}: {
	endsAt?: (f: Devices) => boolean;
	ends?: "deadline" | "timeout";
	late?: () => Promise<void>;
} = {}) {
	const devices = await caller();
	const { f } = devices;
	await shareMore(f);
	saveAddresses(f, CLOSED);
	const clock = simulatedRelayPairPacing();
	const now = performance.now.bind(performance);
	const started = now();
	const timeout = AbortSignal.timeout.bind(AbortSignal);
	let ahead = 0;
	vi.spyOn(performance, "now").mockImplementation(() => now() + ahead);
	const paced = clock.pairPacing.delay;
	clock.pairPacing.delay = (...wait) => (ahead ? late() : paced(...wait));
	// The pass calls this before each page, when no request is on its way.
	refresh.due.mockImplementation(async () => {
		const over = endsAt?.(f) ?? clock.pairPacing.monotonicMs() + 6_000 >= PASS_MS;
		if (ahead || !over) return;
		ahead = ends === "deadline" ? started + PASS_MS - 500 - now() : 1;
		if (ends === "timeout") vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeout(500));
	});
	const relay = await answerOverRelay(f, { clock });
	const reachability = { scopeId: SCOPE, logicalOrigin: RELAY_LOGICAL_ORIGIN, relay };
	f.seed("remote", "from B");
	const memory = newExchangeMemory();
	/** For the next pass, which starts with the whole time again. */
	const startAgain = () => {
		refresh.due.mockReset();
		ahead = 0;
	};
	return { f, memory, sync: () => devices.sync({ reachability, memory }), startAgain };
}

/** The Space that a request to B names. */
const spaceOf = (body: Uint8Array): string => JSON.parse(new TextDecoder().decode(body)).space;

describe("a relay pass that runs out of time", () => {
	it("is recorded as a sync once a Space had its turn", async () => {
		const { f, sync } = await pacedRelay();

		const attempt = await sync();

		expect(attempt).toMatchObject({ transport: "relay", pass: { ended: "deadline", opsIn: 1 } });
		expect(attempt.pass?.spaces.length).toBeGreaterThan(0);
		expect(attempt.error).toBeUndefined();
		expect(attempts(f)).toMatchObject([{ ok: 1, ops_in: 1, transport: "relay" }]);
		expect(peerRow(f)).toMatchObject({ last_error: null, last_sync_at: expect.any(String) });
	}, 60_000);

	it("is recorded as a sync when the cut-off Space was read and not yet written", async () => {
		const endsAt = ({ exchange }: Devices) =>
			exchange.mock.calls.some(([, kind, body]) => kind === "read" && spaceOf(body) === SCOPE);
		const { f, memory, sync } = await pacedRelay({ endsAt });
		memory.turns.set(`${f.remote.localDeviceId}\0fifth`, -1);

		const attempt = await sync();

		expect(attempt.pass).toMatchObject({ ended: "deadline", cutOff: { in: "done" }, opsIn: 1 });
		expect(attempt.pass?.spaces.map(({ space }) => space)).toEqual(["fifth"]);
		expect(attempts(f)).toMatchObject([{ ok: 1, ops_in: 1, transport: "relay" }]);
	}, 60_000);

	it("is recorded as failed when the relay broke off right before", async () => {
		let broken = 0;
		const late = () =>
			broken++
				? new Promise<void>(() => {})
				: Promise.reject(new RelayFailure("relay_unavailable", "Relay connection lost"));
		const { f, sync } = await pacedRelay({ late });

		const attempt = await sync();

		expect(attempt.pass?.ended).toBe("deadline");
		expect(attempt.pass?.spaces.length).toBeGreaterThan(0);
		expect(attempt.error).toContain("relay_unavailable");
		expect(attempts(f)).toMatchObject([{ ok: 0, transport: "relay" }]);
		expect(peerRow(f).last_sync_at).toBeNull();
	}, 60_000);

	it("is recorded as failed when the cut-off Space couldn't be read", async () => {
		const { f, sync } = await pacedRelay();
		const answer = f.exchange.getMockImplementation() as ExchangeServer;
		const asked = new Set<string>();
		f.exchange.mockImplementation(async (peer, kind, body) => {
			if (kind === "read") asked.add(spaceOf(body));
			// The pass's time runs out as the third Space is read.
			const failing = kind === "read" && asked.size > 2;
			return failing ? { status: 503, body: {} } : answer(peer, kind, body);
		});

		const attempt = await sync();

		expect(attempt.pass).toMatchObject({ ended: "deadline", cutOff: { in: "failed" } });
		expect(attempt.pass?.spaces.every((space) => space.in === "done")).toBe(true);
		expect(attempt.error).toContain("exchange_request_failed_503");
		expect(attempts(f)).toMatchObject([{ ok: 0, transport: "relay" }]);
	}, 60_000);

	it("shows a failure at the next pass when the peer keeps the cut-off Space back", async () => {
		const { f, sync, startAgain } = await pacedRelay();
		const first = await sync();
		const done = new Set(first.pass?.spaces.map(({ space }) => space));
		const answer = f.exchange.getMockImplementation() as ExchangeServer;
		const asked: string[] = [];
		f.exchange.mockImplementation((peer, kind, body) => {
			if (kind !== "read") return answer(peer, kind, body);
			asked.push(spaceOf(body));
			return new Promise(() => {});
		});
		startAgain();
		const timeout = AbortSignal.timeout.bind(AbortSignal);
		vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => timeout(Math.min(ms, 1_000)));

		const next = await sync();

		expect(asked).toHaveLength(1);
		expect(done).not.toContain(asked[0]);
		expect(next.pass).toMatchObject({ ended: "timeout", spaces: [] });
		expect(attempts(f).map(({ ok }) => ok)).toEqual([1, 0]);
	}, 60_000);

	it("is recorded as failed when a request got no answer in its own time", async () => {
		const { f, sync } = await pacedRelay({ ends: "timeout" });

		const attempt = await sync();

		expect(attempt.pass?.ended).toBe("timeout");
		expect(attempt.pass?.spaces.length).toBeGreaterThan(0);
		expect(attempt.error).toContain("relay_expired");
		expect(attempts(f)).toMatchObject([{ ok: 0, transport: "relay" }]);
	}, 60_000);

	it("is recorded as failed when the peer answered for no Space", async () => {
		const { f, sync } = await pacedRelay({ endsAt: () => true });

		const attempt = await sync();

		expect(attempt.pass).toMatchObject({ ended: "deadline", notices: "done", spaces: [] });
		expect(attempt.error).toContain("relay_expired");
		expect(attempts(f)).toMatchObject([{ ok: 0, transport: "relay" }]);
	}, 60_000);
});

describe("the rows of other devices", () => {
	it("move over a direct connection", async () => {
		const { f, sync } = await caller(undefined, { positions: false });

		await sync();

		const asked = f.exchange.mock.calls.some(([, , body]) =>
			new TextDecoder().decode(body).includes('"others":true'),
		);
		expect(asked).toBe(true);
	}, 60_000);

	it("are left out of a pass over the relay", async () => {
		const { f, sync } = await caller();
		saveAddresses(f, CLOSED);
		const relay = await answerOverRelay(f);

		const attempt = await sync({
			reachability: { scopeId: SCOPE, logicalOrigin: RELAY_LOGICAL_ORIGIN, relay },
		});

		expect(attempt).toMatchObject({ ok: true, transport: "relay" });
		expect(passes.direct).toEqual([false]);
	}, 60_000);
});

describe("a peer that answered at an address", () => {
	/** A reaches B's listener, and also has a relay that must not be used. */
	async function withRelay() {
		const devices = await caller();
		const factory = vi.fn();
		const relay = await answerOverRelay(devices.f);
		vi.spyOn(relay, "factory").mockImplementation(factory);
		const reachability = { scopeId: SCOPE, logicalOrigin: RELAY_LOGICAL_ORIGIN, relay };
		return { ...devices, factory, sync: () => devices.sync({ reachability }) };
	}

	it("isn't tried another way when its status isn't the pinned peer's", async () => {
		const { factory, sync } = await withRelay();
		asked.answer = "peer fingerprint mismatch";

		const attempt = await sync();

		expect(attempt).toMatchObject({ ok: false, transport: "direct", pass: null });
		expect(factory).not.toHaveBeenCalled();
	}, 60_000);

	it("gets no exchange request when it speaks another sync protocol", async () => {
		const { f, factory, sync } = await withRelay();
		protocol.mismatch = "peer speaks another protocol";

		const attempt = await sync();

		expect(attempt).toMatchObject({
			ok: false,
			transport: "direct",
			incompatible: true,
			error: "peer speaks another protocol",
		});
		expect(f.exchange).not.toHaveBeenCalled();
		expect(factory).not.toHaveBeenCalled();
	}, 60_000);
});

describe("a store that stays locked after a pass that worked", () => {
	/** Another process takes the write lock once the pass has run, and keeps it. */
	function lockAfterPass(f: Devices) {
		const other = connect(f.client.db.name);
		cleanups.push(() => other.close());
		searching.hook = () => {
			searching.hook = null;
			f.client.db.pragma("busy_timeout = 10");
			other.exec("BEGIN IMMEDIATE");
		};
		return () => other.exec("ROLLBACK");
	}

	it("returns the result of a direct pass, and the next pass records it", async () => {
		const { f, sync } = await caller();
		const unlock = lockAfterPass(f);

		const attempt = await sync();

		expect(attempt).toMatchObject({ ok: true, transport: "direct" });
		expect(attempt.error).toBeUndefined();
		expect(attempts(f)).toEqual([]);
		unlock();
		await sync();
		expect(attempts(f)).toMatchObject([{ ok: 1 }]);
	}, 60_000);

	it("still counts the peer's answer when the relay pass couldn't be recorded", async () => {
		const { f, sync } = await caller();
		saveAddresses(f, CLOSED);
		let answering: { close(): Promise<void> } | undefined;
		const relay = await answerOverRelay(f, { onAnswering: (target) => (answering = target) });
		const reachability = { scopeId: SCOPE, logicalOrigin: RELAY_LOGICAL_ORIGIN, relay };
		const unlock = lockAfterPass(f);
		expect(await sync({ reachability })).toMatchObject({ ok: true, transport: "relay" });
		unlock();
		await answering?.close();

		const refused = await sync({ reachability });

		expect(refused.error).toContain("relay_rejected");
		expect(peerRow(f)).toMatchObject({ relay_rejections: 0 });
	}, 60_000);

	it("returns the result of a relay pass", async () => {
		const { f, sync } = await caller();
		saveAddresses(f, CLOSED);
		const relay = await answerOverRelay(f);
		lockAfterPass(f);

		const attempt = await sync({
			reachability: { scopeId: SCOPE, logicalOrigin: RELAY_LOGICAL_ORIGIN, relay },
		});

		expect(attempt).toMatchObject({ ok: true, transport: "relay" });
		expect(attempt.error).toBeUndefined();
		expect(attempts(f)).toEqual([]);
	}, 60_000);
});

describe("after an answer", () => {
	it("updates the search index, and reads the records again when a request asked", async () => {
		const { f, sync } = await caller((devices) =>
			withExchangeRecordRereads(devices.exchange, { db: devices.remote.store.db }),
		);
		f.seed("client", "from A");

		const attempt: ExchangeAttempt = await sync();

		expect(attempt).toMatchObject({ ok: true });
		await vi.waitFor(() =>
			expect(queuedForSearch(f.remote.store.db)).toContain(idOf(f.remote.store.db, "from A")),
		);
		await vi.waitFor(() => expect(refresh.requested).toHaveBeenCalled());
		// The answer's own release still frees its slot.
		await vi.waitFor(() => expect(f.release).toHaveBeenCalledTimes(f.exchange.mock.calls.length));
	}, 60_000);
});
