import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toJson } from "./db.js";
import {
	recordTestLocalIdentity,
	refreshTestScopeRows,
} from "./scope-membership-cache-test-fixtures.js";
import { applyReplicationOps, recordReplicationOp } from "./sync-replication.js";
import { initTestSchema, insertTestPeer, pairedSender } from "./test-utils.js";
import type { ReplicationOp } from "./types.js";

/** Every Space whose authorization the sync code checked, in order. */
const authorizationChecks = vi.hoisted(() => ({ scopes: [] as string[] }));
vi.mock("./scope-membership-cache-read.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./scope-membership-cache-read.js")>();
	return {
		...actual,
		getEffectiveCachedScopeAuthorization: (
			...args: Parameters<typeof actual.getEffectiveCachedScopeAuthorization>
		) => {
			authorizationChecks.scopes.push(args[1].scopeId);
			return actual.getEffectiveCachedScopeAuthorization(...args);
		},
	};
});

/*
 * codemem-8omrt: a device that still holds a stale copy of a memory in a Space the sender
 * doesn't belong to used to refuse the sender's whole batch with sender_not_member, on every
 * pass, so that Space stopped syncing between the two devices.
 */

type Db = InstanceType<typeof Database>;

const AUTHOR = "dev-author";
const RECEIVER = "dev-receiver";
const OTHER = "dev-other";
const OLD = "space-old";
const NEW = "space-new";
/** A memory key that names its author, the way new captures are keyed. */
function keyBy(author: string, nonce: string): string {
	return `memory-source-v1:${Buffer.from(author).toString("base64url")}:${nonce}`;
}

const MOVED_KEY = keyBy(AUTHOR, "0f6b1c1e-5d1a-4c3b-9a51-2f0d8e3b7a10");
const OTHER_KEY = keyBy(AUTHOR, "4c2a9e7d-1b3f-4e5a-8c6d-7a9b0c1d2e30");
/** Another device's memory. */
const OTHERS_KEY = keyBy(OTHER, "9d8c7b6a-5f4e-4d3c-b2a1-0f9e8d7c6b50");
/** A memory from before keys named their author. */
const LEGACY_KEY = "memory:moved-note";
const WRITTEN = "2026-12-01T10:00:00.000Z";
const EDITED = "2026-12-03T10:00:00.000Z";

/** The author has left OLD. The receiver is still in both Spaces. */
const MEMBERS: Record<string, string[]> = {
	[OLD]: [RECEIVER, OTHER],
	[NEW]: [AUTHOR, RECEIVER],
};

let dir: string;
const open: Db[] = [];

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "codemem-stale-copy-"));
});

afterEach(() => {
	for (const db of open.splice(0)) db.close();
	rmSync(dir, { recursive: true, force: true });
});

async function device(deviceId: string): Promise<Db> {
	const db = new Database(":memory:");
	open.push(db);
	initTestSchema(db);
	recordTestLocalIdentity(db, deviceId);
	for (const peer of [AUTHOR, RECEIVER, OTHER]) if (peer !== deviceId) insertTestPeer(db, peer);
	for (const scopeId of [OLD, NEW]) {
		db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, coordinator_id,
			group_id, membership_epoch, status, created_at, updated_at)
			VALUES (?, ?, 'team', 'coordinator', 'coordinator-1', 'group-1', 1, 'active', ?, ?)`).run(
			scopeId,
			scopeId,
			WRITTEN,
			WRITTEN,
		);
		for (const member of MEMBERS[scopeId] ?? [])
			db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch,
				updated_at) VALUES (?, ?, 'member', 'active', 1, ?)`).run(scopeId, member, WRITTEN);
	}
	await refreshTestScopeRows(db, {}, { keysDir: join(dir, `keys-${deviceId}`) });
	return db;
}

function insertMemory(
	db: Db,
	{
		key,
		scopeId,
		title,
		rev,
		origin = AUTHOR,
	}: { key: string; scopeId: string; title: string; rev: number; origin?: string },
): number {
	const session = Number(
		db
			.prepare(`INSERT INTO sessions(started_at, cwd, project, user, tool_version)
				VALUES (?, '', 'garden', 'user', 'test')`)
			.run(WRITTEN).lastInsertRowid,
	);
	return Number(
		db
			.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
				import_key, rev, active, visibility, workspace_id, workspace_kind, scope_id, origin_device_id,
				project, metadata_json)
				VALUES (?, 'discovery', ?, 'body', ?, ?, ?, ?, 1, 'shared', ?, 'shared', ?, ?, 'garden', ?)`)
			.run(
				session,
				title,
				WRITTEN,
				EDITED,
				key,
				rev,
				scopeId,
				scopeId,
				origin,
				toJson({ clock_device_id: origin }),
			).lastInsertRowid,
	);
}

/** An op the author records for a memory it writes in `scopeId`. */
function authorOp(
	author: Db,
	memory: { key: string; scopeId: string; title: string },
): ReplicationOp {
	const memoryId = insertMemory(author, { ...memory, rev: 2 });
	recordReplicationOp(author, { memoryId, opType: "upsert", deviceId: AUTHOR, createdAt: EDITED });
	return author
		.prepare("SELECT * FROM replication_ops WHERE entity_id = ? ORDER BY created_at DESC LIMIT 1")
		.get(memory.key) as ReplicationOp;
}

function receive(receiver: Db, ops: ReplicationOp[]) {
	return applyReplicationOps(receiver, ops, RECEIVER, undefined, {
		...pairedSender(receiver, AUTHOR),
		inboundScopeValidation: { peerDeviceId: AUTHOR, enabled: true },
	});
}

function copies(db: Db, key: string) {
	return db
		.prepare(
			"SELECT scope_id, title, active FROM memory_items WHERE import_key = ? ORDER BY scope_id",
		)
		.all(key) as Array<{ scope_id: string; title: string; active: number }>;
}

function refusals(db: Db) {
	return db.prepare("SELECT entity_id, scope_id, reason FROM sync_scope_rejections").all();
}

/** The receiver holds a stale OLD copy of the memory, and the author sends its NEW copy. */
async function staleCopyScenario() {
	const author = await device(AUTHOR);
	const receiver = await device(RECEIVER);
	insertMemory(receiver, { key: MOVED_KEY, scopeId: OLD, title: "stale in old", rev: 1 });
	const batch = [
		authorOp(author, { key: MOVED_KEY, scopeId: NEW, title: "current in new" }),
		authorOp(author, { key: OTHER_KEY, scopeId: NEW, title: "another note" }),
	];
	return { author, receiver, batch };
}

describe("a stale copy in a Space the sender isn't in (codemem-8omrt)", () => {
	it("applies the sender's whole batch", async () => {
		// Arrange
		const { receiver, batch } = await staleCopyScenario();

		// Act
		const result = receive(receiver, batch);

		// Assert
		expect(result).toMatchObject({ applied: 2, rejected: 0, rejections: [] });
	});

	it("files the sender's copy in its own Space beside the stale one", async () => {
		// Arrange
		const { receiver, batch } = await staleCopyScenario();

		// Act
		receive(receiver, batch);

		// Assert
		expect(copies(receiver, MOVED_KEY)).toEqual([
			{ scope_id: NEW, title: "current in new", active: 1 },
			{ scope_id: OLD, title: "stale in old", active: 1 },
		]);
	});

	it("refuses an op beside another device's memory, even when its copy claims the sender wrote it", async () => {
		// Arrange
		const author = await device(AUTHOR);
		const receiver = await device(RECEIVER);
		insertMemory(receiver, { key: OTHERS_KEY, scopeId: OLD, title: "other's note", rev: 1 });
		const batch = [
			authorOp(author, { key: OTHERS_KEY, scopeId: NEW, title: "planted copy" }),
			authorOp(author, { key: OTHER_KEY, scopeId: NEW, title: "another note" }),
		];

		// Act
		const result = receive(receiver, batch);

		// Assert
		expect(result).toMatchObject({ applied: 1, skipped: 0, rejected: 0, refused: 1 });
		expect(copies(receiver, OTHERS_KEY)).toEqual([
			{ scope_id: OLD, title: "other's note", active: 1 },
		]);
		// The author is checked first, so the Space of the stale copy isn't what refuses it.
		expect(refusals(receiver)).toEqual([]);
	});

	it("skips only the op for a memory whose key doesn't name its author", async () => {
		// Arrange
		const author = await device(AUTHOR);
		const receiver = await device(RECEIVER);
		insertMemory(receiver, { key: LEGACY_KEY, scopeId: OLD, title: "stale in old", rev: 1 });
		const batch = [
			authorOp(author, { key: LEGACY_KEY, scopeId: NEW, title: "current in new" }),
			authorOp(author, { key: OTHER_KEY, scopeId: NEW, title: "another note" }),
		];

		// Act
		const result = receive(receiver, batch);

		// Assert
		expect(result).toMatchObject({ applied: 1, skipped: 1, rejected: 0 });
		expect(copies(receiver, LEGACY_KEY)).toEqual([
			{ scope_id: OLD, title: "stale in old", active: 1 },
		]);
		expect(copies(receiver, OTHER_KEY)).toEqual([
			{ scope_id: NEW, title: "another note", active: 1 },
		]);
		expect(refusals(receiver)).toEqual([
			{ entity_id: LEGACY_KEY, scope_id: OLD, reason: "sender_not_member" },
		]);
	});

	it("still refuses an op whose own Space the sender isn't in", async () => {
		// Arrange
		const { author, receiver } = await staleCopyScenario();
		const op = authorOp(author, {
			key: keyBy(AUTHOR, "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c50"),
			scopeId: OLD,
			title: "written in old",
		});

		// Act
		const result = receive(receiver, [op]);

		// Assert
		expect(result).toMatchObject({ applied: 0, rejected: 1 });
		expect(result.rejections[0]).toMatchObject({ reason: "sender_not_member", scope_id: OLD });
	});

	it("checks the sender's authorization for the stale copies' Space once per batch", async () => {
		// Arrange
		const author = await device(AUTHOR);
		const receiver = await device(RECEIVER);
		const keys = Array.from({ length: 10 }, (_, index) =>
			keyBy(AUTHOR, `0f6b1c1e-5d1a-4c3b-9a51-2f0d8e3b7a${String(index).padStart(2, "0")}`),
		);
		const batch = keys.map((key) => {
			insertMemory(receiver, { key, scopeId: OLD, title: "stale in old", rev: 1 });
			return authorOp(author, { key, scopeId: NEW, title: "current in new" });
		});
		authorizationChecks.scopes.length = 0;

		// Act
		const result = receive(receiver, batch);

		// Assert
		expect(result).toMatchObject({ applied: 10, rejected: 0 });
		expect(authorizationChecks.scopes.filter((scopeId) => scopeId === OLD)).toHaveLength(1);
	});

	it("checks again in a later batch that reuses the same options", async () => {
		// Arrange
		const author = await device(AUTHOR);
		const receiver = await device(RECEIVER);
		const options = {
			...pairedSender(receiver, AUTHOR),
			inboundScopeValidation: { peerDeviceId: AUTHOR, enabled: true },
		};
		const [first, second] = [
			"0f6b1c1e-5d1a-4c3b-9a51-2f0d8e3b7b01",
			"0f6b1c1e-5d1a-4c3b-9a51-2f0d8e3b7b02",
		].map((nonce) => {
			const key = keyBy(AUTHOR, nonce);
			insertMemory(receiver, { key, scopeId: OLD, title: "stale in old", rev: 1 });
			return authorOp(author, { key, scopeId: NEW, title: "current in new" });
		});
		authorizationChecks.scopes.length = 0;

		// Act
		applyReplicationOps(receiver, [first as ReplicationOp], RECEIVER, undefined, options);
		applyReplicationOps(receiver, [second as ReplicationOp], RECEIVER, undefined, options);

		// Assert
		expect(authorizationChecks.scopes.filter((scopeId) => scopeId === OLD)).toHaveLength(2);
	});
});
