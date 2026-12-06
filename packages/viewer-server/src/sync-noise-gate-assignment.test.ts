import { EventEmitter } from "node:events";
import type { Server } from "node:http";
import { afterEach, expect, it, vi } from "vitest";

const dispatcher = vi.hoisted(() => ({ options: [] as Record<string, unknown>[] }));

vi.mock("./sync-channel-dispatch.js", () => ({
	createSyncChannelDispatcher: (options: Record<string, unknown>) => {
		dispatcher.options.push(options);
		return vi.fn();
	},
}));

const { attachDirectNoiseGate } = await import("./sync-noise-gate.js");

afterEach(() => {
	dispatcher.options.length = 0;
});

function attach(options: { privateProjectAssignment?: boolean; scopes?: string[] }) {
	attachDirectNoiseGate(
		new EventEmitter() as unknown as Server,
		{
			storeFactory: vi.fn(),
			...(options.privateProjectAssignment !== undefined && {
				privateProjectAssignment: options.privateProjectAssignment,
			}),
			...(options.scopes && { legacySourceScopeIds: new Set(options.scopes) }),
		},
		{ limiter: undefined as never, perMinute: undefined, settle: vi.fn() },
		() => "127.0.0.1",
	);
	return dispatcher.options.at(-1) ?? {};
}

it.each([
	["Space migration, with no Space IDs", { privateProjectAssignment: true }, true],
	["a test fixture's Space IDs", { scopes: ["space"] }, true],
	["neither", {}, false],
])("serves the private Project name on the direct listener for %s", (_case, options, served) => {
	expect(attach(options).privateProjectAssignment).toBe(served);
});
