import "../../core/src/exchange-off-test-fixtures.js";
import { dirname, join } from "node:path";
import { MemoryStore, syncOnce } from "@codemem/core";
import { afterEach, expect, it, vi } from "vitest";
import { confirmedOwnSender } from "../../core/src/memory-author-test-fixtures.js";
import { createPeerHttpExecutor } from "../../core/src/peer-http-client.js";
import { servePeerHttpConnection } from "../../core/src/peer-http-server.js";
import { confirmTestProjectSpaces } from "../../core/src/project-space-test-fixtures.js";
import { SYNC_BOOTSTRAP_CWD_PREFIX } from "../../core/src/sync-bootstrap-constants.js";
import type { SyncMemorySnapshotItem } from "../../core/src/types.js";
import {
	createSyncChannelDispatcher,
	type SyncChannelRequest,
	type SyncChannelResponse,
} from "./sync-channel-dispatch.js";
import { ORIGIN, SCOPE } from "./sync-channel-dispatch-test-fixtures.js";
import { addPassPeer, openNoisePair, passFixture } from "./sync-channel-pass-test-fixtures.js";

/*
 * A memory's Project name decides which paired devices receive it. An author's memory reaches a
 * middle device in a snapshot. A second device then pulls from the middle one, which limits that
 * device to some Projects. Both pulls run syncOnce over signed direct Noise.
 */

const COORDINATOR = "https://coordinator.example.test";
const GROUP = "fixture-group";

interface Device {
	store: MemoryStore;
	deviceId: string;
	keysDir: string;
	publicKey: string;
}

const cleanups: (() => unknown)[] = [];
const externalFetch = vi.fn(async () => {
	throw new Error("isolated");
});

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	externalFetch.mockClear();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
});

/** Three devices in one Space, which records both Projects. */
async function devices() {
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	vi.stubEnv("CODEMEM_SYNC_PROJECTS_INCLUDE", undefined);
	vi.stubEnv("CODEMEM_SYNC_PROJECTS_EXCLUDE", undefined);
	const f = await passFixture();
	cleanups.push(f.cleanup);
	const second = await addPassPeer(f);
	cleanups.push(second.cleanup);
	const [author, downstream] = [second.remote, f.remote].map(
		(remote): Device => ({
			store: remote.store,
			deviceId: remote.localDeviceId,
			keysDir: join(dirname(remote.store.dbPath), "local-keys"),
			publicKey: remote.localPublicKey,
		}),
	) as [Device, Device];
	const middle: Device = {
		store: f.client,
		deviceId: f.remote.peerDeviceId,
		keysDir: f.remote.peerKeysDir,
		publicKey: f.remote.peerPublicKey,
	};
	vi.stubGlobal("fetch", externalFetch);
	vi.stubEnv("CODEMEM_SYNC_COORDINATOR_URL", COORDINATOR);
	vi.stubEnv("CODEMEM_SYNC_COORDINATOR_GROUPS", GROUP);
	for (const { store } of [author, middle, downstream])
		await confirmTestProjectSpaces(store.db, {
			coordinatorUrl: COORDINATOR,
			groupId: GROUP,
			records: { Alpha: SCOPE, Beta: SCOPE },
		});
	// All three devices belong to one person, who confirmed the other two here, so the middle one may
	// pass on what the author wrote.
	const person = { db: downstream.store.db, actorId: "local:person" };
	for (const { deviceId } of [author, middle]) confirmedOwnSender(person, deviceId);
	return { author, middle, downstream };
}

function rememberInAlpha(author: Device): string {
	const writer = new MemoryStore(author.store.dbPath, {
		runtimeSigningKey: { deviceId: author.deviceId, publicKey: author.publicKey },
	});
	cleanups.push(() => writer.close());
	const session = writer.startSession({
		cwd: "",
		project: "Alpha",
		user: "fixture",
		metadata: { project_name_source: "chosen" },
	});
	const id = writer.remember(session, "decision", "Alpha memory", "Alpha body", 0.8, [], {
		visibility: "shared",
	});
	return writer.db
		.prepare("SELECT import_key FROM memory_items WHERE id = ?")
		.pluck()
		.get(id) as string;
}

/** The session an earlier snapshot left for Alpha, which now names `project`. */
function holdAlphaSession(middle: Device, project: string) {
	middle.store.db
		.prepare(`INSERT INTO sessions(started_at, cwd, project, user, tool_version)
			VALUES ('2026-01-01T00:00:00Z', ?, ?, 'sync', 'bootstrap')`)
		.run(`${SYNC_BOOTSTRAP_CWD_PREFIX}:Alpha`, project);
}

function copies(device: Device) {
	return device.store.db
		.prepare(`SELECT m.import_key AS key, m.title, m.body_text, m.rev, m.scope_id,
			m.origin_device_id AS origin, m.project, s.project AS session_project
			FROM memory_items m JOIN sessions s ON s.id = m.session_id WHERE m.active = 1`)
		.all();
}

function describeExchange(request: SyncChannelRequest, response: SyncChannelResponse) {
	const url = new URL(request.url);
	const body = JSON.parse(new TextDecoder().decode(response.bodyBytes));
	return {
		path: url.pathname,
		scope: url.searchParams.get("scope_id"),
		signed: new Headers(request.headers).has("X-Opencode-Signature"),
		status: response.status,
		items: body.items?.map(describeItem),
	};
}

function describeItem(item: SyncMemorySnapshotItem) {
	const { project, body_text } = JSON.parse(item.payload_json);
	return { key: item.entity_id, project, body_text, rev: item.clock_rev };
}

/** Runs syncOnce with a new authenticated Noise channel for each request. Returns what was sent. */
async function pull(client: Device, server: Device) {
	const dispatch = createSyncChannelDispatcher({
		storeFactory: () => server.store,
		mode: "noise-direct",
	});
	const exchanges: ReturnType<typeof describeExchange>[] = [];
	const open = async () => {
		const pair = await openNoisePair({
			clientKeysDir: client.keysDir,
			clientPin: client.publicKey,
			serverKeysDir: server.keysDir,
			serverPin: server.publicKey,
		});
		const serving = servePeerHttpConnection(pair.targetOwner, {
			origin: ORIGIN,
			async dispatch(request) {
				vi.stubEnv("CODEMEM_KEYS_DIR", server.keysDir);
				const response = await dispatch({ ...request, peerDeviceId: client.deviceId });
				exchanges.push(describeExchange(request, response));
				return response;
			},
		});
		void serving.catch(() => {});
		cleanups.push(async () => {
			await pair.close();
			await Promise.allSettled([serving]);
		});
		return pair.sourceOwner;
	};
	const result = await syncOnce(client.store.db, server.deviceId, [ORIGIN], {
		keysDir: client.keysDir,
		dbPath: client.store.dbPath,
		scanner: client.store.scanner,
		requestExecutor: createPeerHttpExecutor({ factory: { open } }),
	});
	expect(result.ok, result.error).toBe(true);
	const signed = { signed: true, status: 200 };
	expect(exchanges).toMatchObject([
		{ path: "/v1/status", scope: null, ...signed },
		{ path: "/v1/snapshot", scope: null, ...signed },
		{ path: "/v1/snapshot", scope: SCOPE, ...signed },
	]);
	return exchanges.flatMap((exchange) => exchange.items ?? []);
}

const FILTERS = [
	{ list: "include", project: "Alpha", delivered: true },
	{ list: "include", project: "Beta", delivered: false },
	{ list: "exclude", project: "Alpha", delivered: false },
	{ list: "exclude", project: "Beta", delivered: true },
];

it.each(
	["Alpha", "Beta"].flatMap((sessionProject) =>
		FILTERS.map((filter) => ({ sessionProject, ...filter })),
	),
)(
	"an Alpha memory follows the $list $project filter when the held session names $sessionProject",
	async ({ sessionProject, list, project, delivered }) => {
		// Arrange
		const { author, middle, downstream } = await devices();
		const key = rememberInAlpha(author);
		holdAlphaSession(middle, sessionProject);
		middle.store.db
			.prepare(`UPDATE sync_peers SET projects_${list}_json = ? WHERE peer_device_id = ?`)
			.run(JSON.stringify([project]), downstream.deviceId);

		// Act
		const sentToMiddle = await pull(middle, author);
		const sentToDownstream = await pull(downstream, middle);

		// Assert
		const sent = { key, project: "Alpha", body_text: "Alpha body", rev: 1 };
		const copy = {
			...sent,
			title: "Alpha memory",
			scope_id: SCOPE,
			origin: author.deviceId,
			session_project: "Alpha",
		};
		expect(sentToMiddle).toEqual([sent]);
		expect.soft(copies(middle)).toEqual([copy]);
		expect.soft(sentToDownstream).toEqual(delivered ? [sent] : []);
		expect.soft(copies(downstream)).toEqual(delivered ? [copy] : []);
		expect(externalFetch).not.toHaveBeenCalled();
	},
);
