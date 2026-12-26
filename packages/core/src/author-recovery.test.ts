/* A person's answer about a device leaves a request to read that device's memories again. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { requestAuthorRecovery } from "./author-recovery.js";
import { answerDeviceQuestion, listDeviceQuestions } from "./device-questions.js";
import { authorKeyState, pinnedKey, recordFirstAuthorKey } from "./memory-author-keys.js";
import {
	type AuthorFixture,
	confirm,
	fingerprintOf,
	openAuthorStore,
	pair,
	pairingInstance,
} from "./memory-author-test-fixtures.js";
import { confirmedOwnDevice } from "./own-device-grants.js";
import type { MemoryStore } from "./store.js";

// The device questions are asked only while the check is on.
vi.mock("./memory-author-switch.js", () => ({ MEMORY_AUTHOR_CHECK_ENABLED: true }));

const NEW_KEY = "ssh-ed25519 another-fixture-key";
let fixture: AuthorFixture;
let store: MemoryStore;

beforeEach(() => {
	fixture = openAuthorStore();
	store = fixture.store;
});
afterEach(() => fixture.close());

const requests = () =>
	store.db.prepare("SELECT * FROM authorship_recovery ORDER BY peer_device_id, scope_id").all();

const request = (device: string, cause: string) => ({
	peer_device_id: device,
	pairing_instance_id: pairingInstance(store, device),
	scope_id: "",
	cause,
	next_page: null,
	requested_at: expect.any(String),
	finished_at: null,
});

/** Records the device's key as its first one, and then gives the pairing another. */
function changeKey(device: string): void {
	store.db.transaction(() => recordFirstAuthorKey(store.db, device))();
	pair(store, device, NEW_KEY);
}

function answer(kind: string, device: string): boolean {
	const question = listDeviceQuestions(store.db, store.actorId).find(
		(open) => open.kind === kind && open.deviceId === device,
	);
	if (!question) throw new Error(`no ${kind} for ${device}`);
	return answerDeviceQuestion(store.db, question.revision, store.actorId);
}

/** What a request looks like after it was split into Spaces and partly read. */
function readPartly(device: string, pairing: string): void {
	const insert = store.db.prepare(`INSERT INTO authorship_recovery VALUES
		(?, ?, ?, 'device_confirmed', ?, '2026-01-01', ?)`);
	insert.run(device, pairing, "space-a", null, "2026-01-02");
	insert.run(device, pairing, "space-b", "page-3", null);
}

it("asks for the memories of the device that was confirmed", () => {
	expect(answer("confirm_own_device", "laptop")).toBe(true);
	expect(requests()).toEqual([request("laptop", "device_confirmed")]);
});

it("asks for the memories of the device whose key was approved", () => {
	changeKey("mia");
	expect(answer("approve_key", "mia")).toBe(true);
	expect(requests()).toEqual([request("mia", "key_approved")]);
});

it.each([
	["approved, then confirmed", ["approve_key", "confirm_own_device"]],
	["confirmed, then approved", ["confirm_own_device", "approve_key"]],
])("keeps one request that outlives the confirmation when a device is %s", (_name, answers) => {
	changeKey("laptop");
	for (const kind of answers) answer(kind, "laptop");
	expect(requests()).toEqual([request("laptop", "key_approved")]);

	// The confirmation ends with the assignment, and the approval still counts.
	store.db.prepare("DELETE FROM identity_devices WHERE device_id = 'laptop'").run();
	expect(confirmedOwnDevice(store.db, "laptop", store.actorId)).toBeNull();
	const { fingerprint } = pinnedKey(store.db, "laptop") ?? {};
	expect(authorKeyState(store.db, "laptop", fingerprint ?? "")).toBe("accepted");
});

const setLaptop = (change: string) =>
	store.db.exec(`UPDATE authorship_recovery SET ${change} WHERE peer_device_id = 'laptop'`);

it.each([
	["was finished", () => setLaptop("finished_at = '2026-01-02'")],
	["belongs to an earlier pairing", () => setLaptop("pairing_instance_id = 'earlier'")],
	["was for another key", () => pair(store, "laptop", "ssh-ed25519 a-third-fixture-key")],
])("asks because of the confirmation when the request from an approval %s", (_name, change) => {
	changeKey("laptop");
	answer("approve_key", "laptop");
	change();
	answer("confirm_own_device", "laptop");
	expect(requests()).toEqual([request("laptop", "device_confirmed")]);
});

it("doesn't take a repeated confirmation for an approval of the first key", () => {
	store.db.transaction(() => recordFirstAuthorKey(store.db, "laptop"))();
	answer("confirm_own_device", "laptop");
	store.db.prepare("UPDATE identity_devices SET assignment_version = assignment_version + 1").run();
	answer("confirm_own_device", "laptop");
	expect(requests()).toEqual([request("laptop", "device_confirmed")]);
});

it("starts from the first page again, and leaves other devices' requests alone", () => {
	readPartly("laptop", pairingInstance(store, "laptop"));
	readPartly("laptop", "an-earlier-pairing");
	readPartly("phone", pairingInstance(store, "phone"));
	const phone = requests().slice(-2);
	answer("confirm_own_device", "laptop");
	expect(requests()).toEqual([request("laptop", "device_confirmed"), ...phone]);
});

it("asks for nothing when the answer isn't stored", () => {
	expect(confirm(store, "laptop", "SHA256:not-the-key-of-the-laptop")).toBe(false);
	expect(confirm(store, "mia")).toBe(false);
	expect(requests()).toEqual([]);
});

it("stores no answer when the request can't be stored", () => {
	changeKey("mia");
	readPartly("laptop", pairingInstance(store, "laptop"));
	const before = requests();
	store.db.exec(`CREATE TRIGGER refuse BEFORE INSERT ON authorship_recovery
		BEGIN SELECT RAISE(ABORT, 'refused'); END`);
	expect(() => answer("confirm_own_device", "laptop")).toThrow("refused");
	expect(() => answer("approve_key", "mia")).toThrow("refused");
	expect(requests()).toEqual(before);
	expect(store.db.prepare("SELECT 1 FROM own_device_grants").all()).toEqual([]);
	expect(
		store.db.prepare("SELECT source FROM memory_author_keys WHERE device_id = 'mia'").pluck().get(),
	).toBe("paired");
});

it("needs the transaction that stores the answer", () => {
	const device = {
		deviceId: "laptop",
		fingerprint: fingerprintOf("laptop"),
		pairingInstanceId: pairingInstance(store, "laptop"),
	};
	expect(() => requestAuthorRecovery(store.db, device, "device_confirmed")).toThrow(
		"memory_author_transaction_required",
	);
	expect(requests()).toEqual([]);
});
