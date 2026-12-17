import { randomUUID } from "node:crypto";
import { buildViewerIdentityTarget, MemoryStore } from "@codemem/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkoutShadowRoutes } from "./checkout-shadow.js";

const location = { directory: "/checkout/sub", root: "/checkout", canonical: "/checkout" };
const setup = { kind: "setup", ...location };
const facts = { version: "fixture-only" };
let store: MemoryStore;
let lifetime: AbortController;

beforeEach(() => {
	store = new MemoryStore(":memory:");
	lifetime = new AbortController();
});
afterEach(() => {
	lifetime.abort();
	vi.useRealTimers();
	vi.restoreAllMocks();
	store.close();
});

function fixture() {
	const manager = {
		stop: vi.fn(),
		prepare: vi.fn<() => Promise<void> | undefined>(),
		invalidate: vi.fn(),
		read: vi.fn(() => facts),
	};
	const warm = vi.fn<({ signal }: { signal: AbortSignal }) => Promise<void>>().mockResolvedValue();
	const create = vi.fn(() => ({ warm, manager }));
	const sample = vi.fn();
	const listener = { host: "localhost", address: "127.0.0.1", port: 1234 };
	const getStore = vi.fn(() => store);
	const { app, snapshot } = checkoutShadowRoutes(
		getStore,
		{ getListenerAddress: () => listener },
		{ signal: lifetime.signal, create, sample },
	);
	function send(event: unknown, overrides: Record<string, unknown> = {}, signal?: AbortSignal) {
		return app.request("/api/checkout-shadow", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				db_path: store.dbPath,
				identity_target: buildViewerIdentityTarget(),
				event,
				...overrides,
			}),
			signal,
		});
	}
	async function start() {
		const response = await send(setup);
		expect(response.status).toBe(200);
		const body = await response.json();
		expect(body).toEqual({ id: expect.any(String) });
		return body.id as string;
	}
	return { app, start, send, snapshot, listener, getStore, warm, create, manager, sample };
}

function request(sessionID: string) {
	return {
		sessionID,
		attemptId: randomUUID(),
		cwd: location.root,
		context: { source: "opencode" as const, hostSessionId: sessionID },
	};
}

describe("evaluation checkout lease", () => {
	it("cancels a stalled body on shutdown without waiting for the body timeout", async () => {
		vi.useFakeTimers();
		const { app, create } = fixture();
		const cancel = vi.fn();
		const init = {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: new ReadableStream<Uint8Array>({ cancel }),
			duplex: "half",
		};
		const pending = app.request("/api/checkout-shadow", init);
		lifetime.abort();
		expect((await pending).status).toBe(409);
		expect(cancel).toHaveBeenCalledOnce();
		expect(create).not.toHaveBeenCalled();
	});

	it("requires a bound local listener before reading the body or opening a store", async () => {
		const { send, listener, getStore } = fixture();
		for (const address of ["", "0.0.0.0"]) {
			listener.address = address;
			expect((await send(null)).status).toBe(403);
		}
		expect(getStore).not.toHaveBeenCalled();
	});

	it("requires explicit matched targets and rejects client evidence", async () => {
		const { send, create } = fixture();
		expect((await send(setup, { db_path: undefined })).status).toBe(400);
		expect((await send(setup, { identity_target: null })).status).toBe(400);
		expect((await send(setup, { db_path: "/other.sqlite" })).status).toBe(409);
		expect((await send(setup, { identity_target: {} })).status).toBe(409);
		expect((await send({ ...setup, ...facts })).status).toBe(400);
		expect((await send(setup, { facts })).status).toBe(400);
		expect((await send({ ...setup, directory: "a".repeat(16384) })).status).toBe(400);
		vi.spyOn(store, "hasCurrentIdentity").mockReturnValue(false);
		expect((await send(setup)).status).toBe(409);
		expect(create).not.toHaveBeenCalled();
	});

	it.each([
		["listener", 403],
		["identity", 409],
		["generation", 409],
		["shutdown", 409],
		["request", 400],
		["store", 409],
	] as const)("rejects setup when the %s changes during body I/O", async (reason, expected) => {
		const { send, listener, create, getStore } = fixture();
		const replacement = new MemoryStore(":memory:");
		const client = new AbortController();
		try {
			const pending = send(setup, {}, client.signal);
			expect(getStore).toHaveBeenCalledOnce();
			if (reason === "listener") listener.address = "0.0.0.0";
			if (reason === "store") getStore.mockReturnValue(replacement);
			if (reason === "identity") vi.spyOn(store, "hasCurrentIdentity").mockReturnValue(false);
			if (reason === "generation") vi.spyOn(store, "identityChangeCount").mockReturnValue(99);
			if (reason === "shutdown") lifetime.abort();
			if (reason === "request") client.abort();
			expect((await pending).status).toBe(expected);
			expect(create).not.toHaveBeenCalled();
		} finally {
			replacement.close();
		}
	});
});

describe("checkout lease lifecycle", () => {
	it("retires a snapshot when the listener stops being local before binding", async () => {
		const { start, send, listener, snapshot, manager } = fixture();
		const id = await start();
		const sessionID = "chat";
		await send({ id, sessionID, kind: "prepare", seq: 1 });
		await send({ id, sessionID, kind: "read", seq: 2 });
		const bind = snapshot();
		listener.address = "0.0.0.0";
		expect(bind?.(store, request(sessionID))).toBeUndefined();
		expect(manager.stop).toHaveBeenCalledOnce();
		expect(manager.read).toHaveBeenCalledOnce();
	});

	it("keeps facts local and invalidates the prepared turn", async () => {
		const { start, send, manager, sample, snapshot, create } = fixture();
		const id = await start();
		expect(create).toHaveBeenCalledExactlyOnceWith(store, location);
		expect((await send(setup)).status).toBe(409);
		const sessionID = "chat";
		const session = { directory: location.directory, sessionID };
		expect((await send({ id, sessionID, kind: "prepare", seq: 1 })).status).toBe(204);
		expect(manager.prepare).toHaveBeenCalledWith(session);
		const response = await send({ id, sessionID, kind: "read", seq: 2 });
		expect(response.status).toBe(204);
		expect(await response.text()).toBe("");
		expect(sample).toHaveBeenCalledExactlyOnceWith(session, facts);
		const bind = snapshot();
		expect((await send({ id, sessionID, kind: "invalidate", seq: 3 })).status).toBe(204);
		expect(manager.invalidate).toHaveBeenCalledWith(sessionID);
		expect(bind?.(store, request(sessionID))).toBeUndefined();
	});

	it.each(["shutdown", "gap", "stop", "expiry", "identity", "warm failure"])(
		"retires pending work and snapshots on %s",
		async (reason) => {
			if (reason === "expiry") vi.useFakeTimers();
			const { start, send, manager, warm, snapshot } = fixture();
			const change = vi.spyOn(store, "onIdentityChanged");
			const pending = Promise.withResolvers<void>();
			warm.mockReturnValueOnce(pending.promise);
			const id = await start();
			const event = { id, sessionID: "chat", kind: "read", seq: 2 };
			expect((await send({ ...event, seq: 1, kind: "prepare" })).status).toBe(204);
			expect((await send(event)).status).toBe(204);
			const bind = snapshot();
			expect(bind).toBeDefined();
			if (reason === "shutdown") lifetime.abort();
			if (reason === "gap") expect((await send({ ...event, seq: 4 })).status).toBe(409);
			if (reason === "stop") expect((await send({ id, seq: 3, kind: "stop" })).status).toBe(204);
			if (reason === "expiry") vi.advanceTimersByTime(60000);
			if (reason === "identity") change.mock.calls[0][0]();
			if (reason === "warm failure") pending.reject(new Error("discovery failed"));
			else pending.resolve();
			await Promise.resolve();
			expect(warm.mock.calls[0][0].signal.aborted).toBe(true);
			expect(manager.stop).toHaveBeenCalledOnce();
			expect(snapshot()).toBeUndefined();
			expect(bind?.(store, request("chat"))).toBeUndefined();
			expect((await send({ ...event, seq: 3 })).status).toBe(409);
			expect(manager.read).toHaveBeenCalledOnce();
		},
	);

	it("ignores the previous owner's late failure and commands after store replacement", async () => {
		const { start, send, warm, manager, getStore, create } = fixture();
		const pending = Promise.withResolvers<void>();
		warm.mockReturnValueOnce(pending.promise);
		const id = await start();
		const replacement = new MemoryStore(":memory:");
		try {
			getStore.mockReturnValue(replacement);
			const fresh = await start();
			expect(create).toHaveBeenLastCalledWith(replacement, location);
			expect(fresh).not.toBe(id);
			pending.reject(new Error("retired"));
			const event = { id, sessionID: "chat", kind: "read", seq: 1 };
			expect((await send(event)).status).toBe(409);
			expect((await send({ ...event, id: fresh })).status).toBe(204);
			expect(manager.stop).toHaveBeenCalledOnce();
		} finally {
			lifetime.abort();
			replacement.close();
		}
	});
});

describe("checkout turn lifetime", () => {
	it.each(["current", "replaced", "retired"])(
		"limits preparation failure to its own turn: %s",
		async (state) => {
			const { start, send, manager, snapshot } = fixture();
			const id = await start();
			const pending = Promise.withResolvers<void>();
			manager.prepare.mockReturnValueOnce(pending.promise);
			const command = (seq: number, kind: string) => send({ id, sessionID: "chat", seq, kind });
			expect((await command(1, "prepare")).status).toBe(204);
			if (state === "replaced") {
				await command(2, "invalidate");
				await command(3, "prepare");
				manager.invalidate.mockClear();
			}
			if (state === "retired") lifetime.abort();
			pending.reject(new Error("preparation failed"));
			await Promise.resolve();
			expect(manager.invalidate).toHaveBeenCalledTimes(state === "current" ? 1 : 0);
			if (state === "retired") return;
			await command(state === "current" ? 2 : 4, "read");
			const finish = snapshot()?.(store, request("chat"));
			if (state === "current") expect(finish).toBeUndefined();
			else expect(finish).toBeTypeOf("function");
		},
	);

	it("rejects a missing session and stops the lease on a repeated sequence", async () => {
		const { start, send, manager } = fixture();
		const id = await start();
		const event = { id, seq: 1, kind: "prepare" };
		expect((await send(event)).status).toBe(409);
		expect((await send({ ...event, sessionID: "chat" })).status).toBe(409);
		expect(manager.prepare).not.toHaveBeenCalled();
		expect(manager.stop).toHaveBeenCalledOnce();
	});

	it("keeps sixteen turns and admits another only after invalidation", async () => {
		const { start, send, snapshot, manager } = fixture();
		const id = await start();
		let seq = 0;
		async function command(kind: string, sessionID: string) {
			expect((await send({ id, sessionID, kind, seq: ++seq })).status).toBe(204);
		}
		for (let index = 0; index <= 16; index++) {
			await command("prepare", String(index));
			await command("read", String(index));
		}
		expect(manager.prepare).toHaveBeenCalledTimes(16);
		const bind = snapshot();
		expect(bind?.(store, request("16"))).toBeUndefined();
		expect(bind?.(store, request("15"))).toBeTypeOf("function");
		await command("invalidate", "0");
		await command("prepare", "16");
		expect(manager.prepare).toHaveBeenCalledTimes(17);
		await command("read", "16");
		expect(snapshot()?.(store, request("16"))).toBeTypeOf("function");
	});
});
