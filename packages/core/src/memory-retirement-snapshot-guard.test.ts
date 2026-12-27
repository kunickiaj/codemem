import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it } from "vitest";
import { recordMemoryScopeRetirement } from "./memory-scope-retirement.js";
import {
	applyBootstrapSnapshot as applySnapshot,
	mergeBootstrapSnapshot as mergeSnapshot,
} from "./sync-bootstrap.js";
import { getSyncResetState, loadMemorySnapshotPageForPeer } from "./sync-replication.js";
import { initTestSchema, pairedSnapshotSender } from "./test-utils.js";
import type { SyncMemorySnapshotItem, SyncResetRequired } from "./types.js";

/** Each snapshot names the paired peer that sends it, as a sync pass does. */
const fromPairedPeer =
	(apply: typeof applySnapshot): typeof applySnapshot =>
	(target, sender, items, info, scanner, options) =>
		apply(target, sender, items, info, scanner, {
			...pairedSnapshotSender(target, "local", sender),
			...options,
		});
const applyBootstrapSnapshot = fromPairedPeer(applySnapshot);
const mergeBootstrapSnapshot = fromPairedPeer(mergeSnapshot);

const now = "2026-09-21T12:00:00.000Z";
const imports = [
	["replacing", applyBootstrapSnapshot],
	["merging", mergeBootstrapSnapshot],
] as const;
const unstatedScopes = imports.flatMap(([name, apply]) =>
	[null, ""].map((scopeId) => [name, scopeId, apply] as const),
);
const info: SyncResetRequired = {
	reset_required: true,
	reason: "generation_mismatch",
	generation: 2,
	snapshot_id: "snapshot-2",
	baseline_cursor: `${now}|baseline`,
	retained_floor_cursor: null,
	scope_id: "old",
};
const key = (n: number) =>
	`memory-source-v1:c291cmNl:00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function item(n: number, scopeId: string | null = "old"): SyncMemorySnapshotItem {
	return {
		entity_id: key(n),
		op_type: "upsert",
		clock_rev: 5,
		clock_updated_at: now,
		clock_device_id: "source",
		payload_json: JSON.stringify({
			title: "Snapshot content",
			body_text: "Body",
			scope_id: scopeId,
			visibility: "shared",
			origin_device_id: "source",
			metadata_json: {},
		}),
	};
}

let db: InstanceType<typeof Database>;

function retire(n: number) {
	db.transaction(() =>
		recordMemoryScopeRetirement(
			db,
			{ entityId: key(n), sourceDeviceId: "source", retiredScopeId: "old" },
			{ authenticatedSourceDeviceId: "source", now },
		),
	)();
}

function storedKeys() {
	return db.prepare("SELECT import_key FROM memory_items ORDER BY import_key").pluck().all();
}

function exportedKeys(scopeId: string) {
	const boundary = getSyncResetState(db, scopeId);
	return loadMemorySnapshotPageForPeer(db, {
		scopeId,
		peerDeviceId: "recipient",
		generation: boundary.generation,
		snapshotId: boundary.snapshot_id,
		baselineCursor: boundary.baseline_cursor,
	}).items.map((exported) => exported.entity_id);
}

beforeEach(() => {
	db = new Database(":memory:");
	initTestSchema(db);
});
afterEach(() => db.close());

it.each(imports)("keeps a retired memory out of a %s snapshot import", (_name, apply) => {
	retire(1);

	const result = apply(db, "source", [item(1), item(2)], info);

	expect(result.applied).toBe(1);
	expect(storedKeys()).toEqual([key(2)]);
});

it.each(unstatedScopes)(
	"keeps a retired memory out of a %s snapshot import whose payload Space is %j",
	(_name, scopeId, apply) => {
		retire(1);

		const result = apply(db, "source", [item(1, scopeId), item(2)], info);

		expect(result.applied).toBe(1);
		expect(storedKeys()).toEqual([key(2)]);
	},
);

it("keeps a retired memory out of a snapshot export, under its old Space only", () => {
	applyBootstrapSnapshot(db, "source", [item(1), item(2)], info);
	retire(1);

	expect(exportedKeys("old")).toEqual([key(2)]);
	db.prepare("UPDATE memory_items SET import_key = ? WHERE import_key = ?").run(
		` ${key(1)} `,
		key(1),
	);
	expect(exportedKeys("old")).toEqual([key(2)]);
	db.prepare("UPDATE memory_items SET import_key = ?, scope_id = 'new' WHERE import_key = ?").run(
		key(1),
		` ${key(1)} `,
	);
	expect(exportedKeys("new")).toEqual([key(1)]);
	db.prepare("UPDATE memory_items SET metadata_json = ? WHERE import_key = ?").run(
		JSON.stringify({ scope_id: "old" }),
		key(1),
	);
	expect(exportedKeys("new")).toEqual([]);
});
