import { lookup } from "node:dns/promises";
import net from "node:net";

/** How long one probe may take, name lookups and further addresses included. */
const PROBE_MS = 300;

/** `self` is a connection that reached only its own socket. */
export type Reach = "open" | "closed" | "self";

/**
 * One connection attempt.
 *
 * On Linux, connecting to a local port that nothing listens on can pick that same port as the
 * source, and TCP then connects the socket to itself.
 */
export function connectOnce(
	host: string,
	port: number,
	/** Only for the test, which forces the connection to itself. */
	{ localPort }: { localPort?: number } = {},
): Promise<Reach> {
	return new Promise((resolve) => {
		const socket = net.createConnection({ host, port, localPort });
		const done = (reach: Reach) => {
			socket.removeAllListeners();
			socket.destroy();
			resolve(reach);
		};
		socket.setTimeout(PROBE_MS);
		socket.once("connect", () => {
			const self =
				socket.localPort === socket.remotePort && socket.localAddress === socket.remoteAddress;
			done(self ? "self" : "open");
		});
		socket.once("timeout", () => done("closed"));
		socket.once("error", () => done("closed"));
	});
}

/** Every address of a name. None for an address, which was already tried. */
async function addressesOf(host: string): Promise<string[]> {
	if (net.isIP(host)) return [];
	const found = await lookup(host, { all: true }).catch(() => []);
	return found.map(({ address }) => address);
}

/** Whether something accepts connections on the port. */
export async function isPortOpen(
	host: string,
	port: number,
	{ connect = connectOnce, resolve = addressesOf } = {},
): Promise<boolean> {
	const started = performance.now();
	const first = await connect(host, port);
	if (first !== "self") return first === "open";
	// The connection to itself ended Node's walk through the name's addresses, so try each here.
	// The first address that answers settles it: a slower one must not use up the time.
	const open = async (address: string) => {
		if ((await connect(address, port)) !== "open") throw new Error("not open");
		return true;
	};
	const others = resolve(host)
		.then((addresses) => Promise.any(addresses.map(open)))
		.catch(() => false);
	return falseAfter(others, PROBE_MS - (performance.now() - started));
}

/** The answer, or false when it isn't there in time. */
async function falseAfter(answer: Promise<boolean>, ms: number): Promise<boolean> {
	let timer: NodeJS.Timeout | undefined;
	const late = new Promise<false>((resolve) => {
		timer = setTimeout(() => resolve(false), Math.max(ms, 0));
	});
	try {
		return await Promise.race([answer, late]);
	} finally {
		clearTimeout(timer);
	}
}
