/* ADR 0009 Decisions 4 to 6 on one device with a coordinator: what it sends in a coordinator
 * Space, what it accepts there, and how it applies a Project's removal notice. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { toJson } from "./db.js";
import {
	legacySourceTransportScopes,
	readLegacySourceHistoryState,
} from "./legacy-source-history-store.js";
import { recordCopyRemovedHere, recordOpCopy } from "./memory-copy-provenance.js";
import { readCommittedSpaceAttachments } from "./opaque-project-assignment.js";
import { REPOSITORY_IDENTITY_METADATA_KEY } from "./project.js";
import {
	projectSpaceCacheConfirmedAt,
	readPendingProjectSpaceRemovals,
	refreshProjectSpaceCache,
} from "./project-space-cache.js";
import { PROJECT_NAME_SOURCE_METADATA_KEY } from "./project-space-filing.js";
import {
	applyProjectSpaceRemovals,
	copySendRefusal,
	loadProjectSpaceRules,
	PROJECT_SPACE_RECHECK_ERROR,
} from "./project-space-send.js";
import {
	refreshProjectSpacesForSync,
	refreshRequestedProjectSpaces,
} from "./project-space-sync-refresh.js";
import {
	confirmTestProjectSpaces,
	installTestCommittedSpaceMove,
	installTestPendingSpaceMove,
	listTestSplitReview,
	type TestProjectSpaceChange,
} from "./project-space-test-fixtures.js";
import { RESERVED_SPACES } from "./reserved-space-ids.js";
import { authorityId, refreshConfiguredScopeMembershipCache } from "./scope-membership-cache.js";
import {
	recordTestLocalIdentity,
	refreshTestScopeRows,
} from "./scope-membership-cache-test-fixtures.js";
import { deletedBeforeSnapshotItem } from "./snapshot-recorded-deletion.js";
import {
	applyBootstrapSnapshot,
	mergeBootstrapSnapshot,
	SnapshotRecordsOutdatedError,
} from "./sync-bootstrap.js";
import { releaseSpaceMovePauses } from "./sync-daemon.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import {
	applyReplicationOps,
	backfillReplicationOps,
	filterReplicationOpsForSyncWithStatus,
	getReplicationCursor,
	getSyncResetState,
	loadMemorySnapshotPageForPeer,
	loadReplicationOpsSince,
	opsStillSendableToPeer,
	prepareReply,
	recordScopeReassignment,
	setSyncResetState,
} from "./sync-replication.js";
import { initTestSchema, pairedSender, pairedSnapshotSender } from "./test-utils.js";
import { TransferPausedError } from "./transfer-paused.js";
import type { ReplicationOp, SyncMemorySnapshotItem } from "./types.js";

/** How many reads of the settings still find a damaged file. It is whole on disk already. */
const damagedReads = vi.hoisted(() => ({ left: 0 }));
vi.mock("./observer-config.js", async (original) => {
	const actual = await original<typeof import("./observer-config.js")>();
	const readCodememConfigFile = () =>
		damagedReads.left-- > 0 ? {} : actual.readCodememConfigFile();
	return { ...actual, readCodememConfigFile };
});

const COORDINATOR = "https://coordinator.example.test";
const GROUP = "group-1";
const AUTHORITY = { coordinatorId: authorityId(COORDINATOR), groupId: GROUP };
const LOCAL = "dev-local";
const PEER = "dev-peer";
const AUTHOR = "dev-author";
const SPACE_A = "space-a";
const SPACE_B = "space-b";
const RESERVED_IDS = RESERVED_SPACES.map((space) => space.scopeId);
const STAMP = "2026-12-19T00:00:00.000Z";
const BASELINE = "2026-12-19T00:00:00Z|baseline-op";
const CHOSEN = toJson({ [PROJECT_NAME_SOURCE_METADATA_KEY]: "chosen" });

let dir: string;
let db: InstanceType<typeof Database>;

function useConfig(config: Record<string, unknown>) {
	const path = join(dir, `config-${Math.random().toString(16).slice(2)}.json`);
	writeFileSync(path, JSON.stringify(config));
	vi.stubEnv("CODEMEM_CONFIG", path);
}

const withCoordinator = () =>
	useConfig({ sync_coordinator_url: COORDINATOR, sync_coordinator_group: GROUP });

const recordProjects = (records: Record<string, string>, changes?: TestProjectSpaceChange[]) =>
	confirmTestProjectSpaces(db, { coordinatorUrl: COORDINATOR, groupId: GROUP, records, changes });

const failRefresh = () =>
	refreshProjectSpaceCache(db, AUTHORITY, async () => {
		throw new Error("coordinator unreachable");
	});

function session(
	project: string | null,
	metadataJson: string | null,
	gitRemote: string | null = null,
) {
	return Number(
		db
			.prepare(`INSERT INTO sessions(started_at, cwd, project, git_remote, user, tool_version,
				metadata_json) VALUES (?, '', ?, ?, 'user', 'test', ?)`)
			.run(STAMP, project, gitRemote, metadataJson).lastInsertRowid,
	);
}

/** A stored copy, with the op a sync would send it with. Its name source is not recorded. */
function memory(
	key: string,
	opts: {
		project: string;
		/** The session's Project when it isn't the memory's, as after a Project change up to 0.51. */
		sessionProject?: string | null;
		origin: string;
		chosen?: boolean;
		identity?: string;
		gitRemote?: string;
	},
) {
	const identity = opts.identity
		? toJson({ [REPOSITORY_IDENTITY_METADATA_KEY]: opts.identity })
		: null;
	const { sessionProject = opts.project } = opts;
	const sessionId = session(sessionProject, opts.chosen ? CHOSEN : identity, opts.gitRemote);
	const id = Number(
		db
			.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
				import_key, rev, active, visibility, workspace_id, workspace_kind, scope_id, origin_device_id,
				project, metadata_json)
				VALUES (?, 'discovery', ?, 'body', ?, ?, ?, 1, 1, 'shared', ?, 'shared', ?, ?, ?, ?)`)
			.run(
				sessionId,
				key,
				STAMP,
				STAMP,
				key,
				SPACE_A,
				SPACE_A,
				opts.origin,
				opts.project,
				toJson({ clock_device_id: opts.origin }),
			).lastInsertRowid,
	);
	// An op carries its session's Project.
	const op = upsertOp(key, sessionProject ?? opts.project, opts.origin);
	recordOpCopy(db, op.op_id, id);
	return op;
}

function upsertOp(key: string, project: string, device: string, scopeId = SPACE_A): ReplicationOp {
	return {
		op_id: `op-${key}`,
		entity_type: "memory_item",
		entity_id: key,
		op_type: "upsert",
		payload_json: toJson({
			project,
			title: key,
			body_text: "body",
			visibility: "shared",
			scope_id: scopeId,
			workspace_id: scopeId,
			workspace_kind: "shared",
			origin_device_id: device,
		}),
		clock_rev: 1,
		clock_updated_at: STAMP,
		clock_device_id: device,
		device_id: device,
		created_at: STAMP,
		scope_id: scopeId,
	};
}

const applyFromPeer = (ops: ReplicationOp[]) =>
	applyReplicationOps(db, ops, LOCAL, undefined, pairedSender(db, PEER));
const snapshotSender = () => pairedSnapshotSender(db, LOCAL, PEER);

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-project-space-send-"));
	db = new Database(":memory:");
	initTestSchema(db);
	recordTestLocalIdentity(db, LOCAL);
	for (const scopeId of [SPACE_A, SPACE_B]) {
		db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, coordinator_id,
			group_id, membership_epoch, status, created_at, updated_at)
			VALUES (?, ?, 'team', 'coordinator', 'coordinator-1', ?, 1, 'active', ?, ?)`).run(
			scopeId,
			scopeId,
			GROUP,
			STAMP,
			STAMP,
		);
		for (const device of [LOCAL, PEER, AUTHOR])
			db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch,
				updated_at) VALUES (?, ?, 'member', 'active', 1, ?)`).run(scopeId, device, STAMP);
		setSyncResetState(
			db,
			{ generation: 1, snapshot_id: "snap-1", baseline_cursor: BASELINE },
			scopeId,
		);
	}
	db.prepare(
		`INSERT INTO sync_peers(peer_device_id, public_key, pinned_fingerprint, claimed_local_actor,
			created_at) VALUES (?, ?, ?, 0, ?)`,
	).run(PEER, CANONICAL_PUBLIC_KEY, fingerprintPublicKey(CANONICAL_PUBLIC_KEY), STAMP);
	await refreshTestScopeRows(db, {}, { keysDir: join(dir, "keys") });
	withCoordinator();
});

afterEach(() => {
	damagedReads.left = 0;
	vi.unstubAllEnvs();
	db.close();
	rmSync(dir, { recursive: true, force: true });
});

/** Copies in Space A, each named for what decides whether it may go out there. */
function seedCopies() {
	return {
		received: memory("key:received", { project: "garden", origin: AUTHOR }),
		ownChosen: memory("key:own-chosen", { project: "garden", origin: LOCAL, chosen: true }),
		ownFolder: memory("key:own-folder", { project: "garden", origin: LOCAL }),
		unrecorded: memory("key:unrecorded", { project: "orchard", origin: AUTHOR }),
		moved: memory("key:moved", { project: "meadow", origin: AUTHOR }),
	};
}

const RECORDS = { garden: SPACE_A, meadow: SPACE_B };

function sendable(ops: ReplicationOp[], held: string[] = []) {
	const [allowed] = filterReplicationOpsForSyncWithStatus(db, ops, PEER, {
		localDeviceId: LOCAL,
		onProjectMoveHeld: (op) => held.push(op.op_id),
	});
	return allowed.map((op) => op.entity_id);
}

const snapshotKeys = (): string[] => snapshotItems().map((item) => item.entity_id);

function snapshotItems(): SyncMemorySnapshotItem[] {
	return loadMemorySnapshotPageForPeer(db, {
		peerDeviceId: PEER,
		localDeviceId: LOCAL,
		scopeId: SPACE_A,
		generation: 1,
		snapshotId: "snap-1",
		baselineCursor: BASELINE,
		limit: 50,
	}).items;
}

it("keeps the Project filter on the queued payload even when its current copy passes", async () => {
	const op = memory("key:queued-name", { project: "garden", origin: AUTHOR });
	await recordProjects(RECORDS);
	db.prepare("UPDATE sync_peers SET projects_exclude_json = ? WHERE peer_device_id = ?").run(
		'["orchard"]',
		PEER,
	);
	expect(sendable([op])).toEqual([op.entity_id]);

	const queued = {
		...op,
		payload_json: toJson({ ...JSON.parse(op.payload_json ?? "{}"), project: "orchard" }),
	};
	const [allowed, , skipped] = filterReplicationOpsForSyncWithStatus(db, [queued], PEER, {
		localDeviceId: LOCAL,
	});

	expect(allowed).toEqual([]);
	expect(skipped).toMatchObject({ reason: "project_filter", skipped_count: 1 });
});

describe("the send rule in a coordinator Space", () => {
	it("sends a copy only where its record puts it, and own copies only when they pass filing", async () => {
		const ops = Object.values(seedCopies());
		await recordProjects(RECORDS);
		expect(sendable(ops)).toEqual(["key:received", "key:own-chosen"]);
		expect(snapshotKeys().sort()).toEqual(["key:own-chosen", "key:received"]);
	});

	it("sends an older own copy only when its session's repository identity is approved", async () => {
		const approved = "example.test/team/garden";
		const ops = [
			memory("key:identity", {
				project: "garden",
				origin: LOCAL,
				identity: `https://${approved}.git`,
			}),
			memory("key:column", {
				project: "garden",
				origin: LOCAL,
				gitRemote: `https://${approved}.git`,
			}),
		];
		await confirmTestProjectSpaces(db, {
			coordinatorUrl: COORDINATOR,
			groupId: GROUP,
			records: { garden: SPACE_A },
			approvedRemotes: { garden: [approved] },
		});

		expect(sendable(ops)).toEqual(["key:identity"]);
	});

	it("holds every copy for a later pass while the records are not confirmed", async () => {
		const ops = Object.values(seedCopies());
		await recordProjects(RECORDS);
		await failRefresh();
		const held: string[] = [];
		expect(sendable(ops, held)).toEqual([]);
		// Held ops keep the cursor before them, so nothing is lost once the coordinator returns.
		expect(held).toEqual(ops.map((op) => op.op_id));
		expect(() => snapshotKeys()).toThrow(TransferPausedError);
	});

	it("sends nothing in a coordinator Space that has never been confirmed", () => {
		const ops = Object.values(seedCopies());
		expect(sendable(ops)).toEqual([]);
	});

	it("holds every copy once no coordinator is configured", () => {
		const ops = Object.values(seedCopies());
		useConfig({});
		const held: string[] = [];
		expect(sendable(ops, held)).toEqual([]);
		expect(held).toEqual(ops.map((op) => op.op_id));
	});
});

describe("a copy whose Project has never had a record", () => {
	const orchard = { project: "orchard", origin: LOCAL, chosen: true };
	/** What the send filter does with these ops: the keys it sends and the ops it holds. */
	const decide = (ops: ReplicationOp[]) => {
		const held: string[] = [];
		return { sent: sendable(ops, held), held };
	};
	const entered = (project: string, scopeId: string, revision: number) => ({
		revision,
		project_name: project,
		left_scope_id: null,
		entered_scope_id: scopeId,
	});

	it("waits for the first record while a deletion and another Project go out", async () => {
		const waiting = memory("key:waiting", orchard);
		const other = memory("key:other", { project: "garden", origin: LOCAL, chosen: true });
		const deletion: ReplicationOp = {
			...upsertOp("key:deleted", "orchard", LOCAL),
			op_type: "delete",
			payload_json: null,
		};
		await recordProjects(RECORDS);
		const ops = [waiting, deletion, other];
		expect(decide(ops)).toEqual({
			sent: ["key:deleted", "key:other"],
			held: [waiting.op_id],
		});

		await recordProjects({ ...RECORDS, orchard: SPACE_A }, [entered("orchard", SPACE_A, 1)]);
		expect(decide(ops)).toEqual({ sent: ["key:waiting", "key:deleted", "key:other"], held: [] });
	});

	it("reads as unrecorded to callers other than the send filter", async () => {
		memory("key:waiting", orchard);
		await recordProjects(RECORDS);
		const memoryId = db.prepare("SELECT id FROM memory_items").pluck().get() as number;
		const refusal = copySendRefusal(db, loadProjectSpaceRules(db), { memoryId, scopeId: SPACE_A });
		expect(refusal).toBe("unrecorded");
	});

	it("is not held once a change took the Project out of its Space", async () => {
		const op = memory("key:removed", orchard);
		await recordProjects({ ...RECORDS, orchard: SPACE_A }, [entered("orchard", SPACE_A, 1)]);
		await recordProjects(RECORDS, [
			{ revision: 2, project_name: "orchard", left_scope_id: SPACE_A },
		]);
		expect(decide([op])).toEqual({ sent: [], held: [] });
	});

	it("is not held when this device reads the first record and its removal together", async () => {
		const op = memory("key:removed", orchard);
		await recordProjects(RECORDS, [
			entered("orchard", SPACE_A, 1),
			{ revision: 2, project_name: "orchard", left_scope_id: SPACE_A },
		]);
		expect(decide([op])).toEqual({ sent: [], held: [] });
	});

	it("is not held when the first record names another Space", async () => {
		const op = memory("key:elsewhere", orchard);
		await recordProjects({ ...RECORDS, orchard: SPACE_B }, [entered("orchard", SPACE_B, 1)]);
		expect(decide([op])).toEqual({ sent: [], held: [] });
	});

	it("is not held when the first record does not approve where the copy came from", async () => {
		const op = memory("key:unapproved", {
			project: "orchard",
			origin: LOCAL,
			identity: "https://example.test/team/orchard.git",
		});
		await recordProjects({ ...RECORDS, orchard: SPACE_A }, [entered("orchard", SPACE_A, 1)]);
		expect(decide([op])).toEqual({ sent: [], held: [] });
	});

	it("is not held when its groups put the Project in different Spaces", async () => {
		const op = memory("key:disputed", orchard);
		useConfig({ sync_coordinator_url: COORDINATOR, sync_coordinator_groups: [GROUP, "group-2"] });
		await recordProjects({ orchard: SPACE_A });
		await confirmTestProjectSpaces(db, {
			coordinatorUrl: COORDINATOR,
			groupId: "group-2",
			records: { orchard: SPACE_B },
		});
		expect(decide([op])).toEqual({ sent: [], held: [] });
	});

	it("is not held after a removal read by a release candidate that kept no refile notices", async () => {
		const op = memory("key:removed", orchard);
		await recordProjects(RECORDS, [
			{ revision: 1, project_name: "orchard", left_scope_id: SPACE_A },
		]);
		db.prepare("DELETE FROM project_space_refiles").run();
		expect(decide([op])).toEqual({ sent: [], held: [] });
	});

	it("is not held when its Project was recorded in a Space this device has left", async () => {
		const op = memory("key:elsewhere", orchard);
		await recordProjects(RECORDS, [entered("orchard", SPACE_B, 1)]);
		expect(decide([op])).toEqual({ sent: [], held: [] });
	});

	it("is not held when its session names another Project, which no record can settle", async () => {
		const op = memory("key:two-names", orchard);
		db.prepare("UPDATE sessions SET project = 'garden'").run();
		await recordProjects(RECORDS);
		expect(decide([op])).toEqual({ sent: [], held: [] });
	});

	it("is not held when its session's Project is recorded elsewhere", async () => {
		const op = memory("key:two-names", orchard);
		db.prepare("UPDATE sessions SET project = 'meadow'").run();
		await recordProjects(RECORDS);
		expect(decide([op])).toEqual({ sent: [], held: [] });
	});

	it("is left out of a snapshot, which other Projects still get", async () => {
		memory("key:waiting", orchard);
		memory("key:other", { project: "garden", origin: LOCAL, chosen: true });
		await recordProjects(RECORDS);
		expect(snapshotKeys()).toEqual(["key:other"]);
	});
});

/* An earlier version's Project change renamed the session and left the memory's own Project. Both
 * names can be recorded in one Space whose members filter by Project, so the record check alone
 * would send the copy to devices that were never approved for it. */
describe("a copy whose memory and session name different Projects", () => {
	const BOTH_NAMES = { garden: SPACE_A, orchard: SPACE_A };
	const own = { origin: LOCAL, chosen: true };
	const conflicting = (key: string, origin = LOCAL) =>
		memory(key, { ...own, project: "garden", sessionProject: "orchard", origin });
	const undisputed = (key: string) => memory(key, { ...own, project: "garden" });
	const retry = (ops: ReplicationOp[]) =>
		opsStillSendableToPeer(db, ops, PEER, LOCAL).map((op) => op.entity_id);

	it("stays here while the copies around it go out and the cursor moves past it", async () => {
		const ops = [undisputed("key:a"), conflicting("key:b"), undisputed("key:c")];
		await recordProjects(BOTH_NAMES);
		const held: string[] = [];
		const [allowed, cursor, skipped] = filterReplicationOpsForSyncWithStatus(db, ops, PEER, {
			localDeviceId: LOCAL,
			onProjectMoveHeld: (op) => held.push(op.op_id),
		});
		expect(allowed.map((op) => op.entity_id)).toEqual(["key:a", "key:c"]);
		expect(held).toEqual([]);
		expect(cursor).toBe(`${STAMP}|op-key:c`);
		// The peer can read this answer, so it names neither Project.
		expect(skipped).toMatchObject({ reason: "scope_filter", skipped_count: 1 });
		expect(skipped).not.toHaveProperty("project");
		expect(snapshotKeys()).toEqual(["key:a", "key:c"]);
	});

	it.each([
		["received from its author", AUTHOR],
		["with an origin that names no device", "local"],
	])("is not forwarded when it was %s", async (_, origin) => {
		const ops = [conflicting("key:relayed", origin)];
		await recordProjects(BOTH_NAMES);
		expect(sendable(ops)).toEqual([]);
		expect(snapshotKeys()).toEqual([]);
	});

	it("is passed over on a device without a coordinator, where other copies wait", () => {
		const ops = [conflicting("key:b"), undisputed("key:c")];
		useConfig({});
		const held: string[] = [];
		expect(sendable(ops, held)).toEqual([]);
		expect(held).toEqual(["op-key:c"]);
		expect(() => snapshotKeys()).toThrow(TransferPausedError);
	});

	it("is left out of a batch that was ready before the names came apart", async () => {
		const ops = [undisputed("key:a"), undisputed("key:b")];
		await recordProjects(BOTH_NAMES);
		expect(retry(ops)).toEqual(["key:a", "key:b"]);
		db.prepare(`UPDATE sessions SET project = 'orchard' WHERE id =
			(SELECT session_id FROM memory_items WHERE import_key = 'key:b')`).run();
		expect(retry(ops)).toEqual(["key:a"]);
	});

	it("stays here when a backfill records an op for it", async () => {
		conflicting("key:b");
		undisputed("key:c");
		db.exec("DELETE FROM replication_op_copies");
		await recordProjects(BOTH_NAMES);
		expect(backfillReplicationOps(db)).toBe(2);
		const [ops] = loadReplicationOpsSince(db, null, 50, LOCAL, SPACE_A);
		expect(ops.map((op) => op.entity_id).sort()).toEqual(["key:b", "key:c"]);
		expect(sendable(ops)).toEqual(["key:c"]);
		expect(retry(ops)).toEqual(["key:c"]);
	});

	it("leaves its old Space in a move, while its content stays out of the new one", async () => {
		conflicting("key:b");
		undisputed("key:c");
		await recordProjects({ garden: SPACE_B, orchard: SPACE_B });
		for (const memoryId of db.prepare("SELECT id FROM memory_items").pluck().all() as number[])
			recordScopeReassignment(db, {
				memoryId,
				operationId: `move-${memoryId}`,
				oldScopeId: SPACE_A,
				newScopeId: SPACE_B,
				deviceId: LOCAL,
			});
		const sent = (scopeId: string) => {
			const [ops] = loadReplicationOpsSince(db, null, 50, LOCAL, scopeId);
			expect(ops).toHaveLength(2);
			const options = { localDeviceId: LOCAL, supportsReassignScope: true };
			const [allowed] = filterReplicationOpsForSyncWithStatus(db, ops, PEER, options);
			return allowed.map((op) => op.entity_id).sort();
		};
		expect(sent(SPACE_A)).toEqual(["key:b", "key:c"]);
		expect(sent(SPACE_B)).toEqual(["key:c"]);
	});

	it("still sends its deletion, without content", async () => {
		const op = conflicting("key:b");
		db.exec(`UPDATE memory_items SET active = 0, deleted_at = '${STAMP}'`);
		await recordProjects(BOTH_NAMES);
		expect(sendable([{ ...op, op_type: "delete" }])).toEqual(["key:b"]);
		expect(snapshotItems()).toMatchObject([{ entity_id: "key:b", op_type: "delete" }]);
		expect(snapshotItems()[0]?.payload_json).not.toMatch(/body|garden|orchard/);
	});

	it.each([
		["the memory names no Project", { project: null }, {}],
		["the memory's Project is blank", { project: " " }, {}],
		["the names differ only in surrounding spaces", { project: " garden " }, {}],
		["the session names no Project", {}, { project: null }],
	])("goes out as before when %s", async (_, memoryNames, sessionNames) => {
		const op = undisputed("key:a");
		for (const [table, names] of [
			["memory_items", memoryNames],
			["sessions", sessionNames],
		] as const)
			if ("project" in names) db.prepare(`UPDATE ${table} SET project = ?`).run(names.project);
		await recordProjects(BOTH_NAMES);
		expect(sendable([op])).toEqual(["key:a"]);
		expect(snapshotKeys()).toEqual(["key:a"]);
	});
});

describe("copies captured before this device enrolled", () => {
	it.each(["local", ""])("files a copy with origin %j as this device's own", async (origin) => {
		const ops = [
			memory("key:pre-folder", { project: "garden", origin: LOCAL }),
			memory("key:pre-chosen", { project: "garden", origin: LOCAL, chosen: true }),
		];
		db.prepare("UPDATE memory_items SET origin_device_id = ?").run(origin);
		await recordProjects(RECORDS);
		expect(sendable(ops)).toEqual(["key:pre-chosen"]);
		expect(snapshotKeys()).toEqual(["key:pre-chosen"]);
	});
});

const recheck = (op: ReplicationOp | undefined) =>
	`op ${op?.op_id}: ${PROJECT_SPACE_RECHECK_ERROR}`;

/** The clock moves on, so the next confirmation is later than any refusal before it. */
const laterConfirmation = () => vi.setSystemTime(Date.now() + 1_000);

const snapshotItem = (key: string, project: string): SyncMemorySnapshotItem => {
	const op = upsertOp(key, project, PEER);
	return {
		entity_id: key,
		op_type: "upsert",
		payload_json: op.payload_json,
		clock_rev: 1,
		clock_updated_at: STAMP,
		clock_device_id: PEER,
	};
};
const secondSnapshot = {
	reset_required: true as const,
	reason: "stale_cursor" as const,
	generation: 2,
	snapshot_id: "snap-2",
	baseline_cursor: BASELINE,
	retained_floor_cursor: null,
	scope_id: SPACE_A,
};
const storedKeys = () =>
	db.prepare("SELECT import_key FROM memory_items ORDER BY import_key").pluck().all();
const snapshotPaths = [
	["a replacing snapshot", applyBootstrapSnapshot],
	["a merged snapshot", mergeBootstrapSnapshot],
] as const;

describe("the receiver's check of arrivals in a coordinator Space", () => {
	beforeEach(() => vi.useFakeTimers({ toFake: ["Date"], now: new Date(STAMP) }));
	afterEach(() => vi.useRealTimers());

	it("refuses an arrival its own record does not put there and applies the rest of the batch", async () => {
		await recordProjects(RECORDS);
		const ops = [
			upsertOp("key:in-a", "garden", PEER),
			upsertOp("key:meadow-in-a", "meadow", PEER),
			upsertOp("key:no-record", "orchard", PEER),
			upsertOp("key:meadow-in-b", "meadow", PEER, SPACE_B),
		];
		const held = applyFromPeer(ops);
		expect(held).toMatchObject({ applied: 2, errors: [recheck(ops[1]), recheck(ops[2])] });
		// Records confirmed after the refusal still disagree, so the refusal is final.
		laterConfirmation();
		await recordProjects(RECORDS);
		expect(applyFromPeer(ops)).toMatchObject({
			applied: 0,
			skipped: 4,
			errors: [],
		});
		const stored = db.prepare("SELECT import_key FROM memory_items ORDER BY import_key").pluck();
		expect(stored.all()).toEqual(["key:in-a", "key:meadow-in-b"]);
		// Refused ops stay unrecorded, so a later delivery under a matching record still applies.
		const recorded = db.prepare("SELECT op_id FROM replication_ops ORDER BY op_id").pluck().all();
		expect(recorded).toEqual(["op-key:in-a", "op-key:meadow-in-b"]);
	});

	it("fails arrivals while its records are unconfirmed, so the cursor waits", async () => {
		await recordProjects(RECORDS);
		await failRefresh();
		const result = applyFromPeer([upsertOp("key:in-a", "garden", PEER)]);
		expect(result.applied).toBe(0);
		expect(result.errors).toEqual(["op op-key:in-a: project_space_records_unconfirmed"]);
	});

	it.each(snapshotPaths)(
		"holds %s that its records refuse in part, until records read since it arrived accept it",
		async (_name, apply) => {
			await recordProjects(RECORDS);
			const items = [snapshotItem("key:in-a", "garden"), snapshotItem("key:new", "orchard")];
			// The sender's records are newer: orchard entered the Space after this device last read them.
			expect(() => apply(db, PEER, items, secondSnapshot, undefined, snapshotSender())).toThrow(
				SnapshotRecordsOutdatedError,
			);
			expect(storedKeys()).toEqual([]);
			expect(getReplicationCursor(db, PEER, SPACE_A)).toEqual([null, null]);
			expect(getSyncResetState(db, SPACE_A).snapshot_id).toBe("snap-1");

			await recordProjects({ ...RECORDS, orchard: SPACE_A });
			const records = { recordsReadSinceArrival: () => true };
			const result = apply(db, PEER, items, secondSnapshot, undefined, {
				...records,
				...snapshotSender(),
			});
			expect(result).toMatchObject({ ok: true, applied: 2 });
			expect(storedKeys()).toEqual(["key:in-a", "key:new"]);
			expect(getReplicationCursor(db, PEER, SPACE_A)[0]).toBe(BASELINE);
		},
	);

	it.each(snapshotPaths)(
		"leaves an item out of %s when records read since it arrived refuse it",
		async (_name, apply) => {
			await recordProjects(RECORDS);
			const items = [
				snapshotItem("key:in-a", "garden"),
				snapshotItem("key:meadow-in-a", "meadow"),
				snapshotItem("key:no-record", "orchard"),
			];
			const records = { recordsReadSinceArrival: () => true };
			const result = apply(db, PEER, items, secondSnapshot, undefined, {
				...records,
				...snapshotSender(),
			});
			expect(result).toMatchObject({ ok: true, applied: 1 });
			expect(storedKeys()).toEqual(["key:in-a"]);
			expect(getReplicationCursor(db, PEER, SPACE_A)[0]).toBe(BASELINE);
		},
	);

	it("pauses a snapshot whose records are unconfirmed", async () => {
		await recordProjects(RECORDS);
		await failRefresh();
		const items = [snapshotItem("key:in-a", "garden")];
		const records = { recordsReadSinceArrival: () => true };
		expect(() =>
			applyBootstrapSnapshot(db, PEER, items, secondSnapshot, undefined, {
				...records,
				...snapshotSender(),
			}),
		).toThrow(TransferPausedError);
	});

	it("pauses an unconfirmed snapshot that holds nothing to check, keeping its copies", async () => {
		await recordProjects(RECORDS);
		applyFromPeer([upsertOp("key:in-a", "garden", PEER)]);
		await failRefresh();
		const reset = {
			reset_required: true as const,
			reason: "stale_cursor" as const,
			generation: 2,
			snapshot_id: "snap-2",
			baseline_cursor: BASELINE,
			retained_floor_cursor: null,
			scope_id: SPACE_A,
		};
		expect(() => applyBootstrapSnapshot(db, PEER, [], reset, undefined, snapshotSender())).toThrow(
			TransferPausedError,
		);
		const stored = db.prepare("SELECT import_key FROM memory_items WHERE active = 1").pluck();
		expect(stored.all()).toEqual(["key:in-a"]);
	});
});

describe("one decision about an arriving memory, however it arrives", () => {
	beforeEach(() => vi.useFakeTimers({ toFake: ["Date"], now: new Date(STAMP) }));
	afterEach(() => vi.useRealTimers());

	type Answer = "accepts" | "refuses" | "waits";
	const arriving = (project: string | undefined) => {
		const op = upsertOp("key:arriving", project ?? "", PEER);
		const { project: named, ...content } = JSON.parse(op.payload_json ?? "{}");
		const payload = { ...content, ...(project === undefined ? {} : { project: named }) };
		return {
			...op,
			op_id: "op-arriving",
			clock_rev: 2,
			payload_json: toJson({ ...payload, title: "arrived" }),
		};
	};
	const arrived = () =>
		db.prepare("SELECT 1 FROM memory_items WHERE title = 'arrived' AND active = 1").get()
			? "accepts"
			: "refuses";
	const change = (op: ReplicationOp): Answer =>
		applyFromPeer([op]).errors.length > 0 ? "waits" : arrived();
	const snapshot =
		(apply: (typeof snapshotPaths)[number][1]) =>
		(op: ReplicationOp, readSince: boolean): Answer => {
			const records = { recordsReadSinceArrival: () => readSince, ...snapshotSender() };
			const item = { ...op, op_type: op.op_type as "upsert" | "delete" };
			try {
				apply(db, PEER, [item], secondSnapshot, undefined, records);
			} catch (error) {
				expect(error).toBeInstanceOf(TransferPausedError);
				return "waits";
			}
			return arrived();
		};

	const cases: [string, string | undefined, boolean, Answer, Answer][] = [
		["a Project recorded in this Space", "garden", false, "accepts", "accepts"],
		["the same name with spaces around it", " garden ", false, "accepts", "accepts"],
		["a Project recorded in another Space", "meadow", false, "waits", "refuses"],
		["a Project without a record", "orchard", false, "waits", "refuses"],
		["no Project name", undefined, false, "waits", "refuses"],
		["an empty Project name", "  ", false, "waits", "refuses"],
		["another Project than the copy held here", "meadow", true, "waits", "refuses"],
	];
	describe.each([
		["a change", change],
		...snapshotPaths.map(([name, apply]) => [name, snapshot(apply)] as const),
	] as const)("%s", (name, arrive) => {
		const hold = () => applyFromPeer([upsertOp("key:arriving", "garden", PEER)]);

		it.each(cases)("with %s", async (_case, project, held, first, afterRead) => {
			await recordProjects(RECORDS);
			if (held) hold();
			expect(arrive(arriving(project), false)).toBe(first);
			laterConfirmation();
			await recordProjects(RECORDS);
			expect(arrive(arriving(project), true)).toBe(afterRead);
		});

		it("waits while the records aren't confirmed, whatever they say", async () => {
			await recordProjects(RECORDS);
			await failRefresh();
			for (const project of ["garden", "meadow", undefined])
				expect(arrive(arriving(project), true)).toBe("waits");
		});

		// A snapshot refuses a deletion that carries no content as invalid.
		it.each(name === "a change" ? [true, false] : [true])(
			"always takes a deletion (with content: %s)",
			async (content) => {
				await recordProjects(RECORDS);
				hold();
				laterConfirmation();
				await recordProjects({ ...RECORDS, garden: SPACE_B });
				const op = arriving("garden");
				const payload = content ? op.payload_json : null;
				arrive({ ...op, op_type: "delete", payload_json: payload }, true);
				const active = "SELECT 1 FROM memory_items WHERE import_key = ? AND active = 1";
				expect(db.prepare(active).get(op.entity_id)).toBeUndefined();
			},
		);

		it("takes the Project from a copy held here only for a change", async () => {
			await recordProjects(RECORDS);
			hold();
			const takesIt = name === "a change";
			expect(arrive(arriving(undefined), true)).toBe(takesIt ? "accepts" : "refuses");
		});
	});
});

it("pauses a snapshot of a Space whose kind of manager it doesn't know, keeping its copies", async () => {
	await recordProjects(RECORDS);
	applyFromPeer([upsertOp("key:in-a", "garden", PEER)]);
	db.prepare("UPDATE replication_scopes SET authority_type = 'future'").run();
	const reset = {
		reset_required: true as const,
		reason: "initial_bootstrap" as const,
		generation: 1,
		snapshot_id: "snap-1",
		baseline_cursor: null,
		retained_floor_cursor: null,
		scope_id: SPACE_A,
	};
	expect(() => applyBootstrapSnapshot(db, PEER, [], reset, undefined, snapshotSender())).toThrow(
		TransferPausedError,
	);
	const stored = db.prepare("SELECT import_key FROM memory_items WHERE active = 1").pluck();
	expect(stored.all()).toEqual(["key:in-a"]);
});

describe("removal notices for a Project that left a Space", () => {
	it("deletes other authors' copies locally, keeps this device's own, and marks the notice applied", async () => {
		seedCopies();
		const opsBefore = db.prepare("SELECT COUNT(*) FROM replication_ops").pluck().get();
		await recordProjects({ garden: SPACE_B }, [
			{ revision: 2, project_name: "garden", left_scope_id: SPACE_A },
		]);
		expect(readPendingProjectSpaceRemovals(db, AUTHORITY)).toHaveLength(1);
		const deleted = applyProjectSpaceRemovals(db);
		expect(deleted).toHaveLength(1);
		const left = db
			.prepare("SELECT import_key FROM memory_items WHERE project = 'garden' ORDER BY import_key")
			.pluck()
			.all();
		// Its own copies wait for this device to refile them as their author.
		expect(left).toEqual(["key:own-chosen", "key:own-folder"]);
		// Other projects' copies in the Space stay.
		expect(db.prepare("SELECT COUNT(*) FROM memory_items").pluck().get()).toBe(4);
		expect(db.prepare("SELECT COUNT(*) FROM replication_ops").pluck().get()).toBe(opsBefore);
		expect(readPendingProjectSpaceRemovals(db, AUTHORITY)).toEqual([]);
	});

	it("applies pending notices at the start of each pass, even when the coordinator is unreachable", async () => {
		seedCopies();
		await recordProjects({ garden: SPACE_B }, [
			{ revision: 2, project_name: "garden", left_scope_id: SPACE_A },
		]);
		vi.stubEnv("CODEMEM_KEYS_DIR", join(dir, "keys"));
		await refreshProjectSpacesForSync(db, { keysDir: join(dir, "keys") });
		expect(db.prepare("SELECT COUNT(*) FROM memory_items").pluck().get()).toBe(4);
		expect(readPendingProjectSpaceRemovals(db, AUTHORITY)).toEqual([]);
		// The refresh itself failed and left the records unconfirmed.
		expect(projectSpaceCacheConfirmedAt(db, AUTHORITY)).toBeNull();
	});

	it("keeps the last confirmation when the caller stops the refresh", async () => {
		await recordProjects(RECORDS);
		const confirmed = projectSpaceCacheConfirmedAt(db, AUTHORITY);
		vi.stubEnv("CODEMEM_KEYS_DIR", join(dir, "keys"));
		const gone = new AbortController();
		gone.abort();

		await refreshProjectSpacesForSync(db, { keysDir: join(dir, "keys"), signal: gone.signal });

		expect(confirmed).toEqual(expect.any(String));
		expect(projectSpaceCacheConfirmedAt(db, AUTHORITY)).toBe(confirmed);
	});

	it("waits for records a full refresh confirms before applying a notice", async () => {
		seedCopies();
		await recordProjects(RECORDS);
		// The refresh stops at the page limit: it keeps garden's notice but not its new record.
		await refreshProjectSpaceCache(db, AUTHORITY, async ({ nonce, afterRevision }) => {
			const revision = afterRevision + 1;
			return {
				version: 1,
				scope_ids: [SPACE_A, SPACE_B],
				records: [{ project_name: "garden", scope_id: SPACE_B, approved_remotes: [], revision }],
				changes: [
					revision === 1
						? { revision, project_name: "garden", left_scope_id: SPACE_A }
						: { revision, project_name: "other", left_scope_id: null },
				],
				complete: false,
				request_nonce: nonce,
			};
		});
		expect(projectSpaceCacheConfirmedAt(db, AUTHORITY)).toBeNull();

		// The stale record still names Space A, which must not settle the notice.
		expect(applyProjectSpaceRemovals(db)).toEqual([]);
		expect(readPendingProjectSpaceRemovals(db, AUTHORITY)).toHaveLength(1);

		await recordProjects({ ...RECORDS, garden: SPACE_B });
		expect(applyProjectSpaceRemovals(db)).toHaveLength(1);
		expect(
			db
				.prepare("SELECT COUNT(*) FROM memory_items WHERE import_key = 'key:received'")
				.pluck()
				.get(),
		).toBe(0);
		expect(readPendingProjectSpaceRemovals(db, AUTHORITY)).toEqual([]);
	});

	it("keeps copies when the Project's record names the old Space again", async () => {
		seedCopies();
		await recordProjects({ garden: SPACE_A }, [
			{ revision: 2, project_name: "garden", left_scope_id: SPACE_A },
		]);
		expect(applyProjectSpaceRemovals(db)).toEqual([]);
		expect(db.prepare("SELECT COUNT(*) FROM memory_items").pluck().get()).toBe(5);
		expect(readPendingProjectSpaceRemovals(db, AUTHORITY)).toEqual([]);
	});
});

describe("the deletion of a copy that a removal notice takes off this device", () => {
	const KEY = "key:received";
	const DELETED_AT = "2026-12-20T00:00:00.000Z";

	/** The peer's memory, held here as its deletion left it. */
	function deletedCopy(change = "") {
		memory(KEY, { project: "garden", origin: PEER });
		db.prepare("UPDATE memory_items SET active = 0, deleted_at = ?, updated_at = ?, rev = 2").run(
			DELETED_AT,
			DELETED_AT,
		);
		if (change) db.exec(`UPDATE memory_items SET ${change}`);
	}

	async function leaveSpace() {
		await recordProjects({ garden: SPACE_B }, [
			{ revision: 2, project_name: "garden", left_scope_id: SPACE_A },
		]);
		expect(applyProjectSpaceRemovals(db)).toHaveLength(1);
	}

	const deletions = () =>
		db
			.prepare(`SELECT import_key, scope_id, author_device_id, clock_rev, verified
				FROM memory_tombstones`)
			.all();
	const recorded = (rev: number) => ({
		import_key: KEY,
		scope_id: SPACE_A,
		author_device_id: `dropped-row:${PEER}`,
		clock_rev: rev,
		verified: 1,
	});

	it("is recorded where no read by device finds it, and refuses the text that the row refused", async () => {
		deletedCopy();
		await leaveSpace();
		expect(deletions()).toEqual([recorded(2)]);
		await recordProjects({ garden: SPACE_A });
		const again = {
			...upsertOp(KEY, "garden", PEER),
			op_id: "again",
			clock_updated_at: DELETED_AT,
		};
		const item: SyncMemorySnapshotItem = {
			entity_id: KEY,
			op_type: "upsert",
			payload_json: again.payload_json ?? "{}",
			clock_rev: 1,
			clock_updated_at: DELETED_AT,
			clock_device_id: PEER,
		};

		expect(deletedBeforeSnapshotItem(db, item, SPACE_A)).toBe(true);
		applyFromPeer([again]);
		expect(db.prepare("SELECT rev, active FROM memory_items").all()).toEqual([]);
	});

	it.each([
		[1, 2],
		[5, 5],
	])("keeps the newer clock when revision %i was recorded before", async (before, after) => {
		deletedCopy();
		db.prepare(`INSERT INTO memory_tombstones(import_key, scope_id, author_device_id, clock_rev,
			clock_updated_at, clock_device_id) VALUES (?, ?, ?, ?, ?, ?)`).run(
			KEY,
			SPACE_A,
			`dropped-row:${PEER}`,
			before,
			DELETED_AT,
			PEER,
		);
		await leaveSpace();
		expect(deletions()).toEqual([recorded(after)]);
	});

	it.each([
		["isn't deleted", "active = 1, deleted_at = NULL"],
		["is active with an old deletion time", "active = 1"],
		["was only hidden here", "deleted_at = NULL"],
		[
			"was left behind by a move",
			`metadata_json = json_set(metadata_json, '$.project_move_retraction_clock',
				json_array(2, updated_at, '${PEER}'))`,
		],
		["names no clock device", "metadata_json = '{}'"],
		["has no import key", "import_key = NULL"],
	])("isn't recorded when the copy %s", async (_case, change) => {
		deletedCopy(change);
		await leaveSpace();
		expect(deletions()).toEqual([]);
	});

	it("isn't recorded when the copy was removed from this device only", async () => {
		deletedCopy();
		const id = Number(db.prepare("SELECT id FROM memory_items").pluck().get());
		db.transaction(() => recordCopyRemovedHere(db, id))();
		await leaveSpace();
		expect(deletions()).toEqual([]);
	});
});

describe.each(RESERVED_IDS)(
	"a record or notice that names %s, which no coordinator manages",
	(id) => {
		const rows = () => db.prepare("SELECT * FROM memory_items ORDER BY id").all();

		it("deletes no copy this device keeps there, and settles the notice", async () => {
			seedCopies();
			db.prepare("UPDATE memory_items SET scope_id = ?").run(id);
			const before = rows();
			// The notice was queued by a version that didn't ignore the ID.
			await recordProjects({ garden: SPACE_B }, [
				{ revision: 2, project_name: "garden", left_scope_id: id },
			]);
			expect(readPendingProjectSpaceRemovals(db, AUTHORITY)).toHaveLength(1);

			expect(applyProjectSpaceRemovals(db)).toEqual([]);

			expect(rows()).toEqual(before);
			expect(readPendingProjectSpaceRemovals(db, AUTHORITY)).toEqual([]);
		});

		it("still deletes others' copies in the Space the Project left for it", async () => {
			seedCopies();
			await recordProjects({ garden: id }, [
				{ revision: 2, project_name: "garden", left_scope_id: SPACE_A, entered_scope_id: id },
			]);

			expect(applyProjectSpaceRemovals(db)).toHaveLength(1);
		});

		it("counts as no record, even where another group records a real Space", async () => {
			const { received } = seedCopies();
			useConfig({
				sync_coordinator_url: COORDINATOR,
				sync_coordinator_groups: [GROUP, "group-2"],
			});
			await recordProjects({ garden: id });
			await confirmTestProjectSpaces(db, {
				coordinatorUrl: COORDINATOR,
				groupId: "group-2",
				records: { garden: SPACE_A },
			});
			expect(loadProjectSpaceRules(db)?.recordFor("garden")).toBeNull();
			expect(sendable([received])).toEqual([]);

			await recordProjects({ garden: SPACE_A });
			expect(sendable([received])).toEqual(["key:received"]);

			useConfig({ sync_coordinator_url: COORDINATOR, sync_coordinator_group: GROUP });
			await recordProjects({ garden: id });
			expect(loadProjectSpaceRules(db)?.recordFor("garden")).toBeNull();
		});
	},
);

describe("settings that change while something is decided", () => {
	/** Runs once for each number of reads that still find the damaged file. */
	function whileRepaired(run: () => void) {
		for (let reads = 1; reads <= 12; reads++) {
			damagedReads.left = reads;
			run();
		}
		damagedReads.left = 0;
	}

	it("never lets a copy out that its Project's record keeps in another Space", async () => {
		const { moved } = seedCopies();
		await recordProjects(RECORDS);
		whileRepaired(() => {
			expect(sendable([moved])).toEqual([]);
			let keys: string[] = [];
			try {
				keys = snapshotKeys();
			} catch (error) {
				expect(error).toBeInstanceOf(TransferPausedError);
			}
			expect(keys).not.toContain("key:moved");
		});
	});

	it("never stores a snapshot's copy that its Project's record keeps in another Space", async () => {
		await recordProjects(RECORDS);
		const items = [snapshotItem("key:elsewhere", "meadow")];
		whileRepaired(() => {
			try {
				applyBootstrapSnapshot(db, PEER, items, secondSnapshot, undefined, {
					recordsReadSinceArrival: () => true,
					...snapshotSender(),
				});
			} catch (error) {
				expect(error).toBeInstanceOf(TransferPausedError);
			}
			expect(db.prepare("SELECT import_key FROM memory_items").all()).toEqual([]);
		});
	});

	it("holds a reply that was ready when the settings name another group", async () => {
		const op = memory("key:elsewhere", { project: "garden", origin: AUTHOR });
		await recordProjects(RECORDS);
		const other = await confirmTestProjectSpaces(db, {
			coordinatorUrl: COORDINATOR,
			groupId: "group-2",
			records: { garden: SPACE_B },
		});
		expect(other).toMatchObject({ status: "refreshed" });
		const reply = prepareReply(db, { peerDeviceId: PEER, localDeviceId: LOCAL });
		reply.carries({ ops: [op], options: {} });
		expect(reply.revision()).toBeNull();
		useConfig({ sync_coordinator_url: COORDINATOR, sync_coordinator_group: "group-2" });
		expect(reply.revision()).toBe("hold");
	});

	it("holds a reply that was ready when the settings file became unreadable", async () => {
		vi.stubEnv("CODEMEM_SYNC_COORDINATOR_URL", COORDINATOR);
		vi.stubEnv("CODEMEM_SYNC_COORDINATOR_GROUP", GROUP);
		const op = memory("key:waiting", { project: "garden", origin: AUTHOR });
		await recordProjects(RECORDS);
		const reply = prepareReply(db, { peerDeviceId: PEER, localDeviceId: LOCAL });
		reply.carries({ ops: [op], options: {} });
		expect(reply.revision()).toBeNull();
		writeFileSync(process.env.CODEMEM_CONFIG ?? "", "{");
		expect(reply.revision()).toBe("hold");
	});
});

describe("how long a records confirmation decides sends", () => {
	/** Moves the last successful refresh back in time, as if no refresh ran since. */
	function confirmedMinutesAgo(minutes: number, groupId = AUTHORITY.groupId) {
		const at = new Date(Date.now() - minutes * 60_000).toISOString();
		db.prepare(
			`UPDATE project_space_cache_state SET last_success_at = ?, last_attempt_at = ?
			 WHERE coordinator_id = ? AND group_id = ?`,
		).run(at, at, AUTHORITY.coordinatorId, groupId);
	}

	it("sends under a confirmation within three sync intervals and holds the copy after them", async () => {
		const op = memory("key:aging", { project: "garden", origin: AUTHOR });
		await recordProjects(RECORDS);
		// The default interval is 120 seconds, so a confirmation lasts six minutes.
		confirmedMinutesAgo(5);
		expect(sendable([op])).toEqual(["key:aging"]);
		confirmedMinutesAgo(7);
		const held: string[] = [];
		expect(sendable([op], held)).toEqual([]);
		expect(held).toEqual([op.op_id]);
		expect(() => snapshotKeys()).toThrow(TransferPausedError);
	});

	it("holds a reply that was ready when the confirmation ran out", async () => {
		vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
		const op = memory("key:waiting", { project: "garden", origin: AUTHOR });
		await recordProjects(RECORDS);
		const reply = prepareReply(db, { peerDeviceId: PEER, localDeviceId: LOCAL });
		reply.carries({ ops: [op], options: {} });
		vi.setSystemTime(Date.now() + 5 * 60_000);
		expect(reply.revision()).toBeNull();
		vi.setSystemTime(Date.now() + 2 * 60_000);
		expect(reply.revision()).toBe("hold");
	});

	it("follows the configured sync interval", async () => {
		const op = memory("key:slow-interval", { project: "garden", origin: AUTHOR });
		useConfig({
			sync_coordinator_url: COORDINATOR,
			sync_coordinator_group: GROUP,
			sync_interval_s: 600,
		});
		await recordProjects(RECORDS);
		confirmedMinutesAgo(25);
		expect(sendable([op])).toEqual(["key:slow-interval"]);
		confirmedMinutesAgo(31);
		expect(sendable([op])).toEqual([]);
	});

	it("holds sends if the clock moves behind the confirmation window", async () => {
		const op = memory("key:future-confirmation", { project: "garden", origin: AUTHOR });
		await recordProjects(RECORDS);
		expect(sendable([op])).toEqual([op.entity_id]);

		confirmedMinutesAgo(-7);

		const held: string[] = [];
		expect(sendable([op], held)).toEqual([]);
		expect(held).toEqual([op.op_id]);
	});

	it("holds sends until every configured group has a recent confirmation", async () => {
		const op = memory("key:multiple-groups", { project: "garden", origin: AUTHOR });
		const otherGroup = "group-2";
		useConfig({
			sync_coordinator_url: COORDINATOR,
			sync_coordinator_groups: [GROUP, otherGroup],
		});
		await recordProjects(RECORDS);
		const held: string[] = [];
		expect(sendable([op], held)).toEqual([]);
		expect(held).toEqual([op.op_id]);

		await confirmTestProjectSpaces(db, {
			coordinatorUrl: COORDINATOR,
			groupId: otherGroup,
			records: {},
		});
		expect(sendable([op])).toEqual([op.entity_id]);

		confirmedMinutesAgo(7, otherGroup);
		expect(sendable([op])).toEqual([]);
	});

	it("holds arrivals on a stale confirmation, so the cursor waits for a refresh", async () => {
		await recordProjects(RECORDS);
		confirmedMinutesAgo(7);
		const result = applyFromPeer([upsertOp("key:late", "garden", PEER)]);
		expect(result.applied).toBe(0);
		expect(result.errors).toEqual(["op op-key:late: project_space_records_unconfirmed"]);
	});
});

describe("received copies whose origin names no device", () => {
	/** A copy sync stored from a peer that kept a `local` or blank origin. */
	function receivedUnattributed(key: string, origin: string) {
		const op = memory(key, { project: "garden", origin });
		db.prepare(
			`UPDATE sessions SET user = 'sync', tool_version = 'sync_replication'
			 WHERE id = (SELECT session_id FROM memory_items WHERE import_key = ?)`,
		).run(key);
		return op;
	}

	it.each(["local", ""])(
		"leaves the old Space with a removal notice for origin %j",
		async (origin) => {
			receivedUnattributed("key:peer-unattributed", origin);
			memory("key:own-unattributed", { project: "garden", origin });
			await recordProjects({ garden: SPACE_B }, [
				{ revision: 2, project_name: "garden", left_scope_id: SPACE_A },
			]);

			expect(applyProjectSpaceRemovals(db)).toHaveLength(1);
			const left = db.prepare("SELECT import_key FROM memory_items").pluck().all();
			// This device's own unattributed copy stays for it to refile as the author.
			expect(left).toEqual(["key:own-unattributed"]);
		},
	);

	it("goes out as a received copy, without this device's filing check", async () => {
		const op = receivedUnattributed("key:peer-folder", "local");
		await recordProjects(RECORDS);

		// A copy of this device's own named by folder would stay on the device.
		expect(sendable([op])).toEqual(["key:peer-folder"]);
	});
});

describe("an arrival refused under records older than its sender's", () => {
	beforeEach(() => vi.useFakeTimers({ toFake: ["Date"], now: new Date(STAMP) }));
	afterEach(() => vi.useRealTimers());

	const orchard = () => upsertOp("key:orchard", "orchard", PEER);
	const stored = () => db.prepare("SELECT import_key FROM memory_items").pluck().all();

	it("is held until this device's records catch up, then applies", async () => {
		await recordProjects(RECORDS);
		// The sender already holds orchard's new record in Space A. This device does not yet.
		expect(applyFromPeer([orchard()]).errors).toEqual([recheck(orchard())]);
		laterConfirmation();
		await recordProjects({ ...RECORDS, orchard: SPACE_A });
		expect(applyFromPeer([orchard()])).toMatchObject({ applied: 1, errors: [] });
		expect(stored()).toEqual(["key:orchard"]);
	});

	it("replaces several older copies only once the arrival is accepted", async () => {
		const older = [1, 2].map(() => memory("key:twice", { project: "meadow", origin: PEER }));
		const newer = { ...upsertOp("key:twice", "meadow", PEER), op_id: "op-newer", clock_rev: 3 };
		const revisions = () => db.prepare("SELECT rev FROM memory_items").pluck().all();
		await recordProjects(RECORDS);
		const keepsThem = () => expect(revisions()).toEqual(older.map((op) => op.clock_rev));
		expect(applyFromPeer([newer]).errors).toEqual([recheck(newer)]);
		keepsThem();
		laterConfirmation();
		await recordProjects(RECORDS);
		expect(applyFromPeer([newer])).toMatchObject({ applied: 0, skipped: 1, errors: [] });
		keepsThem();
		await recordProjects({ ...RECORDS, meadow: SPACE_A });
		expect(applyFromPeer([newer])).toMatchObject({ applied: 1, errors: [] });
		expect(revisions()).toEqual([3]);
	});

	it("stays held when the only confirmation was read before the refusal", async () => {
		await recordProjects(RECORDS);
		laterConfirmation();
		await confirmTestProjectSpaces(db, {
			coordinatorUrl: COORDINATOR,
			groupId: GROUP,
			records: RECORDS,
			// The op arrives while this read is in flight, so the reply may predate the sender's.
			beforeReply: () => {
				laterConfirmation();
				expect(applyFromPeer([orchard()]).errors).toEqual([recheck(orchard())]);
			},
		});
		expect(applyFromPeer([orchard()]).errors).toEqual([recheck(orchard())]);
		expect(stored()).toEqual([]);
	});

	it("keeps a settled refusal final while a newer one in the same batch waits", async () => {
		const pasture = () => upsertOp("key:pasture", "pasture", PEER);
		await recordProjects(RECORDS);
		expect(applyFromPeer([orchard()]).errors).toEqual([recheck(orchard())]);
		laterConfirmation();
		await recordProjects(RECORDS);
		// Orchard's refusal is final now. Pasture is first refused after that read, so it waits.
		vi.setSystemTime(Date.now() + 1);
		for (let pass = 0; pass < 2; pass += 1)
			expect(applyFromPeer([orchard(), pasture()]).errors).toEqual([recheck(pasture())]);
		laterConfirmation();
		await recordProjects(RECORDS);
		expect(applyFromPeer([orchard(), pasture()])).toMatchObject({
			skipped: 2,
			errors: [],
		});
	});

	it("asks for a refresh only after it holds an arrival", async () => {
		await recordProjects(RECORDS);
		const options = { keysDir: join(dir, "keys") };
		await refreshRequestedProjectSpaces(db, options);
		expect(projectSpaceCacheConfirmedAt(db, AUTHORITY)).not.toBeNull();
		applyFromPeer([orchard()]);
		await refreshRequestedProjectSpaces(db, options);
		// The coordinator is unreachable here, so the refresh it asked for is recorded as failed.
		expect(projectSpaceCacheConfirmedAt(db, AUTHORITY)).toBeNull();
	});
});

describe("a held arrival after a failed refresh", () => {
	beforeEach(() => {
		withCoordinator();
		vi.useFakeTimers({ toFake: ["Date"], now: new Date(STAMP) });
	});
	afterEach(() => vi.useRealTimers());

	const lastAttempt = () =>
		db.prepare("SELECT last_attempt_at FROM project_space_cache_state").pluck().get();

	it("asks for another refresh when the retry finds the records unconfirmed", async () => {
		const op = upsertOp("key:orchard", "orchard", PEER);
		await recordProjects({ pasture: SPACE_A });
		const options = { keysDir: join(dir, "keys") };
		applyFromPeer([op]);
		await refreshRequestedProjectSpaces(db, options);
		expect(projectSpaceCacheConfirmedAt(db, AUTHORITY)).toBeNull();
		const failedAt = lastAttempt();

		vi.setSystemTime(Date.now() + 60_000);
		expect(applyFromPeer([op]).errors).toHaveLength(1);
		await refreshRequestedProjectSpaces(db, options);
		expect(lastAttempt()).not.toBe(failedAt);
	});
});

describe("a Project a 0.51 Space move committed, with its record in the old Space", () => {
	beforeEach(() => vi.useFakeTimers({ toFake: ["Date"], now: new Date(STAMP) }));
	afterEach(() => vi.useRealTimers());

	let destination: string;
	beforeEach(async () => {
		destination = installTestCommittedSpaceMove(db, {
			groupId: GROUP,
			sourceScopeId: SPACE_A,
			projectName: "garden",
			deviceId: LOCAL,
		});
		// The move's destination is a Project this device holds, and the peer is not in.
		db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, coordinator_id,
			group_id, membership_epoch, status, created_at, updated_at)
			VALUES (?, 'garden', 'managed_project', 'coordinator', 'coordinator-1', ?, 1, 'active', ?, ?)`).run(
			destination,
			GROUP,
			STAMP,
			STAMP,
		);
		db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch,
			updated_at) VALUES (?, ?, 'member', 'active', 1, ?)`).run(destination, LOCAL, STAMP);
		await refreshTestScopeRows(db, {}, { keysDir: join(dir, "keys") });
		await recordProjects({ garden: SPACE_A });
	});

	it("sends a copy where the record puts it, to a peer outside the move's destination", () => {
		const { received } = seedCopies();
		expect(sendable([received])).toEqual(["key:received"]);
	});

	it("files an arrival in the record's Space, not the move's destination", () => {
		const op = upsertOp("key:arrival", "garden", PEER);
		expect(applyFromPeer([op])).toMatchObject({ applied: 1, errors: [] });
		const scopes = db.prepare("SELECT scope_id FROM memory_items WHERE import_key = ?").pluck();
		expect(scopes.all("key:arrival")).toEqual([SPACE_A]);
		expect(scopes.all("key:arrival")).not.toContain(destination);
	});

	it("holds an arrival of a Project with no record, by the record rule", () => {
		const op = upsertOp("key:no-record", "orchard", PEER);
		expect(applyFromPeer([op])).toMatchObject({
			applied: 0,
			errors: [recheck(op)],
		});
	});
});

describe("a Space a 0.51 move paused while it waited for confirmations", () => {
	beforeEach(() => vi.useFakeTimers({ toFake: ["Date"], now: new Date(STAMP) }));
	afterEach(() => vi.useRealTimers());

	beforeEach(async () => {
		installTestPendingSpaceMove(db, {
			groupId: GROUP,
			sourceScopeId: SPACE_A,
			projectName: "garden",
			deviceId: LOCAL,
			coordinatorId: "coordinator-1",
		});
		// A move this device committed before the upgrade, out of another Space.
		installTestCommittedSpaceMove(db, {
			groupId: GROUP,
			sourceScopeId: SPACE_B,
			projectName: "meadow",
			deviceId: LOCAL,
		});
		await recordProjects(RECORDS);
	});

	it("is released on upgrade, then sends and accepts only what the records allow", () => {
		const ops = Object.values(seedCopies());
		// What 0.51 left behind: every copy in the Space is held, and snapshots are paused.
		expect(sendable(ops)).toEqual([]);
		expect(() => snapshotKeys()).toThrow(TransferPausedError);

		releaseSpaceMovePauses(db);

		expect(legacySourceTransportScopes(db)?.size ?? 0).toBe(0);
		expect(readLegacySourceHistoryState(db, SPACE_A).kind).toBe("installed");
		expect(sendable(ops)).toEqual(["key:received", "key:own-chosen"]);
		expect(snapshotKeys().sort()).toEqual(["key:own-chosen", "key:received"]);
		const arrival = upsertOp("key:arrival", "garden", PEER);
		const unrecorded = upsertOp("key:no-record", "orchard", PEER);
		expect(applyFromPeer([arrival, unrecorded])).toMatchObject({
			applied: 1,
			errors: [recheck(unrecorded)],
		});
		// The committed move keeps its Project name, which the split review suggests from.
		expect(readCommittedSpaceAttachments(db, SPACE_B).map((move) => move.projectName)).toEqual([
			"meadow",
		]);
	});
});

describe("a Space move this device committed before the upgrade", () => {
	it("keeps its Project name and review suggestion through a coordinator refresh that fails", async () => {
		const destination = installTestCommittedSpaceMove(db, {
			groupId: GROUP,
			sourceScopeId: SPACE_B,
			projectName: "meadow",
			deviceId: LOCAL,
		});
		// meadow is split: one memory in Space A, one in the Space the move left.
		memory("key:meadow-a", { project: "meadow", origin: LOCAL });
		db.prepare("UPDATE memory_items SET scope_id = ? WHERE import_key = 'key:meadow-a'").run(
			SPACE_A,
		);
		memory("key:meadow-b", { project: "meadow", origin: LOCAL });
		db.prepare("UPDATE memory_items SET scope_id = ? WHERE import_key = 'key:meadow-b'").run(
			SPACE_B,
		);
		await recordProjects({});
		releaseSpaceMovePauses(db);
		const suggested = () =>
			listTestSplitReview(db).items.find((item) => item.project_name === "meadow");
		expect(suggested()).toMatchObject({
			suggested_scope_id: destination,
			suggestion_source: "committed_move",
		});
		vi.stubGlobal("fetch", async () => {
			throw new Error("coordinator unreachable");
		});
		try {
			await refreshConfiguredScopeMembershipCache(db, undefined, { keysDir: join(dir, "keys") });
		} finally {
			vi.unstubAllGlobals();
		}

		expect(readLegacySourceHistoryState(db, SPACE_B).kind).toBe("installed");
		expect(readCommittedSpaceAttachments(db, SPACE_B).map((move) => move.projectName)).toEqual([
			"meadow",
		]);
		expect(suggested()).toMatchObject({
			suggested_scope_id: destination,
			suggestion_source: "committed_move",
		});
	});
});

describe("a memory's Project records, when it is sent in a snapshot and when it arrives", () => {
	beforeEach(() => vi.useFakeTimers({ toFake: ["Date"], now: new Date(STAMP) }));
	afterEach(() => vi.useRealTimers());

	/** Whether the item that the memory makes is taken on arrival, where no copy is stored. */
	function accepted(op: ReplicationOp): boolean {
		db.prepare("DELETE FROM memory_items").run();
		const records = { recordsReadSinceArrival: () => true, ...snapshotSender() };
		const item = { ...op, op_type: "upsert" as const };
		mergeBootstrapSnapshot(db, PEER, [item], secondSnapshot, undefined, records);
		return db.prepare("SELECT 1 FROM memory_items WHERE import_key = ?").get(op.entity_id) != null;
	}

	it.each([
		["a Project recorded in this Space", "garden", "garden", true, true],
		["the same name with spaces around it", " garden ", " garden ", true, true],
		["a Project recorded in another Space", "meadow", "meadow", false, false],
		["a Project without a record", "orchard", "orchard", false, false],
		["no Project name", "", "", false, false],
		// The item carries only its session's Project, so only the sender sees both names.
		["two names, one of another Space", "meadow", "garden", false, true],
	])("agrees about %s", async (_case, project, sessionProject, sent, taken) => {
		// Written by the peer that sends it back, so that the author check takes it on arrival.
		const op = memory("key:both-ways", { project, sessionProject, origin: PEER });
		await recordProjects(RECORDS);

		expect(snapshotKeys()).toEqual(sent ? [op.entity_id] : []);
		expect(accepted(op)).toBe(taken);
	});
});
