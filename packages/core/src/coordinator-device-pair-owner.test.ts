import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BetterSqliteCoordinatorStore } from "./better-sqlite-coordinator-store.js";
import type { AuthLinkBackend } from "./coordinator-auth-link.js";
import { type DevicePairOwnerInput, readDevicePairOwner } from "./coordinator-device-pair-owner.js";
import {
	checkPairCase,
	type DevicePairOwnerFixture,
	deviceKey,
	PAIR_CASES,
	seedPair,
} from "./coordinator-device-pair-owner-test-fixture.js";

type ReadBatch = NonNullable<AuthLinkBackend["readBatch"]>;
type Row = Record<string, unknown>;

const unproven = { kind: "unproven" };
const sameOwner = { kind: "same_identity", identityId: "owner" };

let store: BetterSqliteCoordinatorStore;
let fixture: DevicePairOwnerFixture;

beforeEach(() => {
	store = new BetterSqliteCoordinatorStore(":memory:");
	fixture = {
		run: async (sql, ...values) => {
			store.db.prepare(sql).run(...values);
		},
		read: (input) => store.readDevicePairOwner(input),
	};
});
afterEach(async () => store.close());

describe("SQLite store", () => {
	it.each(PAIR_CASES)("reads $name as $expected in both orders", async (pairCase) => {
		await checkPairCase(fixture, pairCase);
	});

	it("reads both devices in one read-only transaction and writes nothing", async () => {
		const input = await seedPair(fixture, "pair");
		const prepare = store.db.prepare.bind(store.db);
		const writes = () => prepare("SELECT total_changes()").pluck().get();
		const before = writes();
		const transaction = vi.spyOn(store.db, "transaction");
		const statements = vi.spyOn(store.db, "prepare").mockImplementation((sql) => {
			expect(store.db.inTransaction).toBe(true);
			const statement = prepare(sql);
			expect(statement.readonly).toBe(true);
			return statement;
		});
		expect(await fixture.read(input)).toEqual(sameOwner);
		expect(transaction).toHaveBeenCalledTimes(1);
		expect(statements).toHaveBeenCalledTimes(2);
		expect(writes()).toBe(before);
	});

	it("needs no managed Space storage", async () => {
		const input = await seedPair(fixture, "pair");
		for (const table of [
			"coordinator_preserved_scope_vetoes",
			"coordinator_managed_transfer_permits",
			"coordinator_managed_transfer_windows",
			"coordinator_managed_scopes",
		])
			store.db.exec(`DROP TABLE IF EXISTS ${table}`);
		expect(await fixture.read(input)).toEqual(sameOwner);
	});

	it("does not prove ownership when required storage is missing", async () => {
		const input = await seedPair(fixture, "pair");
		store.db.exec("DROP TABLE coordinator_device_revocations");
		expect(await fixture.read(input)).toEqual(unproven);
	});
});

/** These use rows the SQLite schema cannot store, so they test the reader without an adapter. */
describe("reader with substituted rows", () => {
	let input: DevicePairOwnerInput;
	let stored: Row[][];
	const readRows = (rows: Row[][]) =>
		readDevicePairOwner((async () => rows) as unknown as ReadBatch, input);
	const withSecondEnrollment = (change: Row): Row[][] => {
		const [groups = [], [first = {}, second = {}] = []] = stored;
		return [groups, [first, { ...second, ...change }]];
	};

	beforeEach(async () => {
		input = await seedPair(fixture, "pair");
		await readDevicePairOwner(async <T>(statements: Parameters<ReadBatch>[0]) => {
			stored = statements.map(({ sql, values }) => store.db.prepare(sql).all(...values) as Row[]);
			return stored as T[][];
		}, input);
		expect(await readRows(stored)).toEqual(sameOwner);
	});

	it.each<Row>([
		{ group_id: "elsewhere" },
		{ created_at: null },
		{ bound_device_id: "elsewhere" },
		{ bound_coordinator_id: null },
		{ binding_id: null },
		{ binding_id: "binding-pair-first" },
		{ source_ref: null },
		{ bound_at: null },
		{ provenance: "invitation" },
		{ enrollment_key_id: null },
		{ bound_key_id: null },
		{ revoked: null },
		{ removed: null },
	])("refuses a second enrollment with %j", async (change) => {
		expect(await readRows(withSecondEnrollment(change))).toEqual(unproven);
	});

	it("refuses missing, repeated, or extra result rows", async () => {
		const [groups = [], [first = {}, second = {}] = []] = stored;
		for (const rows of [
			[],
			[groups],
			[[], [first, second]],
			[
				[...groups, ...groups],
				[first, second],
			],
			[[{ ...groups[0], group_id: "elsewhere" }], [first, second]],
			[[{ group_id: input.groupId }], [first, second]],
			[groups, [first]],
			[groups, [first, first]],
			[groups, [first, second, { ...second, enabled: 0 }]],
		])
			expect(await readRows(rows)).toEqual(unproven);
	});

	it("refuses when the batch is unavailable or fails", async () => {
		expect(await readDevicePairOwner(undefined, input)).toEqual(unproven);
		const failing = async () => {
			throw new Error("storage failed");
		};
		expect(await readDevicePairOwner(failing, input)).toEqual(unproven);
	});

	it("refuses malformed or repeated inputs before reading", async () => {
		const readBatch = vi.fn();
		const [first, second] = input.devices;
		for (const malformed of [
			null,
			{ ...input, coordinatorId: "" },
			{ ...input, groupId: undefined },
			{ ...input, devices: undefined },
			{ ...input, devices: [first] },
			{ ...input, devices: [first, second, second] },
			{ ...input, devices: [first, { ...second, deviceId: " " }] },
			{ ...input, devices: [first, { ...second, keyId: undefined }] },
			{ ...input, devices: [first, { ...second, keyId: second.keyId.toUpperCase() }] },
			{ ...input, devices: [first, { ...second, deviceId: first.deviceId }] },
			{ ...input, devices: [first, { ...second, keyId: first.keyId }] },
		])
			expect(await readDevicePairOwner(readBatch, malformed as DevicePairOwnerInput)).toEqual(
				unproven,
			);
		expect(readBatch).not.toHaveBeenCalled();
	});

	it("uses the input as it was when the read started", async () => {
		const [first, second] = input.devices;
		const changing = { ...input, devices: [{ ...first }, { ...second }] };
		const changeDuringRead = async () => {
			Object.assign(changing, { coordinatorId: "changed", groupId: "changed" });
			Object.assign(changing.devices[1] ?? {}, {
				deviceId: "changed",
				keyId: deviceKey("changed").keyId,
			});
			changing.devices.reverse();
			return stored;
		};
		expect(
			await readDevicePairOwner(
				changeDuringRead as unknown as ReadBatch,
				changing as unknown as DevicePairOwnerInput,
			),
		).toEqual(sameOwner);
	});
});
