import { generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import {
	buildCanonicalRequest,
	connectCoordinator,
	fingerprintPublicKey,
	SIGNATURE_VERSION,
} from "@codemem/core";
import * as coordinator from "@codemem/core/internal/cloudflare-coordinator";
import { D1CoordinatorStore } from "@codemem/core/internal/cloudflare-coordinator";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AccountChangeOperations } from "../../core/src/coordinator-account-change.js";
import { connectV2Coordinator } from "../../core/src/coordinator-account-schema-sqlite-test-fixtures.js";
import { AUTH_SCHEMA_READINESS_SQL } from "../../core/src/coordinator-auth-schema.js";
import { sqliteD1 } from "../../core/src/coordinator-auth-store-test-fixtures.js";
import {
	config as changeConfig,
	changeFixture,
	changeTable,
} from "../test/account-change-fixture.js";
import defaultWorker, {
	type CloudflareCoordinatorEnv,
	createCloudflareCoordinatorWorker,
	createConfiguredCloudflareCoordinatorWorker,
} from "./index.js";
import { verifyCloudflareCoordinatorRequest } from "./request-verifier.js";

const ORIGIN = "https://coordinator.example.test";
const NOW = 1790899200000;
const CONFIG = {
	enabled: true,
	coordinatorId: "fixture-coordinator",
	issuer: "https://accounts.google.com",
	clientId: "fixture-client-id",
	redirectUri: `${ORIGIN}/auth/callback`,
	revision: "a".repeat(64),
};

async function runScheduled(
	worker: ReturnType<typeof createConfiguredCloudflareCoordinatorWorker>,
	env: CloudflareCoordinatorEnv,
) {
	const pending: Promise<unknown>[] = [];
	worker.scheduled({} as ScheduledController, env, {
		waitUntil: (promise: Promise<unknown>) => pending.push(promise),
	} as ExecutionContext);
	for (let index = 0; index < pending.length; index++) await pending[index];
}

it.each([
	["browser_pending", false],
	["confirmed", true],
] as const)(
	"scrubs only expired %s private attempts on scheduled disabled auth (previously configured: %s)",
	async (state, previouslyConfigured) => {
		const env = environment();
		const db = databases.at(-1)?.db;
		if (!db || !env.COORDINATOR_DB) throw new Error("Fixture DB missing");
		env.COORDINATOR_DB = sqliteD1(db);
		const store = new D1CoordinatorStore(env.COORDINATOR_DB);
		const f = await changeFixture(store, coordinator.createD1AuthLinkBackend(env.COORDINATOR_DB));
		await f.prepare(3, "refresh");
		expect(await f.operations.finalize(f.proof(3), changeConfig)).not.toBeNull();
		if (state === "browser_pending") {
			expect(await f.operations.create(f.request(1), changeConfig)).toBe(true);
			expect(await f.operations.claimBrowser(f.materials(1), changeConfig)).toBe(true);
		} else {
			await f.prepare(1);
		}
		const completed = db
			.prepare(`SELECT * FROM ${changeTable} WHERE attempt_id = 'change-3'`)
			.get();
		const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as {
			name: string;
		}[];
		const snapshot = () =>
			names
				.filter(({ name }) => name !== changeTable)
				.map(({ name }) => db.prepare(`SELECT * FROM "${name}"`).all());
		const before = snapshot();
		const worker = createConfiguredCloudflareCoordinatorWorker();
		if (previouslyConfigured)
			expect((await worker.fetch(request("/unknown-path"), env)).status).toBe(404);
		const expiry = f.clock.now + 600001;
		vi.mocked(Date.now).mockReturnValue(expiry);
		env.CODEMEM_COORDINATOR_BROWSER_AUTH_CONFIG = JSON.stringify({
			enabled: false,
			coordinatorId: changeConfig.coordinatorId,
		});
		delete env.CODEMEM_COORDINATOR_OIDC_CLIENT_SECRET;
		delete env.CODEMEM_COORDINATOR_BROWSER_CSRF_KEY;
		const maintain = vi.spyOn(AccountChangeOperations.prototype, "maintainExpired");
		await runScheduled(worker, env);
		expect(maintain).toHaveBeenCalledExactlyOnceWith(changeConfig.coordinatorId, 32);
		expect(
			db
				.prepare(
					`SELECT state,nonce,pkce_verifier,display_name,email,picture_url FROM ${changeTable} WHERE attempt_id = 'change-1'`,
				)
				.all(),
		).toEqual([
			{
				state: "expired",
				nonce: null,
				pkce_verifier: null,
				display_name: null,
				email: null,
				picture_url: null,
			},
		]);
		expect(db.prepare(`SELECT * FROM ${changeTable} WHERE attempt_id = 'change-3'`).get()).toEqual(
			completed,
		);
		expect(snapshot()).toEqual(before);
		expect((await worker.fetch(request("/auth/sign-in"), env)).status).toBe(
			previouslyConfigured ? 503 : 404,
		);
		expect(globalThis.fetch).not.toHaveBeenCalled();
	},
);

it.each([
	undefined,
	JSON.stringify({ enabled: false }),
	JSON.stringify({ enabled: false, coordinatorId: " invalid id" }),
	"{",
])("cleans only expired invitations with no trusted coordinator pin: %s", async (raw) => {
	const env = environment();
	env.CODEMEM_COORDINATOR_BROWSER_AUTH_CONFIG = raw;
	if (!env.COORDINATOR_DB) throw new Error("Fixture DB missing");
	const prepare = vi.spyOn(env.COORDINATOR_DB, "prepare");
	const run = runScheduled(createConfiguredCloudflareCoordinatorWorker(), env);
	if (raw === "{") await expect(run).rejects.toThrow("coordinator_cleanup_failed");
	else await run;
	expect(prepare).toHaveBeenCalled();
	for (const [sql] of prepare.mock.calls)
		expect(sql).not.toMatch(/coordinator_(?:auth|account|browser|owner)_/u);
	expect(globalThis.fetch).not.toHaveBeenCalled();
});

const OFF = JSON.stringify({ enabled: false, coordinatorId: CONFIG.coordinatorId });
const REVOKE = "/v1/admin/devices/revoke-preview";

/** Another database under the same Worker, and what the Worker asks of it. */
function replacement(config: string) {
	const env = environment();
	env.CODEMEM_COORDINATOR_BROWSER_AUTH_CONFIG = config;
	if (!env.COORDINATOR_DB) throw new Error("Fixture DB missing");
	return { env, prepare: vi.spyOn(env.COORDINATOR_DB, "prepare") };
}

it.each([
	["working", JSON.stringify(CONFIG)],
	["disabled", OFF],
	["broken", "{"],
])("scheduled cleanup refuses a replaced database with %s settings", async (_name, config) => {
	const worker = createConfiguredCloudflareCoordinatorWorker();
	await worker.fetch(request("/unknown-path"), environment());
	const other = replacement(config);
	const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
	await expect(runScheduled(worker, other.env)).rejects.toThrow("coordinator_cleanup_failed");
	expect(other.prepare).not.toHaveBeenCalled();
	const refused = { outcome: "failed", step: "database" };
	expect(warn.mock.calls).toEqual([
		["coordinator_cleanup_failed", { signIn: refused, invitations: refused }],
	]);
});

it("scheduled cleanup refuses a database that a request replaces while it prepares", async () => {
	const worker = createConfiguredCloudflareCoordinatorWorker();
	const other = replacement(JSON.stringify(CONFIG));
	const run = expect(runScheduled(worker, other.env)).rejects.toThrow("coordinator_cleanup_failed");
	// This route captures its database before it waits for anything.
	const captured = worker.fetch(request(REVOKE, { method: "POST" }), environment());
	await Promise.all([run, captured]);
	expect(other.prepare).not.toHaveBeenCalled();
});

// Without a captured database the scheduled cleanup does in the current one what this request does.
it.each([
	["working", JSON.stringify(CONFIG)],
	["disabled", OFF],
	["broken", "{"],
])(
	"an admin's invitation list uses the current database with %s settings",
	async (_name, config) => {
		const worker = createConfiguredCloudflareCoordinatorWorker();
		await worker.fetch(request("/unknown-path"), environment());
		const { env, prepare } = replacement(config);
		env.CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET = "fixture-admin-secret";
		const headers = { "X-Codemem-Coordinator-Admin": "fixture-admin-secret" };
		const path = "/v1/admin/person-invitations?group_id=group&version=1";
		const listed = await worker.fetch(request(path, { headers }), env);
		expect([listed.status, await listed.json()]).toEqual([200, { version: 1, items: [] }]);
		const statements = prepare.mock.calls.map(([sql]) => sql);
		expect(statements.filter((sql) => sql.includes("SET state = 'cancelled'"))).toHaveLength(1);
	},
);

it("scheduled cleanup keeps the captured database when the settings break later", async () => {
	const worker = createConfiguredCloudflareCoordinatorWorker();
	const env = environment();
	if (!env.COORDINATOR_DB) throw new Error("Fixture DB missing");
	await worker.fetch(request("/unknown-path"), env);
	env.CODEMEM_COORDINATOR_BROWSER_AUTH_CONFIG = "{";
	const prepare = vi.spyOn(env.COORDINATOR_DB, "prepare");
	await expect(runScheduled(worker, env)).rejects.toThrow("coordinator_cleanup_failed");
	expect(prepare).toHaveBeenCalled();
});

it("scheduled disabled cleanup checks V2 capability without querying absent extension tables", async () => {
	// A coordinator that has not applied the account-management migrations.
	const env = environment({ v2: true });
	env.CODEMEM_COORDINATOR_BROWSER_AUTH_CONFIG = JSON.stringify({
		enabled: false,
		coordinatorId: CONFIG.coordinatorId,
	});
	if (!env.COORDINATOR_DB) throw new Error("Fixture DB missing");
	const prepare = vi.spyOn(env.COORDINATOR_DB, "prepare");
	await runScheduled(createConfiguredCloudflareCoordinatorWorker(), env);
	expect(prepare).toHaveBeenCalled();
	expect(
		prepare.mock.calls.some(([sql]) =>
			/(?:UPDATE|FROM) coordinator_account_change_attempts/i.test(sql),
		),
	).toBe(false);
	expect(globalThis.fetch).not.toHaveBeenCalled();
});

// Local SQLite implements the D1 boundary; provider discovery never leaves this process.
function databaseFixture(options: { v2?: boolean } = {}) {
	const db = options.v2 ? connectV2Coordinator() : connectCoordinator(":memory:");
	const binding = sqliteD1(db);
	return { db, binding };
}

const databases: ReturnType<typeof databaseFixture>[] = [];
function environment(options: { v2?: boolean } = {}): CloudflareCoordinatorEnv {
	const fixture = databaseFixture(options);
	databases.push(fixture);
	return {
		COORDINATOR_DB: fixture.binding,
		CODEMEM_COORDINATOR_BROWSER_AUTH_CONFIG: JSON.stringify(CONFIG),
		CODEMEM_COORDINATOR_OIDC_CLIENT_SECRET: "dummy-client-secret",
		CODEMEM_COORDINATOR_BROWSER_CSRF_KEY: "0123456789abcdef".repeat(4),
	};
}

function request(path: string, init?: RequestInit) {
	return new Request(`${ORIGIN}${path}`, init);
}

function signinPost(fields: Record<string, string>, cookie: string) {
	return request("/auth/sign-in", {
		method: "POST",
		headers: {
			origin: ORIGIN,
			cookie,
			"content-type": "application/x-www-form-urlencoded",
			"CF-Connecting-IP": "192.0.2.1",
		},
		body: new URLSearchParams(fields),
	});
}

beforeEach(() => {
	vi.spyOn(Date, "now").mockReturnValue(NOW);
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
		if (String(input) !== `${CONFIG.issuer}/.well-known/openid-configuration`)
			throw new Error("Unexpected provider request; network forbidden");
		return new Response(
			JSON.stringify({
				issuer: CONFIG.issuer,
				authorization_endpoint: `${CONFIG.issuer}/authorize`,
				token_endpoint: `${CONFIG.issuer}/token`,
				jwks_uri: `${CONFIG.issuer}/jwks`,
				response_types_supported: ["code"],
				subject_types_supported: ["public"],
				id_token_signing_alg_values_supported: ["RS256"],
				token_endpoint_auth_methods_supported: ["client_secret_post"],
			}),
			{ headers: { "content-type": "application/json" } },
		);
	});
});

afterEach(() => {
	vi.restoreAllMocks();
	for (const { db } of databases.splice(0)) db.close();
});

async function ordinaryRoutes(
	worker: ReturnType<typeof createConfiguredCloudflareCoordinatorWorker>,
	env: CloudflareCoordinatorEnv,
) {
	const missing = await worker.fetch(request("/unknown-path"), env);
	const presence = await worker.fetch(
		request("/v1/presence", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ group_id: "fixture-group", addresses: [] }),
		}),
		env,
	);
	return { missing, presence, body: await presence.json() };
}

it.each([undefined, JSON.stringify({ enabled: false })])(
	"leaves auth unmounted and performs no discovery for config %s",
	async (config) => {
		// Arrange: exercise the shipped default, not just the explicit-options factory.
		const env = environment();
		env.CODEMEM_COORDINATOR_BROWSER_AUTH_CONFIG = config;
		delete env.CODEMEM_COORDINATOR_OIDC_CLIENT_SECRET;
		delete env.CODEMEM_COORDINATOR_BROWSER_CSRF_KEY;
		const freshWorker = createConfiguredCloudflareCoordinatorWorker();
		// Act
		const signin = await defaultWorker.fetch(request("/auth/sign-in"), env);
		const freshAuth = await Promise.all(
			["/auth/sign-in", "/auth/callback", "/v1/auth/owner-config"].map((path) =>
				freshWorker.fetch(request(path), env),
			),
		);
		const routes = await ordinaryRoutes(defaultWorker, env);
		// Assert: ordinary routing and signed-API rejection remain active.
		expect(signin.status).toBe(404);
		expect(signin.headers.get("set-cookie")).toBeNull();
		for (const response of freshAuth) {
			expect(response.status).toBe(404);
			expect(response.headers.get("set-cookie")).toBeNull();
		}
		expect(routes.missing.status).toBe(404);
		expect(routes.presence.status).toBe(401);
		expect(routes.body).toEqual({ error: "missing_headers" });
		expect(globalThis.fetch).not.toHaveBeenCalled();
	},
);

it("retries a transient readiness failure on the next request to the same Worker", async () => {
	// Arrange: a fresh schema is ready, but its first readiness query fails before discovery.
	const env = environment();
	const binding = env.COORDINATOR_DB;
	if (!binding) throw new Error("Fixture binding missing");
	const prepare = binding.prepare.bind(binding);
	let readinessQueries = 0;
	vi.spyOn(binding, "prepare").mockImplementation((sql) => {
		if (sql.includes(AUTH_SCHEMA_READINESS_SQL) && ++readinessQueries === 1)
			throw new Error("private-transient-D1-cause");
		return prepare(sql);
	});
	const worker = createConfiguredCloudflareCoordinatorWorker();
	// Act
	const unavailable = await worker.fetch(request("/auth/sign-in"), env);
	const discoveriesAfterFailure = vi.mocked(globalThis.fetch).mock.calls.length;
	const recovered = await worker.fetch(request("/auth/sign-in"), env);
	// Assert: transient I/O failure stays private and never becomes a cached setup failure.
	expect(unavailable.status).toBe(503);
	expect(await unavailable.text()).toBe("Authentication unavailable. Try again.");
	expect(discoveriesAfterFailure).toBe(0);
	expect(recovered.status).toBe(200);
	expect(readinessQueries).toBeGreaterThan(1);
	expect(globalThis.fetch).toHaveBeenCalled();
});

it("does not open auth storage or discover Google for unmounted routes or methods", async () => {
	const env = environment();
	const binding = env.COORDINATOR_DB;
	if (!binding) throw new Error("Fixture binding missing");
	const prepare = vi.spyOn(binding, "prepare");
	const readiness = vi.spyOn(D1CoordinatorStore.prototype, "readAccountChangeCapability");
	const worker = createConfiguredCloudflareCoordinatorWorker();
	for (let i = 0; i < 3; i++) {
		for (const path of [
			"/auth/missing",
			"/v1/auth/link-attempts/no/such/path",
			"/v1/auth/owner-config",
		])
			expect((await worker.fetch(request(path), env)).status).toBe(404);
		expect((await worker.fetch(request("/auth/sign-in", { method: "DELETE" }), env)).status).toBe(
			405,
		);
		expect((await worker.fetch(request("/v1/peers"), env)).status).toBe(400);
	}
	expect(prepare).not.toHaveBeenCalled();
	expect(readiness).not.toHaveBeenCalled();
	expect(globalThis.fetch).not.toHaveBeenCalled();
});

it("spends one browser token on cold setup and rejects quota exhaustion before readiness", async () => {
	const env = environment();
	const readiness = vi.spyOn(D1CoordinatorStore.prototype, "readAccountChangeCapability");
	const worker = createConfiguredCloudflareCoordinatorWorker();
	for (let i = 0; i < 20; i++) {
		const response = await worker.fetch(signinPost({}, ""), env);
		expect(response.status).toBe(403);
	}
	const queries = readiness.mock.calls.length;
	expect(queries).toBeGreaterThan(0);
	expect((await worker.fetch(signinPost({}, ""), env)).status).toBe(429);
	expect(readiness).toHaveBeenCalledTimes(queries);
});

it("limits uncached readiness retries before SQL without discovery", async () => {
	const env = environment();
	const readiness = vi
		.spyOn(D1CoordinatorStore.prototype, "readAccountChangeCapability")
		.mockRejectedValue(new Error("private-transient-D1-cause"));
	const worker = createConfiguredCloudflareCoordinatorWorker();
	for (let i = 0; i < 20; i++)
		expect((await worker.fetch(signinPost({}, ""), env)).status).toBe(503);
	expect(readiness).toHaveBeenCalledTimes(20);
	expect((await worker.fetch(signinPost({}, ""), env)).status).toBe(429);
	expect(readiness).toHaveBeenCalledTimes(20);
	expect(globalThis.fetch).not.toHaveBeenCalled();
});

it("contains a throwing admin-secret resolver without rejecting or redispatching", async () => {
	// Arrange: setup is valid, but the resolver fails before application dispatch.
	const env = environment();
	const adminSecret = vi.fn(() => {
		throw new Error("private-admin-secret-cause");
	});
	const worker = createCloudflareCoordinatorWorker({
		browserAuth: {
			config: { ...CONFIG, clientSecret: env.CODEMEM_COORDINATOR_OIDC_CLIENT_SECRET },
			csrfKey: await coordinator.importBrowserCsrfKey(new Uint8Array(32).fill(7)),
		},
		adminSecret,
	});
	// Act
	const response = await worker.fetch(request("/auth/sign-in"), env);
	// Assert: neither the private cause nor a rejected promise escapes the Worker boundary.
	expect(response.status).toBe(503);
	expect(await response.json()).toEqual({ error: "coordinator_unavailable" });
	expect(adminSecret).toHaveBeenCalled();
});

it.each(["invalid config", "binding drift", "browser binding drift", "primary dispatch"] as const)(
	"contains async %s failure without duplicate writes",
	async (fault) => {
		// Arrange: a failing application records one write before its promise rejects.
		const env = environment();
		let worker: ReturnType<typeof createCloudflareCoordinatorWorker> =
			createConfiguredCloudflareCoordinatorWorker();
		if (fault === "browser binding drift") {
			worker = createCloudflareCoordinatorWorker({
				browserAuth: {
					config: { ...CONFIG, clientSecret: env.CODEMEM_COORDINATOR_OIDC_CLIENT_SECRET },
					csrfKey: await coordinator.importBrowserCsrfKey(new Uint8Array(32).fill(7)),
				},
			});
		}
		if (fault === "binding drift" || fault === "browser binding drift") {
			const initial = await worker.fetch(request("/auth/sign-in"), env);
			expect(initial.status).toBe(200);
			if (fault === "binding drift") env.CODEMEM_COORDINATOR_BROWSER_CSRF_KEY = "ab".repeat(32);
			else env.COORDINATOR_DB = environment().COORDINATOR_DB;
		}
		if (fault === "invalid config") env.CODEMEM_COORDINATOR_BROWSER_AUTH_CONFIG = "{";
		const db = databases.at(-1)?.db;
		if (!db) throw new Error("Fixture DB missing");
		const dispatch = vi.fn(async () => {
			db.prepare("INSERT INTO groups (group_id, created_at) VALUES (?, ?)").run(
				`write-${dispatch.mock.calls.length}`,
				new Date(NOW).toISOString(),
			);
			throw new Error("private-async-dispatch-cause");
		});
		if (!env.COORDINATOR_DB) throw new Error("Fixture binding missing");
		const app = coordinator.createD1CoordinatorApp({
			db: env.COORDINATOR_DB,
			requestVerifier: verifyCloudflareCoordinatorRequest,
		});
		vi.spyOn(app, "fetch").mockImplementation(dispatch);
		const createApp = vi.spyOn(coordinator, "createD1CoordinatorApp").mockReturnValue(app);
		// Act
		const response = await worker.fetch(request("/v1/admin/groups"), env);
		// Assert: retrying the same request through a second app would repeat the write.
		expect(response.status).toBe(503);
		expect(await response.json()).toEqual({ error: "coordinator_unavailable" });
		expect(createApp).toHaveBeenCalledOnce();
		expect(dispatch).toHaveBeenCalledOnce();
		expect(db.prepare("SELECT group_id FROM groups").all()).toEqual([{ group_id: "write-1" }]);
	},
);

it.each([
	["malformed JSON", "{"],
	["invalid issuer", JSON.stringify({ ...CONFIG, issuer: "https://untrusted.example.test" })],
	["invalid revision", JSON.stringify({ ...CONFIG, revision: "not-a-revision" })],
])("disables only auth routes for %s", async (_name, config) => {
	// Arrange
	const env = environment();
	env.CODEMEM_COORDINATOR_BROWSER_AUTH_CONFIG = config;
	const worker = createConfiguredCloudflareCoordinatorWorker();
	// Act
	const auth = await Promise.all(
		["/auth/sign-in", "/auth/callback", "/v1/auth/link-attempts"].map((path) =>
			worker.fetch(request(path), env),
		),
	);
	const routes = await ordinaryRoutes(worker, env);
	// Assert: failure is generic, never secret-bearing, and never replaces the device API.
	for (const response of auth) {
		expect(response.status).toBe(503);
		expect(await response.text()).toBe("Authentication unavailable. Try again.");
		expect(response.headers.get("set-cookie")).toBeNull();
	}
	expect(routes.missing.status).toBe(404);
	expect(routes.presence.status).toBe(401);
	expect(routes.body).toEqual({ error: "missing_headers" });
	expect(globalThis.fetch).not.toHaveBeenCalled();
});

it.each([
	"invalid JSON",
	"auth settings drift",
	"missing config",
	"disabled config",
	"database drift",
	"browser database drift",
] as const)("retains the real device API limiter across %s fallback requests", async (fault) => {
	// Arrange: each fetch creates an app, but its anonymous route bucket must survive.
	const env = environment();
	let worker = createConfiguredCloudflareCoordinatorWorker();
	if (fault === "browser database drift") {
		worker = createCloudflareCoordinatorWorker({
			browserAuth: {
				config: { ...CONFIG, clientSecret: env.CODEMEM_COORDINATOR_OIDC_CLIENT_SECRET },
				csrfKey: await coordinator.importBrowserCsrfKey(new Uint8Array(32).fill(7)),
			},
		});
	}
	if (fault === "invalid JSON") env.CODEMEM_COORDINATOR_BROWSER_AUTH_CONFIG = "{";
	else {
		expect((await worker.fetch(request("/auth/sign-in"), env)).status).toBe(200);
		if (fault === "auth settings drift") env.CODEMEM_COORDINATOR_BROWSER_CSRF_KEY = "ab".repeat(32);
		else if (fault === "missing config") delete env.CODEMEM_COORDINATOR_BROWSER_AUTH_CONFIG;
		else if (fault === "disabled config")
			env.CODEMEM_COORDINATOR_BROWSER_AUTH_CONFIG = JSON.stringify({ enabled: false });
		else env.COORDINATOR_DB = environment().COORDINATOR_DB;
	}
	const presence = () =>
		request("/v1/presence", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ group_id: "fixture-group", addresses: [] }),
		});
	// Act: anonymous API buckets use method and route, not browser client IP.
	const statuses: number[] = [];
	for (let attempt = 0; attempt < 10; attempt++) {
		statuses.push((await worker.fetch(presence(), env)).status);
	}
	const limited = await worker.fetch(presence(), env);
	const independent = await worker.fetch(
		request("/v1/reciprocal-approvals?group_id=fixture-group"),
		env,
	);
	// Assert: the exhausted mutation namespace cannot consume another route's read bucket.
	expect(statuses).toEqual(Array(10).fill(401));
	expect(limited.status).toBe(429);
	expect(await limited.json()).toMatchObject({ error: "rate_limited" });
	expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);
	expect(independent.status).toBe(401);
	expect(await independent.json()).toEqual({ error: "missing_headers" });
});

it.each(["missing config", "disabled config", "standalone legacy factory"] as const)(
	"retains the device API limiter from cold start with %s",
	async (mode) => {
		// Arrange: no request may configure browser auth before the anonymous API traffic.
		const env = environment();
		delete env.CODEMEM_COORDINATOR_BROWSER_AUTH_CONFIG;
		delete env.CODEMEM_COORDINATOR_OIDC_CLIENT_SECRET;
		delete env.CODEMEM_COORDINATOR_BROWSER_CSRF_KEY;
		if (mode === "disabled config")
			env.CODEMEM_COORDINATOR_BROWSER_AUTH_CONFIG = JSON.stringify({ enabled: false });
		let worker = createConfiguredCloudflareCoordinatorWorker();
		if (mode === "standalone legacy factory") worker = createCloudflareCoordinatorWorker();
		const presence = () =>
			request("/v1/presence", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ group_id: "fixture-group", addresses: [] }),
			});
		// Act: sequential requests must share a bucket without any configured warmup.
		const statuses: number[] = [];
		for (let attempt = 0; attempt < 10; attempt++)
			statuses.push((await worker.fetch(presence(), env)).status);
		const limited = await worker.fetch(presence(), env);
		const independent = await worker.fetch(
			request("/v1/reciprocal-approvals?group_id=fixture-group"),
			env,
		);
		// Assert: requests reach signature checks until quota exhaustion, with route isolation.
		expect(statuses).toEqual(Array(10).fill(401));
		expect(limited.status).toBe(429);
		expect(await limited.json()).toMatchObject({ error: "rate_limited" });
		expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);
		expect(independent.status).toBe(401);
		expect(await independent.json()).toEqual({ error: "missing_headers" });
		expect(globalThis.fetch).not.toHaveBeenCalled();
	},
);

it("mounts sign-in from bindings and preserves its CSRF key across independent workers", async () => {
	// Arrange: a browser form from one isolate must work in another with the same bindings.
	const env = environment();
	const first = createConfiguredCloudflareCoordinatorWorker();
	const second = createConfiguredCloudflareCoordinatorWorker();
	const page = await first.fetch(request("/auth/sign-in"), env);
	const html = await page.text();
	const fields = Object.fromEntries(
		[...html.matchAll(/name="([a-z_]+)" value="([^"]+)"/g)].map((match) => [match[1], match[2]]),
	);
	const cookie = page.headers
		.getSetCookie()
		.map((value) => value.split(";")[0])
		.join("; ");
	// Act
	const forged = await second.fetch(signinPost({ ...fields, csrf: "forged" }, cookie), env);
	const started = await second.fetch(signinPost(fields, cookie), env);
	const repeatedPage = await second.fetch(request("/auth/sign-in"), { ...env });
	const routes = await ordinaryRoutes(second, env);
	// Assert: use the real SDK with fake discovery; no browser redirect actually reaches Google.
	expect(page.status).toBe(200);
	expect(html).toContain("<form");
	expect(fields.csrf).toBeTruthy();
	expect(cookie).toBeTruthy();
	expect(forged.status).toBe(403);
	expect(started.status).toBe(200);
	expect(await started.text()).toContain(`${CONFIG.issuer}/authorize`);
	expect(repeatedPage.status).toBe(200);
	expect(routes.presence.status).toBe(401);
	expect(routes.body).toEqual({ error: "missing_headers" });
	expect(globalThis.fetch).toHaveBeenCalled();
});

it.each(["malformed", "missing", "disabled", "database"] as const)(
	"keeps signed presence isolated from browser auth after %s configuration",
	async (fault) => {
		// Arrange: a fixture-only Ed25519 identity enrolled through the real D1 adapter.
		const env = environment();
		const worker = createConfiguredCloudflareCoordinatorWorker();
		if (fault !== "malformed")
			expect((await worker.fetch(request("/auth/sign-in"), env)).status).toBe(200);
		const originalDb = databases.at(-1)?.db;
		if (!originalDb) throw new Error("Fixture DB missing");
		if (fault === "malformed") env.CODEMEM_COORDINATOR_BROWSER_AUTH_CONFIG = "{";
		if (fault === "missing") delete env.CODEMEM_COORDINATOR_BROWSER_AUTH_CONFIG;
		if (fault === "disabled")
			env.CODEMEM_COORDINATOR_BROWSER_AUTH_CONFIG = JSON.stringify({ enabled: false });
		const keys = generateKeyPairSync("ed25519");
		const raw = Buffer.from(keys.publicKey.export({ type: "spki", format: "der" })).subarray(-32);
		const kind = Buffer.from("ssh-ed25519");
		const wire = Buffer.alloc(8 + kind.length + raw.length);
		wire.writeUInt32BE(kind.length);
		kind.copy(wire, 4);
		wire.writeUInt32BE(raw.length, 4 + kind.length);
		raw.copy(wire, 8 + kind.length);
		const publicKey = `ssh-ed25519 ${wire.toString("base64")}`;
		const fingerprint = fingerprintPublicKey(publicKey);
		if (!env.COORDINATOR_DB) throw new Error("Fixture DB missing");
		const originalStore = new D1CoordinatorStore(env.COORDINATOR_DB);
		await originalStore.createGroup("fixture-group");
		await originalStore.enrollDevice("fixture-group", {
			deviceId: "old-only-device",
			publicKey,
			fingerprint,
		});
		if (fault === "database") env.COORDINATOR_DB = environment().COORDINATOR_DB;
		const store = new D1CoordinatorStore(env.COORDINATOR_DB);
		await store.createGroup("fixture-group");
		await store.enrollDevice("fixture-group", {
			deviceId: "fixture-device",
			publicKey,
			fingerprint,
		});
		const body = JSON.stringify({
			group_id: "fixture-group",
			fingerprint,
			addresses: ["http://127.0.0.1:7337"],
			ttl_s: 180,
		});
		const timestamp = String(NOW / 1000);
		const nonce = "configured-worker-fixture";
		const signature = sign(
			null,
			buildCanonicalRequest("POST", "/v1/presence", timestamp, nonce, Buffer.from(body)),
			keys.privateKey,
		);
		const headers = {
			"content-type": "application/json",
			"X-Opencode-Device": "fixture-device",
			"X-Opencode-Timestamp": timestamp,
			"X-Opencode-Nonce": nonce,
			"X-Opencode-Signature": `${SIGNATURE_VERSION}:${signature.toString("base64")}`,
		};
		// Act
		vi.mocked(globalThis.fetch).mockClear();
		const auth = await worker.fetch(request("/auth/sign-in"), env);
		const accepted = await worker.fetch(
			request("/v1/presence", { method: "POST", headers, body }),
			env,
		);
		const rejected = await worker.fetch(
			request("/v1/presence", {
				method: "POST",
				headers: { ...headers, "X-Opencode-Signature": `v3:${signature.toString("base64")}` },
				body,
			}),
			env,
		);
		// Assert: browser failure neither accepts invalid signatures nor blocks enrolled devices.
		expect(accepted.status).toBe(200);
		expect(auth.status).toBe(503);
		expect(await auth.text()).toBe("Authentication unavailable. Try again.");
		expect(auth.headers.get("set-cookie")).toBeNull();
		expect(rejected.status).toBe(401);
		expect(await rejected.json()).toEqual({ error: "invalid_signature" });
		expect(globalThis.fetch).not.toHaveBeenCalled();
		if (fault === "database") {
			// Act: a device enrolled only in the previous database has no rights in the replacement.
			const oldDevice = await worker.fetch(
				request("/v1/presence", {
					method: "POST",
					headers: { ...headers, "X-Opencode-Device": "old-only-device" },
					body,
				}),
				env,
			);
			// Assert: fallback writes only to the currently bound database.
			expect(oldDevice.status).toBe(401);
			expect(await oldDevice.json()).toEqual({ error: "unknown_device" });
			expect(originalDb.prepare("SELECT * FROM presence_records").all()).toEqual([]);
			expect(databases.at(-1)?.db.prepare("SELECT * FROM presence_records").all()).toHaveLength(1);
		}
	},
);

it("contains discovery failure to auth and reuses the settled failure", async () => {
	// Arrange: provider errors may contain secrets but must never reach responses.
	const env = environment();
	const worker = createConfiguredCloudflareCoordinatorWorker();
	vi.mocked(globalThis.fetch).mockRejectedValue(new Error("dummy-client-secret provider failure"));
	// Act
	const first = await worker.fetch(request("/auth/sign-in"), env);
	const discoveryCalls = vi.mocked(globalThis.fetch).mock.calls.length;
	const second = await worker.fetch(request("/auth/sign-in"), env);
	const routes = await ordinaryRoutes(worker, env);
	// Assert: retries do not discover again or change unrelated route behavior.
	for (const response of [first, second]) {
		expect(response.status).toBe(503);
		expect(await response.text()).toBe("Authentication unavailable. Try again.");
	}
	expect(discoveryCalls).toBeGreaterThan(0);
	expect(globalThis.fetch).toHaveBeenCalledTimes(discoveryCalls);
	expect(routes.missing.status).toBe(404);
	expect(routes.presence.status).toBe(401);
	expect(routes.body).toEqual({ error: "missing_headers" });
});

it.each([
	"config",
	"missing config",
	"disabled config",
	"csrfKey",
	"clientSecret",
	"database",
] as const)(
	"rejects %s drift without replacing ordinary routes or the captured worker",
	async (field) => {
		// Arrange: setup settles before any binding changes.
		const env = environment();
		const worker = createConfiguredCloudflareCoordinatorWorker();
		const initial = await worker.fetch(request("/auth/sign-in"), env);
		const changed = { ...env };
		if (field === "config")
			changed.CODEMEM_COORDINATOR_BROWSER_AUTH_CONFIG = JSON.stringify({
				...CONFIG,
				revision: "b".repeat(64),
			});
		if (field === "csrfKey") changed.CODEMEM_COORDINATOR_BROWSER_CSRF_KEY = "ab".repeat(32);
		if (field === "missing config") delete changed.CODEMEM_COORDINATOR_BROWSER_AUTH_CONFIG;
		if (field === "disabled config")
			changed.CODEMEM_COORDINATOR_BROWSER_AUTH_CONFIG = JSON.stringify({ enabled: false });
		if (field === "clientSecret") changed.CODEMEM_COORDINATOR_OIDC_CLIENT_SECRET = "changed-dummy";
		if (field === "database") changed.COORDINATOR_DB = environment().COORDINATOR_DB;
		vi.mocked(globalThis.fetch).mockClear();
		// Act
		const denied = await worker.fetch(request("/auth/sign-in"), changed);
		const routes = await ordinaryRoutes(worker, changed);
		const restored = await worker.fetch(request("/auth/sign-in"), env);
		// Assert: drift never triggers discovery or silently replaces captured credentials.
		expect(initial.status).toBe(200);
		expect(denied.status).toBe(503);
		expect(await denied.text()).toBe("Authentication unavailable. Try again.");
		expect(routes.missing.status).toBe(404);
		expect(routes.presence.status).toBe(401);
		expect(routes.body).toEqual({ error: "missing_headers" });
		expect(restored.status).toBe(200);
		expect(globalThis.fetch).not.toHaveBeenCalled();
	},
);

it.each(["../wrangler.jsonc", "../../../examples/cloudflare-coordinator/wrangler.toml.example"])(
	"runs the scheduled cleanup once a day in %s",
	(path) => {
		const text = readFileSync(new URL(path, import.meta.url), "utf8");
		const crons = [...text.matchAll(/^\s*"?crons"?\s*[:=]\s*(\[.*\])$/gmu)].map(([, list]) => list);
		expect(crons).toEqual(['["23 4 * * *"]']);
	},
);
