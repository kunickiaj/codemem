import Database from "better-sqlite3";
import { afterEach, expect, it } from "vitest";
import { loadPeerAddresses, updatePeerAddresses } from "./sync-peer-addresses.js";
import { initTestSchema } from "./test-utils.js";

const databases: Database.Database[] = [];
afterEach(() => {
	for (const db of databases.splice(0)) db.close();
});

it("never saves a peer address that has a path, from any source", () => {
	const db = new Database(":memory:");
	databases.push(db);
	initTestSchema(db);

	updatePeerAddresses(db, "peer", ["http://10.0.0.2:7337/codemem", "http://10.0.0.3:7337"]);
	updatePeerAddresses(db, "peer", ["https://peer.example.test/x"], { coordinatorCandidates: true });

	expect(loadPeerAddresses(db, "peer")).toEqual(["http://10.0.0.3:7337"]);
});
