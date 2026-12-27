// Ports for smoke runs. A codemem service that the person running them already has
// listens on the default ports, so nothing here may use those.
import { createServer } from "node:net";

/** The default sync and Viewer ports. */
export const DEFAULT_SERVICE_PORTS = [7337, 38888];

export function assertOwnPort(port, label) {
	const value = Number(port);
	if (!Number.isInteger(value) || value <= 0 || DEFAULT_SERVICE_PORTS.includes(value))
		throw new Error(`${label} must use a port of its own, not ${port ?? "the default"}`);
	return value;
}

/** A port that was free a moment ago and isn't a default one. */
export async function ownPort() {
	const port = await new Promise((resolvePromise, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address();
			server.close(() => resolvePromise(port));
		});
	});
	return DEFAULT_SERVICE_PORTS.includes(port) ? ownPort() : port;
}

/** The coordinator settings of the person running the smoke never reach what it starts. */
export function dropCoordinatorVariables(env = process.env) {
	delete env.CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET;
	delete env.CODEMEM_SYNC_COORDINATOR_URL;
}
