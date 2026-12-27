import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyCoordinatorFreeOps, applyCoordinatorFreeSnapshot } from "./coordinator-free-lane.js";
import { setPeerProjectFilter } from "./index.js";
import { recordPairAcceptance } from "./pair-acceptance.js";
import { readPairingInstanceId } from "./pairing-instance.js";
import { MemoryStore } from "./store.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import { ensureDeviceIdentity } from "./sync-identity.js";
import { updatePeerAddresses } from "./sync-peer-addresses.js";
import { loadCoordinatorFreeSnapshotPage } from "./sync-replication.js";
import { initTestSchema } from "./test-utils.js";
import type { ReplicationOp, SyncMemorySnapshotItem } from "./types.js";

const PEER = "peer-device";
const PEER_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPeerFixtureKeyNotARealKey000000000000000";

let directory: string;
let store: MemoryStore;
let local: string;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "coordinator-free-snapshot-"));
	writeFileSync(join(directory, "config.json"), "{}");
	vi.stubEnv("CODEMEM_CONFIG", join(directory, "config.json"));
	const keysDir = join(directory, "keys");
	vi.stubEnv("CODEMEM_KEYS_DIR", keysDir);
	const db = new Database(join(directory, "mem.sqlite"));
	initTestSchema(db);
	[local] = ensureDeviceIdentity(db, { keysDir });
	db.close();
	store = new MemoryStore(join(directory, "mem.sqlite"));
	updatePeerAddresses(store.db, PEER, ["127.0.0.1:7337"], {
		pinnedFingerprint: fingerprintPublicKey(PEER_KEY),
		publicKey: PEER_KEY,
		replaceTrust: true,
	});
	recordPairAcceptance(store.db, PEER);
});

afterEach(() => {
	store.close();
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

function remember(
	title: string,
	options: { visibility?: "shared" | "private"; project?: string } = {},
) {
	const session = store.startSession({ cwd: directory, project: options.project ?? "lane" });
	return Number(
		store.remember(session, "discovery", title, `${title} body`, 0.5, [], {
			visibility: options.visibility ?? "shared",
		}),
	);
}

function page() {
	return loadCoordinatorFreeSnapshotPage(store.db, { localDeviceId: local, peerDeviceId: PEER });
}

function served() {
	return page().items.map((item) => JSON.parse(item.payload_json).title ?? `(${item.op_type})`);
}

describe("a snapshot page holds only rows the lane may carry", () => {
	it("serves this device's shared memories and none that are private, foreign or duplicated", () => {
		remember("shared");
		remember("private", { visibility: "private" });
		const foreign = remember("foreign");
		store.db
			.prepare("UPDATE memory_items SET origin_device_id = 'other' WHERE id = ?")
			.run(foreign);
		const twice = remember("twice");
		store.db
			.prepare(
				`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
				 import_key, origin_device_id, visibility, scope_id, active)
				 SELECT session_id, kind, title, body_text, created_at, updated_at, import_key,
				 origin_device_id, visibility, 'legacy-shared-review', 1 FROM memory_items WHERE id = ?`,
			)
			.run(twice);
		const otherClock = remember("other clock");
		store.db
			.prepare(
				`UPDATE memory_items SET metadata_json = json_set(COALESCE(metadata_json, '{}'),
				 '$.clock_device_id', 'other') WHERE id = ?`,
			)
			.run(otherClock);

		expect(served()).toEqual(["shared"]);
	});

	it("leaves out a memory in a Project the pairing excludes, read again on every page", () => {
		remember("kept");
		remember("held back", { project: "held-back" });
		expect(served().sort()).toEqual(["held back", "kept"]);

		setPeerProjectFilter(store.db, PEER, { include: null, exclude: ["held-back"] });

		expect(served()).toEqual(["kept"]);
	});

	it("serves a forgotten memory as a deletion without content", () => {
		store.forget(remember("secret title"));

		const [item, ...rest] = page().items;

		expect(rest).toEqual([]);
		expect(item?.op_type).toBe("delete");
		expect(item?.payload_json).not.toContain("secret title");
	});
});

describe("a snapshot page reads a bounded number of rows", () => {
	it("ends a page early with a token when most rows are filtered out", () => {
		// These rows match the page query, and every one is then held back by the Project filter.
		for (let index = 0; index < 12; index += 1)
			remember(`held back ${index}`, { project: "held-back" });
		store.db.prepare("UPDATE memory_items SET import_key = 'a-' || id").run();
		const shared = remember("shared");
		store.db.prepare("UPDATE memory_items SET import_key = 'z-shared' WHERE id = ?").run(shared);
		setPeerProjectFilter(store.db, PEER, { include: null, exclude: ["held-back"] });
		const pages: Array<{ items: number; token: string | null }> = [];
		let token: string | null = null;
		const titles: string[] = [];
		do {
			const read = loadCoordinatorFreeSnapshotPage(store.db, {
				localDeviceId: local,
				peerDeviceId: PEER,
				pageToken: token,
				maxScannedRows: 5,
			});
			pages.push({ items: read.items.length, token: read.nextPageToken });
			for (const item of read.items) titles.push(JSON.parse(item.payload_json).title);
			token = read.nextPageToken;
		} while (token && pages.length < 10);

		expect(pages.length).toBeGreaterThan(1);
		expect(pages[0]).toMatchObject({ items: 0 });
		expect(pages[0]?.token).not.toBeNull();
		expect(titles).toEqual(["shared"]);
	});
});

/** A snapshot item the peer serves for a memory it created, at a given revision. */
function peerItem(entityId: string, rev: number, title = entityId): SyncMemorySnapshotItem {
	const at = `2026-11-2${rev}T00:00:00.000Z`;
	return {
		entity_id: entityId,
		op_type: "upsert",
		payload_json: JSON.stringify({
			kind: "discovery",
			title,
			subtitle: null,
			body_text: `${title} body`,
			narrative: null,
			facts: null,
			concepts: null,
			files_read: null,
			files_modified: null,
			tags_text: "",
			active: 1,
			deleted_at: null,
			visibility: "shared",
			workspace_id: null,
			workspace_kind: null,
			actor_id: null,
			actor_display_name: null,
			origin_source: null,
			trust_state: null,
			confidence: 0.5,
			metadata_json: {},
			created_at: at,
			updated_at: at,
			project: "lane",
			scope_id: "local-default",
			origin_device_id: PEER,
		}),
		clock_rev: rev,
		clock_updated_at: at,
		clock_device_id: PEER,
	};
}

function applyItems(items: SyncMemorySnapshotItem[], snapshotId = "snap-1") {
	return applyCoordinatorFreeSnapshot(store.db, items, {
		localDeviceId: local,
		peerDeviceId: PEER,
		peerFingerprint: fingerprintPublicKey(PEER_KEY),
		pairingInstanceId: readPairingInstanceId(store.db, PEER),
		snapshotId,
	});
}

function peerDelete(entityId: string, rev: number): SyncMemorySnapshotItem {
	return {
		entity_id: entityId,
		op_type: "delete",
		payload_json: null,
		clock_rev: rev,
		clock_updated_at: `2026-11-2${rev}T00:00:00.000Z`,
		clock_device_id: PEER,
	};
}

/** An op the peer sends incrementally, carrying the same content as a snapshot item. */
function peerOp(item: SyncMemorySnapshotItem, opId: string): ReplicationOp {
	return {
		op_id: opId,
		entity_type: "memory_item",
		entity_id: item.entity_id,
		op_type: item.op_type,
		payload_json: item.payload_json,
		clock_rev: item.clock_rev,
		clock_updated_at: item.clock_updated_at,
		clock_device_id: PEER,
		device_id: PEER,
		created_at: item.clock_updated_at,
		scope_id: "local-default",
	};
}

const applyOps = (ops: ReplicationOp[]) =>
	applyCoordinatorFreeOps(store.db, ops, {
		localDeviceId: local,
		peerDeviceId: PEER,
		peerFingerprint: fingerprintPublicKey(PEER_KEY),
		pairingInstanceId: readPairingInstanceId(store.db, PEER),
	});

const live = (key: string) =>
	store.db
		.prepare("SELECT COUNT(*) FROM memory_items WHERE import_key = ? AND active = 1")
		.pluck()
		.get(key);

describe("applying a snapshot item from the peer", () => {
	const row = (key: string) =>
		store.db
			.prepare("SELECT title, active, rev FROM memory_items WHERE import_key = ?")
			.get(key) as { title: string; active: number; rev: number };

	const provenance = () =>
		store.db.prepare("SELECT import_key FROM coordinator_free_replicas").pluck().all();

	it("never brings back a memory forgotten on this device", () => {
		applyItems([peerItem("forgotten", 1)]);
		store.db
			.prepare(
				"UPDATE memory_items SET active = 0, deleted_at = 'now' WHERE import_key = 'forgotten'",
			)
			.run();

		const result = applyItems([peerItem("forgotten", 5, "edited")], "snap-2");

		expect(result).toMatchObject({ applied: 0, rejections: [] });
		expect(row("forgotten")).toMatchObject({ active: 0, title: "forgotten" });
	});

	it("never overwrites a newer revision stored here", () => {
		applyItems([peerItem("newer", 5, "newer here")]);
		store.db.prepare("DELETE FROM coordinator_free_replicas").run();

		const result = applyItems([peerItem("newer", 3, "older in snapshot")], "snap-2");

		expect(result).toMatchObject({ applied: 0, rejections: [] });
		expect(row("newer")).toMatchObject({ title: "newer here", rev: 5 });
		expect(provenance()).toEqual([]);
	});

	it("leaves no op behind for a snapshot item, so no op ID is taken", () => {
		applyItems([peerItem("no-op-left", 1)]);

		expect(row("no-op-left")).toMatchObject({ title: "no-op-left" });
		expect(store.db.prepare("SELECT COUNT(*) FROM replication_ops").pluck().get()).toBe(0);
		expect(
			store.db
				.prepare(
					"SELECT peer_device_id, snapshot_id, import_key, clock_rev FROM coordinator_free_snapshot_receipts",
				)
				.all(),
		).toEqual([
			{ peer_device_id: PEER, snapshot_id: "snap-1", import_key: "no-op-left", clock_rev: 1 },
		]);
	});

	const receipts = () =>
		store.db
			.prepare(
				"SELECT snapshot_id, import_key, clock_rev FROM coordinator_free_snapshot_receipts ORDER BY rowid",
			)
			.all();

	it("keeps receipts for only the current snapshot and the one before it", () => {
		for (const [index, snapshotId] of ["snap-1", "snap-2", "snap-3", "snap-4"].entries())
			applyItems([peerItem("kept", index + 1)], snapshotId);

		expect(receipts()).toEqual([
			{ snapshot_id: "snap-3", import_key: "kept", clock_rev: 3 },
			{ snapshot_id: "snap-4", import_key: "kept", clock_rev: 4 },
		]);
	});

	it("records no receipt for an item that changed nothing here", () => {
		applyItems([peerItem("newer", 5, "newer here")]);

		const result = applyItems([peerItem("newer", 3, "older in snapshot")]);

		expect(result).toMatchObject({ applied: 0, rejections: [] });
		expect(receipts()).toEqual([{ snapshot_id: "snap-1", import_key: "newer", clock_rev: 5 }]);
	});

	it("skips an item it already applied from the same snapshot", () => {
		applyItems([peerItem("once", 1)]);

		expect(applyItems([peerItem("once", 1)])).toMatchObject({ applied: 0, rejections: [] });
	});
});

describe("tombstones and accounting for snapshot items", () => {
	it("keeps a snapshot deletion of a memory it never had from letting an older op create it", () => {
		applyItems([peerDelete("never-here", 5)]);

		const result = applyOps([peerOp(peerItem("never-here", 3), "older-upsert")]);

		expect(result).toMatchObject({ applied: 0, rejections: [] });
		expect(live("never-here")).toBe(0);
		expect(store.db.prepare("SELECT COUNT(*) FROM replication_ops").pluck().get()).toBe(0);
		expect(
			store.db
				.prepare("SELECT import_key, author_device_id, clock_rev FROM memory_tombstones")
				.all(),
		).toEqual([{ import_key: "never-here", author_device_id: PEER, clock_rev: 5 }]);
	});

	it("doesn't create from a snapshot a memory its author deleted later", () => {
		applyOps([peerOp(peerDelete("deleted-later", 5), "newer-delete")]);

		const result = applyItems([peerItem("deleted-later", 3)]);

		expect(result).toMatchObject({ applied: 0, rejections: [] });
		expect(live("deleted-later")).toBe(0);
	});

	it("counts an applied item as a snapshot item received, and leaves no receipt under its op ID", () => {
		applyItems([peerItem("counted", 1)]);

		expect(
			store.db
				.prepare("SELECT kind, COUNT(*) AS n FROM sync_transfer_receipts GROUP BY kind")
				.all(),
		).toEqual([{ kind: "snapshot", n: 1 }]);
	});
});
