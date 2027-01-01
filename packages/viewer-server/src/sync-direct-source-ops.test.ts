import "../../core/src/exchange-off-test-fixtures.js";
import { dirname, join } from "node:path";
import {
	connect,
	DEFAULT_SYNC_SCOPE_ID,
	fingerprintPublicKey,
	getReplicationCursor,
	getSyncResetState,
	LOCAL_SYNC_CAPABILITY,
	LOCAL_SYNC_FEATURES,
	recordAccessCleanupOp,
	recordReplicationOp,
	setReplicationCursor,
	setSyncResetState,
} from "@codemem/core";
import { afterEach, expect, it, vi } from "vitest";
import {
	LEGACY_SOURCE_GENERATION_PARAM,
	setLegacySourceGenerationQuery,
} from "../../core/src/legacy-source-generation-wire.js";
import type { LegacySourceHistoryEntry } from "../../core/src/legacy-source-history.js";
import {
	installAuthoritativeLegacySourceHistory,
	LEGACY_SOURCE_HISTORY_SCHEMA_SQL,
} from "../../core/src/legacy-source-history-store.js";
import { LEGACY_SOURCE_RECEIPT_FIELD } from "../../core/src/legacy-source-receipt.js";
import { confirmedOwnSender } from "../../core/src/memory-author-test-fixtures.js";
import { recordCopyCreatedHere } from "../../core/src/memory-copy-provenance.js";
import {
	ensureMemorySourceIdentitySchema,
	verifyAuthenticatedMemorySource,
} from "../../core/src/memory-source-identity.js";
import { readPairingInstanceId } from "../../core/src/pairing-instance.js";
import { recordProjectBoundaryMigration } from "../../core/src/project-boundary-migration-records.js";
import { refreshTestScopeRows } from "../../core/src/scope-membership-cache-test-fixtures.js";
import { SecretScanner } from "../../core/src/secret-scanner.js";
import { fetchAllSnapshotPages } from "../../core/src/sync-bootstrap.js";
import { syncDirectPeerPush, syncScopedPeerPull } from "../../core/src/sync-pass.js";
import { ensureSyncTransferActivitySchema } from "../../core/src/sync-transfer-activity.js";
import { failUnappliedRecording, insertTestSession } from "../../core/src/test-utils.js";
import type { ReplicationOp } from "../../core/src/types.js";
import { takeLookupsWithoutKeysDir } from "./signing-key-watch-test-fixtures.js";
import { createSyncApp } from "./sync-app.js";
import {
	channelStore,
	ORIGIN,
	SCOPE,
	signedRequest,
} from "./sync-channel-dispatch-test-fixtures.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("../../core/src/coordinator-settings.js", () => ({ coordinatorGap: () => null }));

vi.mock("../../core/src/writer-statement.js", async (original) => {
	const { watchSigningKeys } = await import("./signing-key-watch-test-fixtures.js");
	return watchSigningKeys(await original());
});
afterEach(() => expect(takeLookupsWithoutKeysDir()).toBe(0));

// These tests cover the plaintext sync protocol, so they run with direct Noise off.
vi.mock("../../core/src/sync-transport-policy.js", async (original) => ({
	...(await original<typeof import("../../core/src/sync-transport-policy.js")>()),
	DIRECT_NOISE_ACTIVE: false,
}));

const otherScope = "other-direct-scope";
const time = "2026-11-27T12:00:00.000Z";
const cursor = "2026-01-01T00:00:00.000Z|before";
const generationField = LEGACY_SOURCE_GENERATION_PARAM;
const selected = new Set([SCOPE]);
type Db = ReturnType<typeof connect>;
const cleanups: (() => void)[] = [];

afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
	vi.unstubAllEnvs();
});

function install(db: Db, entries: LegacySourceHistoryEntry[] = []) {
	const request = { groupId: "fixture-group", sourceScopeId: SCOPE, nonce: "fixture-history" };
	db.exec(LEGACY_SOURCE_HISTORY_SCHEMA_SQL);
	installAuthoritativeLegacySourceHistory(
		db,
		{
			...request,
			request_nonce: request.nonce,
			version: 2,
			complete: true,
			sourceGeneration: entries.length,
			entries,
		},
		request,
	);
}

function attempt(
	state: LegacySourceHistoryEntry["state"],
	author: string,
): LegacySourceHistoryEntry {
	return {
		key: {
			groupId: "fixture-group",
			sourceScopeId: SCOPE,
			destinationScopeId: "fixture-boundary",
			attemptId: "fixture-attempt",
			assignmentId: "fixture-assignment",
		},
		sourceGeneration: 1,
		state,
		initiatorDeviceId: author,
		initiatorKeyId: "a".repeat(64),
		participantDeviceIds: [author],
	};
}

async function fixture({ opted = true, snapshots = false, posts = false } = {}) {
	const f = await channelStore();
	cleanups.push(f.cleanup);
	const peerDbPath = join(dirname(f.peerKeysDir), "peer.sqlite");
	const client = connect(peerDbPath);
	cleanups.push(() => client.close());
	const keys = { [f.localDeviceId]: f.localPublicKey, [f.peerDeviceId]: f.peerPublicKey };
	const pinnedFingerprint = fingerprintPublicKey(f.localPublicKey);
	client
		.prepare(
			"INSERT INTO sync_peers(peer_device_id,pinned_fingerprint,public_key,created_at) VALUES (?,?,?,?)",
		)
		.run(f.localDeviceId, pinnedFingerprint, f.localPublicKey, time);
	for (const db of [client, f.store.db]) {
		for (const scope of [SCOPE, otherScope]) {
			db.prepare(`INSERT OR IGNORE INTO replication_scopes
				(scope_id,label,kind,authority_type,coordinator_id,group_id,membership_epoch,status,created_at,updated_at)
				VALUES (?,?,'team','coordinator','fixture-coordinator','fixture-group',1,'active',?,?)`).run(
				scope,
				scope,
				time,
				time,
			);
			for (const deviceId of [f.localDeviceId, f.peerDeviceId])
				db.prepare(`INSERT OR IGNORE INTO scope_memberships
					(scope_id,device_id,role,status,membership_epoch,updated_at)
					VALUES (?,?,'member','active',1,?)`).run(scope, deviceId, time);
		}
		await refreshTestScopeRows(db, keys);
		install(db);
	}
	for (const scope of [SCOPE, otherScope])
		setReplicationCursor(client, f.localDeviceId, { lastApplied: cursor }, scope);
	const app = createSyncApp({
		storeFactory: f.storeFactory,
		legacySourceOpsScopeIds: opted ? selected : undefined,
		legacySourceSnapshotScopeIds: snapshots ? selected : undefined,
		legacySourcePostScopeIds: posts ? selected : undefined,
	});
	return { ...f, app, client, peerDbPath, pinnedFingerprint };
}

const snapshotCursor = `${time}|snapshot-boundary`;

function stageSnapshot(f: Fixture) {
	const boundary = {
		generation: 2,
		snapshot_id: "fixture-snapshot",
		baseline_cursor: snapshotCursor,
	};
	setSyncResetState(f.store.db, boundary, SCOPE);
	f.client
		.prepare("UPDATE replication_cursors_v2 SET last_applied_cursor = NULL WHERE scope_id = ?")
		.run(SCOPE);
	return {
		...boundary,
		scope_id: SCOPE,
		retained_floor_cursor: null,
		reset_required: true as const,
		reason: "generation_mismatch" as const,
	};
}

function snapshots(f: Fixture, overrides: Partial<PullOptions> = {}) {
	return pull(f, SCOPE, { legacySourceSnapshotScopeIds: selected, ...overrides });
}

it.each([false, true])(
	"applies a matching signed snapshot and cursor (merge %s)",
	async (merge) => {
		const f = await fixture({ snapshots: true });
		stageSnapshot(f);
		const key = addOp(f, "snapshot-current");
		if (merge) {
			const session = insertTestSession(f.client);
			f.client
				.prepare(`INSERT INTO memory_items(session_id,kind,title,body_text,created_at,updated_at,scope_id,import_key,visibility)
			VALUES (?,'discovery','Old title','Old body',?,?,?,'existing-copy','shared')`)
				.run(session, time, time, SCOPE);
		}
		expect(await snapshots(f)).toMatchObject({ ok: true, opsIn: 1, bootstrapped: true });
		expect(
			f.client.prepare("SELECT scope_id FROM memory_items WHERE import_key = ?").get(key),
		).toEqual({ scope_id: SCOPE });
		expect(
			f.client
				.prepare("SELECT count(*) FROM memory_items WHERE import_key = 'existing-copy'")
				.pluck()
				.get(),
		).toBe(merge ? 1 : 0);
		expect(getReplicationCursor(f.client, f.localDeviceId, SCOPE)[0]).toBe(snapshotCursor);
		expect(getSyncResetState(f.client, SCOPE)).toMatchObject({
			generation: 2,
			snapshot_id: "fixture-snapshot",
		});
	},
);

it("signs the same selected generation on every page and checks each echo", async () => {
	const f = await fixture({ snapshots: true });
	const reset = stageSnapshot(f);
	const first = addOp(f, "page-one", SCOPE, f.localDeviceId, 1);
	const second = addOp(f, "page-two", SCOPE, f.localDeviceId, 2);
	const pages: Array<{ token: string | null; generation: string | null }> = [];
	const result = await fetchAllSnapshotPages(ORIGIN, reset, f.peerDeviceId, {
		pageSize: 1,
		recipientId: f.localDeviceId,
		keysDir: f.peerKeysDir,
		dbPath: f.peerDbPath,
		legacySourceSnapshot: { admission: { sourceScopeId: SCOPE, generation: 0 } },
		requestExecutor: async (method, url, options) => {
			const query = new URL(url).searchParams;
			pages.push({ token: query.get("page_token"), generation: query.get(generationField) });
			const response = await f.app.request(url, { method, headers: options?.headers });
			expect(response.status).toBe(200);
			const payload = await response.json();
			expect(payload).toMatchObject({ scope_id: SCOPE, [generationField]: 0 });
			return [response.status, payload];
		},
	});
	expect(pages).toEqual([
		{ token: null, generation: "0" },
		{ token: expect.any(String), generation: "0" },
	]);
	expect(result.items.map(({ entity_id }) => entity_id)).toEqual([first, second]);
	expect(getReplicationCursor(f.client, f.localDeviceId, SCOPE)[0]).toBeNull();
});

it.each([
	{ [generationField]: undefined },
	{ [generationField]: 1 },
	{ scope_id: otherScope },
	{ has_more: true, next_page_token: null },
])("rejects a later page with an invalid echo or continuation %o", async (change) => {
	const f = await fixture({ snapshots: true });
	const reset = stageSnapshot(f);
	addOp(f, "page-one", SCOPE, f.localDeviceId, 1);
	addOp(f, "page-two", SCOPE, f.localDeviceId, 2);
	let pages = 0;
	await expect(
		fetchAllSnapshotPages(ORIGIN, reset, f.peerDeviceId, {
			pageSize: 1,
			recipientId: f.localDeviceId,
			keysDir: f.peerKeysDir,
			dbPath: f.peerDbPath,
			legacySourceSnapshot: { admission: { sourceScopeId: SCOPE, generation: 0 } },
			requestExecutor: async (method, url, options) => {
				const response = await f.app.request(url, { method, headers: options?.headers });
				expect(response.status).toBe(200);
				const payload = await response.json();
				return [response.status, ++pages === 2 ? { ...payload, ...change } : payload];
			},
		}),
	).rejects.toThrow(/transfer_paused|snapshot_page_incomplete/u);
	expect(pages).toBe(2);
	expect(getReplicationCursor(f.client, f.localDeviceId, SCOPE)[0]).toBeNull();
	expect(f.client.prepare("SELECT count(*) FROM memory_items").pluck().get()).toBe(0);
});

it("rejects the original signed generation when the viewer pauses between pages", async () => {
	const f = await fixture({ snapshots: true });
	const reset = stageSnapshot(f);
	addOp(f, "page-one", SCOPE, f.localDeviceId, 1);
	addOp(f, "page-two", SCOPE, f.localDeviceId, 2);
	const statuses: number[] = [];
	await expect(
		fetchAllSnapshotPages(ORIGIN, reset, f.peerDeviceId, {
			pageSize: 1,
			recipientId: f.localDeviceId,
			keysDir: f.peerKeysDir,
			dbPath: f.peerDbPath,
			legacySourceSnapshot: { admission: { sourceScopeId: SCOPE, generation: 0 } },
			requestExecutor: async (method, url, options) => {
				expect(new URL(url).searchParams.get(generationField)).toBe("0");
				const response = await f.app.request(url, { method, headers: options?.headers });
				statuses.push(response.status);
				if (statuses.length === 1) install(f.store.db, [attempt("prepared", f.localDeviceId)]);
				return [response.status, await response.json()];
			},
		}),
	).rejects.toThrow("transfer_paused");
	expect(statuses).toEqual([200, 503]);
	expect(getReplicationCursor(f.client, f.localDeviceId, SCOPE)[0]).toBeNull();
});

it("does not apply or reset progress when a snapshot arrives after a local source pause", async () => {
	const f = await fixture({ snapshots: true });
	stageSnapshot(f);
	addOp(f, "late-snapshot");
	const before = getSyncResetState(f.client, SCOPE);
	expect(
		await snapshots(f, {
			requestExecutor: async (method, url, options) => {
				const response = await f.app.request(url, { method, headers: options?.headers });
				expect(response.status).toBe(200);
				const payload = await response.json();
				expect(payload).toMatchObject({ [generationField]: 0 });
				install(f.client, [attempt("prepared", f.localDeviceId)]);
				return [response.status, payload];
			},
		}),
	).toMatchObject({ paused: true, opsIn: 0 });
	expect(getReplicationCursor(f.client, f.localDeviceId, SCOPE)[0]).toBeNull();
	expect(getSyncResetState(f.client, SCOPE)).toEqual(before);
	expect(f.client.prepare("SELECT count(*) FROM memory_items").pluck().get()).toBe(0);
	for (const db of [f.client, f.store.db]) install(db, [attempt("cancelled", f.localDeviceId)]);
	expect(await snapshots(f)).toMatchObject({ ok: true, bootstrapped: true, opsIn: 1 });
	expect(getReplicationCursor(f.client, f.localDeviceId, SCOPE)[0]).toBe(snapshotCursor);
});

it("rejects missing, stale, and unbound snapshot generations without returning an empty final page", async () => {
	const f = await fixture({ snapshots: true });
	const reset = stageSnapshot(f);
	const query = new URLSearchParams({
		scope_id: SCOPE,
		generation: String(reset.generation),
		snapshot_id: reset.snapshot_id,
		baseline_cursor: snapshotCursor,
	});
	for (const value of [undefined, "1"]) {
		if (value !== undefined) query.set(generationField, value);
		const req = signedRequest(f, { target: `/v1/snapshot?${query}` });
		expect((await f.app.request(req.url, { headers: req.headers })).status).toBe(503);
	}
	query.set(generationField, "0");
	const signed = signedRequest(f, { target: `/v1/snapshot?${query}` });
	const tampered = new URL(signed.url);
	tampered.searchParams.set(generationField, "1");
	expect((await f.app.request(tampered, { headers: signed.headers })).status).toBe(401);
	install(f.store.db, [attempt("prepared", f.localDeviceId)]);
	const held = await f.app.request(signed.url, { headers: signed.headers });
	expect(held.status).toBe(503);
	expect(await held.json()).toEqual({ error: "transfer_paused", scope_id: SCOPE });
});

it("leaves the ordinary v1 snapshot query, page and apply unchanged", async () => {
	const f = await fixture({ opted: false });
	stageSnapshot(f);
	addOp(f, "ordinary-snapshot");
	for (const db of [f.client, f.store.db]) install(db, [attempt("prepared", f.localDeviceId)]);
	expect(
		await pull(f, SCOPE, {
			legacySourceOpsScopeIds: undefined,
			requestExecutor: async (method, url, options) => {
				expect(new URL(url).searchParams.has(generationField)).toBe(false);
				const response = await f.app.request(url, { method, headers: options?.headers });
				const payload = await response.json();
				expect(payload).not.toHaveProperty(generationField);
				return [response.status, payload];
			},
		}),
	).toMatchObject({ ok: true, bootstrapped: true, opsIn: 1 });
	expect(getReplicationCursor(f.client, f.localDeviceId, SCOPE)[0]).toBe(snapshotCursor);
});

it.each([false, true])(
	"does not serve a fenced scope on the unpaired read path (snapshot enabled %s)",
	async (snapshots) => {
		const f = await fixture({ opted: !snapshots, snapshots });
		const path = snapshots ? "/v1/ops" : "/v1/snapshot";
		for (const generation of [undefined, 0]) {
			const request = signedRequest(f, {
				target: target(f, SCOPE, generation).replace("/v1/ops", path),
			});
			expect((await f.app.request(request.url, { headers: request.headers })).status).toBe(503);
		}
	},
);

type Fixture = Awaited<ReturnType<typeof fixture>>;

function target(f: Fixture, scopeId = SCOPE, generation?: number) {
	const boundary = getSyncResetState(f.store.db, scopeId);
	const query = new URLSearchParams({
		scope_id: scopeId,
		since: cursor,
		generation: String(boundary.generation),
		snapshot_id: boundary.snapshot_id,
	});
	if (boundary.baseline_cursor) query.set("baseline_cursor", boundary.baseline_cursor);
	if (generation !== undefined)
		setLegacySourceGenerationQuery(query, { sourceScopeId: scopeId, generation });
	return `/v1/ops?${query}`;
}

function addOp(
	f: Fixture,
	opId: string,
	scopeId = SCOPE,
	author = f.localDeviceId,
	namespaceId = 1,
	db = f.store.db,
	body = "Fixture body",
) {
	const deviceId = db === f.client ? f.peerDeviceId : f.localDeviceId;
	const key = `memory-source-v1:${Buffer.from(author).toString("base64url")}:00000000-0000-4000-8000-${String(namespaceId).padStart(12, "0")}`;
	ensureMemorySourceIdentitySchema(db);
	db.transaction(() => {
		verifyAuthenticatedMemorySource(db, { entityId: key, verifiedPeerDeviceId: author });
		const session = insertTestSession(db);
		const { lastInsertRowid } = db
			.prepare(
				`INSERT INTO memory_items(session_id,kind,title,body_text,created_at,updated_at,scope_id,import_key,origin_device_id,visibility,rev)
			 VALUES (?,'discovery','Fixture title',?,?,?,?,?,?,'shared',1)`,
			)
			.run(session, body, time, time, scopeId, key, author);
		recordReplicationOp(db, {
			memoryId: Number(lastInsertRowid),
			deviceId,
			scopeId,
			opId,
			opType: "upsert",
			createdAt: time,
		});
	})();
	return key;
}

function outboundOp(f: Fixture, id: string): ReplicationOp {
	const op = f.client
		.prepare<[string], ReplicationOp>("SELECT * FROM replication_ops WHERE op_id = ?")
		.get(id);
	if (!op) throw new Error(`missing fixture op ${id}`);
	return op;
}

function postOp(f: Fixture, id: string, scopeId = SCOPE, namespaceId = 1) {
	return addOp(f, id, scopeId, f.peerDeviceId, namespaceId, f.client);
}

/** A selected op whose memory this device created, so it is sent with a statement. */
function writtenPostOp(f: Fixture, id: string, body?: string) {
	addOp(f, id, SCOPE, f.peerDeviceId, 1, f.client, body);
	const copy = f.client.prepare("SELECT MAX(id) FROM memory_items").pluck().get() as number;
	f.client.transaction(() => {
		recordCopyCreatedHere(f.client, copy);
		f.client
			.prepare("UPDATE memory_items SET metadata_json = ? WHERE id = ?")
			.run(JSON.stringify({ clock_device_id: f.peerDeviceId }), copy);
	})();
}

/** The statement on each pushed request, with the first request refused when asked. */
async function pushedStatements(f: Fixture, refuseFirst: boolean) {
	const sent: unknown[] = [];
	const execute = executeViewerPost(f);
	await pushDirect(f, {
		requestExecutor: async (method, url, options) => {
			if (method !== "POST") return execute(method, url, options);
			const body = options?.body as { ops: { author_statement?: unknown }[] } | undefined;
			sent.push(body?.ops[0]?.author_statement);
			if (refuseFirst && sent.length === 1) return [413, { error: "payload_too_large" }];
			return execute(method, url, options);
		},
	});
	return sent;
}

it("leaves the statement out of a push that has no room for it", async () => {
	const f = await fixture({ posts: true });
	writtenPostOp(f, "large-post", "x".repeat(1_048_576 - 5_000));

	expect(await pushedStatements(f, false)).toEqual([undefined]);
});

it("names in a push body only the features a peer reads there", async () => {
	const f = await fixture({ posts: true });
	writtenPostOp(f, "features");
	const named: unknown[] = [];
	const execute = executeViewerPost(f);
	await pushDirect(f, {
		requestExecutor: async (method, url, options) => {
			const body = options?.body as { sync_features?: string[] } | undefined;
			if (method === "POST") named.push(...(body?.sync_features ?? []));
			return execute(method, url, options);
		},
	});

	expect(named).toContain("project_boundary_migration_v1");
	expect(named).not.toContain("author_statement_v1");
});

it("pushes one op again without its statement once the peer finds it too large", async () => {
	const f = await fixture({ posts: true });
	writtenPostOp(f, "refused-once");

	expect(await pushedStatements(f, true)).toEqual([expect.any(Object), undefined]);
	expect(sendReceipts(f)).toEqual(["refused-once"]);
});

function viewerCopies(f: Fixture, key: string) {
	return f.store.db
		.prepare("SELECT scope_id FROM memory_items WHERE import_key = ? ORDER BY scope_id")
		.pluck()
		.all(key);
}

function sendReceipts(f: Fixture) {
	ensureSyncTransferActivitySchema(f.client);
	return f.client
		.prepare(
			"SELECT transfer_id FROM sync_transfer_receipts WHERE direction = 'send' ORDER BY transfer_id",
		)
		.pluck()
		.all();
}

function signedPost(f: Fixture, body: Record<string, unknown>, sentBody = body) {
	const request = signedRequest(f, {
		method: "POST",
		target: "/v1/ops",
		bodyBytes: Buffer.from(JSON.stringify(body)),
	});
	return f.app.request(request.url, {
		method: "POST",
		headers: request.headers,
		body: JSON.stringify(sentBody),
	});
}

type DirectPushOptions = Parameters<typeof syncDirectPeerPush>[2];

function executeViewerPost(f: Fixture): DirectPushOptions["requestExecutor"] {
	return async (method, url, options) => {
		const target = new URL(url).pathname;
		expect(target).toBe(method === "POST" ? "/v1/ops" : "/v1/status");
		const response = await f.app.request(url, {
			method,
			headers: options?.headers,
			body: options?.bodyBytes ? Buffer.from(options.bodyBytes).toString("utf8") : undefined,
		});
		return [response.status, await response.json()];
	};
}

function pushDirect(f: Fixture, overrides: Partial<DirectPushOptions> = {}) {
	return syncDirectPeerPush(f.client, f.localDeviceId, {
		baseUrl: ORIGIN,
		keysDir: f.peerKeysDir,
		dbPath: f.peerDbPath,
		scanner: new SecretScanner(),
		legacySourcePostScopeIds: selected,
		requestExecutor: executeViewerPost(f),
		...overrides,
	});
}

it("pairs a selected signed POST and its exact acknowledgement without running GET ops", async () => {
	const f = await fixture({ posts: true });
	const key = postOp(f, "current-post");
	const execute = executeViewerPost(f);
	const requestExecutor: DirectPushOptions["requestExecutor"] = async (method, url, options) => {
		const [status, reply] = await execute(method, url, options);
		if (method === "POST") {
			expect(options?.body).toMatchObject({ scope_id: SCOPE, [generationField]: 0 });
			expect(reply).toMatchObject({ scope_id: SCOPE, [generationField]: 0, applied: 1 });
		}
		return [status, reply];
	};
	const before = getReplicationCursor(f.client, f.localDeviceId)[0];
	const result = await pushDirect(f, { requestExecutor });
	expect(result.outboundOps.map((op) => op.op_id)).toEqual(["current-post"]);
	expect(result.lastAcked).toBe(`${time}|current-post`);
	expect(getReplicationCursor(f.client, f.localDeviceId)).toEqual([before, result.lastAcked]);
	expect(sendReceipts(f)).toEqual(["current-post"]);
	expect(viewerCopies(f, key)).toEqual([SCOPE]);
});

it("verifies the signed body and refuses missing, stale, unscoped or mismatched POST admissions", async () => {
	const f = await fixture({ posts: true });
	const key = postOp(f, "refused-post");
	const body = { ops: [outboundOp(f, "refused-post")], sync_capability: LOCAL_SYNC_CAPABILITY };
	const current = { ...body, scope_id: SCOPE, [generationField]: 0 };
	for (const malformed of [
		{ ...body, scope_id: SCOPE },
		{ ...body, [generationField]: 0 },
		{ ...current, [generationField]: 1 },
		{ ...current, [generationField]: "0" },
		{ ...current, scope_id: otherScope },
		{ ...current, ops: [{ ...body.ops[0], scope_id: otherScope }] },
		body,
	]) {
		expect((await signedPost(f, malformed)).status).toBe(503);
		expect(viewerCopies(f, key)).toEqual([]);
	}
	expect((await signedPost(f, current, { ...current, [generationField]: 1 })).status).toBe(401);
	expect(viewerCopies(f, key)).toEqual([]);
});

function selectedCleanupPost(f: Fixture) {
	const key = addOp(f, "before-cleanup", SCOPE, f.peerDeviceId);
	const id = recordAccessCleanupOp(f.client, {
		importKey: key,
		deviceId: f.peerDeviceId,
		cleanupScopeId: SCOPE,
		clockRev: 2,
		clockUpdatedAt: time,
		createdAt: time,
		opId: "current-cleanup",
	});
	const op = outboundOp(f, id);
	expect(op.scope_id).toBe(DEFAULT_SYNC_SCOPE_ID);
	return {
		key,
		op,
		body: {
			scope_id: SCOPE,
			[generationField]: 0,
			sync_capability: LOCAL_SYNC_CAPABILITY,
			ops: [op],
		},
	};
}

it("applies a producer cleanup on the selected signed POST with a current generation", async () => {
	const f = await fixture({ posts: true });
	const { body, key } = selectedCleanupPost(f);
	expect(viewerCopies(f, key)).toEqual([SCOPE]);

	const response = await signedPost(f, body);
	const payload = await response.json();
	expect(response.status, JSON.stringify(payload)).toBe(200);
	expect(payload).toMatchObject({ scope_id: SCOPE, [generationField]: 0, applied: 1 });
	expect(viewerCopies(f, key)).toEqual([]);
});

it("keeps selected POST cleanup bound to its payload scope, generation, and source authorization", async () => {
	const f = await fixture({ posts: true });
	const { body, key, op } = selectedCleanupPost(f);
	for (const refused of [
		{ ...body, [generationField]: 1 },
		{ ...body, ops: [{ ...op, payload_json: JSON.stringify({ cleanup_scope_id: otherScope }) }] },
		{ ...body, ops: [{ ...op, payload_json: JSON.stringify({ scope_id: SCOPE }) }] },
		{
			...body,
			ops: [
				{ ...op, payload_json: JSON.stringify({ cleanup_scope_id: SCOPE, scope_id: otherScope }) },
			],
		},
		{ ...body, ops: [{ ...op, scope_id: otherScope }] },
		{ ...body, ops: [{ ...op, op_type: "delete" }] },
		{ ...body, ops: [{ ...op, entity_type: "session" }] },
	]) {
		const response = await signedPost(f, refused);
		expect(response.status).toBe(503);
		expect(viewerCopies(f, key)).toEqual([SCOPE]);
	}
	f.store.db
		.prepare("DELETE FROM scope_memberships WHERE scope_id = ? AND device_id = ?")
		.run(SCOPE, f.peerDeviceId);
	const response = await signedPost(f, body);
	expect(response.status).toBe(409);
	expect(viewerCopies(f, key)).toEqual([SCOPE]);
});

it.each(["wrong echo", "local pause", "remote pause"])(
	"keeps send progress when a selected POST meets %s",
	async (failure) => {
		const f = await fixture({ posts: true });
		const key = postOp(f, "held-post");
		const execute = executeViewerPost(f);
		const requestExecutor: DirectPushOptions["requestExecutor"] = async (method, url, options) => {
			if (method === "POST" && failure === "remote pause")
				install(f.store.db, [attempt("prepared", f.peerDeviceId)]);
			const [status, reply] = await execute(method, url, options);
			if (method !== "POST" || status !== 200) return [status, reply];
			if (failure === "local pause") install(f.client, [attempt("prepared", f.peerDeviceId)]);
			return [status, failure === "wrong echo" ? { ...reply, [generationField]: 1 } : reply];
		};
		expect(await pushDirect(f, { requestExecutor })).toMatchObject({
			outboundOps: [],
			lastAcked: null,
		});
		expect(getReplicationCursor(f.client, f.localDeviceId)[1]).toBeNull();
		expect(sendReceipts(f)).toEqual([]);
		expect(viewerCopies(f, key)).toEqual(failure === "remote pause" ? [] : [SCOPE]);
	},
);

it("delivers subsequent pages while a locally selected source is held", async () => {
	const f = await fixture({ posts: true });
	const held = postOp(f, "a-held");
	const unrelated = postOp(f, "b-unrelated", otherScope, 2);
	install(f.client, [attempt("prepared", f.peerDeviceId)]);
	const pushed = await pushDirect(f, { limit: 1 });
	expect(pushed.outboundOps.map((op) => op.op_id)).toEqual(["b-unrelated"]);
	expect(pushed.lastAcked).toBeNull();
	expect(viewerCopies(f, held)).toEqual([]);
	expect(viewerCopies(f, unrelated)).toEqual([otherScope]);
	for (const db of [f.client, f.store.db]) install(db, [attempt("cancelled", f.peerDeviceId)]);
	const retried = await pushDirect(f, { limit: 1 });
	expect(retried.outboundOps.map((op) => op.op_id)).toEqual(["a-held"]);
	expect(retried.lastAcked).toBe(`${outboundOp(f, "b-unrelated").created_at}|b-unrelated`);
	expect(viewerCopies(f, held)).toEqual([SCOPE]);
});

it("does not advance the cursor past a selected success if its generation changes during a later POST", async () => {
	const f = await fixture({ posts: true });
	const first = postOp(f, "a-selected");
	const later = postOp(f, "b-unrelated", otherScope, 2);
	const execute = executeViewerPost(f);
	const result = await pushDirect(f, {
		requestExecutor: async (method, url, options) => {
			const response = await execute(method, url, options);
			if (method === "POST" && !options?.body?.scope_id)
				install(f.client, [attempt("cancelled", f.peerDeviceId)]);
			return response;
		},
	});
	expect(viewerCopies(f, first)).toEqual([SCOPE]);
	expect(viewerCopies(f, later)).toEqual([otherScope]);
	expect(result.lastAcked).toBeNull();
	expect(getReplicationCursor(f.client, f.localDeviceId)[1]).toBeNull();
});

it("does not name a receiver-only source and isolates its refused row within an unrelated batch", async () => {
	const f = await fixture({ posts: true });
	const key = postOp(f, "a-cross-write", otherScope);
	addOp(f, "held-viewer-copy", SCOPE, f.peerDeviceId);
	const unrelated = postOp(f, "b-unrelated", otherScope, 2);
	const execute = executeViewerPost(f);
	const answers: unknown[] = [];
	const result = await pushDirect(f, {
		requestExecutor: async (method, url, options) => {
			const response = await execute(method, url, options);
			if (response[0] === 503) answers.push(response[1]);
			return response;
		},
	});
	expect(answers).toEqual([{ error: "transfer_paused" }, { error: "transfer_paused" }]);
	expect(result.lastAcked).toBeNull();
	expect(result.outboundOps.map((op) => op.op_id)).toEqual(["b-unrelated"]);
	expect(sendReceipts(f)).toEqual(["b-unrelated"]);
	expect(viewerCopies(f, key)).toEqual([SCOPE]);
	expect(viewerCopies(f, unrelated)).toEqual([otherScope]);
});

function signedMoveOp(f: Fixture, key: string, generation: number): ReplicationOp {
	const base = outboundOp(f, "cross-source-move");
	const move = {
		operation_id: "fixture-move",
		memory_id: key,
		old_scope_id: SCOPE,
		new_scope_id: otherScope,
		revision: 2,
		side: "new",
	};
	return {
		...base,
		clock_rev: 2,
		op_type: "reassign_scope",
		payload_json: JSON.stringify({
			...JSON.parse(base.payload_json ?? "{}"),
			...move,
			metadata_json: {
				last_scope_reassignment: move,
				[LEGACY_SOURCE_RECEIPT_FIELD]: {
					attempt_id: "fixture-attempt",
					assignment_id: "fixture-assignment",
					source_generation: generation,
				},
			},
		}),
	};
}

it.each(["current", "stale", "unauthorized"] as const)(
	"checks %s cross-source receipt and both scope authorizations on POST",
	async (kind) => {
		const f = await fixture({ posts: true });
		const key = postOp(f, "cross-source-move", otherScope);
		addOp(f, "source-before-move", SCOPE, f.peerDeviceId);
		const committed = attempt("committed", f.peerDeviceId);
		committed.key.destinationScopeId = otherScope;
		install(f.store.db, [committed]);
		if (kind === "unauthorized")
			f.store.db
				.prepare("DELETE FROM scope_memberships WHERE scope_id = ? AND device_id = ?")
				.run(SCOPE, f.peerDeviceId);
		const response = await signedPost(f, {
			scope_id: otherScope,
			sync_capability: LOCAL_SYNC_CAPABILITY,
			sync_features: LOCAL_SYNC_FEATURES,
			ops: [signedMoveOp(f, key, kind === "stale" ? 2 : 1)],
		});
		const payload = await response.json();
		if (kind === "current") {
			expect(response.status).toBe(200);
			expect(payload).toMatchObject({ applied: 1, errors: [] });
			expect(viewerCopies(f, key)).toEqual([otherScope]);
		} else {
			expect([403, 409, 503]).toContain(response.status);
			expect(payload.scope_id).not.toBe(SCOPE);
			expect(viewerCopies(f, key)).toEqual([SCOPE]);
		}
	},
);

it("leaves legacy POST admission and the response unchanged when not selected", async () => {
	const f = await fixture();
	const key = postOp(f, "v1-post");
	install(f.store.db, [attempt("prepared", f.peerDeviceId)]);
	const response = await signedPost(f, {
		ops: [outboundOp(f, "v1-post")],
		sync_capability: LOCAL_SYNC_CAPABILITY,
	});
	expect(response.status).toBe(200);
	const payload = await response.json();
	expect(payload).toMatchObject({ applied: 1, scope_id: null });
	expect(payload).not.toHaveProperty(generationField);
	expect(viewerCopies(f, key)).toEqual([SCOPE]);
});

type PullOptions = Parameters<typeof syncScopedPeerPull>[1];

function pull(f: Fixture, scopeId = SCOPE, overrides: Partial<PullOptions> = {}) {
	return syncScopedPeerPull(f.client, {
		scope: {
			scope_id: scopeId,
			sync_reset: { ...getSyncResetState(f.store.db, scopeId), scope_id: scopeId },
			applied_cursor: null,
		},
		baseUrl: ORIGIN,
		deviceId: f.peerDeviceId,
		peerDeviceId: f.localDeviceId,
		pinnedFingerprint: f.pinnedFingerprint,
		pairingInstanceId: readPairingInstanceId(f.client, f.localDeviceId),
		limit: 100,
		keysDir: f.peerKeysDir,
		dbPath: f.peerDbPath,
		legacySourceOpsScopeIds: selected,
		requestExecutor: async (method, url, options) => {
			const response = await f.app.request(url, { method, headers: options?.headers });
			return [response.status, await response.json()];
		},
		...overrides,
	});
}

function expectNoReceiveProgress(f: Fixture) {
	expect(getReplicationCursor(f.client, f.localDeviceId, SCOPE)[0]).toBe(cursor);
	expect(f.client.prepare("SELECT count(*) FROM memory_items").pluck().get()).toBe(0);
}

it("serves exact selected admission and rejects absent, stale, and unsigned generation changes", async () => {
	const f = await fixture();
	const legacyOnly = signedRequest(f, { target: target(f, SCOPE, 0) });
	const headers = new Headers(legacyOnly.headers);
	headers.delete("X-Codemem-Recipient");
	headers.delete("X-Codemem-Signature");
	expect((await f.app.request(legacyOnly.url, { headers })).status).toBe(503);
	const missing = signedRequest(f, { target: target(f) });
	expect((await f.app.request(missing.url, { headers: missing.headers })).status).toBe(503);
	const stale = signedRequest(f, { target: target(f, SCOPE, 1) });
	expect((await f.app.request(stale.url, { headers: stale.headers })).status).toBe(503);
	const valid = signedRequest(f, { target: target(f, SCOPE, 0) });
	const changed = new URL(valid.url);
	changed.searchParams.set(generationField, "1");
	expect((await f.app.request(changed, { headers: valid.headers })).status).toBe(401);
	const response = await f.app.request(valid.url, { headers: valid.headers });
	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({ scope_id: SCOPE, [generationField]: 0 });
});

it("commits signed matching selected content and scoped progress together", async () => {
	const f = await fixture();
	const key = addOp(f, "selected-current");
	expect(await pull(f)).toMatchObject({ ok: true, opsIn: 1, bootstrapped: false });
	expect(
		f.client.prepare("SELECT scope_id FROM memory_items WHERE import_key = ?").get(key),
	).toEqual({ scope_id: SCOPE });
	expect(getReplicationCursor(f.client, f.localDeviceId, SCOPE)[0]).toBe(
		`${time}|selected-current`,
	);
	expect(getReplicationCursor(f.client, f.localDeviceId, otherScope)[0]).toBe(cursor);
});

it.each([{ [generationField]: undefined }, { [generationField]: 1 }, { scope_id: otherScope }])(
	"does not write content or progress for a mismatched response %o",
	async (patch) => {
		const f = await fixture();
		addOp(f, "bad-response");
		expect(
			await pull(f, SCOPE, {
				requestExecutor: async (method, url, options) => {
					const response = await f.app.request(url, { method, headers: options?.headers });
					expect(response.status).toBe(200);
					return [response.status, { ...(await response.json()), ...patch }];
				},
			}),
		).toMatchObject({ paused: true });
		expectNoReceiveProgress(f);
	},
);

it.each([false, true])(
	"rejects a reply delivered after a local pause (reset reply %s)",
	async (reset) => {
		const f = await fixture();
		addOp(f, "late-response");
		const boundary = getSyncResetState(f.store.db, SCOPE);
		expect(
			await pull(f, SCOPE, {
				scope: {
					scope_id: SCOPE,
					sync_reset: {
						...boundary,
						scope_id: SCOPE,
						generation: boundary.generation + Number(reset),
					},
					applied_cursor: null,
				},
				requestExecutor: async (method, url, options) => {
					const response = await f.app.request(url, { method, headers: options?.headers });
					expect(response.status).toBe(reset ? 409 : 200);
					const payload = await response.json();
					expect(payload).toMatchObject({ [generationField]: 0 });
					install(f.client, [attempt("prepared", f.localDeviceId)]);
					return [response.status, payload];
				},
			}),
		).toMatchObject({ paused: true });
		expectNoReceiveProgress(f);
	},
);

it("rereads scoped authorization before applying a delayed successful reply", async () => {
	const f = await fixture();
	addOp(f, "late-authorization");
	expect(
		await pull(f, SCOPE, {
			requestExecutor: async (method, url, options) => {
				const response = await f.app.request(url, { method, headers: options?.headers });
				expect(response.status).toBe(200);
				f.client
					.prepare("DELETE FROM scope_memberships WHERE scope_id = ? AND device_id = ?")
					.run(SCOPE, f.localDeviceId);
				return [response.status, await response.json()];
			},
		}),
	).toMatchObject({ paused: true });
	expectNoReceiveProgress(f);
});

it("accepts a matched current reset but never falls back to an unfenced snapshot", async () => {
	const f = await fixture();
	const boundary = getSyncResetState(f.store.db, SCOPE);
	expect(
		await pull(f, SCOPE, {
			scope: {
				scope_id: SCOPE,
				sync_reset: { ...boundary, scope_id: SCOPE, generation: boundary.generation + 1 },
				applied_cursor: null,
			},
		}),
	).toMatchObject({ ok: false, resetRequired: { reset_required: true, scope_id: SCOPE } });
	expect(getReplicationCursor(f.client, f.localDeviceId, SCOPE)[0]).toBeNull();
	const requestExecutor = vi.fn(() => {
		throw new Error("the snapshot is not wired");
	});
	expect(await pull(f, SCOPE, { requestExecutor })).toMatchObject({ paused: true });
	expect(requestExecutor).not.toHaveBeenCalled();
});

it("filters committed cohorts without hiding a later outside copy or an unrelated scope", async () => {
	const f = await fixture();
	install(f.store.db, [attempt("committed", f.localDeviceId)]);
	install(f.client, [attempt("committed", f.localDeviceId)]);
	addOp(f, "a-held", SCOPE, f.localDeviceId);
	const outside = addOp(f, "b-outside", SCOPE, "verified-nonparticipant", 2);
	// The person confirmed both devices, so this one takes the outside copy from the serving one.
	for (const device of [f.localDeviceId, "verified-nonparticipant"])
		confirmedOwnSender({ db: f.client, actorId: "local:person" }, device);
	const unrelated = addOp(f, "other", otherScope, f.localDeviceId, 3);
	const request = signedRequest(f, { target: target(f, SCOPE, 1) });
	const response = await f.app.request(request.url, { headers: request.headers });
	expect(await response.json()).toMatchObject({
		next_cursor: cursor,
		ops: [{ entity_id: outside }],
		[generationField]: 1,
	});
	expect(await pull(f)).toMatchObject({ ok: true, opsIn: 1 });
	expect(getReplicationCursor(f.client, f.localDeviceId, SCOPE)[0]).toBe(cursor);
	expect(await pull(f, otherScope)).toMatchObject({ ok: true, opsIn: 1 });
	expect(
		f.client.prepare("SELECT scope_id FROM memory_items WHERE import_key = ?").get(unrelated),
	).toEqual({ scope_id: otherScope });
});

function withoutUnrelatedCursor(f: Fixture) {
	f.client
		.prepare("DELETE FROM replication_cursors_v2 WHERE peer_device_id = ? AND scope_id = ?")
		.run(f.localDeviceId, otherScope);
}

function copyScopes(f: Fixture, key: string) {
	return f.client
		.prepare("SELECT scope_id FROM memory_items WHERE import_key = ? ORDER BY scope_id")
		.pluck()
		.all(key);
}

it("bootstraps an unrelated scope without a generation while the selected scope stays bound", async () => {
	const f = await fixture();
	withoutUnrelatedCursor(f);
	const unrelated = addOp(f, "first-other", otherScope, f.localDeviceId, 2);
	const selectedKey = addOp(f, "first-selected");
	const requestExecutor: PullOptions["requestExecutor"] = async (method, url, options) => {
		const requested = new URL(url);
		const isSelected = requested.searchParams.get("scope_id") === SCOPE;
		expect(requested.pathname).toBe(isSelected ? "/v1/ops" : "/v1/snapshot");
		expect(requested.searchParams.get(generationField)).toBe(isSelected ? "0" : null);
		const response = await f.app.request(url, { method, headers: options?.headers });
		expect(response.status).toBe(200);
		return [response.status, await response.json()];
	};
	expect(await pull(f, otherScope, { requestExecutor })).toMatchObject({
		ok: true,
		bootstrapped: true,
		opsIn: 1,
	});
	expect(copyScopes(f, unrelated)).toEqual([otherScope]);
	expect(getReplicationCursor(f.client, f.localDeviceId, SCOPE)[0]).toBe(cursor);
	expect(await pull(f, SCOPE, { requestExecutor })).toMatchObject({ ok: true, opsIn: 1 });
	expect(copyScopes(f, selectedKey)).toEqual([SCOPE]);
});

it.each(["incremental", "bootstrap", "merge"])(
	"refuses a cross-write from an unrelated signed %s without a receipt",
	async (path) => {
		const f = await fixture();
		const key = addOp(f, "old-copy");
		expect(await pull(f)).toMatchObject({ ok: true, opsIn: 1 });
		if (path === "merge") {
			addOp(f, "existing-unrelated", otherScope, f.localDeviceId, 2);
			expect(await pull(f, otherScope)).toMatchObject({ ok: true, opsIn: 1 });
		}
		if (path !== "incremental") withoutUnrelatedCursor(f);
		recordProjectBoundaryMigration(f.client, {
			boundaryScopeId: otherScope,
			sourceScopeId: SCOPE,
			state: "committed",
			generation: 1,
			now: time,
		});
		const db = f.store.db;
		const memoryId = db
			.prepare("UPDATE memory_items SET scope_id = ?, rev = 2 WHERE import_key = ? RETURNING id")
			.pluck()
			.get(otherScope, key) as number;
		recordReplicationOp(db, {
			memoryId,
			deviceId: f.localDeviceId,
			scopeId: otherScope,
			opId: "new-copy",
			opType: "upsert",
			createdAt: time,
		});
		const before = getReplicationCursor(f.client, f.localDeviceId, otherScope);
		const requestExecutor = vi.fn<PullOptions["requestExecutor"]>(async (method, url, options) => {
			const requested = new URL(url);
			expect(requested.pathname).toBe(path === "incremental" ? "/v1/ops" : "/v1/snapshot");
			expect(requested.searchParams.has(generationField)).toBe(false);
			const response = await f.app.request(url, { method, headers: options?.headers });
			expect(response.status).toBe(200);
			const payload = await response.json();
			const rows = path === "incremental" ? payload.ops : payload.items;
			expect(rows).toEqual(expect.arrayContaining([expect.objectContaining({ entity_id: key })]));
			return [response.status, payload];
		});
		expect(await pull(f, otherScope, { requestExecutor })).toMatchObject({ paused: true });
		expect(requestExecutor).toHaveBeenCalledOnce();
		expect(copyScopes(f, key)).toEqual([SCOPE]);
		expect(getReplicationCursor(f.client, f.localDeviceId, otherScope)).toEqual(before);
		expect(getReplicationCursor(f.client, f.localDeviceId, SCOPE)[0]).toBe(`${time}|old-copy`);
	},
);

it("does not let unrelated receive cleanup delete a selected copy or reset its cursor", async () => {
	const f = await fixture();
	const key = addOp(f, "selected-before-cleanup");
	expect(await pull(f)).toMatchObject({ ok: true, opsIn: 1 });
	f.client
		.prepare("UPDATE scope_memberships SET status = 'revoked' WHERE scope_id = ? AND device_id = ?")
		.run(SCOPE, f.peerDeviceId);
	const unrelated = addOp(f, "unrelated-after-revoke", otherScope, f.localDeviceId, 2);
	expect(await pull(f, otherScope)).toMatchObject({ ok: true, opsIn: 1 });
	expect(copyScopes(f, unrelated)).toEqual([otherScope]);
	expect(copyScopes(f, key)).toEqual([SCOPE]);
	expect(getReplicationCursor(f.client, f.localDeviceId, SCOPE)[0]).toBe(
		`${time}|selected-before-cleanup`,
	);
});

it("keeps unrelated bootstrap and cleanup isolated when only snapshots select the legacy scope", async () => {
	const f = await fixture({ opted: false, snapshots: true });
	stageSnapshot(f);
	const key = addOp(f, "selected-snapshot-before-cleanup");
	const options = { legacySourceOpsScopeIds: undefined, legacySourceSnapshotScopeIds: selected };
	expect(await snapshots(f, options)).toMatchObject({ ok: true, bootstrapped: true, opsIn: 1 });
	f.client
		.prepare("UPDATE scope_memberships SET status = 'revoked' WHERE scope_id = ? AND device_id = ?")
		.run(SCOPE, f.peerDeviceId);
	withoutUnrelatedCursor(f);
	const unrelated = addOp(f, "unrelated-first", otherScope, f.localDeviceId, 2);
	expect(await pull(f, otherScope, options)).toMatchObject({
		ok: true,
		bootstrapped: true,
		opsIn: 1,
	});
	expect(copyScopes(f, unrelated)).toEqual([otherScope]);

	const later = addOp(f, "unrelated-later", otherScope, f.localDeviceId, 3);
	expect(await pull(f, otherScope, options)).toMatchObject({ ok: true });
	expect(copyScopes(f, later)).toEqual([otherScope]);
	expect(copyScopes(f, key)).toEqual([SCOPE]);
	expect(getReplicationCursor(f.client, f.localDeviceId, SCOPE)[0]).toBe(snapshotCursor);
});

it("does not activate for v1 or fall back to a snapshot on an opted-in empty cursor", async () => {
	const f = await fixture({ opted: false });
	for (const db of [f.client, f.store.db]) install(db, [attempt("prepared", f.localDeviceId)]);
	addOp(f, "ordinary");
	expect(
		await pull(f, SCOPE, {
			legacySourceOpsScopeIds: undefined,
			requestExecutor: async (method, url, options) => {
				expect(new URL(url).searchParams.has(generationField)).toBe(false);
				const response = await f.app.request(url, { method, headers: options?.headers });
				const payload = await response.json();
				expect(payload).not.toHaveProperty(generationField);
				return [response.status, payload];
			},
		}),
	).toMatchObject({ ok: true, opsIn: 1 });
	f.client
		.prepare("UPDATE replication_cursors_v2 SET last_applied_cursor = NULL WHERE scope_id = ?")
		.run(SCOPE);
	const requestExecutor = vi.fn(() => {
		throw new Error("snapshot or ops must not be requested");
	});
	expect(await pull(f, SCOPE, { requestExecutor })).toMatchObject({ paused: true });
	expect(requestExecutor).not.toHaveBeenCalled();
});

/** Two stored copies of a memory in one Space, one of them newer than a change to it. */
function storeTwice(db: Db, key: string, author: string) {
	const session = insertTestSession(db);
	for (const rev of [0, 99])
		db.prepare(`INSERT INTO memory_items(session_id,kind,title,body_text,created_at,updated_at,
			scope_id,import_key,origin_device_id,visibility,rev)
			VALUES (?,'discovery','Old title','Old body',?,?,?,?,?,'shared',?)`).run(
			session,
			time,
			time,
			SCOPE,
			key,
			author,
			rev,
		);
}

const unapplied = (db: Db) =>
	db.prepare("SELECT path, stream, reason FROM unapplied_changes").all();

it.each([false, true])(
	"records a change that a selected pull leaves unapplied, after its transaction (record broken: %s)",
	async (broken) => {
		const f = await fixture();
		const key = addOp(f, "pulled-twice");
		storeTwice(f.client, key, f.localDeviceId);
		if (broken) breakRecord(f.client);

		const result = await pull(f, SCOPE, { legacySourceOpsScopeIds: selected });

		expect(result).toMatchObject({ ok: true, opsIn: 0 });
		expect(getReplicationCursor(f.client, f.localDeviceId, SCOPE)[0]).not.toBe(cursor);
		expect(titles(f.client, key)).toEqual(["Old title", "Old title"]);
		expect(unapplied(f.client)).toEqual(
			broken ? [] : [{ path: "pull", stream: SCOPE, reason: "two_copies" }],
		);
	},
);

it.each([
	["a selected", true, false],
	["a selected", true, true],
	["an ordinary", false, false],
	["an ordinary", false, true],
])(
	"records a change that %s POST leaves unapplied (record broken: %#)",
	async (_kind, posts, broken) => {
		const f = await fixture({ posts });
		const key = postOp(f, "posted-twice");
		storeTwice(f.store.db, key, f.peerDeviceId);
		if (broken) breakRecord(f.store.db);

		const response = await signedPost(f, {
			ops: [outboundOp(f, "posted-twice")],
			scope_id: SCOPE,
			...(posts ? { [generationField]: 0 } : {}),
			sync_capability: LOCAL_SYNC_CAPABILITY,
		});

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ applied: 0, skipped: 1 });
		expect(titles(f.store.db, key)).toEqual(["Old title", "Old title"]);
		expect(unapplied(f.store.db)).toEqual(
			broken ? [] : [{ path: "push", stream: SCOPE, reason: "two_copies" }],
		);
	},
);

it.each([
	["a selected", true],
	["an ordinary", false],
])(
	"rejects a change of %s POST when the device is paired again while it arrives",
	async (_kind, posts) => {
		const f = await fixture({ posts });
		const key = postOp(f, "posted");
		f.store.db.prepare("UPDATE sync_peers SET pairing_instance_id = 'first-pairing'").run();
		// The device is unpaired and paired again while the request is being authenticated.
		f.store.db.exec(`CREATE TEMP TRIGGER pair_again AFTER INSERT ON sync_nonces
		BEGIN UPDATE sync_peers SET pairing_instance_id = 'second-pairing'; END`);

		const response = await signedPost(f, {
			ops: [outboundOp(f, "posted")],
			scope_id: SCOPE,
			...(posts ? { [generationField]: 0 } : {}),
			sync_capability: LOCAL_SYNC_CAPABILITY,
		});

		// Nobody can say anymore who sent it, so the sender keeps it and tries again.
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ applied: 0, rejected: 1 });
		expect(titles(f.store.db, key)).toEqual([]);
		expect(unapplied(f.store.db)).toEqual([]);
	},
);

function breakRecord(db: Db): void {
	failUnappliedRecording(db);
	vi.spyOn(console, "warn").mockImplementation(() => {});
}

const titles = (db: Db, key: string) =>
	db.prepare("SELECT title FROM memory_items WHERE import_key = ?").pluck().all(key);
