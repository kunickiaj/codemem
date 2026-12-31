import net from "node:net";
import { describe, expect, it } from "vitest";
import { isPortOpen } from "./port-probe.js";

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
			expect(await isPortOpen(host, port, { localPort: port })).toBe(false);
		},
	);
});
