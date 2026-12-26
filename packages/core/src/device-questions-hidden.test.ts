import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	answerDeviceQuestion,
	countDeviceQuestions,
	listDeviceQuestions,
} from "./device-questions.js";
import { authorKeyState, earlierAuthorKeys } from "./memory-author-keys.js";
import {
	type AuthorFixture,
	fingerprintOf,
	openAuthorStore,
	pair,
} from "./memory-author-test-fixtures.js";
import { collectOperationalStatus } from "./operational-status.js";
import { removePeerFromThisDevice } from "./peer-removal.js";
import type { MemoryStore } from "./store.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";

const check = vi.hoisted(() => ({ enabled: false }));
vi.mock("./memory-author-switch.js", () => ({
	get MEMORY_AUTHOR_CHECK_ENABLED() {
		return check.enabled;
	},
}));

const NEW_KEY = "ssh-ed25519 another-fixture-key";
let fixture: AuthorFixture;
let store: MemoryStore;

beforeEach(() => {
	check.enabled = false;
	fixture = openAuthorStore();
	store = fixture.store;
});
afterEach(() => fixture.close());

/** Removes a pairing and pairs the device again with another key, as a person does. */
function pairAgainWithKey(device: string, key: string): void {
	removePeerFromThisDevice(store.db, { localDeviceId: store.deviceId, peerDeviceId: device });
	pair(store, device, key);
}

const open = () => listDeviceQuestions(store.db, store.actorId);
const none = { approve_key: 0, confirm_own_device: 0 };
const statusCounts = () =>
	collectOperationalStatus(store.db, { embeddingDisabled: true }).sync.device_questions;
const answerRows = () =>
	["memory_author_keys", "own_device_grants"].map((table) =>
		store.db.prepare(`SELECT * FROM ${table} ORDER BY device_id`).all(),
	);

it("asks nothing while the check is off", () => {
	pairAgainWithKey("mia", NEW_KEY);

	expect(open()).toEqual([]);
	expect(countDeviceQuestions(store.db)).toEqual(none);
	expect(statusCounts()).toEqual(none);
});

it("stores no answer to a question that was shown while the check was on", () => {
	pairAgainWithKey("mia", NEW_KEY);
	check.enabled = true;
	const shown = open();
	expect(shown.map(({ kind }) => kind)).toContain("approve_key");
	expect(shown.map(({ kind }) => kind)).toContain("confirm_own_device");
	const before = answerRows();
	check.enabled = false;

	for (const { revision } of shown)
		expect(answerDeviceQuestion(store.db, revision, store.actorId)).toBe(false);

	expect(answerRows()).toEqual(before);
});

it("leaves stored answers as they are", () => {
	check.enabled = true;
	for (const { revision } of open()) answerDeviceQuestion(store.db, revision, store.actorId);
	const stored = answerRows();
	expect(stored[1]).toHaveLength(2);
	check.enabled = false;

	open();
	statusCounts();

	expect(answerRows()).toEqual(stored);
});

it("still records that a device's key changed", () => {
	pairAgainWithKey("mia", NEW_KEY);

	expect(earlierAuthorKeys(store.db, "mia")).toEqual([fingerprintOf("mia")]);
	expect(authorKeyState(store.db, "mia", fingerprintPublicKey(NEW_KEY))).toBe("changed");
});
