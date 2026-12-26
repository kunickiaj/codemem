import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authorDecisions, checkArrivingChanges } from "./memory-author-check.js";
import {
	change,
	type Db,
	FINGERPRINT,
	hold,
	idFrom,
	MIA,
	openCheckedStore,
	pairingOf,
	refusals,
	SELF,
	SPACE,
	TOM,
} from "./memory-author-check-test-fixtures.js";
import { assign, confirm } from "./memory-author-test-fixtures.js";
import type { MemoryStore } from "./store.js";
import type { ReplicationOp } from "./types.js";

let db: Db;

beforeEach(async () => {
	db = await openCheckedStore();
});

afterEach(() => db.close());

const senderIs = (deviceId: string) => ({
	deviceId,
	fingerprint: FINGERPRINT,
	pairingInstanceId: pairingOf(db, deviceId),
});
const inTransaction = <T>(work: () => T): T => db.transaction(work)();

describe("what decides about a sender's items", () => {
	it("is only given out in a transaction", () => {
		expect(() => authorDecisions(db, { localDeviceId: SELF, sender: senderIs(MIA) })).toThrow(
			"memory_author_transaction_required",
		);
	});

	it("stays with the sender it was made for", () => {
		const sender = senderIs(MIA);
		const decision = inTransaction(() => {
			const decide = authorDecisions(db, { localDeviceId: SELF, sender });
			Object.assign(sender, senderIs(TOM));
			return decide?.({ entityId: idFrom(TOM), claimedOriginDeviceId: null });
		});
		expect(decision).toEqual({ accepted: false, reason: "not_from_creator" });
	});
});

describe("the Identity of this device", () => {
	it("is read for each decision, so it counts at once when it becomes unclear", () => {
		const person = { db, actorId: "ada" } as unknown as MemoryStore;
		const addLocal = db.prepare(`INSERT INTO actors(actor_id, display_name, is_local, status,
			created_at, updated_at) VALUES (?, ?, 1, 'active', '2026-01-01', '2026-01-01')`);
		addLocal.run("ada", "Ada");
		assign(person, MIA);
		confirm(person, MIA, FINGERPRINT);
		const item = { entityId: idFrom(SELF), claimedOriginDeviceId: null };
		inTransaction(() => {
			const decide = authorDecisions(db, { localDeviceId: SELF, sender: senderIs(MIA) });
			expect(decide?.(item)).toMatchObject({ accepted: true, kind: "own_device" });
			addLocal.run("grace", "Grace");
			expect(decide?.(item)).toEqual({ accepted: false, reason: "not_from_creator" });
		});
	});
});

describe("a checked batch", () => {
	const isSweep = ([sql]: unknown[]) => /DELETE.*refused_at </s.test(String(sql));

	/** `movesCopy` and the other rules answer the same for every change here. */
	const check = (ops: ReplicationOp[]) =>
		checkArrivingChanges(
			db,
			{ ops },
			{
				localDeviceId: SELF,
				sender: senderIs(MIA),
				rules: {
					effect: () => "text",
					claimedOrigin: () => MIA,
					skips: () => false,
					movesCopy: () => false,
					onlyOwnMemories: false,
					list: () => {},
				},
			},
		);

	it("names nobody for a change that it takes out later", () => {
		const op = change(MIA, "memory-without-a-creator");
		inTransaction(() => {
			const checked = check([op]);
			expect(checked?.evidenceOf(op)).toMatchObject({ voucherDeviceId: MIA });
			hold(db, op.entity_id, { origin_device_id: TOM });
			expect(checked?.takesOut(op)).toBe(true);
			expect(checked?.evidenceOf(op)).toBeNull();
		});
		expect(refusals(db)).toMatchObject([{ reason: "not_from_creator" }]);
	});

	it("looks for expired refusals once, however many changes it refuses", () => {
		const prepare = vi.spyOn(db, "prepare");
		const ops = [2, 3, 4, 5].map((digit) => change(MIA, idFrom(TOM, digit), { scope_id: SPACE }));
		expect(inTransaction(() => check(ops)?.refused)).toBe(4);
		const sweeps = prepare.mock.calls.filter(isSweep);
		expect(sweeps).toHaveLength(1);
		expect(refusals(db)).toHaveLength(4);
	});

	it("doesn't look for them again for a change that it takes out later", () => {
		const op = change(MIA, "memory-without-a-creator");
		inTransaction(() => {
			const checked = check([op]);
			hold(db, op.entity_id, { origin_device_id: TOM });
			const prepare = vi.spyOn(db, "prepare");
			expect(checked?.takesOut(op)).toBe(true);
			expect(prepare.mock.calls.filter(isSweep)).toEqual([]);
		});
		expect(refusals(db)).toHaveLength(1);
	});
});
