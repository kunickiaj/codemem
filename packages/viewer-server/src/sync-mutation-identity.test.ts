import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	analyzeProjectScopeMappingChangeGuardrails,
	analyzeProjectScopeMappingDeletionGuardrails,
	connect,
	ensureDeviceIdentity,
	generateKeypair,
	initTestSchema,
	MemoryStore,
} from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { refreshManagedScopeFixture } from "../../core/src/managed-scope-test-fixtures.js";
import { type FakeKeychain, installFakeKeychain } from "../../core/src/test-keychain-fake.js";
import { syncRoutes } from "./routes/sync.js";

const projectIdentity = "https://example.test/enrollment/project.git";
const scopeId = "enrollment-scope";
const spaceChanges = ["save", "delete"] as const;
const mutations = [...spaceChanges, "reassign"] as const;
type Mutation = (typeof mutations)[number];
let directory: string;
let keysDir: string;
let store: MemoryStore;
let deviceId: string;
let memoryId: number;
let mappingId: number;
let keychain: FakeKeychain | null = null;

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
	keychain?.uninstall();
	keychain = null;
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

function mutate(mutation: Mutation, project = "corrected-project") {
	// Space changes use the identity this Viewer already adopted, which Devices does on load.
	// Reassigning a Project checks the enrolled identity without adopting it.
	if (mutation !== "reassign") store.adoptEnsuredDeviceIdentity(deviceId);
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
	} else if (mutation === "reassign") {
		path = "/api/sync/projects/reassign-project";
		method = "POST";
		body = { workspace_identity: projectIdentity, project };
	}
	return app.request(path, {
		method,
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}

it("checks a reassignment for the enrolled device without adopting it", async () => {
	// Arrange: the Viewer still runs as the placeholder device, and only the enrolled one may write.
	await refreshManagedScopeFixture(store.db, { keysDir, deviceId, scopeIds: [scopeId] });
	store.db.prepare("UPDATE memory_items SET project = NULL WHERE id = ?").run(memoryId);
	const before = store.db.serialize();
	const keyBefore = readFileSync(join(keysDir, "device.key"));
	// Act.
	const renamed = await mutate("reassign");
	const sameName = await mutate("reassign", "old-project");
	// Assert: past the permission check, only the name decides, and neither answer writes.
	expect(renamed.status).toBe(409);
	expect(await renamed.json()).toMatchObject({ code: "project_change_unavailable" });
	expect(sameName.status).toBe(200);
	expect(await sameName.json()).toMatchObject({ moved_memory_count: 0, moved_session_count: 0 });
	expect(store.deviceId).toBe("local");
	expect(store.db.serialize().equals(before)).toBe(true);
	expect(readFileSync(join(keysDir, "device.key"))).toEqual(keyBefore);
	expect(globalThis.fetch).not.toHaveBeenCalled();
});

const keyFile = () => join(keysDir, "device.key");
const stamp = "2026-10-07T00:00:00.000Z";
// The first switch and the first capture create these tables, so the schema has none.
const switchIdentity = (db = store.db) =>
	db.exec(`CREATE TABLE local_identity_generation AS
		SELECT 1 AS id, 1 AS generation, 'someone-else' AS actor_id`);
const addDevice = () =>
	store.db
		.prepare(`INSERT INTO sync_device(device_id, public_key, fingerprint, created_at)
			VALUES ('second-device', 'ssh-ed25519 second', ?, ?)`)
		.run("f".repeat(64), stamp);

interface Answer {
	status: number;
	body: Record<string, unknown>;
}

async function reassign(project: string): Promise<Answer> {
	const response = await mutate("reassign", project);
	return { status: response.status, body: (await response.json()) as Answer["body"] };
}
const denied400 = (error: string): Answer => ({ status: 400, body: { error } });
const UNAUTHORIZED = denied400("unauthorized_scope");
const SWITCHED = denied400(
	"This codemem process uses an Identity this device has switched away from. Restart codemem.",
);
const INVALID_KEY = denied400(
	"device_identity_private_key_invalid: the restored private key is unreadable or unsupported; restore the original Ed25519 key material",
);
const AMBIGUOUS: Answer = {
	status: 409,
	body: {
		code: "device_identity_ambiguous",
		error:
			"This database has more than one device identity, so codemem can't tell which device the change is for. Nothing changed. Report this as a codemem issue.",
	},
};

/** Each leaves it unproven which device or Identity the request would be answered for. */
const unprovenIdentities: Record<string, { arrange: () => void; answer: Answer }> = {
	"the enrolled key is missing": {
		arrange: () => rmSync(keyFile()),
		answer: denied400(
			"device_identity_private_key_missing: the database contains an existing peer identity but its private key is unavailable; restore the original key material with the database",
		),
	},
	"the enrolled key is unreadable": {
		arrange: () => writeFileSync(keyFile(), "not a key"),
		answer: INVALID_KEY,
	},
	"the keychain holds an unusable key and there is no key file": {
		arrange: () => {
			rmSync(keyFile());
			vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "keychain");
			vi.stubEnv("CODEMEM_SYNC_KEYCHAIN_WARN", "0");
			keychain = installFakeKeychain();
			keychain.set("codemem-sync", deviceId, "not a key");
		},
		answer: INVALID_KEY,
	},
	"the key is another device's": {
		arrange: () => {
			rmSync(keyFile());
			rmSync(`${keyFile()}.pub`);
			generateKeypair(keyFile(), `${keyFile()}.pub`);
		},
		answer: denied400(
			"device_identity_key_mismatch: the restored private key does not match the peer identity stored in the database",
		),
	},
	"the enrolled device's person was retired": {
		arrange: () =>
			store.db
				.prepare(`INSERT INTO actors(actor_id, display_name, is_local, status, created_at,
					updated_at) VALUES (?, 'Retired', 0, 'active', ?, ?)`)
				.run(`local:${deviceId}`, stamp, stamp),
		answer: denied400("device_adoption_actor_conflict"),
	},
	"another device adopted the memories made before enrollment": {
		arrange: () =>
			store.db.exec(`CREATE TABLE memory_local_capture AS SELECT 1 AS id, 'early' AS capture_id;
				CREATE TABLE memory_local_capture_adoption AS SELECT 'early' AS capture_id,
				'second-device' AS device_id, 'other' AS public_key, 'other' AS fingerprint`),
		answer: denied400("memory_local_capture_adoption_conflict"),
	},
	"this device switched Identity before the Viewer adopted one": {
		arrange: () => switchIdentity(),
		answer: SWITCHED,
	},
	"this device switched Identity after the Viewer adopted one": {
		arrange: () => {
			store.adoptEnsuredDeviceIdentity(deviceId);
			switchIdentity();
		},
		answer: SWITCHED,
	},
	"the database has two devices": {
		arrange: addDevice,
		answer: AMBIGUOUS,
	},
	"the Viewer runs as another device": {
		arrange: () => {
			store.adoptEnsuredDeviceIdentity(deviceId);
			store.db.exec(`UPDATE sync_device SET device_id = 'second-device';
				UPDATE memory_items SET origin_device_id = 'second-device'`);
		},
		answer: AMBIGUOUS,
	},
	"the Viewer adopted a device the database no longer has": {
		arrange: () => {
			store.adoptEnsuredDeviceIdentity(deviceId);
			store.db.exec("DELETE FROM sync_device");
		},
		answer: {
			status: 409,
			body: {
				code: "device_identity_missing",
				error:
					"This device's sync identity isn't set up yet. Nothing changed. Open Devices once to finish setting it up, then try again.",
			},
		},
	},
};

it.each(Object.keys(unprovenIdentities))(
	"denies a reassignment to any name, without a repair, when %s",
	async (name) => {
		// Arrange: the memory is in this device's own Space, so only the identity can deny it.
		store.db.prepare("UPDATE memory_items SET scope_id = 'local-default', project = NULL").run();
		const { arrange, answer } = unprovenIdentities[name] ?? {};
		arrange?.();
		const files = () => readdirSync(keysDir).map((file) => readFileSync(join(keysDir, file)));
		const before = { bytes: store.db.serialize(), files: files(), runsAs: store.deviceId };
		for (const project of ["old-project", "corrected-project"]) {
			// Act and assert the whole denial.
			expect(await reassign(project)).toEqual(answer);
		}
		expect(store.db.serialize().equals(before.bytes)).toBe(true);
		expect(files()).toEqual(before.files);
		expect(store.deviceId).toBe(before.runsAs);
	},
);

/** The distinct answers to both names, across the labels and states the memory could have. */
async function answersForEveryLabel(): Promise<string[]> {
	const relabel = store.db.prepare("UPDATE memory_items SET project = ?, active = ? WHERE id = ?");
	const answers = new Set<string>();
	for (const label of ["old-project", "corrected-project", "secret-label", "", null])
		for (const active of [1, 0]) {
			relabel.run(label, active, memoryId);
			const before = store.db.serialize();
			for (const project of ["old-project", "corrected-project"]) {
				const response = await mutate("reassign", project);
				answers.add(`${response.status} ${await response.text()}`);
			}
			expect(store.db.serialize().equals(before)).toBe(true);
		}
	return [...answers];
}

/** An older import. Writes treat its Space as unset, and reads match it exactly. */
function hideFromReads(origin: string | null) {
	store.db.prepare("DELETE FROM project_scope_mappings").run();
	store.db
		.prepare(`UPDATE memory_items SET scope_id = '  ', import_key = 'historical-uuid',
			origin_device_id = ? WHERE id = ?`)
		.run(origin, memoryId);
}

it.each(
	["enrolled", "unset"].flatMap((origin) => ["before", "after"].map((when) => [origin, when])),
)(
	"gives one answer about an unreadable memory with %s origin %s the Viewer adopts its device",
	async (origin, when) => {
		hideFromReads(origin === "enrolled" ? deviceId : null);
		if (when === "after") store.adoptEnsuredDeviceIdentity(deviceId);
		expect(store.get(memoryId)).toBeNull();
		expect(store.canMutateMemory(memoryId)).toBe(true);
		expect(await answersForEveryLabel()).toEqual(['400 {"error":"unauthorized_scope"}']);
	},
);

it.each(Object.keys(unprovenIdentities))(
	"gives one answer about an unreadable memory when %s",
	async (name) => {
		hideFromReads(deviceId);
		unprovenIdentities[name]?.arrange();
		const answers = await answersForEveryLabel();
		expect(answers).toHaveLength(1);
		expect(answers[0]).toMatch(/^400 /u);
	},
);

/** Each leaves the request a different Project, which a current Identity gets its own answer about. */
const selections: Record<string, () => void> = {
	missing: () => {
		store.db.prepare("DELETE FROM memory_items").run();
		store.db.prepare("DELETE FROM sessions").run();
	},
	forgotten: () => store.db.exec("UPDATE memory_items SET active = 0"),
	"another device's": () => store.db.exec("UPDATE memory_items SET origin_device_id = 'other'"),
	"in a Space this device can't write": () => {},
	unreadable: () => hideFromReads(deviceId),
	eligible: () => store.db.exec("UPDATE memory_items SET scope_id = 'local-default'"),
};

it.each(Object.keys(selections).flatMap((name) => ["before", "after"].map((when) => [name, when])))(
	"denies a switched Identity alike when the Project is %s, %s the Viewer adopts its device",
	async (name, when) => {
		if (when === "after") store.adoptEnsuredDeviceIdentity(deviceId);
		selections[name]?.();
		expect(await reassign("old-project")).not.toEqual(SWITCHED);
		switchIdentity();
		const before = store.db.serialize();
		for (const project of ["old-project", "corrected-project"])
			expect(await reassign(project)).toEqual(SWITCHED);
		expect(store.db.serialize().equals(before)).toBe(true);
	},
);

it.each(["old-project", "corrected-project"])(
	"denies %s when another process switches the Identity during the check",
	async (project) => {
		store.db.exec("UPDATE memory_items SET scope_id = 'local-default', project = NULL");
		store.adoptEnsuredDeviceIdentity(deviceId);
		const other = connect(store.dbPath);
		const isScopeWritable = store.isScopeWritable.bind(store);
		vi.spyOn(store, "isScopeWritable").mockImplementationOnce((scope) => {
			switchIdentity(other);
			return isScopeWritable(scope);
		});
		expect(await reassign(project)).toEqual(SWITCHED);
		other.close();
	},
);

it.each([
	{ keys: "the enrolled key", allowed: true, arrange: () => {} },
	{ keys: "no key", allowed: false, arrange: () => rmSync(keyFile()) },
])("checks a Space with the Viewer's own keys when they hold $keys", async (own) => {
	// Arrange: the process names another directory, which does hold the enrolled key.
	await refreshManagedScopeFixture(store.db, { keysDir, deviceId, scopeIds: [scopeId] });
	store.db.prepare("UPDATE memory_items SET project = NULL").run();
	const processKeys = join(directory, "process-keys");
	cpSync(keysDir, processKeys, { recursive: true });
	vi.stubEnv("CODEMEM_KEYS_DIR", processKeys);
	own.arrange();
	const before = store.db.serialize();
	// Act.
	const answers = [await reassign("old-project"), await reassign("corrected-project")];
	// Assert.
	if (own.allowed) expect(answers.map(({ status }) => status)).toEqual([200, 409]);
	else expect(answers).toEqual([UNAUTHORIZED, UNAUTHORIZED]);
	expect(store.deviceId).toBe("local");
	expect(store.db.serialize().equals(before)).toBe(true);
});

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

it("keeps the denied Space and missing Project answers when the database has two devices", async () => {
	addDevice();
	const denied = await mutate("reassign", "old-project");
	expect(denied.status).toBe(400);
	expect(await denied.json()).toEqual({ error: "unauthorized_scope" });
	store.db.prepare("DELETE FROM memory_items").run();
	store.db.prepare("DELETE FROM sessions").run();
	const missing = await mutate("reassign", "old-project");
	expect(missing.status).toBe(404);
	expect(await missing.json()).toEqual({ error: "project identity not found" });
});

it("uses ensured membership for save after viewer startup", async () => {
	// Arrange: only the newly persisted device has proof bound to its actual signing key.
	await refreshManagedScopeFixture(store.db, { keysDir, deviceId, scopeIds: [scopeId] });
	store.db.prepare("UPDATE memory_items SET scope_id = 'local-default' WHERE id = ?").run(memoryId);
	const before = snapshot();
	// Act.
	const response = await mutate("save");
	// Assert: authorization and propagation use the same enrolled device.
	expect(response.status, JSON.stringify(await response.clone().json())).toBe(200);
	expect(store.deviceId).toBe(deviceId);
	expect(store.actorId).toBe(`local:${deviceId}`);
	expect(store.db.prepare("SELECT scope_id FROM memory_items WHERE id = ?").get(memoryId)).toEqual({
		scope_id: scopeId,
	});
	expect(snapshot().sync_device).toEqual(before.sync_device);
	expect(globalThis.fetch).not.toHaveBeenCalled();
});

it("uses ensured membership for delete after viewer startup", async () => {
	// Arrange: only the newly persisted device has proof bound to its actual signing key.
	await refreshManagedScopeFixture(store.db, { keysDir, deviceId, scopeIds: [scopeId] });
	const before = snapshot();
	// Act: past the permission check, a confirmation doesn't allow the change.
	const response = await mutate("delete");
	// Assert.
	expect(response.status).toBe(409);
	expect(await response.json()).toMatchObject({ code: "project_mapping_change_unavailable" });
	expect(store.deviceId).toBe(deviceId);
	expect(store.actorId).toBe(`local:${deviceId}`);
	expect(snapshot()).toEqual(before);
	expect(globalThis.fetch).not.toHaveBeenCalled();
});

const denied = mutations.flatMap((mutation) =>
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
		// Assert: no propagation, policy wake, operation, or identity/key repair follows denial.
		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ error: "unauthorized_scope" });
		expect(store.deviceId).toBe(mutation === "reassign" ? "local" : deviceId);
		expect(snapshot()).toEqual(before);
		expect(readFileSync(join(keysDir, "device.key"))).toEqual(keyBefore);
		expect(readFileSync(join(keysDir, "device.key.pub"))).toEqual(publicKeyBefore);
		expect(globalThis.fetch).not.toHaveBeenCalled();
	},
);
