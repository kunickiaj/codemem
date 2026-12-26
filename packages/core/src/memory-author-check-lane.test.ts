import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyCoordinatorFreeOps, applyCoordinatorFreeSnapshot } from "./coordinator-free-lane.js";
import {
	change,
	type Db,
	evidenceFor,
	FINGERPRINT,
	hold,
	idFrom,
	MIA,
	openCheckedStore,
	pairingOf,
	refusals,
	SELF,
	START,
	TOM,
	text,
} from "./memory-author-check-test-fixtures.js";
import type { ReplicationOp } from "./types.js";
import { readUnappliedChanges } from "./unapplied-changes-status.js";

/* Mia's device syncs directly with this one, and sends a memory that Tom created. */

const check = vi.hoisted(() => ({ on: true }));
vi.mock("./memory-author-switch.js", () => ({
	get MEMORY_AUTHOR_CHECK_ENABLED() {
		return check.on;
	},
}));

const TOMS = idFrom(TOM);
const MIAS = idFrom(MIA, 9);
const LANE = "local-default";
const OTHER_PAIRING = "another-pairing";

let db: Db;

beforeEach(async () => {
	check.on = true;
	db = await openCheckedStore();
});

afterEach(() => db.close());

const live = (id: string) =>
	db
		.prepare("SELECT title, scope_id FROM memory_items WHERE import_key = ? AND active = 1")
		.all(id);

const listed = () =>
	readUnappliedChanges(db, { visibleScopeIds: () => [LANE] }).entries.map(
		({ kind, reason, space_id }) => ({ kind, reason, space_id }),
	);

const NOTHING = Object.fromEntries(
	[
		"subtitle narrative facts concepts files_read files_modified deleted_at workspace_id",
		"workspace_kind actor_id confidence actor_display_name origin_source trust_state",
	]
		.join(" ")
		.split(" ")
		.map((field) => [field, null]),
);
const laneText = {
	...NOTHING,
	tags_text: "",
	metadata_json: {},
	created_at: START,
	updated_at: START,
	project: "lane",
	scope_id: LANE,
};

describe("sync without a coordinator", () => {
	const context = () => ({
		localDeviceId: SELF,
		peerDeviceId: MIA,
		peerFingerprint: FINGERPRINT,
		pairingInstanceId: pairingOf(db, MIA),
	});
	const upsert = (id: string, changes: Partial<ReplicationOp> = {}) =>
		change(MIA, id, { payload: text(MIA, laneText), scope_id: LANE, ...changes });
	const deletion = (id: string) => change(MIA, id, { op_type: "delete", scope_id: LANE });
	const holdHere = (origin_device_id = TOM) => hold(db, TOMS, { scope_id: LANE, origin_device_id });
	const forget = (id: string) =>
		db.prepare("UPDATE memory_items SET active = 0 WHERE import_key = ?").run(id);

	const receive = (ops: ReplicationOp[]) => applyCoordinatorFreeOps(db, ops, context());
	const receivePage = (ops: ReplicationOp[]) =>
		applyCoordinatorFreeSnapshot(db, ops, { ...context(), snapshotId: "snapshot-1" });

	describe.each([
		["changes", receive],
		["a snapshot page", receivePage],
	])("%s", (_, apply) => {
		it.each([
			["is another device's memory here", () => holdHere()],
			["has two copies here", () => [holdHere(MIA), holdHere(MIA)]],
		])("goes on past a refused memory that %s", (_case, prepare) => {
			prepare();
			const before = live(TOMS);
			check.on = false;
			expect(apply([upsert(TOMS), upsert(MIAS)]).rejections).toHaveLength(1);
			db.exec("DELETE FROM unapplied_changes");
			check.on = true;
			expect(apply([upsert(TOMS), upsert(MIAS)])).toMatchObject({ applied: 1, rejections: [] });
			expect(live(TOMS)).toEqual(before);
			expect(evidenceFor(db, MIAS)).toMatchObject({ kind: "creator", voucherDeviceId: MIA });
			expect(refusals(db)).toMatchObject([{ id: TOMS, reason: "not_from_creator", times: 1 }]);
			expect(listed()).toEqual([{ kind: "content", reason: "author_not_checked", space_id: LANE }]);
		});

		it("covers a copy that it replaced as a whole, with what this device held left out", () => {
			hold(db, MIAS, { scope_id: LANE, origin_device_id: MIA, actor_display_name: "Somebody" });
			expect(apply([upsert(MIAS)])).toMatchObject({ applied: 1, rejections: [] });
			const name = db.prepare("SELECT actor_display_name FROM memory_items").pluck();
			expect(name.all()).toEqual([null]);
			expect(evidenceFor(db, MIAS)).toMatchObject({ kind: "creator", voucherDeviceId: MIA });
		});

		it("records the refusals when nothing else arrived, and lists a repeated one once", () => {
			const op = upsert(TOMS);
			for (const _time of [1, 2]) expect(apply([op])).toMatchObject({ applied: 0, rejections: [] });
			expect(refusals(db)).toMatchObject([{ id: TOMS, times: 2 }]);
			expect(listed()).toHaveLength(1);
		});

		it("doesn't record a memory that was forgotten here", () => {
			holdHere(MIA);
			forget(TOMS);
			expect(apply([upsert(TOMS)])).toMatchObject({ applied: 0, rejections: [] });
			expect(refusals(db)).toEqual([]);
			expect(listed()).toEqual([]);
		});

		it("still takes a removal from somebody else than the author", () => {
			holdHere(MIA);
			expect(apply([deletion(TOMS)])).toMatchObject({ applied: 1, rejections: [] });
			expect(live(TOMS)).toEqual([]);
			expect(refusals(db)).toEqual([]);
		});

		it("applies nothing when the pairing changed", () => {
			const other = { ...context(), pairingInstanceId: OTHER_PAIRING };
			const run = () =>
				apply === receive
					? applyCoordinatorFreeOps(db, [upsert(MIAS)], other)
					: applyCoordinatorFreeSnapshot(db, [upsert(MIAS)], { ...other, snapshotId: "one" });
			expect(run).toThrow("coordinator_free_apply_failed");
			expect(live(MIAS)).toEqual([]);
			expect(refusals(db)).toEqual([]);
		});
	});

	it("records nobody as vouching while the check is off", () => {
		check.on = false;
		expect(receive([upsert(MIAS)])).toMatchObject({ applied: 1 });
		expect(evidenceFor(db, MIAS)).toBeNull();
	});

	it("applies nothing past a change of a kind it doesn't take", () => {
		const other = { ...upsert(MIAS), op_type: "reassign_scope" };
		expect(receive([upsert(TOMS), other]).rejections).toMatchObject([
			{ op_id: other.op_id, reason: "op_not_allowed" },
		]);
		expect(refusals(db)).toEqual([]);
	});

	it("doesn't name a refused memory among the changes with two copies", () => {
		const twice = idFrom(MIA, 8);
		for (const _copy of [1, 2]) hold(db, twice, { scope_id: LANE, origin_device_id: MIA });
		const refusedCopy = holdHere();
		const held = upsert(twice);
		const outcome = receive([upsert(TOMS, { op_id: held.op_id }), held]);
		expect(outcome).not.toHaveProperty("checked");
		expect(outcome.rejections).toEqual([{ op_id: held.op_id, reason: "ambiguous_target" }]);
		const batch = db
			.prepare("SELECT copy_ids FROM unapplied_changes WHERE kind = 'batch'")
			.pluck()
			.get() as string;
		expect(JSON.parse(batch)).toHaveLength(2);
		expect(JSON.parse(batch)).not.toContain(refusedCopy);
	});
});
