import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	coordinatorFreeEligibility,
	PairingChangedError,
	pairingsAwaitingAcceptance,
	withAcceptedPairing,
} from "./coordinator-free-lane.js";
import { recordDeviceCoordinatorHistory } from "./coordinator-history.js";
import { stepsForOpenStore } from "./exclusive-store-upgrade-test-fixtures.js";
import { pairAccepted, recordPairAcceptance } from "./pair-acceptance.js";
import { readPairingInstanceId } from "./pairing-instance.js";
import { applySchemaMigrations } from "./schema-migrations.js";
import { MemoryStore } from "./store.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import { ensureDeviceIdentity } from "./sync-identity.js";
import { updatePeerAddresses } from "./sync-peer-addresses.js";
import { initTestSchema } from "./test-utils.js";

const PEER = "peer-device";
const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPeerFixtureKeyNotARealKey000000000000000";
const OTHER_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOtherFixtureKeyNotARealKey00000000000000";

let directory: string;
let store: MemoryStore;
let keysDir: string;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "pair-acceptance-"));
	keysDir = join(directory, "keys");
	writeFileSync(join(directory, "config.json"), "{}");
	vi.stubEnv("CODEMEM_CONFIG", join(directory, "config.json"));
	vi.stubEnv("CODEMEM_KEYS_DIR", keysDir);
	for (const name of ["CODEMEM_SYNC_COORDINATOR_URL", "CODEMEM_SYNC_COORDINATOR_GROUP"])
		vi.stubEnv(name, undefined);
	const db = new Database(join(directory, "mem.sqlite"));
	initTestSchema(db);
	ensureDeviceIdentity(db, { keysDir });
	db.close();
	store = new MemoryStore(join(directory, "mem.sqlite"));
});

afterEach(() => {
	store.close();
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

/** What every way of saving a pairing stores, without anyone's confirmation. */
function savePairing(key = KEY) {
	updatePeerAddresses(store.db, PEER, ["127.0.0.1:7337"], {
		pinnedFingerprint: fingerprintPublicKey(key),
		publicKey: key,
		replaceTrust: true,
	});
}

function acceptedPairing() {
	savePairing();
	recordPairAcceptance(store.db, PEER);
}

function eligibility() {
	return coordinatorFreeEligibility(store.db, {
		peerDeviceId: PEER,
		channelAuthenticated: true,
		keysDir,
	});
}

describe("a saved pairing", () => {
	it("syncs without a coordinator only once it has been accepted", () => {
		savePairing();
		expect(eligibility()).toEqual({ eligible: false, reason: "peer_not_accepted" });
		recordPairAcceptance(store.db, PEER);
		expect(eligibility()).toEqual({ eligible: true });
	});

	it("keeps its acceptance when the same key is saved again", () => {
		acceptedPairing();
		savePairing();
		expect(pairAccepted(store.db, PEER)).toBe(true);
	});

	it("loses it when the key changes, and changing the key back doesn't restore it", () => {
		acceptedPairing();
		savePairing(OTHER_KEY);
		expect(pairAccepted(store.db, PEER)).toBe(false);
		savePairing(KEY);
		expect(pairAccepted(store.db, PEER)).toBe(false);
	});

	it.each(["pinned_fingerprint", "public_key", "pairing_instance_id"])(
		"loses it when %s alone changes and changes back",
		(column) => {
			acceptedPairing();
			const read = store.db.prepare(`SELECT ${column} FROM sync_peers`).pluck();
			const before = read.get();
			const write = store.db.prepare(`UPDATE sync_peers SET ${column} = ?`);
			write.run("changed");
			write.run(before);
			expect(pairAccepted(store.db, PEER)).toBe(false);
		},
	);

	it("loses it when the pairing is removed and saved again", () => {
		acceptedPairing();
		store.db.prepare("DELETE FROM sync_peers WHERE peer_device_id = ?").run(PEER);
		savePairing();
		expect(pairAccepted(store.db, PEER)).toBe(false);
	});

	it("has none after the upgrade that adds acceptance", () => {
		savePairing();
		// The store as it was before step 41, holding a pairing.
		store.db.exec(`DROP TRIGGER sync_peers_pair_acceptance_cleared;
			ALTER TABLE sync_peers DROP COLUMN pair_accepted_fingerprint;
			ALTER TABLE sync_peers DROP COLUMN pair_accepted_instance_id;
			DELETE FROM schema_migrations WHERE id >= 41;`);

		expect(applySchemaMigrations(store.db, stepsForOpenStore)).toEqual([
			41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62,
		]);

		expect(eligibility()).toEqual({ eligible: false, reason: "peer_not_accepted" });
	});
});

// Neither change touches what the acceptance is tied to, so only the recheck sees it.
describe("a pairing that changes during an exchange", () => {
	function exchange() {
		acceptedPairing();
		const pairing = {
			peerDeviceId: PEER,
			fingerprint: fingerprintPublicKey(KEY),
			instanceId: readPairingInstanceId(store.db, PEER),
			access: "write" as const,
		};
		const work = vi.fn();
		return { work, run: () => withAcceptedPairing(store.db, pairing, work) };
	}

	it("runs the work while the pairing is unchanged", () => {
		const { run, work } = exchange();
		run();
		expect(work).toHaveBeenCalledOnce();
	});

	it("runs no more work once a coordinator has known the peer", () => {
		const { run, work } = exchange();
		recordDeviceCoordinatorHistory(store.db, { deviceId: PEER, source: "coordinator_peer_list" });
		expect(run).toThrow(PairingChangedError);
		expect(work).not.toHaveBeenCalled();
		expect(pairAccepted(store.db, PEER)).toBe(true);
	});

	it("runs no more work once the pairing no longer counts as made by a person", () => {
		const { run, work } = exchange();
		store.db.prepare("UPDATE sync_peers SET explicit_pairing_fingerprint = NULL").run();
		expect(run).toThrow(PairingChangedError);
		expect(work).not.toHaveBeenCalled();
		expect(pairAccepted(store.db, PEER)).toBe(true);
	});
});

describe("pairings that wait to be accepted", () => {
	it("lists a pairing until it is accepted", () => {
		savePairing();
		expect(pairingsAwaitingAcceptance(store.db, { keysDir })).toEqual([
			{ peer_device_id: PEER, name: null },
		]);
		recordPairAcceptance(store.db, PEER);
		expect(pairingsAwaitingAcceptance(store.db, { keysDir })).toEqual([]);
	});

	it("lists none when a coordinator is configured", () => {
		savePairing();
		writeFileSync(
			join(directory, "config.json"),
			JSON.stringify({ sync_coordinator_url: "https://coordinator.invalid" }),
		);
		expect(pairingsAwaitingAcceptance(store.db, { keysDir })).toEqual([]);
	});

	it("lists none that a coordinator vouched for", () => {
		savePairing();
		store.db.prepare("UPDATE sync_peers SET trust_provenance = 'coordinator_policy'").run();
		expect(pairingsAwaitingAcceptance(store.db, { keysDir })).toEqual([]);
	});
});
