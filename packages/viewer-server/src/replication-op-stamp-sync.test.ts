import type { Database } from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { syncScopedChannelOnce } from "../../core/src/sync-channel-pass.js";
import { recordReplicationOp, setReplicationCursor } from "../../core/src/sync-replication.js";
import {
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

/*
 * A device edits a memory a peer already has, and the op for the edit looks like a late commit:
 * it lands in the millisecond of the device's newest op with an op ID that sorts lower, its
 * writer read the clock before another write committed, or the clock stepped back. The peer
 * has already paged past the device's newest op, and must still get the edit on the next
 * exchange, whether it pulls the edit or the device pushes it.
 */

type Late =
	| "same millisecond, lower op ID"
	| "clock read before a later commit"
	| "clock stepped back";
const LATE: Late[] = [
	"same millisecond, lower op ID",
	"clock read before a later commit",
	"clock stepped back",
];

function newestOwnOp(db: Database, deviceId: string): string {
	return db
		.prepare("SELECT created_at FROM replication_ops WHERE device_id = ? ORDER BY created_at DESC")
		.pluck()
		.get(deviceId) as string;
}

/** Edits the memory titled `title` and records the edit's op as `late` describes. */
function editLate(db: Database, deviceId: string, title: string, late: Late): void {
	const id = db.prepare("SELECT id FROM memory_items WHERE title = ?").pluck().get(title) as number;
	db.prepare("UPDATE memory_items SET title = ?, rev = rev + 1, updated_at = ? WHERE id = ?").run(
		`${title} edited`,
		new Date().toISOString(),
		id,
	);
	const newest = Date.parse(newestOwnOp(db, deviceId));
	const op = { memoryId: id, opType: "upsert" as const, deviceId };
	if (late === "same millisecond, lower op ID")
		recordReplicationOp(db, { ...op, createdAt: new Date(newest).toISOString(), opId: "0-late" });
	if (late === "clock read before a later commit")
		recordReplicationOp(db, { ...op, createdAt: new Date(newest - 5_000).toISOString() });
	if (late === "clock stepped back") {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(newest - 3_600_000);
		try {
			recordReplicationOp(db, op);
		} finally {
			vi.useRealTimers();
		}
	}
}

describe("coordinator-scoped sync over a channel", () => {
	const cleanups: (() => Promise<void>)[] = [];
	afterEach(async () => {
		for (const cleanup of cleanups.splice(0)) await cleanup();
	});

	async function scoped() {
		const f = await passFixture();
		cleanups.push(f.cleanup);
		// An earlier exchange already happened, so these are incremental.
		setReplicationCursor(
			f.client.db,
			f.remote.localDeviceId,
			{ lastApplied: "2025-01-01T00:00:00Z|initial" },
			SCOPE,
		);
		return f;
	}

	const titles = (db: Database) =>
		db
			.prepare("SELECT title FROM memory_items WHERE scope_id = ? ORDER BY title")
			.pluck()
			.all(SCOPE);

	it.each(LATE)("pulls an edit whose op looks late: %s", async (late) => {
		const f = await scoped();
		f.seed("remote", "memory");
		expect(await syncScopedChannelOnce(f.options)).toMatchObject({ ok: true, opsIn: 1 });

		editLate(f.remote.store.db, f.remote.localDeviceId, "memory", late);
		const result = await syncScopedChannelOnce(f.options);

		expect(result).toMatchObject({ ok: true, opsIn: 1 });
		expect(titles(f.client.db)).toEqual(["memory edited"]);
	});

	it.each(LATE)("pushes an edit whose op looks late: %s", async (late) => {
		const f = await scoped();
		f.seed("client", "memory");
		expect(await syncScopedChannelOnce(f.options)).toMatchObject({ ok: true, opsOut: 1 });

		editLate(f.client.db, f.remote.peerDeviceId, "memory", late);
		const result = await syncScopedChannelOnce(f.options);

		expect(result).toMatchObject({ ok: true, opsOut: 1 });
		expect(titles(f.remote.store.db)).toEqual(["memory edited"]);
	});
});

describe("sync without a coordinator", () => {
	beforeEach(() => laneSetup());
	afterEach(() => laneTeardown());

	function paired() {
		const server = laneDevice("server");
		const client = laneDevice("client");
		lanePair(server, client);
		return { server, client };
	}

	it.each(LATE)("pulls an edit whose op looks late: %s", async (late) => {
		const { server, client } = paired();
		laneRemember(server, "first");
		await laneExchange(server, client);
		// The second memory moves as an op, so the client's cursor is that op's exact position.
		laneRemember(server, "memory");
		expect(await laneExchange(server, client)).toMatchObject({ ok: true, opsIn: 1 });

		editLate(server.store.db, server.deviceId, "memory", late);
		const result = await laneExchange(server, client);

		expect(result).toMatchObject({ ok: true, opsIn: 1 });
		expect(laneActiveTitles(client)).toEqual(["first", "memory edited"]);
	});

	it.each(LATE)("pushes an edit whose op looks late: %s", async (late) => {
		const { server, client } = paired();
		laneRemember(client, "first");
		await laneExchange(server, client);
		laneRemember(client, "memory");
		expect(await laneExchange(server, client)).toMatchObject({ ok: true });

		editLate(client.store.db, client.deviceId, "memory", late);
		const result = await laneExchange(server, client);

		expect(result).toMatchObject({ ok: true, opsOut: 1 });
		expect(laneActiveTitles(server)).toEqual(["first", "memory edited"]);
	});
});
