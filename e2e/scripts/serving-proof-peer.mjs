// The peer loads only the selected build's compiled modules and dependencies.
import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { observeCanaries } from "./serving-proof-wire.ts";

const [root, action, coordinator] = process.argv.slice(2);
const load = (pkg) => import(pathToFileURL(join(root, "packages", pkg, "dist/index.js")));
const core = await load("core");
/**
 * Wraps the dispatch that the build's own Noise gate hands to core's channel server, so
 * `observe` sees each request after decryption and each answer before encryption. The gate
 * still admits the peer, runs the handshake and checks every request. Only this process's
 * module graph changes, so call it before loading the viewer server.
 */
function observeChannels(observe) {
	globalThis.observeChannelDispatch = observe;
	const observed = "?observed";
	registerHooks({
		resolve(specifier, context, nextResolve) {
			const found = nextResolve(specifier, context);
			if (specifier !== "@codemem/core/internal/relay-runtime") return found;
			return { ...found, url: found.url + observed };
		},
		load(url, context, nextLoad) {
			if (!url.endsWith(observed)) return nextLoad(url, context);
			const runtime = JSON.stringify(url.slice(0, -observed.length));
			const source = `import * as runtime from ${runtime};
				export * from ${runtime};
				export const servePeerHttpConnection = (connection, options) =>
					runtime.servePeerHttpConnection(connection, {
						...options,
						dispatch: globalThis.observeChannelDispatch(options.dispatch),
					});`;
			return { format: "module", shortCircuit: true, source };
		},
	});
}
let opened;
function getStore() {
	try {
		return (opened ??= new core.MemoryStore(process.env.CODEMEM_DB));
	} catch (error) {
		if (/Required tables missing: memory_items/.test(error.message))
			appendFileSync(join(process.env.HOME, "open-refused"), "1");
		throw error;
	}
}
if (action === "inspect-cache") {
	const store = getStore();
	try {
		const [expected, ...scopes] = process.argv.slice(5);
		assert.ok(expected === "present" || expected === "absent");
		const members = store.db
			.prepare(`SELECT device_id,public_key FROM sync_device
			UNION ALL SELECT peer_device_id,public_key FROM sync_peers`)
			.all();
		assert.equal(members.length, 2);
		for (const scopeId of scopes)
			for (const member of members) {
				const result = core.getEffectiveCachedScopeAuthorization(store.db, {
					scopeId,
					deviceId: member.device_id,
					expectedPublicKey: member.public_key,
				});
				assert.equal(result.authorized, expected === "present");
			}
	} finally {
		store.close();
	}
} else if (action === "refresh") {
	const store = getStore();
	try {
		const result = await core.refreshScopeMembershipCache(store.db, {
			groupIds: ["fixture-group"],
			remoteUrl: coordinator,
			keysDir: process.env.CODEMEM_KEYS_DIR,
			dbPath: process.env.CODEMEM_DB,
		});
		assert.equal(result.status, "stale");
		assert.equal(result.groups.length, 1);
		assert.equal(result.groups[0].groupId, "fixture-group");
		assert.match(result.groups[0].error, /ECONNREFUSED|fetch failed|connection refused/i);
	} finally {
		store.close();
	}
} else if (action === "viewer") {
	const { createApp } = await load("viewer-server");
	const response = await createApp({ storeFactory: getStore }).request(
		"http://localhost/api/observations",
	);
	process.stdout.write(JSON.stringify({ status: response.status, text: await response.text() }));
	opened?.close();
} else if (action === "daemon-pass") {
	const db = core.connect(process.env.CODEMEM_DB);
	try {
		const results = await core.syncDaemonTick(
			db,
			process.env.CODEMEM_KEYS_DIR,
			undefined,
			undefined,
			process.env.CODEMEM_DB,
		);
		process.stdout.write(JSON.stringify(results));
	} finally {
		db.close();
	}
} else {
	assert.ok(action === "serve" || action === "serve-lazy" || action === "refresh-then-serve");
	// A verified refresh in this process opens a transitioned group's transfer window.
	let refresh = null;
	if (action === "refresh-then-serve") {
		const result = await core.refreshScopeMembershipCache(getStore().db, {
			groupIds: ["fixture-group"],
			remoteUrl: coordinator,
			keysDir: process.env.CODEMEM_KEYS_DIR,
			dbPath: process.env.CODEMEM_DB,
		});
		refresh = result.status;
	}
	if (action === "serve") getStore();
	const log = (file, entry) =>
		appendFileSync(join(process.env.HOME, file), JSON.stringify(entry) + "\n");
	const record = (text, direction) => {
		for (const observation of observeCanaries(text, direction)) log("wire.jsonl", observation);
	};
	observeChannels((dispatch) => async (request) => {
		const { method, url, peerPin, bodyBytes } = request;
		record(Buffer.from(bodyBytes).toString(), "sender-to-receiver");
		const response = await dispatch(request);
		record(Buffer.from(response.bodyBytes).toString(), "receiver-to-sender");
		log("channel.jsonl", { method, path: new URL(url).pathname, status: response.status, peerPin });
		return response;
	});
	const { createSyncApp, createGuardedSyncServer, createSyncListenerLimiter } =
		await load("viewer-server");
	const require = createRequire(join(root, "packages/viewer-server/package.json"));
	const { serve } = require("@hono/node-server");
	// Listen as this build's `codemem serve` does. Releases without a guarded listener have
	// no Noise either, and serve sync over plain HTTP.
	const limiter = createSyncListenerLimiter?.();
	const app = createSyncApp({
		storeFactory: getStore,
		...(limiter && { syncRequestRateLimit: { limiter } }),
	});
	const server = serve(
		{
			fetch: async (request) => {
				if (request.method === "POST") record(await request.clone().text(), "sender-to-receiver");
				const response = await app.fetch(request);
				if (action === "serve-lazy") {
					log("requests.jsonl", {
						method: request.method,
						path: new URL(request.url).pathname,
						status: response.status,
					});
				}
				record(await response.clone().text(), "receiver-to-sender");
				return response;
			},
			hostname: "127.0.0.1",
			port: 0,
			createServer: createGuardedSyncServer?.({
				limiter,
				directNoise: { storeFactory: getStore, keysDir: process.env.CODEMEM_KEYS_DIR },
			}),
		},
		({ port }) => process.send({ port, refresh }),
	);
	process.on("disconnect", () => server.close(() => opened?.close()));
}
