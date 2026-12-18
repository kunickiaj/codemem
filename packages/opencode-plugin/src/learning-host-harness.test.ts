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

it("reserves the first selection before yielding and redeems it only once", async () => {
	const { root } = pilot();
	const finish = vi.fn(async () => ({ text: "first", singleUse: true }));
	const select = vi.fn(async () => finish);
	const exchange = rollbackTickets({ root, select }, []);
	const headers = { "x-fixture-directory": root, "x-fixture-removed": "0" };
	const first = exchange("session", headers);
	await expect(exchange("session", headers)).rejects.toThrow("Overlapping host attempts");
	expect(select).toHaveBeenCalledOnce();
	const result = await first;
	if (!("ticket" in result) || typeof result.ticket !== "string")
		throw new Error("Missing first ticket");
	const redeem = { ...headers, "x-fixture-ticket": result.ticket };
	await expect(exchange("session", redeem)).resolves.toEqual({ text: "first", singleUse: true });
	await expect(exchange("session", redeem)).rejects.toThrow("Invalid rollback ticket");
	expect(finish).toHaveBeenCalledOnce();
});

it("allows a fresh selection after a failed attempt", async () => {
	const { root } = pilot();
	const select = vi
		.fn(async () => async () => ({ text: "fresh", singleUse: true }))
		.mockRejectedValueOnce(new Error("Selection failed"));
	const exchange = rollbackTickets({ root, select }, []);
	const headers = { "x-fixture-directory": root, "x-fixture-removed": "0" };
	await expect(exchange("session", headers)).rejects.toThrow("Selection failed");
	await expect(exchange("session", headers)).resolves.toMatchObject({ ticket: expect.any(String) });
	expect(select).toHaveBeenCalledTimes(2);
});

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
