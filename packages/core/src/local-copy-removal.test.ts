import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { seedEarlierProjectMapping } from "./earlier-project-mapping-test-fixtures.js";
import { exportMemories, importMemories } from "./export-import.js";
import {
	canRemoveLocalCopy,
	prepareLocalCopyRemoval,
	removeLocalCopy,
} from "./local-copy-removal.js";
import { deactivateLowSignalMemories } from "./maintenance/low-signal.js";
import { copyRemovedHere, recordCopyRemovedHere } from "./memory-copy-provenance.js";
import { runReplicationBackfillSlice } from "./replication-backfill.js";
import { requestReplicationBackfillRecheck } from "./replication-backfill-state.js";
import { backfillScopeIds, ensureScopeBackfillScopes } from "./scope-backfill.js";
import {
	recordTestLocalIdentity,
	refreshTestScopeRows,
} from "./scope-membership-cache-test-fixtures.js";
import { MemoryStore } from "./store.js";
import { besideStoredCopies } from "./stored-copies-test-fixtures.js";
import { applyBootstrapSnapshot, mergeBootstrapSnapshot } from "./sync-bootstrap.js";
import { setSyncDaemonPhase } from "./sync-daemon.js";
import { syncPassPreflight } from "./sync-pass.js";
import {
	applyReplicationOps,
	backfillReplicationOps,
	diagnoseStalePeerReceivedRows,
	filterReplicationOpsForSyncWithStatus,
	getSyncResetState,
	hasUnsyncedSharedMemoryChanges,
	loadMemorySnapshotPageForPeer,
	pruneReplicationOps,
	reconcileStalePeerReceivedRows,
} from "./sync-replication.js";
import { GROUP_ID, insertScope } from "./team-recovery-test-fixtures.js";
import { insertTestPeer, pairedSender, pairedSnapshotSender } from "./test-utils.js";
import type { ReplicationOp, SyncMemorySnapshotItem, SyncResetRequired } from "./types.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("./coordinator-settings.js", () => ({ coordinatorGap: () => null }));

/*
 * Someone else's memory from before Spaces can be removed from this device only. Nothing about
 * that may leave the device, and nothing old may bring the copy back.
 */

const NOW = "2026-01-01T00:00:00.000Z";
const LATER = "2026-01-02T00:00:00.000Z";
const LOCAL = "device-local";
const AUTHOR = "device-author";
const OTHER_PEER = "device-other";
const REVIEW = "legacy-shared-review";
const SPACE = "space-a";
const REMOTE = "https://git.example.invalid/exampleco/api.git";

let directory: string;
let store: MemoryStore;
let sessionId: number;

const databasePath = () => join(directory, "mem.sqlite");

function open() {
	store = new MemoryStore(databasePath(), {
		runtimeSigningKey: { deviceId: LOCAL, publicKey: CANONICAL_PUBLIC_KEY },
	});
}

function restart() {
	store.close();
	open();
}

beforeEach(async () => {
	vi.stubEnv("CODEMEM_DEVICE_ID", LOCAL);
	vi.stubEnv("CODEMEM_ACTOR_ID", "person-local");
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	directory = mkdtempSync(join(tmpdir(), "codemem-local-removal-"));
	open();
	recordTestLocalIdentity(store.db, LOCAL);
	for (const peer of [AUTHOR, OTHER_PEER]) insertTestPeer(store.db, peer);
	ensureScopeBackfillScopes(store.db, NOW);
	insertScope(store.db, SPACE, GROUP_ID);
	for (const device of [LOCAL, AUTHOR, OTHER_PEER])
		store.db
			.prepare(
				`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch, updated_at)
				 VALUES (?, ?, 'member', 'active', 1, ?)`,
			)
			.run(SPACE, device, NOW);
	await refreshTestScopeRows(store.db);
	sessionId = store.startSession({ cwd: "/workspace/api", project: "api", gitRemote: REMOTE });
});

afterEach(() => {
	store.close();
	rmSync(directory, { recursive: true, force: true });
	vi.unstubAllEnvs();
});

type Fields = Record<string, string | number | null>;

/** A copy this device received from its author. Its title and import key are its label. */
function receive(label: string, scopeId: string | null, fields: Fields = {}): number {
	const row: Fields = {
		session_id: sessionId,
		kind: "discovery",
		title: label,
		body_text: `${label} body`,
		created_at: NOW,
		updated_at: NOW,
		import_key: label,
		origin_device_id: AUTHOR,
		actor_id: "person-author",
		visibility: "shared",
		metadata_json: JSON.stringify({ clock_device_id: AUTHOR }),
		rev: 1,
		active: 1,
		project: "api",
		scope_id: scopeId,
		...fields,
	};
	const columns = Object.keys(row);
	return Number(
		store.db
			.prepare(
				`INSERT INTO memory_items(${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
			)
			.run(...Object.values(row)).lastInsertRowid,
	);
}

const rowOf = (id: number) =>
	store.db.prepare("SELECT * FROM memory_items WHERE id = ?").get(id) as Fields;
const idOf = (label: string) =>
	store.db.prepare("SELECT id FROM memory_items WHERE title = ?").pluck().get(label) as number;
const isActive = (id: number) => rowOf(id).active === 1 && rowOf(id).deleted_at === null;
const listed = () => store.recent(50).map((memory) => memory.title);
const ops = () =>
	store.db.prepare("SELECT * FROM replication_ops ORDER BY rowid").all() as ReplicationOp[];
const opsOf = (label: string) => ops().filter((op) => op.entity_id === label);
const opTypes = (label: string) => opsOf(label).map((op) => op.op_type);

/** Everything a refused or repeated request must leave alone. */
function everything() {
	return [
		"memory_items",
		"memory_copy_identities",
		"replication_ops",
		"replication_op_copies",
		"memory_tombstones",
	].map((table) => store.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
}

function confirm(id: number): string {
	const prepared = prepareLocalCopyRemoval(store, id);
	if (prepared.status !== "ready") throw new Error(`not ready: ${prepared.status}`);
	return prepared.confirmation;
}

function remove(id: number): string {
	const confirmation = confirm(id);
	expect(removeLocalCopy(store, id, confirmation)).toEqual({ status: "removed" });
	return confirmation;
}

const sync = () => syncPassPreflight(store.db, { maxRuntimeMs: 60_000 });

function mapProjectToSpace() {
	seedEarlierProjectMapping(store.db, {
		workspaceIdentity: REMOTE,
		projectPattern: REMOTE,
		scopeId: SPACE,
	});
}

describe("a copy another person shared before Spaces", () => {
	it.each<{ copy: string; scopeId: string | null; fields?: Fields; mapped?: boolean }>([
		{ copy: "filed in the review", scopeId: REVIEW },
		{ copy: "not sorted yet", scopeId: null },
		{ copy: "with an empty scope", scopeId: "" },
		{ copy: "without a visibility", scopeId: null, fields: { visibility: null } },
		{
			copy: "in the old shared workspace",
			scopeId: null,
			fields: { workspace_id: "shared:default" },
		},
		{
			copy: "that names no author",
			scopeId: REVIEW,
			fields: { actor_id: null, origin_device_id: null },
		},
		{ copy: "without an import key", scopeId: null, fields: { import_key: null } },
		{ copy: "without a revision", scopeId: REVIEW, fields: { rev: null } },
		{ copy: "whose Project has a Space here", scopeId: null, mapped: true },
	])("$copy leaves active results and changes nowhere else", ({ scopeId, fields, mapped }) => {
		if (mapped) mapProjectToSpace();
		const id = receive("alpha", scopeId, fields);
		receive("beta", REVIEW);
		const before = rowOf(id);
		expect(store.forgetForUser(id)).toBe(false);
		expect(canRemoveLocalCopy(store, id)).toBe(true);

		remove(id);

		const { active, deleted_at, ...kept } = rowOf(id);
		expect(active).toBe(0);
		expect(deleted_at).toEqual(expect.any(String));
		expect({ ...kept, active: 1, deleted_at: null }).toEqual(before);
		expect(ops()).toEqual([]);
		expect(store.db.prepare("SELECT * FROM memory_tombstones").all()).toEqual([]);
		expect(listed()).toEqual(["beta"]);
		expect(canRemoveLocalCopy(store, id)).toBe(false);
	});

	it.each<{ copy: string; scopeId: string | null; fields: Fields }>([
		{ copy: "this person's own", scopeId: REVIEW, fields: { actor_id: "person-local" } },
		{ copy: "from this device", scopeId: REVIEW, fields: { origin_device_id: LOCAL } },
		{ copy: "a private one", scopeId: REVIEW, fields: { visibility: "private" } },
		{ copy: "a personal one", scopeId: null, fields: { workspace_kind: "personal" } },
		{ copy: "in a Space", scopeId: SPACE, fields: {} },
		{ copy: "Local only", scopeId: "local-default", fields: {} },
		{ copy: "already inactive", scopeId: REVIEW, fields: { active: 0 } },
		{ copy: "already deleted", scopeId: REVIEW, fields: { deleted_at: NOW } },
	])("is refused when it is $copy", ({ scopeId, fields }) => {
		const id = receive("alpha", scopeId, fields);
		const before = everything();

		expect(canRemoveLocalCopy(store, id)).toBe(false);
		expect(prepareLocalCopyRemoval(store, id)).toEqual({ status: "not_eligible" });
		expect(everything()).toEqual(before);
	});

	// Stored with no person, so only its claim says it's theirs, and that doesn't count here.
	it("can be removed when it only claimed to be this person's as it arrived", () => {
		const claim = withContent(authorOp({ scope_id: REVIEW }), { actor_id: "person-local" });
		expect(takeSnapshot(mergeBootstrapSnapshot, REVIEW, claim).applied).toBe(1);
		const id = idOf("alpha");
		expect(rowOf(id).actor_id).toBeNull();
		expect(canRemoveLocalCopy(store, id)).toBe(true);
		const before = ops();

		remove(id);

		// No deletion is written for anybody else.
		expect(isActive(id)).toBe(false);
		expect(ops()).toEqual(before);
		expect(store.db.prepare("SELECT * FROM memory_tombstones").all()).toEqual([]);
	});

	it("is refused when a linked device of this person wrote it", () => {
		const id = receive("alpha", REVIEW);
		store.db
			.prepare("UPDATE sync_peers SET claimed_local_actor = 1 WHERE peer_device_id = ?")
			.run(AUTHOR);

		expect(store.memoryOwnedBySelf(rowOf(id))).toBe(true);
		expect(prepareLocalCopyRemoval(store, id)).toEqual({ status: "not_eligible" });
	});

	it("is refused when this device created it, whoever it names as its author", () => {
		const id = store.remember(sessionId, "discovery", "Mine", "Body", 0.5, [], {
			visibility: "shared",
		});
		store.db
			.prepare(
				"UPDATE memory_items SET scope_id = ?, actor_id = 'person-author', origin_device_id = ? WHERE id = ?",
			)
			.run(REVIEW, AUTHOR, id);
		expect(store.memoryOwnedBySelf(rowOf(id))).toBe(false);

		expect(prepareLocalCopyRemoval(store, id)).toEqual({ status: "not_eligible" });
	});

	it("isn't found when it is gone or this device may not read it", () => {
		const hidden = receive("hidden", "space-elsewhere");
		for (const id of [hidden, 999]) {
			expect(canRemoveLocalCopy(store, id)).toBe(false);
			expect(prepareLocalCopyRemoval(store, id)).toEqual({ status: "not_found" });
			expect(removeLocalCopy(store, id, "any")).toEqual({ status: "not_found" });
		}
	});

	it("can be removed while sync needs attention, which stops Forget", () => {
		const id = receive("alpha", REVIEW);
		setSyncDaemonPhase(store.db, "needs_attention");

		remove(id);

		expect(isActive(id)).toBe(false);
	});

	it("leaves other copies of the same memory active", () => {
		const id = receive("alpha", REVIEW);
		const siblings = [
			receive("alpha", SPACE),
			receive("alpha", REVIEW),
			receive("alpha", null, { title: "Unsorted alpha" }),
		];

		remove(id);

		expect(siblings.map(isActive)).toEqual([true, true, true]);
		expect(listed().sort()).toEqual(["Unsorted alpha", "alpha", "alpha"]);
	});
});

describe("a copy that came from an export file", () => {
	it("is refused, because that doesn't show that anyone shared it with this device", () => {
		receive("alpha", REVIEW);
		const file = exportMemories({ dbPath: databasePath(), allProjects: true });
		store.close();
		const dbPath = join(directory, "other.sqlite");
		store = new MemoryStore(dbPath, {
			runtimeSigningKey: { deviceId: LOCAL, publicKey: CANONICAL_PUBLIC_KEY },
		});
		recordTestLocalIdentity(store.db, LOCAL);
		ensureScopeBackfillScopes(store.db, NOW);

		importMemories(file, { dbPath });

		const id = idOf("alpha");
		expect(rowOf(id)).toMatchObject({ scope_id: REVIEW, origin_device_id: AUTHOR, active: 1 });
		expect(canRemoveLocalCopy(store, id)).toBe(false);
		expect(prepareLocalCopyRemoval(store, id)).toEqual({ status: "not_eligible" });

		deliver(authorOp({ scope_id: REVIEW, clock_rev: 2 }), {});
		expect(prepareLocalCopyRemoval(store, id)).toEqual({ status: "not_eligible" });
	});

	it("is refused when the file put it into a session that sync created", () => {
		deliver(authorOp({ scope_id: REVIEW }), {});
		const received = rowOf(idOf("alpha"));
		const file = exportMemories({ dbPath: databasePath(), allProjects: true });
		deliver(accessCleanup(), {});
		expect(idOf("alpha")).toBeUndefined();

		importMemories(file, { dbPath: databasePath() });

		const id = idOf("alpha");
		expect(rowOf(id)).toMatchObject({ session_id: received.session_id, scope_id: REVIEW });
		expect(prepareLocalCopyRemoval(store, id)).toEqual({ status: "not_eligible" });
	});

	it("can be removed when its author had imported it before sharing it here", () => {
		const metadata_json = { source: "export", import_key: "alpha" };
		deliver(withContent(authorOp({ scope_id: null }), { metadata_json }), {});
		const id = idOf("alpha");
		expect(JSON.parse(String(rowOf(id).metadata_json)).source).toBe("export");

		remove(id);

		expect(isActive(id)).toBe(false);
	});
});

describe("the confirmation", () => {
	it("changes nothing when the person cancels, and asking again gives the same one", () => {
		const id = receive("alpha", REVIEW);
		const before = rowOf(id);

		expect(confirm(id)).toBe(confirm(id));

		expect(rowOf(id)).toEqual(before);
		expect(ops()).toEqual([]);
	});

	it("still holds after sorting files the copy", () => {
		const id = receive("alpha", null);
		const confirmation = confirm(id);
		backfillScopeIds(store.db);
		expect(rowOf(id).scope_id).toBe(REVIEW);

		expect(removeLocalCopy(store, id, confirmation)).toEqual({ status: "removed" });
	});

	it.each([
		["another body", "body_text = 'New'"],
		["a new revision", "rev = 2"],
		["a new clock", `updated_at = '${LATER}'`],
		["another author", "actor_id = 'person-other'"],
		["another creation time", `created_at = '${LATER}'`],
	])("no longer holds once the copy has %s", (_change, assignment) => {
		const id = receive("alpha", REVIEW);
		const confirmation = confirm(id);
		store.db.prepare(`UPDATE memory_items SET ${assignment} WHERE id = ?`).run(id);
		const before = everything();

		expect(removeLocalCopy(store, id, confirmation)).toEqual({ status: "changed" });
		expect(everything()).toEqual(before);
	});

	it("doesn't cover another copy, even one that took over its ID with the same content", () => {
		const id = receive("alpha", REVIEW);
		const confirmation = confirm(id);
		const twin = receive("alpha", REVIEW);
		confirm(twin);
		expect(removeLocalCopy(store, twin, confirmation)).toEqual({ status: "changed" });

		store.db.prepare("DELETE FROM memory_items WHERE id IN (?, ?)").run(id, twin);
		expect(receive("alpha", REVIEW)).toBe(id);
		const before = everything();
		expect(removeLocalCopy(store, id, confirmation)).toEqual({ status: "changed" });
		expect(everything()).toEqual(before);
		confirm(id);
		expect(removeLocalCopy(store, id, confirmation)).toEqual({ status: "changed" });
		expect(isActive(id)).toBe(true);
	});

	it.each([
		["moved into a Space", `UPDATE memory_items SET scope_id = '${SPACE}'`],
		["become this person's own", "UPDATE sync_peers SET claimed_local_actor = 1"],
	])("doesn't remove a copy that has %s since", (_change, statement) => {
		const id = receive("alpha", REVIEW);
		const confirmation = confirm(id);
		store.db.exec(statement);

		expect(removeLocalCopy(store, id, confirmation)).toEqual({ status: "not_eligible" });
		expect(isActive(id)).toBe(true);
	});

	it("is checked only once no other process can write", () => {
		const id = receive("alpha", REVIEW);
		confirm(id);
		store.db.pragma("busy_timeout = 0");
		const other = new Database(databasePath());
		other.exec("BEGIN IMMEDIATE");
		try {
			expect(() => removeLocalCopy(store, id, "outdated")).toThrow("locked");
			expect(() => prepareLocalCopyRemoval(store, id)).toThrow("locked");
		} finally {
			other.close();
		}
	});

	it("can be sent again after the removal, also after a restart", () => {
		const id = receive("alpha", null);
		const confirmation = remove(id);
		const before = everything();

		for (const again of [() => {}, restart]) {
			again();
			expect(removeLocalCopy(store, id, confirmation)).toEqual({ status: "already_removed" });
			expect(prepareLocalCopyRemoval(store, id)).toEqual({ status: "already_removed" });
			expect(everything()).toEqual(before);
		}
	});

	it("still names a copy without an import key after sync gives it one", () => {
		const id = receive("alpha", null, { import_key: null });
		const confirmation = confirm(id);
		sync();
		expect(rowOf(id).import_key).toEqual(expect.any(String));
		expect(removeLocalCopy(store, id, confirmation)).toEqual({ status: "removed" });

		const other = receive("beta", null, { import_key: null });
		const again = remove(other);
		sync();
		expect(rowOf(other).import_key).toEqual(expect.any(String));
		expect(removeLocalCopy(store, other, again)).toEqual({ status: "already_removed" });
		expect(ops().map((op) => op.op_type)).toEqual(["upsert"]);
	});

	it("leaves the copy active when the removal can't be recorded", () => {
		const id = receive("alpha", REVIEW);
		const confirmation = confirm(id);
		store.db.exec(`CREATE TRIGGER refuse BEFORE INSERT ON replication_op_copies
			BEGIN SELECT RAISE(ABORT, 'refused'); END`);

		expect(() => removeLocalCopy(store, id, confirmation)).toThrow("refused");
		expect(isActive(id)).toBe(true);
		expect(() => recordCopyRemovedHere(store.db, id)).toThrow("transaction_required");
	});
});

function offeredItems(peer: string) {
	const [sent] = filterReplicationOpsForSyncWithStatus(store.db, ops(), peer, {
		localDeviceId: LOCAL,
		supportsReassignScope: true,
	});
	const snapshots = [REVIEW, SPACE, undefined].flatMap((scopeId) => {
		const boundary = getSyncResetState(store.db, scopeId);
		return loadMemorySnapshotPageForPeer(store.db, {
			scopeId,
			peerDeviceId: peer,
			localDeviceId: LOCAL,
			generation: boundary.generation,
			snapshotId: boundary.snapshot_id,
			baselineCursor: boundary.baseline_cursor,
		}).items;
	});
	return [...sent, ...snapshots];
}

const offered = (peer: string) => offeredItems(peer).map((item) => item.entity_id);

/** Removes every op as retention does, and has the backfill look at every memory again. */
function pruneOps() {
	store.db.prepare("UPDATE replication_ops SET created_at = '2020-01-01T00:00:00.000Z'").run();
	for (const scopeId of [REVIEW, SPACE, "local-default"])
		pruneReplicationOps(store.db, { maxAgeDays: 30, scopeId });
	requestReplicationBackfillRecheck(store.db);
	expect(ops()).toEqual([]);
}

/** Has a backfill rebuild every op, as after retention and a restart. */
function rebuildOps(prepare: () => unknown) {
	pruneOps();
	restart();
	prepare();
	return opTypes("alpha");
}

/** A copy that this person removed at a known time. */
function removedAlpha(removedAt: string, fields: Fields = {}) {
	const id = receive("alpha", REVIEW, fields);
	vi.useFakeTimers({ toFake: ["Date"], now: new Date(removedAt) });
	remove(id);
	vi.useRealTimers();
	expect(rowOf(id).deleted_at).toBe(removedAt);
	return id;
}

const BACKFILLS = [
	{ pass: "the incremental check", prepare: sync },
	{ pass: "the full backfill", prepare: () => backfillReplicationOps(store.db) },
];

describe.each(BACKFILLS)("after a removal, $pass", ({ prepare }) => {
	it.each<{ copy: string; scopeId: string | null; synced: boolean; fields?: Fields }>([
		{ copy: "a filed copy", scopeId: REVIEW, synced: true },
		{ copy: "an unsorted copy", scopeId: null, synced: true },
		{ copy: "a copy no sync had seen", scopeId: null, synced: false },
		{ copy: "a copy without a revision", scopeId: REVIEW, synced: true, fields: { rev: null } },
	])(
		"sends nothing about $copy, whatever runs next, and other memories still go",
		({ scopeId, synced, fields }) => {
			mapProjectToSpace();
			const id = receive("alpha", scopeId, fields);
			receive("beta", SPACE);
			receive("gone", SPACE, { active: 0, deleted_at: NOW });
			if (synced) prepare();
			const known = opTypes("alpha");
			expect(known).toEqual(synced ? ["upsert"] : []);

			remove(id);

			const steps = [prepare, () => backfillScopeIds(store.db), prepare, restart, prepare];
			for (const step of steps) {
				step();
				expect(opTypes("alpha")).toEqual(known);
			}
			expect(hasUnsyncedSharedMemoryChanges(store.db)).toEqual({ dirty: false, count: 0 });

			for (const step of [pruneOps, prepare, restart, prepare]) {
				step();
				expect(opsOf("alpha")).toEqual([]);
			}
			expect([opTypes("beta"), opTypes("gone")]).toEqual([["upsert"], ["delete"]]);
			expect(hasUnsyncedSharedMemoryChanges(store.db)).toEqual({ dirty: false, count: 0 });
			for (const peer of [AUTHOR, OTHER_PEER])
				expect([...new Set(offered(peer))].sort()).toEqual(["beta", "gone"]);
			expect(isActive(id)).toBe(false);
		},
	);

	it("offers nobody an op an older version left unfiled, which sorting files again", () => {
		const id = receive("alpha", null, { metadata_json: "{}" });
		prepare();
		store.db.exec(
			"UPDATE replication_ops SET scope_id = NULL; UPDATE memory_items SET scope_id = NULL",
		);
		remove(id);

		for (const step of [() => backfillScopeIds(store.db), prepare]) step();

		expect(opsOf("alpha").every((op) => op.op_type === "upsert" && op.scope_id === REVIEW)).toBe(
			true,
		);
		for (const peer of [AUTHOR, OTHER_PEER]) expect(offered(peer)).toEqual([]);
	});

	it("still sends the deletion of a copy that maintenance or its author made inactive", () => {
		receive("by maintenance", SPACE, { active: 0 });
		const id = receive("by its author", REVIEW);
		remove(id);
		const deletion = authorOp({ entity_id: "by its author", op_type: "delete", clock_rev: 2 });
		expect(send(deletion, {})).toMatchObject({ applied: 1 });
		pruneOps();

		prepare();

		expect(opTypes("by maintenance")).toEqual(["delete"]);
		expect(opTypes("by its author")).toEqual(["delete"]);
	});
});

describe.each(BACKFILLS)(
	"once the author or this person changes a removed copy, $pass",
	({ prepare }) => {
		it.each<{ clock: string; fields: Partial<ReplicationOp>; options?: object; copy?: Fields }>([
			{ clock: "the same revision, later", fields: { clock_updated_at: LATER } },
			{
				clock: "the same revision and time",
				fields: { clock_device_id: "device-later" },
				options: {},
			},
			{ clock: "the next revision", fields: { clock_rev: 2 } },
			{
				clock: "no revision, as the copy had",
				fields: { clock_rev: 0, clock_updated_at: LATER },
				copy: { rev: null },
			},
		])("treats its author's deletion at $clock like any other", ({ fields, options, copy }) => {
			const removedAt = "2026-01-01T06:00:00.123Z";
			const id = removedAlpha(removedAt, copy);
			remove(receive("beta", REVIEW));

			deliver(authorOp({ op_type: "delete", ...fields }), options);

			const deletedAt = fields.clock_updated_at ?? (fields.clock_rev ? LATER : NOW);
			expect(rowOf(id)).toMatchObject({ active: 0, scope_id: SPACE, deleted_at: deletedAt });
			expect(rebuildOps(prepare)).toEqual(["delete"]);
			const sent = offeredItems(OTHER_PEER);
			expect(sent.map((item) => item.op_type)).toEqual(["delete", "delete"]);
			expect(JSON.stringify([sent, ops()])).not.toContain(removedAt);
			expect(opTypes("beta")).toEqual([]);

			// The time of a deletion stays, and a version that omits it doesn't undo it.
			deliver(authorOp({ op_type: "delete", clock_rev: 3 }));
			expect(rowOf(id)).toMatchObject({ rev: 3, deleted_at: deletedAt });
			deliver(
				withContent(authorOp({ clock_rev: 4 }), { active: undefined, deleted_at: undefined }),
			);
			expect(rowOf(id)).toMatchObject({ rev: 4, active: 0, deleted_at: deletedAt });
		});

		it("treats its author taking it out of the review at the same revision like any other", () => {
			const id = removedAlpha(NOW);

			deliver(moveOp("old", { clock_updated_at: LATER }), {});

			expect(rowOf(id)).toMatchObject({ rev: 1, active: 0, deleted_at: LATER });
			expect(rebuildOps(prepare)).toEqual(["delete"]);
		});

		it("sends the deletion once the person owns the memory and forgets it", () => {
			const id = removedAlpha(NOW);
			store.db.exec("UPDATE sync_peers SET claimed_local_actor = 1");

			store.forget(id);

			expect(rebuildOps(prepare)).toEqual(["delete"]);
		});

		it("keeps when it was removed to itself when its author makes it inactive", () => {
			const id = removedAlpha(NOW);

			deliver(withContent(authorOp({ clock_rev: 2 }), { active: 0, deleted_at: undefined }));

			expect(rowOf(id)).toMatchObject({ rev: 2, active: 0, deleted_at: null });
		});

		it.each([
			{ clock: "a later time", arrival: () => authorOp({ clock_updated_at: LATER }) },
			{ clock: "the time it had", arrival: () => moveOp("new") },
		])(
			"treats maintenance like any other once its author sent the revision again at $clock",
			(it) => {
				const body_text = "No new deliverables";
				const id = removedAlpha(NOW, { body_text });
				deliver(withContent(it.arrival(), { body_text, active: undefined }));
				expect(rowOf(id)).toMatchObject({ rev: 1, active: 1, deleted_at: null, scope_id: SPACE });

				expect(deactivateLowSignalMemories(store.db)).toMatchObject({ deactivated: 1 });

				expect(rebuildOps(prepare)).toEqual(["delete"]);
			},
		);
	},
);

describe.each(BACKFILLS)("while nothing replaces a removed copy, $pass", ({ prepare }) => {
	it.each<{ event: string; happen: () => void }>([
		{ event: "its author's version arrives again", happen: () => send(authorOp()) },
		{
			event: "a deletion as old as the copy arrives",
			happen: () => send(authorOp({ op_type: "delete" })),
		},
		{
			event: "a newer version can't be read",
			happen: () => send({ ...authorOp({ clock_rev: 2 }), payload_json: "{" }),
		},
		{
			event: "a newer version can't be stored",
			happen: () => whileWritesFail(() => send(authorOp({ clock_rev: 2 }))),
		},
		{
			event: "a deletion can't be stored",
			happen: () => whileWritesFail(() => send(authorOp({ op_type: "delete", clock_rev: 2 }))),
		},
		{ event: "sorting looks at it", happen: () => backfillScopeIds(store.db) },
		{
			event: "another copy gets a newer version",
			happen: () =>
				expect(
					besideStoredCopies(store.db, "alpha", () =>
						takeSnapshot(mergeBootstrapSnapshot, SPACE, authorOp({ clock_rev: 2 })),
					),
				).toMatchObject({ applied: 1 }),
		},
	])("still keeps the removal to itself after $event", ({ happen }) => {
		const id = removedAlpha(NOW);
		const before = rowOf(id);

		happen();

		expect(rowOf(id)).toEqual(before);
		expect(rebuildOps(prepare)).not.toContain("delete");
		expect(copyRemovedHere(store.db, id)).toBe(true);
	});

	it("keeps a second removal at the same revision to itself, also when the version comes again", () => {
		const id = removedAlpha(NOW);
		const again = authorOp({ scope_id: REVIEW, clock_updated_at: LATER });
		deliver(again, {});
		remove(id);
		const before = rowOf(id);

		for (const op of [again, { ...again, op_id: "sent-again" }]) send(op, {});

		expect(rowOf(id)).toEqual(before);
		expect(rebuildOps(prepare)).toEqual([]);
	});
});

const CLEANUP_PASSES = [
	{ pass: "a full pass", options: {} },
	{ pass: "a pass over one peer", options: { peerDeviceId: AUTHOR } },
	{
		pass: "the narrowed pass that sync runs",
		options: { peerDeviceId: AUTHOR, onlyDeletableScopes: true },
	},
];

/** Cleans up, which the diagnosis just before has to predict. */
const cleanUpIn =
	(options: object) =>
	(limits: { maxRows?: number; peerDeviceId?: string } = {}) => {
		const input = { localDeviceId: LOCAL, ...options, ...limits };
		const diagnosis = diagnoseStalePeerReceivedRows(store.db, input);
		const { deleted, deleted_memory_ids, ...rest } = reconcileStalePeerReceivedRows(
			store.db,
			input,
		);
		expect(diagnosis).toEqual({
			...rest,
			would_delete: deleted,
			would_delete_memory_ids: deleted_memory_ids,
		});
		return { deleted: deleted_memory_ids, ...rest };
	};

const membership = (scopeId: string, status: string) =>
	`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch, updated_at)
	 VALUES ('${scopeId}', '${LOCAL}', 'member', '${status}', 1, '${NOW}')
	 ON CONFLICT DO UPDATE SET status = excluded.status;`;
const changeReview = (assignment: string) =>
	`UPDATE replication_scopes SET ${assignment} WHERE scope_id = '${REVIEW}';`;

describe.each(CLEANUP_PASSES)("access cleanup after a removal, in $pass", ({ options }) => {
	const cleanUp = cleanUpIn(options);

	it.each([
		["this device's membership in the review was revoked", membership(REVIEW, "revoked")],
		[
			"this device's membership in the review is out of date",
			changeReview("membership_epoch = 2") + membership(REVIEW, "active"),
		],
		[
			"a policy refuses the review to this device",
			`INSERT INTO recipient_policy_deny_overlays(canonical_project_identity, scope_id, device_id,
			 generation, reason_code, created_at, updated_at)
			 VALUES ('project', '${REVIEW}', '${LOCAL}', 1, 'denied', '${NOW}', '${NOW}');`,
		],
		["the review was archived", changeReview("status = 'archived'")],
		["a coordinator manages the review", changeReview("authority_type = 'coordinator'")],
	])("deletes the copy once %s, and no other inactive memory", (_reason, withdrawal) => {
		const removed = [REVIEW, null, ""].map((scope, index) => receive(`removed-${index}`, scope));
		const active = receive("active", REVIEW);
		const others = [
			receive("removed-0", SPACE),
			receive("inactive", REVIEW, { active: 0 }),
			receive("deleted", null, { deleted_at: NOW, active: 0 }),
			receive("forgotten", REVIEW),
			receive("alpha", REVIEW),
		];
		for (const id of [...removed, ...others.slice(-2)]) remove(id);
		store.forget(idOf("forgotten"));
		// Its author deleted this one afterwards, at the same revision.
		deliver(authorOp({ op_type: "delete", scope_id: REVIEW, clock_updated_at: LATER }), {});
		const sent = ops();
		const before = everything();
		expect(cleanUp()).toMatchObject({ deleted: [], ambiguous: [] });
		expect(everything()).toEqual(before);
		restart();

		store.db.exec(withdrawal);

		expect(cleanUp()).toMatchObject({ deleted: [...removed, active], ambiguous: [] });
		expect(removed.map(rowOf)).toEqual([undefined, undefined, undefined]);
		expect(others.map((id) => rowOf(id).id)).toEqual(others);
		expect(ops()).toEqual(sent);
	});

	it("reports a copy it can't decide about, and deletes nothing", () => {
		const undecided = receive("undecided", REVIEW);
		const keyless = receive("keyless", null, { import_key: null });
		for (const id of [undecided, keyless]) remove(id);
		store.db.exec(membership(REVIEW, "pending"));

		expect(cleanUp()).toMatchObject({
			deleted: [],
			ambiguous: [
				{ memory_id: undecided, scope_id: REVIEW, reason: "authorization_unknown" },
				{ memory_id: keyless, scope_id: null, reason: "missing_import_key" },
			],
		});
	});

	it("spends none of its row limit on copies it keeps, and follows them into a Space", () => {
		const kept = [REVIEW, null, REVIEW].map((scope, index) => receive(`kept-${index}`, scope));
		for (const id of kept) remove(id);
		store.db.prepare("UPDATE memory_items SET scope_id = ? WHERE id = ?").run(SPACE, kept[2]);
		insertScope(store.db, "space-left", GROUP_ID);
		store.db.exec(membership("space-left", "revoked"));
		const left = receive("left", "space-left");

		expect(cleanUp({ maxRows: 1 })).toEqual({
			checked: 1,
			deleted: [left],
			retained: 0,
			ambiguous: [],
		});

		store.db.exec(membership(SPACE, "revoked"));
		expect(cleanUp().deleted).toEqual([kept[2]]);
	});

	it("takes removed and active copies in turn within its row limit", () => {
		const ids = ["first", "second", "third"].map((label) => receive(label, REVIEW));
		for (const id of [ids[0], ids[2]]) remove(Number(id));
		store.db.exec(membership(REVIEW, "revoked"));

		const passes = [0, 1, 1, 1, 1].map((maxRows) => cleanUp({ maxRows }).deleted);

		expect(passes).toEqual([[], [ids[0]], [ids[1]], [ids[2]], []]);
	});

	it("leaves another peer's removed copies to that peer's pass", () => {
		const id = receive("alpha", REVIEW);
		remove(id);
		store.db.exec(membership(REVIEW, "revoked"));

		expect(cleanUp({ peerDeviceId: OTHER_PEER }).deleted).toEqual([]);
	});
});

describe.each(CLEANUP_PASSES)(
	"access cleanup of unsorted removed copies, in $pass",
	({ options }) => {
		const cleanUp = cleanUpIn(options);

		it("spends none of its row limit on unsorted copies while this device is in the review", () => {
			const kept = [null, "", REVIEW].map((scope, index) => receive(`kept-${index}`, scope));
			for (const id of kept) remove(id);
			insertScope(store.db, "space-left", GROUP_ID);
			store.db.exec(membership(REVIEW, "active") + membership("space-left", "revoked"));
			const left = receive("left", "space-left");

			expect(cleanUp({ maxRows: 1 })).toEqual({
				checked: 1,
				deleted: [left],
				retained: 0,
				ambiguous: [],
			});
			expect(kept.map((id) => rowOf(id).active)).toEqual([0, 0, 0]);
		});

		it.each([
			{ access: "without a membership", change: "" },
			{ access: "with a membership", change: membership(REVIEW, "active") },
		])("reports unsorted copies that have no import key $access in the review", ({ change }) => {
			const keyless = [null, ""].map((scope, index) =>
				receive(`keyless-${index}`, scope, { import_key: scope }),
			);
			for (const id of [...keyless, receive("keyed", null)]) remove(id);
			store.db.exec(change);

			const reason = "missing_import_key";
			expect(cleanUp()).toMatchObject({
				checked: 2,
				deleted: [],
				ambiguous: keyless.map((memory_id) => ({ memory_id, scope_id: null, reason })),
			});
		});

		it("still reports unsorted copies whose origin it can't tell while this device is in the review", () => {
			const reports = [
				{ label: "unnamed", origin_device_id: null, reason: "missing_origin_device" },
				{ label: "local", origin_device_id: "local", reason: "unverified_local_creation" },
				{ label: "recorded", origin_device_id: AUTHOR, reason: "unverified_local_creation" },
			].map(({ label, reason, ...origin }) => {
				const memory_id = receive(label, null, origin);
				remove(memory_id);
				return { memory_id, origin_device_id: origin.origin_device_id, scope_id: null, reason };
			});
			store.db
				.prepare("INSERT INTO memory_source_bindings VALUES ('recorded', ?, 'local_creation', ?)")
				.run(LOCAL, NOW);
			store.db.exec(membership(REVIEW, "active"));

			const inPass = reports.filter(
				({ origin_device_id }) => !("peerDeviceId" in options) || origin_device_id === AUTHOR,
			);
			expect(cleanUp()).toMatchObject({ checked: inPass.length, deleted: [], ambiguous: inPass });
		});
	},
);

it("doesn't let removed copies use up the full backfill's limit", () => {
	for (const label of ["one", "two", "three"]) remove(receive(label, REVIEW));
	receive("gone", REVIEW, { active: 0, updated_at: LATER });

	backfillReplicationOps(store.db, 1);

	expect(ops().map((op) => op.entity_id)).toEqual(["gone"]);
});

it("gives an idle sync pass nothing to write for a copy that arrived just before", () => {
	const id = receive("alpha", REVIEW, { updated_at: new Date().toISOString() });
	sync();
	remove(id);
	const locked = new Database(databasePath());
	locked.exec("BEGIN IMMEDIATE");
	try {
		const slice = runReplicationBackfillSlice(store.db, { waitForWriteLock: false });
		expect(slice).toEqual({ opsCreated: 0, keysMigrated: 0, complete: true });
	} finally {
		locked.close();
	}
});

it("leaves no trace of the removal in an export, and an older export doesn't undo it", () => {
	const id = receive("alpha", REVIEW);
	receive("beta", REVIEW);
	const options = { dbPath: databasePath(), allProjects: true };
	const older = exportMemories(options);
	expect(older.memory_items).toHaveLength(2);
	remove(id);

	const text = JSON.stringify(exportMemories({ ...options, includeInactive: true }));
	const identity = store.db
		.prepare("SELECT copy_id FROM memory_copy_identities WHERE memory_id = ?")
		.pluck()
		.get(id) as string;
	expect(text).toContain("alpha body");
	expect(text).not.toContain("removed-here");
	expect(text).not.toContain(identity);
	expect(JSON.stringify(exportMemories(options))).not.toContain("alpha body");

	importMemories(older, { dbPath: databasePath() });
	expect(listed()).toEqual(["beta"]);
});

/** An op as the copy's author sends it, at the clock the copy already has unless stated. */
function authorOp(fields: Partial<ReplicationOp> = {}): ReplicationOp {
	const op = {
		op_id: `op-${ops().length}-${fields.scope_id ?? "none"}-${fields.clock_rev ?? 1}`,
		entity_type: "memory_item",
		entity_id: "alpha",
		op_type: "upsert",
		clock_rev: 1,
		clock_updated_at: fields.clock_rev ? LATER : NOW,
		clock_device_id: AUTHOR,
		device_id: AUTHOR,
		created_at: LATER,
		scope_id: SPACE,
		...fields,
	};
	const content = {
		kind: "discovery",
		title: "alpha",
		body_text: "alpha body",
		visibility: "shared",
		actor_id: "person-author",
		origin_device_id: AUTHOR,
		project: "api",
		active: 1,
		deleted_at: null,
		metadata_json: { clock_device_id: AUTHOR },
		scope_id: op.scope_id,
	};
	return { ...op, payload_json: op.op_type === "upsert" ? JSON.stringify(content) : null };
}

/** The op with other content. A field set to undefined is left out, as an older sender may. */
function withContent(op: ReplicationOp, content: Record<string, unknown>): ReplicationOp {
	return {
		...op,
		payload_json: JSON.stringify({ ...JSON.parse(op.payload_json ?? ""), ...content }),
	};
}

/** One side of the author moving the memory from the review into the Space. */
function moveOp(side: "old" | "new", fields: Partial<ReplicationOp> = {}): ReplicationOp {
	const op = authorOp({ scope_id: side === "old" ? REVIEW : SPACE, ...fields });
	const move = {
		operation_id: "move-1",
		memory_id: "alpha",
		old_scope_id: REVIEW,
		new_scope_id: SPACE,
		revision: op.clock_rev,
		side,
	};
	return { ...withContent(op, move), op_type: "reassign_scope" };
}

/** The author withdrawing the memory from the review. */
const accessCleanup = (): ReplicationOp => ({
	...authorOp({ scope_id: null, clock_rev: 2 }),
	op_type: "access_cleanup",
	payload_json: JSON.stringify({ cleanup_scope_id: REVIEW }),
});

const FROM_AUTHOR = { inboundScopeValidation: { peerDeviceId: AUTHOR } };

/** The options of a change that arrives from the author over its pairing. */
const paired = (options: object = FROM_AUTHOR) => ({
	...pairedSender(store.db, AUTHOR),
	...options,
});

const send = (op: ReplicationOp, options?: object) =>
	applyReplicationOps(store.db, [op], LOCAL, undefined, paired(options));

/** Sends an op that has to change the copy. */
const deliver = (op: ReplicationOp, options?: object) =>
	expect(send(op, options)).toMatchObject({ applied: 1, errors: [] });

function whileWritesFail(write: () => ReturnType<typeof send>) {
	store.db.exec(`CREATE TEMP TRIGGER fail_write BEFORE UPDATE ON memory_items
		BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
	expect(write()).toMatchObject({ applied: 0, errors: [expect.stringContaining("disk full")] });
	store.db.exec("DROP TRIGGER fail_write");
}

function takeSnapshot(
	apply: typeof mergeBootstrapSnapshot,
	scopeId: string | null,
	{ op_id: _, ...op }: ReplicationOp,
) {
	const reset: SyncResetRequired = {
		reset_required: true,
		reason: "generation_mismatch",
		generation: 2,
		snapshot_id: "snapshot-2",
		baseline_cursor: null,
		retained_floor_cursor: null,
		scope_id: scopeId,
	};
	const items = [op as unknown as SyncMemorySnapshotItem];
	const sender = pairedSnapshotSender(store.db, LOCAL, AUTHOR);
	return apply(store.db, AUTHOR, items, reset, undefined, sender);
}

describe("a delivery that arrives after the removal", () => {
	let id: number;
	beforeEach(() => {
		id = receive("alpha", REVIEW);
		remove(id);
	});

	it.each([REVIEW, "local-default", null, SPACE])(
		"doesn't bring the copy back when it is an old one filed in %s",
		(scopeId) => {
			const before = rowOf(id);

			applyReplicationOps(store.db, [authorOp({ scope_id: scopeId })], LOCAL, undefined, paired());
			// As an older device's apply, which checks no sender, would take it.
			applyReplicationOps(store.db, [authorOp({ scope_id: scopeId })], LOCAL);

			expect(rowOf(id)).toEqual(before);
			expect(listed()).toEqual([]);
		},
	);

	describe.each([
		{
			snapshot: "a merged snapshot",
			apply: mergeBootstrapSnapshot,
			oldScopes: [REVIEW, "local-default", null, SPACE],
		},
		{
			// Sync refuses to replace the review, because no peer shares a scope of this device only.
			snapshot: "a replacing snapshot",
			apply: applyBootstrapSnapshot,
			oldScopes: ["local-default", null],
		},
	])("$snapshot", ({ apply, oldScopes }) => {
		it.each(oldScopes)("isn't taken when it is filed in %s", (scopeId) => {
			const before = rowOf(id);
			let applied = 0;
			try {
				applied = takeSnapshot(apply, scopeId, authorOp({ scope_id: scopeId })).applied;
			} catch (error) {
				expect(error).toMatchObject({ message: "scope_mismatch" });
			}
			expect(applied).toBe(0);
			expect(rowOf(id)).toEqual(before);
			expect(listed()).toEqual([]);
		});
	});

	it("comes beside it in a replacing snapshot of a Space both devices are in", () => {
		const before = rowOf(id);

		const result = takeSnapshot(applyBootstrapSnapshot, SPACE, authorOp());

		expect(result).toMatchObject({ ok: true, applied: 1 });
		expect(rowOf(id)).toEqual(before);
		const copies = store.db
			.prepare("SELECT scope_id FROM memory_items WHERE import_key = 'alpha' AND active = 1")
			.pluck()
			.all();
		expect(copies).toEqual([SPACE]);
	});

	it.each([
		{ version: "a newer version", omitted: [] },
		{ version: "one that omits when it was deleted", omitted: ["deleted_at"] },
		{ version: "one that omits whether it is active", omitted: ["deleted_at", "active"] },
	])("follows the usual rules once its author shares $version in such a Space", ({ omitted }) => {
		const op = authorOp({ clock_rev: 2 });
		const content = JSON.parse(op.payload_json ?? "");
		for (const field of omitted) delete content[field];
		const newer = { ...op, payload_json: JSON.stringify(content) };

		const result = applyReplicationOps(store.db, [newer], LOCAL, undefined, paired());

		expect(result).toMatchObject({ applied: 1 });
		expect(rowOf(id)).toMatchObject({ scope_id: SPACE, rev: 2, active: 1, deleted_at: null });
		expect(canRemoveLocalCopy(store, id)).toBe(false);
		store.db.exec("DELETE FROM replication_ops");
		backfillReplicationOps(store.db);
		expect(opTypes("alpha")).toEqual(["upsert"]);
	});

	it("counts as an unsynced change again once its author made it active at the same revision", () => {
		const newer = authorOp({ clock_updated_at: LATER });
		applyReplicationOps(store.db, [newer], LOCAL, undefined, paired());
		expect(isActive(id)).toBe(true);
		store.db.exec("DELETE FROM replication_ops");

		expect(hasUnsyncedSharedMemoryChanges(store.db)).toEqual({ dirty: true, count: 1 });
	});

	it("is no longer removed when an older codemem, which can't end the record, made it active", () => {
		store.db.prepare("UPDATE memory_items SET active = 1, deleted_at = NULL WHERE id = ?").run(id);

		expect(copyRemovedHere(store.db, id)).toBe(false);
		expect(hasUnsyncedSharedMemoryChanges(store.db)).toEqual({ dirty: true, count: 1 });
	});

	it("still deletes the row when its author withdraws it", () => {
		deliver(accessCleanup(), {});

		expect(rowOf(id)).toBeUndefined();
	});
});
