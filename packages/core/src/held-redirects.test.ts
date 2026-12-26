/* A redirect doesn't send the text of stored memories again once access to them ended. */
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { askWhileReadable, postWhileReadable, SourcesUnavailableError } from "./held-sources.js";
import { ObserverClient } from "./observer-client.js";

const service = vi.hoisted(() => ({ url: "" }));
vi.mock("@opencode/client/service", () => ({
	Service: { discover: async () => ({ url: service.url }), headers: () => ({}) },
}));

let servers: Server[] = [];
let received: Array<{ body: string; headers: IncomingMessage["headers"]; method?: string }> = [];
let onRedirect: () => void = () => {};
let first = "";
let second = "";

async function listen(answer: (request: IncomingMessage, body: string) => [number, string]) {
	const server = createServer(async (request, response) => {
		let body = "";
		for await (const part of request) body += part;
		const [status, location] = answer(request, body);
		if (location) response.setHeader("location", location);
		response.writeHead(status, { "content-type": "application/json" });
		response.end(JSON.stringify({ text: "answer", choices: [{ message: { content: "answer" } }] }));
	});
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeEach(async () => {
	servers = [];
	received = [];
	onRedirect = () => {};
	second = await listen(({ headers, method }, body) => {
		received.push({ body, headers, method });
		return [200, ""];
	});
	first = await listen((request) => {
		// Only the request with the prompt is redirected.
		if (request.method !== "POST") return [404, ""];
		onRedirect();
		return [308, `${second}${request.url}`];
	});
	service.url = first;
});

afterEach(async () => {
	for (const server of servers) {
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
	}
});

const client = (runtime: string) =>
	new ObserverClient({
		observerProvider: "openai",
		observerModel: "fixture-model",
		observerRuntime: runtime,
		observerApiKey: "fixture-key",
		observerBaseUrl: first,
		observerMaxChars: 12_000,
		observerMaxTokens: 4_000,
		observerHeaders: {},
		observerAuthSource: "auto",
		observerAuthFile: null,
		observerAuthCommand: [],
		observerAuthTimeoutMs: 1500,
		observerAuthCacheTtlS: 300,
	});

type StreamingClient = { _fetchSSE(...args: unknown[]): Promise<unknown> };

it.each<[string, () => Promise<unknown>]>([
	["an API", () => client("api_http").observe("system", "prompt-text")],
	[
		"a streaming account",
		() =>
			(client("api_http") as unknown as StreamingClient)._fetchSSE(
				first,
				{},
				{ prompt: "prompt-text" },
				() => null,
				{ providerLabel: "Fixture", authErrorMessage: "" },
			),
	],
	["the OpenCode service", () => client("opencode_v2").observe("system", "prompt-text")],
])("asks again before it follows a redirect of %s", async (_name, request) => {
	await askWhileReadable(() => true, request);
	expect(received.at(-1)?.body).toContain("prompt-text");
	received = [];
	let readable = true;
	onRedirect = () => {
		readable = false;
	};
	await expect(askWhileReadable(() => readable, request)).rejects.toThrow(SourcesUnavailableError);
	expect(received).toEqual([]);
});

it("sends no credentials to another origin, whatever their header is called", async () => {
	const headers = {
		Authorization: "Bearer fixture-secret",
		Cookie: "a=fixture-secret",
		Host: "fixture-secret.example",
		"x-api-key": "fixture-secret",
		"x-team-gateway": "fixture-secret",
		"anthropic-version": "2023-06-01",
		"content-type": "application/json",
	};
	const response = await postWhileReadable(first, { headers, body: "text" });
	expect(response.status).toBe(200);
	expect(received).toMatchObject([
		{
			body: "text",
			method: "POST",
			headers: { "anthropic-version": "2023-06-01", "content-type": "application/json" },
		},
	]);
	expect(JSON.stringify(received[0]?.headers)).not.toContain("fixture-secret");
});

it("sends no credential in a header that another origin gets, over several hops", async () => {
	const hop = await listen(({ url }) => [307, `${second}${url}`]);
	const start = await listen(({ url }) => [308, `${hop}${url}`]);
	const headers = {
		Accept: "fixture-secret",
		"anthropic-version": "fixture-secret",
		"content-type": "application/json",
	};
	expect((await postWhileReadable(start, { headers, body: "text" })).status).toBe(200);
	expect(received).toMatchObject([
		{ body: "text", headers: { "content-type": "application/json" } },
	]);
	expect(JSON.stringify(received[0]?.headers)).not.toContain("fixture-secret");
});

it("keeps all headers for the same origin", async () => {
	const seen: Array<string | string[] | undefined> = [];
	const same: string = await listen((request) => {
		seen.push(request.headers["x-api-key"]);
		return request.url === "/moved" ? [200, ""] : [307, "/moved"];
	});
	const headers = { "x-api-key": "fixture-key" };
	expect((await postWhileReadable(same, { headers, body: "text" })).status).toBe(200);
	expect(seen).toEqual(["fixture-key", "fixture-key"]);
});

it("gives up on endless redirects", async () => {
	let requests = 0;
	const loop: string = await listen(() => {
		requests += 1;
		return [307, "/again"];
	});
	const response = await postWhileReadable(loop, { body: "text" });
	expect(response.status).toBe(307);
	expect(requests).toBe(6);
});
