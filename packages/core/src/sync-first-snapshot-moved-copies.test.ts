import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toJson } from "./db.js";
import { confirmedOwnSender, newId } from "./memory-author-test-fixtures.js";
import { memoryWrittenHere } from "./memory-copy-provenance.js";
import { recordOwnMemoryScopeMove } from "./project-scope-settings.js";
import { confirmTestProjectSpaces } from "./project-space-test-fixtures.js";
import { runReplicationBackfillSlice } from "./replication-backfill.js";
import {
	recordTestLocalIdentity,
	refreshTestScopeRows,
} from "./scope-membership-cache-test-fixtures.js";
import { applyBootstrapSnapshot } from "./sync-bootstrap.js";
import {
	applyReplicationOps,
	filterReplicationOpsForSync,
	loadMemorySnapshotPageForPeer,
	recordReplicationOp,
	setSyncResetState,
} from "./sync-replication.js";
import { initTestSchema, pairedSender, pairedSnapshotSender } from "./test-utils.js";
import type { ReplicationOp, SyncResetRequired } from "./types.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("./coordinator-settings.js", () => ({ coordinatorGap: () => null }));

/*
 * codemem-2wx42: a device that has never synced bootstraps from a peer that is not the author of
 * memories which have since moved from one Space to another. These tests trace where the fresh
 * device's copies end up, and whether a copy left in the older Space reaches that Space's members.
 */

type Db = InstanceType<typeof Database>;

const COORDINATOR = "https://coordinator.example.test";
const GROUP = "group-1";
const AUTHOR = "dev-author";
const CARRIER = "dev-carrier";
const FRESH = "dev-fresh";
const OLD_ONLY = "dev-old-only";
const DEVICES = [AUTHOR, CARRIER, FRESH, OLD_ONLY];
const OLD = "space-old";
const NEW = "space-new";
const PROJECT = "garden";
const KEY = newId(AUTHOR);
const WRITTEN = "2026-12-01T10:00:00.000Z";
const MOVED = "2026-12-02T10:00:00.000Z";
const BASELINE = "2026-12-01T00:00:00Z|baseline-op";

/** Who the coordinator lists in each Space. The device that only knows OLD is not in NEW. */
const MEMBERS: Record<string, string[]> = {
	[OLD]: [AUTHOR, CARRIER, FRESH, OLD_ONLY],
	[NEW]: [AUTHOR, CARRIER, FRESH],
};

let dir: string;
const open: Db[] = [];

function useConfig(config: Record<string, unknown>) {
	const path = join(dir, `config-${open.length}-${Math.random().toString(16).slice(2)}.json`);
	writeFileSync(path, JSON.stringify(config));
	vi.stubEnv("CODEMEM_CONFIG", path);
}

/** One person has all the devices and confirmed each on the others, so the carrier may forward. */
async function device(deviceId: string, members = MEMBERS): Promise<Db> {
	const db = new Database(":memory:");
	open.push(db);
	initTestSchema(db);
	recordTestLocalIdentity(db, deviceId);
	for (const peer of DEVICES)
		if (peer !== deviceId) confirmedOwnSender({ db, actorId: "local:person" }, peer);
	for (const scopeId of [OLD, NEW]) {
		db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, coordinator_id,
			group_id, membership_epoch, status, created_at, updated_at)
			VALUES (?, ?, 'team', 'coordinator', 'coordinator-1', ?, 1, 'active', ?, ?)`).run(
			scopeId,
			scopeId,
			GROUP,
			WRITTEN,
			WRITTEN,
		);
		for (const member of members[scopeId] ?? [])
			db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch,
				updated_at) VALUES (?, ?, 'member', 'active', 1, ?)`).run(scopeId, member, WRITTEN);
		setSyncResetState(
			db,
			{ generation: 1, snapshot_id: "snap-1", baseline_cursor: BASELINE },
			scopeId,
		);
	}
	await refreshTestScopeRows(db, {}, { keysDir: join(dir, `keys-${deviceId}`) });
	return db;
}

/** The author writes the memory in OLD and records the op it sends. */
function authorWrites(author: Db): number {
	const session = Number(
		author
			.prepare(`INSERT INTO sessions(started_at, cwd, project, user, tool_version)
				VALUES (?, '', ?, 'user', 'test')`)
			.run(WRITTEN, PROJECT).lastInsertRowid,
	);
	const memoryId = Number(
		author
			.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
				import_key, rev, active, visibility, workspace_id, workspace_kind, scope_id, origin_device_id,
				project, metadata_json)
				VALUES (?, 'discovery', 'garden note', 'body', ?, ?, ?, 1, 1, 'shared', ?, 'shared', ?, ?, ?, ?)`)
			.run(
				session,
				WRITTEN,
				WRITTEN,
				KEY,
				OLD,
				OLD,
				AUTHOR,
				PROJECT,
				toJson({ clock_device_id: AUTHOR }),
			).lastInsertRowid,
	);
	recordReplicationOp(author, { memoryId, opType: "upsert", deviceId: AUTHOR, createdAt: WRITTEN });
	return memoryId;
}

/** The author refiles its memory from OLD to NEW, as a Project record change does. */
function authorMoves(author: Db, memoryId: number) {
	author.transaction(() => {
		const row = author
			.prepare("SELECT id, import_key, rev, metadata_json FROM memory_items WHERE id = ?")
			.get(memoryId) as { id: number; import_key: string; rev: number; metadata_json: string };
		recordOwnMemoryScopeMove(author, row, {
			deviceId: AUTHOR,
			oldScopeId: OLD,
			newScopeId: NEW,
			now: MOVED,
			reason: {
				key: "last_project_space_refile",
				value: { project: PROJECT, old_scope_id: OLD, new_scope_id: NEW, updated_at: MOVED },
			},
		});
	})();
}

/** The ops a device wrote, in stream order, as its `/v1/ops` author stream serves them. */
function ownOps(db: Db, deviceId: string): ReplicationOp[] {
	return db
		.prepare("SELECT * FROM replication_ops WHERE device_id = ? ORDER BY created_at, op_id")
		.all(deviceId) as ReplicationOp[];
}

function authorOps(author: Db): ReplicationOp[] {
	return ownOps(author, AUTHOR);
}

function sendTo(sender: Db, ops: ReplicationOp[], senderId: string, receiverId: string) {
	const [allowed] = filterReplicationOpsForSync(sender, ops, receiverId, {
		localDeviceId: senderId,
	});
	return allowed;
}

function receive(receiver: Db, ops: ReplicationOp[], receiverId: string, senderId: string) {
	return applyReplicationOps(receiver, ops, receiverId, undefined, {
		...pairedSender(receiver, senderId),
		inboundScopeValidation: { peerDeviceId: senderId, enabled: true },
	});
}

function resetInfo(scopeId: string): SyncResetRequired {
	return {
		reset_required: true,
		reason: "generation_mismatch",
		generation: 1,
		snapshot_id: "snap-1",
		baseline_cursor: BASELINE,
		retained_floor_cursor: null,
		scope_id: scopeId,
	};
}

/** A first snapshot exchange for one Space: `receiver` bootstraps from `server`'s copies. */
function bootstrapFrom(
	server: Db,
	serverId: string,
	receiver: Db,
	receiverId: string,
	scopeId: string,
) {
	const page = loadMemorySnapshotPageForPeer(server, {
		peerDeviceId: receiverId,
		localDeviceId: serverId,
		scopeId,
		generation: 1,
		snapshotId: "snap-1",
		baselineCursor: BASELINE,
		limit: 100,
	});
	const sender = pairedSnapshotSender(receiver, receiverId, serverId);
	applyBootstrapSnapshot(receiver, serverId, page.items, resetInfo(scopeId), undefined, sender);
	return page.items;
}

function copies(db: Db) {
	return db
		.prepare(
			`SELECT scope_id, active, origin_device_id FROM memory_items WHERE import_key = ?
			 ORDER BY scope_id`,
		)
		.all(KEY) as Array<{ scope_id: string; active: number; origin_device_id: string }>;
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "codemem-first-snapshot-moved-"));
});

afterEach(() => {
	vi.unstubAllEnvs();
	for (const db of open.splice(0)) db.close();
	rmSync(dir, { recursive: true, force: true });
});

/** The live copies a device holds, by Space. */
function liveScopes(db: Db): string[] {
	return copies(db)
		.filter((copy) => copy.active === 1)
		.map((copy) => copy.scope_id);
}

/** Every device in the scenario, each knowing the same Space memberships. */
async function devices() {
	return {
		author: await device(AUTHOR),
		carrier: await device(CARRIER),
		fresh: await device(FRESH),
		oldOnly: await device(OLD_ONLY),
	};
}

type Devices = Awaited<ReturnType<typeof devices>>;

/** The author writes in OLD, the carrier receives it, and the author then moves it to NEW. */
function writeReceiveAndMove({ author, carrier }: Devices): void {
	const memoryId = authorWrites(author);
	receive(carrier, sendTo(author, authorOps(author), AUTHOR, CARRIER), CARRIER, AUTHOR);
	authorMoves(author, memoryId);
}

/** The carrier follows the move from the author's op stream, delete and all. */
function carrierFollowsMove({ author, carrier }: Devices): void {
	receive(carrier, sendTo(author, authorOps(author), AUTHOR, CARRIER), CARRIER, AUTHOR);
}

/**
 * The carrier picks up the moved memory from the author's NEW snapshot before the author's OLD
 * delete reaches it, so it holds a live copy in each Space for a while.
 */
function carrierMissesRetirement({ author, carrier }: Devices): void {
	bootstrapFrom(author, AUTHOR, carrier, CARRIER, NEW);
}

/** The fresh device's first exchange is with the carrier, for both Spaces. */
function freshBootstrapsFromCarrier({ carrier, fresh }: Devices, order = [OLD, NEW]): void {
	for (const scopeId of order) bootstrapFrom(carrier, CARRIER, fresh, FRESH, scopeId);
}

/** The author edits the moved memory in NEW and records the op it sends. */
function authorEditsInNew(author: Db): void {
	const id = Number(
		author.prepare("SELECT id FROM memory_items WHERE import_key = ?").pluck().get(KEY),
	);
	author
		.prepare(
			"UPDATE memory_items SET title = 'edited in new', rev = rev + 1, updated_at = ? WHERE id = ?",
		)
		.run("2026-12-03T10:00:00.000Z", id);
	recordReplicationOp(author, {
		memoryId: id,
		opType: "upsert",
		deviceId: AUTHOR,
		createdAt: "2026-12-03T10:00:00.000Z",
	});
}

/** The coordinator stops listing the author in OLD, and the fresh device's refresh records it. */
async function authorLeavesOldOn(db: Db, deviceId: string): Promise<void> {
	db.prepare("DELETE FROM scope_memberships WHERE scope_id = ? AND device_id = ?").run(OLD, AUTHOR);
	await refreshTestScopeRows(db, {}, { keysDir: join(dir, `keys-${deviceId}`) });
}

describe("a first snapshot exchange with a carrier that is not the author (codemem-2wx42)", () => {
	it("gives the fresh device the moved memory only in NEW when the carrier followed the move", async () => {
		// Arrange
		const all = await devices();
		writeReceiveAndMove(all);
		carrierFollowsMove(all);

		// Act
		freshBootstrapsFromCarrier(all);

		// Assert
		expect(liveScopes(all.fresh)).toEqual([NEW]);
	});

	it.each([
		{ order: [OLD, NEW], name: "OLD first" },
		{ order: [NEW, OLD], name: "NEW first" },
	])(
		"does not recreate the moved memory in OLD from a carrier's leftover copy ($name)",
		async ({ order }) => {
			// Arrange
			const all = await devices();
			writeReceiveAndMove(all);
			carrierMissesRetirement(all);
			expect(liveScopes(all.carrier)).toEqual([NEW, OLD]);

			// Act
			freshBootstrapsFromCarrier(all, order);

			// Assert: the NEW copy is newer and records that it left OLD.
			expect(liveScopes(all.fresh)).toEqual([NEW]);
		},
	);

	it("leaves no OLD copy on the fresh device once the carrier retires its own", async () => {
		// Arrange
		const all = await devices();
		writeReceiveAndMove(all);
		carrierMissesRetirement(all);
		freshBootstrapsFromCarrier(all);
		carrierFollowsMove(all);
		expect(liveScopes(all.carrier)).toEqual([NEW]);

		// Act: the fresh device's next exchange with the carrier is an incremental pull, and the
		// carrier's op stream carries only the carrier's own writes.
		receive(
			all.fresh,
			sendTo(all.carrier, ownOps(all.carrier, CARRIER), CARRIER, FRESH),
			FRESH,
			CARRIER,
		);

		// Assert
		expect(liveScopes(all.fresh)).toEqual([NEW]);
	});

	it("does not take the moved memory into OLD when Project records put it in NEW", async () => {
		// Arrange
		const all = await devices();
		writeReceiveAndMove(all);
		carrierMissesRetirement(all);
		useConfig({ sync_coordinator_url: COORDINATOR, sync_coordinator_group: GROUP });
		for (const db of [all.carrier, all.fresh])
			await confirmTestProjectSpaces(db, {
				coordinatorUrl: COORDINATOR,
				groupId: GROUP,
				records: { [PROJECT]: NEW },
			});

		// Act
		const served = bootstrapFrom(all.carrier, CARRIER, all.fresh, FRESH, OLD);
		bootstrapFrom(all.carrier, CARRIER, all.fresh, FRESH, NEW);

		// Assert
		expect(served).toEqual([]);
		expect(liveScopes(all.fresh)).toEqual([NEW]);
	});
});

describe("the fresh device's leftover OLD copy and OLD's other members (codemem-2wx42)", () => {
	/**
	 * The fresh device takes OLD from the carrier before the move, while the memory is still in
	 * OLD, and NEW after the carrier picked up the moved copy without the OLD delete. A carrier
	 * no longer serves its leftover OLD copy, so this is how a fresh device still ends up with one.
	 */
	async function freshWithLeftover() {
		const all = await devices();
		const memoryId = authorWrites(all.author);
		receive(
			all.carrier,
			sendTo(all.author, authorOps(all.author), AUTHOR, CARRIER),
			CARRIER,
			AUTHOR,
		);
		bootstrapFrom(all.carrier, CARRIER, all.fresh, FRESH, OLD);
		authorMoves(all.author, memoryId);
		carrierMissesRetirement(all);
		bootstrapFrom(all.carrier, CARRIER, all.fresh, FRESH, NEW);
		expect(liveScopes(all.fresh)).toEqual([NEW, OLD]);
		return all;
	}

	it("counts none of the fresh device's copies of the memory as written there", async () => {
		// Arrange
		const { fresh } = await freshWithLeftover();
		const ids = fresh
			.prepare("SELECT id FROM memory_items WHERE import_key = ?")
			.pluck()
			.all(KEY) as number[];

		// Act
		const writtenHere = ids.map((id) => memoryWrittenHere(fresh, id, FRESH));

		// Assert
		expect(writtenHere).toEqual([false, false]);
	});

	it("puts no op for the memory in the fresh device's own op stream, backfill included", async () => {
		// Arrange
		const { fresh } = await freshWithLeftover();

		// Act
		runReplicationBackfillSlice(fresh, { warn: () => {} });
		const ownStream = ownOps(fresh, FRESH).filter((op) => op.entity_id === KEY);

		// Assert
		expect(ownStream).toEqual([]);
	});

	it("does not serve the moved memory to an OLD-only member's first snapshot", async () => {
		// Arrange
		const all = await freshWithLeftover();

		// Act
		const served = bootstrapFrom(all.fresh, FRESH, all.oldOnly, OLD_ONLY, OLD);

		// Assert: the member of OLD alone must not receive a memory that moved out of OLD.
		expect(served.map((item) => item.entity_id)).not.toContain(KEY);
		expect(liveScopes(all.oldOnly)).toEqual([]);
	});

	it("serves nothing of the memory to an OLD-only member when the fresh device has no leftover", async () => {
		// Arrange
		const all = await devices();
		writeReceiveAndMove(all);
		carrierFollowsMove(all);
		freshBootstrapsFromCarrier(all);

		// Act
		const served = bootstrapFrom(all.fresh, FRESH, all.oldOnly, OLD_ONLY, OLD);

		// Assert
		expect(served).toEqual([]);
		expect(liveScopes(all.oldOnly)).toEqual([]);
	});
});

describe("which leftover OLD copies a carrier still serves (codemem-2wx42)", () => {
	async function carrierWithLeftover() {
		const all = await devices();
		writeReceiveAndMove(all);
		carrierMissesRetirement(all);
		return all;
	}

	function servedKeys(server: Db, serverId: string, scopeId: string): string[] {
		return loadMemorySnapshotPageForPeer(server, {
			peerDeviceId: FRESH,
			localDeviceId: serverId,
			scopeId,
			generation: 1,
			snapshotId: "snap-1",
			baselineCursor: BASELINE,
			limit: 100,
		}).items.map((item) => item.entity_id);
	}

	function editCopy(db: Db, scopeId: string, sql: string, ...params: unknown[]) {
		db.prepare(`UPDATE memory_items SET ${sql} WHERE import_key = ? AND scope_id = ?`).run(
			...params,
			KEY,
			scopeId,
		);
	}

	it("serves the OLD copy when the copy in NEW records no move out of OLD", async () => {
		// Arrange
		const { carrier } = await carrierWithLeftover();
		editCopy(carrier, NEW, "metadata_json = ?", toJson({ clock_device_id: AUTHOR }));

		// Act
		const served = servedKeys(carrier, CARRIER, OLD);

		// Assert
		expect(served).toEqual([KEY]);
	});

	it("serves the OLD copy when it is newer than the copy that moved out of OLD", async () => {
		// Arrange
		const { carrier } = await carrierWithLeftover();
		editCopy(carrier, OLD, "rev = 9, updated_at = ?", "2026-12-04T10:00:00.000Z");

		// Act
		const served = servedKeys(carrier, CARRIER, OLD);

		// Assert
		expect(served).toEqual([KEY]);
	});

	it("serves the OLD copy when the copy that moved out of OLD has another author", async () => {
		// Arrange
		const { carrier } = await carrierWithLeftover();
		editCopy(carrier, NEW, "origin_device_id = ?", OLD_ONLY);

		// Act
		const served = servedKeys(carrier, CARRIER, OLD);

		// Assert
		expect(served).toEqual([KEY]);
	});

	it("does not serve the OLD copy after the moved copy is deleted in NEW", async () => {
		// Arrange: the author's deletion in NEW reaches the carrier, its OLD deletion doesn't.
		const { carrier } = await carrierWithLeftover();
		editCopy(
			carrier,
			NEW,
			"active = 0, deleted_at = ?, rev = rev + 1, updated_at = ?",
			"2026-12-04T10:00:00.000Z",
			"2026-12-04T10:00:00.000Z",
		);
		expect(liveScopes(carrier)).toEqual([OLD]);

		// Act
		const served = servedKeys(carrier, CARRIER, OLD);

		// Assert
		expect(served).toEqual([]);
	});

	it("still serves the moved copy in NEW", async () => {
		// Arrange
		const { carrier } = await carrierWithLeftover();

		// Act
		const served = servedKeys(carrier, CARRIER, NEW);

		// Assert
		expect(served).toEqual([KEY]);
	});
});

describe("the author's later edits after it leaves OLD (codemem-2wx42)", () => {
	it("applies the author's NEW edit on a fresh device that followed the move", async () => {
		// Arrange
		const all = await devices();
		writeReceiveAndMove(all);
		carrierFollowsMove(all);
		freshBootstrapsFromCarrier(all);
		await authorLeavesOldOn(all.fresh, FRESH);
		authorEditsInNew(all.author);
		const edit = authorOps(all.author).slice(-1);

		// Act
		const result = receive(all.fresh, edit, FRESH, AUTHOR);

		// Assert
		expect(result).toMatchObject({ applied: 1, rejected: 0, rejections: [] });
	});

	it("does not refuse the author's NEW edit because of a leftover OLD copy", async () => {
		// Arrange
		const all = await devices();
		writeReceiveAndMove(all);
		carrierMissesRetirement(all);
		freshBootstrapsFromCarrier(all);
		await authorLeavesOldOn(all.fresh, FRESH);
		authorEditsInNew(all.author);
		const edit = authorOps(all.author).slice(-1);

		// Act
		const result = receive(all.fresh, edit, FRESH, AUTHOR);

		// Assert
		expect(result.rejections).toEqual([]);
		expect(result).toMatchObject({ applied: 1, rejected: 0 });
	});
});
