import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, fingerprintPublicKey, initTestSchema } from "@codemem/core";
import { afterEach, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "../../../core/src/coordinator-ed25519-key-id-test-fixtures.js";
import { promotePeerToNoiseRequired } from "../../../core/src/sync-transport-policy.js";
import { directSyncPeerIssues } from "./sync-doctor-transport.js";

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
	return { db, add, config };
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

	expect(directSyncPeerIssues(s.db, s.config)).toEqual([
		"peer keyless has no saved public key. Import its pairing payload again with `codemem sync pair --accept-file`.",
		"peer older hasn't synced over an encrypted connection yet. If it runs an older codemem, update it. Until then, it can sync only through a relay.",
		"peer pathed: Peer address http://10.0.0.4:7337/codemem has a path. codemem needs the address without a path, such as http://10.0.0.4:7337.",
		"peer tls: Peer address https://peer.example.test uses https://, and this peer uses encrypted direct sync, which needs an http:// address. Save the peer's http:// address, or sync through the relay.",
		"peer tls-older: Peer address https://older.example.test uses https://. Encrypted direct sync needs an http:// address. Save the peer's http:// address, or turn on sync_allow_legacy_plaintext.",
		"peer tls-older hasn't synced over an encrypted connection yet. If it runs an older codemem, update it. Until then, it can sync only through a relay.",
	]);
});

it("doesn't flag a peer without encrypted sync, or one at an https:// address, while plaintext fallback is on", () => {
	const s = store({ sync_allow_legacy_plaintext: true });
	s.add("older", CANONICAL_PUBLIC_KEY, ["http://10.0.0.5:7337"]);
	s.add("tls", CANONICAL_PUBLIC_KEY, ["https://peer.example.test"]);

	expect(directSyncPeerIssues(s.db, s.config)).toEqual([]);
});

it("names an https:// address of a peer that uses encrypted direct sync, even with fallback on", () => {
	const s = store({ sync_allow_legacy_plaintext: true });
	s.add("tls", CANONICAL_PUBLIC_KEY, ["https://peer.example.test"]);
	promotePeerToNoiseRequired(s.db, "tls", "authenticated_exchange");

	expect(directSyncPeerIssues(s.db, s.config)).toEqual([
		"peer tls: Peer address https://peer.example.test uses https://, and this peer uses encrypted direct sync, which needs an http:// address. Save the peer's http:// address, or sync through the relay.",
	]);
});

it("reads the fallback setting from the config doctor loaded, not the default config", () => {
	// The default config leaves the fallback off. The config named with --config turns it on.
	const s = store();
	s.add("older", CANONICAL_PUBLIC_KEY, ["http://10.0.0.5:7337"]);
	s.add("tls", CANONICAL_PUBLIC_KEY, ["https://peer.example.test"]);

	expect(directSyncPeerIssues(s.db, { sync_allow_legacy_plaintext: true })).toEqual([]);
});
