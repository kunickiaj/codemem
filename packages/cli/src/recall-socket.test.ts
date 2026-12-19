import { execFile } from "node:child_process";
import * as fs from "node:fs";
import { chmodSync, existsSync, statSync } from "node:fs";
import { connect, Server } from "node:net";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { socketRecallOwner } from "./recall-socket.js";

vi.mock("node:fs", async (original) => ({ ...(await original<typeof import("node:fs")>()) }));

const digest = "a".repeat(64);
const request = JSON.stringify(["session", "attempt", digest]);
const lifetimes = new Set<AbortController>();

afterEach(() => {
	vi.restoreAllMocks();
	for (const lifetime of lifetimes) lifetime.abort();
	lifetimes.clear();
});

async function fixture() {
	const suppression = new AbortController();
	const lifetime = new AbortController();
	lifetimes.add(lifetime);
	const publish = vi.fn<(path: string) => void>();
	const release = vi.fn((_session: string, attempt: string) =>
		attempt === "attempt" ? "correction" : undefined,
	);
	await socketRecallOwner(suppression.signal, publish).ready(release, lifetime.signal);
	const path = publish.mock.calls[0]?.[0];
	if (!path) throw new Error("Missing socket");
	return { path, release, lifetime, suppression };
}

function exchange(path: string, body: string) {
	return new Promise<string>((resolve, reject) => {
		const client = connect(path);
		let reply = "";
		client.on("data", (chunk) => {
			reply += chunk;
		});
		client.on("error", reject);
		client.once("close", () => resolve(reply));
		client.end(body);
	});
}

it.skipIf(!process.geteuid)(
	"passes only the requested turn to the owner on a private socket",
	async () => {
		const { path, release } = await fixture();
		expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
		expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(await exchange(path, request.replace("attempt", "other"))).toBe("null");
		expect(await exchange(path, request)).toBe('"correction"');
		expect(release).toHaveBeenLastCalledWith("session", "attempt", digest);
	},
);

it.skipIf(!process.geteuid)(
	"rejects malformed and oversized requests and changed permissions",
	async () => {
		const { path, release } = await fixture();
		for (const body of [
			"{",
			"[]",
			request + request,
			request.replace(digest, "bad"),
			request + " ".repeat(2048),
		]) {
			expect(["", "null"]).toContain(await exchange(path, body));
		}
		chmodSync(path, 0o640);
		expect(await exchange(path, request)).toBe("null");
		expect(release).not.toHaveBeenCalled();
	},
);

it.skipIf(!process.geteuid).each(["lifetime", "suppression"] as const)(
	"closes pending requests on %s cancellation",
	async (key) => {
		const host = await fixture();
		const client = connect(host.path);
		const closed = new Promise<void>((resolve) => client.once("close", () => resolve()));
		client.on("error", () => client.destroy());
		await new Promise<void>((resolve) => client.once("connect", resolve));
		client.write(request);
		host[key].abort();
		await closed;
		expect(host.release).not.toHaveBeenCalled();
		expect(existsSync(host.path)).toBe(false);
	},
);

it.skipIf(!process.geteuid)("cleans up when the host cannot publish the address", async () => {
	const suppression = new AbortController();
	let directory = "";
	const owner = socketRecallOwner(suppression.signal, (path) => {
		directory = dirname(path);
		throw new Error("Host unavailable");
	});
	try {
		await expect(owner.ready(vi.fn(), new AbortController().signal)).rejects.toThrow(
			"Host unavailable",
		);
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(directory).not.toBe("");
		expect(existsSync(directory)).toBe(false);
	} finally {
		suppression.abort();
	}
});

it.skipIf(!process.geteuid)(
	"releases only a matching fresh attempt to the outgoing copy in another process",
	async () => {
		const { path, release, suppression } = await fixture();
		const script = fileURLToPath(
			new URL("../../opencode-plugin/src/recall-socket.fixture.mjs", import.meta.url),
		);
		const send = async (mode: string) => {
			const { stdout } = await promisify(execFile)(process.execPath, [script, path, digest, mode], {
				timeout: 5000,
			});
			return stdout;
		};
		expect(await send("cache")).toBe("[codemem context]\nordinary");
		expect(await send("revoked")).toBe("[codemem context]\nordinary");
		expect(release).not.toHaveBeenCalled();
		expect(await send("wrong")).toBe("[codemem context]\nordinary");
		expect(await send("attempt")).toBe("[codemem context]\ncorrection");
		expect(release).toHaveBeenCalledTimes(2);
		expect(release).toHaveBeenLastCalledWith("session", "attempt", digest);
		release.mockReturnValueOnce({ invalid: true } as never);
		expect(await send("attempt")).toBe("[codemem context]\nordinary");
		suppression.abort();
		expect(await send("attempt")).toBe("[codemem context]\nordinary");
	},
);

it.skipIf(!process.geteuid)("retires host preparation after a late listener error", async () => {
	const listen = vi.spyOn(Server.prototype, "listen");
	const suppression = new AbortController();
	const owner = socketRecallOwner(suppression.signal, vi.fn());
	try {
		await owner.ready(vi.fn(), new AbortController().signal);
		const server = listen.mock.instances[0];
		if (!(server instanceof Server)) throw new Error("Missing server");
		server.emit("error", new Error("Listener unavailable"));
		expect(owner.suppression.aborted).toBe(true);
		expect(suppression.signal.aborted).toBe(false);
	} finally {
		suppression.abort();
	}
});

it.skipIf(!process.geteuid)(
	"does not publish when the private directory is unavailable",
	async () => {
		vi.spyOn(fs, "mkdtempSync").mockImplementationOnce(() => {
			throw new Error("Unavailable directory");
		});
		const publish = vi.fn();
		const owner = socketRecallOwner(new AbortController().signal, publish);
		await expect(owner.ready(vi.fn(), new AbortController().signal)).rejects.toThrow(
			"Unavailable directory",
		);
		expect(publish).not.toHaveBeenCalled();
	},
);

it("does not publish a revoked socket", async () => {
	const suppression = new AbortController();
	suppression.abort();
	const publish = vi.fn();
	await socketRecallOwner(suppression.signal, publish).ready(vi.fn(), new AbortController().signal);
	expect(publish).not.toHaveBeenCalled();
});
