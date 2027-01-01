import "../../core/src/exchange-off-test-fixtures.js";
/* What a device sends between the upgrade that needs Project records and a Project's first record.
 * A change queued before the upgrade waits for that record. A deletion and other Projects' changes
 * go out meanwhile, over the relay channel and over direct sync, however many pages they fill. */
import { symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { MemoryStore, syncOnce } from "@codemem/core";
import { afterEach, expect, it, vi } from "vitest";
import { pinLegacySourceTransport } from "../../core/src/legacy-source-history-store.js";
import { createPeerHttpExecutor } from "../../core/src/peer-http-client.js";
import { confirmTestProjectSpaces } from "../../core/src/project-space-test-fixtures.js";
import { refreshTestScopeRows } from "../../core/src/scope-membership-cache-test-fixtures.js";
import { syncScopedChannelOnce } from "../../core/src/sync-channel-pass.js";
import {
	clearSyncChannelProgress,
	getSyncChannelProgress,
} from "../../core/src/sync-channel-progress.js";
import { releaseSpaceMovePauses } from "../../core/src/sync-daemon.js";
import {
	clearReplicationCursorLastApplied,
	getReplicationCursor,
	getSyncResetState,
	pruneReplicationOps,
	recordReplicationOp,
	setReplicationCursor,
	setSyncResetState,
} from "../../core/src/sync-replication.js";
import { ORIGIN, SCOPE } from "./sync-channel-dispatch-test-fixtures.js";
import { passFixture } from "./sync-channel-pass-test-fixtures.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("../../core/src/coordinator-settings.js", () => ({ coordinatorGap: () => null }));

const coordinatorUrl = "https://coordinator.example.test";
const groupId = "fixture-group";
const FIRST_RECORD = {
	revision: 1,
	project_name: "Alpha",
	left_scope_id: null,
	entered_scope_id: SCOPE,
};

type Fixture = Awaited<ReturnType<typeof passFixture>>;
type Side = "client" | "remote";
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
});

const storeOf = (f: Fixture, side: Side) => (side === "client" ? f.client : f.remote.store);
const other = (side: Side): Side => (side === "client" ? "remote" : "client");

/** Two paired stores as 0.51 left them: no coordinator records yet, and nothing checks for one. */
async function fixture(options?: Parameters<typeof passFixture>[0]) {
	const f = await passFixture(options);
	cleanups.push(f.cleanup);
	vi.stubGlobal("fetch", async () => {
		throw new Error("no network in this test");
	});
	useCoordinator(false);
	// Pulls read ops from here on. Without a position the first one would take a snapshot.
	const start = { lastApplied: "2025-01-01T00:00:00Z|start" };
	setReplicationCursor(f.client.db, f.remote.localDeviceId, start, SCOPE);
	return f;
}

function useCoordinator(on: boolean) {
	vi.stubEnv("CODEMEM_SYNC_COORDINATOR_URL", on ? coordinatorUrl : undefined);
	vi.stubEnv("CODEMEM_SYNC_COORDINATOR_GROUPS", on ? groupId : undefined);
}

/**
 * A memory this side wrote and queued on 0.51, for a Project whose name was chosen, so its record
 * files it. No record was checked then.
 */
function write(f: Fixture, side: Side, title: string, project: string) {
	const upgraded = process.env.CODEMEM_SYNC_COORDINATOR_URL !== undefined;
	useCoordinator(false);
	const op = f.seed(side, title);
	useCoordinator(upgraded);
	const { db } = storeOf(f, side);
	const session = db
		.prepare(`INSERT INTO sessions(started_at, cwd, project, user, tool_version, metadata_json)
			VALUES ('2026-01-01T00:00:00Z', '', ?, 'fixture', 'test', '{"project_name_source":"chosen"}')`)
		.run(project).lastInsertRowid;
	db.prepare("UPDATE memory_items SET session_id = ?, project = ? WHERE import_key = ?").run(
		session,
		project,
		op.entity_id,
	);
	return op;
}

const memoryId = (store: MemoryStore, title: string) =>
	store.db.prepare("SELECT id FROM memory_items WHERE title = ?").pluck().get(title) as number;

/** What a store holds under each title: its revision and text, or that it was deleted. */
function held(store: MemoryStore, ...titles: string[]) {
	const row = store.db.prepare("SELECT active, rev, body_text FROM memory_items WHERE title = ?");
	return titles.map((title) => {
		const copy = row.get(title) as { active: number; rev: number; body_text: string } | undefined;
		if (!copy) return "none";
		return copy.active ? `${copy.rev}:${copy.body_text}` : "deleted";
	});
}

/** Both devices read these records, as after the coordinator refresh that starts each pass. */
async function records(
	f: Fixture,
	names: Record<string, string>,
	changes: Parameters<typeof confirmTestProjectSpaces>[1]["changes"] = [],
) {
	useCoordinator(true);
	for (const db of [f.client.db, f.remote.store.db])
		await confirmTestProjectSpaces(db, {
			coordinatorUrl,
			groupId,
			records: { Beta: SCOPE, ...names },
			changes,
		});
}

async function sync(f: Fixture, options: Partial<Fixture["options"]> = {}) {
	const result = await syncScopedChannelOnce({ ...f.options, ...options });
	expect(result.ok, result.error).toBe(true);
	return result;
}

const position = (op: { created_at: string; op_id: string }) => `${op.created_at}|${op.op_id}`;
const outboundAck = (f: Fixture) =>
	getSyncChannelProgress(f.client.db, f.remote.localDeviceId, SCOPE)?.last_acked_cursor ?? null;
const inboundCursor = (f: Fixture) =>
	getReplicationCursor(f.client.db, f.remote.localDeviceId, SCOPE)[0];
/** The op IDs each POST carried since the last call. */
function posted(f: Fixture): string[][] {
	return f.requests.splice(0).flatMap((request) => {
		if (request.method !== "POST") return [];
		const { ops } = JSON.parse(Buffer.from(request.bodyBytes).toString());
		return [ops.map((op: { op_id: string }) => op.op_id)];
	});
}

/** A content change to a delivered memory, as its next revision and that revision's op. */
function redact({ db, deviceId }: MemoryStore, title: string) {
	const now = new Date().toISOString();
	const change = "UPDATE memory_items SET body_text = 'gone', rev = rev + 1, updated_at = ?";
	const id = db.prepare(`${change} WHERE title = ? RETURNING id`).pluck().get(now, title) as number;
	const stamp = { deviceId, clockDeviceId: deviceId, createdAt: now };
	recordReplicationOp(db, { memoryId: id, opType: "upsert", ...stamp });
}

/** Alpha has two delivered memories. Then one is redacted, one forgotten, and a third captured. */
async function queueOnOldVersion(f: Fixture, side: Side) {
	const writer = storeOf(f, side);
	write(f, side, "a-redacted", "Alpha");
	write(f, side, "b-forgotten", "Alpha");
	await sync(f);
	expect(held(storeOf(f, other(side)), "a-redacted", "b-forgotten")).toEqual([
		"1:Shared memory",
		"1:Shared memory",
	]);
	write(f, side, "c-captured", "Alpha");
	redact(writer, "a-redacted");
	writer.forget(memoryId(writer, "b-forgotten"));
	write(f, side, "d-unrelated", "Beta");
}

const QUEUED = ["a-redacted", "b-forgotten", "c-captured", "d-unrelated"];

it.each([
	["pushes", "client"],
	["pulls", "remote"],
] as const)(
	"%s a queued redaction and capture once the first record is confirmed, and Forget before it",
	async (_name, side) => {
		const f = await fixture();
		await queueOnOldVersion(f, side);
		const reader = storeOf(f, other(side));
		await records(f, {});

		for (let pass = 0; pass < 3; pass++) await sync(f);
		const during = ["1:Shared memory", "deleted", "none", "1:Shared memory"];
		expect(held(reader, ...QUEUED)).toEqual(during);

		await records(f, { Alpha: SCOPE }, [FIRST_RECORD]);
		await sync(f);
		const after = ["2:gone", "deleted", "1:Shared memory", "1:Shared memory"];
		expect(held(reader, ...QUEUED)).toEqual(after);
		expect(held(reader, ...QUEUED)).toEqual(held(storeOf(f, side), ...QUEUED));
	},
);

it("pushes every later relay page past held ones, once, and ends the pass", async () => {
	const f = await fixture();
	write(f, "client", "a-before", "Beta");
	await sync(f);
	await records(f, {});
	for (const title of ["b-held", "c-held"]) write(f, "client", title, "Alpha");
	for (const title of ["d-later", "e-later"]) write(f, "client", title, "Beta");
	posted(f);

	expect(await sync(f, { limit: 1 })).toMatchObject({ opsOut: 2 });
	expect(posted(f)).toEqual([["d-later-op"], ["e-later-op"]]);
	expect(outboundAck(f)).toBe("2026-01-01T00:00:00Z|a-before-op");

	// A later pass scans the same pages without sending what the peer already acknowledged.
	write(f, "client", "f-later", "Beta");
	expect(await sync(f, { limit: 1 })).toMatchObject({ opsOut: 1 });
	expect(posted(f)).toEqual([["f-later-op"]]);
	expect(outboundAck(f)).toBe("2026-01-01T00:00:00Z|a-before-op");

	await records(f, { Alpha: SCOPE }, [FIRST_RECORD]);
	expect(await sync(f, { limit: 1 })).toMatchObject({ opsOut: 2 });
	expect(posted(f)).toEqual([["b-held-op"], ["c-held-op"]]);
	expect(outboundAck(f)).toBe("2026-01-01T00:00:00Z|f-later-op");
	expect(held(f.remote.store, "b-held", "c-held")).toEqual(["1:Shared memory", "1:Shared memory"]);
});

/** Sets the Projects this device doesn't send to its peer. */
function excludeProjects(f: Fixture, ...projects: string[]) {
	const filter = JSON.stringify(projects);
	f.client.db.prepare("UPDATE sync_peers SET projects_exclude_json = ?").run(filter);
}

/** Calls `act` as this device reads each page of what it pushes over relay. Returns how to stop. */
function onOutboundPage(f: Fixture, act: () => void) {
	const { db } = f.client;
	const prepare = db.prepare.bind(db);
	const spy = vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
		if (sql.startsWith("SELECT * FROM replication_ops WHERE device_id")) act();
		return prepare(sql);
	});
	return () => spy.mockRestore();
}

/** A relay pass of one-op pages, each taking `seconds` of the minute that a pass may last. */
async function slowPass(f: Fixture, seconds: number) {
	const clock = performance.now.bind(performance);
	let spent = 0;
	const now = vi.spyOn(performance, "now").mockImplementation(() => clock() + spent);
	const stop = onOutboundPage(f, () => {
		spent += seconds * 1000;
	});
	await syncScopedChannelOnce({ ...f.options, limit: 1 });
	stop();
	now.mockRestore();
}

it.each([
	["", false],
	[" on a device whose startup dropped a 0.51 move's pin", true],
])(
	"reaches later changes over short relay passes, then rechecks held ones%s",
	async (_name, pinned) => {
		const f = await fixture();
		if (pinned) {
			pinLegacySourceTransport(f.client.db, coordinatorUrl, groupId, new Set(["moved-space"]));
			releaseSpaceMovePauses(f.client.db);
		}
		write(f, "client", "a-forgotten", "Alpha");
		await sync(f);
		await records(f, {});
		const waiting = ["b-held", "c-held", "d-held", "e-held"];
		for (const title of waiting) write(f, "client", title, "Alpha");
		write(f, "client", "f-later", "Beta");
		f.client.forget(memoryId(f.client, "a-forgotten"));

		// Every pass runs out of time within three pages, and the first four hold an op.
		for (let pass = 0; pass < 4; pass++) await slowPass(f, 25);
		expect(held(f.remote.store, "a-forgotten", "f-later")).toEqual(["deleted", "1:Shared memory"]);
		expect(held(f.remote.store, ...waiting)).toEqual(waiting.map(() => "none"));
		expect(outboundAck(f)).toBe("2026-01-01T00:00:00Z|a-forgotten-op");

		// This device now writes more in each pass than the pass can read. The record arrives after
		// the second of these passes, which ran out of time past three of the held ops.
		for (let pass = 0; pass < 8; pass++) {
			for (let edit = 0; edit < 4; edit++) redact(f.client, "f-later");
			await slowPass(f, 25);
			if (pass === 1) await records(f, { Alpha: SCOPE }, [FIRST_RECORD]);
		}
		expect(held(f.remote.store, ...waiting)).toEqual(waiting.map(() => "1:Shared memory"));
	},
);

it.each([
	["before the pass", false],
	["as it goes out", true],
])(
	"sends a relay change refused %s once the peer's filter allows it, past a held one",
	async (_name, late) => {
		const f = await fixture();
		await records(f, {});
		write(f, "client", "a-held", "Alpha");
		write(f, "client", "b-refused", "Beta");

		if (!late) excludeProjects(f, "Beta");
		const stop = onOutboundPage(f, () => {
			if (late) setImmediate(() => excludeProjects(f, "Beta"));
		});
		await sync(f);
		stop();
		expect(held(f.remote.store, "b-refused")).toEqual(["none"]);
		posted(f);

		excludeProjects(f);
		for (let pass = 0; pass < 2; pass++) await sync(f);
		expect(posted(f)).toEqual([["b-refused-op"]]);
		expect(held(f.remote.store, "a-held", "b-refused")).toEqual(["none", "1:Shared memory"]);
		expect(outboundAck(f)).toBeNull();
	},
);

it("goes on where a relay pass ran out of time, still holding what that pass did not reread", async () => {
	const f = await fixture();
	await records(f, {});
	write(f, "client", "a-held", "Alpha");
	write(f, "client", "b-later", "Beta");
	write(f, "client", "c-held", "Alpha");
	write(f, "client", "d-later", "Beta");
	// The first page holds an op and sends nothing. The next pass sends the rest.
	await slowPass(f, 60);
	expect(posted(f)).toEqual([]);
	await sync(f, { limit: 1 });
	expect(posted(f)).toEqual([["b-later-op"], ["d-later-op"]]);

	// The next pass goes on after the page this one read, and the one after it rechecks that page.
	await slowPass(f, 60);
	await records(f, { Alpha: SCOPE }, [FIRST_RECORD]);
	for (let pass = 0; pass < 2; pass++) await sync(f, { limit: 1 });
	expect(posted(f)).toEqual([["c-held-op"], ["a-held-op"]]);
	expect(outboundAck(f)).toBe("2026-01-01T00:00:00Z|d-later-op");
});

it.each([
	["while a later one times out", ["b-later"]],
	["after a short pass that finds nothing later", []],
])("rechecks held relay changes %s", async (_name, later) => {
	const f = await fixture();
	await records(f, {});
	write(f, "client", "a-held", "Alpha");
	for (const title of later) write(f, "client", title, "Beta");
	await slowPass(f, 60);
	await records(f, { Alpha: SCOPE }, [FIRST_RECORD]);
	// This pass goes on after the held op, and has no time left to send anything.
	await slowPass(f, 60);
	expect(posted(f)).toEqual([]);

	await sync(f, { limit: 1 });
	expect(posted(f)[0]).toEqual(["a-held-op"]);
});

it("sends each Project's waiting relay changes once, as its own record arrives", async () => {
	const f = await fixture();
	await records(f, {});
	write(f, "client", "a-held", "Alpha");
	write(f, "client", "b-held", "Gamma");
	await sync(f);
	expect(posted(f)).toEqual([]);

	await records(f, { Gamma: SCOPE }, [{ ...FIRST_RECORD, project_name: "Gamma" }]);
	for (let pass = 0; pass < 2; pass++) await sync(f);
	expect(posted(f)).toEqual([["b-held-op"]]);

	const second = { ...FIRST_RECORD, revision: 2 };
	await records(f, { Alpha: SCOPE, Gamma: SCOPE }, [second]);
	await sync(f);
	expect(posted(f)).toEqual([["a-held-op"]]);
});

it.each([
	["starts a new copy of the Space", null],
	["forgets how far the peer got", "a-before"],
])("sends later relay changes again after a reset that %s", async (_name, delivered) => {
	const f = await fixture();
	if (delivered) write(f, "client", delivered, "Beta");
	await sync(f);
	await records(f, {});
	write(f, "client", "b-held", "Alpha");
	write(f, "client", "c-later", "Beta");
	await sync(f);
	posted(f);

	if (delivered) clearSyncChannelProgress(f.client.db, f.remote.localDeviceId, SCOPE);
	else {
		const { generation } = getSyncResetState(f.remote.store.db, SCOPE);
		setSyncResetState(f.remote.store.db, { generation: generation + 1 }, SCOPE);
	}
	await sync(f);
	expect(posted(f)).toEqual([[...(delivered ? ["a-before-op"] : []), "c-later-op"]]);
});

it("lets an abort end a scan of held relay pages, which send nothing", async () => {
	const f = await fixture();
	await records(f, {});
	for (const title of ["a-held", "b-held", "c-held", "d-held"]) write(f, "client", title, "Alpha");
	const abort = new AbortController();
	// An abort arrives as any event does, on a later turn.
	const readPage = vi.fn(() => void setImmediate(() => abort.abort()));
	onOutboundPage(f, readPage);

	const pass = syncScopedChannelOnce({ ...f.options, limit: 1, signal: abort.signal });
	expect(await pass.catch(() => ({ ok: false }))).toMatchObject({ ok: false });
	expect(readPage.mock.calls.length).toBeLessThan(4);

	// Only a pass that runs out of time is continued, so the next one starts over.
	await records(f, { Alpha: SCOPE }, [FIRST_RECORD]);
	await sync(f, { limit: 1 });
	expect(posted(f)[0]).toEqual(["a-held-op"]);
});

it("sends nothing more over the relay once the peer is paired again during a scan", async () => {
	const f = await fixture();
	await records(f, {});
	for (const title of ["a-held", "b-held"]) write(f, "client", title, "Alpha");
	write(f, "client", "c-later", "Beta");
	const { db } = f.client;
	const repair = db.transaction(() => {
		db.exec("CREATE TEMP TABLE pairing AS SELECT * FROM sync_peers");
		db.exec("UPDATE temp.pairing SET pairing_instance_id = NULL; DELETE FROM sync_peers");
		db.exec("INSERT INTO sync_peers SELECT * FROM temp.pairing");
	});
	let paired = false;
	const stop = onOutboundPage(f, () => {
		// It arrives as any request does, on a later turn.
		if (!paired) setImmediate(repair);
		paired = true;
	});

	expect(await syncScopedChannelOnce({ ...f.options, limit: 1 })).toMatchObject({ ok: false });
	stop();
	expect(db.prepare("SELECT count(*) FROM sync_peers").pluck().get()).toBe(1);
	expect(posted(f)).toEqual([]);
});

it("keeps relay sync working when the peer reports an older position than it acknowledged", async () => {
	const f = await fixture();
	for (const title of ["a-first", "b-second"]) write(f, "client", title, "Beta");
	await sync(f);
	await records(f, {});
	// The peer last pulled before this device pushed the second memory to it.
	setReplicationCursor(
		f.remote.store.db,
		f.remote.peerDeviceId,
		{ lastApplied: "2026-01-01T00:00:00Z|a-first-op" },
		SCOPE,
	);
	write(f, "client", "c-held", "Alpha");
	write(f, "client", "d-later", "Beta");

	await sync(f);
	expect(outboundAck(f)).toBe("2026-01-01T00:00:00Z|b-second-op");
	expect(held(f.remote.store, "c-held", "d-later")).toEqual(["none", "1:Shared memory"]);
});

it("pulls every later page past held ones without moving its cursor over them", async () => {
	const f = await fixture();
	write(f, "remote", "a-before", "Beta");
	await sync(f);
	const before = "2026-01-01T00:00:00Z|a-before-op";
	expect(inboundCursor(f)).toBe(before);
	await records(f, {});
	for (const title of ["b-held", "c-held"]) write(f, "remote", title, "Alpha");
	for (const title of ["d-later", "e-later"]) write(f, "remote", title, "Beta");

	for (let pass = 0; pass < 4; pass++) await sync(f, { limit: 1 });
	const later = ["1:Shared memory", "1:Shared memory"];
	expect(held(f.client, "b-held", "c-held", "d-later", "e-later")).toEqual([
		"none",
		"none",
		...later,
	]);
	expect(inboundCursor(f)).toBe(before);

	await records(f, { Alpha: SCOPE }, [FIRST_RECORD]);
	for (let pass = 0; pass < 4; pass++) await sync(f, { limit: 1 });
	expect(held(f.client, "b-held", "c-held")).toEqual(later);
	expect(inboundCursor(f)).toBe("2026-01-01T00:00:00Z|e-later-op");
});

/** A direct pass of one-op pages. */
async function directPass(f: Fixture) {
	const result = await syncOnce(f.client.db, f.remote.localDeviceId, [ORIGIN], {
		keysDir: f.remote.peerKeysDir,
		dbPath: f.options.dbPath,
		scanner: f.client.scanner,
		limit: 1,
		requestExecutor: createPeerHttpExecutor({ factory: f.factory }),
	});
	expect(result.ok, result.error).toBe(true);
}

/** Adds a second Space that both devices belong to, and returns its ID. */
async function secondSpace({ client, remote }: Fixture) {
	for (const { db } of [client, remote.store]) {
		for (const table of ["replication_scopes", "scope_memberships"])
			for (const row of db.prepare(`SELECT * FROM ${table}`).all() as Record<string, unknown>[]) {
				const values = Object.values({ ...row, scope_id: "second-space" });
				const columns = Object.keys(row).join(",");
				const slots = values.map(() => "?").join(",");
				db.prepare(`INSERT INTO ${table} (${columns}) VALUES (${slots})`).run(...values);
			}
		await refreshTestScopeRows(db, {
			[remote.localDeviceId]: remote.localPublicKey,
			[remote.peerDeviceId]: remote.peerPublicKey,
		});
	}
	return "second-space";
}

it.each([
	["the same Space", false],
	["another Space", true],
])(
	"sends a refused direct change in %s once the peer's filter allows it, past a held one",
	async (_name, apart) => {
		const f = await fixture({ mode: "noise-direct" });
		const space = apart ? await secondSpace(f) : SCOPE;
		await records(f, { Beta: space });
		const writeBeta = (title: string) => {
			write(f, "client", title, "Beta");
			const { db } = f.client;
			db.prepare("UPDATE memory_items SET scope_id = ? WHERE title = ?").run(space, title);
			db.prepare(
				`UPDATE replication_ops SET scope_id = ?, payload_json =
				json_set(payload_json, '$.scope_id', ?) WHERE op_id = ?`,
			).run(space, space, `${title}-op`);
		};
		write(f, "client", "a-held", "Alpha");
		writeBeta("b-allowed");
		await directPass(f);
		writeBeta("c-refused");
		excludeProjects(f, "Beta");
		await directPass(f);
		const received = () => held(f.remote.store, "a-held", "b-allowed", "c-refused");
		expect(received()).toEqual(["none", "1:Shared memory", "none"]);

		excludeProjects(f);
		await directPass(f);
		expect(received()).toEqual(["none", "1:Shared memory", "1:Shared memory"]);

		// What the peer acknowledged in a Space with nothing held isn't sent again.
		posted(f);
		await directPass(f);
		if (apart) expect(posted(f).flat()).toEqual([]);
	},
);

it("pushes later direct pages past held ones, then the held ones", async () => {
	const f = await fixture({ mode: "noise-direct" });
	const push = () => directPass(f);
	write(f, "client", "a-before", "Beta");
	await push();
	await records(f, {});
	for (const title of ["b-held", "c-held"]) write(f, "client", title, "Alpha");
	for (const title of ["d-later", "e-later"]) write(f, "client", title, "Beta");

	await push();
	expect(held(f.remote.store, "b-held", "c-held", "d-later", "e-later")).toEqual([
		"none",
		"none",
		"1:Shared memory",
		"1:Shared memory",
	]);

	await records(f, { Alpha: SCOPE }, [FIRST_RECORD]);
	await push();
	expect(held(f.remote.store, "b-held", "c-held")).toEqual(["1:Shared memory", "1:Shared memory"]);
});

it("still waits after a restart, which sends the later relay pages once more", async () => {
	const f = await fixture();
	write(f, "client", "a-before", "Beta");
	await sync(f);
	await records(f, {});
	write(f, "client", "b-held", "Alpha");
	write(f, "client", "c-later", "Beta");
	await sync(f);
	posted(f);

	// Scans are remembered in memory by path, so the same store by another path has none, as after
	// a restart.
	const directory = dirname(f.remote.peerKeysDir);
	symlinkSync(directory, join(directory, "restarted"));
	const restarted = new MemoryStore(join(directory, "restarted", "peer.sqlite"));
	cleanups.push(() => restarted.close());
	const options = { db: restarted.db, dbPath: restarted.dbPath };
	await sync(f, options);
	expect(posted(f)).toEqual([["c-later-op"]]);
	expect(held(f.remote.store, "b-held", "c-later")).toEqual(["none", "1:Shared memory"]);
	expect(outboundAck(f)).toBe("2026-01-01T00:00:00Z|a-before-op");

	await records(f, { Alpha: SCOPE }, [FIRST_RECORD]);
	await sync(f, options);
	expect(held(f.remote.store, "b-held", "c-later")).toEqual(["1:Shared memory", "1:Shared memory"]);
});

it.each([
	["was removed", {}, [FIRST_RECORD, { revision: 2, project_name: "Alpha", left_scope_id: SCOPE }]],
	[
		"is recorded in another Space",
		{ Alpha: "another-space" },
		[{ ...FIRST_RECORD, entered_scope_id: "another-space" }],
	],
])("does not hold or send a queued change when its Project %s", async (_name, names, changes) => {
	const f = await fixture();
	write(f, "client", "a-before", "Beta");
	await sync(f);
	const skipped = write(f, "client", "b-skipped", "Alpha");
	await records(f, names, changes);

	await sync(f);
	expect(held(f.remote.store, "b-skipped")).toEqual(["none"]);
	expect(outboundAck(f)).toBe(position(skipped));
});

/** Pulls a snapshot. After a prune, the first pass only learns that it needs one. */
async function snapshot(f: Fixture) {
	const first = await syncScopedChannelOnce(f.options);
	const result = first.resetRequired ? await syncScopedChannelOnce(f.options) : first;
	expect(result).toMatchObject({ ok: true, bootstrapped: true });
}

it("leaves waiting copies out of a snapshot, then sends them from history after the first record", async () => {
	const f = await fixture();
	await queueOnOldVersion(f, "remote");
	await records(f, {});
	const { generation } = getSyncResetState(f.remote.store.db, SCOPE);
	setSyncResetState(f.remote.store.db, { generation: generation + 1 }, SCOPE);
	clearReplicationCursorLastApplied(f.client.db, f.remote.localDeviceId, SCOPE);

	await snapshot(f);
	for (let pass = 0; pass < 2; pass++) await sync(f);
	const during = ["1:Shared memory", "deleted", "none", "1:Shared memory"];
	expect(held(f.client, ...QUEUED)).toEqual(during);

	await records(f, { Alpha: SCOPE }, [FIRST_RECORD]);
	await sync(f);
	expect(held(f.client, ...QUEUED)).toEqual(held(f.remote.store, ...QUEUED));
	expect(held(f.client, ...QUEUED)).toEqual([
		"2:gone",
		"deleted",
		"1:Shared memory",
		"1:Shared memory",
	]);
});

// A known limit. Retention is off unless configured, and keeps 30 days or more by default.
it("doesn't send a waiting capture whose history was pruned before the first record", async () => {
	const f = await fixture();
	await queueOnOldVersion(f, "remote");
	await records(f, {});
	// The capture was queued months ago. The redaction was queued just now, so it stays.
	expect(pruneReplicationOps(f.remote.store.db, { scopeId: SCOPE }).deleted).toBe(4);

	await snapshot(f);
	await records(f, { Alpha: SCOPE }, [FIRST_RECORD]);
	await sync(f);
	expect(held(f.client, ...QUEUED)).toEqual(["2:gone", "deleted", "none", "1:Shared memory"]);
});
