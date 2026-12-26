import { getSyncResetState, setSyncResetState } from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	type LaneDevice,
	type LaneIntercept,
	laneActiveTitles,
	laneDevice,
	laneExchange,
	lanePair,
	laneRemember,
	laneReply,
	laneSetup,
	laneTeardown,
} from "./coordinator-free-lane-test-fixtures.js";

// Runs right before a lane transaction, after the pass's earlier checks, as another process
// changing the pairing in between would.
const lane = vi.hoisted(() => ({
	beforeTransaction: null as ((db: unknown) => void) | null,
}));

vi.mock("../../core/src/coordinator-free-lane.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../core/src/coordinator-free-lane.js")>();
	const withAcceptedPairing: typeof actual.withAcceptedPairing = (db, pairing, work) => {
		lane.beforeTransaction?.(db);
		return actual.withAcceptedPairing(db, pairing, work);
	};
	return { ...actual, withAcceptedPairing };
});

beforeEach(laneSetup);

afterEach(async () => {
	lane.beforeTransaction = null;
	await laneTeardown();
});

const rows = (sql: string) => (d: LaneDevice) => d.store.db.prepare(sql).all();
const receipts = rows("SELECT * FROM sync_transfer_receipts");
const pullProgress = rows(
	"SELECT * FROM coordinator_free_snapshot_progress WHERE direction = 'pull'",
);
const pushProgress = rows(
	"SELECT * FROM coordinator_free_snapshot_progress WHERE direction = 'push'",
);
const acked = rows("SELECT last_acked_cursor FROM replication_cursors_v2");

function newBoundary(d: LaneDevice) {
	const { generation } = getSyncResetState(d.store.db);
	setSyncResetState(d.store.db, { generation: generation + 1, snapshot_id: "after-reset" });
}

interface Site {
	write: string;
	/** The reply after which the write happens, and how often it has come before that one. */
	after: string;
	earlier?: number;
	/** Transactions between that reply and the one under test. */
	skip?: number;
	/** A first exchange ran, so there is something saved for the write to change. */
	synced?: boolean;
	written: (d: LaneDevice) => unknown;
	arrange?: (server: LaneDevice, client: LaneDevice) => void;
	/** Answers in place of the peer, or changes something as the request arrives. */
	answer?: (client: LaneDevice) => ReturnType<LaneIntercept>;
}

const resetRequired = () => laneReply(409, { error: "reset_required" });

const SITES: Site[] = [
	{ write: "the ops it pulled", after: "GET /v1/ops", synced: true, written: laneActiveTitles },
	{
		write: "the record of the ops it sent",
		after: "POST /v1/ops",
		synced: true,
		written: receipts,
	},
	{
		write: "the position of the ops it sent",
		after: "POST /v1/ops",
		skip: 1,
		synced: true,
		written: acked,
	},
	{ write: "what its snapshot sent", after: "POST /v1/snapshot", written: receipts },
	{ write: "how far its snapshot got", after: "POST /v1/snapshot", skip: 1, written: pushProgress },
	{
		write: "the reset of a snapshot the peer no longer serves",
		after: "GET /v1/snapshot",
		synced: true,
		written: pullProgress,
		arrange: (server) => newBoundary(server),
		answer: resetRequired,
	},
	{
		write: "the reset after the peer can't continue its ops",
		after: "GET /v1/ops",
		synced: true,
		written: pullProgress,
		answer: resetRequired,
	},
	{
		write: "the restart of its snapshot",
		after: "POST /v1/snapshot",
		earlier: 1,
		skip: 1,
		written: pushProgress,
		answer: (client) => {
			newBoundary(client);
			return null;
		},
	},
	{
		write: "the removal of a snapshot its history outran",
		after: "GET /v1/ops",
		skip: 1,
		synced: true,
		written: pushProgress,
		arrange: (_server, client) =>
			setSyncResetState(client.store.db, { retained_floor_cursor: "9999-12-31T00:00:00Z|z" }),
	},
];

it.each(SITES)("leaves out $write when acceptance is cleared just before", async (site) => {
	const server = laneDevice("server");
	const client = laneDevice("client");
	lanePair(server, client);
	if (site.synced) await laneExchange(server, client);
	for (const title of ["one", "two"]) {
		laneRemember(server, `server ${title}`);
		laneRemember(client, `client ${title}`);
	}
	site.arrange?.(server, client);
	let replies = 0;
	let before: unknown;
	let passed = 0;
	lane.beforeTransaction = (db) => {
		if (db !== client.store.db || before === undefined || passed++ < (site.skip ?? 0)) return;
		lane.beforeTransaction = null;
		client.store.db
			.prepare(`UPDATE sync_peers SET pair_accepted_fingerprint = NULL,
				pair_accepted_instance_id = NULL`)
			.run();
	};

	const result = await laneExchange(server, client, {
		limit: 1,
		intercept: (request) => {
			const path = request.target.split("?")[0];
			if (`${request.method} ${path}` !== site.after) return null;
			if (replies++ !== (site.earlier ?? 0)) return null;
			const reply = site.answer?.(client) ?? null;
			before = site.written(client);
			return reply;
		},
	});

	expect(before).toBeDefined();
	expect(result.ok).toBe(false);
	expect(site.written(client)).toEqual(before);
});
