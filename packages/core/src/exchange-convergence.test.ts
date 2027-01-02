/*
 * Devices that were apart, stopped in between or only reach each other through a third one, and what
 * each of them has after the exchange. The stores are files, so that a stop loses everything that
 * isn't saved.
 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { toJson } from "./db.js";
import { startExchange } from "./exchange-log.js";
import { newExchangeMemory, runExchangePass } from "./exchange-pass.js";
import type { ExchangeRequestKind } from "./exchange-pass-link.js";
import { forgetExchangePositions, spaceStream } from "./exchange-positions.js";
import { createExchangeServer } from "./exchange-serve.js";
import { readUndeliveredRemovals } from "./exchange-waiting-status.js";
import { confirmedOwnSender } from "./memory-author-test-fixtures.js";
import { recordLocalCreationSnapshot } from "./memory-creation-provenance.js";
import { storePlacementId } from "./memory-placement.js";
import { readPairingInstanceId } from "./pairing-instance.js";
import { recordOwnMemoryScopeMove } from "./project-scope-settings.js";
import { PROJECT_NAME_SOURCE_METADATA_KEY } from "./project-space-filing.js";
import { confirmTestProjectSpaces } from "./project-space-test-fixtures.js";
import {
	recordTestLocalIdentity,
	refreshTestScopeRows,
} from "./scope-membership-cache-test-fixtures.js";
import { pruneReplicationOps, recordReplicationOp } from "./sync-replication.js";
import { initTestSchema, insertTestPeer } from "./test-utils.js";

const COORDINATOR = "https://coordinator.example.test";
const GROUP = "group-1";
const SPACE = "managed";
/** Only the first device is in this one. */
const CLOSED = "closed";
const stream = spaceStream(SPACE);
/** Long ago, so that pruning by age takes every entry written so far. */
const NOW = "2026-07-20T14:00:00.000Z";

type Store = InstanceType<typeof Database>;
type Name = "first" | "middle" | "last" | "outside";
const MEMBERS: readonly Name[] = ["first", "middle", "last"];

let dir: string;
let stores: Partial<Record<Name, Store>>;
let made: number;
/** When the two devices that talk are stopped: at which request, and on which side of it. */
let stop: { at: number; loses: "the request" | "the answer" } | null;
let requests: number;
/** What was asked for, in order. */
let steps: string[];
/** The steps at which a stop came. */
let cutOff: Set<string>;
/** A request for notices fails on the other device. The Spaces go on then. */
let noticesFail: boolean;
/** The memories that a caller sent notices about. */
let noticesSent: string[];

const store = (name: Name): Store => {
	const db = stores[name];
	if (!db) throw new Error(`no store: ${name}`);
	return db;
};
const keysDir = (name: Name) => join(dir, name);
const nextTime = () => new Date(Date.parse(NOW) + ++made).toISOString();

async function addDevice(name: Name, pairedWith: Name[]): Promise<void> {
	const db = new Database(join(dir, `${name}.sqlite`));
	stores[name] = db;
	initTestSchema(db);
	recordTestLocalIdentity(db, name);
	for (const peer of pairedWith) insertTestPeer(db, peer);
	const space = db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type,
			coordinator_id, group_id, membership_epoch, status, created_at, updated_at)
		VALUES (?, ?, 'team', 'coordinator', 'coordinator-1', ?, 1, 'active', ?, ?)`);
	const member = db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status,
			membership_epoch, updated_at) VALUES (?, ?, 'member', 'active', 1, ?)`);
	for (const id of [SPACE, CLOSED]) space.run(id, id, GROUP, NOW, NOW);
	for (const device of MEMBERS) member.run(SPACE, device, NOW);
	member.run(CLOSED, "first", NOW);
	await refreshTestScopeRows(db, {}, { keysDir: keysDir(name) });
	await confirmTestProjectSpaces(db, {
		coordinatorUrl: COORDINATOR,
		groupId: GROUP,
		records: { garden: SPACE },
	});
	startExchange(db);
}

/** Ends the process that has the store open, and opens the store in a new one. */
function restart(name: Name): void {
	store(name).close();
	stores[name] = new Database(join(dir, `${name}.sqlite`));
}

function record(name: Name, memoryId: number, opType: "upsert" | "delete" = "upsert"): void {
	const db = store(name);
	const opId = recordReplicationOp(db, { memoryId, opType, deviceId: name });
	db.prepare("UPDATE replication_ops SET created_at = ? WHERE op_id = ?").run(nextTime(), opId);
}

/** A new memory of this device. */
function write(name: Name, title: string, body = "body"): number {
	const db = store(name);
	const key = `memory-source-v1:${Buffer.from(name).toString("base64url")}:${randomUUID()}`;
	const session = db
		.prepare(`INSERT INTO sessions(started_at, cwd, project, user, tool_version, metadata_json)
			VALUES (?, '', 'garden', 'user', 'test', ?)`)
		.run(NOW, toJson({ [PROJECT_NAME_SOURCE_METADATA_KEY]: "chosen" })).lastInsertRowid;
	const { lastInsertRowid } = db
		.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
				import_key, rev, active, visibility, workspace_id, workspace_kind, scope_id,
				origin_device_id, project, metadata_json, tags_text, trust_state)
			VALUES (?, 'discovery', ?, ?, ?, ?, ?, 1, 1, 'shared', ?, 'shared', ?, ?, 'garden', ?,
				'discovery', 'trusted')`)
		.run(
			session,
			title,
			body,
			NOW,
			NOW,
			key,
			SPACE,
			SPACE,
			name,
			toJson({ clock_device_id: name }),
		);
	const id = Number(lastInsertRowid);
	storePlacementId(db, id, randomUUID());
	db.prepare("INSERT INTO memory_source_bindings VALUES (?, ?, 'local_creation', ?)").run(
		key,
		name,
		NOW,
	);
	db.transaction(() => recordLocalCreationSnapshot(db, id))();
	record(name, id);
	return id;
}

/** The first device moves one of its memories to another Space. */
function move(id: number, oldScopeId: string, newScopeId: string): void {
	const db = store("first");
	const row = db
		.prepare("SELECT id, import_key, rev, metadata_json FROM memory_items WHERE id = ?")
		.get(id) as Parameters<typeof recordOwnMemoryScopeMove>[1];
	const reason = { key: "last_project_space_refile", value: {} };
	const to = { deviceId: "first", oldScopeId, newScopeId, now: nextTime(), reason };
	db.transaction(() => recordOwnMemoryScopeMove(db, row, to))();
}

/** Each device knows that the others belong to the same person. */
function makeOnePersons(): void {
	for (const name of MEMBERS)
		for (const other of MEMBERS)
			if (other !== name) confirmedOwnSender({ db: store(name), actorId: "person" }, other);
}

function edit(name: Name, id: number, title: string): void {
	store(name)
		.prepare("UPDATE memory_items SET title = ?, rev = rev + 1, updated_at = ? WHERE id = ?")
		.run(title, nextTime(), id);
	record(name, id);
}

function forget(name: Name, id: number): void {
	const at = nextTime();
	store(name)
		.prepare(`UPDATE memory_items SET active = 0, deleted_at = ?, updated_at = ?, rev = rev + 1
			WHERE id = ?`)
		.run(at, at, id);
	record(name, id, "delete");
}

/** The titles in use, one for each stored row. */
const titles = (name: Name): string[] =>
	store(name)
		.prepare("SELECT title FROM memory_items WHERE active = 1 ORDER BY title")
		.pluck()
		.all() as string[];

const memoryKey = (name: Name) =>
	store(name).prepare("SELECT import_key FROM memory_items").pluck().get() as string;

/** Why changes still wait or were left out, one reason for each. */
const unsettled = (name: Name) =>
	store(name)
		.prepare("SELECT reason FROM exchange_waiting UNION ALL SELECT reason FROM unapplied_changes")
		.pluck()
		.all();

interface Link {
	from: Name;
	to: Name;
	direct: boolean;
}

const parsed = (body: Uint8Array) =>
	JSON.parse(new TextDecoder().decode(body)) as Record<string, unknown>;

/** What a request asks for. */
function stepOf(kind: ExchangeRequestKind, body: Uint8Array): string {
	const asked = parsed(body);
	const fields = ["start_over", "removals_only", "snapshot"].filter((field) => asked[field]);
	return [kind, ...fields].join(" ");
}

/** One request and its answer, unless a stop takes one of them. Nothing goes after a stop. */
async function ask({ from, to, direct }: Link, kind: ExchangeRequestKind, body: Uint8Array) {
	requests++;
	const stopped = stop !== null && requests >= stop.at;
	steps.push(stepOf(kind, body));
	if (requests === stop?.at) cutOff.add(stepOf(kind, body));
	if (stopped && (requests > (stop?.at ?? 0) || stop?.loses === "the request"))
		throw new Error("stopped");
	if (noticesFail && kind === "notices") return { status: 500, body: {} };
	const serve = createExchangeServer({
		db: store(to),
		localDeviceId: to,
		localPublicKey: CANONICAL_PUBLIC_KEY,
		keysDir: keysDir(to),
	});
	const caller = { deviceId: from, publicKey: CANONICAL_PUBLIC_KEY, direct };
	const answer = await serve(caller, kind, body);
	const reply = answer.recheck?.() ?? { status: answer.status, body: answer.body };
	answer.release?.();
	if (stopped) throw new Error("stopped");
	if (kind === "notices") {
		const { page } = parsed(body) as { page?: { ops: { entity_id: string }[] } };
		noticesSent.push(...(page?.ops ?? []).map((op) => op.entity_id));
	}
	return JSON.parse(JSON.stringify(reply)) as { status: number; body: Record<string, unknown> };
}

const pass = (link: Link) =>
	runExchangePass({
		db: store(link.from),
		localDeviceId: link.from,
		localPublicKey: CANONICAL_PUBLIC_KEY,
		peer: { deviceId: link.to, publicKey: CANONICAL_PUBLIC_KEY, direct: link.direct },
		send: (kind, body) => ask(link, kind, body),
		memory: newExchangeMemory(),
		keysDir: keysDir(link.from),
	});

const back = ({ from, to, direct }: Link): Link => ({ from: to, to: from, direct });

/**
 * One pass from each side, because a device reads the Space from the start only in its own. Returns
 * whether every request was answered: a stop ends the pass, or the Space that the request was for.
 */
async function bothPasses(link: Link): Promise<boolean> {
	// Otherwise a start may have to wait for hours after the last one.
	for (const name of [link.from, link.to]) store(name).exec("DELETE FROM exchange_starts");
	const results = [await pass(link), await pass(back(link))];
	return results.every(({ ended, spaces }) => !ended && !spaces.some(({ error }) => error));
}

async function sync(link: Link): Promise<void> {
	expect(await bothPasses(link)).toBe(true);
}

const FIRST_TO_MIDDLE: Link = { from: "first", to: "middle", direct: true };
const LAST_TO_MIDDLE: Link = { from: "last", to: "middle", direct: true };

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-exchange-convergence-"));
	const config = join(dir, "config.json");
	writeFileSync(
		config,
		JSON.stringify({ sync_coordinator_url: COORDINATOR, sync_coordinator_group: GROUP }),
	);
	vi.stubEnv("CODEMEM_CONFIG", config);
	stores = {};
	made = 0;
	stop = null;
	requests = 0;
	steps = [];
	cutOff = new Set();
	noticesFail = false;
	noticesSent = [];
	await addDevice("first", ["middle"]);
	await addDevice("middle", ["first", "last", "outside"]);
});

afterEach(() => {
	vi.unstubAllEnvs();
	for (const db of Object.values(stores)) db.close();
	rmSync(dir, { recursive: true, force: true });
});

/** Syncs while both devices are stopped and started again at each request in turn. */
async function syncWithStops(link: Link, loses: "the request" | "the answer"): Promise<void> {
	for (let at = 1; at < 60; at++) {
		stop = { at, loses };
		requests = 0;
		const finished = await bothPasses(link);
		expect(finished).toBe(requests < at);
		stop = null;
		restart(link.from);
		restart(link.to);
		if (finished) return;
	}
	throw new Error("never finished");
}

const STEPS = [
	"authorize",
	"notices",
	"read",
	"read removals_only",
	"read snapshot",
	"read start_over",
	"write",
];

describe("devices that are stopped in the middle of an exchange", () => {
	it.each(["the request", "the answer"] as const)(
		"end up with the same memories when each stop loses %s",
		async (loses) => {
			const edited = write("first", "before the edit");
			const forgotten = write("first", "forgotten");
			const other = write("middle", "other before");
			write("middle", "other kept");

			await syncWithStops(FIRST_TO_MIDDLE, loses);
			const both = ["before the edit", "forgotten", "other before", "other kept"];
			expect([titles("first"), titles("middle")]).toEqual([both, both]);
			edit("first", edited, "edited");
			forget("first", forgotten);
			write("first", "new");
			edit("middle", other, "other edited");
			await syncWithStops(FIRST_TO_MIDDLE, loses);

			const end = ["edited", "new", "other edited", "other kept"];
			expect([titles("first"), titles("middle")]).toEqual([end, end]);
			expect([unsettled("first"), unsettled("middle")]).toEqual([[], []]);
			expect([...cutOff].sort()).toEqual(STEPS);
		},
		60_000,
	);
});

/** Keeps an edit of each of these memories from being stored there, also after a restart. */
function holdEdits(name: Name, ...held: string[]): () => void {
	const list = held.map((title) => `'${title}'`).join(", ");
	store(name).exec(`CREATE TRIGGER held BEFORE UPDATE ON memory_items
		WHEN OLD.title IN (${list}) AND NEW.active = 1
		BEGIN SELECT RAISE(ABORT, 'transfer_paused'); END`);
	return () => store(name).exec("DROP TRIGGER held");
}

/** Large enough that two of them don't fit on one page. */
const LARGE = "x".repeat(500_000);

describe("several deletions behind several changes that wait", () => {
	it.each(["the request", "the answer"] as const)(
		"all arrive although each stop loses %s, and everything else does once nothing waits",
		async (loses) => {
			const [one, two] = ["waits one", "waits two"].map((title) => write("first", title));
			const [early, middle, late, later] = ["early", "middle", "late", "later"].map((title) =>
				write("first", title),
			);
			await sync(FIRST_TO_MIDDLE);
			const release = holdEdits("middle", "waits one", "waits two");
			edit("first", one as number, "one edited");
			forget("first", early as number);
			edit("first", two as number, "two edited");
			write("first", "large one", LARGE);
			forget("first", middle as number);
			write("first", "large two", LARGE);
			forget("first", late as number);

			await syncWithStops(FIRST_TO_MIDDLE, loses);

			expect(titles("middle")).toEqual(["large one", "later", "waits one", "waits two"]);
			expect(unsettled("middle")).toEqual(["missing_information", "missing_information"]);
			write("first", "large three", LARGE);
			forget("first", later as number);
			await syncWithStops(FIRST_TO_MIDDLE, loses);
			expect(titles("middle")).toEqual(["large one", "waits one", "waits two"]);

			release();
			await syncWithStops(FIRST_TO_MIDDLE, loses);

			const end = ["large one", "large three", "large two", "one edited", "two edited"];
			expect([titles("first"), titles("middle")]).toEqual([end, end]);
			expect(unsettled("middle")).toEqual([]);
		},
		60_000,
	);
});

describe("a device that was away while the other's history was pruned", () => {
	it("is told to read from the start, and then has the same memories", async () => {
		const edited = write("first", "before the edit");
		const forgotten = write("first", "forgotten");
		await sync(FIRST_TO_MIDDLE);
		edit("first", edited, "edited");
		forget("first", forgotten);
		write("first", "new");
		write("middle", "other, written meanwhile");
		const { deleted } = pruneReplicationOps(store("first"), { scopeId: SPACE });
		steps = [];
		await sync(back(FIRST_TO_MIDDLE));

		expect(deleted).toBe(5);
		const reads = steps.filter((step) => step.startsWith("read"));
		expect(reads.slice(0, 2)).toEqual(["read", "read start_over"]);
		const end = ["edited", "new", "other, written meanwhile"];
		expect([titles("first"), titles("middle")]).toEqual([end, end]);
		expect(unsettled("middle")).toEqual([]);
	}, 60_000);
});

/** A memory that left the Space and came back while the other device was away. */
function writeReturned(): { leave: () => void; comeBack: () => void } {
	const id = write("first", "came back");
	return {
		leave: () => move(id, SPACE, CLOSED),
		comeBack: () => move(id, CLOSED, SPACE),
	};
}

describe("a memory that left the Space and came back", () => {
	it.each(["the request", "the answer"] as const)(
		"stays on the other device when each stop loses %s, until it leaves again",
		async (loses) => {
			const { leave, comeBack } = writeReturned();
			await sync(FIRST_TO_MIDDLE);
			leave();
			comeBack();
			await syncWithStops(FIRST_TO_MIDDLE, loses);
			expect(titles("middle")).toEqual(["came back"]);

			leave();
			await syncWithStops(FIRST_TO_MIDDLE, loses);
			expect(titles("middle")).toEqual([]);
			comeBack();
			await syncWithStops(FIRST_TO_MIDDLE, loses);

			expect(titles("middle")).toEqual(["came back"]);
			expect(unsettled("middle")).toEqual([]);
		},
		60_000,
	);

	it("stays when its old notice comes only after the return and a restart", async () => {
		const { leave, comeBack } = writeReturned();
		await sync(FIRST_TO_MIDDLE);
		leave();
		comeBack();
		noticesFail = true;
		await sync(FIRST_TO_MIDDLE);
		restart("first");
		restart("middle");
		expect(noticesSent).toEqual([]);

		noticesFail = false;
		await sync(FIRST_TO_MIDDLE);

		expect(noticesSent).toEqual([memoryKey("first")]);
		expect(titles("middle")).toEqual(["came back"]);
		leave();
		await sync(FIRST_TO_MIDDLE);
		expect(titles("middle")).toEqual([]);
	}, 60_000);

	it.each([
		["came back", ["came back"]],
		["left for good", []],
	])(
		"is right when the history was pruned after it %s",
		async (ended, expected) => {
			const { leave, comeBack } = writeReturned();
			await sync(FIRST_TO_MIDDLE);
			leave();
			if (ended === "came back") comeBack();
			for (const scopeId of [SPACE, CLOSED]) pruneReplicationOps(store("first"), { scopeId });

			await sync(FIRST_TO_MIDDLE);

			expect(titles("middle")).toEqual(expected);
			expect(unsettled("middle")).toEqual([]);
		},
		60_000,
	);
});

/**
 * A memory from before placements that left the Space and came back, so its notice names no
 * placement and could mean the copy that the other device has now.
 */
async function returnedWithoutPlacement(): Promise<number> {
	const id = write("first", "came back");
	store("first").exec("DELETE FROM memory_copy_placements");
	await sync(FIRST_TO_MIDDLE);
	move(id, SPACE, CLOSED);
	move(id, CLOSED, SPACE);
	// The moves wrote more changes than times were taken. Later ones have to come after them.
	made += 10;
	return id;
}

/** The first device keeps the memory to itself from now on, in the Space where it is. */
function onlyMe(id: number): void {
	store("first")
		.prepare(`UPDATE memory_items SET visibility = 'private', rev = rev + 1, updated_at = ?
			WHERE id = ?`)
		.run(nextTime(), id);
	record("first", id);
}

describe("an older memory that left the Space and came back", () => {
	const listed = () => readUndeliveredRemovals(store("first"), { visibleScopeIds: () => [SPACE] });
	const noticeIds = () =>
		store("first")
			.prepare("SELECT op_id FROM replication_ops WHERE op_type = 'access_cleanup'")
			.pluck()
			.all();

	it.each([
		["was held back before", false],
		["is read for the first time after that", true],
	])(
		"stays when it is set to Only me and its notice %s",
		async (_name, fails) => {
			const id = await returnedWithoutPlacement();
			noticesFail = fails;
			await sync(FIRST_TO_MIDDLE);
			noticesFail = false;

			onlyMe(id);
			await sync(FIRST_TO_MIDDLE);
			await sync(FIRST_TO_MIDDLE);

			expect(titles("middle")).toEqual(["came back"]);
			expect(noticesSent).toEqual([]);
			expect(listed()).toMatchObject([{ peer_device_id: "middle", count: 1 }]);
		},
		60_000,
	);

	it("stays when the other device then reads the notices from the start", async () => {
		const id = await returnedWithoutPlacement();
		await sync(FIRST_TO_MIDDLE);
		onlyMe(id);
		await sync(FIRST_TO_MIDDLE);

		restart("middle");
		store("middle").exec("DELETE FROM exchange_positions");
		await sync(FIRST_TO_MIDDLE);

		expect(titles("middle")).toEqual(["came back"]);
		expect(listed()).toHaveLength(1);
	}, 60_000);

	it("goes when it leaves again, by the new notice alone", async () => {
		const id = await returnedWithoutPlacement();
		await sync(FIRST_TO_MIDDLE);
		const [old] = noticeIds();

		move(id, SPACE, CLOSED);
		// Only the notice can remove the copy then.
		store("first").prepare("DELETE FROM replication_ops WHERE scope_id = ?").run(SPACE);
		await sync(FIRST_TO_MIDDLE);

		expect(noticeIds()).toHaveLength(3);
		expect(titles("middle")).toEqual([]);
		expect(noticesSent).toEqual([memoryKey("first")]);
		expect(
			store("first").prepare("SELECT delivered_at FROM withheld_notices WHERE op_id = ?").get(old),
		).toEqual({ delivered_at: null });
	}, 60_000);

	it("is removed by its deletion when its author forgets it", async () => {
		const id = await returnedWithoutPlacement();
		await sync(FIRST_TO_MIDDLE);

		forget("first", id);
		await sync(FIRST_TO_MIDDLE);

		expect(titles("middle")).toEqual([]);
		expect(noticesSent).toEqual([]);
		expect(
			store("middle")
				.prepare("SELECT verified FROM memory_tombstones WHERE scope_id = ?")
				.all(SPACE),
		).toEqual([{ verified: 1 }]);
	}, 60_000);
});

describe("a device that only reaches the author through another one", () => {
	beforeEach(async () => {
		await addDevice("last", ["middle"]);
	});

	/** The last device reads the Space from the start again, which is how it gets others' rows. */
	async function readAgain(link = LAST_TO_MIDDLE) {
		forgetExchangePositions(store(link.from), { peerDeviceId: link.to, stream });
		return sync(link);
	}

	it("gets what another device of the same person wrote, edited and forgot", async () => {
		makeOnePersons();
		const edited = write("first", "before the edit");
		const forgotten = write("first", "forgotten");
		write("last", "from the last one");
		await sync(FIRST_TO_MIDDLE);
		await sync(LAST_TO_MIDDLE);
		expect(titles("last")).toEqual(["before the edit", "forgotten", "from the last one"]);

		edit("first", edited, "edited");
		forget("first", forgotten);
		await sync(FIRST_TO_MIDDLE);
		await readAgain();

		expect(titles("middle")).toEqual(["edited", "from the last one"]);
		expect(titles("last")).toEqual(["edited", "from the last one"]);
		expect(unsettled("last")).toEqual([]);
		// The first one has to read from the start for what the last one wrote.
		expect(titles("first")).toEqual(["edited"]);
		await readAgain(FIRST_TO_MIDDLE);
		expect(titles("first")).toEqual(["edited", "from the last one"]);
	}, 60_000);

	it("keeps a memory that came back to the Space", async () => {
		makeOnePersons();
		const { leave, comeBack } = writeReturned();
		await sync(FIRST_TO_MIDDLE);
		await sync(LAST_TO_MIDDLE);
		leave();
		comeBack();
		await sync(FIRST_TO_MIDDLE);
		await readAgain();

		expect(titles("middle")).toEqual(["came back"]);
		expect(titles("last")).toEqual(["came back"]);
		expect(unsettled("last")).toEqual([]);
	}, 60_000);

	it("gets no text of another person's memory, and says so", async () => {
		write("first", "from the author");
		write("middle", "from the middle one");
		await sync(FIRST_TO_MIDDLE);

		await sync(LAST_TO_MIDDLE);

		expect(titles("last")).toEqual(["from the middle one"]);
		expect(unsettled("last")).toEqual(["author_not_checked"]);
	}, 60_000);

	it("gets nothing that others wrote over relay", async () => {
		makeOnePersons();
		write("first", "from the author");
		write("middle", "from the middle one");
		await sync(FIRST_TO_MIDDLE);

		await sync({ ...LAST_TO_MIDDLE, direct: false });

		expect(titles("last")).toEqual(["from the middle one"]);
	}, 60_000);

	it("gets nothing at all when it isn't in the Space", async () => {
		await addDevice("outside", ["middle"]);
		write("first", "from the author");
		write("middle", "from the middle one");
		await sync(FIRST_TO_MIDDLE);
		const link: Link = { from: "outside", to: "middle", direct: true };

		const pairingInstanceId = readPairingInstanceId(store("outside"), "middle");
		const asked = { space: SPACE, attempt: 1, pairing_instance_id: pairingInstanceId };
		const request = new TextEncoder().encode(JSON.stringify({ ...asked, start_over: true }));
		expect((await ask(link, "read", request)).body).toMatchObject({ answer: "no" });
		const result = await pass(link);

		expect(result.spaces).toEqual([]);
		expect(titles("outside")).toEqual([]);
	}, 60_000);
});

describe("a memory that left the Space while another device of the person was away", () => {
	const LAST_TO_FIRST: Link = { from: "last", to: "first", direct: true };

	beforeEach(async () => {
		await addDevice("last", ["first", "middle"]);
		insertTestPeer(store("first"), "last");
		makeOnePersons();
	});

	/** The last device has heard that the memory left, and the middle one still has it. */
	async function leftWhileAway({ had = false } = {}): Promise<number> {
		const id = write("first", "left");
		await sync(FIRST_TO_MIDDLE);
		if (had) await sync(LAST_TO_FIRST);
		move(id, SPACE, CLOSED);
		made += 10;
		await sync(LAST_TO_FIRST);
		expect([titles("middle"), titles("last")]).toEqual([["left"], []]);
		return id;
	}

	function comeBack(id: number): void {
		move(id, CLOSED, SPACE);
		made += 10;
	}

	async function everyPair(): Promise<void> {
		for (const link of [LAST_TO_MIDDLE, FIRST_TO_MIDDLE, LAST_TO_FIRST, LAST_TO_MIDDLE])
			await sync(link);
	}

	/** One pass, in which the device that runs it also writes its own rows and others' to the peer. */
	async function onePass(link: Link): Promise<void> {
		store(link.from).exec("DELETE FROM exchange_starts");
		store(link.to).exec("DELETE FROM exchange_starts");
		expect((await pass(link)).ended).toBeNull();
	}

	it.each([
		["had it, and reads the Space from the start", true, LAST_TO_MIDDLE],
		["never had it, and reads the Space from the start", false, LAST_TO_MIDDLE],
		["never had it, and is written the Space from the start", false, back(LAST_TO_MIDDLE)],
	])(
		"isn't taken from the one that was away by a device that %s",
		async (_name, had, link) => {
			await leftWhileAway({ had });
			// This is their first contact, which starts over.
			await onePass(link);
			expect(steps.some((step) => /start_over|write/.test(step))).toBe(true);
			expect(titles("last")).toEqual([]);

			await everyPair();
			expect([titles("middle"), titles("last")]).toEqual([[], []]);
			expect(unsettled("last")).toEqual([]);
		},
		60_000,
	);

	it.each([
		["before the others hear of it", false, "left"],
		["after they heard that it left", true, "left"],
		["after they heard that it left, and is edited", true, "edited"],
	])(
		"arrives everywhere when it comes back %s",
		async (_name, heard, title) => {
			const id = write("first", "left");
			await sync(FIRST_TO_MIDDLE);
			move(id, SPACE, CLOSED);
			made += 10;
			if (heard) for (const link of [LAST_TO_FIRST, FIRST_TO_MIDDLE]) await sync(link);
			comeBack(id);
			if (title === "edited") edit("first", id, title);
			await sync(LAST_TO_FIRST);
			await everyPair();
			expect([titles("middle"), titles("last")]).toEqual([[title], [title]]);
		},
		60_000,
	);

	it("arrives through the other device when it comes back", async () => {
		const id = await leftWhileAway();
		comeBack(id);
		await sync(FIRST_TO_MIDDLE);
		await sync(LAST_TO_MIDDLE);
		expect(titles("last")).toEqual(["left"]);
	}, 60_000);

	it("isn't taken again from a backup of its author's device until it is edited there", async () => {
		const id = write("first", "left");
		const before = store("first").serialize();
		await sync(LAST_TO_FIRST);
		move(id, SPACE, CLOSED);
		made += 10;
		await sync(LAST_TO_FIRST);
		store("first").close();
		writeFileSync(join(dir, "first.sqlite"), before);
		rmSync(join(dir, "first.sqlite-wal"), { force: true });
		stores.first = new Database(join(dir, "first.sqlite"));

		forgetExchangePositions(store("last"), { peerDeviceId: "first", stream });
		await sync(LAST_TO_FIRST);
		expect([titles("first"), titles("last")]).toEqual([["left"], []]);

		edit("first", id, "edited");
		await sync(LAST_TO_FIRST);
		expect(titles("last")).toEqual(["edited"]);
	}, 60_000);
});
