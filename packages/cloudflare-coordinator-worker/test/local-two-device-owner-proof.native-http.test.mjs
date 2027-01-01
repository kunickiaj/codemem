// Synthetic acceptance: production handlers, fake provider, disposable local state.
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { readD1Migrations } from "@cloudflare/vitest-plugin";
import { ownerHttpRequest, plaintextSyncWire } from "./owner-handoff-fixture.mjs";

const require = createRequire(new URL("../package.json", import.meta.url));
const coreRequire = createRequire(new URL("../../core/package.json", import.meta.url));
const runtimeRequire = createRequire(require.resolve("wrangler/package.json"));
const { Miniflare, convertV4MiniflareOptions } = runtimeRequire("miniflare");
const { build } = runtimeRequire("esbuild");
const Database = coreRequire("better-sqlite3");
const coreDir = fileURLToPath(new URL("../../core", import.meta.url));
const artifacts = fileURLToPath(new URL("../../../.tmp", import.meta.url));
const migrations = await readD1Migrations(fileURLToPath(new URL("../migrations", import.meta.url)));
const origin = "https://app.example.test";
const scopeId = "synthetic-reviewed-project";

async function helpers(directory) {
	const bundle = await build({
		stdin: {
			contents: `
export { linkCoordinatorAccount } from './coordinator-account-link-runtime.ts';
export { createConfiguredCloudflareCoordinatorWorker } from '../../cloudflare-coordinator-worker/src/index.ts';
export { buildCoordinatorReviewDeviceOwnerCommand } from '../../cli/src/commands/coordinator-review-device-owner.ts';
export { buildCoordinatorGrantIdentityGroupCommand } from '../../cli/src/commands/coordinator-grant-identity-group.ts';
export { promptControl } from '@clack/prompts';
export { readCoordinatorAccountLinkStatus } from './coordinator-account-link-status-client.ts';
export { createCoordinatorApp } from './coordinator-api.ts';
export { captureCoordinatorBrowserAuthOptions, createCoordinatorBrowserAuth } from './coordinator-browser-auth-app.ts';
export { createInMemoryRequestRateLimiter } from './request-rate-limit.ts';
export { verifySignature, buildDirectPeerAuthHeaders } from './sync-auth.ts';
export { D1CoordinatorStore } from './d1-coordinator-store.ts';
export { review } from './coordinator-auth-store-test-fixtures.ts';
export { oidcFixture, PROVIDER } from './coordinator-oidc-test-fixtures.ts';
export { browserForm, proof } from './coordinator-owner-enrollment-start-test-fixtures.ts';
export { createCoordinatorOwnerEnrollmentHttp } from './coordinator-owner-enrollment-http.ts';
export { runOwnerEnrollment } from './coordinator-owner-enrollment-client.ts';
export { COORDINATOR_OWNER_ENROLLMENT_AUDIT_SCHEMA_SQL } from './coordinator-owner-enrollment-commit.ts';
export { initTestSchema } from './test-utils.ts';
export { MemoryStore } from './store.ts';
export { fingerprintPublicKey } from './sync-fingerprint.ts';
export { syncOnce } from './sync-pass.ts';
export { createSyncApp } from '../../viewer-server/src/index.ts';
export { refreshTestScopeRows } from './scope-membership-cache-test-fixtures.ts';
export { confirmTestProjectSpaces } from './project-space-test-fixtures.ts';
export { loadReplicationOpsSince, filterReplicationOpsForSyncWithStatus, applyReplicationOps } from './sync-replication.ts';`,
			resolveDir: join(coreDir, "src"),
			sourcefile: "fake-only-two-device.ts",
		},
		bundle: true, write: false, platform: "node", format: "cjs", target: "node24",
		// Compile fixture-local defaults; runtime config/key paths are scoped and restored below.
		define: {
			// CJS has no import.meta; sync-discovery's createRequire needs a source URL.
			"import.meta.url": JSON.stringify(new URL("../../core/src/index.ts", import.meta.url).href),
			"import.meta.dirname": JSON.stringify(join(coreDir, "src")),
			"process.env.CODEMEM_EMBEDDING_DISABLED": '"1"',
			"process.env.CODEMEM_SYNC_KEY_STORE": '"file"',
		},
		plugins: [plaintextSyncWire, {
			name: "fixture-only-dependencies",
			setup(builder) {
				// Only terminal interaction is replaced. CLI config/local evidence, backend
				// actions, response validation and Commander parsing remain production code.
				builder.onResolve({ filter: /^@clack\/prompts$/ }, () => ({ path: "prompts", namespace: "terminal" }));
				builder.onLoad({ filter: /.*/, namespace: "terminal" }, () => ({
					contents: `export const promptControl = { answer: false, prompts: [], messages: [] };
export const confirm = async options => { promptControl.prompts.push(options); return promptControl.answer; };
export const isCancel = value => typeof value === 'symbol';
export const log = Object.fromEntries(['error', 'warn', 'message', 'success', 'info'].map(level => [level, message => promptControl.messages.push({level, message})]));`,
					loader: "js",
				}));
				builder.onResolve({ filter: /^@codemem\/core\/internal\/cloudflare-coordinator$/ }, () => ({
					path: join(coreDir, "src/internal/cloudflare-coordinator.ts"),
				}));
				builder.onResolve({ filter: /^@codemem\/core\/internal\/relay-runtime$/ }, () => ({
					path: join(coreDir, "src/internal/relay-runtime.ts"),
				}));
				builder.onResolve({ filter: /^vitest$/ }, () => ({ path: "vitest", namespace: "fixture" }));
				builder.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
					contents: "export const vi = { fn: f => f }; export const it = {}; export const expect = () => { throw new Error('Unexpected Vitest assertion'); }; export const onTestFinished = () => { throw new Error('Unexpected Vitest hook'); };",
					loader: "js",
				}));
				builder.onResolve({ filter: /^@codemem\/core$/ }, () => ({ path: join(coreDir, "src/index.ts") }));
				builder.onResolve({ filter: /^@codemem\/embeddings$/ }, () => ({
					path: fileURLToPath(new URL("../../embeddings/src/index.ts", import.meta.url)),
				}));
				builder.onResolve({ filter: /^@codemem\/memory-tools$/ }, () => ({
					path: fileURLToPath(new URL("../../memory-tools/src/index.ts", import.meta.url)),
				}));
				builder.onResolve({ filter: /^[^./]/ }, async ({ path, pluginData, resolveDir }) => {
					if (pluginData?.resolving) return;
					if (path.startsWith("node:")) return { path, external: true };
					const resolved = await builder.resolve(path, {
						kind: "import-statement", resolveDir: resolveDir || coreDir, pluginData: { resolving: true },
					});
					return { path: resolved.path, external: true, errors: resolved.errors };
				});
			},
		}],
	});
	const path = join(directory, "helpers.cjs");
	await writeFile(path, bundle.outputFiles[0].text);
	await writeFile(join(directory, "config.json"), "{}");
	return require(path);
}

function key() {
	const keys = generateKeyPairSync("ed25519");
	const raw = Buffer.from(keys.publicKey.export({ type: "spki", format: "der" })).subarray(-32);
	const wire = Buffer.alloc(51);
	wire.writeUInt32BE(11, 0);
	wire.write("ssh-ed25519", 4);
	wire.writeUInt32BE(32, 15);
	raw.copy(wire, 19);
	return {
		publicKey: `ssh-ed25519 ${wire.toString("base64")}`,
		privateKey: keys.privateKey.export({ type: "pkcs8", format: "pem" }),
		sign: message => sign(null, Buffer.from(message), keys.privateKey).toString("base64url"),
	};
}

async function device(h, directory, deviceId) {
	const keysDir = join(directory, deviceId);
	await mkdir(keysDir);
	const k = key();
	await writeFile(join(keysDir, "device.key"), k.privateKey, { mode: 0o600 });
	await writeFile(join(keysDir, "device.key.pub"), k.publicKey);
	const dbPath = join(keysDir, "memory.sqlite");
	const db = new Database(dbPath);
	h.initTestSchema(db);
	db.prepare("INSERT INTO sync_device(device_id,public_key,fingerprint,created_at) VALUES (?,?,?,?)")
		.run(deviceId, k.publicKey, h.fingerprintPublicKey(k.publicKey), new Date().toISOString());
	db.close();
	const store = new h.MemoryStore(dbPath, { keysDir, runtimeSigningKey: { deviceId, publicKey: k.publicKey } });
	// Embeddings are an external service, not part of this acceptance boundary.
	store.enqueueVectorWrite = () => {};
	return { deviceId, key: k, keysDir, dbPath, store };
}

async function coordinator(h, now) {
	const mf = new Miniflare(convertV4MiniflareOptions({
		modules: true,
		script: "export default { fetch() { return new Response(null, {status:404}); } };",
		compatibilityDate: "2026-03-28", compatibilityFlags: ["nodejs_compat"],
		d1Databases: { DB: "synthetic-two-device" }, cf: false, host: "127.0.0.1", port: 0,
		outboundService: () => { throw new Error("External network forbidden"); },
	}));
	const db = await mf.getD1Database("DB");
	for (const migration of migrations) await db.batch(migration.queries.map(sql => db.prepare(sql)));
	// The numbered chain includes the authority cutover and account management.
	await db.prepare(h.COORDINATOR_OWNER_ENROLLMENT_AUDIT_SCHEMA_SQL).run();
	const prepare = s => db.prepare(s.sql).bind(...s.values);
	return {
		db,
		dispose: () => mf.dispose(),
		store: new h.D1CoordinatorStore(db, { authClock: () => now }),
		backend: {
			first: s => prepare(s).first(),
			run: async s => (await prepare(s).run()).meta.changes,
			batch: async statements => { await db.batch(statements.map(prepare)); },
		},
		rows: async table => (await db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()).results,
	};
}

// Small native HTTP adapter for A's maintained signed/browser app. No new routes.
async function linkDispatcher(t, app) {
	const requests = [];
	const server = createServer(async (incoming, response) => {
		try {
			const chunks = [];
			for await (const chunk of incoming) chunks.push(chunk);
			const wire = { path: incoming.url, method: incoming.method, body: Buffer.concat(chunks).toString() };
			requests.push(wire);
			const result = await app.fetch(new Request(new URL(incoming.url, origin), {
				method: incoming.method, headers: incoming.headers,
				body: incoming.method === "GET" ? undefined : Buffer.concat(chunks),
			}));
			wire.status = result.status;
			if (incoming.url.startsWith("/v1/admin/")) wire.response = await result.clone().text();
			const headers = Object.fromEntries(result.headers);
			headers["set-cookie"] = result.headers.getSetCookie();
			response.writeHead(result.status, headers);
			response.end(Buffer.from(await result.arrayBuffer()));
		} catch { response.writeHead(500); response.end(); }
	});
	await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
	t.after(() => {
		server.closeAllConnections();
		return new Promise(resolve => server.close(resolve));
	});
	const base = `http://127.0.0.1:${server.address().port}`;
	const request = async (url, init = {}) => {
		const target = new URL(url);
		assert.equal(target.origin, origin);
		const result = await ownerHttpRequest(`${base}${target.pathname}${target.search}`, init);
		const headers = new Headers();
		for (const [name, values] of Object.entries(result.headers)) {
			for (const value of Array.isArray(values) ? values : [values]) headers.append(name, value);
		}
		return new Response(result.body || null, { status: result.status, headers });
	};
	return Object.assign(request, { nativeOrigin: base, requests });
}

function cookie(response) {
	const value = response.headers.getSetCookie().find(value => !value.includes("Max-Age=0"));
	assert.ok(value, "Original browser cookie missing");
	return value.split(";")[0];
}

async function fields(response, action) {
	assert.equal(response.status, 200);
	const html = await response.text();
	const markup = html.match(new RegExp(`<form[^>]+action="${action}"[^>]*>([\\s\\S]*?)</form>`))?.[1];
	assert.ok(markup, "Expected browser form missing");
	return new URLSearchParams([...markup.matchAll(/name="([a-z_]+)" value="([^"]+)"/g)].map(m => [m[1], m[2]]));
}

async function linkA(f) {
	const { h, remote, a, config, provider, now, t } = f;
	const review = h.review({ identityId: a.store.actorId, publicKey: a.key.publicKey, fingerprint: h.fingerprintPublicKey(a.key.publicKey),
		...(f.cliReview ? { attestationId: f.cliReview.attestation_id } : {}) });
	if (!f.cliReview) {
		await remote.store.createGroup(review.groupId, "Fake transport group");
		await remote.store.enrollDevice(review.groupId, { ...review, identityId: null });
		if (!f.deviceOwned) assert.equal((await remote.store.createAuthControllerAttestation(review)).kind, "created");
	}
	if (f.deviceOwned) {
		const session = a.store.startSession({ project: "existing-device-history" });
		a.store.remember(session, "discovery", "Existing memory", "Keep the current Identity and history.", 0.8);
		f.beforeLink = await deviceOwnedSnapshot(f);
		assert.equal(f.beforeLink.remote[0][0].identity_id, null);
	}
	const csrfKey = (await h.browserForm("unused", h.proof())).csrfKey;
	const auth = await h.createCoordinatorBrowserAuth(h.captureCoordinatorBrowserAuthOptions({
		config, csrfKey, oidcOptions: { fetch: provider.fetch },
	}), remote.store, h.createInMemoryRequestRateLimiter({ now: () => now }));
	assert.equal(auth.ok, true);
	const app = h.createCoordinatorApp({
		storeFactory: () => remote.store,
		runtime: { adminSecret: () => null, now: () => new Date(now).toISOString() },
		requestVerifier: input => h.verifySignature({ ...input, bodyBytes: Buffer.from(input.bodyBytes) }),
		browserAuth: { kind: "ready", auth: auth.auth, storeFactory: () => remote.store, clientKey: () => "fake-browser-a" },
	});
	const request = f.coordinatorRequest ?? await linkDispatcher(t, app);
	const readiness = await h.readCoordinatorAccountLinkStatus({
		dbPath: a.dbPath, keysDir: a.keysDir, coordinatorUrl: origin, groupId: review.groupId,
		identityId: a.store.actorId, fetch: request,
	});
	assert.equal(readiness.kind, "status");
	assert.equal(readiness.status.state, "unlinked");
	assert.equal(readiness.status.authority, f.deviceOwned ? "device_claim" : "controller_attestation");
	let browserDone;
	const result = await h.linkCoordinatorAccount({
		dbPath: a.dbPath, keysDir: a.keysDir, coordinatorUrl: origin, groupId: review.groupId,
		expectedIdentityId: readiness.status.identityId, expectedAuthority: readiness.status.authority,
		fetch: request,
		onBrowserStart: url => {
			browserDone = linkBrowser(request, provider, url);
			void browserDone.catch(() => {});
		},
	});
	f.browser = await browserDone;
	f.request = request;
	assert.equal(result.state, "finalized");
	assert.equal(result.identityId, review.identityId);
	const links = await remote.rows("coordinator_auth_account_links");
	assert.equal(links.length, 1);
	assert.equal(links[0].attempt_id, result.attemptId);
	assert.equal(links[0].subject, "fixture-subject");
	assert.equal(links[0].controller_attestation_id, f.deviceOwned ? null : review.attestationId);
	assert.equal((await remote.rows("coordinator_auth_link_audit_log")).length, 1);
	if (f.deviceOwned || f.cliReview) return result;
	assert.equal((await remote.store.issueIdentityGroupGrantFromControllerAttestation({
		coordinatorId: review.coordinatorId, attestationId: review.attestationId,
	})).kind, "created");
	return result;
}

async function linkBrowser(request, provider, url) {
	const page = await request(url);
	const binder = cookie(page);
	const started = await request(`${origin}/auth/link/start`, {
		method: "POST", headers: { origin, cookie: binder, "content-type": "application/x-www-form-urlencoded" },
		body: (await fields(page, "/auth/link/start")).toString(),
	});
	assert.equal(started.status, 200);
	const transactionCookie = cookie(started);
	const html = await started.text();
	const href = html.match(/href="(https:[^"]+\/authorize[^\"]+)"/)?.[1];
	assert.ok(href);
	const callback = provider.authorize(href.replaceAll("&amp;", "&"));
	const verified = await request(callback, { headers: { cookie: transactionCookie } });
	const confirmed = await request(`${origin}/auth/link/confirm`, {
		method: "POST", headers: { origin, cookie: transactionCookie, "content-type": "application/x-www-form-urlencoded" },
		body: (await fields(verified, "/auth/link/confirm")).toString(),
	});
	assert.equal(confirmed.status, 200);
	const hop = (await confirmed.text()).match(/href="(http:\/\/127\.0\.0\.1[^\"]+)"/)?.[1];
	assert.ok(hop);
	assert.equal((await ownerHttpRequest(hop.replaceAll("&amp;", "&"))).status, 200);
	return { transactionCookie };
}

async function fixture(t, { deviceOwned = false, bootstrapCli = false } = {}) {
	// Explicit reverse acquisition order: close servers/stores before removing files.
	const cleanup = [];
	t.after(async () => {
		const errors = [];
		for (const close of cleanup.reverse()) {
			try { await close(); } catch (error) { errors.push(error); }
		}
		if (errors.length) throw new AggregateError(errors, "Fixture cleanup failed");
	});
	t = { mock: t.mock, after: close => cleanup.push(close) };
	const now = Date.now();
	t.mock.method(Date, "now", () => now);
	let syncOrigin;
	let fakeProvider;
	t.mock.method(globalThis, "fetch", async (input, init) => {
		if (fakeProvider && new URL(input instanceof Request ? input.url : String(input)).origin === "https://accounts.google.com")
			return fakeProvider(input, init);
		if (!syncOrigin) throw new Error("External network forbidden");
		const request = new Request(input, init);
		assert.equal(new URL(request.url).origin, syncOrigin, "External network forbidden");
		const result = await ownerHttpRequest(request.url, {
			method: request.method, headers: Object.fromEntries(request.headers),
			body: Buffer.from(await request.arrayBuffer()),
		});
		return new Response(result.body || null, { status: result.status, headers: result.headers });
	});
	await mkdir(artifacts, { recursive: true });
	const directory = await mkdtemp(join(artifacts, "two-device-owner-"));
	const isolatedNames = ["CODEMEM_ACTOR_ID", "CODEMEM_DEVICE_ID", "CODEMEM_KEYS_DIR",
		"CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET", "CODEMEM_SYNC_COORDINATOR_URL", "CODEMEM_SYNC_COORDINATOR_TIMEOUT_S"];
	const environment = Object.fromEntries(["CODEMEM_CONFIG", ...isolatedNames].map(name => [name, process.env[name]]));
	process.env.CODEMEM_CONFIG = join(directory, "config.json");
	for (const name of isolatedNames) delete process.env[name];
	t.after(() => {
		for (const [name, value] of Object.entries(environment)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	});
	let a;
	let remote;
	t.after(async () => {
		a?.store.close();
		await remote?.dispose();
		await rm(directory, { recursive: true, force: true });
	});
	const h = await helpers(directory);
	const config = {
		enabled: true, coordinatorId: "coordinator-a", revision: "a".repeat(64),
		issuer: "https://accounts.google.com", clientId: h.PROVIDER.clientId,
		clientSecret: h.PROVIDER.clientSecret, redirectUri: `${origin}/auth/callback`,
	};
	const provider = h.oidcFixture({ issuer: config.issuer });
	provider.claims.picture = undefined;
	a = await device(h, directory, "device-a");
	remote = await coordinator(h, now);
	const f = { t, h, a, remote, config, provider, now, directory, deviceOwned,
		allowSyncOrigin: url => { syncOrigin = url; },
		allowProvider: request => { fakeProvider = request; } };
	if (!bootstrapCli) f.link = await linkA(f);
	return f;
}

async function ownerEffects(f) {
	return Promise.all(["coordinator_device_ownership_bindings", "coordinator_owner_enrollment_audit_log"].map(f.remote.rows));
}

async function provisionScope(f, device, peer) {
	const db = device.store.db;
	const timestamp = new Date(f.now).toISOString();
	// Explicit independent local policy, not an inference from the owner transport grant.
	// Only a coordinator scope can authorize a peer, so it carries retained proofs for both keys.
	db.prepare(`INSERT INTO replication_scopes(scope_id,label,kind,authority_type,coordinator_id,group_id,membership_epoch,status,created_at,updated_at)
		VALUES (?, 'Synthetic Project', 'team', 'coordinator', ?, 'group-a', 1, 'active', ?, ?)`)
		.run(scopeId, f.config.coordinatorId, timestamp, timestamp);
	for (const id of [device.deviceId, peer.deviceId]) {
		db.prepare(`INSERT INTO scope_memberships(scope_id,device_id,role,status,membership_epoch,updated_at)
			VALUES (?, ?, 'member', 'active', 1, ?)`).run(scopeId, id, timestamp);
	}
	db.prepare(`INSERT INTO sync_peers(peer_device_id,public_key,pinned_fingerprint,created_at)
		VALUES (?, ?, ?, ?)`).run(peer.deviceId, peer.key.publicKey, device.fingerprint(peer.key.publicKey), timestamp);
	await f.h.refreshTestScopeRows(db, {
		[device.deviceId]: device.key.publicKey,
		[peer.deviceId]: peer.key.publicKey,
	});
}

function capture(f) {
	const { a, h } = f;
	const session = a.store.startSession({
		cwd: "/synthetic/device-a/workspace", project: "synthetic-project",
		gitRemote: "https://example.test/synthetic.git", gitBranch: "synthetic-local-branch",
		user: "synthetic-user", toolVersion: "synthetic-test", metadata: { local_only: "synthetic-session-metadata", project_name_source: "chosen" },
	});
	a.store.db.prepare(`INSERT INTO project_scope_mappings(workspace_identity,project_pattern,scope_id,priority,source,created_at,updated_at)
		VALUES (?, ?, ?, 100, 'user', ?, ?)`).run("/synthetic/device-a/workspace", "/synthetic/device-a/workspace", scopeId, new Date(f.now).toISOString(), new Date(f.now).toISOString());
	const id = a.store.remember(session, "discovery", "Synthetic portable memory", "A captured this local fact.", 0.8,
		["synthetic"], { visibility: "shared", workspace_id: scopeId, workspace_kind: "shared", origin_source: "manual" });
	const memory = a.store.db.prepare("SELECT * FROM memory_items WHERE id = ?").get(id);
	assert.equal(memory.scope_id, scopeId);
	const [loaded] = h.loadReplicationOpsSince(a.store.db, null, 100);
	const ops = loaded.filter(op => op.entity_id === memory.import_key);
	assert.equal(ops.length, 1);
	return { memory, ops };
}

function replicate(f, ops) {
	const [allowed] = f.h.filterReplicationOpsForSyncWithStatus(f.a.store.db, ops, f.b.deviceId, { localDeviceId: f.a.deviceId });
	return f.h.applyReplicationOps(f.b.store.db, allowed, f.b.deviceId, f.b.store.scanner, {
		inboundScopeValidation: { peerDeviceId: f.a.deviceId, enabled: true }, keysDir: f.b.keysDir,
	});
}

async function syncServer(f) {
	const app = f.h.createSyncApp({ storeFactory: () => f.b.store });
	const requests = [];
	let url;
	const server = createServer(async (incoming, response) => {
		const previousKeysDir = process.env.CODEMEM_KEYS_DIR;
		process.env.CODEMEM_KEYS_DIR = f.b.keysDir;
		try {
			const chunks = [];
			for await (const chunk of incoming) chunks.push(chunk);
			const bytes = Buffer.concat(chunks);
			const headers = new Headers();
			for (let index = 0; index < incoming.rawHeaders.length; index += 2)
				headers.append(incoming.rawHeaders[index], incoming.rawHeaders[index + 1]);
			const target = new URL(incoming.url, url);
			assert.equal(target.origin, url);
			const wire = { method: incoming.method, path: target.pathname, headers, body: bytes.toString() };
			requests.push(wire);
			const result = await app.fetch(new Request(target, {
				method: incoming.method, headers,
				body: ["GET", "HEAD"].includes(incoming.method) ? undefined : bytes,
			}));
			wire.status = result.status;
			response.writeHead(result.status, Object.fromEntries(result.headers));
			response.end(Buffer.from(await result.arrayBuffer()));
		} catch { response.writeHead(500); response.end(); }
		finally {
			if (previousKeysDir === undefined) delete process.env.CODEMEM_KEYS_DIR;
			else process.env.CODEMEM_KEYS_DIR = previousKeysDir;
		}
	});
	f.t.after(() => {
		server.closeAllConnections();
		return new Promise(resolve => server.close(resolve));
	});
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	url = `http://127.0.0.1:${server.address().port}`;
	f.allowSyncOrigin(url);
	return { url, requests };
}

async function maintainedOwnerB(f, { expectAdmissionDenied = false, profileName = "owner-profile-b" } = {}) {
	const profileDir = join(f.directory, profileName);
	const http = await f.h.createCoordinatorOwnerEnrollmentHttp({ config: f.config, backend: f.remote.backend,
		oidcOptions: { fetch: f.provider.fetch }, clock: () => f.now });
	const request = await linkDispatcher(f.t, { fetch: r => http.handle(r, "owner-socket") });
	const openBrowser = async url => {
		// Reuse A's real finalized link transaction; it never grants owner authority.
		const inactive = f.browser.transactionCookie;
		const existing = [inactive, f.browser.sessionCookie].filter(Boolean).join("; ");
		const page = await request(url, { headers: { cookie: existing } });
		assert.equal(page.status, 200);
		assert.ok(page.headers.getSetCookie().every(value => value.startsWith("__Host-codemem-auth-start=")));
		const claimed = await request(`${origin}/auth/owner/start`, { method: "POST",
			headers: { origin, cookie: `${cookie(page)}; ${existing}`, "content-type": "application/x-www-form-urlencoded" },
			body: (await fields(page, "/auth/owner/start")).toString() });
		assert.equal(claimed.status, 303);
		const binder = cookie(claimed);
		const callback = await request(f.provider.authorize(claimed.headers.get("location")), { headers: { cookie: binder } });
		if (expectAdmissionDenied) {
			f.ownerCallbackStatus = callback.status;
			f.ownerCallbackBody = await callback.text();
			f.ownerCallbackCookies = callback.headers.getSetCookie();
			throw new Error("Owner admission denial observed");
		}
		const confirmed = await request(`${origin}/auth/owner/confirm`, { method: "POST",
			headers: { origin, cookie: binder, "content-type": "application/x-www-form-urlencoded" },
			body: (await fields(callback, "/auth/owner/confirm")).toString() });
		assert.equal(confirmed.status, 303);
		assert.equal((await ownerHttpRequest(confirmed.headers.get("location"), {
			headers: { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" },
		})).status, 200);
	};
	const previousConfig = process.env.CODEMEM_CONFIG;
	process.env.CODEMEM_CONFIG = join(profileDir, "config.json");
	try {
		const receipt = await f.h.runOwnerEnrollment({ profileDir, coordinatorUrl: origin, groupId: "group-a", fetch: request, openBrowser });
		const privateKey = await readFile(join(profileDir, "keys/device.key"), "utf8");
		const keysDir = join(profileDir, "keys");
		const store = new f.h.MemoryStore(join(profileDir, "mem.sqlite"), { keysDir });
		f.t.after(() => store.close());
		store.enqueueVectorWrite = () => {};
		const publicKey = (await readFile(join(keysDir, "device.key.pub"), "utf8")).trim();
		f.b = { store, keysDir, deviceId: store.deviceId,
			key: { publicKey } };
		assert.equal(await readFile(join(keysDir, "device.key"), "utf8"), privateKey);
		assert.equal(store.actorId, receipt.identityId);
		assert.equal(store.db.prepare("SELECT identity_id FROM identity_devices WHERE device_id=?").get(store.deviceId).identity_id, receipt.identityId);
		assert.equal(JSON.parse(await readFile(join(profileDir, "config.json"), "utf8")).actor_id, receipt.identityId);
		return receipt;
	} finally {
		if (previousConfig === undefined) delete process.env.CODEMEM_CONFIG;
		else process.env.CODEMEM_CONFIG = previousConfig;
	}
}

async function deviceOwnedSnapshot(f) {
	return {
		local: ["sync_device", "actors", "identity_devices", "sessions", "memory_items", "replication_ops", "scope_memberships"]
			.map(table => f.a.store.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()),
		keys: await Promise.all(["device.key", "device.key.pub"].map(name => readFile(join(f.a.keysDir, name), "utf8"))),
		remote: await Promise.all(["enrolled_devices", "coordinator_auth_controller_attestations", "coordinator_identity_group_grants",
			"coordinator_device_ownership_bindings", "coordinator_owner_enrollment_audit_log", "coordinator_scope_memberships",
			"coordinator_device_rebind_audit_log"].map(f.remote.rows)),
	};
}

async function deviceClaimLinkSnapshot(f) {
	// The immutable claim table is WITHOUT ROWID; this fixture's generic rows helper sorts by rowid.
	const claims = (await f.remote.db.prepare("SELECT * FROM coordinator_auth_device_claims").all()).results;
	assert.equal(claims.length, 1);
	const [claim] = claims;
	assert.equal(claim.attempt_id, f.link.attemptId);
	assert.equal(claim.coordinator_id, f.config.coordinatorId);
	assert.equal(claim.device_id, f.a.store.deviceId);
	assert.equal(claim.public_key, f.a.key.publicKey);
	assert.equal(claim.identity_id, f.a.store.actorId);
	const [binding] = await f.remote.rows("coordinator_device_ownership_bindings");
	const [audit] = await f.remote.rows("coordinator_device_rebind_audit_log");
	assert.match(binding.binding_id, /^[0-9a-f-]{36}$/);
	assert.match(audit.event_id, /^[0-9a-f-]{36}$/);
	const ownBinding = { device_id: claim.device_id, key_id: claim.key_id, identity_id: claim.identity_id,
		coordinator_id: claim.coordinator_id, binding_id: binding.binding_id, provenance: "owner_enrollment",
		source_ref: `device_claim:${claim.claim_id}`, bound_at: new Date(f.now).toISOString() };
	const ownAudit = { coordinator_id: claim.coordinator_id, event_id: audit.event_id,
		attempt_id: ownBinding.source_ref, action: "owner_device_rebound", binding_id: binding.binding_id,
		device_id: claim.device_id, previous_identity_id: claim.identity_id, target_identity_id: claim.identity_id,
		enrollment_count: 1, created_at_ms: f.now };
	return { ...f.beforeLink, remote: f.beforeLink.remote.map((rows, index) => {
		if (index === 0) return rows.map(row => row.device_id === claim.device_id
			? { ...row, identity_id: claim.identity_id } : row);
		if (index === 3) return [...rows, ownBinding];
		if (index === 6) return [...rows, ownAudit];
		return rows;
	}) };
}

async function bootstrapCliFixture(t) {
	const f = await fixture(t, { bootstrapCli: true });
	const { a, h, remote } = f;
	// Prerequisite, not remote enrollment CLI coverage: Worker discovery deployment
	// currently requires a manual D1 operator. Built-in enroll commands are SQLite-only.
	await remote.store.createGroup("group-a", "Synthetic transport group");
	await remote.store.enrollDevice("group-a", { deviceId: a.deviceId, publicKey: a.key.publicKey,
		fingerprint: h.fingerprintPublicKey(a.key.publicKey), identityId: null });
	const session = a.store.startSession({ project: "existing-a-history" });
	a.store.remember(session, "discovery", "Existing A memory", "Keep its actual author.", 0.8);
	const worker = h.createConfiguredCloudflareCoordinatorWorker();
	const { clientSecret, ...publicConfig } = f.config;
	const env = {
		COORDINATOR_DB: remote.db,
		CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET: "synthetic-bootstrap-secret",
		CODEMEM_COORDINATOR_BROWSER_AUTH_CONFIG: JSON.stringify({ ...publicConfig, ownerEnrollmentEnabled: true }),
		CODEMEM_COORDINATOR_OIDC_CLIENT_SECRET: clientSecret,
		CODEMEM_COORDINATOR_BROWSER_CSRF_KEY: "b".repeat(64),
	};
	f.coordinatorRequest = await linkDispatcher(f.t, {
		fetch: request => {
			request.headers.set("CF-Connecting-IP", "127.0.0.1");
			return worker.fetch(request, env);
		},
	});
	f.allowSyncOrigin(f.coordinatorRequest.nativeOrigin);
	f.allowProvider(f.provider.fetch);
	f.configPath = join(f.directory, "config.json");
	await writeFile(f.configPath, JSON.stringify({
		actor_id: a.store.actorId,
		sync_coordinator_url: f.coordinatorRequest.nativeOrigin,
		sync_coordinator_admin_secret: env.CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET,
	}));
	for (const stream of [process.stdin, process.stderr]) {
		const descriptor = Object.getOwnPropertyDescriptor(stream, "isTTY");
		Object.defineProperty(stream, "isTTY", { configurable: true, value: true });
		t.after(() => {
			if (descriptor) Object.defineProperty(stream, "isTTY", descriptor);
			else Reflect.deleteProperty(stream, "isTTY");
		});
	}
	const previousExitCode = process.exitCode;
	process.exitCode = undefined;
	t.after(() => { process.exitCode = previousExitCode; });
	f.review = extra => h.buildCoordinatorReviewDeviceOwnerCommand().parseAsync([
		"group-a", "--db-path", a.dbPath, "--config", f.configPath, ...extra,
	], { from: "user" });
	f.grant = (reference, extra = []) => h.buildCoordinatorGrantIdentityGroupCommand().parseAsync([
		reference, "--config", f.configPath, ...extra,
	], { from: "user" });
	return f;
}

test("CLI default-No and JSON previews never review an owner or issue a transport grant", async t => {
	// Arrange: actual A profile and explicit discovery seed, no review or grant.
	const f = await bootstrapCliFixture(t);
	const before = await deviceOwnedSnapshot(f);
	const output = [];
	t.mock.method(process.stdout, "write", value => { output.push(value); return true; });
	const reference = `controller-v1:${"c".repeat(64)}`;
	// Act: default No is represented by the terminal adapter's unmodified false answer.
	await f.review([]);
	await f.grant(reference);
	await f.review(["--json"]);
	await f.grant(reference, ["--json"]);
	// Assert: previews reach the Worker but neither commit nor grant transport runs.
	assert.equal(process.exitCode, undefined, JSON.stringify({ messages: f.h.promptControl.messages, requests: f.coordinatorRequest.requests }));
	assert.equal(f.h.promptControl.prompts.length, 2);
	assert.ok(f.h.promptControl.prompts.every(prompt => prompt.initialValue === false));
	assert.equal(f.coordinatorRequest.requests.length, 2);
	for (const request of f.coordinatorRequest.requests) {
		assert.equal(request.path, "/v1/admin/auth-controller-reviews");
		assert.equal(request.status, 200);
		assert.equal(JSON.parse(request.body).confirm_evidence_digest, undefined);
	}
	const [reviewPreview, grantPreview] = output.map(value => JSON.parse(value));
	assert.equal(reviewPreview.local.identity.identityId, f.a.store.actorId);
	assert.equal(reviewPreview.local.identity.source, "config");
	assert.equal(reviewPreview.unchanged, true);
	assert.equal(grantPreview.unchanged, true);
	assert.equal(grantPreview.eligibility_checked, false);
	assert.deepEqual(await deviceOwnedSnapshot(f), before);
});

/** The first admin request records the secret's address. Nothing else in the config may change. */
async function assertOnlySecretAddressRecorded(configPath, before) {
	const { sync_coordinator_admin_secret_bindings: records, ...rest } =
		JSON.parse(await readFile(configPath, "utf8"));
	assert.deepEqual(rest, JSON.parse(before));
	assert.deepEqual(records.map(record => record.url), [rest.sync_coordinator_url]);
}

test("CLI confirmed local-owner review hands its exact stored reference to explicit transport grant", async t => {
	// Arrange: A's real local Identity/key/history; no injected review Identity or authority.
	const f = await bootstrapCliFixture(t);
	const before = await deviceOwnedSnapshot(f);
	const configBefore = await readFile(f.configPath, "utf8");
	f.h.promptControl.answer = true;
	// Act: parse and execute the actual review command, with explicit prompt confirmation.
	await f.review([]);
	assert.equal(process.exitCode, undefined, JSON.stringify({ messages: f.h.promptControl.messages, requests: f.coordinatorRequest.requests }));
	const reviews = await f.remote.rows("coordinator_auth_controller_attestations");
	assert.equal(reviews.length, 1);
	const [stored] = reviews;
	const messages = f.h.promptControl.messages.map(entry => entry.message).join("\n");
	const reference = messages.match(/Controller attestation reference: (controller-v1:[a-f0-9]{64})/)?.[1];
	assert.ok(reference, messages);
	assert.equal(reference, stored.attestation_id);
	assert.equal(stored.identity_id, f.a.store.actorId);
	assert.equal(stored.device_id, f.a.deviceId);
	assert.equal(stored.public_key, f.a.key.publicKey);
	assert.deepEqual(await f.remote.rows("coordinator_identity_group_grants"), []);
	const reviewWires = f.coordinatorRequest.requests.map(request => JSON.parse(request.body));
	assert.equal(reviewWires.length, 2);
	assert.deepEqual(reviewWires[0], { group_id: "group-a", device_id: f.a.deviceId,
		identity_id: f.a.store.actorId, fingerprint: f.h.fingerprintPublicKey(f.a.key.publicKey) });
	assert.match(reviewWires[1].confirm_evidence_digest, /^[a-f0-9]{64}$/);
	assert.equal(reviewWires[1].confirm_evidence_digest,
		JSON.parse(f.coordinatorRequest.requests[0].response).evidence_digest);
	assert.deepEqual({ ...reviewWires[1], confirm_evidence_digest: undefined },
		{ ...reviewWires[0], confirm_evidence_digest: undefined });
	await f.grant(reference);
	// Assert: one exact-reference grant; server derives Identity/group, not CLI arguments.
	assert.equal(process.exitCode, undefined, JSON.stringify({ messages: f.h.promptControl.messages, requests: f.coordinatorRequest.requests }));
	const requests = f.coordinatorRequest.requests;
	assert.deepEqual(requests.map(request => [request.path, request.status]), [
		["/v1/admin/auth-controller-reviews", 200],
		["/v1/admin/auth-controller-reviews", 201],
		["/v1/admin/identity-group-grants", 200],
	]);
	assert.deepEqual(JSON.parse(requests[2].body), { attestation_id: reference });
	const grants = await f.remote.rows("coordinator_identity_group_grants");
	assert.equal(grants.length, 1);
	const [grant] = grants;
	assert.equal(grant.source_kind, "controller_attestation");
	assert.equal(grant.source_receipt_id, stored.review_receipt_id);
	assert.equal(grant.coordinator_id, stored.coordinator_id);
	assert.equal(grant.status, "active");
	assert.equal(grant.identity_id, f.a.store.actorId);
	assert.equal(grant.group_id, "group-a");
	assert.equal(f.h.promptControl.prompts.length, 2);
	assert.ok(f.h.promptControl.prompts.every(prompt => prompt.initialValue === false));
	const after = await deviceOwnedSnapshot(f);
	assert.deepEqual(after.local, before.local);
	assert.deepEqual(after.keys, before.keys);
	assert.deepEqual(after.remote[0], before.remote[0]);
	assert.deepEqual(after.remote.slice(3), before.remote.slice(3));
	await assertOnlySecretAddressRecorded(f.configPath, configBefore);
	for (const table of ["policy_team_memberships", "project_recipients", "scope_memberships"])
		assert.equal(f.a.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0);
	// Underlying maintained runtime coverage, not link-account/enroll-owner CLI coverage.
	f.cliReview = stored;
	f.link = await linkA(f);
	const authority = await f.remote.rows("coordinator_identity_group_grants");
	// Arrange/Act: a different Google subject cannot use A's Identity or reviewed grant.
	const linkedA = await deviceOwnedSnapshot(f);
	f.provider.claims.sub = "unknown-google-subject";
	await assert.rejects(maintainedOwnerB(f, { expectAdmissionDenied: true,
		profileName: "unknown-account-profile" }), /Owner pilot incomplete/);
	// Assert: no B adoption, enrollment, ownership, or changes to A's Identity/history.
	assert.equal(f.ownerCallbackStatus, 400);
	assert.equal(f.ownerCallbackBody, "Owner enrollment unavailable.");
	assert.equal(f.b, undefined);
	assert.deepEqual(await deviceOwnedSnapshot(f), linkedA);
	delete f.provider.claims.sub;
	const receipt = await maintainedOwnerB(f);
	assert.equal(receipt.identityId, f.a.store.actorId);
	assert.equal(f.b.store.actorId, f.a.store.actorId);
	assert.notEqual(f.b.key.publicKey, f.a.key.publicKey);
	assert.deepEqual(await f.remote.rows("coordinator_identity_group_grants"), authority);
	assert.deepEqual(await f.remote.rows("coordinator_scope_memberships"), []);
	for (const table of ["policy_team_memberships", "project_recipients", "scope_memberships"])
		assert.equal(f.b.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0);
	assert.deepEqual((await deviceOwnedSnapshot(f)).local, before.local);
	await assertOnlySecretAddressRecorded(f.configPath, configBefore);
	assert.ok(!f.h.promptControl.messages.some(({ message }) =>
		message.includes("synthetic-bootstrap-secret") || message.includes(f.a.key.publicKey)));
});

test("CLI explicit grant confirmation rejects a reference without a stored review", async t => {
	// Arrange: a syntactically valid reference is not authority for this coordinator.
	const f = await bootstrapCliFixture(t);
	const before = await deviceOwnedSnapshot(f);
	const reference = `controller-v1:${"c".repeat(64)}`;
	f.h.promptControl.answer = true;
	// Act: use the actual CLI and real HTTP, not a mocked backend denial.
	await f.grant(reference);
	// Assert: server rejects the reference; no review, grant, access or profile mutation.
	assert.equal(process.exitCode, 1);
	assert.equal(f.h.promptControl.prompts.length, 1);
	assert.equal(f.h.promptControl.prompts[0].initialValue, false);
	assert.equal(f.coordinatorRequest.requests.length, 1);
	const [request] = f.coordinatorRequest.requests;
	assert.equal(request.path, "/v1/admin/identity-group-grants");
	assert.equal(request.status, 409);
	assert.deepEqual(JSON.parse(request.body), { attestation_id: reference });
	assert.deepEqual(await deviceOwnedSnapshot(f), before);
});

test("fake-only device-owned Google link keeps the current Identity without owner admission", { timeout: 60000 }, async t => {
	// Arrange: active, legacy-unassigned A, existing local history, no review or admin credential.
	const logs = [];
	for (const method of ["log", "warn", "error"]) t.mock.method(console, method, (...args) => logs.push(args));
	const f = await fixture(t, { deviceOwned: true });
	// First claim completes only A's remote ownership. Local history/keys and grants stay exact.
	const linked = await deviceClaimLinkSnapshot(f);
	assert.deepEqual(await deviceOwnedSnapshot(f), linked);
	assert.deepEqual(await f.remote.rows("coordinator_owner_enrollment_attempts"), []);
	assert.equal(f.beforeLink.remote[0][0].enabled, 1);
	assert.equal(f.beforeLink.local[4].length, 1);
	for (const rows of f.beforeLink.remote.slice(1)) assert.deepEqual(rows, []);
	const attemptId = f.link.attemptId;
	const completionUrl = `${origin}/auth/link/complete?attempt_id=${attemptId}`;
	// Act: finish the actual browser completion form after the signed runtime finalize.
	assert.equal((await f.request(completionUrl)).status, 403);
	const page = await f.request(completionUrl, { headers: { cookie: f.browser.transactionCookie } });
	const body = (await fields(page, "/auth/link/complete")).toString();
	assert.equal((await f.request(`${origin}/auth/link/complete`, { method: "POST",
		headers: { origin, cookie: f.browser.transactionCookie, "content-type": "application/x-www-form-urlencoded" },
		body: body.replace(/csrf=[^&]*/, "csrf=invalid") })).status, 403);
	const completed = await f.request(`${origin}/auth/link/complete`, { method: "POST",
		headers: { origin, cookie: f.browser.transactionCookie, "content-type": "application/x-www-form-urlencoded" }, body });
	assert.equal(completed.status, 303);
	const sessionCookie = cookie(completed);
	f.browser.sessionCookie = sessionCookie;
	const profile = await f.request(completed.headers.get("location"), { headers: { cookie: sessionCookie } });
	const status = await f.h.readCoordinatorAccountLinkStatus({ dbPath: f.a.dbPath, keysDir: f.a.keysDir,
		coordinatorUrl: origin, groupId: "group-a", identityId: f.a.store.actorId, fetch: f.request });
	// Assert: real signed-JWS SDK verification, browser session and fresh V2 status agree on A.
	assert.equal(profile.status, 200);
	const profileHtml = await profile.text();
	assert.ok(profileHtml.includes(`<code>${f.a.store.actorId}</code>`));
	assert.match(profileHtml, /aria-label="Account profile"/);
	assert.match(profileHtml, /Signed in/);
	assert.equal(status.kind, "status");
	assert.equal(status.status.version, 2);
	assert.equal(status.status.state, "linked");
	assert.equal(status.status.authority, "device_claim");
	assert.equal(status.status.identityId, f.a.store.actorId);
	assert.equal(f.link.identityId, f.a.store.actorId);
	assert.deepEqual(Object.keys(f.link).sort(), ["attemptId", "coordinatorId", "identityId", "state"]);
	assert.ok(f.provider.requests.some(({ url }) => url.endsWith("/token")));
	assert.ok(f.provider.requests.some(({ url }) => url.endsWith("/jwks")));
	assert.deepEqual(await deviceOwnedSnapshot(f), linked);
	assert.deepEqual(await f.remote.rows("coordinator_owner_enrollment_attempts"), []);
	assert.equal((await f.remote.rows("coordinator_auth_sessions")).length, 1);
	assert.equal((await f.remote.rows("coordinator_auth_link_attempts"))[0].state, "session_redeemed");
	assert.equal((await f.remote.rows("coordinator_auth_account_links"))[0].authority_kind, "device_claim");
	// Arrange: independently reviewed Team grant from another device does not promote this Google link.
	const grantKey = key();
	const review = f.h.review({ deviceId: "grant-source-device", identityId: f.a.store.actorId,
		publicKey: grantKey.publicKey, fingerprint: f.h.fingerprintPublicKey(grantKey.publicKey) });
	await f.remote.store.enrollDevice(review.groupId, { ...review, identityId: null });
	assert.equal((await f.remote.store.createAuthControllerAttestation(review)).kind, "created");
	assert.equal((await f.remote.store.issueIdentityGroupGrantFromControllerAttestation({
		coordinatorId: review.coordinatorId, attestationId: review.attestationId })).kind, "created");
	const beforeOwner = await deviceOwnedSnapshot(f);
	const sessionsBeforeOwner = await f.remote.rows("coordinator_auth_sessions");
	// Act/Assert: maintained owner browser/client cannot enroll B with the device-claim account.
	await assert.rejects(maintainedOwnerB(f, { expectAdmissionDenied: true }), /Owner pilot incomplete/);
	assert.equal(f.ownerCallbackStatus, 400);
	assert.equal(f.ownerCallbackBody, "Owner enrollment unavailable.");
	assert.deepEqual(f.ownerCallbackCookies, []);
	assert.deepEqual(await f.remote.rows("coordinator_auth_sessions"), sessionsBeforeOwner);
	assert.equal((await f.request(completed.headers.get("location"), { headers: { cookie: sessionCookie } })).status, 200);
	assert.deepEqual(await deviceOwnedSnapshot(f), beforeOwner);
	assert.equal(f.b, undefined);
	assert.deepEqual(logs, [], "Private browser URLs, proofs and credentials never reach console logs");
});

test("fake-only A runtime link → maintained B owner client → separately scoped portable capture", { timeout: 60000 }, async t => {
	// Arrange: B does not exist until the maintained client creates its isolated profile.
	const f = await fixture(t);
	const authority = await Promise.all(["coordinator_auth_account_links", "coordinator_identity_group_grants", "coordinator_scope_memberships"].map(f.remote.rows));
	// Act: real browser forms, SDK and receiver create B from the verified receipt.
	const receipt = await maintainedOwnerB(f);
	// Assert: only the verified receipt adopts B; A identity is compared, never injected.
	assert.equal(receipt.kind, "finalized");
	assert.equal(receipt.identityId, f.a.store.actorId);
	assert.equal(receipt.identityId, f.link.identityId);
	assert.notEqual(f.a.key.publicKey, f.b.key.publicKey);
	const [bindings, audits] = await ownerEffects(f);
	assert.equal(bindings.length, 1);
	assert.equal(audits.length, 1);
	assert.equal(bindings[0].device_id, f.b.deviceId);
	assert.equal(bindings[0].identity_id, receipt.identityId);
	assert.equal(receipt.bindingId, bindings[0].binding_id);
	const enrollments = await f.remote.rows("enrolled_devices");
	assert.equal(enrollments.length, 2);
	const enrolledB = enrollments.find(row => row.device_id === f.b.deviceId);
	assert.equal(enrolledB?.identity_id, f.link.identityId);
	assert.equal(enrolledB?.public_key, f.b.key.publicKey);
	assert.equal(enrolledB?.group_id, enrollments.find(row => row.device_id === f.a.deviceId)?.group_id);
	assert.deepEqual(await Promise.all(["coordinator_auth_account_links", "coordinator_identity_group_grants", "coordinator_scope_memberships"].map(f.remote.rows)), authority);
	assert.equal(authority[2].length, 0);
	for (const d of [f.a, f.b]) assert.equal(d.store.db.prepare("SELECT COUNT(*) AS n FROM scope_memberships").get().n, 0);
	await scopedCaptureAcceptance(f);
	assert.ok(f.provider.requests.some(({ url }) => url.endsWith("/token")));
	assert.ok(f.provider.requests.some(({ url }) => url.endsWith("/jwks")));
	assert.ok(globalThis.fetch.mock.callCount() > 0, "syncOnce used the owned HTTP server");
});

async function scopedCaptureAcceptance(f) {
	// Arrange/Act: owner enrollment alone cannot authenticate signed A-to-B HTTP sync.
	const server = await syncServer(f);
	const denied = await f.h.syncOnce(f.a.store.db, f.b.deviceId, [server.url], {
		keysDir: f.a.keysDir, scanner: f.a.store.scanner,
	});
	// syncOnce refuses a missing local pin; separately prove the receiver denies signed HTTP.
	const statusUrl = `${server.url}/v1/status`;
	const response = await globalThis.fetch(statusUrl, { headers: f.h.buildDirectPeerAuthHeaders({
		deviceId: f.a.deviceId, recipientId: f.b.deviceId, method: "GET", url: statusUrl,
		bodyBytes: Buffer.alloc(0), keysDir: f.a.keysDir,
	}) });
	// Assert: owner enrollment is neither a local peer pin nor receiver-side trust.
	assert.equal(denied.ok, false);
	assert.equal(denied.failureCategory, "trust");
	assert.equal(response.status, 401);
	assert.ok(server.requests.some(request => request.status === 401 && request.headers.get("X-Opencode-Signature")));
	assert.equal(f.b.store.db.prepare("SELECT COUNT(*) AS n FROM memory_items").get().n, 0);
	// Arrange: explicitly provision local scope memberships and exact peer-key trust on A/B.
	for (const d of [f.a, f.b]) d.fingerprint = f.h.fingerprintPublicKey;
	await provisionScope(f, f.a, f.b);
	await provisionScope(f, f.b, f.a);
	const { memory, ops } = capture(f);
	// In-process preflight: revoked memberships deny even though B is owner-enrolled.
	f.a.store.db.prepare("UPDATE scope_memberships SET status='revoked' WHERE device_id=?").run(f.b.deviceId);
	assert.equal(replicate(f, ops).applied, 0);
	f.a.store.db.prepare("UPDATE scope_memberships SET status='active' WHERE device_id=?").run(f.b.deviceId);
	f.b.store.db.prepare("UPDATE scope_memberships SET status='revoked' WHERE device_id=?").run(f.b.deviceId);
	assert.equal(replicate(f, ops).applied, 0);
	assert.equal(f.b.store.db.prepare("SELECT COUNT(*) AS n FROM memory_items").get().n, 0);
	f.b.store.db.prepare("UPDATE scope_memberships SET status='active' WHERE device_id=?").run(f.b.deviceId);
	await assert.rejects(globalThis.fetch("https://example.test/not-owned"), /External network forbidden/);
	// Without a coordinator in the settings and the Project's record, this Space's content waits.
	const coordinatorUrl = "https://coordinator.example.test";
	// `syncOnce` is the sync from before 0.56, which group devices use only with the exchange off. The
	// exchange needs the encrypted channel, and this proof reads the requests in plaintext.
	await writeFile(join(f.directory, "config.json"), JSON.stringify({
		sync_coordinator_url: coordinatorUrl, sync_coordinator_groups: ["group-a"], sync_exchange: false,
	}));
	for (const d of [f.a, f.b]) {
		await f.h.confirmTestProjectSpaces(d.store.db, {
			coordinatorUrl, groupId: "group-a", records: { "synthetic-project": scopeId },
		});
	}
	const result = await f.h.syncOnce(f.a.store.db, f.b.deviceId, [server.url], {
		keysDir: f.a.keysDir, scanner: f.a.store.scanner,
	});
	// Assert: portable fields survive; local session context never crosses the replication wire.
	assert.equal(result.ok, true, JSON.stringify(result));
	assert.equal(result.opsOut, 1);
	const pushed = server.requests.filter(request => request.method === "POST" && request.path === "/v1/ops");
	assert.equal(pushed.length, 1);
	assert.equal(pushed[0].headers.get("X-Opencode-Device"), f.a.deviceId);
	assert.ok(pushed[0].headers.get("X-Opencode-Signature"));
	const received = f.b.store.db.prepare("SELECT * FROM memory_items WHERE import_key=?").get(memory.import_key);
	for (const field of ["kind", "title", "body_text", "confidence", "tags_text", "origin_device_id", "visibility", "workspace_id", "workspace_kind", "scope_id", "trust_state", "origin_source", "project", "import_key", "created_at", "updated_at", "rev"]) {
		assert.equal(received[field], memory[field], `Portable field ${field}`);
	}
	assert.ok(memory.dedup_key, "A has a local deduplication key");
	assert.doesNotMatch(pushed[0].body, /dedup_key/, "the key is not sent");
	assert.equal(received.dedup_key, memory.dedup_key, "B keys its own copy from the title");
	assert.equal(received.origin_device_id, f.a.deviceId);
	// B has no record yet that A is this person's device, so it stores no person for the memory.
	assert.equal(memory.actor_id, f.link.identityId);
	assert.deepEqual([received.actor_id, received.actor_display_name], [null, null]);
	const session = f.b.store.db.prepare("SELECT * FROM sessions WHERE id=?").get(received.session_id);
	assert.equal(session.cwd, null, "direct replication creates no copy of A's local directory");
	assert.equal(session.project, "synthetic-project");
	assert.equal(session.git_remote, null);
	assert.equal(session.git_branch, null);
	const wire = pushed[0].body;
	for (const local of ["/synthetic/device-a/workspace", "https://example.test/synthetic.git", "synthetic-local-branch", "synthetic-session-metadata", "synthetic-user"]) {
		assert.ok(!wire.includes(local));
		assert.ok(!JSON.stringify(session).includes(local));
	}
	assert.equal(replicate(f, ops).applied, 0, "In-process replay preflight remains idempotent");
	assert.equal(f.b.store.db.prepare("SELECT COUNT(*) AS n FROM memory_items").get().n, 1);
}
