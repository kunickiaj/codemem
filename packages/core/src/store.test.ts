import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { ed25519KeyId } from "./coordinator-ed25519-key-id.js";
import { tableExists } from "./db.js";
import { seedEarlierProjectMapping } from "./earlier-project-mapping-test-fixtures.js";
import { seedEarlierProjectMove } from "./earlier-project-move-test-fixtures.js";
import { buildFilterClauses, buildFilterClausesWithContext } from "./filters.js";
import { backfillScopeIds, ensureScopeBackfillScopes } from "./scope-backfill.js";
import { refreshScopeMembershipCache } from "./scope-membership-cache.js";
import {
	cacheMember,
	cacheScope,
	cacheWireSnapshot,
} from "./scope-membership-cache-test-fixtures.js";
import { MemoryStore } from "./store.js";
import { setSyncDaemonPhase } from "./sync-daemon.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import { ensureDeviceIdentity, loadPublicKey } from "./sync-identity.js";
import { loadReplicationOpsSince } from "./sync-replication.js";
import { insertTestSession } from "./test-utils.js";
import { vectorStoreExists } from "./vector-layout.js";
import * as vectors from "./vectors.js";

vi.mock("node:child_process", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:child_process")>()),
	execFileSync: vi.fn(() => {
		throw new Error("External subprocess disabled in tests");
	}),
}));

async function refreshStoreScope(
	store: MemoryStore,
	scopeId: string,
	keysDir: string,
): Promise<void> {
	ensureDeviceIdentity(store.db, { keysDir, deviceId: store.deviceId });
	const publicKey = loadPublicKey(keysDir);
	if (!publicKey) throw new Error("Missing fixture signing key");
	const scope = cacheScope({
		scope_id: scopeId,
		coordinator_id: "coord-test",
		group_id: "group-test",
		membership_epoch: 0,
	});
	const snapshot = cacheWireSnapshot(scope, [cacheMember(scope, store.deviceId)]);
	const item = snapshot.items[0];
	if (!item) throw new Error("Missing fixture enrollment");
	item.enrollment.public_key = publicKey;
	item.enrollment.fingerprint = fingerprintPublicKey(publicKey);
	item.key_id = (await ed25519KeyId(publicKey)) ?? "";
	expect(
		await refreshScopeMembershipCache(store.db, {
			coordinatorId: "coord-test",
			groupIds: ["group-test"],
			fetchers: {
				listScopes: async () => ({ version: 1, items: [scope] }),
				getScopeSnapshot: async () => snapshot,
			},
		}),
	).toMatchObject({ status: "refreshed" });
}

function createStoreFixture() {
	const prev = {
		config: process.env.CODEMEM_CONFIG,
		actorId: process.env.CODEMEM_ACTOR_ID,
		actorDisplayName: process.env.CODEMEM_ACTOR_DISPLAY_NAME,
		crossSessionDedupWindowMs: process.env.CODEMEM_MEMORY_CROSS_SESSION_DEDUP_WINDOW_MS,
		debug: process.env.CODEMEM_DEBUG,
	};
	const tmpDir = mkdtempSync(join(tmpdir(), "codemem-store-test-"));
	process.env.CODEMEM_CONFIG = join(tmpDir, "config.json");
	delete process.env.CODEMEM_ACTOR_ID;
	delete process.env.CODEMEM_ACTOR_DISPLAY_NAME;
	delete process.env.CODEMEM_MEMORY_CROSS_SESSION_DEDUP_WINDOW_MS;
	delete process.env.CODEMEM_DEBUG;
	const store = new MemoryStore(join(tmpDir, "test.sqlite"), {
		keysDir: join(tmpDir, "keys"),
	});
	const restore = (key: string, value: string | undefined) => {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	};
	return {
		store,
		tmpDir,
		cleanup() {
			store.close();
			restore("CODEMEM_CONFIG", prev.config);
			restore("CODEMEM_ACTOR_ID", prev.actorId);
			restore("CODEMEM_ACTOR_DISPLAY_NAME", prev.actorDisplayName);
			restore("CODEMEM_MEMORY_CROSS_SESSION_DEDUP_WINDOW_MS", prev.crossSessionDedupWindowMs);
			restore("CODEMEM_DEBUG", prev.debug);
			rmSync(tmpDir, { recursive: true, force: true });
		},
	};
}

function rememberPrivate(store: MemoryStore, sessionId: number): number {
	return store.remember(sessionId, "discovery", "Title", "Body", 0.5, [], {
		visibility: "private",
	});
}

describe("MemoryStore", () => {
	let tmpDir: string;
	let dbPath: string;
	let store: MemoryStore;
	let prevCodememConfig: string | undefined;
	let prevActorId: string | undefined;
	let prevActorDisplayName: string | undefined;
	let prevCrossSessionDedupWindowMs: string | undefined;
	let prevCodememDebug: string | undefined;

	beforeEach(() => {
		prevCodememConfig = process.env.CODEMEM_CONFIG;
		prevActorId = process.env.CODEMEM_ACTOR_ID;
		prevActorDisplayName = process.env.CODEMEM_ACTOR_DISPLAY_NAME;
		prevCrossSessionDedupWindowMs = process.env.CODEMEM_MEMORY_CROSS_SESSION_DEDUP_WINDOW_MS;
		prevCodememDebug = process.env.CODEMEM_DEBUG;
		tmpDir = mkdtempSync(join(tmpdir(), "codemem-store-test-"));
		process.env.CODEMEM_CONFIG = join(tmpDir, "config.json");
		delete process.env.CODEMEM_ACTOR_ID;
		delete process.env.CODEMEM_ACTOR_DISPLAY_NAME;
		delete process.env.CODEMEM_MEMORY_CROSS_SESSION_DEDUP_WINDOW_MS;
		delete process.env.CODEMEM_DEBUG;
		dbPath = join(tmpDir, "test.sqlite");
		store = new MemoryStore(dbPath, { keysDir: join(tmpDir, "keys") });
	});

	afterEach(() => {
		store?.close();
		if (prevCodememConfig === undefined) delete process.env.CODEMEM_CONFIG;
		else process.env.CODEMEM_CONFIG = prevCodememConfig;
		if (prevActorId === undefined) delete process.env.CODEMEM_ACTOR_ID;
		else process.env.CODEMEM_ACTOR_ID = prevActorId;
		if (prevActorDisplayName === undefined) delete process.env.CODEMEM_ACTOR_DISPLAY_NAME;
		else process.env.CODEMEM_ACTOR_DISPLAY_NAME = prevActorDisplayName;
		if (prevCrossSessionDedupWindowMs === undefined) {
			delete process.env.CODEMEM_MEMORY_CROSS_SESSION_DEDUP_WINDOW_MS;
		} else {
			process.env.CODEMEM_MEMORY_CROSS_SESSION_DEDUP_WINDOW_MS = prevCrossSessionDedupWindowMs;
		}
		if (prevCodememDebug === undefined) delete process.env.CODEMEM_DEBUG;
		else process.env.CODEMEM_DEBUG = prevCodememDebug;
		rmSync(tmpDir, { recursive: true, force: true });
	});

	function insertCoordinatorScope(scopeId: string): void {
		const now = new Date().toISOString();
		store.db
			.prepare(
				`INSERT OR REPLACE INTO replication_scopes(
					scope_id, label, kind, authority_type, coordinator_id, group_id,
					membership_epoch, status, created_at, updated_at
				 ) VALUES (?, ?, 'team', 'coordinator', 'coord-test', 'group-test', 0, 'active', ?, ?)`,
			)
			.run(scopeId, scopeId, now, now);
	}

	async function grantScopeToLocalDevice(scopeId: string): Promise<void> {
		insertCoordinatorScope(scopeId);
		await refreshStoreScope(store, scopeId, join(tmpDir, "keys"));
	}

	function insertScopedMemory(scopeId: string, title: string): number {
		const sessionId = insertTestSession(store.db);
		const now = new Date().toISOString();
		const info = store.db
			.prepare(
				`INSERT INTO memory_items(
					session_id, kind, title, body_text, confidence, tags_text, active,
					created_at, updated_at, metadata_json, rev, scope_id
				 ) VALUES (?, 'discovery', ?, 'scope body', 0.5, '', 1, ?, ?, '{}', 1, ?)`,
			)
			.run(sessionId, title, now, now, scopeId);
		return Number(info.lastInsertRowid);
	}

	it("does not persist command failures as session identity metadata", () => {
		const sessionId = store.startSession({
			cwd: "Command failed: git rev-parse --show-toplevel",
			project: "error: failed to discover project",
			gitRemote: "fatal: not a git repository (or any parent): .git",
			gitBranch: "fatal: ambiguous argument HEAD",
		});

		const session = store.db
			.prepare("SELECT cwd, project, git_remote, git_branch FROM sessions WHERE id = ?")
			.get(sessionId);

		expect(session).toEqual({ cwd: null, project: null, git_remote: null, git_branch: null });
	});

	// -- get ----------------------------------------------------------------

	describe("get", () => {
		it("returns null for non-existent memory", () => {
			expect(store.get(9999)).toBeNull();
		});

		it("returns a memory item with parsed metadata", () => {
			const sessionId = insertTestSession(store.db);
			const memId = store.remember(sessionId, "discovery", "Test title", "Test body");

			const result = store.get(memId);
			expect(result).not.toBeNull();
			expect(result?.id).toBe(memId);
			expect(result?.kind).toBe("discovery");
			expect(result?.title).toBe("Test title");
			expect(result?.body_text).toBe("Test body");
			// metadata_json should be parsed into an object
			expect(typeof result?.metadata_json).toBe("object");
		});

		it("hides direct ID reads outside locally authorized scopes", async () => {
			await grantScopeToLocalDevice("authorized-team");
			insertCoordinatorScope("unauthorized-team");
			const visibleId = insertScopedMemory("authorized-team", "Authorized memory");
			const hiddenId = insertScopedMemory("unauthorized-team", "Unauthorized memory");

			expect(store.get(visibleId)?.title).toBe("Authorized memory");
			expect(store.get(hiddenId)).toBeNull();
		});
	});

	// -- remember -----------------------------------------------------------

	describe("remember", () => {
		it("defaults deviceId to stable 'local' when sync_device is empty", () => {
			expect(store.deviceId).toBe("local");
			expect(store.actorId).toBe("local:local");
		});

		it("refreshes a proven persisted local identity without restart", () => {
			const now = "2026-07-23T12:00:00.000Z";
			store.db
				.prepare(
					`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
					 VALUES ('identity-reviewed', 'Reviewed Owner', 1, 'active', ?, ?)`,
				)
				.run(now, now);

			expect(store.refreshPersistedLocalIdentity("identity-reviewed")).toBe(true);
			expect(store.actorId).toBe("identity-reviewed");
			expect(store.actorDisplayName).toBe("Reviewed Owner");

			store.adoptEnsuredDeviceIdentity("device-after-refresh");
			expect(store.deviceId).toBe("device-after-refresh");
			expect(store.actorId).toBe("identity-reviewed");
			expect(store.actorDisplayName).toBe("Reviewed Owner");
		});

		it.each([
			["missing", null],
			["remote", { isLocal: 0, status: "active", mergedInto: null }],
			["inactive", { isLocal: 1, status: "inactive", mergedInto: null }],
			["merged", { isLocal: 1, status: "active", mergedInto: "identity-canonical" }],
		] as const)("does not refresh an unproven persisted identity: %s", (_label, candidate) => {
			const originalActorId = store.actorId;
			const originalDisplayName = store.actorDisplayName;
			if (candidate) {
				const now = "2026-07-23T12:00:00.000Z";
				store.db
					.prepare(
						`INSERT INTO actors(
						 actor_id, display_name, is_local, status, merged_into_actor_id, created_at, updated_at
						 ) VALUES ('identity-unproven', 'Unproven', ?, ?, ?, ?, ?)`,
					)
					.run(candidate.isLocal, candidate.status, candidate.mergedInto, now, now);
			}

			expect(store.refreshPersistedLocalIdentity("identity-unproven")).toBe(false);
			expect(store.actorId).toBe(originalActorId);
			expect(store.actorDisplayName).toBe(originalDisplayName);
		});

		it("adopts an ensured device identity and retires the fallback local actor", () => {
			const now = "2026-07-23T12:00:00.000Z";
			store.db
				.prepare(
					`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
					 VALUES ('local:local', 'Dogfood Owner', 1, 'active', ?, ?)`,
				)
				.run(now, now);

			store.adoptEnsuredDeviceIdentity("device-stable-owner");

			expect(store.deviceId).toBe("device-stable-owner");
			expect(store.actorId).toBe("local:device-stable-owner");
			expect(store.actorDisplayName).toBe("Dogfood Owner");
			expect(
				store.db
					.prepare(
						"SELECT actor_id, display_name, is_local, status, merged_into_actor_id FROM actors ORDER BY actor_id",
					)
					.all(),
			).toEqual([
				{
					actor_id: "local:device-stable-owner",
					display_name: "Dogfood Owner",
					is_local: 1,
					status: "active",
					merged_into_actor_id: null,
				},
				{
					actor_id: "local:local",
					display_name: "Dogfood Owner",
					is_local: 0,
					status: "merged",
					merged_into_actor_id: "local:device-stable-owner",
				},
			]);
		});

		it("migrates fallback-authored memory ownership without rewriting historical device clocks", () => {
			const sessionId = insertTestSession(store.db);
			const memoryId = store.remember(sessionId, "discovery", "Fallback memory", "Body", 0.5, [], {
				visibility: "private",
			});

			store.adoptEnsuredDeviceIdentity("device-stable-memory");

			const memory = store.db
				.prepare(
					`SELECT actor_id, actor_display_name, origin_device_id, workspace_id, metadata_json
					 FROM memory_items WHERE id = ?`,
				)
				.get(memoryId) as {
				actor_id: string;
				actor_display_name: string;
				origin_device_id: string;
				workspace_id: string;
				metadata_json: string;
			};
			expect(memory).toMatchObject({
				actor_id: "local:device-stable-memory",
				origin_device_id: "local",
				workspace_id: "personal:local:device-stable-memory",
			});
			expect(JSON.parse(memory.metadata_json)).toMatchObject({ clock_device_id: "local" });
			expect(store.memoryOwnedBySelf(memory)).toBe(true);
			expect(store.recent(10, { ownership_scope: "mine" }).map((item) => item.id)).toContain(
				memoryId,
			);
		});

		it("keeps configured actor identity while adopting the ensured device", () => {
			store.close();
			writeFileSync(
				process.env.CODEMEM_CONFIG as string,
				JSON.stringify({ actor_id: "actor:configured", actor_display_name: "Configured User" }),
			);
			store = new MemoryStore(dbPath);

			store.adoptEnsuredDeviceIdentity("device-for-configured-actor");

			expect(store.deviceId).toBe("device-for-configured-actor");
			expect(store.actorId).toBe("actor:configured");
			expect(store.actorDisplayName).toBe("Configured User");
		});

		it("keeps a configured actor canonical while retiring an active stale fallback actor", () => {
			store.close();
			writeFileSync(
				process.env.CODEMEM_CONFIG as string,
				JSON.stringify({ actor_id: "actor:configured", actor_display_name: "Configured User" }),
			);
			store = new MemoryStore(dbPath);
			const now = "2026-07-23T12:00:00.000Z";
			store.db
				.prepare(
					`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
					 VALUES ('local:local', 'local:local', 1, 'active', ?, ?)`,
				)
				.run(now, now);

			store.adoptEnsuredDeviceIdentity("device-for-configured-actor");

			expect(store.deviceId).toBe("device-for-configured-actor");
			expect(store.actorId).toBe("actor:configured");
			expect(store.actorDisplayName).toBe("Configured User");
			expect(
				store.db
					.prepare(
						"SELECT actor_id, display_name FROM actors WHERE is_local = 1 AND status = 'active'",
					)
					.all(),
			).toEqual([{ actor_id: "actor:configured", display_name: "Configured User" }]);
			expect(
				store.db
					.prepare(
						"SELECT is_local, status, merged_into_actor_id FROM actors WHERE actor_id = 'local:local'",
					)
					.get(),
			).toEqual({
				is_local: 0,
				status: "merged",
				merged_into_actor_id: "actor:configured",
			});
		});

		it("does not advance in-memory identity when fallback persistence fails", () => {
			const sessionId = insertTestSession(store.db);
			const memoryId = store.remember(sessionId, "discovery", "Rollback memory", "Body", 0.5, [], {
				visibility: "private",
			});
			const now = "2026-07-23T12:00:00.000Z";
			store.db
				.prepare(
					`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
					 VALUES ('local:local', 'Fallback User', 1, 'active', ?, ?)`,
				)
				.run(now, now);
			store.db.exec(`CREATE TRIGGER reject_fallback_retirement BEFORE UPDATE ON actors
				WHEN OLD.actor_id = 'local:local' BEGIN SELECT RAISE(ABORT, 'retirement failed'); END`);

			expect(() => store.adoptEnsuredDeviceIdentity("device-transaction-failure")).toThrow(
				"retirement failed",
			);
			expect(store.deviceId).toBe("local");
			expect(store.actorId).toBe("local:local");
			expect(store.db.prepare("SELECT actor_id FROM actors ORDER BY actor_id").all()).toEqual([
				{ actor_id: "local:local" },
			]);
			const memory = store.db
				.prepare(
					"SELECT actor_id, workspace_id, origin_device_id, metadata_json FROM memory_items WHERE id = ?",
				)
				.get(memoryId) as {
				actor_id: string;
				workspace_id: string;
				origin_device_id: string;
				metadata_json: string;
			};
			expect(memory).toMatchObject({
				actor_id: "local:local",
				workspace_id: "personal:local:local",
				origin_device_id: "local",
			});
			expect(JSON.parse(memory.metadata_json)).toMatchObject({ clock_device_id: "local" });
		});

		it("does not claim fallback actor rows authored by a foreign device", () => {
			const sessionId = insertTestSession(store.db);
			const memoryId = store.remember(sessionId, "discovery", "Foreign fallback", "Body", 0.5, [], {
				actor_id: "local:local",
				origin_device_id: "foreign-device",
				visibility: "private",
			});

			store.adoptEnsuredDeviceIdentity("device-stable-local");

			const memory = store.db
				.prepare("SELECT actor_id, workspace_id, origin_device_id FROM memory_items WHERE id = ?")
				.get(memoryId) as { actor_id: string; workspace_id: string; origin_device_id: string };
			expect(memory).toEqual({
				actor_id: "local:local",
				workspace_id: "personal:local:local",
				origin_device_id: "foreign-device",
			});
			expect(store.memoryOwnedBySelf(memory)).toBe(false);
			expect(store.recent(10, { ownership_scope: "mine" }).map((item) => item.id)).not.toContain(
				memoryId,
			);
			expect(store.recent(10, { ownership_scope: "theirs" }).map((item) => item.id)).toContain(
				memoryId,
			);
		});

		it("loads actor identity defaults from codemem config file", () => {
			store.close();
			writeFileSync(
				process.env.CODEMEM_CONFIG as string,
				JSON.stringify({ actor_id: "actor:config", actor_display_name: "Config User" }),
			);
			store = new MemoryStore(dbPath);

			expect(store.actorId).toBe("actor:config");
			expect(store.actorDisplayName).toBe("Config User");
		});

		it("lets env overrides win over config-backed actor identity", () => {
			store.close();
			writeFileSync(
				process.env.CODEMEM_CONFIG as string,
				JSON.stringify({ actor_id: "actor:config", actor_display_name: "Config User" }),
			);
			process.env.CODEMEM_ACTOR_ID = "actor:env";
			process.env.CODEMEM_ACTOR_DISPLAY_NAME = "Env User";
			store = new MemoryStore(dbPath);

			expect(store.actorId).toBe("actor:env");
			expect(store.actorDisplayName).toBe("Env User");
		});

		it("inserts a memory item and returns the ID", () => {
			const sessionId = insertTestSession(store.db);
			const memId = store.remember(sessionId, "feature", "My Feature", "Feature body", 0.8);

			expect(memId).toBeGreaterThan(0);

			const row = store.get(memId);
			expect(row).not.toBeNull();
			expect(row?.kind).toBe("feature");
			expect(row?.title).toBe("My Feature");
			expect(row?.body_text).toBe("Feature body");
			expect(row?.confidence).toBe(0.8);
			expect(row?.active).toBe(1);
			expect(row?.rev).toBe(1);
			expect(row?.deleted_at).toBeNull();
		});

		it("redacts secrets in title, body, and metadata before persisting", () => {
			const sessionId = insertTestSession(store.db);
			const pat = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
			const awsId = "AKIAIOSFODNN7EXAMPLE";
			const memId = store.remember(
				sessionId,
				"discovery",
				`Found token ${pat} in config`,
				`Body has ${awsId} embedded`,
				0.5,
				undefined,
				{ password: "supersecretvalue123", note: "harmless" },
			);

			const row = store.get(memId);
			expect(row?.title).toContain("[REDACTED:github_pat_classic]");
			expect(row?.title).not.toContain(pat);
			expect(row?.body_text).toContain("[REDACTED:aws_access_key_id]");
			expect(row?.body_text).not.toContain(awsId);
			const meta = row?.metadata_json as Record<string, unknown>;
			expect(meta.password).toBe("[REDACTED:context_secret]");
			expect(meta.note).toBe("harmless");
		});

		it("redacts secrets in tags before persisting", () => {
			const sessionId = insertTestSession(store.db);
			const pat = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
			const memId = store.remember(sessionId, "discovery", "Title", "Body", 0.5, ["safe-tag", pat]);
			const row = store.get(memId);
			expect(row?.tags_text).toContain("[REDACTED:github_pat_classic]");
			expect(row?.tags_text).toContain("safe-tag");
			expect(row?.tags_text).not.toContain(pat);
		});

		it("applies workspace-config secret_scanner rules to local writes", () => {
			store.close();
			writeFileSync(
				process.env.CODEMEM_CONFIG as string,
				JSON.stringify({
					secret_scanner: {
						rules: [{ kind: "internal_acme_token", pattern: "\\bACME-[A-Z0-9]{10}\\b" }],
						allowlist: ["AKIAFAKEFIXTURE0001"],
					},
				}),
			);
			store = new MemoryStore(dbPath);
			const sessionId = insertTestSession(store.db);
			const memId = store.remember(
				sessionId,
				"discovery",
				"workspace title with ACME-AB12CD34EF token",
				"Body has AKIAFAKEFIXTURE0001 fixture and AKIAIOSFODNN7EXAMPLE real",
			);
			const row = store.get(memId);
			// Workspace rule fires
			expect(row?.title).toContain("[REDACTED:internal_acme_token]");
			expect(row?.title).not.toContain("ACME-AB12CD34EF");
			// Allowlist entry passes through
			expect(row?.body_text).toContain("AKIAFAKEFIXTURE0001");
			// Default rules still active for everything else
			expect(row?.body_text).toContain("[REDACTED:aws_access_key_id]");
			expect(row?.body_text).not.toContain("AKIAIOSFODNN7EXAMPLE");
		});

		it("never persists original secrets to the replication_ops payload", () => {
			const sessionId = insertTestSession(store.db);
			const pat = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
			const awsId = "AKIAIOSFODNN7EXAMPLE";
			const memId = store.remember(
				sessionId,
				"discovery",
				`title with ${pat}`,
				`body with ${awsId}`,
				0.5,
				[pat],
				{ password: "supersecretvalue123" },
			);
			expect(memId).toBeGreaterThan(0);

			const ops = store.db
				.prepare("SELECT payload_json FROM replication_ops WHERE entity_type = 'memory_item'")
				.all() as Array<{ payload_json: string | null }>;
			expect(ops.length).toBeGreaterThan(0);
			for (const op of ops) {
				const payload = op.payload_json ?? "";
				expect(payload).not.toContain(pat);
				expect(payload).not.toContain(awsId);
				expect(payload).not.toContain("supersecretvalue123");
			}
		});

		it("stamps local-default scope on new memory and replication op by default", () => {
			const sessionId = insertTestSession(store.db);
			const memId = store.remember(sessionId, "feature", "Scoped default", "Feature body");

			const memory = store.db
				.prepare("SELECT import_key, scope_id FROM memory_items WHERE id = ?")
				.get(memId) as { import_key: string; scope_id: string | null };
			expect(memory.scope_id).toBe("local-default");

			const op = store.db
				.prepare("SELECT scope_id, payload_json FROM replication_ops WHERE entity_id = ?")
				.get(memory.import_key) as { scope_id: string | null; payload_json: string };
			expect(op.scope_id).toBe("local-default");
			expect(JSON.parse(op.payload_json).scope_id).toBe("local-default");
		});

		it("reassigns memory scope with an old-scope tombstone and new-scope upsert", () => {
			const sessionId = insertTestSession(store.db);
			store.db
				.prepare(
					`INSERT INTO replication_scopes(
						scope_id, label, kind, authority_type, membership_epoch, status, created_at, updated_at
					 ) VALUES (?, ?, 'team', 'local', 0, 'active', ?, ?)`,
				)
				.run("acme-work", "Acme Work", "2026-05-01T00:00:00Z", "2026-05-01T00:00:00Z");

			const memId = store.remember(sessionId, "feature", "Scoped reassignment", "Feature body");
			const before = store.db
				.prepare("SELECT import_key, scope_id, rev FROM memory_items WHERE id = ?")
				.get(memId) as { import_key: string; scope_id: string | null; rev: number };
			expect(before.scope_id).toBe("local-default");

			const updated = store.reassignMemoryScope(memId, "acme-work");

			expect(updated.scope_id).toBe("acme-work");
			expect(updated.rev).toBe(before.rev + 2);
			expect(updated.metadata_json).toMatchObject({
				last_scope_reassignment: {
					old_scope_id: "local-default",
					new_scope_id: "acme-work",
				},
			});
			const ops = store.db
				.prepare(`SELECT op_id, op_type, clock_rev, scope_id, payload_json, created_at
					 FROM replication_ops
					 WHERE entity_id = ?
					 ORDER BY clock_rev ASC, op_type ASC`)
				.all(before.import_key) as Array<{
				op_id: string;
				op_type: string;
				clock_rev: number;
				scope_id: string | null;
				payload_json: string | null;
				created_at: string;
			}>;

			expect(ops).toHaveLength(3);
			expect(ops[0]).toEqual(
				expect.objectContaining({ op_type: "upsert", clock_rev: 1, scope_id: "local-default" }),
			);
			expect(ops[1]).toEqual(
				expect.objectContaining({ op_type: "delete", clock_rev: 2, scope_id: "local-default" }),
			);
			expect(ops[1]?.payload_json).toBeNull();
			expect(ops[2]).toEqual(
				expect.objectContaining({ op_type: "upsert", clock_rev: 3, scope_id: "acme-work" }),
			);
			expect(JSON.parse(ops[2]?.payload_json ?? "{}").scope_id).toBe("acme-work");

			const reassignmentStreamOps = ops
				.filter((op) => op.clock_rev > before.rev)
				.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.op_id.localeCompare(b.op_id));
			expect(reassignmentStreamOps).toHaveLength(2);
			expect(reassignmentStreamOps.map((op) => op.op_type)).toEqual(["delete", "upsert"]);
			// A reader at the op before the move gets the tombstone first, then the new copy.
			const [afterBefore] = loadReplicationOpsSince(
				store.db,
				`${ops[0]?.created_at}|${ops[0]?.op_id}`,
				10,
			);
			expect(afterBefore.map((op) => op.op_type)).toEqual(["delete", "upsert"]);
		});

		it("generates an import_key when not provided", () => {
			const sessionId = insertTestSession(store.db);
			const memId = store.remember(sessionId, "discovery", "Title", "Body");

			const row = store.get(memId);
			expect(row?.import_key).toBeTruthy();
			expect(typeof row?.import_key).toBe("string");
		});

		it("preserves provided import_key in metadata", () => {
			const sessionId = insertTestSession(store.db);
			const memId = store.remember(sessionId, "discovery", "Title", "Body", 0.5, undefined, {
				import_key: "custom-key-123",
			});

			const row = store.get(memId);
			expect(row?.import_key).toBe("custom-key-123");
		});

		it("validates and normalizes memory kind", () => {
			const sessionId = insertTestSession(store.db);
			// Accepts valid kind
			const memId = store.remember(sessionId, "  Discovery  ", "Title", "Body");
			const row = store.get(memId);
			expect(row?.kind).toBe("discovery");
		});

		it("rejects invalid memory kind", () => {
			const sessionId = insertTestSession(store.db);
			expect(() => store.remember(sessionId, "yolo", "Title", "Body")).toThrow(
				/Invalid memory kind/,
			);
		});

		it("succeeds with empty title", () => {
			const sessionId = insertTestSession(store.db);
			const memId = store.remember(sessionId, "discovery", "", "Body with empty title");
			expect(memId).toBeGreaterThan(0);

			const row = store.get(memId);
			expect(row).not.toBeNull();
			expect(row?.title).toBe("");
			expect(row?.body_text).toBe("Body with empty title");
		});

		it("rejects invalid kind with descriptive error including valid kinds", () => {
			const sessionId = insertTestSession(store.db);
			try {
				store.remember(sessionId, "made_up_kind", "Title", "Body");
				expect.unreachable("should have thrown");
			} catch (e) {
				const msg = (e as Error).message;
				expect(msg).toMatch(/Invalid memory kind/);
				expect(msg).toContain("made_up_kind");
			}
		});

		it("sets clock_device_id in metadata", () => {
			const sessionId = insertTestSession(store.db);
			const memId = store.remember(sessionId, "discovery", "Title", "Body");
			const row = store.get(memId);
			expect(row?.metadata_json.clock_device_id).toBe(store.deviceId);
		});

		it("sets origin_device_id", () => {
			const sessionId = insertTestSession(store.db);
			const memId = store.remember(sessionId, "discovery", "Title", "Body");
			const row = store.get(memId);
			expect(row?.origin_device_id).toBe(store.deviceId);
		});

		it("sorts and deduplicates tags", () => {
			const sessionId = insertTestSession(store.db);
			const memId = store.remember(sessionId, "discovery", "T", "B", 0.5, [
				"beta",
				"alpha",
				"beta",
			]);

			const row = store.get(memId);
			expect(row?.tags_text).toBe("alpha beta");
		});

		it("kicks off vector storage after remembering a memory", () => {
			const storeVectorsSpy = vi.spyOn(vectors, "storeVectors").mockResolvedValue();
			try {
				const sessionId = insertTestSession(store.db);
				const memId = store.remember(sessionId, "feature", "Vector title", "Vector body");

				expect(storeVectorsSpy).toHaveBeenCalledTimes(1);
				expect(storeVectorsSpy).toHaveBeenCalledWith(
					store.db,
					memId,
					"Vector title",
					"Vector body",
					{ signal: expect.any(AbortSignal) },
				);
			} finally {
				storeVectorsSpy.mockRestore();
			}
		});

		it("does not fail remember when vector storage fails", () => {
			const storeVectorsSpy = vi
				.spyOn(vectors, "storeVectors")
				.mockRejectedValue(new Error("embedding unavailable"));
			try {
				const sessionId = insertTestSession(store.db);
				expect(() =>
					store.remember(sessionId, "feature", "Resilient title", "Resilient body"),
				).not.toThrow();
			} finally {
				storeVectorsSpy.mockRestore();
			}
		});

		it("does not launch vector writes from inside an open transaction", () => {
			const storeVectorsSpy = vi.spyOn(vectors, "storeVectors").mockResolvedValue();
			try {
				const sessionId = insertTestSession(store.db);
				store.db.transaction(() => {
					store.remember(sessionId, "feature", "Tx title", "Tx body");
					expect(storeVectorsSpy).not.toHaveBeenCalled();
				})();
				expect(storeVectorsSpy).not.toHaveBeenCalled();
			} finally {
				storeVectorsSpy.mockRestore();
			}
		});

		it("returns the existing id for same-session duplicate normalized titles", () => {
			const sessionId = insertTestSession(store.db);
			const firstId = store.remember(
				sessionId,
				"feature",
				"PR #123 Sync pass orchestrator ported to TypeScript",
				"Original body",
			);
			const duplicateId = store.remember(
				sessionId,
				"feature",
				"Sync pass orchestrator ported to TypeScript",
				"Duplicate body",
			);

			expect(duplicateId).toBe(firstId);
			const count = store.db.prepare("SELECT COUNT(*) AS count FROM memory_items").get() as {
				count: number;
			};
			expect(count.count).toBe(1);
		});

		it("returns same-session duplicates when legacy scope is missing", () => {
			const nullScopeSessionId = insertTestSession(store.db);
			const nullScopeId = store.remember(
				nullScopeSessionId,
				"feature",
				"Legacy null scope title",
				"Original body",
			);
			store.db.prepare("UPDATE memory_items SET scope_id = NULL WHERE id = ?").run(nullScopeId);

			const nullScopeDuplicateId = store.remember(
				nullScopeSessionId,
				"feature",
				"Legacy null scope title",
				"Duplicate body",
			);

			const emptyScopeSessionId = insertTestSession(store.db);
			const emptyScopeId = store.remember(
				emptyScopeSessionId,
				"feature",
				"Legacy empty scope title",
				"Original body",
			);
			store.db.prepare("UPDATE memory_items SET scope_id = '' WHERE id = ?").run(emptyScopeId);

			const emptyScopeDuplicateId = store.remember(
				emptyScopeSessionId,
				"feature",
				"Legacy empty scope title",
				"Duplicate body",
			);

			expect(nullScopeDuplicateId).toBe(nullScopeId);
			expect(emptyScopeDuplicateId).toBe(emptyScopeId);
			const count = store.db.prepare("SELECT COUNT(*) AS count FROM memory_items").get() as {
				count: number;
			};
			expect(count.count).toBe(2);
		});

		it("logs same-session dedup hits when CODEMEM_DEBUG=1", () => {
			process.env.CODEMEM_DEBUG = "1";
			const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
			try {
				const sessionId = insertTestSession(store.db);
				const firstId = store.remember(sessionId, "feature", "Same session title", "Original body");
				const duplicateId = store.remember(
					sessionId,
					"feature",
					"Same session title",
					"Duplicate body",
				);

				expect(duplicateId).toBe(firstId);
				expect(stderrSpy).toHaveBeenCalledWith(
					expect.stringContaining("[codemem] memory dedup hit scope=same_session"),
				);
			} finally {
				stderrSpy.mockRestore();
			}
		});

		it("returns the existing id for same-session duplicates when normalization strips the title", () => {
			const sessionId = insertTestSession(store.db);
			const firstId = store.remember(sessionId, "feature", "PR #77", "Original body");
			const duplicateId = store.remember(sessionId, "feature", "PR #77", "Duplicate body");

			expect(duplicateId).toBe(firstId);
			const count = store.db.prepare("SELECT COUNT(*) AS count FROM memory_items").get() as {
				count: number;
			};
			expect(count.count).toBe(1);
		});

		it("returns the existing id for cross-session duplicates within the default window", () => {
			const sessionA = insertTestSession(store.db);
			const sessionB = insertTestSession(store.db);
			const firstId = store.remember(
				sessionA,
				"discovery",
				"Issue #649 Context inspector stale query state",
				"Original body",
				0.9,
			);
			const duplicateId = store.remember(
				sessionB,
				"discovery",
				"Context inspector stale query state",
				"Duplicate body",
				0.5,
			);

			expect(duplicateId).toBe(firstId);
			const count = store.db.prepare("SELECT COUNT(*) AS count FROM memory_items").get() as {
				count: number;
			};
			expect(count.count).toBe(1);
		});

		it("logs cross-session dedup hits when CODEMEM_DEBUG=1", () => {
			process.env.CODEMEM_DEBUG = "1";
			const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
			try {
				const sessionA = insertTestSession(store.db);
				const sessionB = insertTestSession(store.db);
				const firstId = store.remember(
					sessionA,
					"discovery",
					"Cross session title",
					"Original body",
					0.9,
				);
				const duplicateId = store.remember(
					sessionB,
					"discovery",
					"Cross session title",
					"Duplicate body",
					0.5,
				);

				expect(duplicateId).toBe(firstId);
				expect(stderrSpy).toHaveBeenCalledWith(
					expect.stringContaining("[codemem] memory dedup hit scope=cross_session"),
				);
			} finally {
				stderrSpy.mockRestore();
			}
		});

		it("inserts a new row for cross-session duplicates outside the dedup window", () => {
			const sessionA = insertTestSession(store.db);
			const sessionB = insertTestSession(store.db);
			const firstId = store.remember(
				sessionA,
				"discovery",
				"Duplicate title",
				"Original body",
				0.9,
			);
			store.db
				.prepare("UPDATE memory_items SET created_at = ?, updated_at = ? WHERE id = ?")
				.run("2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", firstId);

			const secondId = store.remember(sessionB, "discovery", "Duplicate title", "New body", 0.5);

			expect(secondId).not.toBe(firstId);
			const count = store.db.prepare("SELECT COUNT(*) AS count FROM memory_items").get() as {
				count: number;
			};
			expect(count.count).toBe(2);
		});

		it("disables cross-session dedup when the window env var is 0", () => {
			store.close();
			process.env.CODEMEM_MEMORY_CROSS_SESSION_DEDUP_WINDOW_MS = "0";
			store = new MemoryStore(dbPath);

			const sessionA = insertTestSession(store.db);
			const sessionB = insertTestSession(store.db);
			const firstId = store.remember(
				sessionA,
				"discovery",
				"Duplicate title",
				"Original body",
				0.9,
			);
			const secondId = store.remember(sessionB, "discovery", "Duplicate title", "New body", 0.5);

			expect(secondId).not.toBe(firstId);
			const count = store.db.prepare("SELECT COUNT(*) AS count FROM memory_items").get() as {
				count: number;
			};
			expect(count.count).toBe(2);
		});

		it("clamps absurdly large cross-session dedup windows instead of throwing", () => {
			store.close();
			process.env.CODEMEM_MEMORY_CROSS_SESSION_DEDUP_WINDOW_MS = "9000000000000000";
			store = new MemoryStore(dbPath);

			const sessionA = insertTestSession(store.db);
			const sessionB = insertTestSession(store.db);

			expect(() => {
				store.remember(sessionA, "discovery", "Large window title", "Original body", 0.9);
				store.remember(sessionB, "discovery", "Large window title", "Duplicate body", 0.5);
			}).not.toThrow();
		});

		it("does not dedup across different kinds even with the same normalized title", () => {
			const sessionA = insertTestSession(store.db);
			const sessionB = insertTestSession(store.db);
			const firstId = store.remember(
				sessionA,
				"discovery",
				"Duplicate title",
				"Original body",
				0.9,
			);
			const secondId = store.remember(
				sessionB,
				"session_summary",
				"Duplicate title",
				"Summary body",
				0.5,
			);

			expect(secondId).not.toBe(firstId);
			const count = store.db.prepare("SELECT COUNT(*) AS count FROM memory_items").get() as {
				count: number;
			};
			expect(count.count).toBe(2);
		});

		it("returns the existing id before shared-write blocking when a duplicate already exists", () => {
			const sessionId = insertTestSession(store.db);
			const firstId = store.remember(sessionId, "discovery", "Shared duplicate", "Body", 0.5, [], {
				visibility: "shared",
			});

			setSyncDaemonPhase(store.db, "needs_attention");

			expect(
				store.remember(sessionId, "discovery", "Shared duplicate", "Body changed", 0.5, [], {
					visibility: "shared",
				}),
			).toBe(firstId);
		});

		it("intentionally prefers the first row when normalized titles match but bodies differ", () => {
			const sessionA = insertTestSession(store.db);
			const sessionB = insertTestSession(store.db);
			const firstId = store.remember(
				sessionA,
				"discovery",
				"PR #321 observer narrative persistence",
				"First body",
				0.9,
			);
			const duplicateId = store.remember(
				sessionB,
				"discovery",
				"Observer narrative persistence",
				"Second body with different details",
				0.4,
			);

			expect(duplicateId).toBe(firstId);
			const row = store.get(firstId);
			expect(row?.body_text).toBe("First body");
		});

		it("does not log dedup hits by default", () => {
			const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
			try {
				const sessionId = insertTestSession(store.db);
				store.remember(sessionId, "feature", "Silent dedup title", "Original body");
				store.remember(sessionId, "feature", "Silent dedup title", "Duplicate body");

				expect(stderrSpy).not.toHaveBeenCalled();
			} finally {
				stderrSpy.mockRestore();
			}
		});

		it("populates memory_file_refs for files_read and files_modified", () => {
			const sessionId = insertTestSession(store.db);
			const memId = store.remember(sessionId, "discovery", "File refs test", "Body", 0.5, [], {
				files_read: ["src/auth.ts", "src/config.ts"],
				files_modified: ["src/auth.ts"],
			});

			const fileRefs = store.db
				.prepare("SELECT * FROM memory_file_refs WHERE memory_id = ? ORDER BY file_path, relation")
				.all(memId) as Array<{ memory_id: number; file_path: string; relation: string }>;

			expect(fileRefs).toHaveLength(3);
			expect(fileRefs).toContainEqual({
				memory_id: memId,
				file_path: "src/auth.ts",
				relation: "read",
			});
			expect(fileRefs).toContainEqual({
				memory_id: memId,
				file_path: "src/config.ts",
				relation: "read",
			});
			expect(fileRefs).toContainEqual({
				memory_id: memId,
				file_path: "src/auth.ts",
				relation: "modified",
			});
		});

		it("populates memory_concept_refs with normalized concepts", () => {
			const sessionId = insertTestSession(store.db);
			const memId = store.remember(sessionId, "discovery", "Concept refs test", "Body", 0.5, [], {
				concepts: ["Auth", "security", " oauth "],
			});

			const conceptRefs = store.db
				.prepare("SELECT * FROM memory_concept_refs WHERE memory_id = ? ORDER BY concept")
				.all(memId) as Array<{ memory_id: number; concept: string }>;

			expect(conceptRefs).toHaveLength(3);
			expect(conceptRefs).toContainEqual({ memory_id: memId, concept: "auth" });
			expect(conceptRefs).toContainEqual({ memory_id: memId, concept: "security" });
			expect(conceptRefs).toContainEqual({ memory_id: memId, concept: "oauth" });
		});

		it("creates no ref rows when files and concepts are null or empty", () => {
			const sessionId = insertTestSession(store.db);
			// No metadata at all
			const memId1 = store.remember(sessionId, "discovery", "No refs test 1", "Body");
			// Empty arrays
			const memId2 = store.remember(sessionId, "discovery", "No refs test 2", "Body", 0.5, [], {
				files_read: [],
				files_modified: [],
				concepts: [],
			});

			for (const memId of [memId1, memId2]) {
				const fileRefs = store.db
					.prepare("SELECT * FROM memory_file_refs WHERE memory_id = ?")
					.all(memId);
				const conceptRefs = store.db
					.prepare("SELECT * FROM memory_concept_refs WHERE memory_id = ?")
					.all(memId);
				expect(fileRefs).toHaveLength(0);
				expect(conceptRefs).toHaveLength(0);
			}
		});

		it("rolls back memory_items insert when ref population fails", () => {
			const sessionId = insertTestSession(store.db);

			// Sabotage the memory_file_refs table so INSERT OR IGNORE still throws
			store.db.exec("DROP TABLE memory_file_refs");

			expect(() =>
				store.remember(sessionId, "discovery", "Rollback test", "Body", 0.5, [], {
					files_read: ["src/oops.ts"],
				}),
			).toThrow();

			// The memory_items insert should have been rolled back
			const row = store.db
				.prepare("SELECT id FROM memory_items WHERE title = ?")
				.get("Rollback test");
			expect(row).toBeUndefined();
		});
	});

	// -- forget --------------------------------------------------------------

	describe("memoryOwnedBySelf", () => {
		it("returns false (without throwing) when sync_peers table is unavailable", () => {
			store.db.prepare("DROP TABLE IF EXISTS sync_peers").run();

			expect(() =>
				store.memoryOwnedBySelf({
					actor_id: "legacy-sync:peer-missing",
					origin_device_id: "peer-missing",
					metadata: {},
				}),
			).not.toThrow();
			expect(
				store.memoryOwnedBySelf({
					actor_id: "legacy-sync:peer-missing",
					origin_device_id: "peer-missing",
					metadata: {},
				}),
			).toBe(false);
		});

		it("uses active device bindings as authoritative same-actor evidence", () => {
			const now = "2026-01-01T00:00:00Z";
			store.db
				.prepare(
					`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
					 VALUES (?, 'Local', 1, 'active', ?, ?)`,
				)
				.run(store.actorId, now, now);
			for (const provenance of [
				"user_confirmed_identity_setup",
				"recipient_invite",
				"exact_project_invite",
				"review_resolution",
			]) {
				const deviceId = `bound-local-${provenance}`;
				store.db
					.prepare(
						`INSERT INTO identity_devices(
						 device_id, identity_id, display_name, status, provenance, revision, migration_state,
						 idempotency_key, created_at, updated_at
						 ) VALUES (?, ?, ?, 'active', ?, ?, 'user_managed', ?, ?, ?)`,
					)
					.run(
						deviceId,
						store.actorId,
						deviceId,
						provenance,
						`revision-${provenance}`,
						`key-${provenance}`,
						now,
						now,
					);

				expect(
					store.memoryOwnedBySelf({ actor_id: null, origin_device_id: deviceId, metadata: {} }),
				).toBe(true);
			}

			store.db
				.prepare(
					"INSERT INTO sync_peers(peer_device_id, actor_id, claimed_local_actor, created_at) VALUES ('legacy-unbound-peer', ?, 1, ?)",
				)
				.run(store.actorId, now);
			expect(
				store.memoryOwnedBySelf({
					actor_id: "legacy-sync:legacy-unbound-peer",
					origin_device_id: null,
					metadata: {},
				}),
			).toBe(true);
		});

		it("does not let stale legacy claims override an authoritative binding", () => {
			const now = "2026-01-01T00:00:00Z";
			store.db
				.prepare(
					`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
					 VALUES (?, 'Local', 1, 'active', ?, ?),
					        ('identity-other', 'Other', 0, 'active', ?, ?)`,
				)
				.run(store.actorId, now, now, now, now);
			for (const [deviceId, identityId, status, provenance] of [
				["bound-other-peer", "identity-other", "active", "user_confirmed_identity_setup"],
				["revoked-local-peer", store.actorId, "revoked", "user_confirmed_identity_setup"],
				["coordinator-local-peer", store.actorId, "active", "coordinator_enrollment"],
			] as const) {
				store.db
					.prepare(
						"INSERT INTO sync_peers(peer_device_id, actor_id, claimed_local_actor, created_at) VALUES (?, ?, 1, ?)",
					)
					.run(deviceId, store.actorId, now);
				store.db
					.prepare(
						`INSERT INTO identity_devices(
						 device_id, identity_id, display_name, status, provenance, revision, migration_state,
						 idempotency_key, created_at, updated_at
						 ) VALUES (?, ?, ?, ?, ?, ?, 'user_managed', ?, ?, ?)`,
					)
					.run(
						deviceId,
						identityId,
						deviceId,
						status,
						provenance,
						`revision-${deviceId}`,
						`key-${deviceId}`,
						now,
						now,
					);
			}

			for (const deviceId of ["bound-other-peer", "revoked-local-peer", "coordinator-local-peer"]) {
				expect(
					store.memoryOwnedBySelf({ actor_id: null, origin_device_id: deviceId, metadata: {} }),
				).toBe(false);
				expect(
					store.memoryOwnedBySelf({
						actor_id: `legacy-sync:${deviceId}`,
						origin_device_id: null,
						metadata: {},
					}),
				).toBe(false);
			}
		});

		it("suppresses legacy claims for fingerprint aliases of an authoritative binding", () => {
			const now = "2026-01-01T00:00:00Z";
			const publicKey = "shared-device-public-key";
			const fingerprint = fingerprintPublicKey(publicKey);
			store.db
				.prepare(
					`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
					 VALUES (?, 'Local', 1, 'active', ?, ?),
					        ('identity-other', 'Other', 0, 'active', ?, ?)`,
				)
				.run(store.actorId, now, now, now, now);
			store.db
				.prepare(`INSERT INTO sync_peers(
					peer_device_id, public_key, pinned_fingerprint, actor_id, claimed_local_actor, created_at
				) VALUES ('bound-canonical', ?, ?, ?, 0, ?), ('stale-alias', ?, ?, ?, 1, ?)`)
				.run(
					publicKey,
					fingerprint,
					"identity-other",
					now,
					publicKey,
					fingerprint,
					store.actorId,
					now,
				);
			store.db
				.prepare(`INSERT INTO identity_devices(
					device_id, identity_id, display_name, status, provenance, revision, migration_state,
					idempotency_key, created_at, updated_at
				) VALUES ('bound-canonical', 'identity-other', 'Bound device', 'active',
					'user_confirmed_identity_setup', 'r1', 'user_managed', 'alias-binding', ?, ?)`)
				.run(now, now);

			expect(store.sameActorPeerIds()).toEqual([]);
			expect(
				store.memoryOwnedBySelf({
					actor_id: "legacy-sync:stale-alias",
					origin_device_id: "stale-alias",
					metadata: {},
				}),
			).toBe(false);
		});

		it("propagates local bindings only across aliases with public-key evidence", () => {
			const now = "2026-01-01T00:00:00Z";
			const publicKey = "local-shared-device-public-key";
			const fingerprint = fingerprintPublicKey(publicKey);
			store.db
				.prepare(
					`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
					 VALUES (?, 'Local', 1, 'active', ?, ?)`,
				)
				.run(store.actorId, now, now);
			store.db
				.prepare(`INSERT INTO sync_peers(
					peer_device_id, public_key, pinned_fingerprint, created_at
				) VALUES ('local-canonical', ?, ?, ?), ('proven-alias', ?, ?, ?),
					('pinned-only-alias', NULL, ?, ?), ('local-pinned-bound', NULL, ?, ?)`)
				.run(
					publicKey,
					fingerprint,
					now,
					publicKey,
					fingerprint,
					now,
					fingerprint,
					now,
					fingerprint,
					now,
				);
			store.db
				.prepare(`INSERT INTO identity_devices(
					device_id, identity_id, display_name, status, provenance, revision, migration_state,
					idempotency_key, created_at, updated_at
				) VALUES ('local-canonical', ?, 'Local device', 'active',
					'user_confirmed_identity_setup', 'r1', 'user_managed', 'local-alias-binding', ?, ?),
					('local-pinned-bound', ?, 'Local pinned device', 'active',
					'user_confirmed_identity_setup', 'r2', 'user_managed', 'local-pinned-binding', ?, ?)`)
				.run(store.actorId, now, now, store.actorId, now, now);

			expect(store.sameActorPeerIds()).toEqual([
				"local-canonical",
				"local-pinned-bound",
				"proven-alias",
			]);
		});

		it("does not propagate ownership across fingerprints with conflicting bindings", () => {
			const now = "2026-01-01T00:00:00Z";
			const publicKey = "conflicting-shared-device-public-key";
			const fingerprint = fingerprintPublicKey(publicKey);
			store.db
				.prepare(
					`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
					 VALUES (?, 'Local', 1, 'active', ?, ?),
					        ('identity-other', 'Other', 0, 'active', ?, ?)`,
				)
				.run(store.actorId, now, now, now, now);
			store.db
				.prepare(`INSERT INTO sync_peers(
					peer_device_id, public_key, pinned_fingerprint, created_at
				) VALUES ('local-canonical', ?, ?, ?), ('unbound-alias', ?, ?, ?),
					('conflicting-bound-alias', ?, ?, ?)`)
				.run(publicKey, fingerprint, now, publicKey, fingerprint, now, publicKey, fingerprint, now);
			store.db
				.prepare(`INSERT INTO identity_devices(
					device_id, identity_id, display_name, status, provenance, revision, migration_state,
					idempotency_key, created_at, updated_at
				) VALUES ('local-canonical', ?, 'Local device', 'active',
					'user_confirmed_identity_setup', 'r1', 'user_managed', 'local-conflict-binding', ?, ?),
					('conflicting-bound-alias', 'identity-other', 'Other device', 'active',
					'user_confirmed_identity_setup', 'r2', 'user_managed', 'other-conflict-binding', ?, ?)`)
				.run(store.actorId, now, now, now, now);

			expect(store.sameActorPeerIds()).toEqual(["local-canonical"]);
		});

		it("fails closed without throwing for a partial identity binding schema", () => {
			store.db.prepare("DROP TABLE identity_devices").run();
			store.db.prepare("CREATE TABLE identity_devices(device_id TEXT PRIMARY KEY)").run();
			store.db
				.prepare(
					"INSERT INTO sync_peers(peer_device_id, actor_id, claimed_local_actor, created_at) VALUES ('partial-binding-peer', ?, 1, ?)",
				)
				.run(store.actorId, "2026-01-01T00:00:00Z");

			expect(() => store.sameActorPeerIds()).not.toThrow();
			expect(store.sameActorPeerIds()).toEqual([]);
		});

		it("fails closed without throwing when actor identity state is unavailable", () => {
			store.db.prepare("DROP TABLE identity_devices").run();
			store.db.prepare("DROP TABLE actors").run();
			store.db
				.prepare(
					`CREATE TABLE identity_devices(
					 device_id TEXT PRIMARY KEY, identity_id TEXT NOT NULL, status TEXT NOT NULL,
					 provenance TEXT NOT NULL
					 )`,
				)
				.run();
			store.db
				.prepare(
					`INSERT INTO identity_devices(device_id, identity_id, status, provenance)
					 VALUES ('missing-actor-peer', ?, 'active', 'user_confirmed_identity_setup')`,
				)
				.run(store.actorId);

			expect(() => store.sameActorPeerIds()).not.toThrow();
			expect(store.sameActorPeerIds()).toEqual([]);
		});

		it("returns true for claimed same-actor peer origin_device_id", () => {
			store.db
				.prepare(
					"INSERT INTO sync_peers(peer_device_id, actor_id, claimed_local_actor, created_at) VALUES (?, ?, ?, ?)",
				)
				.run("peer-claimed-1", store.actorId, 1, "2026-01-01T00:00:00Z");

			expect(
				store.memoryOwnedBySelf({
					actor_id: null,
					origin_device_id: "peer-claimed-1",
					metadata: {},
				}),
			).toBe(true);
		});

		it("returns true for legacy-sync actor IDs tied to claimed peers", () => {
			store.db
				.prepare(
					"INSERT INTO sync_peers(peer_device_id, actor_id, claimed_local_actor, created_at) VALUES (?, ?, ?, ?)",
				)
				.run("peer-claimed-2", store.actorId, 1, "2026-01-01T00:00:00Z");

			expect(
				store.memoryOwnedBySelf({
					actor_id: "legacy-sync:peer-claimed-2",
					origin_device_id: null,
					metadata: {},
				}),
			).toBe(true);
		});

		it("reads actor/origin ownership from metadata when top-level fields are absent", () => {
			store.db
				.prepare(
					"INSERT INTO sync_peers(peer_device_id, actor_id, claimed_local_actor, created_at) VALUES (?, ?, ?, ?)",
				)
				.run("peer-claimed-3", store.actorId, 1, "2026-01-01T00:00:00Z");

			expect(
				store.memoryOwnedBySelf({
					metadata: {
						actor_id: "legacy-sync:peer-claimed-3",
						origin_device_id: "peer-claimed-3",
					},
				}),
			).toBe(true);
		});

		it("memoryOwnedBySelf reflects sync_peers changes immediately (no caching)", () => {
			// Authorization-critical callers (forgetMemory, setMemoryVisibility,
			// etc.) call memoryOwnedBySelf to decide whether a write is
			// allowed. The result must reflect the latest sync_peers state
			// on every call — caching here would mean an unclaimed peer's
			// writes could still be authorized inside a stale window.
			expect(
				store.memoryOwnedBySelf({
					origin_device_id: "peer-fresh",
					metadata: {},
				}),
			).toBe(false);

			store.db
				.prepare(
					"INSERT INTO sync_peers(peer_device_id, actor_id, claimed_local_actor, created_at) VALUES (?, ?, ?, ?)",
				)
				.run("peer-fresh", store.actorId, 1, "2026-01-01T00:00:00Z");

			expect(
				store.memoryOwnedBySelf({
					origin_device_id: "peer-fresh",
					metadata: {},
				}),
			).toBe(true);

			store.db.prepare("DELETE FROM sync_peers WHERE peer_device_id = ?").run("peer-fresh");

			expect(
				store.memoryOwnedBySelf({
					origin_device_id: "peer-fresh",
					metadata: {},
				}),
			).toBe(false);
		});

		it("buildOwnershipPredicate snapshots sync_peers once for hot-loop callers", () => {
			store.db
				.prepare(
					"INSERT INTO sync_peers(peer_device_id, actor_id, claimed_local_actor, created_at) VALUES (?, ?, ?, ?)",
				)
				.run("peer-snapshot", store.actorId, 1, "2026-01-01T00:00:00Z");

			const predicate = store.buildOwnershipPredicate();
			const spy = vi.spyOn(store, "sameActorPeerIds");
			try {
				for (let index = 0; index < 50; index += 1) {
					predicate({ origin_device_id: "peer-snapshot", metadata: {} });
				}
				expect(spy).not.toHaveBeenCalled();
			} finally {
				spy.mockRestore();
			}
		});

		it("buildOwnershipPredicate snapshot does not observe later peer changes", () => {
			const predicate = store.buildOwnershipPredicate();

			store.db
				.prepare(
					"INSERT INTO sync_peers(peer_device_id, actor_id, claimed_local_actor, created_at) VALUES (?, ?, ?, ?)",
				)
				.run("peer-late", store.actorId, 1, "2026-01-01T00:00:00Z");

			// Frozen-snapshot semantics: each request rebuilds the predicate,
			// so callers that hold one across requests intentionally trade
			// freshness for the per-loop perf win. memoryOwnedBySelf remains
			// the always-fresh path for write-side authorization.
			expect(predicate({ origin_device_id: "peer-late", metadata: {} })).toBe(false);
			expect(store.memoryOwnedBySelf({ origin_device_id: "peer-late", metadata: {} })).toBe(true);
		});
	});

	describe("forget", () => {
		it("soft-deletes an existing memory", () => {
			const sessionId = insertTestSession(store.db);
			const memId = store.remember(sessionId, "discovery", "To Delete", "Body");

			store.forget(memId);

			const row = store.get(memId);
			expect(row).not.toBeNull();
			expect(row?.active).toBe(0);
			expect(row?.deleted_at).toBeTruthy();
			expect(row?.rev).toBe(2); // was 1, bumped to 2
		});

		it("updates metadata_json with clock_device_id", () => {
			const sessionId = insertTestSession(store.db);
			const memId = store.remember(sessionId, "discovery", "To Delete", "Body");
			store.forget(memId);

			const row = store.get(memId);
			expect(row?.metadata_json.clock_device_id).toBe(store.deviceId);
		});

		it("is a no-op for non-existent memory", () => {
			// Should not throw
			store.forget(99999);
		});
	});

	// -- rebootstrap mutation guard ------------------------------------------

	describe("rebootstrap mutation guard", () => {
		it("blocks remember() for shared-visibility memories when phase is needs_attention", () => {
			setSyncDaemonPhase(store.db, "needs_attention");
			const sessionId = insertTestSession(store.db);
			expect(() =>
				store.remember(sessionId, "discovery", "Shared", "Body", 0.5, [], {
					visibility: "shared",
				}),
			).toThrow("sync_rebootstrap_in_progress");
		});

		it("allows remember() for private memories when phase is needs_attention", () => {
			setSyncDaemonPhase(store.db, "needs_attention");
			const sessionId = insertTestSession(store.db);
			const id = store.remember(sessionId, "discovery", "Private", "Body", 0.5, [], {
				visibility: "private",
			});
			expect(id).toBeGreaterThan(0);
		});

		it("allows remember() for shared memories when phase is null (normal)", () => {
			const sessionId = insertTestSession(store.db);
			const id = store.remember(sessionId, "discovery", "Shared", "Body", 0.5, [], {
				visibility: "shared",
			});
			expect(id).toBeGreaterThan(0);
		});

		it("blocks forget() for shared-visibility memories when phase is needs_attention", () => {
			const sessionId = insertTestSession(store.db);
			const memId = store.remember(sessionId, "discovery", "Shared", "Body", 0.5, [], {
				visibility: "shared",
			});
			setSyncDaemonPhase(store.db, "needs_attention");
			expect(() => store.forget(memId)).toThrow("sync_rebootstrap_in_progress");
		});

		it("allows forget() for private memories when phase is needs_attention", () => {
			const sessionId = insertTestSession(store.db);
			const memId = store.remember(sessionId, "discovery", "Private", "Body", 0.5, [], {
				visibility: "private",
			});
			setSyncDaemonPhase(store.db, "needs_attention");
			store.forget(memId);
			expect(store.get(memId)?.active).toBe(0);
		});

		it("blocks remember() with default visibility (shared) when phase is needs_attention", () => {
			setSyncDaemonPhase(store.db, "needs_attention");
			const sessionId = insertTestSession(store.db);
			// No explicit visibility — defaults to "shared" via resolveProvenance
			expect(() => store.remember(sessionId, "discovery", "Default", "Body")).toThrow(
				"sync_rebootstrap_in_progress",
			);
		});

		it("allows shared memory writes when only sync identity is impaired", () => {
			setSyncDaemonPhase(store.db, "identity_error");
			const sessionId = insertTestSession(store.db);

			expect(() =>
				store.remember(
					sessionId,
					"discovery",
					"Local work continues",
					"Identity recovery must not block local memory capture.",
				),
			).not.toThrow();
		});

		it("blocks updateMemoryVisibility() to shared when phase is needs_attention", () => {
			const sessionId = insertTestSession(store.db);
			const memId = store.remember(sessionId, "discovery", "Private", "Body", 0.5, [], {
				visibility: "private",
			});
			setSyncDaemonPhase(store.db, "needs_attention");
			expect(() => store.updateMemoryVisibility(memId, "shared")).toThrow(
				"sync_rebootstrap_in_progress",
			);
		});

		it("allows updateMemoryVisibility() to private when phase is needs_attention", () => {
			const sessionId = insertTestSession(store.db);
			const memId = store.remember(sessionId, "discovery", "Shared", "Body", 0.5, [], {
				visibility: "shared",
			});
			setSyncDaemonPhase(store.db, "needs_attention");
			// Demoting to private should always work
			const updated = store.updateMemoryVisibility(memId, "private");
			expect(updated.visibility).toBe("private");
		});

		it("unblocks mutations after phase is cleared", () => {
			setSyncDaemonPhase(store.db, "needs_attention");
			const sessionId = insertTestSession(store.db);
			expect(() =>
				store.remember(sessionId, "discovery", "Shared", "Body", 0.5, [], {
					visibility: "shared",
				}),
			).toThrow("sync_rebootstrap_in_progress");

			setSyncDaemonPhase(store.db, null);
			const id = store.remember(sessionId, "discovery", "Shared", "Body", 0.5, [], {
				visibility: "shared",
			});
			expect(id).toBeGreaterThan(0);
		});
	});

	// -- recent --------------------------------------------------------------

	describe("recent", () => {
		it("returns active memories ordered by created_at DESC", () => {
			const sessionId = insertTestSession(store.db);
			// Insert with explicit timestamps to guarantee ordering
			const base = "2026-01-01T00:00:0";
			for (const [i, kind] of (["discovery", "feature", "bugfix"] as const).entries()) {
				store.db
					.prepare(
						`INSERT INTO memory_items(session_id, kind, title, body_text, confidence,
					tags_text, active, created_at, updated_at, metadata_json, rev, scope_id)
					VALUES (?, ?, ?, ?, 0.5, '', 1, ?, ?, '{}', 1, 'local-default')`,
					)
					.run(sessionId, kind, `Item ${i}`, `Body ${i}`, `${base}${i}Z`, `${base}${i}Z`);
			}

			const results = store.recent(10);
			expect(results).toHaveLength(3);
			// Newest first (bugfix at :02, feature at :01, discovery at :00)
			expect(results[0]?.kind).toBe("bugfix");
			expect(results[2]?.kind).toBe("discovery");
		});

		it("excludes soft-deleted memories", () => {
			const sessionId = insertTestSession(store.db);
			const id1 = store.remember(sessionId, "discovery", "Keep", "Body");
			const id2 = store.remember(sessionId, "discovery", "Delete", "Body");
			store.forget(id2);

			const results = store.recent(10);
			expect(results).toHaveLength(1);
			expect(results[0].id).toBe(id1);
		});

		it("respects limit and offset", () => {
			const sessionId = insertTestSession(store.db);
			for (let i = 0; i < 5; i++) {
				store.remember(sessionId, "discovery", `Item ${i}`, `Body ${i}`);
			}

			const page1 = store.recent(2, null, 0);
			const page2 = store.recent(2, null, 2);
			expect(page1).toHaveLength(2);
			expect(page2).toHaveLength(2);
			expect(page1[0].id).not.toBe(page2[0].id);
		});

		it("filters by kind", () => {
			const sessionId = insertTestSession(store.db);
			store.remember(sessionId, "discovery", "D1", "Body");
			store.remember(sessionId, "feature", "F1", "Body");
			store.remember(sessionId, "discovery", "D2", "Body");

			const results = store.recent(10, { kind: "discovery" });
			expect(results).toHaveLength(2);
			for (const r of results) {
				expect(r.kind).toBe("discovery");
			}
		});

		it("treats claimed same-actor peer rows as mine for SQL ownership filters", () => {
			const sessionId = insertTestSession(store.db);
			const now = "2026-01-01T00:00:00Z";
			store.db
				.prepare(
					"INSERT INTO sync_peers(peer_device_id, actor_id, claimed_local_actor, created_at) VALUES (?, ?, ?, ?)",
				)
				.run("peer-claimed", store.actorId, 1, now);

			const insertMemory = (
				title: string,
				actorId: string | null,
				originDeviceId: string | null,
				metadata: Record<string, unknown> = {},
			) => {
				const info = store.db
					.prepare(
						`INSERT INTO memory_items(
							session_id, kind, title, body_text, confidence, tags_text, active,
							created_at, updated_at, metadata_json, rev, scope_id, actor_id, origin_device_id
						 ) VALUES (?, 'discovery', ?, 'Body', 0.5, '', 1, ?, ?, ?, 1, 'local-default', ?, ?)`,
					)
					.run(sessionId, title, now, now, JSON.stringify(metadata), actorId, originDeviceId);
				return Number(info.lastInsertRowid);
			};

			const claimedDeviceId = insertMemory("Claimed peer device", null, "peer-claimed");
			const legacyActorId = insertMemory(
				"Claimed peer legacy actor",
				"legacy-sync:peer-claimed",
				"unknown-origin",
			);
			const metadataDeviceId = insertMemory("Claimed metadata peer device", null, null, {
				origin_device_id: "peer-claimed",
			});
			const metadataLegacyActorId = insertMemory("Claimed metadata legacy actor", null, null, {
				actor_id: "legacy-sync:peer-claimed",
			});
			const otherId = insertMemory("Other peer", "local:other-peer", "other-peer");

			const mineIds = store.recent(10, { ownership_scope: "mine" }).map((item) => item.id);
			expect(mineIds).toContain(claimedDeviceId);
			expect(mineIds).toContain(legacyActorId);
			expect(mineIds).toContain(metadataDeviceId);
			expect(mineIds).toContain(metadataLegacyActorId);
			expect(mineIds).not.toContain(otherId);

			const theirsIds = store.recent(10, { ownership_scope: "theirs" }).map((item) => item.id);
			expect(theirsIds).not.toContain(claimedDeviceId);
			expect(theirsIds).not.toContain(legacyActorId);
			expect(theirsIds).not.toContain(metadataDeviceId);
			expect(theirsIds).not.toContain(metadataLegacyActorId);
			expect(theirsIds).toContain(otherId);
		});

		it("uses authoritative bindings for SQL ownership filters", () => {
			const sessionId = insertTestSession(store.db);
			const now = "2026-01-01T00:00:00Z";
			store.db
				.prepare(
					`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
					 VALUES (?, 'Local', 1, 'active', ?, ?),
					        ('identity-other-filter', 'Other', 0, 'active', ?, ?)`,
				)
				.run(store.actorId, now, now, now, now);
			for (const [deviceId, identityId] of [
				["bound-local-filter", store.actorId],
				["bound-other-filter", "identity-other-filter"],
			] as const) {
				store.db
					.prepare(
						`INSERT INTO identity_devices(
						 device_id, identity_id, display_name, status, provenance, revision, migration_state,
						 idempotency_key, created_at, updated_at
						 ) VALUES (?, ?, ?, 'active', 'user_confirmed_identity_setup', ?,
						 'user_managed', ?, ?, ?)`,
					)
					.run(deviceId, identityId, deviceId, `revision-${deviceId}`, `key-${deviceId}`, now, now);
			}
			store.db
				.prepare(
					"INSERT INTO sync_peers(peer_device_id, actor_id, claimed_local_actor, created_at) VALUES ('bound-other-filter', ?, 1, ?)",
				)
				.run(store.actorId, now);
			const insertMemory = (title: string, deviceId: string) =>
				Number(
					store.db
						.prepare(
							`INSERT INTO memory_items(
							 session_id, kind, title, body_text, confidence, tags_text, active,
							 created_at, updated_at, metadata_json, rev, scope_id, origin_device_id
							 ) VALUES (?, 'discovery', ?, 'Body', 0.5, '', 1, ?, ?, '{}', 1,
							 'local-default', ?)`,
						)
						.run(sessionId, title, now, now, deviceId).lastInsertRowid,
				);
			const localId = insertMemory("Authoritatively local", "bound-local-filter");
			const otherId = insertMemory("Authoritatively other", "bound-other-filter");

			const mineIds = store.recent(10, { ownership_scope: "mine" }).map((item) => item.id);
			expect(mineIds).toContain(localId);
			expect(mineIds).not.toContain(otherId);
		});

		it("intersects explicit scope filters with local authorization", async () => {
			await grantScopeToLocalDevice("authorized-team");
			insertCoordinatorScope("unauthorized-team");
			const visibleId = insertScopedMemory("authorized-team", "Authorized recent");
			const hiddenId = insertScopedMemory("unauthorized-team", "Unauthorized recent");

			const defaultRecentIds = store.recent(10).map((item) => item.id);
			expect(defaultRecentIds).toContain(visibleId);
			expect(defaultRecentIds).not.toContain(hiddenId);

			expect(store.recent(10, { include_scope_ids: ["unauthorized-team"] })).toEqual([]);
			expect(store.recent(10, { scope_id: "unauthorized-team" })).toEqual([]);
			expect(
				store.recent(10, { include_scope_ids: ["authorized-team"] }).map((item) => item.id),
			).toContain(visibleId);
			expect(store.recent(10, { scope_id: "authorized-team" }).map((item) => item.id)).toContain(
				visibleId,
			);
		});

		it("treats legacy null/blank scope rows as locally visible", () => {
			const sessionId = insertTestSession(store.db);
			const now = "2026-01-01T00:00:00Z";
			const insertWithScope = (title: string, scopeValue: string | null): number => {
				const info = store.db
					.prepare(
						`INSERT INTO memory_items(
							session_id, kind, title, body_text, confidence, tags_text, active,
							created_at, updated_at, metadata_json, rev, scope_id
						 ) VALUES (?, 'discovery', ?, 'legacy body', 0.5, '', 1, ?, ?, '{}', 1, ?)`,
					)
					.run(sessionId, title, now, now, scopeValue);
				return Number(info.lastInsertRowid);
			};
			const nullScopeId = insertWithScope("Legacy null scope", null);
			const blankScopeId = insertWithScope("Legacy blank scope", "");

			const recentIds = store.recent(10).map((item) => item.id);
			expect(recentIds).toContain(nullScopeId);
			expect(recentIds).toContain(blankScopeId);

			const searchIds = store.search("legacy", 10).map((item) => item.id);
			expect(searchIds).toContain(nullScopeId);
			expect(searchIds).toContain(blankScopeId);

			expect(store.get(nullScopeId)?.title).toBe("Legacy null scope");
			expect(store.get(blankScopeId)?.title).toBe("Legacy blank scope");
		});
	});

	// -- recentByKinds -------------------------------------------------------

	describe("recentByKinds", () => {
		it("filters by multiple kinds", () => {
			const sessionId = insertTestSession(store.db);
			store.remember(sessionId, "discovery", "D1", "Body");
			store.remember(sessionId, "feature", "F1", "Body");
			store.remember(sessionId, "bugfix", "B1", "Body");
			store.remember(sessionId, "refactor", "R1", "Body");

			const results = store.recentByKinds(["discovery", "bugfix"]);
			expect(results).toHaveLength(2);
			const kinds = results.map((r) => r.kind);
			expect(kinds).toContain("discovery");
			expect(kinds).toContain("bugfix");
		});

		it("returns empty array for empty kinds list", () => {
			const results = store.recentByKinds([]);
			expect(results).toEqual([]);
		});

		it("intersects scope filters with local authorization", async () => {
			await grantScopeToLocalDevice("authorized-team");
			insertCoordinatorScope("unauthorized-team");
			const visibleId = insertScopedMemory("authorized-team", "Authorized by-kind");
			const hiddenId = insertScopedMemory("unauthorized-team", "Unauthorized by-kind");

			const defaultIds = store.recentByKinds(["discovery"], 10).map((item) => item.id);
			expect(defaultIds).toContain(visibleId);
			expect(defaultIds).not.toContain(hiddenId);

			expect(store.recentByKinds(["discovery"], 10, { scope_id: "unauthorized-team" })).toEqual([]);
			expect(
				store
					.recentByKinds(["discovery"], 10, { include_scope_ids: ["authorized-team"] })
					.map((item) => item.id),
			).toContain(visibleId);
		});
	});

	// -- stats ---------------------------------------------------------------

	describe("stats", () => {
		it("returns a structured stats object", () => {
			const sessionId = insertTestSession(store.db);
			store.remember(sessionId, "discovery", "Title", "Body");

			const result = store.stats();
			expect(result.database).toBeDefined();
			expect(result.database.path).toBe(dbPath);
			expect(result.database.size_bytes).toBeGreaterThan(0);
			expect(result.database.sessions).toBe(1);
			expect(result.database.memory_items).toBe(1);
			expect(result.database.active_memory_items).toBe(1);
			expect(result.database.artifacts).toBe(0);
			expect(result.database.raw_events).toBe(0);
		});

		it("counts inactive memories in total but not active", () => {
			const sessionId = insertTestSession(store.db);
			const _id1 = store.remember(sessionId, "discovery", "Active", "Body");
			const id2 = store.remember(sessionId, "discovery", "Deleted", "Body");
			store.forget(id2);

			const result = store.stats();
			expect(result.database.memory_items).toBe(2);
			expect(result.database.active_memory_items).toBe(1);
		});

		it("excludes memories outside locally authorized scopes from memory stats", async () => {
			await grantScopeToLocalDevice("authorized-team");
			insertCoordinatorScope("unauthorized-team");
			insertScopedMemory("authorized-team", "Authorized stats memory");
			insertScopedMemory("unauthorized-team", "Unauthorized stats memory");

			const result = store.stats();
			expect(result.database.sessions).toBe(1);
			expect(result.database.memory_items).toBe(1);
			expect(result.database.active_memory_items).toBe(1);
		});

		it("handles memory_vectors count failures without crashing", () => {
			const sessionId = insertTestSession(store.db);
			store.remember(sessionId, "discovery", "Vector test", "Body");
			store.db.exec("CREATE TABLE IF NOT EXISTS memory_vectors(id INTEGER)");

			const originalPrepare = store.db.prepare.bind(store.db);
			(store.db as unknown as { prepare: typeof store.db.prepare }).prepare = ((
				statement: string,
			) => {
				if (statement.includes("FROM memory_vectors")) {
					throw new Error("no such module: vec0");
				}
				return originalPrepare(statement);
			}) as typeof store.db.prepare;

			try {
				const result = store.stats();
				expect(result.database.vector_coverage).toBe(0);
			} finally {
				(store.db as unknown as { prepare: typeof store.db.prepare }).prepare = originalPrepare;
			}
		});
	});

	// -- usageAggregate ------------------------------------------------------

	describe("usageAggregate", () => {
		function insertUsageEvent(
			sessionId: number | null,
			event: string,
			tokensRead: number,
			tokensWritten: number,
			tokensSaved: number | null,
			createdAt = "2026-03-26T23:30:00Z",
		): void {
			store.db
				.prepare(
					`INSERT INTO usage_events(session_id, event, tokens_read, tokens_written, tokens_saved, created_at, metadata_json)
					 VALUES (?, ?, ?, ?, ?, ?, '{}')`,
				)
				.run(sessionId, event, tokensRead, tokensWritten, tokensSaved, createdAt);
		}

		it("groups by event and sums tokens with tokens_saved NULL coalesced to 0", () => {
			const sessionId = insertTestSession(store.db);
			insertUsageEvent(sessionId, "pack", 100, 10, 5);
			insertUsageEvent(sessionId, "pack", 200, 20, null);
			insertUsageEvent(sessionId, "search", 30, 3, 7);

			const rows = store.usageAggregate();
			const byEvent = new Map(rows.map((row) => [row.event, row]));
			expect(byEvent.get("pack")).toEqual({
				event: "pack",
				count: 2,
				tokens_read: 300,
				tokens_written: 30,
				// NULL tokens_saved on the second pack contributes 0.
				tokens_saved: 5,
			});
			expect(byEvent.get("search")).toEqual({
				event: "search",
				count: 1,
				tokens_read: 30,
				tokens_written: 3,
				tokens_saved: 7,
			});
		});

		it("restricts the aggregate to a project when a non-empty filter is given", () => {
			const codememSession = insertTestSession(store.db);
			store.db
				.prepare("UPDATE sessions SET project = ? WHERE id = ?")
				.run("codemem", codememSession);
			const otherSession = insertTestSession(store.db);
			store.db.prepare("UPDATE sessions SET project = ? WHERE id = ?").run("other", otherSession);
			insertUsageEvent(codememSession, "pack", 100, 10, 5);
			insertUsageEvent(otherSession, "pack", 1000, 100, 50);

			const filtered = store.usageAggregate("codemem");
			expect(filtered).toEqual([
				{ event: "pack", count: 1, tokens_read: 100, tokens_written: 10, tokens_saved: 5 },
			]);

			// Empty-string filter behaves like the unfiltered (global) variant.
			const globalViaEmpty = store.usageAggregate("");
			const global = store.usageAggregate();
			expect(globalViaEmpty).toEqual(global);
			expect(global).toEqual([
				{ event: "pack", count: 2, tokens_read: 1100, tokens_written: 110, tokens_saved: 55 },
			]);
		});

		it("returns an empty array when there are no usage events", () => {
			expect(store.usageAggregate()).toEqual([]);
			expect(store.usageAggregate("codemem")).toEqual([]);
		});

		it("backs store.stats().usage with the same unfiltered values", () => {
			const sessionId = insertTestSession(store.db);
			insertUsageEvent(sessionId, "pack", 100, 10, 5);
			insertUsageEvent(sessionId, "pack", 200, 20, null);
			insertUsageEvent(sessionId, "search", 30, 3, 7);

			const usage = store.stats().usage;
			// stats() sorts events by count DESC.
			expect(usage.events).toEqual([
				{ event: "pack", count: 2, tokens_read: 300, tokens_written: 30, tokens_saved: 5 },
				{ event: "search", count: 1, tokens_read: 30, tokens_written: 3, tokens_saved: 7 },
			]);
			expect(usage.totals).toEqual({
				events: 3,
				tokens_read: 330,
				tokens_written: 33,
				tokens_saved: 12,
			});
		});
	});

	// -- updateMemoryVisibility ----------------------------------------------

	describe("updateMemoryVisibility", () => {
		it("updates visibility to private with actor-scoped workspace_id", () => {
			const sessionId = insertTestSession(store.db);
			const memId = store.remember(sessionId, "discovery", "Title", "Body");

			const updated = store.updateMemoryVisibility(memId, "private");
			expect(updated.visibility).toBe("private");
			expect(updated.workspace_kind).toBe("personal");
			// Python uses personal:${actor_id} where actor_id = local:${device_id}
			expect(updated.workspace_id).toBe(`personal:${store.actorId}`);
		});

		it("updates metadata_json with clock_device_id on visibility change", () => {
			const sessionId = insertTestSession(store.db);
			const memId = store.remember(sessionId, "discovery", "Title", "Body");

			const updated = store.updateMemoryVisibility(memId, "private");
			expect(updated.metadata_json.clock_device_id).toBe(store.deviceId);
			expect(updated.metadata_json.visibility).toBe("private");
		});

		it("updates visibility to shared", () => {
			const sessionId = insertTestSession(store.db);
			const memId = rememberPrivate(store, sessionId);

			const updated = store.updateMemoryVisibility(memId, "shared");
			expect(updated.visibility).toBe("shared");
			expect(updated.workspace_kind).toBe("shared");
		});

		it("bumps rev on visibility change", () => {
			const sessionId = insertTestSession(store.db);
			const memId = store.remember(sessionId, "discovery", "Title", "Body");

			const original = store.get(memId);
			const updated = store.updateMemoryVisibility(memId, "private");
			expect(updated.rev).toBe((original?.rev as number) + 1);
		});

		it("throws for invalid visibility", () => {
			const sessionId = insertTestSession(store.db);
			const memId = store.remember(sessionId, "discovery", "Title", "Body");

			expect(() => store.updateMemoryVisibility(memId, "invalid")).toThrow(
				/visibility must be private or shared/,
			);
		});

		it("throws for non-existent memory", () => {
			expect(() => store.updateMemoryVisibility(99999, "shared")).toThrow(/memory not found/);
		});

		it("throws for inactive memory", () => {
			const sessionId = insertTestSession(store.db);
			const memId = store.remember(sessionId, "discovery", "Title", "Body");
			store.forget(memId);

			expect(() => store.updateMemoryVisibility(memId, "shared")).toThrow(/memory not found/);
		});

		it("throws for memory owned by another device", () => {
			const sessionId = insertTestSession(store.db);
			// Insert a memory with a different origin_device_id
			store.db
				.prepare(
					`INSERT INTO memory_items(session_id, kind, title, body_text, confidence,
					tags_text, active, created_at, updated_at, metadata_json,
					origin_device_id, rev, scope_id)
					VALUES (?, 'discovery', 'Foreign', 'Body', 0.5, '', 1, ?, ?, '{}', 'other-device', 1, 'local-default')`,
				)
				.run(sessionId, new Date().toISOString(), new Date().toISOString());
			const foreignId = Number(
				(store.db.prepare("SELECT last_insert_rowid() as id").get() as { id: number }).id,
			);

			expect(() => store.updateMemoryVisibility(foreignId, "private")).toThrow(
				/not owned by this device/,
			);
		});
	});

	// -- close ---------------------------------------------------------------

	describe("close", () => {
		it("closes the database connection", () => {
			const sessionId = insertTestSession(store.db);
			store.remember(sessionId, "discovery", "Title", "Body");
			store.close();

			// After close, operations should throw
			expect(() => store.get(1)).toThrow();
			// Prevent afterEach from double-closing
			store = undefined as unknown as MemoryStore;
		});
	});
});

// ---------------------------------------------------------------------------
// buildFilterClauses (unit tests)
// ---------------------------------------------------------------------------

describe("buildFilterClauses", () => {
	it("returns empty for null/undefined filters", () => {
		const result = buildFilterClauses(null);
		expect(result.clauses).toEqual([]);
		expect(result.params).toEqual([]);
		expect(result.joinSessions).toBe(false);
	});

	it("builds kind filter", () => {
		const result = buildFilterClauses({ kind: "discovery" });
		expect(result.clauses).toEqual(["memory_items.kind = ?"]);
		expect(result.params).toEqual(["discovery"]);
	});

	it("ignores a non-string kind instead of binding it", () => {
		const result = buildFilterClauses({ kind: 5 as unknown as string });
		expect(result.clauses).toEqual([]);
		expect(result.params).toEqual([]);
	});

	it("builds include_visibility filter", () => {
		const result = buildFilterClauses({ include_visibility: ["private", "shared"] });
		expect(result.clauses).toHaveLength(1);
		expect(result.clauses[0]).toContain("IN");
		expect(result.params).toEqual(["private", "shared"]);
	});

	it("normalizes visibility/workspace/trust values like Python", () => {
		const result = buildFilterClauses({
			visibility: [" Shared ", "INVALID", "private"],
			include_workspace_kinds: ["PERSONAL", "nope", "shared"],
			include_trust_states: ["Unreviewed", "bogus", "trusted"],
		});
		expect(result.params).toEqual([
			"shared",
			"private",
			"personal",
			"shared",
			"unreviewed",
			"trusted",
		]);
	});

	it("builds exclude_actor_ids filter", () => {
		const result = buildFilterClauses({ exclude_actor_ids: ["actor:123"] });
		expect(result.clauses).toHaveLength(1);
		expect(result.clauses[0]).toContain("NOT IN");
		expect(result.params).toEqual(["actor:123"]);
	});

	it("combines multiple filters", () => {
		const result = buildFilterClauses({
			kind: "feature",
			include_visibility: ["shared"],
			exclude_workspace_kinds: ["personal"],
		});
		expect(result.clauses).toHaveLength(3);
		expect(result.params).toEqual(["feature", "shared", "personal"]);
	});

	it("builds ownership_scope mine clause with actor/device context", () => {
		const result = buildFilterClausesWithContext(
			{ ownership_scope: "mine" },
			{ actorId: "local:device-1", deviceId: "device-1" },
		);
		expect(result.clauses).toHaveLength(1);
		expect(result.clauses[0]).toContain("memory_items.actor_id");
		expect(result.clauses[0]).toContain("$.actor_id");
		expect(result.clauses[0]).toContain("memory_items.origin_device_id");
		expect(result.clauses[0]).toContain("$.origin_device_id");
		expect(result.params).toEqual(["local:device-1", "device-1"]);
	});

	it("builds ownership_scope mine clause with claimed same-actor peers", () => {
		const result = buildFilterClausesWithContext(
			{ ownership_scope: "mine" },
			{
				actorId: "local:device-1",
				deviceId: "device-1",
				claimedDeviceIds: ["peer-a", " peer-a ", "peer-b"],
				legacyActorIds: ["legacy-sync:peer-a"],
			},
		);
		expect(result.clauses).toHaveLength(1);
		expect(result.clauses[0]).toContain("IN (?, ?)");
		expect(result.clauses[0]).toContain("IN (?)");
		expect(result.clauses[0]).toContain("$.actor_id");
		expect(result.clauses[0]).toContain("$.origin_device_id");
		expect(result.params).toEqual([
			"local:device-1",
			"device-1",
			"peer-a",
			"peer-b",
			"legacy-sync:peer-a",
		]);
	});

	it("builds ownership_scope theirs clause with null-safe comparisons", () => {
		const result = buildFilterClausesWithContext(
			{ ownership_scope: "theirs" },
			{ actorId: "local:device-1", deviceId: "device-1" },
		);
		expect(result.clauses).toHaveLength(1);
		expect(result.clauses[0]).toMatch(/^NOT \(/);
		expect(result.clauses[0]).toContain("$.actor_id");
		expect(result.clauses[0]).toContain("$.origin_device_id");
		expect(result.params).toEqual(["local:device-1", "device-1"]);
	});

	it("builds ownership_scope theirs as inverse of claimed same-actor ownership", () => {
		const result = buildFilterClausesWithContext(
			{ ownership_scope: "theirs" },
			{
				actorId: "local:device-1",
				deviceId: "device-1",
				claimedDeviceIds: ["peer-a"],
				legacyActorIds: ["legacy-sync:peer-a"],
			},
		);
		expect(result.clauses).toHaveLength(1);
		expect(result.clauses[0]).toMatch(/^NOT \(/);
		expect(result.clauses[0]).toContain("IN (?)");
		expect(result.clauses[0]).toContain("$.actor_id");
		expect(result.clauses[0]).toContain("$.origin_device_id");
		expect(result.params).toEqual(["local:device-1", "device-1", "peer-a", "legacy-sync:peer-a"]);
	});

	it("does not treat ownerless rows as mine when identity context is blank", () => {
		const result = buildFilterClausesWithContext(
			{ ownership_scope: "mine" },
			{ actorId: "", deviceId: "  " },
		);
		// Blank actor/device must match nothing rather than emitting `<expr> = ''`,
		// which would otherwise own every anonymous row and diverge from
		// MemoryStore.buildOwnershipPredicate().
		expect(result.clauses).toEqual(["(0 = 1)"]);
		expect(result.params).toEqual([]);
	});
});

// ---------------------------------------------------------------------------
// Fresh-database auto-bootstrap
// ---------------------------------------------------------------------------

describe("MemoryStore constructor auto-bootstrap", () => {
	let tmpDir: string;
	let prevCodememConfig: string | undefined;

	beforeEach(() => {
		prevCodememConfig = process.env.CODEMEM_CONFIG;
		tmpDir = mkdtempSync(join(tmpdir(), "codemem-bootstrap-test-"));
		process.env.CODEMEM_CONFIG = join(tmpDir, "config.json");
	});

	afterEach(() => {
		if (prevCodememConfig === undefined) delete process.env.CODEMEM_CONFIG;
		else process.env.CODEMEM_CONFIG = prevCodememConfig;
		rmSync(tmpDir, { recursive: true, force: true });
	});

	it("bootstraps schema when constructed against a path with no existing file", async () => {
		const dbPath = join(tmpDir, "fresh.sqlite");
		// This bootstrap round-trip tests persistence, not external embedding inference.
		const storeVectorsSpy = vi.spyOn(vectors, "storeVectors").mockResolvedValue();
		onTestFinished(() => storeVectorsSpy.mockRestore());
		// No pre-seeding — let the constructor discover an uninitialized DB.
		// This mirrors the MCP server / claude-hook-ingest entry points hitting
		// a fresh plugin install inside a wiped sandbox VM.
		const store = new MemoryStore(dbPath);
		try {
			// If bootstrap worked, basic reads succeed and stats report an empty store.
			const stats = store.stats();
			expect(stats.database.memory_items).toBe(0);
			expect(stats.database.sessions).toBe(0);
			expect(vectorStoreExists(store.db)).toBe(true);
			expect(tableExists(store.db, "memory_vectors_v1")).toBe(true);

			// Real query-path coverage: exercising `recent` / `recentByKinds`
			// hits memory_items + FTS/provenance joins that assertSchemaReady
			// alone doesn't catch if any table is missing.
			expect(store.recent(10)).toEqual([]);
			expect(store.recentByKinds(["discovery"])).toEqual([]);

			// And a write-then-read round-trip through the same constructor-
			// bootstrapped handle — the actual MCP-server hot path on fresh DBs.
			const sessionId = insertTestSession(store.db);
			const memId = store.remember(
				sessionId,
				"discovery",
				"post-bootstrap insert",
				"written on an auto-bootstrapped DB",
			);
			expect(store.get(memId)?.title).toBe("post-bootstrap insert");
		} finally {
			await store.closeAsync();
		}
	});

	it("bootstraps schema when constructed against an empty existing file", () => {
		const dbPath = join(tmpDir, "empty.sqlite");
		// Touch an empty file so connect() has to bootstrap an existing empty DB.
		writeFileSync(dbPath, "");
		const store = new MemoryStore(dbPath);
		try {
			const stats = store.stats();
			expect(stats.database.memory_items).toBe(0);
			// Same query-path smoke test as the fresh-path case.
			expect(store.recent(10)).toEqual([]);
		} finally {
			store.close();
		}
	});

	it("does not re-bootstrap an already-initialized database", () => {
		const dbPath = join(tmpDir, "existing.sqlite");
		// First construction bootstraps.
		const first = new MemoryStore(dbPath);
		const sessionId = insertTestSession(first.db);
		const memId = first.remember(
			sessionId,
			"discovery",
			"persisted memory",
			"should survive a second construction",
		);
		first.close();

		// Second construction must not wipe or re-run bootstrap DDL destructively.
		const second = new MemoryStore(dbPath);
		try {
			const fetched = second.get(memId);
			expect(fetched?.title).toBe("persisted memory");
		} finally {
			second.close();
		}
	});
});
it("retrieves memories moved by an earlier version only under the new session project", () => {
	// Arrange: isolate config, identity keys, and embedding work as well as persisted rows.
	const tmpDir = mkdtempSync(join(tmpdir(), "codemem-store-move-test-"));
	const originalEnv = { ...process.env };
	const storeVectorsSpy = vi.spyOn(vectors, "storeVectors").mockResolvedValue();
	let fixtureStore: MemoryStore | undefined;
	onTestFinished(() => {
		fixtureStore?.close();
		storeVectorsSpy.mockRestore();
		process.env = originalEnv;
		rmSync(tmpDir, { recursive: true, force: true });
	});
	process.env.CODEMEM_CONFIG = join(tmpDir, "config.json");
	process.env.CODEMEM_ACTOR_ID = "test-actor";
	process.env.CODEMEM_ACTOR_DISPLAY_NAME = "Test Actor";
	process.env.CODEMEM_MEMORY_CROSS_SESSION_DEDUP_WINDOW_MS = "0";
	process.env.CODEMEM_DEBUG = "0";
	const store = new MemoryStore(":memory:", { keysDir: join(tmpDir, "keys") });
	fixtureStore = store;
	const row = (table: string) => store.db.prepare(`SELECT * FROM ${table}`).get();
	const sid = store.startSession({ project: "old" });
	const id = store.remember(sid, "bugfix", "relocationneedle", "Original body");
	const [session, memory] = [row("sessions"), row("memory_items")];
	seedEarlierProjectMove(store.db, id, "new"); // Act: leave what an earlier Feed move stored.
	expect(row("sessions")).toEqual({ ...session, project: "new" }); // Assert: only session changes.
	expect(row("memory_items")).toEqual(memory);
	for (const project of ["new", "old"]) {
		const ids = project === "new" ? [id] : [];
		expect(store.recent(10, { project }).map((x) => x.id)).toEqual(ids);
		expect(store.recentByKinds(["bugfix"], 10, { project }).map((x) => x.id)).toEqual(ids);
		expect(store.search("relocationneedle", 10, { project }).map((x) => x.id)).toEqual(ids);
	}
});

const PROJECT_CHANGES = ["moveMemoryProject", "moveMemoryProjectForUser"] as const;
const projectChangeRefusal = expect.objectContaining({
	code: "project_change_unavailable",
	message: expect.stringMatching(/No memories changed\.$/),
});

/** Two memories in one session of "test-project". Neither has been given a Space yet. */
function seedProjectSession(store: MemoryStore) {
	const sessionId = insertTestSession(store.db);
	const memoryId = store.remember(sessionId, "discovery", "Title A", "Body");
	const siblingId = store.remember(sessionId, "discovery", "Title B", "Body");
	const update = (sql: string, id: number, value: unknown) => store.db.prepare(sql).run(value, id);
	const setMemory = (id: number, column: string, value: unknown) =>
		update(`UPDATE memory_items SET ${column} = ? WHERE id = ?`, id, value);
	const setBoth = (column: string, value: unknown) => {
		for (const id of [memoryId, siblingId]) setMemory(id, column, value);
	};
	const renameSession = (project: string | null) =>
		update("UPDATE sessions SET project = ? WHERE id = ?", sessionId, project);
	setBoth("scope_id", null);
	return { store, sessionId, memoryId, siblingId, setMemory, setBoth, renameSession };
}

/** The result or the error, once the store is shown to hold the same bytes. */
function withoutWrites(store: MemoryStore, act: () => unknown): unknown {
	// Counts rows written by a statement even when its transaction is rolled back.
	const written = () => store.db.prepare("SELECT total_changes()").pluck().get();
	const [stored, before] = [store.db.serialize(), written()];
	let outcome: unknown;
	try {
		outcome = act();
	} catch (error) {
		outcome = error;
	}
	expect(written(), "rows written").toBe(before);
	expect(store.db.serialize().equals(stored), "the stored bytes").toBe(true);
	return outcome;
}

/** Every request is for "other". No state here proves that its recipients would be the same. */
const UNPROVEN: Record<string, (seeded: ReturnType<typeof seedProjectSession>) => void> = {
	"private, without peers": ({ setBoth }) => setBoth("visibility", "private"),
	shared: ({ setBoth }) => setBoth("visibility", "shared"),
	"without a Project": ({ renameSession, setBoth }) => {
		renameSession(null);
		setBoth("project", null);
	},
	"mixed with another device's": ({ siblingId, setMemory }) => {
		setMemory(siblingId, "origin_device_id", "peer-device");
		setMemory(siblingId, "actor_id", "peer-actor");
	},
	"this user's from another device": ({ setBoth }) => setBoth("origin_device_id", "other-laptop"),
	"moved by an earlier version": ({ store, memoryId }) => {
		seedEarlierProjectMove(store.db, memoryId, "other");
	},
	"beside a sibling's old label": ({ memoryId, renameSession, setMemory }) => {
		renameSession("other");
		setMemory(memoryId, "project", "other");
	},
	"beside a forgotten old label": ({ store, memoryId, siblingId, renameSession, setMemory }) => {
		renameSession("other");
		setMemory(memoryId, "project", "other");
		store.forget(siblingId);
	},
	"relabelled without their session": ({ setBoth }) => setBoth("project", "other"),
	// Some readers use a blank label as the name.
	"beside a blank label": ({ siblingId, renameSession, setBoth, setMemory }) => {
		renameSession("other");
		setBoth("project", "other");
		setMemory(siblingId, "project", "");
	},
	"in another case": ({ renameSession, setBoth }) => {
		renameSession("Other");
		setBoth("project", "Other");
	},
};

describe("moveMemoryProject", () => {
	let fixture: ReturnType<typeof createStoreFixture>;
	let store: MemoryStore;
	beforeEach(() => {
		fixture = createStoreFixture();
		store = fixture.store;
	});
	afterEach(() => fixture.cleanup());

	it.each(
		PROJECT_CHANGES.flatMap((method) => Object.keys(UNPROVEN).map((state) => ({ method, state }))),
	)("$method refuses memories $state, and writes nothing", ({ method, state }) => {
		const seeded = seedProjectSession(store);
		UNPROVEN[state]?.(seeded);
		const change = () => store[method](seeded.memoryId, "other");
		expect(withoutWrites(store, change)).toEqual(projectChangeRefusal);
	});

	it.each(PROJECT_CHANGES)("%s confirms the project a session is already in", (method) => {
		const { sessionId, memoryId, siblingId, setMemory } = seedProjectSession(store);
		const unchanged = { session_id: sessionId, project: "test-project", moved_memory_count: 0 };
		const confirm = () => store[method](memoryId, "  test-project  ");
		expect(withoutWrites(store, confirm)).toEqual(unchanged);
		// Older rows have no label of their own. Readers use the session's.
		setMemory(siblingId, "project", null);
		expect(withoutWrites(store, confirm)).toEqual(unchanged);
	});

	it.each(PROJECT_CHANGES)("the next capture keeps its project after %s refuses", (method) => {
		const { sessionId, memoryId } = seedProjectSession(store);
		const change = () => store[method](memoryId, "other");
		expect(withoutWrites(store, change)).toEqual(projectChangeRefusal);

		const next = store.remember(sessionId, "discovery", "Title C", "Body");
		const labels = store.db
			.prepare(`SELECT m.project AS memory, s.project AS session FROM memory_items AS m
				JOIN sessions AS s ON s.id = m.session_id WHERE m.id = ?`)
			.get(next);
		expect(labels).toEqual({ memory: "test-project", session: "test-project" });
	});

	it.each(PROJECT_CHANGES)(
		"%s first rejects empty names and memories it can't change",
		(method) => {
			const { memoryId, siblingId, setMemory } = seedProjectSession(store);
			// The answer can't depend on whether the project would change.
			const expectBoth = (id: number, message: string) => {
				for (const project of ["other", "test-project"]) {
					const error = withoutWrites(store, () => store[method](id, project));
					expect((error as Error).message).toBe(message);
				}
			};

			for (const blank of ["", "   "])
				expect(() => store[method](memoryId, blank)).toThrow(/non-empty/);
			expectBoth(99999, "memory not found");
			store.forget(siblingId);
			expectBoth(siblingId, "memory not found");
			setMemory(memoryId, "actor_id", "peer-actor");
			setMemory(memoryId, "origin_device_id", "peer-device");
			expectBoth(memoryId, "memory not owned by this device");
		},
	);

	it("recognizes self-ownership from metadata_json on legacy rows with null top-level columns", () => {
		const { memoryId, setMemory } = seedProjectSession(store);
		// Simulate a legacy/imported row: clear top-level actor_id /
		// origin_device_id, but stash the same values inside metadata_json.
		setMemory(memoryId, "actor_id", null);
		setMemory(memoryId, "origin_device_id", null);
		const owner = { actor_id: store.actorId, origin_device_id: store.deviceId };
		setMemory(memoryId, "metadata_json", JSON.stringify(owner));

		// Ownership check should succeed now that metadata_json is parsed.
		expect(store.moveMemoryProject(memoryId, "test-project").project).toBe("test-project");
		const change = () => store.moveMemoryProject(memoryId, "other");
		expect(withoutWrites(store, change)).toEqual(projectChangeRefusal);
	});
});

const LEGACY_REVIEW = "legacy-shared-review";
const legacyReviewRefusal = expect.objectContaining({
	code: "legacy_shared_review_reassignment_unavailable",
	message: expect.stringMatching(/No memories changed\.$/),
});

/** Copies this device may otherwise move. None records which device wrote it before Spaces. */
const LEGACY_COPIES: Record<string, Record<string, unknown>> = {
	"this device's own original": {},
	"a copy from this person's other device": { origin_device_id: "other-laptop" },
	"a copy without an origin": { origin_device_id: null },
	"a copy later made private": { visibility: "private" },
	"a copy whose stored scope has spaces around it": { scope_id: ` ${LEGACY_REVIEW} ` },
	"a copy the upgrade hasn't filed yet": { scope_id: null },
	"an unfiled copy with an empty scope": { scope_id: "" },
	"an unfiled copy without a visibility": { scope_id: null, visibility: null },
};

describe("reassignMemoryScope for memories shared before Spaces", () => {
	let fixture: ReturnType<typeof createStoreFixture>;
	let store: MemoryStore;
	let memoryId: number;
	beforeEach(() => {
		fixture = createStoreFixture();
		store = fixture.store;
		ensureScopeBackfillScopes(store.db);
		store.db.exec(`INSERT INTO replication_scopes(
			scope_id, label, kind, authority_type, membership_epoch, status, created_at, updated_at
		) VALUES ('team', 'Team', 'team', 'local', 0, 'active', '2026-05-01', '2026-05-01')`);
		memoryId = store.remember(insertTestSession(store.db), "discovery", "Old", "Old body");
		setMemory({ scope_id: LEGACY_REVIEW });
	});
	afterEach(() => fixture.cleanup());

	function setMemory(columns: Record<string, unknown>) {
		for (const [column, value] of Object.entries(columns))
			store.db.prepare(`UPDATE memory_items SET ${column} = ? WHERE id = ?`).run(value, memoryId);
	}
	const move = (target: string) =>
		withoutWrites(store, () => store.reassignMemoryScope(memoryId, target));

	it.each(
		Object.keys(LEGACY_COPIES).flatMap((copy) =>
			["team", "local-default"].map((target) => ({ copy, target })),
		),
	)("refuses to move $copy to $target, and writes nothing", ({ copy, target }) => {
		setMemory(LEGACY_COPIES[copy] ?? {});
		const read = store.get(memoryId);
		expect(move(target)).toEqual(legacyReviewRefusal);
		expect(store.get(memoryId)).toEqual(read);
	});

	it("gives the same refusal while sync needs attention", () => {
		setSyncDaemonPhase(store.db, "needs_attention");
		expect(move("team")).toEqual(legacyReviewRefusal);
	});

	it("rolls back the scope it stamps when an old mapping files the memory in the review", () => {
		store.db.prepare("UPDATE sessions SET cwd = '/work/old'").run();
		seedEarlierProjectMapping(store.db, {
			workspaceIdentity: "/work/old",
			projectPattern: "/work/old",
			scopeId: LEGACY_REVIEW,
		});
		// The upgrade would file a private memory in Local only, so its mapping still applies.
		setMemory({ scope_id: null, visibility: "private" });
		const before = store.db.serialize();
		expect(() => store.reassignMemoryScope(memoryId, "team")).toThrow(legacyReviewRefusal);
		expect(store.db.serialize().equals(before)).toBe(true);
	});

	it("still reads and confirms a memory that is already in the review", () => {
		const stored = { id: memoryId, scope_id: LEGACY_REVIEW, body_text: "Old body" };
		expect(move(LEGACY_REVIEW)).toMatchObject(stored);
		expect(store.get(memoryId)).toMatchObject(stored);
	});

	it("keeps earlier denials, so the refusal doesn't show where another person's memory is", () => {
		const message = (target: string) => (move(target) as Error).message;
		expect(message("  ")).toBe("scope_id must be a non-empty string");
		expect(message("missing")).toBe("scope not found or inactive: missing");
		setMemory({ scope_id: null });
		expect(message("missing")).toBe("scope not found or inactive: missing");
		setMemory({ actor_id: "peer-actor", origin_device_id: "peer-device" });
		expect(message("team")).toBe("memory not owned by this device");
		setMemory({ active: 0 });
		expect(message("team")).toBe("memory not found");
	});

	it("still moves a memory between other Spaces, and into the review", () => {
		setMemory({ scope_id: "local-default" });
		expect(store.reassignMemoryScope(memoryId, "team").scope_id).toBe("team");
		expect(store.reassignMemoryScope(memoryId, "local-default").scope_id).toBe("local-default");
		expect(store.reassignMemoryScope(memoryId, LEGACY_REVIEW).scope_id).toBe(LEGACY_REVIEW);
		expect(move("team")).toEqual(legacyReviewRefusal);
	});
});

describe("reassignMemoryScope for memories the upgrade hasn't filed yet", () => {
	let fixture: ReturnType<typeof createStoreFixture>;
	let store: MemoryStore;
	beforeEach(() => {
		fixture = createStoreFixture();
		store = fixture.store;
		ensureScopeBackfillScopes(store.db);
		store.db.exec(`INSERT INTO replication_scopes(
			scope_id, label, kind, authority_type, membership_epoch, status, created_at, updated_at
		) VALUES ('team', 'Team', 'team', 'local', 0, 'active', '2026-05-01', '2026-05-01')`);
	});
	afterEach(() => fixture.cleanup());

	/** A memory of this device's own with these stored columns. */
	function oldMemory(columns: Record<string, string | null>): number {
		// Sessions share a memory with the same title, so each gets its own.
		const session = insertTestSession(store.db);
		const id = store.remember(session, "discovery", `Old ${session}`, "Old body");
		for (const [column, value] of Object.entries(columns))
			store.db.prepare(`UPDATE memory_items SET ${column} = ? WHERE id = ?`).run(value, id);
		return id;
	}
	const move = (id: number, target: string) =>
		withoutWrites(store, () => store.reassignMemoryScope(id, target));

	it("doesn't put one in the Space an old mapping names", () => {
		const id = oldMemory({ scope_id: null });
		store.db.prepare("UPDATE sessions SET cwd = '/work/old'").run();
		seedEarlierProjectMapping(store.db, {
			workspaceIdentity: "/work/old",
			projectPattern: "/work/old",
			scopeId: "team",
		});
		expect(move(id, "team")).toEqual(legacyReviewRefusal);
		expect(move(id, "local-default")).toEqual(legacyReviewRefusal);
	});

	it.each([[null], [""]])("confirms one in the review without filing it (scope %j)", (scope_id) => {
		const id = oldMemory({ scope_id });
		const stored = { id, scope_id, body_text: "Old body" };
		expect(move(id, LEGACY_REVIEW)).toMatchObject(stored);
		expect(store.get(id)).toMatchObject(stored);
		backfillScopeIds(store.db);
		expect(store.get(id)).toMatchObject({ ...stored, scope_id: LEGACY_REVIEW });
	});

	/** Whether the move is refused. A move that goes through is undone. */
	function refused(id: number): boolean {
		const undo = new Error("undo");
		let outcome: unknown;
		const attempt = store.db.transaction(() => {
			try {
				outcome = store.reassignMemoryScope(id, "team").scope_id;
			} catch (error) {
				outcome = error;
			}
			throw undo;
		});
		expect(attempt).toThrow(undo);
		if (outcome !== "team") expect(outcome).toEqual(legacyReviewRefusal);
		return outcome !== "team";
	}

	it("refuses exactly the memories the upgrade files in the review", () => {
		const cases = [null, "shared", " Private ", "personal", "other"].flatMap((visibility) =>
			[null, "shared", "Personal"].flatMap((workspace_kind) =>
				[null, "shared:default", "personal:adam"].flatMap((workspace_id) =>
					[null, "", "  ", "local-default", LEGACY_REVIEW].map((scope_id) => {
						const columns = { visibility, workspace_kind, workspace_id, scope_id };
						return { id: oldMemory(columns), columns };
					}),
				),
			),
		);
		const before = cases.map(({ id, columns }) => ({ ...columns, refused: refused(id) }));

		backfillScopeIds(store.db, { memoryLimit: cases.length + 1 });

		const scopeOf = store.db.prepare("SELECT scope_id FROM memory_items WHERE id = ?").pluck();
		expect(before).toEqual(
			cases.map(({ id, columns }) => ({ ...columns, refused: scopeOf.get(id) === LEGACY_REVIEW })),
		);
		// 45 are stored there, and 24 of the 90 without a scope will be.
		expect(before.filter((memory) => memory.refused)).toHaveLength(69);
	});
});

describe("scope-mapped remember stamps (isolated)", () => {
	let fixture: ReturnType<typeof createStoreFixture>;
	let store: MemoryStore;
	let tmpDir: string;

	beforeEach(() => {
		fixture = createStoreFixture();
		store = fixture.store;
		tmpDir = fixture.tmpDir;
	});

	afterEach(() => {
		fixture.cleanup();
	});

	it("stamps mapped scope on new memory and replication op", () => {
		// Real temp dirs, not hardcoded POSIX paths: on Windows the resolver
		// path.resolve()s the cwd (drive prefix), which would never match a
		// "/work/..." fixture pattern.
		const acmeRoot = join(tmpDir, "acme");
		const serviceDir = join(acmeRoot, "service");
		mkdirSync(serviceDir, { recursive: true });
		const sessionId = insertTestSession(store.db);
		store.db
			.prepare("UPDATE sessions SET cwd = ?, project = ? WHERE id = ?")
			.run(serviceDir, "service", sessionId);
		store.db
			.prepare(
				`INSERT INTO project_scope_mappings(
					workspace_identity, project_pattern, scope_id, priority, source, created_at, updated_at
				 ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				serviceDir.replaceAll("\\", "/"),
				`${acmeRoot.replaceAll("\\", "/")}/*`,
				"acme-work",
				10,
				"user",
				"2026-05-01T00:00:00Z",
				"2026-05-01T00:00:00Z",
			);

		const memId = store.remember(sessionId, "feature", "Scoped mapped", "Feature body");
		const memory = store.db
			.prepare("SELECT import_key, scope_id FROM memory_items WHERE id = ?")
			.get(memId) as { import_key: string; scope_id: string | null };
		expect(memory.scope_id).toBe("acme-work");

		const op = store.db
			.prepare("SELECT scope_id, payload_json FROM replication_ops WHERE entity_id = ?")
			.get(memory.import_key) as { scope_id: string | null; payload_json: string };
		expect(op.scope_id).toBe("acme-work");
		expect(JSON.parse(op.payload_json).scope_id).toBe("acme-work");
	});
});

describe("scope-mapped remember dedup (isolated)", () => {
	let fixture: ReturnType<typeof createStoreFixture>;
	let store: MemoryStore;
	let tmpDir: string;

	beforeEach(() => {
		fixture = createStoreFixture();
		store = fixture.store;
		tmpDir = fixture.tmpDir;
	});

	afterEach(() => {
		fixture.cleanup();
	});

	it("does not dedup duplicate titles across different scopes", () => {
		// Real temp dirs for the same Windows reason as the mapped-scope
		// stamp test above.
		const acmeRoot = join(tmpDir, "acme");
		const serviceDir = join(acmeRoot, "service");
		const ossRoot = join(tmpDir, "oss");
		const codememDir = join(ossRoot, "codemem");
		mkdirSync(serviceDir, { recursive: true });
		mkdirSync(codememDir, { recursive: true });
		const sessionA = insertTestSession(store.db);
		const sessionB = insertTestSession(store.db);
		store.db
			.prepare("UPDATE sessions SET cwd = ?, project = ? WHERE id = ?")
			.run(serviceDir, "service", sessionA);
		store.db
			.prepare("UPDATE sessions SET cwd = ?, project = ? WHERE id = ?")
			.run(codememDir, "codemem", sessionB);
		store.db
			.prepare(
				`INSERT INTO project_scope_mappings(
					workspace_identity, project_pattern, scope_id, priority, source, created_at, updated_at
				 ) VALUES (?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				serviceDir.replaceAll("\\", "/"),
				`${acmeRoot.replaceAll("\\", "/")}/*`,
				"acme-work",
				10,
				"user",
				"2026-05-01T00:00:00Z",
				"2026-05-01T00:00:00Z",
				codememDir.replaceAll("\\", "/"),
				`${ossRoot.replaceAll("\\", "/")}/*`,
				"oss-codemem",
				10,
				"user",
				"2026-05-01T00:00:00Z",
				"2026-05-01T00:00:00Z",
			);

		const firstId = store.remember(sessionA, "discovery", "Shared title", "Original body", 0.9);
		const secondId = store.remember(sessionB, "discovery", "Shared title", "Duplicate body", 0.5);

		expect(secondId).not.toBe(firstId);
		const scopes = store.db
			.prepare("SELECT scope_id FROM memory_items ORDER BY id")
			.all() as Array<{ scope_id: string | null }>;
		expect(scopes).toEqual([{ scope_id: "acme-work" }, { scope_id: "oss-codemem" }]);
	});
});
