import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { refreshTestScopeRows } from "./scope-membership-cache-test-fixtures.js";
import {
	filterReplicationOpsForSync,
	getSyncResetState,
	loadMemorySnapshotPageForPeer,
	opsStillSendableToPeer,
	recordReplicationOp,
} from "./sync-replication.js";
import { GROUP_ID, insertScope } from "./team-recovery-test-fixtures.js";
import { initTestSchema, insertTestPeer, insertTestSession } from "./test-utils.js";
import type { ReplicationOp } from "./types.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("./coordinator-settings.js", () => ({ coordinatorGap: () => null }));

/*
 * A private memory goes to no other device, whichever Spaces that device is in. Its deletion
 * carries no content, and goes to a device in its author's personal Space.
 */

const NOW = "2026-12-24T12:00:00.000Z";
const AUTHOR = "author-device";
const TEAM = "team-space";
const PERSONAL = "personal:actor-1";
/** In the Team and in the author's personal Space. */
const BOTH = "peer-both";
/** In the Team only. */
const TEAM_ONLY = "peer-team";

const ONLY_ME = { visibility: "private", workspace_id: PERSONAL, workspace_kind: "personal" };

let db: InstanceType<typeof Database>;
let sessionId: number;

beforeEach(async () => {
	db = new Database(":memory:");
	initTestSchema(db);
	sessionId = insertTestSession(db);
	for (const scopeId of [TEAM, PERSONAL]) insertScope(db, scopeId, GROUP_ID);
	for (const peer of [BOTH, TEAM_ONLY]) insertTestPeer(db, peer);
	const member = db.prepare(
		`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch, updated_at)
		 VALUES (?, ?, 'member', 'active', 1, ?)`,
	);
	for (const [scopeId, devices] of [
		[TEAM, [AUTHOR, BOTH, TEAM_ONLY]],
		[PERSONAL, [AUTHOR, BOTH]],
	] as const)
		for (const deviceId of devices) member.run(scopeId, deviceId, NOW);
	await refreshTestScopeRows(db);
});

afterEach(() => db.close());

/** Stores a memory the author wrote. Its title and body say which key they belong to. */
function store(key: string, columns: Record<string, unknown> = {}): number {
	const row: Record<string, unknown> = {
		session_id: sessionId,
		kind: "decision",
		title: `${key} title`,
		body_text: `${key} body`,
		created_at: NOW,
		updated_at: NOW,
		visibility: "shared",
		workspace_id: "shared:default",
		workspace_kind: "shared",
		actor_id: "actor-1",
		origin_device_id: AUTHOR,
		active: 1,
		metadata_json: "{}",
		scope_id: TEAM,
		import_key: key,
		rev: 1,
		...columns,
	};
	const names = Object.keys(row);
	return Number(
		db
			.prepare(
				`INSERT INTO memory_items(${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
			)
			.run(...Object.values(row)).lastInsertRowid,
	);
}

type PageOptions = {
	peer?: string;
	scopeId?: string;
	limit?: number;
	maxBytes?: number;
	pageToken?: string | null;
};

function page({ peer = BOTH, scopeId = TEAM, ...options }: PageOptions = {}) {
	const boundary = getSyncResetState(db, scopeId);
	return loadMemorySnapshotPageForPeer(db, {
		peerDeviceId: peer,
		localDeviceId: AUTHOR,
		scopeId,
		generation: boundary.generation,
		snapshotId: boundary.snapshot_id,
		baselineCursor: boundary.baseline_cursor,
		...options,
	});
}

/** Every page a peer reads, requesting each one twice, as a retry after a lost reply does. */
function allPages(options: PageOptions) {
	const pages: ReturnType<typeof page>[] = [];
	let pageToken: string | null = null;
	do {
		const current = page({ ...options, pageToken });
		expect(page({ ...options, pageToken })).toEqual(current);
		pages.push(current);
		pageToken = current.nextPageToken;
	} while (pageToken);
	return pages;
}

function sent(pages: ReturnType<typeof page>[]) {
	return pages.flatMap(({ items }) => items.map((item) => `${item.op_type} ${item.entity_id}`));
}

describe("a Team snapshot for a device that is also in the author's personal Space", () => {
	it.each([
		{ size: "one item", options: { limit: 1 } },
		{ size: "two items", options: { limit: 2 } },
		{ size: "every item", options: {} },
		{ size: "one item, by bytes", options: { maxBytes: 1 } },
	])("holds no private memory on any page of $size", ({ options }) => {
		// Arrange: private memories before, between and after the shared ones.
		for (const key of ["a-private", "c-private", "d-private", "f-private"]) store(key, ONLY_ME);
		for (const key of ["b-shared", "e-shared"]) store(key);

		// Act
		const pages = allPages(options);

		// Assert
		expect(sent(pages)).toEqual(["upsert b-shared", "upsert e-shared"]);
		expect(JSON.stringify(pages)).toContain("e-shared body");
		expect(JSON.stringify(pages)).not.toMatch(/private (title|body)/);
	});

	it("leaves out a memory that turned private before the next page was requested", () => {
		store("a-shared");
		const turned = store("b-turned");
		store("c-shared");
		const first = page({ limit: 1 });
		db.prepare(
			"UPDATE memory_items SET visibility = ?, workspace_id = ?, workspace_kind = ?, rev = 2 WHERE id = ?",
		).run(...Object.values(ONLY_ME), turned);

		const rest = page({ pageToken: first.nextPageToken });

		expect(sent([first, rest])).toEqual(["upsert a-shared", "upsert c-shared"]);
		expect(JSON.stringify(rest)).not.toContain("b-turned");
	});

	it.each([
		{ mark: "its visibility", columns: { visibility: "private" } },
		{ mark: "its workspace kind", columns: { workspace_kind: "personal" } },
		{ mark: "its workspace", columns: { visibility: null, workspace_id: PERSONAL } },
		{
			mark: "its metadata alone",
			columns: { visibility: null, metadata_json: JSON.stringify({ visibility: "private" }) },
		},
	])("leaves out a memory that $mark marks as private", ({ columns }) => {
		store("marked", columns);
		store("shared");

		expect(sent([page()])).toEqual(["upsert shared"]);
	});

	it.each([
		{ value: "missing", active: null },
		{ value: "not a number", active: "" },
	])("leaves out a private memory whose active state is $value", ({ active }) => {
		// Arrange: a snapshot sends such a row's content, so it isn't a deletion.
		store("shared-unclear", { active });
		store("private-unclear", { ...ONLY_ME, active });

		// Act
		const read = page();

		// Assert
		expect(sent([read])).toEqual(["upsert shared-unclear"]);
		expect(JSON.stringify(read)).toContain("shared-unclear body");
	});
});

describe("what the Team filter leaves as it was", () => {
	it("sends no private memory in the personal Space, and shared ones only to its members", () => {
		store("mine", { ...ONLY_ME, scope_id: PERSONAL });
		store("shared", { scope_id: PERSONAL });

		const read = page({ scopeId: PERSONAL });

		expect(sent([read])).toEqual(["upsert shared"]);
		expect(JSON.stringify(read)).not.toContain("mine body");
		expect(sent([page({ scopeId: PERSONAL, peer: TEAM_ONLY })])).toEqual([]);
	});

	it.each([
		{ state: "inactive with a deletion time", columns: { active: 0, deleted_at: NOW } },
		{ state: "inactive without a deletion time", columns: { active: 0, deleted_at: null } },
		{ state: "active with a deletion time", columns: { active: 1, deleted_at: NOW } },
	])("sends a private memory's deletion without content when it is $state", ({ columns }) => {
		store("gone", { ...ONLY_ME, ...columns });

		const read = page();

		expect(sent([read])).toEqual(["delete gone"]);
		expect(JSON.parse(read.items[0]?.payload_json ?? "null")).toEqual({
			scope_id: TEAM,
			origin_device_id: AUTHOR,
			active: 0,
			deleted_at: columns.deleted_at,
			has_deleted_at: columns.deleted_at !== null,
		});
		expect(sent([page({ peer: TEAM_ONLY })])).toEqual([]);
	});
});

describe("what a memory says about itself, for a device in both Spaces", () => {
	const shared = { workspace_id: "shared:default", workspace_kind: "shared" };
	it.each([
		{ is: "shared", columns: { ...shared, visibility: "shared" }, goes: [TEAM, PERSONAL] },
		// As before Spaces: no visibility counts as shared, but not in a personal Space.
		{ is: "without a visibility", columns: { ...shared, visibility: null }, goes: [TEAM] },
		{ is: "private", columns: { ...shared, visibility: "private" }, goes: [] },
		{ is: "Private", columns: { ...shared, visibility: "Private" }, goes: [] },
		{ is: "personal", columns: { ...shared, visibility: "personal" }, goes: [] },
		{ is: "of an unknown visibility", columns: { ...shared, visibility: "friends" }, goes: [] },
		{ is: "of a personal kind", columns: { workspace_kind: "personal" }, goes: [] },
		{ is: "in a personal workspace", columns: { workspace_id: PERSONAL }, goes: [] },
		{
			is: "private in its metadata only",
			columns: { visibility: null, metadata_json: '{"visibility":"private"}' },
			goes: [],
		},
		...[
			{ visibility: "private" },
			{ visibility: "friends" },
			{ visibility: 1 },
			{ workspace_kind: "personal" },
			{ workspace_id: PERSONAL },
		].map((metadata) => ({
			is: `shared, with ${Object.values(metadata)} in its metadata`,
			columns: { ...shared, visibility: "shared", metadata_json: JSON.stringify(metadata) },
			goes: [],
		})),
	])("one that is $is reaches $goes", ({ columns, goes }) => {
		const received = [TEAM, PERSONAL].filter((scopeId) => {
			const key = `in-${scopeId}`;
			const memoryId = store(key, { ...columns, scope_id: scopeId });
			recordReplicationOp(db, { memoryId, opType: "upsert", deviceId: AUTHOR, createdAt: NOW });
			const ops = db
				.prepare("SELECT * FROM replication_ops WHERE entity_id = ?")
				.all(key) as ReplicationOp[];
			expect(ops).toHaveLength(1);
			const changes = filterReplicationOpsForSync(db, ops, BOTH, { localDeviceId: AUTHOR })[0];
			const snapshot = sent([page({ scopeId })]);
			expect(snapshot).toEqual(changes.map(() => `upsert ${key}`));
			return changes.length > 0;
		});
		expect(received).toEqual(goes);
	});
});

describe("an op recorded while the memory was shared", () => {
	it("sends no content once the stored copy is private, even at the op's revision", () => {
		// Arrange
		const memoryId = store("turned");
		recordReplicationOp(db, { memoryId, opType: "upsert", deviceId: AUTHOR, createdAt: NOW });
		const ops = db.prepare("SELECT * FROM replication_ops").all() as ReplicationOp[];
		const window = () =>
			filterReplicationOpsForSync(db, ops, BOTH, { localDeviceId: AUTHOR })[0].length;
		const push = () => opsStillSendableToPeer(db, ops, BOTH, AUTHOR).length;
		expect([window(), push()]).toEqual([1, 1]);

		// Act: the copy changes without taking a revision.
		db.prepare("UPDATE memory_items SET visibility = 'private' WHERE id = ?").run(memoryId);

		// Assert
		expect([window(), push()]).toEqual([0, 0]);
	});
});
