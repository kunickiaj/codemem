import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	answerDeviceQuestion,
	countDeviceQuestions,
	type DeviceQuestion,
	listDeviceQuestions,
} from "./device-questions.js";
import { rewindMemoryAuthor } from "./learning-capture-fixtures.js";
import { recordFirstAuthorKey } from "./memory-author-keys.js";
import {
	type AuthorFixture,
	assign,
	confirm,
	fingerprintOf,
	openAuthorStore,
	pair,
} from "./memory-author-test-fixtures.js";
import { collectOperationalStatus } from "./operational-status.js";
import type { MemoryStore } from "./store.js";

const NEW_KEY = "ssh-ed25519 another-fixture-key";
let fixture: AuthorFixture;
let store: MemoryStore;

beforeEach(() => {
	fixture = openAuthorStore();
	store = fixture.store;
});
afterEach(() => fixture.close());

const open = () => listDeviceQuestions(store.db, store.actorId);
const answer = (question: DeviceQuestion) =>
	answerDeviceQuestion(store.db, question.revision, store.actorId);
/** The questions that status counts. Mia's unassigned device can be confirmed too. */
const brief = () =>
	open()
		.filter(({ assigned, kind }) => assigned || kind === "approve_key")
		.map(({ kind, deviceId }) => `${kind} ${deviceId}`);

/** Records the device's key as its first one, and then pairs it again with another. */
function changeKey(device: string): void {
	store.db.transaction(() => recordFirstAuthorKey(store.db, device))();
	pair(store, device, NEW_KEY);
}

function onlyQuestion(kind: DeviceQuestion["kind"], deviceId: string): DeviceQuestion {
	const found = open().filter((item) => item.kind === kind && item.deviceId === deviceId);
	if (found.length !== 1 || !found[0]) throw new Error(`expected one ${kind} for ${deviceId}`);
	return found[0];
}

/** Every row of every table, by table. */
function contents(): Map<string, string> {
	const tables = store.db
		.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'
			AND sql NOT LIKE 'CREATE VIRTUAL%' AND name NOT LIKE 'memory_fts%' ORDER BY name`)
		.pluck()
		.all() as string[];
	return new Map(
		tables.map((name) => [name, JSON.stringify(store.db.prepare(`SELECT * FROM "${name}"`).all())]),
	);
}

function changedTables(before: Map<string, string>): string[] {
	return [...contents()].filter(([name, rows]) => before.get(name) !== rows).map(([name]) => name);
}

it("asks about each device assigned to this person, and only offers one that nothing assigns", () => {
	expect(brief()).toEqual(["confirm_own_device laptop", "confirm_own_device phone"]);
	expect(onlyQuestion("confirm_own_device", "mia").assigned).toBe(false);
	expect(onlyQuestion("confirm_own_device", "laptop")).toEqual({
		kind: "confirm_own_device",
		deviceId: "laptop",
		name: null,
		fingerprint: fingerprintOf("laptop"),
		earlierFingerprints: [],
		assigned: true,
		revision: expect.stringMatching(/^[0-9a-f]{64}$/),
	});
});

it("stops asking once the person confirmed, and asks again after another key", () => {
	expect(answer(onlyQuestion("confirm_own_device", "laptop"))).toBe(true);
	expect(brief()).toEqual(["confirm_own_device phone"]);

	pair(store, "laptop", NEW_KEY);

	expect(brief()).toContain("confirm_own_device laptop");
});

it("asks about a changed key with the earlier and the new one, for anybody's device", () => {
	changeKey("mia");
	const question = onlyQuestion("approve_key", "mia");
	expect(question.earlierFingerprints).toEqual([fingerprintOf("mia")]);
	expect(question.fingerprint).not.toBe(fingerprintOf("mia"));

	expect(answer(question)).toBe(true);

	expect(brief()).not.toContain("approve_key mia");
});

it("keeps the two questions about one device apart", () => {
	changeKey("laptop");
	expect(brief()).toEqual([
		"approve_key laptop",
		"confirm_own_device laptop",
		"confirm_own_device phone",
	]);

	expect(answer(onlyQuestion("confirm_own_device", "laptop"))).toBe(true);

	expect(brief()).toContain("approve_key laptop");
});

it("stores nothing when the key changed after the question was shown", () => {
	const confirmLaptop = onlyQuestion("confirm_own_device", "laptop");
	changeKey("mia");
	const approveMia = onlyQuestion("approve_key", "mia");
	pair(store, "laptop", NEW_KEY);
	pair(store, "mia", "ssh-ed25519 a-third-fixture-key");
	const before = contents();

	expect(answer(confirmLaptop)).toBe(false);
	expect(answer(approveMia)).toBe(false);
	expect(changedTables(before)).toEqual([]);
});

/** Switches this device to another Identity, as another process does. */
function switchIdentity(actorId: string): void {
	store.db.exec(`CREATE TABLE IF NOT EXISTS local_identity_generation(
		id INTEGER PRIMARY KEY, actor_id TEXT, generation INTEGER, updated_at TEXT)`);
	store.db
		.prepare(`INSERT OR IGNORE INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
			VALUES (?, 'Bo', 1, 'active', '2026-01-01', '2026-01-01')`)
		.run(actorId);
	store.db
		.prepare(`INSERT INTO local_identity_generation(id, actor_id, generation, updated_at)
			VALUES (1, ?, 1, '2026-01-01') ON CONFLICT(id) DO UPDATE SET
			actor_id = excluded.actor_id, generation = generation + 1`)
		.run(actorId);
}

const setVersion = "UPDATE identity_devices SET assignment_version = assignment_version + 1";

it.each([
	[
		"the device was unpaired and paired again with the same key",
		() => {
			store.db.prepare("DELETE FROM sync_peers WHERE peer_device_id IN ('laptop', 'mia')").run();
			pair(store, "laptop");
			pair(store, "mia", NEW_KEY);
		},
	],
	[
		"it was assigned again",
		() => {
			assign(store, "mia");
			store.db.prepare(setVersion).run();
		},
	],
	[
		"the Identity switched to another and back",
		() => {
			switchIdentity("bo");
			switchIdentity(store.actorId);
		},
	],
])("stores nothing after %s", (_name, change) => {
	const confirmLaptop = onlyQuestion("confirm_own_device", "laptop");
	changeKey("mia");
	const approveMia = onlyQuestion("approve_key", "mia");
	change();
	const before = contents();

	expect(answer(confirmLaptop)).toBe(false);
	expect(answer(approveMia)).toBe(false);
	expect(changedTables(before)).toEqual([]);

	// The question is still open, and its current form can be answered.
	expect(answer(onlyQuestion("confirm_own_device", "laptop"))).toBe(true);
	expect(answer(onlyQuestion("approve_key", "mia"))).toBe(true);
});

it("stores nothing for a process that still uses the Identity from before a switch", () => {
	changeKey("mia");
	switchIdentity("bo");
	// Asked by the old process after the switch, so only the Identity tells it apart.
	const approveMia = onlyQuestion("approve_key", "mia");
	expect(answer(approveMia)).toBe(false);
	expect(answerDeviceQuestion(store.db, approveMia.revision, "bo")).toBe(false);
});

it("stores nothing when the device has another name than the one shown", () => {
	const question = onlyQuestion("confirm_own_device", "laptop");
	store.db.prepare("UPDATE sync_peers SET name = 'Tablet' WHERE peer_device_id = 'laptop'").run();
	expect(answer(question)).toBe(false);
	expect(answer(onlyQuestion("confirm_own_device", "laptop"))).toBe(true);
});

it("reads the name and the pairing of a question in one snapshot", () => {
	store.db.prepare("UPDATE sync_peers SET name = 'Shown' WHERE peer_device_id = 'laptop'").run();
	const other = new Database(store.dbPath);
	const prepare = store.db.prepare.bind(store.db);
	let replaced = false;
	const spy = vi.spyOn(store.db, "prepare").mockImplementation((sql: string) => {
		// Another process replaces the pairing after the list of devices was read.
		if (!replaced && sql.includes("pinned_fingerprint")) {
			replaced = true;
			other.exec("UPDATE sync_peers SET name = 'Replaced' WHERE peer_device_id = 'laptop'");
			other.exec("UPDATE sync_peers SET public_key = 'gone' WHERE peer_device_id = 'phone'");
		}
		return prepare(sql);
	});
	const seen = open();
	spy.mockRestore();
	other.close();
	expect(replaced).toBe(true);
	expect(seen.map(({ name, deviceId }) => [deviceId, name])).toEqual([
		["laptop", "Shown"],
		["mia", null],
		["phone", null],
	]);
	const [laptop] = seen;
	expect(laptop && answer(laptop)).toBe(false);
});

it("changes only the answer when nothing was refused", () => {
	changeKey("mia");
	const before = contents();
	answer(onlyQuestion("confirm_own_device", "laptop"));
	// authorship_recovery counts the answers, so a pass that already runs saves no position after one.
	expect(changedTables(before)).toEqual(["authorship_recovery", "own_device_grants"]);

	const between = contents();
	answer(onlyQuestion("approve_key", "mia"));
	expect(changedTables(between)).toEqual(["authorship_recovery", "memory_author_keys"]);
});

it("reads the questions without changing anything", () => {
	changeKey("mia");
	const before = contents();
	open();
	countDeviceQuestions(store.db);
	expect(changedTables(before)).toEqual([]);
});

it("counts each open question once for the status", () => {
	changeKey("laptop");
	confirm(store, "phone");
	expect(countDeviceQuestions(store.db)).toEqual({ approve_key: 1, confirm_own_device: 1 });
	expect(
		collectOperationalStatus(store.db, { embeddingDisabled: true }).sync.device_questions,
	).toEqual({ approve_key: 1, confirm_own_device: 1 });
});

it("counts changed keys while no Identity is active", () => {
	changeKey("mia");
	store.db.prepare("UPDATE actors SET status = 'inactive'").run();
	expect(countDeviceQuestions(store.db)).toEqual({ approve_key: 1, confirm_own_device: 0 });
});

it("doesn't ask on behalf of another person who uses no Identity here", () => {
	store.db
		.prepare(`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
			VALUES ('mia', 'Mia', 0, 'active', '2026-01-01', '2026-01-01')`)
		.run();
	assign(store, "mia", "mia");
	expect(countDeviceQuestions(store.db)).toEqual({ approve_key: 0, confirm_own_device: 2 });
});

it("finds none in a store that has not taken the step yet", () => {
	store.db.exec(rewindMemoryAuthor);
	expect(open()).toEqual([]);
	expect(countDeviceQuestions(store.db)).toEqual({ approve_key: 0, confirm_own_device: 0 });
});
