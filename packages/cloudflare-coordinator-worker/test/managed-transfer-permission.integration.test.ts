import { createHash } from "node:crypto";
import { env } from "cloudflare:workers";
import type { D1Database } from "@cloudflare/workers-types";
import { expect, it } from "vitest";
import {
	drainedManagedRevisionUpdate,
	startManagedTransferDrain,
} from "../../core/src/coordinator-managed-transfer-drain.js";
import { MANAGED_TRANSFER_PERMISSION_PATH } from "../../core/src/coordinator-managed-transfer-permission.js";
import {
	COORDINATOR,
	createFixtureTables,
	disposableApp,
	type FixtureSql,
	fixtureDevice,
	ROUTE,
	seedCommittedTransferWindow,
	seedFixture,
	storeAllowedTransferWindow,
} from "../../core/src/coordinator-managed-transfer-test-fixture.js";
import { createD1AuthLinkBackend, D1CoordinatorStore } from "../../core/src/d1-coordinator-store.js";
import { createD1CoordinatorApp } from "../../core/src/d1-coordinator-runtime.js";
import { type ManagedTransferContext, managedTransferRequestBody, type ManagedTransferPermitCommand } from "../../core/src/managed-transfer-permission-contract.js";
import { checkManagedTransferPermission, sendManagedTransferPermitCommand } from "../../core/src/managed-transfer-permission.js";
import { verifyCloudflareCoordinatorRequest } from "../src/request-verifier.js";

async function fixture() {
	const db = (env as { COORDINATOR_DB: D1Database }).COORDINATOR_DB;
	const sql: FixtureSql = {
		run: async (text, ...bind) => {
			await db
				.prepare(text)
				.bind(...bind)
				.run();
		},
		first: async (text, ...bind) =>
			await db
				.prepare(text)
				.bind(...bind)
				.first(),
	};
	const storeFactory = () => new D1CoordinatorStore(db);
	const suffix = crypto.randomUUID();
	const groupId = `transfer-${suffix}`;
	const sender = await fixtureDevice(`sender-${suffix}`);
	const receiver = await fixtureDevice(`receiver-${suffix}`);
	await createFixtureTables(sql);
	const store = storeFactory();
	const context = await seedFixture(sql, store, {
		groupId,
		sender: sender.device,
		receiver: receiver.device,
	});
	await store.close();
	const buildApp = () =>
		disposableApp({ storeFactory, sql, verify: verifyCloudflareCoordinatorRequest });
	return { db, sql, groupId, context, sender, receiver, buildApp };
}

it("mounts the real native D1 permit handler only on opt-in", async () => {
	const { db, sql, context, sender, receiver } = await fixture();
	const backend = createD1AuthLinkBackend(db);
	await seedCommittedTransferWindow(sql, context);
	const runtime = { db, requestVerifier: verifyCloudflareCoordinatorRequest };
	const disabled = createD1CoordinatorApp(runtime);
	const app = createD1CoordinatorApp({
		...runtime,
		managedTransfers: { enabled: true, coordinatorId: COORDINATOR },
	});
	const call = async (role: "sender" | "receiver", permit: ManagedTransferPermitCommand,
		endpoint = role === "sender" ? sender : receiver, window = context, target = app) => {
		const url = `${COORDINATOR}${MANAGED_TRANSFER_PERMISSION_PATH}`;
		const body = managedTransferRequestBody(window, role, permit);
		const headers = endpoint.sign({ method: "POST", url, deviceId: endpoint.device.deviceId, bodyBytes: Buffer.from(body) });
		const response = await target.fetch(new Request(url, { method: "POST", body,
			headers: { ...headers, "Content-Type": "application/json" } }));
		if (response.ok) expect(await response.json()).toMatchObject({
			decision: "allow",
			requestDigest: createHash("sha256").update(body).digest("hex"),
		});
		return response;
	};
	const acquire = { action: "acquire", permitId: "a".repeat(32) } as const;
	const complete = { ...acquire, action: "complete" } as const;
	const advance = drainedManagedRevisionUpdate(context);
	if (!advance) throw new Error("Expected a valid fixture revision");
	expect((await call("sender", acquire, sender, context, disabled)).status).toBe(404);
	expect((await call("receiver", acquire, sender)).status).toBe(503);
	expect((await call("sender", acquire)).status).toBe(200);
	expect((await call("sender", acquire)).status).toBe(503);
	const next: ManagedTransferContext = {
		...context, requestHash: "b".repeat(64),
		window: { kind: "snapshot", snapshotId: "snapshot-a", pageToken: "next-page" },
	};
	const ops: ManagedTransferContext = {
		...context, requestHash: "c".repeat(64),
		window: { kind: "operations", afterCursor: null, throughCursor: "end" },
	};
	for (const [index, window] of [next, ops].entries()) {
		await storeAllowedTransferWindow(sql, window);
		const client = {
			config: { syncCoordinatorUrl: COORDINATOR, syncCoordinatorGroups: [context.groupId], syncCoordinatorTimeoutS: 3 },
			endpointPath: MANAGED_TRANSFER_PERMISSION_PATH,
			context: window,
			requester: "receiver" as const,
			device: receiver.device,
			sign: receiver.sign,
			readRevisionFloor: () => context.authorityRevision,
			fetch: async (input: RequestInfo | URL, init?: RequestInit) =>
				app.fetch(new Request(input, { method: init?.method, headers: init?.headers, body: init?.body })),
		};
		const permitId = String(index + 1).repeat(32);
		expect(await sendManagedTransferPermitCommand(client, { action: "acquire", permitId })).toBe(true);
		expect(await sendManagedTransferPermitCommand(client, { action: "complete", permitId })).toBe(true);
	}
	expect(await startManagedTransferDrain(backend.run, context)).toBe(true);
	expect((await call("receiver", { ...acquire, permitId: "b".repeat(32) })).status).toBe(503);
	expect((await call("receiver", complete)).status).toBe(503);
	expect((await call("sender", complete, sender, { ...context, requestHash: "b".repeat(64) })).status).toBe(503);
	expect(await backend.run(advance)).toBe(0);
	await sql.run("UPDATE coordinator_managed_transfer_windows SET decision='deny' WHERE scope_id=?", context.scopeId);
	expect((await call("sender", complete)).status).toBe(200);
	expect((await call("sender", complete)).status).toBe(503);
	expect(await backend.run(advance)).toBe(1);
});

it("uses real D1 state and independent signed requests from both endpoints", async () => {
	const { sql, groupId, context, sender, receiver, buildApp } = await fixture();
	const app = buildApp();
	const query = (requester: "sender" | "receiver") => {
		const endpoint = requester === "sender" ? sender : receiver;
		return checkManagedTransferPermission({
			config: {
				syncCoordinatorUrl: COORDINATOR,
				syncCoordinatorGroups: [groupId],
				syncCoordinatorTimeoutS: 3,
			},
			context,
			requester,
			device: endpoint.device,
			sign: endpoint.sign,
			endpointPath: ROUTE,
			readRevisionFloor: () => 9,
			fetch: async (input, init) => {
				expect(init?.redirect).toBe("error");
				// Workerd disallows redirect:"error" on Request construction. This dispatch
				// calls the local app once and never makes or follows a network request.
				const request = new Request(input, {
					method: init?.method,
					headers: init?.headers,
					body: init?.body,
				});
				return app.fetch(request);
			},
		});
	};
	expect(await query("sender")).toBe("allow");
	expect(await query("receiver")).toBe("allow");
	await sql.run(
		"UPDATE fixture_managed_window SET decision = 'deny' WHERE scope_id = ?",
		context.scopeId,
	);
	expect(await query("sender")).toBe("deny");
	expect(await query("receiver")).toBe("deny");
	await sql.run(
		"UPDATE fixture_managed_scope SET revision = 10 WHERE scope_id = ?",
		context.scopeId,
	);
	expect(await query("receiver")).toBe("unavailable");
});

it("rejects replay after reopening the app with only the D1 database", async () => {
	const { context, sender, buildApp } = await fixture();
	const url = `${COORDINATOR}${ROUTE}`;
	const body = managedTransferRequestBody(context, "sender");
	const headers = sender.sign({
		method: "POST",
		url,
		bodyBytes: Buffer.from(body),
		deviceId: sender.device.deviceId,
	});
	const request = () =>
		new Request(url, {
			method: "POST",
			body,
			headers: { ...headers, "Content-Type": "application/json" },
		});
	expect((await buildApp().fetch(request())).status).toBe(200);
	expect((await buildApp().fetch(request())).status).toBe(401);
});
