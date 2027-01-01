/* Three devices in one Space. A peer has used the ID that this device gives a change of its own. */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	OTHER_SPACE,
	openHolder,
	openSamePersonDevices,
	type SamePersonDevices,
} from "./memory-sharing-test-fixtures.js";
import { runReplicationBackfillSlice } from "./replication-backfill.js";
import { backfillScopeIds } from "./scope-backfill.js";
import type { MemoryStore } from "./store.js";
import {
	applyReplicationOps,
	filterReplicationOpsForSync,
	loadReplicationOpsSince,
	recordReplicationOp,
	recordScopeReassignment,
} from "./sync-replication.js";
import { pairedSender } from "./test-utils.js";

// The devices share through a coordinator, which isn't what these tests check.
vi.mock("./coordinator-settings.js", () => ({ coordinatorGap: () => null }));

const SPACE = "scope-a";
const OUTSIDER = "device-grantee";
let open: { close(): void }[] = [];

afterEach(() => {
	for (const store of open) store.close();
	open = [];
	vi.unstubAllEnvs();
});

interface Devices extends SamePersonDevices {
	holder: MemoryStore;
}

async function openDevices(): Promise<Devices> {
	const devices = await openSamePersonDevices();
	const { holder } = await openHolder(devices.author);
	open.push(devices, holder);
	return { ...devices, holder };
}

const dropOwnLog = ({ db }: MemoryStore) =>
	db.exec("DELETE FROM replication_ops WHERE device_id = 'device-author'");

function backfill({ author }: Devices): void {
	runReplicationBackfillSlice(author.db, { maxRuntimeMs: 1_000, waitForWriteLock: false });
}

function forget({ author, authoredId }: Devices): void {
	author.forget(authoredId);
}

/** Takes the changes this device made out of their Space, and lets the scope backfill place them. */
function placeAgain({ author }: Devices): void {
	author.db.exec(`UPDATE replication_ops SET scope_id = NULL
		WHERE device_id = 'device-author' AND op_id NOT GLOB 'rescoped:*'`);
	backfillScopeIds(author.db);
}

function move({ author, authoredId }: Devices): void {
	recordScopeReassignment(author.db, {
		operationId: "share",
		memoryId: authoredId,
		oldScopeId: SPACE,
		newScopeId: OTHER_SPACE,
		deviceId: author.deviceId,
	});
}

/** What this device does before, and how it then makes the change whose ID it builds itself. */
const KINDS: Array<[string, (devices: Devices) => void, (devices: Devices) => void]> = [
	["a backfilled text", ({ author }) => dropOwnLog(author), backfill],
	[
		"a backfilled deletion",
		(devices) => {
			forget(devices);
			dropOwnLog(devices.author);
		},
		backfill,
	],
	["a text that is placed in its Space", () => {}, placeAgain],
	["a deletion that is placed in its Space", forget, placeAgain],
	["a move to another Space", () => {}, move],
];

const logged = ({ db }: MemoryStore, by: string) =>
	db
		.prepare("SELECT op_id FROM replication_ops WHERE device_id = ? ORDER BY rowid")
		.pluck()
		.all(by) as string[];

const logSize = ({ db }: MemoryStore) =>
	db.prepare("SELECT COUNT(*) FROM replication_ops").pluck().get();

const send = (from: MemoryStore, to: string, since: string | null = null) => {
	const [stored, next] = loadReplicationOpsSince(from.db, since, 100, from.deviceId);
	const [ops] = filterReplicationOpsForSync(from.db, stored, to, {
		localDeviceId: from.deviceId,
		supportsReassignScope: true,
	});
	return { ops, next: next ?? since };
};

/** One pull by every device from every other one. Returns how many changes were sent. */
function round(stores: MemoryStore[], positions = new Map<string, string | null>()): number {
	let sent = 0;
	for (const from of stores)
		for (const to of stores.filter((store) => store !== from)) {
			const link = `${from.deviceId} ${to.deviceId}`;
			const { ops, next } = send(from, to.deviceId, positions.get(link) ?? null);
			const result = applyReplicationOps(to.db, ops, to.deviceId, to.scanner, {
				...pairedSender(to.db, from.deviceId),
				inboundScopeValidation: { peerDeviceId: from.deviceId },
			});
			expect(result).toMatchObject({ rejected: 0, errors: [] });
			positions.set(link, next);
			sent += ops.length;
		}
	return sent;
}

const memories = ({ db }: MemoryStore) =>
	db
		.prepare(`SELECT title, scope_id, rev, active, deleted_at IS NOT NULL AS deleted
			FROM memory_items WHERE title = 'Build' ORDER BY scope_id`)
		.all();

/** The second device uses these IDs for memories of its own, and the author gets them. */
function useIds({ author, second }: Devices, ids: string[]): void {
	const session = second.startSession({ cwd: "/fixture", project: "fixture" });
	for (const opId of ids) {
		const memoryId = second.remember(session, "discovery", `Other ${opId}`, opId, 0.8, [], {
			visibility: "shared",
		});
		second.db.exec(
			"DELETE FROM replication_ops WHERE rowid = (SELECT MAX(rowid) FROM replication_ops)",
		);
		recordReplicationOp(second.db, { memoryId, opType: "upsert", deviceId: second.deviceId, opId });
	}
	const { ops } = send(second, author.deviceId);
	expect(ops.map((op) => op.op_id).sort()).toEqual([...ids].sort());
	const sender = pairedSender(author.db, second.deviceId);
	const result = applyReplicationOps(author.db, ops, author.deviceId, author.scanner, sender);
	expect(result.applied).toBe(ids.length);
}

describe.each(KINDS)("%s, whose ID a peer has used", (_name, before, make) => {
	/** The author's change on a store with and without the peer's change, and the IDs it was given. */
	async function change(inUse: boolean) {
		const devices = await openDevices();
		before(devices);
		// The IDs name what is stored here, so they are found on a copy of this store.
		const own = logged(devices.author, "device-author");
		devices.author.db.exec("SAVEPOINT probe");
		make(devices);
		const plain = logged(devices.author, "device-author").filter((id) => !own.includes(id));
		devices.author.db.exec("ROLLBACK TO probe; RELEASE probe");
		expect(plain.length).toBeGreaterThan(0);
		if (inUse) useIds(devices, plain);
		make(devices);
		const added = logged(devices.author, "device-author").filter((id) => !own.includes(id));
		return { devices, plain, added };
	}

	it("is logged and sent, and ends as it does otherwise", async () => {
		const used = await change(true);
		const unused = await change(false);

		expect(unused.added).toEqual(unused.plain);
		expect(used.added.map((id) => id.replace(/~[0-9a-f]{64}$/, ""))).toEqual(used.plain);
		for (const id of used.plain) expect(used.added).not.toContain(id);
		for (const { devices, added } of [used, unused]) {
			const { ops } = send(devices.author, devices.holder.deviceId);
			expect(ops.map((op) => op.op_id)).toEqual(expect.arrayContaining(added));
			round([devices.author, devices.second, devices.holder]);
		}
		for (const device of ["author", "second", "holder"] as const)
			expect(memories(used.devices[device])).toEqual(memories(unused.devices[device]));
	});

	it("isn't sent to a peer that isn't in the Space", async () => {
		const { devices } = await change(true);

		expect(send(devices.author, OUTSIDER).ops).toEqual([]);
	});

	it("settles between three devices, also when everything is sent again", async () => {
		const { devices } = await change(true);
		const stores = [devices.author, devices.second, devices.holder];
		const positions = new Map<string, string | null>();
		round(stores, positions);
		const settled = stores.map((store) => [logSize(store), memories(store)]);

		make(devices);
		expect(round(stores, positions)).toBe(0);
		expect(round(stores)).toBeGreaterThan(0);

		expect(stores.map((store) => [logSize(store), memories(store)])).toEqual(settled);
	});
});
