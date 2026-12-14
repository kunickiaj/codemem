import { once } from "node:events";
import type { AddressInfo } from "node:net";
import type { MemoryStore } from "@codemem/core";
import { serve } from "@hono/node-server";
import { createApp } from "./index.js";
import type { ViewerAuthorityOptions } from "./viewer-authority.js";

export { SPACE_PLACEMENT_PATH as SPACE_PLACEMENT_TEST_PATH } from "./routes/space-placement.js";

type BoundListener = { host: string; port: number; address: string };

export function createDisposablePlacementApp(
	viewerAuthority: ViewerAuthorityOptions | undefined,
	getStore: () => MemoryStore,
	{ enabled = true }: { enabled?: boolean } = {},
) {
	return createApp({ viewerAuthority, storeFactory: getStore, spacePlacementPreview: enabled });
}

export async function listenForPlacementTest(
	getStore: () => MemoryStore,
	options?: { enabled?: boolean },
) {
	const host = "127.0.0.1";
	let listener: BoundListener | null = null;
	const app = createDisposablePlacementApp(
		{ getListenerAddress: () => listener },
		getStore,
		options,
	);
	const server = serve({
		hostname: host,
		port: 0,
		overrideGlobalObjects: false,
		fetch: app.fetch,
	});
	const close = () =>
		new Promise<void>((resolve, reject) =>
			server.close((error) => (error ? reject(error) : resolve())),
		);
	await once(server, "listening");
	try {
		const { port, address } = server.address() as AddressInfo;
		listener = { host, port, address };
		return { origin: `http://${host}:${port}`, close };
	} catch (error) {
		await close();
		throw error;
	}
}
