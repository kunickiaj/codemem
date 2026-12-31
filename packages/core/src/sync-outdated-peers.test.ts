import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import * as httpClient from "./peer-http-client.js";
import { createRelayPeerClient } from "./relay-peer-client.js";
import { relayAudienceId, relayBodyDigest } from "./relay-service-proof.js";
import * as channelPass from "./sync-channel-pass.js";
import { recordPeerSuccess, recordSyncAttempt } from "./sync-discovery.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import { ensureDeviceIdentity } from "./sync-identity.js";
import { runSyncPass } from "./sync-orchestration.js";
import {
	noteCurrentPeerVersion,
	noteOlderPeerVersion,
	outdatedPeers,
	peerUpdateAdvice,
} from "./sync-outdated-peers.js";
import * as syncPass from "./sync-pass.js";
import * as spaceRequest from "./sync-scope-protocol.js";
import { initTestSchema } from "./test-utils.js";

let db: Database.Database;
let listener: Server;
let address: string;
let keysDir: string;

/** What codemem 0.51 and the first 0.52 candidates answer to the current upgrade. */
async function earlierListener(): Promise<void> {
	listener = createServer();
	listener.on("upgrade", (_request, socket) => {
		socket.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
	});
	await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
	address = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
}

function relayClient() {
	const { privateKey, publicKey } = generateKeyPairSync("ed25519");
	const raw = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url");
	const wire = Buffer.concat([Buffer.from("0000000b7373682d6564323535313900000020", "hex"), raw]);
	const pin = `ssh-ed25519 ${wire.toString("base64")}`;
	return createRelayPeerClient({
		enabled: false,
		url: "wss://relay.invalid/v1/relay",
		servicePublicKey: pin,
		deviceId: "local",
		localIdentity: { key: privateKey, expectedPin: pin },
		authorityId: "authority",
		groupId: "group",
		relayAudienceId: relayAudienceId("wss://relay.invalid", relayBodyDigest(wire)),
		externalPathname: "/v1/relay/admission-check",
		coordinator: { check: vi.fn(async () => null) },
		resolvePeerPin: () => pin,
		validateLocal: () => true,
		onInbound: vi.fn(async () => {}),
	});
}

beforeEach(async () => {
	db = new Database(":memory:");
	initTestSchema(db);
	await earlierListener();
	keysDir = mkdtempSync(join(tmpdir(), "codemem-outdated-peer-"));
	ensureDeviceIdentity(db, { keysDir });
	db.prepare(
		`INSERT INTO sync_peers(peer_device_id, name, pinned_fingerprint, public_key, addresses_json, created_at)
		VALUES ('peer', 'Study laptop\u001b[31m', ?, ?, ?, '2026-01-01')`,
	).run(
		fingerprintPublicKey(CANONICAL_PUBLIC_KEY),
		CANONICAL_PUBLIC_KEY,
		JSON.stringify([address]),
	);
});

afterEach(async () => {
	vi.restoreAllMocks();
	db.close();
	await new Promise((resolve) => listener.close(resolve));
	rmSync(keysDir, { recursive: true, force: true });
});

const NAMED = [{ peer_device_id: "peer", label: "Study laptop [31m" }];

async function passWithRelay(relayOk: boolean, failure: { peerAnswered?: true } = {}) {
	vi.spyOn(channelPass, "syncScopedChannelOnce").mockResolvedValue({
		ok: relayOk,
		scope_id: "space",
		opsIn: 0,
		opsOut: 0,
		bootstrapped: false,
		...(!relayOk && { error: "relay_handshake_failed", ...failure }),
	});
	return runSyncPass(db, "peer", {
		keysDir,
		reachability: { scopeId: "space", logicalOrigin: "https://peer.invalid", relay: relayClient() },
	});
}

it("names a peer that answers as an earlier release, without a relay", async () => {
	const result = await runSyncPass(db, "peer", { keysDir });

	expect(result).toMatchObject({ ok: false, error: expect.stringContaining("status 400") });
	expect(outdatedPeers(db)).toEqual(NAMED);
});

it("still names it when the relay handshake fails too", async () => {
	const result = await passWithRelay(false);

	expect(result.transport).toBe("relay");
	expect(outdatedPeers(db)).toEqual(NAMED);
});

it("keeps the relay's error once the peer has answered over the relay", async () => {
	const result = await passWithRelay(false, { peerAnswered: true });

	expect(result.error).toBe("relay_handshake_failed");
	expect(outdatedPeers(db)).toEqual([]);
});

/** A relay pass whose requests after the status check get `afterStatus`. */
async function channelPassAnswering(afterStatus: () => [number, Record<string, unknown>]) {
	const boundary = {
		scope_id: "space",
		generation: 1,
		snapshot_id: "snapshot",
		baseline_cursor: null,
		retained_floor_cursor: null,
	};
	vi.spyOn(httpClient, "createPeerHttpExecutor").mockReturnValue(async (_method, url) => {
		if (!url.includes("/v1/status")) return afterStatus();
		return [
			200,
			{
				device_id: "peer",
				fingerprint: fingerprintPublicKey(CANONICAL_PUBLIC_KEY),
				protocol_version: "2",
				sync_capability: "scoped",
				authorized_scopes: [{ scope_id: "space", sync_reset: boundary }],
				sync_reset: boundary,
			},
		];
	});
	// Space membership has its own tests. This one is about where the pass failed.
	vi.spyOn(spaceRequest, "parseSyncScopeRequest").mockReturnValue({ ok: true } as never);
	return channelPass.syncScopedChannelOnce({
		db,
		peerDeviceId: "peer",
		scopeId: "space",
		logicalOrigin: "https://peer.invalid",
		factory: { open: vi.fn() },
		keysDir,
	});
}

it("marks a refused pull after the status check as answered", async () => {
	const result = await channelPassAnswering(() => [500, {}]);

	expect(result).toMatchObject({ ok: false, peerAnswered: true });
});

it("marks an error thrown after the status check as answered", async () => {
	vi.spyOn(syncPass, "syncScopedPeerPull").mockRejectedValue(new Error("dropped"));

	const result = await channelPassAnswering(() => [500, {}]);

	expect(result).toMatchObject({ ok: false, peerAnswered: true });
});

it("stops naming it once a sync gets through", async () => {
	await passWithRelay(false);
	await passWithRelay(true);

	expect(outdatedPeers(db)).toEqual([]);
});

it("doesn't name a peer that is only unreachable", async () => {
	await new Promise((resolve) => listener.close(resolve));

	await runSyncPass(db, "peer", { keysDir });

	expect(outdatedPeers(db)).toEqual([]);
});

/** An attempt of our own towards the device. */
function attempt(ok: 0 | 1, error: string | null = null): void {
	db.prepare(`INSERT INTO sync_attempts(peer_device_id, started_at, finished_at, ok, ops_in,
		ops_out, error) VALUES ('peer', ?, ?, ?, 0, 0, ?)`).run(
		new Date().toISOString(),
		new Date().toISOString(),
		ok,
		error,
	);
}

const EARLIER_ANSWER =
	"noise_rejected: peer refused the encrypted connection (status 400); plaintext refused";

const advice = () => peerUpdateAdvice(db, "peer", { staleAfterMs: 60_000 });

it("keeps naming a device that dialed with an earlier protocol while it can't be reached", () => {
	noteOlderPeerVersion(db, "peer");
	attempt(0, "all addresses failed: peer unreachable (connect ECONNREFUSED)");

	expect(outdatedPeers(db)).toEqual(NAMED);
	expect(advice()).toBe("needs_update");
});

it("doesn't name a device that is only offline", () => {
	attempt(0, "all addresses failed: peer unreachable (connect ECONNREFUSED)");

	expect(outdatedPeers(db)).toEqual([]);
});

it.each([
	["an attempt succeeds", () => recordSyncAttempt(db, "peer", { ok: true })],
	["a direct sync succeeds", () => recordPeerSuccess(db, "peer", null)],
	["the device connects here with the current protocol", () => noteCurrentPeerVersion(db, "peer")],
	[
		"the device is paired again with another key",
		() => db.prepare("UPDATE sync_peers SET pinned_fingerprint = 'another'").run(),
	],
	[
		"the pairing starts over",
		() => db.prepare("UPDATE sync_peers SET pairing_instance_id = 'b'").run(),
	],
])("stops naming it once %s", (_when, happens) => {
	noteOlderPeerVersion(db, "peer");

	happens();

	expect(outdatedPeers(db)).toEqual([]);
});

it("keeps naming it when an earlier release records a success in the same store", () => {
	noteOlderPeerVersion(db, "peer");

	attempt(1);

	expect(outdatedPeers(db)).toEqual(NAMED);
});

it("keeps the name when the pairing is saved again unchanged", () => {
	noteOlderPeerVersion(db, "peer");

	db.prepare(`UPDATE sync_peers SET pinned_fingerprint = pinned_fingerprint,
		public_key = public_key, name = name`).run();

	expect(outdatedPeers(db)).toEqual(NAMED);
});

it("notes nothing for a device that isn't paired", () => {
	noteOlderPeerVersion(db, "stranger");

	expect(outdatedPeers(db)).toEqual([]);
	expect(db.prepare("SELECT count(*) FROM sync_peers").pluck().get()).toBe(1);
});

/** This device's own attempt that found an earlier version, a minute ago. */
function refused(): void {
	const at = new Date(Date.now() - 60_000).toISOString();
	db.prepare(`INSERT INTO sync_attempts(peer_device_id, started_at, finished_at, ok, ops_in,
		ops_out, error) VALUES ('peer', ?, ?, 0, 0, 0, ?)`).run(at, at, EARLIER_ANSWER);
}

it("stops naming a device whose connection came after the attempt that found it outdated", () => {
	refused();
	expect(outdatedPeers(db)).toEqual(NAMED);

	noteCurrentPeerVersion(db, "peer");

	expect(outdatedPeers(db)).toEqual([]);
	expect(advice()).not.toBe("needs_update");
});

it("names it again when a later attempt finds an earlier version", () => {
	refused();
	noteCurrentPeerVersion(db, "peer");

	db.prepare("UPDATE sync_peers SET current_version_seen_at = ?").run("2026-01-01T00:00:00.000Z");
	attempt(0, EARLIER_ANSWER);

	expect(outdatedPeers(db)).toEqual(NAMED);
	expect(advice()).toBe("needs_update");
});

it("names it again when it dials with an earlier protocol after connecting", () => {
	refused();
	noteCurrentPeerVersion(db, "peer");

	noteOlderPeerVersion(db, "peer");

	expect(outdatedPeers(db)).toEqual(NAMED);
	expect(advice()).toBe("needs_update");
});

it("writes nothing for a connection from a device that nothing calls outdated", () => {
	noteCurrentPeerVersion(db, "peer");

	expect(db.prepare("SELECT current_version_seen_at FROM sync_peers").pluck().get()).toBeNull();
});
