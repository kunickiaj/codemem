import { afterEach, expect, it, vi } from "vitest";
import { viewerCheckoutShadow } from "../.opencode/lib/checkout-shadow.js";

afterEach(() => vi.unstubAllGlobals());

const session = { sessionID: "chat" };
function fixture() {
	const events = [];
	const reply = Promise.withResolvers();
	const started = Promise.withResolvers();
	vi.stubGlobal("fetch", async (_url, { body }) => {
		const { event } = JSON.parse(body);
		events.push(event.kind);
		if (event.kind === "setup") return Response.json({ id: "checkout" });
		if (event.kind === "prepare") {
			started.resolve();
			return reply.promise;
		}
		return new Response(null, { status: 204 });
	});
	const shadow = viewerCheckoutShadow({ host: "127.0.0.1", port: "38888" }, { directory: "/repo" });
	const warm = () => shadow.warm({ signal: new AbortController().signal });
	return { events, reply, started: started.promise, warm, manager: shadow.manager };
}

it.each([undefined, "  ", "x".repeat(513)])(
	"skips invalid session IDs before sending commands %#",
	async (sessionID) => {
		const { events, warm, manager } = fixture();
		await warm();
		await manager.invalidate(sessionID);
		await manager.read({ sessionID });
		await manager.read(session);
		expect(events).toEqual(["setup", "read"]);
	},
);

it("drops inbox events received before registration completes", async () => {
	const { events, warm, manager } = fixture();
	const pending = warm();
	manager.prepare(session);
	await pending;
	await manager.read(session);
	expect(events).toEqual(["setup", "read"]);
});

it("orders context samples behind pending inbox delivery", async () => {
	const { events, reply, started, warm, manager } = fixture();
	await warm();
	const prepared = manager.prepare(session);
	await started;
	const read = manager.read(session);
	await Promise.resolve();
	expect(events).toEqual(["setup", "prepare"]);
	reply.resolve(new Response(null, { status: 204 }));
	await Promise.all([prepared, read]);
	expect(events).toEqual(["setup", "prepare", "read"]);
});

it.each(["timeout", "rejection"])("releases the checkout once after %s", async (reason) => {
	const { events, reply, started, warm, manager } = fixture();
	await warm();
	const prepared = manager.prepare(session);
	await started;
	if (reason === "timeout") reply.reject(new Error("timeout"));
	else reply.resolve(new Response(null, { status: 409 }));
	await prepared;
	await manager.read(session);
	await manager.stop();
	expect(events).toEqual(["setup", "prepare", "stop"]);
});

it("stops without waiting for a pending send and drops queued reads", async () => {
	const { events, reply, started, warm, manager } = fixture();
	await warm();
	const prepared = manager.prepare(session);
	await started;
	const read = manager.read(session);
	await manager.stop();
	expect(events).toEqual(["setup", "prepare", "stop"]);
	reply.resolve(new Response(null, { status: 204 }));
	await Promise.all([prepared, read]);
	expect(events).toEqual(["setup", "prepare", "stop"]);
});

it("retires a late registration after disposal", async () => {
	const { events, warm, manager } = fixture();
	const pending = warm();
	manager.stop();
	await pending;
	await manager.stop();
	expect(events).toEqual(["setup", "stop"]);
});
