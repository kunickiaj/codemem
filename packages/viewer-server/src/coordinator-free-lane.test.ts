import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	answerDeviceQuestion,
	buildDirectPeerAuthHeaders,
	COORDINATOR_FREE_SNAPSHOT,
	connect,
	ensureDeviceIdentity,
	fingerprintPublicKey,
	getSyncResetState,
	initTestSchema,
	LOCAL_SYNC_CAPABILITY,
	listDeviceQuestions,
	loadPublicKey,
	MemoryStore,
	recordPairAcceptance,
	SYNC_CAPABILITY_HEADER,
	setPeerProjectFilter,
	syncOnce,
} from "@codemem/core";
import { serve } from "@hono/node-server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { saveCoordinatorFreeSnapshot } from "../../core/src/coordinator-free-snapshot-state.js";
import type { OwnedPeerHttpConnection } from "../../core/src/peer-http-client.js";
import { servePeerHttpConnection } from "../../core/src/peer-http-server.js";
import { syncCoordinatorFreeChannelOnce } from "../../core/src/sync-channel-pass.js";
import { updatePeerAddresses } from "../../core/src/sync-peer-addresses.js";
import { getReplicationCursor, pruneReplicationOps } from "../../core/src/sync-replication.js";
import { createSyncApp } from "./index.js";
import { takeLookupsWithoutKeysDir } from "./signing-key-watch-test-fixtures.js";
import {
	createSyncChannelDispatcher,
	type SyncChannelRequest,
	type SyncChannelResponse,
} from "./sync-channel-dispatch.js";
import { openNoisePair } from "./sync-channel-pass-test-fixtures.js";
import { channelRouteAllowed } from "./sync-server-mode.js";

vi.mock("../../core/src/writer-statement.js", async (original) => {
	const { watchSigningKeys } = await import("./signing-key-watch-test-fixtures.js");
	return watchSigningKeys(await original());
});
afterEach(() => expect(takeLookupsWithoutKeysDir()).toBe(0));

// Runs right before a lane transaction, after the exchange's earlier checks, as another
// process changing the pairing in between would.
const lane = vi.hoisted(() => ({
	beforeTransaction: null as ((db: unknown) => void) | null,
}));

vi.mock("../../core/src/coordinator-free-lane.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../core/src/coordinator-free-lane.js")>();
	const withAcceptedPairing: typeof actual.withAcceptedPairing = (db, pairing, work) => {
		lane.beforeTransaction?.(db);
		return actual.withAcceptedPairing(db, pairing, work);
	};
	return { ...actual, withAcceptedPairing };
});

const authorCheck = vi.hoisted(() => ({ on: undefined as boolean | undefined }));
vi.mock("../../core/src/memory-author-switch.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../core/src/memory-author-switch.js")>();
	return {
		get MEMORY_AUTHOR_CHECK_ENABLED() {
			return authorCheck.on ?? actual.MEMORY_AUTHOR_CHECK_ENABLED;
		},
	};
});

const ORIGIN = "https://peer.invalid";
const _CURSOR_SCOPE = "coordinator-free-lane";

let directory: string;
const cleanups: (() => unknown)[] = [];

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "codemem-coordinator-free-lane-"));
	writeFileSync(join(directory, "config.json"), "{}");
	vi.stubEnv("CODEMEM_CONFIG", join(directory, "config.json"));
});

afterEach(async () => {
	lane.beforeTransaction = null;
	authorCheck.on = undefined;
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

/** A device with its own store and keys, and no coordinator anywhere. */
function device(name: string) {
	const keysDir = join(directory, `${name}-keys`);
	const dbPath = join(directory, `${name}.sqlite`);
	const db = connect(dbPath);
	initTestSchema(db);
	const [deviceId] = ensureDeviceIdentity(db, { keysDir });
	db.close();
	const publicKey = loadPublicKey(keysDir) ?? "";
	const store = new MemoryStore(dbPath, { keysDir });
	cleanups.push(() => store.close());
	const pin = publicKey.trim().split(/\s+/).slice(0, 2).join(" ");
	return { name, store, keysDir, dbPath, deviceId, publicKey, pin };
}

type Device = ReturnType<typeof device>;

/** What `sync pair --accept` saves on each side. */
function pair(a: Device, b: Device) {
	for (const [self, other] of [
		[a, b],
		[b, a],
	] as const) {
		updatePeerAddresses(self.store.db, other.deviceId, ["127.0.0.1:7337"], {
			pinnedFingerprint: fingerprintPublicKey(other.publicKey),
			publicKey: other.publicKey,
			replaceTrust: true,
		});
		recordPairAcceptance(self.store.db, other.deviceId);
	}
}

function remember(d: Device, title: string, visibility?: "private" | "shared") {
	const session = d.store.startSession({ cwd: directory, project: "lane" });
	return d.store.remember(session, "discovery", title, `${title} body`, 0.5, [], {
		...(visibility ? { visibility } : {}),
	});
}

function titles(d: Device) {
	return d.store.db.prepare("SELECT title FROM memory_items ORDER BY title").pluck().all();
}

type Intercept = (request: SyncChannelRequest) => SyncChannelResponse | null;

/** The client side of a direct Noise channel to `server`, as the sync listener admits it. */
function channelTo(server: Device, client: Device, intercept?: Intercept) {
	const dispatch = createSyncChannelDispatcher({
		storeFactory: () => server.store,
		mode: "noise-direct",
	});
	return {
		async open() {
			const pair = await openNoisePair({
				clientKeysDir: client.keysDir,
				clientPin: client.pin,
				serverKeysDir: server.keysDir,
				serverPin: server.pin,
			});
			cleanups.push(() => pair.close());
			void servePeerHttpConnection(pair.targetOwner, {
				origin: ORIGIN,
				async dispatch(request) {
					const intercepted = intercept?.(request);
					if (intercepted) return intercepted;
					vi.stubEnv("CODEMEM_KEYS_DIR", server.keysDir);
					return dispatch({ ...request, peerDeviceId: client.deviceId });
				},
			}).catch(() => {});
			return pair.sourceOwner as OwnedPeerHttpConnection;
		},
	};
}

function exchange(server: Device, client: Device, intercept?: Intercept, limit?: number) {
	return syncCoordinatorFreeChannelOnce({
		db: client.store.db,
		peerDeviceId: server.deviceId,
		logicalOrigin: ORIGIN,
		factory: channelTo(server, client, intercept),
		keysDir: client.keysDir,
		dbPath: client.dbPath,
		scanner: client.store.scanner,
		limit,
	});
}

it("syncs shared memories both ways over the authenticated channel, never private ones", async () => {
	const server = device("server");
	const client = device("client");
	pair(server, client);
	remember(server, "server default");
	remember(server, "server shared", "shared");
	remember(server, "server private", "private");
	remember(client, "client shared", "shared");

	const first = await exchange(server, client);
	const second = await exchange(server, client);

	// The client's snapshot sends its memory, and the ops then resume from the start of the
	// millisecond of its newest op, so that op goes once more and the server skips it.
	expect(first).toMatchObject({ ok: true, opsIn: 2, opsOut: 2 });
	expect(second).toMatchObject({ ok: true, opsIn: 0, opsOut: 0 });
	expect(titles(client)).toEqual(["client shared", "server default", "server shared"]);
	expect(titles(server)).toEqual([
		"client shared",
		"server default",
		"server private",
		"server shared",
	]);
	const replicas = (d: Device) =>
		d.store.db.prepare("SELECT peer_device_id FROM coordinator_free_replicas").pluck().all();
	expect(replicas(client)).toEqual([server.deviceId, server.deviceId]);
	expect(replicas(server)).toEqual([client.deviceId]);
});

it("moves nothing when the other device doesn't consider this one eligible", async () => {
	const server = device("server");
	const client = device("client");
	pair(server, client);
	// The server no longer has an explicit pairing with the client.
	server.store.db.prepare("UPDATE sync_peers SET explicit_pairing_fingerprint = NULL").run();
	remember(server, "server shared", "shared");
	remember(client, "client shared", "shared");

	const result = await exchange(server, client);

	expect(result).toMatchObject({ ok: true, opsIn: 0, opsOut: 0 });
	expect(titles(client)).toEqual(["client shared"]);
	expect(titles(server)).toEqual(["server shared"]);
});

it.each([
	["2", true],
	["1", false],
	["3", false],
	[undefined, false],
] as const)(
	"when the other device's status names sync protocol %s, memories move: %s",
	async (protocolVersion, moves) => {
		const server = device("server");
		const client = device("client");
		pair(server, client);
		remember(server, "server shared", "shared");
		remember(client, "client shared", "shared");
		const requests: string[] = [];
		const status = {
			device_id: server.deviceId,
			fingerprint: fingerprintPublicKey(server.publicKey),
			protocol_version: protocolVersion,
			coordinator_free: {
				consent: true,
				pair_accepted: true,
				sync_reset: { ...getSyncResetState(server.store.db), scope_id: "local-default" },
				snapshot: COORDINATOR_FREE_SNAPSHOT,
			},
		};

		const result = await exchange(server, client, (request) => {
			const path = new URL(request.url).pathname;
			requests.push(path);
			if (path !== "/v1/status") return null;
			return {
				status: 200,
				headers: { "content-type": "application/json" },
				bodyBytes: new TextEncoder().encode(JSON.stringify(status)),
			};
		});

		const both = ["client shared", "server shared"];
		expect(titles(client)).toEqual(moves ? both : ["client shared"]);
		expect(titles(server)).toEqual(moves ? both : ["server shared"]);
		if (moves) return expect(result.ok).toBe(true);
		expect(result).toMatchObject({ ok: false, failureCategory: "compatibility" });
		expect(requests).toEqual(["/v1/status"]);
	},
);

it.each([
	["off", false],
	["on", true],
] as const)(
	"sends nothing over plain HTTP between explicitly paired devices, with the retired plaintext setting %s",
	async (_label, fallback) => {
		const server = device("server");
		const client = device("client");
		pair(server, client);
		remember(server, "server shared", "shared");
		vi.stubEnv("CODEMEM_KEYS_DIR", server.keysDir);
		vi.stubEnv("CODEMEM_SYNC_ALLOW_LEGACY_PLAINTEXT", fallback ? "1" : "0");
		const url = await new Promise<string>((resolve) => {
			const listener = serve(
				{
					fetch: createSyncApp({ storeFactory: () => server.store }).fetch,
					hostname: "127.0.0.1",
					port: 0,
				},
				(info) => resolve(`http://127.0.0.1:${info.port}`),
			);
			cleanups.push(() => new Promise<void>((done) => listener.close(() => done())));
		});

		const result = await syncOnce(client.store.db, server.deviceId, [url], {
			keysDir: client.keysDir,
			scanner: client.store.scanner,
		});

		// This listener offers no encrypted connection.
		expect(result.error).toContain("legacy_not_allowed");
		expect(titles(client)).toEqual([]);
	},
);

/** One request from `client` as the server's channel dispatcher receives it. */
async function laneRequest(
	server: Device,
	client: Device,
	method: "GET" | "POST",
	target: string,
	body?: unknown,
) {
	const bodyBytes = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body));
	const url = ORIGIN + target;
	vi.stubEnv("CODEMEM_KEYS_DIR", server.keysDir);
	const response = await createSyncChannelDispatcher({
		storeFactory: () => server.store,
		mode: "noise-direct",
	})({
		peerDeviceId: client.deviceId,
		method,
		target,
		url,
		bodyBytes,
		peerPin: client.pin,
		signal: new AbortController().signal,
		headers: {
			...buildDirectPeerAuthHeaders({
				deviceId: client.deviceId,
				recipientId: server.deviceId,
				method,
				url,
				bodyBytes,
				keysDir: client.keysDir,
			}),
			[SYNC_CAPABILITY_HEADER]: LOCAL_SYNC_CAPABILITY,
			"Content-Type": "application/json",
		},
	});
	return {
		status: response.status,
		body: JSON.parse(new TextDecoder().decode(response.bodyBytes)) as Record<string, unknown>,
	};
}

/** A shared upsert as `from` would send it for a memory it created. */
function upsert(from: Device, entityId: string, payload: Record<string, unknown> = {}) {
	const now = new Date().toISOString();
	return {
		op_id: `${entityId}-op`,
		entity_type: "memory_item",
		entity_id: entityId,
		op_type: "upsert",
		// A full body, as the shared outbound decision builds it from the stored copy.
		payload_json: JSON.stringify({
			kind: "discovery",
			title: entityId,
			subtitle: null,
			body_text: "body",
			narrative: null,
			facts: null,
			concepts: null,
			files_read: null,
			files_modified: null,
			tags_text: "",
			active: 1,
			deleted_at: null,
			confidence: 0.5,
			actor_display_name: null,
			origin_source: null,
			trust_state: null,
			workspace_id: null,
			workspace_kind: null,
			actor_id: null,
			metadata_json: {},
			created_at: now,
			updated_at: now,
			project: "lane",
			visibility: "shared",
			scope_id: "local-default",
			origin_device_id: from.deviceId,
			...payload,
		}),
		clock_rev: 1,
		clock_updated_at: now,
		clock_device_id: from.deviceId,
		device_id: from.deviceId,
		created_at: now,
		scope_id: "local-default",
	};
}

const LANE_OPS = "/v1/ops?lane=coordinator_free_v1&pair_accepted=1";

it("refuses a pushed batch with any op the sender may not send, and applies none of it", async () => {
	const server = device("server");
	const client = device("client");
	pair(server, client);

	const forged = await laneRequest(server, client, "POST", LANE_OPS, {
		ops: [
			upsert(client, "ok"),
			upsert(client, "for-server", { origin_device_id: server.deviceId }),
		],
	});
	const hidden = await laneRequest(server, client, "POST", LANE_OPS, {
		ops: [upsert(client, "ok"), upsert(client, "private", { visibility: "private" })],
	});
	const malformed = await laneRequest(server, client, "POST", LANE_OPS, {
		ops: [upsert(client, "ok"), { op_id: "broken" }],
	});
	const otherDevice = await laneRequest(server, client, "POST", LANE_OPS, {
		ops: [upsert(server, "relayed")],
	});

	expect(forged).toMatchObject({ status: 200, body: { applied: 0, rejected: 1 } });
	expect(hidden).toMatchObject({ status: 200, body: { applied: 0, rejected: 1 } });
	expect(malformed).toMatchObject({ status: 400, body: { error: "invalid_ops" } });
	expect(otherDevice).toMatchObject({ status: 400, body: { error: "invalid_op_device" } });
	expect(titles(server)).toEqual([]);
});

it("serves no ops to a peer the server doesn't consider eligible", async () => {
	const server = device("server");
	const client = device("client");
	pair(server, client);
	remember(server, "server shared", "shared");
	server.store.db.prepare("UPDATE sync_peers SET explicit_pairing_fingerprint = NULL").run();

	const status = await laneRequest(server, client, "GET", "/v1/status?lane=coordinator_free_v1");
	const pulled = await laneRequest(server, client, "GET", `${LANE_OPS}&generation=1&snapshot_id=x`);

	expect(status).toMatchObject({ status: 200, body: { coordinator_free: { consent: false } } });
	expect(pulled).toMatchObject({ status: 403, body: { error: "coordinator_free_not_allowed" } });
});

it("decides each push request again, so a memory made private while a batch is in flight stays here", async () => {
	const server = device("server");
	const client = device("client");
	pair(server, client);
	remember(client, "first", "shared");
	const second = remember(client, "second", "shared");
	let refused = false;
	// The first push is answered as too large, so the client splits it and sends each half.
	// While that answer is in flight, the second memory is made private.
	const intercept: Intercept = (request) => {
		if (refused || request.method !== "POST") return null;
		refused = true;
		client.store.db
			.prepare("UPDATE memory_items SET visibility = 'private' WHERE id = ?")
			.run(second);
		return {
			status: 413,
			headers: { "content-type": "application/json" },
			bodyBytes: new TextEncoder().encode(JSON.stringify({ error: "payload_too_large" })),
		};
	};

	const result = await exchange(server, client, intercept);

	expect(refused).toBe(true);
	expect(result).toMatchObject({ ok: true });
	expect(titles(server)).toEqual(["first"]);
});

it("pushes the stored copy's current content, not the payload the op recorded", async () => {
	const server = device("server");
	const client = device("client");
	pair(server, client);
	const edited = remember(client, "recorded title", "shared");
	client.store.db
		.prepare("UPDATE memory_items SET title = 'current title' WHERE id = ?")
		.run(edited);

	await exchange(server, client);

	expect(titles(server)).toEqual(["current title"]);
});

it("carries a forgotten memory to the other device as a tombstone, both ways", async () => {
	const server = device("server");
	const client = device("client");
	pair(server, client);
	const fromServer = remember(server, "server shared", "shared");
	const fromClient = remember(client, "client shared", "shared");
	await exchange(server, client);
	const active = (d: Device) =>
		d.store.db
			.prepare("SELECT title FROM memory_items WHERE active = 1 ORDER BY title")
			.pluck()
			.all();
	expect(active(client)).toEqual(["client shared", "server shared"]);

	server.store.forget(Number(fromServer));
	client.store.forget(Number(fromClient));
	const result = await exchange(server, client);

	expect(result).toMatchObject({ ok: true, opsIn: 1, opsOut: 1 });
	expect(active(client)).toEqual([]);
	expect(active(server)).toEqual([]);
});

/**
 * A copy `holder` kept from sync between these devices before this version, which records no
 * coordinator-free provenance. Only the row is copied: its content and clock as `origin` has it.
 */
function legacyCopy(origin: Device, holder: Device, memoryId: number) {
	const row = origin.store.db
		.prepare(
			`SELECT kind, title, body_text, created_at, updated_at, import_key, origin_device_id,
			 visibility, scope_id, rev, metadata_json FROM memory_items WHERE id = ?`,
		)
		.get(memoryId) as Record<string, unknown>;
	const session = holder.store.startSession({ cwd: directory, project: "lane" });
	holder.store.db
		.prepare(
			`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
			 import_key, origin_device_id, visibility, scope_id, rev, metadata_json, active)
			 VALUES (@session, @kind, @title, @body_text, @created_at, @updated_at, @import_key,
			 @origin_device_id, @visibility, @scope_id, @rev, @metadata_json, 1)`,
		)
		.run({ ...row, session });
}

it.each([
	["pulled from", "server"],
	["pushed to", "client"],
] as const)(
	"forgets a memory shared and then forgotten before the upgrade when it is %s the other device",
	async (_direction, author) => {
		const server = device("server");
		const client = device("client");
		pair(server, client);
		const [origin, holder] = author === "server" ? [server, client] : [client, server];
		const shared = remember(origin, "shared before", "shared");
		legacyCopy(origin, holder, Number(shared));
		// The author forgets the memory while the other device runs an earlier version.
		origin.store.forget(Number(shared));

		const result = await exchange(server, client);

		expect(result).toMatchObject({ ok: true });
		expect(
			holder.store.db
				.prepare("SELECT active FROM memory_items WHERE title = 'shared before'")
				.pluck()
				.all(),
		).toEqual([0]);
	},
);

it.each([
	["pulled from", "server"],
	["pushed to", "client"],
] as const)(
	"forgets a replica under a Project allowlist when the tombstone is %s the other device",
	async (_direction, author) => {
		const server = device("server");
		const client = device("client");
		pair(server, client);
		const [origin, holder] = author === "server" ? [server, client] : [client, server];
		// The receiving device takes only the "lane" Project from the author.
		setPeerProjectFilter(holder.store.db, origin.deviceId, { include: ["lane"], exclude: null });
		const shared = remember(origin, "allowed", "shared");
		await exchange(server, client);
		const active = () =>
			holder.store.db
				.prepare("SELECT active FROM memory_items WHERE title = 'allowed'")
				.pluck()
				.all();
		expect(active()).toEqual([1]);

		origin.store.forget(Number(shared));
		const result = await exchange(server, client);

		expect(result).toMatchObject({ ok: true });
		expect(active()).toEqual([0]);
	},
);

it("doesn't let one peer reserve the ID another peer's snapshot item would use", async () => {
	const server = device("server");
	const author = device("author");
	const other = device("other");
	pair(server, author);
	pair(server, other);
	const id = remember(author, "author's memory", "shared");
	author.store.db.prepare("DELETE FROM replication_op_copies").run();
	const key = String(
		author.store.db.prepare("SELECT import_key FROM memory_items WHERE id = ?").pluck().get(id),
	);
	const snapshotId = getSyncResetState(author.store.db).snapshot_id;
	// The other peer sends one of its own memories under the op ID the author's snapshot item
	// for that memory would have had.
	const reserved = await laneRequest(server, other, "POST", LANE_OPS, {
		ops: [{ ...upsert(other, "other's memory"), op_id: `cfs:${snapshotId}:${key}:1` }],
	});
	expect(reserved).toMatchObject({ status: 200, body: { applied: 1 } });

	const result = await exchange(server, author);

	expect(result).toMatchObject({ ok: true });
	expect(titles(server)).toContain("author's memory");
});

/** A pairing saved on one side by a build that asked nobody, or by the Viewer. */
function withoutAcceptance(d: Device) {
	d.store.db
		.prepare(
			"UPDATE sync_peers SET pair_accepted_fingerprint = NULL, pair_accepted_instance_id = NULL",
		)
		.run();
}

it.each(["server", "client"] as const)(
	"moves nothing either way while the %s has not accepted",
	async (missing) => {
		const server = device("server");
		const client = device("client");
		pair(server, client);
		withoutAcceptance(missing === "server" ? server : client);
		remember(server, "server shared", "shared");
		remember(client, "client shared", "shared");

		await exchange(server, client);

		expect(titles(client)).toEqual(["client shared"]);
		expect(titles(server)).toEqual(["server shared"]);
	},
);

it("starts no transfer on an older peer's affirmative status", async () => {
	const server = device("server");
	const client = device("client");
	pair(server, client);
	remember(server, "server shared", "shared");
	remember(client, "client shared", "shared");
	const requests: string[] = [];
	// What a build without the confirmation answers for an eligible pairing.
	const status = {
		device_id: server.deviceId,
		fingerprint: fingerprintPublicKey(server.publicKey),
		protocol_version: "2",
		coordinator_free: {
			consent: true,
			sync_reset: { ...getSyncResetState(server.store.db), scope_id: "local-default" },
			snapshot: COORDINATOR_FREE_SNAPSHOT,
		},
	};

	const result = await exchange(server, client, (request) => {
		const path = new URL(request.url).pathname;
		requests.push(path);
		if (path !== "/v1/status") return null;
		return {
			status: 200,
			headers: { "content-type": "application/json" },
			bodyBytes: new TextEncoder().encode(JSON.stringify(status)),
		};
	});

	expect(result).toMatchObject({ ok: true, opsIn: 0, opsOut: 0 });
	expect(requests).toEqual(["/v1/status"]);
	expect(titles(client)).toEqual(["client shared"]);
	expect(titles(server)).toEqual(["server shared"]);
});

it.each([
	["GET", "/v1/ops"],
	["POST", "/v1/ops"],
	["GET", "/v1/snapshot"],
	["POST", "/v1/snapshot"],
] as const)(
	"refuses %s %s from a device that doesn't say its person accepted",
	async (method, path) => {
		const server = device("server");
		const client = device("client");
		pair(server, client);
		const body = method === "POST" ? {} : undefined;

		for (const query of ["", "&pair_accepted=0"]) {
			const target = `${path}?lane=coordinator_free_v1${query}`;
			const reply = await laneRequest(server, client, method, target, body);
			expect(reply).toMatchObject({
				status: 403,
				body: { error: "coordinator_free_not_allowed" },
			});
		}
	},
);

it.each([
	["GET", "/v1/status"],
	["GET", "/v1/ops"],
	["POST", "/v1/ops"],
	["GET", "/v1/snapshot"],
	["POST", "/v1/snapshot"],
])("never serves %s %s without a coordinator over relay", (method, path) => {
	const relay = { kind: "relay", peerPin: () => null } as const;
	expect(channelRouteAllowed(relay, method, path, { lane: true })).toBe(false);
});

const OTHER_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOtherFixtureKeyNotARealKey00000000000000";

/** Ways the pairing `d` holds with `other` can stop being the one an exchange started under. */
const PAIRING_CHANGES = {
	"its acceptance is cleared": (d: Device) => withoutAcceptance(d),
	"it is removed and accepted again": (d: Device, other: Device) => {
		d.store.db.prepare("DELETE FROM sync_peers WHERE peer_device_id = ?").run(other.deviceId);
		pairOneSide(d, other, other.publicKey);
	},
	"its key is replaced and accepted": (d: Device, other: Device) =>
		pairOneSide(d, other, OTHER_KEY),
};

function pairOneSide(self: Device, other: Device, publicKey: string) {
	updatePeerAddresses(self.store.db, other.deviceId, ["127.0.0.1:7337"], {
		pinnedFingerprint: fingerprintPublicKey(publicKey),
		publicKey,
		replaceTrust: true,
	});
	recordPairAcceptance(self.store.db, other.deviceId);
}

/** Changes `d`'s pairing through a second connection, once, before its next lane transaction. */
function changeBeforeTransaction(d: Device, change: () => void) {
	lane.beforeTransaction = (db) => {
		if (db !== d.store.db) return;
		lane.beforeTransaction = null;
		change();
	};
}

const CONTENT_REQUESTS = [
	["GET", "/v1/ops"],
	["POST", "/v1/ops"],
	["GET", "/v1/snapshot"],
	["POST", "/v1/snapshot"],
] as const;

it.each(
	CONTENT_REQUESTS.flatMap(([method, path]) =>
		Object.keys(PAIRING_CHANGES).map(
			(change) => [method, path, change as keyof typeof PAIRING_CHANGES] as const,
		),
	),
)("answers %s %s with nothing when %s after the first check", async (method, path, change) => {
	const server = device("server");
	const client = device("client");
	pair(server, client);
	remember(server, "server shared", "shared");
	const boundary = getSyncResetState(server.store.db);
	const query = new URLSearchParams({
		lane: "coordinator_free_v1",
		pair_accepted: "1",
		generation: String(boundary.generation),
		snapshot_id: boundary.snapshot_id,
	});
	const body = {
		"/v1/ops": { ops: [upsert(client, "client-op")] },
		"/v1/snapshot": {
			snapshot_id: "snapshot-1",
			items: [{ ...upsert(client, "client-item"), device_id: undefined }],
		},
	}[path];
	changeBeforeTransaction(server, () => PAIRING_CHANGES[change](server, client));

	const reply = await laneRequest(
		server,
		client,
		method,
		`${path}?${query}`,
		method === "POST" ? body : undefined,
	);

	expect(reply).toEqual({ status: 403, body: { error: "coordinator_free_not_allowed" } });
	expect(titles(server)).toEqual(["server shared"]);
});

it.each(Object.keys(PAIRING_CHANGES) as (keyof typeof PAIRING_CHANGES)[])(
	"applies and marks nothing when this device's side changes before it writes: %s",
	async (change) => {
		const server = device("server");
		const client = device("client");
		pair(server, client);
		remember(server, "server shared", "shared");
		remember(client, "client shared", "shared");
		changeBeforeTransaction(client, () => PAIRING_CHANGES[change](client, server));

		const result = await exchange(server, client);

		expect(result.ok).toBe(false);
		expect(titles(client)).toEqual(["client shared"]);
		expect(
			client.store.db
				.prepare(`SELECT 1 FROM replication_cursors_v2 WHERE scope_id = ?
					AND (last_applied_cursor IS NOT NULL OR last_acked_cursor IS NOT NULL)`)
				.all(_CURSOR_SCOPE),
		).toEqual([]);
	},
);

it("refuses a request whose pairing is made again while it is authenticated", async () => {
	const server = device("server");
	const client = device("client");
	pair(server, client);
	remember(server, "server shared", "shared");
	// The nonce is recorded during authentication, after the pinned key was read.
	server.store.db.exec(`CREATE TRIGGER test_pairing_made_again AFTER INSERT ON sync_nonces BEGIN
		UPDATE sync_peers SET pairing_instance_id = 'made-again';
		UPDATE sync_peers SET pair_accepted_fingerprint = pinned_fingerprint,
			pair_accepted_instance_id = pairing_instance_id;
	END`);

	const reply = await laneRequest(server, client, "GET", `${LANE_OPS}&pair_accepted=1`);

	expect(reply).toEqual({ status: 403, body: { error: "coordinator_free_not_allowed" } });
});

describe("after a person approved the other device's changed key", () => {
	/** The client knew the server by another key, so it refuses what the server sends. */
	async function refusing() {
		authorCheck.on = true;
		const [server, client] = [device("server"), device("client")];
		pair(server, client);
		remember(server, "early", "shared");
		await exchange(server, client);
		client.store.db.exec(
			"UPDATE memory_author_keys SET fingerprint = 'other', public_key = 'other'",
		);
		remember(server, "late", "shared");
		remember(client, "mine", "shared");
		expect(await exchange(server, client)).toMatchObject({ ok: true, opsIn: 0 });
		expect(titles(client)).toEqual(["early", "mine"]);
		return { server, client };
	}
	function approveKey({ store }: Device) {
		const [question] = listDeviceQuestions(store.db, store.actorId);
		expect(question?.kind).toBe("approve_key");
		expect(answerDeviceQuestion(store.db, question?.revision ?? "", store.actorId)).toBe(true);
	}
	const position = ({ store }: Device, other: Device) =>
		getReplicationCursor(store.db, other.deviceId, _CURSOR_SCOPE);

	it.each([false, true])("reads its memories again, with history pruned: %s", async (pruned) => {
		const { server, client } = await refusing();
		if (pruned) pruneAll(server);
		const [, sent] = position(client, server);
		approveKey(client);
		expect(position(client, server)).toEqual([null, sent]);

		expect(await exchange(server, client)).toMatchObject({ ok: true, opsOut: 0 });
		expect(titles(client)).toEqual(["early", "late", "mine"]);
	});

	it("reads them again when the answer comes while it reads", async () => {
		const { server, client } = await refusing();
		remember(server, "later", "shared");
		changeBeforeTransaction(client, () => approveKey(client));
		expect(await exchange(server, client)).toMatchObject({ ok: true });
		expect(position(client, server)[0]).toBeNull();
		expect(titles(client)).not.toContain("late");

		expect(await exchange(server, client)).toMatchObject({ ok: true });
		expect(titles(client)).toEqual(["early", "late", "later", "mine"]);
	});

	it.each([
		[1, false],
		[2, false],
		[2, true],
	])(
		"starts over when the answer comes with page %s of a snapshot, with history pruned: %s",
		async (page, pruned) => {
			const { server, client } = await refusing();
			if (pruned) pruneAll(server);
			forgetSnapshot(client, server);
			let pages = 0;
			const answering: Intercept = ({ method, url }) => {
				if (new URL(url).pathname === "/v1/snapshot" && method === "GET" && ++pages === page)
					approveKey(client);
				return null;
			};
			expect(await exchange(server, client, answering, 1)).toMatchObject({ ok: true });
			expect(pages).toBeGreaterThanOrEqual(page);
			expect(position(client, server)[0]).toBeNull();

			expect(await exchange(server, client)).toMatchObject({ ok: true });
			expect(titles(client)).toEqual(["early", "late", "mine"]);
		},
	);
});

/** Removes the whole history of a device's memories, as a daily prune does once it is old enough. */
function pruneAll({ store }: Device) {
	const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2036-01-01T00:00:00Z"));
	expect(pruneReplicationOps(store.db, { maxAgeDays: 1 }).deleted).toBeGreaterThan(0);
	clock.mockRestore();
}

/** As after the other device's boundary changed: its snapshot is read from the first page. */
function forgetSnapshot({ store }: Device, other: Device) {
	saveCoordinatorFreeSnapshot(store.db, other.deviceId, "pull", null);
	store.db
		.prepare(
			"UPDATE replication_cursors_v2 SET last_applied_cursor = NULL WHERE peer_device_id = ?",
		)
		.run(other.deviceId);
}
