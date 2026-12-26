import {
	COORDINATOR_FREE_LANE,
	fingerprintPublicKey,
	getReplicationCursor,
	getSyncResetState,
	readPeerSyncActivity,
	removePairingState,
	setSyncResetState,
} from "@codemem/core";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
	LANE_CURSOR_SCOPE,
	type LaneDevice,
	laneActiveTitles,
	laneDevice,
	laneExchange,
	lanePair,
	laneRemember,
	laneReply,
	laneSetup,
	laneTeardown,
} from "./coordinator-free-lane-test-fixtures.js";
import type { SyncChannelRequest } from "./sync-channel-dispatch.js";

beforeEach(() => laneSetup());
afterEach(() => laneTeardown());

function pairedDevices() {
	const server = laneDevice("server");
	const client = laneDevice("client");
	lanePair(server, client);
	return { server, client };
}

/** Drops the op records of every memory, as a store from before copies had names has them. */
function withoutCopyRecords(d: LaneDevice) {
	d.store.db.prepare("DELETE FROM replication_op_copies").run();
}

const isSnapshot = (request: SyncChannelRequest) => request.target.startsWith("/v1/snapshot");

function snapshotState(d: LaneDevice, peer: LaneDevice, direction: "pull" | "push") {
	return d.store.db
		.prepare(
			"SELECT page_token, completed_at FROM coordinator_free_snapshot_progress WHERE peer_device_id = ? AND direction = ?",
		)
		.get(peer.deviceId, direction) as { page_token: string | null; completed_at: string | null };
}

it("copies each device's current memories on the first exchange, even ones whose ops carry nothing", async () => {
	const { server, client } = pairedDevices();
	laneRemember(server, "server old");
	laneRemember(client, "client old");
	laneRemember(server, "server private", { visibility: "private" });
	withoutCopyRecords(server);
	withoutCopyRecords(client);

	const result = await laneExchange(server, client);

	expect(result).toMatchObject({ ok: true });
	expect(laneActiveTitles(client)).toEqual(["client old", "server old"]);
	expect(laneActiveTitles(server)).toEqual(["client old", "server old", "server private"]);
	expect(snapshotState(client, server, "pull").completed_at).not.toBeNull();
	expect(snapshotState(client, server, "push").completed_at).not.toBeNull();
});

it("recovers through a snapshot when the peer pruned history this device never received", async () => {
	const { server, client } = pairedDevices();
	laneRemember(server, "before");
	await laneExchange(server, client);
	laneRemember(server, "after");
	withoutCopyRecords(server);
	server.store.db.prepare("DELETE FROM replication_ops").run();
	setSyncResetState(server.store.db, { retained_floor_cursor: "9999-12-31T00:00:00Z|z" });

	const result = await laneExchange(server, client);

	expect(result).toMatchObject({ ok: true });
	expect(laneActiveTitles(client)).toEqual(["after", "before"]);
});

it("recovers through a snapshot when this device pruned history the peer never received", async () => {
	const { server, client } = pairedDevices();
	laneRemember(client, "pruned before the first push");
	withoutCopyRecords(client);
	client.store.db.prepare("DELETE FROM replication_ops").run();
	setSyncResetState(client.store.db, { retained_floor_cursor: "2000-01-01T00:00:00Z|a" });

	const result = await laneExchange(server, client);

	expect(result).toMatchObject({ ok: true });
	expect(laneActiveTitles(server)).toEqual(["pruned before the first push"]);
	const [, acked] = getReplicationCursor(client.store.db, server.deviceId, LANE_CURSOR_SCOPE);
	expect(acked).toBe("2000-01-01T00:00:00Z|a");
});

it("still records that recovery is unavailable with a peer that offers no snapshot", async () => {
	const { server, client } = pairedDevices();
	laneRemember(client, "pruned");
	setSyncResetState(client.store.db, { retained_floor_cursor: "2000-01-01T00:00:00Z|a" });
	// The peer speaks the current protocol but offers no snapshot.
	const intercept = (request: SyncChannelRequest) =>
		request.target.startsWith("/v1/status")
			? laneReply(200, {
					device_id: server.deviceId,
					fingerprint: fingerprintPublicKey(server.publicKey),
					protocol_version: "2",
					coordinator_free: {
						lane: COORDINATOR_FREE_LANE,
						consent: true,
						pair_accepted: true,
						sync_reset: { ...getSyncResetState(server.store.db), scope_id: "local-default" },
					},
				})
			: null;

	const result = await laneExchange(server, client, { intercept });

	expect(result).toMatchObject({ ok: false, error: "coordinator_free_recovery_unavailable" });
	expect(laneActiveTitles(server)).toEqual([]);
});

it("resumes an interrupted snapshot at the page after the last one it applied", async () => {
	const { server, client } = pairedDevices();
	for (const title of ["a", "b", "c"]) laneRemember(server, title, { importKey: `${title}-key` });
	const targets: string[] = [];
	let failSecondPage = true;
	const intercept = (request: SyncChannelRequest) => {
		if (!isSnapshot(request)) return null;
		targets.push(request.target);
		if (failSecondPage && request.target.includes("page_token")) {
			failSecondPage = false;
			return laneReply(500, { error: "internal_error" });
		}
		return null;
	};

	const interrupted = await laneExchange(server, client, { intercept, limit: 1 });
	const saved = snapshotState(client, server, "pull");
	const resumed = await laneExchange(server, client, { intercept, limit: 1 });

	expect(interrupted).toMatchObject({ ok: false });
	expect(saved).toMatchObject({ completed_at: null });
	expect(saved.page_token).not.toBeNull();
	expect(resumed).toMatchObject({ ok: true });
	expect(targets[2]).toContain(`page_token=${encodeURIComponent(String(saved.page_token))}`);
	expect(laneActiveTitles(client)).toEqual(["a", "b", "c"]);
});

it("starts the snapshot over when the peer's boundary changed", async () => {
	const { server, client } = pairedDevices();
	for (const title of ["a", "b"]) laneRemember(server, title, { importKey: `${title}-key` });
	let fail = true;
	const intercept = (request: SyncChannelRequest) => {
		if (!fail || !isSnapshot(request) || !request.target.includes("page_token")) return null;
		fail = false;
		return laneReply(500, { error: "internal_error" });
	};
	await laneExchange(server, client, { intercept, limit: 1 });
	const before = getSyncResetState(server.store.db);
	setSyncResetState(server.store.db, {
		generation: before.generation + 1,
		snapshot_id: "after-reset",
	});
	const targets: string[] = [];
	const watch = (request: SyncChannelRequest) => {
		if (isSnapshot(request)) targets.push(request.target);
		return null;
	};

	const result = await laneExchange(server, client, { intercept: watch, limit: 1 });

	expect(result).toMatchObject({ ok: true });
	expect(targets[0]).toContain("snapshot_id=after-reset");
	expect(targets[0]).not.toContain("page_token");
	expect(laneActiveTitles(client)).toEqual(["a", "b"]);
});

it("checks the peer's eligibility again for every page", async () => {
	const { server, client } = pairedDevices();
	for (const title of ["a", "b"]) laneRemember(server, title, { importKey: `${title}-key` });
	const intercept = (request: SyncChannelRequest) => {
		// After the first page, the server's pairing stops being explicit.
		if (isSnapshot(request) && request.target.includes("page_token"))
			server.store.db.prepare("UPDATE sync_peers SET explicit_pairing_fingerprint = NULL").run();
		return null;
	};

	const result = await laneExchange(server, client, { intercept, limit: 1 });

	expect(result).toMatchObject({ ok: false });
	expect(laneActiveTitles(client)).toEqual(["a"]);
});

it("refuses an item too large for the channel and keeps the page token before it", async () => {
	const { server, client } = pairedDevices();
	laneRemember(server, "a small", { importKey: "a-key" });
	laneRemember(server, "z big", { body: "x".repeat(20_000), importKey: "z-key" });

	const first = await laneExchange(server, client, { limit: 1, maxEntryBytes: 10_000 });
	const saved = snapshotState(client, server, "pull");
	const second = await laneExchange(server, client, { limit: 1, maxEntryBytes: 10_000 });

	expect(first).toMatchObject({ ok: false });
	expect(second).toMatchObject({ ok: false });
	expect(snapshotState(client, server, "pull")).toEqual(saved);
	expect(saved.completed_at).toBeNull();
	expect(laneActiveTitles(client)).toEqual(["a small"]);
});

it("never deletes a row the snapshot leaves out", async () => {
	const { server, client } = pairedDevices();
	laneRemember(server, "kept on the client");
	await laneExchange(server, client);
	// The server loses the memory without a deletion, and the client takes a fresh snapshot.
	server.store.db.prepare("DELETE FROM memory_items").run();
	client.store.db.prepare("DELETE FROM coordinator_free_snapshot_progress").run();
	client.store.db.prepare("DELETE FROM coordinator_free_snapshot_receipts").run();

	const result = await laneExchange(server, client);

	expect(result).toMatchObject({ ok: true });
	expect(laneActiveTitles(client)).toEqual(["kept on the client"]);
});

it("backfills again after the devices unpair and pair again under an unchanged boundary", async () => {
	const { server, client } = pairedDevices();
	laneRemember(server, "op-less");
	withoutCopyRecords(server);
	await laneExchange(server, client);
	expect(laneActiveTitles(client)).toEqual(["op-less"]);
	removePairingState(client.store.db, {
		reason: "disconnect",
		deviceIds: [server.deviceId],
		localDeviceId: client.deviceId,
	});
	const kept = (table: string) =>
		client.store.db
			.prepare(`SELECT COUNT(*) FROM ${table} WHERE peer_device_id = ?`)
			.pluck()
			.get(server.deviceId);
	expect(kept("coordinator_free_snapshot_progress")).toBe(0);
	expect(kept("coordinator_free_snapshot_receipts")).toBe(0);
	// The cleanup of rows from a device this one no longer pairs with removed the copy.
	client.store.db.prepare("DELETE FROM memory_items").run();
	lanePair(server, client);
	expect(getReplicationCursor(client.store.db, server.deviceId, LANE_CURSOR_SCOPE)).toEqual([
		null,
		null,
	]);

	const result = await laneExchange(server, client);

	expect(result).toMatchObject({ ok: true });
	expect(laneActiveTitles(client)).toEqual(["op-less"]);
});

it("starts its own snapshot over when it prunes history while the snapshot is being sent", async () => {
	const { server, client } = pairedDevices();
	laneRemember(client, "a", { importKey: "a-key" });
	laneRemember(client, "c", { importKey: "c-key" });
	let pruned = false;
	const intercept = (request: SyncChannelRequest) => {
		if (pruned || request.method !== "POST" || !isSnapshot(request)) return null;
		pruned = true;
		// While the first page is sent, the client writes a memory that sorts before the
		// pages already sent, then prunes every op, its new one included.
		laneRemember(client, "late", { importKey: "0-late" });
		client.store.db.prepare("DELETE FROM replication_ops").run();
		setSyncResetState(client.store.db, { retained_floor_cursor: "9999-12-31T00:00:00Z|z" });
		return null;
	};

	const result = await laneExchange(server, client, { intercept, limit: 1 });

	expect(pruned).toBe(true);
	expect(result).toMatchObject({ ok: true });
	expect(laneActiveTitles(server)).toEqual(["a", "c", "late"]);
});

it("refuses a page whose token doesn't advance, instead of asking for it again", async () => {
	const { server, client } = pairedDevices();
	laneRemember(server, "a");
	let pages = 0;
	const boundary = () => getSyncResetState(server.store.db);
	const intercept = (request: SyncChannelRequest) => {
		if (!isSnapshot(request)) return null;
		pages += 1;
		return laneReply(200, {
			scope_id: "local-default",
			generation: boundary().generation,
			snapshot_id: boundary().snapshot_id,
			items: [],
			next_page_token: "same|1",
		});
	};

	const result = await laneExchange(server, client, { intercept });

	expect(result).toMatchObject({ ok: false });
	expect(pages).toBe(2);
});

it.each([
	["another boundary", () => ({ snapshot_id: "someone-else" })],
	[
		"more items than it asked for",
		(server: LaneDevice) => ({
			// Two deletions the server may send, of memories the client never had.
			items: ["a", "b"].map((key) => ({
				entity_id: key,
				op_type: "delete",
				payload_json: null,
				clock_rev: 1,
				clock_updated_at: "2026-11-28T00:00:00.000Z",
				clock_device_id: server.deviceId,
			})),
		}),
	],
])("refuses a page under %s", async (_case, change) => {
	const { server, client } = pairedDevices();
	const boundary = getSyncResetState(server.store.db);
	const intercept = (request: SyncChannelRequest) =>
		isSnapshot(request)
			? laneReply(200, {
					scope_id: "local-default",
					generation: boundary.generation,
					snapshot_id: boundary.snapshot_id,
					items: [],
					next_page_token: null,
					...change(server),
				})
			: null;

	const result = await laneExchange(server, client, { intercept, limit: 1 });

	expect(result).toMatchObject({ ok: false });
	expect(snapshotState(client, server, "pull")).toBeUndefined();
});

it("backfills again when the pairing is created again by any other path", async () => {
	const { server, client } = pairedDevices();
	laneRemember(server, "op-less");
	withoutCopyRecords(server);
	await laneExchange(server, client);
	// The pairing row is replaced without the unpair path, so its progress rows stay.
	client.store.db.prepare("DELETE FROM sync_peers WHERE peer_device_id = ?").run(server.deviceId);
	client.store.db.prepare("DELETE FROM memory_items").run();
	lanePair(server, client);

	const result = await laneExchange(server, client);

	expect(result).toMatchObject({ ok: true });
	expect(laneActiveTitles(client)).toEqual(["op-less"]);
});

it("records the items a snapshot sent and received in each device's sync activity", async () => {
	const { server, client } = pairedDevices();
	laneRemember(server, "server old");
	laneRemember(client, "client old");
	laneRemember(client, "client older");
	withoutCopyRecords(server);
	withoutCopyRecords(client);

	expect(await laneExchange(server, client)).toMatchObject({ ok: true });

	const clientView = readPeerSyncActivity(client.store.db, [server.deviceId]).get(server.deviceId);
	const serverView = readPeerSyncActivity(server.store.db, [client.deviceId]).get(client.deviceId);
	expect(clientView?.send).toMatchObject({ snapshotItems24h: 2, errorCode: null });
	expect(clientView?.send.lastSuccessAt).not.toBeNull();
	expect(clientView?.receive).toMatchObject({ snapshotItems24h: 1 });
	expect(serverView?.receive).toMatchObject({ snapshotItems24h: 2 });
});
