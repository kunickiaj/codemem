import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { BetterSqliteCoordinatorStore } from "../../core/src/better-sqlite-coordinator-store.js";
import { createCoordinatorApp } from "../../core/src/coordinator-api.js";
import { ed25519KeyId } from "../../core/src/coordinator-ed25519-key-id.js";
import { MANAGED_TRANSFER_PERMISSION_PATH } from "../../core/src/coordinator-managed-transfer-permission.js";
import {
	COORDINATOR,
	createFixtureTables,
	type FixtureSql,
	seedCommittedTransferWindow,
	seedFixture,
	storeAllowedTransferWindow,
} from "../../core/src/coordinator-managed-transfer-test-fixture.js";
import { managedTransferWindowRecord } from "../../core/src/coordinator-managed-transfer-window.js";
import type { CoordinatorStore } from "../../core/src/coordinator-store-contract.js";
import { D1CoordinatorStore, type D1DatabaseLike } from "../../core/src/d1-coordinator-store.js";
import { directNoiseConnectionFactory } from "../../core/src/direct-noise-client.js";
import { DIRECT_NOISE_LOGICAL_ORIGIN } from "../../core/src/direct-noise-upgrade.js";
import { publishManagedOperations } from "../../core/src/managed-incremental-transfer.js";
import {
	managedOperationTarget,
	pullManagedDirectOperations,
} from "../../core/src/managed-operation-peer-http.js";
import { managedPeerRequestBytes } from "../../core/src/managed-peer-page.js";
import { publishManagedSnapshot } from "../../core/src/managed-snapshot-page.js";
import {
	managedSnapshotRequestBytes,
	managedSnapshotTarget,
	pullManagedDirectSnapshotSequence,
} from "../../core/src/managed-snapshot-peer-http.js";
import { MANAGED_TRANSFER_MAX_WIRE_BYTES } from "../../core/src/managed-transfer-envelope.js";
import type { ManagedTransferContext } from "../../core/src/managed-transfer-permission-contract.js";
import { verifyAuthenticatedMemorySource } from "../../core/src/memory-source-identity.js";
import { createPeerHttpExecutor } from "../../core/src/peer-http-client.js";
import { refreshTestScopeRows } from "../../core/src/scope-membership-cache-test-fixtures.js";
import { buildAuthHeaders, verifySignature } from "../../core/src/sync-auth.js";
import { fingerprintPublicKey } from "../../core/src/sync-fingerprint.js";
import {
	filterReplicationOpsForSyncWithStatus,
	getSyncResetState,
	loadMemorySnapshotPageForPeer,
	loadReplicationOpsForPeer,
	personalScopeGrantStatusForPeer,
	setReplicationCursor,
	setSyncResetState,
} from "../../core/src/sync-replication.js";
import { passFixture } from "./sync-channel-pass-test-fixtures.js";
import { createGuardedSyncServer } from "./sync-listener-guard.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("../../core/src/coordinator-settings.js", () => ({ coordinatorGap: () => null }));

// No case here is about this limit. The test's own limit ends a request that is stuck, so a
// busy machine can't fail one against the in-process coordinator first.
const COORDINATOR_TIMEOUT_S = 60;

const GROUP = "managed-page-test";
const SCOPE = `scope-${GROUP}`;
const SNAPSHOT = "fixture-snapshot";
const PERMITS =
	"SELECT requester,completed FROM coordinator_managed_transfer_permits ORDER BY requester";

type CoordinatorFixture = {
	sql: FixtureSql;
	storeFactory(options?: { existingOnly: true }): CoordinatorStore;
	readPermits(): Promise<unknown>;
	close(): Promise<void>;
};
type Peers = Awaited<ReturnType<typeof passFixture>>;

function sqliteCoordinator(path: string): CoordinatorFixture {
	const store = new BetterSqliteCoordinatorStore(path);
	return {
		sql: {
			run: async (text, ...values) => {
				store.db.prepare(text).run(...values);
			},
			first: async (text, ...values) =>
				(store.db.prepare(text).get(...values) as Record<string, unknown> | undefined) ?? null,
		},
		storeFactory: (options) => new BetterSqliteCoordinatorStore(path, options),
		readPermits: async () => store.db.prepare(PERMITS).all(),
		close: () => store.close(),
	};
}

async function nativeD1Coordinator(): Promise<CoordinatorFixture> {
	const worker = new URL("../../cloudflare-coordinator-worker/", import.meta.url);
	const require = createRequire(new URL("package.json", worker));
	const runtimeRequire = createRequire(require.resolve("wrangler/package.json"));
	const { Miniflare, convertV4MiniflareOptions } = runtimeRequire("miniflare");
	const { unstable_splitSqlQuery: split } = require("wrangler") as {
		unstable_splitSqlQuery(sql: string): string[];
	};
	const runtime = new Miniflare(
		convertV4MiniflareOptions({
			modules: true,
			script: "export default { fetch() { return new Response(null, {status: 404}); } }",
			compatibilityDate: "2026-03-28",
			d1Databases: { DB: "snapshot-page-fixture" },
			cf: false,
			host: "127.0.0.1",
			port: 0,
		}),
	);
	try {
		const db = (await runtime.getD1Database("DB")) as D1DatabaseLike;
		if (!db.batch) throw new Error("Expected native D1 batch support");
		// One batch instead of a round trip per statement. Each test creates a new
		// database, and on a busy CI runner 251 separate round trips took over 10 s.
		const schema = split(readFileSync(new URL("schema.sql", worker), "utf8"));
		await db.batch(schema.map((statement) => db.prepare(statement)));
		return {
			sql: {
				run: async (text, ...values) => {
					await db
						.prepare(text)
						.bind(...values)
						.run();
				},
				first: (text, ...values) =>
					db
						.prepare(text)
						.bind(...values)
						.first(),
			},
			storeFactory: () => new D1CoordinatorStore(db),
			readPermits: async () => (await db.prepare(PERMITS).all()).results,
			close: () => runtime.dispose(),
		};
	} catch (error) {
		await runtime.dispose();
		throw error;
	}
}

async function pin(deviceId: string, publicKey: string) {
	const keyId = await ed25519KeyId(publicKey);
	if (!keyId) throw new Error("Invalid fixture key");
	return {
		deviceId,
		publicKey,
		keyId,
		fingerprint: fingerprintPublicKey(publicKey),
		identityId: `identity-${deviceId}`,
		bindingId: `binding-${deviceId}`,
	};
}

async function seedLocalScopes(
	f: Peers,
	context: Awaited<ReturnType<typeof seedFixture>>,
	sender: Awaited<ReturnType<typeof pin>>,
	receiver: Awaited<ReturnType<typeof pin>>,
) {
	const at = new Date().toISOString();
	for (const db of [f.remote.store.db, f.client.db]) {
		db.prepare(`INSERT INTO replication_scopes
			(scope_id,label,kind,authority_type,coordinator_id,group_id,membership_epoch,status,created_at,updated_at)
			VALUES (?,?,'team','coordinator',?,?,?,'active',?,?)`).run(
			SCOPE,
			SCOPE,
			COORDINATOR,
			GROUP,
			context.membershipEpoch,
			at,
			at,
		);
		for (const peer of [sender, receiver]) {
			db.prepare(`INSERT INTO scope_memberships(scope_id,device_id,role,status,membership_epoch,updated_at)
				VALUES (?,?,'member','active',?,?)`).run(SCOPE, peer.deviceId, context.membershipEpoch, at);
		}
	}
	const senderKeys = join(dirname(f.remote.peerKeysDir), "local-keys");
	const publicKeys = {
		[sender.deviceId]: sender.publicKey,
		[receiver.deviceId]: receiver.publicKey,
	};
	await refreshTestScopeRows(f.remote.store.db, publicKeys, {
		keysDir: senderKeys,
		now: new Date(),
	});
	await refreshTestScopeRows(f.client.db, publicKeys, {
		keysDir: f.remote.peerKeysDir,
		now: new Date(),
	});
	return senderKeys;
}

/** Only the directory that a path is handed holds a key, so a path that drops it signs nothing. */
const hideDefaultKeys = (senderKeys: string) =>
	vi.stubEnv("CODEMEM_KEYS_DIR", `${senderKeys}-none`);

const keptStatements = (db: Peers["client"]["db"]) =>
	db.prepare("SELECT COUNT(*) FROM memory_writer_statements").pluck().get();

/** A body for the seeded memories other than the usual one. */
let seededBody: string | undefined;
afterEach(() => {
	seededBody = undefined;
});

function seedSnapshotMemories(f: Peers, sender: Awaited<ReturnType<typeof pin>>) {
	const db = f.remote.store.db;
	return [1, 2].map((number) => {
		const op = f.seed("remote", `managed-page-${number}`, seededBody);
		const id = `memory-source-v1:${Buffer.from(sender.deviceId).toString("base64url")}:00000000-0000-4000-8000-00000000000${number}`;
		db.transaction(() => {
			db.prepare(
				"UPDATE memory_items SET import_key=?,origin_device_id=?,scope_id=? WHERE import_key=?",
			).run(id, sender.deviceId, SCOPE, op.entity_id);
			verifyAuthenticatedMemorySource(db, { entityId: id, verifiedPeerDeviceId: sender.deviceId });
		})();
		return id;
	});
}

async function planPages(f: Peers, fixture: CoordinatorFixture) {
	const sender = await pin(f.remote.localDeviceId, f.remote.localPublicKey);
	const receiver = await pin(f.remote.peerDeviceId, f.remote.peerPublicKey);
	await createFixtureTables(fixture.sql);
	const store = fixture.storeFactory();
	const base = await seedFixture(fixture.sql, store, { groupId: GROUP, sender, receiver });
	await store.close();
	const senderKeys = await seedLocalScopes(f, base, sender, receiver);
	const db = f.remote.store.db;
	const ids = seedSnapshotMemories(f, sender);
	setSyncResetState(
		db,
		{ generation: 2, snapshot_id: SNAPSHOT, baseline_cursor: null, retained_floor_cursor: null },
		SCOPE,
	);
	const firstPage = loadMemorySnapshotPageForPeer(db, {
		sharedOnly: true,
		scopeId: SCOPE,
		limit: 1,
		localDeviceId: sender.deviceId,
		sourceDeviceId: sender.deviceId,
		peerDeviceId: receiver.deviceId,
		generation: 2,
		snapshotId: SNAPSHOT,
		baselineCursor: null,
		pageToken: null,
	});
	const token = firstPage.nextPageToken;
	if (!firstPage.hasMore || !token) throw new Error("Expected a two-page fixture");
	const context = (pageToken: string | null) => {
		const window = { kind: "snapshot", snapshotId: SNAPSHOT, pageToken } as const;
		const requestHash = createHash("sha256")
			.update(managedSnapshotRequestBytes(managedSnapshotTarget({ scopeId: SCOPE, window })))
			.digest("hex");
		return { ...base, window, requestHash };
	};
	const first = context(null);
	const second = context(token);
	await seedCommittedTransferWindow(fixture.sql, first);
	await storeAllowedTransferWindow(fixture.sql, second);
	return { first, second, token, ids, sender, receiver, senderKeys };
}

type Scenario =
	| "complete"
	| "denied continuation"
	| "sender plan drift"
	| "receiver rollback"
	| "receiver commit failure"
	| "sender pin mismatch"
	| "receiver pin mismatch"
	| "oversized wire envelope";

const oversizePageMetadata: typeof buildAuthHeaders = (input, device) => {
	const headers = buildAuthHeaders(input, device);
	if (input.method !== "CODEMEM-MANAGED-SNAPSHOT-PAGE") return headers;
	return { ...headers, "X-Opencode-Timestamp": "x".repeat(MANAGED_TRANSFER_MAX_WIRE_BYTES) };
};

async function buildPlans(f: Peers, fixture: CoordinatorFixture, scenario: Scenario) {
	const data = await planPages(f, fixture);
	if (scenario === "denied continuation")
		await fixture.sql.run(
			"UPDATE coordinator_managed_transfer_windows SET decision='deny' WHERE scope_id=? AND context_digest=?",
			SCOPE,
			managedTransferWindowRecord(data.second).digest,
		);
	const coordinator = createCoordinatorApp({
		managedTransfers: { enabled: true, coordinatorId: COORDINATOR },
		runtime: { adminSecret: () => null, now: () => new Date().toISOString() },
		requestVerifier: (request) =>
			verifySignature({ ...request, bodyBytes: Buffer.from(request.bodyBytes) }),
		storeFactory: fixture.storeFactory,
	});
	const completed = [Promise.withResolvers<void>(), Promise.withResolvers<void>()] as const;
	for (const completion of completed) void completion.promise.catch(() => {});
	const observed = { continuation: undefined as unknown, senderCalls: 0 };
	const plans = [
		{ context: data.first, next: data.token, completion: completed[0] },
		{ context: data.second, next: null, completion: completed[1] },
	].map(({ context, next, completion }) => (role: "sender" | "receiver") => ({
		enabled: true as const,
		snapshotPage: {
			nextPageToken: next,
			limit:
				scenario === "sender plan drift" && role === "sender" && context === data.first ? 2 : 1,
		},
		permission: {
			config: {
				syncCoordinatorUrl: COORDINATOR,
				syncCoordinatorGroups: [GROUP],
				syncCoordinatorTimeoutS: COORDINATOR_TIMEOUT_S,
			},
			context: mismatchedPagePin(context, role, scenario),
			device: data[role],
			keysDir: role === "sender" ? data.senderKeys : f.remote.peerKeysDir,
			sign:
				scenario === "oversized wire envelope" && role === "sender"
					? oversizePageMetadata
					: undefined,
			endpointPath: MANAGED_TRANSFER_PERMISSION_PATH,
			readRevisionFloor: () => context.authorityRevision,
			fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
				if (role === "sender") observed.senderCalls++;
				const response = await coordinator.fetch(new Request(input, init));
				if (role !== "sender") return response;
				await recordSenderCommand(response, init, {
					continuation: context === data.second,
					observed,
					completion,
				});
				return response;
			},
		},
	}));
	return { ...data, completed, observed, plans };
}

function mismatchedPagePin(
	context: Awaited<ReturnType<typeof planPages>>["first"],
	role: "sender" | "receiver",
	scenario: Scenario,
) {
	const keyId = "f".repeat(64);
	if (scenario === "sender pin mismatch" && role === "receiver")
		return { ...context, sender: { ...context.sender, keyId } };
	if (scenario === "receiver pin mismatch" && role === "sender")
		return { ...context, receiver: { ...context.receiver, keyId } };
	return context;
}

async function recordSenderCommand(
	response: Response,
	init: RequestInit | undefined,
	options: {
		continuation: boolean;
		observed: { continuation: unknown };
		completion: PromiseWithResolvers<void>;
	},
) {
	const action = JSON.parse(String(init?.body)).permit?.action;
	if (options.continuation && action === "acquire") {
		options.observed.continuation = (
			(await response.clone().json()) as { decision?: unknown }
		).decision;
	}
	if (action !== "complete") return;
	const reply = (await response.clone().json()) as { decision?: string };
	if (reply.decision === "allow") options.completion.resolve();
	else options.completion.reject(new Error("Sender completion refused"));
}

function configureReceiverFailure(db: Peers["client"]["db"], scenario: Scenario) {
	if (scenario === "receiver rollback") {
		db.exec(`CREATE TRIGGER fixture_snapshot_rollback AFTER INSERT ON memory_items
			BEGIN SELECT RAISE(ABORT, 'fixture rollback'); END;`);
	}
	if (scenario === "receiver commit failure") {
		db.exec(`CREATE TEMP TABLE fixture_parent (id INTEGER PRIMARY KEY);
			CREATE TEMP TABLE fixture_child (parent_id INTEGER REFERENCES fixture_parent(id)
				DEFERRABLE INITIALLY DEFERRED);
			CREATE TEMP TRIGGER fixture_snapshot_commit AFTER INSERT ON main.memory_items
			BEGIN INSERT INTO fixture_child VALUES (1); END;`);
	}
}

async function exercisePages(f: Peers, fixture: CoordinatorFixture, scenario: Scenario) {
	const data = await buildPlans(f, fixture, scenario);
	const { plans, sender, receiver, senderKeys, ids, observed, completed } = data;
	const pinMismatch = scenario === "sender pin mismatch" || scenario === "receiver pin mismatch";
	configureReceiverFailure(f.client.db, scenario);
	const byTarget = new Map(
		plans.map((plan) => {
			const senderPlan = plan("sender");
			return [managedSnapshotTarget(senderPlan.permission.context), senderPlan] as const;
		}),
	);
	const server = createGuardedSyncServer({
		directNoise: {
			storeFactory: f.remote.storeFactory,
			keysDir: senderKeys,
			managedSnapshot: {
				enabled: true,
				loadPlan: async (deviceId, target) =>
					deviceId === receiver.deviceId ? (byTarget.get(target) ?? null) : null,
			},
		},
	})({}, () => {
		throw new Error("Legacy fallback on the snapshot-only listener");
	});
	const listening = once(server, "listening");
	server.listen(0, "127.0.0.1");
	await listening;
	try {
		const port = (server.address() as AddressInfo).port;
		const endpoint = {
			db: f.client.db,
			host: "127.0.0.1",
			port,
			localDeviceId: receiver.deviceId,
			peerDeviceId: sender.deviceId,
			expectedPin: sender.publicKey,
			keysDir: f.remote.peerKeysDir,
		};
		expect((await fetch(`http://127.0.0.1:${port}/v1/ops`)).status).toBe(404);
		const pages = plans.map((plan) => plan("receiver"));
		await expect(pullManagedDirectSnapshotSequence(endpoint, pages.slice(0, 1))).rejects.toThrow(
			"transfer_paused",
		);
		await expect(pullManagedDirectSnapshotSequence(endpoint, pages.toReversed())).rejects.toThrow(
			"transfer_paused",
		);
		expect(await fixture.readPermits()).toEqual([]);
		const delivery = pullManagedDirectSnapshotSequence(endpoint, pages, f.client.scanner);
		if (scenario === "complete") {
			expect((await delivery).map(({ applied }) => applied)).toEqual([1, 1]);
			await Promise.all(completed.map(({ promise }) => promise));
		} else {
			await assertDeliveryRefused(delivery, scenario);
			if (scenario === "denied continuation") expect(observed.continuation).toBe("deny");
			if (
				!pinMismatch &&
				scenario !== "sender plan drift" &&
				scenario !== "oversized wire envelope"
			)
				await completed[0].promise;
		}
		const count = {
			complete: 2,
			"denied continuation": 1,
			"sender plan drift": 0,
			"receiver rollback": 0,
			"receiver commit failure": 0,
			"sender pin mismatch": 0,
			"receiver pin mismatch": 0,
			"oversized wire envelope": 0,
		}[scenario];
		expect(
			f.client.db
				.prepare("SELECT import_key FROM memory_items WHERE scope_id=? ORDER BY import_key")
				.pluck()
				.all(SCOPE),
		).toEqual(ids.slice(0, count));
		// Each delivered memory keeps the sender's statement about it.
		expect(keptStatements(f.client.db)).toBe(count);
		expect(
			f.client.db
				.prepare("SELECT last_applied_cursor FROM replication_cursors_v2 WHERE scope_id=?")
				.all(SCOPE),
		).toEqual([]);
		if (scenario === "oversized wire envelope") {
			expect(await fixture.readPermits()).toEqual([
				{ requester: "sender", completed: expect.any(Number) },
			]);
		} else {
			expect(await fixture.readPermits()).toEqual(expectedPermits(scenario));
		}
		if (pinMismatch) expect(observed.senderCalls).toBe(0);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}

async function assertDeliveryRefused(delivery: Promise<unknown>, scenario: Scenario) {
	if (scenario === "oversized wire envelope") {
		await expect(delivery).rejects.toMatchObject({ code: "response_too_large" });
		return;
	}
	await expect(delivery).rejects.toThrow(
		scenario === "receiver commit failure" ? /FOREIGN KEY/u : undefined,
	);
}

function expectedPermits(scenario: Scenario) {
	if (scenario === "sender pin mismatch" || scenario === "receiver pin mismatch") return [];
	const cycles = scenario === "complete" ? 2 : 1;
	const roles = scenario === "sender plan drift" ? ["sender"] : ["receiver", "sender"];
	return roles.flatMap((requester) =>
		Array.from({ length: cycles }, () => ({
			requester,
			completed: Number(requester !== "receiver" || scenario !== "receiver commit failure"),
		})),
	);
}

async function withCoordinatorFixture(
	engine: "SQLite" | "native D1",
	work: (f: Peers, fixture: CoordinatorFixture) => Promise<void>,
) {
	const f = await passFixture();
	try {
		const fixture =
			engine === "SQLite"
				? sqliteCoordinator(join(dirname(f.remote.peerKeysDir), "scoped-snapshot.sqlite"))
				: await nativeD1Coordinator();
		try {
			await work(f, fixture);
		} finally {
			await fixture.close();
		}
	} finally {
		await f.cleanup();
	}
}

it.each(
	(["SQLite", "native D1"] as const).flatMap((engine) =>
		(
			[
				"complete",
				"denied continuation",
				"sender plan drift",
				"receiver rollback",
				"receiver commit failure",
				"sender pin mismatch",
				"receiver pin mismatch",
				"oversized wire envelope",
			] as const
		).map((scenario) => [engine, scenario] as const),
	),
)("%s scoped snapshot delivery: %s", (engine, scenario) =>
	withCoordinatorFixture(engine, (f, fixture) => exercisePages(f, fixture, scenario)),
);

it.each(["SQLite", "native D1"] as const)(
	"%s keeps the permit open after an ambiguous handoff",
	(engine) =>
		withCoordinatorFixture(engine, async (f, fixture) => {
			const { first, plans } = await buildPlans(f, fixture, "complete");
			const sender = plans[0]?.("sender");
			if (!sender) throw new Error("Missing fixture plan");
			const requestBytes = managedSnapshotRequestBytes(managedSnapshotTarget(first));
			await expect(
				publishManagedSnapshot(
					f.remote.store.db,
					{ ...sender, requestBytes, requestNonce: "a".repeat(32) },
					async (page) => {
						expect(page.bytes.byteLength).toBeGreaterThan(0);
						throw new Error("fixture connection interrupted during handoff");
					},
					sender.snapshotPage,
				),
			).rejects.toThrow("fixture connection interrupted during handoff");
			expect(await fixture.readPermits()).toEqual([{ requester: "sender", completed: 0 }]);
		}),
);

const pageEntries = (bytes: Uint8Array, field: "items" | "ops") =>
	JSON.parse(new TextDecoder().decode(bytes))[field] as { author_statement?: unknown }[];

/** A statement goes out unless the page has no room for it. */
const PAGE_BODIES = [
	["with room", undefined, expect.any(Object)],
	["without room", "x".repeat(1_048_576 - 5_000), undefined],
] as const;

it.each(PAGE_BODIES)(
	"signs a managed snapshot page with the keys that its permit names (%s)",
	(_label, body, statement) =>
		withCoordinatorFixture("SQLite", async (f, fixture) => {
			seededBody = body;
			const { first, plans, senderKeys } = await buildPlans(f, fixture, "complete");
			const sender = plans[0]?.("sender");
			if (!sender) throw new Error("Missing fixture plan");
			const requestBytes = managedSnapshotRequestBytes(managedSnapshotTarget(first));
			const sent: unknown[] = [];
			hideDefaultKeys(senderKeys);

			await publishManagedSnapshot(
				f.remote.store.db,
				{ ...sender, requestBytes, requestNonce: "a".repeat(32) },
				async (page) => {
					sent.push(...pageEntries(page.bytes, "items").map((item) => item.author_statement));
				},
				sender.snapshotPage,
			);

			expect(sent).toEqual([statement]);
		}),
);

it.each(PAGE_BODIES)(
	"signs a managed operations page with the keys that its permit names (%s)",
	(_label, body, statement) =>
		withCoordinatorFixture("SQLite", async (f, fixture) => {
			seededBody = body;
			const initial = await prepareOperations(f, fixture);
			const { sender, senderKeys, context } = initial;
			const senderDone = Promise.withResolvers<void>();
			const permission = operationPermission(
				f,
				fixture,
				initial,
				() => ({ context, senderDone }),
				[],
			);
			const requestBytes = managedPeerRequestBytes(managedOperationTarget(context));
			const baseline = getSyncResetState(f.remote.store.db, SCOPE).baseline_cursor;
			const sent: unknown[] = [];
			hideDefaultKeys(senderKeys);

			await publishManagedOperations(
				f.remote.store.db,
				{ ...operationRead(sender.deviceId, context.window.afterCursor, baseline), generation: 2 },
				{ ...permission("sender"), requestBytes, requestNonce: "a".repeat(32) },
				async (result) => {
					if (result.reset_required) throw new Error("Expected a page");
					sent.push(...pageEntries(result.page.bytes, "ops").map((op) => op.author_statement));
				},
			);

			expect(sent).toEqual([statement]);
		}),
);

type OperationsScenario =
	| "complete"
	| "upsert then delete"
	| "upsert then delete from filtered baseline"
	| "finalize contiguous cursor"
	| "cursor write rolls back operations"
	| "stale starting cursor"
	| "pairing replaced after fetch"
	| "missing starting cursor"
	| "missing plan"
	| "missing drain storage"
	| "rebuilt private payload"
	| "sender reset required"
	| "receiver apply rolls back";

function seedFilteredBaseline(f: Peers, data: Awaited<ReturnType<typeof planPages>>) {
	const cursor = "2000-01-01T00:00:00.000Z|fixture-retained-tail";
	const db = f.remote.store.db;
	const deniedLabel = "historical-snapshot-label";
	db.prepare(`UPDATE sessions SET project=? WHERE id=(
		SELECT session_id FROM memory_items WHERE scope_id=? AND import_key=?
	)`).run(deniedLabel, SCOPE, data.ids[0]);
	db.prepare("UPDATE sync_peers SET projects_exclude_json=? WHERE peer_device_id=?").run(
		JSON.stringify([deniedLabel]),
		data.receiver.deviceId,
	);
	setSyncResetState(
		db,
		{
			generation: 2,
			snapshot_id: SNAPSHOT,
			baseline_cursor: cursor,
			retained_floor_cursor: cursor,
		},
		SCOPE,
	);
	setReplicationCursor(f.client.db, data.sender.deviceId, { lastApplied: cursor }, SCOPE);
	const snapshot = () =>
		loadMemorySnapshotPageForPeer(db, {
			...operationRead(data.sender.deviceId, null, cursor),
			sharedOnly: true,
			localDeviceId: data.sender.deviceId,
			sourceDeviceId: data.sender.deviceId,
			peerDeviceId: data.receiver.deviceId,
		});
	expect(snapshot().items.map((item) => item.entity_id)).toEqual([data.ids[1]]);
	return {
		cursor,
		assertExclusion: () => {
			const ids = snapshot().items.map((item) => item.entity_id);
			expect(ids).not.toContain(data.ids[0]);
			expect(ids).toContain(data.ids[1]);
		},
	};
}

async function prepareOperations(
	f: Peers,
	fixture: CoordinatorFixture,
	options: { filteredBaseline?: true } = {},
) {
	const data = await planPages(f, fixture);
	const baseline = options.filteredBaseline ? seedFilteredBaseline(f, data) : null;
	const db = f.remote.store.db;
	const op = f.seed("remote", "managed-operations-fixture", seededBody);
	db.prepare(`UPDATE replication_ops SET scope_id=?,payload_json=json_set(payload_json,'$.scope_id',?)
		WHERE op_id=?`).run(SCOPE, SCOPE, op.op_id);
	db.prepare("UPDATE memory_items SET scope_id=? WHERE import_key=?").run(SCOPE, op.entity_id);
	const window = {
		kind: "operations",
		afterCursor: baseline?.cursor ?? null,
		throughCursor: `${op.created_at}|${op.op_id}`,
	} as const;
	const context = await allowOperationWindow(fixture, data.first, window);
	return { ...data, context, entityId: op.entity_id, baseline };
}

async function allowOperationWindow(
	fixture: CoordinatorFixture,
	base: ManagedTransferContext,
	window: { kind: "operations"; afterCursor: string | null; throughCursor: string },
) {
	const requestHash = createHash("sha256")
		.update(managedPeerRequestBytes(managedOperationTarget({ scopeId: SCOPE, window })))
		.digest("hex");
	const context = { ...base, window, requestHash };
	await storeAllowedTransferWindow(fixture.sql, context);
	return context;
}

async function prepareDeleteWindow(
	f: Peers,
	fixture: CoordinatorFixture,
	context: Awaited<ReturnType<typeof prepareOperations>>["context"],
	entityId: string,
) {
	const db = f.remote.store.db;
	const memoryId = db
		.prepare("SELECT id FROM memory_items WHERE import_key=?")
		.pluck()
		.get(entityId);
	if (typeof memoryId !== "number") throw new Error("Missing source memory");
	f.remote.store.forget(memoryId);
	const op = db
		.prepare(`SELECT created_at,op_id FROM replication_ops WHERE entity_id=? AND op_type='delete'`)
		.get(entityId) as { created_at: string; op_id: string } | undefined;
	if (!op) throw new Error("No delete operation recorded");
	return allowOperationWindow(fixture, context, {
		kind: "operations",
		afterCursor: context.window.throughCursor,
		throughCursor: `${op.created_at}|${op.op_id}`,
	});
}

function operationRead(
	deviceId: string,
	since: string | null,
	baselineCursor: string | null = null,
) {
	return {
		deviceId,
		scopeId: SCOPE,
		generation: 2,
		snapshotId: SNAPSHOT,
		baselineCursor,
		since,
	};
}

async function preparePrivateCopy(
	f: Peers,
	{ entityId, sender, receiver, senderKeys }: Awaited<ReturnType<typeof prepareOperations>>,
) {
	const db = f.remote.store.db;
	const actor = "managed-private-fixture";
	const personalScope = `personal:${actor}`;
	db.prepare("UPDATE memory_items SET visibility='private', actor_id=? WHERE import_key=?").run(
		actor,
		entityId,
	);
	db.prepare(`INSERT INTO replication_scopes
		(scope_id,label,kind,authority_type,coordinator_id,group_id,membership_epoch,status,created_at,updated_at)
		VALUES (?,'Fixture personal grant','user','coordinator',?,?,1,'active','fixture','fixture')`).run(
		personalScope,
		COORDINATOR,
		GROUP,
	);
	db.prepare(`INSERT INTO scope_memberships (scope_id,device_id,role,status,membership_epoch,updated_at)
		VALUES (?,?,'member','active',1,'fixture')`).run(personalScope, receiver.deviceId);
	await refreshTestScopeRows(
		db,
		{ [sender.deviceId]: sender.publicKey, [receiver.deviceId]: receiver.publicKey },
		{ keysDir: senderKeys, now: new Date() },
	);
	const grant = { peerDeviceId: receiver.deviceId, actorId: actor };
	expect(personalScopeGrantStatusForPeer(db, grant).authorized).toBe(true);
	// The stored op still says shared and the grant is good, so what refuses the op is that the
	// current copy is private and filed outside the personal Space.
	const page = loadReplicationOpsForPeer(db, operationRead(sender.deviceId, null));
	if (page.reset_required) throw new Error("Expected the fixture operation");
	expect(page.ops).toHaveLength(1);
	expect(JSON.parse(page.ops[0]?.payload_json ?? "null")).toMatchObject({ visibility: "shared" });
	const [allowed, , skipped] = filterReplicationOpsForSyncWithStatus(
		db,
		page.ops,
		receiver.deviceId,
		{ localDeviceId: sender.deviceId, applyScopeFilter: true },
	);
	expect(allowed).toEqual([]);
	expect(skipped).toMatchObject({ reason: "visibility_filter", visibility: "private" });
}

async function configureOperationsScenario(
	f: Peers,
	fixture: CoordinatorFixture,
	initial: Awaited<ReturnType<typeof prepareOperations>>,
	scenario: OperationsScenario,
) {
	if (scenario === "missing drain storage")
		await fixture.sql.run("DROP TABLE coordinator_managed_transfer_drains");
	if (scenario === "rebuilt private payload") await preparePrivateCopy(f, initial);
	if (scenario === "receiver apply rolls back")
		configureReceiverFailure(f.client.db, "receiver rollback");
}

async function assertDeliveredOperation(
	deliver: () => Promise<unknown>,
	senderDone: Promise<void>,
) {
	await expect(deliver()).resolves.toMatchObject({
		result: { applied: 1 },
		permitCompleted: true,
	});
	await senderDone;
}

const COMPLETE_OPERATION_COMMANDS = [
	"receiver:acquire:200",
	"receiver:complete:200",
	"sender:acquire:200",
	"sender:complete:200",
];

const CURSOR_SCENARIOS = [
	"finalize contiguous cursor",
	"cursor write rolls back operations",
	"stale starting cursor",
	"pairing replaced after fetch",
	"missing starting cursor",
] as const;

function readAppliedCursor(f: Peers) {
	return f.client.db
		.prepare("SELECT last_applied_cursor FROM replication_cursors_v2 WHERE scope_id=?")
		.pluck()
		.get(SCOPE);
}

function configureCursorFailure(
	f: Peers,
	scenario: OperationsScenario,
	initial: Awaited<ReturnType<typeof prepareOperations>>,
) {
	if (scenario === "cursor write rolls back operations") {
		f.client.db.exec(`CREATE TEMP TRIGGER refuse_cursor BEFORE UPDATE OF last_applied_cursor
			ON replication_cursors_v2 BEGIN SELECT RAISE(IGNORE); END`);
	}
	if (scenario === "stale starting cursor") {
		setReplicationCursor(
			f.client.db,
			initial.sender.deviceId,
			{ lastApplied: initial.context.window.throughCursor },
			SCOPE,
		);
	}
	if (scenario === "missing starting cursor") {
		f.client.db.prepare("DELETE FROM replication_cursors_v2 WHERE scope_id=?").run(SCOPE);
	}
	if (scenario === "pairing replaced after fetch") {
		// Keep the same key and cursor so only the pairing lifetime identifies the stale request.
		return () => {
			expect(
				f.client.db
					.prepare(`UPDATE sync_peers SET pairing_instance_id=lower(hex(randomblob(16)))
				WHERE peer_device_id=?`)
					.run(initial.sender.deviceId).changes,
			).toBe(1);
		};
	}
}

function expectsCursorRefusal(scenario: OperationsScenario) {
	return CURSOR_SCENARIOS.some(
		(name) => name !== "finalize contiguous cursor" && name === scenario,
	);
}

function expectedRefusedCursor(scenario: OperationsScenario, through: string, baseline?: string) {
	if (scenario === "missing starting cursor") return undefined;
	if (scenario === "stale starting cursor") return through;
	return baseline;
}

async function assertCursorFailure(
	f: Peers,
	input: {
		deliver: () => Promise<unknown>;
		done: Promise<void>;
		calls: string[];
		cursor: string | undefined;
	},
) {
	await expect(input.deliver()).rejects.toThrow();
	await input.done;
	expect(input.calls.toSorted()).toEqual(COMPLETE_OPERATION_COMMANDS);
	expect(f.client.db.prepare("SELECT id FROM memory_items WHERE scope_id=?").all(SCOPE)).toEqual(
		[],
	);
	expect(
		f.client.db.prepare("SELECT op_id FROM replication_ops WHERE scope_id=?").all(SCOPE),
	).toEqual([]);
	expect(readAppliedCursor(f)).toBe(input.cursor);
}

function listenForOperations(
	f: Peers,
	data: Awaited<ReturnType<typeof prepareOperations>>,
	readPlan: (
		deviceId: string,
		target: string,
	) => Promise<
		import("../../core/src/managed-operation-peer-http.js").ManagedOperationPublisherPlan | null
	>,
) {
	return createGuardedSyncServer({
		directNoise: {
			storeFactory: f.remote.storeFactory,
			keysDir: data.senderKeys,
			managedOperations: { enabled: true, loadPlan: readPlan },
		},
	})({}, () => {
		throw new Error("Legacy fallback on the managed operations listener");
	});
}

async function deliverOperationSequence(input: {
	deliver: () => Promise<unknown>;
	firstDone: Promise<void>;
	calls: string[];
	afterUpsert: () => void;
	nextWindow?: () => Promise<void>;
}) {
	await assertDeliveredOperation(input.deliver, input.firstDone);
	expect(input.calls.toSorted()).toEqual(COMPLETE_OPERATION_COMMANDS);
	input.afterUpsert();
	await input.nextWindow?.();
}

function operationPermission(
	f: Peers,
	fixture: CoordinatorFixture,
	{ sender, receiver, senderKeys }: Awaited<ReturnType<typeof prepareOperations>>,
	current: () => {
		context: ManagedTransferContext;
		senderDone: ReturnType<typeof Promise.withResolvers<void>>;
	},
	calls: string[],
	beforeReceiverApply?: () => void,
) {
	const coordinator = createCoordinatorApp({
		managedTransfers: { enabled: true, coordinatorId: COORDINATOR },
		runtime: { adminSecret: () => null, now: () => new Date().toISOString() },
		requestVerifier: (request) =>
			verifySignature({ ...request, bodyBytes: Buffer.from(request.bodyBytes) }),
		storeFactory: fixture.storeFactory,
	});
	return (role: "sender" | "receiver") => {
		const { context, senderDone } = current();
		return {
			enabled: true as const,
			permission: {
				config: {
					syncCoordinatorUrl: COORDINATOR,
					syncCoordinatorGroups: [GROUP],
					syncCoordinatorTimeoutS: COORDINATOR_TIMEOUT_S,
				},
				context,
				device: role === "sender" ? sender : receiver,
				keysDir: role === "sender" ? senderKeys : f.remote.peerKeysDir,
				endpointPath: MANAGED_TRANSFER_PERMISSION_PATH,
				readRevisionFloor: () => context.authorityRevision,
				fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
					const response = await coordinator.fetch(new Request(input, init));
					const action = JSON.parse(String(init?.body)).permit?.action;
					calls.push(`${role}:${action}:${response.status}`);
					if (role === "receiver" && action === "acquire" && response.ok) beforeReceiverApply?.();
					if (role === "sender" && action === "complete")
						await recordSenderCommand(response, init, {
							continuation: false,
							observed: { continuation: undefined },
							completion: senderDone,
						});
					return response;
				},
			},
		};
	};
}

async function exerciseOperations(
	f: Peers,
	fixture: CoordinatorFixture,
	scenario: OperationsScenario,
) {
	const finalizeCursor = CURSOR_SCENARIOS.some((name) => name === scenario);
	const filteredBaseline =
		scenario === "upsert then delete from filtered baseline" || finalizeCursor;
	const initial = await prepareOperations(
		f,
		fixture,
		filteredBaseline ? { filteredBaseline: true } : {},
	);
	const { sender, receiver } = initial;
	let context = initial.context;
	await configureOperationsScenario(f, fixture, initial, scenario);
	const beforeReceiverApply = configureCursorFailure(f, scenario, initial);
	let senderDone = Promise.withResolvers<void>();
	void senderDone.promise.catch(() => {});
	const calls: string[] = [];
	const boundary = operationPermission(
		f,
		fixture,
		initial,
		() => ({ context, senderDone }),
		calls,
		beforeReceiverApply,
	);
	const server = listenForOperations(f, initial, async (deviceId, target) => {
		if (
			scenario === "missing plan" ||
			deviceId !== receiver.deviceId ||
			target !== managedOperationTarget(context)
		)
			return null;
		const baseline = getSyncResetState(f.remote.store.db, SCOPE).baseline_cursor;
		return {
			boundary: boundary("sender"),
			read: {
				...operationRead(sender.deviceId, context.window.afterCursor, baseline),
				generation: scenario === "sender reset required" ? 1 : 2,
			},
		};
	});
	const listening = once(server, "listening");
	server.listen(0, "127.0.0.1");
	await listening;
	try {
		const port = (server.address() as AddressInfo).port;
		const endpoint = {
			db: f.client.db,
			host: "127.0.0.1",
			port,
			localDeviceId: receiver.deviceId,
			peerDeviceId: sender.deviceId,
			expectedPin: sender.publicKey,
			keysDir: f.remote.peerKeysDir,
		};
		const execute = await assertLegacyOperationsOff(endpoint);
		expect(calls).toEqual([]);
		const deliver = () =>
			pullManagedDirectOperations(
				endpoint,
				boundary("receiver"),
				f.client.scanner,
				finalizeCursor ? { finalizeCursor: true } : undefined,
			);
		if (expectsCursorRefusal(scenario)) {
			await assertCursorFailure(f, {
				deliver,
				done: senderDone.promise,
				calls,
				cursor: expectedRefusedCursor(
					scenario,
					context.window.throughCursor,
					initial.baseline?.cursor,
				),
			});
			initial.baseline?.assertExclusion();
			return;
		}
		if (scenario === "complete" || scenario === "upsert then delete" || filteredBaseline) {
			await deliverOperationSequence({
				deliver,
				firstDone: senderDone.promise,
				calls,
				afterUpsert: () => {
					if (finalizeCursor) expect(readAppliedCursor(f)).toBe(context.window.throughCursor);
				},
				nextWindow:
					scenario === "complete"
						? undefined
						: async () => {
								context = await prepareDeleteWindow(f, fixture, context, initial.entityId);
								senderDone = Promise.withResolvers<void>();
								void senderDone.promise.catch(() => {});
								await assertDeliveredOperation(deliver, senderDone.promise);
							},
			});
			initial.baseline?.assertExclusion();
		} else
			await assertOperationRefusal(scenario, {
				deliver,
				execute,
				context,
				senderDone: senderDone.promise,
				calls,
			});
		await assertOperationState(
			f,
			fixture,
			scenario,
			finalizeCursor ? context.window.throughCursor : initial.baseline?.cursor,
		);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}

async function assertOperationRefusal(
	scenario: Exclude<
		OperationsScenario,
		| "complete"
		| "upsert then delete"
		| "upsert then delete from filtered baseline"
		| (typeof CURSOR_SCENARIOS)[number]
	>,
	input: {
		deliver: () => Promise<unknown>;
		execute: ReturnType<typeof createPeerHttpExecutor>;
		context: ManagedTransferContext;
		senderDone: Promise<void>;
		calls: string[];
	},
) {
	if (scenario === "sender reset required") {
		const target = managedOperationTarget(input.context);
		expect(
			await input.execute("GET", `${DIRECT_NOISE_LOGICAL_ORIGIN}${target}`, {
				headers: { "x-codemem-managed-operation-nonce": "a".repeat(32) },
			}),
		).toEqual([409, null]);
	} else await expect(input.deliver()).rejects.toThrow();
	if (scenario !== "missing plan" && scenario !== "missing drain storage") await input.senderDone;
	const senderOnly = ["sender:acquire:200", "sender:complete:200"];
	expect(input.calls.toSorted()).toEqual(
		{
			"missing drain storage": ["sender:acquire:503"],
			"missing plan": [],
			"rebuilt private payload": senderOnly,
			"sender reset required": senderOnly,
			"receiver apply rolls back": ["receiver:acquire:200", "receiver:complete:200", ...senderOnly],
		}[scenario],
	);
}

async function assertLegacyOperationsOff(
	endpoint: Parameters<typeof directNoiseConnectionFactory>[0],
) {
	expect((await fetch(`http://127.0.0.1:${endpoint.port}/v1/ops`)).status).toBe(404);
	const request = createPeerHttpExecutor({ factory: directNoiseConnectionFactory(endpoint) });
	expect(await request("GET", `${DIRECT_NOISE_LOGICAL_ORIGIN}/v1/ops`)).toEqual([404, null]);
	return request;
}

async function assertOperationState(
	f: Peers,
	fixture: CoordinatorFixture,
	scenario: OperationsScenario,
	baselineCursor?: string,
) {
	const deleted =
		scenario === "upsert then delete" ||
		scenario === "upsert then delete from filtered baseline" ||
		scenario === "finalize contiguous cursor";
	const delivered = scenario === "complete" || deleted;
	const senderOnly = scenario === "rebuilt private payload" || scenario === "sender reset required";
	const bothCompleted = delivered || scenario === "receiver apply rolls back";
	if (!delivered) {
		expect(
			f.client.db.prepare("SELECT op_id FROM replication_ops WHERE scope_id=?").all(SCOPE),
		).toEqual([]);
	}
	expect(
		f.client.db.prepare("SELECT title, active FROM memory_items WHERE scope_id=?").all(SCOPE),
	).toEqual(
		delivered
			? [{ title: "managed-operations-fixture", active: Number(scenario === "complete") }]
			: [],
	);
	// A delivered upsert keeps its statement, and a delete removes it with no statement of its own.
	expect(keptStatements(f.client.db)).toBe(Number(scenario === "complete"));
	expect(
		f.client.db
			.prepare("SELECT last_applied_cursor FROM replication_cursors_v2 WHERE scope_id=?")
			.all(SCOPE),
	).toEqual(baselineCursor ? [{ last_applied_cursor: baselineCursor }] : []);
	expect(await fixture.readPermits()).toEqual(
		["receiver", "sender"].flatMap((requester) =>
			Array.from(
				{
					length: deleted ? 2 : Number(bothCompleted || (senderOnly && requester === "sender")),
				},
				() => ({
					requester,
					completed: 1,
				}),
			),
		),
	);
}

it.each(
	(["SQLite", "native D1"] as const).flatMap((engine) =>
		(
			[
				"complete",
				"upsert then delete",
				"upsert then delete from filtered baseline",
				...CURSOR_SCENARIOS,
				"missing plan",
				"missing drain storage",
				"rebuilt private payload",
				"sender reset required",
				"receiver apply rolls back",
			] as const
		).map((scenario) => [engine, scenario] as const),
	),
)("%s scoped incremental Noise delivery: %s", (engine, scenario) =>
	withCoordinatorFixture(engine, (f, fixture) => exerciseOperations(f, fixture, scenario)),
);
