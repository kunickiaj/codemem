import net from "node:net";

/**
 * Whether something accepts connections on the port.
 *
 * On Linux, connecting to a local port that nothing listens on can pick that same port as the
 * source, and TCP then connects the socket to itself. Such a connection doesn't count.
 */
export function isPortOpen(
	host: string,
	port: number,
	/** Only for the test, which forces the connection to itself. */
	{ localPort }: { localPort?: number } = {},
): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = net.createConnection({ host, port, localPort });
		const done = (open: boolean) => {
			socket.removeAllListeners();
			socket.destroy();
			resolve(open);
		};
		socket.setTimeout(300);
		socket.once("connect", () =>
			done(socket.localPort !== socket.remotePort || socket.localAddress !== socket.remoteAddress),
		);
		socket.once("timeout", () => done(false));
		socket.once("error", () => done(false));
	});
}
