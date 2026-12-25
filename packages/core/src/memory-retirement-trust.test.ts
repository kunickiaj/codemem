import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it } from "vitest";
import { getRetirementPeer, retainRetirementPeerTrust } from "./memory-retirement-trust.js";
import { initTestSchema, insertTestPeer } from "./test-utils.js";

const binding = { localDeviceId: "local", peerDeviceId: "peer" };
let db: InstanceType<typeof Database>;

const savedKeys = () => db.prepare("SELECT * FROM memory_retirement_peer_trust").all();
const retain = () => db.transaction(() => retainRetirementPeerTrust(db, binding))();

beforeEach(() => {
	db = new Database(":memory:");
	initTestSchema(db);
	insertTestPeer(db, binding.peerDeviceId);
});
afterEach(() => db.close());

it.each([null, "mismatched"])(
	"saves no key for a removed peer whose fingerprint is %s",
	(fingerprint) => {
		db.prepare("UPDATE sync_peers SET pinned_fingerprint = ?").run(fingerprint);

		retain();

		expect(savedKeys()).toEqual([]);
		expect(getRetirementPeer(db, binding)).toBeNull();
	},
);

it("saves the key of a removed peer whose fingerprint matches", () => {
	retain();

	expect(savedKeys()).toHaveLength(1);
});
