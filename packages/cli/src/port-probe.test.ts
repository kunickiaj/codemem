import net from "node:net";
import { describe, expect, it } from "vitest";
import { connectOnce, isPortOpen, type Reach } from "./port-probe.js";

/** A listener on a free port of the loopback address, and that port. */
async function listener(): Promise<{ server: net.Server; port: number }> {
	const server = net.createServer((socket) => socket.destroy());
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { server, port: (server.address() as net.AddressInfo).port };
}

const close = (server: net.Server) => new Promise((resolve) => server.close(resolve));

describe("isPortOpen", () => {
	it("says whether something listens", async () => {
		const { server, port } = await listener();
		expect(await isPortOpen("127.0.0.1", port)).toBe(true);
		await close(server);
		expect(await isPortOpen("127.0.0.1", port)).toBe(false);
	});

	// Only Linux lets a socket connect to itself when asked to. macOS refuses the request.
	it.runIf(process.platform === "linux").each(["127.0.0.1", "0.0.0.0", "::1"])(
		"doesn't count a connection to itself on %s",
		async (host) => {
			const { server, port } = await listener();
			await close(server);
			expect(await connectOnce(host, port, { localPort: port })).toBe("self");
			const forced = () => connectOnce(host, port, { localPort: port });
			expect(await isPortOpen(host, port, { connect: forced })).toBe(false);
		},
	);

	it("still reaches another address of a name after a connection to itself", async () => {
		const answers: Record<string, Reach> = { peer: "self", "10.0.0.1": "self", "10.0.0.2": "open" };
		const reach = (addresses: string[]) =>
			isPortOpen("peer", 7337, {
				connect: async (host) => answers[host] ?? "closed",
				resolve: async () => addresses,
			});
		expect(await reach(["10.0.0.1", "10.0.0.2"])).toBe(true);
		expect(await reach(["10.0.0.1"])).toBe(false);
	});

	it("doesn't wait for a slow address once another answered", async () => {
		const reached = isPortOpen("peer", 7337, {
			connect: (host) => {
				if (host === "peer") return Promise.resolve("self");
				if (host === "10.0.0.2") return Promise.resolve("open");
				return new Promise<Reach>(() => {});
			},
			resolve: async () => ["10.0.0.1", "10.0.0.2"],
		});
		expect(await reached).toBe(true);
	});

	it("gives up in time when the name can't be looked up again", async () => {
		const stalled = isPortOpen("peer", 7337, {
			connect: async () => "self",
			resolve: () => new Promise<string[]>(() => {}),
		});
		expect(await stalled).toBe(false);
	});
});
