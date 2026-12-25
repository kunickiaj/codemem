/**
 * Makes one device misbehave: it answers every pull of the default stream with a reset that names a
 * Space, which no release does. The harness imports this before such a device starts. It wraps the
 * app that serves the device's encrypted connections, so the answer travels as any other does.
 * Every other device runs the product unchanged.
 */
import { registerHooks } from "node:module";
import type { createSyncApp as CreateSyncApp } from "../sync-app.js";
import { RESETS_SPACE } from "./protocol.js";

registerHooks({
	resolve(specifier, context, nextResolve) {
		const serving = context.parentURL?.endsWith("/sync-channel-dispatch.ts");
		return serving && specifier === "./sync-app.js"
			? { url: import.meta.url, shortCircuit: true }
			: nextResolve(specifier, context);
	},
});

// Loaded after the hook, which must see the product's modules import each other.
const product = await import("../sync-app.js");
const { getSyncResetState } = await import("../../../core/src/sync-replication.js");

export const createSyncApp: typeof CreateSyncApp = (options) => {
	const app = product.createSyncApp(options);
	const space = process.env[RESETS_SPACE];
	const serve = app.fetch;
	app.fetch = (request, ...rest) => {
		const { pathname, searchParams } = new URL(request.url);
		const defaultPull = request.method === "GET" && pathname === "/v1/ops";
		if (!space || !options?.storeFactory || !defaultPull || searchParams.has("scope_id"))
			return serve(request, ...rest);
		const boundary = getSyncResetState(options.storeFactory().db, space);
		const reset = { reset_required: true, reason: "stale_cursor", scope_id: space };
		return Response.json({ ...boundary, ...reset }, { status: 409 });
	};
	return app;
};
