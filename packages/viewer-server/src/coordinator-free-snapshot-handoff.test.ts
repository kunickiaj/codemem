import { connect, setSyncResetState } from "@codemem/core";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
	type LaneDevice,
	laneActiveTitles,
	laneDevice,
	laneExchange,
	lanePair,
	laneRemember,
	laneSetup,
	laneTeardown,
} from "./coordinator-free-lane-test-fixtures.js";
import type { SyncChannelRequest } from "./sync-channel-dispatch.js";

/*
 * Where ops take over from a snapshot. A snapshot's pages and the ops after its watermark must
 * together carry every write, including one that commits late, and a prune that lands as the
 * device moves from its snapshot to its ops must not leave the peer acknowledging missing ops.
 */

beforeEach(() => laneSetup());
afterEach(() => laneTeardown());

function pairedDevices() {
	const server = laneDevice("server");
	const client = laneDevice("client");
	lanePair(server, client);
	return { server, client };
}

const isSnapshot = (request: SyncChannelRequest) => request.target.startsWith("/v1/snapshot");

function newestOp(d: LaneDevice): { created_at: string; op_id: string } {
	return d.store.db
		.prepare("SELECT created_at, op_id FROM replication_ops ORDER BY created_at DESC, op_id DESC")
		.get() as { created_at: string; op_id: string };
}

/**
 * Writes a memory whose key sorts before every page already read, and gives its op the
 * millisecond of the device's newest op with an ID that sorts before that op's. That is a
 * write that committed after the snapshot's watermark was read, in the same millisecond.
 */
function rememberLateInSameMillisecond(d: LaneDevice, title: string): void {
	const { created_at } = newestOp(d);
	laneRemember(d, title, { importKey: "0-late" });
	const late = newestOp(d).op_id;
	const lowId = "0";
	d.store.db
		.prepare(
			"UPDATE replication_ops SET created_at = ?, op_id = ?, entity_id = '0-late' WHERE op_id = ?",
		)
		.run(created_at, lowId, late);
	// Copy records can't change, so the renamed op gets a record of its own for the same copy.
	d.store.db
		.prepare(
			"INSERT INTO replication_op_copies(op_id, copy_id) SELECT ?, copy_id FROM replication_op_copies WHERE op_id = ?",
		)
		.run(lowId, late);
}

it("pulls a write that committed after the watermark in its millisecond with a lower op ID", async () => {
	const { server, client } = pairedDevices();
	laneRemember(server, "b", { importKey: "b-key" });
	laneRemember(server, "c", { importKey: "c-key" });
	let written = false;
	const intercept = (request: SyncChannelRequest) => {
		if (written || request.method !== "GET" || !isSnapshot(request)) return null;
		if (!request.target.includes("page_token=")) return null;
		written = true;
		rememberLateInSameMillisecond(server, "late");
		return null;
	};

	const result = await laneExchange(server, client, { intercept, limit: 1 });

	expect(written).toBe(true);
	expect(result).toMatchObject({ ok: true });
	expect(laneActiveTitles(client)).toEqual(["b", "c", "late"]);
});

it("pushes a write that committed after the watermark in its millisecond with a lower op ID", async () => {
	const { server, client } = pairedDevices();
	laneRemember(client, "b", { importKey: "b-key" });
	laneRemember(client, "c", { importKey: "c-key" });
	let posts = 0;
	const intercept = (request: SyncChannelRequest) => {
		if (request.method !== "POST" || !isSnapshot(request)) return null;
		posts += 1;
		if (posts === 2) rememberLateInSameMillisecond(client, "late");
		return null;
	};

	const result = await laneExchange(server, client, { intercept, limit: 1 });

	expect(posts).toBeGreaterThanOrEqual(2);
	expect(result).toMatchObject({ ok: true });
	expect(laneActiveTitles(server)).toEqual(["b", "c", "late"]);
});

type Prune = (other: ReturnType<typeof connect>, pushCursor: string) => void;

/**
 * Runs `prune` from another connection to the same file right before `d` reads the ops it is
 * about to push, as another process pruning at that moment would. Once, unless `every` is set.
 * Returns how many times it ran.
 */
function pruneAsTheOpsAreRead(d: LaneDevice, prune: Prune, options: { every?: boolean } = {}) {
	const db = d.store.db;
	const prepare = db.prepare.bind(db);
	let pruned = 0;
	const due = () => options.every === true || pruned === 0;
	db.prepare = ((sql: string) => {
		const statement = prepare(sql);
		if (!sql.includes("SELECT * FROM replication_ops WHERE device_id = ? AND scope_id = ?"))
			return statement;
		const all = statement.all.bind(statement);
		statement.all = ((...args: unknown[]) => {
			if (due()) {
				pruned += 1;
				const other = connect(d.dbPath);
				try {
					prune(other, String(args[2]));
				} finally {
					other.close();
				}
			}
			return all(...args);
		}) as typeof statement.all;
		return statement;
	}) as typeof db.prepare;
	return () => pruned;
}

it("sends the ops it read when history is pruned as it moves from its snapshot to its ops", async () => {
	const { server, client } = pairedDevices();
	laneRemember(client, "first");
	expect(await laneExchange(server, client)).toMatchObject({ ok: true });
	laneRemember(client, "late");
	const late = newestOp(client);
	laneRemember(client, "later");
	const pruned = pruneAsTheOpsAreRead(client, (other) => {
		other.prepare("DELETE FROM replication_ops WHERE op_id = ?").run(late.op_id);
		setSyncResetState(other, { retained_floor_cursor: `${late.created_at}|${late.op_id}` });
	});

	const result = await laneExchange(server, client);
	const after = await laneExchange(server, client);

	expect(pruned()).toBe(1);
	expect(result).toMatchObject({ ok: true });
	expect(after).toMatchObject({ ok: true });
	expect(laneActiveTitles(server)).toEqual(["first", "late", "later"]);
});

it("stops starting its snapshot over after a few restarts in one pass", async () => {
	const { server, client } = pairedDevices();
	laneRemember(client, "a", { importKey: "a-key" });
	laneRemember(client, "b", { importKey: "b-key" });
	let posts = 0;
	const intercept = (request: SyncChannelRequest) => {
		if (request.method !== "POST" || !isSnapshot(request)) return null;
		posts += 1;
		// Every page sent, the client writes again and prunes that write, so its history then
		// starts past where the snapshot leaves off. The new memory sorts before every page, so
		// each snapshot is two pages more than the one before: 2, 4 and 8 pages, 14 in all,
		// before the third start fails the pass.
		laneRemember(client, `written ${posts}`, { importKey: `0-written-${9000 - posts}` });
		const op = newestOp(client);
		client.store.db.prepare("DELETE FROM replication_ops WHERE op_id = ?").run(op.op_id);
		setSyncResetState(client.store.db, { retained_floor_cursor: `${op.created_at}|${op.op_id}` });
		return null;
	};

	const result = await laneExchange(server, client, { intercept, limit: 1 });

	expect(result).toMatchObject({ ok: false });
	expect(posts).toBe(14);
});

it("stops starting its snapshot over when history is pruned every time it moves to its ops", async () => {
	const { server, client } = pairedDevices();
	laneRemember(client, "a");
	// Each time the client reads its ops, another process prunes just past where they start.
	const pruned = pruneAsTheOpsAreRead(
		client,
		(other, pushCursor) => setSyncResetState(other, { retained_floor_cursor: `${pushCursor}0` }),
		{ every: true },
	);

	const result = await laneExchange(server, client);

	expect(result).toMatchObject({ ok: false });
	expect(pruned()).toBe(3);
	expect(laneActiveTitles(server)).toEqual(["a"]);
});
