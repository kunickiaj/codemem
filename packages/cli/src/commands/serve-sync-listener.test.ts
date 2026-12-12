import { expect, it, vi } from "vitest";
import { fixtureSourceScopeIds, serveRelayOptions, syncListenerOptions } from "./serve.js";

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

it.each([
	["Space migration", true, false],
	["a test fixture", false, true],
])("limits the listener to its Spaces only for %s", (_case, spaceMigration, narrowed) => {
	const serverModule = {
		createSyncListenerLimiter: vi.fn(() => ({ check: () => ({ allowed: true, retryAfterS: 0 }) })),
		createSyncApp: vi.fn((_options: Record<string, unknown>) => ({ fetch: vi.fn() })),
		createGuardedSyncServer: vi.fn((_options: { directNoise: Record<string, unknown> }) => vi.fn()),
	};
	const selection = {
		groupId: "group",
		coordinatorUrl: "https://coordinator.example.test",
		sourceScopeIds: new Set(["space"]),
		...(spaceMigration && { spaceMigration: true as const }),
	};

	syncListenerOptions(
		serverModule as unknown as Parameters<typeof syncListenerOptions>[0],
		{ storeFactory: vi.fn() } as unknown as Parameters<typeof syncListenerOptions>[1],
		{ syncHost: "127.0.0.1", syncPort: 7337, spaceMigrationSelection: selection },
	);

	// A Space migration names every older Space, so narrowing would put all sync on relay.
	const app = serverModule.createSyncApp.mock.calls[0]?.[0] ?? {};
	const server = serverModule.createGuardedSyncServer.mock.calls[0]?.[0];
	expect("legacySourceOpsScopeIds" in app).toBe(narrowed);
	expect("legacySourceScopeIds" in (server?.directNoise ?? {})).toBe(narrowed);
	// Either way, the admin device serves the move's Project name to the other devices.
	expect(server?.directNoise.privateProjectAssignment).toBe(true);
	expect(fixtureSourceScopeIds(selection)).toBe(narrowed ? selection.sourceScopeIds : undefined);
});

it.each([
	["Space migration", { spaceMigration: true as const }, true],
	["a test fixture", {}, true],
	["ordinary sync", undefined, false],
])("serves the Project name over relay for %s", (_case, kind, served) => {
	const selection = kind && {
		groupId: "group",
		coordinatorUrl: "https://coordinator.example.test",
		sourceScopeIds: new Set(["space"]),
		...kind,
	};
	const options = serveRelayOptions(
		{} as Parameters<typeof serveRelayOptions>[0],
		{},
		selection,
		new AbortController().signal,
	);
	expect(options.privateProjectAssignment === true).toBe(served);
});
