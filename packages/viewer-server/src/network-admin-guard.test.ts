import { coordinatorAdminRefusedHere, type MemoryStore } from "@codemem/core";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./index.js";
import { registerNetworkAdminGuard, VIEWER_NETWORK_ADMIN_ENV } from "./network-admin-guard.js";
import { TEAM_SETUP_ROUTE_PREFIX } from "./routes/team-setup.js";
import type { ViewerAuthorityOptions } from "./viewer-authority.js";

const PORT = 49152;
type Listener = ReturnType<ViewerAuthorityOptions["getListenerAddress"]>;
const NETWORK: Listener = { host: "0.0.0.0", port: PORT, address: "0.0.0.0" };
const LOCAL: Listener = { host: "127.0.0.1", port: PORT, address: "127.0.0.1" };
const REFUSAL = {
	error: "viewer_network_admin_disabled",
	message:
		"This Viewer listens on the network, so it does not change sharing or settings, show invitations, or forget memories. Use a Viewer on the same machine or the codemem CLI.",
};

/** The guard alone, with a handler behind every path that answers 204. */
function guarded(listener: Listener, env: NodeJS.ProcessEnv = {}) {
	const app = new Hono();
	registerNetworkAdminGuard(app, {
		viewerAuthority: { getListenerAddress: () => listener },
		unsafeGetPathPrefixes: [TEAM_SETUP_ROUTE_PREFIX],
		env,
	});
	const handler = vi.fn(() => new Response(null, { status: 204 }));
	app.all("*", handler);
	const send = (method: string, path: string) =>
		app.request(`http://192.0.2.10:${PORT}${path}`, { method });
	return { send, handler };
}

const CHANGES = [
	["POST", "/api/sync/run"],
	["POST", "/api/sync/recipient-policy/v1/edges/commit"],
	["PUT", "/api/sync/peers/peer-a/scope"],
	["PATCH", "/api/sync/peers/peer-a"],
	["DELETE", "/api/sync/peers/peer-a"],
	["POST", "/api/sync/invites/import"],
	["POST", "/api/config"],
	["POST", "/api/config/apply-observer"],
	["GET", `${TEAM_SETUP_ROUTE_PREFIX}/candidates`],
	["HEAD", `${TEAM_SETUP_ROUTE_PREFIX}/candidates`],
	["POST", "/api/memories/visibility"],
	["POST", "/api/memories/correction"],
	["POST", "/api/memories/project"],
	["POST", "/api/memories/ownership/preview"],
	["POST", "/api/memories/forget"],
	["POST", "/api/observer-model-check"],
] as const;
/** Reads that use the admin secret or return an invitation link. */
const SECRET_READS = [
	["GET", `/api/sync/share-operations/share_${"a".repeat(40)}`],
	["GET", `/api/sync/project-invites/share_${"a".repeat(40)}`],
	["GET", "/api/sync/bootstrap-grants"],
	["GET", "/api/sync/bootstrap-grants?group_id=group-a"],
	["GET", "/api/sync/devices/removals"],
	["GET", "/api/sync/devices/refused-access"],
	["GET", "/api/sync/admin-work/work-0123456789abcdef"],
	["GET", "/api/sync/recipient-policy/v1/device-inventory"],
	["GET", "/api/sync/team-access/team-a"],
	["GET", "/api/sync/team-access/team-a/copy"],
] as const;
const ADMIN = [
	["GET", "/api/coordinator/admin"],
	["GET", "/api/coordinator/admin/devices"],
	["POST", "/api/coordinator/admin/devices/device-a/disable"],
	["DELETE", "/api/coordinator/admin/groups/group-a"],
] as const;
const OPEN = [
	["GET", "/api/sync/status"],
	["GET", "/api/sync/peers"],
	["GET", "/api/sync/share-operations"],
	["GET", "/api/memories/timeline"],
	["HEAD", "/api/sync/status"],
	["GET", "/api/config"],
	["GET", "/api/coordinator/status"],
	["POST", "/api/raw-events"],
	["POST", "/api/claude-hooks"],
	["POST", "/api/memories/remember"],
	["POST", "/api/memory-tools/memory_search"],
	["POST", "/api/memory-tools/memory_remember"],
	["POST", "/api/memories/expand"],
	["POST", "/api/pack"],
	["GET", "/api/health"],
] as const;

describe("a viewer that listens on the network", () => {
	it.each([...CHANGES, ...ADMIN, ...SECRET_READS])(
		"refuses %s %s before its handler",
		async (method, path) => {
			const { send, handler } = guarded(NETWORK);

			const response = await send(method, path);

			expect(response.status).toBe(403);
			if (method !== "HEAD") expect(await response.json()).toEqual(REFUSAL);
			expect(handler).not.toHaveBeenCalled();
		},
	);

	it.each(OPEN)("still answers %s %s", async (method, path) => {
		const { send, handler } = guarded(NETWORK);

		expect((await send(method, path)).status).toBe(204);
		expect(handler).toHaveBeenCalledOnce();
	});

	it.each([
		["a listener that cannot be read", null],
		["a listener on a LAN address", { host: "192.0.2.10", port: PORT, address: "192.0.2.10" }],
		["a listener on every IPv6 address", { host: "::", port: PORT, address: "::" }],
		["a loopback name bound to another address", { ...NETWORK, host: "localhost" }],
	])("treats %s as the network", async (_name, listener) => {
		const { send } = guarded(listener);

		expect((await send("POST", "/api/sync/run")).status).toBe(403);
		expect((await send("GET", "/api/coordinator/admin/devices")).status).toBe(403);
	});
});

describe("the coordinator admin secret on a viewer that listens on the network", () => {
	/** The guard with a handler that reports whether it may send the admin secret. */
	function adminUse(listener: Listener, env: NodeJS.ProcessEnv = {}) {
		const app = new Hono();
		registerNetworkAdminGuard(app, {
			viewerAuthority: { getListenerAddress: () => listener },
			env,
		});
		app.all("*", async (c) => {
			await new Promise((resolve) => setTimeout(resolve, 1));
			return c.json({ refused: coordinatorAdminRefusedHere() });
		});
		return async (method: string, path: string) =>
			(await app.request(`http://192.0.2.10:${PORT}${path}`, { method })).json();
	}

	it.each(OPEN.filter(([method]) => method !== "HEAD"))(
		"cannot be sent by the route behind %s %s",
		async (method, path) => {
			expect(await adminUse(NETWORK)(method, path)).toEqual({ refused: true });
		},
	);

	it("cannot be sent by a route nobody listed", async () => {
		expect(await adminUse(NETWORK)("GET", "/api/added-later")).toEqual({ refused: true });
	});

	it("can be sent on this machine, and on the network with the switch on", async () => {
		const allowed = adminUse(NETWORK, { [VIEWER_NETWORK_ADMIN_ENV]: "1" });

		expect(await adminUse(LOCAL)("GET", "/api/sync/peers")).toEqual({ refused: false });
		expect(await allowed("GET", "/api/sync/peers")).toEqual({ refused: false });
	});
});

describe("the forget tool on a viewer that listens on the network", () => {
	const TOOL_REFUSAL = { error: { code: REFUSAL.error, message: REFUSAL.message } };

	it.each(["/api/memory-tools/memory_forget", "/api/memory-tools/memory%5Fforget"])(
		"refuses %s in the shape the tool route answers errors",
		async (path) => {
			const { send, handler } = guarded(NETWORK);

			const response = await send("POST", path);

			expect(response.status).toBe(403);
			expect(await response.json()).toEqual(TOOL_REFUSAL);
			expect(handler).not.toHaveBeenCalled();
		},
	);

	it("answers it on a viewer that listens on this machine, and with the switch on", async () => {
		const local = guarded(LOCAL);
		const allowed = guarded(NETWORK, { [VIEWER_NETWORK_ADMIN_ENV]: "1" });

		expect((await local.send("POST", "/api/memory-tools/memory_forget")).status).toBe(204);
		expect((await allowed.send("POST", "/api/memory-tools/memory_forget")).status).toBe(204);
	});
});

describe("the switch that allows admin from the network", () => {
	it.each(["1", "true", " TRUE "])("allows it when the variable is %j", async (value) => {
		const { send } = guarded(NETWORK, { [VIEWER_NETWORK_ADMIN_ENV]: value });

		expect((await send("POST", "/api/sync/run")).status).toBe(204);
		expect((await send("GET", "/api/coordinator/admin/devices")).status).toBe(204);
	});

	it.each(["", "0", "false", "yes"])("does not allow it when the variable is %j", async (value) => {
		const { send } = guarded(NETWORK, { [VIEWER_NETWORK_ADMIN_ENV]: value });

		expect((await send("POST", "/api/sync/run")).status).toBe(403);
	});
});

describe("a viewer that listens on this machine only", () => {
	it.each([...CHANGES, ...ADMIN, ...SECRET_READS])("answers %s %s", async (method, path) => {
		const { send, handler } = guarded(LOCAL);

		expect((await send(method, path)).status).toBe(204);
		expect(handler).toHaveBeenCalledOnce();
	});
});

describe("the viewer app", () => {
	afterEach(() => vi.unstubAllEnvs());

	// A refused request must never reach a database or a route.
	function viewer(listener: Listener) {
		const storeFactory = vi.fn<() => MemoryStore>(() => {
			throw new Error("Synthetic store is deliberately unavailable");
		});
		const getListenerAddress = () => listener;
		const app = createApp({ storeFactory, viewerAuthority: { getListenerAddress } });
		const send = (method: string, path: string) =>
			app.request(`http://192.0.2.10:${PORT}${path}`, {
				method,
				headers: { Host: `192.0.2.10:${PORT}`, "Content-Type": "application/json" },
				body: method === "POST" ? "{}" : undefined,
			});
		return { send, storeFactory };
	}

	it.each([
		["POST", "/api/sync/run"],
		["POST", "/api/config"],
		["POST", "/api/coordinator/admin/devices/device-a/disable"],
		["GET", "/api/coordinator/admin/devices?group_id=group-a"],
		["GET", `/api/sync/share-operations/share_${"a".repeat(40)}`],
		["GET", `/api/sync/project-invites/share_${"a".repeat(40)}`],
		["GET", "/api/sync/bootstrap-grants"],
		["GET", "/api/sync/devices/removals"],
		["GET", "/api/sync/devices/refused-access"],
		["GET", "/api/sync/admin-work/work-0123456789abcdef"],
		["GET", "/api/sync/recipient-policy/v1/device-inventory"],
		["POST", "/api/memories/visibility"],
		["POST", "/api/memories/correction"],
		["POST", "/api/memories/project"],
		["POST", "/api/memories/ownership/preview"],
		["POST", "/api/memories/forget"],
		["POST", "/api/observer-model-check"],
	])("refuses %s %s on a network listener before any route runs", async (method, path) => {
		vi.stubEnv(VIEWER_NETWORK_ADMIN_ENV, "");
		const { send, storeFactory } = viewer(NETWORK);

		const response = await send(method, path);

		expect(response.status).toBe(403);
		expect(await response.json()).toEqual(REFUSAL);
		expect(storeFactory).not.toHaveBeenCalled();
	});

	it("refuses the forget tool on a network listener before the tool runs", async () => {
		vi.stubEnv(VIEWER_NETWORK_ADMIN_ENV, "");
		const memoryToolCall = vi.fn();
		const storeFactory = vi.fn<() => MemoryStore>(() => {
			throw new Error("Synthetic store is deliberately unavailable");
		});
		const app = createApp({
			storeFactory,
			memoryToolCall,
			viewerAuthority: { getListenerAddress: () => NETWORK },
		});

		const response = await app.request(`http://192.0.2.10:${PORT}/api/memory-tools/memory_forget`, {
			method: "POST",
			headers: { Host: `192.0.2.10:${PORT}` },
			body: "{}",
		});

		expect(response.status).toBe(403);
		expect(await response.json()).toEqual({
			error: { code: REFUSAL.error, message: REFUSAL.message },
		});
		expect(memoryToolCall).not.toHaveBeenCalled();
		expect(storeFactory).not.toHaveBeenCalled();
	});

	it("lets the same request through to its route when the switch is on", async () => {
		vi.stubEnv(VIEWER_NETWORK_ADMIN_ENV, "1");
		const { send } = viewer(NETWORK);

		const response = await send("POST", "/api/sync/run");

		expect(await response.text()).not.toContain("viewer_network_admin_disabled");
	});

	it("tells the page on a network listener that it refuses changes", async () => {
		vi.stubEnv(VIEWER_NETWORK_ADMIN_ENV, "");
		const refusing = await viewer(NETWORK).send("GET", "/api/runtime");
		vi.stubEnv(VIEWER_NETWORK_ADMIN_ENV, "1");
		const allowed = await viewer(NETWORK).send("GET", "/api/runtime");

		expect(await refusing.json()).toMatchObject({ network_admin_disabled: true });
		expect(await allowed.json()).toMatchObject({ network_admin_disabled: false });
	});

	it("tells the page on this machine that it refuses nothing", async () => {
		vi.stubEnv(VIEWER_NETWORK_ADMIN_ENV, "");
		const app = createApp({
			storeFactory: () => ({}) as MemoryStore,
			viewerAuthority: { getListenerAddress: () => LOCAL },
		});

		const response = await app.request(`http://127.0.0.1:${PORT}/api/runtime`, {
			headers: { Host: `127.0.0.1:${PORT}` },
		});

		expect(await response.json()).toMatchObject({ network_admin_disabled: false });
	});

	it("keeps reads open on a network listener", async () => {
		vi.stubEnv(VIEWER_NETWORK_ADMIN_ENV, "");
		const { send, storeFactory } = viewer(NETWORK);

		const response = await send("GET", "/api/sync/status");

		expect(await response.text()).not.toContain("viewer_network_admin_disabled");
		expect(storeFactory).toHaveBeenCalled();
	});
});

describe("Project records on a viewer app that listens on the network", () => {
	afterEach(() => vi.unstubAllEnvs());

	function viewer() {
		vi.stubEnv(VIEWER_NETWORK_ADMIN_ENV, "");
		const storeFactory = vi.fn<() => MemoryStore>(() => {
			throw new Error("Synthetic store is deliberately unavailable");
		});
		const app = createApp({ storeFactory, viewerAuthority: { getListenerAddress: () => NETWORK } });
		return (method: string, path: string) =>
			app.request(`http://192.0.2.10:${PORT}${path}`, {
				method,
				headers: { Host: `192.0.2.10:${PORT}`, "Content-Type": "application/json" },
				body: method === "POST" ? "{}" : undefined,
			});
	}

	it.each([
		["GET", "/api/sync/project-records/v1/remotes?project=garden"],
		["POST", "/api/sync/project-records/v1/preview"],
		["POST", "/api/sync/project-records/v1/apply"],
		["POST", "/api/sync/new-project"],
		["POST", "/api/sync/new-project/setup/preview"],
		["POST", "/api/sync/new-project/setup/access"],
		["POST", "/api/sync/new-project/setup/record/preview"],
		["POST", "/api/sync/new-project/setup/record"],
	])("refuses %s %s", async (method, path) => {
		const response = await viewer()(method, path);

		expect(response.status).toBe(403);
		expect(await response.json()).toEqual(REFUSAL);
	});

	it.each(["/api/sync/project-records/v1", "/api/sync/project-records/v1/review"])(
		"keeps the read-only GET %s open",
		async (path) => {
			const response = await viewer()("GET", path);

			expect(response.status).not.toBe(403);
			expect(await response.text()).not.toContain("viewer_network_admin_disabled");
		},
	);
});
