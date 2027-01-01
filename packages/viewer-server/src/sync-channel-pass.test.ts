import "../../core/src/exchange-off-test-fixtures.js";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { setImmediate as nextTurn } from "node:timers/promises";
import Database from "better-sqlite3";
import { afterEach, expect, it, vi } from "vitest";
import { countDeletedCopies, readDeviceAnswers } from "../../core/src/device-answers.js";
import { LEGACY_SOURCE_GENERATION_PARAM } from "../../core/src/legacy-source-generation-wire.js";
import type { LegacySourceHistoryEntry } from "../../core/src/legacy-source-history.js";
import {
	installAuthoritativeLegacySourceHistory,
	LEGACY_SOURCE_HISTORY_SCHEMA_SQL,
} from "../../core/src/legacy-source-history-store.js";
import { LEGACY_SOURCE_RECEIPT_FIELD } from "../../core/src/legacy-source-receipt.js";
import {
	ensureMemorySourceIdentitySchema,
	verifyAuthenticatedMemorySource,
} from "../../core/src/memory-source-identity.js";
import { refreshTestScopeRows } from "../../core/src/scope-membership-cache-test-fixtures.js";
import * as auth from "../../core/src/sync-auth.js";
import { verifyDirectPeerSignature, verifySignature } from "../../core/src/sync-auth.js";
import { syncScopedChannelOnce } from "../../core/src/sync-channel-pass.js";
import {
	deleteScopeSyncChannelProgress,
	getSyncChannelProgress,
	saveSyncChannelCompletedBoundary,
} from "../../core/src/sync-channel-progress.js";
import {
	getReplicationCursor,
	getSyncResetState,
	SCOPED_NULL_BASELINE_BOOTSTRAP_CURSOR_MARKER,
	setReplicationCursor,
	setSyncResetState,
} from "../../core/src/sync-replication.js";
import {
	readPeerSyncActivity,
	recordSyncTransferObservation,
} from "../../core/src/sync-transfer-activity.js";
import type { SyncMemorySnapshotItem } from "../../core/src/types.js";
import { takeLookupsWithoutKeysDir } from "./signing-key-watch-test-fixtures.js";
import { createSyncChannelDispatcher } from "./sync-channel-dispatch.js";
import { bytes, ORIGIN, SCOPE, signedRequest } from "./sync-channel-dispatch-test-fixtures.js";
import {
	addPassPeer,
	applyFromAuthor,
	passFixture,
	prepareStaleChannelPull,
} from "./sync-channel-pass-test-fixtures.js";
import { observePageReplies } from "./sync-withdrawal-test-fixtures.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("../../core/src/coordinator-settings.js", () => ({ coordinatorGap: () => null }));

vi.mock("../../core/src/writer-statement.js", async (original) => {
	const { watchSigningKeys } = await import("./signing-key-watch-test-fixtures.js");
	return watchSigningKeys(await original());
});
afterEach(() => expect(takeLookupsWithoutKeysDir()).toBe(0));

type Fixture = Awaited<ReturnType<typeof passFixture>>;
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});
async function fixture(options?: Parameters<typeof passFixture>[0]) {
	const f = await passFixture(options);
	cleanups.push(f.cleanup);
	return f;
}
const INITIAL_CURSOR = "2025-01-01T00:00:00Z|initial";
function incremental(f: Fixture) {
	setReplicationCursor(f.client.db, f.remote.localDeviceId, { lastApplied: INITIAL_CURSOR }, SCOPE);
}
function ids(f: Fixture, side: "client" | "remote") {
	const store = side === "client" ? f.client : f.remote.store;
	return store.db
		.prepare("SELECT title FROM memory_items WHERE scope_id = ? ORDER BY title")
		.pluck()
		.all(SCOPE);
}
function cursor(f: Fixture) {
	return getReplicationCursor(f.client.db, f.remote.localDeviceId, SCOPE);
}
function outboundAck(f: Fixture) {
	return (
		getSyncChannelProgress(f.client.db, f.remote.localDeviceId, SCOPE)?.last_acked_cursor ?? null
	);
}
function posts(f: Fixture) {
	return f.requests.filter((request) => request.method === "POST");
}
function assertFailedSendActivity(f: Fixture) {
	expect(
		f.client.db
			.prepare(`SELECT source, error_code FROM sync_transfer_observations
		WHERE peer_device_id = ? AND direction = 'send'`)
			.all(f.remote.localDeviceId),
	).toEqual([{ source: "initiated", error_code: "exchange_failed" }]);
	expect(
		readPeerSyncActivity(f.client.db, [f.remote.localDeviceId]).get(f.remote.localDeviceId),
	).toMatchObject({
		send: { errorCode: "exchange_failed", lastSuccessAt: null, operations24h: 0 },
		receive: { errorCode: null, lastSuccessAt: expect.any(String) },
	});
}
function snapshotCount(requests: Fixture["requests"]) {
	return requests.filter((request) => new URL(request.url).pathname === "/v1/snapshot").length;
}
function unrelatedProgress(f: Fixture) {
	return f.client.db
		.prepare(
			"SELECT * FROM sync_channel_progress WHERE peer_device_id != ? OR scope_id != ? ORDER BY peer_device_id, scope_id",
		)
		.all(f.remote.localDeviceId, SCOPE);
}
function seedUnrelatedProgress(f: Fixture) {
	// Progress is saved only for a paired peer.
	f.client.db
		.prepare(
			"INSERT OR IGNORE INTO sync_peers(peer_device_id, created_at) VALUES ('unrelated-peer', ?)",
		)
		.run("2026-01-01T00:00:00Z");
	for (const [peerDeviceId, scopeId] of [
		["unrelated-peer", SCOPE],
		[f.remote.localDeviceId, "another-scope"],
	] as const)
		saveSyncChannelCompletedBoundary(f.client.db, {
			peerDeviceId,
			scopeId,
			boundary: { generation: 8, snapshot_id: "unrelated-boundary", baseline_cursor: null },
		});
	return unrelatedProgress(f);
}
async function peerPair() {
	const first = await fixture();
	const second = await addPassPeer(first);
	cleanups.push(second.cleanup);
	for (const [target, generation, snapshot] of [
		[first, 2, "boundary-b"],
		[second, 7, "boundary-c"],
	] as const)
		setSyncResetState(
			target.remote.store.db,
			{
				generation,
				snapshot_id: snapshot,
				baseline_cursor: null,
				retained_floor_cursor: null,
			},
			SCOPE,
		);
	for (let i = 0; i < 3; i++) first.seed("client", `window-${i}`);
	return { first, second };
}
function assertSignedScope(f: Fixture) {
	const nonces: string[] = [];
	for (const request of f.requests) {
		const h = new Headers(request.headers);
		const query = new URL(request.url).searchParams;
		const body = Buffer.from(request.bodyBytes);
		expect(request.url.startsWith(`${ORIGIN}/v1/`)).toBe(true);
		expect(["/v1/status", "/v1/snapshot", "/v1/ops"]).toContain(new URL(request.url).pathname);
		if (request.method === "POST") expect(JSON.parse(body.toString()).scope_id).toBe(SCOPE);
		else expect(query.get("scope_id")).toBe(SCOPE);
		const material = {
			method: request.method,
			pathWithQuery: request.target,
			bodyBytes: body,
			timestamp: h.get("x-opencode-timestamp") ?? "",
			nonce: h.get("x-opencode-nonce") ?? "",
			publicKey: f.remote.peerPublicKey,
		};
		expect(
			verifySignature({
				...material,
				signature: h.get("x-opencode-signature") ?? "",
				deviceId: f.remote.peerDeviceId,
			}),
		).toBe(true);
		expect(
			verifyDirectPeerSignature({
				...material,
				signature: h.get("x-codemem-signature") ?? "",
				recipientId: h.get("x-codemem-recipient") ?? "",
				expectedRecipientId: f.remote.localDeviceId,
			}),
		).toEqual({ status: "valid", version: "v3" });
		nonces.push(material.nonce);
	}
	expect(new Set(nonces).size).toBe(nonces.length);
	expect(f.factory.open).toHaveBeenCalledTimes(f.requests.length);
	expect(new Set(f.connections.map((connection) => connection.duplex)).size).toBe(
		f.requests.length,
	);
}

const sourceField = LEGACY_SOURCE_GENERATION_PARAM;
const sourceSelection = { legacySourceChannelOpsScopeIds: new Set([SCOPE]) };
const snapshotSelection = { legacySourceChannelSnapshotScopeIds: new Set([SCOPE]) };
const postSelection = { legacySourceChannelPostScopeIds: new Set([SCOPE]) };

function installChannelHistory(
	f: Fixture,
	side: "client" | "remote",
	state?: LegacySourceHistoryEntry["state"],
) {
	const db = side === "client" ? f.client.db : f.remote.store.db;
	const request = { groupId: "fixture-group", sourceScopeId: SCOPE, nonce: "fixture-history" };
	const author = f.remote.localDeviceId;
	const entries: LegacySourceHistoryEntry[] = state
		? [
				{
					key: {
						attemptId: "channel-attempt",
						assignmentId: "channel-assignment",
						groupId: request.groupId,
						sourceScopeId: SCOPE,
						destinationScopeId: "channel-destination",
					},
					sourceGeneration: 1,
					state,
					initiatorDeviceId: author,
					initiatorKeyId: "a".repeat(64),
					participantDeviceIds: [author],
				},
			]
		: [];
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

async function selectedFixture(mode: "relay" | "noise-direct" = "relay", maxEntryBytes?: number) {
	const f = await fixture({ mode, maxEntryBytes, ...sourceSelection });
	for (const side of ["client", "remote"] as const) installChannelHistory(f, side);
	incremental(f);
	return f;
}

function pullSelected(f: Fixture) {
	return syncScopedChannelOnce({ ...f.options, ...sourceSelection });
}

function selectedProgress(f: Fixture) {
	return getSyncChannelProgress(f.client.db, f.remote.localDeviceId, SCOPE);
}

function seedSelectedProgress(f: Fixture) {
	const boundary = getSyncResetState(f.remote.store.db, SCOPE);
	saveSyncChannelCompletedBoundary(f.client.db, {
		peerDeviceId: f.remote.localDeviceId,
		scopeId: SCOPE,
		boundary,
	});
	return selectedProgress(f);
}

async function selectedPostFixture(mode: "relay" | "noise-direct" = "relay") {
	const f = await fixture({ mode, ...sourceSelection, ...postSelection });
	for (const side of ["client", "remote"] as const) installChannelHistory(f, side);
	incremental(f);
	return f;
}

function selectedPost(f: Fixture) {
	return syncScopedChannelOnce({ ...f.options, ...sourceSelection, ...postSelection });
}

it("records the send check of an empty stream on a selected POST too", async () => {
	const f = await selectedPostFixture();
	const peerId = f.remote.localDeviceId;
	const old = new Date(Date.now() - 3_600_000);
	recordSyncTransferObservation(f.client.db, peerId, "send", {
		errorCode: "exchange_failed",
		now: old,
	});

	expect(await selectedPost(f)).toMatchObject({ ok: true, opsOut: 0 });

	const send = readPeerSyncActivity(f.client.db, [peerId]).get(peerId)?.send;
	expect(send).toMatchObject({ errorCode: "exchange_failed" });
	expect(Date.parse(send?.lastSuccessAt ?? "")).toBeGreaterThan(old.getTime());
});

function channelSendReceipts(f: Fixture) {
	const table = f.client.db
		.prepare("SELECT 1 FROM sqlite_master WHERE name = 'sync_transfer_receipts'")
		.get();
	return table
		? f.client.db
				.prepare(
					"SELECT transfer_id FROM sync_transfer_receipts WHERE direction = 'send' ORDER BY transfer_id",
				)
				.pluck()
				.all()
		: [];
}

it.each(["relay", "noise-direct"] as const)(
	"pairs a generation-bound signed scoped POST over %s",
	async (mode) => {
		const f = await selectedPostFixture(mode);
		for (const side of ["client", "remote"] as const) installChannelHistory(f, side, "cancelled");
		const op = f.seed("client", "admitted-channel-post");
		f.control.afterDispatch = (request, response) => {
			if (request.method === "POST") {
				expect(JSON.parse(Buffer.from(request.bodyBytes).toString())).toMatchObject({
					scope_id: SCOPE,
					[sourceField]: 1,
					// Rows held back for a legacy source are built again for their POST.
					ops: [{ author_statement: expect.any(Object) }],
				});
				expect(JSON.parse(Buffer.from(response.bodyBytes).toString())).toMatchObject({
					scope_id: SCOPE,
					[sourceField]: 1,
					applied: 1,
				});
			}
			return response;
		};
		expect(await selectedPost(f)).toMatchObject({ ok: true, opsOut: 1 });
		expect(ids(f, "remote")).toEqual(["admitted-channel-post"]);
		expect(outboundAck(f)).toBe(`${op.created_at}|${op.op_id}`);
		expect(channelSendReceipts(f)).toEqual([op.op_id]);
		expect(cursor(f)[0]).toBe(INITIAL_CURSOR);
		assertSignedScope(f);
	},
);

it("repeats a stale signed channel POST only after matching history is installed", async () => {
	const f = await selectedPostFixture();
	const op = f.seed("client", "retry-stale-channel-post");
	const statuses: number[] = [];
	f.control.beforeDispatch = (request) => {
		if (request.method === "POST" && !statuses.length)
			installChannelHistory(f, "remote", "cancelled");
	};
	f.control.afterDispatch = (request, response) => {
		if (request.method === "POST") statuses.push(response.status);
		return response;
	};
	expect(await selectedPost(f)).toMatchObject({ paused: true, opsOut: 0 });
	expect(ids(f, "remote")).toEqual([]);
	expect(outboundAck(f)).toBeNull();
	expect(channelSendReceipts(f)).toEqual([]);
	installChannelHistory(f, "client", "cancelled");
	expect(await selectedPost(f)).toMatchObject({ ok: true, opsOut: 1 });
	expect(statuses).toEqual([503, 200]);
	expect(
		posts(f).map(({ bodyBytes }) => JSON.parse(Buffer.from(bodyBytes).toString())[sourceField]),
	).toEqual([0, 1]);
	expect(outboundAck(f)).toBe(`${op.created_at}|${op.op_id}`);
	expect(channelSendReceipts(f)).toEqual([op.op_id]);
	expect(ids(f, "remote")).toEqual(["retry-stale-channel-post"]);
});

it("does not put a stale selected body on the channel while opening its POST connection", async () => {
	const f = await selectedPostFixture();
	f.seed("client", "blocked-before-signing");
	f.control.beforeOpen = () => {
		if (f.requests.length === 2) installChannelHistory(f, "client", "prepared");
	};
	expect(await selectedPost(f)).toMatchObject({ paused: true, opsOut: 0 });
	expect(posts(f)).toEqual([]);
	expect(ids(f, "remote")).toEqual([]);
	expect(outboundAck(f)).toBeNull();
	expect(channelSendReceipts(f)).toEqual([]);
});

it.each(["generation", "echo", "boundary", "ACK write"] as const)(
	"does not record a send receipt or ACK after a selected POST loses %s",
	async (kind) => {
		const f = await selectedPostFixture();
		f.seed("client", "unacknowledged-channel-post");
		f.control.afterDispatch = (request, response) => {
			if (request.method !== "POST") return response;
			expect(response.status).toBe(200);
			if (kind === "generation") installChannelHistory(f, "client", "cancelled");
			if (kind === "boundary")
				f.client.db
					.prepare("UPDATE sync_channel_progress SET snapshot_id = ? WHERE scope_id = ?")
					.run("different-boundary", SCOPE);
			if (kind === "ACK write")
				f.client.db.exec(`CREATE TRIGGER fail_selected_post_ack BEFORE UPDATE OF last_acked_cursor
					ON sync_channel_progress BEGIN SELECT RAISE(ABORT, 'controlled ACK write failure'); END`);
			if (kind !== "echo") return response;
			const body = JSON.parse(Buffer.from(response.bodyBytes).toString()) as Record<
				string,
				unknown
			>;
			return { ...response, bodyBytes: bytes({ ...body, [sourceField]: 1 }) };
		};
		expect(await selectedPost(f)).toMatchObject({ ok: false, opsOut: 0 });
		expect(ids(f, "remote")).toEqual(["unacknowledged-channel-post"]);
		expect(outboundAck(f)).toBeNull();
		expect(channelSendReceipts(f)).toEqual([]);
	},
);

it("holds a signed scoped POST with missing, stale or mismatched admission", async () => {
	const f = await selectedPostFixture();
	const op = f.seed("client", "refused-channel-post");
	const dispatch = createSyncChannelDispatcher({
		storeFactory: f.remote.storeFactory,
		...sourceSelection,
		...postSelection,
	});
	const body = { scope_id: SCOPE, sync_capability: "scoped", ops: [op] };
	const target = "/v1/ops";
	for (const candidate of [
		body,
		{ ...body, [sourceField]: 1 },
		{ ...body, [sourceField]: "0" },
		{ ...body, [sourceField]: 0, ops: [{ ...op, scope_id: "wrong-op-scope" }] },
	]) {
		const response = await dispatch(
			signedRequest(f.remote, { method: "POST", target, bodyBytes: bytes(candidate) }),
		);
		expect(response.status).toBe(503);
		expect(ids(f, "remote")).toEqual([]);
	}
	const readOnly = createSyncChannelDispatcher({
		storeFactory: f.remote.storeFactory,
		...sourceSelection,
	});
	const request = signedRequest(f.remote, {
		method: "POST",
		target,
		bodyBytes: bytes({ ...body, [sourceField]: 0 }),
	});
	expect((await readOnly(request)).status).toBe(503);
	expect(ids(f, "remote")).toEqual([]);
});

const selectedSnapshotBoundary = {
	generation: 7,
	snapshot_id: "selected-channel-snapshot",
	baseline_cursor: "2026-01-01T00:00:00Z|snapshot-baseline",
};

async function selectedSnapshotFixture(mode: "relay" | "noise-direct" = "relay") {
	const f = await fixture({ mode, ...snapshotSelection });
	for (const side of ["client", "remote"] as const) installChannelHistory(f, side);
	setSyncResetState(f.remote.store.db, selectedSnapshotBoundary, SCOPE);
	return f;
}

function pullSelectedSnapshot(f: Fixture) {
	return syncScopedChannelOnce({ ...f.options, ...snapshotSelection, limit: 1 });
}

function snapshotRequests(f: Fixture) {
	return f.requests.filter(({ url }) => new URL(url).pathname === "/v1/snapshot");
}

function expectUnchangedSnapshot(f: Fixture, before: ReturnType<typeof getSyncResetState>) {
	expect(cursor(f)).toEqual([null, null]);
	expect(selectedProgress(f)).toBeNull();
	expect(getSyncResetState(f.client.db, SCOPE)).toEqual(before);
	expect(posts(f)).toEqual([]);
}

const moveSource = "snapshot-move-source";
const movedSnapshotSelection = { legacySourceChannelSnapshotScopeIds: new Set([moveSource]) };
const oldMoveReceipt = {
	attempt_id: "snapshot-move",
	assignment_id: "snapshot-assignment",
	source_generation: 1,
};

async function snapshotMoveFixture(
	options: Parameters<typeof fixture>[0] = movedSnapshotSelection,
) {
	const f = await fixture(options);
	for (const db of [f.client.db, f.remote.store.db]) {
		db.prepare(`INSERT INTO replication_scopes
			(scope_id,label,kind,authority_type,coordinator_id,group_id,membership_epoch,status,created_at,updated_at)
			SELECT ?,?,kind,authority_type,coordinator_id,group_id,membership_epoch,status,created_at,updated_at
			FROM replication_scopes WHERE scope_id = ?`).run(moveSource, moveSource, SCOPE);
		db.prepare(`INSERT INTO scope_memberships
			(scope_id,device_id,role,status,membership_epoch,updated_at)
			SELECT ?,device_id,role,status,membership_epoch,updated_at
			FROM scope_memberships WHERE scope_id = ?`).run(moveSource, SCOPE);
		await refreshTestScopeRows(db, {
			[f.remote.localDeviceId]: f.remote.localPublicKey,
			[f.remote.peerDeviceId]: f.remote.peerPublicKey,
		});
	}
	setSyncResetState(f.remote.store.db, selectedSnapshotBoundary, SCOPE);
	return f;
}

function installMoveHistory(
	f: Fixture,
	side: "client" | "remote",
	latest?: "cancelled" | "prepared",
	author = f.remote.localDeviceId,
	scopes = { source: moveSource, destination: SCOPE },
) {
	const db = side === "client" ? f.client.db : f.remote.store.db;
	const request = { groupId: "fixture-group", sourceScopeId: scopes.source, nonce: "move-history" };
	const first: LegacySourceHistoryEntry = {
		key: {
			groupId: request.groupId,
			sourceScopeId: scopes.source,
			destinationScopeId: scopes.destination,
			attemptId: oldMoveReceipt.attempt_id,
			assignmentId: oldMoveReceipt.assignment_id,
		},
		sourceGeneration: 1,
		state: "committed",
		initiatorDeviceId: author,
		initiatorKeyId: "a".repeat(64),
		participantDeviceIds: [author],
	};
	const entries = latest
		? [
				first,
				{
					...first,
					sourceGeneration: 2,
					state: latest,
					key: {
						...first.key,
						attemptId: "later-move",
						assignmentId: "later-assignment",
						destinationScopeId: "later-dest",
					},
				},
			]
		: [first];
	db.exec(LEGACY_SOURCE_HISTORY_SCHEMA_SQL);
	installAuthoritativeLegacySourceHistory(
		db,
		{
			...request,
			request_nonce: request.nonce,
			complete: true,
			version: 2,
			sourceGeneration: entries.length,
			entries,
		},
		request,
	);
}

const otherPostSelection = { legacySourceChannelPostScopeIds: new Set([moveSource]) };

async function unrelatedPostFixture() {
	const f = await snapshotMoveFixture(otherPostSelection);
	incremental(f);
	return f;
}

function seedUnrelatedPost(f: Fixture, withReceipt: boolean) {
	const op = f.seed("client", "a-unrelated-move");
	const remote = f.remote.store.db;
	const payload = JSON.parse(op.payload_json ?? "{}");
	expect(
		applyFromAuthor(
			f.remote,
			f.remote.store,
			{
				...op,
				op_id: `${op.op_id}-old`,
				scope_id: moveSource,
				payload_json: JSON.stringify({
					...payload,
					scope_id: moveSource,
					body_text: "Retained source copy",
				}),
			},
			f.remote.localDeviceId,
		),
	).toMatchObject({ applied: 1 });
	ensureMemorySourceIdentitySchema(remote);
	remote.transaction(() =>
		verifyAuthenticatedMemorySource(remote, {
			entityId: op.entity_id,
			verifiedPeerDeviceId: f.remote.peerDeviceId,
		}),
	)();
	const metadata = {
		clock_device_id: f.remote.peerDeviceId,
		last_scope_reassignment: {
			operation_id: "fixture-op-move",
			memory_id: op.entity_id,
			old_scope_id: moveSource,
			new_scope_id: SCOPE,
			revision: 2,
			side: "new",
		},
		...(withReceipt ? { [LEGACY_SOURCE_RECEIPT_FIELD]: oldMoveReceipt } : {}),
	};
	f.client.db
		.prepare("UPDATE memory_items SET metadata_json = ?, rev = 2 WHERE import_key = ?")
		.run(JSON.stringify(metadata), op.entity_id);
	f.client.db
		.prepare("UPDATE replication_ops SET payload_json = ?, clock_rev = 2 WHERE op_id = ?")
		.run(JSON.stringify({ ...payload, metadata_json: metadata }), op.op_id);
	return op;
}

function postCopyScopes(f: Fixture, entityId: string) {
	return f.remote.store.db
		.prepare("SELECT scope_id FROM memory_items WHERE import_key = ? ORDER BY scope_id")
		.pluck()
		.all(entityId);
}

it.each([
	"refreshed proof",
	"sender pause",
	"receiver-only copy",
	"receipt changes after reply",
] as const)("keeps unrelated scoped POST traffic working with %s", async (kind) => {
	const f = await unrelatedPostFixture();
	const moved = seedUnrelatedPost(f, kind !== "receiver-only copy");
	const plain = f.seed("client", "z-unrelated-plain");
	const author = f.remote.peerDeviceId;
	installMoveHistory(f, "client", kind === "sender pause" ? "prepared" : "cancelled", author);
	installMoveHistory(f, "remote", "cancelled", author);
	const replies: Array<{ status: number; scopeId: unknown }> = [];
	f.control.afterDispatch = (request, response) => {
		if (request.method !== "POST") return response;
		const reply = JSON.parse(Buffer.from(response.bodyBytes).toString()) as Record<string, unknown>;
		replies.push({ status: response.status, scopeId: reply.scope_id });
		expect(JSON.parse(Buffer.from(request.bodyBytes).toString())).not.toHaveProperty(sourceField);
		if (kind === "receipt changes after reply")
			f.client.db
				.prepare("UPDATE memory_items SET metadata_json = '{}' WHERE import_key = ?")
				.run(moved.entity_id);
		return response;
	};
	const result = await syncScopedChannelOnce({ ...f.options, ...otherPostSelection });
	if (kind === "refreshed proof") {
		expect(result).toMatchObject({ ok: true, opsOut: 2 });
		expect(postCopyScopes(f, moved.entity_id)).toEqual([SCOPE]);
		expect(outboundAck(f)).toBe(`${plain.created_at}|${plain.op_id}`);
		expect(channelSendReceipts(f)).toEqual([moved.op_id, plain.op_id]);
	} else {
		expect(result).toMatchObject({ paused: true, opsOut: 1 });
		expect(postCopyScopes(f, moved.entity_id)).toEqual([
			kind === "receipt changes after reply" ? SCOPE : moveSource,
		]);
		expect(outboundAck(f)).toBeNull();
		expect(channelSendReceipts(f)).toEqual([plain.op_id]);
	}
	expect(postCopyScopes(f, plain.entity_id)).toEqual([SCOPE]);
	if (kind === "receiver-only copy")
		expect(replies).toEqual([
			{ status: 503, scopeId: undefined },
			{ status: 503, scopeId: undefined },
			{ status: 200, scopeId: SCOPE },
		]);
	else expect(replies).toEqual([{ status: 200, scopeId: SCOPE }]);
	assertSignedScope(f);
});

it("sends later scoped POST pages while the first op is held and retries it when released", async () => {
	const f = await unrelatedPostFixture();
	const moved = seedUnrelatedPost(f, true);
	const plain = f.seed("client", "b-unrelated-plain");
	const author = f.remote.peerDeviceId;
	installMoveHistory(f, "client", "prepared", author);
	installMoveHistory(f, "remote", "cancelled", author);
	const sync = () => syncScopedChannelOnce({ ...f.options, ...otherPostSelection, limit: 1 });

	expect(await sync()).toMatchObject({ paused: true, opsOut: 1 });
	expect(postCopyScopes(f, plain.entity_id)).toEqual([SCOPE]);
	expect(postCopyScopes(f, moved.entity_id)).toEqual([moveSource]);
	expect(outboundAck(f)).toBeNull();

	const later = f.seed("client", "c-unrelated-later");
	expect(await sync()).toMatchObject({ paused: true });
	expect(postCopyScopes(f, later.entity_id)).toEqual([SCOPE]);
	expect(postCopyScopes(f, moved.entity_id)).toEqual([moveSource]);
	expect(outboundAck(f)).toBeNull();
	expect(channelSendReceipts(f)).toEqual([plain.op_id, later.op_id]);

	installMoveHistory(f, "client", "cancelled", author);
	expect(await sync()).toMatchObject({ ok: true, opsOut: 1 });
	expect(postCopyScopes(f, moved.entity_id)).toEqual([SCOPE]);
	expect(outboundAck(f)).toBe(`${moved.created_at}|${moved.op_id}`);
	expect(channelSendReceipts(f)).toEqual([moved.op_id, plain.op_id, later.op_id]);

	expect(await sync()).toMatchObject({ ok: true, opsOut: 1 });
	expect(await sync()).toMatchObject({ ok: true, opsOut: 1 });
	expect(outboundAck(f)).toBe(`${later.created_at}|${later.op_id}`);
});

function seedSnapshotMove(f: Fixture, { large = false, freshReceiver = false } = {}) {
	// Two ordinary payload lengths exceed one real Viewer page; stable keys order the move first.
	const body = large ? "Ordinary snapshot content. ".repeat(21_000) : "Moved snapshot content";
	const author = f.remote.localDeviceId;
	const remoteDb = f.remote.store.db;
	const moved = f.seed("remote", "moved-in-snapshot", body);
	const plain = f.seed("remote", "plain-edit", body);
	const key = (index: number) =>
		`memory-source-v1:${Buffer.from(author).toString("base64url")}:00000000-0000-4000-8000-00000000000${index}`;
	const assignKey = remoteDb.prepare("UPDATE memory_items SET import_key = ? WHERE import_key = ?");
	assignKey.run(key(1), moved.entity_id);
	assignKey.run(key(2), plain.entity_id);
	remoteDb.prepare("UPDATE memory_items SET metadata_json = ?, rev = 2 WHERE import_key = ?").run(
		JSON.stringify({
			clock_device_id: author,
			last_scope_reassignment: { old_scope_id: moveSource, new_scope_id: SCOPE },
			[LEGACY_SOURCE_RECEIPT_FIELD]: oldMoveReceipt,
		}),
		key(1),
	);
	verifySnapshotMoveAuthor(remoteDb, key(1), author);
	if (!freshReceiver) seedOldSnapshotCopy(f, moved, key(1));
	return key(1);
}

function seedOldSnapshotCopy(f: Fixture, moved: ReturnType<Fixture["seed"]>, key: string) {
	const payload = JSON.parse(moved.payload_json ?? "{}");
	expect(
		applyFromAuthor(
			f.remote,
			f.client,
			{
				...moved,
				entity_id: key,
				scope_id: moveSource,
				payload_json: JSON.stringify({
					...payload,
					scope_id: moveSource,
					body_text: "Old source copy",
				}),
			},
			f.remote.peerDeviceId,
		),
	).toMatchObject({ applied: 1 });
	verifySnapshotMoveAuthor(f.client.db, key, f.remote.localDeviceId);
}

function verifySnapshotMoveAuthor(db: Fixture["client"]["db"], key: string, author: string) {
	ensureMemorySourceIdentitySchema(db);
	db.transaction(() =>
		verifyAuthenticatedMemorySource(db, { entityId: key, verifiedPeerDeviceId: author }),
	)();
}

const laterSnapshotBody = "A later destination edit";

function editSnapshotMoveByOtherMember(f: Fixture, key: string) {
	f.remote.store.db
		.prepare(`UPDATE memory_items SET body_text = ?, rev = 3,
			metadata_json = json_set(metadata_json, '$.clock_device_id', ?) WHERE import_key = ?`)
		.run(laterSnapshotBody, f.remote.peerDeviceId, key);
}

function movedSnapshotRows(f: Fixture, entityId: string) {
	return f.client.db
		.prepare("SELECT scope_id FROM memory_items WHERE import_key = ? ORDER BY scope_id")
		.pluck()
		.all(entityId);
}

function wireMoveReceipt(items: SyncMemorySnapshotItem[]) {
	const moved = items.find((item) => item.payload_json?.includes(LEGACY_SOURCE_RECEIPT_FIELD));
	const payload = JSON.parse(moved?.payload_json ?? "{}") as {
		metadata_json?: Record<string, unknown>;
	};
	return payload.metadata_json?.[LEGACY_SOURCE_RECEIPT_FIELD];
}

it("refreshes an authored receipt across real signed snapshot pages and applies the authorized move", async () => {
	const f = await snapshotMoveFixture();
	const moved = seedSnapshotMove(f, { large: true });
	for (const side of ["client", "remote"] as const) installMoveHistory(f, side, "cancelled");
	const replica = f.seed("client", "not-the-sender");
	const forwardedPayload = JSON.parse(replica.payload_json ?? "{}");
	expect(
		applyFromAuthor(
			f.remote,
			f.remote.store,
			{
				...replica,
				payload_json: JSON.stringify({
					...forwardedPayload,
					metadata_json: { [LEGACY_SOURCE_RECEIPT_FIELD]: oldMoveReceipt },
				}),
			},
			f.remote.localDeviceId,
		),
	).toMatchObject({ applied: 1 });
	const pages: SyncMemorySnapshotItem[][] = [];
	f.control.afterDispatch = (request, response) => {
		if (new URL(request.url).pathname !== "/v1/snapshot") return response;
		expect(ids(f, "client")).toEqual(["not-the-sender"]);
		expect(movedSnapshotRows(f, moved)).toEqual([moveSource]);
		pages.push(JSON.parse(new TextDecoder().decode(response.bodyBytes)).items);
		return response;
	};
	expect(await syncScopedChannelOnce({ ...f.options, ...movedSnapshotSelection })).toMatchObject({
		ok: true,
		bootstrapped: true,
		opsIn: 2,
	});
	expect(pages).toHaveLength(2);
	for (const request of snapshotRequests(f))
		expect(new URL(request.url).searchParams.get("source_device_id")).toBe(f.remote.localDeviceId);
	expect(wireMoveReceipt(pages.flat())).toEqual({ ...oldMoveReceipt, source_generation: 2 });
	expect(pages.flat().map(({ entity_id }) => entity_id)).not.toContain(replica.entity_id);
	expect(movedSnapshotRows(f, moved)).toEqual([SCOPE]);
	expect(cursor(f)[0]).toBe(selectedSnapshotBoundary.baseline_cursor);
	expect(selectedProgress(f)).toMatchObject(selectedSnapshotBoundary);
	const stored = f.remote.store.db
		.prepare("SELECT metadata_json FROM memory_items WHERE import_key = ?")
		.pluck()
		.get(moved);
	expect(JSON.parse(String(stored))[LEGACY_SOURCE_RECEIPT_FIELD]).toEqual(oldMoveReceipt);
	assertSignedScope(f);
});

it.each([
	"advance after page one",
	"pause after page one",
	"already paused",
	"receiver advances",
] as const)(
	"holds the whole snapshot when the move source is stale or paused: %s",
	async (scenario) => {
		const f = await snapshotMoveFixture();
		const moved = seedSnapshotMove(f, { large: true });
		installMoveHistory(f, "client");
		installMoveHistory(f, "remote", scenario === "already paused" ? "prepared" : undefined);
		const before = getSyncResetState(f.client.db, SCOPE);
		const statuses: number[] = [];
		f.control.afterDispatch = (request, response) => {
			if (new URL(request.url).pathname !== "/v1/snapshot") return response;
			statuses.push(response.status);
			if (scenario === "receiver advances" && statuses.length === 2)
				installMoveHistory(f, "client", "cancelled");
			if (scenario !== "receiver advances" && statuses.length === 1 && response.status === 200)
				installMoveHistory(
					f,
					"remote",
					scenario === "advance after page one" ? "cancelled" : "prepared",
				);
			return response;
		};
		expect(await syncScopedChannelOnce({ ...f.options, ...movedSnapshotSelection })).toMatchObject({
			paused: true,
			opsIn: 0,
		});
		if (scenario === "already paused") expect(statuses).toEqual([503]);
		else if (scenario === "receiver advances") expect(statuses).toEqual([200, 200]);
		else expect(statuses).toEqual([200, 503]);
		expect(movedSnapshotRows(f, moved)).toEqual([moveSource]);
		expect(ids(f, "client")).toEqual([]);
		expectUnchangedSnapshot(f, before);
	},
);

it("does not let a refreshed snapshot receipt replace a copy after source access is revoked", async () => {
	const f = await snapshotMoveFixture();
	const moved = seedSnapshotMove(f);
	for (const side of ["client", "remote"] as const) installMoveHistory(f, side, "cancelled");
	f.client.db
		.prepare("DELETE FROM scope_memberships WHERE scope_id = ? AND device_id = ?")
		.run(moveSource, f.remote.localDeviceId);
	const before = getSyncResetState(f.client.db, SCOPE);
	expect(await syncScopedChannelOnce({ ...f.options, ...movedSnapshotSelection })).toMatchObject({
		paused: true,
		opsIn: 0,
	});
	expect(movedSnapshotRows(f, moved)).toEqual([moveSource]);
	expectUnchangedSnapshot(f, before);
});

it.each([
	{ receiver: "fresh", freshReceiver: true },
	{ receiver: "holding the fenced source copy", freshReceiver: false },
])(
	"serves a later destination edit with a stale move receipt to a receiver $receiver",
	async ({ freshReceiver }) => {
		const f = await snapshotMoveFixture();
		const moved = seedSnapshotMove(f, { freshReceiver });
		editSnapshotMoveByOtherMember(f, moved);
		installMoveHistory(f, "client");
		installMoveHistory(f, "remote", "prepared");
		const wire: SyncMemorySnapshotItem[] = [];
		f.control.afterDispatch = (request, response) => {
			if (new URL(request.url).pathname === "/v1/snapshot" && response.status === 200)
				wire.push(...JSON.parse(new TextDecoder().decode(response.bodyBytes)).items);
			return response;
		};

		const result = await syncScopedChannelOnce({ ...f.options, ...movedSnapshotSelection });

		const item = wire.find(({ entity_id }) => entity_id === moved);
		expect(item).toMatchObject({ clock_rev: 3, clock_device_id: f.remote.peerDeviceId });
		const payload = JSON.parse(item?.payload_json ?? "{}");
		expect(payload).toMatchObject({
			scope_id: SCOPE,
			origin_device_id: f.remote.localDeviceId,
			body_text: laterSnapshotBody,
		});
		expect(payload.metadata_json).not.toHaveProperty(LEGACY_SOURCE_RECEIPT_FIELD);
		const stored = f.remote.store.db
			.prepare("SELECT metadata_json FROM memory_items WHERE import_key = ?")
			.pluck()
			.get(moved);
		expect(JSON.parse(String(stored))[LEGACY_SOURCE_RECEIPT_FIELD]).toEqual(oldMoveReceipt);
		expect(result).toMatchObject({ ok: true, bootstrapped: true, opsIn: 2 });
		expect(selectedProgress(f)).toMatchObject(selectedSnapshotBoundary);
		const copies = f.client.db
			.prepare(
				"SELECT scope_id, body_text FROM memory_items WHERE import_key = ? ORDER BY scope_id",
			)
			.all(moved);
		const expectedCopies = [{ scope_id: SCOPE, body_text: laterSnapshotBody }];
		if (!freshReceiver) expectedCopies.push({ scope_id: moveSource, body_text: "Old source copy" });
		expect(copies).toEqual(expectedCopies);
	},
);

it("bootstraps an author reassignment without the previous destination's receipt", async () => {
	const f = await snapshotMoveFixture();
	const moved = seedSnapshotMove(f, { freshReceiver: true });
	installMoveHistory(f, "remote", undefined, f.remote.localDeviceId, {
		source: "original-source",
		destination: moveSource,
	});
	const store = f.remote.store;
	const id = store.db
		.prepare("UPDATE memory_items SET scope_id = ? WHERE import_key = ? RETURNING id")
		.pluck()
		.get(moveSource, moved) as number;
	store.reassignMemoryScope(id, SCOPE);
	const receipt = (db: Fixture["client"]["db"]) =>
		db
			.prepare("SELECT json_extract(metadata_json, ?) FROM memory_items WHERE import_key = ?")
			.pluck()
			.get(`$.${LEGACY_SOURCE_RECEIPT_FIELD}`, moved);
	expect(JSON.parse(String(receipt(store.db)))).toEqual(oldMoveReceipt);

	expect(await syncScopedChannelOnce({ ...f.options, ...movedSnapshotSelection })).toMatchObject({
		ok: true,
		bootstrapped: true,
		opsIn: 2,
	});
	expect(movedSnapshotRows(f, moved)).toEqual([SCOPE]);
	expect(receipt(f.client.db)).toBeNull();
	expect(JSON.parse(String(receipt(store.db)))).toEqual(oldMoveReceipt);
});

it("keeps unrelated authored plain edits available while the move source is paused", async () => {
	const f = await snapshotMoveFixture();
	for (const side of ["client", "remote"] as const) installMoveHistory(f, side, "prepared");
	f.seed("remote", "plain-authored-edit");
	expect(await syncScopedChannelOnce({ ...f.options, ...movedSnapshotSelection })).toMatchObject({
		ok: true,
		opsIn: 1,
	});
	expect(ids(f, "client")).toEqual(["plain-authored-edit"]);
});

it("bootstraps a memory moved away and back while the original attachment source is paused", async () => {
	const f = await snapshotMoveFixture();
	const moved = seedSnapshotMove(f, { freshReceiver: true });
	const store = f.remote.store;
	const intermediate = "intermediate-scope";
	store.db
		.prepare(`INSERT INTO replication_scopes
		(scope_id,label,kind,authority_type,coordinator_id,group_id,membership_epoch,status,created_at,updated_at)
		SELECT ?,?,kind,authority_type,coordinator_id,group_id,membership_epoch,status,created_at,updated_at
		FROM replication_scopes WHERE scope_id = ?`)
		.run(intermediate, intermediate, SCOPE);
	store.db
		.prepare(`INSERT INTO scope_memberships
		(scope_id,device_id,role,status,membership_epoch,updated_at)
		SELECT ?,device_id,role,status,membership_epoch,updated_at
		FROM scope_memberships WHERE scope_id = ?`)
		.run(intermediate, SCOPE);
	await refreshTestScopeRows(store.db, {
		[f.remote.localDeviceId]: f.remote.localPublicKey,
		[f.remote.peerDeviceId]: f.remote.peerPublicKey,
	});
	const id = store.db
		.prepare("SELECT id FROM memory_items WHERE import_key = ?")
		.pluck()
		.get(moved) as number;
	store.reassignMemoryScope(id, intermediate);
	store.reassignMemoryScope(id, SCOPE);
	installMoveHistory(f, "remote", "prepared");

	expect(await syncScopedChannelOnce({ ...f.options, ...movedSnapshotSelection })).toMatchObject({
		ok: true,
		bootstrapped: true,
		opsIn: 2,
	});
	expect(movedSnapshotRows(f, moved)).toEqual([SCOPE]);
	const receipt = f.client.db
		.prepare("SELECT json_extract(metadata_json, ?) FROM memory_items WHERE import_key = ?")
		.pluck()
		.get(`$.${LEGACY_SOURCE_RECEIPT_FIELD}`, moved);
	expect(receipt).toBeNull();
});

it("leaves ordinary v1 snapshot receipts and continuation unchanged", async () => {
	const f = await snapshotMoveFixture();
	const moved = seedSnapshotMove(f);
	editSnapshotMoveByOtherMember(f, moved);
	installMoveHistory(f, "remote", "prepared");
	const dispatch = createSyncChannelDispatcher({ storeFactory: f.remote.storeFactory });
	const target = `/v1/snapshot?${new URLSearchParams({
		scope_id: SCOPE,
		limit: "1",
		generation: String(selectedSnapshotBoundary.generation),
		snapshot_id: selectedSnapshotBoundary.snapshot_id,
		baseline_cursor: selectedSnapshotBoundary.baseline_cursor,
	})}`;
	const response = await dispatch(signedRequest(f.remote, { target }));
	expect(response.status).toBe(200);
	const page = JSON.parse(new TextDecoder().decode(response.bodyBytes));
	expect(page.items[0]).toMatchObject({ entity_id: moved, clock_device_id: f.remote.peerDeviceId });
	expect(wireMoveReceipt(page.items)).toEqual(oldMoveReceipt);
	expect(page.next_page_token).toBe(`${page.items[0].entity_id}|1`);
	expect(page).not.toHaveProperty(sourceField);
});

it.each(["relay", "noise-direct"] as const)(
	"merges a source-only snapshot bound to the same generation on every %s page",
	async (mode) => {
		const f = await selectedSnapshotFixture(mode);
		for (const side of ["client", "remote"] as const) installChannelHistory(f, side, "cancelled");
		f.seed("remote", "snapshot-remote-one");
		f.seed("remote", "snapshot-remote-two");
		const replica = f.seed("client", "local-original");
		expect(
			applyFromAuthor(f.remote, f.remote.store, replica, f.remote.localDeviceId),
		).toMatchObject({ applied: 1 });
		const states: unknown[][] = [];
		const replies: Record<string, unknown>[] = [];
		f.control.afterDispatch = (request, response) => {
			if (new URL(request.url).pathname !== "/v1/snapshot") return response;
			states.push(ids(f, "client"));
			replies.push(JSON.parse(new TextDecoder().decode(response.bodyBytes)));
			return response;
		};
		expect(await pullSelectedSnapshot(f)).toMatchObject({
			ok: true,
			bootstrapped: true,
			opsIn: 2,
			opsOut: 0,
		});
		const pages = snapshotRequests(f);
		expect(pages.length).toBeGreaterThanOrEqual(2);
		expect(states).toEqual(pages.map(() => ["local-original"]));
		for (const request of pages) {
			const params = new URL(request.url).searchParams;
			expect(params.getAll(sourceField)).toEqual(["1"]);
			expect(params.getAll("source_device_id")).toEqual([f.remote.localDeviceId]);
		}
		for (const reply of replies)
			expect(reply).toMatchObject({
				scope_id: SCOPE,
				[sourceField]: 1,
				source_device_id: f.remote.localDeviceId,
				...selectedSnapshotBoundary,
			});
		expect(ids(f, "client")).toEqual([
			"local-original",
			"snapshot-remote-one",
			"snapshot-remote-two",
		]);
		expect(cursor(f)[0]).toBe(selectedSnapshotBoundary.baseline_cursor);
		expect(getSyncResetState(f.client.db, SCOPE)).toMatchObject(selectedSnapshotBoundary);
		expect(selectedProgress(f)).toMatchObject({
			...selectedSnapshotBoundary,
			last_acked_cursor: null,
		});
		expect(posts(f)).toEqual([]);
		assertSignedScope(f);
	},
);

it("requires one signed snapshot source and generation without opening the unpaired ops path", async () => {
	const f = await selectedSnapshotFixture();
	const dispatch = createSyncChannelDispatcher({
		storeFactory: f.remote.storeFactory,
		...snapshotSelection,
	});
	const target = `/v1/snapshot?${new URLSearchParams({
		scope_id: SCOPE,
		generation: String(selectedSnapshotBoundary.generation),
		snapshot_id: selectedSnapshotBoundary.snapshot_id,
		baseline_cursor: selectedSnapshotBoundary.baseline_cursor,
	})}`;
	const source = encodeURIComponent(f.remote.localDeviceId);
	for (const url of [
		`${target}&${sourceField}=0`,
		`${target}&${sourceField}=0&source_device_id=${source}&source_device_id=${source}`,
		`${target}&${sourceField}=0&source_device_id=${f.remote.peerDeviceId}`,
		`${target}&${sourceField}=1&source_device_id=${source}`,
		`${target}&source_device_id=${source}`,
		`/v1/ops?scope_id=${SCOPE}&${sourceField}=0`,
	]) {
		const response = await dispatch(signedRequest(f.remote, { target: url }));
		expect(response.status).toBe(503);
		expect(JSON.parse(new TextDecoder().decode(response.bodyBytes))).toMatchObject({
			error: "transfer_paused",
		});
	}
	const request = signedRequest(f.remote, {
		target: `${target}&${sourceField}=0&source_device_id=${source}`,
	});
	const tampered = request.target.replace(`${sourceField}=0`, `${sourceField}=1`);
	expect((await dispatch({ ...request, target: tampered, url: ORIGIN + tampered })).status).toBe(
		401,
	);
});

const interruptedSnapshot = [
	"generation",
	"scope",
	"device",
	"boundary",
	"foreign item",
	"continuation",
] as const;

function corruptSnapshot(
	body: Record<string, unknown>,
	kind: (typeof interruptedSnapshot)[number],
	previousToken: string,
) {
	if (kind === "generation") body[sourceField] = 1;
	if (kind === "scope") body.scope_id = "other-scope";
	if (kind === "device") body.source_device_id = "other-device";
	if (kind === "boundary") body.snapshot_id = "different-boundary";
	if (kind === "foreign item") {
		if (!Array.isArray(body.items) || !body.items[0])
			throw new Error("expected a later snapshot item");
		body.items = [{ ...body.items[0], entity_id: `memory-source-v1:b3RoZXI:${randomUUID()}` }];
	}
	if (kind === "continuation") {
		body.has_more = true;
		body.next_page_token = previousToken;
	}
}

it.each(interruptedSnapshot)(
	"does not apply an earlier page if a later snapshot page has bad %s",
	async (kind) => {
		const f = await selectedSnapshotFixture();
		const before = getSyncResetState(f.client.db, SCOPE);
		f.seed("remote", "snapshot-first");
		f.seed("remote", "snapshot-second");
		f.control.afterDispatch = (request, response) => {
			const token = new URL(request.url).searchParams.get("page_token");
			if (!token || response.status !== 200) return response;
			const body = JSON.parse(new TextDecoder().decode(response.bodyBytes)) as Record<
				string,
				unknown
			>;
			corruptSnapshot(body, kind, token);
			return { ...response, bodyBytes: bytes(body) };
		};
		expect(await pullSelectedSnapshot(f)).toMatchObject({ ok: false, opsIn: 0, opsOut: 0 });
		expect(snapshotRequests(f)).toHaveLength(2);
		expect(ids(f, "client")).toEqual([]);
		expectUnchangedSnapshot(f, before);
	},
);

it("preserves a new local copy written while an initially empty scope downloads a snapshot", async () => {
	const f = await selectedSnapshotFixture();
	f.seed("remote", "selected-from-peer");
	f.control.afterDispatch = (request, response) => {
		if (new URL(request.url).pathname === "/v1/snapshot")
			f.seed("client", "arrived-during-download");
		return response;
	};
	expect(await pullSelectedSnapshot(f)).toMatchObject({
		ok: true,
		bootstrapped: true,
		opsIn: 1,
		opsOut: 0,
	});
	expect(ids(f, "client")).toEqual(["arrived-during-download", "selected-from-peer"]);
});

it.each(["remote pause", "local generation", "completion write"] as const)(
	"holds snapshot content, cursor, reset and completion on %s",
	async (kind) => {
		const f = await selectedSnapshotFixture();
		const before = getSyncResetState(f.client.db, SCOPE);
		f.seed("remote", "snapshot-first");
		f.seed("remote", "snapshot-second");
		if (kind === "completion write") {
			expect(selectedProgress(f)).toBeNull();
			f.client.db.exec(`CREATE TRIGGER fail_snapshot_completion BEFORE INSERT ON sync_channel_progress
				BEGIN SELECT RAISE(ABORT, 'controlled completion failure'); END`);
		}
		const statuses: number[] = [];
		f.control.afterDispatch = (request, response) => {
			const url = new URL(request.url);
			if (url.pathname !== "/v1/snapshot") return response;
			statuses.push(response.status);
			if (kind === "remote pause" && !url.searchParams.has("page_token"))
				installChannelHistory(f, "remote", "prepared");
			if (kind === "local generation" && url.searchParams.has("page_token"))
				installChannelHistory(f, "client", "cancelled");
			return response;
		};
		const result = await pullSelectedSnapshot(f);
		expect(result).toMatchObject({ ok: false, opsIn: 0, opsOut: 0 });
		if (kind !== "completion write") expect(result.paused).toBe(true);
		expect(ids(f, "client")).toEqual([]);
		expectUnchangedSnapshot(f, before);
		expect(statuses).toEqual(kind === "remote pause" ? [200, 503] : [200, 200]);
	},
);

it.each(["relay", "noise-direct"] as const)(
	"pairs a signed generation-bound ops read over %s without pushing",
	async (mode) => {
		const f = await selectedFixture(mode);
		for (const side of ["client", "remote"] as const) installChannelHistory(f, side, "cancelled");
		f.seed("client", "pending-outbound");
		const op = f.seed("remote", "selected-inbound");
		const responses: unknown[] = [];
		f.control.afterDispatch = (request, response) => {
			if (new URL(request.url).pathname !== "/v1/ops") return response;
			responses.push(JSON.parse(new TextDecoder().decode(response.bodyBytes)));
			// Any write makes the source decide about the ready page again, with the same admission.
			f.remote.store.db.exec("UPDATE sessions SET ended_at = started_at");
			return response;
		};
		expect(await pullSelected(f)).toMatchObject({ ok: true, opsIn: 1, opsOut: 0 });
		expect(f.requests.map((request) => new URL(request.url).pathname)).toEqual([
			"/v1/status",
			"/v1/ops",
		]);
		expect(new URL(f.requests[1]?.url ?? ORIGIN).searchParams.get(sourceField)).toBe("1");
		expect(responses).toEqual([expect.objectContaining({ scope_id: SCOPE, [sourceField]: 1 })]);
		expect(cursor(f)[0]).toBe(`${op.created_at}|${op.op_id}`);
		expect(ids(f, "client")).toEqual(["pending-outbound", "selected-inbound"]);
		expect(ids(f, "remote")).toEqual(["selected-inbound"]);
		expect(selectedProgress(f)).toMatchObject({ last_acked_cursor: null });
		assertSignedScope(f);
	},
);

it("rejects missing, duplicate and stale signed channel admissions and unfenced snapshots", async () => {
	const f = await selectedFixture();
	const dispatch = createSyncChannelDispatcher({
		storeFactory: f.remote.storeFactory,
		...sourceSelection,
	});
	const query = `scope_id=${SCOPE}`;
	for (const target of [
		`/v1/ops?${query}`,
		`/v1/ops?${query}&${sourceField}=1`,
		`/v1/ops?${query}&${sourceField}=0&${sourceField}=0`,
		`/v1/snapshot?${query}&${sourceField}=0`,
	]) {
		const response = await dispatch(signedRequest(f.remote, { target }));
		expect(response.status).toBe(503);
		expect(JSON.parse(new TextDecoder().decode(response.bodyBytes))).toMatchObject({
			error: "transfer_paused",
		});
	}
	const request = signedRequest(f.remote, { target: `/v1/ops?${query}&${sourceField}=0` });
	const tampered = `${request.target.slice(0, -1)}1`;
	expect((await dispatch({ ...request, target: tampered, url: ORIGIN + tampered })).status).toBe(
		401,
	);
});

it("does not fall back to regular channel bootstrap if a selected scope has no cursor", async () => {
	const f = await selectedFixture();
	f.client.db
		.prepare("UPDATE replication_cursors_v2 SET last_applied_cursor = NULL WHERE scope_id = ?")
		.run(SCOPE);
	expect(await pullSelected(f)).toMatchObject({ paused: true, opsIn: 0, opsOut: 0 });
	expect(f.requests.map((request) => new URL(request.url).pathname)).toEqual(["/v1/status"]);
	expect(cursor(f)[0]).toBeNull();
	expect(selectedProgress(f)).toBeNull();
});

it("holds ready changes once their source moved to another generation", async () => {
	const f = await selectedFixture();
	f.seed("remote", "held-inbound");
	const replies = observePageReplies({ path: "/v1/ops", scopeId: SCOPE });
	f.control.afterDispatch = (request, response) => {
		if (new URL(request.url).pathname === "/v1/ops")
			installChannelHistory(f, "remote", "cancelled");
		return response;
	};

	expect(await pullSelected(f)).toMatchObject({ paused: true, opsIn: 0, opsOut: 0 });
	expect(replies).toEqual([[503, { error: "transfer_paused" }]]);
	expect(cursor(f)[0]).toBe(INITIAL_CURSOR);
});

it.each(["missing echo", "stale echo", "other scope", "remote pause", "local change"] as const)(
	"holds content, cursors and completion for %s",
	async (kind) => {
		const f = await selectedFixture();
		f.seed("remote", "held-inbound");
		const before = seedSelectedProgress(f);
		f.control.beforeDispatch = (request) => {
			if (kind === "remote pause" && new URL(request.url).pathname === "/v1/ops")
				installChannelHistory(f, "remote", "prepared");
		};
		f.control.afterDispatch = (request, response) => {
			if (new URL(request.url).pathname !== "/v1/ops" || response.status !== 200) return response;
			if (kind === "local change") installChannelHistory(f, "client", "cancelled");
			if (kind === "local change") return response;
			const body = JSON.parse(new TextDecoder().decode(response.bodyBytes)) as Record<
				string,
				unknown
			>;
			if (kind === "missing echo") delete body[sourceField];
			if (kind === "stale echo") body[sourceField] = 1;
			if (kind === "other scope") body.scope_id = "other-channel-scope";
			return { ...response, bodyBytes: bytes(body) };
		};
		expect(await pullSelected(f)).toMatchObject({ paused: true, opsIn: 0, opsOut: 0 });
		expect(ids(f, "client")).toEqual([]);
		expect(cursor(f)[0]).toBe(INITIAL_CURSOR);
		expect(selectedProgress(f)).toEqual(before);
		expect(posts(f)).toEqual([]);
	},
);

it.each([
	"current",
	"missing echo",
	"stale echo",
	"other scope",
	"local generation changes",
	"remote generation changes",
] as const)("handles a selected oversized pull with %s", async (kind) => {
	const limit = 4096;
	const f = await selectedFixture("relay", limit);
	const before = seedSelectedProgress(f);
	f.seed("remote", "a-small");
	const op = f.seed("remote", "z-oversized", "x".repeat(limit * 2));
	f.control.beforeDispatch = (request) => {
		if (kind === "remote generation changes" && new URL(request.url).pathname === "/v1/ops")
			installChannelHistory(f, "remote", "cancelled");
	};
	f.control.afterDispatch = (request, response) => {
		if (new URL(request.url).pathname !== "/v1/ops") return response;
		const body = JSON.parse(new TextDecoder().decode(response.bodyBytes)) as Record<
			string,
			unknown
		>;
		if (kind === "remote generation changes") {
			expect(response.status).toBe(503);
			expect(body).toEqual({ error: "transfer_paused", scope_id: SCOPE });
			return response;
		}
		expect(response.status).toBe(409);
		expect(body).toMatchObject({
			error: "sync_entry_too_large",
			key: op.op_id,
			scope_id: SCOPE,
			[sourceField]: 0,
		});
		if (kind === "missing echo") delete body[sourceField];
		if (kind === "stale echo") body[sourceField] = 1;
		if (kind === "other scope") body.scope_id = "another-scope";
		if (kind === "local generation changes") installChannelHistory(f, "client", "cancelled");
		return { ...response, bodyBytes: bytes(body) };
	};

	const result = await pullSelected(f);

	expect(result).toMatchObject({ ok: false, opsIn: 0, opsOut: 0 });
	if (kind === "current") {
		expect(result.paused).toBeUndefined();
		expect(result.entryTooLarge).toEqual({
			kind: "op",
			key: op.op_id,
			bytes: expect.any(Number),
			limit,
		});
		expect(result.entryTooLarge?.bytes).toBeGreaterThan(limit);
		expect(result.error).toContain("Trim or delete the memory on the peer");
	} else {
		expect(result.paused).toBe(true);
		expect(result.entryTooLarge).toBeUndefined();
	}
	expect(ids(f, "client")).toEqual([]);
	expect(cursor(f)[0]).toBe(INITIAL_CURSOR);
	expect(selectedProgress(f)).toEqual(before);
	expect(posts(f)).toEqual([]);
});

it("keeps unrelated channel bootstrap and push available without a generation", async () => {
	const unrelated = new Set(["unrelated-scope"]);
	const unrelatedSelection = {
		legacySourceChannelOpsScopeIds: unrelated,
		legacySourceChannelSnapshotScopeIds: unrelated,
	};
	const f = await fixture(unrelatedSelection);
	f.seed("client", "ordinary-push");
	f.seed("remote", "ordinary-snapshot");
	expect(await syncScopedChannelOnce({ ...f.options, ...unrelatedSelection })).toMatchObject({
		ok: true,
		bootstrapped: true,
		opsIn: 1,
		opsOut: 1,
	});
	expect(snapshotCount(f.requests)).toBe(1);
	expect(posts(f)).toHaveLength(1);
	expect(f.requests.every(({ url }) => !new URL(url).searchParams.has(sourceField))).toBe(true);
	expect(ids(f, "client")).toEqual(["ordinary-push", "ordinary-snapshot"]);
	expect(ids(f, "remote")).toEqual(["ordinary-push", "ordinary-snapshot"]);
});

it("rolls back selected content and its cursor if saving channel completion fails", async () => {
	const f = await selectedFixture();
	const before = seedSelectedProgress(f);
	f.seed("remote", "discard-inbound");
	f.client.db.exec(`CREATE TRIGGER fail_selected_completion BEFORE INSERT ON sync_channel_progress
		BEGIN SELECT RAISE(ABORT, 'controlled completion failure'); END`);
	expect(await pullSelected(f)).toMatchObject({ ok: false, opsIn: 0, opsOut: 0 });
	expect(ids(f, "client")).toEqual([]);
	expect(cursor(f)[0]).toBe(INITIAL_CURSOR);
	expect(selectedProgress(f)).toEqual(before);
	expect(posts(f)).toEqual([]);
});

it.each([false, true])(
	"clears only scoped progress for a matching reset (late pause %s)",
	async (late) => {
		const f = await selectedFixture();
		setSyncResetState(
			f.remote.store.db,
			{ retained_floor_cursor: "2025-12-31T00:00:00Z|pruned" },
			SCOPE,
		);
		const before = seedSelectedProgress(f);
		const unrelated = seedUnrelatedProgress(f);
		f.control.afterDispatch = (request, response) => {
			if (new URL(request.url).pathname !== "/v1/ops") return response;
			expect(response.status).toBe(409);
			expect(JSON.parse(new TextDecoder().decode(response.bodyBytes))).toMatchObject({
				[sourceField]: 0,
			});
			if (late) installChannelHistory(f, "client", "prepared");
			return response;
		};
		const result = await pullSelected(f);
		expect(result).toMatchObject(
			late ? { paused: true } : { resetRequired: { reason: "stale_cursor" } },
		);
		expect(cursor(f)[0]).toBe(late ? INITIAL_CURSOR : null);
		expect(selectedProgress(f)).toEqual(late ? before : null);
		expect(unrelatedProgress(f)).toEqual(unrelated);
		expect(posts(f)).toEqual([]);
	},
);

it("converges one scoped pull and push through signed fresh Noise HTTP exchanges without saving the logical origin", async () => {
	// Arrange: a cursor makes this an incremental exchange rather than snapshot recovery.
	const f = await fixture();
	incremental(f);
	f.seed("remote", "remote-item");
	f.seed("client", "client-item", "Raw héllo 🌲");
	// Act
	const result = await syncScopedChannelOnce(f.options);
	// Assert: all actual server requests must authenticate their exact transmitted bytes.
	expect(result).toMatchObject({
		scope_id: SCOPE,
		ok: true,
		opsIn: 1,
		opsOut: 1,
		bootstrapped: false,
	});
	expect(ids(f, "client")).toEqual(["client-item", "remote-item"]);
	expect(ids(f, "remote")).toEqual(["client-item", "remote-item"]);
	assertSignedScope(f);
	expect(
		f.client.db
			.prepare(
				"SELECT addresses_json, manual_addresses_json FROM sync_peers WHERE peer_device_id = ?",
			)
			.get(f.remote.localDeviceId),
	).toEqual({ addresses_json: null, manual_addresses_json: null });
	expect(
		f.client.db
			.prepare("SELECT last_success_address FROM sync_peers WHERE peer_device_id = ?")
			.pluck()
			.get(f.remote.localDeviceId),
	).toBeNull();
});

it("clears a prior initiated receive error after a real empty incremental pull", async () => {
	// Arrange: an empty pull must resolve a failed exchange without inventing operations.
	const f = await fixture();
	incremental(f);
	const peerId = f.remote.localDeviceId;
	recordSyncTransferObservation(f.client.db, peerId, "receive", {
		source: "initiated",
		errorCode: "exchange_failed",
	});
	expect(readPeerSyncActivity(f.client.db, [peerId]).get(peerId)?.receive).toMatchObject({
		errorCode: "exchange_failed",
		lastSuccessAt: null,
	});
	// Act
	const result = await syncScopedChannelOnce(f.options);
	// Assert: the actual GET/apply path records success even with no operations.
	expect(result).toMatchObject({ ok: true, opsIn: 0, opsOut: 0, bootstrapped: false });
	expect(f.requests.some((r) => r.method === "GET" && new URL(r.url).pathname === "/v1/ops")).toBe(
		true,
	);
	expect(snapshotCount(f.requests)).toBe(0);
	expect(posts(f)).toHaveLength(0);
	expect(readPeerSyncActivity(f.client.db, [peerId]).get(peerId)?.receive).toMatchObject({
		errorCode: null,
		lastSuccessAt: expect.any(String),
		operations24h: 0,
	});
});

it.each(["apply_failed", "scope_rejected"] as const)(
	"keeps a prior scoped %s after a successful single-Space pull",
	async (errorCode) => {
		// Arrange: the error may belong to another Space that this pass does not retry.
		const f = await fixture();
		incremental(f);
		const peerId = f.remote.localDeviceId;
		recordSyncTransferObservation(f.client.db, peerId, "receive", {
			source: "initiated",
			errorCode,
		});

		// Act
		const result = await syncScopedChannelOnce(f.options);

		// Assert: the pull succeeds and records success without resolving the scoped error.
		expect(result).toMatchObject({ ok: true, opsIn: 0, bootstrapped: false });
		expect(readPeerSyncActivity(f.client.db, [peerId]).get(peerId)?.receive).toMatchObject({
			errorCode,
			lastSuccessAt: expect.any(String),
		});
	},
);

it("clears a prior initiated send error and counts acknowledged unique operations after a real POST", async () => {
	// Arrange: a successful receive must not resolve this independently seeded send error.
	const f = await fixture();
	incremental(f);
	f.seed("client", "acknowledged-item");
	const peerId = f.remote.localDeviceId;
	vi.useFakeTimers({ toFake: ["Date"] });
	cleanups.push(async () => {
		vi.useRealTimers();
	});
	recordSyncTransferObservation(f.client.db, peerId, "send", {
		source: "initiated",
		errorCode: "exchange_failed",
	});
	expect(readPeerSyncActivity(f.client.db, [peerId]).get(peerId)?.send).toMatchObject({
		errorCode: "exchange_failed",
		lastSuccessAt: null,
	});
	// Act
	const result = await syncScopedChannelOnce(f.options);
	// Assert: remote application and the saved ACK precede the missing activity update.
	expect(result).toMatchObject({ ok: true, opsOut: 1 });
	expect(posts(f)).toHaveLength(1);
	expect(ids(f, "remote")).toEqual(["acknowledged-item"]);
	expect(outboundAck(f)).toContain("|acknowledged-item-op");
	expect(readPeerSyncActivity(f.client.db, [peerId]).get(peerId)?.send).toMatchObject({
		errorCode: null,
		lastSuccessAt: expect.any(String),
		operations24h: 1,
	});
});

it("retains the null-baseline bootstrap marker while saving outbound ACK independently", async () => {
	// Arrange
	const f = await fixture();
	// Act
	const first = await syncScopedChannelOnce(f.options);
	const marker = cursor(f);
	f.seed("client", "outbound-item");
	const second = await syncScopedChannelOnce(f.options);
	const acked = getSyncChannelProgress(f.client.db, f.remote.localDeviceId, SCOPE);
	f.seed("remote", "later-item");
	const third = await syncScopedChannelOnce(f.options);
	const fourth = await syncScopedChannelOnce(f.options);
	// Assert: an empty snapshot still records progress for a null baseline.
	expect(first).toMatchObject({ ok: true, bootstrapped: true });
	expect(marker[1]).toBe(SCOPED_NULL_BASELINE_BOOTSTRAP_CURSOR_MARKER);
	expect(second).toMatchObject({ ok: true, opsOut: 1 });
	expect(cursor(f)[1]).toBe(SCOPED_NULL_BASELINE_BOOTSTRAP_CURSOR_MARKER);
	expect(acked?.last_acked_cursor).toContain("|outbound-item-op");
	expect(third).toMatchObject({ ok: true, opsIn: 1 });
	expect(fourth).toMatchObject({ ok: true, opsIn: 0, opsOut: 0 });
	expect(ids(f, "client")).toEqual(["later-item", "outbound-item"]);
	expect(
		f.requests.filter((request) => new URL(request.url).pathname === "/v1/snapshot"),
	).toHaveLength(1);
	assertSignedScope(f);
});

it("recovers a pruned memory update by downloading a fresh snapshot after a stale-cursor reset", async () => {
	// Arrange: the peer retains the same generation, snapshot ID, and null baseline after pruning.
	const f = await fixture();
	const { boundary, entityId } = await prepareStaleChannelPull(f);
	const snapshotsBefore = snapshotCount(f.requests);
	const body = () =>
		f.client.db
			.prepare("SELECT body_text FROM memory_items WHERE import_key = ?")
			.pluck()
			.get(entityId);
	expect(body()).toBe("Before pruning");
	// Act
	const reset = await syncScopedChannelOnce(f.options);
	const recovered = await syncScopedChannelOnce(f.options);
	const bodyAfterRecovery = body();
	const later = await syncScopedChannelOnce(f.options);
	// Assert: an empty-since incremental request cannot recover the pruned update.
	expect(reset).toMatchObject({ ok: false, resetRequired: { reason: "stale_cursor" } });
	expect(bodyAfterRecovery).toBe("After pruning");
	expect(recovered).toMatchObject({ ok: true, bootstrapped: true });
	expect(later.ok).toBe(true);
	expect(snapshotCount(f.requests)).toBe(snapshotsBefore + 1);
	expect(getSyncResetState(f.remote.store.db, SCOPE)).toMatchObject({
		generation: boundary.generation,
		snapshot_id: boundary.snapshot_id,
		baseline_cursor: null,
	});
});

it("invalidates only the selected peer and scope completion on a stale-cursor 409 without pushing", async () => {
	// Arrange
	const f = await fixture();
	await prepareStaleChannelPull(f);
	const unrelated = seedUnrelatedProgress(f);
	const previous = getSyncChannelProgress(f.client.db, f.remote.localDeviceId, SCOPE);
	const postsBefore = posts(f).length;
	expect(previous?.last_acked_cursor).toContain("|already-acked-op");
	// Act
	const result = await syncScopedChannelOnce(f.options);
	// Assert: the completed boundary must disappear before a future empty cursor can be used.
	expect(result).toMatchObject({ ok: false, resetRequired: { reason: "stale_cursor" } });
	expect(cursor(f)[0]).toBeNull();
	expect(getSyncChannelProgress(f.client.db, f.remote.localDeviceId, SCOPE)).toBeNull();
	expect(unrelatedProgress(f)).toEqual(unrelated);
	expect(posts(f)).toHaveLength(postsBefore);
	expect(ids(f, "remote")).not.toContain("pending-outbound");
});

it("keeps the inbound cursor when deletion of stale completion fails before cursor reset", async () => {
	// Arrange: a disposable SQLite trigger models failure at the invalidation boundary.
	const f = await fixture();
	const { previousCursor } = await prepareStaleChannelPull(f);
	const previous = getSyncChannelProgress(f.client.db, f.remote.localDeviceId, SCOPE);
	const unrelated = seedUnrelatedProgress(f);
	const postsBefore = posts(f).length;
	f.client.db.exec(`CREATE TRIGGER fail_channel_progress_delete BEFORE DELETE ON sync_channel_progress
		BEGIN SELECT RAISE(ABORT, 'controlled completion deletion failure'); END`);
	// Act
	const result = await syncScopedChannelOnce(f.options);
	// Assert: failed deletion cannot leave valid completion beside an empty inbound cursor.
	expect(result.ok).toBe(false);
	expect(cursor(f)[0]).toBe(previousCursor);
	expect(getSyncChannelProgress(f.client.db, f.remote.localDeviceId, SCOPE)).toEqual(previous);
	expect(unrelatedProgress(f)).toEqual(unrelated);
	expect(posts(f)).toHaveLength(postsBefore);
});

it("advances outbound windows without repeating bootstrap when local pruning floor differs from the peer", async () => {
	// Arrange: pruning state belongs to each database, while completion belongs to this peer.
	const f = await fixture();
	setSyncResetState(
		f.client.db,
		{ retained_floor_cursor: "2024-01-01T00:00:00Z|pruned-local" },
		SCOPE,
	);
	for (let i = 0; i < 3; i++) f.seed("client", `window-${i}`);
	// Act
	const results = [];
	const acknowledgements = [];
	for (let i = 0; i < 3; i++) {
		if (i === 1)
			setSyncResetState(
				f.remote.store.db,
				{ retained_floor_cursor: "2023-01-01T00:00:00Z|pruned-remote" },
				SCOPE,
			);
		results.push(await syncScopedChannelOnce({ ...f.options, limit: 1 }));
		acknowledgements.push(
			getSyncChannelProgress(f.client.db, f.remote.localDeviceId, SCOPE)?.last_acked_cursor,
		);
	}
	// Assert: null-baseline empty pulls must not restart the outbound first window.
	expect(results.map((result) => [result.ok, result.opsOut])).toEqual([
		[true, 1],
		[true, 1],
		[true, 1],
	]);
	expect(acknowledgements).toEqual([0, 1, 2].map((i) => `2026-01-01T00:00:00Z|window-${i}-op`));
	expect(ids(f, "remote")).toEqual(["window-0", "window-1", "window-2"]);
	expect(snapshotCount(f.requests)).toBe(1);
	expect(getSyncResetState(f.client.db, SCOPE).retained_floor_cursor).not.toBe(
		getSyncResetState(f.remote.store.db, SCOPE).retained_floor_cursor,
	);
});

it("keeps independent outbound windows and one completed snapshot per peer in the same Space", async () => {
	// Arrange
	const { first, second } = await peerPair();
	// Act: each peer overwrites the shared scope reset row during its initial recovery.
	const results = [];
	for (let i = 0; i < 3; i++)
		for (const target of [first, second]) {
			results.push(await syncScopedChannelOnce({ ...target.options, limit: 1 }));
		}
	// Assert: alternating distinct boundaries cannot reset the other peer's ACK.
	expect(results.every((result) => result.ok && result.opsOut === 1)).toBe(true);
	for (const target of [first, second]) {
		expect(snapshotCount(target.requests)).toBe(1);
		expect(
			target.remote.store.db.prepare("SELECT title FROM memory_items ORDER BY title").pluck().all(),
		).toEqual(["window-0", "window-1", "window-2"]);
		expect(
			getSyncChannelProgress(first.client.db, target.remote.localDeviceId, SCOPE)
				?.last_acked_cursor,
		).toContain("|window-2-op");
	}
	expect(
		getSyncChannelProgress(first.client.db, first.remote.localDeviceId, SCOPE)?.snapshot_id,
	).toBe("boundary-b");
	expect(
		getSyncChannelProgress(first.client.db, second.remote.localDeviceId, SCOPE)?.snapshot_id,
	).toBe("boundary-c");
	expect(getSyncResetState(first.client.db, SCOPE).snapshot_id).toBe("boundary-c");
});

it.each(["generation", "snapshot", "baseline"])(
	"recovers a changed peer %s once and resets only that peer's outbound ACK",
	async (change) => {
		// Arrange
		const { first, second } = await peerPair();
		for (let i = 0; i < 3; i++)
			for (const target of [first, second]) {
				const initial = await syncScopedChannelOnce({ ...target.options, limit: 1 });
				expect(initial.ok).toBe(true);
			}
		const otherProgress = getSyncChannelProgress(
			first.client.db,
			second.remote.localDeviceId,
			SCOPE,
		);
		const boundary = { ...getSyncResetState(first.remote.store.db, SCOPE) };
		if (change === "generation") boundary.generation = 3;
		if (change === "snapshot") boundary.snapshot_id = "boundary-b-new";
		if (change === "baseline") boundary.baseline_cursor = "2025-01-01T00:00:00Z|new-baseline";
		setSyncResetState(first.remote.store.db, boundary, SCOPE);
		// Act
		const recovered = await syncScopedChannelOnce({ ...first.options, limit: 1 });
		const resetProgress = getSyncChannelProgress(
			first.client.db,
			first.remote.localDeviceId,
			SCOPE,
		);
		const later = [];
		for (let i = 0; i < 2; i++)
			later.push(await syncScopedChannelOnce({ ...first.options, limit: 1 }));
		// Assert: the legacy bootstrap marker cannot override the changed peer boundary.
		expect(recovered).toMatchObject({ ok: true, bootstrapped: true, opsOut: 1 });
		expect(resetProgress).toMatchObject({
			generation: boundary.generation,
			snapshot_id: boundary.snapshot_id,
			baseline_cursor: boundary.baseline_cursor,
			last_acked_cursor: "2026-01-01T00:00:00Z|window-0-op",
		});
		expect(later.every((result) => result.ok && result.opsOut === 1)).toBe(true);
		expect(snapshotCount(first.requests)).toBe(2);
		expect(
			getSyncChannelProgress(first.client.db, first.remote.localDeviceId, SCOPE)?.last_acked_cursor,
		).toContain("|window-2-op");
		expect(getSyncChannelProgress(first.client.db, second.remote.localDeviceId, SCOPE)).toEqual(
			otherProgress,
		);
		expect(snapshotCount(second.requests)).toBe(1);
	},
);

it.each(["default", "earlier caller", "later caller"])(
	"uses one absolute pass deadline across status, snapshot, and split requests: %s",
	async (kind) => {
		// Arrange: a completed 413 forces multiple POST exchanges within the same pass.
		const f = await fixture();
		f.seed("client", "deadline-a");
		f.seed("client", "deadline-b");
		let refused = false;
		f.control.afterDispatch = (request, response) => {
			if (request.method !== "POST" || refused) return response;
			refused = true;
			return { status: 413, bodyBytes: bytes({ error: "payload_too_large" }) };
		};
		const started = performance.now();
		let deadlineMs: number | undefined;
		if (kind === "earlier caller") deadlineMs = started + 30000;
		if (kind === "later caller") deadlineMs = started + 120000;
		// Act
		const result = await syncScopedChannelOnce({ ...f.options, deadlineMs });
		const ended = performance.now();
		// Assert: each factory budget uses the same absolute deadline, without renewing 60 seconds.
		expect(result).toMatchObject({ ok: true, opsOut: 2 });
		expect(snapshotCount(f.requests)).toBe(1);
		expect(posts(f)).toHaveLength(3);
		const deadlines = f.factory.open.mock.calls.map(([options]) => options.deadlineMs);
		expect(new Set(deadlines).size).toBe(1);
		if (kind === "earlier caller") expect(deadlines[0]).toBe(deadlineMs);
		else {
			expect(deadlines[0]).toBeGreaterThanOrEqual(started + 60000);
			expect(deadlines[0]).toBeLessThanOrEqual(ended + 60000);
		}
	},
);

it("merges a populated scope without deleting local rows missing from the peer snapshot", async () => {
	// Arrange
	const f = await fixture();
	f.seed("client", "local-only");
	f.seed("remote", "remote-only");
	// Act
	const result = await syncScopedChannelOnce(f.options);
	// Assert
	expect(result).toMatchObject({ ok: true, bootstrapped: true, opsIn: 1 });
	expect(ids(f, "client")).toEqual(["local-only", "remote-only"]);
	assertSignedScope(f);
});

it.each(["relay", "noise-direct"] as const)(
	"keeps a memory another process commits right before a first %s snapshot locks the store",
	async (mode) => {
		// Arrange: the pass pulls on its own connection, and the arrival commits on the client's.
		const f = await fixture({ mode });
		f.seed("remote", "from-peer");
		let arrived = false;
		const pulling = new Database(f.options.dbPath, {
			// Called before each statement runs. The replacement is the first write after a snapshot.
			verbose: (sql) => {
				if (sql !== "BEGIN IMMEDIATE" || arrived || !snapshotCount(f.requests)) return;
				arrived = true;
				expect(pulling.inTransaction).toBe(false);
				f.seed("client", "arrived");
			},
		});
		cleanups.push(async () => void pulling.close());
		const options = { ...f.options, db: pulling };
		// Act
		const first = await syncScopedChannelOnce(options);
		// Assert: the pass fails before it saves or sends anything.
		expect(arrived).toBe(true);
		expect(first).toMatchObject({ ok: false, error: "channel pull failed", opsIn: 0, opsOut: 0 });
		expect(ids(f, "client")).toEqual(["arrived"]);
		expect(cursor(f)).toEqual([null, null]);
		expect(selectedProgress(f)).toBeNull();
		expect(posts(f)).toEqual([]);
		// Act
		const next = await syncScopedChannelOnce(options);
		// Assert: the next pass merges the peer's memory and delivers the arrival.
		expect(next).toMatchObject({ ok: true, bootstrapped: true, opsIn: 1, opsOut: 1 });
		expect(ids(f, "client")).toEqual(["arrived", "from-peer"]);
		expect(ids(f, "remote")).toEqual(["arrived", "from-peer"]);
		assertSignedScope(f);
	},
);

it.each(["missing local", "missing peer", "revoked local"])(
	"rejects %s scope proof before opening a channel",
	async (kind) => {
		// Arrange
		const f = await fixture();
		const deviceId = kind === "missing peer" ? f.remote.localDeviceId : f.remote.peerDeviceId;
		if (kind.startsWith("missing"))
			f.client.db
				.prepare("DELETE FROM scope_memberships WHERE scope_id = ? AND device_id = ?")
				.run(SCOPE, deviceId);
		else
			f.client.db
				.prepare(
					"UPDATE scope_memberships SET status = 'revoked' WHERE scope_id = ? AND device_id = ?",
				)
				.run(SCOPE, deviceId);
		// Act
		const result = await syncScopedChannelOnce(f.options);
		// Assert
		expect(result).toMatchObject({ scope_id: SCOPE, ok: false, opsIn: 0, opsOut: 0 });
		expect(f.factory.open).not.toHaveBeenCalled();
		expect(cursor(f)).toEqual([null, null]);
		expect(
			f.client.db
				.prepare(
					"SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sync_channel_progress'",
				)
				.get(),
		).toBeUndefined();
	},
);

it("rejects an authenticated channel for a different current peer before disclosing HTTP bytes", async () => {
	// Arrange
	const f = await fixture();
	f.control.wrongPin = true;
	// Act
	const result = await syncScopedChannelOnce(f.options);
	// Assert
	expect(result).toMatchObject({ ok: false, opsIn: 0, opsOut: 0 });
	expect(f.factory.open).toHaveBeenCalledTimes(1);
	expect(f.requests).toEqual([]);
	expect(cursor(f)).toEqual([null, null]);
});

it("observes owner completion before disposing a wrong-pin channel exactly once", async () => {
	// Arrange: this factory's completion has no rejection observer until the client adopts it.
	const f = await fixture();
	f.control.wrongPin = true;
	const disposed = vi.fn();
	const unhandled = vi.fn();
	process.on("unhandledRejection", unhandled);
	cleanups.push(async () => {
		process.off("unhandledRejection", unhandled);
	});
	f.control.wrapOwner = (connection) => {
		const completion = Promise.withResolvers<void>();
		return {
			duplex: connection.duplex,
			completion: completion.promise,
			async dispose(error) {
				disposed(error);
				completion.reject(error);
				await connection.dispose(error);
			},
		};
	};
	// Act
	const result = await syncScopedChannelOnce(f.options);
	await nextTurn();
	// Assert: rejection during disposal must never escape as an unhandled promise.
	expect(result).toMatchObject({ ok: false, opsIn: 0, opsOut: 0 });
	expect(disposed).toHaveBeenCalledTimes(1);
	expect(unhandled).not.toHaveBeenCalled();
	expect(f.requests).toEqual([]);
	expect(cursor(f)).toEqual([null, null]);
});

it.each(["rotate pin", "revoke local"])(
	"stops before apply or ACK when authorization changes during a response: %s",
	async (change) => {
		// Arrange
		const f = await fixture();
		incremental(f);
		f.seed("remote", "not-applied");
		f.seed("client", "not-pushed");
		f.control.afterDispatch = (request, response) => {
			if (request.method === "GET" && new URL(request.url).pathname === "/v1/ops") {
				if (change === "rotate pin")
					f.client.db
						.prepare("UPDATE sync_peers SET public_key = ? WHERE peer_device_id = ?")
						.run(f.remote.peerPublicKey, f.remote.localDeviceId);
				else
					f.client.db
						.prepare(
							"UPDATE scope_memberships SET status = 'revoked' WHERE scope_id = ? AND device_id = ?",
						)
						.run(SCOPE, f.remote.peerDeviceId);
			}
			return response;
		};
		// Act
		const result = await syncScopedChannelOnce(f.options);
		// Assert
		expect(result.ok).toBe(false);
		expect(ids(f, "client")).toEqual(["not-pushed"]);
		expect(cursor(f)).toEqual([INITIAL_CURSOR, null]);
		expect(posts(f)).toEqual([]);
	},
);

it("does not retry or switch paths after a factory failure", async () => {
	// Arrange
	const f = await fixture();
	f.factory.open.mockRejectedValue(new Error("Controlled factory failure"));
	// Act
	const result = await syncScopedChannelOnce(f.options);
	// Assert
	expect(result.ok).toBe(false);
	expect(f.factory.open).toHaveBeenCalledTimes(1);
	expect(f.requests).toEqual([]);
	expect(cursor(f)).toEqual([null, null]);
});

it("rejects an expired exchange deadline without opening a channel", async () => {
	// Arrange
	const f = await fixture();
	const deadlineMs = performance.now() - 1;
	// Act
	const result = await syncScopedChannelOnce({ ...f.options, deadlineMs });
	// Assert
	expect(result.ok).toBe(false);
	expect(f.factory.open).not.toHaveBeenCalled();
	expect(cursor(f)).toEqual([null, null]);
});

it("holds ACK and never replays an uncertain POST that the remote already applied", async () => {
	// Arrange
	const f = await fixture();
	incremental(f);
	f.seed("client", "uncertain-item");
	f.control.afterDispatch = (request, response) => {
		if (request.method === "POST") throw new Error("Controlled failure after remote apply");
		return response;
	};
	// Act
	const result = await syncScopedChannelOnce(f.options);
	// Assert
	expect(result.ok).toBe(false);
	expect(posts(f)).toHaveLength(1);
	expect(ids(f, "remote")).toEqual(["uncertain-item"]);
	expect(outboundAck(f)).toBeNull();
	assertFailedSendActivity(f);
	expect(getSyncChannelProgress(f.client.db, f.remote.localDeviceId, SCOPE)).toMatchObject({
		generation: getSyncResetState(f.remote.store.db, SCOPE).generation,
		snapshot_id: getSyncResetState(f.remote.store.db, SCOPE).snapshot_id,
		last_acked_cursor: null,
	});
	expect(f.factory.open).toHaveBeenCalledTimes(f.requests.length);
});

it.each([500, 200])(
	"holds ACK after a completed remote apply error response with status %s",
	async (status) => {
		// Arrange
		const f = await fixture();
		incremental(f);
		f.seed("client", "rejected-item");
		f.control.afterDispatch = (request, response) =>
			request.method === "POST"
				? { status, bodyBytes: bytes({ scope_id: SCOPE, errors: ["controlled_apply_failure"] }) }
				: response;
		// Act
		const result = await syncScopedChannelOnce(f.options);
		// Assert
		expect(result.ok).toBe(false);
		expect(posts(f)).toHaveLength(1);
		expect(outboundAck(f)).toBeNull();
		assertFailedSendActivity(f);
	},
);

it("signs the scoped body before opening each channel", async () => {
	// Arrange
	const f = await fixture();
	incremental(f);
	f.seed("client", "signed-before-open");
	const sign = vi.spyOn(auth, "buildDirectPeerAuthHeaders");
	const prepared: boolean[] = [];
	f.control.beforeOpen = () => {
		const request = sign.mock.calls.at(-1)?.[0];
		if (!request) throw new Error("Channel opened without signed request material");
		const scoped =
			request.method === "POST"
				? JSON.parse(request.bodyBytes.toString()).scope_id === SCOPE
				: new URL(request.url).searchParams.get("scope_id") === SCOPE;
		prepared.push(scoped);
	};
	// Act
	const result = await syncScopedChannelOnce(f.options);
	// Assert
	expect(result).toMatchObject({ ok: true, opsOut: 1 });
	expect(prepared).toHaveLength(f.requests.length);
	expect(prepared.every(Boolean)).toBe(true);
	assertSignedScope(f);
});

it("rechecks local proof after a pending factory open before disclosing HTTP bytes", async () => {
	// Arrange
	const f = await fixture();
	f.control.beforeOpen = () =>
		f.client.db
			.prepare(
				"UPDATE scope_memberships SET status = 'revoked' WHERE scope_id = ? AND device_id = ?",
			)
			.run(SCOPE, f.remote.peerDeviceId);
	// Act
	const result = await syncScopedChannelOnce(f.options);
	// Assert
	expect(result.ok).toBe(false);
	expect(f.factory.open).toHaveBeenCalledTimes(1);
	expect(f.requests).toEqual([]);
	expect(cursor(f)).toEqual([null, null]);
});

it("stops before apply and ACK when cancellation arrives during a completed response", async () => {
	// Arrange
	const f = await fixture();
	incremental(f);
	f.seed("remote", "cancelled-inbound");
	f.seed("client", "cancelled-outbound");
	const controller = new AbortController();
	f.control.afterDispatch = (request, response) => {
		if (new URL(request.url).pathname === "/v1/ops") controller.abort();
		return response;
	};
	// Act
	const result = await syncScopedChannelOnce({ ...f.options, signal: controller.signal });
	// Assert
	expect(result.ok).toBe(false);
	expect(ids(f, "client")).toEqual(["cancelled-outbound"]);
	expect(cursor(f)).toEqual([INITIAL_CURSOR, null]);
	expect(posts(f)).toEqual([]);
});

it("splits serialized Unicode POST bodies below one MiB and signs every split afresh", async () => {
	// Arrange: each body fits individually, but their combined UTF-8 payload does not.
	const f = await fixture();
	incremental(f);
	f.seed("client", "large-a", "🌲".repeat(140000));
	f.seed("client", "large-b", "🌲".repeat(140000));
	// Act
	const result = await syncScopedChannelOnce(f.options);
	// Assert
	expect(result).toMatchObject({ ok: true, opsOut: 2 });
	expect(posts(f)).toHaveLength(2);
	for (const request of posts(f)) expect(request.bodyBytes.byteLength).toBeLessThanOrEqual(1048576);
	assertSignedScope(f);
});

it("fails an unsplittable oversized operation without sending it or advancing ACK", async () => {
	// Arrange
	const f = await fixture();
	incremental(f);
	f.seed("client", "too-large", "🌲".repeat(270000));
	// Act
	const result = await syncScopedChannelOnce(f.options);
	// Assert
	expect(result.ok).toBe(false);
	expect(posts(f)).toEqual([]);
	expect(outboundAck(f)).toBeNull();
});

it("starts the first relayed push after the ops the peer already pulled directly", async () => {
	// Arrange: the remote pulled the client's first two ops over direct sync before relay.
	// Seeded ops share one created_at, so op IDs decide the window order here.
	const f = await fixture();
	incremental(f);
	const direct = ["a-pulled", "b-pulled"].map((id) => f.seed("client", id));
	const last = direct.at(-1);
	if (!last) throw new Error("seed failed");
	setReplicationCursor(
		f.remote.store.db,
		f.remote.peerDeviceId,
		{ lastApplied: `${last.created_at}|${last.op_id}` },
		SCOPE,
	);
	f.seed("client", "c-new-after-direct");
	// Act
	const result = await syncScopedChannelOnce(f.options);
	// Assert: only the new op is sent, and the ACK covers everything the remote has.
	expect(result).toMatchObject({ ok: true, opsOut: 1 });
	expect(
		posts(f).flatMap((request) =>
			JSON.parse(Buffer.from(request.bodyBytes).toString()).ops.map(
				(op: { op_id: string }) => op.op_id,
			),
		),
	).toEqual(["c-new-after-direct-op"]);
	expect(outboundAck(f)).toContain("|c-new-after-direct-op");
});

it("records the peer's position when it already has every op, and ignores a malformed one", async () => {
	const f = await fixture();
	incremental(f);
	const op = f.seed("client", "a-already-there");
	setReplicationCursor(
		f.remote.store.db,
		f.remote.peerDeviceId,
		{ lastApplied: `${op.created_at}|${op.op_id}` },
		SCOPE,
	);
	const result = await syncScopedChannelOnce(f.options);
	expect(result).toMatchObject({ ok: true, opsOut: 0 });
	expect(posts(f)).toEqual([]);
	expect(outboundAck(f)).toBe(`${op.created_at}|${op.op_id}`);
	// A later pass whose status reports a malformed cursor still pushes from the saved ACK.
	f.seed("client", "b-second");
	f.control.afterDispatch = (request, response) => {
		if (!request.target.startsWith("/v1/status")) return response;
		const payload = JSON.parse(Buffer.from(response.bodyBytes).toString());
		payload.authorized_scopes[0].applied_cursor = "no-separator";
		return { ...response, bodyBytes: bytes(payload) };
	};
	expect(await syncScopedChannelOnce(f.options)).toMatchObject({ ok: true, opsOut: 1 });
	expect(outboundAck(f)).toContain("|b-second-op");
	// An idle pass whose status reports a position behind the saved ACK keeps the ACK and succeeds.
	f.control.afterDispatch = (request, response) => {
		if (!request.target.startsWith("/v1/status")) return response;
		const payload = JSON.parse(Buffer.from(response.bodyBytes).toString());
		payload.authorized_scopes[0].applied_cursor = `${op.created_at}|${op.op_id}`;
		return { ...response, bodyBytes: bytes(payload) };
	};
	expect(await syncScopedChannelOnce(f.options)).toMatchObject({ ok: true, opsOut: 0 });
	expect(outboundAck(f)).toContain("|b-second-op");
});

it.each(["ordinary", "selected"] as const)(
	"does not put an ACK back that a cleanup deleted during the POST (%s send)",
	async (kind) => {
		// Arrange: during the POST, the Space's copies are deleted and a newer pass completes a pull.
		const selected = kind === "selected";
		const f = selected ? await selectedPostFixture() : await fixture();
		if (!selected) incremental(f);
		f.seed("client", "sent-before-cleanup");
		f.control.afterDispatch = (request, response) => {
			if (request.method !== "POST") return response;
			const { db } = f.client;
			const peerDeviceId = f.remote.localDeviceId;
			const boundary = getSyncChannelProgress(db, peerDeviceId, SCOPE);
			if (!boundary) throw new Error("no completed pull");
			deleteScopeSyncChannelProgress(db, SCOPE);
			countDeletedCopies(db);
			const deviceAnswers = readDeviceAnswers(db);
			saveSyncChannelCompletedBoundary(db, {
				peerDeviceId,
				scopeId: SCOPE,
				boundary,
				deviceAnswers,
			});
			return response;
		};
		// Act
		const result = selected ? await selectedPost(f) : await syncScopedChannelOnce(f.options);
		// Assert
		expect(ids(f, "remote")).toEqual(["sent-before-cleanup"]);
		expect(outboundAck(f)).toBeNull();
		expect(result).toMatchObject({ ok: true, opsOut: 1 });
	},
);

it("saves the outbound ACK after each confirmed push batch, so a later failure keeps earlier progress", async () => {
	// Arrange: three ~600 KB operations push as three batches; the second POST fails unapplied.
	const f = await fixture();
	incremental(f);
	for (const id of ["batch-a", "batch-b", "batch-c"]) f.seed("client", id, "x".repeat(600_000));
	let postCount = 0;
	let failSecond = true;
	f.control.beforeDispatch = (request) => {
		if (request.method === "POST" && failSecond && ++postCount === 2)
			f.remote.store.db.exec("SAVEPOINT failed_batch");
	};
	f.control.afterDispatch = (request, response) => {
		if (request.method !== "POST" || !failSecond || postCount !== 2) return response;
		f.remote.store.db.exec("ROLLBACK TO failed_batch; RELEASE failed_batch");
		return { status: 500, bodyBytes: bytes({ error: "internal_error" }) };
	};
	// Act
	const failed = await syncScopedChannelOnce(f.options);
	const ackAfterFailure = outboundAck(f);
	failSecond = false;
	const firstRetryPost = posts(f).length;
	const retried = await syncScopedChannelOnce(f.options);
	// Assert: the failed pass kept batch A, and the retry sent only B and C.
	expect(failed.ok).toBe(false);
	expect(ackAfterFailure).toContain("|batch-a-op");
	expect(retried).toMatchObject({ ok: true, opsOut: 2 });
	expect(
		posts(f)
			.slice(firstRetryPost)
			.flatMap((request) =>
				JSON.parse(Buffer.from(request.bodyBytes).toString()).ops.map(
					(op: { op_id: string }) => op.op_id,
				),
			),
	).toEqual(["batch-b-op", "batch-c-op"]);
	expect(outboundAck(f)).toContain("|batch-c-op");
});

it("splits only after a completed authenticated 413 and uses fresh nonces for the smaller requests", async () => {
	// Arrange: rollback the first dispatch so the controlled refusal applies no operations.
	const f = await fixture();
	incremental(f);
	f.seed("client", "split-a");
	f.seed("client", "split-b");
	let refused = false;
	f.control.beforeDispatch = (request) => {
		if (request.method === "POST" && !refused)
			f.remote.store.db.exec("SAVEPOINT controlled_refusal");
	};
	f.control.afterDispatch = (request, response) => {
		if (request.method === "POST" && !refused) {
			refused = true;
			f.remote.store.db.exec("ROLLBACK TO controlled_refusal; RELEASE controlled_refusal");
			return { status: 413, bodyBytes: bytes({ error: "payload_too_large" }) };
		}
		return response;
	};
	// Act
	const result = await syncScopedChannelOnce(f.options);
	// Assert
	expect(result).toMatchObject({ ok: true, opsOut: 2 });
	expect(posts(f)).toHaveLength(3);
	expect(
		posts(f).map((request) => JSON.parse(Buffer.from(request.bodyBytes).toString()).ops.length),
	).toEqual([2, 1, 1]);
	expect(
		readPeerSyncActivity(f.client.db, [f.remote.localDeviceId]).get(f.remote.localDeviceId)?.send,
	).toMatchObject({ errorCode: null, lastSuccessAt: expect.any(String), operations24h: 2 });
	expect(
		f.client.db
			.prepare(`SELECT transfer_id FROM sync_transfer_receipts
		WHERE peer_device_id = ? AND direction = 'send' AND kind = 'operation'
		ORDER BY transfer_id`)
			.pluck()
			.all(f.remote.localDeviceId),
	).toEqual(["split-a-op", "split-b-op"]);
	assertSignedScope(f);
});

it("sends one memory again without its statement once the peer finds the request too large", async () => {
	const f = await fixture();
	incremental(f);
	f.seed("client", "only");
	let refused = false;
	f.control.beforeDispatch = (request) => {
		if (request.method === "POST" && !refused)
			f.remote.store.db.exec("SAVEPOINT controlled_refusal");
	};
	f.control.afterDispatch = (request, response) => {
		if (request.method !== "POST" || refused) return response;
		refused = true;
		f.remote.store.db.exec("ROLLBACK TO controlled_refusal; RELEASE controlled_refusal");
		return { status: 413, bodyBytes: bytes({ error: "payload_too_large" }) };
	};

	expect(await syncScopedChannelOnce(f.options)).toMatchObject({ ok: true, opsOut: 1 });

	expect(
		posts(f).map(
			(request) =>
				"author_statement" in JSON.parse(Buffer.from(request.bodyBytes).toString()).ops[0],
		),
	).toEqual([true, false]);
});

/** The sizes of the requests that push two memories with bodies of this length as ops. */
async function opPushSizes(length: number): Promise<number[]> {
	const f = await fixture();
	incremental(f);
	f.seed("client", "first", "x".repeat(length));
	f.seed("client", "other", "x".repeat(length));
	await syncScopedChannelOnce(f.options);
	return posts(f).map((request) => request.bodyBytes.byteLength);
}

it("splits an op push into requests as if the ops had no statements", async () => {
	const [small = 0] = await opPushSizes(1_000);

	// With both statements the one request would be just over the limit.
	const sizes = await opPushSizes(1_000 + Math.ceil((1_048_576 + 30 - small) / 2));

	expect(sizes).toHaveLength(1);
});

it("pushes one op that fills a request exactly, as it did without statements", async () => {
	const size = async (length: number) => {
		const f = await fixture();
		incremental(f);
		f.seed("client", "only", "x".repeat(length));
		await syncScopedChannelOnce(f.options);
		return posts(f);
	};
	const [measured] = await size(1_046_000);
	const length = 1_046_000 + 1_048_576 - (measured?.bodyBytes.byteLength ?? 0);

	const sent = await size(length);

	expect(sent.map((request) => request.bodyBytes.byteLength)).toEqual([1_048_576]);
	const body = JSON.parse(Buffer.from(sent[0]?.bodyBytes ?? []).toString());
	expect(body.sync_features).not.toContain("author_statement_v1");
});

it("leaves out of a split retry a memory that moved while the first request was in flight", async () => {
	// Arrange: the first push is refused as too large, and one memory moves meanwhile.
	const f = await fixture();
	incremental(f);
	f.seed("client", "split-a");
	f.seed("client", "split-b");
	let refused = false;
	f.control.beforeDispatch = (request) => {
		if (request.method === "POST" && !refused)
			f.remote.store.db.exec("SAVEPOINT controlled_refusal");
	};
	f.control.afterDispatch = (request, response) => {
		if (request.method === "POST" && !refused) {
			refused = true;
			f.remote.store.db.exec("ROLLBACK TO controlled_refusal; RELEASE controlled_refusal");
			f.client.db
				.prepare("UPDATE memory_items SET scope_id = 'elsewhere' WHERE title = 'split-b'")
				.run();
			return { status: 413, bodyBytes: bytes({ error: "payload_too_large" }) };
		}
		return response;
	};

	// Act
	await syncScopedChannelOnce(f.options);

	// Assert: only the refused request carried the moved memory.
	expect(
		posts(f).map((request) =>
			JSON.parse(Buffer.from(request.bodyBytes).toString()).ops.map(
				(op: { op_id: string }) => op.op_id,
			),
		),
	).toEqual([["split-a-op", "split-b-op"], ["split-a-op"]]);
	expect(ids(f, "remote")).not.toContain("split-b");
});

it("decides and signs a push only after its channel opens", async () => {
	// Arrange: a memory moves while the push's channel is being set up.
	const f = await fixture();
	incremental(f);
	f.seed("client", "split-a");
	f.seed("client", "split-b");
	f.control.beforeOpen = () => {
		const pulled = f.requests.some(
			(request) => request.method === "GET" && new URL(request.url).pathname === "/v1/ops",
		);
		if (pulled && posts(f).length === 0)
			f.client.db
				.prepare("UPDATE memory_items SET scope_id = 'elsewhere' WHERE title = 'split-b'")
				.run();
	};

	// Act
	await syncScopedChannelOnce(f.options);

	// Assert: the push carries only what the peer could receive once the channel was open.
	expect(
		posts(f).map((request) =>
			JSON.parse(Buffer.from(request.bodyBytes).toString()).ops.map(
				(op: { op_id: string }) => op.op_id,
			),
		),
	).toEqual([["split-a-op"]]);
	expect(ids(f, "remote")).not.toContain("split-b");
	assertSignedScope(f);
});

it("does not split or replay a 413 when the owned channel cannot confirm completion", async () => {
	// Arrange: HTTP response bytes alone cannot authorize a retry.
	const f = await fixture();
	incremental(f);
	f.seed("client", "uncertain-split-a");
	f.seed("client", "uncertain-split-b");
	f.control.afterDispatch = (request, response) =>
		request.method === "POST"
			? { status: 413, bodyBytes: bytes({ error: "payload_too_large" }) }
			: response;
	f.control.wrapOwner = (connection) => {
		const completion = connection.completion.then(() => {
			if (f.requests.at(-1)?.method === "POST")
				throw new Error("Controlled owner completion failure");
		});
		void completion.catch(() => {});
		return { ...connection, completion };
	};
	// Act
	const result = await syncScopedChannelOnce(f.options);
	// Assert
	expect(result.ok).toBe(false);
	expect(posts(f)).toHaveLength(1);
	expect(outboundAck(f)).toBeNull();
	expect(f.factory.open).toHaveBeenCalledTimes(f.requests.length);
	assertFailedSendActivity(f);
});

it.each(["empty", "populated"])(
	"collects every real snapshot page before applying an initially %s scope",
	async (state) => {
		// Arrange: the scoped client requests 2,000 items per snapshot page.
		const f = await fixture();
		f.seed("remote", "snapshot-0");
		if (state === "populated") f.seed("client", "local-preserved");
		const insert = f.remote.store.db.prepare(`INSERT INTO memory_items
		(session_id, kind, title, body_text, created_at, updated_at, visibility, origin_device_id, rev, import_key, scope_id, metadata_json)
		SELECT session_id, kind, ?, body_text, created_at, updated_at, visibility, origin_device_id, rev, ?, scope_id, metadata_json
		FROM memory_items WHERE title = 'snapshot-0'`);
		f.remote.store.db.transaction(() => {
			for (let i = 1; i <= 2000; i++)
				insert.run(
					`snapshot-${i}`,
					`memory-source-v1:${Buffer.from(f.remote.localDeviceId).toString("base64url")}:${randomUUID()}`,
				);
		})();
		// Act
		const result = await syncScopedChannelOnce(f.options);
		// Assert: the final page and local-only rows must survive both bootstrap modes.
		expect(result).toMatchObject({ ok: true, bootstrapped: true, opsIn: 2001 });
		expect(ids(f, "client")).toHaveLength(state === "populated" ? 2002 : 2001);
		// The server also stops a page at 1 MiB, so 2,001 items can take more than two pages.
		const pages = f.requests.filter((request) => new URL(request.url).pathname === "/v1/snapshot");
		expect(pages.length).toBeGreaterThanOrEqual(2);
		for (const page of pages.slice(1))
			expect(new URL(page.url).searchParams.get("page_token")).toBeTruthy();
		assertSignedScope(f);
	},
	// 2,001 items, each with its author checked, take close to the suite's limit on a slow CI runner.
	30_000,
);

it("rejects a snapshot boundary mismatch without replacing local rows or advancing a cursor", async () => {
	// Arrange
	const f = await fixture();
	f.seed("client", "preserved");
	f.seed("remote", "not-merged");
	f.control.afterDispatch = (request, response) => {
		if (new URL(request.url).pathname !== "/v1/snapshot") return response;
		const payload = JSON.parse(Buffer.from(response.bodyBytes).toString());
		return { ...response, bodyBytes: bytes({ ...payload, snapshot_id: "different-boundary" }) };
	};
	// Act
	const result = await syncScopedChannelOnce(f.options);
	// Assert
	expect(result.ok).toBe(false);
	expect(ids(f, "client")).toEqual(["preserved"]);
	expect(cursor(f)).toEqual([null, null]);
	expect(posts(f)).toEqual([]);
});

it("does not apply or acknowledge a cross-scope operation in an otherwise valid response", async () => {
	// Arrange
	const f = await fixture();
	incremental(f);
	const op = f.seed("remote", "wrong-scope");
	op.scope_id = "other-scope";
	op.payload_json = JSON.stringify({ ...JSON.parse(op.payload_json), scope_id: "other-scope" });
	f.control.afterDispatch = (request, response) =>
		request.method === "GET" && new URL(request.url).pathname === "/v1/ops"
			? {
					status: 200,
					bodyBytes: bytes({
						scope_id: SCOPE,
						ops: [op],
						next_cursor: "2026-01-01T00:00:00Z|wrong-scope-op",
					}),
				}
			: response;
	// Act
	const result = await syncScopedChannelOnce(f.options);
	// Assert
	expect(result.ok).toBe(false);
	expect(ids(f, "client")).toEqual([]);
	expect(cursor(f)).toEqual([INITIAL_CURSOR, null]);
	expect(posts(f)).toEqual([]);
});
