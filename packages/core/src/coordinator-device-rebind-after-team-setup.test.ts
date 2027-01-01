import "./exchange-off-test-fixtures.js";
/**
 * Sign-in on a device that Team setup already recorded (ADR 0005 Section 8). It runs the
 * Viewer's status read, account operation and local Identity switch, the coordinator's
 * ceremony, and real sync passes, over made-up devices.
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createAccountContextReader } from "../../viewer-server/src/account/context.js";
import { createAccountLinkRegistry } from "../../viewer-server/src/account/link-registry.js";
import { createAccountRebindRunner } from "../../viewer-server/src/account/rebind.js";
import { readAccountStatus } from "../../viewer-server/src/account/status.js";
import {
	createRecipientPolicyReconcilerEffects,
	reconcileConfiguredCoordinatorEnrollment,
	syncProtocolRoutes,
} from "../../viewer-server/src/routes/sync.js";
import { storeRoster } from "./adopted-coordinator-test-fixture.js";
import { readRefusalExport } from "./adoption-refusal-export.js";
import {
	coordinatorCommitSpaceAudienceWithProjectsAction,
	coordinatorPreviewSpaceAudienceAction,
	coordinatorReadSpaceAudienceAction,
} from "./coordinator-access-edit-client.js";
import { seedConnectionOrder } from "./coordinator-account-schema-sqlite-test-fixtures.js";
import { createCoordinatorApp } from "./coordinator-api.js";
import type { CoordinatorAuthBrowserConfig } from "./coordinator-auth-browser-transaction-contract.js";
import { setupStore } from "./coordinator-auth-store-test-fixtures.js";
import { issueBrowserCookie } from "./coordinator-browser-credential.js";
import { importBrowserCsrfKey, issueBrowserCsrfToken } from "./coordinator-browser-csrf.js";
import { type DeviceKey, deviceKey } from "./coordinator-device-headless-link-test-fixtures.js";
import { createDeviceRebindCeremony } from "./coordinator-device-rebind-ceremony.js";
import { ed25519KeyId } from "./coordinator-ed25519-key-id.js";
import {
	coordinatorCommitGroupAdoptionAction,
	coordinatorPreviewGroupAdoptionAction,
} from "./coordinator-group-adoption-client.js";
import { manifest } from "./coordinator-legacy-completion-owner-proof-test-fixtures.js";
import { nativeBackend } from "./coordinator-owner-enrollment-start-test-fixtures.js";
import { readCoordinatorSyncConfig } from "./coordinator-sync-config.js";
import { updatePeerAddresses } from "./index.js";
import { refreshProjectSpaceCache } from "./project-space-cache.js";
import { PROJECT_NAME_SOURCE_METADATA_KEY } from "./project-space-filing.js";
import { reconcileRecipientPolicyProject } from "./recipient-policy-reconciler.js";
import { authorityId, refreshScopeMembershipCache } from "./scope-membership-cache.js";
import { MemoryStore } from "./store.js";
import { buildAuthHeaders, verifySignature } from "./sync-auth.js";
import { LOCAL_SYNC_FEATURES } from "./sync-capability.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import { syncOnce } from "./sync-pass.js";

// These passes cover who receives what, over the plaintext protocol.
vi.mock("./sync-transport-policy.js", async (original) => ({
	...(await original<typeof import("./sync-transport-policy.js")>()),
	DIRECT_NOISE_ACTIVE: false,
}));
vi.mock("@codemem/core/internal/relay-runtime", async (original) => ({
	...(await original<typeof import("@codemem/core/internal/relay-runtime")>()),
	DIRECT_NOISE_ACTIVE: false,
}));
vi.mock("@codemem/core", async () => import("./index.js"));

const COORDINATOR = "https://coordinator.example.test";
const PEER = "http://fixture-peer.test";
const GROUP = "group-a";
const SECRET = "synthetic-admin";
const NOW = "2026-10-01T00:00:00.000Z";
const PERSON = "person-signing-in";
const OTHER = "person-other";

const authConfig = {
	enabled: true,
	coordinatorId: COORDINATOR,
	issuer: "https://accounts.google.com",
	redirectUri: `${COORDINATOR}/auth/callback`,
	revision: "a".repeat(64),
	clientId: "test-client",
	clientSecret: "test-secret",
} as unknown as CoordinatorAuthBrowserConfig;

/** `recorded` is what Team setup saved for the device; `current` is the Identity it runs as. */
interface Device {
	current: string;
	recorded: string;
	decision: "included" | "excluded";
}
const ADMIN_DEVICE: Device = { current: PERSON, recorded: PERSON, decision: "included" };
/** Still runs as its own default Identity, so signing in switches it. */
const EXCLUDED_DEFAULT: Device = {
	current: "local:excluded-default",
	recorded: PERSON,
	decision: "excluded",
};
/** Already runs as the person's Identity, so signing in only records its ownership. */
const EXCLUDED_SAME: Device = { current: PERSON, recorded: PERSON, decision: "excluded" };
const LISTED: Device = { current: "local:listed", recorded: PERSON, decision: "included" };

type Devices = Record<string, Device>;
let dir: string;
let coordinator: ReturnType<typeof setupStore>;
let app: ReturnType<typeof createCoordinatorApp>;
const keys = new Map<string, DeviceKey>();
const stores = new Map<string, MemoryStore>();
const registries: ReturnType<typeof createAccountLinkRegistry>[] = [];
const key = (id: string) => keys.get(id) as DeviceKey;
const store = (id: string) => stores.get(id) as MemoryStore;
const keysDir = (id: string) => join(dir, `${id}-keys`);
const dbPath = (id: string) => join(dir, `${id}.sqlite`);
const configPath = (id: string) => join(dir, `${id}.json`);

function insert(db: MemoryStore["db"], table: string, row: Record<string, unknown>) {
	const columns = Object.keys(row);
	db.prepare(
		`INSERT INTO ${table} (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`,
	).run(...Object.values(row));
}

function asDevice(id: string) {
	vi.stubEnv("CODEMEM_KEYS_DIR", keysDir(id));
	vi.stubEnv("CODEMEM_CONFIG", configPath(id));
}

function openDevice(id: string, device: Device) {
	const made = deviceKey(id);
	keys.set(id, made);
	mkdirSync(keysDir(id), { recursive: true });
	writeFileSync(
		join(keysDir(id), "device.key"),
		made.privateKey.export({ type: "pkcs8", format: "pem" }),
		{ mode: 0o600 },
	);
	writeFileSync(join(keysDir(id), "device.key.pub"), made.publicKey, { mode: 0o600 });
	const configured = device.current.startsWith("local:") ? {} : { actor_id: device.current };
	writeFileSync(
		configPath(id),
		JSON.stringify({
			...configured,
			sync_coordinator_url: COORDINATOR,
			sync_coordinator_groups: [GROUP],
		}),
		{ mode: 0o600 },
	);
	asDevice(id);
	const seed = new MemoryStore(dbPath(id), { keysDir: keysDir(id) });
	seed.db.prepare("DELETE FROM sync_device").run();
	insert(seed.db, "sync_device", {
		device_id: id,
		public_key: made.publicKey,
		fingerprint: made.fingerprint,
		created_at: NOW,
	});
	seed.close();
	const opened = new MemoryStore(dbPath(id), { keysDir: keysDir(id) });
	expect(opened.actorId).toBe(device.current);
	// A device that has captured anything has its own actor record.
	opened.db
		.prepare(
			`INSERT OR IGNORE INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
			 VALUES (?, ?, 1, 'active', ?, ?)`,
		)
		.run(device.current, id, NOW, NOW);
	stores.set(id, opened);
}

async function recordOwnership(id: string, identityId: string) {
	insert(coordinator.db as never, "coordinator_device_ownership_bindings", {
		device_id: id,
		key_id: await ed25519KeyId(key(id).publicKey),
		identity_id: identityId,
		coordinator_id: COORDINATOR,
		binding_id: `${id}-record`,
		provenance: "owner_enrollment",
		source_ref: "fixture",
		bound_at: NOW,
	});
}

/** The person's Google account, linked from the admin device. */
function linkAccount() {
	coordinator.db
		.prepare(
			`INSERT INTO coordinator_auth_account_links (coordinator_id, link_id, issuer, subject, identity_id,
			 attempt_id, auth_config_revision, created_at_ms, authority_kind, device_claim_id)
			 VALUES (?, 'link-person', ?, 'subject-person', ?, 'link-attempt', ?, 1, 'device_claim', 'claim-person')`,
		)
		.run(COORDINATOR, authConfig.issuer, PERSON, authConfig.revision);
	seedConnectionOrder(coordinator.db, COORDINATOR);
}

/** The coordinator's copy of the completed Team setup, which puts the devices under review. */
function recordTeamSetup(devices: Devices) {
	const [first, ...rest] = Object.keys(devices).filter((id) => id !== "admin");
	const record = manifest({ cfg: authConfig } as never, PERSON, {
		deviceId: first,
		publicKey: key(first as string).publicKey,
		groupId: GROUP,
	});
	record.device_decisions = [first as string, ...rest].map((id) => ({
		device_id: id,
		key_fingerprint: fingerprintPublicKey(key(id).publicKey),
		enabled: true,
		identity_id: devices[id]?.recorded as string,
		decision: devices[id]?.decision as "included" | "excluded",
	}));
	coordinator.db
		.prepare(
			`INSERT INTO coordinator_legacy_team_completions
			 (group_id, candidate_ref, manifest_version, manifest_json, completed_at, created_at)
			 VALUES (?, ?, 1, ?, ?, ?)`,
		)
		.run(
			GROUP,
			record.candidate_ref,
			JSON.stringify(record),
			record.completed_at,
			record.completed_at,
		);
}

async function seed(devices: Devices) {
	coordinator = setupStore("SQLite");
	vi.spyOn(coordinator.store, "close").mockResolvedValue(undefined);
	app = createCoordinatorApp({
		storeFactory: () => coordinator.store,
		spaceCoordinatorId: COORDINATOR,
		runtime: { adminSecret: () => SECRET, now: () => new Date().toISOString() },
		requestVerifier: async (input) =>
			verifySignature({ ...input, bodyBytes: Buffer.from(input.bodyBytes) }),
		browserAuth: {
			kind: "ready",
			auth: { storeConfig: authConfig, register: () => {} },
			storeFactory: () => coordinator.store,
			clientKey: () => "client",
		},
	});
	vi.stubGlobal("fetch", async (url: string, init: RequestInit) => app.request(url, init));
	await coordinator.store.createGroup(GROUP);
	for (const [id, device] of Object.entries(devices)) {
		openDevice(id, device);
		await coordinator.store.enrollDevice(GROUP, { ...key(id), identityId: device.current });
	}
	await recordOwnership("admin", PERSON);
	linkAccount();
	recordTeamSetup(devices);
	asDevice("admin");
}

const statusOptions = (id: string) => ({
	readContext: createAccountContextReader({
		configPath: configPath(id),
		keysDir: keysDir(id),
		readConfig: () => JSON.parse(readFileSync(configPath(id), "utf8")),
		getProfile: () => ({ dbPath: dbPath(id), deviceId: id, identityId: store(id).actorId }),
	}),
});

async function readStatus(id: string, registry: ReturnType<typeof createAccountLinkRegistry>) {
	const view = await readAccountStatus(
		{ ...statusOptions(id), registry },
		GROUP,
		new AbortController().signal,
	);
	if ("error" in view) throw new Error(view.error);
	return view;
}

function navigate(destination: string) {
	if (!/^http:\/\/127\.0\.0\.1:\d+\//.test(destination)) throw new Error("nonlocal request");
	return new Promise<void>((resolve, reject) => {
		const req = httpRequest(destination, (response) => {
			response.resume();
			response.on("end", resolve);
		});
		req.on("error", reject);
		req.end();
	});
}

/**
 * The person signs in with Google as their own account and confirms. Returns the
 * confirmation the page showed, or null when the coordinator refused before it.
 */
async function signInWithGoogle(startUrl: string, subject: string) {
	const csrfKey = await importBrowserCsrfKey(new Uint8Array(32).fill(17));
	const random = () => randomBytes(32).toString("base64url");
	const material = { state: random(), nonce: random(), pkceVerifier: random() };
	const ceremony = createDeviceRebindCeremony({
		backend: nativeBackend(coordinator.db),
		config: authConfig,
		publicOrigin: COORDINATOR,
		csrfKey,
		limiter: { check: () => ({ allowed: true, retryAfterS: 0 }) },
		client: {
			createAuthorizationRequest: async () => ({
				authorizationUrl: "https://accounts.google.com/o/oauth2/auth?client_id=test-client",
				material,
			}),
			verifyCallback: async () => ({
				ok: true,
				account: { issuer: authConfig.issuer, subject },
				profile: {},
			}),
		},
		now: () => Date.now(),
	});
	const start = new URL(startUrl);
	const attemptId = start.searchParams.get("attempt_id") ?? "";
	const post = (cookie: string, fields: Record<string, string>) =>
		new Request(`${COORDINATOR}/auth/rebind`, {
			method: "POST",
			headers: {
				origin: COORDINATOR,
				cookie,
				"content-type": "application/x-www-form-urlencoded",
			},
			body: new URLSearchParams(fields),
		});
	const startCookie = await issueBrowserCookie("start");
	const csrf = await issueBrowserCsrfToken(csrfKey, startCookie.secret, "start", {
		publicOrigin: COORDINATOR,
		store: authConfig,
	});
	const claimed = await ceremony.claimBrowser(
		post(startCookie.setCookie.split(";")[0] ?? "", {
			csrf,
			attempt_id: attemptId,
			start_code: start.searchParams.get("start_code") ?? "",
		}),
		"client",
	);
	if (claimed?.kind !== "browser_claimed") throw new Error(JSON.stringify(claimed));
	const cookie = claimed.setCookies[0]?.split(";")[0] ?? "";
	const verified = await ceremony.verifyCallback(
		new Request(`${authConfig.redirectUri}?state=${material.state}&code=c`, {
			headers: { cookie },
		}),
	);
	if (verified?.kind === "refused" && verified.returnTo) {
		const { loopbackRedirect } = verified.returnTo;
		await navigate(`${loopbackRedirect}?attempt_id=${attemptId}&refused=${verified.reason}`);
		return null;
	}
	if (verified?.kind !== "verified") throw new Error(JSON.stringify(verified));
	const confirmed = await ceremony.confirm(
		post(cookie, { csrf: verified.csrf, attempt_id: attemptId }),
		"client",
		verified.confirmation.confirmationHash,
	);
	if (confirmed?.kind !== "confirmed") throw new Error(JSON.stringify(confirmed));
	const query = new URLSearchParams({
		attempt_id: attemptId,
		completion: confirmed.completionSecret,
		confirmation: verified.confirmation.confirmationHash,
	});
	await navigate(`${confirmed.loopbackRedirect}?${query}`);
	return verified.confirmation;
}

/** "Sign in with Google" on My Account, through to the operation's final state. */
async function signIn(id: string, { subject = "subject-person" } = {}) {
	asDevice(id);
	const registry = createAccountLinkRegistry({
		readContext: statusOptions(id).readContext,
		rebind: createAccountRebindRunner(store(id)),
	});
	registries.push(registry);
	const view = await readStatus(id, registry);
	expect(view).toMatchObject({ canSignIn: true, remote: { state: "review_required" } });
	const context = statusOptions(id).readContext(GROUP);
	if ("error" in context || !context.context) throw new Error("missing context");
	const started = registry.start({
		intent: "sign_in",
		context: context.context,
		expectedCoordinatorId: COORDINATOR,
		expectedAuthority: null,
	});
	if (!("operation" in started)) throw new Error(started.error);
	const { operationId } = started.operation;
	await vi.waitFor(() => {
		const operation = registry.get(operationId);
		expect(operation?.browserUrlAvailable || operation?.finishedAt).toBeTruthy();
	});
	const url = registry.browserUrl(operationId);
	const confirmation = url ? await signInWithGoogle(url, subject) : null;
	await vi.waitFor(() => expect(registry.get(operationId)?.finishedAt).not.toBeNull());
	asDevice("admin");
	return { confirmation, operation: registry.get(operationId) };
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "codemem-sign-in-after-setup-"));
	for (const [name, value] of Object.entries({
		CODEMEM_EMBEDDING_DISABLED: "1",
		CODEMEM_SYNC_KEY_STORE: "file",
		CODEMEM_ALLOW_INSECURE_COORDINATOR_HTTP: "1",
	}))
		vi.stubEnv(name, value);
	for (const name of [
		"CODEMEM_ACTOR_ID",
		"CODEMEM_DEVICE_ID",
		"CODEMEM_SYNC_COORDINATOR_URL",
		"CODEMEM_SYNC_COORDINATOR_GROUPS",
		"CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET",
	])
		vi.stubEnv(name, undefined);
});

afterEach(async () => {
	await Promise.all(registries.splice(0).map((registry) => registry.close()));
	for (const each of stores.values()) each.close();
	stores.clear();
	coordinator.db.close();
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(dir, { recursive: true, force: true });
});

// ---- Access after sign-in -------------------------------------------------

/** One Project shared with the excluding Team, one shared directly with the person. */
const PROJECTS = {
	team: { kind: "team", id: "team-setup" },
	direct: { kind: "identity", id: PERSON },
} as const;
type Project = keyof typeof PROJECTS;
const NAMES = Object.keys(PROJECTS) as Project[];
const repo = (name: Project) => `https://git.example.test/sign-in/${name}.git`;
const space = (name: Project) => `space-${name}`;
const SHARING: Devices = {
	admin: ADMIN_DEVICE,
	"excluded-default": EXCLUDED_DEFAULT,
	"excluded-same": EXCLUDED_SAME,
};
const EXCLUDED = ["excluded-default", "excluded-same"];
const meta = { migration_state: "user_managed", created_at: NOW, updated_at: NOW };

/** What the admin device saved when Team setup finished. */
function saveTeamSetup() {
	const db = store("admin").db;
	insert(db, "policy_teams", {
		...meta,
		team_id: "team-setup",
		display_name: "team-setup",
		status: "active",
		device_eligibility_mode: "reviewed_allowlist",
		provenance: "reviewed_team_candidate",
		revision: "1",
		idempotency_key: "team-setup",
	});
	insert(db, "policy_team_memberships", {
		...meta,
		team_id: "team-setup",
		identity_id: PERSON,
		role: "member",
		status: "reviewed_active",
		provenance: "user",
		revision: "1",
		idempotency_key: "team-setup-person",
	});
	insert(db, "legacy_team_setup_drafts", {
		attempt_id: "attempt-1",
		candidate_id: "candidate-1",
		coordinator_id: COORDINATOR,
		group_id: GROUP,
		state: "completed",
		display_name: "team-setup",
		roster_fingerprint: "r",
		projection_fingerprint: "p",
		completed_team_id: "team-setup",
		created_at: NOW,
		updated_at: NOW,
		completed_at: NOW,
	});
	for (const [id, device] of Object.entries(SHARING)) {
		insert(db, "identity_devices", {
			...meta,
			device_id: id,
			identity_id: device.recorded,
			display_name: id,
			status: "active",
			assignment_version: 0,
			provenance: "reviewed_team_setup",
			revision: "1",
			idempotency_key: `device-${id}`,
		});
		insert(db, "policy_team_device_decisions", {
			team_id: "team-setup",
			device_id: id,
			decision: device.decision,
			assignment_version: 0,
			provenance: "reviewed_team_setup",
			revision: "1",
			created_at: NOW,
			updated_at: NOW,
		});
		insert(db, "legacy_team_setup_draft_devices", {
			attempt_id: "attempt-1",
			device_id: id,
			device_ref: `ref-${id}`,
			key_fingerprint: key(id).fingerprint,
			display_name: id,
			enabled: 1,
			decision: device.decision,
			target_identity_id: device.recorded,
			updated_at: NOW,
		});
	}
	for (const name of NAMES)
		insert(db, "project_recipients", {
			...meta,
			canonical_project_identity: repo(name),
			recipient_kind: PROJECTS[name].kind,
			recipient_id: PROJECTS[name].id,
			status: "active",
			provenance: "user",
			policy_revision: "1",
			idempotency_key: `${name}-recipient`,
		});
}

async function announcePresence() {
	vi.setSystemTime(Date.now() + 2 * 60_000);
	const body = JSON.stringify({
		group_id: GROUP,
		addresses: [PEER],
		ttl_s: 86400,
		capabilities: { sync_capability: "scoped", sync_features: LOCAL_SYNC_FEATURES },
	});
	const url = `${COORDINATOR}/v1/presence`;
	for (const id of stores.keys()) {
		asDevice(id);
		const response = await fetch(url, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				...buildAuthHeaders({
					deviceId: id,
					method: "POST",
					url,
					bodyBytes: Buffer.from(body),
					keysDir: keysDir(id),
				}),
			},
			body,
		});
		expect(response.status).toBe(200);
	}
	asDevice("admin");
}

/** Each device's cached Space members and Project names, read from the coordinator. */
async function refreshCaches() {
	const authority = { coordinatorId: authorityId(COORDINATOR), groupId: GROUP };
	const records = NAMES.map((name) => ({
		project_name: repo(name),
		scope_id: space(name),
		approved_remotes: [] as string[],
		revision: 1,
	}));
	for (const id of stores.keys()) {
		const members = await refreshScopeMembershipCache(store(id).db, {
			coordinatorId: COORDINATOR,
			groupIds: [GROUP],
			now: new Date(),
			fetchers: {
				listScopes: async () => ({
					version: 1,
					items: await coordinator.store.listScopes({ groupId: GROUP }),
				}),
				getScopeSnapshot: async (groupId, scopeId) => {
					const auth = await coordinator.store.getScopeAuthorization({ groupId, scopeId });
					if (auth.kind !== "authorized") throw new Error(auth.error);
					return {
						authorization_version: 1,
						scope: auth.scope,
						items: auth.members.map((member) => ({
							membership: member.membership,
							enrollment: member.enrollment,
							key_id: member.keyId,
						})),
					};
				},
			},
		});
		expect(members.status).toBe("refreshed");
		const names = await refreshProjectSpaceCache(store(id).db, authority, async ({ nonce }) => ({
			version: 1,
			scope_ids: records.map((record) => record.scope_id),
			records,
			changes: [],
			complete: true,
			request_nonce: nonce,
		}));
		expect(names.status).toBe("refreshed");
	}
}

/** A group that already shares both Projects from Spaces, with direct pairings. */
async function shareProjects() {
	await seed(SHARING);
	await announcePresence();
	for (const id of EXCLUDED)
		for (const [a, b] of [
			["admin", id],
			[id, "admin"],
		] as const)
			updatePeerAddresses(store(a).db, b, [PEER], {
				pinnedFingerprint: fingerprintPublicKey(key(b).publicKey),
				publicKey: key(b).publicKey,
				replaceTrust: true,
			});
	saveTeamSetup();
	for (const name of NAMES)
		await coordinator.store.createScope({
			scopeId: space(name),
			label: name,
			kind: "managed_project",
			authorityType: "coordinator",
			coordinatorId: COORDINATOR,
			groupId: GROUP,
		});
	await refreshCaches();
	for (const id of stores.keys())
		for (const name of NAMES)
			store(id)
				.db.prepare(
					`INSERT INTO project_scope_mappings(workspace_identity, project_pattern, scope_id, priority,
					 source, created_at, updated_at) VALUES (?, ?, ?, 1000, 'fixture', ?, ?)`,
				)
				.run(repo(name), repo(name), space(name), NOW, NOW);
	await refreshCaches();
}

const config = () => ({
	...readCoordinatorSyncConfig(),
	syncEnabled: true,
	syncCoordinatorUrl: COORDINATOR,
	syncCoordinatorAdminSecret: SECRET,
	syncCoordinatorGroups: [GROUP],
});

/** The admin device's enrollment check, then its sharing job for each Project. */
async function runSharingJob() {
	asDevice("admin");
	await reconcileConfiguredCoordinatorEnrollment(store("admin"), { config: config() });
	const effects = createRecipientPolicyReconcilerEffects(store("admin"), {
		config: config(),
		now: () => new Date().toISOString(),
	});
	for (const name of NAMES) {
		let status = "";
		for (let round = 0; round < 3 && status !== "active"; round += 1) {
			vi.setSystemTime(Date.now() + 40 * 60_000);
			await announcePresence();
			await refreshCaches();
			const result = await reconcileRecipientPolicyProject(
				store("admin").db,
				{ canonicalProjectIdentity: repo(name), leaseOwner: "fixture" },
				effects,
			);
			status = result.status;
		}
	}
	await refreshCaches();
}

async function pass(from: string, to: string) {
	const peer = syncProtocolRoutes(() => store(to));
	await syncOnce(store(from).db, to, [PEER], {
		keysDir: keysDir(from),
		dbPath: dbPath(from),
		scanner: store(from).scanner,
		refreshAuthorization: false,
		requestExecutor: async (method, url, options) => {
			asDevice(to);
			const response = await peer.request(url, {
				method,
				headers: options?.headers,
				...(method === "GET" ? {} : { body: options?.bodyBytes ?? JSON.stringify(options?.body) }),
			});
			return [response.status, await response.json()];
		},
	});
}

/** The admin device writes one memory per Project, then every excluded device syncs with it. */
async function writeAndSync(phase: string) {
	asDevice("admin");
	const admin = store("admin");
	for (const name of NAMES) {
		const session = admin.startSession({
			cwd: "",
			project: repo(name),
			gitRemote: repo(name),
			metadata: { [PROJECT_NAME_SOURCE_METADATA_KEY]: "chosen" },
		});
		admin.remember(session, "discovery", `${name}:${phase}`, "Synthetic.", 0.8, [], {
			visibility: "shared",
		});
	}
	for (const id of EXCLUDED) {
		vi.setSystemTime(Date.now() + 40 * 60_000);
		await refreshCaches();
		asDevice(id);
		await pass(id, "admin");
		asDevice("admin");
		await pass("admin", id);
	}
}

const titles = (id: string) =>
	store(id).db.prepare("SELECT title FROM memory_items ORDER BY title").pluck().all() as string[];

function expectNothingFromTheExcludingTeam() {
	for (const id of EXCLUDED) expect(titles(id).filter((t) => t.startsWith("team:"))).toEqual([]);
}

async function signInBothExcludedDevices() {
	const switched = await signIn("excluded-default");
	expect(switched.operation).toMatchObject({ state: "succeeded", failure: null });
	expect(switched.confirmation).toMatchObject({
		currentIdentityId: EXCLUDED_DEFAULT.current,
		targetIdentityId: PERSON,
	});
	expect(store("excluded-default").actorId).toBe(PERSON);
	const bound = await signIn("excluded-same");
	expect(bound.operation).toMatchObject({ state: "succeeded", failure: null });
	for (const id of EXCLUDED)
		expect(
			coordinator.db
				.prepare(
					"SELECT identity_id FROM coordinator_device_ownership_bindings WHERE device_id = ?",
				)
				.pluck()
				.get(id),
		).toBe(PERSON);
}

it("gives a device that Team setup excluded nothing from that Team's Projects after sign-in", {
	timeout: 60_000,
}, async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	// Arrange
	await shareProjects();
	await runSharingJob();
	await writeAndSync("before");
	expectNothingFromTheExcludingTeam();
	// Act
	await signInBothExcludedDevices();
	await runSharingJob();
	await writeAndSync("after");
	// Assert: the direct share shows that sync reaches both devices.
	for (const id of EXCLUDED) expect(titles(id)).toContain("direct:after");
	expectNothingFromTheExcludingTeam();
});

it("keeps a Team setup exclusion in an adopted group after sign-in, sharing edits and all devices", {
	timeout: 60_000,
}, async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	// Arrange
	await shareProjects();
	await runSharingJob();
	coordinator.db
		.prepare("INSERT INTO coordinator_team_group_bindings VALUES (?, ?, 'then', 'admin')")
		.run("team-setup", GROUP);
	const target = {
		remoteUrl: COORDINATOR,
		adminSecret: SECRET,
		device: { deviceId: "admin", dbPath: dbPath("admin"), keysDir: keysDir("admin") },
	};
	const exported = readRefusalExport(store("admin").db, {
		coordinatorId: COORDINATOR,
		groupId: GROUP,
		scopeIds: NAMES.map(space),
		now: new Date().toISOString(),
	});
	const adoption = { groupId: GROUP, exports: [exported] };
	const { digest } = await coordinatorPreviewGroupAdoptionAction(target, adoption);
	await coordinatorCommitGroupAdoptionAction(target, { ...adoption, digest });
	await refreshCaches();
	// Act
	await signInBothExcludedDevices();
	for (const name of NAMES) {
		const at = { groupId: GROUP, scopeId: space(name) };
		const view = await coordinatorReadSpaceAudienceAction(target, at);
		const { kind, id } = PROJECTS[name];
		const added = kind === "team" ? { kind, teamId: id } : { kind, identityId: id };
		const edit = { ...at, revision: view.revision, entries: [...view.entries, added] };
		const planned = await coordinatorPreviewSpaceAudienceAction(target, edit);
		await coordinatorCommitSpaceAudienceWithProjectsAction(target, {
			...edit,
			digest: planned.digest,
			adminDevicesUpgraded: true,
			reviewedProjects: planned.projects ?? [],
		});
	}
	await refreshCaches();
	await writeAndSync("after-edit");
	for (const id of EXCLUDED) expect(titles(id)).toContain("direct:after-edit");
	expectNothingFromTheExcludingTeam();
	await storeRoster(
		{ target, db: coordinator.db as never },
		{ groupId: GROUP, teamId: "team-setup" },
		{ people: [PERSON] },
	);
	await refreshCaches();
	await writeAndSync("after-all-devices");
	// Assert
	for (const id of EXCLUDED) expect(titles(id)).toContain("direct:after-all-devices");
	expectNothingFromTheExcludingTeam();
});

// ---- Refusals -------------------------------------------------------------

/** Every table a sign-in may touch. */
const TABLES = [
	"enrolled_devices",
	"coordinator_device_ownership_bindings",
	"coordinator_identity_group_grants",
	"coordinator_auth_account_links",
	"coordinator_device_rebind_audit_log",
	"coordinator_scope_memberships",
];
const rows = () =>
	TABLES.map((table) => coordinator.db.prepare(`SELECT * FROM ${table}`).all() as unknown[]);

const REFUSALS: {
	name: string;
	failure: string;
	arrange: () => unknown;
	subject?: string;
}[] = [
	{
		name: "a device enrolled under a third Identity",
		failure: "sign_in_unavailable",
		arrange: () =>
			coordinator.db
				.prepare("UPDATE enrolled_devices SET identity_id = ? WHERE device_id = 'listed'")
				.run(OTHER),
	},
	{
		name: "a conflicting admin review",
		failure: "sign_in_not_confirmed",
		arrange: () => {
			const { publicKey, fingerprint } = key("listed");
			coordinator.db
				.prepare(
					`INSERT INTO coordinator_auth_controller_attestations (attestation_id, coordinator_id,
					 identity_id, group_id, device_id, public_key, fingerprint, revision, review_receipt_id,
					 evidence_digest, created_at) VALUES ('a1', ?, ?, ?, 'listed', ?, ?, 1, 'r', ?, ?)`,
				)
				.run(COORDINATOR, OTHER, GROUP, publicKey, fingerprint, "b".repeat(64), NOW);
		},
	},
	{
		name: "a current Identity with its own Google account",
		failure: "current_identity_linked",
		arrange: () =>
			coordinator.db
				.prepare(
					`INSERT INTO coordinator_auth_account_links (coordinator_id, link_id, issuer, subject,
					 identity_id, attempt_id, auth_config_revision, created_at_ms, authority_kind,
					 device_claim_id) VALUES (?, 'link-own', ?, 'subject-own', 'local:listed', 'own-attempt',
					 ?, 2, 'device_claim', 'claim-own')`,
				)
				.run(COORDINATOR, authConfig.issuer, authConfig.revision),
	},
];

it.each(REFUSALS)(
	"refuses sign-in on $name and changes nothing",
	async ({ arrange, failure, subject }) => {
		// Arrange
		await seed({ admin: ADMIN_DEVICE, listed: LISTED });
		await arrange();
		const before = rows();
		// Act
		const { operation } = await signIn("listed", { subject });
		// Assert
		expect(operation).toMatchObject({ state: "failed", failure });
		expect(rows()).toEqual(before);
		expect(store("listed").actorId).toBe(LISTED.current);
	},
);

it.each([
	{
		name: "a disabled enrollment",
		arrange: () =>
			coordinator.db
				.prepare("UPDATE enrolled_devices SET enabled = 0 WHERE device_id = 'listed'")
				.run(),
	},
	{
		name: "a revoked device",
		arrange: () => {
			const { publicKey, fingerprint } = key("listed");
			coordinator.db
				.prepare(
					`INSERT INTO coordinator_device_revocations (subject_kind, subject_value, revocation_id,
					 evidence_group_id, evidence_device_id, evidence_public_key, evidence_fingerprint,
					 created_at) VALUES ('device_id', 'listed', 'revocation-1', ?, 'listed', ?, ?, ?)`,
				)
				.run(GROUP, publicKey, fingerprint, NOW);
		},
	},
])("does not offer sign-in on $name", async ({ arrange }) => {
	// Arrange
	await seed({ admin: ADMIN_DEVICE, listed: LISTED });
	arrange();
	const before = rows();
	const registry = createAccountLinkRegistry({
		readContext: statusOptions("listed").readContext,
		rebind: createAccountRebindRunner(store("listed")),
	});
	registries.push(registry);
	// Act
	asDevice("listed");
	const view = await readStatus("listed", registry);
	// Assert
	expect(view.canSignIn).toBe(false);
	expect(rows()).toEqual(before);
});
