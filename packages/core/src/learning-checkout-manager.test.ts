import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createCheckoutManager, createCheckoutProvider } from "./learning-checkout-manager.js";
import { ensureLocalIdentitySwitchSchema } from "./local-identity-switch.js";
import { MemoryStore } from "./store.js";

let store: MemoryStore;
let directory: string;
let manager: ReturnType<typeof createCheckoutManager>;
const facts = { repositoryIdentity: "fixture/engine", version: "4.1.11" };
const session = (sessionID: string, root = directory) => ({ sessionID, directory: root });
function registration(
	discover: (signal: AbortSignal) => Promise<typeof facts | null>,
	root = directory,
) {
	return { inputs: { directory: root, paths: [join(root, "package.json")] }, discover };
}

beforeEach(() => {
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	vi.stubEnv("CODEMEM_ACTOR_ID", "checkout-test");
	vi.stubEnv("CODEMEM_DEVICE_ID", "local");
	directory = realpathSync(mkdtempSync(join(tmpdir(), "checkout-manager-")));
	store = new MemoryStore(join(directory, "test.sqlite"), { keysDir: join(directory, "keys") });
});
afterEach(() => {
	manager?.stop();
	store.close();
	rmSync(directory, { recursive: true, force: true });
	vi.unstubAllEnvs();
});

it("stops a pre-aborted checkout before setup or later inbox discovery", async () => {
	const discover = vi.fn(async () => facts);
	const shadow = createCheckoutProvider(store, registration(discover), vi.fn())({ directory });
	if (!shadow) throw new Error("Expected registered checkout");
	manager = shadow.manager;
	await shadow.warm({ directory, signal: AbortSignal.abort() });
	await manager.prepare(session("chat"));
	expect(manager.read(session("chat"))).toBeNull();
	expect(discover).not.toHaveBeenCalled();
});

it.each(["missing", "rejected", "expired"])(
	"retries %s setup only on an owned inbox",
	async (reason) => {
		let clock = 0;
		const discover = vi.fn(async (): Promise<typeof facts | null> => facts);
		if (reason === "missing") discover.mockResolvedValueOnce(null);
		if (reason === "rejected") discover.mockRejectedValueOnce(new Error("unavailable"));
		const shadow = createCheckoutProvider(
			store,
			registration(discover),
			vi.fn(),
			() => clock,
		)({ directory });
		if (!shadow) throw new Error("Expected registered checkout");
		manager = shadow.manager;
		await shadow.warm({ directory, signal: new AbortController().signal });
		if (reason === "expired") clock = 60_000;
		const chat = session("chat");
		expect(manager.read(chat)).toBeNull();
		expect(discover).toHaveBeenCalledOnce();
		await manager.prepare(chat);
		expect(discover).toHaveBeenCalledTimes(2);
		expect(manager.read(chat)).toEqual(facts);
	},
);

it("hands off setup once without extending freshness or sharing a session", async () => {
	let clock = 0;
	const discover = vi.fn(async () => facts);
	const factory = createCheckoutProvider(store, registration(discover), vi.fn(), () => clock);
	const shadow = factory({ directory });
	if (!shadow) throw new Error("Expected registered checkout");
	manager = shadow.manager;
	const controller = new AbortController();
	await shadow.warm({ directory, signal: controller.signal });
	const chat = session("one");
	expect(manager.read(chat)).toBeNull();
	clock = 59999;
	await manager.prepare(chat);
	expect(manager.read(chat)).toEqual(facts);
	expect(manager.read(session("two"))).toBeNull();
	expect(discover).toHaveBeenCalledOnce();
	await manager.prepare(session("two"));
	expect(discover).toHaveBeenCalledTimes(2);
	clock++;
	expect(manager.read(chat)).toBeNull();
	expect(manager.read(session("two"))).toEqual(facts);
	controller.abort();
	expect(manager.read(session("two"))).toBeNull();
});

it.each(["abort", "delete", "drift", "stop", "owner"])(
	"rejects pending setup after %s",
	async (reason) => {
		const gate = Promise.withResolvers<typeof facts>();
		const discover = vi.fn((_signal: AbortSignal) => gate.promise);
		const factory = createCheckoutProvider(store, registration(discover), vi.fn());
		const shadow = factory({ directory });
		if (!shadow) throw new Error("Expected registered checkout");
		manager = shadow.manager;
		const controller = new AbortController();
		const warming = shadow.warm({ directory, signal: controller.signal });
		const chat = session("chat");
		expect(manager.prepare(chat)).toBe(warming);
		expect(manager.read(chat)).toBeNull();
		if (reason === "abort") controller.abort();
		if (reason === "delete") manager.invalidate(chat.sessionID);
		if (reason === "stop") manager.stop();
		if (reason === "drift") writeFileSync(join(directory, "package.json"), "{}");
		if (reason === "owner") {
			ensureLocalIdentitySwitchSchema(store.db);
			store.db
				.prepare(
					"INSERT INTO local_identity_generation(id,actor_id,generation,updated_at) VALUES(1,?,2,?)",
				)
				.run("other-owner", new Date().toISOString());
		}
		gate.resolve(facts);
		await warming;
		expect(manager.read(chat)).toBeNull();
		expect(discover).toHaveBeenCalledOnce();
		expect(discover.mock.calls[0][0].aborted).toBe(true);
	},
);

it("coalesces one session without sharing evidence or blocking another in the same checkout", async () => {
	const gate = Promise.withResolvers<typeof facts>();
	const discover = vi.fn(async () => facts).mockImplementationOnce(() => gate.promise);
	manager = createCheckoutManager(store, [registration(discover)]);
	const a = session("one"),
		b = session("two");
	const pending = manager.prepare(a);
	expect(manager.prepare(a)).toBe(pending);
	await manager.prepare(b);
	expect(manager.read(a)).toBeNull();
	expect(manager.read(b)).toEqual(facts);
	gate.resolve(facts);
	await pending;
	expect(manager.read(a)).toEqual(facts);
	expect(manager.read(a)).not.toBe(manager.read(b));
	await manager.prepare(b);
	expect(discover).toHaveBeenCalledTimes(2);
	manager.invalidate(a.sessionID);
	expect(manager.read(a)).toBeNull();
	expect(manager.read(b)).toEqual(facts);
});

it("retires a moved session and ignores a late result even after moving back", async () => {
	const other = join(directory, "other");
	mkdirSync(other);
	const gate = Promise.withResolvers<typeof facts>();
	const discover = vi
		.fn(async (_signal: AbortSignal) => facts)
		.mockImplementationOnce(() => gate.promise);
	const second = { ...facts, repositoryIdentity: "fixture/other" };
	manager = createCheckoutManager(store, [
		registration(discover),
		registration(async () => second, other),
	]);
	const first = session("moving"),
		moved = session("moving", other);
	const old = manager.prepare(first);
	await manager.prepare(moved);
	expect(discover.mock.calls[0][0].aborted).toBe(true);
	expect(manager.read(moved)).toEqual(second);
	expect(manager.read(first)).toBeNull();
	await manager.prepare(first);
	gate.resolve(second);
	await old;
	expect(manager.read(first)).toEqual(facts);
	await manager.prepare(session("moving", join(directory, "unknown")));
	expect(manager.read(first)).toBeNull();
	expect(discover).toHaveBeenCalledTimes(2);
});

it("requires a new host event after expiry, manifest drift or failed discovery", async () => {
	let clock = 0;
	const discover = vi.fn(async () => facts);
	manager = createCheckoutManager(store, [registration(discover)], () => clock);
	const chat = session("chat");
	await manager.prepare(chat);
	clock = 59999;
	expect(manager.read(chat)).toEqual(facts);
	clock++;
	expect(manager.read(chat)).toBeNull();
	expect(discover).toHaveBeenCalledTimes(1);
	await manager.prepare(chat);
	expect(manager.read(chat)).toEqual(facts);
	writeFileSync(join(directory, "package.json"), "{}");
	expect(manager.read(chat)).toBeNull();
	discover.mockRejectedValueOnce(new Error("offline"));
	await manager.prepare(chat);
	expect(manager.read(chat)).toBeNull();
	await manager.prepare(chat);
	expect(manager.read(chat)).toEqual(facts);
});

it("limits outstanding work including aborted jobs and evicts only idle entries", async () => {
	const gate = Promise.withResolvers<typeof facts>();
	const discover = vi.fn(async () => gate.promise);
	manager = createCheckoutManager(store, [registration(discover)]);
	const pending = Array.from({ length: 16 }, (_, i) => manager.prepare(session(String(i))));
	manager.invalidate("0");
	expect(manager.prepare(session("extra"))).toBeUndefined();
	expect(discover).toHaveBeenCalledTimes(16);
	gate.resolve(facts);
	await Promise.all(pending);
	await manager.prepare(session("extra"));
	await manager.prepare(session("another"));
	expect(manager.read(session("1"))).toBeNull();
	expect(manager.read(session("2"))).toEqual(facts);
	expect(manager.read(session("another"))).toEqual(facts);
});

it.each(["shutdown", "owner change"] as const)(
	"cancels pending and cached observations on %s",
	async (reason) => {
		const gate = Promise.withResolvers<typeof facts>();
		const discover = vi
			.fn(async (_signal: AbortSignal) => gate.promise)
			.mockResolvedValueOnce(facts);
		manager = createCheckoutManager(store, [registration(discover)]);
		await manager.prepare(session("ready"));
		const pending = manager.prepare(session("waiting"));
		if (reason === "shutdown") manager.stop();
		else {
			ensureLocalIdentitySwitchSchema(store.db);
			store.db
				.prepare(
					"INSERT INTO local_identity_generation(id,actor_id,generation,updated_at) VALUES(1,?,2,?)",
				)
				.run("other-owner", new Date().toISOString());
		}
		expect(manager.read(session("ready"))).toBeNull();
		expect(discover.mock.calls[1][0].aborted).toBe(true);
		gate.resolve(facts);
		await pending;
		expect(manager.read(session("waiting"))).toBeNull();
		expect(manager.prepare(session("later"))).toBeUndefined();
		expect(store.db.open).toBe(true);
	},
);
