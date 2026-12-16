import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createBetterSqliteCoordinatorApp } from "./better-sqlite-coordinator-runtime.js";
import { BetterSqliteCoordinatorStore } from "./better-sqlite-coordinator-store.js";
import { MANAGED_TRANSFER_PERMISSION_PATH } from "./coordinator-managed-transfer-permission.js";
import {
	COORDINATOR,
	createFixtureTables,
	disposableApp,
	type FixtureSql,
	fixtureDevice,
	ROUTE,
	seedCommittedTransferWindow,
	seedFixture,
	seedWindow,
	storeAllowedTransferWindow,
} from "./coordinator-managed-transfer-test-fixture.js";
import { readCoordinatorSyncConfig } from "./coordinator-sync-config.js";
import {
	checkManagedTransferPermission,
	sendManagedTransferPermitCommand,
} from "./managed-transfer-permission.js";
import {
	type ManagedTransferContext,
	managedTransferRequestBody,
} from "./managed-transfer-permission-contract.js";
import { verifySignature } from "./sync-auth.js";
import { resolveKeyPaths } from "./sync-identity.js";

const url = `${COORDINATOR}${ROUTE}`;
const groupId = "managed-test-group";
const verify: Parameters<typeof disposableApp>[0]["verify"] = (input) =>
	verifySignature({ ...input, bodyBytes: Buffer.from(input.bodyBytes) });
let root: string;
let dbPath: string;
let store: BetterSqliteCoordinatorStore;
let sql: FixtureSql;
let context: ManagedTransferContext;
let endpoints: Record<"sender" | "receiver", Awaited<ReturnType<typeof fixtureDevice>>>;

beforeEach(async () => {
	const config = process.env.CODEMEM_CONFIG;
	if (!config) throw new Error("Missing isolated config.");
	expect(JSON.parse(readFileSync(config, "utf8"))).toEqual({});
	expect(readCoordinatorSyncConfig().syncCoordinatorUrl).toBe("");
	root = mkdtempSync(join(dirname(config), "transfer-authority-"));
	dbPath = join(root, "coordinator.sqlite");
	store = new BetterSqliteCoordinatorStore(dbPath);
	sql = {
		run: async (text, ...bind) => {
			store.db.prepare(text).run(...bind);
		},
		first: async (text, ...bind) =>
			(store.db.prepare(text).get(...bind) as Record<string, unknown> | undefined) ?? null,
	};
	endpoints = {
		sender: await fixtureDevice("device-sender"),
		receiver: await fixtureDevice("device-receiver"),
	};
	await createFixtureTables(sql);
	context = await seedFixture(sql, store, {
		groupId,
		sender: endpoints.sender.device,
		receiver: endpoints.receiver.device,
	});
});

afterEach(async () => {
	await store?.close();
	if (root) rmSync(root, { recursive: true, force: true });
});

function appWith(overrides: Partial<Parameters<typeof disposableApp>[0]> = {}) {
	return disposableApp({
		storeFactory: () => new BetterSqliteCoordinatorStore(dbPath),
		sql,
		verify,
		...overrides,
	});
}

function signed(
	body: string,
	options: { timestamp?: string; signer?: "sender" | "receiver"; target?: string } = {},
) {
	const signer = endpoints[options.signer ?? "sender"];
	const target = options.target ?? url;
	const headers = signer.sign({
		method: "POST",
		url: target,
		deviceId: signer.device.deviceId,
		bodyBytes: Buffer.from(body),
		timestamp: options.timestamp,
	});
	return new Request(target, {
		method: "POST",
		body,
		headers: { ...headers, "Content-Type": "application/json" },
	});
}

function query(
	app: ReturnType<typeof appWith>,
	role: "sender" | "receiver",
	window = context,
	fetch?: typeof globalThis.fetch,
) {
	const endpoint = endpoints[role];
	const [privatePath, publicPath] = resolveKeyPaths(root);
	writeFileSync(privatePath, endpoint.privateKey.export({ format: "pem", type: "pkcs8" }), {
		mode: 0o600,
	});
	writeFileSync(publicPath, endpoint.device.publicKey);
	return checkManagedTransferPermission({
		config: {
			syncCoordinatorUrl: COORDINATOR,
			syncCoordinatorGroups: [groupId],
			syncCoordinatorTimeoutS: 3,
		},
		device: endpoint.device,
		keysDir: root,
		requester: role,
		context: window,
		endpointPath: ROUTE,
		readRevisionFloor: () => 9,
		fetch: fetch ?? (async (input, init) => app.fetch(new Request(input, init))),
	});
}

it("both enrolled verifier endpoints receive allow for their own signed reads of snapshot and ops windows", async () => {
	const onRead = vi.fn();
	const app = appWith({ onRead });
	const ops: ManagedTransferContext = {
		...context,
		path: "channel",
		requestHash: "b".repeat(64),
		window: { kind: "operations", afterCursor: "time-a|op-a", throughCursor: "time-b|op-b" },
	};
	await seedWindow(sql, ops);
	for (const window of [context, ops]) {
		expect(await query(app, "sender", window)).toBe("allow");
		expect(await query(app, "receiver", window)).toBe("allow");
	}
	expect(onRead).toHaveBeenCalledTimes(4);
});

it("returns an explicit stored deny to both endpoints", async () => {
	await sql.run("UPDATE fixture_managed_window SET decision = 'deny'");
	const app = appWith();
	expect(await query(app, "sender")).toBe("deny");
	expect(await query(app, "receiver")).toBe("deny");
});

it("returns only the decision, exact signed request digest, nonce and revisions", async () => {
	const body = managedTransferRequestBody(context, "sender");
	const request = signed(body);
	const response = await appWith().fetch(request);
	expect(response.status).toBe(200);
	expect(response.headers.get("Cache-Control")).toBe("no-store");
	expect(await response.json()).toEqual({
		version: 1,
		decision: "allow",
		authorityRevision: 9,
		membershipEpoch: 7,
		requestNonce: request.headers.get("X-Opencode-Nonce"),
		requestDigest: createHash("sha256").update(body).digest("hex"),
	});
});

const acquire = { action: "acquire", permitId: "a".repeat(32) } as const;
const complete = { ...acquire, action: "complete" } as const;

it("mounts signed SQLite permits only on opt-in and refuses a same-connection temporary trigger", async () => {
	await seedCommittedTransferWindow(sql, context);
	const body = managedTransferRequestBody(context, "sender", acquire);
	const target = `${COORDINATOR}${MANAGED_TRANSFER_PERMISSION_PATH}`;
	const runtime = { adminSecret: () => null, now: () => new Date().toISOString() };
	const disabled = createBetterSqliteCoordinatorApp({ dbPath, runtime });
	expect((await disabled.fetch(signed(body, { target }))).status).toBe(404);
	const app = createBetterSqliteCoordinatorApp({
		dbPath,
		runtime,
		managedTransfers: { enabled: true, coordinatorId: COORDINATOR },
	});
	const request = { ...context, version: 1, requester: "sender", permit: acquire } as const;
	store.db.exec(`CREATE TEMP TRIGGER fixture_window_temp AFTER UPDATE
		ON main.coordinator_managed_transfer_windows BEGIN SELECT 1; END;`);
	expect(await store.readCommittedManagedTransferPermission(request)).toBeNull();
	expect(await store.applyManagedTransferPermit(request)).toBe(false);
	store.db.exec("DROP TRIGGER fixture_window_temp");

	const signedAcquire = signed(body, { target });
	const replay = signedAcquire.clone();
	const response = await app.fetch(signedAcquire);
	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({ decision: "allow" });
	expect((await app.fetch(replay)).status).toBe(401);
	expect((await app.fetch(signed(body, { target }))).status).toBe(503);
	const completion = managedTransferRequestBody(context, "sender", complete);
	expect((await app.fetch(signed(completion, { target }))).status).toBe(200);
	expect((await app.fetch(signed(completion, { target }))).status).toBe(503);
});

it.each(["http://coordinator.example.test", `${COORDINATOR}/`, `${COORDINATOR}?debug=1`])(
	"rejects a noncanonical managed transfer coordinator ID: %s",
	(coordinatorId) => {
		expect(() =>
			createBetterSqliteCoordinatorApp({
				dbPath,
				managedTransfers: { enabled: true, coordinatorId },
			}),
		).toThrow("Invalid managed transfer coordinator ID.");
	},
);

it("uses the signed client for exact snapshot pages and incremental windows on SQLite", async () => {
	await seedCommittedTransferWindow(sql, context);
	const next: ManagedTransferContext = {
		...context,
		requestHash: "b".repeat(64),
		window: { kind: "snapshot", snapshotId: "snapshot-a", pageToken: "next-page" },
	};
	const ops: ManagedTransferContext = {
		...context,
		requestHash: "c".repeat(64),
		window: { kind: "operations", afterCursor: null, throughCursor: "end" },
	};
	await storeAllowedTransferWindow(sql, next);
	await storeAllowedTransferWindow(sql, ops);
	const app = createBetterSqliteCoordinatorApp({
		dbPath,
		runtime: { adminSecret: () => null, now: () => new Date().toISOString() },
		managedTransfers: { enabled: true, coordinatorId: COORDINATOR },
	});
	for (const [index, window] of [context, next, ops].entries()) {
		const client = {
			config: {
				syncCoordinatorUrl: COORDINATOR,
				syncCoordinatorGroups: [groupId],
				syncCoordinatorTimeoutS: 3,
			},
			endpointPath: MANAGED_TRANSFER_PERMISSION_PATH,
			context: window,
			requester: "receiver" as const,
			device: endpoints.receiver.device,
			sign: endpoints.receiver.sign,
			readRevisionFloor: () => context.authorityRevision,
			fetch: (input: RequestInfo | URL, init?: RequestInit) => app.fetch(new Request(input, init)),
		};
		const permitId = String(index + 1).repeat(32);
		expect(await sendManagedTransferPermitCommand(client, { action: "acquire", permitId })).toBe(
			true,
		);
		expect(await sendManagedTransferPermitCommand(client, { action: "complete", permitId })).toBe(
			true,
		);
	}
	expect(
		await sql.first(
			"SELECT count(*) AS permits, sum(completed) AS completed FROM coordinator_managed_transfer_permits",
		),
	).toEqual({ permits: 3, completed: 3 });
});

it("binds permit acquisition to the authenticated role and the full signed body", async () => {
	const applyPermit = vi.fn().mockResolvedValue(true);
	const app = appWith({ applyPermit });
	const body = managedTransferRequestBody(context, "receiver", acquire);
	expect((await app.fetch(signed(body))).status).toBe(503);
	const request = signed(body, { signer: "receiver" });
	const tampered = new Request(url, {
		method: "POST",
		headers: request.headers,
		body: managedTransferRequestBody(context, "receiver", complete),
	});
	expect((await app.fetch(tampered)).status).toBe(401);
	expect(applyPermit).not.toHaveBeenCalled();
	const response = await app.fetch(request);
	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({
		decision: "allow",
		requestNonce: request.headers.get("X-Opencode-Nonce"),
		requestDigest: createHash("sha256").update(body).digest("hex"),
	});
	expect(applyPermit.mock.calls.map(([, request]) => request)).toEqual([JSON.parse(body)]);
});

it("withholds allow when permit control is absent or refuses acquisition", async () => {
	const body = managedTransferRequestBody(context, "sender", acquire);
	expect((await appWith().fetch(signed(body))).status).toBe(503);
	const applyPermit = vi.fn().mockResolvedValue(false);
	expect((await appWith({ applyPermit }).fetch(signed(body))).status).toBe(503);
	expect(applyPermit).toHaveBeenCalledTimes(1);
});

it("returns stored denial without dispatching acquisition", async () => {
	await sql.run("UPDATE fixture_managed_window SET decision = 'deny'");
	const applyPermit = vi.fn().mockResolvedValue(true);
	const body = managedTransferRequestBody(context, "sender", acquire);
	const response = await appWith({ applyPermit }).fetch(signed(body));
	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({ decision: "deny" });
	expect(applyPermit).not.toHaveBeenCalled();
});

it("forwards exact completion only after authenticating the permit holder", async () => {
	const onRead = vi.fn();
	const applyPermit = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
	const app = appWith({ onRead, applyPermit });
	const body = managedTransferRequestBody(context, "sender", complete);
	expect((await app.fetch(signed(body, { signer: "receiver" }))).status).toBe(503);
	expect(applyPermit).not.toHaveBeenCalled();
	expect((await appWith().fetch(signed(body))).status).toBe(503);
	expect((await app.fetch(signed(body))).status).toBe(503);
	const request = signed(body);
	const response = await app.fetch(request);
	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({
		decision: "allow",
		authorityRevision: context.authorityRevision,
		membershipEpoch: context.membershipEpoch,
		requestNonce: request.headers.get("X-Opencode-Nonce"),
		requestDigest: createHash("sha256").update(body).digest("hex"),
	});
	expect(applyPermit.mock.calls.map(([, request]) => request)).toEqual([
		JSON.parse(body),
		JSON.parse(body),
	]);
	expect(onRead).not.toHaveBeenCalled();
});

it("rejects noncanonical permit commands before reading or changing authority", async () => {
	const onRead = vi.fn();
	const applyPermit = vi.fn();
	const app = appWith({ onRead, applyPermit });
	const canonical = managedTransferRequestBody(context, "sender", acquire);
	for (const body of [
		canonical.replace('"acquire"', '"other"'),
		canonical.replace(acquire.permitId, "short"),
		canonical.replace('"action":', '"action":"complete","action":'),
	]) {
		expect((await app.fetch(signed(body))).status).toBe(400);
	}
	expect(onRead).not.toHaveBeenCalled();
	expect(applyPermit).not.toHaveBeenCalled();
});

it.each([
	["unknown scope", "DELETE FROM coordinator_scopes"],
	["legacy scope", "DELETE FROM fixture_managed_scope"],
	["missing permission", "DELETE FROM fixture_managed_window"],
	["incomplete evidence", "UPDATE fixture_managed_scope SET evidence_complete = 0"],
	["stale permission revision", "UPDATE fixture_managed_scope SET revision = 10"],
	[
		"different current authority revision",
		"UPDATE fixture_managed_scope SET revision = 10; UPDATE fixture_managed_window SET revision = 10",
	],
	["stale membership epoch", "UPDATE coordinator_scopes SET membership_epoch = 8"],
	["stale permission binding", "UPDATE fixture_managed_window SET receiver_binding_id = 'stale'"],
	[
		"conflicting receiver ownership",
		"UPDATE enrolled_devices SET identity_id = 'unbound' WHERE device_id = 'device-receiver'",
	],
	[
		"disabled receiver",
		"UPDATE enrolled_devices SET enabled = 0 WHERE device_id = 'device-receiver'",
	],
	[
		"stale receiver membership",
		"UPDATE coordinator_scope_memberships SET membership_epoch = 6 WHERE device_id = 'device-receiver'",
	],
])("fails closed on %s", async (_, change) => {
	store.db.exec(change);
	expect(await query(appWith(), "sender")).toBe("unavailable");
});

it.each([
	["scope", { scopeId: "other" }],
	["hash", { requestHash: "c".repeat(64) }],
	["path", { path: "channel" }],
	["page", { window: { kind: "snapshot", snapshotId: "snapshot-a", pageToken: "page-2" } }],
	["epoch", { membershipEpoch: 8 }],
	["revision", { authorityRevision: 10 }],
] satisfies [string, Partial<ManagedTransferContext>][])(
	"refuses a valid signature for a different %s",
	async (_, change) => {
		expect(await query(appWith(), "sender", { ...context, ...change })).toBe("unavailable");
	},
);

it("rejects the caller signing as the other endpoint before the authority read", async () => {
	const onRead = vi.fn();
	const response = await appWith({ onRead }).fetch(
		signed(managedTransferRequestBody(context, "receiver")),
	);
	expect(response.status).toBe(503);
	expect(onRead).not.toHaveBeenCalled();
});

it("rejects a valid signature for a group the signer never joined or another coordinator", async () => {
	const onRead = vi.fn();
	const app = appWith({ onRead });
	const otherGroup = managedTransferRequestBody({ ...context, groupId: "other-group" }, "sender");
	const otherAuthority = managedTransferRequestBody(
		{ ...context, coordinatorId: "https://other.example.test" },
		"sender",
	);
	expect((await app.fetch(signed(otherGroup))).status).toBe(401);
	expect((await app.fetch(signed(otherAuthority))).status).toBe(400);
	expect(onRead).not.toHaveBeenCalled();
});

it("rejects an exact request signed with an obsolete binding ID", async () => {
	const stale = { ...context, sender: { ...context.sender, bindingId: "obsolete" } };
	expect(await query(appWith(), "sender", stale)).toBe("unavailable");
});

it("refuses an enrollment with no ownership binding despite a matching membership", async () => {
	const sender = await fixtureDevice("sender-no-binding");
	const receiver = await fixtureDevice("receiver-no-binding");
	const incomplete = await seedFixture(sql, store, {
		groupId: "no-binding-group",
		sender: sender.device,
		receiver: receiver.device,
		omitReceiverOwnership: true,
	});
	const body = managedTransferRequestBody(incomplete, "sender");
	const headers = sender.sign({
		method: "POST",
		url,
		deviceId: sender.device.deviceId,
		bodyBytes: Buffer.from(body),
	});
	const response = await appWith().fetch(
		new Request(url, {
			method: "POST",
			body,
			headers: { ...headers, "Content-Type": "application/json" },
		}),
	);
	expect(response.status).toBe(503);
});

it("rejects a receiver key revocation committed after signature admission and before the snapshot read", async () => {
	const receiver = endpoints.receiver.device;
	const app = appWith({
		onRead: () =>
			store.db
				.prepare(`INSERT INTO coordinator_device_revocations
			(subject_kind, subject_value, revocation_id, evidence_group_id, evidence_device_id,
			evidence_public_key, evidence_fingerprint, created_at)
			VALUES ('ed25519_key', ?, 'revoke-test', ?, ?, ?, ?, ?)`)
				.run(
					receiver.keyId,
					groupId,
					receiver.deviceId,
					receiver.publicKey,
					receiver.fingerprint,
					new Date().toISOString(),
				),
	});
	expect(await query(app, "sender")).toBe("unavailable");
});

it("rejects a byte-for-byte replay even with a new instance of the mounted app", async () => {
	const request = signed(managedTransferRequestBody(context, "sender"));
	const replay = request.clone();
	expect((await appWith().fetch(request)).status).toBe(200);
	const response = await appWith().fetch(replay);
	expect(response.status).toBe(401);
	expect(await response.json()).toEqual({ error: "nonce_replay" });
});

it("rejects an expired request timestamp without reading authority", async () => {
	const onRead = vi.fn();
	const response = await appWith({ onRead }).fetch(
		signed(managedTransferRequestBody(context, "sender"), { timestamp: "1" }),
	);
	expect(response.status).toBe(401);
	expect(onRead).not.toHaveBeenCalled();
});

it("rejects a changed body before reading authority", async () => {
	const onRead = vi.fn();
	const original = signed(managedTransferRequestBody(context, "sender"));
	const tampered = new Request(url, {
		method: "POST",
		headers: original.headers,
		body: managedTransferRequestBody({ ...context, requestHash: "b".repeat(64) }, "sender"),
	});
	expect((await appWith({ onRead }).fetch(tampered)).status).toBe(401);
	expect(onRead).not.toHaveBeenCalled();
});

it.each([
	["extra field", (body: string) => `{"extra":1,${body.slice(1)}`, 400],
	["duplicate field", (body: string) => `{"version":1,${body.slice(1)}`, 400],
	["oversized body", (body: string) => body + " ".repeat(16_384), 413],
] as const)("rejects a signed %s without reading authority", async (_, change, status) => {
	const onRead = vi.fn();
	const body = managedTransferRequestBody(context, "sender");
	expect((await appWith({ onRead }).fetch(signed(change(body)))).status).toBe(status);
	expect(onRead).not.toHaveBeenCalled();
});

it("applies the authenticated rate limit before reading authority again", async () => {
	const onRead = vi.fn();
	const app = appWith({ onRead, authLimit: 1 });
	const body = managedTransferRequestBody(context, "sender");
	expect((await app.fetch(signed(body))).status).toBe(200);
	const limited = await app.fetch(signed(body));
	expect(limited.status).toBe(429);
	expect(limited.headers.get("Retry-After")).toBeTruthy();
	expect(onRead).toHaveBeenCalledTimes(1);
});

it("keeps redirects refused and leaves the ordinary coordinator app unmounted", async () => {
	const normal = createBetterSqliteCoordinatorApp({ dbPath });
	expect((await normal.fetch(signed(managedTransferRequestBody(context, "sender")))).status).toBe(
		404,
	);
	const fetch = vi.fn<typeof globalThis.fetch>(async () =>
		Response.redirect("https://another.example.test"),
	);
	expect(await query(appWith(), "sender", context, fetch)).toBe("unavailable");
	expect(fetch).toHaveBeenCalledWith(url, expect.objectContaining({ redirect: "error" }));
	expect(fetch).toHaveBeenCalledTimes(1);
});
