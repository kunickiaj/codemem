import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import type { LegacySourceHistoryEntry } from "./legacy-source-history.js";
import {
	installAuthoritativeLegacySourceHistory,
	pinLegacySourceTransport,
} from "./legacy-source-history-store.js";
import { LEGACY_SOURCE_RECEIPT_FIELD } from "./legacy-source-receipt.js";
import { getMaintenanceJob } from "./maintenance-jobs.js";
import {
	ensureMemorySourceIdentitySchema,
	verifyAuthenticatedMemorySource,
} from "./memory-source-identity.js";
import { removePairingState } from "./pairing-removal.js";
import { removePeerFromThisDevice } from "./peer-removal.js";
import { recordProjectBoundaryMigration } from "./project-boundary-migration-records.js";
import { resumeProjectScopeSync } from "./project-scope-resume.js";
import { putRecipientPolicyDenyOverlay } from "./recipient-policy-reconciliation.js";
import {
	recordTestLocalIdentity,
	refreshTestScopeRows,
} from "./scope-membership-cache-test-fixtures.js";
import * as syncAuth from "./sync-auth.js";
import * as syncBootstrap from "./sync-bootstrap.js";
import {
	LOCAL_SYNC_CAPABILITY,
	LOCAL_SYNC_FEATURES,
	negotiateSyncCapability,
	normalizeSyncCapability,
	SYNC_CAPABILITY_HEADER,
} from "./sync-capability.js";
import type { RequestJsonExecutor } from "./sync-http-client.js";
import * as syncHttpClient from "./sync-http-client.js";
import * as syncIdentity from "./sync-identity.js";
import { fingerprintPublicKey } from "./sync-identity.js";
import {
	consecutiveConnectivityFailures,
	cursorAdvances,
	isConnectivityError,
	peerBackoffSeconds,
	shouldSkipOfflinePeer,
	syncOnce,
	syncPassPreflight,
} from "./sync-pass.js";
import * as syncReplication from "./sync-replication.js";
import { initTestSchema, insertTestMemoryForOp, insertTestSession } from "./test-utils.js";
import type { ReplicationOp, SyncMemorySnapshotItem } from "./types.js";
import * as vectorMigration from "./vector-migration.js";
import { VECTOR_MODEL_MIGRATION_JOB } from "./vector-migration.js";
import * as vectors from "./vectors.js";

// These tests cover the plaintext sync protocol, so they run with direct Noise
// off, as every build did before activation. Noise behavior has its own tests.
vi.mock("./sync-transport-policy.js", async (original) => ({
	...(await original<typeof import("./sync-transport-policy.js")>()),
	DIRECT_NOISE_ACTIVE: false,
}));

beforeEach(() => {
	vi.spyOn(syncAuth, "buildDirectPeerAuthHeaders").mockReturnValue({});
	vi.spyOn(syncHttpClient, "requestJson").mockImplementation(async () => {
		throw new Error("unexpected_fixture_http_request");
	});
});

// Keep the idle POST distinct from the next scoped GET in sequential fixtures.
const acknowledgeEmptyPush: RequestJsonExecutor = async (method, url, request) => {
	expect(method).toBe("POST");
	expect(new URL(url).pathname).toBe("/v1/ops");
	expect(new URL(url).search).toBe("");
	expect(request?.body).toEqual({
		ops: [],
		sync_capability: LOCAL_SYNC_CAPABILITY,
		sync_features: LOCAL_SYNC_FEATURES,
	});
	expect(request?.headers?.[SYNC_CAPABILITY_HEADER]).toBe(LOCAL_SYNC_CAPABILITY);
	expect(request?.bodyBytes).toEqual(Buffer.from(JSON.stringify(request?.body), "utf-8"));
	expect(syncAuth.buildDirectPeerAuthHeaders).toHaveBeenCalledWith(
		expect.objectContaining({
			method: "POST",
			url,
			bodyBytes: request?.bodyBytes,
		}),
	);
	return [200, { applied: 0, skipped: 0, errors: [] }];
};

function mockDefaultExchange(
	statusResponse: Record<string, unknown>,
	defaultOpsResponse: Record<string, unknown>,
) {
	return vi
		.spyOn(syncHttpClient, "requestJson")
		.mockResolvedValueOnce([200, statusResponse])
		.mockResolvedValueOnce([200, defaultOpsResponse])
		.mockImplementationOnce(acknowledgeEmptyPush);
}

function multiSpaceSnapshots(scopes: readonly string[], itemsPerScope: number) {
	return scopes.map((scope_id) => ({
		scope_id,
		generation: 1,
		snapshot_id: `snap-${scope_id}`,
		baseline_cursor: `2026-01-01T00:00:00Z|baseline-${scope_id}`,
		retained_floor_cursor: null,
		sync_capability: "scoped",
		items: Array.from({ length: itemsPerScope }, (_, i) => ({
			entity_id: `key:${scope_id}-${i + 1}`,
			op_type: "upsert",
			payload_json: JSON.stringify({
				kind: "discovery",
				title: `${scope_id} item ${i + 1}`,
				body_text: `Body for ${scope_id} #${i + 1}`,
				active: 1,
				created_at: "2026-01-01T00:00:00Z",
				updated_at: "2026-01-01T00:00:00Z",
				scope_id,
				visibility: "shared",
			}),
			clock_rev: 1,
			clock_updated_at: "2026-01-01T00:00:00Z",
			clock_device_id: "peer-multi",
		})),
		next_page_token: null,
		has_more: false,
	}));
}

// ---------------------------------------------------------------------------
// Schema helper — adds sync tables not in base test schema
// ---------------------------------------------------------------------------

function addSyncTables(db: InstanceType<typeof Database>): void {
	db.exec(`
			CREATE TABLE IF NOT EXISTS sync_peers (
			peer_device_id TEXT PRIMARY KEY,
			name TEXT,
			pinned_fingerprint TEXT,
			public_key TEXT,
			addresses_json TEXT,
			claimed_local_actor INTEGER NOT NULL DEFAULT 0,
			actor_id TEXT,
			projects_include_json TEXT,
			projects_exclude_json TEXT,
			pending_bootstrap_grant_id TEXT,
			created_at TEXT NOT NULL,
			last_seen_at TEXT,
			last_sync_at TEXT,
			last_error TEXT
		);

		CREATE TABLE IF NOT EXISTS sync_attempts (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			peer_device_id TEXT NOT NULL,
			started_at TEXT NOT NULL,
			finished_at TEXT,
			ok INTEGER NOT NULL DEFAULT 0,
			ops_in INTEGER NOT NULL DEFAULT 0,
			ops_out INTEGER NOT NULL DEFAULT 0,
			error TEXT,
			local_sync_capability TEXT,
			peer_sync_capability TEXT,
			negotiated_sync_capability TEXT
		);

			CREATE TABLE IF NOT EXISTS replication_ops (
				op_id TEXT PRIMARY KEY,
				entity_type TEXT NOT NULL,
			entity_id TEXT NOT NULL,
			op_type TEXT NOT NULL,
			payload_json TEXT,
			clock_rev INTEGER NOT NULL,
			clock_updated_at TEXT NOT NULL,
			clock_device_id TEXT NOT NULL,
				device_id TEXT NOT NULL,
				created_at TEXT NOT NULL
			);

			CREATE TABLE IF NOT EXISTS replication_cursors (
				peer_device_id TEXT PRIMARY KEY,
				last_applied_cursor TEXT,
				last_acked_cursor TEXT,
				updated_at TEXT
			);
		`);
}

function latestAttemptFailureCategory(
	db: InstanceType<typeof Database>,
	peerDeviceId: string,
): unknown {
	const row = db
		.prepare(
			"SELECT failure_category FROM sync_attempts WHERE peer_device_id = ? ORDER BY id DESC LIMIT 1",
		)
		.get(peerDeviceId) as { failure_category: unknown } | undefined;
	return row?.failure_category;
}

function grantScopeForSyncPass(
	db: InstanceType<typeof Database>,
	scopeId: string,
	deviceIds: string[],
): void {
	const now = "2026-01-01T00:00:00Z";
	db.prepare(
		`INSERT INTO replication_scopes(
			scope_id, label, kind, authority_type, membership_epoch, status, created_at, updated_at
		 ) VALUES (?, ?, 'team', 'coordinator', 1, 'active', ?, ?)
		 ON CONFLICT(scope_id) DO UPDATE SET updated_at = excluded.updated_at`,
	).run(scopeId, scopeId, now, now);
	for (const deviceId of deviceIds) {
		db.prepare(
			`INSERT INTO scope_memberships(
				scope_id, device_id, role, status, membership_epoch, updated_at
			 ) VALUES (?, ?, 'member', 'active', 1, ?)
			 ON CONFLICT(scope_id, device_id) DO UPDATE SET updated_at = excluded.updated_at`,
		).run(scopeId, deviceId, now);
	}
}

/** Grants the scope and gives it retained coordinator proofs, as a trusted refresh would. */
async function grantProvenScopeForSyncPass(
	db: InstanceType<typeof Database>,
	scopeId: string,
	deviceIds: string[],
): Promise<void> {
	grantScopeForSyncPass(db, scopeId, deviceIds);
	await proveScopesForSyncPass(db);
}

/** Gives the granted scopes retained coordinator proofs, as a trusted refresh would. */
async function proveScopesForSyncPass(db: InstanceType<typeof Database>): Promise<void> {
	// The pins and this device's identity name the key the proofs are for.
	db.prepare("UPDATE sync_peers SET public_key = ? WHERE public_key IS NULL").run(
		CANONICAL_PUBLIC_KEY,
	);
	recordTestLocalIdentity(db, "local-device-id");
	db.prepare(
		`UPDATE replication_scopes SET coordinator_id = 'coordinator-1', group_id = 'group-1'
		 WHERE authority_type = 'coordinator' AND coordinator_id IS NULL AND group_id IS NULL`,
	).run();
	await refreshTestScopeRows(db);
}

// ---------------------------------------------------------------------------
// cursorAdvances
// ---------------------------------------------------------------------------

describe("cursorAdvances", () => {
	it("returns true when current is null and candidate is valid", () => {
		expect(cursorAdvances(null, "2026-01-01T00:00:00Z|op-1")).toBe(true);
	});

	it("returns true when candidate is newer than current", () => {
		expect(cursorAdvances("2026-01-01T00:00:00Z|op-1", "2026-01-02T00:00:00Z|op-2")).toBe(true);
	});

	it("returns false when candidate is older than current", () => {
		expect(cursorAdvances("2026-01-02T00:00:00Z|op-2", "2026-01-01T00:00:00Z|op-1")).toBe(false);
	});

	it("returns false when candidate equals current", () => {
		expect(cursorAdvances("2026-01-01T00:00:00Z|op-1", "2026-01-01T00:00:00Z|op-1")).toBe(false);
	});

	it("returns false when candidate is null", () => {
		expect(cursorAdvances("2026-01-01T00:00:00Z|op-1", null)).toBe(false);
	});

	it("returns false when candidate has no pipe separator", () => {
		expect(cursorAdvances(null, "invalid-cursor")).toBe(false);
	});
});

describe("sync capability negotiation", () => {
	it("normalizes missing or unknown peer capability to unsupported", () => {
		expect(normalizeSyncCapability(undefined)).toBe("unsupported");
		expect(normalizeSyncCapability("unknown-future-mode")).toBe("unsupported");
		expect(normalizeSyncCapability(" AWARE ")).toBe("aware");
	});

	it("downgrades unsupported-to-aware sessions to unsupported", () => {
		expect(negotiateSyncCapability("aware", "unsupported")).toBe("unsupported");
	});

	it("downgrades aware-to-enforcing sessions to aware", () => {
		expect(negotiateSyncCapability("aware", "enforcing")).toBe("aware");
	});

	it("does not upgrade a local scoped peer from an enforcing advertisement", () => {
		expect(LOCAL_SYNC_CAPABILITY).toBe("scoped");
		expect(negotiateSyncCapability(LOCAL_SYNC_CAPABILITY, "enforcing")).toBe("enforcing");
	});

	it("downgrades scoped-to-aware sessions to aware", () => {
		expect(negotiateSyncCapability("scoped", "aware")).toBe("aware");
	});

	it("records advertised capability diagnostics when negotiation fails after status", async () => {
		const db = new Database(":memory:");
		initTestSchema(db);
		addSyncTables(db);
		try {
			db.prepare(
				"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, created_at) VALUES (?, ?, ?)",
			).run("peer-protocol-mismatch", "abc123", new Date().toISOString());
			vi.spyOn(syncIdentity, "ensureDeviceIdentity").mockReturnValue([
				"local-device-id",
				"ed25519 AAAA",
			]);
			vi.mocked(syncAuth.buildDirectPeerAuthHeaders).mockReturnValue({
				"X-Codemem-Recipient": "peer-protocol-mismatch",
				"X-Codemem-Signature": "v3:test-signature",
			});
			vi.spyOn(syncHttpClient, "requestJson").mockResolvedValueOnce([
				200,
				{
					fingerprint: "abc123",
					protocol_version: "1",
					sync_capability: "scoped",
					sync_reset: {
						generation: 1,
						snapshot_id: "snap-1",
						baseline_cursor: null,
						retained_floor_cursor: null,
					},
				},
			]);

			const result = await syncOnce(db, "peer-protocol-mismatch", ["http://127.0.0.1:9090"]);

			expect(result.ok).toBe(false);
			expect(result.error).toContain("peer protocol mismatch");
			expect(result.failureCategory).toBe("other");
			expect(latestAttemptFailureCategory(db, "peer-protocol-mismatch")).toBe("compatibility");
			const attempt = db
				.prepare(
					`SELECT local_sync_capability, peer_sync_capability, negotiated_sync_capability
					   FROM sync_attempts
					  WHERE peer_device_id = ?
					  ORDER BY id DESC
					  LIMIT 1`,
				)
				.get("peer-protocol-mismatch") as Record<string, unknown>;
			expect(attempt).toMatchObject({
				local_sync_capability: "scoped",
				peer_sync_capability: "scoped",
				negotiated_sync_capability: "scoped",
			});
		} finally {
			db.close();
		}
	});
});

/** A peer advertising one Space this device already holds rows in, with no cursor for it. */
async function arrangeScopedMerge(db: InstanceType<typeof Database>) {
	db.prepare(
		"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, created_at) VALUES (?, ?, ?)",
	).run("peer-scoped-merge", "fp-scoped-merge", new Date().toISOString());
	syncReplication.setReplicationCursor(db, "peer-scoped-merge", {
		lastApplied: "2025-12-31T00:00:00Z|default",
	});
	const sessionId = Number(
		(
			db
				.prepare("INSERT INTO sessions(started_at, project) VALUES (?, ?) RETURNING id")
				.get("2026-01-01T00:00:00Z", "codemem") as { id: number }
		).id,
	);
	db.prepare(
		`INSERT INTO memory_items(
			session_id, kind, title, body_text, confidence, active, created_at, updated_at,
			import_key, scope_id, visibility, workspace_id, workspace_kind, origin_device_id, rev, project, metadata_json
		 ) VALUES (?, 'discovery', ?, ?, 0.8, 1, ?, ?, ?, 'acme-work', 'shared', 'shared:default', 'shared', ?, ?, 'codemem', '{"clock_device_id":"peer-scoped-merge"}')`,
	).run(
		sessionId,
		"Existing scoped memory",
		"Existing body",
		"2026-01-01T00:00:00Z",
		"2026-01-01T00:00:00Z",
		"existing-key",
		"peer-scoped-merge",
		1,
	);
	db.prepare(
		`INSERT INTO memory_items(
			session_id, kind, title, body_text, confidence, active, created_at, updated_at,
			import_key, scope_id, visibility, workspace_id, workspace_kind, origin_device_id, rev, project
		 ) VALUES (?, 'discovery', ?, ?, 0.8, 1, ?, ?, ?, 'acme-work', 'shared', 'shared:default', 'shared', ?, ?, 'codemem')`,
	).run(
		sessionId,
		"M4x-only scoped memory",
		"This row must survive additive recovery",
		"2026-01-01T00:00:00Z",
		"2026-01-01T00:00:00Z",
		"m4x-only-key",
		"local-device-id",
		1,
	);
	db.prepare(
		`INSERT INTO memory_items(
			session_id, kind, title, body_text, confidence, active, created_at, updated_at,
			import_key, scope_id, visibility, workspace_id, workspace_kind, origin_device_id, rev, project
		 ) VALUES (?, 'discovery', ?, ?, 0.8, 1, ?, ?, ?, 'acme-work', 'shared', 'shared:default', 'shared', ?, ?, 'codemem')`,
	).run(
		sessionId,
		"Stale scoped memory",
		"Old body",
		"2026-01-01T00:00:00Z",
		"2026-01-01T00:00:00Z",
		"stale-key",
		"peer-scoped-merge",
		1,
	);
	vi.spyOn(syncIdentity, "ensureDeviceIdentity").mockReturnValue([
		"local-device-id",
		"ed25519 AAAA",
	]);
	vi.spyOn(syncAuth, "buildAuthHeaders").mockReturnValue({});
	await grantProvenScopeForSyncPass(db, "acme-work", ["peer-scoped-merge", "local-device-id"]);

	const statusResponse = {
		fingerprint: "fp-scoped-merge",
		protocol_version: "2",
		sync_capability: "scoped",
		sync_reset: {
			generation: 1,
			snapshot_id: "snap-default",
			baseline_cursor: null,
			retained_floor_cursor: null,
		},
		authorized_scopes: [
			{
				scope_id: "acme-work",
				label: "Acme Work",
				authority_type: "coordinator",
				membership_epoch: 1,
				sync_reset: {
					scope_id: "acme-work",
					generation: 1,
					snapshot_id: "snap-acme-1",
					baseline_cursor: null,
					retained_floor_cursor: null,
				},
			},
		],
	};
	const defaultOpsResponse = {
		reset_required: false,
		generation: 1,
		snapshot_id: "snap-default",
		baseline_cursor: null,
		retained_floor_cursor: null,
		ops: [],
		next_cursor: null,
		skipped: 0,
	};
	const requestSpy = mockDefaultExchange(statusResponse, defaultOpsResponse);
	// A later pass needs the peer's answers again.
	return { requestSpy, again: () => mockDefaultExchange(statusResponse, defaultOpsResponse) };
}

function scopedMergeItems(): SyncMemorySnapshotItem[] {
	return [
		{
			entity_id: "existing-key",
			op_type: "upsert",
			payload_json: JSON.stringify({
				kind: "discovery",
				title: "Existing scoped memory",
				body_text: "Existing body",
				created_at: "2026-01-01T00:00:00Z",
				updated_at: "2026-01-01T00:00:00Z",
				scope_id: "acme-work",
				visibility: "shared",
				project: "codemem",
			}),
			clock_rev: 1,
			clock_updated_at: "2026-01-01T00:00:00Z",
			clock_device_id: "peer-scoped-merge",
		},
		{
			entity_id: "missing-key",
			op_type: "upsert",
			payload_json: JSON.stringify({
				kind: "discovery",
				title: "Missing scoped memory",
				body_text: "Recovered from peer snapshot",
				created_at: "2026-01-02T00:00:00Z",
				updated_at: "2026-01-02T00:00:00Z",
				scope_id: "acme-work",
				visibility: "shared",
				project: "codemem",
			}),
			clock_rev: 1,
			clock_updated_at: "2026-01-02T00:00:00Z",
			clock_device_id: "peer-scoped-merge",
		},
		{
			entity_id: "stale-key",
			op_type: "upsert",
			payload_json: JSON.stringify({
				kind: "discovery",
				title: "Updated scoped memory",
				body_text: "New body",
				created_at: "2026-01-01T00:00:00Z",
				updated_at: "2026-01-03T00:00:00Z",
				scope_id: "acme-work",
				visibility: "shared",
				project: "codemem",
			}),
			clock_rev: 2,
			clock_updated_at: "2026-01-03T00:00:00Z",
			clock_device_id: "peer-scoped-merge",
		},
	];
}

// ---------------------------------------------------------------------------
// syncOnce — edge cases (no network)
// ---------------------------------------------------------------------------

describe("syncOnce", () => {
	let db: InstanceType<typeof Database>;

	beforeEach(() => {
		db = new Database(":memory:");
		initTestSchema(db);
		addSyncTables(db);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		db.close();
	});

	it("returns error when peer is not pinned", async () => {
		// No sync_peers row at all
		const result = await syncOnce(db, "unknown-peer", ["127.0.0.1:9090"]);
		expect(result.ok).toBe(false);
		expect(result.error).toBe("peer not pinned");
	});

	it("returns error when peer has empty pinned_fingerprint", async () => {
		db.prepare(
			"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, created_at) VALUES (?, ?, ?)",
		).run("peer-1", "", new Date().toISOString());
		const result = await syncOnce(db, "peer-1", ["127.0.0.1:9090"]);
		expect(result.ok).toBe(false);
		expect(result.error).toBe("peer not pinned");
	});

	it("returns error with no dialable addresses", async () => {
		db.prepare(
			"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, created_at) VALUES (?, ?, ?)",
		).run("peer-1", "abc123", new Date().toISOString());
		// ensureDeviceIdentity will fail in test (no ssh-keygen setup),
		// but we test the "no addresses" path by passing empty array
		// The device identity error will happen first — that's fine, it proves
		// the error recording path works too.
		const result = await syncOnce(db, "peer-1", []);
		expect(result.ok).toBe(false);
		// Either "device identity unavailable" or "no dialable peer addresses"
		expect(result.error).toBeTruthy();
	});

	it("records local capability diagnostics when device identity fails before status", async () => {
		db.prepare(
			"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, created_at) VALUES (?, ?, ?)",
		).run("peer-identity-fail", "abc123", new Date().toISOString());
		vi.spyOn(syncIdentity, "ensureDeviceIdentity").mockImplementation(() => {
			throw new Error("private key missing");
		});

		const result = await syncOnce(db, "peer-identity-fail", ["http://127.0.0.1:9090"]);

		expect(result.ok).toBe(false);
		expect(result.error).toContain("device identity unavailable");
		const attempt = db
			.prepare(
				`SELECT local_sync_capability, peer_sync_capability, negotiated_sync_capability
				   FROM sync_attempts
				  WHERE peer_device_id = ?
				  ORDER BY id DESC
				  LIMIT 1`,
			)
			.get("peer-identity-fail") as Record<string, unknown>;
		expect(attempt).toMatchObject({
			local_sync_capability: "scoped",
			peer_sync_capability: "unsupported",
			negotiated_sync_capability: "unsupported",
		});
	});

	it("uses and clears a pending bootstrap grant after the peer accepts status authentication", async () => {
		db.prepare(`INSERT INTO sync_peers(
			peer_device_id, pinned_fingerprint, pending_bootstrap_grant_id, created_at
		) VALUES (?, ?, ?, ?)`).run("peer-bootstrap", "abc123", "grant-1", new Date().toISOString());
		vi.spyOn(syncIdentity, "ensureDeviceIdentity").mockReturnValue([
			"local-device-id",
			"ed25519 AAAA",
		]);
		const auth = vi.spyOn(syncAuth, "buildDirectPeerAuthHeaders").mockReturnValue({
			"X-Codemem-Recipient": "peer-bootstrap",
			"X-Codemem-Signature": "v3:test-signature",
		});
		vi.spyOn(syncHttpClient, "requestJson")
			.mockResolvedValueOnce([
				200,
				{
					fingerprint: "abc123",
					protocol_version: "2",
					sync_capability: "legacy",
					sync_reset: {
						generation: 1,
						snapshot_id: "snap-1",
						baseline_cursor: null,
						retained_floor_cursor: null,
					},
				},
			])
			.mockResolvedValueOnce([500, { error: "stop_after_status" }]);

		await syncOnce(db, "peer-bootstrap", ["http://127.0.0.1:9090"]);

		expect(auth.mock.calls[0]?.[0]).toMatchObject({
			bootstrapGrantId: "grant-1",
			recipientId: "peer-bootstrap",
		});
		expect(vi.mocked(syncHttpClient.requestJson).mock.calls[0]?.[2]?.headers).toMatchObject({
			"X-Codemem-Recipient": "peer-bootstrap",
			"X-Codemem-Signature": "v3:test-signature",
		});
		expect(
			db
				.prepare("SELECT pending_bootstrap_grant_id FROM sync_peers WHERE peer_device_id = ?")
				.pluck()
				.get("peer-bootstrap"),
		).toBeNull();
	});

	it("retains a pending bootstrap grant when status returns the wrong peer identity", async () => {
		db.prepare(`INSERT INTO sync_peers(
			peer_device_id, pinned_fingerprint, pending_bootstrap_grant_id, created_at
		) VALUES (?, ?, ?, ?)`).run("peer-bootstrap", "expected", "grant-1", new Date().toISOString());
		vi.spyOn(syncIdentity, "ensureDeviceIdentity").mockReturnValue([
			"local-device-id",
			"ed25519 AAAA",
		]);
		vi.spyOn(syncAuth, "buildDirectPeerAuthHeaders").mockReturnValue({});
		vi.spyOn(syncHttpClient, "requestJson").mockResolvedValueOnce([
			200,
			{
				fingerprint: "unexpected",
				protocol_version: "2",
				sync_capability: "legacy",
				sync_reset: {
					generation: 1,
					snapshot_id: "snap-1",
					baseline_cursor: null,
					retained_floor_cursor: null,
				},
			},
		]);

		const result = await syncOnce(db, "peer-bootstrap", ["http://127.0.0.1:9090"]);

		expect(result.ok).toBe(false);
		expect(
			db
				.prepare("SELECT pending_bootstrap_grant_id FROM sync_peers WHERE peer_device_id = ?")
				.pluck()
				.get("peer-bootstrap"),
		).toBe("grant-1");
	});

	it("preserves recipient-bound headers when an ops push splits recursively", async () => {
		db.prepare(
			"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, created_at) VALUES (?, ?, ?)",
		).run("peer-push", "fp-push", new Date().toISOString());
		syncReplication.setReplicationCursor(db, "peer-push", {
			lastApplied: "2025-12-31T00:00:00Z|remote-baseline",
		});
		await grantProvenScopeForSyncPass(db, "acme-work", ["peer-push", "local-device-id"]);
		insertLocalScopedOps(db, "acme-work", "local-device-id", [1, 2]);
		vi.spyOn(syncIdentity, "ensureDeviceIdentity").mockReturnValue([
			"local-device-id",
			"ed25519 AAAA",
		]);
		vi.spyOn(syncAuth, "buildDirectPeerAuthHeaders").mockReturnValue({
			"X-Codemem-Recipient": "peer-push",
			"X-Codemem-Signature": "v3:test-signature",
		});
		vi.spyOn(syncHttpClient, "requestJson")
			.mockResolvedValueOnce([
				200,
				{
					fingerprint: "fp-push",
					protocol_version: "2",
					sync_capability: "enforcing",
					sync_reset: {
						generation: 1,
						snapshot_id: "snap-push",
						baseline_cursor: null,
						retained_floor_cursor: null,
					},
				},
			])
			.mockResolvedValueOnce([
				200,
				{
					reset_required: false,
					generation: 1,
					snapshot_id: "snap-push",
					baseline_cursor: null,
					retained_floor_cursor: null,
					ops: [],
					next_cursor: null,
					skipped: 0,
				},
			])
			.mockResolvedValueOnce([413, { error: "too_many_ops" }])
			.mockResolvedValueOnce([200, {}])
			.mockResolvedValueOnce([200, {}]);

		const result = await syncOnce(db, "peer-push", ["http://127.0.0.1:9090"]);

		expect(result).toMatchObject({ ok: true, opsOut: 2 });
		const pushCalls = vi
			.mocked(syncHttpClient.requestJson)
			.mock.calls.filter(([method]) => method === "POST");
		expect(pushCalls).toHaveLength(3);
		expect(
			pushCalls.map(
				([, , options]) => (options?.body as { ops: unknown[] } | undefined)?.ops.length,
			),
		).toEqual([2, 1, 1]);
		for (const [, , request] of pushCalls) {
			expect(request?.headers).toMatchObject({
				"X-Codemem-Recipient": "peer-push",
				"X-Codemem-Signature": "v3:test-signature",
			});
		}
	});

	it("persists a stable runtime version only for the requested peer identity", async () => {
		db.prepare(
			"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, created_at) VALUES (?, ?, ?)",
		).run("peer-version", "abc123", new Date().toISOString());
		db.prepare(
			"INSERT INTO replication_cursors (peer_device_id, last_applied_cursor, updated_at) VALUES (?, ?, ?)",
		).run("peer-version", "2025-12-31T00:00:00Z|local-op-0", new Date().toISOString());
		vi.spyOn(syncIdentity, "ensureDeviceIdentity").mockReturnValue([
			"local-device-id",
			"ed25519 AAAA",
		]);
		vi.spyOn(syncAuth, "buildDirectPeerAuthHeaders").mockReturnValue({});
		vi.spyOn(syncHttpClient, "requestJson")
			.mockResolvedValueOnce([
				200,
				{
					device_id: "peer-version",
					fingerprint: "abc123",
					protocol_version: "2",
					runtime_version: "0.40.2",
					sync_capability: "legacy",
					sync_reset: {
						generation: 1,
						snapshot_id: "snap-1",
						baseline_cursor: null,
						retained_floor_cursor: null,
					},
				},
			])
			.mockResolvedValueOnce([500, { error: "stop_after_status" }]);

		await syncOnce(db, "peer-version", ["http://127.0.0.1:9090"]);

		const row = db
			.prepare(
				"SELECT runtime_version, runtime_version_observed_at FROM sync_peers WHERE peer_device_id = ?",
			)
			.get("peer-version") as {
			runtime_version: string | null;
			runtime_version_observed_at: string | null;
		};
		expect(row.runtime_version).toBe("0.40.2");
		expect(new Date(row.runtime_version_observed_at ?? "").toISOString()).toBe(
			row.runtime_version_observed_at,
		);
	});

	it.each([
		["missing", undefined],
		["malformed", "not-a-version"],
		["oversized", `1.2.3+${"a".repeat(129)}`],
		["prerelease", "0.41.0-beta.1"],
	])(
		"clears peer runtime metadata when a matching status reports %s version data",
		async (_, value) => {
			db.prepare(
				`INSERT INTO sync_peers (
				peer_device_id, pinned_fingerprint, runtime_version, runtime_version_observed_at, created_at
			) VALUES (?, ?, ?, ?, ?)`,
			).run(
				"peer-version",
				"abc123",
				"0.40.1",
				"2026-08-01T00:00:00.000Z",
				new Date().toISOString(),
			);
			db.prepare(
				"INSERT INTO replication_cursors (peer_device_id, last_applied_cursor, updated_at) VALUES (?, ?, ?)",
			).run("peer-version", "2025-12-31T00:00:00Z|local-op-0", new Date().toISOString());
			vi.spyOn(syncIdentity, "ensureDeviceIdentity").mockReturnValue([
				"local-device-id",
				"ed25519 AAAA",
			]);
			vi.spyOn(syncAuth, "buildAuthHeaders").mockReturnValue({});
			vi.spyOn(syncHttpClient, "requestJson")
				.mockResolvedValueOnce([
					200,
					{
						device_id: "peer-version",
						fingerprint: "abc123",
						protocol_version: "2",
						...(value === undefined ? {} : { runtime_version: value }),
						sync_capability: "legacy",
						sync_reset: {
							generation: 1,
							snapshot_id: "snap-1",
							baseline_cursor: null,
							retained_floor_cursor: null,
						},
					},
				])
				.mockResolvedValueOnce([500, { error: "stop_after_status" }]);

			await syncOnce(db, "peer-version", ["http://127.0.0.1:9090"]);

			expect(
				db
					.prepare(
						"SELECT runtime_version, runtime_version_observed_at FROM sync_peers WHERE peer_device_id = ?",
					)
					.get("peer-version"),
			).toEqual({ runtime_version: null, runtime_version_observed_at: null });
		},
	);

	it("keeps trusted runtime metadata when status fingerprint verification fails", async () => {
		db.prepare(
			`INSERT INTO sync_peers (
				peer_device_id, pinned_fingerprint, runtime_version, runtime_version_observed_at, created_at
			) VALUES (?, ?, ?, ?, ?)`,
		).run(
			"peer-version",
			"expected",
			"0.40.1",
			"2026-08-01T00:00:00.000Z",
			new Date().toISOString(),
		);
		vi.spyOn(syncIdentity, "ensureDeviceIdentity").mockReturnValue([
			"local-device-id",
			"ed25519 AAAA",
		]);
		vi.spyOn(syncAuth, "buildAuthHeaders").mockReturnValue({});
		vi.spyOn(syncHttpClient, "requestJson").mockResolvedValueOnce([
			200,
			{
				device_id: "peer-version",
				fingerprint: "unexpected",
				protocol_version: "2",
				runtime_version: "0.40.2",
			},
		]);

		await syncOnce(db, "peer-version", ["http://127.0.0.1:9090"]);

		expect(
			db
				.prepare(
					"SELECT runtime_version, runtime_version_observed_at FROM sync_peers WHERE peer_device_id = ?",
				)
				.get("peer-version"),
		).toEqual({
			runtime_version: "0.40.1",
			runtime_version_observed_at: "2026-08-01T00:00:00.000Z",
		});
	});

	it.each([
		["wrong", "different-peer"],
		["missing", undefined],
	])(
		"clears runtime metadata for a %s status device without creating a trust failure",
		async (_, statusDeviceId) => {
			db.prepare(
				`INSERT INTO sync_peers (
					peer_device_id, pinned_fingerprint, runtime_version, runtime_version_observed_at, created_at
				) VALUES (?, ?, ?, ?, ?)`,
			).run(
				"peer-version",
				"abc123",
				"0.40.1",
				"2026-08-01T00:00:00.000Z",
				new Date().toISOString(),
			);
			db.prepare(
				"INSERT INTO replication_cursors (peer_device_id, last_applied_cursor, updated_at) VALUES (?, ?, ?)",
			).run("peer-version", "2025-12-31T00:00:00Z|local-op-0", new Date().toISOString());
			vi.spyOn(syncIdentity, "ensureDeviceIdentity").mockReturnValue([
				"local-device-id",
				"ed25519 AAAA",
			]);
			vi.spyOn(syncAuth, "buildAuthHeaders").mockReturnValue({});
			vi.spyOn(syncHttpClient, "requestJson")
				.mockResolvedValueOnce([
					200,
					{
						...(statusDeviceId === undefined ? {} : { device_id: statusDeviceId }),
						fingerprint: "abc123",
						protocol_version: "2",
						runtime_version: "0.40.2",
						sync_capability: "legacy",
						sync_reset: {
							generation: 1,
							snapshot_id: "snap-1",
							baseline_cursor: null,
							retained_floor_cursor: null,
						},
					},
				])
				.mockResolvedValueOnce([500, { error: "stop_after_status" }]);

			const result = await syncOnce(db, "peer-version", ["http://127.0.0.1:9090"]);

			expect(result.failureCategory).not.toBe("trust");
			expect(
				db
					.prepare(
						"SELECT runtime_version, runtime_version_observed_at FROM sync_peers WHERE peer_device_id = ?",
					)
					.get("peer-version"),
			).toEqual({ runtime_version: null, runtime_version_observed_at: null });
		},
	);

	it("queues durable vector catch-up after applying incremental inbound ops", async () => {
		db.prepare(
			"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, created_at) VALUES (?, ?, ?)",
		).run("peer-1", "abc123", new Date().toISOString());
		db.prepare(
			"INSERT INTO replication_cursors (peer_device_id, last_applied_cursor, last_acked_cursor, updated_at) VALUES (?, ?, ?, ?)",
		).run("peer-1", "2025-12-31T00:00:00Z|local-op-0", null, new Date().toISOString());
		vi.spyOn(syncIdentity, "ensureDeviceIdentity").mockReturnValue([
			"local-device-id",
			"ed25519 AAAA",
		]);
		vi.spyOn(syncAuth, "buildAuthHeaders").mockReturnValue({});
		await grantProvenScopeForSyncPass(db, "acme-work", ["peer-1", "local-device-id"]);

		vi.spyOn(syncHttpClient, "requestJson")
			.mockResolvedValueOnce([
				200,
				{
					fingerprint: "abc123",
					protocol_version: "2",
					sync_capability: "enforcing",
					sync_reset: {
						generation: 1,
						snapshot_id: "snap-1",
						baseline_cursor: null,
						retained_floor_cursor: null,
					},
				},
			])
			.mockResolvedValueOnce([
				200,
				{
					reset_required: false,
					generation: 1,
					snapshot_id: "snap-1",
					baseline_cursor: null,
					retained_floor_cursor: null,
					ops: [
						{
							op_id: "remote-op-1",
							entity_type: "memory_item",
							entity_id: "key:sync-pass-1",
							op_type: "upsert",
							payload_json: JSON.stringify({
								kind: "discovery",
								title: "Remote title",
								body_text: "Remote body",
								active: 1,
								created_at: "2026-01-01T00:00:00Z",
								scope_id: "acme-work",
								updated_at: "2026-01-01T00:00:00Z",
							}),
							clock_rev: 1,
							clock_updated_at: "2026-01-01T00:00:00Z",
							clock_device_id: "peer-1",
							device_id: "peer-1",
							created_at: "2026-01-01T00:00:00Z",
							scope_id: "acme-work",
						},
					],
					next_cursor: "2026-01-01T00:00:00Z|remote-op-1",
					skipped: 0,
				},
			])
			.mockImplementationOnce(acknowledgeEmptyPush);

		const result = await syncOnce(db, "peer-1", ["http://127.0.0.1:9090"]);

		if (!result.ok) {
			throw new Error(`syncOnce failed: ${result.error ?? "unknown error"}`);
		}
		expect(result.ok).toBe(true);
		expect(result.opsIn).toBe(1);
		expect(getMaintenanceJob(db, VECTOR_MODEL_MIGRATION_JOB)).toMatchObject({
			status: "pending",
			message: "Queued vector catch-up for incremental sync data",
			metadata: {
				trigger: "sync_incremental",
				pending_upsert_memory_ids: [expect.any(Number)],
				pending_delete_memory_ids: [],
			},
		});
		expect(syncReplication.getReplicationCursor(db, "peer-1")[0]).toBe(
			"2026-01-01T00:00:00Z|remote-op-1",
		);
		expect(vi.mocked(syncHttpClient.requestJson).mock.calls[0]?.[2]?.headers).toMatchObject({
			[SYNC_CAPABILITY_HEADER]: "scoped",
		});
		expect(vi.mocked(syncHttpClient.requestJson).mock.calls[1]?.[2]?.headers).toMatchObject({
			[SYNC_CAPABILITY_HEADER]: "scoped",
		});
		const attempt = db
			.prepare(
				`SELECT local_sync_capability, peer_sync_capability, negotiated_sync_capability
				   FROM sync_attempts
				  WHERE peer_device_id = ?
				  ORDER BY id DESC
				  LIMIT 1`,
			)
			.get("peer-1") as Record<string, unknown>;
		expect(attempt).toMatchObject({
			local_sync_capability: "scoped",
			peer_sync_capability: "enforcing",
			negotiated_sync_capability: "enforcing",
		});
	});

	it("does not advance the inbound cursor when an op fails to apply", async () => {
		db.prepare(
			"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, created_at) VALUES (?, ?, ?)",
		).run("peer-err", "abc123", new Date().toISOString());
		db.prepare(
			"INSERT INTO replication_cursors (peer_device_id, last_applied_cursor, last_acked_cursor, updated_at) VALUES (?, ?, ?, ?)",
		).run("peer-err", "2025-12-31T00:00:00Z|local-op-0", null, new Date().toISOString());
		vi.spyOn(syncIdentity, "ensureDeviceIdentity").mockReturnValue([
			"local-device-id",
			"ed25519 AAAA",
		]);
		vi.spyOn(syncAuth, "buildAuthHeaders").mockReturnValue({});
		await grantProvenScopeForSyncPass(db, "acme-work", ["peer-err", "local-device-id"]);

		vi.spyOn(syncHttpClient, "requestJson")
			.mockResolvedValueOnce([
				200,
				{
					fingerprint: "abc123",
					protocol_version: "2",
					sync_capability: "enforcing",
					sync_reset: {
						generation: 1,
						snapshot_id: "snap-1",
						baseline_cursor: null,
						retained_floor_cursor: null,
					},
				},
			])
			.mockResolvedValueOnce([
				200,
				{
					reset_required: false,
					generation: 1,
					snapshot_id: "snap-1",
					baseline_cursor: null,
					retained_floor_cursor: null,
					ops: [
						{
							op_id: "remote-bad-op",
							entity_type: "memory_item",
							entity_id: "key:sync-bad-1",
							op_type: "upsert",
							// Structurally-invalid payload: errors during apply but is
							// not a scope rejection, so it lands in `errors` (not
							// `rejected`).
							payload_json: JSON.stringify("not-an-object"),
							clock_rev: 1,
							clock_updated_at: "2026-01-01T00:00:00Z",
							clock_device_id: "peer-err",
							device_id: "peer-err",
							created_at: "2026-01-01T00:00:00Z",
							scope_id: "acme-work",
						},
					],
					next_cursor: "2026-01-01T00:00:00Z|remote-bad-op",
					skipped: 0,
				},
			])
			.mockImplementationOnce(acknowledgeEmptyPush);

		const result = await syncOnce(db, "peer-err", ["http://127.0.0.1:9090"]);

		// A held inbound cursor is reported as a failure (incomplete), not a
		// healthy sync, so a persistent stall surfaces to the daemon/operator.
		expect(result.ok).toBe(false);
		expect(result.error).toContain("inbound apply incomplete");
		// The op errored during apply; the inbound cursor must NOT advance past it
		// so it is retried on the next pass instead of being silently skipped.
		expect(syncReplication.getReplicationCursor(db, "peer-err")[0]).toBe(
			"2025-12-31T00:00:00Z|local-op-0",
		);
	});

	it("bootstraps every authorized scope advertised by a scoped peer", async () => {
		db.prepare(
			"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, created_at) VALUES (?, ?, ?)",
		).run("peer-scoped", "fp-scoped", new Date().toISOString());
		// Seed an existing replication cursor so the auto-bootstrap branch is
		// skipped and syncOnce reaches the per-scope iteration via the
		// incremental path. The fresh-peer auto-bootstrap variant is exercised
		// separately below.
		db.prepare(
			"INSERT INTO replication_cursors (peer_device_id, last_applied_cursor, last_acked_cursor, updated_at) VALUES (?, ?, ?, ?)",
		).run("peer-scoped", "2025-12-31T00:00:00Z|local-op-0", null, new Date().toISOString());
		vi.spyOn(syncIdentity, "ensureDeviceIdentity").mockReturnValue([
			"local-device-id",
			"ed25519 AAAA",
		]);
		vi.spyOn(syncAuth, "buildAuthHeaders").mockReturnValue({});
		await grantProvenScopeForSyncPass(db, "acme-work", ["peer-scoped", "local-device-id"]);

		const statusResponse = {
			fingerprint: "fp-scoped",
			protocol_version: "2",
			sync_capability: "scoped",
			sync_reset: {
				generation: 1,
				snapshot_id: "snap-default",
				baseline_cursor: null,
				retained_floor_cursor: null,
			},
			authorized_scopes: [
				{
					scope_id: "acme-work",
					label: "Acme Work",
					authority_type: "coordinator",
					membership_epoch: 1,
					sync_reset: {
						scope_id: "acme-work",
						generation: 1,
						snapshot_id: "snap-acme-1",
						baseline_cursor: null,
						retained_floor_cursor: null,
					},
				},
			],
		};
		const defaultOpsResponse = {
			reset_required: false,
			generation: 1,
			snapshot_id: "snap-default",
			baseline_cursor: null,
			retained_floor_cursor: null,
			ops: [],
			next_cursor: null,
			skipped: 0,
		};
		const scopedSnapshotResponse = {
			scope_id: "acme-work",
			generation: 1,
			snapshot_id: "snap-acme-1",
			baseline_cursor: null,
			retained_floor_cursor: null,
			sync_capability: "scoped",
			items: [
				{
					entity_id: "key:acme-work-1",
					op_type: "upsert",
					payload_json: JSON.stringify({
						kind: "discovery",
						title: "Scoped memory",
						body_text: "Scoped body",
						active: 1,
						created_at: "2026-01-01T00:00:00Z",
						updated_at: "2026-01-01T00:00:00Z",
						scope_id: "acme-work",
						visibility: "shared",
					}),
					clock_rev: 1,
					clock_updated_at: "2026-01-01T00:00:00Z",
					clock_device_id: "peer-scoped",
				},
			],
			next_page_token: null,
			has_more: false,
		};
		vi.spyOn(syncHttpClient, "requestJson")
			.mockResolvedValueOnce([200, statusResponse])
			.mockResolvedValueOnce([200, defaultOpsResponse])
			.mockImplementationOnce(acknowledgeEmptyPush)
			.mockResolvedValueOnce([200, scopedSnapshotResponse]);

		const result = await syncOnce(db, "peer-scoped", ["http://127.0.0.1:9090"]);

		if (!result.ok) {
			throw new Error(`syncOnce failed: ${result.error ?? "unknown error"}`);
		}
		expect(result.ok).toBe(true);
		expect(result.perScopeResults).toHaveLength(1);
		expect(result.perScopeResults?.[0]).toMatchObject({
			scope_id: "acme-work",
			label: "Acme Work",
			ok: true,
			opsIn: 1,
			bootstrapped: true,
		});
		// Top-level opsIn aggregates default + scoped.
		expect(result.opsIn).toBe(1);

		const scopedMemory = db
			.prepare("SELECT title, scope_id FROM memory_items WHERE import_key = ?")
			.get("key:acme-work-1") as { title: string; scope_id: string } | undefined;
		expect(scopedMemory).toMatchObject({
			title: "Scoped memory",
			scope_id: "acme-work",
		});
	});

	it("merge-recovers scoped snapshots when local rows exist but the peer scope has no cursor", async () => {
		const { requestSpy } = await arrangeScopedMerge(db);
		vi.spyOn(syncBootstrap, "fetchSnapshotPage").mockResolvedValue({
			items: scopedMergeItems(),
			nextPageToken: null,
		});

		const result = await syncOnce(db, "peer-scoped-merge", ["http://127.0.0.1:9090"]);

		expect(result.ok).toBe(true);
		expect(result.perScopeResults?.[0]).toMatchObject({
			scope_id: "acme-work",
			ok: true,
			opsIn: 2,
			bootstrapped: true,
		});
		expect(result.opsIn).toBe(2);
		expect(syncBootstrap.fetchSnapshotPage).toHaveBeenCalledWith(
			"http://127.0.0.1:9090",
			expect.objectContaining({ scope_id: "acme-work", snapshot_id: "snap-acme-1" }),
			"local-device-id",
			expect.objectContaining({ pageSize: 2000, recipientId: "peer-scoped-merge" }),
			null,
		);
		const requestedUrls = requestSpy.mock.calls.map(([method, url]) => `${method} ${url}`);
		expect(
			requestedUrls.some(
				(entry) => entry.includes("/v1/ops?") && entry.includes("scope_id=acme-work"),
			),
		).toBe(false);
		expect(
			db
				.prepare("SELECT COUNT(*) AS n FROM memory_items WHERE import_key = ? AND scope_id = ?")
				.get("existing-key", "acme-work"),
		).toMatchObject({ n: 1 });
		expect(
			db
				.prepare("SELECT title FROM memory_items WHERE import_key = ? AND scope_id = ?")
				.get("missing-key", "acme-work"),
		).toMatchObject({ title: "Missing scoped memory" });
		expect(
			db
				.prepare("SELECT title FROM memory_items WHERE import_key = ? AND scope_id = ?")
				.get("stale-key", "acme-work"),
		).toMatchObject({ title: "Updated scoped memory" });
		expect(
			db
				.prepare("SELECT title FROM memory_items WHERE import_key = ? AND scope_id = ?")
				.get("m4x-only-key", "acme-work"),
		).toMatchObject({ title: "M4x-only scoped memory" });
		expect(syncReplication.getReplicationCursor(db, "peer-scoped-merge", "acme-work")).toEqual([
			null,
			syncReplication.SCOPED_NULL_BASELINE_BOOTSTRAP_CURSOR_MARKER,
		]);
	});

	it("does not fetch scoped snapshots for local-only advertised scopes", async () => {
		db.prepare(
			"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, created_at) VALUES (?, ?, ?)",
		).run("peer-local-scope", "fp-local-scope", new Date().toISOString());
		syncReplication.setReplicationCursor(db, "peer-local-scope", {
			lastApplied: "2025-12-31T00:00:00Z|default",
		});
		vi.spyOn(syncIdentity, "ensureDeviceIdentity").mockReturnValue([
			"local-device-id",
			"ed25519 AAAA",
		]);
		vi.spyOn(syncAuth, "buildAuthHeaders").mockReturnValue({});
		grantScopeForSyncPass(db, "local-only-scope", ["peer-local-scope", "local-device-id"]);
		db.prepare("UPDATE replication_scopes SET authority_type = 'local' WHERE scope_id = ?").run(
			"local-only-scope",
		);

		vi.spyOn(syncHttpClient, "requestJson")
			.mockResolvedValueOnce([
				200,
				{
					fingerprint: "fp-local-scope",
					protocol_version: "2",
					sync_capability: "scoped",
					sync_reset: {
						generation: 1,
						snapshot_id: "snap-default",
						baseline_cursor: null,
						retained_floor_cursor: null,
					},
					authorized_scopes: [
						{
							scope_id: "local-only-scope",
							label: "Local only",
							authority_type: "local",
							membership_epoch: 1,
							sync_reset: {
								scope_id: "local-only-scope",
								generation: 1,
								snapshot_id: "snap-local-only",
								baseline_cursor: null,
								retained_floor_cursor: null,
							},
						},
					],
				},
			])
			.mockResolvedValueOnce([
				200,
				{
					reset_required: false,
					generation: 1,
					snapshot_id: "snap-default",
					baseline_cursor: null,
					retained_floor_cursor: null,
					ops: [],
					next_cursor: null,
					skipped: 0,
				},
			])
			.mockImplementationOnce(acknowledgeEmptyPush);
		const fetchSpy = vi.spyOn(syncBootstrap, "fetchAllSnapshotPages");

		const result = await syncOnce(db, "peer-local-scope", ["http://127.0.0.1:9090"]);

		expect(result.ok).toBe(false);
		expect(result.perScopeResults?.[0]).toMatchObject({
			scope_id: "local-only-scope",
			ok: false,
			error: "reset_required:missing_scope",
			failureCategory: "scope",
		});
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("reports per-scope failure without rolling back default-scope sync", async () => {
		db.prepare(
			"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, created_at) VALUES (?, ?, ?)",
		).run("peer-mixed", "fp-mixed", new Date().toISOString());
		// Pre-existing cursor → skip auto-bootstrap, exercise the incremental
		// success → per-scope failure path.
		db.prepare(
			"INSERT INTO replication_cursors (peer_device_id, last_applied_cursor, last_acked_cursor, updated_at) VALUES (?, ?, ?, ?)",
		).run("peer-mixed", "2025-12-31T00:00:00Z|local-op-0", null, new Date().toISOString());
		vi.spyOn(syncIdentity, "ensureDeviceIdentity").mockReturnValue([
			"local-device-id",
			"ed25519 AAAA",
		]);
		vi.spyOn(syncAuth, "buildAuthHeaders").mockReturnValue({});
		await grantProvenScopeForSyncPass(db, "broken-scope", ["peer-mixed", "local-device-id"]);

		const statusResponse = {
			fingerprint: "fp-mixed",
			protocol_version: "2",
			sync_capability: "scoped",
			sync_reset: {
				generation: 1,
				snapshot_id: "snap-default",
				baseline_cursor: null,
				retained_floor_cursor: null,
			},
			authorized_scopes: [
				{
					scope_id: "broken-scope",
					label: "Broken",
					authority_type: "coordinator",
					membership_epoch: 1,
					sync_reset: {
						scope_id: "broken-scope",
						generation: 1,
						snapshot_id: "snap-broken-1",
						baseline_cursor: null,
						retained_floor_cursor: null,
					},
				},
			],
		};
		const defaultOpsResponse = {
			reset_required: false,
			generation: 1,
			snapshot_id: "snap-default",
			baseline_cursor: null,
			retained_floor_cursor: null,
			ops: [],
			next_cursor: null,
			skipped: 0,
		};
		// Server rejects the snapshot fetch for the scope with a structured reset reason.
		vi.spyOn(syncHttpClient, "requestJson")
			.mockResolvedValueOnce([200, statusResponse])
			.mockResolvedValueOnce([200, defaultOpsResponse])
			.mockImplementationOnce(acknowledgeEmptyPush)
			.mockResolvedValueOnce([409, { error: "reset_required", reason: "missing_scope" }]);

		const result = await syncOnce(db, "peer-mixed", ["http://127.0.0.1:9090"]);

		// Top-level ok is false because one scope failed, but the default-scope
		// pass succeeded and is observable in opsIn / opsOut and recorded
		// sync_attempts.
		expect(result.ok).toBe(false);
		expect(result.perScopeResults).toHaveLength(1);
		expect(result.perScopeResults?.[0]).toMatchObject({
			scope_id: "broken-scope",
			ok: false,
			failureCategory: "scope",
			bootstrapped: true,
		});
		expect(result.perScopeResults?.[0]?.error).toContain(
			"snapshot fetch failed: reset_required:missing_scope",
		);
		expect(result.failureCategory).toBe("scope");
	});

	it("classifies peer trust failures structurally", async () => {
		db.prepare(
			"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, created_at) VALUES (?, ?, ?)",
		).run("peer-trust", "fp-trust", new Date().toISOString());
		vi.spyOn(syncIdentity, "ensureDeviceIdentity").mockReturnValue([
			"local-device-id",
			"ed25519 AAAA",
		]);
		vi.spyOn(syncAuth, "buildAuthHeaders").mockReturnValue({});
		vi.spyOn(syncHttpClient, "requestJson").mockResolvedValueOnce([401, { error: "unauthorized" }]);

		const result = await syncOnce(db, "peer-trust", ["http://127.0.0.1:9090"]);

		expect(result.ok).toBe(false);
		expect(result.failureCategory).toBe("trust");
		expect(result.error).toContain("401: unauthorized");
	});

	it("classifies scoped transport failures structurally", async () => {
		db.prepare(
			"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, created_at) VALUES (?, ?, ?)",
		).run("peer-connectivity", "fp-connectivity", new Date().toISOString());
		db.prepare(
			"INSERT INTO replication_cursors (peer_device_id, last_applied_cursor, last_acked_cursor, updated_at) VALUES (?, ?, ?, ?)",
		).run("peer-connectivity", "2025-12-31T00:00:00Z|local-op-0", null, new Date().toISOString());
		vi.spyOn(syncIdentity, "ensureDeviceIdentity").mockReturnValue([
			"local-device-id",
			"ed25519 AAAA",
		]);
		vi.spyOn(syncAuth, "buildAuthHeaders").mockReturnValue({});
		await grantProvenScopeForSyncPass(db, "oss", ["peer-connectivity", "local-device-id"]);
		vi.spyOn(syncHttpClient, "requestJson")
			.mockResolvedValueOnce([
				200,
				{
					fingerprint: "fp-connectivity",
					protocol_version: "2",
					sync_capability: "scoped",
					sync_reset: {
						generation: 1,
						snapshot_id: "snap-default",
						baseline_cursor: null,
						retained_floor_cursor: null,
					},
					authorized_scopes: [
						{
							scope_id: "oss",
							label: "OSS",
							authority_type: "coordinator",
							membership_epoch: 1,
							sync_reset: {
								scope_id: "oss",
								generation: 1,
								snapshot_id: "snap-oss",
								baseline_cursor: null,
								retained_floor_cursor: null,
							},
						},
					],
				},
			])
			.mockResolvedValueOnce([
				200,
				{
					reset_required: false,
					generation: 1,
					snapshot_id: "snap-default",
					baseline_cursor: null,
					retained_floor_cursor: null,
					ops: [],
					next_cursor: null,
					skipped: 0,
				},
			])
			.mockImplementationOnce(acknowledgeEmptyPush)
			.mockRejectedValueOnce(new Error("fetch failed"));

		const result = await syncOnce(db, "peer-connectivity", ["http://127.0.0.1:9090"]);

		expect(result.ok).toBe(false);
		expect(result.failureCategory).toBe("connectivity");
		expect(result.perScopeResults?.[0]).toMatchObject({
			scope_id: "oss",
			ok: false,
			failureCategory: "connectivity",
		});
	});

	it("replicates a multi-Space corpus from a scoped peer to a fresh receiver (ruu6.7)", async () => {
		// End-to-end regression test for codemem-ruu6: the receiver pairs with
		// a scoped peer that advertises multiple Spaces; after one sync pass
		// the receiver must hold each Space's items routed to the correct
		// scope_id, with independent per-scope cursors. This is the automated
		// version of the dogfood validation in the bead — manual verification
		// against a 10k+ row corpus is documented in
		// docs/plans/2026-05-25-scoped-sync-protocol.md.
		db.prepare(
			"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, created_at) VALUES (?, ?, ?)",
		).run("peer-multi", "fp-multi", new Date().toISOString());
		// Seed cursor so we exercise the incremental + scoped branch rather
		// than the auto-bootstrap branch (which is covered by the earlier
		// scoped-bootstrap test).
		db.prepare(
			"INSERT INTO replication_cursors (peer_device_id, last_applied_cursor, last_acked_cursor, updated_at) VALUES (?, ?, ?, ?)",
		).run("peer-multi", "2025-12-31T00:00:00Z|local-op-0", null, new Date().toISOString());
		vi.spyOn(syncIdentity, "ensureDeviceIdentity").mockReturnValue([
			"local-device-id",
			"ed25519 AAAA",
		]);
		vi.spyOn(syncAuth, "buildAuthHeaders").mockReturnValue({});
		await grantProvenScopeForSyncPass(db, "acme-work", ["peer-multi", "local-device-id"]);
		await grantProvenScopeForSyncPass(db, "oss-projects", ["peer-multi", "local-device-id"]);

		const scopes = ["acme-work", "oss-projects"] as const;
		const itemsPerScope = 3;

		const statusResponse = {
			fingerprint: "fp-multi",
			protocol_version: "2",
			sync_capability: "scoped",
			sync_reset: {
				generation: 1,
				snapshot_id: "snap-default",
				baseline_cursor: null,
				retained_floor_cursor: null,
			},
			authorized_scopes: scopes.map((scope_id) => ({
				scope_id,
				label: scope_id,
				authority_type: "coordinator",
				membership_epoch: 1,
				sync_reset: {
					scope_id,
					generation: 1,
					snapshot_id: `snap-${scope_id}`,
					// Non-null baseline so the per-scope cursor write inside
					// applyBootstrapSnapshot exercises the assertion below.
					baseline_cursor: `2026-01-01T00:00:00Z|baseline-${scope_id}`,
					retained_floor_cursor: null,
				},
			})),
		};
		const defaultOpsResponse = {
			reset_required: false,
			generation: 1,
			snapshot_id: "snap-default",
			baseline_cursor: null,
			retained_floor_cursor: null,
			ops: [],
			next_cursor: null,
			skipped: 0,
		};

		const scopedSnapshots = multiSpaceSnapshots(scopes, itemsPerScope);

		mockDefaultExchange(statusResponse, defaultOpsResponse)
			.mockResolvedValueOnce([200, scopedSnapshots[0]])
			.mockResolvedValueOnce([200, scopedSnapshots[1]]);

		const result = await syncOnce(db, "peer-multi", ["http://127.0.0.1:9090"]);

		if (!result.ok) {
			throw new Error(`syncOnce failed: ${result.error ?? "unknown error"}`);
		}
		expect(result.ok).toBe(true);
		// Top-level opsIn aggregates both Spaces' bootstrapped items.
		expect(result.opsIn).toBe(itemsPerScope * scopes.length);
		expect(result.perScopeResults).toHaveLength(scopes.length);
		for (let idx = 0; idx < scopes.length; idx += 1) {
			expect(result.perScopeResults?.[idx]).toMatchObject({
				scope_id: scopes[idx],
				ok: true,
				opsIn: itemsPerScope,
				bootstrapped: true,
			});
		}

		// Per-scope DB inspection: each Space's items must land with the
		// correct scope_id, with no cross-pollination between scopes.
		for (const scope_id of scopes) {
			const rows = db
				.prepare(
					"SELECT import_key, scope_id, title FROM memory_items WHERE scope_id = ? ORDER BY import_key",
				)
				.all(scope_id) as Array<{ import_key: string; scope_id: string; title: string }>;
			expect(rows).toHaveLength(itemsPerScope);
			for (const row of rows) {
				expect(row.scope_id).toBe(scope_id);
				expect(row.import_key.startsWith(`key:${scope_id}-`)).toBe(true);
			}
		}

		// Per-scope cursors are advanced independently to each Space's
		// baseline. The default-scope cursor stays at its pre-sync value
		// because no default-scope ops were returned.
		for (const scope_id of scopes) {
			const [lastApplied] = syncReplication.getReplicationCursor(db, "peer-multi", scope_id);
			expect(lastApplied).toBe(`2026-01-01T00:00:00Z|baseline-${scope_id}`);
		}
		expect(syncReplication.getReplicationCursor(db, "peer-multi")).toEqual([
			"2025-12-31T00:00:00Z|local-op-0",
			null,
		]);
	});

	it("canary: bulk of source rows reach a fresh peer across multiple Spaces (ruu6.7)", async () => {
		// Cheap regression canary for the codemem-ruu6 bug shape — source has
		// many rows across multiple Spaces, fresh peer should receive almost
		// all of them (modulo any in scopes the peer is not a member of). The
		// original regression had a stark fingerprint: source had ~24k rows,
		// receiver got exactly 295. A "did the bulk transfer?" assertion
		// would have caught it. This test enforces that floor at a small
		// scale so any future protocol drift that silently filters out a
		// whole class of rows trips here, not in dogfood.
		db.prepare(
			"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, created_at) VALUES (?, ?, ?)",
		).run("peer-canary", "fp-canary", new Date().toISOString());
		db.prepare(
			"INSERT INTO replication_cursors (peer_device_id, last_applied_cursor, last_acked_cursor, updated_at) VALUES (?, ?, ?, ?)",
		).run("peer-canary", "2025-12-31T00:00:00Z|local-op-0", null, new Date().toISOString());
		vi.spyOn(syncIdentity, "ensureDeviceIdentity").mockReturnValue([
			"local-device-id",
			"ed25519 AAAA",
		]);
		vi.spyOn(syncAuth, "buildAuthHeaders").mockReturnValue({});
		await grantProvenScopeForSyncPass(db, "alpha", ["peer-canary", "local-device-id"]);
		await grantProvenScopeForSyncPass(db, "beta", ["peer-canary", "local-device-id"]);
		await grantProvenScopeForSyncPass(db, "gamma", ["peer-canary", "local-device-id"]);

		const scopes = ["alpha", "beta", "gamma"] as const;
		const itemsPerScope = 12;
		const expectedTotal = scopes.length * itemsPerScope;

		const statusResponse = {
			fingerprint: "fp-canary",
			protocol_version: "2",
			sync_capability: "scoped",
			sync_reset: {
				generation: 1,
				snapshot_id: "snap-default",
				baseline_cursor: null,
				retained_floor_cursor: null,
			},
			authorized_scopes: scopes.map((scope_id) => ({
				scope_id,
				label: scope_id,
				authority_type: "coordinator",
				membership_epoch: 1,
				sync_reset: {
					scope_id,
					generation: 1,
					snapshot_id: `snap-${scope_id}`,
					baseline_cursor: `2026-01-01T00:00:00Z|baseline-${scope_id}`,
					retained_floor_cursor: null,
				},
			})),
		};
		const defaultOpsResponse = {
			reset_required: false,
			generation: 1,
			snapshot_id: "snap-default",
			baseline_cursor: null,
			retained_floor_cursor: null,
			ops: [],
			next_cursor: null,
			skipped: 0,
		};

		const calls = [statusResponse, defaultOpsResponse] as Record<string, unknown>[];
		for (const scope_id of scopes) {
			calls.push({
				scope_id,
				generation: 1,
				snapshot_id: `snap-${scope_id}`,
				baseline_cursor: `2026-01-01T00:00:00Z|baseline-${scope_id}`,
				retained_floor_cursor: null,
				sync_capability: "scoped",
				items: Array.from({ length: itemsPerScope }, (_, i) => ({
					entity_id: `key:${scope_id}-${i + 1}`,
					op_type: "upsert",
					payload_json: JSON.stringify({
						kind: "discovery",
						title: `${scope_id} item ${i + 1}`,
						body_text: `Body ${scope_id} ${i + 1}`,
						active: 1,
						created_at: "2026-01-01T00:00:00Z",
						updated_at: "2026-01-01T00:00:00Z",
						scope_id,
						visibility: "shared",
					}),
					clock_rev: 1,
					clock_updated_at: "2026-01-01T00:00:00Z",
					clock_device_id: "peer-canary",
				})),
				next_page_token: null,
				has_more: false,
			});
		}

		const spy = vi.spyOn(syncHttpClient, "requestJson");
		for (const [index, call] of calls.entries()) {
			spy.mockResolvedValueOnce([200, call]);
			if (index === 1) spy.mockImplementationOnce(acknowledgeEmptyPush);
		}

		const result = await syncOnce(db, "peer-canary", ["http://127.0.0.1:9090"]);

		expect(result.ok).toBe(true);
		// Bulk-transfer canary: count rows the peer received from the source.
		// The original codemem-ruu6 regression failed this with a 295-row
		// receiver against a multi-Space source. Allow zero tolerance because
		// these are synthetic fixtures; in dogfood the bar is "within
		// tombstone tolerance" per the protocol doc.
		const receivedCount = (
			db
				.prepare(
					"SELECT count(*) AS n FROM memory_items WHERE import_key IS NOT NULL AND scope_id IN ('alpha','beta','gamma')",
				)
				.get() as { n: number }
		).n;
		expect(receivedCount).toBe(expectedTotal);
		// And the per-Space breakdown matches; no Space accidentally got
		// short-changed.
		for (const scope_id of scopes) {
			const perScope = (
				db
					.prepare(
						"SELECT count(*) AS n FROM memory_items WHERE import_key IS NOT NULL AND scope_id = ?",
					)
					.get(scope_id) as { n: number }
			).n;
			expect(perScope).toBe(itemsPerScope);
		}
	});

	it("keeps default-scope and per-scope cursors independent after scoped incremental sync", async () => {
		// Seeds an incremental scoped pass and asserts the per-scope cursor is
		// advanced via `replication_cursors_v2(peer, scope_id)` while the
		// default-scope cursor row stays untouched. Locks in the ruu6.4
		// per-scope cursor isolation guarantee end-to-end.
		db.prepare(
			"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, created_at) VALUES (?, ?, ?)",
		).run("peer-cursor", "fp-cursor", new Date().toISOString());
		// Seed both default-scope and acme-work scope cursors so the function
		// has something to compare against.
		syncReplication.setReplicationCursor(db, "peer-cursor", {
			lastApplied: "2025-12-31T00:00:00Z|default-baseline",
		});
		syncReplication.setReplicationCursor(
			db,
			"peer-cursor",
			{ lastApplied: "2025-12-31T00:00:00Z|acme-baseline" },
			"acme-work",
		);
		vi.spyOn(syncIdentity, "ensureDeviceIdentity").mockReturnValue([
			"local-device-id",
			"ed25519 AAAA",
		]);
		vi.spyOn(syncAuth, "buildDirectPeerAuthHeaders").mockReturnValue({
			"X-Codemem-Recipient": "peer-cursor",
			"X-Codemem-Signature": "v3:test-signature",
		});
		await grantProvenScopeForSyncPass(db, "acme-work", ["peer-cursor", "local-device-id"]);

		const statusResponse = {
			fingerprint: "fp-cursor",
			protocol_version: "2",
			sync_capability: "scoped",
			sync_reset: {
				generation: 1,
				snapshot_id: "snap-default",
				baseline_cursor: null,
				retained_floor_cursor: null,
			},
			authorized_scopes: [
				{
					scope_id: "acme-work",
					authority_type: "coordinator",
					membership_epoch: 1,
					sync_reset: {
						scope_id: "acme-work",
						generation: 1,
						snapshot_id: "snap-acme",
						baseline_cursor: null,
						retained_floor_cursor: null,
					},
				},
			],
		};
		const defaultOpsResponse = {
			reset_required: false,
			generation: 1,
			snapshot_id: "snap-default",
			baseline_cursor: null,
			retained_floor_cursor: null,
			ops: [],
			next_cursor: null,
			skipped: 0,
		};
		const scopedOpsResponse = {
			reset_required: false,
			generation: 1,
			snapshot_id: "snap-acme",
			baseline_cursor: null,
			retained_floor_cursor: null,
			ops: [
				{
					op_id: "acme-op-1",
					entity_type: "memory_item",
					entity_id: "key:acme-incremental",
					op_type: "upsert",
					payload_json: JSON.stringify({
						kind: "discovery",
						title: "Scoped incremental",
						body_text: "Body",
						active: 1,
						created_at: "2026-02-01T00:00:00Z",
						updated_at: "2026-02-01T00:00:00Z",
						scope_id: "acme-work",
						visibility: "shared",
					}),
					clock_rev: 1,
					clock_updated_at: "2026-02-01T00:00:00Z",
					clock_device_id: "peer-cursor",
					device_id: "peer-cursor",
					created_at: "2026-02-01T00:00:00Z",
					scope_id: "acme-work",
				},
			],
			next_cursor: "2026-02-01T00:00:00Z|acme-op-1",
			skipped: 0,
		};
		vi.spyOn(syncHttpClient, "requestJson")
			.mockResolvedValueOnce([200, statusResponse])
			.mockResolvedValueOnce([200, defaultOpsResponse])
			.mockImplementationOnce(acknowledgeEmptyPush)
			.mockResolvedValueOnce([200, scopedOpsResponse]);

		const result = await syncOnce(db, "peer-cursor", ["http://127.0.0.1:9090"]);
		expect(result.ok).toBe(true);
		for (const request of vi.mocked(syncHttpClient.requestJson).mock.calls) {
			expect(request[2]?.headers).toMatchObject({
				"X-Codemem-Recipient": "peer-cursor",
				"X-Codemem-Signature": "v3:test-signature",
			});
		}
		// Default-scope cursor is unchanged: no default-scope ops returned.
		expect(syncReplication.getReplicationCursor(db, "peer-cursor")).toEqual([
			"2025-12-31T00:00:00Z|default-baseline",
			null,
		]);
		// Per-scope cursor advanced to the scoped next_cursor.
		expect(syncReplication.getReplicationCursor(db, "peer-cursor", "acme-work")).toEqual([
			"2026-02-01T00:00:00Z|acme-op-1",
			null,
		]);
	});

	it("clears a stale per-scope cursor after scoped reset_required", async () => {
		db.prepare(
			"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, created_at) VALUES (?, ?, ?)",
		).run("peer-reset", "fp-reset", new Date().toISOString());
		syncReplication.setReplicationCursor(db, "peer-reset", {
			lastApplied: "2025-12-31T00:00:00Z|default-baseline",
		});
		syncReplication.setReplicationCursor(
			db,
			"peer-reset",
			{ lastApplied: "2025-12-31T00:00:00Z|stale-acme" },
			"acme-work",
		);
		vi.spyOn(syncIdentity, "ensureDeviceIdentity").mockReturnValue([
			"local-device-id",
			"ed25519 AAAA",
		]);
		vi.spyOn(syncAuth, "buildAuthHeaders").mockReturnValue({});
		await grantProvenScopeForSyncPass(db, "acme-work", ["peer-reset", "local-device-id"]);

		vi.spyOn(syncHttpClient, "requestJson")
			.mockResolvedValueOnce([
				200,
				{
					fingerprint: "fp-reset",
					protocol_version: "2",
					sync_capability: "scoped",
					sync_reset: {
						generation: 1,
						snapshot_id: "snap-default",
						baseline_cursor: null,
						retained_floor_cursor: null,
					},
					authorized_scopes: [
						{
							scope_id: "acme-work",
							label: "acme-work",
							authority_type: "coordinator",
							membership_epoch: 1,
							sync_reset: {
								scope_id: "acme-work",
								generation: 2,
								snapshot_id: "snap-acme-2",
								baseline_cursor: "2026-01-01T00:00:00Z|baseline-acme",
								retained_floor_cursor: null,
							},
						},
					],
				},
			])
			.mockResolvedValueOnce([
				200,
				{
					reset_required: false,
					generation: 1,
					snapshot_id: "snap-default",
					baseline_cursor: null,
					retained_floor_cursor: null,
					ops: [],
					next_cursor: null,
					skipped: 0,
				},
			])
			.mockImplementationOnce(acknowledgeEmptyPush)
			.mockResolvedValueOnce([
				409,
				{
					reset_required: true,
					reason: "stale_cursor",
					scope_id: "acme-work",
					generation: 2,
					snapshot_id: "snap-acme-2",
					baseline_cursor: "2026-01-01T00:00:00Z|baseline-acme",
					retained_floor_cursor: null,
				},
			]);

		const result = await syncOnce(db, "peer-reset", ["http://127.0.0.1:9090"]);

		expect(result.ok).toBe(false);
		expect(result.perScopeResults?.[0]).toMatchObject({
			scope_id: "acme-work",
			ok: false,
			error: "reset_required:stale_cursor",
			failureCategory: "other",
		});
		expect(result.failureCategory).toBe("other");
		expect(syncReplication.getReplicationCursor(db, "peer-reset", "acme-work")).toEqual([
			null,
			null,
		]);
	});

	it.each(["missing_scope", "stale_epoch", "scope_inactive"] as const)(
		"keeps %s reset_required failures categorized as scope access",
		async (reason) => {
			db.prepare(
				"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, created_at) VALUES (?, ?, ?)",
			).run(`peer-${reason}`, `fp-${reason}`, new Date().toISOString());
			syncReplication.setReplicationCursor(db, `peer-${reason}`, {
				lastApplied: "2025-12-31T00:00:00Z|default-baseline",
			});
			syncReplication.setReplicationCursor(
				db,
				`peer-${reason}`,
				{ lastApplied: "2025-12-31T00:00:00Z|stale-acme" },
				"acme-work",
			);
			vi.spyOn(syncIdentity, "ensureDeviceIdentity").mockReturnValue([
				"local-device-id",
				"ed25519 AAAA",
			]);
			vi.spyOn(syncAuth, "buildAuthHeaders").mockReturnValue({});
			await grantProvenScopeForSyncPass(db, "acme-work", [`peer-${reason}`, "local-device-id"]);

			vi.spyOn(syncHttpClient, "requestJson")
				.mockResolvedValueOnce([
					200,
					{
						fingerprint: `fp-${reason}`,
						protocol_version: "2",
						sync_capability: "scoped",
						sync_reset: {
							generation: 1,
							snapshot_id: "snap-default",
							baseline_cursor: null,
							retained_floor_cursor: null,
						},
						authorized_scopes: [
							{
								scope_id: "acme-work",
								label: "acme-work",
								authority_type: "coordinator",
								membership_epoch: 1,
								sync_reset: {
									scope_id: "acme-work",
									generation: 2,
									snapshot_id: "snap-acme-2",
									baseline_cursor: null,
									retained_floor_cursor: null,
								},
							},
						],
					},
				])
				.mockResolvedValueOnce([
					200,
					{
						reset_required: false,
						generation: 1,
						snapshot_id: "snap-default",
						baseline_cursor: null,
						retained_floor_cursor: null,
						ops: [],
						next_cursor: null,
						skipped: 0,
					},
				])
				.mockImplementationOnce(acknowledgeEmptyPush)
				.mockResolvedValueOnce([
					409,
					{
						reset_required: true,
						reason,
						scope_id: "acme-work",
						generation: 2,
						snapshot_id: "snap-acme-2",
						baseline_cursor: null,
						retained_floor_cursor: null,
					},
				]);

			const result = await syncOnce(db, `peer-${reason}`, ["http://127.0.0.1:9090"]);

			expect(result.ok).toBe(false);
			expect(result.perScopeResults?.[0]).toMatchObject({
				scope_id: "acme-work",
				ok: false,
				error: `reset_required:${reason}`,
				failureCategory: "scope",
			});
			expect(result.failureCategory).toBe("scope");
		},
	);

	it("keeps unsupported-scope reset_required failures categorized as protocol drift", async () => {
		db.prepare(
			"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, created_at) VALUES (?, ?, ?)",
		).run("peer-unsupported-scope", "fp-unsupported-scope", new Date().toISOString());
		syncReplication.setReplicationCursor(db, "peer-unsupported-scope", {
			lastApplied: "2025-12-31T00:00:00Z|default-baseline",
		});
		syncReplication.setReplicationCursor(
			db,
			"peer-unsupported-scope",
			{ lastApplied: "2025-12-31T00:00:00Z|stale-acme" },
			"acme-work",
		);
		vi.spyOn(syncIdentity, "ensureDeviceIdentity").mockReturnValue([
			"local-device-id",
			"ed25519 AAAA",
		]);
		vi.spyOn(syncAuth, "buildAuthHeaders").mockReturnValue({});
		grantScopeForSyncPass(db, "acme-work", ["peer-unsupported-scope", "local-device-id"]);

		vi.spyOn(syncHttpClient, "requestJson")
			.mockResolvedValueOnce([
				200,
				{
					fingerprint: "fp-unsupported-scope",
					protocol_version: "2",
					sync_capability: "scoped",
					sync_reset: {
						generation: 1,
						snapshot_id: "snap-default",
						baseline_cursor: null,
						retained_floor_cursor: null,
					},
					authorized_scopes: [
						{
							scope_id: "acme-work",
							label: "acme-work",
							authority_type: "coordinator",
							membership_epoch: 1,
							sync_reset: {
								scope_id: "acme-work",
								generation: 2,
								snapshot_id: "snap-acme-2",
								baseline_cursor: null,
								retained_floor_cursor: null,
							},
						},
					],
				},
			])
			.mockResolvedValueOnce([
				200,
				{
					reset_required: false,
					generation: 1,
					snapshot_id: "snap-default",
					baseline_cursor: null,
					retained_floor_cursor: null,
					ops: [],
					next_cursor: null,
					skipped: 0,
				},
			])
			.mockImplementationOnce(acknowledgeEmptyPush)
			.mockResolvedValueOnce([
				409,
				{
					reset_required: true,
					reason: "unsupported_scope",
					scope_id: "acme-work",
					generation: 2,
					snapshot_id: "snap-acme-2",
					baseline_cursor: null,
					retained_floor_cursor: null,
				},
			]);

		const result = await syncOnce(db, "peer-unsupported-scope", ["http://127.0.0.1:9090"]);

		expect(result.ok).toBe(false);
		expect(result.perScopeResults?.[0]).toMatchObject({
			scope_id: "acme-work",
			ok: false,
			error: "reset_required:unsupported_scope",
			failureCategory: "other",
		});
		expect(result.failureCategory).toBe("other");
	});

	it("does not re-bootstrap null-baseline scoped bootstraps that already have a marker", async () => {
		db.prepare(
			"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, created_at) VALUES (?, ?, ?)",
		).run("peer-empty-scope", "fp-empty-scope", new Date().toISOString());
		syncReplication.setReplicationCursor(db, "peer-empty-scope", {
			lastApplied: "2025-12-31T00:00:00Z|default",
		});
		syncReplication.setReplicationCursor(
			db,
			"peer-empty-scope",
			{ lastAcked: syncReplication.SCOPED_NULL_BASELINE_BOOTSTRAP_CURSOR_MARKER },
			"empty-work",
		);
		vi.spyOn(syncIdentity, "ensureDeviceIdentity").mockReturnValue([
			"local-device-id",
			"ed25519 AAAA",
		]);
		vi.spyOn(syncAuth, "buildAuthHeaders").mockReturnValue({});
		await grantProvenScopeForSyncPass(db, "empty-work", ["peer-empty-scope", "local-device-id"]);

		const requestSpy = vi
			.spyOn(syncHttpClient, "requestJson")
			.mockResolvedValueOnce([
				200,
				{
					fingerprint: "fp-empty-scope",
					protocol_version: "2",
					sync_capability: "scoped",
					sync_reset: {
						generation: 1,
						snapshot_id: "snap-default",
						baseline_cursor: null,
						retained_floor_cursor: null,
					},
					authorized_scopes: [
						{
							scope_id: "empty-work",
							label: "empty-work",
							authority_type: "coordinator",
							membership_epoch: 1,
							sync_reset: {
								scope_id: "empty-work",
								generation: 1,
								snapshot_id: "snap-empty",
								baseline_cursor: null,
								retained_floor_cursor: null,
							},
						},
					],
				},
			])
			.mockResolvedValueOnce([
				200,
				{
					reset_required: false,
					generation: 1,
					snapshot_id: "snap-default",
					baseline_cursor: null,
					retained_floor_cursor: null,
					ops: [],
					next_cursor: null,
					skipped: 0,
				},
			])
			.mockImplementationOnce(acknowledgeEmptyPush)
			.mockResolvedValueOnce([
				200,
				{
					reset_required: false,
					generation: 1,
					snapshot_id: "snap-empty",
					baseline_cursor: null,
					retained_floor_cursor: null,
					ops: [],
					next_cursor: null,
					skipped: 0,
				},
			]);

		const result = await syncOnce(db, "peer-empty-scope", ["http://127.0.0.1:9090"]);

		expect(result.ok).toBe(true);
		expect(result.perScopeResults?.[0]).toMatchObject({
			bootstrapped: true,
			ok: true,
			scope_id: "empty-work",
		});
		const requestedUrls = requestSpy.mock.calls.map(([method, url]) => `${method} ${url}`);
		expect(requestedUrls.some((entry) => entry.includes("/v1/snapshot"))).toBe(false);
		expect(
			requestedUrls.some(
				(entry) => entry.includes("/v1/ops?") && entry.includes("scope_id=empty-work"),
			),
		).toBe(true);
	});

	it("re-bootstraps marked empty scopes when the peer advertises a baseline", async () => {
		db.prepare(
			"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, created_at) VALUES (?, ?, ?)",
		).run("peer-empty-baseline", "fp-empty-baseline", new Date().toISOString());
		syncReplication.setReplicationCursor(db, "peer-empty-baseline", {
			lastApplied: "2025-12-31T00:00:00Z|default",
		});
		syncReplication.setReplicationCursor(
			db,
			"peer-empty-baseline",
			{ lastAcked: syncReplication.SCOPED_NULL_BASELINE_BOOTSTRAP_CURSOR_MARKER },
			"empty-work",
		);
		vi.spyOn(syncIdentity, "ensureDeviceIdentity").mockReturnValue([
			"local-device-id",
			"ed25519 AAAA",
		]);
		vi.spyOn(syncAuth, "buildAuthHeaders").mockReturnValue({});
		await grantProvenScopeForSyncPass(db, "empty-work", ["peer-empty-baseline", "local-device-id"]);

		vi.spyOn(syncHttpClient, "requestJson")
			.mockResolvedValueOnce([
				200,
				{
					fingerprint: "fp-empty-baseline",
					protocol_version: "2",
					sync_capability: "scoped",
					sync_reset: {
						generation: 1,
						snapshot_id: "snap-default",
						baseline_cursor: null,
						retained_floor_cursor: null,
					},
					authorized_scopes: [
						{
							scope_id: "empty-work",
							label: "empty-work",
							authority_type: "coordinator",
							membership_epoch: 1,
							sync_reset: {
								scope_id: "empty-work",
								generation: 2,
								snapshot_id: "snap-empty-2",
								baseline_cursor: "2026-01-02T00:00:00Z|baseline-empty",
								retained_floor_cursor: null,
							},
						},
					],
				},
			])
			.mockResolvedValueOnce([
				200,
				{
					reset_required: false,
					generation: 1,
					snapshot_id: "snap-default",
					baseline_cursor: null,
					retained_floor_cursor: null,
					ops: [],
					next_cursor: null,
					skipped: 0,
				},
			])
			.mockImplementationOnce(acknowledgeEmptyPush);
		vi.spyOn(syncBootstrap, "fetchAllSnapshotPages").mockResolvedValue({
			items: [],
			generation: 2,
			snapshot_id: "snap-empty-2",
			baseline_cursor: "2026-01-02T00:00:00Z|baseline-empty",
		});
		vi.spyOn(syncBootstrap, "applyBootstrapSnapshot").mockReturnValue({
			ok: true,
			applied: 0,
			deleted: 0,
		});

		const result = await syncOnce(db, "peer-empty-baseline", ["http://127.0.0.1:9090"]);

		expect(result.ok).toBe(true);
		expect(result.perScopeResults?.[0]).toMatchObject({
			bootstrapped: true,
			ok: true,
			scope_id: "empty-work",
		});
		expect(syncBootstrap.fetchAllSnapshotPages).toHaveBeenCalledOnce();
		expect(syncBootstrap.fetchAllSnapshotPages).toHaveBeenCalledWith(
			"http://127.0.0.1:9090",
			expect.objectContaining({
				baseline_cursor: "2026-01-02T00:00:00Z|baseline-empty",
				scope_id: "empty-work",
			}),
			"local-device-id",
			expect.objectContaining({ pageSize: 2000, recipientId: "peer-empty-baseline" }),
		);
	});

	it("classifies inbound membership rejections as scope failures", async () => {
		db.prepare(
			"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, created_at) VALUES (?, ?, ?)",
		).run("peer-rejected-scope", "fp-rejected-scope", new Date().toISOString());
		db.prepare(
			"INSERT INTO replication_cursors (peer_device_id, last_applied_cursor, last_acked_cursor, updated_at) VALUES (?, ?, ?, ?)",
		).run("peer-rejected-scope", "2025-12-31T00:00:00Z|local-op-0", null, new Date().toISOString());
		vi.spyOn(syncIdentity, "ensureDeviceIdentity").mockReturnValue([
			"local-device-id",
			"ed25519 AAAA",
		]);
		vi.spyOn(syncAuth, "buildAuthHeaders").mockReturnValue({});

		vi.spyOn(syncHttpClient, "requestJson")
			.mockResolvedValueOnce([
				200,
				{
					fingerprint: "fp-rejected-scope",
					protocol_version: "2",
					sync_capability: "scoped",
					sync_reset: {
						generation: 1,
						snapshot_id: "snap-default",
						baseline_cursor: null,
						retained_floor_cursor: null,
					},
					authorized_scopes: [],
				},
			])
			.mockResolvedValueOnce([
				200,
				{
					reset_required: false,
					generation: 1,
					snapshot_id: "snap-default",
					baseline_cursor: null,
					retained_floor_cursor: null,
					ops: [
						{
							op_id: "rejected-scope-op",
							entity_type: "memory_item",
							entity_id: "key:rejected-scope",
							op_type: "upsert",
							payload_json: JSON.stringify({
								kind: "discovery",
								title: "Rejected scoped title",
								body_text: "Rejected scoped body",
								active: 1,
								created_at: "2026-01-01T00:00:00Z",
								updated_at: "2026-01-01T00:00:00Z",
								scope_id: "ungranted-scope",
							}),
							clock_rev: 1,
							clock_updated_at: "2026-01-01T00:00:00Z",
							clock_device_id: "peer-rejected-scope",
							device_id: "peer-rejected-scope",
							created_at: "2026-01-01T00:00:00Z",
							scope_id: "ungranted-scope",
						},
					],
					next_cursor: "2026-01-01T00:00:00Z|rejected-scope-op",
					skipped: 0,
				},
			]);

		const result = await syncOnce(db, "peer-rejected-scope", ["http://127.0.0.1:9090"]);

		expect(result.ok).toBe(false);
		expect(result.error).toContain("inbound scope rejected");
		expect(result.failureCategory).toBe("scope");
		expect(syncReplication.getReplicationCursor(db, "peer-rejected-scope")[0]).toBe(
			"2025-12-31T00:00:00Z|local-op-0",
		);
	});

	it("rejects pulled ops that spoof the local device without advancing cursor", async () => {
		db.prepare(
			"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, created_at) VALUES (?, ?, ?)",
		).run("peer-1", "abc123", new Date().toISOString());
		db.prepare(
			"INSERT INTO replication_cursors (peer_device_id, last_applied_cursor, last_acked_cursor, updated_at) VALUES (?, ?, ?, ?)",
		).run("peer-1", "2025-12-31T00:00:00Z|local-op-0", null, new Date().toISOString());
		vi.spyOn(syncIdentity, "ensureDeviceIdentity").mockReturnValue([
			"local-device-id",
			"ed25519 AAAA",
		]);
		vi.spyOn(syncAuth, "buildAuthHeaders").mockReturnValue({});
		await grantProvenScopeForSyncPass(db, "acme-work", ["peer-1", "local-device-id"]);

		vi.spyOn(syncHttpClient, "requestJson")
			.mockResolvedValueOnce([
				200,
				{
					fingerprint: "abc123",
					protocol_version: "2",
					sync_capability: "enforcing",
					sync_reset: {
						generation: 1,
						snapshot_id: "snap-1",
						baseline_cursor: null,
						retained_floor_cursor: null,
					},
				},
			])
			.mockResolvedValueOnce([
				200,
				{
					reset_required: false,
					generation: 1,
					snapshot_id: "snap-1",
					baseline_cursor: null,
					retained_floor_cursor: null,
					ops: [
						{
							op_id: "spoof-local-op",
							entity_type: "memory_item",
							entity_id: "key:spoof-local",
							op_type: "upsert",
							payload_json: JSON.stringify({
								kind: "discovery",
								title: "Spoofed title",
								body_text: "Spoofed body",
								scope_id: "acme-work",
							}),
							clock_rev: 1,
							clock_updated_at: "2026-01-01T00:00:00Z",
							clock_device_id: "peer-1",
							device_id: "local-device-id",
							created_at: "2026-01-01T00:00:00Z",
							scope_id: "acme-work",
						},
					],
					next_cursor: "2026-01-01T00:00:00Z|spoof-local-op",
					skipped: 0,
				},
			]);

		const result = await syncOnce(db, "peer-1", ["http://127.0.0.1:9090"]);

		expect(result.ok).toBe(false);
		expect(result.error).toContain("inbound op device mismatch:spoof-local-op");
		expect(syncReplication.getReplicationCursor(db, "peer-1")[0]).toBe(
			"2025-12-31T00:00:00Z|local-op-0",
		);
		expect(
			db.prepare("SELECT 1 FROM memory_items WHERE import_key = ?").get("key:spoof-local"),
		).toBeUndefined();
		expect(
			db.prepare("SELECT reason FROM sync_scope_rejections WHERE op_id = ?").get("spoof-local-op"),
		).toBeUndefined();
	});

	it("rejects spoofed local-device ops from unsupported peers without advancing cursor", async () => {
		db.prepare(
			"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, created_at) VALUES (?, ?, ?)",
		).run("peer-legacy", "legacy-fp", new Date().toISOString());
		db.prepare(
			"INSERT INTO replication_cursors (peer_device_id, last_applied_cursor, last_acked_cursor, updated_at) VALUES (?, ?, ?, ?)",
		).run("peer-legacy", "2025-12-31T00:00:00Z|local-op-0", null, new Date().toISOString());
		vi.spyOn(syncIdentity, "ensureDeviceIdentity").mockReturnValue([
			"local-device-id",
			"ed25519 AAAA",
		]);
		vi.spyOn(syncAuth, "buildAuthHeaders").mockReturnValue({});
		vi.spyOn(syncHttpClient, "requestJson")
			.mockResolvedValueOnce([
				200,
				{
					fingerprint: "legacy-fp",
					protocol_version: "2",
					sync_reset: {
						generation: 1,
						snapshot_id: "snap-legacy",
						baseline_cursor: null,
						retained_floor_cursor: null,
					},
				},
			])
			.mockResolvedValueOnce([
				200,
				{
					reset_required: false,
					generation: 1,
					snapshot_id: "snap-legacy",
					baseline_cursor: null,
					retained_floor_cursor: null,
					ops: [
						{
							op_id: "legacy-spoof-local-op",
							entity_type: "memory_item",
							entity_id: "legacy-spoof-key",
							op_type: "upsert",
							payload_json: JSON.stringify({
								body_text: "Spoofed legacy body",
								created_at: "2026-01-01T00:00:00Z",
								kind: "discovery",
								title: "Spoofed legacy title",
								updated_at: "2026-01-01T00:00:00Z",
								visibility: "shared",
							}),
							clock_rev: 1,
							clock_updated_at: "2026-01-01T00:00:00Z",
							clock_device_id: "peer-legacy",
							device_id: "local-device-id",
							created_at: "2026-01-01T00:00:00Z",
						},
					],
					next_cursor: "2026-01-01T00:00:00Z|legacy-spoof-local-op",
					skipped: 0,
				},
			]);

		const result = await syncOnce(db, "peer-legacy", ["http://127.0.0.1:9090"]);

		expect(result.ok).toBe(false);
		expect(result.error).toContain("inbound op device mismatch:legacy-spoof-local-op");
		expect(syncReplication.getReplicationCursor(db, "peer-legacy")[0]).toBe(
			"2025-12-31T00:00:00Z|local-op-0",
		);
		expect(
			db.prepare("SELECT 1 FROM memory_items WHERE import_key = ?").get("legacy-spoof-key"),
		).toBeUndefined();
	});

	it("treats missing peer capability as unsupported while preserving explicitly scoped transport", async () => {
		db.prepare(
			"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, created_at) VALUES (?, ?, ?)",
		).run("peer-legacy", "legacy-fp", new Date().toISOString());
		db.prepare(
			"INSERT INTO replication_cursors (peer_device_id, last_applied_cursor, last_acked_cursor, updated_at) VALUES (?, ?, ?, ?)",
		).run("peer-legacy", "2025-12-31T00:00:00Z|local-op-0", null, new Date().toISOString());
		vi.spyOn(syncIdentity, "ensureDeviceIdentity").mockReturnValue([
			"local-device-id",
			"ed25519 AAAA",
		]);
		vi.spyOn(syncAuth, "buildAuthHeaders").mockReturnValue({});
		await grantProvenScopeForSyncPass(db, "acme-work", ["peer-legacy", "local-device-id"]);
		vi.spyOn(syncHttpClient, "requestJson")
			.mockResolvedValueOnce([
				200,
				{
					fingerprint: "legacy-fp",
					protocol_version: "2",
					sync_reset: {
						generation: 1,
						snapshot_id: "snap-legacy",
						baseline_cursor: null,
						retained_floor_cursor: null,
					},
				},
			])
			.mockResolvedValueOnce([
				200,
				{
					reset_required: false,
					generation: 1,
					snapshot_id: "snap-legacy",
					baseline_cursor: null,
					retained_floor_cursor: null,
					ops: [
						{
							op_id: "legacy-op-1",
							entity_type: "memory_item",
							entity_id: "legacy-key-1",
							op_type: "upsert",
							payload_json: JSON.stringify({
								active: 1,
								body_text: "Legacy body",
								created_at: "2026-01-01T00:00:00Z",
								kind: "discovery",
								scope_id: "acme-work",
								title: "Legacy title",
								updated_at: "2026-01-01T00:00:00Z",
								visibility: "shared",
							}),
							clock_rev: 1,
							clock_updated_at: "2026-01-01T00:00:00Z",
							clock_device_id: "peer-legacy",
							device_id: "peer-legacy",
							created_at: "2026-01-01T00:00:00Z",
							scope_id: "acme-work",
						},
					],
					next_cursor: "2026-01-01T00:00:00Z|legacy-op-1",
					skipped: 0,
				},
			])
			.mockImplementationOnce(acknowledgeEmptyPush);

		const result = await syncOnce(db, "peer-legacy", ["http://127.0.0.1:9090"]);

		expect(result.ok).toBe(true);
		expect(result.opsIn).toBe(1);
		expect(syncReplication.getReplicationCursor(db, "peer-legacy")[0]).toBe(
			"2026-01-01T00:00:00Z|legacy-op-1",
		);
		expect(
			db
				.prepare("SELECT title, scope_id FROM memory_items WHERE import_key = ?")
				.get("legacy-key-1"),
		).toMatchObject({ title: "Legacy title", scope_id: "acme-work" });
		expect(db.prepare("SELECT count(*) AS count FROM sync_scope_rejections").get()).toMatchObject({
			count: 0,
		});
		const attempt = db
			.prepare(
				`SELECT local_sync_capability, peer_sync_capability, negotiated_sync_capability
				   FROM sync_attempts
				  WHERE peer_device_id = ?
				  ORDER BY id DESC
				  LIMIT 1`,
			)
			.get("peer-legacy") as Record<string, unknown>;
		expect(attempt).toMatchObject({
			local_sync_capability: "scoped",
			peer_sync_capability: "unsupported",
			negotiated_sync_capability: "unsupported",
		});
	});

	it("falls back to immediate vector maintenance when durable queueing throws", async () => {
		db.prepare(
			"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, created_at) VALUES (?, ?, ?)",
		).run("peer-1", "abc123", new Date().toISOString());
		db.prepare(
			"INSERT INTO replication_cursors (peer_device_id, last_applied_cursor, last_acked_cursor, updated_at) VALUES (?, ?, ?, ?)",
		).run("peer-1", "2025-12-31T00:00:00Z|local-op-0", null, new Date().toISOString());
		vi.spyOn(syncIdentity, "ensureDeviceIdentity").mockReturnValue([
			"local-device-id",
			"ed25519 AAAA",
		]);
		vi.spyOn(syncAuth, "buildAuthHeaders").mockReturnValue({});
		vi.spyOn(vectorMigration, "queueVectorBackfillForIncrementalSync").mockImplementation(() => {
			throw new Error("queue write failed");
		});
		await grantProvenScopeForSyncPass(db, "acme-work", ["peer-1", "local-device-id"]);
		const fallbackSpy = vi
			.spyOn(vectors, "bestEffortMaintainVectorsForSyncFallback")
			.mockResolvedValue({ deleted: 0, inserted: 1, errors: [] });

		vi.spyOn(syncHttpClient, "requestJson")
			.mockResolvedValueOnce([
				200,
				{
					fingerprint: "abc123",
					protocol_version: "2",
					sync_reset: {
						generation: 1,
						snapshot_id: "snap-1",
						baseline_cursor: null,
						retained_floor_cursor: null,
					},
				},
			])
			.mockResolvedValueOnce([
				200,
				{
					reset_required: false,
					generation: 1,
					snapshot_id: "snap-1",
					baseline_cursor: null,
					retained_floor_cursor: null,
					ops: [
						{
							op_id: "remote-op-fallback",
							entity_type: "memory_item",
							entity_id: "key:sync-pass-fallback",
							op_type: "upsert",
							payload_json: JSON.stringify({
								kind: "discovery",
								title: "Remote title",
								body_text: "Remote body",
								active: 1,
								created_at: "2026-01-01T00:00:00Z",
								scope_id: "acme-work",
								updated_at: "2026-01-01T00:00:00Z",
							}),
							clock_rev: 1,
							clock_updated_at: "2026-01-01T00:00:00Z",
							clock_device_id: "peer-1",
							device_id: "peer-1",
							created_at: "2026-01-01T00:00:00Z",
							scope_id: "acme-work",
						},
					],
					next_cursor: "2026-01-01T00:00:00Z|remote-op-fallback",
					skipped: 0,
				},
			])
			.mockImplementationOnce(acknowledgeEmptyPush);

		const result = await syncOnce(db, "peer-1", ["http://127.0.0.1:9090"]);

		if (!result.ok) {
			throw new Error(`syncOnce failed: ${result.error ?? "unknown error"}`);
		}
		expect(result.ok).toBe(true);
		expect(fallbackSpy).toHaveBeenCalledWith(
			db,
			expect.objectContaining({ upsertMemoryIds: [expect.any(Number)], deleteMemoryIds: [] }),
		);
	});

	it("promotes the working address after falling back from an unreachable candidate", async () => {
		db.prepare(
			"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, addresses_json, created_at) VALUES (?, ?, ?, ?)",
		).run(
			"peer-1",
			"abc123",
			JSON.stringify(["http://10.0.0.9:9090", "http://100.64.0.5:9090"]),
			new Date().toISOString(),
		);
		db.prepare(
			"INSERT INTO replication_cursors (peer_device_id, last_applied_cursor, last_acked_cursor, updated_at) VALUES (?, ?, ?, ?)",
		).run("peer-1", "2025-12-31T00:00:00Z|local-op-0", null, new Date().toISOString());
		vi.spyOn(syncIdentity, "ensureDeviceIdentity").mockReturnValue([
			"local-device-id",
			"ed25519 AAAA",
		]);
		vi.spyOn(syncAuth, "buildAuthHeaders").mockReturnValue({});

		vi.spyOn(syncHttpClient, "requestJson")
			.mockRejectedValueOnce(new Error("network is unreachable"))
			.mockResolvedValueOnce([
				200,
				{
					fingerprint: "abc123",
					protocol_version: "2",
					sync_reset: {
						generation: 1,
						snapshot_id: "snap-1",
						baseline_cursor: null,
						retained_floor_cursor: null,
					},
				},
			])
			.mockResolvedValueOnce([
				200,
				{
					reset_required: false,
					generation: 1,
					snapshot_id: "snap-1",
					baseline_cursor: null,
					retained_floor_cursor: null,
					ops: [],
					next_cursor: null,
					skipped: 0,
				},
			])
			.mockImplementationOnce(acknowledgeEmptyPush);

		const result = await syncOnce(db, "peer-1", ["http://10.0.0.9:9090", "http://100.64.0.5:9090"]);

		if (!result.ok) {
			throw new Error(`syncOnce failed: ${result.error ?? "unknown error"}`);
		}
		expect(result.address).toBe("http://100.64.0.5:9090");
		const row = db
			.prepare("SELECT addresses_json FROM sync_peers WHERE peer_device_id = ?")
			.get("peer-1") as { addresses_json: string };
		expect(JSON.parse(row.addresses_json)).toEqual([
			"http://100.64.0.5:9090",
			"http://10.0.0.9:9090",
		]);
	});
});

describe("a scoped merge across passes", () => {
	let db: InstanceType<typeof Database>;

	beforeEach(() => {
		db = new Database(":memory:");
		initTestSchema(db);
		addSyncTables(db);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		db.close();
	});

	it("resumes a scoped merge from its last applied page when a pass ends partway", async () => {
		const exchange = await arrangeScopedMerge(db);
		const [existing, missing, stale] = scopedMergeItems();
		const page = vi.spyOn(syncBootstrap, "fetchSnapshotPage");
		const vectorQueue = vi.spyOn(vectorMigration, "queueVectorBackfillForSyncBootstrap");
		page.mockResolvedValueOnce({ items: [existing, missing], nextPageToken: "page-2" });
		page.mockRejectedValueOnce(new Error("Peer HTTP exchange deadline exceeded"));

		expect((await syncOnce(db, "peer-scoped-merge", ["http://127.0.0.1:9090"])).ok).toBe(false);
		// The first page stays applied, and the cursor waits for the last page.
		expect(
			db.prepare("SELECT title FROM memory_items WHERE import_key = ?").get("missing-key"),
		).toMatchObject({ title: "Missing scoped memory" });
		expect(
			syncReplication.getReplicationCursor(db, "peer-scoped-merge", "acme-work")[0],
		).toBeNull();

		page.mockResolvedValueOnce({ items: [stale], nextPageToken: null });
		exchange.again();
		expect((await syncOnce(db, "peer-scoped-merge", ["http://127.0.0.1:9090"])).ok).toBe(true);

		expect(page.mock.calls.map((call) => call[4])).toEqual([null, "page-2", "page-2"]);
		expect(
			db.prepare("SELECT title FROM memory_items WHERE import_key = ?").get("stale-key"),
		).toMatchObject({ title: "Updated scoped memory" });
		expect(syncReplication.getReplicationCursor(db, "peer-scoped-merge", "acme-work")).toEqual([
			null,
			syncReplication.SCOPED_NULL_BASELINE_BOOTSTRAP_CURSOR_MARKER,
		]);
		// Queuing restarts the vector scan, so only the last page queues it, for every page's rows.
		expect(vectorQueue.mock.calls).toEqual([[db, { embeddableTotal: null }]]);
	});
});

describe("syncPassPreflight", () => {
	let db: InstanceType<typeof Database>;

	beforeEach(() => {
		db = new Database(":memory:");
		initTestSchema(db);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		db.close();
	});

	it("does not run retention pruning in sync preflight", () => {
		const pruneSpy = vi.spyOn(syncReplication, "pruneReplicationOps");

		syncPassPreflight(db);

		expect(pruneSpy).not.toHaveBeenCalled();
	});
});

// ---------------------------------------------------------------------------
// isConnectivityError
// ---------------------------------------------------------------------------

describe("isConnectivityError", () => {
	it("detects connection refused", () => {
		expect(isConnectivityError("Connection refused")).toBe(true);
	});

	it("detects timeout", () => {
		expect(isConnectivityError("request timed out")).toBe(true);
	});

	it("returns false for auth errors", () => {
		expect(isConnectivityError("peer fingerprint mismatch")).toBe(false);
	});

	it("returns false for null", () => {
		expect(isConnectivityError(null)).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// peerBackoffSeconds
// ---------------------------------------------------------------------------

describe("peerBackoffSeconds", () => {
	it("returns 0 for 0 or 1 failures", () => {
		expect(peerBackoffSeconds(0)).toBe(0);
		expect(peerBackoffSeconds(1)).toBe(0);
	});

	it("returns base backoff with jitter for 2 failures", () => {
		// Base = 120s, jitter range = [60, 120)
		const result = peerBackoffSeconds(2);
		expect(result).toBeGreaterThanOrEqual(60);
		expect(result).toBeLessThanOrEqual(120);
	});

	it("doubles base for 3 failures (with jitter)", () => {
		// Base = 240s, jitter range = [120, 240)
		const result = peerBackoffSeconds(3);
		expect(result).toBeGreaterThanOrEqual(120);
		expect(result).toBeLessThanOrEqual(240);
	});

	it("caps at max backoff (with jitter)", () => {
		// Max = 1800s, jitter range = [900, 1800)
		const result = peerBackoffSeconds(20);
		expect(result).toBeGreaterThanOrEqual(900);
		expect(result).toBeLessThanOrEqual(1800);
	});
});

// ---------------------------------------------------------------------------
// consecutiveConnectivityFailures
// ---------------------------------------------------------------------------

describe("consecutiveConnectivityFailures", () => {
	let db: InstanceType<typeof Database>;

	beforeEach(() => {
		db = new Database(":memory:");
		initTestSchema(db);
		addSyncTables(db);
	});

	afterEach(() => {
		db.close();
	});

	it("returns 0 when no attempts exist", () => {
		expect(consecutiveConnectivityFailures(db, "peer-1")).toBe(0);
	});

	it("counts consecutive connectivity failures", () => {
		const now = new Date();
		for (let i = 0; i < 3; i++) {
			const ts = new Date(now.getTime() + i * 1000).toISOString();
			db.prepare(
				"INSERT INTO sync_attempts (peer_device_id, started_at, ok, ops_in, ops_out, error) VALUES (?, ?, 0, 0, 0, ?)",
			).run("peer-1", ts, "Connection refused");
		}
		expect(consecutiveConnectivityFailures(db, "peer-1")).toBe(3);
	});

	it("stops counting at a success", () => {
		const now = new Date();
		// Old failure
		db.prepare(
			"INSERT INTO sync_attempts (peer_device_id, started_at, ok, ops_in, ops_out, error) VALUES (?, ?, 0, 0, 0, ?)",
		).run("peer-1", new Date(now.getTime()).toISOString(), "Connection refused");
		// Success
		db.prepare(
			"INSERT INTO sync_attempts (peer_device_id, started_at, ok, ops_in, ops_out) VALUES (?, ?, 1, 0, 0)",
		).run("peer-1", new Date(now.getTime() + 1000).toISOString());
		// New failure
		db.prepare(
			"INSERT INTO sync_attempts (peer_device_id, started_at, ok, ops_in, ops_out, error) VALUES (?, ?, 0, 0, 0, ?)",
		).run("peer-1", new Date(now.getTime() + 2000).toISOString(), "Connection refused");

		expect(consecutiveConnectivityFailures(db, "peer-1")).toBe(1);
	});

	it("stops counting at a non-connectivity error", () => {
		const now = new Date();
		db.prepare(
			"INSERT INTO sync_attempts (peer_device_id, started_at, ok, ops_in, ops_out, error) VALUES (?, ?, 0, 0, 0, ?)",
		).run("peer-1", new Date(now.getTime()).toISOString(), "peer fingerprint mismatch");
		db.prepare(
			"INSERT INTO sync_attempts (peer_device_id, started_at, ok, ops_in, ops_out, error) VALUES (?, ?, 0, 0, 0, ?)",
		).run("peer-1", new Date(now.getTime() + 1000).toISOString(), "Connection refused");

		// Most recent is connectivity, but the one before is not
		expect(consecutiveConnectivityFailures(db, "peer-1")).toBe(1);
	});
});

// ---------------------------------------------------------------------------
// shouldSkipOfflinePeer
// ---------------------------------------------------------------------------

describe("shouldSkipOfflinePeer", () => {
	let db: InstanceType<typeof Database>;

	beforeEach(() => {
		db = new Database(":memory:");
		initTestSchema(db);
		addSyncTables(db);
	});

	afterEach(() => {
		db.close();
	});

	it("returns false when fewer than 2 failures", () => {
		expect(shouldSkipOfflinePeer(db, "peer-1")).toBe(false);
	});

	it("returns true when recent consecutive failures within backoff", () => {
		const now = new Date();
		// Insert 3 consecutive connectivity failures, all very recent
		for (let i = 0; i < 3; i++) {
			const ts = new Date(now.getTime() - (2 - i) * 1000).toISOString();
			db.prepare(
				"INSERT INTO sync_attempts (peer_device_id, started_at, ok, ops_in, ops_out, error) VALUES (?, ?, 0, 0, 0, ?)",
			).run("peer-1", ts, "Connection refused");
		}
		expect(shouldSkipOfflinePeer(db, "peer-1")).toBe(true);
	});

	it("returns false when backoff period has elapsed", () => {
		// Insert 2 failures from long ago (> 2 min backoff)
		const longAgo = new Date(Date.now() - 300_000);
		for (let i = 0; i < 2; i++) {
			const ts = new Date(longAgo.getTime() + i * 1000).toISOString();
			db.prepare(
				"INSERT INTO sync_attempts (peer_device_id, started_at, ok, ops_in, ops_out, error) VALUES (?, ?, 0, 0, 0, ?)",
			).run("peer-1", ts, "Connection refused");
		}
		expect(shouldSkipOfflinePeer(db, "peer-1")).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// syncOnce — auto-bootstrap path
// ---------------------------------------------------------------------------

describe("syncOnce auto-bootstrap", () => {
	let db: InstanceType<typeof Database>;
	const peerDeviceId = "peer-bootstrap-1";
	const address = "http://127.0.0.1:9999";
	const fingerprint = "test-fingerprint-abc";

	function seedPeer(opts?: { withCursor?: boolean; withSharedMemory?: boolean }) {
		db.prepare(
			"INSERT INTO sync_peers (peer_device_id, name, pinned_fingerprint, addresses_json, created_at) VALUES (?, ?, ?, ?, ?)",
		).run(
			peerDeviceId,
			"test-peer",
			fingerprint,
			JSON.stringify([address]),
			new Date().toISOString(),
		);

		// Seed device identity
		db.prepare(
			"INSERT OR REPLACE INTO device_state (key, value) VALUES ('device_id', 'local-device-id')",
		).run();

		if (opts?.withCursor) {
			db.prepare(
				"INSERT INTO replication_cursors (peer_device_id, last_applied_cursor, last_acked_cursor, updated_at) VALUES (?, ?, ?, ?)",
			).run(
				peerDeviceId,
				"2026-01-01T00:00:00Z|op-1",
				"2026-01-01T00:00:00Z|op-1",
				new Date().toISOString(),
			);
		}

		if (opts?.withSharedMemory) {
			const sessionId = db
				.prepare("INSERT INTO sessions (started_at, user, tool_version) VALUES (?, ?, ?)")
				.run(new Date().toISOString(), "test", "test").lastInsertRowid;
			db.prepare(
				"INSERT INTO memory_items (session_id, kind, title, body_text, import_key, visibility, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
			).run(
				Number(sessionId),
				"discovery",
				"existing",
				"existing shared memory",
				"existing-key-1",
				"shared",
				new Date().toISOString(),
				new Date().toISOString(),
			);
		}
	}

	// Mock the status endpoint and bootstrap functions
	const statusPayload = {
		fingerprint,
		protocol_version: "2",
		sync_reset: {
			generation: 1,
			snapshot_id: "snap-1",
			baseline_cursor: "2026-01-01T00:00:00Z|base",
			retained_floor_cursor: null,
		},
	};

	beforeEach(() => {
		db = new Database(":memory:");
		initTestSchema(db);
		addSyncTables(db);
		// Add replication_cursors table used by getReplicationCursor
		db.exec(`
			CREATE TABLE IF NOT EXISTS replication_cursors (
				peer_device_id TEXT PRIMARY KEY,
				last_applied_cursor TEXT,
				last_acked_cursor TEXT
			);
			CREATE TABLE IF NOT EXISTS device_state (
				key TEXT PRIMARY KEY,
				value TEXT
			);
		`);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		db.close();
	});

	it("triggers bootstrap for empty local state with no cursor", async () => {
		seedPeer();
		vi.spyOn(syncIdentity, "ensureDeviceIdentity").mockReturnValue([
			"local-device-id",
			"ed25519 AAAA",
		]);
		await grantProvenScopeForSyncPass(db, "acme-work", [peerDeviceId, "local-device-id"]);

		vi.spyOn(syncHttpClient, "requestJson").mockResolvedValue([
			200,
			{
				...statusPayload,
				sync_reset: { ...statusPayload.sync_reset, scope_id: "acme-work" },
			},
		]);
		vi.spyOn(syncBootstrap, "fetchAllSnapshotPages").mockResolvedValue({
			items: [],
			generation: 1,
			snapshot_id: "snap-1",
			baseline_cursor: "2026-01-01T00:00:00Z|base",
		});
		vi.spyOn(syncBootstrap, "applyBootstrapSnapshot").mockReturnValue({
			ok: true,
			applied: 42,
			deleted: 0,
		});

		const result = await syncOnce(db, peerDeviceId, [address]);

		expect(result.ok).toBe(true);
		expect(result.opsIn).toBe(42);
		expect(syncBootstrap.fetchAllSnapshotPages).toHaveBeenCalledOnce();
		expect(syncBootstrap.applyBootstrapSnapshot).toHaveBeenCalledOnce();

		// Verify the elevated page size was used
		const fetchCall = vi.mocked(syncBootstrap.fetchAllSnapshotPages).mock.calls[0];
		expect(fetchCall?.[1]).toMatchObject({ scope_id: "acme-work" });
		expect(fetchCall?.[3]?.recipientId).toBe(peerDeviceId);
		expect(fetchCall?.[3]?.pageSize).toBe(2000);
	});

	it("cleans remote-origin local-only rows before initial bootstrap exchange", async () => {
		seedPeer();
		const sessionId = Number(
			db
				.prepare("INSERT INTO sessions (started_at, user, tool_version) VALUES (?, ?, ?)")
				.run("2026-01-01T00:00:00Z", "test", "test").lastInsertRowid,
		);
		const leakedMemoryId = Number(
			db
				.prepare(
					`INSERT INTO memory_items(
						session_id, kind, title, body_text, import_key, visibility,
						origin_device_id, scope_id, created_at, updated_at
					 ) VALUES (?, 'discovery', 'leaked', 'remote local-only memory', ?, 'shared', ?, NULL, ?, ?)`,
				)
				.run(
					sessionId,
					"leaked-local-only",
					peerDeviceId,
					"2026-01-01T00:00:00Z",
					"2026-01-01T00:00:00Z",
				).lastInsertRowid,
		);
		vi.spyOn(syncIdentity, "ensureDeviceIdentity").mockReturnValue([
			"local-device-id",
			"ed25519 AAAA",
		]);
		await grantProvenScopeForSyncPass(db, "acme-work", [peerDeviceId, "local-device-id"]);
		vi.spyOn(syncHttpClient, "requestJson").mockResolvedValue([
			200,
			{
				...statusPayload,
				sync_reset: { ...statusPayload.sync_reset, scope_id: "acme-work" },
			},
		]);
		vi.spyOn(syncBootstrap, "fetchAllSnapshotPages").mockImplementation(async () => {
			expect(
				db.prepare("SELECT 1 FROM memory_items WHERE id = ?").get(leakedMemoryId),
			).toBeUndefined();
			return {
				items: [],
				generation: 1,
				snapshot_id: "snap-1",
				baseline_cursor: "2026-01-01T00:00:00Z|base",
			};
		});
		vi.spyOn(syncBootstrap, "applyBootstrapSnapshot").mockReturnValue({
			ok: true,
			applied: 0,
			deleted: 0,
		});

		const result = await syncOnce(db, peerDeviceId, [address]);

		expect(result.ok).toBe(true);
		expect(syncBootstrap.fetchAllSnapshotPages).toHaveBeenCalledOnce();
		expect(
			db.prepare("SELECT 1 FROM memory_items WHERE id = ?").get(leakedMemoryId),
		).toBeUndefined();
	});

	it("rejects scoped top-level bootstrap when local membership is missing", async () => {
		seedPeer();

		vi.spyOn(syncHttpClient, "requestJson").mockResolvedValue([
			200,
			{
				...statusPayload,
				sync_reset: { ...statusPayload.sync_reset, scope_id: "acme-work" },
			},
		]);
		const fetchSpy = vi.spyOn(syncBootstrap, "fetchAllSnapshotPages");

		const result = await syncOnce(db, peerDeviceId, [address]);

		expect(result.ok).toBe(false);
		expect(result.error).toBe("reset_required:missing_scope");
		expect(result.failureCategory).toBe("scope");
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("falls through to incremental when local shared data exists", async () => {
		seedPeer({ withSharedMemory: true });

		// Mock the status + incremental ops path
		vi.spyOn(syncHttpClient, "requestJson").mockResolvedValue([
			200,
			{
				...statusPayload,
				reset_required: false,
				generation: 1,
				snapshot_id: "snap-1",
				baseline_cursor: "2026-01-01T00:00:00Z|base",
				retained_floor_cursor: null,
				ops: [],
				next_cursor: null,
			},
		]);
		const fetchSpy = vi.spyOn(syncBootstrap, "fetchAllSnapshotPages");

		await syncOnce(db, peerDeviceId, [address]);

		// Should NOT have called bootstrap
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("falls through to incremental when cursor already exists", async () => {
		seedPeer({ withCursor: true });

		vi.spyOn(syncHttpClient, "requestJson").mockResolvedValue([
			200,
			{
				...statusPayload,
				reset_required: false,
				generation: 1,
				snapshot_id: "snap-1",
				baseline_cursor: "2026-01-01T00:00:00Z|base",
				retained_floor_cursor: null,
				ops: [],
				next_cursor: null,
			},
		]);
		const fetchSpy = vi.spyOn(syncBootstrap, "fetchAllSnapshotPages");

		await syncOnce(db, peerDeviceId, [address]);

		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("bails when shared memories appear during bootstrap fetch", async () => {
		seedPeer();

		vi.spyOn(syncHttpClient, "requestJson").mockResolvedValue([200, statusPayload]);
		vi.spyOn(syncBootstrap, "fetchAllSnapshotPages").mockImplementation(async () => {
			// Simulate another process inserting shared memory during the fetch
			const sessionId = db
				.prepare("INSERT INTO sessions (started_at, user, tool_version) VALUES (?, ?, ?)")
				.run(new Date().toISOString(), "other", "other").lastInsertRowid;
			db.prepare(
				"INSERT INTO memory_items (session_id, kind, title, body_text, import_key, visibility, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
			).run(
				Number(sessionId),
				"discovery",
				"sneaky",
				"appeared during fetch",
				"sneaky-key",
				"shared",
				new Date().toISOString(),
				new Date().toISOString(),
			);

			return {
				items: [],
				generation: 1,
				snapshot_id: "snap-1",
				baseline_cursor: "2026-01-01T00:00:00Z|base",
			};
		});
		const applySpy = vi.spyOn(syncBootstrap, "applyBootstrapSnapshot");

		const result = await syncOnce(db, peerDeviceId, [address]);

		expect(result.ok).toBe(false);
		expect(result.error).toContain("shared memory change(s) appeared during initial bootstrap");
		expect(applySpy).not.toHaveBeenCalled();
	});
});

// ---------------------------------------------------------------------------
// sync_attempts.failure_category
// ---------------------------------------------------------------------------

const EMPTY_DEFAULT_OPS = {
	reset_required: false,
	generation: 1,
	snapshot_id: "snap-default",
	baseline_cursor: null,
	retained_floor_cursor: null,
	ops: [],
	next_cursor: null,
	skipped: 0,
};

function pinFailureCategoryPeer(
	db: InstanceType<typeof Database>,
	peerDeviceId: string,
	scopeIds: string[] = [],
): void {
	const now = new Date().toISOString();
	db.prepare(
		"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, created_at) VALUES (?, ?, ?)",
	).run(peerDeviceId, `fp-${peerDeviceId}`, now);
	db.prepare(
		"INSERT INTO replication_cursors (peer_device_id, last_applied_cursor, last_acked_cursor, updated_at) VALUES (?, ?, ?, ?)",
	).run(peerDeviceId, "2025-12-31T00:00:00Z|local-op-0", null, now);
	vi.spyOn(syncIdentity, "ensureDeviceIdentity").mockReturnValue([
		"local-device-id",
		"ed25519 AAAA",
	]);
	vi.spyOn(syncAuth, "buildAuthHeaders").mockReturnValue({});
	for (const scopeId of scopeIds) {
		grantScopeForSyncPass(db, scopeId, [peerDeviceId, "local-device-id"]);
	}
}

/** The pinned peer with retained proofs for its scopes, as a trusted refresh writes them. */
async function pinProvenFailureCategoryPeer(
	db: InstanceType<typeof Database>,
	peerDeviceId: string,
	scopeIds: string[],
): Promise<void> {
	pinFailureCategoryPeer(db, peerDeviceId, scopeIds);
	await proveScopesForSyncPass(db);
}

function scopedStatusPayload(peerDeviceId: string, scopeIds: string[]): Record<string, unknown> {
	return {
		fingerprint: `fp-${peerDeviceId}`,
		protocol_version: "2",
		sync_capability: "scoped",
		sync_reset: {
			generation: 1,
			snapshot_id: "snap-default",
			baseline_cursor: null,
			retained_floor_cursor: null,
		},
		authorized_scopes: scopeIds.map((scopeId) => ({
			scope_id: scopeId,
			label: scopeId,
			authority_type: "coordinator",
			membership_epoch: 1,
			sync_reset: {
				scope_id: scopeId,
				generation: 1,
				snapshot_id: `snap-${scopeId}`,
				baseline_cursor: null,
				retained_floor_cursor: null,
			},
		})),
	};
}

const MISSING_SCOPE_RESPONSE: [number, Record<string, unknown>] = [
	409,
	{ error: "reset_required", reason: "missing_scope" },
];

describe("sync_attempts.failure_category", () => {
	let db: InstanceType<typeof Database>;

	beforeEach(() => {
		db = new Database(":memory:");
		initTestSchema(db);
		addSyncTables(db);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		db.close();
	});

	it("records trust for rejected peer authentication", async () => {
		pinFailureCategoryPeer(db, "peer-trust");
		vi.spyOn(syncHttpClient, "requestJson").mockResolvedValueOnce([401, { error: "unauthorized" }]);

		const result = await syncOnce(db, "peer-trust", ["http://127.0.0.1:9090"]);

		expect(result.failureCategory).toBe("trust");
		expect(latestAttemptFailureCategory(db, "peer-trust")).toBe("trust");
	});

	it.each([
		["scope", [MISSING_SCOPE_RESPONSE]],
		["connectivity", [new Error("fetch failed")]],
		["other", [MISSING_SCOPE_RESPONSE, new Error("fetch failed")]],
	] as const)("records %s from scoped pass outcomes", async (category, scopeResponses) => {
		const scopeIds = scopeResponses.map((_, index) => `scope-${index}`);
		await pinProvenFailureCategoryPeer(db, "peer-scoped", scopeIds);
		const request = vi
			.spyOn(syncHttpClient, "requestJson")
			.mockResolvedValueOnce([200, scopedStatusPayload("peer-scoped", scopeIds)])
			.mockResolvedValueOnce([200, EMPTY_DEFAULT_OPS])
			.mockImplementationOnce(acknowledgeEmptyPush);
		for (const response of scopeResponses) {
			if (response instanceof Error) request.mockRejectedValueOnce(response);
			else request.mockResolvedValueOnce(response);
		}

		const result = await syncOnce(db, "peer-scoped", ["http://127.0.0.1:9090"]);

		expect(result.ok).toBe(false);
		expect(result.failureCategory).toBe(category);
		expect(latestAttemptFailureCategory(db, "peer-scoped")).toBe(category);
	});

	it.each([
		["http://gateway.local:9090/missing_scope", [500, { error: "boom" }]],
		["http://127.0.0.1:9090", [400, { error: "bad || connection refused" }]],
	] as const)(
		"classifies each address error without the address for %s",
		async (address, response) => {
			pinFailureCategoryPeer(db, "peer-address");
			vi.spyOn(syncHttpClient, "requestJson").mockResolvedValueOnce([...response]);

			const result = await syncOnce(db, "peer-address", [address]);

			expect(result.ok).toBe(false);
			expect(latestAttemptFailureCategory(db, "peer-address")).toBe("other");
		},
	);

	it("records other when the local device identity is unavailable", async () => {
		pinFailureCategoryPeer(db, "peer-identity");
		vi.mocked(syncIdentity.ensureDeviceIdentity).mockImplementation(() => {
			throw new Error("keys unavailable");
		});

		const result = await syncOnce(db, "peer-identity", ["http://127.0.0.1:9090"]);

		expect(result.failureCategory).toBe("other");
		expect(latestAttemptFailureCategory(db, "peer-identity")).toBe("other");
	});

	it("leaves failure_category empty on successful attempts", async () => {
		pinFailureCategoryPeer(db, "peer-ok");
		vi.spyOn(syncHttpClient, "requestJson")
			.mockResolvedValueOnce([200, scopedStatusPayload("peer-ok", [])])
			.mockResolvedValue([200, EMPTY_DEFAULT_OPS]);

		const result = await syncOnce(db, "peer-ok", ["http://127.0.0.1:9090"]);

		expect(result.ok).toBe(true);
		expect(latestAttemptFailureCategory(db, "peer-ok")).toBeNull();
	});
});

describe("syncOnce when a memory changes during a push", () => {
	const { SCOPE, PEER, LOCAL, statusResponse, defaultOpsResponse } = WITHDRAWN;
	let db: InstanceType<typeof Database>;

	beforeEach(() => {
		db = new Database(":memory:");
		initTestSchema(db);
		addSyncTables(db);
		db.prepare(
			"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, created_at) VALUES (?, ?, ?)",
		).run(PEER, "fp-scoped", new Date().toISOString());
		vi.spyOn(syncIdentity, "ensureDeviceIdentity").mockReturnValue([LOCAL, "ed25519 AAAA"]);
		vi.spyOn(syncAuth, "buildAuthHeaders").mockReturnValue({});
		vi.spyOn(syncAuth, "buildDirectPeerAuthHeaders").mockReturnValue({});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		db.close();
	});

	it.each([
		[
			"moves to another scope",
			"UPDATE memory_items SET scope_id = 'elsewhere' WHERE import_key = ?",
		],
		["turns private", "UPDATE memory_items SET visibility = 'private' WHERE import_key = ?"],
	])(
		"sends no later batch with a memory that %s while the first batch is in flight",
		async (_case, change) => {
			// Arrange: three ops split into batches; the second memory changes while the first batch is sent.
			syncReplication.setReplicationCursor(db, PEER, {
				lastApplied: "2025-12-31T00:00:00Z|remote-baseline",
			});
			insertLocalScopedOps(db, SCOPE, LOCAL, [1, 2, 3]);
			await grantProvenScopeForSyncPass(db, SCOPE, [PEER, LOCAL]);
			const request = vi
				.spyOn(syncHttpClient, "requestJson")
				.mockResolvedValueOnce([200, { ...statusResponse, sync_capability: "enforcing" }])
				.mockResolvedValueOnce([200, defaultOpsResponse])
				.mockResolvedValueOnce([413, { error: "too_many_ops" }])
				.mockImplementationOnce(async () => {
					db.prepare(change).run("memory:2");
					return [200, {}];
				})
				.mockResolvedValue([200, {}]);

			// Act
			await syncOnce(db, PEER, ["http://127.0.0.1:9090"]);

			// Assert: the split retry rechecks the stored copy and leaves the changed memory out.
			expect(postedOpIds(request)).toEqual([
				["local-op-1", "local-op-2", "local-op-3"],
				["local-op-1"],
				["local-op-3"],
			]);
		},
	);
});

function insertLocalScopedOps(
	db: InstanceType<typeof Database>,
	scopeId: string,
	deviceId: string,
	indexes: number[],
): void {
	for (const index of indexes) {
		db.prepare(
			`INSERT INTO replication_ops(
				op_id, entity_type, entity_id, op_type, payload_json, clock_rev,
				clock_updated_at, clock_device_id, device_id, created_at, scope_id
			 ) VALUES (?, 'memory_item', ?, 'upsert', ?, 1, ?, ?, ?, ?, ?)`,
		).run(
			`local-op-${index}`,
			`memory:${index}`,
			JSON.stringify({ visibility: "shared", scope_id: scopeId }),
			`2026-01-01T00:00:0${index}Z`,
			deviceId,
			deviceId,
			`2026-01-01T00:00:0${index}Z`,
			scopeId,
		);
		insertTestMemoryForOp(db, {
			op_id: `local-op-${index}`,
			entity_id: `memory:${index}`,
			scope_id: scopeId,
		});
	}
}

/** Denies a device the scope, as a pending recipient policy revocation does. */
function denyScopeToDevice(db: InstanceType<typeof Database>, scopeId: string, deviceId: string) {
	putRecipientPolicyDenyOverlay(db, {
		canonicalProjectIdentity: "git:acme/internal",
		scopeId,
		deviceId,
		generation: 1,
		reasonCode: "pending_revoke",
		now: "2026-01-01T00:00:00Z",
	});
}

/** Removes a device's retained coordinator proof for the scope. */
function deleteScopeProof(db: InstanceType<typeof Database>, scopeId: string, deviceId: string) {
	db.prepare(
		"DELETE FROM scope_membership_authorization_evidence WHERE scope_id = ? AND device_id = ?",
	).run(scopeId, deviceId);
}

/** A local move retraction: the old side tells the peer to drop its copy in `scopeId`. */
function insertLocalRetraction(
	db: InstanceType<typeof Database>,
	scopeId: string,
	deviceId: string,
	index: number,
): void {
	const memoryId = `memory:moved-${index}`;
	db.prepare(
		`INSERT INTO replication_ops(
			op_id, entity_type, entity_id, op_type, payload_json, clock_rev,
			clock_updated_at, clock_device_id, device_id, created_at, scope_id
		 ) VALUES (?, 'memory_item', ?, 'reassign_scope', ?, 1, ?, ?, ?, ?, ?)`,
	).run(
		`local-op-${index}`,
		memoryId,
		JSON.stringify({
			operation_id: `move-${index}`,
			memory_id: memoryId,
			old_scope_id: scopeId,
			new_scope_id: `${scopeId}-next`,
			side: "old",
			revision: 1,
		}),
		`2026-01-01T00:00:0${index}Z`,
		deviceId,
		deviceId,
		`2026-01-01T00:00:0${index}Z`,
		scopeId,
	);
}

/** The op ids of each POST a mocked request function received, in order. */
function postedOpIds(request: { mock: { calls: unknown[][] } }): string[][] {
	return request.mock.calls
		.filter(([method]) => method === "POST")
		.map(([, , options]) =>
			((options as { body?: { ops: Array<{ op_id: string }> } }).body?.ops ?? []).map(
				(op) => op.op_id,
			),
		);
}

// Fixtures for a scoped peer that still advertises a Project this device withdrew from.
const WITHDRAWN = (() => {
	const SCOPE = "acme-work";
	const PEER = "peer-scoped";
	const LOCAL = "local-device-id";
	const reset = { generation: 1, baseline_cursor: null, retained_floor_cursor: null };
	const statusResponse = {
		fingerprint: "fp-scoped",
		protocol_version: "2",
		sync_capability: "scoped",
		sync_reset: { ...reset, snapshot_id: "snap-default" },
		authorized_scopes: [
			{
				scope_id: SCOPE,
				label: "Acme Work",
				authority_type: "coordinator",
				membership_epoch: 1,
				sync_reset: { ...reset, scope_id: SCOPE, snapshot_id: "snap-acme-1" },
			},
		],
	};
	const defaultOpsResponse = {
		...reset,
		reset_required: false,
		snapshot_id: "snap-default",
		ops: [],
		next_cursor: null,
		skipped: 0,
	};
	const snapshotResponse = {
		...reset,
		scope_id: SCOPE,
		snapshot_id: "snap-acme-1",
		sync_capability: "scoped",
		items: [
			{
				entity_id: "key:acme-work-1",
				op_type: "upsert",
				payload_json: JSON.stringify({
					kind: "discovery",
					title: "Scoped memory",
					body_text: "Scoped body",
					active: 1,
					created_at: "2026-01-01T00:00:00Z",
					updated_at: "2026-01-01T00:00:00Z",
					scope_id: SCOPE,
					visibility: "shared",
				}),
				clock_rev: 1,
				clock_updated_at: "2026-01-01T00:00:00Z",
				clock_device_id: PEER,
			},
		],
		next_page_token: null,
		has_more: false,
	};
	return { SCOPE, PEER, LOCAL, statusResponse, defaultOpsResponse, snapshotResponse };
})();

describe("syncOnce with a Project this device withdrew from", () => {
	const { SCOPE, PEER, LOCAL, statusResponse, defaultOpsResponse, snapshotResponse } = WITHDRAWN;
	let db: InstanceType<typeof Database>;

	function withdraw(): void {
		db.prepare(
			`INSERT INTO project_scope_withdrawals(
			 scope_id, canonical_project_identity, group_id, withdrawn_at
			 ) VALUES (?, 'git:acme/internal', 'group-a', '2026-01-01T00:00:00Z')`,
		).run(SCOPE);
	}

	function denyThisDevice(): void {
		putRecipientPolicyDenyOverlay(db, {
			canonicalProjectIdentity: "git:acme/internal",
			scopeId: SCOPE,
			deviceId: LOCAL,
			generation: 1,
			reasonCode: "pending_revoke",
			now: "2026-01-01T00:00:00Z",
		});
	}

	function importedScopedMemory(): unknown {
		return db.prepare("SELECT 1 FROM memory_items WHERE import_key = ?").get("key:acme-work-1");
	}

	/** Status, default pull and empty push, then whatever the scoped pull does. */
	function peerServes(scopedPull: RequestJsonExecutor) {
		return vi
			.spyOn(syncHttpClient, "requestJson")
			.mockResolvedValueOnce([200, statusResponse])
			.mockResolvedValueOnce([200, defaultOpsResponse])
			.mockImplementationOnce(acknowledgeEmptyPush)
			.mockImplementationOnce(scopedPull);
	}

	beforeEach(async () => {
		db = new Database(":memory:");
		initTestSchema(db);
		addSyncTables(db);
		db.prepare(
			"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, created_at) VALUES (?, ?, ?)",
		).run(PEER, "fp-scoped", new Date().toISOString());
		vi.spyOn(syncIdentity, "ensureDeviceIdentity").mockReturnValue([LOCAL, "ed25519 AAAA"]);
		vi.spyOn(syncAuth, "buildAuthHeaders").mockReturnValue({});
		vi.spyOn(syncAuth, "buildDirectPeerAuthHeaders").mockReturnValue({});
		await grantProvenScopeForSyncPass(db, SCOPE, [PEER, LOCAL]);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		db.close();
	});

	describe("pulling", () => {
		beforeEach(() => {
			db.prepare(
				"INSERT INTO replication_cursors (peer_device_id, last_applied_cursor, last_acked_cursor, updated_at) VALUES (?, ?, ?, ?)",
			).run(PEER, "2025-12-31T00:00:00Z|local-op-0", null, new Date().toISOString());
		});

		it("doesn't pull a withdrawn scope the peer still advertises", async () => {
			// Arrange
			withdraw();
			const request = vi
				.spyOn(syncHttpClient, "requestJson")
				.mockResolvedValueOnce([200, statusResponse])
				.mockResolvedValueOnce([200, defaultOpsResponse])
				.mockImplementationOnce(acknowledgeEmptyPush);

			// Act
			const result = await syncOnce(db, PEER, ["http://127.0.0.1:9090"]);

			// Assert
			expect(result.ok).toBe(true);
			expect(result.perScopeResults ?? []).toEqual([]);
			expect(request).toHaveBeenCalledTimes(3);
		});

		it("applies nothing from a snapshot that arrives after this device withdrew", async () => {
			// Arrange: the withdrawal lands while the snapshot is downloading.
			peerServes(async () => {
				withdraw();
				return [200, snapshotResponse];
			});

			// Act
			const result = await syncOnce(db, PEER, ["http://127.0.0.1:9090"]);

			// Assert
			expect(result.perScopeResults?.[0]).toMatchObject({ scope_id: SCOPE, ok: false });
			expect(importedScopedMemory()).toBeUndefined();
			expect(syncReplication.getReplicationCursor(db, PEER, SCOPE)).toEqual([null, null]);
		});

		it("imports no snapshot after undo while this device is denied locally", async () => {
			// Arrange: denied while withdrawn; the cached membership still reads active.
			withdraw();
			denyThisDevice();
			resumeProjectScopeSync(db, { scopeId: SCOPE, deviceId: LOCAL, now: "2026-01-02T00:00:00Z" });
			const request = peerServes(async () => [200, snapshotResponse]);

			// Act
			const result = await syncOnce(db, PEER, ["http://127.0.0.1:9090"]);

			// Assert
			expect(result.perScopeResults?.[0]).toMatchObject({ scope_id: SCOPE, ok: false });
			expect(request).toHaveBeenCalledTimes(3);
			expect(importedScopedMemory()).toBeUndefined();
		});

		it("applies nothing from a snapshot when this device is denied during the download", async () => {
			// Arrange
			peerServes(async () => {
				denyThisDevice();
				return [200, snapshotResponse];
			});

			// Act
			const result = await syncOnce(db, PEER, ["http://127.0.0.1:9090"]);

			// Assert
			expect(result.perScopeResults?.[0]).toMatchObject({ scope_id: SCOPE, ok: false });
			expect(importedScopedMemory()).toBeUndefined();
			expect(syncReplication.getReplicationCursor(db, PEER, SCOPE)).toEqual([null, null]);
		});
	});

	it("stops sending a Project withdrawn while a split push is under way", async () => {
		// Arrange: two of this device's ops in the Project, too many for one request.
		syncReplication.setReplicationCursor(db, PEER, {
			lastApplied: "2025-12-31T00:00:00Z|remote-baseline",
		});
		insertLocalScopedOps(db, SCOPE, LOCAL, [1, 2]);
		await proveScopesForSyncPass(db);
		const request = vi
			.spyOn(syncHttpClient, "requestJson")
			.mockResolvedValueOnce([200, { ...statusResponse, sync_capability: "enforcing" }])
			.mockResolvedValueOnce([200, defaultOpsResponse])
			.mockImplementationOnce(async () => {
				withdraw();
				return [413, { error: "too_many_ops" }];
			})
			.mockResolvedValue([200, {}]);

		// Act
		await syncOnce(db, PEER, ["http://127.0.0.1:9090"]);

		// Assert: only the first, refused request carried the Project's ops.
		const pushedOpCounts = request.mock.calls
			.filter(([method]) => method === "POST")
			.map(([, , options]) => (options?.body as { ops: unknown[] } | undefined)?.ops.length);
		expect(pushedOpCounts).toEqual([2]);
	});
});

describe("syncOnce when the peer or this device loses access during a push", () => {
	const { SCOPE, PEER, LOCAL, statusResponse, defaultOpsResponse } = WITHDRAWN;
	// A valid key that no retained proof names.
	const OTHER_PUBLIC_KEY =
		"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcH";
	let db: InstanceType<typeof Database>;

	beforeEach(() => {
		db = new Database(":memory:");
		initTestSchema(db);
		addSyncTables(db);
		db.prepare(
			"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, created_at) VALUES (?, ?, ?)",
		).run(PEER, "fp-scoped", new Date().toISOString());
		vi.spyOn(syncIdentity, "ensureDeviceIdentity").mockReturnValue([LOCAL, "ed25519 AAAA"]);
		vi.spyOn(syncAuth, "buildAuthHeaders").mockReturnValue({});
		vi.spyOn(syncAuth, "buildDirectPeerAuthHeaders").mockReturnValue({});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		db.close();
	});

	it.each([
		[
			"the peer is removed",
			(db: InstanceType<typeof Database>) =>
				removePairingState(db, { localDeviceId: LOCAL, reason: "removed", deviceIds: [PEER] }),
		],
		[
			"the peer is denied the Project",
			(db: InstanceType<typeof Database>) => denyScopeToDevice(db, SCOPE, PEER),
		],
		[
			"this device is denied the Project",
			(db: InstanceType<typeof Database>) => denyScopeToDevice(db, SCOPE, LOCAL),
		],
		[
			"this device's proof no longer matches its signing key",
			(db: InstanceType<typeof Database>) =>
				db
					.prepare("UPDATE sync_device SET public_key = ?, fingerprint = ? WHERE device_id = ?")
					.run(OTHER_PUBLIC_KEY, fingerprintPublicKey(OTHER_PUBLIC_KEY), LOCAL),
		],
		[
			"this device loses its retained proof",
			(db: InstanceType<typeof Database>) => deleteScopeProof(db, SCOPE, LOCAL),
		],
	])("sends no later batch of a split push after %s", async (_case, endAccess) => {
		// Arrange: three ops split into batches; access ends after the first batch lands.
		syncReplication.setReplicationCursor(db, PEER, {
			lastApplied: "2025-12-31T00:00:00Z|remote-baseline",
		});
		insertLocalScopedOps(db, SCOPE, LOCAL, [1, 2, 3]);
		await grantProvenScopeForSyncPass(db, SCOPE, [PEER, LOCAL]);
		const request = vi
			.spyOn(syncHttpClient, "requestJson")
			.mockResolvedValueOnce([200, { ...statusResponse, sync_capability: "enforcing" }])
			.mockResolvedValueOnce([200, defaultOpsResponse])
			.mockResolvedValueOnce([413, { error: "too_many_ops" }])
			.mockImplementationOnce(async () => {
				endAccess(db);
				return [200, {}];
			})
			.mockResolvedValue([200, {}]);

		// Act
		const result = await syncOnce(db, PEER, ["http://127.0.0.1:9090"]);

		// Assert: the refused request and the first half went out, nothing after.
		const pushedOpCounts = request.mock.calls
			.filter(([method]) => method === "POST")
			.map(([, , options]) => (options?.body as { ops: unknown[] } | undefined)?.ops.length);
		expect(pushedOpCounts).toEqual([3, 1]);
		expect(result.ok).toBe(false);
	});

	it("sends no later move retraction after this device loses access to the Project it moves from", async () => {
		// Arrange: an upsert and a retraction from SCOPE, split into two requests.
		syncReplication.setReplicationCursor(db, PEER, {
			lastApplied: "2025-12-31T00:00:00Z|remote-baseline",
		});
		insertLocalScopedOps(db, SCOPE, LOCAL, [1]);
		insertLocalRetraction(db, SCOPE, LOCAL, 2);
		await grantProvenScopeForSyncPass(db, SCOPE, [PEER, LOCAL]);
		const request = vi
			.spyOn(syncHttpClient, "requestJson")
			.mockResolvedValueOnce([
				200,
				{ ...statusResponse, sync_capability: "enforcing", sync_features: ["reassign_scope"] },
			])
			.mockResolvedValueOnce([200, defaultOpsResponse])
			.mockResolvedValueOnce([413, { error: "too_many_ops" }])
			.mockImplementationOnce(async () => {
				deleteScopeProof(db, SCOPE, LOCAL);
				return [200, {}];
			})
			.mockResolvedValue([200, {}]);

		// Act
		const result = await syncOnce(db, PEER, ["http://127.0.0.1:9090"]);

		// Assert: the retraction went out only in the refused request.
		expect(postedOpIds(request)).toEqual([["local-op-1", "local-op-2"], ["local-op-1"]]);
		expect(result.ok).toBe(false);
	});
});

describe("syncOnce when the pairing is deleted and created again during an exchange", () => {
	const { SCOPE, PEER, LOCAL, statusResponse, defaultOpsResponse } = WITHDRAWN;
	let db: InstanceType<typeof Database>;

	beforeEach(() => {
		db = new Database(":memory:");
		initTestSchema(db);
		addSyncTables(db);
		db.prepare(
			"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, created_at) VALUES (?, ?, ?)",
		).run(PEER, "fp-scoped", new Date().toISOString());
		vi.spyOn(syncIdentity, "ensureDeviceIdentity").mockReturnValue([LOCAL, "ed25519 AAAA"]);
		vi.spyOn(syncAuth, "buildAuthHeaders").mockReturnValue({});
		vi.spyOn(syncAuth, "buildDirectPeerAuthHeaders").mockReturnValue({});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		db.close();
	});

	it("saves no acknowledgement into a pairing created again while the push was paused", async () => {
		// Arrange: one batch, and Unpair followed by a new pairing under the same device ID and key
		// while the peer's reply is still pending.
		syncReplication.setReplicationCursor(db, PEER, {
			lastApplied: "2025-12-31T00:00:00Z|remote-baseline",
		});
		insertLocalScopedOps(db, SCOPE, LOCAL, [1]);
		await grantProvenScopeForSyncPass(db, SCOPE, [PEER, LOCAL]);
		vi.spyOn(syncHttpClient, "requestJson")
			.mockResolvedValueOnce([200, { ...statusResponse, sync_capability: "enforcing" }])
			.mockResolvedValueOnce([200, defaultOpsResponse])
			.mockImplementationOnce(async () => {
				removePeerFromThisDevice(db, { localDeviceId: LOCAL, peerDeviceId: PEER });
				db.prepare(
					"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, created_at) VALUES (?, ?, ?)",
				).run(PEER, "fp-scoped", new Date().toISOString());
				return [200, {}];
			})
			.mockResolvedValue([200, {}]);

		// Act: the late reply arrives after the new pairing exists.
		await syncOnce(db, PEER, ["http://127.0.0.1:9090"]);

		// Assert: the new pairing starts with no progress, so no history is skipped.
		expect(syncReplication.getReplicationCursor(db, PEER)).toEqual([null, null]);
		expect(db.prepare("SELECT COUNT(*) FROM sync_peers").pluck().get()).toBe(1);
	});

	it("keeps the new pairing's scoped cursor when a reset that was waiting arrives after Unpair and a new pairing", async () => {
		// Arrange: a scoped pull is in flight under the first pairing.
		syncReplication.setReplicationCursor(db, PEER, {
			lastApplied: "2025-12-31T00:00:00Z|remote-baseline",
		});
		syncReplication.setReplicationCursor(
			db,
			PEER,
			{ lastApplied: "2025-12-31T00:00:00Z|first-pairing" },
			SCOPE,
		);
		await grantProvenScopeForSyncPass(db, SCOPE, [PEER, LOCAL]);
		vi.spyOn(syncHttpClient, "requestJson")
			.mockResolvedValueOnce([200, statusResponse])
			.mockResolvedValueOnce([200, defaultOpsResponse])
			.mockImplementationOnce(acknowledgeEmptyPush)
			.mockImplementationOnce(async () => {
				// Unpair and pair again under the same device ID and key, then the 409 arrives.
				removePeerFromThisDevice(db, { localDeviceId: LOCAL, peerDeviceId: PEER });
				db.prepare(
					"INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, created_at) VALUES (?, ?, ?)",
				).run(PEER, "fp-scoped", new Date().toISOString());
				syncReplication.setReplicationCursor(
					db,
					PEER,
					{ lastApplied: "2025-12-31T00:00:00Z|new-pairing" },
					SCOPE,
				);
				return [
					409,
					{
						reset_required: true,
						reason: "stale_cursor",
						scope_id: SCOPE,
						generation: 1,
						snapshot_id: "snap-acme-1",
						baseline_cursor: null,
						retained_floor_cursor: null,
					},
				];
			})
			.mockResolvedValue([200, {}]);

		// Act
		await syncOnce(db, PEER, ["http://127.0.0.1:9090"]);

		// Assert: the reset belonged to the first pairing, so the new one keeps its position.
		expect(syncReplication.getReplicationCursor(db, PEER, SCOPE)[0]).toBe(
			"2025-12-31T00:00:00Z|new-pairing",
		);
	});
});

it("pushes past a pending Project move without acknowledging its older copy", async () => {
	const { SCOPE, PEER, LOCAL, statusResponse, defaultOpsResponse } = WITHDRAWN;
	const db = new Database(":memory:");
	try {
		initTestSchema(db);
		addSyncTables(db);
		db.prepare(
			"INSERT INTO sync_peers(peer_device_id, pinned_fingerprint, created_at) VALUES (?, ?, ?)",
		).run(PEER, "fp-scoped", "2026-01-01");
		vi.spyOn(syncIdentity, "ensureDeviceIdentity").mockReturnValue([LOCAL, "ed25519 AAAA"]);
		syncReplication.setReplicationCursor(db, PEER, {
			lastApplied: "2025-12-31T00:00:00Z|remote-baseline",
		});
		insertLocalScopedOps(db, SCOPE, LOCAL, [1, 2, 3]);
		insertLocalScopedOps(db, "unrelated-work", LOCAL, [4]);
		db.exec(`UPDATE memory_items SET origin_device_id = 'local', workspace_id = 'repo:test-project'
			WHERE import_key = 'memory:2';`);
		for (const scope of [SCOPE, "unrelated-work", "managed-project:target"])
			grantScopeForSyncPass(db, scope, [PEER, LOCAL]);
		db.exec(`UPDATE replication_scopes SET kind = 'managed_project' WHERE scope_id = 'managed-project:target';
			INSERT INTO project_scope_mappings(workspace_identity,project_pattern,scope_id,source,created_at,updated_at)
			VALUES ('repo:test-project','repo:test-project','managed-project:target','project_boundary_migration','now','now');`);
		await proveScopesForSyncPass(db);
		recordProjectBoundaryMigration(db, {
			sourceScopeId: SCOPE,
			boundaryScopeId: "managed-project:target",
			state: "committed",
			generation: 1,
		});
		const request = vi
			.spyOn(syncHttpClient, "requestJson")
			.mockResolvedValueOnce([200, { ...statusResponse, sync_capability: "enforcing" }])
			.mockResolvedValueOnce([200, defaultOpsResponse])
			.mockResolvedValue([200, {}]);

		const pass = await syncOnce(db, PEER, ["http://127.0.0.1:9090"], { limit: 2 });
		expect(pass.ok).toBe(true);
		expect(postedOpIds(request)).toEqual([["local-op-1"], ["local-op-3", "local-op-4"]]);
		expect(syncReplication.getReplicationCursor(db, PEER)[1]).toBe(
			"2026-01-01T00:00:01Z|local-op-1",
		);
	} finally {
		vi.restoreAllMocks();
		db.close();
	}
});

function durableMixedMoveFixture(db: InstanceType<typeof Database>, peer: string) {
	const key = {
		groupId: "group-1",
		sourceScopeId: "source",
		destinationScopeId: "destination",
		attemptId: "move",
		assignmentId: "assignment",
	};
	const historyRequest = {
		groupId: key.groupId,
		sourceScopeId: key.sourceScopeId,
		nonce: "fixture",
	};
	const first: LegacySourceHistoryEntry = {
		key,
		state: "committed",
		sourceGeneration: 1,
		initiatorDeviceId: peer,
		initiatorKeyId: "a".repeat(64),
		participantDeviceIds: [peer],
	};
	pinLegacySourceTransport(db, "coordinator-1", key.groupId, new Set([key.sourceScopeId]));
	installAuthoritativeLegacySourceHistory(
		db,
		{
			...historyRequest,
			request_nonce: historyRequest.nonce,
			version: 2,
			complete: true,
			sourceGeneration: 2,
			entries: [
				first,
				{
					...first,
					state: "cancelled",
					sourceGeneration: 2,
					key: { ...key, attemptId: "later", assignmentId: "later-assignment" },
				},
			],
		},
		historyRequest,
	);

	const entityId = `memory-source-v1:${Buffer.from(peer).toString("base64url")}:00000000-0000-4000-8000-000000000001`;
	const stamp = "2026-01-01T00:00:04Z";
	ensureMemorySourceIdentitySchema(db);
	db.transaction(() => {
		db.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at,
			updated_at, import_key, rev, origin_device_id, visibility, scope_id)
			VALUES (?, 'discovery', 'held source', 'body', ?, ?, ?, 1, ?, 'shared', ?)`).run(
			insertTestSession(db),
			stamp,
			stamp,
			entityId,
			peer,
			key.sourceScopeId,
		);
		verifyAuthenticatedMemorySource(db, { entityId, verifiedPeerDeviceId: peer });
	})();
	const op = (generation: number): ReplicationOp => ({
		op_id: "remote-move",
		entity_type: "memory_item",
		entity_id: entityId,
		op_type: "reassign_scope",
		device_id: peer,
		clock_device_id: peer,
		clock_rev: 2,
		clock_updated_at: stamp,
		created_at: stamp,
		scope_id: key.destinationScopeId,
		payload_json: JSON.stringify({
			kind: "discovery",
			title: "moved",
			body_text: "body",
			origin_device_id: peer,
			visibility: "shared",
			scope_id: key.destinationScopeId,
			old_scope_id: key.sourceScopeId,
			new_scope_id: key.destinationScopeId,
			operation_id: key.attemptId,
			memory_id: entityId,
			revision: 2,
			side: "new",
			metadata_json: {
				[LEGACY_SOURCE_RECEIPT_FIELD]: {
					attempt_id: key.attemptId,
					assignment_id: key.assignmentId,
					source_generation: generation,
				},
			},
		}),
	});
	return { entityId, op, stamp };
}

it.each(["stale receipt", "authorization loss"] as const)(
	"handles a fenced mixed pull with %s",
	async (outcome) => {
		const db = new Database(":memory:");
		try {
			initTestSchema(db);
			addSyncTables(db);
			const peer = "peer-mixed";
			const local = "local-device-id";
			const initialCursor = "2026-01-01T00:00:00Z|before-mixed";
			await pinProvenFailureCategoryPeer(db, peer, ["source", "destination", "unrelated"]);
			syncReplication.setReplicationCursor(db, peer, { lastApplied: initialCursor });
			for (const scope of ["source", "destination", "unrelated"])
				syncReplication.setReplicationCursor(db, peer, { lastApplied: initialCursor }, scope);
			insertLocalScopedOps(db, "unrelated", local, [1]);
			const move = durableMixedMoveFixture(db, peer);
			const unrelatedOp = (id: string): ReplicationOp => ({
				...move.op(1),
				op_id: id,
				entity_id: id,
				op_type: "upsert",
				scope_id: "unrelated",
				payload_json: JSON.stringify({
					kind: "discovery",
					title: id,
					body_text: "body",
					visibility: "shared",
				}),
			});
			let fresh = false;
			const initialWindows = {
				"": [unrelatedOp("remote-mixed"), move.op(1)],
				unrelated: [unrelatedOp("remote-scoped")],
			};
			const refreshedWindows = { destination: [move.op(2)] };
			const advertisedScopes = () => (fresh ? ["unrelated", "destination"] : ["unrelated"]);
			const beforeMixedPull = () => {
				if (outcome === "authorization loss") denyScopeToDevice(db, "destination", peer);
			};
			const request = vi
				.spyOn(syncHttpClient, "requestJson")
				.mockImplementation(async (method, target) => {
					const url = new URL(target);
					const scope = url.searchParams.get("scope_id") ?? "";
					const status = scopedStatusPayload(peer, advertisedScopes());
					if (url.pathname === "/v1/status") return [200, status];
					if (method === "POST") return [200, { applied: 1 }];
					if (url.pathname !== "/v1/ops") throw new Error("unexpected fallback");
					if (!scope) beforeMixedPull();
					const windows: Record<string, ReplicationOp[]> = fresh
						? refreshedWindows
						: initialWindows;
					const ops = windows[scope] ?? [];
					const last = ops.at(-1);
					return [
						200,
						{
							...(status.sync_reset as object),
							reset_required: false,
							...(scope && { scope_id: scope, snapshot_id: `snap-${scope}` }),
							ops,
							next_cursor: last ? `${move.stamp}|${last.op_id}` : null,
							skipped: 0,
						},
					];
				});
			const sync = () => syncOnce(db, peer, ["http://127.0.0.1:9090"]);
			const first = await sync();
			const copies = () =>
				db
					.prepare("SELECT scope_id, rev FROM memory_items WHERE import_key = ?")
					.all(move.entityId);
			expect(copies()).toEqual([{ scope_id: "source", rev: 1 }]);
			expect(
				db
					.prepare(`SELECT op_id FROM replication_ops
				WHERE op_id IN ('remote-mixed', 'remote-move')`)
					.all(),
			).toEqual([]);
			expect(
				db.prepare("SELECT id FROM memory_items WHERE import_key = 'remote-mixed'").get(),
			).toBeUndefined();
			expect(syncReplication.getReplicationCursor(db, peer)[0]).toBe(initialCursor);
			expect(syncReplication.getReplicationCursor(db, peer, "source")[0]).toBe(initialCursor);
			if (outcome === "authorization loss") {
				expect(first).toMatchObject({
					ok: false,
					opsOut: 0,
					error: expect.stringContaining("inbound scope rejected"),
				});
				expect(postedOpIds(request)).toEqual([]);
				return;
			}
			expect(first, first.error).toMatchObject({ ok: true, opsOut: 1, opsIn: 1 });
			expect(postedOpIds(request)).toEqual([["local-op-1"]]);
			expect(syncReplication.getReplicationCursor(db, peer)[1]).toBe(
				"2026-01-01T00:00:01Z|local-op-1",
			);
			expect(syncReplication.getReplicationCursor(db, peer, "unrelated")[0]).toBe(
				"2026-01-01T00:00:04Z|remote-scoped",
			);
			expect(
				db.prepare("SELECT scope_id FROM memory_items WHERE import_key = ?").get("remote-scoped"),
			).toEqual({ scope_id: "unrelated" });

			fresh = true;
			expect(await sync()).toMatchObject({ ok: true, opsIn: 1 });
			expect(copies()).toEqual([{ scope_id: "destination", rev: 2 }]);
			expect(syncReplication.getReplicationCursor(db, peer)[0]).toBe(initialCursor);
		} finally {
			vi.restoreAllMocks();
			db.close();
		}
	},
);
