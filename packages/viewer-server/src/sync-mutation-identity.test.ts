import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	analyzeProjectScopeMappingChangeGuardrails,
	analyzeProjectScopeMappingDeletionGuardrails,
	connect,
	ensureDeviceIdentity,
	initTestSchema,
	MemoryStore,
} from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { refreshManagedScopeFixture } from "../../core/src/managed-scope-test-fixtures.js";
import { syncRoutes } from "./routes/sync.js";

const projectIdentity = "https://example.test/enrollment/project.git";
const scopeId = "enrollment-scope";
const spaceChanges = ["save", "delete"] as const;
type Mutation = (typeof spaceChanges)[number];
let directory: string;
let keysDir: string;
let store: MemoryStore;
let deviceId: string;
let memoryId: number;
let mappingId: number;

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date("2026-10-07T00:00:00.000Z"));
	directory = mkdtempSync(join(tmpdir(), "codemem-sync-enrollment-"));
	keysDir = join(directory, "keys");
	vi.stubEnv("CODEMEM_KEYS_DIR", keysDir);
	vi.stubEnv("CODEMEM_DEVICE_ID", "");
	vi.stubEnv("CODEMEM_ACTOR_ID", "");
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	vi.stubGlobal(
		"fetch",
		vi.fn(() => {
			throw new Error("Unexpected network call");
		}),
	);
	const dbPath = join(directory, "memory.sqlite");
	const db = connect(dbPath);
	initTestSchema(db);
	db.close();
	// The viewer starts before enrollment; ensure persists identity without refreshing it.
	store = new MemoryStore(dbPath, { keysDir });
	expect(store.deviceId).toBe("local");
	[deviceId] = ensureDeviceIdentity(store.db, { keysDir });
	expect(deviceId).not.toBe("local");
	expect(store.deviceId).toBe("local");
	const sessionId = store.startSession({ cwd: "/workspace/enrollment", project: "old-project" });
	memoryId = store.remember(sessionId, "decision", "Enrolled history", "History body");
	store.endSession(sessionId);
	const now = new Date().toISOString();
	store.db
		.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type,
		coordinator_id, group_id, membership_epoch, status, created_at, updated_at)
		VALUES (?, 'Enrollment', 'managed_project', 'coordinator',
		'test-coordinator', 'test-group', 1, 'active', ?, ?)`)
		.run(scopeId, now, now);
	store.db
		.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status,
		membership_epoch, updated_at) VALUES (?, ?, 'member', 'active', 1, ?)`)
		.run(scopeId, deviceId, now);
	// Imported history already belongs to the enrolled identity, not the fallback actor.
	store.db
		.prepare(`UPDATE memory_items SET scope_id = ?, origin_device_id = ?, actor_id = ?
		WHERE id = ?`)
		.run(scopeId, deviceId, `local:${deviceId}`, memoryId);
	store.db
		.prepare(`UPDATE sessions SET git_remote = ?, metadata_json = ? WHERE id = ?`)
		.run(
			projectIdentity,
			JSON.stringify({ codemem_repository_identity: projectIdentity }),
			sessionId,
		);
	mappingId = Number(
		store.db
			.prepare(`INSERT INTO project_scope_mappings(workspace_identity,
		project_pattern, scope_id, priority, source, created_at, updated_at)
		VALUES (?, ?, ?, 0, 'test', ?, ?)`)
			.run(projectIdentity, projectIdentity, scopeId, now, now).lastInsertRowid,
	);
});

afterEach(() => {
	store?.close();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	vi.useRealTimers();
	rmSync(directory, { recursive: true, force: true });
});

function snapshot() {
	return Object.fromEntries(
		[
			"sessions",
			"memory_items",
			"project_scope_mappings",
			"replication_ops",
			"sync_device",
			"scope_memberships",
			"recipient_policy_authority_states",
			"share_operations",
		].map((table) => [table, store.db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all()]),
	);
}

function mutate(mutation: Mutation) {
	// Space changes use the identity this Viewer already adopted, which Devices does on load.
	store.adoptEnsuredDeviceIdentity(deviceId);
	const app = syncRoutes(() => store);
	let path = "/api/sync/sharing-domains/project-mappings";
	let method = "PUT";
	let body: Record<string, unknown> = {
		workspace_identity: projectIdentity,
		project_pattern: projectIdentity,
		priority: 5,
		scope_id: scopeId,
	};
	if (mutation === "save") {
		body.confirmed_guardrail_tokens = analyzeProjectScopeMappingChangeGuardrails(store.db, {
			deviceId,
			workspace_identity: projectIdentity,
			project_pattern: projectIdentity,
			scope_id: scopeId,
			priority: 5,
		}).warnings.map((warning) => warning.confirmation_token);
	} else if (mutation === "delete") {
		path += `/${mappingId}`;
		method = "DELETE";
		body = {
			confirmed_guardrail_tokens: analyzeProjectScopeMappingDeletionGuardrails(
				store.db,
				mappingId,
				deviceId,
			).map((warning) => warning.confirmation_token),
		};
	}
	return app.request(path, {
		method,
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}

const keyFile = () => join(keysDir, "device.key");
it("reads a key for the device a store would adopt, and otherwise for the one it runs as", () => {
	const current = store.scopeResolutionDeviceContext();
	const candidate = store.scopeResolutionDeviceContext(deviceId);
	const enrolledKey = readFileSync(`${keyFile()}.pub`, "utf-8").trim();
	expect(current.loadExpectedPublicKey?.()).toBeUndefined();
	expect(candidate.loadExpectedPublicKey?.()).toBe(enrolledKey);
	store.adoptEnsuredDeviceIdentity(deviceId);
	expect(current.loadExpectedPublicKey?.()).toBe(enrolledKey);

	const runtimeSigningKey = { deviceId: "injected-device", publicKey: "ssh-ed25519 injected" };
	const injected = new MemoryStore(store.dbPath, { keysDir, runtimeSigningKey });
	const keyFor = (id?: string) =>
		injected.scopeResolutionDeviceContext(id).loadExpectedPublicKey?.();
	expect(["injected-device", deviceId, undefined].map(keyFor)).toEqual([
		"ssh-ed25519 injected",
		undefined,
		undefined,
	]);
	injected.close();
});

it.each(spaceChanges)("uses ensured membership for %s after viewer startup", async (mutation) => {
	// Arrange: only the newly persisted device has proof bound to its actual signing key.
	await refreshManagedScopeFixture(store.db, { keysDir, deviceId, scopeIds: [scopeId] });
	const before = snapshot();
	// Act: past the permission check, a confirmation doesn't allow the change.
	const response = await mutate(mutation);
	// Assert.
	expect(response.status).toBe(409);
	expect(await response.json()).toMatchObject({ code: "project_mapping_change_unavailable" });
	expect(store.deviceId).toBe(deviceId);
	expect(store.actorId).toBe(`local:${deviceId}`);
	expect(snapshot()).toEqual(before);
	expect(globalThis.fetch).not.toHaveBeenCalled();
});

const denied = spaceChanges.flatMap((mutation) =>
	(["revoked", "missing", "old-local-only", "uncached"] as const).map((membership) => ({
		mutation,
		membership,
	})),
);
it.each(denied)(
	"denies $mutation with $membership enrollment membership",
	async ({ mutation, membership }) => {
		// Arrange: stale or unproven membership must never grant the ensured device access.
		if (mutation === "save") {
			store.db
				.prepare("UPDATE memory_items SET scope_id = 'local-default' WHERE id = ?")
				.run(memoryId);
		}
		if (membership === "revoked") {
			store.db
				.prepare("UPDATE scope_memberships SET status = 'revoked' WHERE device_id = ?")
				.run(deviceId);
		} else if (membership !== "uncached") {
			store.db.prepare("DELETE FROM scope_memberships WHERE device_id = ?").run(deviceId);
		}
		if (membership === "old-local-only") {
			store.db
				.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status,
			membership_epoch, updated_at) VALUES (?, 'local', 'member', 'active', 1, ?)`)
				.run(scopeId, new Date().toISOString());
		}
		const before = snapshot();
		const keyBefore = readFileSync(join(keysDir, "device.key"));
		const publicKeyBefore = readFileSync(join(keysDir, "device.key.pub"));
		// Act.
		const response = await mutate(mutation);
		// Assert: no write, operation, or identity/key repair follows denial.
		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ error: "unauthorized_scope" });
		expect(store.deviceId).toBe(deviceId);
		expect(snapshot()).toEqual(before);
		expect(readFileSync(join(keysDir, "device.key"))).toEqual(keyBefore);
		expect(readFileSync(join(keysDir, "device.key.pub"))).toEqual(publicKeyBefore);
		expect(globalThis.fetch).not.toHaveBeenCalled();
	},
);
