/* Where a choice between copies is offered: on a page of the Feed, and under a device. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { setCopyAside } from "./copies-set-aside.js";
import { readDeviceCopyChoices } from "./copy-choice-offers.js";
import { spaceStream } from "./exchange-positions.js";
import { noteExchangeWaiting } from "./exchange-waiting.js";
import { readOtherCopies } from "./memory-reads.js";
import { MemoryStore } from "./store.js";
import {
	AUTHOR,
	at,
	ELSEWHERE,
	hold,
	LOCAL,
	NAMED,
	openSharingStore,
	THIRD,
} from "./two-copies-test-fixtures.js";

vi.mock("./coordinator-settings.js", () => ({ coordinatorGap: () => null }));

let directory: string;
let store: MemoryStore;

beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "codemem-copy-offers-"));
	vi.stubEnv("CODEMEM_CONFIG", join(directory, "config.json"));
	const path = join(directory, "mem.sqlite");
	(await openSharingStore(path)).close();
	store = new MemoryStore(path, {
		runtimeSigningKey: { deviceId: LOCAL, publicKey: CANONICAL_PUBLIC_KEY },
	});
});
afterEach(() => {
	store.close();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

/** Two copies of a memory, in two Spaces. */
const twice = (key: string) =>
	[
		hold(store.db, { title: `Title of ${key}` }, key),
		hold(store.db, { title: `Title of ${key}`, space: ELSEWHERE }, key),
	] as const;

const hide = (id: number) =>
	store.db.prepare("UPDATE memory_items SET scope_id = 'space-secret' WHERE id = ?").run(id);
/** This device loses its access to the third Space, or only what proves it. The author is still in it. */
const loseThird = (how: "ended" | "unknown") =>
	store.db
		.prepare(
			how === "ended"
				? "UPDATE scope_memberships SET status = 'revoked' WHERE scope_id = ? AND device_id = ?"
				: "DELETE FROM scope_membership_authorization_evidence WHERE scope_id = ? AND device_id = ?",
		)
		.run(THIRD, LOCAL);
const forget = (id: number) =>
	store.db
		.prepare("UPDATE memory_items SET active = 0, deleted_at = ? WHERE id = ?")
		.run(at(3), id);

describe("the memories of a page that have another copy", () => {
	it("are those with a second copy that this device can read", () => {
		const [one, other] = twice("two");
		const alone = hold(store.db, { title: "alone" }, "alone");
		const [half, hidden] = twice("half hidden");
		hide(hidden);

		expect([...readOtherCopies(store, [one, alone, half, hidden]).keys()]).toEqual([one]);
		expect([...readOtherCopies(store, [one, other]).keys()]).toEqual([one, other]);
		expect(readOtherCopies(store, [])).toEqual(new Map());
	});

	it("tell a copy that could be used from one that is gone", () => {
		const [one, other] = twice("two");
		const read = () => readOtherCopies(store, [one]).get(one);
		expect(read()).toMatchObject({ usable: true, undecided: true });
		setCopyAside(store.db, other, at(4));
		expect(read()).toMatchObject({ usable: true, undecided: false });
		forget(other);
		expect(read()).toMatchObject({ usable: false, undecided: false });
	});

	it("are read with the same number of queries for one memory as for forty", () => {
		const ids = Array.from({ length: 40 }, (_, index) => twice(`key ${index}`)[0]);
		const queries = (asked: number[]) => {
			const prepare = vi.spyOn(store.db, "prepare");
			readOtherCopies(store, asked);
			const count = prepare.mock.calls.length;
			prepare.mockRestore();
			return count;
		};
		queries(ids);
		expect(queries(ids)).toBe(queries(ids.slice(0, 1)));
	});
});

function list(ids: readonly number[], reason = "two_copies", dismissedAt: string | null = null) {
	store.db
		.prepare(`INSERT INTO unapplied_changes (peer_device_id, pairing_instance, stream,
			change_token, kind, reason, path, copy_ids, first_seen_at, last_seen_at, dismissed_at)
			SELECT peer_device_id, COALESCE(pairing_instance_id, ''), ?, ?, 'change', ?, 'pull', ?, ?, ?, ?
			FROM sync_peers WHERE peer_device_id = ?`)
		.run(NAMED, `${ids}`, reason, JSON.stringify(ids), at(1), at(1), dismissedAt, AUTHOR);
}

describe("the memories to choose for under a device", () => {
	const wait = (key: string, change: Partial<Parameters<typeof noteExchangeWaiting>[1]> = {}) =>
		noteExchangeWaiting(store.db, {
			peerDeviceId: AUTHOR,
			stream: spaceStream(NAMED),
			memoryKey: key,
			opId: `op-${key}`,
			opType: "upsert",
			reason: "two_copies",
			...change,
		});

	const offered = (limit = 10) => readDeviceCopyChoices(store, limit);

	it("are those of its waiting and its listed changes, each once", () => {
		const waiting = twice("waiting");
		const listed = twice("listed");
		wait("waiting");
		list(waiting);
		list(listed);
		expect(offered()).toEqual([
			{
				peer_device_id: AUTHOR,
				choices: [
					{ memory_id: waiting[0], title: "Title of waiting" },
					{ memory_id: listed[0], title: "Title of listed" },
				],
				more: false,
			},
		]);
	});

	it("are cut off, and say that more follow", () => {
		for (const key of ["a", "b", "c"]) {
			twice(key);
			wait(key);
		}
		expect(offered(3)).toMatchObject([{ choices: [{}, {}, {}], more: false }]);
		expect(offered(2)).toMatchObject([{ choices: [{}, {}], more: true }]);
	});

	it("aren't pushed out by waiting changes with nothing to choose", () => {
		for (const key of ["a", "b", "c", "d"]) {
			for (const id of twice(key)) forget(id);
			wait(key);
		}
		const [last] = twice("last");
		wait("last");
		expect(offered(2)).toMatchObject([{ choices: [{ memory_id: last }], more: false }]);
	});

	it("name the next memory once a copy of the first was picked, and read no title too many", () => {
		const keys = Array.from({ length: 12 }, (_, index) => `key ${index}`);
		const listed = keys.map((key) => twice(key));
		for (const ids of listed) list(ids);
		for (const [, other] of listed.slice(0, 5)) setCopyAside(store.db, other, at(4));
		const get = vi.spyOn(store, "get");
		expect(offered(2)).toMatchObject([
			{ choices: [{ title: "Title of key 5" }, { title: "Title of key 6" }], more: true },
		]);
		expect(get).toHaveBeenCalledTimes(3);
	});

	it("name a copy in use, never one that was forgotten", () => {
		const [one, other] = twice("key");
		store.db.prepare("UPDATE memory_items SET title = 'Forgotten' WHERE id = ?").run(one);
		list([one, other]);
		forget(one);
		expect(offered()).toMatchObject([{ choices: [{ memory_id: other, title: "Title of key" }] }]);
		forget(other);
		expect(offered()).toEqual([]);
	});

	it.each([
		["the same for a change that waits, once access ended", { waits: true, ended: true }],
		["none for one that waits while access isn't known", { waits: true, ended: false }],
		["none for one that is listed", { waits: false, ended: true }],
	])("are %s, when a third copy is hidden here", (_what, { waits, ended }) => {
		const ids = [...twice("key"), hold(store.db, { title: "Title of key", space: THIRD }, "key")];
		if (waits) wait("key");
		else list(ids);
		const without = offered();
		expect(without).toHaveLength(1);
		loseThird(ended ? "ended" : "unknown");
		expect(offered()).toEqual(waits && ended ? without : []);
	});

	it("name no copy that was set aside, while two others are undecided", () => {
		const third = hold(store.db, { title: "Third" }, "key");
		const [one, other] = twice("key");
		store.db.prepare("UPDATE memory_items SET title = 'Unused' WHERE id = ?").run(one);
		setCopyAside(store.db, one, at(4));
		list([one, other, third]);
		expect(offered()).toMatchObject([{ choices: [{ memory_id: other, title: "Title of key" }] }]);
	});

	it("are none for a pairing that ended", () => {
		list(twice("key"));
		store.db.prepare("UPDATE sync_peers SET pairing_instance_id = 'another'").run();
		expect(offered()).toEqual([]);
	});

	it.each<[string, (ids: readonly [number, number]) => void]>([
		["a copy was picked", ([, other]) => setCopyAside(store.db, other, at(4))],
		["the other copy can't be read", ([, other]) => hide(other)],
		[
			"the other copy is gone",
			([, other]) => store.db.prepare("DELETE FROM memory_items WHERE id = ?").run(other),
		],
	])("are none when %s", (_case, change) => {
		const ids = twice("key");
		wait("key");
		list(ids);
		expect(offered()).toHaveLength(1);
		change(ids);
		expect(offered()).toEqual([]);
	});

	it("are none for a change that a choice doesn't settle, or that was marked as seen", () => {
		twice("removal");
		wait("removal", { stream: "notices", opType: "access_cleanup" });
		twice("failed");
		wait("failed", { reason: "apply_failed" });
		list(twice("moved"), "unclear_move");
		list(twice("unsettled"), "copies_not_settled");
		list(twice("seen"), "two_copies", at(5));
		expect(offered()).toEqual([]);
	});
});
