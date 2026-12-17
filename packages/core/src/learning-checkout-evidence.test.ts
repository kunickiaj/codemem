import { mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCheckoutEvidence, createSessionCheckout } from "./learning-checkout-evidence.js";
import { ensureLocalIdentitySwitchSchema } from "./local-identity-switch.js";
import { MemoryStore } from "./store.js";

let directory: string;
const facts = { repositoryIdentity: "fixture/engine", version: "4.1.11" };
beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "checkout-evidence-"));
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

it("rejects changes during discovery and never discovers during reads", async () => {
	const cache = createCheckoutEvidence();
	const manifest = join(directory, "package.json");
	const inputs = { directory, paths: [manifest] };
	const discover = vi.fn(() => facts);
	expect(
		await cache.refresh(inputs, () => {
			writeFileSync(manifest, "{}");
			return facts;
		}),
	).toBeNull();
	const prepared = await cache.refresh(inputs, discover);
	expect(prepared).toEqual(facts);
	expect(cache.read(directory)).toBe(prepared);
	expect(cache.read(join(directory, "other"))).toBeNull();
	renameSync(manifest, join(directory, "previous"));
	expect(cache.read(directory)).toBeNull();
	expect(discover).toHaveBeenCalledTimes(1);
});

it("discards the previous generation even when a refresh fails or runs past expiry", async () => {
	let time = 0;
	const cache = createCheckoutEvidence(() => time);
	const inputs = { directory, paths: [] };
	expect(await cache.refresh(inputs, () => facts)).toEqual(facts);
	expect(
		await cache.refresh(inputs, () => {
			throw new Error("unavailable");
		}),
	).toBeNull();
	expect(cache.read(directory)).toBeNull();
	expect(
		await cache.refresh(inputs, () => {
			time += 60000;
			return facts;
		}),
	).toBeNull();
	expect(cache.read(directory)).toBeNull();
});

it("requires new preparation after a link is replaced, even with the same target", async () => {
	const link = join(directory, "vitest");
	const cache = createCheckoutEvidence();
	symlinkSync("install", link, "dir");
	expect(await cache.refresh({ directory, paths: [link] }, () => facts)).toEqual(facts);
	renameSync(link, join(directory, "old"));
	symlinkSync("install", link, "dir");
	expect(cache.read(directory)).toBeNull();
});

it("declines an oversized watch list before running discovery", async () => {
	const discover = vi.fn(() => facts);
	const paths = Array.from({ length: 64 }, (_, i) => join(directory, String(i)));
	expect(await createCheckoutEvidence().refresh({ directory, paths }, discover)).toBeNull();
	expect(discover).not.toHaveBeenCalled();
});

describe("session checkout", () => {
	let store: MemoryStore;
	beforeEach(() => {
		store = new MemoryStore(":memory:", { keysDir: join(directory, "keys") });
	});
	afterEach(() => store.close());

	function setup() {
		const session = { directory, sessionID: "first" };
		const discover = vi.fn(async (_signal: AbortSignal) => facts);
		const trigger = createSessionCheckout(store, { directory, paths: [] }, discover);
		return { session, discover, trigger };
	}

	it("ignores foreign directories and blank IDs without displacing the active session", async () => {
		const { session, discover, trigger } = setup();
		expect(await trigger.created(session)).toEqual(facts);
		const foreign = { ...session, directory: join(directory, "foreign") };
		await expect(trigger.created(foreign)).resolves.toBeNull();
		await expect(trigger.created({ ...session, sessionID: "  " })).resolves.toBeNull();
		expect(discover).toHaveBeenCalledTimes(1);
		expect(trigger.read(foreign)).toBeNull();
		expect(trigger.read({ ...session, sessionID: "other" })).toBeNull();
		expect(trigger.read(session)).toEqual(facts);
	});

	it("aborts a superseded discovery and ignores its late result", async () => {
		const { session, discover, trigger } = setup();
		const first = Promise.withResolvers<typeof facts>();
		discover.mockImplementationOnce(() => first.promise);
		const pending = trigger.created(session);
		const next = { ...session, sessionID: "second" };
		expect(await trigger.created(next)).toEqual(facts);
		expect(discover.mock.calls[0]?.[0].aborted).toBe(true);
		first.resolve({ ...facts, version: "1.0.0" });
		expect(await pending).toBeNull();
		expect(trigger.read(session)).toBeNull();
		expect(trigger.read(next)).toEqual(facts);
	});

	it("stops pending discovery and declines future sessions", async () => {
		const { session, discover, trigger } = setup();
		const pending = trigger.created(session);
		trigger.stop();
		expect(discover.mock.calls[0]?.[0].aborted).toBe(true);
		expect(await pending).toBeNull();
		expect(trigger.read(session)).toBeNull();
		await expect(trigger.created(session)).resolves.toBeNull();
		expect(discover).toHaveBeenCalledTimes(1);
	});

	it("permanently retires pending evidence when the persisted owner changes", async () => {
		const { session, discover, trigger } = setup();
		const pending = trigger.created(session);
		ensureLocalIdentitySwitchSchema(store.db);
		store.db
			.prepare(
				"INSERT INTO local_identity_generation(id,actor_id,generation,updated_at) VALUES(1,?,2,?)",
			)
			.run("other-owner", "2026-04-01T00:00:00.000Z");
		expect(await pending).toBeNull();
		expect(trigger.read(session)).toBeNull();
		store.db
			.prepare("UPDATE local_identity_generation SET actor_id=?, generation=3 WHERE id=1")
			.run(store.actorId);
		await expect(trigger.created(session)).resolves.toBeNull();
		expect(discover).toHaveBeenCalledTimes(1);
	});
});
