import { type CoordinatorAccountLinkStatusRead, readCodememConfigFile } from "@codemem/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type AppOptions, createApp } from "../index.js";
import { SPACE_PLACEMENT_PATH } from "../routes/space-placement.js";
import { createAccountLinkRegistry } from "./link-registry.js";

const ORIGIN = "http://127.0.0.1:7441";
const PATH = "/api/account/link-status";
const pictureUrl = "https://lh3.googleusercontent.com/a/photo";
const local = {
	deviceId: "device-a",
	fingerprint: "a".repeat(64),
	identityId: "actor-a",
	identityLabel: "Fixture user",
	deviceLabel: "Fixture laptop",
};
const subject = {
	...local,
	contextId: "context-a",
	dbPath: "/fixture/never-open.sqlite",
	keysDir: "/fixture/never-open-keys",
	coordinatorUrl: "https://coordinator.example.test",
	groupId: "group-a",
	fileIdentity: { dev: "1", ino: "2" },
};
const ready = {
	setup: "ready" as const,
	groups: ["group-a"],
	selectedGroupId: "group-a",
	coordinator: { origin: "https://coordinator.example.test" },
	context: subject,
};
type AccountOptions = NonNullable<AppOptions["accountLink"]>;
type Context = ReturnType<NonNullable<AccountOptions["readContext"]>>;

afterEach(() => vi.restoreAllMocks());
async function fixture(
	capabilities?: NonNullable<AccountOptions["readRemoteCapabilities"]>,
	connection: Partial<AccountOptions> = {},
	viewerOptions: Pick<AppOptions, "spacePlacementPreview" | "viewerAuthority"> = {},
) {
	const readContext = vi.fn((): Context => structuredClone(ready));
	const readRemoteStatus = vi.fn(
		async (): Promise<CoordinatorAccountLinkStatusRead> => ({ kind: "unsupported" }),
	);
	const storeFactory = vi.fn(() => {
		throw new Error("Status must not initialize a store");
	});
	const app = createApp({
		...viewerOptions,
		storeFactory,
		accountLink: {
			getListenerAddress: () => ({ host: "127.0.0.1", port: 7441 }),
			readContext,
			readRemoteStatus,
			readRemoteCapabilities: capabilities,
			...connection,
		},
	});
	const session = await app.request(`${ORIGIN}/api/account/session`, {
		headers: { Host: "127.0.0.1:7441", Origin: ORIGIN },
	});
	const { csrfToken } = await session.json();
	const request = (suffix = "", extra: Record<string, string> = {}) =>
		app.request(`${ORIGIN}${PATH}${suffix}`, {
			headers: {
				Host: "127.0.0.1:7441",
				Origin: ORIGIN,
				"X-Codemem-Account-Csrf": csrfToken,
				...extra,
			},
		});
	return { app, request, readContext, readRemoteStatus, storeFactory, csrfToken };
}
function status(
	state: "unlinked" | "linked" | "review_required" | "revoked" | "conflict",
	identityId = local.identityId,
	authority: "device_claim" | "controller_attestation" = "device_claim",
): CoordinatorAccountLinkStatusRead {
	const subject = {
		version: 2 as const,
		coordinatorId: "coordinator-a",
		groupId: "group-a",
		deviceId: local.deviceId,
		fingerprint: local.fingerprint,
	};
	if (state === "review_required" || state === "conflict")
		return {
			kind: "status",
			status: { ...subject, state, identityId: null, authority: null, account: null },
		};
	return {
		kind: "status",
		status: {
			...subject,
			identityId,
			authority,
			...(state === "linked"
				? {
						state,
						account: { email: "fixture@example.test", displayName: "Fixture name", pictureUrl },
					}
				: { state, account: null }),
		},
	};
}

it.each([
	{ name: "matching account", remoteIdentity: local.identityId, identityMatches: true },
	{ name: "mismatched account", remoteIdentity: "other", identityMatches: false },
])("does not opt $name into placement through the account session", async (testCase) => {
	expect(readCodememConfigFile()).toEqual({});
	const f = await fixture(
		undefined,
		{},
		{
			spacePlacementPreview: true,
			viewerAuthority: {
				getListenerAddress: () => ({ host: "127.0.0.1", address: "127.0.0.1", port: 7441 }),
			},
		},
	);
	f.readRemoteStatus.mockResolvedValue(status("linked", testCase.remoteIdentity));
	const headers = { Host: "127.0.0.1:7441", Origin: ORIGIN };
	const protectedRead = await f.app.request(`${ORIGIN}${PATH}`, { headers });
	expect(protectedRead.status).toBe(403);
	expect(await protectedRead.json()).toEqual({ error: "account_csrf_invalid" });
	const statusRead = await f.request();
	expect(statusRead.status).toBe(200);
	expect(await statusRead.json()).toMatchObject({
		remote: { identityMatches: testCase.identityMatches },
	});
	f.readContext.mockClear();
	f.readRemoteStatus.mockClear();

	const shell = await f.app.request(`${ORIGIN}/?spacePlacementPreview=true`, { headers });
	expect(shell.status).toBe(200);
	expect(await shell.text()).not.toContain("codemem-internal-space-placement");
	const response = await f.app.request(`${ORIGIN}${SPACE_PLACEMENT_PATH}`, {
		headers: { ...headers, "X-Codemem-Account-Csrf": f.csrfToken },
	});

	expect(response.status).toBe(404);
	expect(f.storeFactory).not.toHaveBeenCalled();
	expect(f.readContext).not.toHaveBeenCalled();
	expect(f.readRemoteStatus).not.toHaveBeenCalled();
});
function privateResponse(response: Response) {
	expect(response.headers.get("Cache-Control")).toBe("no-store");
	expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
	expect([...response.headers.keys()].filter((key) => key.startsWith("access-control-"))).toEqual(
		[],
	);
}

describe("normal device connection status", () => {
	const registries: ReturnType<typeof createAccountLinkRegistry>[] = [];
	afterEach(async () => {
		await Promise.all(registries.splice(0).map((registry) => registry.close()));
	});
	async function connectionFixture() {
		const rebind = vi.fn(async () => ({ kind: "bound" as const }));
		const registry = createAccountLinkRegistry({
			readContext: () => structuredClone(ready),
			rebind,
		});
		registries.push(registry);
		const read = vi.fn<NonNullable<AccountOptions["readRemoteDeviceSetup"]>>(async () => ({
			kind: "connect_required",
		}));
		const capabilities = vi.fn<NonNullable<AccountOptions["readRemoteCapabilities"]>>(async () => ({
			kind: "capabilities",
			coordinatorId: "coordinator-a",
			actions: { refresh: true, disconnect: true },
			unlinkTarget: "link-a",
		}));
		const f = await fixture(capabilities, { registry, readRemoteDeviceSetup: read });
		f.readRemoteStatus.mockResolvedValue(
			status("linked", local.identityId, "controller_attestation"),
		);
		return { ...f, registry, rebind, read, capabilities };
	}

	it("offers an explicit same-Identity connection without starting a ceremony from GET", async () => {
		// Arrange: a linked controller account is eligible but has no device binding.
		const f = await connectionFixture();
		// Act
		const response = await f.request();
		const body = await response.json();
		// Assert: eligibility is a read, and existing management actions remain usable.
		expect(body).toMatchObject({ canConnectDevice: true, canSignIn: true, blockedReason: null });
		expect(body.local.identityId).toBe(local.identityId);
		expect(body.managementActions).toEqual({ refresh: true, disconnect: true });
		expect(f.read).toHaveBeenCalledWith(
			expect.objectContaining({
				currentIdentityId: local.identityId,
				groupId: "group-a",
				dbPath: subject.dbPath,
			}),
		);
		expect(f.rebind).not.toHaveBeenCalled();
		expect(f.registry.hasActive()).toBe(false);
		expect(f.storeFactory).not.toHaveBeenCalled();
		privateResponse(response);
	});

	it.each(["ready", "requires_review", "unsupported", "unavailable", "throws"] as const)(
		"preserves the healthy linked account without offering connection after %s",
		async (kind) => {
			// Arrange: older coordinators and refused/ambiguous eligibility provide no connection authority.
			const f = await connectionFixture();
			f.read.mockImplementation(async () => {
				if (kind === "throws") throw new Error("private-fixture");
				if (kind === "unsupported") return { kind, cause: "coordinator_upgrade_required" };
				if (kind === "unavailable") return { kind, cause: "coordinator_unreachable" };
				return { kind };
			});
			// Act
			const body = await (await f.request()).json();
			// Assert
			expect(body.canConnectDevice).not.toBe(true);
			expect(body.remote).toMatchObject({
				state: "linked",
				account: { email: "fixture@example.test" },
			});
			expect(body.managementActions).toEqual({ refresh: true, disconnect: true });
			expect(f.rebind).not.toHaveBeenCalled();
		},
	);

	it.each(["unlinked", "revoked", "conflict", "review_required", "mismatch"] as const)(
		"does not request connection eligibility for %s account status",
		async (state) => {
			// Arrange
			const f = await connectionFixture();
			f.readRemoteStatus.mockResolvedValue(
				state === "mismatch" ? status("linked", "other") : status(state),
			);
			// Act
			const body = await (await f.request()).json();
			// Assert
			expect(body.canConnectDevice).not.toBe(true);
			expect(f.read).not.toHaveBeenCalled();
			expect(f.rebind).not.toHaveBeenCalled();
		},
	);

	it.each(["eligibility", "capabilities"] as const)(
		"denies connection after profile drift during %s",
		async (stage) => {
			// Arrange
			const f = await connectionFixture();
			const drift = () =>
				f.readContext.mockReturnValue({
					...structuredClone(ready),
					context: { ...subject, identityId: "other" },
				});
			if (stage === "eligibility")
				f.read.mockImplementation(async () => {
					drift();
					return { kind: "connect_required" };
				});
			else
				f.capabilities.mockImplementation(async () => {
					drift();
					return { kind: "unsupported" };
				});
			// Act
			const body = await (await f.request()).json();
			// Assert
			expect(body.canConnectDevice).not.toBe(true);
			expect(body.canSignIn).toBe(false);
			expect(body.remote).toEqual({ kind: "unavailable", code: "context_changed" });
			expect(f.rebind).not.toHaveBeenCalled();
		},
	);
});

describe("account management capabilities", () => {
	it.each(
		(["same", "mismatch", "error", "throws"] as const).flatMap((context) =>
			(["resolved", "throws"] as const).map((capability) => ({ context, capability })),
		),
	)(
		"rechecks $context context after $capability capability lookup",
		async ({ context, capability }) => {
			const read = vi.fn<NonNullable<AccountOptions["readRemoteCapabilities"]>>();
			const f = await fixture(read);
			f.readRemoteStatus.mockResolvedValue(status("linked"));
			read.mockImplementation(async () => {
				if (context === "mismatch") f.readContext.mockReturnValue(changedContext("local"));
				if (context === "error")
					f.readContext.mockReturnValue({ error: "account_context_unavailable" });
				if (context === "throws")
					f.readContext.mockImplementation(() => {
						throw new Error("private-context-failure");
					});
				if (capability === "throws") throw new Error("private-capability-failure");
				return {
					kind: "capabilities",
					coordinatorId: "coordinator-a",
					actions: { refresh: true, disconnect: true },
				};
			});
			const response = await f.request();
			const body = await response.json();
			expect(response.status).toBe(200);
			expect(f.readContext).toHaveBeenCalledTimes(3);
			if (context === "same") {
				expect(body.remote.account.email).toBe("fixture@example.test");
				if (capability === "throws") expect(body).not.toHaveProperty("managementActions");
			} else {
				expect(body.remote).toEqual({ kind: "unavailable", code: "context_changed" });
				expect(body).not.toHaveProperty("managementActions");
				expect(JSON.stringify(body)).not.toContain("fixture@example.test");
				expect(JSON.stringify(body)).not.toContain(pictureUrl);
			}
			expect(JSON.stringify(body)).not.toContain("private-");
		},
	);
	it.each([
		"allowed",
		"denied",
		"unsupported",
		"unavailable",
		"coordinator changed",
		"context changed",
		"legacy coordinator",
	])("exposes management actions only from matching current capabilities: %s", async (mode) => {
		const read = vi.fn<NonNullable<AccountOptions["readRemoteCapabilities"]>>();
		const f = await fixture(read);
		f.readRemoteStatus.mockResolvedValue(status("linked"));
		read.mockImplementation(async () => {
			if (mode === "context changed") f.readContext.mockReturnValue(changedContext("local"));
			if (mode === "unsupported") return { kind: "unsupported" };
			if (mode === "unavailable") return { kind: "unavailable", code: "coordinator_unreachable" };
			return {
				kind: "capabilities",
				coordinatorId: mode === "coordinator changed" ? "other" : "coordinator-a",
				actions: { refresh: mode !== "denied", disconnect: mode !== "denied" },
				...(mode === "legacy coordinator" ? {} : { unlinkTarget: "current-link" }),
			};
		});
		const body = await (await f.request()).json();
		expect(read).toHaveBeenCalledTimes(1);
		if (mode === "allowed" || mode === "denied" || mode === "legacy coordinator")
			expect(body.managementActions).toEqual({
				refresh: mode !== "denied",
				disconnect: mode === "allowed",
			});
		else expect(body).not.toHaveProperty("managementActions");
		if (mode === "context changed")
			expect(body.remote).toEqual({ kind: "unavailable", code: "context_changed" });
		else
			expect(body.remote.account).toEqual({
				email: "fixture@example.test",
				displayName: "Fixture name",
				pictureUrl,
			});
	});
	it.each(["unlinked", "revoked", "conflict", "review_required", "mismatch"])(
		"never reads capabilities for %s",
		async (state) => {
			const read = vi.fn<NonNullable<AccountOptions["readRemoteCapabilities"]>>();
			const f = await fixture(read);
			f.readRemoteStatus.mockResolvedValue(
				state === "mismatch"
					? status("linked", "other")
					: status(state as "unlinked" | "revoked" | "conflict" | "review_required"),
			);
			expect(await (await f.request()).json()).not.toHaveProperty("managementActions");
			expect(read).not.toHaveBeenCalled();
		},
	);
});
describe("account status route", () => {
	it.each(["device_claim", "controller_attestation"] as const)(
		"preserves %s eligibility",
		async (authority) => {
			const f = await fixture(); // Arrange
			f.readRemoteStatus.mockResolvedValue(status("unlinked", local.identityId, authority));
			const body = await (await f.request()).json(); // Act
			expect(body).toMatchObject({
				canLink: true,
				remote: { authority, identityId: local.identityId },
			}); // Assert
		},
	);
	it.each(["unlinked", "linked", "review_required", "revoked", "conflict"] as const)(
		"projects %s without treating blocked states as unlinked",
		async (state) => {
			const f = await fixture(); // Arrange
			f.readRemoteStatus.mockResolvedValue(status(state));
			const response = await f.request(); // Act
			const body = await response.json();
			expect(response.status).toBe(200); // Assert
			expect(body).toMatchObject({
				version: 1,
				contextId: subject.contextId,
				setup: "ready",
				local,
				coordinator: ready.coordinator,
				remote: { kind: "status", state },
				canLink: state === "unlinked",
				operation: null,
			});
			expect(body.remote.account).toEqual(
				state === "linked"
					? { email: "fixture@example.test", displayName: "Fixture name", pictureUrl }
					: null,
			);
			if (state === "review_required") expect(body.blockedReason).toBe("review_required");
			expect(new Date(body.checkedAt).toISOString()).toBe(body.checkedAt);
			expect(JSON.stringify(body)).not.toContain(subject.dbPath);
			expect(JSON.stringify(body)).not.toContain(subject.keysDir);
			expect(body.local).toEqual(local);
			expect(body.coordinator).toEqual(ready.coordinator);
			privateResponse(response);
			expect(f.storeFactory).not.toHaveBeenCalled();
			expect(f.readRemoteStatus).toHaveBeenCalledWith({
				dbPath: subject.dbPath,
				keysDir: subject.keysDir,
				groupId: subject.groupId,
				identityId: subject.identityId,
				coordinatorUrl: subject.coordinatorUrl,
				signal: expect.any(AbortSignal),
			});
		},
	);
	it.each(["linked", "unlinked"] as const)(
		"removes metadata and disallows linking for %s identity mismatch",
		async (state) => {
			const f = await fixture(); // Arrange
			f.readRemoteStatus.mockResolvedValue(status(state, "actor-other"));
			const body = await (await f.request()).json(); // Act
			// Assert
			expect(body).toMatchObject({
				canLink: false,
				blockedReason: "identity_mismatch",
				remote: { identityMatches: false, account: null },
			});
			expect(JSON.stringify(body)).not.toContain("fixture@example.test");
			expect(JSON.stringify(body)).not.toContain(pictureUrl);
		},
	);
	it.each(["groupId", "deviceId", "fingerprint"] as const)(
		"discards remote status with mismatched %s",
		async (field) => {
			const f = await fixture(); // Arrange
			const remote = status("linked");
			if (remote.kind !== "status") throw new Error("Expected status fixture");
			remote.status[field] = "other";
			f.readRemoteStatus.mockResolvedValue(remote);
			const body = await (await f.request()).json(); // Act
			expect(body).toMatchObject({
				canLink: false,
				remote: { kind: "unavailable", code: "context_changed" },
			}); // Assert
			expect(JSON.stringify(body)).not.toContain("fixture@example.test");
			expect(JSON.stringify(body)).not.toContain(pictureUrl);
		},
	);
});
describe("account unavailable status", () => {
	it.each<CoordinatorAccountLinkStatusRead>([
		{ kind: "unsupported" },
		{ kind: "unavailable", code: "coordinator_unreachable" },
		{ kind: "unavailable", code: "coordinator_unavailable" },
	])("preserves remote failure %j", async (remote) => {
		const f = await fixture(); // Arrange
		f.readRemoteStatus.mockResolvedValue(Object.assign({ email: "injected@example.test" }, remote));
		const body = await (await f.request()).json(); // Act
		expect(body.remote).toEqual(remote); // Assert
		expect(body.canLink).toBe(false);
		expect(JSON.stringify(body)).not.toContain("unlinked");
		expect(JSON.stringify(body)).not.toContain("injected@example.test");
	});
});
describe("account status request boundary", () => {
	it.each([
		"coordinator_not_configured",
		"coordinator_url_invalid",
		"group_selection_required",
		"device_unavailable",
		"identity_unavailable",
	] as const)("does not call the coordinator for setup %s", async (setup) => {
		const f = await fixture(); // Arrange
		f.readContext.mockReturnValue({ ...ready, setup, context: null });
		const body = await (await f.request()).json(); // Act
		expect(body).toMatchObject({ setup, remote: { kind: "not_checked" }, canLink: false }); // Assert
		expect(f.readRemoteStatus).not.toHaveBeenCalled();
		expect(f.storeFactory).not.toHaveBeenCalled();
	});
	it.each([
		"?db_path=/fixture",
		"?config=/fixture",
		"?coordinator=https://other.example.test",
		"?group_id=group-a&group_id=group-a",
		"?unused=1",
	])("rejects selector %s before reading context", async (suffix) => {
		const f = await fixture(); // Arrange
		const response = await f.request(suffix); // Act
		expect(response.status).toBe(400); // Assert
		expect(f.readContext).not.toHaveBeenCalled();
		expect(f.readRemoteStatus).not.toHaveBeenCalled();
		privateResponse(response);
	});
	it("passes one explicit group through without accepting browser-selected paths", async () => {
		const f = await fixture(); // Arrange
		const response = await f.request("?group_id=group-a"); // Act
		expect(response.status).toBe(200); // Assert
		expect(f.readContext).toHaveBeenCalledWith("group-a");
	});
	it("maps an unknown configured-group error to 400 without remote access", async () => {
		const f = await fixture(); // Arrange
		f.readContext.mockReturnValue({ error: "account_group_not_configured" });
		const response = await f.request("?group_id=unknown"); // Act
		expect(response.status).toBe(400); // Assert
		expect(await response.json()).toEqual({ error: "account_group_not_configured" });
		expect(f.readRemoteStatus).not.toHaveBeenCalled();
	});
	it.each([
		{ "X-Codemem-Account-Csrf": "" },
		{ "Content-Length": "1" },
		{ "Transfer-Encoding": "chunked" },
	])("rejects token/body framing %j before context or remote access", async (headers) => {
		const f = await fixture(); // Arrange
		const response = await f.request("", headers); // Act
		expect(response.status).toBe("X-Codemem-Account-Csrf" in headers ? 403 : 400); // Assert
		expect(f.readContext).not.toHaveBeenCalled();
		expect(f.readRemoteStatus).not.toHaveBeenCalled();
		privateResponse(response);
	});
});
function changedContext(field: string): Exclude<Context, { error: string }> {
	const fresh: Exclude<Context, { error: string }> = structuredClone(ready);
	if (!fresh.context) throw new Error("Expected ready fixture");
	if (field === "contextId") fresh.context.contextId = "context-b";
	if (field === "local") fresh.context.identityId = "actor-new";
	if (field === "file") fresh.context.fileIdentity.ino = "3";
	if (field === "fingerprint") fresh.context.fingerprint = "b".repeat(64);
	if (field === "device") fresh.context.deviceId = "device-new";
	if (field === "coordinator") fresh.coordinator = { origin: "https://new.example.test" };
	if (field === "setup") Object.assign(fresh, { setup: "device_unavailable", context: null });
	if (field === "error" || field === "throws") fresh.context = null;
	return fresh;
}
describe("account status freshness", () => {
	it.each(
		["contextId", "coordinator", "local", "setup", "file", "fingerprint", "device"].concat([
			"error",
			"throws",
		]),
	)(
		"discards stale account metadata when %s changes while awaiting remote status",
		async (field) => {
			// Arrange: deferred remote completion, no clocks or network.
			const f = await fixture();
			let finish!: (value: CoordinatorAccountLinkStatusRead) => void;
			let started!: () => void;
			const pending = new Promise<CoordinatorAccountLinkStatusRead>((resolve) => {
				finish = resolve;
			});
			const called = new Promise<void>((resolve) => {
				started = resolve;
			});
			f.readRemoteStatus.mockImplementation(() => {
				started();
				return pending;
			});
			const fresh = changedContext(field);
			const responsePromise = f.request(); // Act
			await called;
			f.readContext.mockReturnValue(fresh);
			if (field === "error")
				f.readContext.mockReturnValue({ error: "account_context_unavailable" });
			if (field === "throws")
				f.readContext.mockImplementation(() => {
					throw new Error("synthetic fixture failure");
				});
			finish(status("linked"));
			const body = await (await responsePromise).json();
			// Assert
			expect(body).toMatchObject({
				contextId: fresh.context?.contextId ?? null,
				canLink: false,
				remote: { kind: "unavailable", code: "context_changed" },
				local: fresh.context
					? {
							deviceId: fresh.context.deviceId,
							identityId: fresh.context.identityId,
							fingerprint: fresh.context.fingerprint,
						}
					: null,
			});
			expect(JSON.stringify(body)).not.toContain("fixture@example.test");
			expect(f.readContext).toHaveBeenCalledTimes(2);
		},
	);
	it("reads remote status afresh on each completed request", async () => {
		const f = await fixture(); // Arrange
		f.readRemoteStatus
			.mockResolvedValueOnce(status("unlinked"))
			.mockResolvedValueOnce(status("linked"));
		const first = await (await f.request()).json(); // Act
		const second = await (await f.request()).json();
		expect(first.canLink).toBe(true); // Assert
		expect(second.remote.state).toBe("linked");
		expect(f.readRemoteStatus).toHaveBeenCalledTimes(2);
	});
	it("returns a fixed safe failure without logging a thrown context cause", async () => {
		const f = await fixture(); // Arrange
		const logged = vi.spyOn(console, "error").mockImplementation(() => {});
		f.readContext.mockImplementation(() => {
			throw new Error("synthetic-private-path-and-cause");
		});
		const response = await f.request(); // Act
		const text = await response.text();
		expect(response.status).toBe(500); // Assert
		expect(text).not.toContain("synthetic-private");
		expect(JSON.parse(text)).toEqual({ error: "account_internal_error" });
		expect(logged).not.toHaveBeenCalled();
		expect(f.readRemoteStatus).not.toHaveBeenCalled();
		privateResponse(response);
	});
	it("does not mount status when only listener/session support is enabled", async () => {
		// Arrange
		const app = createApp({
			accountLink: { getListenerAddress: () => ({ host: "127.0.0.1", port: 7441 }) },
		});
		const session = await app.request(`${ORIGIN}/api/account/session`, {
			headers: { Host: "127.0.0.1:7441" },
		});
		const { csrfToken } = await session.json();
		// Act
		const response = await app.request(`${ORIGIN}${PATH}`, {
			headers: { Host: "127.0.0.1:7441", "X-Codemem-Account-Csrf": csrfToken },
		});
		expect(response.status).toBe(404); // Assert
	});
});

describe("account status group choice", () => {
	const groups = ["group-a", "group-b"];
	function multiGroup(groupId?: string): Context {
		if (groupId === undefined)
			return {
				...structuredClone(ready),
				groups,
				selectedGroupId: null,
				setup: "group_selection_required",
				context: null,
			};
		if (!groups.includes(groupId)) return { error: "account_group_not_configured" };
		return {
			...structuredClone(ready),
			groups,
			selectedGroupId: groupId,
			context: { ...subject, groupId },
		};
	}
	function statusIn(
		groupId: string,
		state: Parameters<typeof status>[0],
	): CoordinatorAccountLinkStatusRead {
		const read = status(state);
		if (read.kind !== "status") throw new Error("fixture must be a status");
		return { ...read, status: { ...read.status, groupId } };
	}
	async function groupFixture(reads: Record<string, CoordinatorAccountLinkStatusRead>) {
		const f = await fixture();
		f.readContext.mockImplementation(multiGroup);
		f.readRemoteStatus.mockImplementation(async ({ groupId }) => {
			const read = reads[groupId];
			if (!read) throw new Error(`unexpected group ${groupId}`);
			return read;
		});
		return f;
	}
	const groupsRead = (f: Awaited<ReturnType<typeof fixture>>) =>
		f.readRemoteStatus.mock.calls.map(([input]) => input.groupId);

	it("signs with the first group whose enrollment the coordinator accepts", async () => {
		// Arrange: this device is not enrolled in group-a.
		const f = await groupFixture({
			"group-a": { kind: "unavailable", code: "coordinator_rejected" },
			"group-b": statusIn("group-b", "unlinked"),
		});
		// Act
		const body = await (await f.request()).json();
		// Assert
		expect(groupsRead(f)).toEqual(["group-a", "group-b"]);
		expect(body).toMatchObject({
			setup: "ready",
			selectedGroupId: "group-b",
			canLink: true,
			remote: { kind: "status", state: "unlinked" },
		});
	});
	it("prefers a decided status over review in an earlier group", async () => {
		// Arrange
		const f = await groupFixture({
			"group-a": statusIn("group-a", "review_required"),
			"group-b": statusIn("group-b", "linked"),
		});
		// Act
		const body = await (await f.request()).json();
		// Assert
		expect(body).toMatchObject({ selectedGroupId: "group-b", remote: { state: "linked" } });
	});
	it("keeps review when no group gives a decided status", async () => {
		// Arrange
		const f = await groupFixture({
			"group-a": { kind: "unavailable", code: "coordinator_rejected" },
			"group-b": statusIn("group-b", "review_required"),
		});
		// Act
		const body = await (await f.request()).json();
		// Assert
		expect(body).toMatchObject({
			selectedGroupId: "group-b",
			canLink: false,
			remote: { state: "review_required" },
		});
	});
	it("reports the first group's failure when every group is refused", async () => {
		// Arrange
		const f = await groupFixture({
			"group-a": { kind: "unavailable", code: "coordinator_rejected" },
			"group-b": { kind: "unavailable", code: "coordinator_rejected" },
		});
		// Act
		const body = await (await f.request()).json();
		// Assert
		expect(body).toMatchObject({
			selectedGroupId: "group-a",
			canLink: false,
			remote: { kind: "unavailable", code: "coordinator_rejected" },
		});
	});
	it("uses only an explicitly requested group", async () => {
		// Arrange
		const f = await groupFixture({
			"group-a": { kind: "unavailable", code: "coordinator_rejected" },
			"group-b": statusIn("group-b", "unlinked"),
		});
		// Act
		const body = await (await f.request("?group_id=group-a")).json();
		// Assert
		expect(groupsRead(f)).toEqual(["group-a"]);
		expect(body).toMatchObject({ selectedGroupId: "group-a", remote: { kind: "unavailable" } });
	});
	it.each(["rate_limited", "coordinator_unreachable", "coordinator_unavailable"] as const)(
		"stops after a %s failure that every group would hit",
		async (code) => {
			// Arrange
			const f = await groupFixture({
				"group-a": { kind: "unavailable", code },
				"group-b": statusIn("group-b", "unlinked"),
			});
			// Act
			const body = await (await f.request()).json();
			// Assert
			expect(groupsRead(f)).toEqual(["group-a"]);
			expect(body).toMatchObject({
				selectedGroupId: "group-a",
				remote: { kind: "unavailable", code },
			});
		},
	);
	it("keeps an earlier review when a later group hits a coordinator-wide failure", async () => {
		// Arrange
		const f = await groupFixture({
			"group-a": statusIn("group-a", "review_required"),
			"group-b": { kind: "unavailable", code: "rate_limited" },
		});
		// Act
		const body = await (await f.request()).json();
		// Assert
		expect(body).toMatchObject({
			selectedGroupId: "group-a",
			remote: { state: "review_required" },
		});
	});
});

describe("account status People names", () => {
	it("names the local Identity from People without changing the context", async () => {
		// Arrange
		const plain = await fixture();
		plain.readRemoteStatus.mockResolvedValue(status("unlinked"));
		const plainBody = await (await plain.request()).json();
		const f = await fixture();
		f.readRemoteStatus.mockResolvedValue(status("unlinked"));
		const app = createApp({
			storeFactory: () => {
				throw new Error("Status must not initialize a store");
			},
			accountLink: {
				getListenerAddress: () => ({ host: "127.0.0.1", port: 7441 }),
				readContext: f.readContext,
				readRemoteStatus: f.readRemoteStatus,
				identityName: (identityId) => (identityId === local.identityId ? "People name" : undefined),
			},
		});
		const session = await app.request(`${ORIGIN}/api/account/session`, {
			headers: { Host: "127.0.0.1:7441", Origin: ORIGIN },
		});
		const { csrfToken } = await session.json();
		// Act
		const body = await (
			await app.request(`${ORIGIN}${PATH}`, {
				headers: { Host: "127.0.0.1:7441", Origin: ORIGIN, "X-Codemem-Account-Csrf": csrfToken },
			})
		).json();
		// Assert
		expect(body.local.identityLabel).toBe("People name");
		expect(plainBody.local.identityLabel).toBe(local.identityLabel);
		expect(body.contextId).toBe(plainBody.contextId);
	});
});
