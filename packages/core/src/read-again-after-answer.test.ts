import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COORDINATOR_FREE_CURSOR_SCOPE } from "./coordinator-free-lane.js";
import { saveCoordinatorFreeSnapshot } from "./coordinator-free-snapshot-state.js";
import { answerDeviceQuestion, listDeviceQuestions } from "./device-questions.js";
import {
	BOUNDARY,
	change,
	type Db,
	idFrom,
	SPACE,
	TOM,
} from "./memory-author-check-test-fixtures.js";
import {
	answerAsAda,
	LAPTOP,
	openUnconfirmedStore,
	PHONE,
} from "./reassigned-device-test-fixtures.js";
import { recordRefusedChanges } from "./refused-memory-text.js";
import { saveSnapshotResume } from "./snapshot-resume.js";
import { saveSyncChannelCompletedBoundary } from "./sync-channel-progress.js";
import { DEFAULT_SYNC_SCOPE_ID, setReplicationCursor } from "./sync-replication.js";

const check = vi.hoisted(() => ({ on: true }));
vi.mock("./memory-author-switch.js", () => ({
	get MEMORY_AUTHOR_CHECK_ENABLED() {
		return check.on;
	},
}));

const POSITION_TABLES = [
	"replication_cursors_v2",
	"sync_channel_progress",
	"sync_snapshot_resume",
	"coordinator_free_snapshot_progress",
];
const CURSOR = "2026-12-01T00:00:00.000Z|op";
const SNAPSHOT = { generation: 1, snapshot_id: "s", baseline_cursor: null };

let db: Db;
beforeEach(async () => {
	db = await openUnconfirmedStore([LAPTOP, PHONE]);
	for (const peer of [LAPTOP, PHONE]) readEverything(peer);
});
afterEach(() => {
	db.close();
	check.on = true;
});

/** As after every way of syncing with the device, with a snapshot of each kind read halfway. */
function readEverything(peer: string): void {
	const read = { lastApplied: CURSOR, lastAcked: CURSOR };
	for (const space of [SPACE, BOUNDARY, DEFAULT_SYNC_SCOPE_ID, COORDINATOR_FREE_CURSOR_SCOPE])
		setReplicationCursor(db, peer, read, space);
	for (const scopeId of [SPACE, BOUNDARY]) {
		saveSyncChannelCompletedBoundary(db, { peerDeviceId: peer, scopeId, boundary: SNAPSHOT });
		const snapshot = { ...SNAPSHOT, scope_id: scopeId, retained_floor_cursor: null };
		const reset = { reset_required: true, reason: "stale_cursor" } as const;
		saveSnapshotResume(db, peer, { ...snapshot, ...reset }, "page-3");
	}
	const state = { ...SNAPSHOT, page_token: "page-3", resume_cursor: CURSOR, completed_at: null };
	for (const direction of ["pull", "push"] as const)
		saveCoordinatorFreeSnapshot(db, peer, direction, state);
}

type Row = Record<string, unknown>;
const positions = () =>
	POSITION_TABLES.flatMap((table) =>
		(db.prepare(`SELECT * FROM ${table}`).all() as Row[]).map(({ updated_at: _, ...row }) => ({
			table,
			...row,
		})),
	);

/** The rows that are gone or different now. */
function cleared(before: Row[]): string[] {
	const now = new Set(positions().map((row) => JSON.stringify(row)));
	return before
		.filter((row) => !now.has(JSON.stringify(row)))
		.map((row) => `${row.peer_device_id} ${row.scope_id ?? row.direction} ${row.table}`)
		.sort();
}
const allOf = (peer: string, space: string) =>
	POSITION_TABLES.slice(0, 3)
		.map((table) => `${peer} ${space} ${table}`)
		.sort();
const withoutCoordinator = (peer: string) => [
	`${peer} ${COORDINATOR_FREE_CURSOR_SCOPE} replication_cursors_v2`,
	`${peer} pull coordinator_free_snapshot_progress`,
];

function refuse(peer: string, space = SPACE): void {
	const refused = change(peer, idFrom(TOM), { scope_id: space });
	db.transaction(() =>
		recordRefusedChanges(db, peer, [{ change: refused, reason: "not_from_creator" }]),
	)();
}
const confirm = (device: string) => answerAsAda(db, device, "confirm_own_device");
const takeBack = (device: string) =>
	db.prepare("DELETE FROM own_device_grants WHERE device_id = ?").run(device);
function giveOtherKey(device: string): void {
	db.prepare(`INSERT OR REPLACE INTO memory_author_keys(device_id, public_key, fingerprint, source,
		accepted_at) VALUES (?, 'other', 'other', 'paired', '2026-01-01')`).run(device);
}
const refusalRows = () =>
	db.prepare("SELECT * FROM refused_memory_text WHERE entity_id <> ''").all();
const refusalCount = () =>
	db.prepare("SELECT SUM(refusals) FROM refused_memory_text WHERE entity_id = ''").pluck().get();

describe("an answer about a device makes the next sync read again", () => {
	it("the Spaces in which that device was refused something, after its key was approved", () => {
		giveOtherKey(LAPTOP);
		confirm(PHONE);
		for (const peer of [LAPTOP, PHONE]) refuse(peer);
		const before = positions();
		expect(answerAsAda(db, LAPTOP, "approve_key")).toBe(true);
		expect(cleared(before)).toEqual(allOf(LAPTOP, SPACE));
	});

	it("those of every own device, after the key of one of them was approved", () => {
		for (const device of [LAPTOP, PHONE]) confirm(device);
		giveOtherKey(LAPTOP);
		refuse(LAPTOP);
		refuse(PHONE, BOUNDARY);
		const before = positions();
		expect(answerAsAda(db, LAPTOP, "approve_key")).toBe(true);
		expect(cleared(before)).toEqual([...allOf(LAPTOP, SPACE), ...allOf(PHONE, BOUNDARY)].sort());
	});

	it("the same Spaces of every own device, after one more was confirmed", () => {
		confirm(PHONE);
		refuse(LAPTOP);
		refuse(PHONE, BOUNDARY);
		const before = positions();
		expect(confirm(LAPTOP)).toBe(true);
		expect(cleared(before)).toEqual([...allOf(LAPTOP, SPACE), ...allOf(PHONE, BOUNDARY)].sort());
	});

	it.each([
		["wasn't confirmed", () => {}],
		[
			"was confirmed for another person",
			() => {
				confirm(PHONE);
				db.exec("UPDATE own_device_grants SET identity_id = 'mia'");
			},
		],
	])("nothing of another device that %s", (_, prepare) => {
		prepare();
		refuse(PHONE);
		const before = positions();
		expect(confirm(LAPTOP)).toBe(true);
		expect(cleared(before)).toEqual([]);
	});

	it("only what was received without a coordinator, when it was refused there", () => {
		refuse(LAPTOP, DEFAULT_SYNC_SCOPE_ID);
		const before = positions();
		confirm(LAPTOP);
		expect(cleared(before)).toEqual(withoutCoordinator(LAPTOP));
		const sent =
			db.prepare(`SELECT last_applied_cursor, last_acked_cursor FROM replication_cursors_v2
			WHERE peer_device_id = ? AND scope_id = ?`);
		expect(sent.raw().get(LAPTOP, COORDINATOR_FREE_CURSOR_SCOPE)).toEqual([null, CURSOR]);
	});

	it("every Space of the device, when the refused change named none that is known here", () => {
		refuse(LAPTOP, "never-heard-of");
		const before = positions();
		confirm(LAPTOP);
		const every = [...allOf(LAPTOP, SPACE), ...allOf(LAPTOP, BOUNDARY)];
		expect(cleared(before)).toEqual([...every, ...withoutCoordinator(LAPTOP)].sort());
	});

	it.each([
		["sync_snapshot_resume", "a half-read snapshot"],
		["sync_channel_progress", "progress over the relay"],
	])("a Space that has a row only in %s, when the refused change named no known Space", (table) => {
		refuse(LAPTOP, "never-heard-of");
		for (const other of POSITION_TABLES.slice(0, 3))
			if (other !== table) db.exec(`DELETE FROM ${other}`);
		const before = positions();
		confirm(LAPTOP);
		expect(cleared(before)).toEqual(
			expect.arrayContaining([SPACE, BOUNDARY].map((space) => `${LAPTOP} ${space} ${table}`)),
		);
	});

	it("once, until something is refused again, and keeps what was refused", () => {
		refuse(LAPTOP);
		const listed = refusalRows();
		confirm(LAPTOP);
		expect(refusalRows()).toEqual(listed);
		expect(refusalCount()).toBe(1);

		for (const refusedAgain of [false, true]) {
			readEverything(LAPTOP);
			takeBack(LAPTOP);
			if (refusedAgain) refuse(LAPTOP);
			const before = positions();
			expect(confirm(LAPTOP)).toBe(true);
			expect(cleared(before)).toEqual(refusedAgain ? allOf(LAPTOP, SPACE) : []);
		}
		expect(refusalCount()).toBe(2);
	});
});

describe("nothing is read again", () => {
	it("when nothing was refused", () => {
		const before = positions();
		confirm(LAPTOP);
		confirm(PHONE);
		expect(cleared(before)).toEqual([]);
	});

	it("while the check is off", () => {
		refuse(LAPTOP);
		check.on = false;
		const before = positions();
		expect(confirm(LAPTOP)).toBe(true);
		expect(cleared(before)).toEqual([]);
	});

	it("when the question isn't open any more", () => {
		refuse(LAPTOP);
		const question = listDeviceQuestions(db, "ada").find(({ deviceId }) => deviceId === LAPTOP);
		db.exec("UPDATE sync_peers SET pairing_instance_id = 'again'");
		const before = positions();
		expect(answerDeviceQuestion(db, question?.revision ?? "", "ada")).toBe(false);
		expect(cleared(before)).toEqual([]);
	});

	it("when the position can't be cleared, and then the answer isn't stored either", () => {
		refuse(LAPTOP);
		db.exec(`CREATE TRIGGER full BEFORE UPDATE ON replication_cursors_v2
			BEGIN SELECT RAISE(ABORT, 'no space left'); END`);
		const before = positions();
		expect(() => confirm(LAPTOP)).toThrow("no space left");
		expect(cleared(before)).toEqual([]);
		expect(db.prepare("SELECT * FROM own_device_grants").all()).toEqual([]);
		db.exec("DROP TRIGGER full");
		confirm(LAPTOP);
		expect(cleared(before)).toEqual(allOf(LAPTOP, SPACE));
	});
});

it("leaves the other questions that a person sees open, on a device that only synced directly", () => {
	for (const table of POSITION_TABLES.slice(1)) db.exec(`DROP TABLE ${table}`);
	refuse(LAPTOP, "never-heard-of");
	const shown = listDeviceQuestions(db, "ada");
	expect(shown).toHaveLength(2);
	for (const { revision } of shown) expect(answerDeviceQuestion(db, revision, "ada")).toBe(true);
});
