import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, fingerprintPublicKey, initTestSchema } from "@codemem/core";
import { afterEach, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "../../../core/src/coordinator-ed25519-key-id-test-fixtures.js";
import { promotePeerToNoiseRequired } from "../../../core/src/sync-transport-policy.js";
import { directSyncPeerIssues } from "./sync-doctor-transport.js";

const INTERVAL = { syncIntervalS: 120 };
const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
	vi.unstubAllEnvs();
});

function store(config: Record<string, unknown> = {}) {
	const directory = mkdtempSync(join(tmpdir(), "codemem-doctor-transport-"));
	cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
	writeFileSync(join(directory, "config.json"), JSON.stringify(config));
	vi.stubEnv("CODEMEM_CONFIG", join(directory, "config.json"));
	vi.stubEnv("CODEMEM_SYNC_ALLOW_LEGACY_PLAINTEXT", undefined);
	const db = connect(join(directory, "mem.sqlite"));
	cleanups.push(() => db.close());
	initTestSchema(db);
	const add = (id: string, publicKey: string | null, addresses: string[]) =>
		db
			.prepare(
				"INSERT INTO sync_peers(peer_device_id, name, pinned_fingerprint, public_key, addresses_json, created_at) VALUES (?, ?, ?, ?, ?, '2026-01-01T00:00:00Z')",
			)
			.run(
				id,
				id,
				fingerprintPublicKey(CANONICAL_PUBLIC_KEY),
				publicKey,
				JSON.stringify(addresses),
			);
	const attempt = (
		id: string,
		ok: boolean,
		transport: string | null = null,
		error: string | null = null,
	) => {
		const at = new Date().toISOString();
		db.prepare(
			"INSERT INTO sync_attempts(peer_device_id, started_at, finished_at, ok, ops_in, ops_out, transport, error) VALUES (?, ?, ?, ?, 0, 0, ?, ?)",
		).run(id, at, at, ok ? 1 : 0, transport, error);
	};
	return { db, add, attempt };
}

it("names each peer that direct sync can't reach as saved, and what to do", () => {
	const s = store();
	s.add("ready", CANONICAL_PUBLIC_KEY, ["http://10.0.0.2:7337"]);
	promotePeerToNoiseRequired(s.db, "ready", "authenticated_exchange");
	s.add("keyless", null, ["http://10.0.0.3:7337"]);
	promotePeerToNoiseRequired(s.db, "keyless", "authenticated_exchange");
	s.add("pathed", CANONICAL_PUBLIC_KEY, ["http://10.0.0.4:7337/codemem"]);
	promotePeerToNoiseRequired(s.db, "pathed", "authenticated_exchange");
	s.add("older", CANONICAL_PUBLIC_KEY, ["http://10.0.0.5:7337"]);
	s.add("tls", CANONICAL_PUBLIC_KEY, ["https://peer.example.test"]);
	promotePeerToNoiseRequired(s.db, "tls", "authenticated_exchange");
	s.add("tls-older", CANONICAL_PUBLIC_KEY, ["https://older.example.test"]);
	s.attempt("older", false);
	s.attempt("tls-older", false);

	expect(directSyncPeerIssues(s.db, INTERVAL)).toEqual([
		"peer keyless has no saved public key. Import its pairing payload again with `codemem sync pair --accept-file`.",
		"peer older hasn't connected directly over an encrypted connection yet, so it may need a newer codemem. Check that it's on and that both devices run the latest codemem. Then try `codemem sync once`.",
		"peer pathed: Peer address http://10.0.0.4:7337/codemem has a path. codemem needs the address without a path, such as http://10.0.0.4:7337.",
		"peer tls: Peer address https://peer.example.test uses https://, and this peer uses encrypted direct sync, which needs an http:// address. Save the peer's http:// address, or sync through the relay.",
		"peer tls-older: Peer address https://older.example.test uses https://. Encrypted direct sync needs an http:// address. Save the peer's http:// address, or use a relay available to both devices.",
		"peer tls-older hasn't connected directly over an encrypted connection yet, so it may need a newer codemem. Check that it's on and that both devices run the latest codemem. Then try `codemem sync once`.",
	]);
});

it("still flags a peer without encrypted sync, and one at an https:// address, with the retired setting on", () => {
	const s = store({ sync_allow_legacy_plaintext: true });
	s.add("older", CANONICAL_PUBLIC_KEY, ["http://10.0.0.5:7337"]);
	s.add("tls", CANONICAL_PUBLIC_KEY, ["https://peer.example.test"]);
	s.attempt("older", false);
	s.attempt("tls", false);

	expect(directSyncPeerIssues(s.db, INTERVAL)).toHaveLength(3);
});

it("gives no version advice to a peer that syncs, or was never tried", () => {
	const s = store();
	s.add("recent", CANONICAL_PUBLIC_KEY, []);
	s.attempt("recent", true, "direct");
	s.attempt("recent", false);
	s.add("relayed", CANONICAL_PUBLIC_KEY, []);
	s.attempt("relayed", true, "relay");
	s.attempt("relayed", false, "relay", "scoped channel exchange failed: relay_handshake_failed");
	s.add("untried", CANONICAL_PUBLIC_KEY, []);

	expect(directSyncPeerIssues(s.db, INTERVAL)).toEqual([]);
});

const longAgo = (s: ReturnType<typeof store>) =>
	s.db.prepare("UPDATE sync_attempts SET finished_at = '2026-01-02T00:00:00Z'").run();

it("flags an old relay success once a relay handshake has failed since", () => {
	const s = store();
	s.add("older", CANONICAL_PUBLIC_KEY, []);
	s.attempt("older", true, "relay");
	longAgo(s);
	s.attempt("older", false, "relay", "scoped channel exchange failed: relay_expired");
	s.attempt("older", false, "relay", "scoped channel exchange failed: relay_handshake_failed");
	s.attempt("older", false, "relay", "scoped channel exchange failed: relay_rejected");

	expect(directSyncPeerIssues(s.db, INTERVAL)).toEqual([
		expect.stringMatching(/^peer older .*may need a newer codemem/),
	]);
});

it("gives no version advice to a sleeping peer that syncs through the relay", () => {
	const s = store();
	s.add("asleep", CANONICAL_PUBLIC_KEY, []);
	s.attempt("asleep", false, "relay", "scoped channel exchange failed: relay_handshake_failed");
	s.attempt("asleep", true, "relay");
	longAgo(s);
	s.attempt("asleep", false, "relay", "scoped channel exchange failed: relay_rejected");
	s.attempt("asleep", false, "relay", "scoped channel exchange failed: relay_expired");

	expect(directSyncPeerIssues(s.db, INTERVAL)).toEqual([]);
});

it("counts a success as recent by the sync interval the doctor was given", () => {
	const s = store();
	s.add("slow", CANONICAL_PUBLIC_KEY, []);
	s.attempt("slow", true, "direct");
	const fifteenMinutesAgo = new Date(Date.now() - 15 * 60_000).toISOString();
	s.db.prepare("UPDATE sync_attempts SET finished_at = ?").run(fifteenMinutesAgo);

	expect(directSyncPeerIssues(s.db, { syncIntervalS: 600 })).toEqual([]);
	expect(directSyncPeerIssues(s.db, INTERVAL)).toHaveLength(1);
});
