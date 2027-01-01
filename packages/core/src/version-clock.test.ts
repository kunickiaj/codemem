import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mergeBootstrapSnapshot } from "./sync-bootstrap.js";
import { applyReplicationOps, setSyncResetState } from "./sync-replication.js";
import { ensureSyncTransferActivitySchema } from "./sync-transfer-activity.js";
import { initTestSchemaWithPeers, pairedSender, pairedSnapshotSender } from "./test-utils.js";
import { recordingUnapplied } from "./unapplied-changes.js";
import { compareVersions, timeInOwnFormat, type VersionClock } from "./version-clock.js";

const PEER = "peer-1";
const SPACE = "acme-work";
/** Versions of one revision, with times in or near one millisecond, in the order they have. */
const IN_ORDER: Array<[time: string, writer: string]> = [
	["2026-11-28T12:00:00.677Z", "z"],
	["2026-11-28T12:00:00.678901+00:00", "z"],
	["2026-11-28T14:00:00.678+02:00", "a"],
	["2026-11-28T12:00:00.678Z", "b"],
	["2026-11-28T04:00:00.678-08:00", "c"],
	["2026-11-28 12:00:00.679", "a"],
];

function orders<T>(items: readonly T[]): T[][] {
	if (items.length < 2) return [[...items]];
	return items.flatMap((first, at) =>
		orders(items.filter((_, other) => other !== at)).map((rest) => [first, ...rest]),
	);
}

describe("timeInOwnFormat", () => {
	it.each([
		"2026-11-28T12:00:00.678Z",
		"2026-11-28T12:00:00Z",
		"2026-11-28T12:00:00.678901+00:00",
		"zzzz",
		"",
	])("leaves %j as it is", (time) => expect(timeInOwnFormat(time)).toBe(time));

	it.each([
		["2026-11-28T14:00:00.678+02:00", "2026-11-28T12:00:00.678Z"],
		["2026-11-28T14:00:00+0200", "2026-11-28T12:00:00.000Z"],
		["2026-11-28T12:00", "2026-11-28T12:00:00.000Z"],
		["2026-11-28T12:00:00.5", "2026-11-28T12:00:00.500Z"],
		["2026-11-28 12:00:00.123456789", "2026-11-28T12:00:00.123Z"],
		["2026-11-28", "2026-11-28T00:00:00.000Z"],
		["Sat, 28 Nov 2026 12:00:00 GMT", "2026-11-28T12:00:00.000Z"],
		["Nov 28 2026 12:00", "2026-11-28T12:00:00.000Z"],
		["Sat, 28 Nov 2026 12:00:00 EST", "2026-11-28T17:00:00.000Z"],
		["11/28/2026, 12:00:00 pm pdt", "2026-11-28T19:00:00.000Z"],
		["2026-11-28 12:00:00 -5", "2026-11-28T17:00:00.000Z"],
		["12:00 28 Nov 2026+02", "2026-11-28T10:00:00.000Z"],
		["12:00 11-28-2026 (EST)", "2026-11-28T12:00:00.000Z"],
	])("writes %j in UTC, also when it names no zone", (time, expected) => {
		expect(timeInOwnFormat(time)).toBe(expected);
	});
});

it.each(["(", ":00", "-0", " Z"])("reads a long time of %j quickly", (part) => {
	const start = performance.now();
	timeInOwnFormat(part.repeat(200_000));
	expect(performance.now() - start).toBeLessThan(1000);
});

describe("compareVersions", () => {
	it("gives versions with all kinds of times one order without a circle", () => {
		const versions = IN_ORDER.map(([time, writer]): VersionClock => [1, time, writer]);
		for (const [at, earlier] of versions.entries())
			for (const later of versions.slice(at + 1)) {
				expect(compareVersions(later, earlier), `${later} ${earlier}`).toBe(1);
				expect(compareVersions(earlier, later)).toBe(-1);
			}
	});

	it("goes by the revision first, and takes the same moment in two formats as the same time", () => {
		const [early, late] = ["2026-11-28T12:00:00.000Z", "2026-11-29T12:00:00.000Z"];
		expect(compareVersions([2, early, "a"], [1, late, "b"])).toBe(1);
		expect(compareVersions([1, "2026-11-28T14:00:00.000+02:00", "a"], [1, early, "a"])).toBe(0);
	});
});

let db: InstanceType<typeof Database>;

function openStore() {
	db = new Database(":memory:");
	initTestSchemaWithPeers(db, [PEER]);
	ensureSyncTransferActivitySchema(db);
	setSyncResetState(db, { generation: 1, snapshot_id: "snap-1", baseline_cursor: null }, SPACE);
}

beforeEach(openStore);
afterEach(() => db.close());

interface Version {
	time: unknown;
	writer?: string;
	rev?: unknown;
	type?: "upsert" | "delete";
	key?: string;
}

function wire({ time, writer = PEER, rev = 1, type = "upsert", key = "memory" }: Version) {
	const text = { kind: "discovery", title: `Text of ${time}`, body_text: "body" };
	return {
		entity_id: key,
		op_type: type,
		payload_json: JSON.stringify({
			...(type === "upsert" ? text : {}),
			visibility: "shared",
			scope_id: SPACE,
			origin_device_id: PEER,
		}),
		clock_rev: rev as number,
		clock_updated_at: time as string,
		clock_device_id: writer,
	};
}

let sent = 0;

/** Each way a version can arrive from a peer. */
const PATHS: Array<[string, (versions: Version[]) => unknown]> = [
	[
		"as changes",
		(versions) =>
			recordingUnapplied(db, () =>
				applyReplicationOps(
					db,
					versions.map((version) => ({
						...wire(version),
						op_id: `op-${++sent}`,
						entity_type: "memory_item",
						device_id: PEER,
						created_at: "2026-11-28T12:00:00.000Z",
						scope_id: SPACE,
					})),
					"local",
					undefined,
					pairedSender(db, PEER),
				),
			),
	],
	[
		"in snapshots",
		(versions) => {
			for (const version of versions) {
				sent++;
				const info = {
					reset_required: true as const,
					reason: "initial_bootstrap" as const,
					generation: 1,
					snapshot_id: `snap-${sent}`,
					baseline_cursor: `2026-11-28T12:00:00.000Z|base-${sent}`,
					retained_floor_cursor: null,
					scope_id: SPACE,
				};
				const sender = pairedSnapshotSender(db, "local", PEER);
				mergeBootstrapSnapshot(db, PEER, [wire(version)], info, undefined, sender);
			}
		},
	],
];

const stored = (key = "memory") =>
	db
		.prepare("SELECT title, updated_at, active FROM memory_items WHERE import_key = ?")
		.all(key) as Array<{ title: string; updated_at: string; active: number }>;

describe.each(PATHS)("versions of one memory that arrive %s", (_name, arrive) => {
	it("end with the same version in every order", () => {
		// The three kinds of times in one millisecond.
		const versions = IN_ORDER.slice(1, 5).map(([time, writer]) => ({ time, writer }));
		for (const order of orders(versions)) {
			db.close();
			openStore();
			arrive(order);
			const label = order.map(({ time }) => time).join(", ");
			expect(stored(), label).toMatchObject([{ updated_at: versions[3]?.time, active: 1 }]);
		}
	});

	it("are deleted by a deletion that is later, whatever offset its time has", () => {
		arrive([
			{ time: "2026-11-28T12:00:00.000Z" },
			{ time: "2026-11-28T05:00:00.000-08:00", type: "delete" },
		]);
		expect(stored()).toMatchObject([{ active: 0 }]);
	});

	it("stay when a deletion is earlier, and it still holds back what isn't later", () => {
		const deletion = { time: "2026-11-28T13:00:00.000+02:00", type: "delete" } as const;
		arrive([{ time: "2026-11-28T12:00:00.000Z" }, deletion]);
		expect(stored()).toMatchObject([{ active: 1 }]);

		arrive([
			{ ...deletion, key: "other" },
			{ time: "2026-11-28T10:30:00.000Z", key: "other" },
		]);
		expect(stored("other").filter((row) => row.active === 1)).toEqual([]);
	});

	it("are deleted by a higher revision, whatever its time is", () => {
		arrive([{ time: "2026-11-28T12:00:00.000Z" }, { time: "zzzz", rev: 2, type: "delete" }]);
		expect(stored()).toMatchObject([{ active: 0 }]);
	});

	it.each([
		["a time that isn't one", { time: "zzzz" }],
		["a month that doesn't exist", { time: "2026-13-01T00:00:00Z" }],
		["a revision with a fraction", { time: "2026-11-29T12:00:00Z", rev: 2.5 }],
		["a blank as their device", { time: "2026-11-29T12:00:00Z", rev: 2, writer: " " }],
	])("are left out when they have %s, and the rest is stored", (_case, unreadable) => {
		arrive([{ time: "2026-11-28T12:00:00.000Z" }, unreadable, { ...unreadable, key: "new" }]);
		arrive([{ time: "2026-11-28T12:00:00.000Z", key: "valid" }]);

		expect(stored()).toMatchObject([{ updated_at: "2026-11-28T12:00:00.000Z" }]);
		expect(stored("new")).toEqual([]);
		expect(stored("valid")).toHaveLength(1);
		const counted = (table: string, reason: string) =>
			db.prepare(`SELECT COUNT(*) FROM ${table} WHERE reason = ?`).pluck().get(reason);
		expect(counted("unapplied_changes", "unreadable")).toBe(2);
		// Only rows are logged as rejections too.
		expect(counted("sync_scope_rejections", "unreadable_version")).toBe(
			_name === "in snapshots" ? 2 : 0,
		);
	});
});
