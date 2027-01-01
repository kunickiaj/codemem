/*
 * A notice can drop the row of a memory that was deleted on this device: because its Project left the
 * Space, or because access ended. What the row refused before, its record refuses after that, and
 * nothing more, whichever way a text arrives.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setCopyAside } from "./copies-set-aside.js";
import { toJson } from "./db.js";
import { readDeviceAnswers } from "./device-answers.js";
import { applySpacePage, newApplyPace } from "./exchange-apply.js";
import { startExchange } from "./exchange-log.js";
import { type ExchangeReading, openExchangeStream, spaceStream } from "./exchange-positions.js";
import { applyRowsPage } from "./exchange-start-apply.js";
import { newId } from "./memory-author-test-fixtures.js";
import { storePlacementId } from "./memory-placement.js";
import { retainedMemoryTombstones } from "./memory-tombstones.js";
import { readPairingInstanceId } from "./pairing-instance.js";
import { projectMoveDeletionEvidence } from "./project-move-deletion-evidence.js";
import { applyProjectSpaceRemovals } from "./project-space-send.js";
import { confirmTestProjectSpaces } from "./project-space-test-fixtures.js";
import {
	recordTestLocalIdentity,
	refreshTestScopeRows,
} from "./scope-membership-cache-test-fixtures.js";
import { mergeBootstrapSnapshot } from "./sync-bootstrap.js";
import {
	applyReplicationOps,
	getSyncResetState,
	loadMemorySnapshotPageForPeer,
	loadReplicationOpsSince,
	recordForgottenMemoryTombstone,
	recordReplicationOp,
} from "./sync-replication.js";
import {
	initTestSchema,
	insertTestPeer,
	pairedSender,
	pairedSnapshotSender,
} from "./test-utils.js";
import type { ReplicationOp, SyncMemorySnapshotItem } from "./types.js";

const COORDINATOR = "https://coordinator.example.test";
const GROUP = "group-1";
const LOCAL = "dev-local";
const AUTHOR = "dev-author";
const MEMBER = "dev-member";
const SPACE = "space-first";
const SECOND = "space-second";
const KEYS = { "a key that names its author": newId(AUTHOR), "an older key": "key:older" };
const KEY = newId(AUTHOR);
const at = (second: number) => `2026-12-19T00:00:0${second}.000Z`;

let dir: string;
let db: InstanceType<typeof Database>;

const recordProject = (
	space: string,
	change?: { revision: number; left: string; entered: string },
) =>
	confirmTestProjectSpaces(db, {
		coordinatorUrl: COORDINATOR,
		groupId: GROUP,
		records: { garden: space },
		changes: change && [
			{
				revision: change.revision,
				project_name: "garden",
				left_scope_id: change.left,
				entered_scope_id: change.entered,
			},
		],
	});

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-dropped-deletion-"));
	const config = join(dir, "config.json");
	writeFileSync(
		config,
		JSON.stringify({ sync_coordinator_url: COORDINATOR, sync_coordinator_group: GROUP }),
	);
	vi.stubEnv("CODEMEM_CONFIG", config);
	db = new Database(":memory:");
	initTestSchema(db);
	recordTestLocalIdentity(db, LOCAL);
	insertTestPeer(db, AUTHOR);
	for (const scope of [SPACE, SECOND]) {
		db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type,
				coordinator_id, group_id, membership_epoch, status, created_at, updated_at)
			VALUES (?, ?, 'team', 'coordinator', 'coordinator-1', ?, 1, 'active', ?, ?)`).run(
			scope,
			scope,
			GROUP,
			at(0),
			at(0),
		);
		for (const device of [LOCAL, AUTHOR, MEMBER])
			db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status,
				membership_epoch, updated_at) VALUES (?, ?, 'member', 'active', 1, ?)`).run(
				scope,
				device,
				at(0),
			);
	}
	await refreshTestScopeRows(db, {}, { keysDir: join(dir, "keys") });
	await recordProject(SPACE);
});

afterEach(() => {
	vi.unstubAllEnvs();
	db.close();
	rmSync(dir, { recursive: true, force: true });
});

let made = 0;
function change(
	key: string,
	{
		rev,
		title = `version ${rev}`,
		type = "upsert",
	}: { rev: number; title?: string; type?: string },
): ReplicationOp {
	const payload = {
		project: "garden",
		kind: "discovery",
		title,
		body_text: "body",
		visibility: "shared",
		scope_id: SPACE,
		workspace_id: SPACE,
		workspace_kind: "shared",
		origin_device_id: AUTHOR,
		active: 1,
		deleted_at: null,
	};
	return {
		op_id: `op-${++made}`,
		entity_type: "memory_item",
		entity_id: key,
		op_type: type,
		payload_json: toJson(payload),
		clock_rev: rev,
		clock_updated_at: at(rev),
		clock_device_id: AUTHOR,
		device_id: AUTHOR,
		created_at: at(rev),
		scope_id: SPACE,
	};
}

const asItem = (op: ReplicationOp, inactiveKind?: string) =>
	({
		...op,
		...(inactiveKind ? { inactive_kind: inactiveKind } : {}),
	}) as unknown as SyncMemorySnapshotItem;

const boundary = {
	reset_required: true as const,
	reason: "stale_cursor" as const,
	scope_id: SPACE,
	generation: 1,
	snapshot_id: "snapshot",
	baseline_cursor: null,
	retained_floor_cursor: null,
};

/** The exchange starts here, because it would take the snapshots above for an older version. */
function reading(): ExchangeReading {
	startExchange(db);
	const pairingInstanceId = readPairingInstanceId(db, AUTHOR) ?? "";
	const of = { peerDeviceId: AUTHOR, stream: spaceStream(SPACE), pairingInstanceId };
	const opened = openExchangeStream(db, of, {
		writerLogId: "log",
		acceptFilterHash: "a".repeat(64),
	});
	return { ...of, ...opened, deviceAnswers: readDeviceAnswers(db) };
}

const byChange = (op: ReplicationOp) =>
	applyReplicationOps(db, [op], LOCAL, undefined, pairedSender(db, AUTHOR));
const bySnapshot = (op: ReplicationOp, inactiveKind?: string) =>
	mergeBootstrapSnapshot(db, AUTHOR, [asItem(op, inactiveKind)], boundary, undefined, {
		...pairedSnapshotSender(db, LOCAL, AUTHOR),
		recordsReadSinceArrival: () => true,
	});

const ARRIVES: Record<string, (op: ReplicationOp) => unknown> = {
	"a change": byChange,
	"a snapshot": (op) => bySnapshot(op, op.op_type === "delete" ? "deleted" : undefined),
	"a change of the exchange": (op) =>
		applySpacePage(db, {
			reading: reading(),
			page: { ops: [op], positions: [{ after: 1, kind: "position", value: op.op_id }] },
			localDeviceId: LOCAL,
			options: pairedSender(db, AUTHOR),
			pace: newApplyPace(),
		}),
	"a row of the exchange": (op) =>
		applyRowsPage(db, {
			reading: reading(),
			direct: true,
			step: { others: false, mark: "mark" },
			answer: {
				items: [asItem(op, op.op_type === "delete" ? "deleted" : undefined)],
				next: null,
			},
			options: pairedSnapshotSender(db, LOCAL, AUTHOR),
		}),
};

const newest = () => db.prepare("SELECT MAX(id) FROM memory_items").pluck().get() as number;

/** Hides the copy at revision 3, with a clock that names this device. */
function forget(id: number, by = LOCAL) {
	db.prepare(`UPDATE memory_items SET active = 0, deleted_at = ?, updated_at = ?, rev = 3,
		metadata_json = ? WHERE id = ?`).run(at(3), at(3), toJson({ clock_device_id: by }), id);
	if (by !== LOCAL) return;
	recordReplicationOp(db, { memoryId: id, opType: "delete", deviceId: LOCAL });
	recordForgottenMemoryTombstone(db, id, LOCAL);
}

const DELETED: Record<string, (key: string) => void> = {
	"forgotten here": () => forget(newest()),
	"deleted by a change": (key) => void byChange(change(key, { rev: 3, type: "delete" })),
	"deleted in a snapshot": (key) =>
		void bySnapshot(change(key, { rev: 3, type: "delete" }), "deleted"),
	"deleted, with a clock that names another member": () => forget(newest(), MEMBER),
};

const PLACEMENT = "22222222-2222-4222-8222-222222222222";
function cleanup(key: string, placementId?: string) {
	const notice = change(key, { rev: 5, type: "access_cleanup" });
	const payload = {
		cleanup_scope_id: SPACE,
		target_peer_device_id: LOCAL,
		placement_id: placementId,
	};
	byChange({ ...notice, payload_json: toJson(payload) });
}

/** The Project leaves the Space and comes back. */
async function leaveAndReturn() {
	await recordProject(SECOND, { revision: 2, left: SPACE, entered: SECOND });
	applyProjectSpaceRemovals(db);
	await recordProject(SPACE, { revision: 3, left: SECOND, entered: SPACE });
}

const stays = () => {};
const DROPPED: Record<string, (key: string) => unknown> = {
	"its row is still stored": stays,
	"its Project left": leaveAndReturn,
	"access ended": (key) => cleanup(key),
};

const rows = () => db.prepare("SELECT COUNT(*) FROM memory_items").pluck().get();
const shown = () =>
	db.prepare("SELECT title FROM memory_items WHERE active = 1 ORDER BY id").pluck().all();
const cases = <T>(table: Record<string, T>) => Object.entries(table);

describe.each(cases(KEYS))("a deleted memory with %s", (_, key) => {
	describe.each(cases(DELETED))("%s", (_name, remove) => {
		describe.each(cases(DROPPED))("when %s", (_when, drop) => {
			it.each(
				cases(ARRIVES).flatMap(([how, arrive]) =>
					[1, 3, 4].map((rev) => [how, rev, arrive] as const),
				),
			)("answers %s with revision %i by the deletion's", async (_how, rev, arrive) => {
				byChange(change(key, { rev: 2 }));
				remove(key);
				await drop(key);
				expect(rows()).toBe(drop === stays ? 1 : 0);
				await arrive(change(key, { rev }));
				// The deletion has revision 3.
				expect(shown()).toEqual(rev === 4 ? ["version 4"] : []);
			});
		});
	});
});

describe("two copies in one Space, one of them forgotten", () => {
	const PLACEMENTS = {
		used: PLACEMENT,
		forgotten: "33333333-3333-4333-8333-333333333333",
	};
	type Copy = keyof typeof PLACEMENTS;

	/** Both have the author's revision 1. The second one goes in as sync no longer stores it. */
	function hold(order: Copy[]): Record<Copy, number> {
		byChange(change(KEY, { rev: 1, title: "used" }));
		const columns = (db.pragma("table_info(memory_items)") as { name: string }[])
			.map(({ name }) => name)
			.filter((name) => name !== "id" && name !== "dedup_key")
			.join(", ");
		const first = newest();
		db.prepare(`INSERT INTO memory_items(${columns}) SELECT ${columns} FROM memory_items
			WHERE id = ?`).run(first);
		const ids = { [order[0] as Copy]: first, [order[1] as Copy]: newest() } as Record<Copy, number>;
		for (const copy of order) storePlacementId(db, ids[copy], PLACEMENTS[copy]);
		return ids;
	}

	const orders: Copy[][] = [
		["used", "forgotten"],
		["forgotten", "used"],
	];
	const everyWay = orders.flatMap((order) =>
		cases(ARRIVES).map(([how, arrive]) => ({ first: order[0], order, how, arrive })),
	);
	const again = (rev = 1) => change(KEY, { rev, title: "the author's" });

	describe.each(everyWay)("with the $first one stored first", ({ order, how, arrive }) => {
		it(`lets the used one come back with its Project as ${how}`, async () => {
			// Read through this index, hidden rows go first, whichever was stored first.
			db.exec("DROP INDEX idx_memory_items_scope_aggregates");
			forget(hold(order).forgotten);
			await leaveAndReturn();
			await arrive(again());
			expect(shown()).toEqual(["the author's"]);
		});

		it(`takes the author's edit as ${how} once a notice dropped the forgotten one`, async () => {
			forget(hold(order).forgotten);
			cleanup(KEY, PLACEMENTS.forgotten);
			expect(shown()).toEqual(["used"]);
			await arrive(again(2));
			expect(shown()).toEqual(["the author's"]);
		});

		it(`lets the used one come back as ${how} when a second notice drops it`, async () => {
			forget(hold(order).forgotten);
			cleanup(KEY, PLACEMENTS.forgotten);
			await leaveAndReturn();
			await arrive(again());
			expect(shown()).toEqual(["the author's"]);
		});

		it(`refuses ${how} when the second notice drops the forgotten one`, async () => {
			forget(hold(order).forgotten);
			cleanup(KEY, PLACEMENTS.used);
			await arrive(again());
			expect(shown()).toEqual([]);
			await leaveAndReturn();
			await arrive(again());
			expect([rows(), shown()]).toEqual([0, []]);
		});

		it(`refuses ${how} when the other one was set aside`, async () => {
			const ids = hold(order);
			setCopyAside(db, ids.used, at(2));
			forget(ids.forgotten);
			await leaveAndReturn();
			await arrive(again());
			expect(shown()).toEqual([]);
		});
	});
});

describe("the record of a dropped deletion", () => {
	const records = () => retainedMemoryTombstones(db, KEY, SPACE);

	/** The only trace of the deletion is a row whose clock names another member. */
	async function drop() {
		byChange(change(KEY, { rev: 2 }));
		forget(newest(), MEMBER);
		await leaveAndReturn();
	}

	it("refuses nothing when 0.54.0 to 0.55.3 wrote it", async () => {
		await drop();
		db.exec("UPDATE memory_tombstones SET author_device_id = 'removed-row:dev-member'");
		byChange(change(KEY, { rev: 2 }));
		expect(shown()).toEqual(["version 2"]);
	});

	it("isn't sent, and changes nothing about what is known of the deletion", async () => {
		await drop();
		const state = getSyncResetState(db, SPACE);
		const known = () => ({
			changes: loadReplicationOpsSince(db, null, 100, LOCAL, SPACE),
			rows: loadMemorySnapshotPageForPeer(db, {
				peerDeviceId: AUTHOR,
				localDeviceId: LOCAL,
				scopeId: SPACE,
				generation: state.generation,
				snapshotId: state.snapshot_id,
				baselineCursor: state.baseline_cursor,
				limit: 50,
			}).items,
			evidence: [LOCAL, AUTHOR, MEMBER].map((origin) =>
				projectMoveDeletionEvidence(db, { source: "history", key: KEY, scopeId: SPACE, origin }),
			),
		});
		expect(records()).toHaveLength(1);
		const withRecord = known();
		db.exec("DELETE FROM memory_tombstones");
		expect(withRecord).toEqual(known());
		expect(withRecord).toMatchObject({ changes: [[], null], rows: [] });
	});

	it.each([
		{ of: "a memory that was here", held: true, verified: true },
		{ of: "a memory that was never here", held: false, verified: false },
	])(
		"counts against the limit for deletions only for $of: $verified",
		async ({ held, verified }) => {
			if (held) {
				byChange(change(KEY, { rev: 2 }));
				forget(newest(), MEMBER);
			} else bySnapshot(change(KEY, { rev: 3, type: "delete" }), "deleted");
			await leaveAndReturn();
			expect(records()).toMatchObject([{ verified }]);
		},
	);

	it("isn't written for a copy that was shown until the notice", async () => {
		byChange(change(KEY, { rev: 2 }));
		await leaveAndReturn();
		expect(records()).toEqual([]);
	});
});

describe("text that comes back after a notice alone", () => {
	it.each(cases(ARRIVES))("goes with the author's removal in %s", async (_how, arrive) => {
		byChange(change(KEY, { rev: 2 }));
		cleanup(KEY);
		await arrive(change(KEY, { rev: 2 }));
		expect(shown()).toEqual(["version 2"]);
		await arrive(change(KEY, { rev: 3, type: "delete" }));
		expect(shown()).toEqual([]);
		await arrive(change(KEY, { rev: 2 }));
		expect(shown()).toEqual([]);
	});
});
