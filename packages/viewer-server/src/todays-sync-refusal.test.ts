import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createSyncApp } from "./sync-app.js";
import { createSyncChannelDispatcher } from "./sync-channel-dispatch.js";
import {
	bytes,
	channelStore,
	json,
	memoryOp,
	SCOPE,
	signedRequest,
} from "./sync-channel-dispatch-test-fixtures.js";

const pair = vi.hoisted(() => ({ neverHadCoordinator: false }));
// These devices share through a coordinator and set up only what they check of it.
vi.mock("../../core/src/coordinator-settings.js", () => ({ coordinatorGap: () => null }));
vi.mock("../../core/src/coordinator-history.js", async (original) => {
	const real = await original<typeof import("../../core/src/coordinator-history.js")>();
	const deviceHasCoordinatorHistory: typeof real.deviceHasCoordinatorHistory = (db, id) =>
		!pair.neverHadCoordinator && real.deviceHasCoordinatorHistory(db, id);
	return { ...real, deviceHasCoordinatorHistory };
});

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.unstubAllEnvs();
	pair.neverHadCoordinator = false;
});

type Request = ReturnType<typeof signedRequest>;
const STATUS = `/v1/status?scope_id=${SCOPE}`;

/** A device and a paired peer that a coordinator vouched for, both in one Space. */
async function serving() {
	const f = await channelStore();
	cleanups.push(f.cleanup);
	const relay = createSyncChannelDispatcher({ storeFactory: f.storeFactory });
	const noise = createSyncChannelDispatcher({ storeFactory: f.storeFactory, mode: "noise-direct" });
	const direct = (request: ReturnType<typeof signedRequest>) =>
		noise({ ...request, peerDeviceId: f.peerDeviceId });
	const push = () =>
		signedRequest(f, {
			method: "POST",
			target: "/v1/ops",
			bodyBytes: bytes({ scope_id: SCOPE, sync_capability: "scoped", ops: [memoryOp(f)] }),
		});
	// A pull of changes, a push of changes and a snapshot.
	const requests = () => [
		signedRequest(f),
		push(),
		signedRequest(f, { target: `/v1/snapshot?scope_id=${SCOPE}` }),
	];
	const stored = () => f.store.db.prepare("SELECT COUNT(*) FROM memory_items").pluck().get();
	const pairWithoutCoordinator = () => {
		pair.neverHadCoordinator = true;
	};
	const turnExchangeOff = () => {
		const config = join(dirname(f.peerKeysDir), "config.json");
		writeFileSync(config, JSON.stringify({ sync_exchange: false }));
		vi.stubEnv("CODEMEM_CONFIG", config);
	};
	return { ...f, relay, direct, requests, stored, pairWithoutCoordinator, turnExchangeOff };
}

it.each(["relay", "direct"] as const)(
	"refuses a group peer today's changes and snapshots over %s, and stores nothing",
	async (transport) => {
		const f = await serving();

		for (const request of f.requests()) {
			const response = await f[transport](request);

			expect(response.status).toBe(409);
			expect(json(response)).toEqual({ error: "exchange_required" });
		}
		expect(f.stored()).toBe(0);
		expect((await f[transport](signedRequest(f, { target: STATUS }))).status).toBe(200);
	},
);

/** What a sender that can't prove which device it is can put in its headers. */
const UNPROVEN: Record<string, (signed: Record<string, string>) => Record<string, string>> = {
	"no signature": () => ({}),
	"the group peer's name and a signature that isn't its own": (signed) =>
		Object.fromEntries(
			Object.entries(signed).map(([name, value]) => [
				name,
				/signature/i.test(name) ? "v3:forged" : value,
			]),
		),
};

it.each(Object.keys(UNPROVEN))(
	"answers a /v1 request with %s by 401, and doesn't say how the peer syncs",
	async (proof) => {
		const f = await serving();
		const plain = createSyncApp({ storeFactory: f.storeFactory });

		for (const { method, url, headers: signed, bodyBytes } of f.requests()) {
			const headers = UNPROVEN[proof]?.(signed as Record<string, string>);
			const body = method === "POST" ? Buffer.from(bodyBytes) : undefined;
			const response = await plain.fetch(new Request(url, { method, headers, body }));

			expect(response.status).toBe(401);
			expect(await response.json()).toEqual({ error: "unauthorized" });
			expect(JSON.stringify([...response.headers])).not.toMatch(/exchange_required|other_pair/);
		}
		expect(f.stored()).toBe(0);
	},
);

it.each(["relay", "direct"] as const)(
	"serves a group peer over %s while the exchange is off here",
	async (transport) => {
		const f = await serving();
		f.turnExchangeOff();

		const [pull, pushed, snapshot] = f.requests() as [Request, Request, Request];
		for (const request of [pull, pushed]) expect((await f[transport](request)).status).toBe(200);
		expect(json(await f[transport](snapshot))).not.toHaveProperty("error", "exchange_required");
		expect(f.stored()).toBe(1);
	},
);

it("refuses a pair without a coordinator over the relay, and serves it directly", async () => {
	const f = await serving();
	f.pairWithoutCoordinator();

	for (const request of f.requests()) {
		const response = await f.relay(request);

		expect(response.status).toBe(409);
		expect(json(response)).toEqual({ error: "other_pair_kind" });
	}
	expect(f.stored()).toBe(0);
	const [pull, pushed] = f.requests() as [Request, Request, Request];
	for (const request of [pull, pushed]) expect((await f.direct(request)).status).toBe(200);
	expect(f.stored()).toBe(1);
});
