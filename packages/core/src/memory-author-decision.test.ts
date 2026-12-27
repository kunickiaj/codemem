import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { decideMemoryAuthor } from "./memory-author-decision.js";
import { approveAuthorKey, recordFirstAuthorKey } from "./memory-author-keys.js";
import {
	type AuthorFixture,
	assign,
	confirm,
	decide,
	fingerprintOf,
	keyOf,
	newId,
	OLD_ID,
	openAuthorStore,
	outcome,
	pair,
	pairingInstance,
	storeCopy,
} from "./memory-author-test-fixtures.js";
import type { MemoryStore } from "./store.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";

const REPLACED = "ssh-ed25519 fixture-replaced-key";

let fixture: AuthorFixture;
let store: MemoryStore;

beforeEach(() => {
	fixture = openAuthorStore();
	store = fixture.store;
});

afterEach(() => fixture.close());

const recordKey = (device: string) =>
	store.db.transaction(() => recordFirstAuthorKey(store.db, device))();

describe("text for a memory whose ID names its creator", () => {
	it("is accepted from the creator, with the key it uses", () => {
		expect(decide(store, { id: newId("mia"), from: "mia" })).toEqual({
			accepted: true,
			kind: "creator",
			creatorDeviceId: "mia",
			creatorFingerprint: fingerprintOf("mia"),
			voucherDeviceId: "mia",
			voucherFingerprint: fingerprintOf("mia"),
			pairingInstanceId: pairingInstance(store, "mia"),
		});
	});

	it("is refused from anyone else, whatever origin the item names", () => {
		for (const creator of ["laptop", "desktop", "unknown-device"])
			expect(outcome(store, { id: newId(creator), from: "mia", claimedOrigin: "mia" })).toBe(
				"not_from_creator",
			);
	});

	it("is accepted from an own device for this device's memories, once that device is confirmed", () => {
		const arrival = { id: newId("desktop"), from: "laptop" };
		expect(outcome(store, arrival)).toBe("not_from_creator");
		confirm(store, "laptop");
		expect(decide(store, arrival)).toMatchObject({
			kind: "own_device",
			creatorDeviceId: "desktop",
			creatorFingerprint: null,
			voucherDeviceId: "laptop",
		});
	});

	it("is accepted from an own device for another one only when both are confirmed", () => {
		const arrival = { id: newId("phone"), from: "laptop" };
		confirm(store, "laptop");
		expect(outcome(store, arrival)).toBe("creator_not_confirmed");
		confirm(store, "phone");
		expect(decide(store, arrival)).toMatchObject({
			kind: "own_device",
			creatorDeviceId: "phone",
			creatorFingerprint: fingerprintOf("phone"),
			voucherDeviceId: "laptop",
		});
	});

	it("is refused from a confirmed own device for another person's memory", () => {
		confirm(store, "laptop");
		expect(outcome(store, { id: newId("mia"), from: "laptop" })).toBe("creator_not_confirmed");
	});
});

describe("text for a memory whose ID names no creator", () => {
	const fromMia = { id: OLD_ID, from: "mia" };

	it("is provisional when the sender is the stored origin, and proves no creator", () => {
		storeCopy(store, OLD_ID, "mia");
		expect(decide(store, fromMia)).toMatchObject({
			kind: "provisional",
			creatorDeviceId: null,
			creatorFingerprint: null,
			voucherDeviceId: "mia",
		});
	});

	it("is refused when the stored origin is another device, whatever the item claims", () => {
		storeCopy(store, OLD_ID, "laptop");
		expect(outcome(store, { ...fromMia, claimedOrigin: "mia" })).toBe("not_from_creator");
	});

	it("is refused from a confirmed own device that isn't the stored origin", () => {
		storeCopy(store, OLD_ID, "phone");
		confirm(store, "laptop");
		confirm(store, "phone");
		expect(outcome(store, { id: OLD_ID, from: "laptop" })).toBe("not_from_creator");
	});

	it.each([null, "", " ", "local"])("is refused when the stored origin is %j", (origin) => {
		storeCopy(store, OLD_ID, origin);
		expect(outcome(store, { ...fromMia, claimedOrigin: "mia" })).toBe("creator_unknown");
	});

	it("is refused when two stored copies name different origins, or one names none", () => {
		storeCopy(store, OLD_ID, "mia");
		storeCopy(store, OLD_ID, "mia", { active: 0, scope: "another-space" });
		expect(outcome(store, fromMia)).toBe("provisional");
		storeCopy(store, OLD_ID, null, { active: 0, scope: "third-space" });
		expect(outcome(store, fromMia)).toBe("creator_unknown");
		store.db
			.prepare("UPDATE memory_items SET origin_device_id = 'laptop' WHERE origin_device_id IS NULL")
			.run();
		expect(outcome(store, fromMia)).toBe("creator_unknown");
	});

	it("is provisional without a copy only when the sender names itself", () => {
		expect(outcome(store, { ...fromMia, claimedOrigin: "mia" })).toBe("provisional");
		expect(outcome(store, { ...fromMia, claimedOrigin: "laptop" })).toBe("not_from_creator");
		expect(outcome(store, { ...fromMia, claimedOrigin: "local" })).toBe("creator_unknown");
		expect(outcome(store, fromMia)).toBe("creator_unknown");
	});

	it.each([
		["subtitle = 'Text'"],
		["narrative = 'Text'"],
		[`facts = '["Text"]'`],
		[`metadata_json = '{"summary":{"request":"Text"}}'`],
		[`metadata_json = '{"request":"[]"}'`],
		[`metadata_json = '{"request":"{}"}'`],
		[`metadata_json = '{"request":"null"}'`],
		["tags_text = 'discovery custom'"],
	])("counts the origin of an inactive copy with only %s", (assignment) => {
		const id = storeCopy(store, OLD_ID, "laptop", { active: 0, title: "", body: "" });
		store.db.prepare(`UPDATE memory_items SET ${assignment} WHERE id = ?`).run(id);
		expect(outcome(store, { ...fromMia, claimedOrigin: "mia" })).toBe("not_from_creator");
	});

	it("takes nothing from a blank placeholder with empty lists, white space or tags", () => {
		const id = storeCopy(store, OLD_ID, null, { active: 0, title: "\t\r\n ", body: "\n" });
		store.db
			.prepare(`UPDATE memory_items SET facts = '[]', concepts = '[]', tags_text = 'discovery',
				metadata_json = '{"clock_device_id":"laptop","facts":[],"summary":{},"request":null,"notes":" \\n"}' WHERE id = ?`)
			.run(id);
		expect(outcome(store, { ...fromMia, claimedOrigin: "mia" })).toBe("provisional");
		storeCopy(store, OLD_ID, "laptop", { scope: "another-space" });
		expect(outcome(store, { ...fromMia, claimedOrigin: "mia" })).toBe("not_from_creator");
	});

	it("counts the origin of an active copy without text", () => {
		storeCopy(store, OLD_ID, "laptop", { title: "", body: "" });
		expect(outcome(store, { ...fromMia, claimedOrigin: "mia" })).toBe("not_from_creator");
	});

	it("takes nothing from an inactive copy without text", () => {
		storeCopy(store, OLD_ID, "mia", { active: 0, title: "", body: "" });
		expect(outcome(store, fromMia)).toBe("creator_unknown");
		expect(outcome(store, { ...fromMia, claimedOrigin: "mia" })).toBe("provisional");
	});
});

describe("a creator's key that replaced another one", () => {
	const approve = (device: string, shownFingerprint = fingerprintPublicKey(REPLACED)) =>
		approveAuthorKey(store.db, {
			deviceId: device,
			shownEarlier: [fingerprintOf(device)],
			shownFingerprint,
		});

	it("isn't accepted until a person approves it", () => {
		recordKey("mia");
		pair(store, "mia", REPLACED);
		storeCopy(store, OLD_ID, "mia");
		const fromMia = { from: "mia", key: REPLACED };
		expect(outcome(store, { ...fromMia, id: newId("mia") })).toBe("key_not_approved");
		expect(outcome(store, { ...fromMia, id: OLD_ID })).toBe("key_not_approved");
		expect(approve("mia")).toBe(true);
		expect(outcome(store, { ...fromMia, id: newId("mia") })).toBe("creator");
		expect(outcome(store, { ...fromMia, id: OLD_ID })).toBe("provisional");
	});

	it("isn't approved by confirming the device, for its own text or through another own device", () => {
		recordKey("phone");
		pair(store, "phone", REPLACED);
		confirm(store, "laptop");
		expect(confirm(store, "phone", fingerprintPublicKey(REPLACED))).toBe(true);
		const direct = { id: newId("phone"), from: "phone", key: REPLACED };
		const passedOn = { id: newId("phone"), from: "laptop" };
		expect(outcome(store, direct)).toBe("key_not_approved");
		expect(outcome(store, passedOn)).toBe("key_not_approved");
		expect(approve("phone")).toBe(true);
		expect(outcome(store, direct)).toBe("creator");
		expect(outcome(store, passedOn)).toBe("own_device");
	});

	it("isn't approved by confirming the device, for what it passes on either", () => {
		recordKey("phone");
		pair(store, "phone", REPLACED);
		confirm(store, "laptop");
		expect(confirm(store, "phone", fingerprintPublicKey(REPLACED))).toBe(true);
		const passedOn = ["laptop", "desktop"].map((creator) => ({
			id: newId(creator),
			from: "phone",
			key: REPLACED,
		}));
		expect(passedOn.map((text) => outcome(store, text))).toEqual(
			passedOn.map(() => "key_not_approved"),
		);
		expect(approve("phone")).toBe(true);
		expect(passedOn.map((text) => outcome(store, text))).toEqual(passedOn.map(() => "own_device"));
	});
});

describe("the sender's connection", () => {
	it("must use the pinned key and the pairing it started under", () => {
		const id = newId("mia");
		expect(outcome(store, { id, from: "mia", key: keyOf("laptop") })).toBe("pairing_changed");
		const pairingInstanceId = pairingInstance(store, "mia");
		store.db.prepare("DELETE FROM sync_peers WHERE peer_device_id = 'mia'").run();
		expect(outcome(store, { id, from: "mia", pairingInstanceId })).toBe("pairing_changed");
		pair(store, "mia");
		expect(outcome(store, { id, from: "mia", pairingInstanceId })).toBe("pairing_changed");
		expect(outcome(store, { id, from: "mia" })).toBe("creator");
	});

	it("must have a pinned key that fits its fingerprint", () => {
		store.db.prepare("UPDATE sync_peers SET pinned_fingerprint = 'other'").run();
		expect(outcome(store, { id: newId("mia"), from: "mia" })).toBe("pairing_changed");
	});
});

it("is decided only inside a transaction, and writes nothing", () => {
	assign(store, "mia", "another-person");
	const before = store.db.prepare("SELECT total_changes()").pluck().get();
	decide(store, { id: newId("mia"), from: "mia" });
	expect(store.db.prepare("SELECT total_changes()").pluck().get()).toBe(before);
	const local = { deviceId: store.deviceId, actorId: store.actorId };
	const sender = { deviceId: "mia", fingerprint: fingerprintOf("mia"), pairingInstanceId: "x" };
	expect(() =>
		decideMemoryAuthor(store.db, local, { entityId: OLD_ID, claimedOriginDeviceId: null, sender }),
	).toThrow("memory_author_transaction_required");
});
