import "../../core/src/exchange-off-test-fixtures.js";
/*
 * What crosses between two real stores while a Space's content waits on one of them, through
 * syncOnce, the sync routes and a relay channel. Nothing here stands in for the settings: each
 * test writes the config file the check reads.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	changesHeldBack,
	connect,
	getReplicationCursor,
	pruneReplicationOps,
	readWaitingSpaces,
	recordAccessCleanupOp,
	syncOnce,
} from "@codemem/core";
import { serve } from "@hono/node-server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	clearCoordinatorDeviceRemoved,
	recordCoordinatorDeviceRemoved,
} from "../../core/src/coordinator-removal-notice.js";
import {
	RELEASED_SOURCE_STATES,
	writeReleasedSourceState,
} from "../../core/src/legacy-source-released-state-fixtures.js";
import { refreshProjectSpaceCache } from "../../core/src/project-space-cache.js";
import { PROJECT_NAME_SOURCE_METADATA_KEY } from "../../core/src/project-space-filing.js";
import { confirmTestProjectSpaces } from "../../core/src/project-space-test-fixtures.js";
import { authorityId } from "../../core/src/scope-membership-cache.js";
import { syncScopedChannelOnce } from "../../core/src/sync-channel-pass.js";
import { releaseSpaceMovePauses } from "../../core/src/sync-daemon.js";
import { CLOSED_LOOPBACK_URL } from "./relay-reachability-test-fixtures.js";
import { createSyncApp } from "./sync-app.js";
import { SCOPE } from "./sync-channel-dispatch-test-fixtures.js";
import { passFixture } from "./sync-channel-pass-test-fixtures.js";

// These requests use the plaintext sync protocol, so direct Noise is off.
vi.mock("../../core/src/sync-transport-policy.js", async (original) => ({
	...(await original<typeof import("../../core/src/sync-transport-policy.js")>()),
	DIRECT_NOISE_ACTIVE: false,
}));

/** Nothing answers there, so a refresh of the Project records fails. */
const COORDINATOR = CLOSED_LOOPBACK_URL;
const GROUP = "fixture-group";
const CONFIGURED = JSON.stringify({
	sync_coordinator_url: COORDINATOR,
	sync_coordinator_group: GROUP,
});

type Fixture = Awaited<ReturnType<typeof twoDevices>>;
type Side = "client" | "remote";

let directory: string;
const cleanups: (() => unknown)[] = [];
const useSettings = (text: string) => writeFileSync(join(directory, "config.json"), text);

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "codemem-space-hold-"));
	vi.stubEnv("CODEMEM_CONFIG", join(directory, "config.json"));
	useSettings(CONFIGURED);
});
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

const confirmRecords = (db: Fixture["client"]["db"], orchard = SCOPE) =>
	confirmTestProjectSpaces(db, {
		coordinatorUrl: COORDINATOR,
		groupId: GROUP,
		records: { fixture: SCOPE, orchard },
	});

type PullAnswer = Record<string, unknown>;

/** Two paired members of one Space, whose Project records are confirmed on both. */
async function twoDevices() {
	const f = await passFixture();
	cleanups.push(f.cleanup);
	const stores = { client: f.client, remote: f.remote.store };
	for (const { db } of Object.values(stores)) await confirmRecords(db);
	const app = createSyncApp({ storeFactory: f.remote.storeFactory });
	const requested: string[] = [];
	/** Stands between the devices: changes an answer to a pull of the Space, or replaces it. */
	const pulls = {
		count: 0,
		/** Runs before the remote decides what it answers. */
		before: async (_pull: number) => {},
		answer: (body: PullAnswer): PullAnswer | Response => body,
	};
	/** Runs before the remote reads a push. */
	const pushes = { before: () => {} };
	const fetch = async (request: Request) => {
		const url = new URL(request.url);
		requested.push(url.pathname);
		if (request.method === "POST") pushes.before();
		if (url.searchParams.get("scope_id") !== SCOPE || url.pathname !== "/v1/ops")
			return app.fetch(request);
		pulls.count++;
		await pulls.before(pulls.count);
		const answer = await app.fetch(request);
		const body = pulls.answer((await answer.json()) as PullAnswer);
		return body instanceof Response ? body : Response.json(body, { status: answer.status });
	};
	const server = await new Promise<ReturnType<typeof serve>>((resolve) => {
		const started = serve({ hostname: "127.0.0.1", port: 0, fetch }, () => resolve(started));
	});
	cleanups.push(() => new Promise((resolve) => server.close(resolve)));
	const address = `127.0.0.1:${(server.address() as AddressInfo).port}`;
	return {
		...f,
		stores,
		/** The paths the client asked the remote for. */
		requested,
		pulls,
		pushes,
		/** One `sync once` run in a process of its own, which knows nothing about earlier pulls. */
		async once({ limit }: { limit?: number } = {}) {
			pulls.count = 0;
			const db = connect(f.options.dbPath);
			try {
				return await syncOnce(db, f.remote.localDeviceId, [address], {
					keysDir: f.remote.peerKeysDir,
					dbPath: f.options.dbPath,
					scanner: f.client.scanner,
					wholeLog: true,
					limit,
				});
			} finally {
				db.close();
			}
		},
		sync: ({ limit }: { limit?: number } = {}) =>
			syncOnce(f.client.db, f.remote.localDeviceId, [address], {
				limit,
				keysDir: f.remote.peerKeysDir,
				dbPath: f.options.dbPath,
				scanner: f.client.scanner,
			}),
		/** Stores a memory the device wrote itself, in a session whose Project a person chose. */
		write(side: Side, title: string) {
			const { db } = stores[side];
			const op = f.seed(side, title);
			db.prepare("UPDATE sessions SET metadata_json = ?").run(
				JSON.stringify({ [PROJECT_NAME_SOURCE_METADATA_KEY]: "chosen" }),
			);
			// The fixture dates every change the same, and a position passes what is older.
			db.prepare("UPDATE replication_ops SET created_at = ? WHERE op_id = ?").run(
				new Date().toISOString(),
				op.op_id,
			);
		},
		/** Records the newest change of a memory again, `count` times, as repeated edits would. */
		repeatChange(side: Side, title: string, count: number) {
			const { db } = stores[side];
			const columns = db
				.prepare("SELECT name FROM pragma_table_info('replication_ops') WHERE name <> 'op_id'")
				.pluck()
				.all();
			db.prepare(`WITH RECURSIVE repeats(number) AS
					(SELECT 1 UNION ALL SELECT number + 1 FROM repeats WHERE number < ?)
				INSERT INTO replication_ops(op_id, ${columns.join(", ")})
				SELECT op_id || printf('-%05d', number), ${columns.join(", ")}
				FROM replication_ops, repeats WHERE op_id = ?`).run(count, `${title}-op`);
		},
		/** Puts a memory the device wrote in another Project. */
		moveToOrchard(side: Side, title: string, project = "orchard") {
			const { db } = stores[side];
			const session = db
				.prepare("INSERT INTO sessions(started_at, project, metadata_json) VALUES (?, ?, ?)")
				.run(
					new Date().toISOString(),
					project,
					JSON.stringify({ [PROJECT_NAME_SOURCE_METADATA_KEY]: "chosen" }),
				);
			db.prepare("UPDATE memory_items SET session_id = ? WHERE title = ?").run(
				session.lastInsertRowid,
				title,
			);
		},
		forget(side: Side, title: string) {
			const { db } = stores[side];
			const id = db.prepare("SELECT id FROM memory_items WHERE title = ?").pluck().get(title);
			stores[side].forget(Number(id));
		},
		/** Retention removes every change from the remote's log. */
		pruneLog() {
			const later = Date.now() + 30 * 24 * 3600_000;
			const clock = vi.spyOn(Date, "now").mockReturnValue(later);
			pruneReplicationOps(f.remote.store.db, { scopeId: SCOPE, maxAgeDays: 1 });
			clock.mockRestore();
		},
		/** The memories the device still shows. */
		titles: (side: Side) =>
			stores[side].db
				.prepare("SELECT title FROM memory_items WHERE active = 1 ORDER BY title")
				.pluck()
				.all(),
		position: () => getReplicationCursor(f.client.db, f.remote.localDeviceId, SCOPE),
	};
}

const setManager = (f: Fixture, side: Side, authority: string) =>
	f.stores[side].db
		.prepare("UPDATE replication_scopes SET authority_type = ? WHERE scope_id = ?")
		.run(authority, SCOPE);
const coordinatorId = authorityId(COORDINATOR);
const removal = { coordinatorId, groupIds: [GROUP] };

interface Cause {
	name: string;
	begin(f: Fixture): unknown;
	end(f: Fixture): unknown;
}
const settings = (name: string, text: string): Cause => ({
	name,
	begin: () => useSettings(text),
	end: () => useSettings(CONFIGURED),
});
const manager = (side: Side): Cause => ({
	name: `the ${side} doesn't know the kind of manager`,
	begin: (f) => void setManager(f, side, "future"),
	end: (f) => void setManager(f, side, "coordinator"),
});
const removed = (side: Side): Cause => ({
	name: `the ${side} was removed from sharing and its peer doesn't know yet`,
	begin: async (f) => {
		const { db } = f.stores[side];
		recordCoordinatorDeviceRemoved(db, removal);
		// The coordinator refuses this device's own requests too, so its records go unconfirmed.
		await refreshProjectSpaceCache(db, { coordinatorId, groupId: GROUP }, () =>
			Promise.reject(new Error("device_removed")),
		);
	},
	end: async (f) => {
		clearCoordinatorDeviceRemoved(f.stores[side].db, removal.coordinatorId);
		await confirmRecords(f.stores[side].db);
	},
});
const NOT_CONFIGURED = settings("the settings name no coordinator", "{}");
const UNREADABLE = settings("the settings can't be read", '{ "sync_coordinator_url": ');
const NO_GROUP = settings(
	"the settings name no group",
	JSON.stringify({ sync_coordinator_url: COORDINATOR }),
);
const REFUSED_URL = settings(
	"the coordinator URL is refused",
	JSON.stringify({ sync_coordinator_url: "http://192.0.2.1", sync_coordinator_group: GROUP }),
);

describe.each([NOT_CONFIGURED, UNREADABLE, NO_GROUP, REFUSED_URL, removed("client")])(
	"while $name",
	({ begin, end }) => {
		it("exchanges deletions and no content, and then the content that waited", async () => {
			const f = await twoDevices();
			f.write("client", "client-old");
			f.write("remote", "remote-old");
			expect(await f.sync()).toMatchObject({ ok: true });
			expect(f.titles("client")).toEqual(["client-old", "remote-old"]);
			expect(f.titles("remote")).toEqual(["client-old", "remote-old"]);

			f.write("client", "client-new");
			f.write("remote", "remote-new");
			f.forget("client", "client-old");
			f.forget("remote", "remote-old");
			await begin(f);
			await f.sync();
			expect(f.titles("client")).toEqual(["client-new"]);
			expect(f.titles("remote")).toEqual(["remote-new"]);

			await end(f);
			expect(await f.sync()).toMatchObject({ ok: true });
			for (const side of ["client", "remote"] as const)
				expect(f.titles(side)).toEqual(["client-new", "remote-new"]);
		});
	},
);

describe.each([
	NOT_CONFIGURED,
	UNREADABLE,
	NO_GROUP,
	manager("remote"),
	manager("client"),
	removed("client"),
	removed("remote"),
])("a deletion that only a snapshot carries, while $name", ({ begin, end }) => {
	it("waits with nothing changed, and arrives afterwards", async () => {
		const f = await twoDevices();
		f.write("client", "client-own");
		f.write("remote", "gone");
		expect(await f.sync()).toMatchObject({ ok: true });
		f.write("remote", "kept");
		expect(await f.sync()).toMatchObject({ ok: true });
		f.forget("remote", "gone");
		f.pruneLog();
		// The log ends after the client's position, so its next read asks for a snapshot.
		await f.sync();
		expect(f.titles("client")).toContain("gone");
		expect(f.position()).toEqual([null, null]);
		const rows = () => [
			f.client.db.prepare("SELECT * FROM memory_items ORDER BY id").all(),
			f.client.db.prepare("SELECT * FROM sync_reset_state_v2 ORDER BY scope_id").all(),
			f.remote.store.db.prepare("SELECT * FROM memory_items ORDER BY id").all(),
			f.position(),
		];
		const before = rows();

		await begin(f);
		for (let pass = 0; pass < 2; pass++) {
			expect((await f.sync()).perScopeResults).toMatchObject([{ paused: true }]);
			expect(rows()).toEqual(before);
		}

		await end(f);
		expect(await f.sync()).toMatchObject({ ok: true });
		expect(f.titles("client")).toEqual(["client-own", "kept"]);
	});
});

it("records a push that finds the peer's store locked as failed, and sends it again", async () => {
	const f = await twoDevices();
	f.write("client", "first");
	expect(await f.sync()).toMatchObject({ ok: true });
	f.write("client", "second");
	const remote = f.remote.store.db;
	remote.pragma("busy_timeout = 50");
	const other = connect(remote.name);
	cleanups.push(() => other.close());
	f.pushes.before = () => {
		if (!other.inTransaction) other.exec("BEGIN IMMEDIATE");
	};

	expect(await f.sync()).toMatchObject({ ok: false });

	other.exec("ROLLBACK");
	f.pushes.before = () => {};
	expect(f.titles("remote")).toEqual(["first"]);
	const attempt = "SELECT ok, error FROM sync_attempts ORDER BY id DESC LIMIT 1";
	expect(f.client.db.prepare(attempt).get()).toMatchObject({ ok: 0, error: expect.any(String) });
	expect(await f.sync()).toMatchObject({ ok: true });
	expect(f.titles("remote")).toEqual(["first", "second"]);
});

it("removes a copy with a pushed notice that names the peer, which pulls nothing", async () => {
	const f = await twoDevices();
	f.write("client", "withdrawn");
	expect(await f.sync()).toMatchObject({ ok: true });
	expect(f.titles("remote")).toEqual(["withdrawn"]);
	recordAccessCleanupOp(f.client.db, {
		importKey: String(f.client.db.prepare("SELECT import_key FROM memory_items").pluck().get()),
		deviceId: f.client.deviceId,
		cleanupScopeId: SCOPE,
		targetPeerDeviceId: f.remote.localDeviceId,
		clockRev: 2,
		clockUpdatedAt: new Date().toISOString(),
	});

	expect(await f.sync()).toMatchObject({ ok: true });

	expect(f.titles("remote")).toEqual([]);
});

it("brings a deletion behind more than 2,000 waiting changes once the wait ends", async () => {
	const f = await twoDevices();
	f.write("remote", "deleted");
	expect(await f.sync()).toMatchObject({ ok: true });
	// The first sync brought a snapshot. This one reads the log up to its end.
	expect(await f.sync()).toMatchObject({ ok: true });
	expect(f.titles("client")).toEqual(["deleted"]);
	f.write("remote", "waiting");
	f.repeatChange("remote", "waiting", 2099);
	f.forget("remote", "deleted");

	setManager(f, "remote", "future");
	const before = f.position();
	// One pull looks past four pages of 500 changes, and nothing it passed counts as read.
	expect(changesHeldBack(await f.sync())).toBe(true);
	expect(f.titles("client")).toEqual(["deleted"]);
	expect(f.position()).toEqual(before);
	expect(readWaitingSpaces(f.stores.remote.db)).toMatchObject([
		{ reason: "unknown_manager", spaces: 1 },
	]);

	setManager(f, "remote", "coordinator");
	for (let pass = 0; pass < 6; pass++) expect(await f.sync()).toMatchObject({ ok: true });
	expect(f.titles("client")).toEqual(["waiting"]);
	expect(changesHeldBack(await f.sync())).toBe(false);
});

it("says that changes are held back until the first complete pull, and nothing more", async () => {
	const f = await twoDevices();
	f.write("remote", "sent");
	await f.sync();
	expect(changesHeldBack(await f.sync())).toBe(false);
	f.write("remote", "waiting");
	setManager(f, "remote", "future");

	// Also when the pull read the log to its end.
	for (let pass = 0; pass < 2; pass++) {
		const result = await f.sync();
		expect(result.ok).toBe(true);
		const [space] = result.perScopeResults ?? [];
		expect(space).toMatchObject({ scope_id: SCOPE, ok: true, opsIn: 0, heldBack: true });
	}

	setManager(f, "remote", "coordinator");
	const complete = await f.sync();
	expect(f.titles("client")).toContain("waiting");
	expect(changesHeldBack(complete)).toBe(false);
});

/** From the second pull on, the answer names the place where the first one stopped. */
function stuck() {
	let first: unknown;
	return (body: PullAnswer, pull: number) => {
		if (pull === 1) first = body.scan_cursor;
		return pull === 1 ? body : { ...body, ops: [], scan_cursor: first };
	};
}

const refusedWith =
	(status: number, error = "refused") =>
	(body: PullAnswer, pull: number) =>
		pull === 1
			? body
			: Response.json({ error, reset_required: error === "reset_required" }, { status });

/** As if everything after the first page was written during the pull. */
const endedBefore = (body: PullAnswer) => ({ ...body, log_end: "2000-01-01T00:00:00.000Z|~" });

/** Holds back `waiting` changes, with a deletion in the first page and one behind them all. */
async function deletionsAmongWaiting(waiting: number) {
	const f = await twoDevices();
	f.write("remote", "early");
	f.write("remote", "late");
	await f.sync();
	await f.sync();
	expect(f.titles("client")).toEqual(["early", "late"]);
	setManager(f, "remote", "future");
	f.write("remote", "waiting-first");
	f.forget("remote", "early");
	f.write("remote", "waiting");
	f.repeatChange("remote", "waiting", waiting - 2);
	f.forget("remote", "late");
	return { ...f, before: f.position() };
}

describe("one sync once run, with a deletion in the first page and another behind the rest", () => {
	it.each([600, 2100])("brings both past %i waiting changes", async (waiting) => {
		const f = await deletionsAmongWaiting(waiting);

		const result = await f.once();

		expect(result.ok).toBe(true);
		expect(f.titles("client")).toEqual([]);
		expect(result.perScopeResults).toMatchObject([{ opsIn: 2 }]);
		// The content still waits, and the position stays in front of it.
		expect(changesHeldBack(result)).toBe(true);
		expect(f.position()).toEqual(f.before);
	});

	it.each<[string, number, (body: PullAnswer, pull: number) => PullAnswer | Response]>([
		["the peer is an older version", 1, ({ log_end: _, ...body }) => body],
		["an answer makes no progress", 2, stuck()],
		["the peer limits requests", 2, refusedWith(429)],
		["the peer refuses", 2, refusedWith(403)],
		["the peer has started a new log", 2, refusedWith(409, "reset_required")],
		["the peer pauses the Space", 2, refusedWith(409, "transfer_paused")],
		["the log had ended there when the pull began", 1, endedBefore],
	])("ends when %s, and says that changes are held back", async (_name, pulls, answer) => {
		const f = await deletionsAmongWaiting(600);
		f.pulls.answer = (body) => answer(body, f.pulls.count);

		const result = await f.once();

		expect(f.pulls.count).toBe(pulls);
		expect(result.ok).toBe(true);
		expect(changesHeldBack(result)).toBe(true);
		expect(f.titles("client")).toEqual(["late"]);
		expect(f.position()).toEqual(f.before);
	});

	it("reads to the end of a log that is stamped ahead of the clock", async () => {
		const f = await deletionsAmongWaiting(600);
		// Many changes at once, or a clock that went back, leave stamps in the future.
		f.stores.remote.db
			.prepare(
				"UPDATE replication_ops SET created_at = '2099' || substr(created_at, 5) WHERE created_at || '|' || op_id > ?",
			)
			.run(f.before[0]);

		await f.once();

		expect(f.titles("client")).toEqual([]);
	});

	it("answers with a change that stops waiting between two pages", async () => {
		const { f, record } = await waitingProjects();
		await record("client", []);
		f.pulls.before = async (pull) => void (pull === 3 && (await record("remote", ["garden"])));

		const result = await f.once({ limit: 2 });

		expect(f.pulls.count).toBeGreaterThan(2);
		expect(f.titles("client")).toEqual(["garden", "known", "plain"]);
		expect(changesHeldBack(result)).toBe(true);
	});

	it("goes on to a later deletion after a change that stops waiting between two pages", async () => {
		const { f, record } = await waitingProjects();
		await record("client", []);
		f.forget("remote", "known");
		// "meadow" keeps waiting, so the answer starts again at a change before the last page read.
		f.pulls.before = async (pull) => void (pull === 3 && (await record("remote", ["garden"])));

		const result = await f.once({ limit: 2 });

		expect(f.titles("client")).toEqual(["garden", "plain"]);
		expect(changesHeldBack(result)).toBe(true);
	});

	it("goes on when everything in the first page stops waiting between two pages", async () => {
		const { f, record } = await waitingProjects();
		f.forget("remote", "known");
		f.pulls.before = async (pull) => {
			if (pull === 1) await record("remote", []);
			if (pull === 3) await record("remote", ["garden", "meadow"]);
		};
		await record("client", ["meadow"]);

		await f.once({ limit: 2 });

		// The first page had only "garden" and "meadow-0", so the answer names no scan position.
		expect(f.titles("client")).toHaveLength(22);
		expect(f.titles("client")).not.toContain("known");
	});

	it("says nothing about when another Space was written to", async () => {
		const f = await deletionsAmongWaiting(3);
		const ends: unknown[] = [];
		f.pulls.answer = (body) => {
			ends.push(body.log_end);
			return body;
		};
		await f.sync();
		f.write("remote", "elsewhere");
		f.stores.remote.db.exec(`UPDATE replication_ops SET scope_id = 'hidden',
			created_at = '2099-01-01T00:00:00.000Z' WHERE op_id = 'elsewhere-op'`);
		await f.sync();

		expect(ends).toHaveLength(2);
		expect(ends[0]).toMatch(/^20\d\d-.*\|~$/);
		expect(ends[1]).toBe(ends[0]);
	});

	it("asks for no more once this device leaves the Space's Project", async () => {
		const f = await deletionsAmongWaiting(600);
		f.pulls.answer = (body) => {
			f.client.db
				.prepare(`INSERT INTO project_scope_withdrawals(
					scope_id, canonical_project_identity, group_id, withdrawn_at
				) VALUES (?, 'fixture', ?, 'now')`)
				.run(SCOPE, GROUP);
			return body;
		};

		expect(changesHeldBack(await f.once())).toBe(true);
		expect(f.pulls.count).toBe(1);
	});

	it("reports a later page that can't be applied as a failure", async () => {
		const f = await deletionsAmongWaiting(600);
		f.client.db.exec(`CREATE TRIGGER refuse_late BEFORE UPDATE ON memory_items
			WHEN NEW.title = 'late' BEGIN SELECT RAISE(ABORT, 'refused'); END`);

		const result = await f.once();
		expect(result).toMatchObject({ ok: false, perScopeResults: [{ ok: false, opsIn: 1 }] });
		expect(f.pulls.count).toBe(2);
	});

	it("ends after a minute, and says that changes are held back", async () => {
		const f = await deletionsAmongWaiting(600);
		const now = performance.now.bind(performance);
		let passed = 0;
		vi.spyOn(performance, "now").mockImplementation(() => now() + passed);
		f.pulls.answer = (body) => {
			passed = 60_000;
			return body;
		};

		expect(changesHeldBack(await f.once())).toBe(true);
		expect(f.pulls.count).toBe(1);
	});
});

/**
 * With two entries to a page: "garden" waits first, then "meadow", whose Projects have no record
 * yet. Behind them are "plain", which may go out, a deletion, and more of "meadow".
 */
async function waitingProjects() {
	const f = await twoDevices();
	f.write("remote", "known");
	f.write("remote", "late");
	await f.sync();
	await f.sync();
	const add = (title: string) => {
		f.write("remote", title);
		if (title !== "plain") f.moveToOrchard("remote", title, title.split("-")[0]);
	};
	for (const title of ["garden", "meadow-0", "meadow-1", "plain"]) add(title);
	f.forget("remote", "late");
	for (let count = 2; count < 20; count++) add(`meadow-${count}`);
	f.stores.remote.db.exec(`UPDATE memory_items SET project =
		(SELECT project FROM sessions WHERE sessions.id = memory_items.session_id)`);
	const record = (side: Side, names: string[], garden = SCOPE) =>
		confirmTestProjectSpaces(f.stores[side].db, {
			coordinatorUrl: COORDINATOR,
			groupId: GROUP,
			records: {
				...Object.fromEntries(names.map((name) => [name, SCOPE])),
				fixture: SCOPE,
				garden,
			},
		});
	return { f, record };
}

type Recorder = Awaited<ReturnType<typeof waitingProjects>>["record"];

describe.each([
	["direct", (f: Fixture) => f.sync({ limit: 2 })],
	["relay", (f: Fixture) => syncScopedChannelOnce({ ...f.options, limit: 2 })],
] as const)("a change that stops waiting while pulls look past it, %s", (_name, pull) => {
	/** "plain" and the deletion have arrived ahead of what waits. */
	async function lookedAhead() {
		const { f, record } = await waitingProjects();
		await record("client", ["meadow"]);
		await pull(f);
		await pull(f);
		expect(f.titles("client")).toEqual(["known", "plain"]);
		return { f, record };
	}

	it("arrives with the next pull, and what came ahead isn't applied again", async () => {
		const { f, record } = await lookedAhead();
		f.client.db.exec(`UPDATE memory_items SET title = 'plain, newer', rev = rev + 1,
			updated_at = '2099-01-01T00:00:00.000Z' WHERE title = 'plain'`);

		await record("remote", []);
		await pull(f);
		expect(f.titles("client")).toEqual(["garden", "known", "plain, newer"]);

		await record("remote", ["meadow"]);
		for (let count = 0; count < 15; count++) await pull(f);
		const meadow = Array.from({ length: 20 }, (_, count) => `meadow-${count}`);
		expect(f.titles("client")).toEqual([...meadow, "garden", "known", "plain, newer"].sort());
	});

	it.each([
		[
			"its Project is recorded elsewhere",
			(_f: Fixture, record: Recorder) => record("remote", [], "elsewhere"),
		],
		[
			"access ended",
			(f: Fixture) =>
				f.stores.remote.db
					.prepare("UPDATE scope_memberships SET status = 'revoked' WHERE device_id = ?")
					.run(f.client.deviceId),
		],
	] as const)("isn't sent when %s", async (_reason, ends) => {
		const { f, record } = await lookedAhead();
		await ends(f, record);
		for (let count = 0; count < 5; count++) await pull(f);
		expect(f.titles("client")).toEqual(["known", "plain"]);
	});
});

it.each([UNREADABLE, manager("client")])(
	"asks for no snapshot that it couldn't apply, while $name",
	async ({ begin }) => {
		const f = await twoDevices();
		f.write("remote", "remote-old");
		await f.sync();
		f.write("remote", "remote-new");
		await f.sync();
		f.forget("remote", "remote-old");
		f.pruneLog();
		await f.sync();
		expect(f.position()).toEqual([null, null]);
		await begin(f);
		f.requested.length = 0;
		await f.sync();
		expect(f.requested).toContain("/v1/status");
		expect(f.requested).not.toContain("/v1/snapshot");
	},
);

it("answers with its deletions and no content while it was removed from sharing", async () => {
	const { begin, end } = removed("remote");
	const f = await twoDevices();
	f.write("client", "client-old");
	f.write("remote", "remote-old");
	expect(await f.sync()).toMatchObject({ ok: true });

	f.write("remote", "remote-new");
	f.forget("client", "client-old");
	f.forget("remote", "remote-old");
	await begin(f);
	await f.sync();
	expect(f.titles("client")).toEqual([]);
	expect(f.titles("remote")).toEqual(["remote-new"]);

	// What the peer sends in the meantime waits too, and the peer keeps its place.
	f.write("client", "client-new");
	expect(await f.sync()).toMatchObject({ ok: false });
	expect(f.titles("remote")).toEqual(["remote-new"]);

	await end(f);
	expect(await f.sync()).toMatchObject({ ok: true });
	for (const side of ["client", "remote"] as const)
		expect(f.titles(side)).toEqual(["client-new", "remote-new"]);
});

it("sends nothing in a Space whose kind of manager it doesn't know, but its deletions", async () => {
	const f = await twoDevices();
	f.write("remote", "remote-old");
	expect(await f.sync()).toMatchObject({ ok: true });

	setManager(f, "remote", "future");
	f.write("remote", "remote-new");
	f.forget("remote", "remote-old");
	await f.sync();
	expect(f.titles("client")).toEqual([]);

	setManager(f, "remote", "coordinator");
	expect(await f.sync()).toMatchObject({ ok: true });
	expect(f.titles("client")).toEqual(["remote-new"]);
});

describe.each(["an interrupted move, pinned", "a committed move, pinned"])("around %s", (name) => {
	const pin = (f: Fixture) => {
		const state = RELEASED_SOURCE_STATES.find((released) => released.name === name);
		if (!state) throw new Error("missing released state");
		writeReleasedSourceState(f.client.db, state, {
			sourceScopeId: SCOPE,
			groupId: GROUP,
			coordinatorId: COORDINATOR,
			localDeviceId: f.remote.peerDeviceId,
			peerDeviceId: f.remote.localDeviceId,
		});
	};

	it("exchanges no content until this process has released it", async () => {
		const f = await twoDevices();
		f.write("client", "client-new");
		f.write("remote", "remote-new");
		pin(f);
		await f.sync();
		expect(f.titles("remote")).toEqual(["remote-new"]);
		expect(f.titles("client")).toEqual(["client-new"]);

		releaseSpaceMovePauses(f.client.db);
		expect(await f.sync()).toMatchObject({ ok: true });
		for (const side of ["client", "remote"] as const)
			expect(f.titles(side)).toEqual(["client-new", "remote-new"]);
	});

	it("sends what waited by the records of that moment, with the deletions", async () => {
		const f = await twoDevices();
		f.write("client", "deleted");
		expect(await f.sync()).toMatchObject({ ok: true });
		expect(f.titles("remote")).toEqual(["deleted"]);

		f.write("client", "withdrawn");
		f.moveToOrchard("client", "withdrawn");
		f.write("client", "added");
		pin(f);
		f.forget("client", "deleted");
		await f.sync();
		expect(f.titles("remote")).toEqual(["deleted"]);
		await confirmRecords(f.client.db, "space-without-the-peer");

		releaseSpaceMovePauses(f.client.db);
		await f.sync();
		expect(f.titles("remote")).toEqual(["added"]);
		for (const table of ["memory_items", "replication_ops"])
			expect(
				JSON.stringify(f.remote.store.db.prepare(`SELECT * FROM ${table}`).all()),
			).not.toContain("withdrawn");
	});

	it("sends no content to a peer that lost the Space in the meantime", async () => {
		const f = await twoDevices();
		f.write("client", "client-old");
		expect(await f.sync()).toMatchObject({ ok: true });
		f.write("client", "client-new");
		pin(f);
		await f.sync();
		f.client.db
			.prepare(
				"UPDATE scope_memberships SET status = 'revoked' WHERE scope_id = ? AND device_id = ?",
			)
			.run(SCOPE, f.remote.localDeviceId);

		releaseSpaceMovePauses(f.client.db);
		await f.sync();
		expect(f.titles("remote")).toEqual(["client-old"]);
	});

	it("keeps waiting while the hold itself can't be read", async () => {
		const f = await twoDevices();
		f.write("client", "client-new");
		pin(f);
		const { db } = f.client;
		const prepare = db.prepare.bind(db);
		const reads = vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
			if (/FROM\s+legacy_source_transport_sources/.test(sql))
				throw new Error("database disk image is malformed");
			return prepare(sql);
		});
		await f.sync().catch(() => undefined);
		expect(f.titles("remote")).toEqual([]);

		reads.mockRestore();
		releaseSpaceMovePauses(db);
		expect(await f.sync()).toMatchObject({ ok: true });
		expect(f.titles("remote")).toEqual(["client-new"]);
	});
});

it.each([NOT_CONFIGURED, UNREADABLE])(
	"exchanges no content over a relay channel while $name",
	async ({ begin, end }) => {
		const f = await twoDevices();
		f.write("client", "client-new");
		f.write("remote", "remote-new");

		await begin(f);
		await syncScopedChannelOnce(f.options);
		expect(f.titles("client")).toEqual(["client-new"]);
		expect(f.titles("remote")).toEqual(["remote-new"]);

		await end(f);
		expect(await syncScopedChannelOnce(f.options)).toMatchObject({ ok: true });
		for (const side of ["client", "remote"] as const)
			expect(f.titles(side)).toEqual(["client-new", "remote-new"]);
	},
);

describe("when the stored state can't be read", () => {
	/** Every read of what holds a Space's content fails on one device. */
	function failReads(f: Fixture, side: Side) {
		const { db } = f.stores[side];
		const prepare = db.prepare.bind(db);
		return vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
			if (sql.startsWith("SELECT authority_type FROM replication_scopes WHERE scope_id = ?"))
				throw new Error("database disk image is malformed");
			return prepare(sql);
		});
	}

	it.each(["client", "remote"] as const)("changes nothing on either side (%s)", async (side) => {
		const f = await twoDevices();
		f.write("client", "client-new");
		f.write("remote", "remote-new");
		const reads = failReads(f, side);

		await f.sync().catch(() => undefined);
		expect(f.titles("client")).toEqual(["client-new"]);
		expect(f.titles("remote")).toEqual(["remote-new"]);
		expect(f.position()).toEqual([null, null]);

		reads.mockRestore();
		expect(await f.sync()).toMatchObject({ ok: true });
		for (const store of ["client", "remote"] as const)
			expect(f.titles(store)).toEqual(["client-new", "remote-new"]);
	});
});
