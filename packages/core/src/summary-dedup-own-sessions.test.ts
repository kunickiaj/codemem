import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
	hasPendingSummaryDedupBackfill,
	runSummaryDedupBackfillPass,
} from "./summary-dedup-backfill.js";
import { initTestSchema, insertTestSession } from "./test-utils.js";

const LOCAL = "local-device";
const OTHER = "other-device";

let db: Database.Database;

beforeEach(() => {
	db = new Database(":memory:");
	initTestSchema(db);
});

afterEach(() => {
	db.close();
});

/** A session like the ones sync creates for the memories it receives. */
function syncSession(toolVersion: "bootstrap" | "sync_replication"): number {
	const info = db
		.prepare(
			"INSERT INTO sessions(started_at, cwd, project, user, tool_version) VALUES (?, ?, ?, 'sync', ?)",
		)
		.run("2026-05-25T23:30:00Z", "sync-bootstrap:codemem", "codemem", toolVersion);
	return Number(info.lastInsertRowid);
}

function summary(sessionId: number, createdAt: string, origin: string | null): number {
	const info = db
		.prepare(
			`INSERT INTO memory_items(session_id, kind, title, body_text, confidence, tags_text,
			 active, created_at, updated_at, metadata_json, rev, visibility, workspace_id,
			 origin_device_id)
			 VALUES (?, 'session_summary', 'Session recap', 'Body', 0.8, '', 1, ?, ?, ?, 1,
			 'shared', 'shared:default', ?)`,
		)
		.run(sessionId, createdAt, createdAt, JSON.stringify({ source: "observer_summary" }), origin);
	return Number(info.lastInsertRowid);
}

function activeIds(): number[] {
	return db
		.prepare("SELECT id FROM memory_items WHERE active = 1 ORDER BY id")
		.pluck()
		.all() as number[];
}

function deleteOps(): number {
	return db
		.prepare("SELECT count(*) FROM replication_ops WHERE op_type = 'delete'")
		.pluck()
		.get() as number;
}

it.each([
	["a snapshot's shared session", () => syncSession("bootstrap")],
	["a synced memory's session", () => syncSession("sync_replication")],
])("keeps summaries that sync put into %s", async (_case, session) => {
	// Arrange: unrelated sessions' summaries from two devices, as one Project's snapshot lands.
	const sessionId = session();
	const ids = [
		summary(sessionId, "2026-11-05T22:42:00Z", OTHER),
		summary(sessionId, "2026-11-05T22:51:00Z", LOCAL),
		summary(sessionId, "2026-11-06T00:01:00Z", OTHER),
	];

	// Act
	const pending = hasPendingSummaryDedupBackfill(db, LOCAL);
	await runSummaryDedupBackfillPass(db, { deviceId: LOCAL });

	// Assert
	expect(pending).toBe(false);
	expect(activeIds()).toEqual(ids);
	expect(deleteOps()).toBe(0);
});

it("keeps another device's summaries in a capture session", async () => {
	const sessionId = insertTestSession(db);
	const ids = [
		summary(sessionId, "2026-04-10T10:00:00Z", OTHER),
		summary(sessionId, "2026-04-10T11:00:00Z", OTHER),
	];

	expect(hasPendingSummaryDedupBackfill(db, LOCAL)).toBe(false);
	await runSummaryDedupBackfillPass(db, { deviceId: LOCAL });

	expect(activeIds()).toEqual(ids);
	expect(deleteOps()).toBe(0);
});

it("still supersedes this device's own older summaries of one capture session", async () => {
	// Arrange: an older summary of this session with no recorded origin, and another device's.
	const sessionId = insertTestSession(db);
	const legacy = summary(sessionId, "2026-04-10T09:00:00Z", null);
	const older = summary(sessionId, "2026-04-10T10:00:00Z", LOCAL);
	const foreign = summary(sessionId, "2026-04-10T10:30:00Z", OTHER);
	const newest = summary(sessionId, "2026-04-10T11:00:00Z", LOCAL);

	// Act
	expect(hasPendingSummaryDedupBackfill(db, LOCAL)).toBe(true);
	await runSummaryDedupBackfillPass(db, { deviceId: LOCAL });

	// Assert
	expect(activeIds()).toEqual([foreign, newest]);
	expect(activeIds()).not.toContain(legacy);
	expect(activeIds()).not.toContain(older);
	expect(deleteOps()).toBe(2);
	expect(hasPendingSummaryDedupBackfill(db, LOCAL)).toBe(false);
});
