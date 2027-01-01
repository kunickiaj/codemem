import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	fingerprintPublicKey,
	MemoryStore,
	mayNeedUpdateMessage,
	noteCurrentPeerVersion,
	noteOlderPeerVersion,
	recordSyncTransferObservation,
} from "@codemem/core";
import { afterEach, expect, it, vi } from "vitest";
import { recordExchangePass } from "../../core/src/exchange-pass-record.js";
import { createApp } from "./index.js";

const peerId = "fixture-peer";
const publicKey = "fixture-public-key";
const pin = fingerprintPublicKey(publicKey);
const previously = "2026-11-17T00:00:00.000Z";
const cleanup: Array<() => void> = [];

afterEach(() => {
	for (const close of cleanup.splice(0).reverse()) close();
	vi.restoreAllMocks();
});

function fixture() {
	const directory = mkdtempSync(join(tmpdir(), "codemem-explicit-pair-"));
	cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
	const store = new MemoryStore(join(directory, "mem.sqlite"));
	cleanup.push(() => store.close());
	const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network disabled"));
	store.db
		.prepare(`INSERT INTO sync_peers
		(peer_device_id, pinned_fingerprint, public_key, discovered_via_coordinator_id, trust_provenance, created_at)
		VALUES (?, ?, ?, 'https://coordinator.invalid', 'coordinator_policy', ?)`)
		.run(peerId, pin, publicKey, previously);
	const app = createApp({ storeFactory: () => store });
	const pair = () =>
		app.request("/api/sync/invites/import", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				invite: JSON.stringify({
					device_id: peerId,
					fingerprint: pin,
					public_key: publicKey,
					addresses: ["http://127.0.0.1:7337"],
				}),
			}),
		});
	const status = async () => {
		const response = await app.request("/api/sync/status");
		expect(response.status).toBe(200);
		const { peers } = (await response.json()) as { peers: Record<string, unknown>[] };
		return peers.find((peer) => peer.peer_device_id === peerId);
	};
	return { store, fetch, pair, status, app };
}

it("omits semantic index diagnostics only for requests that skip them", async () => {
	const { app } = fixture();
	const light = await app.request("/api/sync/status?includeSemanticIndex=false");
	expect(light.status).toBe(200);
	const lightBody = await light.json();
	expect(lightBody).not.toHaveProperty("semantic_index");
	expect(lightBody.status).not.toHaveProperty("semantic_index");

	const full = await app.request("/api/sync/status");
	expect(full.status).toBe(200);
	expect(await full.json()).toMatchObject({
		semantic_index: { state: expect.any(String) },
		status: { semantic_index: { state: expect.any(String) } },
	});
});

it("calls the sharing review only when it is requested", async () => {
	const { app, store } = fixture();
	const review = vi.spyOn(store, "sharingReviewSummary");
	const status = await app.request("/api/sync/status?includeDiagnostics=1");
	expect(status.status).toBe(200);
	expect(await status.json()).toMatchObject({ sharing_review: [] });
	expect(review).not.toHaveBeenCalled();

	const advanced = await app.request("/api/sync/status?includeSharingReview=1&project=codemem");
	expect(advanced.status).toBe(200);
	expect(review).toHaveBeenCalledExactlyOnceWith("codemem");
});

it("saves an explicit pair without claiming a connection or changing Space access", async () => {
	const f = fixture();
	// Prior sync history remains stored, but cannot verify the newly saved pair.
	const earlierSync = new Date(Date.now() - 1_000).toISOString();
	f.store.db
		.prepare("UPDATE sync_peers SET last_sync_at = ? WHERE peer_device_id = ?")
		.run(earlierSync, peerId);
	const saved = await f.pair();
	expect(saved.status).toBe(200);
	expect(await saved.json()).toMatchObject({ ok: true, type: "pair" });
	expect(await f.status()).toMatchObject({
		pairing_saved_at: expect.any(String),
		last_seen_at: expect.any(String),
		last_sync_at: earlierSync,
		authorized_scopes: [],
		status: { peer_state: "unknown", ping_status: "unknown", fresh: false },
	});
	const peers = await f.app.request("/api/sync/peers");
	expect(peers.status).toBe(200);
	expect(await peers.json()).toMatchObject({
		items: [
			expect.objectContaining({ peer_device_id: peerId, pairing_saved_at: expect.any(String) }),
		],
	});
	expect(f.fetch).not.toHaveBeenCalled();
	expect(
		f.store.db
			.prepare("SELECT trust_provenance FROM sync_peers WHERE peer_device_id = ?")
			.pluck()
			.get(peerId),
	).toBe("coordinator_policy");
});

it.each(["trust", "scope"] as const)(
	"shows %s refusal until a real successful sync supersedes it",
	async (category) => {
		const f = fixture();
		const refuse = f.store.db.prepare(`INSERT INTO sync_attempts
			(peer_device_id, started_at, finished_at, ok, ops_in, ops_out, error, failure_category)
			VALUES (?, ?, ?, 0, 0, 0, 'fixture refusal', ?)`);
		const earlier = new Date(Date.now() - 1_000).toISOString();
		refuse.run(peerId, earlier, earlier, category);
		expect((await f.pair()).status).toBe(200);
		expect((await f.status())?.sync_health).not.toHaveProperty("authorization_failure");
		const attempt = new Date().toISOString();
		refuse.run(peerId, attempt, attempt, category);
		expect(await f.status()).toMatchObject({ sync_health: { authorization_failure: category } });
		f.store.db
			.prepare(`INSERT INTO sync_attempts
		(peer_device_id, started_at, finished_at, ok, ops_in, ops_out) VALUES (?, ?, ?, 1, 0, 0)`)
			.run(peerId, attempt, attempt);
		f.store.db
			.prepare("UPDATE sync_peers SET last_sync_at = ? WHERE peer_device_id = ?")
			.run(attempt, peerId);
		const status = await f.status();
		expect(status).toMatchObject({ status: { peer_state: "online", sync_status: "ok" } });
		expect(status?.sync_health).not.toHaveProperty("authorization_failure");
	},
);

it("names a direct sync refusal by its code while diagnostics stay hidden", async () => {
	const f = fixture();
	f.store.db
		.prepare("UPDATE sync_peers SET last_error = ? WHERE peer_device_id = ?")
		.run(
			"all addresses failed | http://10.0.0.5:7337: legacy_not_allowed: peer did not accept an encrypted connection (status 404)",
			peerId,
		);

	const peer = await f.status();
	const listed = (await (await f.app.request("/api/sync/peers")).json()) as {
		items: Record<string, unknown>[];
	};

	expect(peer).toMatchObject({
		has_error: true,
		last_error: null,
		addresses: [],
		direct_sync_refusal: "legacy_not_allowed",
	});
	expect(listed.items[0]).toMatchObject({
		last_error: null,
		direct_sync_refusal: "legacy_not_allowed",
	});
});

it("names no refusal for a peer that couldn't be reached", async () => {
	const f = fixture();
	f.store.db
		.prepare("UPDATE sync_peers SET last_error = ? WHERE peer_device_id = ?")
		.run(
			"all addresses failed | http://10.0.0.5:7337: peer unreachable (connect ECONNREFUSED)",
			peerId,
		);

	expect(await f.status()).toMatchObject({ has_error: true, direct_sync_refusal: null });
});

it("names a peer that needs an update from its latest attempt, with no error on its row", async () => {
	const f = fixture();
	f.store.db
		.prepare(
			"INSERT INTO sync_attempts(peer_device_id, started_at, ok, ops_in, ops_out, error) VALUES (?, ?, 0, 0, 0, ?)",
		)
		.run(
			peerId,
			new Date().toISOString(),
			"all addresses failed | http://10.0.0.5:7337: noise_rejected: peer refused the encrypted connection (status 400); plaintext refused",
		);

	expect(await f.status()).toMatchObject({
		has_error: true,
		direct_sync_refusal: "peer_outdated",
	});
});

it.each(["peer_off", "other_pair_kind"] as const)(
	"reports %s from the latest attempt, until the device needs an update",
	async (ended) => {
		const f = fixture();
		f.store.db.prepare("UPDATE sync_peers SET pairing_instance_id = 'now'").run();
		recordExchangePass(f.store.db, peerId, {
			pass: { ended, notices: null, spaces: [] },
			transport: "direct",
			pairingInstanceId: "now",
			pinnedFingerprint: pin,
		});
		expect(await f.status()).toMatchObject({ has_error: true, direct_sync_refusal: ended });

		noteOlderPeerVersion(f.store.db, peerId);
		expect(await f.status()).toMatchObject({ direct_sync_refusal: "peer_outdated" });
	},
);

it("names a peer that dialed with an earlier protocol, also while it can't be reached", async () => {
	const f = fixture();
	noteOlderPeerVersion(f.store.db, peerId);

	expect(await f.status()).toMatchObject({
		direct_sync_refusal: "peer_outdated",
		sync_health: { state: "needs_attention" },
	});
});

it("counts a device as working again once a newer exchange overtook an old refusal", async () => {
	const f = fixture();
	// A refusal of this device's own attempt, from before the other device was updated.
	f.store.db
		.prepare(`INSERT INTO sync_attempts(peer_device_id, started_at, finished_at, ok, ops_in, ops_out,
		error, failure_category) VALUES (?, ?, ?, 0, 0, 0, ?, 'compatibility')`)
		.run(
			peerId,
			"2026-01-01T00:00:00.000Z",
			"2026-01-01T00:00:00.000Z",
			"noise_rejected: peer refused the encrypted connection (status 400); plaintext refused",
		);
	for (const direction of ["send", "receive"] as const)
		recordSyncTransferObservation(f.store.db, peerId, direction, { source: "inbound" });

	expect(await f.status()).toMatchObject({ sync_health: { state: "exchange_succeeded" } });
});

it("says nothing about updating once the refused device has connected here since", async () => {
	const f = fixture();
	const at = "2026-01-01T00:00:00.000Z";
	f.store.db
		.prepare(`INSERT INTO sync_attempts(peer_device_id, started_at, finished_at, ok, ops_in, ops_out,
		error, failure_category) VALUES (?, ?, ?, 0, 0, 0, ?, 'compatibility')`)
		.run(
			peerId,
			at,
			at,
			"noise_rejected: peer refused the encrypted connection (status 400); plaintext refused",
		);
	expect(await f.status()).toMatchObject({
		direct_sync_refusal: "peer_outdated",
		sync_health: { state: "needs_attention" },
	});

	noteCurrentPeerVersion(f.store.db, peerId);

	const status = await f.status();
	expect(status?.direct_sync_refusal).not.toBe("peer_outdated");
	expect(status?.sync_health).not.toMatchObject({ state: "needs_attention" });
});

// The doctor's own test expects the same sentence for the same stored state.
it("says a failing peer never reached over encryption may need an update", async () => {
	const f = fixture();
	const attempt = (ok: number, transport: string | null) => {
		const at = new Date().toISOString();
		f.store.db
			.prepare(
				"INSERT INTO sync_attempts(peer_device_id, started_at, finished_at, ok, ops_in, ops_out, transport) VALUES (?, ?, ?, ?, 0, 0, ?)",
			)
			.run(peerId, at, at, ok, transport);
	};
	attempt(0, null);
	expect(await f.status()).toMatchObject({
		update_hint: mayNeedUpdateMessage("This device"),
	});

	attempt(1, "relay");
	expect(await f.status()).not.toHaveProperty("update_hint");
});

it("never records an acceptance for a pairing saved in the Viewer", async () => {
	const f = fixture();
	expect((await f.pair()).status).toBe(200);
	expect(
		f.store.db
			.prepare(`SELECT explicit_pairing_fingerprint, pair_accepted_fingerprint,
				pair_accepted_instance_id FROM sync_peers WHERE peer_device_id = ?`)
			.get(peerId),
	).toEqual({
		explicit_pairing_fingerprint: pin,
		pair_accepted_fingerprint: null,
		pair_accepted_instance_id: null,
	});
});
