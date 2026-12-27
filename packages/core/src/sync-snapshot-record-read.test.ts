/* What a sync pass does when this device's Project records refuse part of a snapshot it just
 * downloaded (ADR 0009 Decision 5): it reads the records again before it leaves anything out. */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { LEGACY_SOURCE_GENERATION_PARAM } from "./legacy-source-generation-wire.js";
import { writeReleasedSourceState } from "./legacy-source-released-state-fixtures.js";
import * as recordCache from "./project-space-cache.js";
import { PROJECT_NAME_SOURCE_METADATA_KEY } from "./project-space-filing.js";
import { refreshProjectSpacesForSync } from "./project-space-sync-refresh.js";
import {
	confirmTestProjectSpaces,
	type TestProjectSpaceChange,
} from "./project-space-test-fixtures.js";
import { runReplicationBackfillSlice } from "./replication-backfill.js";
import * as membershipCache from "./scope-membership-cache.js";
import { refreshTestScopeRows } from "./scope-membership-cache-test-fixtures.js";
import { SecretScanner } from "./secret-scanner.js";
import * as syncAuth from "./sync-auth.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import type { RequestJsonExecutor } from "./sync-http-client.js";
import * as identity from "./sync-identity.js";
import { syncOnce, syncScopedPeerPull } from "./sync-pass.js";
import {
	getReplicationCursor,
	getSyncResetState,
	hasUnsyncedSharedMemoryChanges,
	recordReplicationOp,
	setReplicationCursor,
} from "./sync-replication.js";
import { initTestSchema } from "./test-utils.js";
import type { SyncMemorySnapshotItem } from "./types.js";

const COORDINATOR = "https://coordinator.example.test";
const GROUP = "group-1";
const LOCAL = "records-local";
const PEER = "records-peer";
const FINGERPRINT = fingerprintPublicKey(CANONICAL_PUBLIC_KEY);
const SPACE = "records-space";
const T = "2026-01-01T00:00:00Z";
const BASELINE = `${T}|baseline`;
const BOUNDARY = {
	generation: 1,
	snapshot_id: "records-snapshot",
	baseline_cursor: BASELINE,
	retained_floor_cursor: null,
};

type ReadRecords = typeof recordCache.refreshConfiguredProjectSpaceCache;

let dir: string;
let db: InstanceType<typeof Database>;
let readRecords: ReturnType<typeof vi.fn<ReadRecords>>;

vi.mock("./project-space-cache.js", async (original) => ({
	...(await original<typeof recordCache>()),
	refreshConfiguredProjectSpaceCache: vi.fn(),
}));

const recordChanges = (projects: string[], changes: TestProjectSpaceChange[] = []) =>
	confirmTestProjectSpaces(db, {
		coordinatorUrl: COORDINATOR,
		groupId: GROUP,
		records: Object.fromEntries(projects.map((project) => [project, SPACE])),
		changes,
	});
const recordProjects = (...projects: string[]) => recordChanges(projects);

/** The coordinator answers the pass's own read of the records with these Projects. */
const coordinatorHolds = (...projects: string[]) =>
	readRecords.mockImplementation(async () => new Map([[GROUP, await recordProjects(...projects)]]));

const coordinatorUnreachable = () =>
	readRecords.mockResolvedValue(new Map([[GROUP, { status: "stale", error: "unreachable" }]]));

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	dir = mkdtempSync(join(tmpdir(), "codemem-snapshot-records-"));
	const config = join(dir, "config.json");
	writeFileSync(
		config,
		JSON.stringify({ sync_coordinator_url: COORDINATOR, sync_coordinator_group: GROUP }),
	);
	vi.stubEnv("CODEMEM_CONFIG", config);
	db = new Database(":memory:");
	initTestSchema(db);
	vi.spyOn(identity, "ensureDeviceIdentity").mockReturnValue([LOCAL, "ed25519 fixture"]);
	vi.spyOn(syncAuth, "buildDirectPeerAuthHeaders").mockReturnValue({});
	readRecords = vi.mocked(recordCache.refreshConfiguredProjectSpaceCache);
	readRecords.mockReset();
	db.prepare(
		"INSERT INTO sync_device(device_id, public_key, fingerprint, created_at) VALUES (?, ?, 'fp-local', ?)",
	).run(LOCAL, CANONICAL_PUBLIC_KEY, T);
	db.prepare(
		"INSERT INTO sync_peers(peer_device_id, public_key, pinned_fingerprint, created_at) VALUES (?, ?, ?, ?)",
	).run(PEER, CANONICAL_PUBLIC_KEY, FINGERPRINT, T);
	db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, coordinator_id,
		group_id, membership_epoch, status, created_at, updated_at)
		VALUES (?, ?, 'team', 'coordinator', 'coordinator-1', ?, 1, 'active', ?, ?)`).run(
		SPACE,
		SPACE,
		GROUP,
		T,
		T,
	);
	for (const deviceId of [LOCAL, PEER])
		db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch,
			updated_at) VALUES (?, ?, 'member', 'active', 1, ?)`).run(SPACE, deviceId, T);
	setReplicationCursor(db, PEER, { lastApplied: BASELINE, lastAcked: BASELINE });
	await refreshTestScopeRows(db, {}, { now: new Date() });
	vi.spyOn(membershipCache, "refreshConfiguredScopeMembershipCache").mockResolvedValue({
		status: "refreshed",
		coordinatorId: COORDINATOR,
		groups: [],
	});
	await recordProjects("garden");
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	vi.useRealTimers();
	db.close();
	rmSync(dir, { recursive: true, force: true });
});

function item(key: string, project: string): SyncMemorySnapshotItem {
	return {
		entity_id: key,
		op_type: "upsert",
		payload_json: JSON.stringify({
			kind: "discovery",
			title: key,
			body_text: "Peer content",
			project,
			visibility: "shared",
			scope_id: SPACE,
			origin_device_id: PEER,
		}),
		clock_rev: 1,
		clock_updated_at: T,
		clock_device_id: PEER,
	};
}

interface PullOptions {
	/** Collects the page tokens the pull asked for. */
	requested?: string[];
	/** The peer answers the default pull with a reset that has this scope_id. */
	resetScope?: string | null;
	/** The boundary in the peer's status names the Space. */
	statusNamesSpace?: boolean;
	/** Runs while the peer serves a snapshot page. */
	duringSnapshot?: () => void;
	/** The generation the peer answers with for a Space an older release moved. */
	sourceGeneration?: number;
}

/** A peer that serves these snapshot pages. Downloading each one takes a second. */
function peer(
	pages: SyncMemorySnapshotItem[][],
	{
		requested = [],
		resetScope,
		statusNamesSpace = false,
		duringSnapshot,
		sourceGeneration,
	}: PullOptions,
): RequestJsonExecutor {
	return async (method, url) => {
		const { pathname, searchParams } = new URL(url);
		if (pathname === "/v1/status")
			return [
				200,
				{
					fingerprint: FINGERPRINT,
					protocol_version: "2",
					sync_capability: "scoped",
					sync_reset: { ...BOUNDARY, scope_id: statusNamesSpace ? SPACE : null },
					authorized_scopes: [
						{
							scope_id: SPACE,
							label: SPACE,
							authority_type: "coordinator",
							membership_epoch: 1,
							sync_reset: { ...BOUNDARY, scope_id: SPACE },
						},
					],
				},
			];
		if (method === "POST") return [200, { applied: 0, skipped: 0, errors: [] }];
		if (pathname === "/v1/snapshot") {
			vi.setSystemTime(Date.now() + 1_000);
			const index = Number(searchParams.get("page_token") ?? 0);
			requested.push(String(index));
			duringSnapshot?.();
			const more = index + 1 < pages.length;
			return [
				200,
				{
					...BOUNDARY,
					scope_id: SPACE,
					items: pages[index],
					next_page_token: more ? String(index + 1) : null,
					has_more: more,
					[LEGACY_SOURCE_GENERATION_PARAM]: sourceGeneration,
				},
			];
		}
		if (resetScope !== undefined)
			return [
				409,
				{ ...BOUNDARY, reset_required: true, reason: "stale_cursor", scope_id: resetScope },
			];
		return [200, { ...BOUNDARY, reset_required: false, skipped: 0, ops: [], next_cursor: null }];
	};
}

const pull = (pages: SyncMemorySnapshotItem[][], options: PullOptions = {}) =>
	syncOnce(db, PEER, ["http://records.example.test:47337"], {
		requestExecutor: peer(pages, options),
		scanner: new SecretScanner(),
	});

const titles = () =>
	db.prepare("SELECT title FROM memory_items WHERE active = 1 ORDER BY title").pluck().all();
const position = () => getReplicationCursor(db, PEER, SPACE)[0];

/** A row already in the Space makes the pull merge the snapshot instead of replacing rows. */
function holdRowInSpace(origin = PEER) {
	const session = db
		.prepare(
			"INSERT INTO sessions(started_at, project, user, tool_version) VALUES (?, 'garden', 'u', 't')",
		)
		.run(T).lastInsertRowid;
	db.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
		import_key, rev, active, visibility, scope_id, origin_device_id, project)
		VALUES (?, 'discovery', 'held', 'body', ?, ?, 'key:held', 1, 1, 'shared', ?, ?, 'garden')`).run(
		session,
		T,
		T,
		SPACE,
		origin,
	);
}

describe.each([
	["the first snapshot of an empty Space", () => {}, [] as string[]],
	["a snapshot merged into a Space with rows", () => holdRowInSpace(), ["held"]],
])("a refused item in %s", (_name, prepare, held) => {
	const page = [item("known", "garden"), item("new", "orchard")];

	it("is stored in the same pass when the coordinator has recorded its Project", async () => {
		prepare();
		coordinatorHolds("garden", "orchard");
		const result = await pull([page]);
		expect(result.ok, JSON.stringify(result)).toBe(true);
		expect(titles()).toEqual([...held, "known", "new"]);
		expect(position()).toBe(BASELINE);
		expect(readRecords).toHaveBeenCalledTimes(1);
	});

	it("is left out without holding the rest when the coordinator has no such record", async () => {
		prepare();
		coordinatorHolds("garden");
		const result = await pull([page]);
		expect(result.ok, JSON.stringify(result)).toBe(true);
		expect(titles()).toEqual([...held, "known"]);
		expect(position()).toBe(BASELINE);
		expect(readRecords).toHaveBeenCalledTimes(1);
	});

	it("is offered again on the next pass when the records can't be read", async () => {
		prepare();
		coordinatorUnreachable();
		const result = await pull([page]);
		expect(result.perScopeResults).toMatchObject([{ scope_id: SPACE, ok: false, paused: true }]);
		expect(titles()).toEqual(held);
		expect(position()).toBeNull();

		await recordProjects("garden", "orchard");
		await pull([page]);
		expect(titles()).toEqual([...held, "known", "new"]);
		expect(position()).toBe(BASELINE);
	});
});

it("does not read the records again for a snapshot they accept", async () => {
	expect((await pull([[item("known", "garden")]])).ok).toBe(true);
	expect(titles()).toEqual(["known"]);
	expect(readRecords).not.toHaveBeenCalled();
});

it("resumes a merged snapshot at the page the records held", async () => {
	holdRowInSpace();
	coordinatorUnreachable();
	const pages = [[item("known", "garden")], [item("new", "orchard")]];
	const requested: string[] = [];
	await pull(pages, { requested });
	expect(titles()).toEqual(["held", "known"]);
	expect(position()).toBeNull();

	await recordProjects("garden", "orchard");
	await pull(pages, { requested });
	expect(requested).toEqual(["0", "1", "1"]);
	expect(titles()).toEqual(["held", "known", "new"]);
	expect(position()).toBe(BASELINE);
});

it.each([
	{ holds: "nothing", prepare: () => {}, kept: [] as string[] },
	{ holds: "memories", prepare: () => holdRowInSpace(), kept: ["held"] },
])(
	"asks again for a snapshot with an unreadable item when the Space holds $holds",
	async (given) => {
		given.prepare();
		const unreadable = { ...item("new", "garden"), payload_json: "{" };
		const result = await pull([[item("known", "garden"), unreadable]]);
		expect(result.perScopeResults).toMatchObject([
			{ scope_id: SPACE, ok: false, error: expect.stringContaining("snapshot_item_invalid") },
		]);
		expect(titles()).toEqual(given.kept);
		expect(position()).toBeNull();

		await pull([[item("known", "garden"), item("new", "garden")]]);
		expect(titles()).toEqual([...given.kept, "known", "new"]);
		expect(position()).toBe(BASELINE);
	},
);

it("asks again for only the page with an unreadable item", async () => {
	holdRowInSpace();
	const first = [item("known", "garden")];
	const requested: string[] = [];
	await pull([first, [{ ...item("new", "garden"), payload_json: "{" }]], { requested });
	expect(titles()).toEqual(["held", "known"]);
	expect(position()).toBeNull();

	await pull([first, [item("new", "garden")]], { requested });
	expect(requested).toEqual(["0", "1", "1"]);
	expect(titles()).toEqual(["held", "known", "new"]);
	expect(position()).toBe(BASELINE);
});

it("keeps a memory written here while the records were read", async () => {
	readRecords.mockImplementation(async () => {
		holdRowInSpace();
		return new Map([[GROUP, await recordProjects("garden")]]);
	});
	const result = await pull([[item("known", "garden"), item("new", "orchard")]]);
	expect(result.ok).toBe(false);
	expect(titles()).toEqual(["held"]);
	expect(position()).toBeNull();
});

describe("a first snapshot of the Space that the peer's status names", () => {
	const page = [item("known", "garden"), item("new", "orchard")];

	beforeEach(() => {
		// Only a device with no progress with the peer takes the snapshot its status names.
		for (const table of ["replication_cursors", "replication_cursors_v2"])
			db.prepare(`DELETE FROM ${table} WHERE peer_device_id = ?`).run(PEER);
	});

	it("stores an item whose Project the coordinator has recorded since", async () => {
		coordinatorHolds("garden", "orchard");
		const result = await pull([page], { statusNamesSpace: true });
		expect(result.ok, JSON.stringify(result)).toBe(true);
		expect(titles()).toEqual(["known", "new"]);
		expect(position()).toBe(BASELINE);
	});

	it("keeps a memory written here while the records were read", async () => {
		readRecords.mockImplementation(async () => {
			holdRowInSpace(LOCAL);
			return new Map([[GROUP, await recordProjects("garden", "orchard")]]);
		});
		const result = await pull([page], { statusNamesSpace: true });
		expect(result.ok).toBe(false);
		expect(result.error).toContain("shared memory change(s) appeared");
		expect(titles()).toEqual(["held"]);
		expect(position()).toBeNull();
	});
});

it("holds a default reset before download when a shared memory has not synced", async () => {
	holdRowInSpace(LOCAL);
	expect(hasUnsyncedSharedMemoryChanges(db).dirty).toBe(true);
	const boundary = getSyncResetState(db);
	const rows = db.prepare("SELECT * FROM memory_items ORDER BY id");
	const copies = rows.all();
	const requested: string[] = [];

	const result = await pull([[]], { resetScope: null, requested });

	expect(result.ok).toBe(false);
	expect(result.error).toContain("unsynced shared memory change(s)");
	expect(requested).toEqual([]);
	expect(getSyncResetState(db)).toEqual(boundary);
	expect(rows.all()).toEqual(copies);
});

describe("memories a device holds when a peer sends a reset or a first snapshot", () => {
	const page = [item("known", "garden"), item("new", "orchard")];

	/** This device's own memory of the meadow Project, with its op recorded. */
	function storeMeadow(scopeId: string): number {
		const session = db
			.prepare(`INSERT INTO sessions(started_at, project, user, tool_version, metadata_json)
				VALUES (?, 'meadow', 'u', 't', ?)`)
			.run(T, JSON.stringify({ [PROJECT_NAME_SOURCE_METADATA_KEY]: "chosen" })).lastInsertRowid;
		const row = db
			.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
			import_key, rev, active, visibility, scope_id, origin_device_id, project, metadata_json)
			VALUES (?, 'discovery', 'meadow', 'body', ?, ?, 'key:meadow', 1, 1, 'shared', ?, ?,
			'meadow', '{}')`)
			.run(session, T, T, scopeId, LOCAL);
		const memoryId = Number(row.lastInsertRowid);
		recordReplicationOp(db, { memoryId, opType: "upsert", deviceId: LOCAL, createdAt: T });
		return memoryId;
	}
	const spaceOf = (memoryId: number) =>
		db.prepare("SELECT scope_id FROM memory_items WHERE id = ?").pluck().get(memoryId);
	const coordinatorChanges = (projects: string[], change: TestProjectSpaceChange) =>
		readRecords.mockImplementation(
			async () => new Map([[GROUP, await recordChanges(projects, [change])]]),
		);
	const meadowLeft = {
		revision: 2,
		project_name: "meadow",
		left_scope_id: SPACE,
		entered_scope_id: null,
	};

	/** Everything a refused reset must leave as it was. */
	const stored = () =>
		["memory_items", "replication_cursors", "replication_cursors_v2", "sync_reset_state_v2"].map(
			(table) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
		);
	const entersSpace = { ...meadowLeft, left_scope_id: null, entered_scope_id: SPACE };

	it.each([
		{
			held: "this device's own memory that no peer has received",
			hold: async () => {
				storeMeadow(SPACE);
				await recordProjects("garden", "orchard", "meadow");
			},
		},
		{
			held: "this device's own memory that the same pass files in the Space",
			hold: async () => {
				const memoryId = storeMeadow("local-default");
				coordinatorChanges(["garden", "orchard", "meadow"], entersSpace);
				await refreshProjectSpacesForSync(db);
				expect(spaceOf(memoryId)).toBe(SPACE);
			},
		},
		{
			held: "a memory that another author wrote",
			hold: async () => {
				holdRowInSpace("records-other-author");
				await recordProjects("garden", "orchard");
			},
		},
	])("fails a default reset that names the Space, and keeps $held", async ({ hold }) => {
		await hold();
		// An op for the current revision, so nothing here looks unsent.
		runReplicationBackfillSlice(db);
		expect(hasUnsyncedSharedMemoryChanges(db).dirty).toBe(false);
		const before = stored();
		const requested: string[] = [];

		const result = await pull([page], { resetScope: ` ${SPACE} `, requested });

		expect(stored()).toEqual(before);
		expect(requested).toEqual([]);
		expect(result.ok).toBe(false);
		expect(result.addressErrors.map(({ error }) => error)).toEqual([
			"invalid reset response: a reset of the default stream names a Space",
		]);
	});

	it.each([null, " "])("completes a default reset with the scope_id %j", async (resetScope) => {
		storeMeadow(SPACE);
		const requested: string[] = [];
		const result = await pull([[]], { resetScope, requested });
		expect(result.ok, JSON.stringify(result)).toBe(true);
		expect(requested).toEqual(["0"]);
		expect(getSyncResetState(db).snapshot_id).toBe(BOUNDARY.snapshot_id);
		expect(titles()).toEqual(["meadow"]);
	});

	it("stops a default reset when a memory is written here during its download", async () => {
		const before = getSyncResetState(db);
		const result = await pull([[]], {
			resetScope: null,
			duringSnapshot: () => holdRowInSpace(LOCAL),
		});
		expect(result.error).toContain("unsynced shared memory change(s) appeared");
		expect(getSyncResetState(db)).toEqual(before);
	});

	it("keeps this device's own memory whose Project entered the Space in that read", async () => {
		const memoryId = storeMeadow("local-default");
		coordinatorChanges(["garden", "orchard", "meadow"], entersSpace);
		// The peer's snapshot was made without this memory, and the Space holds no rows yet.
		await pull([page]);
		expect(titles()).toEqual(["known", "meadow", "new"]);

		// The next pass files it in the Space.
		await refreshProjectSpacesForSync(db);
		expect(spaceOf(memoryId)).toBe(SPACE);
	});

	it("pauses a first snapshot while this device's memory waits to leave the Space", async () => {
		const memoryId = storeMeadow(SPACE);
		// Until the backfill gives an old memory its import key, the Space counts as empty.
		db.prepare("UPDATE memory_items SET import_key = NULL WHERE id = ?").run(memoryId);
		coordinatorChanges(["garden", "orchard"], meadowLeft);
		const result = await pull([page]);
		expect(result.perScopeResults).toMatchObject([{ scope_id: SPACE, ok: false, paused: true }]);
		expect(titles()).toEqual(["meadow"]);
		expect(position()).toBeNull();

		// The next pass takes it out of the Space first, and then the snapshot applies.
		await refreshProjectSpacesForSync(db);
		expect(spaceOf(memoryId)).toBe("local-default");
		await pull([page]);
		expect(titles()).toEqual(["known", "meadow", "new"]);
		expect(position()).toBe(BASELINE);
	});
});

it("drops another author's copy as soon as that read says its Project left", async () => {
	holdRowInSpace();
	readRecords.mockImplementation(async () => {
		const left = { revision: 2, project_name: "garden", left_scope_id: SPACE };
		return new Map([[GROUP, await recordChanges(["orchard"], [left])]]);
	});
	await pull([[item("new", "orchard")]]);
	expect(titles()).toEqual(["new"]);
});

it("pauses when a read that started earlier replaced the records just read", async () => {
	readRecords.mockImplementation(async () => {
		const ours = await recordProjects("garden", "orchard");
		vi.setSystemTime(Date.now() - 5_000);
		await recordProjects("garden");
		vi.setSystemTime(Date.now() + 5_000);
		return new Map([[GROUP, ours]]);
	});
	const page = [item("known", "garden"), item("new", "orchard")];
	const result = await pull([page]);
	expect(result.perScopeResults).toMatchObject([{ scope_id: SPACE, ok: false, paused: true }]);
	expect(titles()).toEqual([]);
	expect(position()).toBeNull();

	coordinatorHolds("garden", "orchard");
	await pull([page]);
	expect(titles()).toEqual(["known", "new"]);
});

it("limits how often one snapshot's pages can make it read the records", async () => {
	holdRowInSpace();
	coordinatorHolds("garden");
	const pages = Array.from({ length: 13 }, (_, n) => [
		item(`kept-${String(n).padStart(2, "0")}`, "garden"),
		item(`refused-${n}`, "orchard"),
	]);
	const requested: string[] = [];
	const first = await pull(pages, { requested });
	expect(first.perScopeResults).toMatchObject([{ scope_id: SPACE, paused: true }]);
	expect(readRecords).toHaveBeenCalledTimes(10);
	expect(position()).toBeNull();

	await pull(pages, { requested });
	// The held page is asked for again and nothing before it is.
	expect(requested.slice(10, 12)).toEqual(["10", "10"]);
	expect(readRecords).toHaveBeenCalledTimes(13);
	expect(titles()).toHaveLength(14);
	expect(position()).toBe(BASELINE);
});

it("reads the records again even when the clock was set back during the download", async () => {
	coordinatorHolds("garden", "orchard");
	const serve = peer([[item("known", "garden"), item("new", "orchard")]], {});
	await syncOnce(db, PEER, ["http://records.example.test:47337"], {
		requestExecutor: async (method, url, options) => {
			const reply = await serve(method, url, options);
			if (url.includes("/v1/snapshot")) vi.setSystemTime(Date.now() - 60_000);
			return reply;
		},
		scanner: new SecretScanner(),
	});
	expect(titles()).toEqual(["known", "new"]);
});

/*
 * applyBootstrapSnapshot removes the rows of a Space before it stores the snapshot, so a memory the
 * snapshot leaves out would be lost. Every caller must refuse, or name no Space, once the Space
 * holds rows. codemem sync bootstrap has its own test in sync-bootstrap.test.ts of the CLI.
 */
describe("every caller of the replacing snapshot keeps a memory the snapshot leaves out", () => {
	const page = [item("known", "garden")];
	const memories = () => db.prepare("SELECT * FROM memory_items ORDER BY id").all();
	const forgetProgress = () => {
		for (const table of ["replication_cursors", "replication_cursors_v2"])
			db.prepare(`DELETE FROM ${table} WHERE peer_device_id = ?`).run(PEER);
	};

	/** Another process stores another author's memory in the Space while the snapshot downloads. */
	function arrival() {
		let after: unknown[] = [];
		const duringSnapshot = () => {
			holdRowInSpace("records-other-author");
			// With an op for its revision, the memory does not look unsent.
			runReplicationBackfillSlice(db);
			after = memories();
		};
		return { duringSnapshot, stored: () => after };
	}

	it.each([
		{ caller: "the first snapshot of a Space", prepare: () => {}, pages: [page], options: {} },
		{
			caller: "the first snapshot of the Space that the peer's status names",
			prepare: forgetProgress,
			pages: [page],
			options: { statusNamesSpace: true },
		},
		{
			caller: "the first snapshot of the default stream",
			prepare: forgetProgress,
			pages: [[]],
			options: {},
		},
		{
			caller: "a reset of the default stream",
			prepare: () => {},
			pages: [[]],
			options: { resetScope: null },
		},
	])("$caller", async ({ prepare, pages, options }) => {
		prepare();
		const { duringSnapshot, stored } = arrival();

		await pull(pages, { ...options, duringSnapshot });

		expect(stored()).toHaveLength(1);
		expect(memories()).toEqual(stored());
	});

	it("the snapshot of a Space that an older release moved", async () => {
		writeReleasedSourceState(
			db,
			{ name: "a history with no move", generation: 0 },
			{
				sourceScopeId: SPACE,
				groupId: GROUP,
				coordinatorId: "coordinator-1",
				localDeviceId: LOCAL,
				peerDeviceId: PEER,
			},
		);
		const { duringSnapshot, stored } = arrival();

		const result = await syncScopedPeerPull(db, {
			peerDeviceId: PEER,
			baseUrl: "http://records.example.test:47337",
			deviceId: LOCAL,
			scope: {
				scope_id: SPACE,
				label: SPACE,
				authority_type: "coordinator",
				membership_epoch: 1,
				sync_reset: { ...BOUNDARY, scope_id: SPACE },
			},
			requestExecutor: peer([page], { duringSnapshot, sourceGeneration: 0 }),
			scanner: new SecretScanner(),
			limit: 100,
			pinnedFingerprint: FINGERPRINT,
			legacySourceSnapshotScopeIds: new Set([SPACE]),
		});

		expect(result.error).toContain("shared_memories_appeared_during_bootstrap");
		expect(memories()).toEqual(stored());
	});

	it("knows every place that calls it", () => {
		const packages = fileURLToPath(new URL("../../", import.meta.url));
		const calls = ["core", "cli", "viewer-server", "mcp-server"].flatMap((name) => {
			const root = join(packages, name, "src");
			return readdirSync(root, { recursive: true, encoding: "utf8" })
				.filter((file) => file.endsWith(".ts") && !/\.test\.ts$|test-fixtures?\.ts$/.test(file))
				.flatMap((file) => {
					const source = readFileSync(join(root, file), "utf8");
					const found = source.match(
						/(?<!function )\bapplyBootstrapSnapshot\(|: applyBootstrapSnapshot;/g,
					);
					return found ? [`${name}/${file.replaceAll("\\", "/")}: ${found.length}`] : [];
				});
		});

		// A new caller needs a case above that shows it keeps the Space's memories.
		expect(calls).toEqual(["core/sync-pass.ts: 3", "cli/commands/sync-bootstrap.ts: 1"]);
	});
});
