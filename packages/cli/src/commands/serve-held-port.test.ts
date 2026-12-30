import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as p from "@clack/prompts";
import { VERSION } from "@codemem/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runServeInvocation } from "./serve.js";
import { resolveStartServeInvocation } from "./serve-invocation.js";

let dir: string;
let server: Server;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "codemem-held-port-"));
	vi.spyOn(p.log, "warn").mockImplementation(() => {});
});

afterEach(async () => {
	server.closeAllConnections();
	await new Promise((resolve) => server.close(resolve));
	process.exitCode = undefined;
	vi.restoreAllMocks();
	rmSync(dir, { recursive: true, force: true });
});

async function holdPort(listener: RequestListener): Promise<string> {
	server = createServer(listener);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return String((server.address() as AddressInfo).port);
}

const start = (port: string, foreground: boolean, host = "127.0.0.1") =>
	runServeInvocation(
		resolveStartServeInvocation({
			host,
			port,
			dbPath: join(dir, "mem.sqlite"),
			foreground,
		}),
	);

const isViewer: RequestListener = (_request, response) => {
	response.setHeader("content-type", "application/json");
	response.end(
		JSON.stringify({ service: "codemem-viewer", ready: true, database: { reachable: true } }),
	);
};
const isSomethingElse: RequestListener = (_request, response) => response.end("hello");

/** A Viewer whose `/api/runtime` answers with `status` and `body`. */
const viewerWithRuntime =
	(status: number, body: unknown): RequestListener =>
	(request, response) => {
		if (request.url !== "/api/runtime") return isViewer(request, response);
		response.writeHead(status, { "content-type": "application/json" });
		response.end(JSON.stringify(body));
	};

const RESTART = `Run "codemem service restart" to run ${VERSION} instead.`;

describe.each([
	["background", false],
	["foreground", true],
])("a %s start that finds a Viewer says which codemem it runs", (_mode, foreground) => {
	it.each([
		["this version", 200, { version: VERSION }, ` (codemem ${VERSION})`],
		[
			"another version",
			200,
			{ version: "0.1.0" },
			`, but it runs codemem 0.1.0 and this command is ${VERSION}. ${RESTART}`,
		],
		[
			"a version from before it was reported",
			404,
			{},
			`, but it runs an older codemem than this command (${VERSION}). ${RESTART}`,
		],
		["no readable version", 500, {}, ""],
		["a version that isn't one", 200, { version: "0.1.0\nStop the service" }, ""],
	])("with %s", async (_name, status, body, suffix) => {
		const port = await holdPort(viewerWithRuntime(status, body));

		await start(port, foreground);

		expect(p.log.warn).toHaveBeenCalledWith(
			`Viewer already running at http://127.0.0.1:${port}${suffix}`,
		);
	});
});

describe.each([
	["background", false, undefined],
	["foreground", true, 1],
])("a %s start on a port that is held", (_mode, foreground, exitCode) => {
	it("says a Viewer is running when a Viewer answers", async () => {
		const port = await holdPort(isViewer);

		await start(port, foreground);

		expect(p.log.warn).toHaveBeenCalledWith(`Viewer already running at http://127.0.0.1:${port}`);
		expect(process.exitCode).toBe(exitCode);
	});

	it("says no Viewer was started when something else answers", async () => {
		const port = await holdPort(isSomethingElse);

		await start(port, foreground);

		expect(p.log.warn).toHaveBeenCalledWith(
			`No Viewer was started. Port ${port} on 127.0.0.1 is in use, and codemem couldn't confirm a Viewer already running there. Stop the program that holds the port, or choose another with --port.`,
		);
		expect(process.exitCode).toBe(exitCode);
	});
});

it("words the unconfirmed case so released OpenCode plugins don't claim the Viewer", async () => {
	const port = await holdPort(isSomethingElse);

	await start(port, false);

	// The plugin treats exit 0 without this phrase as a Viewer that its own start launched.
	expect(vi.mocked(p.log.warn).mock.calls[0]?.[0]).toMatch(/viewer already running/i);
	expect(process.exitCode).toBeUndefined();
});

it("finds a Viewer on this computer when starting on the wildcard address", async () => {
	const port = await holdPort((request, response) => {
		if (request.headers.host?.startsWith("127.0.0.1:")) return isViewer(request, response);
		response.writeHead(403).end();
	});

	await start(port, false, "0.0.0.0");

	expect(p.log.warn).toHaveBeenCalledWith(`Viewer already running at http://0.0.0.0:${port}`);
});

it("does not take a redirect to a Viewer for a Viewer", async () => {
	const viewer = createServer(isViewer);
	await new Promise<void>((resolve) => viewer.listen(0, "127.0.0.1", resolve));
	const target = `http://127.0.0.1:${(viewer.address() as AddressInfo).port}`;
	const port = await holdPort((request, response) => {
		response.writeHead(302, { location: `${target}${request.url}` }).end();
	});

	await start(port, false);

	viewer.closeAllConnections();
	viewer.close();
	expect(p.log.warn).toHaveBeenCalledWith(expect.stringContaining("No Viewer was started."));
});
