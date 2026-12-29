import Database from "better-sqlite3";
import { expect, it } from "vitest";
import type { CoordinatorEnrollment } from "./coordinator-store-contract.js";
import { devicesOfRemovedPeople } from "./removed-people-devices.js";

const removal = (identity_id: string, removed_at: string) => ({ identity_id, removed_at });
const REMOVALS = [removal("ada", "2026-01"), removal("ada", "2026-02"), removal("bob", "2026-03")];

interface Owners {
	/** The person on the coordinator's enrollment, and on its ownership record. */
	enrolled?: string;
	owner?: string;
	/** The people whom this device has the device with, and whether it's in use by them. */
	here?: [person: string, status: string][];
}

it.each<[what: string, owners: Owners, expected: [string, string] | null]>([
	["is enrolled for a removed person", { enrolled: "ada" }, ["ada", "2026-02"]],
	["is owned by a removed person", { owner: "ada" }, ["ada", "2026-02"]],
	["is theirs only on this device", { here: [["ada", "active"]] }, ["ada", "2026-02"]],
	["was theirs last here", { here: [["ada", "revoked"]] }, ["ada", "2026-02"]],
	[
		"is somebody else's here now",
		{
			here: [
				["ada", "revoked"],
				["eve", "active"],
			],
		},
		null,
	],
	["is of two removed people", { enrolled: "bob", owner: "ada" }, ["bob", "2026-03"]],
	["is nobody's", {}, null],
	["is of a person who wasn't removed", { enrolled: "eve", owner: "eve" }, null],
])("says whose a device is that %s", (_what, { enrolled, owner, here = [] }, expected) => {
	const db = new Database(":memory:");
	db.exec("CREATE TABLE identity_devices(device_id TEXT, identity_id TEXT, status TEXT)");
	for (const row of here) db.prepare("INSERT INTO identity_devices VALUES ('d', ?, ?)").run(row);
	const enrollment = { device_id: "d", identity_id: enrolled, ownership_identity_id: owner };

	const devices = devicesOfRemovedPeople(db, [enrollment as CoordinatorEnrollment], REMOVALS);

	const found = devices.get("d");
	expect(found ? [found.identityId, found.removedAt] : null).toEqual(expected);
	db.close();
});
