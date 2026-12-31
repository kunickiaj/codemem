/*
 * A creator refiles a memory out of a Space and later back into it. The notice that withdrew the
 * first copy travels in another stream than the return, so it can arrive after it. These tests use
 * the real capture, refile, send, apply and snapshot code on a creator and two receiving devices.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { applyCoordinatorFreeOps } from "./coordinator-free-lane.js";
import { type ExportPayload, importMemories } from "./export-import.js";
import { idFrom } from "./memory-author-check-test-fixtures.js";
import { confirmedOwnSender } from "./memory-author-test-fixtures.js";
import { storePlacementId } from "./memory-placement.js";
import { writeMemoryRevision } from "./memory-revision-writes.js";
import { readPairingInstanceId } from "./pairing-instance.js";
import { recordProjectBoundaryMigration } from "./project-boundary-migration-records.js";
import { PROJECT_NAME_SOURCE_METADATA_KEY } from "./project-space-filing.js";
import { applyProjectSpaceRefiles } from "./project-space-refile.js";
import {
	confirmTestProjectSpaces,
	type TestProjectSpaceChange,
} from "./project-space-test-fixtures.js";
import {
	recordTestLocalIdentity,
	refreshTestScopeRows,
} from "./scope-membership-cache-test-fixtures.js";
import { MemoryStore } from "./store.js";
import { besideStoredCopies } from "./stored-copies-test-fixtures.js";
import {
	applyBootstrapSnapshot,
	COPY_UNCLEAR_ERROR,
	mergeBootstrapSnapshot,
} from "./sync-bootstrap.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import {
	applyReplicationOps,
	filterReplicationOpsForSync,
	loadMemorySnapshotPageForPeer,
	loadReplicationOpsSince,
	recordAccessCleanupOp,
	recordReplicationOp,
	recordScopeReassignment,
	setSyncResetState,
} from "./sync-replication.js";
import {
	failUnappliedRecording,
	initTestSchema,
	pairedSender,
	pairedSnapshotSender,
} from "./test-utils.js";
import type { ReplicationOp, SyncMemorySnapshotItem } from "./types.js";

type Db = InstanceType<typeof Database>;
type Peer = { id: string; db: Db; cursors: Map<string, string | null> };

const COORDINATOR = "https://coordinator.example.test";
const GROUP = "group-1";
const CREATOR = "dev-creator";
const MEMBER = "dev-member";
const OLD_ONLY = "dev-old-only";
const DEVICES = [CREATOR, MEMBER, OLD_ONLY];
const OLD = "space-old";
const NEW = "space-new";
/** Local only, whose stream also carries every withdrawal notice. */
const LOCAL = "local-default";
const NOTICES = LOCAL;
const PROJECT = "garden";
const T0 = "2026-12-01T00:00:00.000Z";
const EDITED = "2027-01-01T00:00:00.000Z";
const BASELINE = "2026-12-01T00:00:00Z|baseline-op";
const LATER_BASELINE = "2026-12-02T00:00:00Z|baseline-op";
const MADE_UP_ID = "00000000-0000-4000-8000-000000000001";
const MEMBERS: Record<string, string[]> = { [OLD]: DEVICES, [NEW]: [CREATOR, MEMBER] };

let dir: string;
let open: Array<{ close(): unknown }>;
let creator: MemoryStore;
let member: Peer;
let oldOnly: Peer;
let changes: TestProjectSpaceChange[];
let recordedSpace: string | null;
let memoryId: number;
let key: string;

/** One person has all the devices and confirmed each on the others, so each may send any memory. */
async function prepare(db: Db, id: string) {
	recordTestLocalIdentity(db, id);
	for (const peer of DEVICES)
		if (peer !== id) confirmedOwnSender({ db, actorId: `local:${id}` }, peer);
	for (const scopeId of [OLD, NEW]) {
		db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, coordinator_id,
			group_id, membership_epoch, status, created_at, updated_at)
			VALUES (?, ?, 'team', 'coordinator', 'coordinator-1', ?, 1, 'active', ?, ?)`).run(
			scopeId,
			scopeId,
			GROUP,
			T0,
			T0,
		);
		for (const device of MEMBERS[scopeId] ?? [])
			db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status,
				membership_epoch, updated_at) VALUES (?, ?, 'member', 'active', 1, ?)`).run(
				scopeId,
				device,
				T0,
			);
		setSyncResetState(
			db,
			{ generation: 1, snapshot_id: "snap-1", baseline_cursor: BASELINE },
			scopeId,
		);
	}
	await refreshTestScopeRows(db, {}, { keysDir: join(dir, `keys-${id}`) });
}

const confirmRecords = (db: Db) =>
	confirmTestProjectSpaces(db, {
		coordinatorUrl: COORDINATOR,
		groupId: GROUP,
		records: recordedSpace ? { [PROJECT]: recordedSpace } : {},
		changes,
	});

async function peerDevice(id: string): Promise<Peer> {
	const db = new Database(":memory:");
	open.push(db);
	initTestSchema(db);
	await prepare(db, id);
	await confirmRecords(db);
	return { id, db, cursors: new Map() };
}

/** The Project's record names another Space, or none, which leaves the Project Local only. */
async function changeRecord(to: string | null) {
	changes.push({
		revision: changes.length + 2,
		project_name: PROJECT,
		left_scope_id: recordedSpace,
		entered_scope_id: to,
	});
	recordedSpace = to;
	for (const db of [creator.db, member.db, oldOnly.db]) await confirmRecords(db);
}

/** The Project's record changes, and the creator refiles its memory. */
async function refile(to: string | null) {
	await changeRecord(to);
	expect(applyProjectSpaceRefiles(creator.db)).toEqual([memoryId]);
}

/** The same change, refiled as versions before placement IDs did it. */
async function refileByEarlierVersion(to: string) {
	const row = creator.db
		.prepare("SELECT scope_id, rev, metadata_json FROM memory_items WHERE id = ?")
		.get(memoryId) as { scope_id: string; rev: number; metadata_json: string };
	await changeRecord(to);
	const now = new Date().toISOString();
	const base = { deviceId: CREATOR, clockUpdatedAt: now, clockDeviceId: CREATOR, createdAt: now };
	creator.db
		.prepare(`UPDATE memory_items SET scope_id = ?, updated_at = ?, rev = ?,
			metadata_json = json_set(metadata_json, '$.last_project_space_refile', json(?)) WHERE id = ?`)
		.run(
			to,
			now,
			row.rev + 2,
			JSON.stringify({ project: PROJECT, old_scope_id: row.scope_id, new_scope_id: to }),
			memoryId,
		);
	for (const [opType, scopeId, clockRev] of [
		["delete", row.scope_id, row.rev + 1],
		["upsert", to, row.rev + 2],
	] as const)
		recordReplicationOp(creator.db, { ...base, memoryId, opType, scopeId, clockRev });
	recordAccessCleanupOp(creator.db, {
		...base,
		importKey: key,
		cleanupScopeId: row.scope_id,
		clockRev: row.rev + 1,
		reason: "project_scope_reassignment",
	});
	expect(applyProjectSpaceRefiles(creator.db)).toEqual([]);
	expect(placements(creator.db)).toEqual([null]);
}

/** The next page of the creator's stream for a Space, as the outbound filter decides it now. */
function page(to: Peer, stream: string): ReplicationOp[] {
	const since = to.cursors.get(stream) ?? null;
	const [ops, loaded] = loadReplicationOpsSince(creator.db, since, 100, CREATOR, stream);
	const [allowed, next] = filterReplicationOpsForSync(creator.db, ops, to.id, {
		localDeviceId: CREATOR,
		supportsReassignScope: true,
	});
	to.cursors.set(stream, next ?? loaded ?? since);
	return allowed;
}

function apply(to: Pick<Peer, "id" | "db">, ops: ReplicationOp[], from = CREATOR) {
	const result = applyReplicationOps(to.db, ops, to.id, undefined, {
		...pairedSender(to.db, from),
		inboundScopeValidation: { peerDeviceId: from, enabled: true },
	});
	expect(result).toMatchObject({ errors: [], rejected: 0 });
}

/**
 * Applies an op whose writers don't match its sender. The check that refuses such an op before it
 * is applied is off, so what remains is what the op itself may do.
 */
function applyMismatched(to: Peer, op: ReplicationOp, from: string) {
	applyReplicationOps(to.db, [op], to.id, undefined, { ...pairedSender(to.db, from) });
}

function deliver(to: Peer, ...streams: string[]) {
	for (const stream of streams) apply(to, page(to, stream));
}

const live = (peer: Peer) =>
	peer.db
		.prepare(
			"SELECT scope_id FROM memory_items WHERE import_key = ? AND active = 1 ORDER BY scope_id",
		)
		.pluck()
		.all(key);

/** The placement ID of each copy a device stores, null for a copy without one. */
const placements = (db: Db) =>
	db
		.prepare(`SELECT placement_id FROM memory_items
			LEFT JOIN memory_copy_identities ON memory_id = memory_items.id
			LEFT JOIN memory_copy_placements USING (copy_id)
			WHERE import_key = ? ORDER BY memory_items.id`)
		.pluck()
		.all(key);

const placementNamedBy = (op: ReplicationOp | undefined) =>
	(JSON.parse(op?.payload_json ?? "{}") as { placement_id?: string }).placement_id;

/** The items of one device's snapshot of a Space for another. */
function snapshotItems(to: Peer, scopeId: string, from: Pick<Peer, "id" | "db">) {
	const { items } = loadMemorySnapshotPageForPeer(from.db, {
		peerDeviceId: to.id,
		localDeviceId: from.id,
		scopeId,
		generation: 1,
		snapshotId: "snap-1",
		baselineCursor: BASELINE,
		limit: 100,
	});
	expect(items).toHaveLength(1);
	return items as [SyncMemorySnapshotItem];
}

/** Stores one device's snapshot of a Space on another. Returns why it was refused, if it was. */
function snapshot(
	to: Peer,
	scopeId: string,
	{
		from = { id: CREATOR, db: creator.db } as Pick<Peer, "id" | "db">,
		store = applyBootstrapSnapshot,
		items = snapshotItems(to, scopeId, from) as SyncMemorySnapshotItem[],
	} = {},
): string | undefined {
	const reset = {
		reset_required: true,
		reason: "generation_mismatch",
		generation: 1,
		snapshot_id: "snap-2",
		baseline_cursor: LATER_BASELINE,
		retained_floor_cursor: null,
		scope_id: scopeId,
	} as const;
	const sender = pairedSnapshotSender(to.db, to.id, from.id);
	const result = store(to.db, from.id, items, reset, undefined, sender);
	expect(result.ok).toBe(result.error === undefined);
	return result.error;
}

/** Everything a snapshot can change on a device. */
const stored = (db: Db) =>
	[
		"memory_items",
		"memory_copy_placements",
		"replication_cursors_v2",
		"sync_reset_state_v2",
		"sync_transfer_receipts",
	].map((table) => db.prepare(`SELECT * FROM ${table}`).all());

/** The other member edits its copy, and the edit is on its way to the device in the old Space. */
function memberEdit(): ReplicationOp {
	const id = Number(
		member.db.prepare("SELECT id FROM memory_items WHERE import_key = ?").pluck().get(key),
	);
	member.db
		.prepare(`UPDATE memory_items SET title = 'edited', rev = 9, updated_at = ?,
			metadata_json = json_set(metadata_json, '$.clock_device_id', ?) WHERE id = ?`)
		.run(EDITED, MEMBER, id);
	recordReplicationOp(member.db, {
		memoryId: id,
		opType: "upsert",
		deviceId: MEMBER,
		createdAt: EDITED,
	});
	const [ops] = loadReplicationOpsSince(member.db, null, 100, MEMBER, OLD);
	const [sent] = filterReplicationOpsForSync(member.db, ops, OLD_ONLY, { localDeviceId: MEMBER });
	expect(sent).toHaveLength(1);
	return sent[0] as ReplicationOp;
}

/** The op or snapshot item with a placement ID its sender made up, where a creator's op names its own. */
const withMadeUpId = <T extends ReplicationOp | SyncMemorySnapshotItem>(op: T): T =>
	withPayload(op, { placement_id: MADE_UP_ID });

const withPayload = <T extends ReplicationOp | SyncMemorySnapshotItem>(
	op: T,
	fields: object,
): T => ({
	...op,
	payload_json: JSON.stringify({ ...JSON.parse(op.payload_json ?? "{}"), ...fields }),
});

/** A refresh that no longer lists the device, which leaves its membership row revoked. */
async function revoke(peer: Peer, scopeId: string) {
	for (const [id, db] of [
		[CREATOR, creator.db],
		[peer.id, peer.db],
	] as const) {
		db.prepare("DELETE FROM scope_memberships WHERE scope_id = ? AND device_id = ?").run(
			scopeId,
			peer.id,
		);
		await refreshTestScopeRows(db, {}, { keysDir: join(dir, `keys-${id}`) });
		db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch,
			updated_at) VALUES (?, ?, 'member', 'revoked', 1, ?)`).run(scopeId, peer.id, T0);
	}
}

const session = (project: string) =>
	creator.startSession({
		cwd: `/work/${project}`,
		project,
		metadata: { [PROJECT_NAME_SOURCE_METADATA_KEY]: "chosen" },
	});

function capture(project: string, metadata: Record<string, unknown> = {}): number {
	return creator.remember(session(project), "discovery", `${project} note`, "body", 0.5, [], {
		visibility: "shared",
		...metadata,
	});
}

const keyOf = (id: number) =>
	creator.db.prepare("SELECT import_key FROM memory_items WHERE id = ?").pluck().get(id) as string;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-returned-copies-"));
	open = [];
	changes = [];
	recordedSpace = OLD;
	const config = join(dir, "config.json");
	writeFileSync(
		config,
		JSON.stringify({ sync_coordinator_url: COORDINATOR, sync_coordinator_group: GROUP }),
	);
	vi.stubEnv("CODEMEM_CONFIG", config);
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	const path = join(dir, "creator.sqlite");
	const seed = new Database(path);
	initTestSchema(seed);
	await prepare(seed, CREATOR);
	await confirmRecords(seed);
	seed.close();
	creator = new MemoryStore(path, {
		runtimeSigningKey: { deviceId: CREATOR, publicKey: CANONICAL_PUBLIC_KEY },
	});
	open.push(creator);
	member = await peerDevice(MEMBER);
	oldOnly = await peerDevice(OLD_ONLY);
	memoryId = capture(PROJECT);
	key = keyOf(memoryId);
	for (const peer of [member, oldOnly]) {
		deliver(peer, OLD, NOTICES);
		expect(live(peer)).toEqual([OLD]);
	}
});

afterEach(() => {
	vi.unstubAllEnvs();
	for (const item of open.splice(0)) item.close();
	rmSync(dir, { recursive: true, force: true });
});

const PEERS = [
	["a member of both Spaces", () => member],
	["a member of the old Space only", () => oldOnly],
] as const;
const BOTH_ORDERS = [
	["the Space's stream first", [OLD, NOTICES]],
	["the notice first", [NOTICES, OLD]],
] as const;

describe.each(PEERS)("%s", (_who, peer) => {
	it("keeps a returned copy when the notice is sent after the return", async () => {
		await refile(NEW);
		await refile(OLD);
		deliver(peer(), OLD);
		expect(live(peer())).toEqual([OLD]);

		deliver(peer(), NOTICES);

		expect(live(peer())).toEqual([OLD]);
	});

	it("keeps a returned copy when the notice was already on its way", async () => {
		await refile(NEW);
		const inFlight = page(peer(), NOTICES);
		await refile(OLD);
		deliver(peer(), OLD);

		apply(peer(), inFlight);

		expect(live(peer())).toEqual([OLD]);
	});

	it("keeps a copy that came back twice when the second notice is late", async () => {
		await refile(NEW);
		await refile(OLD);
		deliver(peer(), OLD, NOTICES);
		await refile(NEW);
		const inFlight = page(peer(), NOTICES);
		expect(inFlight.map(placementNamedBy)).toContain(placements(peer().db)[0]);
		await refile(OLD);
		deliver(peer(), OLD);

		apply(peer(), inFlight);

		expect(live(peer())).toEqual([OLD]);
	});

	it("receives a returned copy after the notice", async () => {
		await refile(NEW);
		deliver(peer(), NOTICES);
		await refile(OLD);

		deliver(peer(), OLD, NOTICES);

		expect(live(peer())).toEqual([OLD]);
	});

	it("keeps a returned copy when the notice that removed the first is sent again", async () => {
		await refile(NEW);
		const notice = page(peer(), NOTICES);
		apply(peer(), notice);
		expect(live(peer())).not.toContain(OLD);
		await refile(OLD);
		deliver(peer(), OLD);

		apply(peer(), notice);
		apply(
			peer(),
			notice.map((op) => ({ ...op, op_id: `${op.op_id}-again` })),
		);

		expect(live(peer())).toEqual([OLD]);
	});

	it.each(BOTH_ORDERS)("drops the old copy on a first withdrawal, %s", async (_order, streams) => {
		await refile(NEW);

		deliver(peer(), ...streams);

		expect(live(peer())).not.toContain(OLD);
	});

	it.each(BOTH_ORDERS)("drops a returned copy withdrawn again, %s", async (_order, streams) => {
		await refile(NEW);
		await refile(OLD);
		deliver(peer(), OLD, NOTICES);
		expect(live(peer())).toEqual([OLD]);
		await refile(NEW);

		deliver(peer(), ...streams);

		expect(live(peer())).not.toContain(OLD);
	});

	it.each(BOTH_ORDERS)(
		"drops the copy when every notice arrives at once, %s",
		async (_o, streams) => {
			await refile(NEW);
			await refile(OLD);
			await refile(NEW);

			deliver(peer(), ...streams);

			expect(live(peer())).not.toContain(OLD);
		},
	);
});

/** Stores a second row with the memory's copy and its placement on a device, under this key. */
function repeatRow(db: Db, importKey: string) {
	const [placement] = placements(db) as string[];
	const { lastInsertRowid } = db
		.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
			import_key, rev, active, visibility, scope_id, origin_device_id, project, metadata_json)
			SELECT session_id, kind, title, body_text, created_at, updated_at,
			?, rev, active, visibility, scope_id, origin_device_id, project, metadata_json
			FROM memory_items WHERE import_key = ?`)
		.run(importKey, key);
	storePlacementId(db, Number(lastInsertRowid), placement as string);
}

it("leaves another memory in the Space, even one with the same placement ID", async () => {
	await refile(NEW);
	await refile(OLD);
	deliver(oldOnly, OLD, NOTICES);
	repeatRow(oldOnly.db, "another-memory");
	await refile(NEW);

	deliver(oldOnly, NOTICES);

	expect(oldOnly.db.prepare("SELECT import_key FROM memory_items").pluck().all()).toEqual([
		"another-memory",
	]);
});

it("drops the first copy on a device that lost access before the return", async () => {
	await revoke(oldOnly, OLD);
	await refile(NEW);
	await refile(OLD);

	deliver(oldOnly, NOTICES);

	expect(live(oldOnly)).toEqual([]);
});

it("does not let the return's old-Space delete suppress or remove the returned copy", async () => {
	await refile(NEW);
	await refile(OLD);
	const streamed = page(oldOnly, OLD);
	const deletes = streamed.filter((op) => op.op_type === "delete");
	expect(deletes).toHaveLength(1);

	apply(oldOnly, streamed);
	expect(live(oldOnly)).toEqual([OLD]);
	apply(
		oldOnly,
		deletes.map((op) => ({ ...op, op_id: `${op.op_id}-again` })),
	);

	expect(live(oldOnly)).toEqual([OLD]);
});

it("drops the copy the notice names on a device with several, whichever row comes first", async () => {
	// Arrange: the copy in the new Space is the first row, and the returned copy the second.
	const late = await peerDevice(MEMBER);
	await refile(NEW);
	await confirmRecords(late.db);
	snapshot(late, NEW);
	await refile(OLD);
	await confirmRecords(late.db);
	snapshot(late, OLD);
	expect(live(late)).toEqual([NEW, OLD]);
	const [, returned] = placements(late.db);
	await refile(NEW);
	const notice = page(late, NOTICES).filter((op) => placementNamedBy(op) === returned);
	expect(notice).toHaveLength(1);

	apply(late, notice);

	expect(live(late)).toEqual([NEW]);
});

it("drops neither of two copies that carry the same placement", async () => {
	await refile(NEW);
	await refile(OLD);
	deliver(oldOnly, OLD, NOTICES);
	repeatRow(oldOnly.db, key);
	await refile(NEW);

	deliver(oldOnly, NOTICES);

	expect(live(oldOnly)).toEqual([OLD, OLD]);
});

describe("who can set a copy's placement", () => {
	it("has none after the creator's version that names none", async () => {
		await refile(NEW);
		await refile(OLD);
		deliver(oldOnly, OLD, NOTICES);
		storePlacementId(creator.db, memoryId, null);
		writeMemoryRevision(creator.db, { memoryId, changes: { title: "edited" } });

		deliver(oldOnly, OLD);

		expect(placements(oldOnly.db)).toEqual([null]);
	});

	it("does not send one from a device that did not create the memory", async () => {
		await refile(NEW);
		await refile(OLD);
		deliver(member, OLD);
		expect(placements(member.db)).toEqual(placements(creator.db));

		expect(placementNamedBy(memberEdit())).toBeUndefined();
	});

	it.each([
		["another member, in its own name", MEMBER, { device_id: MEMBER, clock_device_id: MEMBER }],
		["another member, with the creator's clock", MEMBER, { clock_device_id: CREATOR }],
		["the creator, with another member's clock", CREATOR, { device_id: CREATOR }],
		["the creator, in another member's name", CREATOR, { clock_device_id: CREATOR }],
		["another member, as the creator", MEMBER, { device_id: CREATOR, clock_device_id: CREATOR }],
	])("does not take it from %s, so the withdrawal still works", async (_who, from, writers) => {
		applyMismatched(oldOnly, { ...withMadeUpId(memberEdit()), ...writers }, from);

		expect(placements(oldOnly.db)).toEqual([null]);
		await refile(NEW);
		deliver(oldOnly, NOTICES);
		expect(live(oldOnly)).toEqual([]);
	});

	it("does not take it from metadata, which any member can write", async () => {
		// An earlier version stored the metadata of another member's edit as it came.
		oldOnly.db
			.prepare(`UPDATE memory_items SET metadata_json =
				json_set(metadata_json, '$.space_placement_id', ?, '$.placement_id', ?)`)
			.run(MADE_UP_ID, MADE_UP_ID);
		await refile(NEW);

		deliver(oldOnly, NOTICES);

		expect(live(oldOnly)).toEqual([]);
	});

	it.each([
		[
			"another device's memory",
			() => `memory-source-v1:${Buffer.from(MEMBER).toString("base64url")}:${MADE_UP_ID}`,
		],
		["a memory this device created and no longer stores", () => key],
	])("starts none for an imported copy of %s", async (_whose, importedKey) => {
		// Arrange: the import names this device as the origin, which is all that a refile checks.
		key = importedKey();
		creator.db.prepare("DELETE FROM memory_items").run();
		const saved = { started_at: T0, created_at: T0, updated_at: T0, project: PROJECT };
		const text = { kind: "discovery", title: "note", body_text: "body", visibility: "shared" };
		const from = { import_key: key, origin_device_id: CREATOR, scope_id: OLD };
		const payload = {
			version: "1.0",
			sessions: [{ id: 1, import_key: "session-1", ...saved }],
			memory_items: [{ id: 1, session_id: 1, ...text, ...from, ...saved }],
			session_summaries: [],
			user_prompts: [],
		} as unknown as ExportPayload;
		importMemories(payload, { dbPath: join(dir, "creator.sqlite") });
		await changeRecord(null);

		expect(applyProjectSpaceRefiles(creator.db)).toHaveLength(1);

		expect(placements(creator.db)).toEqual([null]);
	});
});

it("starts no placement for a copy whose origin a move claims, without a record of its creation", async () => {
	// Arrange: a row this device holds under its own key, from before it recorded what it creates.
	const own = `memory-source-v1:${Buffer.from(CREATOR).toString("base64url")}:${MADE_UP_ID}`;
	repeatRow(creator.db, own);
	creator.db.prepare("DELETE FROM memory_items WHERE import_key = ?").run(key);
	creator.db.prepare("UPDATE memory_items SET origin_device_id = 'local'").run();
	key = own;
	await changeRecord(NEW);

	expect(applyProjectSpaceRefiles(creator.db)).toHaveLength(1);

	const origins = creator.db.prepare("SELECT origin_device_id FROM memory_items").pluck().all();
	expect(origins).toEqual([CREATOR]);
	expect(placements(creator.db)).toEqual([null]);
});

describe("a returned copy that changes", () => {
	beforeEach(async () => {
		await refile(NEW);
		await refile(OLD);
		deliver(oldOnly, OLD);
	});

	it("keeps its placement through the creator's edit", () => {
		const [placement] = placements(oldOnly.db);
		expect(writeMemoryRevision(creator.db, { memoryId, changes: { title: "edited" } })).toBe(true);
		deliver(oldOnly, OLD);
		expect(oldOnly.db.prepare("SELECT title FROM memory_items").pluck().all()).toEqual(["edited"]);

		deliver(oldOnly, NOTICES);

		expect(placements(oldOnly.db)).toEqual([placement]);
		expect(live(oldOnly)).toEqual([OLD]);
	});

	it.each([
		["that names no placement", (op: ReplicationOp) => op],
		["that names a made-up placement", withMadeUpId],
	])("keeps its placement through another member's edit %s", (_what, edited) => {
		const [placement] = placements(oldOnly.db);

		apply(oldOnly, [edited(memberEdit())], MEMBER);
		expect(oldOnly.db.prepare("SELECT title FROM memory_items").pluck().all()).toEqual(["edited"]);
		deliver(oldOnly, NOTICES);

		expect(placements(oldOnly.db)).toEqual([placement]);
		expect(live(oldOnly)).toEqual([OLD]);
	});

	it.each([
		["another member, in its own name", MEMBER, { device_id: MEMBER, clock_device_id: MEMBER }],
		["another member, with the creator's clock", MEMBER, { device_id: MEMBER }],
		["another member, as the creator", MEMBER, {}],
		["the creator, in another member's name", CREATOR, { device_id: MEMBER }],
		["the creator, with another member's clock", CREATOR, { clock_device_id: MEMBER }],
	])("stays when its placement is named by %s", async (_who, from, writers) => {
		await refile(NEW);
		const notice = page(oldOnly, NOTICES).at(-1) as ReplicationOp;
		expect(placementNamedBy(notice)).toBe(placements(oldOnly.db)[0]);

		applyMismatched(oldOnly, { ...notice, ...writers }, from);

		expect(live(oldOnly)).toEqual([OLD]);
	});
});

describe("moves a share makes", () => {
	const share = (from: string, to: string) =>
		recordScopeReassignment(creator.db, {
			operationId: `share-${from}-${to}`,
			memoryId,
			oldScopeId: from,
			newScopeId: to,
			deviceId: CREATOR,
		});

	it("keeps a copy that a share brought back", async () => {
		await refile(NEW);
		await changeRecord(OLD);
		share(NEW, OLD);
		deliver(oldOnly, OLD);
		expect(live(oldOnly)).toEqual([OLD]);

		deliver(oldOnly, NOTICES);

		expect(live(oldOnly)).toEqual([OLD]);
	});

	/** Sends the creator's Local only memory through sync without a coordinator. */
	function sendLocalCopy(to: Peer) {
		const [ops] = loadReplicationOpsSince(creator.db, null, 100, CREATOR, LOCAL);
		const [sent] = filterReplicationOpsForSync(
			creator.db,
			ops.filter((op) => op.entity_id === key && op.op_type === "upsert"),
			to.id,
			{ localDeviceId: CREATOR, coordinatorFree: { peerEligible: () => true } },
		);
		applyCoordinatorFreeOps(to.db, sent, {
			localDeviceId: to.id,
			peerDeviceId: CREATOR,
			peerFingerprint: fingerprintPublicKey(CANONICAL_PUBLIC_KEY),
			pairingInstanceId: readPairingInstanceId(to.db, CREATOR),
		});
		expect(live(to)).toEqual([LOCAL]);
	}

	it("withdraws a Local only copy that came back, and only by the notice that names it", async () => {
		// Arrange: a memory leaves Local only and comes back while its first notice is on its way.
		recordedSpace = null;
		for (const db of [creator.db, oldOnly.db]) await confirmRecords(db);
		memoryId = capture(PROJECT);
		key = keyOf(memoryId);
		sendLocalCopy(oldOnly);
		await changeRecord(NEW);
		applyProjectSpaceRefiles(creator.db);
		const late = page(oldOnly, NOTICES).filter((op) => op.entity_id === key);
		expect(late.map((op) => op.op_type)).toEqual(["access_cleanup"]);
		await changeRecord(null);
		applyProjectSpaceRefiles(creator.db);
		sendLocalCopy(oldOnly);

		// Act and assert: the late notice names no placement, and the share's notice names this one.
		apply(oldOnly, late);
		expect(live(oldOnly)).toEqual([LOCAL]);
		await changeRecord(NEW);
		share(LOCAL, NEW);
		const [notice] = page(oldOnly, NOTICES).filter((op) => op.entity_id === key);
		expect(notice).toMatchObject({ op_type: "access_cleanup" });
		apply(oldOnly, [notice as ReplicationOp]);
		expect(live(oldOnly)).toEqual([]);
	});

	it("drops a first Local only copy that never had a placement", async () => {
		recordedSpace = null;
		for (const db of [creator.db, oldOnly.db]) await confirmRecords(db);
		memoryId = capture(PROJECT);
		key = keyOf(memoryId);
		sendLocalCopy(oldOnly);
		await changeRecord(NEW);
		applyProjectSpaceRefiles(creator.db);

		deliver(oldOnly, NOTICES);

		expect(live(oldOnly)).toEqual([]);
	});
});

/*
 * Earlier versions put no placement ID on a returned copy or its notice, so a device can't tell that
 * copy from the withdrawn one. The notice goes out all the same, because holding it back for good
 * would leave the first copy on a device that the return never reaches.
 */
describe("a copy that an earlier version brought back", () => {
	beforeEach(async () => {
		await refileByEarlierVersion(NEW);
	});

	it.each(PEERS)("arrives after the old notice at %s", async (_who, peer) => {
		await refileByEarlierVersion(OLD);

		deliver(peer(), NOTICES, OLD);

		expect(live(peer())).toEqual([OLD]);
	});

	it("does not keep the first copy where the creator no longer sends the Project", async () => {
		await refileByEarlierVersion(OLD);
		deliver(oldOnly, NOTICES);
		creator.db
			.prepare("UPDATE sync_peers SET projects_include_json = ? WHERE peer_device_id = ?")
			.run(JSON.stringify(["shed"]), OLD_ONLY);

		deliver(oldOnly, OLD, NOTICES);

		expect(live(oldOnly)).toEqual([]);
	});

	it("is removed by the old notice when that comes later, until the creator edits it", async () => {
		await refileByEarlierVersion(OLD);
		deliver(oldOnly, OLD, NOTICES);
		expect(live(oldOnly)).toEqual([]);

		writeMemoryRevision(creator.db, { memoryId, changes: { title: "edited" } });
		deliver(oldOnly, OLD, NOTICES);

		expect(live(oldOnly)).toEqual([OLD]);
	});

	it("stays when this version brought it back", async () => {
		const inFlight = page(oldOnly, NOTICES);
		await refile(OLD);
		deliver(oldOnly, OLD);

		apply(oldOnly, inFlight);

		expect(live(oldOnly)).toEqual([OLD]);
	});

	it("is dropped once this version withdraws it", async () => {
		await refileByEarlierVersion(OLD);
		deliver(oldOnly, NOTICES, OLD);
		await refile(NEW);

		deliver(oldOnly, NOTICES);

		expect(live(oldOnly)).toEqual([]);
	});

	it("does not keep the first copy on a device that lost access", async () => {
		await revoke(oldOnly, OLD);
		await refileByEarlierVersion(OLD);

		deliver(oldOnly, NOTICES);

		expect(live(oldOnly)).toEqual([]);
	});
});

function breakRecord(db: Db): void {
	failUnappliedRecording(db);
	vi.spyOn(console, "warn").mockImplementation(() => {});
}

/** Leaves room for no other change from the creator. */
function fillRecord(db: Db): void {
	db.prepare(`WITH RECURSIVE counted(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM counted WHERE n < 1000)
		INSERT INTO unapplied_changes (peer_device_id, pairing_instance, stream, change_token, kind,
			reason, path, copy_ids, first_seen_at, last_seen_at)
		SELECT ?, '', 'full', n, 'content', 'two_copies', 'pull', '[]', ?, ? FROM counted`).run(
		CREATOR,
		T0,
		T0,
	);
}

const copiesOf = (db: Db, importKey: string) =>
	db
		.prepare(`SELECT memory_items.*, placement_id FROM memory_items
			LEFT JOIN memory_copy_identities ON memory_id = memory_items.id
			LEFT JOIN memory_copy_placements USING (copy_id) WHERE import_key = ? ORDER BY id`)
		.all(importKey) as Array<{ active: number }>;

/** Each record as its kind, reason and Space. */
const recordedRefusals = (db: Db) =>
	db.prepare("SELECT kind || ' ' || reason || ' ' || stream FROM unapplied_changes").pluck().all();

const STORES = [
	["replaces the Space's copies", applyBootstrapSnapshot],
	["merges into them", mergeBootstrapSnapshot],
] as const;

const titles = (peer: Peer) => peer.db.prepare("SELECT title FROM memory_items").pluck().all();

/** The device in the old Space holds the returned copy, and so does the other member. */
async function returned(): Promise<string> {
	await refile(NEW);
	await refile(OLD);
	for (const peer of [member, oldOnly]) deliver(peer, OLD);
	const [placement] = placements(oldOnly.db);
	expect(placement).toEqual(expect.any(String));
	return placement as string;
}

describe.each(STORES)("a snapshot that %s", (_how, store) => {
	it("brings the placement when it is the creator's", async () => {
		await refile(NEW);
		await refile(OLD);

		snapshot(oldOnly, OLD, { store });

		expect(placements(oldOnly.db)).toEqual(placements(creator.db));
		deliver(oldOnly, NOTICES);
		expect(live(oldOnly)).toEqual([OLD]);
	});

	it("leaves none when the creator's version names none", async () => {
		await returned();
		storePlacementId(creator.db, memoryId, null);
		writeMemoryRevision(creator.db, { memoryId, changes: { title: "edited" } });

		snapshot(oldOnly, OLD, { store });

		expect(titles(oldOnly)).toEqual(["edited"]);
		expect(placements(oldOnly.db)).toEqual([null]);
	});

	it("brings none from the creator with another member's version", () => {
		apply({ id: CREATOR, db: creator.db }, [memberEdit()], MEMBER);
		storePlacementId(creator.db, memoryId, MADE_UP_ID);
		const items = snapshotItems(oldOnly, OLD, { id: CREATOR, db: creator.db });
		expect(items[0].payload_json).toContain(MADE_UP_ID);

		snapshot(oldOnly, OLD, { store, items });

		expect(titles(oldOnly)).toEqual(["edited"]);
		expect(placements(oldOnly.db)).toEqual([null]);
	});

	it.each([
		["in its own name", MEMBER],
		["as the creator", CREATOR],
	])("brings none from another member, %s", async (_who, writer) => {
		memberEdit();
		const [item] = snapshotItems(oldOnly, OLD, member);
		const items = [{ ...withMadeUpId(item), clock_device_id: writer }];

		snapshot(oldOnly, OLD, { from: member, store, items });

		expect(titles(oldOnly)).toEqual(["edited"]);
		expect(placements(oldOnly.db)).toEqual([null]);
		await refile(NEW);
		deliver(oldOnly, NOTICES);
		expect(live(oldOnly)).toEqual([]);
	});

	it("keeps the placement when another member's version replaces the copy", async () => {
		const placement = await returned();
		memberEdit();
		const items = snapshotItems(oldOnly, OLD, member).map(withMadeUpId);

		snapshot(oldOnly, OLD, { from: member, store, items });

		expect(titles(oldOnly)).toEqual(["edited"]);
		expect(placements(oldOnly.db)).toEqual([placement]);
		deliver(oldOnly, NOTICES);
		expect(live(oldOnly)).toEqual([OLD]);
	});

	it("does not give a copy the placement of one in another Space", async () => {
		await refile(NEW);
		deliver(member, NEW);
		const [placement] = placements(member.db);
		expect(placement).toEqual(expect.any(String));
		await refile(OLD);
		deliver(oldOnly, OLD);

		besideStoredCopies(member.db, key, () => snapshot(member, OLD, { from: oldOnly, store }));

		expect(live(member)).toEqual([NEW, OLD]);
		expect(placements(member.db)).toEqual([placement, null]);
		// One copy in each Space is not several copies in either.
		expect(snapshot(member, OLD, { from: oldOnly, store })).toBeUndefined();
		expect(placements(member.db)).toEqual([placement, null]);
	});

	it("keeps the placement of a copy whose creator forgot it", async () => {
		const placement = await returned();
		creator.forget(memoryId);

		snapshot(oldOnly, OLD, { store });

		expect(live(oldOnly)).toEqual([]);
		expect(placements(oldOnly.db)).toEqual([placement]);
		deliver(oldOnly, NOTICES);
		expect(placements(oldOnly.db)).toEqual([placement]);
	});

	it("still replaces several copies when none has a placement", () => {
		repeatRow(oldOnly.db, key);
		expect(placements(oldOnly.db)).toEqual([null, null]);
		memberEdit();

		expect(snapshot(oldOnly, OLD, { from: member, store })).toBeUndefined();

		expect(titles(oldOnly)).toEqual(["edited"]);
	});
});

/** This device stores the memory twice, one of them with a placement, and it was edited since. */
async function unclearHere() {
	await returned();
	repeatRow(oldOnly.db, key);
	storePlacementId(oldOnly.db, 1, null);
	writeMemoryRevision(creator.db, { memoryId, changes: { title: "edited" } });
	memberEdit();
}
const senders: Array<[string, () => Pick<Peer, "id" | "db">]> = [
	["another member's", () => member],
	["the creator's", () => ({ id: CREATOR, db: creator.db })],
];
const OTHER = idFrom(CREATOR, 2);
/** The snapshot's own item, and one of a memory that isn't stored here. */
const withOther = (items: SyncMemorySnapshotItem[]) => [
	...items,
	...items.slice(0, 1).map((item) => ({ ...item, entity_id: OTHER })),
];
const cursors = (db: Db) =>
	db.prepare("SELECT last_applied_cursor FROM replication_cursors_v2 WHERE scope_id = ?").all(OLD);

describe.each(STORES)("a snapshot with a memory of unclear placement that %s", (_how, store) => {
	it.each(senders)(
		"leaves out only the memory with an unclear placement: %s",
		async (_whose, from) => {
			await unclearHere();
			const items = withOther(snapshotItems(oldOnly, OLD, from()));
			const before = copiesOf(oldOnly.db, key);
			expect(before).toHaveLength(2);

			expect(snapshot(oldOnly, OLD, { from: from(), store, items })).toBeUndefined();

			expect(copiesOf(oldOnly.db, key)).toEqual(before);
			expect(copiesOf(oldOnly.db, OTHER)).toMatchObject([{ active: 1 }]);
			expect(recordedRefusals(oldOnly.db)).toEqual([`content unclear_placement ${OLD}`]);
			expect(cursors(oldOnly.db)).toContainEqual({ last_applied_cursor: LATER_BASELINE });
		},
	);

	it.each(senders)("lists a deletion that it leaves out as one: %s", async (_whose, from) => {
		await unclearHere();
		creator.forget(memoryId);
		// Another member passes the creator's deletion on as it is.
		const items = snapshotItems(oldOnly, OLD, { id: CREATOR, db: creator.db });
		const before = copiesOf(oldOnly.db, key);

		expect(snapshot(oldOnly, OLD, { from: from(), store, items })).toBeUndefined();

		expect(copiesOf(oldOnly.db, key)).toEqual(before);
		expect(recordedRefusals(oldOnly.db)).toEqual([`deletion unclear_placement ${OLD}`]);
	});

	it.each([
		["a text and the creator's deletion", "content"],
		["the creator's deletion twice", "deletion"],
	])("leaves out and lists both items when it names the memory twice: %s", async (_what, first) => {
		await unclearHere();
		const from = { id: CREATOR, db: creator.db };
		const [text] = snapshotItems(oldOnly, OLD, from);
		creator.forget(memoryId);
		const [deletion] = snapshotItems(oldOnly, OLD, from);
		const earlier = { ...deletion, clock_rev: text.clock_rev };
		const items = [first === "content" ? text : earlier, deletion];
		const before = copiesOf(oldOnly.db, key);

		expect(snapshot(oldOnly, OLD, { store, items })).toBeUndefined();

		expect(copiesOf(oldOnly.db, key)).toEqual(before);
		expect(recordedRefusals(oldOnly.db).sort()).toEqual([
			`${first} unclear_placement ${OLD}`,
			`deletion unclear_placement ${OLD}`,
		]);
	});

	it("lists every item of a memory that it leaves out", async () => {
		await returned();
		repeatRow(oldOnly.db, key);
		for (const id of [1, 2]) storePlacementId(oldOnly.db, id, null);
		const [named] = snapshotItems(oldOnly, OLD, { id: CREATOR, db: creator.db });
		// Only the creator's version names a placement.
		const items = [{ ...named, clock_device_id: MEMBER, clock_rev: named.clock_rev + 1 }, named];
		const before = copiesOf(oldOnly.db, key);

		expect(snapshot(oldOnly, OLD, { store, items })).toBeUndefined();

		expect(copiesOf(oldOnly.db, key)).toEqual(before);
		expect(recordedRefusals(oldOnly.db)).toEqual([
			`content unclear_placement ${OLD}`,
			`content unclear_placement ${OLD}`,
		]);
	});

	it("lets a later deletion through once one copy is left", async () => {
		await unclearHere();
		snapshot(oldOnly, OLD, { store });
		oldOnly.db.prepare("DELETE FROM memory_items WHERE id = 1").run();
		creator.forget(memoryId);

		apply(oldOnly, page(oldOnly, OLD));

		expect(live(oldOnly)).toEqual([]);
		expect(recordedRefusals(oldOnly.db)).toEqual([]);
	});

	it("lists the memory once, however often the same snapshot arrives", async () => {
		await unclearHere();
		for (let times = 0; times < 3; times++) snapshot(oldOnly, OLD, { store });
		expect(recordedRefusals(oldOnly.db)).toEqual([`content unclear_placement ${OLD}`]);
	});

	it("is no longer listed once only one copy is left and the memory arrives", async () => {
		await unclearHere();
		snapshot(oldOnly, OLD, { store });
		oldOnly.db.prepare("DELETE FROM memory_items WHERE id = 1").run();
		snapshot(oldOnly, OLD, { store });
		expect(titles(oldOnly)).toEqual(["edited"]);
		expect(recordedRefusals(oldOnly.db)).toEqual([]);
	});

	it.each<[string, (db: Db) => void]>([
		["the list can't be written", breakRecord],
		["the list has no room", fillRecord],
	])("is refused whole when %s", async (_what, prevent) => {
		await unclearHere();
		prevent(oldOnly.db);
		const before = stored(oldOnly.db);
		const items = withOther(snapshotItems(oldOnly, OLD, { id: CREATOR, db: creator.db }));

		expect(snapshot(oldOnly, OLD, { store, items })).toBe(COPY_UNCLEAR_ERROR);

		expect(stored(oldOnly.db)).toEqual(before);
		expect(recordedRefusals(oldOnly.db)).not.toContain(`content unclear_placement ${OLD}`);
	});
});

describe("a snapshot that names a memory twice", () => {
	const twice = ([item]: [SyncMemorySnapshotItem]): [
		SyncMemorySnapshotItem,
		SyncMemorySnapshotItem,
	] => [item, { ...withPayload(item, { title: "later" }), clock_rev: item.clock_rev + 1 }];

	it("leaves out only that memory when the stored copy has a placement", async () => {
		await refile(NEW);
		await refile(OLD);
		for (const peer of [member, oldOnly]) deliver(peer, OLD);
		const items = twice(snapshotItems(oldOnly, OLD, member));
		const before = copiesOf(oldOnly.db, key);

		expect(snapshot(oldOnly, OLD, { from: member, items })).toBeUndefined();

		expect(copiesOf(oldOnly.db, key)).toEqual(before);
		expect(recordedRefusals(oldOnly.db)).toEqual([
			`content unclear_placement ${OLD}`,
			`content unclear_placement ${OLD}`,
		]);
	});

	it("leaves out only that memory when the creator names a placement and none is stored", async () => {
		await refile(NEW);
		await refile(OLD);
		const items = twice(snapshotItems(oldOnly, OLD, { id: CREATOR, db: creator.db }));
		const before = copiesOf(oldOnly.db, key);

		expect(snapshot(oldOnly, OLD, { items })).toBeUndefined();

		expect(copiesOf(oldOnly.db, key)).toEqual(before);
		expect(recordedRefusals(oldOnly.db)).toEqual([
			`content unclear_placement ${OLD}`,
			`content unclear_placement ${OLD}`,
		]);
	});

	it("leaves out the creator's deletion together with a text of the same memory", async () => {
		await refile(NEW);
		await refile(OLD);
		deliver(oldOnly, OLD);
		const from = { id: CREATOR, db: creator.db };
		const text = snapshotItems(oldOnly, OLD, from);
		creator.forget(memoryId);
		const items = [...text, ...snapshotItems(oldOnly, OLD, from)];
		const before = copiesOf(oldOnly.db, key);

		expect(snapshot(oldOnly, OLD, { items })).toBeUndefined();

		expect(copiesOf(oldOnly.db, key)).toEqual(before);
		expect(recordedRefusals(oldOnly.db).sort()).toEqual([
			`content unclear_placement ${OLD}`,
			`deletion unclear_placement ${OLD}`,
		]);
	});

	it("is applied when no placement is involved", () => {
		const items = twice(snapshotItems(oldOnly, OLD, member)).map(withMadeUpId);

		expect(snapshot(oldOnly, OLD, { from: member, items })).toBeUndefined();

		expect(placements(oldOnly.db)).toEqual([null, null]);
	});

	it("merges one item after the other, and the last copy keeps the placement", async () => {
		await refile(NEW);
		await refile(OLD);
		for (const peer of [member, oldOnly]) deliver(peer, OLD);
		const [placement] = placements(oldOnly.db);
		memberEdit();
		const items = twice(snapshotItems(oldOnly, OLD, member));

		snapshot(oldOnly, OLD, { from: member, store: mergeBootstrapSnapshot, items });

		expect(oldOnly.db.prepare("SELECT title FROM memory_items").pluck().all()).toEqual(["later"]);
		expect(placements(oldOnly.db)).toEqual([placement]);
	});

	it("merges no placement past the creator's version that names none", async () => {
		await refile(NEW);
		await refile(OLD);
		deliver(oldOnly, OLD);
		storePlacementId(creator.db, memoryId, null);
		writeMemoryRevision(creator.db, { memoryId, changes: { title: "edited" } });
		const [first, second] = twice(snapshotItems(oldOnly, OLD, { id: CREATOR, db: creator.db }));
		const items = [first, { ...second, clock_device_id: MEMBER }];

		snapshot(oldOnly, OLD, { store: mergeBootstrapSnapshot, items });

		expect(oldOnly.db.prepare("SELECT title FROM memory_items").pluck().all()).toEqual(["later"]);
		expect(placements(oldOnly.db)).toEqual([null]);
	});
});

/** An earlier version moved the old Space's Project here, and no coordinator records its Space. */
function followEarlierMove({ db }: Peer) {
	recordProjectBoundaryMigration(db, {
		boundaryScopeId: NEW,
		sourceScopeId: OLD,
		state: "committed",
		generation: 1,
	});
	writeFileSync(join(dir, "config.json"), "{}");
}

it("keeps one copy with its placement when the same version names another origin", async () => {
	// Arrange: the key names the creator, so an earlier move doesn't make it another memory.
	await refile(NEW);
	await refile(OLD);
	for (const peer of [member, oldOnly]) deliver(peer, OLD);
	const [placement] = placements(oldOnly.db);
	const [item] = snapshotItems(oldOnly, OLD, member);
	followEarlierMove(oldOnly);

	const items = [withPayload(item, { origin_device_id: MEMBER })];
	snapshot(oldOnly, OLD, { from: member, items });

	expect(placement).toBeTruthy();
	expect(placements(oldOnly.db)).toEqual([placement]);
});

describe("a device that files the old Space's copies in the new one", () => {
	let ops: ReplicationOp[];
	let items: SyncMemorySnapshotItem[];

	beforeEach(async () => {
		await refile(NEW);
		deliver(member, NEW);
		await refile(OLD);
		ops = page(member, OLD).filter((op) => placementNamedBy(op));
		items = snapshotItems(member, OLD, { id: CREATOR, db: creator.db });
		followEarlierMove(member);
	});

	it.each([
		["stream", () => apply(member, ops)],
		["snapshot", () => snapshot(member, OLD, { store: mergeBootstrapSnapshot, items })],
	])("does not give one the placement it had there, from the creator's %s", (_what, arrive) => {
		const [returned] = placements(creator.db);
		expect([...ops, ...items].map(({ payload_json: json }) => json).join()).toContain(returned);

		arrive();

		expect(live(member)).toEqual([NEW]);
		const rev = creator.db.prepare("SELECT rev FROM memory_items").pluck().get();
		expect(member.db.prepare("SELECT rev FROM memory_items").pluck().all()).toEqual([rev]);
		expect(placements(member.db)).not.toEqual([returned]);
	});
});
