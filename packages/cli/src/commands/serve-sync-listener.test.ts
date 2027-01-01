import { expect, it, vi } from "vitest";
import { createServeSyncTransports, syncListenerOptions } from "./serve.js";

const built = vi.hoisted(() => ({ exchange: vi.fn() }));
vi.mock("@codemem/core", async (original) => ({
	...(await original<object>()),
	createDeviceExchangeServer: built.exchange,
}));

it("shares one listener limiter between the sync routes and the guarded server", () => {
	const limiter = { check: () => ({ allowed: true, retryAfterS: 0 }) };
	const createServer = vi.fn();
	const serverModule = {
		createSyncListenerLimiter: vi.fn(() => limiter),
		createSyncApp: vi.fn(() => ({ fetch: vi.fn() })),
		createGuardedSyncServer: vi.fn(() => createServer),
	};
	const storeFactory = vi.fn();

	const options = syncListenerOptions(
		serverModule as unknown as Parameters<typeof syncListenerOptions>[0],
		{ storeFactory } as unknown as Parameters<typeof syncListenerOptions>[1],
		{ syncHost: "127.0.0.1", syncPort: 7337 },
	);

	expect(serverModule.createSyncListenerLimiter).toHaveBeenCalledOnce();
	expect(serverModule.createSyncApp).toHaveBeenCalledWith(
		expect.objectContaining({ syncRequestRateLimit: { limiter } }),
	);
	expect(serverModule.createGuardedSyncServer).toHaveBeenCalledWith(
		expect.objectContaining({ limiter, directNoise: expect.objectContaining({ storeFactory }) }),
	);
	expect(options).toMatchObject({ hostname: "127.0.0.1", port: 7337, createServer });
});

it("answers the exchange with one server over the direct and the relay listener", () => {
	const exchange = vi.fn();
	built.exchange.mockReturnValue(exchange);
	const createViewerRelayReachability = vi.fn(() => null);
	const createGuardedSyncServer = vi.fn(() => vi.fn());
	const serverModule = {
		createSyncListenerLimiter: vi.fn(() => ({ check: vi.fn() })),
		createSyncApp: vi.fn(() => ({ fetch: vi.fn() })),
		createGuardedSyncServer,
	};
	const syncConfig = { syncEnabled: true, syncHost: "127.0.0.1", syncPort: 7337 };

	const transports = createServeSyncTransports(
		{ createViewerRelayReachability },
		{} as unknown as Parameters<typeof createServeSyncTransports>[1],
		{},
		syncConfig as unknown as Parameters<typeof createServeSyncTransports>[3],
		new AbortController().signal,
	);
	syncListenerOptions(
		serverModule as unknown as Parameters<typeof syncListenerOptions>[0],
		{ storeFactory: vi.fn() } as unknown as Parameters<typeof syncListenerOptions>[1],
		syncConfig,
		transports.exchange,
	);

	expect(built.exchange).toHaveBeenCalledOnce();
	expect(createViewerRelayReachability).toHaveBeenCalledWith(expect.objectContaining({ exchange }));
	expect(createGuardedSyncServer).toHaveBeenCalledWith(
		expect.objectContaining({ directNoise: expect.objectContaining({ exchange }) }),
	);
});
