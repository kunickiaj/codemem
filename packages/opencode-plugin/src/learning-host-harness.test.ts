import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, expectTypeOf, it, vi } from "vitest";
import {
	observeHost,
	rollbackProvider,
	rollbackTickets,
	syntheticWorkflowInput,
} from "./learning-host-harness.js";

it("requires exactly one source of recall selections", () => {
	type Plan = Parameters<typeof rollbackProvider>[0];
	expectTypeOf<{ root: string }>().not.toExtend<Plan>();
	expectTypeOf<{
		root: string;
		select: NonNullable<Plan["select"]>;
		supervisedExchange: () => void;
	}>().not.toExtend<Plan>();
});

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

it("passes only fixed synthetic prompt and fact literals to the workflow responder", () => {
	const prompt = "CI job shards true";
	const fact = "CI job shards sets continue-on-error to false in .github/workflows/ci.yml.";
	const user = { role: "user", content: `${prompt} extra text` };
	const system = { role: "system", content: `other context [codemem context]\n${fact} extra` };
	expect(syntheticWorkflowInput([system, user], 0)).toEqual({ prompt, fact });
	expect(() => syntheticWorkflowInput([user], 1)).toThrow("Unexpected workflow facts");
	expect(() => syntheticWorkflowInput([system, user], 3)).toThrow("Unexpected turn");
	const conflict = { ...system, content: system.content.replace("false", "true") };
	expect(() => syntheticWorkflowInput([system, conflict, user], 0)).toThrow(
		"Unexpected workflow facts",
	);
	const resume = { role: "user", content: "Resume the earlier task." };
	expect(syntheticWorkflowInput([{ ...system, role: "assistant" }, resume], 2)).toEqual({
		prompt: resume.content,
		fact: null,
	});
});

it("streams a successful first answer and expects resume instead of a retry", async () => {
	const afterSuccess = vi.fn(async () => {});
	const workflowAnswer = vi.fn(async () => "false");
	const respond = rollbackProvider(
		{ root: pilot().root, select: vi.fn(), afterSuccess, workflowAnswer },
		[],
	);
	const response = new ServerResponse(new IncomingMessage(new Socket()));
	const write = vi.spyOn(response, "write");
	const first = {
		role: "user",
		content:
			"CI job shards true\n[codemem context]\nCI job shards sets continue-on-error to false in .github/workflows/ci.yml.",
	};
	await respond(response, [first]);
	expect(response.statusCode).toBe(200);
	expect(response.writableEnded).toBe(true);
	expect(write).toHaveBeenCalledWith(expect.stringContaining('"content":"false"'));
	// Only the host process exiting can trigger the preference change.
	expect(afterSuccess).not.toHaveBeenCalled();
	await expect(
		respond(new ServerResponse(new IncomingMessage(new Socket())), [first]),
	).rejects.toThrow("Missing synthetic prompt");
	expect(workflowAnswer).toHaveBeenCalledOnce();
});

it("stops the workflow responder after a rejected input or answer", async () => {
	const messages = [
		{
			role: "user",
			content:
				"CI job shards true\n[codemem context]\nCI job shards sets continue-on-error to true in .github/workflows/ci.yml.",
		},
	];
	const workflowAnswer = vi.fn(async () => "maybe");
	const plan = { root: pilot().root, select: vi.fn(), workflowAnswer };
	const response = new ServerResponse(new IncomingMessage(new Socket()));
	const invalidInput = rollbackProvider(plan, []);
	await expect(invalidInput(response, [])).rejects.toThrow("Missing synthetic prompt");
	await expect(invalidInput(response, messages)).rejects.toThrow("Workflow responder stopped");
	expect(workflowAnswer).not.toHaveBeenCalled();
	const invalidAnswer = rollbackProvider(plan, []);
	await expect(invalidAnswer(response, messages)).rejects.toThrow("Unexpected workflow answer");
	await expect(invalidAnswer(response, messages)).rejects.toThrow("Workflow responder stopped");
	expect(workflowAnswer).toHaveBeenCalledOnce();
});

it("declines another selection when the socket reconnects after redemption", async () => {
	const { root } = pilot();
	const select = vi.fn(async () => async () => ({ text: "first", singleUse: true }));
	const exchange = rollbackTickets({ root, select, protocol: "websocket" }, []);
	const headers = { "x-fixture-directory": root, "x-fixture-removed": "0" };
	const first = await exchange("session", headers);
	if (!("ticket" in first) || typeof first.ticket !== "string") throw new Error("Missing ticket");
	await exchange("session", { ...headers, "x-fixture-ticket": first.ticket });
	await expect(exchange("session", headers)).resolves.toEqual({ ticket: null });
	expect(select).toHaveBeenCalledOnce();
});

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
