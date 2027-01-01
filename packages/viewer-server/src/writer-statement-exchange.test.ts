import "../../core/src/exchange-off-test-fixtures.js";
/**
 * A writer's statement through a real exchange over a channel, where each device's key is in its
 * own directory. A sending path that loses the directory signs nothing and fails here.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { syncScopedChannelOnce } from "../../core/src/sync-channel-pass.js";
import { setReplicationCursor } from "../../core/src/sync-replication.js";
import {
	type LaneDevice,
	laneActiveTitles,
	laneDevice,
	laneExchange,
	lanePair,
	laneRemember,
	laneReply,
	laneSetup,
	laneTeardown,
} from "./coordinator-free-lane-test-fixtures.js";
import { SCOPE } from "./sync-channel-dispatch-test-fixtures.js";
import { passFixture } from "./sync-channel-pass-test-fixtures.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("../../core/src/coordinator-settings.js", () => ({ coordinatorGap: () => null }));

beforeEach(laneSetup);
afterEach(laneTeardown);

const keptTitles = ({ db }: LaneDevice["store"] | { db: LaneDevice["store"]["db"] }) =>
	db
		.prepare(`SELECT memory.title FROM memory_writer_statements AS statement
			JOIN memory_copy_identities AS copy USING (copy_id)
			JOIN memory_items AS memory ON memory.id = copy.memory_id ORDER BY memory.title`)
		.pluck()
		.all();

it("is kept by each side for what the other wrote, from snapshots and then from ops", async () => {
	const server = laneDevice("server");
	const client = laneDevice("client");
	lanePair(server, client);
	laneRemember(server, "server first");
	laneRemember(client, "client first");

	await laneExchange(server, client);
	await laneExchange(server, client);

	expect(keptTitles(client.store)).toEqual(["server first"]);
	expect(keptTitles(server.store)).toEqual(["client first"]);

	laneRemember(server, "server second");
	laneRemember(client, "client second");
	const later = await laneExchange(server, client);

	expect(later).toMatchObject({ ok: true });
	expect(laneActiveTitles(client)).toHaveLength(4);
	expect(keptTitles(client.store)).toEqual(["server first", "server second"]);
	expect(keptTitles(server.store)).toEqual(["client first", "client second"]);
});

/** A body that leaves a request no room for a statement beside its memory. */
const NO_ROOM = "x".repeat(1_048_576 - 5_000);
/** A body above a request's limit, which only a pull reply can carry. */
const REPLY_ONLY = "x".repeat(1_200_000);
/** A reply ceiling that four of these memories are over together, and none is alone. */
const SMALL_CEILING = 10_000;
const PART = "x".repeat(4_000);

it("is left out of a push, without a coordinator, and kept from a reply above 1 MiB", async () => {
	const server = laneDevice("server");
	const client = laneDevice("client");
	lanePair(server, client);
	laneRemember(server, "server first", { body: REPLY_ONLY });
	laneRemember(client, "client first", { body: NO_ROOM });
	await laneExchange(server, client);
	await laneExchange(server, client);
	laneRemember(server, "server second", { body: REPLY_ONLY });
	laneRemember(client, "client second", { body: NO_ROOM });

	expect(await laneExchange(server, client)).toMatchObject({ ok: true });

	expect(laneActiveTitles(client)).toHaveLength(4);
	expect(laneActiveTitles(server)).toHaveLength(4);
	expect(keptTitles(client.store)).toEqual(["server first", "server second"]);
	expect(keptTitles(server.store)).toEqual([]);
}, 60_000);

it("is left out of a reply without a coordinator where the channel has no room", async () => {
	const server = laneDevice("server");
	const client = laneDevice("client");
	lanePair(server, client);
	const remember = (prefix: string) => {
		for (const n of [1, 2, 3, 4]) laneRemember(server, `${prefix} ${n}`, { body: PART });
	};
	const options = { maxEntryBytes: SMALL_CEILING };
	remember("first");
	await laneExchange(server, client, options);
	await laneExchange(server, client, options);
	remember("second");

	expect(await laneExchange(server, client, options)).toMatchObject({ ok: true });

	expect(laneActiveTitles(client)).toHaveLength(8);
	expect(keptTitles(client.store)).toEqual([]);
});

it.each(["a first snapshot", "incremental ops"])(
	"is left out of a Space's push and kept from its reply above 1 MiB, with %s",
	async (start) => {
		const f = await passFixture();
		try {
			f.seed("client", "from client", NO_ROOM);
			f.seed("remote", "from remote", REPLY_ONLY);
			if (start === "incremental ops")
				setReplicationCursor(
					f.client.db,
					f.remote.localDeviceId,
					{ lastApplied: "2025-01-01T00:00:00Z|initial" },
					SCOPE,
				);

			await syncScopedChannelOnce(f.options);

			const count = "SELECT COUNT(*) FROM memory_items";
			expect(f.client.db.prepare(count).pluck().get()).toBe(2);
			expect(f.remote.store.db.prepare(count).pluck().get()).toBe(2);
			expect(keptTitles(f.client)).toEqual(["from remote"]);
			expect(keptTitles(f.remote.store)).toEqual([]);
		} finally {
			await f.cleanup();
			vi.unstubAllEnvs();
		}
	},
	60_000,
);

it.each(["a first snapshot", "incremental ops"])(
	"is left out of a Space's reply where the channel has no room, with %s",
	async (start) => {
		const f = await passFixture({ maxEntryBytes: SMALL_CEILING });
		try {
			for (const n of [1, 2, 3, 4]) f.seed("remote", `from remote ${n}`, PART);
			if (start === "incremental ops")
				setReplicationCursor(
					f.client.db,
					f.remote.localDeviceId,
					{ lastApplied: "2025-01-01T00:00:00Z|initial" },
					SCOPE,
				);

			await syncScopedChannelOnce(f.options);

			const count = "SELECT COUNT(*) FROM memory_items";
			expect(f.client.db.prepare(count).pluck().get()).toBe(4);
			expect(keptTitles(f.client)).toEqual([]);
		} finally {
			await f.cleanup();
			vi.unstubAllEnvs();
		}
	},
);

it("goes without its statement once a peer finds one memory's snapshot too large", async () => {
	const server = laneDevice("server");
	const client = laneDevice("client");
	lanePair(server, client);
	laneRemember(client, "client first");
	const sent: boolean[] = [];

	await laneExchange(server, client, {
		intercept: (request) => {
			if (request.method !== "POST" || !request.target.startsWith("/v1/snapshot")) return null;
			sent.push(Buffer.from(request.bodyBytes).toString().includes("author_statement"));
			if (sent.length > 1) return null;
			return laneReply(413, { error: "payload_too_large" });
		},
	});

	expect(sent).toEqual([true, false]);
	expect(laneActiveTitles(server)).toEqual(["client first"]);
});

it.each(["a first snapshot", "incremental ops"])(
	"is kept by each side after a Space's channel pass with %s",
	async (start) => {
		const f = await passFixture();
		try {
			f.seed("client", "from client");
			f.seed("remote", "from remote");
			if (start === "incremental ops")
				setReplicationCursor(
					f.client.db,
					f.remote.localDeviceId,
					{ lastApplied: "2025-01-01T00:00:00Z|initial" },
					SCOPE,
				);

			await syncScopedChannelOnce(f.options);

			expect(keptTitles(f.client)).toEqual(["from remote"]);
			expect(keptTitles(f.remote.store)).toEqual(["from client"]);
		} finally {
			await f.cleanup();
			vi.unstubAllEnvs();
		}
	},
);
