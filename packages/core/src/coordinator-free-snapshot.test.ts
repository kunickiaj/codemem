import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyCoordinatorFreeOps, coordinatorFreeSnapshotOp } from "./coordinator-free-lane.js";
import { setPeerProjectFilter } from "./index.js";
import { MemoryStore } from "./store.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import { ensureDeviceIdentity } from "./sync-identity.js";
import { updatePeerAddresses } from "./sync-peer-addresses.js";
import { loadCoordinatorFreeSnapshotPage } from "./sync-replication.js";
import { initTestSchema } from "./test-utils.js";
import type { SyncMemorySnapshotItem } from "./types.js";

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

describe("applying a snapshot item from the peer", () => {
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
		return applyCoordinatorFreeOps(
			store.db,
			items.map((item) => coordinatorFreeSnapshotOp(item, PEER, snapshotId)),
			{ localDeviceId: local, peerDeviceId: PEER, peerFingerprint: fingerprintPublicKey(PEER_KEY) },
		);
	}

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

	it("skips an item it already applied from the same snapshot", () => {
		applyItems([peerItem("once", 1)]);

		expect(applyItems([peerItem("once", 1)])).toMatchObject({ applied: 0, rejections: [] });
	});
});
