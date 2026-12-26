import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { failUnappliedRecording } from "../../core/src/test-utils.js";
import {
	LANE_CURSOR_SCOPE,
	type LaneDevice,
	laneDevice,
	laneExchange,
	lanePair,
	laneRemember,
	laneSetup,
	laneTeardown,
} from "./coordinator-free-lane-test-fixtures.js";

let server: LaneDevice;
let client: LaneDevice;

beforeEach(() => {
	laneSetup();
	server = laneDevice("server");
	client = laneDevice("client");
	lanePair(server, client);
});

afterEach(() => {
	vi.restoreAllMocks();
	laneTeardown();
});

/** Stores a second copy of a memory, as some earlier releases could. */
function copyAgain(d: LaneDevice, importKey: string): void {
	d.store.db
		.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
			import_key, origin_device_id, visibility, scope_id, rev, active, metadata_json)
			SELECT session_id, kind, title, body_text, created_at, updated_at, import_key,
			origin_device_id, visibility, scope_id, rev, active, metadata_json
			FROM memory_items WHERE import_key = ? LIMIT 1`)
		.run(importKey);
}

const recorded = (d: LaneDevice) =>
	d.store.db.prepare("SELECT peer_device_id, path, kind, reason FROM unapplied_changes").all();
const position = (d: LaneDevice, peer: LaneDevice) =>
	d.store.db
		.prepare(
			"SELECT last_applied_cursor FROM replication_cursors_v2 WHERE peer_device_id = ? AND scope_id = ?",
		)
		.pluck()
		.get(peer.deviceId, LANE_CURSOR_SCOPE);

/** Both devices hold the memory, then `holder` gets a second copy and `writer` edits it. */
async function editAfterSecondCopy(writer: LaneDevice, holder: LaneDevice): Promise<void> {
	const id = laneRemember(writer, "shared fact", { importKey: "shared-fact" });
	await laneExchange(server, client);
	copyAgain(holder, "shared-fact");
	writer.store.forget(id);
}

function breakRecord(d: LaneDevice): void {
	failUnappliedRecording(d.store.db);
	vi.spyOn(console, "warn").mockImplementation(() => {});
}

const refusal = (sender: LaneDevice) => ({
	peer_device_id: sender.deviceId,
	path: "paired",
	kind: "batch",
	reason: "two_copies",
});

it.each([false, true])(
	"records a batch this device pulls and refuses, and leaves its position (record broken: %s)",
	async (broken) => {
		await editAfterSecondCopy(server, client);
		if (broken) breakRecord(client);
		const before = position(client, server);

		const result = await laneExchange(server, client);

		expect(result).toMatchObject({ ok: false });
		expect(position(client, server)).toBe(before);
		expect(recorded(client)).toEqual(broken ? [] : [refusal(server)]);
		expect(recorded(server)).toEqual([]);
	},
);

it.each([false, true])(
	"records a batch the other device sends, where it is refused (record broken: %s)",
	async (broken) => {
		await editAfterSecondCopy(client, server);
		if (broken) breakRecord(server);

		const result = await laneExchange(server, client);

		expect(result).toMatchObject({ ok: false });
		expect(recorded(server)).toEqual(broken ? [] : [refusal(client)]);
		expect(recorded(client)).toEqual([]);
	},
);
