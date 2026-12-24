import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	connect,
	ensureScopeBackfillScopes,
	initTestSchema,
	MemoryStore,
	readCoordinatorSyncConfig,
	storeVectors,
} from "@codemem/core";
import { Hono } from "hono";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	forgetMemoryCommand,
	rememberMemoryCommand,
	showMemoryCommand,
} from "../../cli/src/commands/memory.js";
import { CANONICAL_PUBLIC_KEY } from "../../core/src/coordinator-ed25519-key-id-test-fixtures.js";
import { seedEarlierProjectMove } from "../../core/src/earlier-project-move-test-fixtures.js";
import {
	enrollFixtureSigningKey,
	refreshManagedScopeFixture,
} from "../../core/src/managed-scope-test-fixtures.js";
import { getVerifiedMemorySource } from "../../core/src/memory-source-identity.js";
import { refreshTestScopeRows } from "../../core/src/scope-membership-cache-test-fixtures.js";
import * as syncIdentity from "../../core/src/sync-identity.js";
import { loadRuntimeSigningPublicKey } from "../../core/src/sync-identity.js";
import { createCodememMcpServer } from "../../mcp-server/src/index.js";
import { memoryRoutes } from "./routes/memory.js";
import { memoryToolRoutes } from "./routes/memory-tools.js";
import { installRecipientAccessChangeGate, syncRoutes } from "./routes/sync.js";

vi.mock("@codemem/core", async (importOriginal) => ({
	...(await importOriginal<typeof import("@codemem/core")>()),
	storeVectors: vi.fn(),
}));
type Tool = {
	handler: (args: Record<string, unknown>) => Promise<{ content: { text: string }[] }>;
};
type State = "active" | "revoked" | "missing scope proof" | "wrong scope key";
let directory: string;
let dbPath: string;
let store: MemoryStore;
let historyId: number;
let app: Hono;
let tools: Record<string, Tool>;
let log: ReturnType<typeof vi.spyOn>;
let originalExitCode: typeof process.exitCode;

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date("2026-10-07T00:00:00.000Z"));
	directory = mkdtempSync(join(tmpdir(), "codemem-user-mutations-"));
	dbPath = join(directory, "memory.sqlite");
	const keysDir = join(directory, "keys");
	vi.stubEnv("CODEMEM_KEYS_DIR", keysDir);
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	vi.stubEnv("CODEMEM_DEVICE_ID", "user-mutation-device");
	vi.stubGlobal(
		"fetch",
		vi.fn(() => {
			throw new Error("Unexpected network call");
		}),
	);
	await initializeManagedHistory({ keysDir });
	initializeMutationSurfaces();
	log = vi.spyOn(console, "log").mockImplementation(() => {});
	originalExitCode = process.exitCode;
	process.exitCode = undefined;
});

async function initializeManagedHistory({ keysDir }: { keysDir: string }) {
	const db = connect(dbPath);
	initTestSchema(db);
	const now = new Date().toISOString();
	db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type,
		coordinator_id, group_id, membership_epoch, status, created_at, updated_at)
		VALUES ('managed-write', 'Write fixture', 'managed_project', 'coordinator',
		'fixture-coordinator', 'fixture-group', 1, 'active', ?, ?)`).run(now, now);
	db.prepare(`INSERT INTO project_scope_mappings(project_pattern, scope_id, priority,
		source, created_at, updated_at) VALUES (?, 'managed-write', 10, 'test', ?, ?)`).run(
		process.cwd(),
		now,
		now,
	);
	// Validate enrollment against the same real key used by every mutation surface.
	await refreshManagedScopeFixture(db, {
		keysDir,
		deviceId: "user-mutation-device",
		scopeIds: ["managed-write"],
		now: new Date(now),
	});
	db.close();
	store = new MemoryStore(dbPath, { keysDir });
	// Author the history while authorized, rather than inferring authorship from labels.
	const sessionId = store.startSession({ cwd: process.cwd(), project: "write-project" });
	historyId = store.rememberForUser(sessionId, "decision", "Authorized history", "History body");
	store.endSession(sessionId);
	expect(store.deviceId).toBe("user-mutation-device");
	expect(store.db.prepare("SELECT device_id FROM sync_device").all()).toEqual([
		{ device_id: store.deviceId },
	]);
	expect(
		store.db
			.prepare("SELECT origin_device_id, actor_id FROM memory_items WHERE id = ?")
			.get(historyId),
	).toEqual({ origin_device_id: store.deviceId, actor_id: store.actorId });
	expect(historyBinding()?.evidence).toBe("local_creation");
	expect(historyBinding()?.sourceDeviceId).toBe(store.deviceId);
	expect(actualPublicKey()).toBe(
		(store.db.prepare("SELECT public_key FROM sync_device").get() as { public_key: string })
			.public_key,
	);
	await store.flushPendingVectorWrites();
}

function historyBinding() {
	const row = store.db
		.prepare("SELECT import_key FROM memory_items WHERE id = ?")
		.get(historyId) as { import_key: string };
	return getVerifiedMemorySource(store.db, row.import_key);
}
function actualPublicKey() {
	return loadRuntimeSigningPublicKey(store.db, {
		deviceId: store.deviceId,
		keysDir: join(directory, "keys"),
	});
}

function assertReadableDeniedHistory() {
	expect(store.get(historyId)?.id).toBe(historyId);
	expect(store.isScopeWritable("managed-write")).toBe(false);
	expect(store.canMutateMemory(historyId)).toBe(false);
	expect(globalThis.fetch).not.toHaveBeenCalled();
}

let adminSecret = "fixture-admin-secret";
const adminConfig = () =>
	readCoordinatorSyncConfig({
		sync_coordinator_url: "https://coord.example.test",
		sync_coordinator_groups: ["group-admin"],
		sync_coordinator_admin_secret: adminSecret,
	});

function initializeMutationSurfaces() {
	adminSecret = "fixture-admin-secret";
	app = new Hono()
		.route(
			"/",
			memoryRoutes(() => store),
		)
		.route(
			"/",
			memoryToolRoutes(() => store),
		)
		.route(
			"/",
			// Reassigning held-back memories needs the admin device; these tests are about other checks.
			syncRoutes(() => store, undefined, { readCoordinatorConfig: adminConfig }),
		);
	const server = createCodememMcpServer(store, {
		defaultProject: null,
		captureRetrievalLedger: false,
	});
	tools = (server as unknown as { _registeredTools: Record<string, Tool> })._registeredTools;
}

afterEach(() => {
	store?.close();
	process.exitCode = originalExitCode;
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	vi.useRealTimers();
	rmSync(directory, { recursive: true, force: true });
});

function snapshot() {
	const tables = [
		"sessions",
		"memory_items",
		"replication_ops",
		"sync_device",
		"memory_source_bindings",
		"memory_local_creation_snapshots",
	] as const;
	return Object.fromEntries(
		tables.map((table) => [table, store.db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all()]),
	) as Record<(typeof tables)[number], unknown[]>;
}

async function setState(state: State) {
	if (state === "revoked")
		store.db.prepare("UPDATE scope_memberships SET status = 'revoked'").run();
	if (state === "missing scope proof")
		store.db.prepare("DELETE FROM scope_membership_authorization_evidence").run();
	if (state === "wrong scope key")
		await refreshTestScopeRows(store.db, { [store.deviceId]: CANONICAL_PUBLIC_KEY });
}

async function mcp(name: string, args: Record<string, unknown>) {
	const tool = tools[name];
	if (!tool) throw new Error(`Missing fixture tool: ${name}`);
	const result = await tool.handler(args);
	const content = result.content[0];
	if (!content) throw new Error(`Missing fixture tool output: ${name}`);
	return JSON.parse(content.text);
}

function post(endpoint: string, body: Record<string, unknown>) {
	return app.request(`/api/memories/${endpoint}`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
}

async function cli(command: typeof rememberMemoryCommand, args: string[]) {
	log.mockClear();
	process.exitCode = undefined;
	await command.parseAsync([...args, "--db-path", dbPath, "--json"], { from: "user" });
	return JSON.parse(String(log.mock.calls.at(-1)?.[0]));
}

function readerSnapshot() {
	const tables = [
		"scope_memberships",
		"replication_scopes",
		"scope_membership_authorization_evidence",
		"memory_local_capture",
		"memory_local_capture_adoption",
		"memory_foreign_revisions",
	];
	return {
		...snapshot(),
		schema: store.db.prepare("SELECT * FROM sqlite_master ORDER BY name").all(),
		permissionsAndFacts: tables.map((table) => {
			if (!store.db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(table)) return [];
			return store.db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all();
		}),
	};
}

async function assertSurfaceRead(memoryId: number, expected: "readable" | "denied") {
	const before = readerSnapshot();
	const response = await app.request("/api/memory");
	const viewer = (await response.json()) as { items: { id: number }[] };
	const tool = await mcp("memory_get", { memory_id: memoryId });
	const command = await cli(showMemoryCommand, [String(memoryId)]);
	expect(response.status).toBe(200);
	if (expected === "readable") {
		expect(viewer.items.map((item) => item.id)).toContain(memoryId);
		expect(tool).toMatchObject({ id: memoryId });
		expect(command).toMatchObject({ id: memoryId });
		expect(process.exitCode).toBeUndefined();
	} else {
		expect(viewer.items.map((item) => item.id)).not.toContain(memoryId);
		expect(tool).toEqual({ error: "not_found" });
		expect(command).toEqual({ error: "not_found", message: `Memory ${memoryId} not found` });
		expect(process.exitCode).toBe(1);
	}
	expect(readerSnapshot()).toEqual(before);
	expect(globalThis.fetch).not.toHaveBeenCalled();
}

it.each<State>(["revoked", "missing scope proof", "wrong scope key"])(
	"reads genuine history but denies unproven caller-imported history after %s",
	async (state) => {
		// Arrange: supplied import identity cannot acquire local creation evidence.
		const sessionId = store.get(historyId)?.session_id;
		if (!sessionId) throw new Error("Missing fixture session");
		const foreign = store.rememberForUser(
			sessionId,
			"decision",
			"Caller imported control",
			"Unproven imported body",
			0.5,
			[],
			{ import_key: "caller-import-control" },
		);
		expect(getVerifiedMemorySource(store.db, "caller-import-control")).toBeNull();
		expect(store.get(foreign)?.id).toBe(foreign);
		await setState(state);
		const before = readerSnapshot();
		const ensure = vi.spyOn(syncIdentity, "ensureDeviceIdentity");
		// Act/Assert: both sides traverse viewer, MCP and actual CLI reads.
		await assertSurfaceRead(historyId, "readable");
		await assertSurfaceRead(foreign, "denied");
		assertReadableDeniedHistory();
		expect(store.canMutateMemory(foreign)).toBe(false);
		expect(readerSnapshot()).toEqual(before);
		expect(ensure).not.toHaveBeenCalled();
	},
);

function replaceActualPrivateKey() {
	const other = connect(":memory:");
	const otherKeys = join(directory, "other-keys");
	try {
		initTestSchema(other);
		enrollFixtureSigningKey(other, otherKeys, "other-device");
		writeFileSync(
			join(directory, "keys", "device.key"),
			readFileSync(join(otherKeys, "device.key")),
		);
	} finally {
		other.close();
	}
}

it.each(["missing", "wrong"])(
	"%s actual private key denies history across all read surfaces without repair",
	async (failure) => {
		// Arrange: active scope permission and prospective local proof use the original actual key.
		expect(store.isScopeWritable("managed-write")).toBe(true);
		await assertSurfaceRead(historyId, "readable");
		const path = join(directory, "keys", "device.key");
		if (failure === "missing") renameSync(path, `${path}.fixture-backup`);
		else replaceActualPrivateKey();
		const key = failure === "wrong" ? readFileSync(path) : null;
		const before = readerSnapshot();
		const ensure = vi.spyOn(syncIdentity, "ensureDeviceIdentity");
		// Act
		await assertSurfaceRead(historyId, "denied");
		// Assert: neither scope proof nor local creation facts substitute for private material.
		expect(actualPublicKey()).toBeNull();
		expect(store.isScopeWritable("managed-write")).toBe(false);
		expect(store.canMutateMemory(historyId)).toBe(false);
		expect(historyBinding()?.evidence).toBe("local_creation");
		expect(readerSnapshot()).toEqual(before);
		expect(ensure).not.toHaveBeenCalled();
		if (failure === "missing") expect(existsSync(path)).toBe(false);
		else expect(readFileSync(path)).toEqual(key);
	},
);

const remember = {
	kind: "decision",
	title: "New user memory",
	body: "New body",
	project: "write-project",
};
const rememberArgs = [
	"--kind",
	remember.kind,
	"--title",
	remember.title,
	"--body",
	remember.body,
	"--project",
	remember.project,
];

it("keeps authorized foreign shared history readable without forget effects", async () => {
	// Arrange: membership permits reads, but this peer is not the local actor.
	store.db
		.prepare("UPDATE memory_items SET origin_device_id = ?, actor_id = ? WHERE id = ?")
		.run("foreign-peer", "foreign-actor", historyId);
	const before = snapshot();
	// Act/Assert: readable does not mean deletable; includes tombstone and operation checks.
	expect(await mcp("memory_get", { memory_id: historyId })).toMatchObject({ id: historyId });
	expect(await mcp("memory_forget", { memory_id: historyId })).toHaveProperty("error");
	expect(snapshot()).toEqual(before);
});
async function rememberThrough(surface: string) {
	if (surface === "MCP") return mcp("memory_remember", remember);
	return (await post("remember", remember)).json();
}
it.each(["MCP", "viewer"])("%s queues only new committed redacted rows", async (surface) => {
	// Arrange: inspect the actual readback at the post-commit boundary; never embed raw input.
	const enqueue = store.enqueueCommittedVectorWrites.bind(store);
	const safe = "Redacted stored text";
	const collected: unknown[] = [];
	const queue = vi.spyOn(store, "enqueueCommittedVectorWrites").mockImplementation((identities) => {
		expect(store.db.inTransaction).toBe(false);
		expect(identities).toEqual(
			identities.map(({ memoryId, importKey }) => ({ memoryId, importKey })),
		);
		collected.push(...store.committedVectorInputs(identities));
		enqueue(identities);
	});
	const vectors = vi.spyOn(store, "enqueueVectorWrite").mockImplementation(() => {});
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "0");
	vi.mocked(storeVectors).mockClear();
	vi.spyOn(store.scanner, "scan").mockReturnValue({ redacted: safe, detections: [] });
	// Act: repeat identical input; the second collector must be empty.
	const first = await rememberThrough(surface);
	const second = await rememberThrough(surface);
	// Assert: new identity only, persisted text only, no direct extra embedding call.
	expect(second).toEqual(first);
	expect(queue.mock.calls.map(([identities]) => identities.length)).toEqual([1, 0]);
	expect(collected).toEqual([{ memoryId: first.id, title: safe, bodyText: safe }]);
	expect(vectors).toHaveBeenCalledExactlyOnceWith(first.id, safe, safe);
	expect(storeVectors).not.toHaveBeenCalled();
});
it.each(["MCP", "viewer"])("%s rollback schedules no vectors", async (surface) => {
	// Arrange: deny readback after creation, forcing the caller's outer transaction to roll back.
	const before = snapshot();
	vi.spyOn(store, "timeline").mockReturnValue([]);
	const queue = vi.spyOn(store, "enqueueCommittedVectorWrites");
	const vectors = vi.spyOn(store, "enqueueVectorWrite");
	// Act.
	const result = await rememberThrough(surface);
	// Assert.
	expect(result).toEqual({ error: "unauthorized_scope" });
	expect(snapshot()).toEqual(before);
	expect(queue).not.toHaveBeenCalled();
	expect(vectors).not.toHaveBeenCalled();
});

it.each<State>(["revoked", "missing scope proof", "wrong scope key"])(
	"reads genuine managed history but refuses every user mutation with %s",
	async (state) => {
		// Arrange: remove current permission only after real V1-authorized authorship.
		await setState(state);
		const before = snapshot();
		// Act: actual creator proof still permits historical reads on all three surfaces.
		const read = await app.request("/api/memory");
		const toolRead = await mcp("memory_get", { memory_id: historyId });
		const cliRead = await cli(showMemoryCommand, [String(historyId)]);
		// Assert: historical reads do not authorize managed writes or change stored facts.
		expect(read.status).toBe(200);
		expect(await read.json()).toMatchObject({
			items: [{ id: historyId }],
		});
		expect(toolRead).toMatchObject({ id: historyId, body_text: "History body" });
		expect(cliRead).toMatchObject({ id: historyId, body_text: "History body" });
		expect(process.exitCode).toBeUndefined();
		assertReadableDeniedHistory();
		expect(snapshot()).toEqual(before);
		// Act/Assert: preserve each endpoint's existing failure contract and all content rows.
		const remembered = await post("remember", remember);
		expect(remembered.status).toBe(403);
		expect(await remembered.json()).toEqual({ error: "unauthorized_scope" });
		expect(snapshot()).toEqual(before);
		for (const [endpoint, extra] of [
			["forget", {}],
			["visibility", { visibility: "private" }],
			["project", { project: "other-project" }],
		] as const) {
			const response = await post(endpoint, { memory_id: historyId, ...extra });
			expect(response.status, endpoint).toBe(404);
			expect(await response.json()).toEqual({ error: "memory not found" });
			expect(snapshot(), endpoint).toEqual(before);
		}
		expect(await mcp("memory_remember", remember)).toEqual({ error: "unauthorized_scope" });
		expect(snapshot()).toEqual(before);
		expect(await mcp("memory_forget", { memory_id: historyId })).toEqual({ error: "not_found" });
		expect(snapshot()).toEqual(before);
		expect(await cli(rememberMemoryCommand, rememberArgs)).toEqual({
			error: "remember_failed",
			message: "unauthorized_scope",
		});
		expect(process.exitCode).toBe(1);
		expect(snapshot()).toEqual(before);
		expect(await cli(forgetMemoryCommand, [String(historyId)])).toEqual({
			error: "not_found",
			message: `Memory ${historyId} not found`,
		});
		expect(process.exitCode).toBe(1);
		expect(snapshot()).toEqual(before);
	},
);

const projectChangeRefusal = {
	code: "project_change_unavailable",
	error:
		"Project change unavailable: codemem can't confirm that the same devices would keep receiving these memories. No memories changed.",
};

async function expectFeedMoveRefused() {
	const before = snapshot();
	const response = await post("project", { memory_id: historyId, project: "other-project" });
	expect(response.status).toBe(409);
	expect(await response.json()).toEqual(projectChangeRefusal);
	expect(snapshot()).toEqual(before);
}

it("permits other writes but refuses a Feed move with active matching V1 proof", async () => {
	// Arrange: each surface receives distinct content to avoid deduplication.
	const before = snapshot();
	// Act.
	const viewer = await post("remember", { ...remember, title: "Viewer permitted" });
	const tool = await mcp("memory_remember", { ...remember, title: "MCP permitted" });
	const command = await cli(rememberMemoryCommand, [...rememberArgs, "--title", "CLI permitted"]);
	await expectFeedMoveRefused();
	const visibility = await post("visibility", { memory_id: historyId, visibility: "private" });
	const forgotten = await post("forget", { memory_id: historyId });
	const toolForgotten = await mcp("memory_forget", { memory_id: tool.id });
	const cliForgotten = await cli(forgetMemoryCommand, [String(command.id)]);
	// Assert: the controls reach actual writes, not just successful read checks.
	expect(viewer.status).toBe(200);
	const viewerMemory = (await viewer.json()) as { id: number };
	for (const [id, active] of [
		[viewerMemory.id, 1],
		[tool.id, 0],
		[command.id, 0],
	]) {
		expect(
			store.db.prepare("SELECT scope_id, active FROM memory_items WHERE id = ?").get(id),
		).toEqual({ scope_id: "managed-write", active });
	}
	expect(tool.id).toBeGreaterThan(historyId);
	expect(command.id).toBeGreaterThan(historyId);
	expect(visibility.status).toBe(200);
	expect(forgotten.status).toBe(200);
	expect(toolForgotten).toEqual({ status: "ok" });
	expect(cliForgotten).toEqual({ id: command.id, status: "forgotten" });
	expect(
		store.db
			.prepare(`SELECT m.active, m.visibility, s.project FROM memory_items m
					JOIN sessions s ON s.id = m.session_id WHERE m.id = ?`)
			.get(historyId),
	).toMatchObject({ active: 0, visibility: "private", project: "write-project" });
	expect(snapshot()).not.toEqual(before);
});

it.each(["local", "manual", "invite", "local-first", "private"])(
	"permits other unmanaged %s writes but refuses a Feed move without contacting a provider",
	async (authority) => {
		// Arrange: convert the fixture to an unmanaged direct scope and remove managed evidence.
		if (authority === "local-first" || authority === "private") {
			store.db.prepare("DELETE FROM project_scope_mappings").run();
			await setState("revoked");
			const sessionId = store.startSession({ cwd: process.cwd(), project: "personal-project" });
			historyId = store.rememberForUser(sessionId, "decision", "Personal history", "Personal body");
			store.endSession(sessionId);
			if (authority === "private") store.updateMemoryVisibility(historyId, "private");
		} else {
			store.db
				.prepare(
					"UPDATE replication_scopes SET authority_type = ?, coordinator_id = NULL, group_id = NULL",
				)
				.run(authority);
		}
		await setState("missing scope proof");
		// Act.
		const response = await post("remember", remember);
		const visibility = await post("visibility", { memory_id: historyId, visibility: "private" });
		await expectFeedMoveRefused();
		const forgotten = await post("forget", { memory_id: historyId });
		const tool = await mcp("memory_remember", { ...remember, title: "Unmanaged MCP" });
		const toolForgotten = await mcp("memory_forget", { memory_id: tool.id });
		const command = await cli(rememberMemoryCommand, [...rememberArgs, "--title", "Unmanaged CLI"]);
		const cliForgotten = await cli(forgetMemoryCommand, [String(command.id)]);
		// Assert: no account provider or coordinator is contacted.
		expect(response.status).toBe(200);
		expect(visibility.status).toBe(200);
		expect(forgotten.status).toBe(200);
		expect(toolForgotten).toEqual({ status: "ok" });
		expect(cliForgotten).toEqual({ id: command.id, status: "forgotten" });
		expect(globalThis.fetch).not.toHaveBeenCalled();
	},
);

function syncPost(endpoint: string, body: Record<string, unknown>) {
	return app.request(`/api/sync/${endpoint}`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
}

function seedMixedProjectBatch() {
	// Both rows were authored with actual permission. The first is now local-only.
	ensureScopeBackfillScopes(store.db);
	store.reassignMemoryScope(historyId, "local-default");
	const sessionId = store.startSession({
		cwd: process.cwd(),
		project: "write-project",
		metadata: { fixture: "batch session metadata" },
	});
	historyId = store.rememberForUser(sessionId, "decision", "Managed batch member", "Batch body");
	store.endSession(sessionId);
	pinProjectIdentity();
}

const fixtureProjectIdentity = "https://example.test/write/project.git";
function pinProjectIdentity() {
	store.db
		.prepare(`UPDATE sessions SET git_remote = ?,
		metadata_json = json_set(COALESCE(metadata_json, '{}'), '$.codemem_repository_identity', ?)`)
		.run(fixtureProjectIdentity, fixtureProjectIdentity);
}

function seedLegacyHistory() {
	ensureScopeBackfillScopes(store.db);
	store.reassignMemoryScope(historyId, "legacy-shared-review");
	pinProjectIdentity();
}

it.each<State>(["revoked", "missing scope proof", "wrong scope key"])(
	"reads genuine history but rolls back the entire project correction batch with %s",
	async (state) => {
		// Arrange: include a writable row before the unauthorized managed row.
		seedMixedProjectBatch();
		await setState(state);
		const before = snapshot();
		// Act.
		const response = await syncPost("projects/reassign-project", {
			workspace_identity: fixtureProjectIdentity,
			project: "corrected-project",
		});
		// Assert: project, revision, session metadata, and replication operations all roll back.
		assertReadableDeniedHistory();
		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ error: "unauthorized_scope" });
		expect(snapshot()).toEqual(before);
	},
);

/** The session name that a Feed move wrote in 0.51, which left the memories' own names alone. */
function recordHistoricalFeedMove(project: string) {
	seedEarlierProjectMove(store.db, historyId, project);
	expect(
		store.db
			.prepare(`SELECT m.project, s.project AS session_project FROM memory_items m
			JOIN sessions s ON s.id = m.session_id WHERE m.id = ?`)
			.get(historyId),
	).toEqual({ project: "write-project", session_project: project });
}

it("refuses to correct a project batch even with active actual-key V1 proof", async () => {
	// Arrange: write access to every row doesn't show who would receive them under a new name.
	seedMixedProjectBatch();
	const before = snapshot();
	// Act.
	const response = await syncPost("projects/reassign-project", {
		workspace_identity: fixtureProjectIdentity,
		project: "corrected-project",
	});
	const sameName = await syncPost("projects/reassign-project", {
		workspace_identity: fixtureProjectIdentity,
		project: "write-project",
	});
	// Assert.
	expect(response.status).toBe(409);
	expect(await response.json()).toEqual(projectChangeRefusal);
	expect(sameName.status).toBe(200);
	expect(await sameName.json()).toMatchObject({ moved_memory_count: 0, moved_session_count: 0 });
	expect(snapshot()).toEqual(before);
});

async function legacyPreview() {
	const response = await syncPost("legacy-shared-review/reassign", {
		workspace_identity: fixtureProjectIdentity,
		scope_id: "managed-write",
	});
	expect(response.status).toBe(409);
	const result = (await response.json()) as {
		error: string;
		preview: { confirmation_token: string };
	};
	expect(result.error).toBe("legacy_review_confirmation_required");
	expect(result.preview.confirmation_token).toEqual(expect.any(String));
	return result.preview.confirmation_token;
}

it.each<State>(["revoked", "missing scope proof", "wrong scope key"])(
	"rejects both legacy-review preview and previously confirmed commit with %s target proof",
	async (state) => {
		// Arrange: the token was issued while the target had actual-key V1 permission.
		seedLegacyHistory();
		const token = await legacyPreview();
		await setState(state);
		const before = snapshot();
		// Act/Assert: a raw active membership is insufficient after proof loss or key mismatch.
		for (const confirmed of [false, true]) {
			const response = await syncPost("legacy-shared-review/reassign", {
				workspace_identity: fixtureProjectIdentity,
				scope_id: "managed-write",
				confirmed_old_copies: confirmed,
				confirmation_token: token,
			});
			expect(response.status).toBe(400);
			expect(await response.json()).toEqual({
				error: "local device is not a member of Sharing domain managed-write",
			});
			expect(snapshot()).toEqual(before);
		}
	},
);

it("refuses a confirmed legacy-review reassignment when the admin secret goes while the body arrives", async () => {
	// Arrange: a confirmed request the real access gate admits; reading its body removes the secret.
	seedLegacyHistory();
	const token = await legacyPreview();
	const gated = new Hono();
	installRecipientAccessChangeGate(gated, () => store, adminConfig);
	gated.route(
		"/",
		syncRoutes(() => store, undefined, { readCoordinatorConfig: adminConfig }),
	);
	const state = () => ({
		...snapshot(),
		actors: store.db.prepare("SELECT * FROM actors ORDER BY actor_id").all(),
	});
	const before = state();
	const encoded = new TextEncoder().encode(
		JSON.stringify({
			workspace_identity: fixtureProjectIdentity,
			scope_id: "managed-write",
			confirmed_old_copies: true,
			confirmation_token: token,
		}),
	);
	const body = new ReadableStream<Uint8Array>({
		pull(controller) {
			adminSecret = "";
			controller.enqueue(encoded);
			controller.close();
		},
	});
	// Act.
	const response = await gated.request("/api/sync/legacy-shared-review/reassign", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body,
		duplex: "half",
	} as RequestInit);
	// Assert.
	expect(response.status).toBe(403);
	expect(await response.json()).toEqual({ error: "access_change_needs_admin_device" });
	expect(state()).toEqual(before);
});

it("requires the existing legacy-review token and reassigns with active V1 target proof", async () => {
	// Arrange.
	seedLegacyHistory();
	const token = await legacyPreview();
	const before = snapshot();
	// Act.
	const stale = await syncPost("legacy-shared-review/reassign", {
		workspace_identity: fixtureProjectIdentity,
		scope_id: "managed-write",
		confirmed_old_copies: true,
		confirmation_token: "stale-token",
	});
	// Assert: permission does not replace confirmation.
	expect(stale.status).toBe(400);
	expect(await stale.json()).toEqual({
		error: "legacy shared review group changed before reassignment; refresh and try again",
	});
	expect(snapshot()).toEqual(before);
	// Act.
	const response = await syncPost("legacy-shared-review/reassign", {
		workspace_identity: fixtureProjectIdentity,
		scope_id: "managed-write",
		confirmed_old_copies: true,
		confirmation_token: token,
	});
	// Assert.
	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({ reassigned_memory_count: 1 });
	expect(store.db.prepare("SELECT scope_id FROM memory_items WHERE id = ?").get(historyId)).toEqual(
		{ scope_id: "managed-write" },
	);
});

function mappingRequest() {
	return app.request("/api/sync/sharing-domains/project-mappings", {
		method: "PUT",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			workspace_identity: fixtureProjectIdentity,
			project_pattern: fixtureProjectIdentity,
			scope_id: "managed-write",
		}),
	});
}

it.each<State>(["missing scope proof", "wrong scope key"])(
	"refuses public mapping relocation into managed scope with %s",
	async (state) => {
		// Arrange: remove configuration, not proof; then author a genuinely local memory.
		store.db.prepare("DELETE FROM project_scope_mappings").run();
		ensureScopeBackfillScopes(store.db);
		store.reassignMemoryScope(historyId, "local-default");
		const sessionId = store.startSession({ cwd: process.cwd(), project: "local-mapping-project" });
		historyId = store.rememberForUser(sessionId, "decision", "Local mapping memory", "Local body");
		store.endSession(sessionId);
		pinProjectIdentity();
		await setState(state);
		const before = snapshot();
		const mappings = store.db.prepare("SELECT * FROM project_scope_mappings").all();
		// Act.
		const response = await mappingRequest();
		// Assert: mapping configuration cannot relocate content under denied target authority.
		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ error: "unauthorized_scope" });
		expect(snapshot()).toEqual(before);
		expect(store.db.prepare("SELECT * FROM project_scope_mappings").all()).toEqual(mappings);
	},
);

it("resolves mapping batch authority once inside the transaction with actual-key V1 proof", async () => {
	// Arrange: a batch that restates two stored mappings.
	const [stored] = store.db.prepare("SELECT id, scope_id FROM project_scope_mappings").all();
	const actualContext = store.scopeResolutionDeviceContext.bind(store);
	const loadKey = vi.fn(() => {
		expect(store.db.inTransaction).toBe(true);
		return actualContext().loadExpectedPublicKey?.();
	});
	const context = vi.spyOn(store, "scopeResolutionDeviceContext").mockImplementation(() => {
		expect(store.db.inTransaction).toBe(true);
		return { loadExpectedPublicKey: loadKey };
	});
	const before = store.db.serialize();
	// Act.
	const response = await app.request("/api/sync/sharing-domains/project-mappings/bulk", {
		method: "PUT",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ mappings: [stored, stored] }),
	});
	// Assert.
	expect(response.status).toBe(200);
	expect(context).toHaveBeenCalledTimes(1);
	expect(loadKey).toHaveBeenCalledTimes(1);
	expect(store.db.serialize().equals(before)).toBe(true);
});

it.each(["manual", "private"])(
	"keeps legacy-review reassignment usable for old %s content after a refused project correction",
	async (control) => {
		// Arrange: private local content and manual grants need no coordinator proof.
		ensureScopeBackfillScopes(store.db);
		if (control === "private") {
			store.reassignMemoryScope(historyId, "local-default");
			store.updateMemoryVisibility(historyId, "private");
		}
		store.db
			.prepare(
				"UPDATE replication_scopes SET authority_type = 'manual', coordinator_id = NULL, group_id = NULL WHERE scope_id = 'managed-write'",
			)
			.run();
		await setState("missing scope proof");
		pinProjectIdentity();
		// Act.
		const corrected = await syncPost("projects/reassign-project", {
			workspace_identity: fixtureProjectIdentity,
			project: "corrected-project",
		});
		seedLegacyHistory();
		const token = await legacyPreview();
		const reassigned = await syncPost("legacy-shared-review/reassign", {
			workspace_identity: fixtureProjectIdentity,
			scope_id: "managed-write",
			confirmed_old_copies: true,
			confirmation_token: token,
		});
		// Assert: scope admission neither requests Google nor changes existing private visibility.
		expect(corrected.status).toBe(409);
		expect(await corrected.json()).toEqual(projectChangeRefusal);
		expect(reassigned.status).toBe(200);
		expect(
			store.db.prepare("SELECT scope_id, visibility FROM memory_items WHERE id = ?").get(historyId),
		).toEqual({
			scope_id: "managed-write",
			visibility: control === "private" ? "private" : "shared",
		});
		expect(globalThis.fetch).not.toHaveBeenCalled();
	},
);

it.each(["projects/reassign-project", "legacy-shared-review/reassign"])(
	"rechecks actual scope proof inside the %s transaction, not only during preflight",
	async (endpoint) => {
		// Arrange: preflight sees valid V1 proof; the transaction sees proof withdrawal.
		let body: Record<string, unknown>;
		if (endpoint === "projects/reassign-project") {
			seedMixedProjectBatch();
			body = { workspace_identity: fixtureProjectIdentity, project: "corrected-project" };
		} else {
			seedLegacyHistory();
			body = {
				workspace_identity: fixtureProjectIdentity,
				scope_id: "managed-write",
				confirmed_old_copies: true,
				confirmation_token: await legacyPreview(),
			};
		}
		const before = snapshot();
		const actualPermission = store.isScopeWritable.bind(store);
		let checkedInTransaction = false;
		vi.spyOn(store, "isScopeWritable").mockImplementation((scopeId) => {
			if (scopeId === "managed-write" && store.db.inTransaction) {
				checkedInTransaction = true;
				store.db.prepare("DELETE FROM scope_membership_authorization_evidence").run();
			}
			return actualPermission(scopeId);
		});
		// Act: the spy withdraws real proof; it never substitutes an authorization decision.
		const response = await syncPost(endpoint, body);
		// Assert: no preflight ownership/read exception can authorize the transaction.
		expect(checkedInTransaction).toBe(true);
		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({
			error:
				endpoint === "projects/reassign-project"
					? "unauthorized_scope"
					: "local device is not a member of Sharing domain managed-write",
		});
		expect(snapshot()).toEqual(before);
	},
);

it.each<State>(["revoked", "missing scope proof", "wrong scope key"])(
	"denies project correction with an empty denormalized change set after %s",
	async (state) => {
		pinProjectIdentity();
		recordHistoricalFeedMove("viewer-relabeled");
		await setState(state);
		const before = snapshot();
		// Act: target equals memory.project, so the old changed-memory list is empty.
		const response = await syncPost("projects/reassign-project", {
			workspace_identity: fixtureProjectIdentity,
			project: "write-project",
		});
		// Assert: permission applies to session writes too, even with no memory revision change.
		assertReadableDeniedHistory();
		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ error: "unauthorized_scope" });
		expect(snapshot()).toEqual(before);
	},
);

it.each(["active V1", "local", "manual"])(
	"refuses to correct only the session's project with %s authority",
	async (authority) => {
		// Arrange: unmanaged scopes need no account provider; managed proof is real V1.
		pinProjectIdentity();
		if (authority !== "active V1") {
			store.db
				.prepare(
					"UPDATE replication_scopes SET authority_type = ?, coordinator_id = NULL, group_id = NULL",
				)
				.run(authority);
			await setState("missing scope proof");
		}
		recordHistoricalFeedMove("viewer-relabeled");
		const before = snapshot();
		// Act.
		const response = await syncPost("projects/reassign-project", {
			workspace_identity: fixtureProjectIdentity,
			project: "write-project",
		});
		// Assert: the session's name files its later captures, and a matching memory name doesn't
		// show who was approved to receive those.
		expect(response.status).toBe(409);
		expect(await response.json()).toEqual(projectChangeRefusal);
		expect(snapshot()).toEqual(before);
		expect(globalThis.fetch).not.toHaveBeenCalled();
	},
);

async function seedSessionSibling(kind: "inactive" | "foreign" | "inactive foreign") {
	const now = new Date().toISOString();
	store.db
		.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type,
		coordinator_id, group_id, membership_epoch, status, created_at, updated_at)
		SELECT 'managed-sibling', 'Sibling', kind, authority_type, coordinator_id, group_id,
		membership_epoch, status, ?, ? FROM replication_scopes WHERE scope_id = 'managed-write'`)
		.run(now, now);
	await refreshManagedScopeFixture(store.db, {
		keysDir: join(directory, "keys"),
		deviceId: store.deviceId,
		scopeIds: ["managed-write", "managed-sibling"],
	});
	const sessionId = store.get(historyId)?.session_id;
	if (!sessionId) throw new Error("Missing fixture session");
	const sibling = store.rememberForUser(sessionId, "decision", "Session sibling", "Sibling body");
	store.reassignMemoryScope(sibling, "managed-sibling");
	if (kind.includes("inactive")) store.forget(sibling);
	if (kind.includes("foreign"))
		store.db
			.prepare(`UPDATE memory_items SET
		origin_device_id = 'fixture-foreign-device', actor_id = 'fixture-other-actor' WHERE id = ?`)
			.run(sibling);
	pinProjectIdentity();
	return sibling;
}

it.each(["inactive", "foreign", "inactive foreign"] as const)(
	"checks the denied scope of a co-mingled %s row before relabeling its session",
	async (kind) => {
		// Arrange: the target row stays authorized; the sibling's scope loses only its proof.
		const sibling = await seedSessionSibling(kind);
		recordHistoricalFeedMove("viewer-relabeled");
		store.db
			.prepare(
				"DELETE FROM scope_membership_authorization_evidence WHERE scope_id = 'managed-sibling'",
			)
			.run();
		const before = snapshot();
		// Act: neither inactive status nor another origin/actor can exempt a session member.
		const response = await syncPost("projects/reassign-project", {
			workspace_identity: fixtureProjectIdentity,
			project: "write-project",
		});
		const viewer = await post("project", { memory_id: historyId, project: "other-project" });
		// Assert: both session-write entrypoints deny without changing either row.
		expect(store.canMutateMemory(historyId)).toBe(true);
		expect(store.canMutateMemory(sibling)).toBe(false);
		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ error: "unauthorized_scope" });
		expect(viewer.status).toBe(404);
		expect(await viewer.json()).toEqual({ error: "memory not found" });
		expect(snapshot()).toEqual(before);
	},
);

type MutationEndpoint = "CLI forget" | "MCP forget" | "viewer forget" | "viewer visibility";
const preflightRaces = (
	["CLI forget", "MCP forget", "viewer forget", "viewer visibility"] as const
).flatMap((endpoint) =>
	["revocation", "scope key replacement"].map((change) => ({ endpoint, change })),
);

async function replacementEvidence() {
	// Replace only cached scope evidence; actual private material and the device tuple stay unchanged.
	await refreshTestScopeRows(store.db, { [store.deviceId]: CANONICAL_PUBLIC_KEY });
	const row = store.db
		.prepare(
			"SELECT evidence_json FROM scope_membership_authorization_evidence WHERE scope_id = 'managed-write'",
		)
		.get() as { evidence_json: string };
	await refreshManagedScopeFixture(store.db, {
		keysDir: join(directory, "keys"),
		deviceId: store.deviceId,
		scopeIds: ["managed-write"],
	});
	return row.evidence_json;
}

async function invokeMutation(endpoint: MutationEndpoint) {
	if (endpoint === "CLI forget") return cli(forgetMemoryCommand, [String(historyId)]);
	if (endpoint === "MCP forget") return mcp("memory_forget", { memory_id: historyId });
	const response = await post(endpoint === "viewer forget" ? "forget" : "visibility", {
		memory_id: historyId,
		visibility: "private",
	});
	return { status: response.status, body: await response.json() };
}

/** Fails after a delete's sync record is stored, once `saved` earlier deletes have gone through. */
function failForgetAfterItsSyncRecord({ saved = 0 } = {}) {
	store.db.exec(`CREATE TRIGGER fixture_failure AFTER INSERT ON replication_ops
		WHEN NEW.op_type = 'delete'
			AND (SELECT COUNT(*) FROM replication_ops WHERE op_type = 'delete') > ${saved}
		BEGIN SELECT RAISE(ABORT, 'fixture_database_detail'); END`);
}

const deletedMemoryIds = () =>
	store.db
		.prepare(`SELECT m.id FROM replication_ops op JOIN memory_items m ON m.import_key = op.entity_id
			WHERE op.op_type = 'delete' AND op.clock_rev = m.rev AND m.active = 0 ORDER BY m.id`)
		.pluck()
		.all();

const forgetNotSaved = "Could not forget this memory. Nothing changed. Try again.";
it.each([
	{
		endpoint: "CLI forget",
		failed: { error: "forget_not_saved", message: forgetNotSaved },
		succeeded: { status: "forgotten" },
	},
	{ endpoint: "MCP forget", failed: { error: forgetNotSaved }, succeeded: { status: "ok" } },
	{
		endpoint: "viewer forget",
		failed: { status: 503, body: { error: forgetNotSaved } },
		succeeded: { status: 200, body: { status: "ok" } },
	},
] as const)(
	"$endpoint reports a Forget that wasn't saved, and the same request then works",
	async ({ endpoint, failed, succeeded }) => {
		failForgetAfterItsSyncRecord();
		const before = snapshot();

		expect(await invokeMutation(endpoint)).toEqual(failed);
		expect(process.exitCode).toBe(endpoint === "CLI forget" ? 1 : undefined);
		expect(snapshot()).toEqual(before);

		store.db.exec("DROP TRIGGER fixture_failure");
		expect(await invokeMutation(endpoint)).toMatchObject(succeeded);
		expect(process.exitCode).toBeUndefined();
		expect(deletedMemoryIds()).toEqual([historyId]);
	},
);

it("still answers a viewer Forget with a conflict while sync needs attention", async () => {
	store.db.prepare("INSERT INTO sync_daemon_state (id, phase) VALUES (1, 'needs_attention')").run();
	const before = snapshot();

	expect(await invokeMutation("viewer forget")).toEqual({
		status: 409,
		body: { error: "sync_rebootstrap_in_progress" },
	});
	expect(snapshot()).toEqual(before);
});

it.each(["sync record", "commit"])(
	"forgets none of a Project's memories when one %s fails, and the same request then works",
	async (stage) => {
		const sessionId = store.get(historyId)?.session_id;
		if (!sessionId) throw new Error("Missing fixture session");
		const second = store.rememberForUser(sessionId, "decision", "Second memory", "Second body");
		pinProjectIdentity();
		const request = { workspace_identity: fixtureProjectIdentity };
		const { preview } = (await (await syncPost("projects/forget", request)).json()) as {
			preview: { confirmation_token: string };
		};
		const { confirmation_token } = preview;
		const confirmed = { ...request, confirmed: true, confirmation_token };
		if (stage === "sync record") failForgetAfterItsSyncRecord({ saved: 1 });
		else
			store.db.exec(`CREATE TABLE fixture_commit_check (
					session_id INTEGER REFERENCES sessions(id) DEFERRABLE INITIALLY DEFERRED
				);
				CREATE TRIGGER fixture_failure AFTER INSERT ON replication_ops
				BEGIN INSERT INTO fixture_commit_check VALUES (-1); END`);
		const before = snapshot();

		const response = await syncPost("projects/forget", confirmed);

		expect(response.status).toBe(503);
		expect(await response.json()).toEqual({
			error: "Could not forget this Project's memories. Nothing changed. Try again.",
		});
		expect(snapshot()).toEqual(before);

		store.db.exec("DROP TRIGGER fixture_failure");
		const retried = await syncPost("projects/forget", confirmed);
		expect(await retried.json()).toMatchObject({ ok: true, forgotten_memory_count: 2 });
		expect(deletedMemoryIds()).toEqual([historyId, second]);
	},
);

it.each(preflightRaces)(
	"rechecks permission for $endpoint after another SQLite connection commits $change",
	async ({ endpoint, change }) => {
		// Arrange: preflight is genuinely authorized, using the actual local key and V1 proof.
		const replacement = change === "scope key replacement" ? await replacementEvidence() : null;
		const other = connect(dbPath);
		const before = snapshot();
		const actualPreflight = MemoryStore.prototype.canMutateMemory;
		let changedAfterPreflight = false;
		vi.spyOn(MemoryStore.prototype, "canMutateMemory").mockImplementation(function (
			this: MemoryStore,
			id,
		) {
			const permitted = actualPreflight.call(this, id);
			if (id === historyId && permitted && !this.db.inTransaction && !changedAfterPreflight) {
				changedAfterPreflight = true;
				if (replacement)
					other
						.prepare(
							"UPDATE scope_membership_authorization_evidence SET evidence_json = ? WHERE scope_id = 'managed-write'",
						)
						.run(replacement);
				else
					other
						.prepare(
							"UPDATE scope_memberships SET status = 'revoked' WHERE scope_id = 'managed-write'",
						)
						.run();
			}
			return permitted;
		});
		if (endpoint === "CLI forget" || endpoint === "MCP forget") {
			// These callers now enter the atomic API directly. Inject a genuine successful
			// read-only preflight at its boundary, before the normal transaction begins.
			const atomicForget = MemoryStore.prototype.forgetForUser;
			vi.spyOn(MemoryStore.prototype, "forgetForUser").mockImplementation(function (
				this: MemoryStore,
				id,
			) {
				this.canMutateMemory(id);
				return atomicForget.call(this, id);
			});
		}
		try {
			// Act: return the real successful preflight result, then call the normal public mutation.
			const result = await invokeMutation(endpoint);
			// Assert: transaction-time authority must not reuse the previously permitted scope set.
			expect(changedAfterPreflight).toBe(true);
			if (endpoint === "CLI forget") {
				expect(result).toEqual({ error: "not_found", message: `Memory ${historyId} not found` });
				expect(process.exitCode).toBe(1);
			} else if (endpoint === "MCP forget") expect(result).toEqual({ error: "not_found" });
			else expect(result).toEqual({ status: 404, body: { error: "memory not found" } });
			assertReadableDeniedHistory();
			expect(snapshot()).toEqual(before);
		} finally {
			other.close();
		}
	},
);
