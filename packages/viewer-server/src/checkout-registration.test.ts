import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { buildViewerIdentityTarget, MemoryStore } from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type AppOptions, createApp } from "./index.js";

const location = { directory: "/checkout/sub", root: "/checkout", canonical: "/checkout" };
const setup = { kind: "setup", ...location };
const path = "/api/checkout-shadow";
const host = "localhost:1234";
let store: MemoryStore;
let lifetime: AbortController;

beforeEach(() => {
	vi.stubEnv("CODEMEM_VIEWER_STATIC_DIR", resolve(import.meta.dirname, "../../ui/static"));
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	store = new MemoryStore(":memory:");
	lifetime = new AbortController();
});

afterEach(() => {
	lifetime.abort();
	store.close();
	vi.unstubAllEnvs();
});

function viewer(options: AppOptions) {
	const app = createApp({ storeFactory: () => store, ...options });
	return (route: string, body: Record<string, unknown>, headers: Record<string, string> = {}) =>
		app.request(`http://${host}${route}`, {
			method: "POST",
			headers: { Host: host, "Content-Type": "application/json", ...headers },
			body: JSON.stringify({
				db_path: store.dbPath,
				identity_target: buildViewerIdentityTarget(),
				...body,
			}),
		});
}

function fixture() {
	const listener = { host: "localhost", address: "127.0.0.1", port: 1234 };
	const viewerAuthority = { getListenerAddress: () => listener };
	const facts = { version: "fixture-only" };
	const manager = {
		stop: vi.fn(),
		prepare: () => undefined,
		read: () => facts,
		invalidate: vi.fn(),
	};
	const create = vi.fn(() => ({ manager, warm: () => Promise.resolve() }));
	const onBound = vi.fn();
	const checkoutShadow = { signal: lifetime.signal, create, sample: vi.fn(), onBound };
	return { listener, manager, checkoutShadow, viewerAuthority };
}

it("omits checkout unless both evaluation and listener authority are supplied", async () => {
	const { viewerAuthority, checkoutShadow } = fixture();
	for (const options of [{}, { viewerAuthority }, { checkoutShadow }]) {
		expect((await viewer(options)(path, { event: setup })).status).toBe(404);
	}
	expect(checkoutShadow.create).not.toHaveBeenCalled();
});

it("checks the listener, host, origin and paired targets before setup", async () => {
	const { listener, viewerAuthority, checkoutShadow } = fixture();
	const post = viewer({ viewerAuthority, checkoutShadow });
	const body = { event: setup };
	expect((await post(path, body, { Host: "localhost:1235" })).status).toBe(403);
	expect((await post(path, body, { Origin: "http://localhost:1235" })).status).toBe(403);
	expect((await post(path, { ...body, db_path: "/other.sqlite" })).status).toBe(409);
	expect((await post(path, { ...body, identity_target: {} })).status).toBe(409);
	expect((await post(path, { ...body, identity_target: undefined })).status).toBe(400);
	listener.address = "0.0.0.0";
	expect((await post(path, body)).status).toBe(403);
	expect(checkoutShadow.create).not.toHaveBeenCalled();
});

it("binds the sampled turn to its matching pack and stops on supervisor abort", async () => {
	const { manager, viewerAuthority, checkoutShadow } = fixture();
	const post = viewer({ viewerAuthority, checkoutShadow });
	const response = await post(path, { event: setup });
	expect(response.status).toBe(200);
	expect(checkoutShadow.create).toHaveBeenCalledExactlyOnceWith(store, location);
	const { id } = await response.json();
	const sessionID = "chat";
	const send = (kind: string, seq: number) => post(path, { event: { id, sessionID, kind, seq } });
	expect((await send("prepare", 1)).status).toBe(204);
	expect((await send("read", 2)).status).toBe(204);
	const pack = (session: string, attemptId: string) =>
		post("/api/pack", {
			context: "recall candidate",
			cwd: location.root,
			all_projects: true,
			attempt: { attempt_id: attemptId, source: "opencode", source_session_id: session },
			automatic_context: { source: "opencode", host_session_id: session },
		});
	expect((await pack("another", randomUUID())).status).toBe(200);
	expect(checkoutShadow.onBound).not.toHaveBeenCalled();
	const attemptId = randomUUID();
	expect((await pack(sessionID, attemptId)).status).toBe(200);
	expect(checkoutShadow.onBound).toHaveBeenCalledExactlyOnceWith({ sessionID, attemptId });
	lifetime.abort();
	expect(manager.stop).toHaveBeenCalledOnce();
	expect((await post(path, { event: setup })).status).toBe(409);
});
