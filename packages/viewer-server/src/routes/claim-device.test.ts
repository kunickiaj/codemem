import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initTestSchema, MemoryStore, removePeerFromThisDevice } from "@codemem/core";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	change,
	FINGERPRINT,
	idFrom,
	openCheckedStore,
	pairingOf,
	SELF,
	MIA as SENDER,
	SPACE,
	text,
} from "../../../core/src/memory-author-check-test-fixtures.js";
import { recordSentPerson } from "../../../core/src/sent-memory-person.js";
import {
	applyBootstrapSnapshot,
	mergeBootstrapSnapshot,
} from "../../../core/src/sync-bootstrap.js";
import type { SyncResetRequired } from "../../../core/src/types.js";
import { createApp } from "../index.js";

const check = vi.hoisted(() => ({ on: false }));
vi.mock("../../../core/src/memory-author-switch.js", () => ({
	get MEMORY_AUTHOR_CHECK_ENABLED() {
		return check.on;
	},
}));

const TIME = "2026-12-01T00:00:00.000Z";
const DEVICE = "device-of-mia";

let dir: string;
let store: MemoryStore;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "codemem-claim-device-test-"));
	vi.stubEnv("CODEMEM_CONFIG", join(dir, "config.json"));
	writeFileSync(join(dir, "config.json"), "{}");
	const dbPath = join(dir, "store.sqlite");
	const db = new Database(dbPath);
	initTestSchema(db);
	db.close();
	store = new MemoryStore(dbPath);
	const session = store.db.prepare("INSERT INTO sessions(started_at) VALUES (?)").run(TIME);
	store.db
		.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, active, created_at,
			updated_at, metadata_json, visibility, origin_device_id)
			VALUES (?, 'discovery', 'Received', 'Text', 1, ?, ?, '{}', 'shared', ?)`)
		.run(session.lastInsertRowid, TIME, TIME, DEVICE);
});

afterEach(() => {
	check.on = false;
	store.close();
	vi.unstubAllEnvs();
	rmSync(dir, { recursive: true, force: true });
});

const claim = (device = DEVICE) =>
	createApp({ storeFactory: () => store }).request("/api/sync/legacy-devices/claim", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ origin_device_id: device }),
	});
const person = () => store.db.prepare("SELECT actor_id FROM memory_items").pluck().get();

it("offers and claims a device that is only known from old memories", async () => {
	expect(store.claimableLegacyDeviceIds()).toMatchObject([{ origin_device_id: DEVICE }]);
	expect((await claim()).status).toBe(200);
	expect(person()).toBe(store.actorId);
});

const MIA = { actor_id: "mia", actor_display_name: "Mia", origin_device_id: DEVICE };
const setMetadata = (metadata: string) =>
	store.db.prepare("UPDATE memory_items SET metadata_json = ?").run(metadata);
const storedMetadata = () =>
	store.db.prepare("SELECT metadata_json FROM memory_items").pluck().get() as string;

it("takes the names that the memory came with out of its metadata", async () => {
	const imported = { ...MIA, source: "import", import_metadata: { ...MIA, note: "older" } };
	setMetadata(JSON.stringify({ ...MIA, note: "kept", import_metadata: imported }));
	expect((await claim()).status).toBe(200);
	expect(JSON.parse(storedMetadata())).toEqual({
		note: "kept",
		import_metadata: { source: "import", import_metadata: { note: "older" } },
	});
	const [memory] = store.recent(1);
	expect(memory).toMatchObject({ actor_id: store.actorId, origin_device_id: DEVICE });
	expect(JSON.stringify(memory)).not.toMatch(/"mia"|"Mia"/);
});

it.each(['{ "note": "without names" }', "not JSON", "[1]"])(
	"leaves the metadata %s as it is",
	async (metadata) => {
		setMetadata(metadata);
		expect((await claim()).status).toBe(200);
		expect(storedMetadata()).toBe(metadata);
	},
);

it("claims nothing when the names can't be taken out", async () => {
	const metadata = JSON.stringify({ ...MIA, note: "kept" });
	setMetadata(metadata);
	store.db.exec(`CREATE TRIGGER fail BEFORE UPDATE OF metadata_json ON memory_items
		BEGIN SELECT RAISE(ABORT, 'no space left'); END`);
	expect((await claim()).status).toBe(500);
	expect(person()).toBeNull();
	expect(storedMetadata()).toBe(metadata);
});

it("doesn't offer or claim a device that sent memories under its own key", async () => {
	store.db
		.prepare(`INSERT INTO memory_author_keys(device_id, public_key, fingerprint, source, accepted_at)
			VALUES (?, 'key', 'fingerprint', 'paired', ?)`)
		.run(DEVICE, TIME);
	expect(store.claimableLegacyDeviceIds()).toEqual([]);
	expect((await claim()).status).toBe(404);
	expect(person()).toBeNull();
});

it.each([
	["mia", 404],
	["legacy-sync:device-of-mia", 200],
	["", 200],
])("answers for a memory that named %j as it does without the check", async (sent, status) => {
	const memory = store.db.prepare("SELECT id FROM memory_items").pluck().get();
	const outcomes = async () => ({
		offered: store.claimableLegacyDeviceIds().length,
		status: (await claim()).status,
	});
	store.db.prepare("UPDATE memory_items SET actor_id = ?").run(sent);
	const without = await outcomes();
	expect(without).toEqual({ offered: status === 200 ? 1 : 0, status });

	check.on = true;
	store.db.prepare("UPDATE memory_items SET actor_id = NULL").run();
	store.db
		.prepare(`INSERT OR IGNORE INTO memory_copy_identities(memory_id, copy_id, created_at)
			VALUES (?, 'copy-1', ?)`)
		.run(memory, TIME);
	store.db
		.prepare(`INSERT INTO sent_memory_persons(copy_id, actor_id)
			SELECT copy_id, ? FROM memory_copy_identities`)
		.run(sent);
	expect(await outcomes()).toEqual(without);
});

it.each(["legacy-sync:device-of-mia", ""])(
	"lets the user forget a memory that named %j once it is claimed, as without the check",
	async (sent) => {
		check.on = true;
		const memory_id = store.db.prepare("SELECT id FROM memory_items").pluck().get() as number;
		store.db
			.transaction(() =>
				recordSentPerson(store.db, memory_id, { actorId: sent, metadata: { actor_id: "mia" } }),
			)
			.immediate();
		const forget = async () => {
			const response = await createApp({ storeFactory: () => store }).request(
				"/api/memories/forget",
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ memory_id }),
				},
			);
			return response.status;
		};
		expect(await forget()).toBe(403);
		expect((await claim()).status).toBe(200);
		expect(await forget()).toBe(200);
	},
);

it("offers and claims nothing once it can't say whom the memories named", async () => {
	check.on = true;
	expect(store.claimableLegacyDeviceIds()).toHaveLength(1);
	store.db.exec("DROP TRIGGER sent_memory_persons_forget");
	expect(store.claimableLegacyDeviceIds()).toEqual([]);
	expect((await claim()).status).toBe(404);
	store.db.exec("DROP TABLE sent_memory_persons");
	expect(store.claimableLegacyDeviceIds()).toEqual([]);
	expect((await claim()).status).toBe(404);
	expect(person()).toBeNull();
});

const RESET: SyncResetRequired = {
	reset_required: true,
	reason: "initial_bootstrap",
	generation: 1,
	snapshot_id: "snapshot-1",
	baseline_cursor: null,
	retained_floor_cursor: null,
	scope_id: SPACE,
};

/** Receives one deletion from a device, unpairs the device, and opens the store for the Viewer. */
async function openAfterDeletion(
	apply: typeof applyBootstrapSnapshot,
	sent: string | null | undefined,
): Promise<void> {
	const db = await openCheckedStore();
	const payload = { ...text(SENDER, { actor_id: sent }), active: 0, deleted_at: TIME };
	const item = { ...change(SENDER, idFrom(SENDER), { payload }), op_type: "delete" as const };
	const pairingInstanceId = pairingOf(db, SENDER);
	const sender = { deviceId: SENDER, fingerprint: FINGERPRINT, pairingInstanceId };
	const authorCheck = { localDeviceId: SELF, sender };
	expect(apply(db, SENDER, [item], RESET, undefined, { authorCheck }).applied).toBe(1);
	removePeerFromThisDevice(db, { localDeviceId: SELF, peerDeviceId: SENDER });
	const dbPath = join(dir, `after-deletion-${check.on}.sqlite`);
	writeFileSync(dbPath, db.serialize());
	db.close();
	store.close();
	store = new MemoryStore(dbPath);
}

const memories = () => store.db.prepare("SELECT * FROM memory_items").all();

describe.each([
	["a first snapshot", applyBootstrapSnapshot],
	["a merged snapshot", mergeBootstrapSnapshot],
])("a device that sent only a deletion in %s and was unpaired", (_, apply) => {
	it.each([[null], [undefined], ["legacy-sync:device-mia"]])(
		"is offered and claimed as without the check when the deletion names %j",
		async (sent) => {
			const claimed = [];
			for (const on of [false, true]) {
				check.on = on;
				await openAfterDeletion(apply, sent);
				expect(store.claimableLegacyDeviceIds()).toMatchObject([{ origin_device_id: SENDER }]);
				expect((await claim(SENDER)).status).toBe(200);
				claimed.push(memories());
			}
			const [without, withCheck] = claimed;
			expect(without).toMatchObject([{ actor_id: store.actorId, active: 0 }]);
			expect(withCheck).toEqual(without);
		},
	);

	it("is neither offered nor claimed when the deletion names a person, as without the check", async () => {
		for (const on of [false, true]) {
			check.on = on;
			await openAfterDeletion(apply, "mia");
			const before = memories();
			expect(before).toMatchObject([{ active: 0, origin_device_id: SENDER }]);
			expect(store.claimableLegacyDeviceIds()).toEqual([]);
			expect((await claim(SENDER)).status).toBe(404);
			expect(memories()).toEqual(before);
		}
	});
});
