import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { ed25519KeyId } from "./coordinator-ed25519-key-id.js";
import { readCoordinatorSyncConfig } from "./coordinator-sync-config.js";
import {
	type CheckManagedTransferPermissionOptions,
	checkManagedTransferPermission,
	sendManagedTransferPermitCommand,
} from "./managed-transfer-permission.js";
import type {
	ManagedTransferContext,
	ManagedTransferDevicePin,
	ManagedTransferPermissionReply,
	ManagedTransferPermissionRequest,
} from "./managed-transfer-permission-contract.js";
import { buildAuthHeaders, verifySignature } from "./sync-auth.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import { generateKeypair, resolveKeyPaths, type StoredDeviceIdentity } from "./sync-identity.js";

const config = readCoordinatorSyncConfig({
	sync_coordinator_url: "https://COORDINATOR.example.test/prefix/",
	sync_coordinator_groups: ["group-a", "group-b"],
});
const endpointPath = "/disposable/check-transfer";
const coordinatorId = "https://coordinator.example.test/prefix";
const expectedUrl = `${coordinatorId}${endpointPath}`;
const requestHash = "a".repeat(64);
type Role = ManagedTransferPermissionRequest["requester"];
interface Endpoint {
	device: StoredDeviceIdentity;
	pin: ManagedTransferDevicePin;
	keysDir: string;
}

let root: string;
let endpoints: Record<Role, Endpoint>;

async function createEndpoint(role: Role): Promise<Endpoint> {
	const keysDir = join(root, role);
	const paths = resolveKeyPaths(keysDir);
	generateKeypair(...paths);
	const publicKey = readFileSync(paths[1], "utf8").trim();
	const keyId = await ed25519KeyId(publicKey);
	if (!keyId) throw new Error("Invalid fixture key.");
	const deviceId = `device-${role}`;
	const fingerprint = fingerprintPublicKey(publicKey);
	return {
		keysDir,
		device: { deviceId, publicKey, fingerprint },
		pin: {
			deviceId,
			keyId,
			fingerprint,
			identityId: `identity-${role}`,
			bindingId: `binding-${role}`,
		},
	};
}

beforeAll(async () => {
	if (!process.env.CODEMEM_CONFIG) throw new Error("Missing isolated configuration.");
	expect(JSON.parse(readFileSync(process.env.CODEMEM_CONFIG, "utf8"))).toEqual({});
	expect(readCoordinatorSyncConfig().syncCoordinatorUrl).toBe("");
	root = mkdtempSync(join(dirname(process.env.CODEMEM_CONFIG), "permission-"));
	endpoints = {
		sender: await createEndpoint("sender"),
		receiver: await createEndpoint("receiver"),
	};
});

afterAll(() => {
	if (root) rmSync(root, { recursive: true, force: true });
});

function transfer(): ManagedTransferContext {
	return {
		coordinatorId,
		groupId: "group-a",
		scopeId: "scope-a",
		sender: endpoints.sender.pin,
		receiver: endpoints.receiver.pin,
		authorityRevision: 9,
		membershipEpoch: 7,
		path: "direct",
		requestHash,
		window: { kind: "snapshot", snapshotId: "snapshot-id", pageToken: null },
	};
}

function options(
	requester: Role,
	fetch: typeof globalThis.fetch,
	context = transfer(),
): CheckManagedTransferPermissionOptions {
	const { device, keysDir } = endpoints[requester];
	return {
		config,
		endpointPath,
		requester,
		fetch,
		context,
		readRevisionFloor: () => 9,
		device,
		keysDir,
	};
}

interface Received {
	body: Buffer;
	nonce: string;
	context: ManagedTransferPermissionRequest;
}

/** Exercise the real enrolled-key signer, without creating a coordinator route or socket. */
async function receive(...[url, init]: Parameters<typeof globalThis.fetch>): Promise<Received> {
	expect(String(url)).toBe(expectedUrl);
	expect(init).toMatchObject({ method: "POST", redirect: "error", cache: "no-store" });
	const request = new Request(url, init);
	const body = Buffer.from(await request.arrayBuffer());
	const context: ManagedTransferPermissionRequest = JSON.parse(body.toString());
	const nonce = request.headers.get("X-Opencode-Nonce") ?? "";
	const deviceId = request.headers.get("X-Opencode-Device") ?? "";
	expect(nonce).toMatch(/^[a-f0-9]{32}$/u);
	const device = endpoints[context.requester].device;
	expect(deviceId).toBe(device.deviceId);
	expect(
		verifySignature({
			deviceId,
			publicKey: device.publicKey,
			method: request.method,
			pathWithQuery: new URL(request.url).pathname,
			bodyBytes: body,
			nonce,
			timestamp: request.headers.get("X-Opencode-Timestamp") ?? "",
			signature: request.headers.get("X-Opencode-Signature") ?? "",
		}),
	).toBe(true);
	return { body, nonce, context };
}

function verdict(request: Received): ManagedTransferPermissionReply {
	return {
		version: 1,
		decision: "allow",
		requestNonce: request.nonce,
		requestDigest: createHash("sha256").update(request.body).digest("hex"),
		authorityRevision: request.context.authorityRevision,
		membershipEpoch: request.context.membershipEpoch,
	};
}

function replyWith(change: (reply: ManagedTransferPermissionReply) => Response) {
	const execute: typeof globalThis.fetch = async (...args) =>
		change(verdict(await receive(...args)));
	return execute;
}

it("checks exact snapshot and op windows independently with each endpoint's enrolled key", async () => {
	const snapshot = transfer();
	const ops: ManagedTransferContext = {
		...snapshot,
		path: "channel",
		requestHash: "b".repeat(64),
		window: { kind: "operations", afterCursor: "time1|op1", throughCursor: "time2|op2" },
	};
	const sent: Received[] = [];
	const execute: typeof globalThis.fetch = async (url, init) => {
		const request = await receive(url, init);
		sent.push(request);
		return Response.json(verdict(request));
	};
	for (const context of [snapshot, ops]) {
		for (const requester of ["sender", "receiver"] as const) {
			expect(await checkManagedTransferPermission(options(requester, execute, context))).toBe(
				"allow",
			);
			expect(sent.at(-1)?.context).toEqual({ version: 1, requester, ...context });
		}
	}
	expect(new Set(sent.map((request) => request.nonce)).size).toBe(4);
	expect(new Set(sent.map((request) => verdict(request).requestDigest)).size).toBe(4);
});

it("returns an exact authenticated deny without falling back", async () => {
	const execute = replyWith((reply) => Response.json({ ...reply, decision: "deny" }));
	expect(await checkManagedTransferPermission(options("receiver", execute))).toBe("deny");
});

it("signs permit commands and allows exact completion below the current revision floor", async () => {
	const permit = { action: "acquire", permitId: "a".repeat(32) } as const;
	const contexts: Received[] = [];
	const execute: typeof globalThis.fetch = async (...args) => {
		const received = await receive(...args);
		contexts.push(received);
		return Response.json(verdict(received));
	};
	const client = options("receiver", execute);
	expect(await sendManagedTransferPermitCommand(client, permit)).toBe(true);
	const stale = { ...client, readRevisionFloor: () => 10 };
	expect(await sendManagedTransferPermitCommand(stale, permit)).toBe(false);
	const complete = { ...permit, action: "complete" } as const;
	expect(await sendManagedTransferPermitCommand(stale, complete)).toBe(true);
	expect(contexts.map(({ context }) => context.permit)).toEqual([permit, complete]);
	expect(contexts[0]?.nonce).not.toBe(contexts[1]?.nonce);
});

it("does not accept a reply for another permit even when it has the current nonce", async () => {
	const permit = { action: "acquire", permitId: "a".repeat(32) } as const;
	const execute: typeof globalThis.fetch = async (...args) => {
		const { body, ...received } = await receive(...args);
		return Response.json(
			verdict({
				...received,
				body: Buffer.from(body.toString().replace(permit.permitId, "b".repeat(32))),
			}),
		);
	};
	expect(await sendManagedTransferPermitCommand(options("sender", execute), permit)).toBe(false);
});

it.each(["sender", "receiver"] as const)(
	"rejects a forwarded sender reply on a later %s request",
	async (requester) => {
		let oldReply: ManagedTransferPermissionReply | undefined;
		const first = replyWith((reply) => {
			oldReply = reply;
			return Response.json(reply);
		});
		expect(await checkManagedTransferPermission(options("sender", first))).toBe("allow");
		const replay = replyWith(() => Response.json(oldReply));
		expect(await checkManagedTransferPermission(options(requester, replay))).toBe("unavailable");
	},
);

type Rewrite = (context: ManagedTransferPermissionRequest) => ManagedTransferPermissionRequest;
const changedRequest: [string, Rewrite][] = [
	["coordinator", (c) => ({ ...c, coordinatorId: "https://other.example.test" })],
	["group", (c) => ({ ...c, groupId: "group-b" })],
	["scope", (c) => ({ ...c, scopeId: "scope-other" })],
	["requester", (c) => ({ ...c, requester: "receiver" })],
	["sender identity", (c) => ({ ...c, sender: { ...c.sender, identityId: "identity-other" } })],
	["sender key ID", (c) => ({ ...c, sender: { ...c.sender, keyId: "f".repeat(64) } })],
	["receiver device", (c) => ({ ...c, receiver: { ...c.receiver, deviceId: "device-other" } })],
	["receiver binding", (c) => ({ ...c, receiver: { ...c.receiver, bindingId: "binding-other" } })],
	[
		"receiver key fingerprint",
		(c) => ({ ...c, receiver: { ...c.receiver, fingerprint: "f".repeat(64) } }),
	],
	["request bytes", (c) => ({ ...c, requestHash: "b".repeat(64) })],
	["transfer path", (c) => ({ ...c, path: "channel" })],
	[
		"snapshot page",
		(c) => ({ ...c, window: { kind: "snapshot", snapshotId: "snapshot-id", pageToken: "next" } }),
	],
];

it.each(changedRequest)(
	"rejects the digest for another %s even with this nonce",
	async (_, rewrite) => {
		const execute: typeof globalThis.fetch = async (url, init) => {
			const received = await receive(url, init);
			const body = Buffer.from(JSON.stringify(rewrite(received.context)));
			// Keep this request's nonce to isolate the exact-context check from the replay check.
			return Response.json(verdict({ ...received, body }));
		};
		expect(await checkManagedTransferPermission(options("sender", execute))).toBe("unavailable");
	},
);

it.each(["afterCursor", "throughCursor"] as const)(
	"rejects an operations reply for a different %s even with this nonce",
	async (field) => {
		const context: ManagedTransferContext = {
			...transfer(),
			path: "channel",
			window: { kind: "operations", afterCursor: "time1|op1", throughCursor: "time2|op2" },
		};
		const execute: typeof globalThis.fetch = async (url, init) => {
			const received = await receive(url, init);
			const otherRequest = {
				...received.context,
				window: { ...context.window, [field]: "time3|op3" },
			};
			const body = Buffer.from(JSON.stringify(otherRequest));
			return Response.json(verdict({ ...received, body }));
		};
		expect(await checkManagedTransferPermission(options("sender", execute, context))).toBe(
			"unavailable",
		);
	},
);

const invalidReplies: [string, (reply: ManagedTransferPermissionReply) => Response][] = [
	["missing body", () => new Response(null, { headers: { "Content-Type": "application/json" } })],
	["malformed JSON", () => new Response("{", { headers: { "Content-Type": "application/json" } })],
	["oversized body", () => Response.json({ extra: "x".repeat(17_000) })],
	["legacy proof", () => Response.json({ authorization_version: 1, items: [] })],
	["missing decision", (reply) => Response.json({ ...reply, decision: undefined })],
	["old revision", (reply) => Response.json({ ...reply, authorityRevision: 8 })],
	["different revision", (reply) => Response.json({ ...reply, authorityRevision: 10 })],
	["old membership epoch", (reply) => Response.json({ ...reply, membershipEpoch: 6 })],
	["non-200 deny", (reply) => Response.json({ ...reply, decision: "deny" }, { status: 403 })],
	["201", (reply) => Response.json(reply, { status: 201 })],
	["missing route", (reply) => Response.json(reply, { status: 404 })],
	["redirect", () => Response.redirect("https://other.example.test/")],
	["non-JSON content type", (reply) => new Response(JSON.stringify(reply))],
];

it.each(invalidReplies)("treats %s as unavailable", async (_, reply) => {
	expect(await checkManagedTransferPermission(options("sender", replyWith(reply)))).toBe(
		"unavailable",
	);
});

it.each([null, 10, Number.NaN])(
	"does not send if the local revision floor is %s",
	async (floor) => {
		const fetch = vi.fn<typeof globalThis.fetch>();
		const result = await checkManagedTransferPermission({
			...options("receiver", fetch),
			readRevisionFloor: () => floor,
		});
		expect(result).toBe("unavailable");
		expect(fetch).not.toHaveBeenCalled();
	},
);

it("rejects an otherwise matching reply when the local floor advances during the read", async () => {
	let floor = 9;
	const execute = replyWith((reply) => {
		floor = 10;
		return Response.json(reply);
	});
	expect(
		await checkManagedTransferPermission({
			...options("receiver", execute),
			readRevisionFloor: () => floor,
		}),
	).toBe("unavailable");
});

const invalidInputs: [string, Partial<CheckManagedTransferPermissionOptions>][] = [
	[
		"wrong coordinator",
		{ config: { ...config, syncCoordinatorUrl: "https://other.example.test" } },
	],
	["HTTP loopback", { config: { ...config, syncCoordinatorUrl: "http://127.0.0.1:3443" } }],
	["unconfigured group", { config: { ...config, syncCoordinatorGroups: ["group-b"] } }],
	["absolute route URL", { endpointPath: "https://other.example.test/transfer" }],
	["host-changing route", { endpointPath: "//other.example.test/transfer" }],
	["dot segment", { endpointPath: "/../transfer" }],
];

it.each(invalidInputs)("does not dispatch with %s", async (_, overrides) => {
	const fetch = vi.fn<typeof globalThis.fetch>();
	expect(
		await checkManagedTransferPermission({ ...options("receiver", fetch), ...overrides }),
	).toBe("unavailable");
	expect(fetch).not.toHaveBeenCalled();
});

const invalidContext: [string, Partial<ManagedTransferContext>][] = [
	["empty scope", { scopeId: "" }],
	["missing request digest", { requestHash: "" }],
	["invalid revision", { authorityRevision: Number.NaN }],
	["invalid membership epoch", { membershipEpoch: -1 }],
	["empty page token", { window: { kind: "snapshot", snapshotId: "snapshot-id", pageToken: "" } }],
	[
		"empty op range",
		{ window: { kind: "operations", afterCursor: "time1|op1", throughCursor: "time1|op1" } },
	],
];

it.each(invalidContext)("does not dispatch with %s", async (_, overrides) => {
	const fetch = vi.fn<typeof globalThis.fetch>();
	const context = { ...transfer(), ...overrides };
	expect(await checkManagedTransferPermission(options("receiver", fetch, context))).toBe(
		"unavailable",
	);
	expect(fetch).not.toHaveBeenCalled();
});

it("checks the receiver actually owns the local signer", async () => {
	const fetch = vi.fn<typeof globalThis.fetch>();
	expect(
		await checkManagedTransferPermission({
			...options("receiver", fetch),
			device: endpoints.sender.device,
		}),
	).toBe("unavailable");
	expect(fetch).not.toHaveBeenCalled();
});

it("rejects a mismatched signing key without generating a replacement", async () => {
	const fetch = vi.fn<typeof globalThis.fetch>();
	const keysDir = endpoints.sender.keysDir;
	expect(await checkManagedTransferPermission({ ...options("receiver", fetch), keysDir })).toBe(
		"unavailable",
	);
	expect(fetch).not.toHaveBeenCalled();
});

it("rejects a signer that replaces the endpoint-generated nonce", async () => {
	const fetch = vi.fn<typeof globalThis.fetch>();
	expect(
		await checkManagedTransferPermission({
			...options("receiver", fetch),
			sign: (o, identity) => buildAuthHeaders({ ...o, nonce: "wrong" }, identity),
		}),
	).toBe("unavailable");
	expect(fetch).not.toHaveBeenCalled();
});

it("fails closed when the executor cannot authenticate the HTTPS connection", async () => {
	const execute: typeof globalThis.fetch = async () => {
		throw new Error("certificate verification failed");
	};
	expect(await checkManagedTransferPermission(options("receiver", execute))).toBe("unavailable");
});

it("fails closed when the local endpoint cancels while waiting", async () => {
	const controller = new AbortController();
	const execute: typeof globalThis.fetch = () => {
		controller.abort();
		return new Promise(() => {});
	};
	expect(
		await checkManagedTransferPermission({
			...options("receiver", execute),
			signal: controller.signal,
		}),
	).toBe("unavailable");
});
