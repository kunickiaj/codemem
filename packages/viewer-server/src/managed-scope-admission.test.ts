import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	applyReplicationOps,
	buildDirectPeerAuthHeaders,
	ensureDeviceIdentity,
	fingerprintPublicKey,
	getReplicationCursor,
	getSyncResetState,
	LOCAL_SYNC_CAPABILITY,
	loadPublicKey,
	MemoryStore,
	recordAccessCleanupOp,
	recordReplicationOp,
	recordScopeReassignment,
	restampLocalProjectMoves,
	SYNC_CAPABILITY_HEADER,
	setReplicationCursor,
	setSyncResetState,
} from "@codemem/core";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordProjectBoundaryMigration } from "../../core/src/project-boundary-migration-records.js";
import {
	recordTestLocalIdentity,
	refreshTestScopeRows,
} from "../../core/src/scope-membership-cache-test-fixtures.js";
import { prepareScopeServingStore } from "../../core/src/scope-serving-proof-store.js";
import { syncScopedPeerPull } from "../../core/src/sync-pass.js";
import { initTestSchema } from "../../core/src/test-utils.js";
import { syncProtocolRoutes, syncRoutes } from "./routes/sync.js";

// These tests cover the plaintext sync protocol, so they run with direct Noise
// off, as every build did before activation. Noise behavior has its own tests.
vi.mock("../../core/src/sync-transport-policy.js", async (original) => ({
	...(await original<typeof import("../../core/src/sync-transport-policy.js")>()),
	DIRECT_NOISE_ACTIVE: false,
}));

const scopedOpsPath = "/v1/ops?scope_id=managed-work&generation=1&snapshot_id=admission-fixture";

function createSigningKeyRoot() {
	const directory = mkdtempSync(join(tmpdir(), "codemem-managed-admission-"));
	const keysDir = join(directory, "local-keys");
	// Scoped test override only; never read or write the user's signing keys.
	vi.stubEnv("CODEMEM_KEYS_DIR", keysDir);
	const store = new MemoryStore(join(directory, "store.sqlite"));
	const [localId] = ensureDeviceIdentity(store.db, { keysDir });
	function signer(name: string) {
		const db = new Database(":memory:");
		try {
			initTestSchema(db);
			const signerKeys = join(directory, name);
			const [deviceId] = ensureDeviceIdentity(db, { keysDir: signerKeys });
			const publicKey = loadPublicKey(signerKeys);
			if (!publicKey) throw new Error("Missing fixture signing key");
			return { deviceId, keysDir: signerKeys, publicKey };
		} finally {
			db.close();
		}
	}
	const peer = signer("peer");
	const other = signer("other");
	const localKey = loadPublicKey(keysDir);
	if (!localKey) throw new Error("Missing local fixture key");
	const now = new Date().toISOString();
	store.db
		.prepare(
			"INSERT INTO sync_peers(peer_device_id, public_key, pinned_fingerprint, created_at) VALUES (?, ?, ?, ?)",
		)
		.run(peer.deviceId, peer.publicKey, fingerprintPublicKey(peer.publicKey), now);
	store.db
		.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, coordinator_id, group_id, membership_epoch, status, created_at, updated_at)
		VALUES ('managed-work', 'Work', 'managed_project', 'coordinator', 'coordinator-1', 'group-1', 1, 'active', ?, ?)`)
		.run(now, now);
	for (const deviceId of [localId, peer.deviceId]) {
		store.db
			.prepare(
				"INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch, updated_at) VALUES ('managed-work', ?, 'member', 'active', 1, ?)",
			)
			.run(deviceId, now);
	}
	const app = syncProtocolRoutes(() => store);
	setSyncResetState(
		store.db,
		{ generation: 1, snapshot_id: "admission-fixture", baseline_cursor: null },
		"managed-work",
	);
	return {
		directory,
		store,
		localId,
		localKey,
		peer,
		other,
		refresh: (keys = {}, options: { groupIds?: string[] } = {}) =>
			refreshTestScopeRows(
				store.db,
				{ [localId]: localKey, [peer.deviceId]: peer.publicKey, ...keys },
				options,
			),
		request(
			path: string,
			signingKeys = peer.keysDir,
			options: { method?: "GET" | "POST"; body?: Record<string, unknown>; deviceId?: string } = {},
		) {
			const url = `http://localhost${path}`;
			const method = options.method ?? "GET";
			const body = options.body === undefined ? undefined : JSON.stringify(options.body);
			const headers = buildDirectPeerAuthHeaders({
				deviceId: options.deviceId ?? peer.deviceId,
				recipientId: localId,
				method,
				url,
				bodyBytes: body === undefined ? Buffer.alloc(0) : Buffer.from(body),
				keysDir: signingKeys,
			});
			headers[SYNC_CAPABILITY_HEADER] = "scoped";
			headers["Content-Type"] = "application/json";
			return app.request(url, { method, headers, body });
		},
		close() {
			store.close();
			vi.unstubAllEnvs();
			rmSync(directory, { recursive: true, force: true });
		},
	};
}

let root: ReturnType<typeof createSigningKeyRoot>;
beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date("2026-10-07T00:00:00.000Z"));
	vi.stubGlobal(
		"fetch",
		vi.fn(() => {
			throw new Error("Unexpected network call");
		}),
	);
	root = createSigningKeyRoot();
});
afterEach(() => {
	root.close();
	vi.unstubAllGlobals();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

async function olderProjectPullFixture() {
	const { db } = root.store;
	const source = "older-work";
	const project = "https://git.example.test/work.git";
	db.exec(`INSERT INTO replication_scopes(scope_id,label,kind,authority_type,coordinator_id,group_id,membership_epoch,status,created_at,updated_at)
		SELECT '${source}','Older work','team',authority_type,coordinator_id,group_id,membership_epoch,status,created_at,updated_at
		FROM replication_scopes WHERE scope_id = 'managed-work';
		INSERT INTO scope_memberships(scope_id,device_id,role,status,membership_epoch,updated_at)
		SELECT '${source}',device_id,role,status,membership_epoch,updated_at FROM scope_memberships WHERE scope_id = 'managed-work';`);
	db.prepare(`INSERT INTO project_scope_mappings(workspace_identity,project_pattern,scope_id,source,created_at,updated_at)
		VALUES (?,?,'managed-work','project_boundary_migration','now','now')`).run(project, project);
	recordProjectBoundaryMigration(db, {
		sourceScopeId: source,
		boundaryScopeId: "managed-work",
		state: "committed",
		generation: 1,
	});
	setSyncResetState(
		db,
		{ generation: 1, snapshot_id: "older-start", baseline_cursor: null },
		source,
	);
	const sessionId = db
		.prepare("INSERT INTO sessions(started_at,git_remote) VALUES ('now',?)")
		.run(project).lastInsertRowid;
	const otherSessionId = db
		.prepare(
			"INSERT INTO sessions(started_at,git_remote) VALUES ('now','https://git.example.test/other.git')",
		)
		.run().lastInsertRowid;
	for (const [index, origin] of ["local", root.other.deviceId, "local", "local"].entries()) {
		const memoryId = db
			.prepare(`INSERT INTO memory_items(session_id,kind,title,body_text,scope_id,import_key,origin_device_id,visibility,created_at,updated_at)
			VALUES (?,'discovery','Example','Example',?,?,?,'shared','now','now')`)
			.run(
				index >= 2 ? otherSessionId : sessionId,
				source,
				`move-copy-${index}`,
				origin,
			).lastInsertRowid;
		recordReplicationOp(db, {
			memoryId: Number(memoryId),
			deviceId: root.localId,
			scopeId: source,
			opType: "upsert",
			createdAt: `2026-10-07T00:00:0${index}.000Z`,
		});
	}
	await root.refresh();
	root.store.adoptEnsuredDeviceIdentity(root.localId);
	return `/v1/ops?scope_id=${source}&generation=1&snapshot_id=older-start`;
}

it("serves a received copy on a scoped pull without advancing past a pending Project move", async () => {
	const path = await olderProjectPullFixture();
	const response = await root.request(`${path}&limit=2`);
	expect(response.status).toBe(200);
	const page = await response.json();
	expect(page.next_cursor).toBeNull();
	expect(page.ops).toMatchObject([{ entity_id: "move-copy-1" }]);
});

async function seedPullReceiver(receiver: Database.Database, scopeId: string, since: string) {
	initTestSchema(receiver);
	recordTestLocalIdentity(receiver, root.peer.deviceId, root.peer.publicKey);
	const fingerprint = fingerprintPublicKey(root.localKey);
	receiver
		.prepare(`INSERT INTO sync_peers(peer_device_id,public_key,pinned_fingerprint,created_at)
		VALUES (?,?,?,'now')`)
		.run(root.localId, root.localKey, fingerprint);
	receiver
		.prepare(`INSERT INTO replication_scopes(scope_id,label,kind,authority_type,coordinator_id,group_id,membership_epoch,created_at,updated_at)
		VALUES (?,'Older work','team','coordinator','coordinator-1','group-1',1,'now','now')`)
		.run(scopeId);
	const admit =
		receiver.prepare(`INSERT INTO scope_memberships(scope_id,device_id,role,status,membership_epoch,updated_at)
		VALUES (?,?,'member','active',1,'now')`);
	for (const deviceId of [root.localId, root.peer.deviceId]) admit.run(scopeId, deviceId);
	await refreshTestScopeRows(receiver, {
		[root.localId]: root.localKey,
		[root.peer.deviceId]: root.peer.publicKey,
	});
	setReplicationCursor(receiver, root.localId, { lastApplied: since }, scopeId);
	return fingerprint;
}

it("pulls later copies while a Project backup fails and receives the moved copy once", async () => {
	const path = await olderProjectPullFixture();
	const backup = vi.spyOn(root.store.db, "backup").mockRejectedValueOnce(new Error("disk full"));
	await expect(restampLocalProjectMoves(root.store)).rejects.toThrow("disk full");
	backup.mockRestore();

	const receiver = new Database(join(root.directory, "receiver.sqlite"));
	const scopeId = "older-work";
	const since = "2026-10-06T00:00:00.000Z|start";
	try {
		const fingerprint = await seedPullReceiver(receiver, scopeId, since);
		const pull = () =>
			syncScopedPeerPull(receiver, {
				peerDeviceId: root.localId,
				deviceId: root.peer.deviceId,
				baseUrl: "http://localhost",
				keysDir: root.peer.keysDir,
				pinnedFingerprint: fingerprint,
				limit: 1,
				scope: {
					scope_id: scopeId,
					applied_cursor: null,
					sync_reset: {
						scope_id: scopeId,
						generation: 1,
						snapshot_id: "older-start",
						baseline_cursor: null,
						retained_floor_cursor: null,
					},
				},
				requestExecutor: async (_method, url) => {
					const request = new URL(url);
					const response = await root.request(`${request.pathname}${request.search}`);
					return [response.status, await response.json()];
				},
			});
		for (let pass = 0; pass < 3; pass++) {
			expect(await pull()).toMatchObject({ ok: true, opsIn: 1 });
			expect(getReplicationCursor(receiver, root.localId, scopeId)[0]).toBe(since);
		}
		expect(
			receiver.prepare("SELECT import_key FROM memory_items ORDER BY import_key").pluck().all(),
		).toEqual(["move-copy-1", "move-copy-2", "move-copy-3"]);

		await restampLocalProjectMoves(root.store);
		const older = await (
			await root.request(
				`${path}&limit=1&since=${encodeURIComponent(since)}&scan_since=2099%7Cafter`,
			)
		).json();
		expect(older.next_cursor).not.toBe(since);
		expect(older.scan_cursor).toBeUndefined();
		const moved = await (await root.request(scopedOpsPath)).json();
		expect(moved.ops).toMatchObject([{ entity_id: "move-copy-0", scope_id: "managed-work" }]);
		for (let attempt = 0; attempt < 2; attempt++)
			expect(applyReplicationOps(receiver, moved.ops, root.peer.deviceId).errors).toEqual([]);
		expect(
			receiver
				.prepare("SELECT scope_id FROM memory_items WHERE import_key = 'move-copy-0'")
				.pluck()
				.all(),
		).toEqual(["managed-work"]);
	} finally {
		receiver.close();
	}
});

function memoryOp(scopeId: string, opId: string) {
	const now = new Date().toISOString();
	return {
		op_id: opId,
		entity_type: "memory_item",
		entity_id: `${opId}-memory`,
		op_type: "upsert",
		payload_json: JSON.stringify({
			body_text: "Signed push content",
			created_at: now,
			kind: "discovery",
			scope_id: scopeId,
			title: opId,
			updated_at: now,
			visibility: "shared",
			origin_device_id: root.peer.deviceId,
		}),
		clock_rev: 1,
		clock_updated_at: now,
		clock_device_id: root.peer.deviceId,
		device_id: root.peer.deviceId,
		created_at: now,
		scope_id: scopeId,
	};
}

function contentState() {
	return {
		memories: root.store.db.prepare("SELECT * FROM memory_items ORDER BY id").all(),
		operations: root.store.db.prepare("SELECT * FROM replication_ops ORDER BY op_id").all(),
	};
}

function pinOtherKey() {
	root.store.db
		.prepare(
			"UPDATE sync_peers SET public_key = ?, pinned_fingerprint = ? WHERE peer_device_id = ?",
		)
		.run(root.other.publicKey, fingerprintPublicKey(root.other.publicKey), root.peer.deviceId);
}

/**
 * A scope of another group that both devices belong to, proven for the peer's
 * given key. The peer can be enrolled there under a key managed-work's group
 * does not prove.
 */
async function seedOtherGroupScope(peerKey = root.peer.publicKey) {
	const now = new Date().toISOString();
	root.store.db
		.prepare(
			"INSERT OR IGNORE INTO replication_scopes(scope_id, label, kind, authority_type, coordinator_id, group_id, membership_epoch, status, created_at, updated_at) VALUES ('other-work', 'Other', 'user', 'coordinator', 'coordinator-1', 'group-2', 1, 'active', ?, ?)",
		)
		.run(now, now);
	for (const deviceId of [root.localId, root.peer.deviceId]) {
		root.store.db
			.prepare(
				"INSERT OR IGNORE INTO scope_memberships(scope_id, device_id, role, status, membership_epoch, updated_at) VALUES ('other-work', ?, 'member', 'active', 1, ?)",
			)
			.run(deviceId, now);
	}
	await root.refresh({ [root.peer.deviceId]: peerKey }, { groupIds: ["group-2"] });
}

async function seedProtectedMemory(opId: string) {
	await root.refresh();
	const op = memoryOp("managed-work", opId);
	const response = await root.request("/v1/ops", root.peer.keysDir, {
		method: "POST",
		body: { sync_capability: "scoped", ops: [op] },
	});
	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({ applied: 1 });
	return op.entity_id;
}

const defaultSpace = "team:group-1:default";
const joinPath = "/api/coordinator/admin/join-requests/request-a/approve";

function approveWithLegacyPreference(admin: MemoryStore) {
	const coordinatorId = "https://coordinator.example.invalid";
	writeFileSync(
		String(process.env.CODEMEM_CONFIG),
		JSON.stringify({
			sync_coordinator_url: coordinatorId,
			sync_coordinator_group: "group-1",
			sync_coordinator_admin_secret: "fixture",
		}),
	);
	admin.db
		.prepare(`INSERT INTO coordinator_group_preferences
		(coordinator_id, group_id, default_space_scope_id, auto_grant_default_space_on_join, updated_at)
		VALUES (?, 'group-1', ?, 1, ?)`)
		.run(coordinatorId, defaultSpace, new Date().toISOString());
	return syncRoutes(() => admin).request(joinPath, { method: "POST" });
}

function mockJoinCoordinator() {
	const grant = vi.fn(() =>
		Response.json({
			membership: { scope_id: defaultSpace, device_id: root.other.deviceId, status: "active" },
		}),
	);
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL) => {
			const path = new URL(String(input)).pathname;
			if (path === "/v1/admin/join-requests/approve")
				return Response.json({
					request: {
						request_id: "request-a",
						group_id: "group-1",
						device_id: root.other.deviceId,
						status: "approved",
					},
				});
			if (path === "/v1/admin/groups/group-1/scopes")
				return Response.json({ items: [{ scope_id: defaultSpace, kind: "team_default" }] });
			if (path.endsWith("/members")) return grant();
			throw new Error("Unexpected coordinator call");
		}),
	);
	return grant;
}

describe("approval of a coordinator join request", () => {
	it("enrolls the device without granting any scope, even with the old preference enabled", async () => {
		const admin = new MemoryStore(join(root.directory, "admin.sqlite"));
		const grant = mockJoinCoordinator();
		try {
			const response = await approveWithLegacyPreference(admin);
			expect(response.status).toBe(200);
			expect(await response.json()).toMatchObject({ request: { status: "approved" } });
			expect(grant).not.toHaveBeenCalled();
		} finally {
			admin.close();
		}
	});

	it("keeps serving existing members and refuses the newly approved device on a non-admin replica", async () => {
		await seedProtectedMemory("default-space-content");
		const admin = new MemoryStore(join(root.directory, "admin.sqlite"));
		const grant = mockJoinCoordinator();
		try {
			const response = await approveWithLegacyPreference(admin);
			expect(response.status).toBe(200);
		} finally {
			admin.close();
			writeFileSync(String(process.env.CODEMEM_CONFIG), "{}");
		}
		const db = root.store.db;
		db.prepare(
			"UPDATE replication_scopes SET scope_id = ?, kind = 'team_default' WHERE scope_id = 'managed-work'",
		).run(defaultSpace);
		db.prepare("UPDATE scope_memberships SET scope_id = ? WHERE scope_id = 'managed-work'").run(
			defaultSpace,
		);
		db.prepare("UPDATE memory_items SET scope_id = ? WHERE scope_id = 'managed-work'").run(
			defaultSpace,
		);
		if (grant.mock.calls.length > 0) {
			db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch, updated_at)
			 VALUES (?, ?, 'member', 'active', 1, ?)`).run(
				defaultSpace,
				root.other.deviceId,
				new Date().toISOString(),
			);
		}
		await root.refresh({ [root.other.deviceId]: root.other.publicKey });
		setSyncResetState(
			db,
			{ generation: 1, snapshot_id: "admission-fixture", baseline_cursor: null },
			defaultSpace,
		);
		const path = `/v1/snapshot?scope_id=${encodeURIComponent(defaultSpace)}&generation=1&snapshot_id=admission-fixture`;
		const existing = await root.request(path);
		expect(existing.status).toBe(200);
		expect(await existing.text()).toContain("Signed push content");
		db.prepare(`INSERT INTO sync_peers(peer_device_id, public_key, pinned_fingerprint, created_at)
		 VALUES (?, ?, ?, ?)`).run(
			root.other.deviceId,
			root.other.publicKey,
			fingerprintPublicKey(root.other.publicKey),
			new Date().toISOString(),
		);
		const joined = await root.request(path, root.other.keysDir, { deviceId: root.other.deviceId });
		expect(joined.status).toBe(409);
		expect(await joined.text()).not.toContain("Signed push content");
	});
});

function existingMemoryMutation(
	opType: "upsert" | "delete",
	scopeId: string,
	entityId: string,
	opId: string,
) {
	return {
		...memoryOp(scopeId, opId),
		entity_id: entityId,
		op_type: opType,
		clock_rev: 2,
		payload_json:
			opType === "delete"
				? null
				: JSON.stringify({
						scope_id: scopeId,
						title: null,
						body_text: null,
						kind: "discovery",
						visibility: "shared",
						updated_at: new Date().toISOString(),
						origin_device_id: root.peer.deviceId,
					}),
	};
}

async function accessCleanup(entityId: string) {
	const path = join(root.directory, "access-cleanup.sqlite");
	await root.store.db.backup(path);
	const sender = new Database(path);
	initTestSchema(sender);
	try {
		const opId = recordAccessCleanupOp(sender, {
			importKey: entityId,
			deviceId: root.peer.deviceId,
			cleanupScopeId: "managed-work",
			clockRev: 3,
			clockUpdatedAt: new Date().toISOString(),
			opId: "origin-access-cleanup",
		});
		return sender.prepare("SELECT * FROM replication_ops WHERE op_id = ?").get(opId);
	} finally {
		sender.close();
	}
}

describe("managed authorization for the existing row behind another scope's operation", () => {
	const cases = (["upsert", "delete"] as const).flatMap((opType) => [
		{ opType, entityType: "memory_item", omitScope: false },
		{ opType, entityType: "memory_itemx", omitScope: false },
		{ opType, entityType: "memory_itemx", omitScope: true },
	]);
	it.each(cases)(
		"rejects $entityType $opType of managed content atomically (omitted operation scope: $omitScope), and applies only a supported label with correct keys",
		async ({ opType, entityType, omitScope }) => {
			// Arrange: C contains protected content; B is pinned but only A is enrolled in C.
			const entityId = await seedProtectedMemory(`protected-${opType}-seed`);
			await seedOtherGroupScope(root.other.publicKey);
			pinOtherKey();
			const before = contentState();
			const { scope_id: declaredScope, ...mutationFields } = existingMemoryMutation(
				opType,
				"other-work",
				entityId,
				`other-labeled-${opType}`,
			);
			const labeledMutation = { ...mutationFields, entity_type: entityType };
			const mutation = omitScope
				? labeledMutation
				: { ...labeledMutation, scope_id: declaredScope };
			// Act: the first operation is allowed for B, but the second targets the stored C row.
			const status = await root.request("/v1/status", root.other.keysDir);
			const denied = await root.request("/v1/ops", root.other.keysDir, {
				method: "POST",
				body: {
					sync_capability: "unsupported",
					ops: [memoryOp("other-work", `allowed-before-${opType}`), mutation],
				},
			});
			// Assert: neither content preservation via COALESCE nor deletion can bypass C's grant.
			expect(status.status).toBe(200);
			expect(denied.status).toBe(409);
			expect(await denied.json()).toMatchObject({
				error: "reset_required",
				reason: "missing_scope",
				scope_id: null,
			});
			expect(contentState()).toEqual(before);
			// Arrange: restore A and keep the control mutation inside C, not across scopes.
			root.store.db
				.prepare("UPDATE sync_peers SET public_key = ?, pinned_fingerprint = ?")
				.run(root.peer.publicKey, fingerprintPublicKey(root.peer.publicKey));
			const { scope_id: controlScope, ...controlFields } = existingMemoryMutation(
				opType,
				"managed-work",
				entityId,
				`within-managed-${opType}`,
			);
			const labeledControl = { ...controlFields, entity_type: entityType };
			const control = omitScope ? labeledControl : { ...labeledControl, scope_id: controlScope };
			// Act.
			const permitted = await root.request("/v1/ops", root.peer.keysDir, {
				method: "POST",
				body: { sync_capability: "unsupported", ops: [control] },
			});
			// Assert: with valid C keys the memory label applies, and an unsupported label writes nothing.
			const supported = entityType === "memory_item";
			expect(permitted.status).toBe(200);
			expect(await permitted.json()).toMatchObject(
				supported ? { applied: 1, rejected: 0 } : { applied: 0, rejected: 1 },
			);
			expect(
				root.store.db
					.prepare(
						"SELECT scope_id, title, body_text, active FROM memory_items WHERE import_key = ?",
					)
					.get(entityId),
			).toEqual({
				scope_id: "managed-work",
				title: `protected-${opType}-seed`,
				body_text: "Signed push content",
				active: supported && opType === "delete" ? 0 : 1,
			});
		},
	);
});

describe("managed authorization for every duplicate import key row", () => {
	const cases = (["upsert", "delete"] as const).flatMap((opType) => [
		{ opType, entityType: "memory_item" },
		{ opType, entityType: "memory_itemx" },
	]);
	it.each(cases)(
		"rejects $entityType $opType when the first duplicate is in another group and the later duplicate is managed",
		async ({ opType, entityType }) => {
			// Arrange: use real signing-key evidence, then put U before M under the same key K.
			await root.refresh();
			const otherId = await seedOtherGroupMemory(`duplicate-${opType}-seed`);
			const entityId = `duplicate-${opType}-seed-memory`;
			const inserted = root.store.db
				.prepare(`INSERT INTO memory_items(
			session_id, kind, title, body_text, confidence, tags_text, created_at, updated_at,
			metadata_json, import_key, origin_device_id, rev, visibility, scope_id, active
		) SELECT session_id, kind, 'Protected duplicate title', 'Protected duplicate body',
			confidence, tags_text, created_at, updated_at,
			json_set(metadata_json, '$.scope_id', 'managed-work'), import_key, origin_device_id,
			rev, visibility, 'managed-work', active FROM memory_items WHERE id = ?`)
				.run(otherId);
			expect(Number(inserted.lastInsertRowid)).toBeGreaterThan(otherId);
			expect(
				root.store.db
					.prepare("SELECT scope_id FROM memory_items WHERE import_key = ? ORDER BY id")
					.all(entityId),
			).toEqual([{ scope_id: "other-work" }, { scope_id: "managed-work" }]);
			// Freeze the old LIMIT 1 lookup's misleading result as part of the fixture contract.
			expect(
				root.store.db
					.prepare("SELECT scope_id FROM memory_items WHERE import_key = ? LIMIT 1")
					.get(entityId),
			).toEqual({ scope_id: "other-work" });
			await seedOtherGroupScope(root.other.publicKey);
			pinOtherKey();
			const before = contentState();
			const mutation = {
				...existingMemoryMutation(
					opType,
					"other-work",
					entityId,
					`duplicate-${entityType}-${opType}-denied`,
				),
				entity_type: entityType,
			};
			// Act: B is authenticated and enrolled in U, but does not match M's retained enrollment.
			const status = await root.request("/v1/status", root.other.keysDir);
			const response = await root.request("/v1/ops", root.other.keysDir, {
				method: "POST",
				body: {
					sync_capability: "unsupported",
					ops: [memoryOp("other-work", `other-before-duplicate-${opType}`), mutation],
				},
			});
			// Assert: inspect all stored scopes and reject before either operation can mutate data.
			expect(status.status).toBe(200);
			expect(response.status).toBe(409);
			expect(await response.json()).toMatchObject({
				error: "reset_required",
				reason: "missing_scope",
				scope_id: null,
			});
			expect(contentState()).toEqual(before);
		},
	);
});

describe("origin cleanup after managed membership revocation", () => {
	it("permits historic origin cleanup through a retained direct pin without permitting new managed content access", async () => {
		// Arrange: a direct pin remains trusted after its managed membership is revoked.
		const entityId = await seedProtectedMemory("revoked-cleanup-seed");
		root.store.db
			.prepare(
				"UPDATE scope_memberships SET status = 'revoked' WHERE scope_id = 'managed-work' AND device_id = ?",
			)
			.run(root.peer.deviceId);
		const cleanup = await accessCleanup(entityId);
		const before = contentState();
		// Act: ordinary mutation still requires current access to the stored managed row.
		const denied = await root.request("/v1/ops", root.peer.keysDir, {
			method: "POST",
			body: {
				sync_capability: "unsupported",
				ops: [existingMemoryMutation("upsert", "managed-work", entityId, "revoked-content-update")],
			},
		});
		// Assert: the cleanup exception cannot grant content access.
		expect(denied.status).toBe(409);
		expect(await denied.json()).toMatchObject({ reason: "missing_scope" });
		expect(contentState()).toEqual(before);
		// Act: use the SDK's access_cleanup control, signed by the original content source.
		const permitted = await root.request("/v1/ops", root.peer.keysDir, {
			method: "POST",
			body: { sync_capability: "unsupported", ops: [cleanup] },
		});
		// Assert: current membership is unnecessary for origin-owned removal.
		expect(permitted.status).toBe(200);
		expect(await permitted.json()).toMatchObject({ applied: 1, rejected: 0 });
		expect(
			root.store.db.prepare("SELECT 1 FROM memory_items WHERE import_key = ?").get(entityId),
		).toBeUndefined();
	});
});

describe("direct requests for a scope the peer may not use", () => {
	const refusal = {
		error: "reset_required",
		reset_required: true,
		sync_capability: LOCAL_SYNC_CAPABILITY,
		reason: "missing_scope",
		scope_id: null,
	};
	it.each([
		[
			"a push",
			"/v1/ops",
			{
				method: "POST" as const,
				body: { scope_id: "not-granted", sync_capability: "scoped", ops: [] },
			},
		],
		["an ops read", "/v1/ops?scope_id=not-granted", {}],
		["a snapshot read", "/v1/snapshot?scope_id=not-granted", {}],
		["a status read", "/v1/status?scope_id=not-granted", {}],
	])("refuses %s without the default stream's reset boundary", async (_label, path, options) => {
		// Arrange: the default stream has a boundary the refusal could disclose.
		getSyncResetState(root.store.db);
		const contentBefore = contentState();
		// Act
		const response = await root.request(path, root.peer.keysDir, options);
		// Assert
		expect(response.status).toBe(409);
		expect(await response.json()).toEqual(refusal);
		expect(contentState()).toEqual(contentBefore);
	});
});

describe("direct status without a named scope", () => {
	it("still returns the default stream's reset boundary", async () => {
		const boundary = getSyncResetState(root.store.db);

		const response = await root.request("/v1/status", root.peer.keysDir);

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ sync_reset: { ...boundary, scope_id: null } });
	});
});

describe("unknown scope rejection does not allocate caller-selected reset boundaries", () => {
	it.each(["legacy", "unsupported"])(
		"rejects repeated authenticated %s pushes without disclosing the default reset boundary",
		async (mode) => {
			// Arrange: preserve every existing per-scope boundary and any initialized global row.
			const existingScopes = root.store.db
				.prepare(
					"SELECT * FROM sync_reset_state_v2 WHERE scope_id <> 'local-default' ORDER BY scope_id",
				)
				.all();
			const globalBefore = root.store.db
				.prepare("SELECT * FROM sync_reset_state_v2 WHERE scope_id = 'local-default'")
				.get();
			const contentBefore = contentState();
			let globalBoundary: ReturnType<typeof getSyncResetState> | undefined;
			for (const index of [1, 2, 3, 4]) {
				const scopeId = `${mode}-unknown-scope-${index}`;
				// The unknown entity label reaches the managed reset-rejection path, not the
				// older memory_item scope_rejected path; its valid mutation shape is covered above.
				const op = {
					...memoryOp(scopeId, `${mode}-unknown-op-${index}`),
					entity_type: "memory_itemx",
				};
				const body: Record<string, unknown> = { ops: [op] };
				if (mode === "unsupported") body.sync_capability = "unsupported";
				// Act: no envelope scope_id is supplied and each operation claims a new unknown ID.
				const response = await root.request("/v1/ops", root.peer.keysDir, { method: "POST", body });
				const payload = await response.json();
				const currentBoundary = getSyncResetState(root.store.db);
				globalBoundary ??= currentBoundary;
				// Assert: echo the offending ID, and nothing about the default stream.
				expect(response.status).toBe(409);
				expect(payload).toEqual({
					error: "reset_required",
					reset_required: true,
					sync_capability: LOCAL_SYNC_CAPABILITY,
					reason: "missing_scope",
					scope_id: scopeId,
				});
				expect(currentBoundary).toEqual(globalBoundary);
				expect(
					root.store.db
						.prepare(
							"SELECT * FROM sync_reset_state_v2 WHERE scope_id <> 'local-default' ORDER BY scope_id",
						)
						.all(),
				).toEqual(existingScopes);
				expect(
					root.store.db.prepare("SELECT COUNT(*) FROM sync_reset_state_v2").pluck().get(),
				).toBe(existingScopes.length + 1);
				expect(contentState()).toEqual(contentBefore);
			}
			// A missing global boundary may initialize once; an existing one remains unchanged.
			const globalAfter = root.store.db
				.prepare("SELECT * FROM sync_reset_state_v2 WHERE scope_id = 'local-default'")
				.get();
			expect(globalAfter).toBeDefined();
			if (globalBefore) expect(globalAfter).toEqual(globalBefore);
		},
	);
});

async function seedOtherGroupMemory(opId: string) {
	await seedOtherGroupScope();
	const response = await root.request("/v1/ops", root.peer.keysDir, {
		method: "POST",
		body: { sync_capability: "scoped", ops: [memoryOp("other-work", opId)] },
	});
	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({ applied: 1 });
	const memoryId = root.store.db
		.prepare("SELECT id FROM memory_items WHERE import_key = ?")
		.pluck()
		.get(`${opId}-memory`) as number | undefined;
	if (!memoryId) throw new Error("fixture_memory_missing");
	return memoryId;
}

async function oldSideReassignment(
	operationId: string,
	memoryId: number,
	scopes = { oldScopeId: "other-work", newScopeId: "managed-work" },
) {
	// Build both mirrors on a sender copy so the receiver cannot deduplicate the POST.
	const path = join(root.directory, `${operationId}.sqlite`);
	await root.store.db.backup(path);
	const sender = new Database(path);
	initTestSchema(sender);
	try {
		const { oldOpId } = recordScopeReassignment(sender, {
			operationId,
			memoryId,
			...scopes,
			deviceId: root.peer.deviceId,
			createdAt: new Date().toISOString(),
		});
		expect(
			sender
				.prepare("SELECT COUNT(*) FROM replication_ops WHERE op_type = 'reassign_scope'")
				.pluck()
				.get(),
		).toBe(2);
		expect(
			root.store.db.prepare("SELECT 1 FROM replication_ops WHERE op_id = ?").get(oldOpId),
		).toBeUndefined();
		const op = sender.prepare("SELECT * FROM replication_ops WHERE op_id = ?").get(oldOpId);
		if (!op) throw new Error("fixture_reassignment_missing");
		return op;
	} finally {
		sender.close();
	}
}

describe("managed destinations of an old-side reassignment from another group", () => {
	it.each(["peer", "local"])(
		"applies the old side without the destination when the %s signing key differs from its enrollment",
		async (mismatch) => {
			// Arrange: the old scope is another group's and contains a real peer-origin memory.
			// The old side retires only that copy and writes nothing in the destination, so, as on
			// the pull path, it needs the old scope alone.
			await root.refresh();
			root.store.db
				.prepare("UPDATE sync_peers SET public_key = ?, pinned_fingerprint = ?")
				.run(root.peer.publicKey, fingerprintPublicKey(root.peer.publicKey));
			const memoryId = await seedOtherGroupMemory(`destination-${mismatch}-seed`);
			let signingKeys = root.peer.keysDir;
			if (mismatch === "peer") {
				await seedOtherGroupScope(root.other.publicKey);
				pinOtherKey();
				signingKeys = root.other.keysDir;
			} else {
				await root.refresh({ [root.localId]: root.other.publicKey }, { groupIds: ["group-1"] });
			}
			const op = await oldSideReassignment(`destination-${mismatch}-old-side`, memoryId);
			// Act: submit only the old mirror, not the managed/new mirror.
			const status = await root.request("/v1/status", signingKeys);
			const response = await root.request("/v1/ops", signingKeys, {
				method: "POST",
				body: { sync_capability: "scoped", sync_features: ["reassign_scope"], ops: [op] },
			});
			// Assert: the old copy is retired and the destination holds nothing new.
			expect(status.status).toBe(200);
			expect(response.status).toBe(200);
			expect(await response.json()).toMatchObject({ applied: 1, rejected: 0 });
			expect(
				root.store.db
					.prepare("SELECT scope_id, active FROM memory_items WHERE import_key = ?")
					.all(`destination-${mismatch}-seed-memory`),
			).toEqual([{ scope_id: "other-work", active: 0 }]);
		},
	);

	it("applies the same old-side reassignment when both actual keys match managed destination evidence", async () => {
		// Arrange: the SDK creates a valid mirrored operation and only its old side is sent.
		await root.refresh();
		const memoryId = await seedOtherGroupMemory("destination-permitted-seed");
		const op = await oldSideReassignment("destination-permitted", memoryId);
		// Act.
		const response = await root.request("/v1/ops", root.peer.keysDir, {
			method: "POST",
			body: { sync_capability: "scoped", sync_features: ["reassign_scope"], ops: [op] },
		});
		// Assert: this payload passes validation and reaches the old-side metadata update.
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ applied: 1, rejected: 0 });
		const row = root.store.db
			.prepare("SELECT active, metadata_json FROM memory_items WHERE id = ?")
			.get(memoryId) as { active: number; metadata_json: string };
		expect(row.active).toBe(0);
		expect(JSON.parse(row.metadata_json)).toMatchObject({
			last_scope_reassignment: { new_scope_id: "managed-work", side: "old" },
		});
	});
});

/** Both mirrors of a move of `memoryId` from other-work to managed-work, built on a sender copy. */
async function moveMirrors(operationId: string, memoryId: number) {
	const path = join(root.directory, `${operationId}-mirrors.sqlite`);
	await root.store.db.backup(path);
	const sender = new Database(path);
	initTestSchema(sender);
	try {
		const { oldOpId, newOpId } = recordScopeReassignment(sender, {
			operationId,
			memoryId,
			oldScopeId: "other-work",
			newScopeId: "managed-work",
			deviceId: root.peer.deviceId,
			createdAt: new Date().toISOString(),
		});
		const read = (opId: string) => {
			const op = sender.prepare("SELECT * FROM replication_ops WHERE op_id = ?").get(opId);
			if (!op) throw new Error("fixture_reassignment_missing");
			return op as Record<string, unknown>;
		};
		return { oldOp: read(oldOpId), newOp: read(newOpId) };
	} finally {
		sender.close();
	}
}

function memoryRows(entityId: string) {
	return root.store.db
		.prepare("SELECT scope_id, active FROM memory_items WHERE import_key = ? ORDER BY id")
		.all(entityId);
}

function pushMove(ops: unknown[], signingKeys = root.peer.keysDir) {
	return root.request("/v1/ops", signingKeys, {
		method: "POST",
		body: { sync_capability: "scoped", sync_features: ["reassign_scope"], ops },
	});
}

/** The peer stays enrolled in managed-work, but other-work proves only another key for it. */
async function unprovePeerInOtherWork() {
	await root.refresh();
	await seedOtherGroupScope(root.other.publicKey);
}

describe("pushed moves between Projects", () => {
	it("accepts the new side on a device that is only in the destination Project", async () => {
		// Arrange: build the move where the copy exists, then remove the copy and the older
		// Project from this device, which now knows only the destination.
		await root.refresh();
		const memoryId = await seedOtherGroupMemory("destination-only-seed");
		const entityId = "destination-only-seed-memory";
		const { newOp } = await moveMirrors("destination-only", memoryId);
		root.store.db.prepare("DELETE FROM memory_items WHERE import_key = ?").run(entityId);
		root.store.db.prepare("DELETE FROM scope_memberships WHERE scope_id = 'other-work'").run();
		root.store.db.prepare("DELETE FROM replication_scopes WHERE scope_id = 'other-work'").run();

		// Act
		const response = await pushMove([newOp]);

		// Assert
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ applied: 1, rejected: 0 });
		expect(memoryRows(entityId)).toEqual([{ scope_id: "managed-work", active: 1 }]);
	});

	it("refuses the new side from a sender not proven in the Project of a stored copy", async () => {
		// Arrange: this device holds the copy in other-work.
		await root.refresh();
		const memoryId = await seedOtherGroupMemory("held-copy-seed");
		const { newOp } = await moveMirrors("held-copy", memoryId);
		await unprovePeerInOtherWork();
		const before = contentState();

		// Act
		const response = await pushMove([newOp]);

		// Assert: fails closed and writes nothing.
		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject({
			error: "reset_required",
			reason: "missing_scope",
			scope_id: null,
		});
		expect(contentState()).toEqual(before);
	});

	it("moves the stored copy for a sender proven in both Projects", async () => {
		// Arrange
		await root.refresh();
		const memoryId = await seedOtherGroupMemory("proven-move-seed");
		const { oldOp, newOp } = await moveMirrors("proven-move", memoryId);

		// Act
		const response = await pushMove([oldOp, newOp]);

		// Assert
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ applied: 2, rejected: 0 });
		const rows = memoryRows("proven-move-seed-memory") as Array<{
			scope_id: string;
			active: number;
		}>;
		expect(rows.filter((row) => row.active === 1)).toEqual([
			{ scope_id: "managed-work", active: 1 },
		]);
	});

	it("refuses the old side from a sender not proven in the older Project, leaving its copy in place", async () => {
		// Arrange: the sender is still proven in the destination, but not where the copy is.
		await root.refresh();
		const memoryId = await seedOtherGroupMemory("old-side-seed");
		const { oldOp } = await moveMirrors("old-side", memoryId);
		await unprovePeerInOtherWork();
		const before = contentState();

		// Act
		const response = await pushMove([oldOp]);

		// Assert: the copy is not retired and the op is not recorded.
		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject({
			reason: "missing_scope",
			scope_id: "other-work",
		});
		expect(memoryRows("old-side-seed-memory")).toEqual([{ scope_id: "other-work", active: 1 }]);
		expect(contentState()).toEqual(before);
	});
});

describe("scope denials a peer sees", () => {
	const run = (sql: string) => root.store.db.prepare(sql).run();
	const set = (column: string, value: string | number) =>
		run(
			`UPDATE replication_scopes SET ${column} = ${typeof value === "string" ? `'${value}'` : value} WHERE scope_id = 'managed-work'`,
		);
	/** States of managed-work the peer must not be able to tell apart, each with its undo. */
	const states: Record<string, { apply: () => void; undo: () => void }> = {
		inactive: { apply: () => set("status", "inactive"), undo: () => set("status", "active") },
		"stale epoch": {
			apply: () => set("membership_epoch", 2),
			undo: () => set("membership_epoch", 1),
		},
		"colliding local scope": {
			apply: () => set("authority_type", "local"),
			undo: () => set("authority_type", "coordinator"),
		},
	};

	async function denial() {
		const pull = await root.request(scopedOpsPath);
		const push = await root.request("/v1/ops", root.peer.keysDir, {
			method: "POST",
			body: { sync_capability: "scoped", ops: [memoryOp("managed-work", "probe")] },
		});
		return {
			pull: { status: pull.status, body: await pull.json() },
			push: { status: push.status, body: await push.json() },
		};
	}

	it.each(Object.keys(states))(
		"answers %s exactly as for a scope this device does not know",
		async (state) => {
			// Arrange
			await root.refresh();
			const before = contentState();
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

			// Act: the state, then the same scope with no rows at all.
			states[state]?.apply();
			const answer = await denial();
			states[state]?.undo();
			run("DELETE FROM scope_memberships WHERE scope_id = 'managed-work'");
			run("DELETE FROM replication_scopes WHERE scope_id = 'managed-work'");
			const unknown = await denial();

			// Assert: same status and body, nothing written.
			expect(answer).toEqual(unknown);
			expect(unknown.pull).toMatchObject({ status: 409, body: { reason: "missing_scope" } });
			expect(unknown.push.body).toMatchObject({ reason: "missing_scope" });
			expect(contentState()).toEqual(before);
			// The precise reason stays in this device's log.
			const precise = { inactive: "scope_inactive", "stale epoch": "stale_epoch" }[state];
			if (precise) expect(warn).toHaveBeenCalledWith(expect.stringContaining(`reason=${precise}`));
			warn.mockRestore();
		},
	);
});

describe("managed normalized operations in legacy POST envelopes", () => {
	it("rejects a different authenticated peer key before applying a managed operation without envelope scope_id", async () => {
		// Arrange: the pin authenticates B as A's device, but refresh enrolled only A.
		await root.refresh();
		pinOtherKey();
		const before = contentState();
		// Act: the managed scope exists only on the valid signed operation.
		const status = await root.request("/v1/status", root.other.keysDir);
		const response = await root.request("/v1/ops", root.other.keysDir, {
			method: "POST",
			body: { sync_capability: "scoped", ops: [memoryOp("managed-work", "wrong-key-push")] },
		});
		// Assert: reject at scope admission, not authentication or payload validation.
		expect(status.status).toBe(200);
		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject({
			error: "reset_required",
			reason: "missing_scope",
		});
		expect(contentState()).toEqual(before);
	});

	it("rejects raw managed memberships before applying an operation without envelope scope_id", async () => {
		// Arrange: raw device memberships exist, but no refresh retained enrollment proof.
		const before = contentState();
		// Act: correct signatures alone cannot authorize managed content.
		const status = await root.request("/v1/status");
		const response = await root.request("/v1/ops", root.peer.keysDir, {
			method: "POST",
			body: { sync_capability: "scoped", ops: [memoryOp("managed-work", "raw-proof-push")] },
		});
		// Assert.
		expect(status.status).toBe(200);
		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject({
			error: "reset_required",
			reason: "missing_scope",
		});
		expect(contentState()).toEqual(before);
	});

	it("applies a valid managed operation without envelope scope_id using unchanged verified offline evidence", async () => {
		// Arrange: the actual local and peer keys match retained refresh evidence.
		await root.refresh();
		root.store.db
			.prepare(
				"UPDATE scope_membership_cache_state SET last_success_at = '2000-01-01T00:00:00.000Z', last_error = 'coordinator_unavailable'",
			)
			.run();
		const before = root.store.db.prepare("SELECT * FROM scope_membership_cache_state").all();
		// Act: use the same operation shape as the wrong-key regression with a new ID.
		const response = await root.request("/v1/ops", root.peer.keysDir, {
			method: "POST",
			body: { sync_capability: "scoped", ops: [memoryOp("managed-work", "verified-push")] },
		});
		// Assert: the operation is valid and stale timestamps do not expire unchanged proof.
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ applied: 1, rejected: 0 });
		expect(
			root.store.db
				.prepare("SELECT scope_id FROM memory_items WHERE import_key = 'verified-push-memory'")
				.get(),
		).toEqual({ scope_id: "managed-work" });
		expect(root.store.db.prepare("SELECT * FROM scope_membership_cache_state").all()).toEqual(
			before,
		);
	});
});

describe("managed POST admission before applying mixed or misleading envelopes", () => {
	it("rejects the entire batch across another group and managed-work signed by a key enrolled only in the other group", async () => {
		// Arrange: the other group's operation is allowed, but the later managed operation is not.
		await root.refresh();
		await seedOtherGroupScope(root.other.publicKey);
		pinOtherKey();
		const before = contentState();
		// Act: omit envelope scope_id and place the other group's operation first.
		const response = await root.request("/v1/ops", root.other.keysDir, {
			method: "POST",
			body: {
				sync_capability: "scoped",
				ops: [
					memoryOp("other-work", "other-before-rejected"),
					memoryOp("managed-work", "managed-after-rejected"),
				],
			},
		});
		// Assert: no operation can be partially applied before managed admission fails.
		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject({
			error: "reset_required",
			reason: "missing_scope",
		});
		expect(contentState()).toEqual(before);
	});

	it("rejects a managed operation under an otherwise authorized envelope of another group", async () => {
		// Arrange: another scope's envelope must not substitute for the normalized operation's scope.
		await root.refresh();
		await seedOtherGroupScope(root.other.publicKey);
		pinOtherKey();
		const before = contentState();
		// Act.
		const response = await root.request("/v1/ops", root.other.keysDir, {
			method: "POST",
			body: {
				sync_capability: "scoped",
				scope_id: "other-work",
				ops: [memoryOp("managed-work", "managed-under-other")],
			},
		});
		// Assert: the actual managed operation requires its own enrolled signing key.
		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject({
			error: "reset_required",
			reason: "missing_scope",
		});
		expect(contentState()).toEqual(before);
	});

	it.each(["manual", "invite"])(
		"refuses %s scope operations in envelopes without scope_id and writes nothing",
		async (authorityType) => {
			// Arrange: both devices have membership rows that no coordinator refresh can prove.
			root.store.db
				.prepare(
					"UPDATE replication_scopes SET authority_type = ?, coordinator_id = NULL, group_id = NULL",
				)
				.run(authorityType);
			const before = contentState();
			// Act: sign the envelope with the actual directly pinned key.
			const response = await root.request("/v1/ops", root.peer.keysDir, {
				method: "POST",
				body: {
					sync_capability: "scoped",
					ops: [memoryOp("managed-work", "unmanaged-direct-push")],
				},
			});
			// Assert: the answer an ordinary peer without membership gets.
			expect(response.status).toBe(403);
			expect(await response.json()).toMatchObject({
				error: "scope_rejected",
				reason: "missing_scope",
			});
			expect(contentState()).toEqual(before);
		},
	);
});

describe("managed scope admission with actual signed callers", () => {
	it("denies scoped reads from raw managed rows while retaining successful peer authentication", async () => {
		// Arrange: local and peer rows exist, but no refresh retained enrollment evidence.
		// Act.
		const status = await root.request("/v1/status");
		const ops = await root.request(scopedOpsPath);
		// Assert: denial occurs at scope admission, not signature authentication.
		expect(status.status).toBe(200);
		expect(await status.json()).toMatchObject({ authorized_scopes: [] });
		expect(ops.status).toBe(409);
		expect(await ops.json()).toMatchObject({
			error: "reset_required",
			reason: "missing_scope",
			scope_id: null,
		});
	});

	it("advertises and admits refreshed keys, including unchanged verified evidence offline", async () => {
		// Arrange: use the public refresh DTO with the real local and peer SSH keys.
		await root.refresh();
		root.store.db
			.prepare(
				"UPDATE scope_membership_cache_state SET last_success_at = '2000-01-01T00:00:00.000Z', last_error = 'coordinator_unavailable'",
			)
			.run();
		const cacheBefore = root.store.db.prepare("SELECT * FROM scope_membership_cache_state").all();
		// Act.
		const status = await root.request("/v1/status");
		const ops = await root.request(scopedOpsPath);
		// Assert: the routes thread both actual signing keys without refreshing on reads.
		expect(status.status).toBe(200);
		expect(await status.json()).toMatchObject({
			authorized_scopes: [{ scope_id: "managed-work" }],
		});
		expect(ops.status).toBe(200);
		expect(root.store.db.prepare("SELECT * FROM scope_membership_cache_state").all()).toEqual(
			cacheBefore,
		);
	});

	it("does not substitute the enrolled device ID for a different authenticated peer key", async () => {
		// Arrange: authentication accepts a pinned signer under the same device ID,
		// while the coordinator retained evidence only for the originally enrolled key.
		await root.refresh();
		root.store.db
			.prepare(
				"UPDATE sync_peers SET public_key = ?, pinned_fingerprint = ? WHERE peer_device_id = ?",
			)
			.run(root.other.publicKey, fingerprintPublicKey(root.other.publicKey), root.peer.deviceId);
		// Act: sign real requests with the other private key, keeping the enrolled ID.
		const status = await root.request("/v1/status", root.other.keysDir);
		const ops = await root.request(scopedOpsPath, root.other.keysDir);
		// Assert: authentication succeeds but the actual key cannot read the scope.
		expect(status.status).toBe(200);
		expect(await status.json()).toMatchObject({ authorized_scopes: [] });
		expect(ops.status).toBe(409);
		expect(await ops.json()).toMatchObject({ reason: "missing_scope" });
	});

	it("denies a local signer that no longer matches refreshed enrollment", async () => {
		// Arrange: retained local enrollment changes, but local signing files do not.
		await root.refresh({ [root.localId]: root.other.publicKey });
		// Act.
		const status = await root.request("/v1/status");
		const ops = await root.request(scopedOpsPath);
		// Assert: peer membership alone cannot authorize the local endpoint.
		expect(status.status).toBe(200);
		expect(await status.json()).toMatchObject({ authorized_scopes: [] });
		expect(ops.status).toBe(409);
		expect(await ops.json()).toMatchObject({ reason: "missing_scope" });
	});
});

describe("unmanaged direct scope admission", () => {
	it.each(["manual", "invite"])(
		"neither advertises nor admits %s scopes for a pinned member",
		async (authorityType) => {
			// Arrange: a direct peer pin and membership rows that no coordinator refresh can prove.
			root.store.db
				.prepare(
					"UPDATE replication_scopes SET authority_type = ?, coordinator_id = NULL, group_id = NULL",
				)
				.run(authorityType);
			// Act: the pinned signer authenticates, while an unpinned signer still fails auth.
			const status = await root.request("/v1/status");
			const ops = await root.request(scopedOpsPath);
			const untrusted = await root.request("/v1/status", root.other.keysDir);
			// Assert: the scope is treated like one the peer is not a member of.
			expect(status.status).toBe(200);
			expect(await status.json()).toMatchObject({ authorized_scopes: [] });
			expect(ops.status).toBe(409);
			expect(await ops.json()).toMatchObject({ reason: "missing_scope", scope_id: null });
			expect(untrusted.status).toBe(401);
		},
	);
});

describe("pushes that include a Project this device withdrew from", () => {
	it("applies the rest of the batch and skips the withdrawn Project's operations", async () => {
		// Arrange: this device left managed-work, and the peer has since lost it too.
		await seedOtherGroupScope();
		root.store.db
			.prepare(
				`INSERT INTO project_scope_withdrawals(scope_id, canonical_project_identity, group_id, withdrawn_at)
				 VALUES ('managed-work', 'git:example/work', 'group-1', ?)`,
			)
			.run(new Date().toISOString());
		root.store.db
			.prepare(
				"UPDATE scope_memberships SET status = 'revoked' WHERE scope_id = 'managed-work' AND device_id = ?",
			)
			.run(root.peer.deviceId);

		// Act
		const response = await root.request("/v1/ops", root.peer.keysDir, {
			method: "POST",
			body: {
				sync_capability: "scoped",
				ops: [memoryOp("other-work", "sibling-push"), memoryOp("managed-work", "withdrawn-push")],
			},
		});

		// Assert
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ applied: 1, rejected: 0 });
		expect(
			root.store.db
				.prepare("SELECT import_key FROM memory_items ORDER BY import_key")
				.pluck()
				.all(),
		).toEqual(["sibling-push-memory"]);
		expect(
			root.store.db
				.prepare("SELECT op_id FROM replication_ops WHERE op_id = 'withdrawn-push'")
				.get(),
		).toBeUndefined();
	});
});

describe("a transitioned group whose transfer window closed", () => {
	let monotonic = 1_000_000;
	const closeWindow = () => {
		const elapsed = 61 * 60_000;
		vi.setSystemTime(new Date(Date.now() + elapsed));
		monotonic += elapsed;
	};

	async function closedWindow(options: { close?: boolean } = {}) {
		monotonic = 1_000_000;
		vi.spyOn(performance, "now").mockImplementation(() => monotonic);
		prepareScopeServingStore(
			root.store.db,
			{
				coordinatorId: "coordinator-1",
				groupId: "group-1",
				generation: "ddc460b1-6dd8-4489-ab5c-799c2319af62",
			},
			[],
		);
		await root.refresh();
		if (options.close !== false) closeWindow();
	}

	it("answers a scoped pull with a pause, not a reset", async () => {
		await closedWindow();
		const response = await root.request(scopedOpsPath);
		expect(response.status).toBe(503);
		expect(await response.json()).toEqual({ error: "transfer_paused" });
	});

	it("answers a move retraction from the paused scope with a pause and keeps the copy", async () => {
		// Arrange: a peer memory in the transitioned scope, then the peer's old-side move of it.
		await closedWindow({ close: false });
		await seedOtherGroupScope();
		const seeded = await root.request("/v1/ops", root.peer.keysDir, {
			method: "POST",
			body: { sync_capability: "scoped", ops: [memoryOp("managed-work", "retract-seed")] },
		});
		expect(seeded.status).toBe(200);
		const memoryId = root.store.db
			.prepare("SELECT id FROM memory_items WHERE import_key = ?")
			.pluck()
			.get("retract-seed-memory") as number;
		const op = await oldSideReassignment("retract-move", memoryId, {
			oldScopeId: "managed-work",
			newScopeId: "other-work",
		});
		const copy = () =>
			root.store.db.prepare("SELECT scope_id, active FROM memory_items WHERE id = ?").get(memoryId);
		const push = () =>
			root.request("/v1/ops", root.peer.keysDir, {
				method: "POST",
				body: { sync_capability: "scoped", sync_features: ["reassign_scope"], ops: [op] },
			});

		// Act and assert: while the window is closed the retraction is paused and changes nothing.
		closeWindow();
		const paused = await push();
		expect(paused.status).toBe(503);
		expect(await paused.json()).toEqual({ error: "transfer_paused", scope_id: "managed-work" });
		expect(copy()).toEqual({ scope_id: "managed-work", active: 1 });

		// Act and assert: after a verified refresh the same retraction applies.
		await root.refresh();
		const applied = await push();
		expect(applied.status).toBe(200);
		expect(copy()).toEqual({ scope_id: "managed-work", active: 0 });
	});

	it("answers a push with a pause and applies nothing", async () => {
		await closedWindow();
		const before = contentState();
		const response = await root.request("/v1/ops", root.peer.keysDir, {
			method: "POST",
			body: { sync_capability: "scoped", ops: [memoryOp("managed-work", "paused-push")] },
		});
		expect(response.status).toBe(503);
		// The push named the scope, so the answer names it and the peer holds back only it.
		expect(await response.json()).toEqual({ error: "transfer_paused", scope_id: "managed-work" });
		expect(contentState()).toEqual(before);
	});
});
