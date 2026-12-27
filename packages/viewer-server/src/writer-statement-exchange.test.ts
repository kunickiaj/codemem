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
	laneSetup,
	laneTeardown,
} from "./coordinator-free-lane-test-fixtures.js";
import { SCOPE } from "./sync-channel-dispatch-test-fixtures.js";
import { passFixture } from "./sync-channel-pass-test-fixtures.js";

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
