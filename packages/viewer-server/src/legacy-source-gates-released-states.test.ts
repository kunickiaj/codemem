import "../../core/src/exchange-off-test-fixtures.js";
/*
 * The sync routes and the channel pass, over every state a release could leave for a moved
 * Space. After startup each one answers as it does on a store with no such state.
 */
import { getSyncResetState, recordReplicationOp } from "@codemem/core";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import {
	RELEASED_SOURCE_STATES,
	type ReleasedSourceIds,
	type ReleasedSourceState,
	writeReleasedSourceState,
} from "../../core/src/legacy-source-released-state-fixtures.js";
import { syncScopedChannelOnce } from "../../core/src/sync-channel-pass.js";
import { releaseSpaceMovePauses } from "../../core/src/sync-daemon.js";
import { insertTestSession } from "../../core/src/test-utils.js";
import { createSyncApp } from "./sync-app.js";
import {
	channelStore,
	memoryOp,
	SCOPE,
	signedRequest,
} from "./sync-channel-dispatch-test-fixtures.js";
import { passFixture } from "./sync-channel-pass-test-fixtures.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("../../core/src/coordinator-settings.js", () => ({ coordinatorGap: () => null }));

// These requests use the plaintext sync protocol, so direct Noise is off.
vi.mock("../../core/src/sync-transport-policy.js", async (original) => ({
	...(await original<typeof import("../../core/src/sync-transport-policy.js")>()),
	DIRECT_NOISE_ACTIVE: false,
}));

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function ids(localDeviceId: string, peerDeviceId: string): ReleasedSourceIds {
	return {
		sourceScopeId: SCOPE,
		groupId: "fixture-group",
		coordinatorId: "fixture-coordinator",
		localDeviceId,
		peerDeviceId,
	};
}

type Store = Awaited<ReturnType<typeof channelStore>>["store"];

function release(store: Store, state: ReleasedSourceState | null, device: ReleasedSourceIds) {
	if (state) writeReleasedSourceState(store.db, state, device);
}

async function servingStore(state: ReleasedSourceState | null) {
	const f = await channelStore();
	cleanups.push(f.cleanup);
	const session = insertTestSession(f.store.db);
	const T = "2026-01-01T00:00:00Z";
	for (const [index, author] of [f.localDeviceId, f.peerDeviceId].entries()) {
		const memory = f.store.db
			.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at,
				updated_at, visibility, origin_device_id, scope_id, import_key, rev)
				VALUES (?, 'discovery', 'served', 'body', ?, ?, 'shared', ?, ?, ?, 1)`)
			.run(session, T, T, author, SCOPE, `served-copy-${index}`);
		recordReplicationOp(f.store.db, {
			memoryId: Number(memory.lastInsertRowid),
			scopeId: SCOPE,
			opId: `served-op-${index}`,
			deviceId: f.localDeviceId,
			opType: "upsert",
			createdAt: T,
		});
	}
	release(f.store, state, ids(f.localDeviceId, f.peerDeviceId));
	return f;
}

/** Each sync route's answer to a paired peer, including one that names a source generation. */
async function observeRoutes(f: Awaited<ReturnType<typeof servingStore>>) {
	const app = createSyncApp({ storeFactory: f.storeFactory });
	const boundary = getSyncResetState(f.store.db, SCOPE);
	const query = new URLSearchParams({
		scope_id: SCOPE,
		generation: String(boundary.generation),
		snapshot_id: boundary.snapshot_id,
	});
	if (boundary.baseline_cursor) query.set("baseline_cursor", boundary.baseline_cursor);
	const get = async (target: string) => {
		const signed = signedRequest(f, { target });
		const response = await app.request(signed.url, { headers: signed.headers });
		const body = (await response.json()) as {
			error?: string;
			ops?: { op_id: string }[];
			items?: { entity_id: string }[];
		};
		return {
			status: response.status,
			error: body.error,
			sent: body.ops?.map((op) => op.op_id) ?? body.items?.map((item) => item.entity_id),
		};
	};
	const post = async (extra: Record<string, unknown>) => {
		const sent = JSON.stringify({ scope_id: SCOPE, ops: [memoryOp(f)], ...extra });
		const signed = signedRequest(f, {
			method: "POST",
			target: "/v1/ops",
			bodyBytes: Buffer.from(sent),
		});
		const response = await app.request(signed.url, {
			method: "POST",
			headers: signed.headers,
			body: sent,
		});
		const body = (await response.json()) as { error?: string; applied?: number };
		return { status: response.status, error: body.error, applied: body.applied };
	};
	return {
		ops: await get(`/v1/ops?${query}`),
		opsWithGeneration: await get(`/v1/ops?${query}&legacy_source_generation=1`),
		snapshot: await get(`/v1/snapshot?${query}`),
		snapshotWithGeneration: await get(`/v1/snapshot?${query}&legacy_source_generation=1`),
		postWithGeneration: await post({ legacy_source_generation: 1 }),
		post: await post({}),
	};
}

async function channelPass(state: ReleasedSourceState | null) {
	const f = await passFixture();
	cleanups.push(f.cleanup);
	f.seed("client", "client-copy");
	f.seed("remote", "remote-copy");
	const { localDeviceId: remote, peerDeviceId: client } = f.remote;
	release(f.remote.store, state, ids(remote, client));
	release(f.client, state, ids(client, remote));
	return f;
}

async function observeChannel(f: Awaited<ReturnType<typeof channelPass>>) {
	const result = await syncScopedChannelOnce(f.options);
	const titles = (store: Store) =>
		store.db
			.prepare("SELECT title FROM memory_items WHERE scope_id = ? ORDER BY title")
			.pluck()
			.all(SCOPE);
	return {
		ok: result.ok,
		error: result.error,
		opsIn: result.opsIn,
		opsOut: result.opsOut,
		client: titles(f.client),
		remote: titles(f.remote.store),
	};
}

let ungatedRoutes: Awaited<ReturnType<typeof observeRoutes>>;
let ungatedChannel: Awaited<ReturnType<typeof observeChannel>>;
beforeAll(async () => {
	ungatedRoutes = await observeRoutes(await servingStore(null));
	ungatedChannel = await observeChannel(await channelPass(null));
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

it.each(RELEASED_SOURCE_STATES)(
	"serves and accepts as it does without the state, after startup: $name",
	async (state) => {
		const f = await servingStore(state);

		releaseSpaceMovePauses(f.store.db);

		expect(await observeRoutes(f)).toEqual(ungatedRoutes);
	},
);

it.each(RELEASED_SOURCE_STATES)(
	"exchanges a channel pass as it does without the state, after startup: $name",
	async (state) => {
		const f = await channelPass(state);

		releaseSpaceMovePauses(f.remote.store.db);
		releaseSpaceMovePauses(f.client.db);

		expect(await observeChannel(f)).toEqual(ungatedChannel);
	},
);

// Shows the probes reach the gates: before startup has released its pin, each one differs.
it("sees the routes and the channel pass act on a pinned move that startup has not released", async () => {
	const pinned = RELEASED_SOURCE_STATES.find(({ name }) => name === "an interrupted move, pinned");
	if (!pinned) throw new Error("missing released state");

	const routes = await observeRoutes(await servingStore(pinned));
	const channel = await observeChannel(await channelPass(pinned));

	for (const [route, result] of Object.entries(routes))
		expect(result, route).not.toEqual(ungatedRoutes[route as keyof typeof ungatedRoutes]);
	expect(channel).not.toEqual(ungatedChannel);
});
