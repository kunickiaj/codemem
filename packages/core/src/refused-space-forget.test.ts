/* While a group refuses this device, a person can still forget what this device wrote there. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	deliver,
	openSamePersonDevices,
	returnCopy,
	type SamePersonDevices,
	storedState,
} from "./memory-sharing-test-fixtures.js";
import { refuseDevice } from "./space-denial-test-fixtures.js";
import type { MemoryStore } from "./store.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("./coordinator-settings.js", () => ({ coordinatorGap: () => null }));

const GROUP = { coordinatorId: "server-a", groupId: "group-a" };
let devices: SamePersonDevices;

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	devices = await openSamePersonDevices();
	vi.setSystemTime(Date.now() + 1000);
});

afterEach(() => {
	devices.close();
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

const active = (store: MemoryStore, id: number) =>
	store.db.prepare("SELECT active FROM memory_items WHERE id = ?").pluck().get(id);
const deletions = ({ db }: MemoryStore) =>
	db.prepare("SELECT COUNT(*) FROM replication_ops WHERE op_type = 'delete'").pluck().get();

/** Asks for a Forget that has to change nothing at all. */
function expectNotForgotten(store: MemoryStore, id: number) {
	const before = storedState(store);
	expect(store.forgetForUser(id)).toBe(false);
	expect(storedState(store).written).toBe(before.written);
	expect(active(store, id)).toBe(1);
}

it("forgets a memory that was created here, and records its deletion for the others", () => {
	const { author, authoredId, second, copyId } = devices;
	author.db.exec("DELETE FROM replication_ops");
	refuseDevice(author, GROUP);
	expect(author.canMutateMemory(authoredId)).toBe(false);

	expect(author.forgetForUser(authoredId)).toBe(true);
	expect(author.forgetForUser(authoredId)).toBe(true);

	expect(deletions(author)).toBe(1);
	deliver(author, second);
	expect(active(second, copyId)).toBe(0);
});

it("forgets it although another device changed its text, which isn't shown here", () => {
	const { author, authoredId } = devices;
	returnCopy(devices);
	expect(author.get(authoredId)).not.toBeNull();
	refuseDevice(author, GROUP);
	expect(author.get(authoredId)).toBeNull();

	expect(author.forgetForUser(authoredId)).toBe(true);
	expect(active(author, authoredId)).toBe(0);
	expect(author.get(authoredId)).toBeNull();
});

it("doesn't forget a copy that came from another device of the same person", () => {
	const { second, copyId } = devices;
	refuseDevice(second, GROUP);
	const row = second.db.prepare("SELECT * FROM memory_items WHERE id = ?").get(copyId);
	expect(second.memoryOwnedBySelf(row as never)).toBe(true);
	expectNotForgotten(second, copyId);
});

it("doesn't forget an imported copy", () => {
	const { author } = devices;
	const now = new Date().toISOString();
	const id = Number(
		author.db
			.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, actor_id, scope_id,
				import_key, visibility, active, rev, metadata_json, created_at, updated_at)
				SELECT session_id, kind, 'Imported', body_text, actor_id, scope_id, 'imported-key',
					visibility, 1, 1, '{}', ?, ? FROM memory_items LIMIT 1`)
			.run(now, now).lastInsertRowid,
	);
	refuseDevice(author, GROUP);
	expectNotForgotten(author, id);
});

it.each([
	["there is no refusal", () => {}],
	[
		"the refusal is for another key",
		(store: MemoryStore) => {
			refuseDevice(store, GROUP);
			store.db.exec("UPDATE space_read_denials SET key_id = 'another'");
		},
	],
	["it was refused too", (store: MemoryStore) => refuseDevice(store, GROUP)],
])("doesn't forget in a Space this device was removed from, when %s", (_when, refuse) => {
	const { author, authoredId } = devices;
	refuse(author);
	author.db.exec("UPDATE scope_memberships SET status = 'revoked'");
	expectNotForgotten(author, authoredId);
});

it("allows no other change to a memory that was created here", () => {
	const { author, authoredId } = devices;
	refuseDevice(author, GROUP);
	const before = storedState(author);
	expect(author.getForMutation(authoredId)).toBeNull();
	expect(() => author.updateMemoryVisibilityForUser(authoredId, "private")).toThrow("not found");
	expect(() => author.moveMemoryProjectForUser(authoredId, "other")).toThrow("not found");
	expect(storedState(author).written).toBe(before.written);
});

it.each([
	["true, as without the copy,", "another Space", "elsewhere", true],
	["that it can't tell", "the same Space", null, "ForgetHistoryUncertainError"],
])(
	"answers %s when a hidden copy in %s changed at the same time",
	(_answer, _space, scopeId, expected) => {
		const { author, authoredId } = devices;
		const { db } = author;
		expect(author.forgetForUser(authoredId)).toBe(true);
		// As an older version left it: a deletion that doesn't say which copy it was for.
		db.exec("DELETE FROM replication_op_copies; DELETE FROM memory_tombstones");
		refuseDevice(author, GROUP);
		const answer = () => {
			try {
				return author.forgetForUser(authoredId);
			} catch (error) {
				return (error as Error).name;
			}
		};
		expect(answer()).toBe(true);
		db.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, scope_id, import_key,
			visibility, active, rev, metadata_json, created_at, updated_at)
		SELECT session_id, kind, 'Hidden', body_text, COALESCE(?, scope_id), import_key, visibility, 1,
			rev, metadata_json, created_at, updated_at FROM memory_items`).run(scopeId);
		const before = storedState(author).written;
		expect(answer()).toBe(expected);
		expect(storedState(author).written).toBe(before);
	},
);
