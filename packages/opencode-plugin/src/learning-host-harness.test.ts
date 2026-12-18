import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { observeHost, rollbackTickets } from "./learning-host-harness.js";

const { launch, inspect } = vi.hoisted(() => ({
	launch: vi.fn(() => {
		throw new Error("host launch intercepted");
	}),
	inspect: vi.fn(),
}));
vi.mock("node:child_process", () => ({ execFile: launch }));
vi.mock("node:os", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:os")>()),
	userInfo: () => ({ username: "fixture" }),
}));
vi.mock("node:fs", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:fs")>()),
	lstatSync: inspect,
}));

const roots: string[] = [];
afterEach(() => {
	vi.unstubAllEnvs();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	vi.resetAllMocks();
});

function pilot() {
	const parent = mkdtempSync(join(tmpdir(), "learning-host-isolation-"));
	roots.push(parent);
	const root = join(parent, "checkout");
	mkdirSync(root);
	return { parent, root, run: () => observeHost(parent, root, "test", null, async () => null) };
}

it("rejects overlapping context requests before a retry probe", async () => {
	const { parent, root } = pilot();
	const exchange = rollbackTickets(
		{
			root,
			adapter: {
				viewer: { home: parent, port: 0, db: ":memory:", config: join(parent, "config.json") },
				enabled: () => true,
				onRetryProbe: vi.fn(),
			},
			select: async () => async () => ({ text: "candidate", singleUse: true }),
		},
		[],
	);
	const headers = { "x-fixture-directory": root };
	await exchange("session", headers);
	await expect(exchange("session", headers)).rejects.toThrow("Overlapping host attempts");
});

it("disables ancestor discovery and passes only the explicit fixture config", async () => {
	vi.stubEnv("LEARNING_PARENT_ONLY", "synthetic");
	const { parent, root, run } = pilot();
	await expect(run()).rejects.toThrow("host launch intercepted");
	expect(launch).not.toHaveBeenCalledWith(
		expect.anything(),
		expect.anything(),
		expect.objectContaining({
			env: expect.objectContaining({ LEARNING_PARENT_ONLY: "synthetic" }),
		}),
		expect.anything(),
	);
	expect(launch).toHaveBeenCalledWith(
		expect.anything(),
		expect.anything(),
		expect.objectContaining({
			env: expect.objectContaining({
				HOME: expect.stringContaining(join(parent, "host-")),
				OPENCODE_CONFIG: join(root, "opencode.json"),
				OPENCODE_DISABLE_PROJECT_CONFIG: "true",
			}),
		}),
		expect.anything(),
	);
});

it.each(["present", "unreadable"])(
	"refuses to launch with %s external configuration",
	async (state) => {
		inspect.mockImplementation(() => {
			if (state === "present") return {};
			throw Object.assign(new Error("unreadable"), { code: "EACCES" });
		});
		await expect(pilot().run()).rejects.toThrow("Cannot isolate OpenCode");
		expect(launch).not.toHaveBeenCalled();
	},
);
