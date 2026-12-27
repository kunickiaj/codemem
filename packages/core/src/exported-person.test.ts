import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	commitDeviceIdentityBindings,
	previewDeviceIdentityBindings,
} from "./device-identity-binding.js";
import type { DeviceIdentityInventoryInput } from "./device-identity-inventory.js";
import { readExport } from "./export-import.js";
import {
	change,
	type Db,
	evidenceFor,
	FINGERPRINT,
	hold,
	idFrom,
	MIA,
	openCheckedStore,
	receive,
	SELF,
	TOM,
	text,
} from "./memory-author-check-test-fixtures.js";
import { approveAuthorKey, earlierAuthorKeys } from "./memory-author-keys.js";
import { assign, confirm, recordBinding } from "./memory-author-test-fixtures.js";
import { recordLocalCreationSnapshot } from "./memory-creation-provenance.js";
import { allocateLocalMemorySource } from "./memory-source-identity.js";
import { removePeerFromThisDevice } from "./peer-removal.js";
import type { MemoryStore } from "./store.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import { updatePeerAddresses } from "./sync-peer-addresses.js";

/*
 * Whose memory an export says a received one is, after the confirmation that it was stored with
 * ended. MIA is a device that Ada, whose store this is, assigned in Devices to herself or to Mia.
 */

const check = vi.hoisted(() => ({ on: true }));
// The stores here have a public key and no key file, which an export would need.
vi.mock("./sync-identity.js", async (original) => ({
	...(await original<typeof import("./sync-identity.js")>()),
	loadRuntimeSigningPublicKey: (db: Db) =>
		db.prepare("SELECT public_key FROM sync_device").pluck().get(),
}));
vi.mock("./memory-author-switch.js", () => ({
	get MEMORY_AUTHOR_CHECK_ENABLED() {
		return check.on;
	},
}));

const AT = "2026-12-10T00:00:00.000Z";
const NEW_KEY = "ssh-ed25519 another-key";

let db: Db;
beforeEach(async () => {
	check.on = true;
	db = await openCheckedStore();
	const add = db.prepare(`INSERT INTO actors(actor_id, display_name, is_local, status, created_at,
		updated_at) VALUES (?, ?, ?, 'active', '2026-01-01', '2026-01-01')`);
	for (const [person, local] of [
		["ada", 1],
		["mia", 0],
		["zoe", 0],
	])
		add.run(person, person, local);
});
afterEach(() => db.close());

/** Assigns the device as a person does in Devices. */
function assignInDevices(device: string, person: string): void {
	const chosen = { deviceId: device, targetIdentityId: person, confirmed: true, allowRebind: true };
	const request = { bindings: [chosen] };
	const input: DeviceIdentityInventoryInput = {
		localDeviceId: SELF,
		coordinator: { availability: "available", safeErrorCode: null, enrollments: [] },
	};
	const { reviewedInventoryDigest } = previewDeviceIdentityBindings(db, input, request);
	const context = { localActorId: "ada", localDeviceId: SELF, now: () => AT };
	const outcome = commitDeviceIdentityBindings(db, context, input, {
		...request,
		reviewedInventoryDigest,
	});
	expect(outcome).toMatchObject({ status: "applied", writeCount: 1 });
	if (person === "ada") confirmOwn(device);
}

const confirmOwn = (device: string) =>
	expect(confirm({ db, actorId: "ada" } as unknown as MemoryStore, device, FINGERPRINT)).toBe(true);

/** The same as another system does it, which leaves nothing in the record of Devices. */
const assignOutsideDevices = (person: string) =>
	db.prepare("UPDATE identity_devices SET identity_id = ? WHERE device_id = ?").run(person, MIA);

const pairAgain = (publicKey: string) =>
	updatePeerAddresses(db, MIA, ["127.0.0.1:7337"], {
		pinnedFingerprint: fingerprintPublicKey(publicKey),
		publicKey,
		replaceTrust: true,
	});

const unpair = () => removePeerFromThisDevice(db, { localDeviceId: SELF, peerDeviceId: MIA });

function approveNewKey(): void {
	pairAgain(NEW_KEY);
	const shownFingerprint = fingerprintPublicKey(NEW_KEY);
	const shownEarlier = earlierAuthorKeys(db, MIA);
	expect(approveAuthorKey(db, { deviceId: MIA, shownEarlier, shownFingerprint })).toBe(true);
}

/** Receives one memory that the device wrote. Its sender named somebody else unless given. */
function arrive({ from = MIA, by = from, id = idFrom(by), actor_id = "claimed" } = {}): void {
	const metadata_json = { note: "kept", import_metadata: { note: "earlier" } };
	const payload = text(by, { actor_id, actor_display_name: "Claimed", metadata_json });
	const { applied } = receive(db, from, [change(from, id, { payload })]);
	expect(applied).toBe(1);
}

/** An edit on this device ends the evidence, so that only the stored device ID is left. */
const editHere = () => db.prepare("UPDATE memory_items SET title = 'Edited here'").run();

function exported() {
	const [memory] = readExport(db, { allProjects: true }).memory_items as Record<string, unknown>[];
	const { actor_id, actor_display_name, person_unknown = false, metadata_json } = memory ?? {};
	return { actor_id, actor_display_name, person_unknown, metadata_json };
}

const metadata = expect.objectContaining({ note: "kept", import_metadata: { note: "earlier" } });
const stands = (person: string) =>
	expect.objectContaining({ actor_id: person, actor_display_name: person });
const NOBODY = {
	actor_id: null,
	actor_display_name: null,
	person_unknown: true,
	metadata_json: metadata,
};

const PEOPLE = ["ada", "mia"] as const;
const other = (person: string) => (person === "ada" ? "mia" : "ada");

describe.each(PEOPLE)("a memory from a device that was confirmed as %s's", (person) => {
	beforeEach(() => {
		assignInDevices(MIA, person);
		arrive();
		expect(exported()).toEqual(stands(person));
	});

	it.each([
		["the device is unpaired", unpair],
		[
			"the assignment is revoked",
			() =>
				db.exec("UPDATE identity_devices SET status = 'revoked' WHERE device_id = 'device-mia'"),
		],
		[
			"the device is unpaired and paired again with the same key",
			() => {
				const key = db.prepare("SELECT public_key FROM sync_peers WHERE peer_device_id = ?");
				const publicKey = String(key.pluck().get(MIA));
				unpair();
				pairAgain(publicKey);
			},
		],
		[
			"the person is merged into another",
			() => {
				db.prepare(
					"UPDATE actors SET status = 'merged', merged_into_actor_id = 'zoe' WHERE actor_id = ?",
				).run(person);
				assignOutsideDevices("zoe");
			},
		],
	])("still has its person when %s", (_, end) => {
		end();
		expect(exported()).toEqual(stands(person));
		editHere();
		expect(exported()).toEqual(stands(person));
	});

	it.each([
		["the device is assigned to somebody else", () => assignInDevices(MIA, other(person))],
		["another system assigns it to somebody else", () => assignOutsideDevices("zoe")],
		[
			"it is assigned to somebody else and then unpaired",
			() => {
				assignInDevices(MIA, other(person));
				unpair();
			},
		],
		["the device comes back with another key", () => pairAgain(NEW_KEY)],
		["another key is approved", approveNewKey],
		[
			"another key is approved and the device is unpaired",
			() => {
				approveNewKey();
				unpair();
			},
		],
	])("names nobody and says so when %s", (_, end) => {
		end();
		expect(exported()).toEqual(NOBODY);
		editHere();
		expect(exported()).toEqual(NOBODY);
	});

	it.each([
		["", () => {}],
		[" that was unpaired before", unpair],
	])(
		"has its person again when another key is unpaired without approval, on a device%s",
		(_, first) => {
			first();
			pairAgain(NEW_KEY);
			expect(exported()).toEqual(NOBODY);
			unpair();
			expect(exported()).toEqual(stands(person));
			editHere();
			expect(exported()).toEqual(stands(person));
		},
	);

	it("has a person that its sender named again when the device is assigned back, unless the text was changed here", () => {
		db.prepare("DELETE FROM memory_items").run();
		arrive({ actor_id: person });
		assignInDevices(MIA, other(person));
		assignInDevices(MIA, person);
		expect(exported()).toEqual(stands(person));
		editHere();
		expect(exported()).toEqual(NOBODY);
	});

	it("names nobody after an edit when another system assigned the device in between", () => {
		assignOutsideDevices("zoe");
		assignInDevices(MIA, person);
		editHere();
		expect(exported()).toEqual(NOBODY);
	});

	it("is exported as it is stored while the check is off", () => {
		check.on = false;
		assignInDevices(MIA, other(person));
		expect(exported()).toEqual(stands(person));
	});
});

it("keeps the person when the device had first been assigned to somebody else", () => {
	assignInDevices(MIA, "zoe");
	assignInDevices(MIA, "mia");
	arrive();
	editHere();
	expect(exported()).toEqual(stands("mia"));
});

it("keeps the person that a memory from before the check named, unless Devices once confirmed them", () => {
	check.on = false;
	arrive({ actor_id: "zoe" });
	check.on = true;
	assignInDevices(MIA, "mia");
	pairAgain(NEW_KEY);
	expect(exported()).toMatchObject({ actor_id: "zoe", person_unknown: false });
	assignInDevices(MIA, "zoe");
	expect(exported()).toMatchObject({ actor_id: "zoe", person_unknown: false });
	assignInDevices(MIA, "mia");
	expect(exported()).toEqual(NOBODY);
});

it("needs both devices when one of this person's devices passed on what another wrote", () => {
	// Both use one key here, so Devices would refuse to give them to two people.
	const give = (device: string, person: string) => {
		assign({ db } as MemoryStore, device, person);
		if (person === "ada") confirmOwn(device);
	};
	for (const device of [MIA, TOM]) give(device, "ada");
	arrive({ from: TOM, by: MIA });
	expect(exported()).toEqual(stands("ada"));
	give(TOM, "mia");
	expect(exported()).toEqual(NOBODY);
	give(TOM, "ada");
	expect(exported()).toEqual(stands("ada"));
	give(MIA, "mia");
	expect(exported()).toEqual(NOBODY);
});

it("keeps the person of a memory that was created here and changed on another device", () => {
	assignInDevices(MIA, "ada");
	const created = db.transaction(() => {
		const { entityId } = allocateLocalMemorySource(db);
		recordLocalCreationSnapshot(
			db,
			hold(db, entityId, { actor_id: "ada", origin_device_id: SELF }),
		);
		return entityId;
	})();
	arrive({ by: SELF, from: MIA, id: created });
	expect(evidenceFor(db, created)).toMatchObject({ kind: "own_device", voucherDeviceId: MIA });
	assignInDevices(MIA, "mia");
	expect(exported()).toEqual(stands("ada"));
});

it.each([
	["Devices", "ada", () => assignInDevices(MIA, "ada")],
	[
		"what its sender had named",
		"claimed",
		() => {
			assign({ db } as MemoryStore, MIA, "ada");
			confirmOwn(MIA);
		},
	],
])("finds the earlier confirmation of an edited memory in %s", (_, actor_id, give) => {
	give();
	arrive({ actor_id });
	editHere();
	expect(exported()).toEqual(stands("ada"));
	assignOutsideDevices("mia");
	expect(exported()).toEqual(NOBODY);
});

it("keeps the person of this device's own memories when its Identity changes", () => {
	hold(db, "written-here", { actor_id: "ada", origin_device_id: SELF });
	assign({ db } as MemoryStore, SELF, "ada");
	recordBinding(db, SELF);
	assign({ db } as MemoryStore, SELF, "zoe");
	expect(exported()).toMatchObject({ actor_id: "ada", person_unknown: false });
});

it.each([
	[true, "actor_id"],
	[true, "origin_device_id"],
	[false, "actor_id"],
	[false, "origin_device_id"],
])("exports a memory as it is stored, with the check %s and bytes as its %s", (on, column) => {
	arrive();
	const row = db.prepare("SELECT * FROM memory_items").get() as Record<string, unknown>;
	const { id: _id, import_key: _key, ...copy } = row;
	const bytes = Buffer.from("ada");
	const stored = { ...copy, title: "From long ago", actor_id: "ada", [column]: bytes };
	const names = Object.keys(stored);
	db.prepare(
		`INSERT INTO memory_items(${names.join()}) VALUES (${names.map(() => "?").join()})`,
	).run(...Object.values(stored));
	check.on = on;
	const memories = readExport(db, { allProjects: true }).memory_items as Record<string, unknown>[];
	const memory = memories.find(({ title }) => title === "From long ago");
	expect(memory).toMatchObject({ [column]: bytes });
});
