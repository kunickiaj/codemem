import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { toJson } from "./db.js";
import { mustStartOverWithEveryPeer } from "./exchange-log.js";
import { NOTICE_LARGEST_BYTES } from "./exchange-notices.js";
import { SPACE_PAGE_MS } from "./exchange-page.js";
import { newExchangeMemory, REFUSED_SPACE_WAIT_MS, runExchangePass } from "./exchange-pass.js";
import type { ExchangeRequestKind, ExchangeSend } from "./exchange-pass-link.js";
import type { ExchangeClosed } from "./exchange-peer-kind.js";
import { forgetExchangePositions, readPositionForPeer, spaceStream } from "./exchange-positions.js";
import {
	AUTHORIZE_SPACE_LIMIT,
	createExchangeServer,
	type ExchangeAnswer,
} from "./exchange-serve.js";
import { countExchangeWaiting } from "./exchange-waiting.js";
import { readUndeliveredRemovals, readUnsentMemories } from "./exchange-waiting-status.js";
import { newId } from "./memory-author-test-fixtures.js";
import { readPairingInstanceId } from "./pairing-instance.js";
import { retainPersonMoveDelete } from "./project-move-deletion-evidence.js";
import { resumeProjectScopeSync } from "./project-scope-resume.js";
import { recordProjectScopeWithdrawal } from "./project-scope-withdrawal.js";
import { PROJECT_NAME_SOURCE_METADATA_KEY } from "./project-space-filing.js";
import { rereadDueProjectSpaces, rereadProjectSpaces } from "./project-space-sync-refresh.js";
import { confirmTestProjectSpaces, testProjectSpacesPage } from "./project-space-test-fixtures.js";
import { readStreamAgain } from "./read-again-after-answer.js";
import {
	recordTestLocalIdentity,
	refreshTestScopeRows,
} from "./scope-membership-cache-test-fixtures.js";
import { CHANNEL_MAX_ENTRY_BYTES, type replyStatementsThatFit } from "./sync-entry-size.js";
import {
	recordAccessCleanupOp,
	recordReplicationOp,
	setReplicationCursor,
} from "./sync-replication.js";
import { listPerPeerScopeSyncState } from "./sync-scope-protocol.js";
import { initTestSchema, insertTestPeer } from "./test-utils.js";

/** Gives every row of a page an author's statement of this length, as far as it is not 0. */
const statements = vi.hoisted(() => ({ length: 0 }));
vi.mock("./sync-entry-size.js", async (original) => {
	const real = await original<typeof import("./sync-entry-size.js")>();
	const withStatements: typeof replyStatementsThatFit = (entries, max) => {
		const author_statement = "x".repeat(statements.length);
		const fitted = real.replyStatementsThatFit(entries, max);
		return statements.length ? fitted.map((entry) => ({ ...entry, author_statement })) : fitted;
	};
	return { ...real, replyStatementsThatFit: withStatements };
});

/** What a signed request to the coordinator gets, in place of sending it. */
const coordinator = vi.hoisted(() => ({
	answer: null as ((nonce: string) => Record<string, unknown>) | null,
}));
vi.mock("./signed-coordinator-get.js", async (original) => {
	const real = await original<typeof import("./signed-coordinator-get.js")>();
	const signedCoordinatorGet: typeof real.signedCoordinatorGet = async (...request) =>
		coordinator.answer
			? coordinator.answer(request[2].nonce)
			: real.signedCoordinatorGet(...request);
	return { ...real, signedCoordinatorGet };
});

const COORDINATOR = "https://coordinator.example.test";
const GROUP = "group-1";
/** The device that runs the pass, and the one that answers it. */
const CALLER = "recipient";
const PEER = "owner";
vi.mock("./project-space-sync-refresh.js", async (original) => {
	const real = await original<typeof import("./project-space-sync-refresh.js")>();
	return { ...real, rereadProjectSpaces: vi.fn(real.rereadProjectSpaces) };
});

const NOW = "2026-07-20T14:00:00.000Z";
const SPACE = "managed";
const SECOND = "other";
/** The Project of each Space. */
const PROJECTS: Record<string, string> = {
	[SPACE]: "garden",
	[SECOND]: "shed",
	third: "attic",
	fourth: "cellar",
};
const SPACES = [SPACE, SECOND];
const projectsOf = (spaces: string[]) =>
	Object.fromEntries(spaces.map((space) => [PROJECTS[space] as string, space]));

type Store = InstanceType<typeof Database>;

let dir: string;
let caller: Store;
let peer: Store;
let made = 0;
let sent: ExchangeRequestKind[] = [];
let memory = newExchangeMemory();

const deviceOf = (db: Store) => (db === caller ? CALLER : PEER);
const other = (db: Store) => (db === caller ? peer : caller);
const nextTime = () => new Date(Date.parse(NOW) + ++made).toISOString();

async function store(local: string, remote: string, spaces = SPACES): Promise<Store> {
	const db = new Database(":memory:");
	initTestSchema(db);
	recordTestLocalIdentity(db, local);
	insertTestPeer(db, remote);
	for (const space of spaces) {
		db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type,
				coordinator_id, group_id, membership_epoch, status, created_at, updated_at)
			VALUES (?, ?, 'team', 'coordinator', 'coordinator-1', ?, 1, 'active', ?, ?)`).run(
			space,
			space,
			GROUP,
			NOW,
			NOW,
		);
		for (const deviceId of [CALLER, PEER])
			db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status,
					membership_epoch, updated_at) VALUES (?, ?, 'member', 'active', 1, ?)`).run(
				space,
				deviceId,
				NOW,
			);
	}
	await confirmRecords(db, join(dir, local), spaces);
	return db;
}

/** As if the device had just read its memberships and Project records. */
async function confirmRecords(db: Store, keysDir: string, spaces = SPACES): Promise<void> {
	await refreshTestScopeRows(db, {}, { keysDir });
	await confirmTestProjectSpaces(db, {
		coordinatorUrl: COORDINATOR,
		groupId: GROUP,
		records: projectsOf(spaces),
	});
}

interface Added {
	key?: string;
	space?: string;
	body?: string;
}

/** A copy of a memory that `author` wrote. */
function addCopy(db: Store, author: string, title: string, added: Added = {}): number {
	const { key = `key:${title}`, space = SPACE, body = "body" } = added;
	const project = PROJECTS[space] as string;
	const session = db
		.prepare(`INSERT INTO sessions(started_at, cwd, project, user, tool_version, metadata_json)
			VALUES (?, '', ?, 'user', 'test', ?)`)
		.run(NOW, project, toJson({ [PROJECT_NAME_SOURCE_METADATA_KEY]: "chosen" })).lastInsertRowid;
	return Number(
		db
			.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
					import_key, rev, active, visibility, workspace_id, workspace_kind, scope_id,
					origin_device_id, project, metadata_json)
				VALUES (?, 'discovery', ?, ?, ?, ?, ?, 1, 1, 'shared', ?, 'shared', ?, ?, ?, ?)`)
			.run(
				session,
				title,
				body,
				NOW,
				NOW,
				key,
				space,
				space,
				author,
				project,
				toJson({ clock_device_id: author }),
			).lastInsertRowid,
	);
}

/** Files the change after the ones before it. */
function record(db: Store, memoryId: number, opType: "upsert" | "delete" = "upsert"): string {
	const opId = recordReplicationOp(db, { memoryId, opType, deviceId: deviceOf(db) });
	db.prepare("UPDATE replication_ops SET created_at = ? WHERE op_id = ?").run(nextTime(), opId);
	return opId;
}

function written(db: Store, title: string, added: Added = {}): number {
	const id = addCopy(db, deviceOf(db), title, added);
	record(db, id);
	return id;
}

function edit(db: Store, id: number, title: string): void {
	db.prepare("UPDATE memory_items SET title = ?, rev = rev + 1 WHERE id = ?").run(title, id);
	record(db, id);
}

function remove(db: Store, id: number): void {
	db.prepare("UPDATE memory_items SET active = 0, deleted_at = ?, rev = rev + 1 WHERE id = ?").run(
		NOW,
		id,
	);
	record(db, id, "delete");
}

const titles = (db: Store, space = SPACE) =>
	new Set(
		db
			.prepare("SELECT title FROM memory_items WHERE active = 1 AND scope_id = ?")
			.pluck()
			.all(space) as string[],
	);

/** Each side has read the other's log up to one change, as after an upgrade. */
function seed(spaces = SPACES): void {
	for (const reader of [caller, peer]) {
		const writer = other(reader);
		for (const space of spaces) {
			const opId = record(writer, addCopy(writer, deviceOf(writer), `seed-${space}`, { space }));
			const createdAt = writer
				.prepare("SELECT created_at FROM replication_ops WHERE op_id = ?")
				.pluck()
				.get(opId) as string;
			setReplicationCursor(
				reader,
				deviceOf(writer),
				{ lastApplied: `${createdAt}|${opId}` },
				space,
			);
		}
	}
}

/** How `from` reaches the answering side of the other store. */
function sendTo(
	answering: Store,
	{
		direct = false,
		closedTo,
		answered,
		now,
	}: {
		direct?: boolean;
		/** The answering side's clock for how long a page may take. */
		now?: () => number;
		closedTo?: () => ExchangeClosed;
		/** Runs on each answer before its last check. */
		answered?: (answer: ExchangeAnswer) => void;
	} = {},
): ExchangeSend {
	const serve = createExchangeServer({
		closedTo,
		now,
		db: answering,
		localDeviceId: deviceOf(answering),
		localPublicKey: CANONICAL_PUBLIC_KEY,
		keysDir: join(dir, deviceOf(answering)),
	});
	const from = { deviceId: deviceOf(other(answering)), publicKey: CANONICAL_PUBLIC_KEY, direct };
	return async (kind, body, _signal, beforeWrite) => {
		beforeWrite?.();
		sent.push(kind);
		const answer = await serve(from, kind, body);
		answered?.(answer);
		const reply = answer.recheck?.() ?? { status: answer.status, body: answer.body };
		answer.release?.();
		return JSON.parse(JSON.stringify(reply));
	};
}

type Extra = Partial<Parameters<typeof runExchangePass>[0]>;

function passFrom(db: Store, extra: Extra = {}) {
	sent = [];
	return runExchangePass({
		db,
		localDeviceId: deviceOf(db),
		localPublicKey: CANONICAL_PUBLIC_KEY,
		peer: { deviceId: deviceOf(other(db)), publicKey: CANONICAL_PUBLIC_KEY },
		send: extra.send ?? sendTo(other(db)),
		memory,
		keysDir: join(dir, deviceOf(db)),
		...extra,
	});
}

const pass = (extra: Extra = {}) => passFrom(caller, extra);

const spaceResult = (result: Awaited<ReturnType<typeof pass>>, space = SPACE) =>
	result.spaces.find((entry) => entry.space === space);

const streamOf = (db: Store, stream = spaceStream(SPACE)) => ({
	peerDeviceId: deviceOf(other(db)),
	pairingInstanceId: readPairingInstanceId(db, deviceOf(other(db))) ?? "",
	stream,
});

/**
 * Two stored copies of the writer's memory, in two Spaces, so that a change of it can't tell which
 * it is for.
 */
function twoCopies(reader: Store, key: string): () => void {
	addCopy(reader, deviceOf(other(reader)), "copy one", { key });
	const second = addCopy(reader, deviceOf(other(reader)), "copy two", { key, space: SECOND });
	reader.prepare("UPDATE memory_items SET rev = 0 WHERE import_key = ?").run(key);
	return () => reader.prepare("DELETE FROM memory_items WHERE id = ?").run(second);
}

/** Large enough that each takes a page of its own. */
const LARGE = "x".repeat(500_000);

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-exchange-pass-"));
	const config = join(dir, "config.json");
	writeFileSync(
		config,
		JSON.stringify({ sync_coordinator_url: COORDINATOR, sync_coordinator_group: GROUP }),
	);
	vi.stubEnv("CODEMEM_CONFIG", config);
	memory = newExchangeMemory();
	caller = await store(CALLER, PEER);
	peer = await store(PEER, CALLER);
	seed();
});

afterEach(() => {
	statements.length = 0;
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	caller.close();
	peer.close();
	rmSync(dir, { recursive: true, force: true });
});

describe("a peer that doesn't answer the exchange", () => {
	it("checks the pairing again before it says that content waits", async () => {
		for (let index = 0; index < 45; index++) written(caller, `from the caller ${index}`);
		let waited = false;
		const sentBack: number[] = [];
		const through = sendTo(peer, {
			answered: (answer) => {
				if (answer.body.answer !== "removals_only") return;
				waited = true;
				peer.prepare("DELETE FROM sync_peers").run();
			},
		});

		const result = await pass({
			send: async (kind, body, signal, beforeWrite) => {
				// Runs while the apply lets other requests be answered.
				if (kind === "write")
					setImmediate(() => peer.prepare("DELETE FROM project_space_cache_state").run());
				const reply = await through(kind, body, signal, beforeWrite);
				if (kind === "write") sentBack.push(reply.status);
				return reply;
			},
		});

		expect(waited).toBe(true);
		// The reply that would have said it says only that the device isn't known.
		expect(sentBack).toEqual([401]);
		expect(result.ended).toBe("unauthorized");
	});

	it.each([
		["off", "peer_off"],
		["other_pair_kind", "other_pair_kind"],
	] as const)("ends when the peer answers `%s`, and sends nothing more", async (why, ended) => {
		written(caller, "from the caller");

		const result = await pass({ send: sendTo(peer, { closedTo: () => why }) });

		expect(result).toMatchObject({ ended, notices: null, spaces: [] });
		expect(sent).toEqual(["authorize"]);
		expect(titles(peer)).not.toContain("from the caller");
	});
});

describe("a pass", () => {
	it("brings each side the other's changes, and a second one finds nothing", async () => {
		written(peer, "from the peer");
		written(caller, "from the caller", { space: SECOND });

		const result = await pass();

		expect(result.ended).toBeNull();
		expect(result.notices).toBe("done");
		expect(result.spaces).toEqual([
			{ space: SPACE, in: "done", out: "done" },
			{ space: SECOND, in: "done", out: "done" },
		]);
		expect(titles(caller)).toContain("from the peer");
		expect(titles(peer, SECOND)).toContain("from the caller");
		expect(result.upsertMemoryIds).toHaveLength(1);
		expect(result).toMatchObject({ opsIn: 1, opsOut: 1 });
		expect(await pass()).toMatchObject({ upsertMemoryIds: [], opsIn: 0, opsOut: 0 });
	});

	it("holds a page back when something in it is removed while its connection opens", async () => {
		const id = written(caller, "taken back");
		const reach = sendTo(peer);
		const writes: string[] = [];

		const result = await pass({
			send: (kind, body, _signal, beforeWrite) => {
				if (kind === "write") remove(caller, id);
				beforeWrite?.();
				if (kind === "write") writes.push(new TextDecoder().decode(body));
				return reach(kind, body);
			},
		});

		// The other Space's page has nothing of it and may go.
		expect(writes.join()).not.toContain("taken back");
		expect(spaceResult(result)?.out).toBe("more");
		expect(titles(peer)).not.toContain("taken back");
	});

	it("says what it stored of a page whose later batch was refused", async () => {
		for (let index = 0; index < 45; index++) written(peer, `from the peer ${index}`);
		const send = sendTo(peer);
		let interrupted = false;

		const result = await pass({
			send: async (kind, body) => {
				const reply = await send(kind, body);
				// Runs while the apply lets other requests be answered, after its first batch.
				if (kind === "read" && !interrupted) {
					interrupted = true;
					setImmediate(() => forgetExchangePositions(caller, { peerDeviceId: PEER }));
				}
				return reply;
			},
		});

		expect(spaceResult(result)?.in).toBe("more");
		expect(result.upsertMemoryIds).toHaveLength(20);
	});

	it("goes on over several pages", async () => {
		for (const name of ["one", "two", "three"]) {
			written(peer, `peer ${name}`, { body: LARGE });
			written(caller, `caller ${name}`, { body: LARGE });
		}

		expect(spaceResult(await pass())).toEqual({ space: SPACE, in: "done", out: "done" });

		expect(titles(caller)).toContain("peer three");
		expect(titles(peer)).toContain("caller three");
	});

	it("takes a removal from behind a change that waits here", async () => {
		const id = newId(PEER);
		const release = twoCopies(caller, id);
		const changed = written(peer, "peer one", { key: id });
		const doomed = written(peer, "doomed");
		await pass();
		edit(peer, changed, "peer edit");
		written(peer, "large one", { body: LARGE });
		written(peer, "large two", { body: LARGE });
		remove(peer, doomed);

		const result = await pass();

		expect(spaceResult(result)?.in).toBe("waiting");
		expect(titles(caller)).not.toContain("doomed");
		expect(titles(caller)).not.toContain("large two");
		expect(countExchangeWaiting(caller, streamOf(caller))).toBe(1);
		release();
	});

	it("sends a removal from behind a change that waits there", async () => {
		const id = newId(CALLER);
		twoCopies(peer, id);
		const doomed = written(caller, "doomed");
		await pass();
		written(caller, "caller one", { key: id });
		written(caller, "large one", { body: LARGE });
		written(caller, "large two", { body: LARGE });
		remove(caller, doomed);

		const result = await pass();

		expect(spaceResult(result)?.out).toBe("waiting");
		expect(titles(peer)).not.toContain("doomed");
		expect(titles(peer)).not.toContain("large two");
	});

	it("moves only removals while this device can't confirm its Project records", async () => {
		const doomed = written(peer, "doomed");
		await pass();
		remove(peer, doomed);
		written(peer, "new from the peer");
		written(caller, "new from the caller");
		caller.prepare("DELETE FROM project_space_cache_state").run();

		const result = await pass();

		expect(spaceResult(result)).toEqual({ space: SPACE, in: "waiting", out: "waiting" });
		expect(titles(caller)).not.toContain("doomed");
		expect(titles(caller)).not.toContain("new from the peer");
		expect(titles(peer)).not.toContain("new from the caller");
	});
});

describe("a peer that may no longer be contacted", () => {
	it("sends nothing once the peer may not be contacted while a connection opens", async () => {
		written(caller, "not for a removed peer");
		const reach = sendTo(peer);
		const sent: string[] = [];
		let allowed = true;

		const result = await pass({
			maySend: () => allowed,
			send: (kind, body, _signal, beforeWrite) => {
				allowed = false;
				beforeWrite?.();
				sent.push(kind);
				return reach(kind, body);
			},
		});

		expect(result.ended).toBe("unpaired");
		expect(sent).toEqual([]);
		expect(titles(peer)).not.toContain("not for a removed peer");
	});
});

describe("a pass that can't go on", () => {
	const answering =
		(kind: ExchangeRequestKind, body: Record<string, unknown>): ExchangeSend =>
		async (asked, request) =>
			asked === kind ? { status: 200, body } : sendTo(peer)(asked, request);

	it.each([
		["later", "later"],
		["unsupported", "protocol"],
	])("ends when the peer says %s", async (answer, ended) => {
		written(peer, "from the peer");

		const result = await pass({ send: answering("authorize", { answer }) });

		expect(result).toMatchObject({ ended, notices: null, spaces: [] });
		expect(titles(caller)).not.toContain("from the peer");
	});

	it("ends when the pairing is deleted while it runs", async () => {
		const send = sendTo(peer);

		const result = await pass({
			send: async (kind, body) => {
				const reply = await send(kind, body);
				if (kind === "notices") caller.prepare("DELETE FROM sync_peers").run();
				return reply;
			},
		});

		expect(result).toMatchObject({ ended: "unpaired", spaces: [] });
	});

	it("starts nothing after its deadline", async () => {
		let time = 0;
		const send = sendTo(peer);

		const result = await pass({
			now: () => time,
			deadline: 60_000,
			send: async (kind, body) => {
				const reply = await send(kind, body);
				time = 60_000;
				return reply;
			},
		});

		expect(result.ended).toBe("deadline");
		expect(sent).toEqual(["authorize"]);
	});

	it.each(["authorize", "notices"] as const)(
		"ends when its %s request can't be sent",
		async (kind) => {
			const send = sendTo(peer);

			const result = await pass({
				send: async (asked, body) => {
					if (asked === kind) throw new Error("connection_lost");
					return send(asked, body);
				},
			});

			expect(result).toMatchObject({ ended: "send_failed", spaces: [] });
		},
	);

	it("ends the same way when `send` throws before it returns anything", async () => {
		const result = await pass({
			send: () => {
				throw new Error("connection_closed");
			},
		});

		expect(result).toMatchObject({ ended: "send_failed", spaces: [] });
	});

	it("moves nothing of a Space whose records couldn't be read again, and goes on", async () => {
		written(caller, "caller first");
		written(caller, "caller second", { space: SECOND });
		memory.turns.set(`${PEER}\0${SPACE}`, -1);
		let calls = 0;
		const rereadRecords = async () => {
			// As the first Space is read, and as it is written.
			if (++calls <= 2) throw new Error("database is locked");
		};

		const result = await pass({ rereadRecords });

		const failed = { space: SPACE, in: "failed", out: "failed", error: "database is locked" };
		expect(result.spaces[0]).toEqual(failed);
		expect(spaceResult(result, SECOND)).toMatchObject({ in: "done", out: "done" });
		expect(titles(peer)).not.toContain("caller first");
		expect(titles(peer, SECOND)).toContain("caller second");
	});

	it("goes on with the next Space when one fails", async () => {
		written(peer, "second", { space: SECOND });
		const send = sendTo(peer);
		let failed = false;

		const result = await pass({
			send: async (kind, body) => {
				if (kind !== "read" || failed) return send(kind, body);
				failed = true;
				return { status: 500, body: {} };
			},
		});

		expect(spaceResult(result)).toMatchObject({
			in: "failed",
			error: "exchange_request_failed_500",
		});
		expect(titles(caller, SECOND)).toContain("second");
	});

	it("ends at its deadline while a request gets no answer", async () => {
		const send = sendTo(peer);

		const result = await pass({
			deadline: performance.now() + 200,
			send: (kind, body) => (kind === "read" ? new Promise(() => {}) : send(kind, body)),
		});

		expect(result.ended).toBe("deadline");
	});

	it("sends nothing when its deadline passes while a request is put together", async () => {
		let time = 0;
		const encode = TextEncoder.prototype.encode;
		const slow = vi.spyOn(TextEncoder.prototype, "encode").mockImplementation(function (
			this: TextEncoder,
			text?: string,
		) {
			// Only a read request names one Space and is encoded on its way out.
			if (text?.includes('"space":')) time = 60_000;
			return encode.call(this, text);
		});

		const result = await pass({ now: () => time, deadline: 60_000 });
		slow.mockRestore();

		expect(result.ended).toBe("deadline");
		expect(sent).not.toContain("read");
	});

	it("ends on a page that isn't the one that was asked for", async () => {
		const result = await pass({
			send: answering("read", { answer: "page", space: "another", attempt: 1 }),
		});

		expect(result.ended).toBe("protocol");
	});
});

describe("what the peer says about the Spaces", () => {
	it("refuses an answer that names a Space twice, after the cleanup", async () => {
		written(peer, "received");
		await pass();
		caller
			.prepare(
				"UPDATE scope_memberships SET status = 'revoked' WHERE scope_id = ? AND device_id = ?",
			)
			.run(SECOND, CALLER);
		written(peer, "in the other", { space: SECOND });
		const send = sendTo(peer);

		const result = await pass({
			send: async (kind, body) => {
				const reply = await send(kind, body);
				const spaces = reply.body.spaces as unknown[];
				if (kind === "authorize") reply.body.spaces = [...spaces, ...spaces];
				return reply;
			},
		});

		expect(result).toMatchObject({ ended: "protocol", spaces: [] });
		expect(sent).toEqual(["authorize"]);
	});

	it("reads none of an answer that has more entries than the Spaces it named", async () => {
		const send = sendTo(peer);
		let looked = false;

		const result = await pass({
			send: async (kind, body) => {
				const reply = await send(kind, body);
				if (kind === "authorize")
					(reply.body.spaces as unknown[]).push({
						get space() {
							looked = true;
							return SPACE;
						},
					});
				return reply;
			},
		});

		expect(result.ended).toBe("protocol");
		expect(looked).toBe(false);
	});

	it("takes the Spaces in its own order, whatever order the answer has", async () => {
		const send = sendTo(peer);

		const result = await pass({
			send: async (kind, body) => {
				const reply = await send(kind, body);
				if (kind === "authorize") (reply.body.spaces as unknown[]).reverse();
				return reply;
			},
		});

		expect(result.spaces.map((entry) => entry.space)).toEqual([SPACE, SECOND]);
	});
});

describe("whose turn it is", () => {
	it("starts with the Space that waited longest", async () => {
		await pass();
		memory.turns.delete(`${PEER}\0${SECOND}`);

		const result = await pass();

		expect(result.spaces.map((entry) => entry.space)).toEqual([SECOND, SPACE]);
	});

	it("gets to the Spaces behind a full request of ones that the peer denies", async () => {
		// Spaces that only this device's records have. Their names sort before the shared ones.
		const insertSpace = caller.prepare(`INSERT INTO replication_scopes(scope_id, label, kind,
				authority_type, coordinator_id, group_id, membership_epoch, status, created_at, updated_at)
			VALUES (?, ?, 'team', 'coordinator', 'coordinator-1', ?, 1, 'active', ?, ?)`);
		const insertMember = caller.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role,
				status, membership_epoch, updated_at) VALUES (?, ?, 'member', 'active', 1, ?)`);
		caller.transaction(() => {
			for (let index = 0; index < AUTHORIZE_SPACE_LIMIT; index++) {
				const space = `denied-${String(index).padStart(3, "0")}`;
				insertSpace.run(space, space, GROUP, NOW, NOW);
				for (const device of [CALLER, PEER]) insertMember.run(space, device, NOW);
			}
		})();
		await refreshTestScopeRows(caller, {}, { keysDir: join(dir, CALLER) });
		written(peer, "behind the denied ones");

		expect((await pass()).spaces).toHaveLength(0);

		expect(spaceResult(await pass())?.in).toBe("done");
		expect(titles(caller)).toContain("behind the denied ones");
	}, 30_000);

	it("asks again in the next pass when the peer's content starts to wait mid-write", async () => {
		const setAuthority = (authority: string) =>
			peer
				.prepare("UPDATE replication_scopes SET authority_type = ? WHERE scope_id = ?")
				.run(authority, SPACE);
		const authority = peer
			.prepare("SELECT authority_type FROM replication_scopes WHERE scope_id = ?")
			.pluck()
			.get(SPACE) as string;
		for (let index = 0; index < 45; index++) written(caller, `from the caller ${index}`);
		const send = sendTo(peer);
		let interrupted = false;
		const interrupting: ExchangeSend = (kind, body) => {
			// Runs while the answering side lets other requests be answered, after its first batch.
			if (kind === "write" && !interrupted) {
				interrupted = true;
				setImmediate(() => setAuthority("unknown"));
			}
			return send(kind, body);
		};
		const stored = () => [...titles(peer)].filter((title) => title.startsWith("from the"));
		const position = () => readPositionForPeer(peer, streamOf(peer)).position;

		// The peer says its content waits, which is no refusal.
		expect(spaceResult(await pass({ send: interrupting }))?.out).toBe("waiting");
		expect(stored()).toHaveLength(20);
		const stopped = position();
		setAuthority(authority);

		expect(spaceResult(await pass({ send }))).toMatchObject({ in: "done", out: "done" });
		expect(stored()).toHaveLength(45);
		expect(position()).not.toBe(stopped);
	});

	it("reads a Space again in the next pass after the peer answered no", async () => {
		written(peer, "from the peer");
		const send = sendTo(peer);
		let refused = false;
		const once: ExchangeSend = async (kind, body) => {
			const reply = await send(kind, body);
			if (kind !== "read" || refused) return reply;
			refused = true;
			return { status: 200, body: { answer: "no", space: SPACE } };
		};

		expect(spaceResult(await pass({ send: once }))?.in).toBe("refused");

		expect(spaceResult(await pass({ send: once }))?.in).toBe("done");
		expect(titles(caller)).toContain("from the peer");
	});

	it("doesn't read a Space again for an hour after refusing its page", async () => {
		const setStatus = (status: string) =>
			caller
				.prepare("UPDATE scope_memberships SET status = ? WHERE scope_id = ? AND device_id = ?")
				.run(status, SPACE, PEER);
		written(peer, "refused");
		let time = 0;
		const send = sendTo(peer);
		const reads: string[] = [];
		const tracked: ExchangeSend = async (kind, body) => {
			const reply = await send(kind, body);
			if (kind === "read") {
				reads.push(JSON.parse(new TextDecoder().decode(body)).space);
				// Access ends while the page is on its way.
				if (reads.length === 1) setStatus("revoked");
			}
			return reply;
		};
		const again = () => pass({ now: () => time, send: tracked });
		expect(spaceResult(await again())?.in).toBe("refused");
		setStatus("active");

		time = REFUSED_SPACE_WAIT_MS - 1;
		expect(spaceResult(await again())?.in).toBe("refused");
		expect(reads.filter((space) => space === SPACE)).toHaveLength(1);

		time = REFUSED_SPACE_WAIT_MS;
		expect(spaceResult(await again())?.in).toBe("done");
		expect(titles(caller)).toContain("refused");
	});
});

describe("the turn of a Space that the pass ended in", () => {
	/** The time is up once the peer has read `space` to this device, before the Space is written. */
	function cutOffIn(space: string) {
		const send = sendTo(peer);
		let time = 0;
		return pass({
			now: () => time,
			deadline: 60_000,
			send: async (kind, body) => {
				const reply = await send(kind, body);
				if (kind === "read" && reply.body.space === space) time = 60_000;
				return reply;
			},
		});
	}

	it("starts with the Space that the deadline cut off behind others", async () => {
		written(caller, "late", { space: SECOND });
		const first = await cutOffIn(SECOND);
		const firstTitles = titles(peer, SECOND);

		const next = await pass();

		expect(first).toMatchObject({ ended: "deadline", spaces: [{ space: SPACE }] });
		expect(firstTitles).not.toContain("late");
		expect(next.spaces.map((entry) => entry.space)).toEqual([SECOND, SPACE]);
		expect(titles(peer, SECOND)).toContain("late");
	});

	it("lets the others go first when the deadline cut off the first Space", async () => {
		const first = await cutOffIn(SPACE);

		const next = await pass();

		expect(first).toMatchObject({ ended: "deadline", spaces: [] });
		expect(next.spaces.map((entry) => entry.space)).toEqual([SECOND, SPACE]);
	});

	it("counts the turn of a Space whose answer ended the pass", async () => {
		const send = sendTo(peer);
		const first = await pass({
			send: async (kind, body) => {
				const reply = await send(kind, body);
				const wrong = kind === "read" && reply.body.space === SECOND;
				return wrong ? { status: 200, body: { answer: "page", space: "another" } } : reply;
			},
		});

		const next = await pass();

		expect(first).toMatchObject({ ended: "protocol", spaces: [{ space: SPACE }] });
		expect(next.spaces.map((entry) => entry.space)).toEqual([SPACE, SECOND]);
	});
});

describe("a pass that outlasts its Project records", () => {
	const FOUR = Object.keys(PROJECTS);
	let config: string;
	/** What the coordinator answers, as the caller reads its records. */
	let records: Record<string, string>;
	let reads: number;
	let unreachable: boolean;

	beforeEach(async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		config = process.env.CODEMEM_CONFIG as string;
		records = projectsOf(FOUR);
		reads = 0;
		unreachable = false;
		caller.close();
		peer.close();
		caller = await store(CALLER, PEER, FOUR);
		peer = await store(PEER, CALLER, FOUR);
		seed(FOUR);
		coordinator.answer = (nonce) => {
			reads++;
			if (unreachable) throw new Error("unreachable");
			return testProjectSpacesPage(nonce, { records });
		};
	});
	afterEach(() => {
		vi.useRealTimers();
		coordinator.answer = null;
	});

	const syncEvery = (seconds: number) =>
		writeFileSync(
			config,
			JSON.stringify({
				sync_coordinator_url: COORDINATOR,
				sync_coordinator_group: GROUP,
				sync_interval_s: seconds,
			}),
		);

	/** Each request waits 6 seconds for its connection, as over a relay. The peer's records stay current. */
	function pacedPass(before?: (body: string) => void) {
		const send = sendTo(peer);
		return pass({
			rereadRecords: () => rereadDueProjectSpaces(caller, { keysDir: join(dir, CALLER) }),
			send: async (kind, body, signal, beforeWrite) => {
				vi.setSystemTime(Date.now() + 6_000);
				await confirmTestProjectSpaces(peer, {
					coordinatorUrl: COORDINATOR,
					groupId: GROUP,
					records: projectsOf(FOUR),
				});
				before?.(new TextDecoder().decode(body));
				return send(kind, body, signal, beforeWrite);
			},
		});
	}

	it("brings the content of every Space when it runs longer than three intervals", async () => {
		syncEvery(10);
		for (const space of FOUR) {
			written(peer, `peer ${space}`, { space });
			written(caller, `caller ${space}`, { space });
		}

		const result = await pacedPass();

		expect(result.spaces.map((space) => [space.in, space.out])).toEqual(
			FOUR.map(() => ["done", "done"]),
		);
		for (const space of FOUR) {
			expect(titles(caller, space)).toContain(`peer ${space}`);
			expect(titles(peer, space)).toContain(`caller ${space}`);
		}
		expect(reads).toBeGreaterThan(0);
	});

	it("reads the records only once, before the pass, at the default interval", async () => {
		for (const space of FOUR) written(caller, `caller ${space}`, { space });

		const result = await pacedPass();

		expect(result.spaces.every((space) => space.out === "done")).toBe(true);
		expect(reads).toBe(0);
	});

	it("sends nothing of a Project that the coordinator moved away during the pass", async () => {
		syncEvery(10);
		for (const space of FOUR) written(caller, `caller ${space}`, { space });
		records = { ...projectsOf(FOUR), cellar: SPACE };

		await pacedPass();

		expect(titles(peer, "third")).toContain("caller third");
		expect(titles(peer, "fourth")).not.toContain("caller fourth");
	});

	it("holds content when the records can't be read, and starts there next time", async () => {
		syncEvery(10);
		for (const space of FOUR) written(caller, `caller ${space}`, { space });
		const started = Date.now();
		/** The coordinator goes away while the second Space has its turn. */
		const goAway = (body: string) => {
			unreachable ||= body.includes(`"space":"${SPACE}"`);
		};

		const held = (await pacedPass(goAway)).spaces.filter((space) => space.out === "waiting");

		const names = held.map(({ space }) => space);
		expect(names).toEqual([SECOND, "third"]);
		for (const space of names) expect(titles(peer, space)).not.toContain(`caller ${space}`);
		// At most once an interval.
		expect(reads).toBeLessThanOrEqual((Date.now() - started) / 10_000);

		unreachable = false;
		await rereadProjectSpaces(caller, { keysDir: join(dir, CALLER) });
		const next = await pacedPass();
		expect(next.spaces.slice(0, names.length).map(({ space }) => space)).toEqual(names);
		for (const space of FOUR) expect(titles(peer, space)).toContain(`caller ${space}`);
	});

	it("lets every Space have its turn while no records can be read", async () => {
		syncEvery(10);
		caller.prepare("DELETE FROM project_space_cache_state").run();

		const first = await pacedPass();
		const turns = first.spaces.map(({ space }) => memory.turns.get(`${PEER}\0${space}`));

		expect(turns.every((turn) => turn !== undefined && turn > 0)).toBe(true);
	});
});

describe("access that ended", () => {
	const revoke = () =>
		caller
			.prepare(
				"UPDATE scope_memberships SET status = 'revoked' WHERE scope_id = ? AND device_id = ?",
			)
			.run(SPACE, CALLER);

	it("takes the received copies before anything is read, and keeps the other positions", async () => {
		written(peer, "received");
		await pass();
		revoke();

		const result = await pass();

		expect(titles(caller)).not.toContain("received");
		expect(result.spaces.map((entry) => entry.space)).toEqual([SECOND]);
		expect(readPositionForPeer(caller, streamOf(caller)).position).toBeNull();
		expect(mustStartOverWithEveryPeer(caller)).toBe(false);
	});

	it("takes them at the end also when the peer had left the Space before", async () => {
		written(peer, "received");
		await pass();
		caller
			.prepare(
				"UPDATE scope_memberships SET status = 'revoked' WHERE scope_id = ? AND device_id = ?",
			)
			.run(SPACE, PEER);
		const send = sendTo(peer);

		await pass({
			send: async (kind, body) => {
				const reply = await send(kind, body);
				if (kind === "notices") revoke();
				return reply;
			},
		});

		expect(titles(caller)).not.toContain("received");
	});

	it("takes them at the end when it ended during the pass", async () => {
		written(peer, "received");
		await pass();
		const send = sendTo(peer);

		await pass({
			send: async (kind, body) => {
				const reply = await send(kind, body);
				if (kind === "authorize") revoke();
				return reply;
			},
		});

		expect(titles(caller)).not.toContain("received");
	});
});

/** A copy that `holder` has of the other's memory, and the notice that removes it. */
function noticed(holder: Store, key: string): void {
	const writer = other(holder);
	addCopy(holder, deviceOf(writer), "to remove", { key });
	notice(writer, key);
}

function notice(writer: Store, key: string): void {
	const opId = recordAccessCleanupOp(writer, {
		importKey: key,
		deviceId: deviceOf(writer),
		cleanupScopeId: SPACE,
		targetPeerDeviceId: deviceOf(other(writer)),
		clockRev: 2,
		clockUpdatedAt: NOW,
	});
	writer.prepare("UPDATE replication_ops SET created_at = ? WHERE op_id = ?").run(nextTime(), opId);
}

/** A memory that the peer has and that no entry of its log brings. */
const stored = (title: string) => addCopy(peer, PEER, title);

/** The caller has no position in the Space, also none of an earlier release. */
const forgetOlderPosition = () =>
	caller.prepare("DELETE FROM replication_cursors_v2 WHERE scope_id = ?").run(SPACE);

const changePeerFilter = (excluded: string) =>
	peer
		.prepare("UPDATE sync_peers SET projects_exclude_json = ? WHERE peer_device_id = ?")
		.run(toJson([excluded]), CALLER);

/** Runs `before` when the caller asks for rows, ahead of the request. */
const beforeFirstRows = (before: () => void): ExchangeSend => {
	const send = sendTo(peer);
	let run = false;
	return (kind, body) => {
		if (!run && new TextDecoder().decode(body).includes('"snapshot"')) {
			run = true;
			before();
		}
		return send(kind, body);
	};
};

describe("a Space that has to be read from its start", () => {
	it("gets the peer's stored memories and then its log, in one pass", async () => {
		forgetOlderPosition();
		stored("only stored");
		written(peer, "also in the log");

		const result = await pass();

		expect(spaceResult(result)).toMatchObject({ in: "done" });
		expect(titles(caller)).toContain("only stored");
		expect(titles(caller)).toContain("also in the log");
	});

	it("is read from its start when the peer's filter for this device changed", async () => {
		stored("only stored");
		await pass();
		expect(titles(caller)).not.toContain("only stored");
		changePeerFilter("another");

		expect(spaceResult(await pass())).toMatchObject({ in: "done" });

		expect(titles(caller)).toContain("only stored");
	});

	it("waits when the peer allows no more starts, and the pass goes on", async () => {
		forgetOlderPosition();
		const now = new Date().toISOString();
		peer
			.prepare(`INSERT INTO exchange_starts (peer_device_id, stream, role, started_at)
				VALUES (?, ?, 'writer', ?)`)
			.run(CALLER, spaceStream(SPACE), JSON.stringify([now, now, now, now]));

		const result = await pass();

		expect(result.ended).toBeNull();
		expect(spaceResult(result)).toMatchObject({ in: "start_over" });
		expect(spaceResult(result, SECOND)).toMatchObject({ in: "done" });
	});

	it("takes a removal from the peer's log before any row, so none brings the copy back", async () => {
		const doomed = written(peer, "doomed");
		await pass();
		remove(peer, doomed);
		changePeerFilter("another");

		expect(spaceResult(await pass())).toMatchObject({ in: "done" });

		expect(titles(caller)).not.toContain("doomed");
	});

	it("waits before it starts again when the history changes during a start", async () => {
		forgetOlderPosition();
		stored("only stored");

		const result = await pass({ send: beforeFirstRows(() => changePeerFilter("another")) });

		expect(result.ended).toBeNull();
		expect(spaceResult(result)).toMatchObject({ in: "start_over" });
		expect(titles(caller)).not.toContain("only stored");
		// As if the wait of this device were over.
		caller.prepare("DELETE FROM exchange_starts").run();

		expect(spaceResult(await pass())).toMatchObject({ in: "done" });
		expect(titles(caller)).toContain("only stored");
	});

	it("goes on in a later pass when the peer has to wait before it sends rows", async () => {
		forgetOlderPosition();
		stored("only stored");
		const unconfirm = () => peer.prepare("DELETE FROM project_space_cache_state").run();

		expect(spaceResult(await pass({ send: beforeFirstRows(unconfirm) }))).toMatchObject({
			in: "waiting",
		});
		expect(titles(caller)).not.toContain("only stored");
		await confirmTestProjectSpaces(peer, {
			coordinatorUrl: COORDINATOR,
			groupId: GROUP,
			records: { garden: SPACE, shed: SECOND },
		});

		expect(spaceResult(await pass())).toMatchObject({ in: "done" });
		expect(titles(caller)).toContain("only stored");
	});

	it("reads the rows of other devices over a direct connection only", async () => {
		forgetOlderPosition();
		// Without the memory that both devices start with, only the third device's row can be listed.
		peer.prepare("DELETE FROM memory_items").run();
		addCopy(peer, "third-device", "from a third device");
		// The author check can't confirm this author, so a row that arrives is listed.
		const listed = () => caller.prepare("SELECT reason FROM unapplied_changes").pluck().all();

		await pass();
		expect(listed()).toEqual([]);

		await pass({
			peer: { deviceId: PEER, publicKey: CANONICAL_PUBLIC_KEY, direct: true },
			send: sendTo(peer, { direct: true }),
		});
		expect(listed()).toEqual(["author_not_checked"]);
	});

	it("stores a row after reading records that had refused it", async () => {
		forgetOlderPosition();
		const id = stored("moved here");
		peer.prepare("UPDATE memory_items SET project = 'shed' WHERE id = ?").run(id);
		peer.prepare("UPDATE sessions SET project = 'shed'").run();
		const moved = {
			coordinatorUrl: COORDINATOR,
			groupId: GROUP,
			records: { garden: SPACE, shed: SPACE },
			revisions: { shed: 2 },
		};
		await confirmTestProjectSpaces(peer, moved);
		vi.mocked(rereadProjectSpaces).mockImplementationOnce(async (db) => {
			await confirmTestProjectSpaces(db, moved);
			return () => true;
		});

		expect(spaceResult(await pass())).toMatchObject({ in: "done" });

		expect(titles(caller)).toContain("moved here");
	});
});

describe("removals that a start over reads before the rows", () => {
	it("tries a removal again that failed here, and reads the rows after it", async () => {
		const doomed = written(peer, "doomed");
		await pass();
		remove(peer, doomed);
		stored("only stored");
		changePeerFilter("another");
		caller.exec(`CREATE TRIGGER no_removal BEFORE UPDATE OF active ON memory_items
			WHEN NEW.active = 0 BEGIN SELECT RAISE(ABORT, 'not now'); END`);

		expect(spaceResult(await pass())).toMatchObject({ in: "waiting" });
		expect(titles(caller)).not.toContain("only stored");
		caller.exec("DROP TRIGGER no_removal");
		// As if the pause after a failed try were over.
		caller.prepare("UPDATE exchange_waiting SET tried_at = '2000-01-01T00:00:00.000Z'").run();

		expect(spaceResult(await pass())).toMatchObject({ in: "done" });
		expect(titles(caller)).not.toContain("doomed");
		expect(titles(caller)).toContain("only stored");
	});

	describe("when they fill more than one page and the first one waits", () => {
		const FIRST = newId(PEER);
		/** The peer is so slow that each page ends after the first 100 entries of its log. */
		const slowly = () => {
			let time = 0;
			return pass({ send: sendTo(peer, { now: () => (time += SPACE_PAGE_MS + 1) }) });
		};

		/** The peer removed all of them, and the caller has to read the Space from its start. */
		async function manyRemoved(): Promise<void> {
			const names = Array.from({ length: 60 }, (_, index) => `gone ${index}`);
			const removed = [
				written(peer, "first", { key: FIRST }),
				...names.map((name) => written(peer, name)),
			];
			await pass();
			expect(titles(caller).size).toBe(removed.length + 1);
			for (const id of removed) remove(peer, id);
			stored("only stored");
			changePeerFilter("another");
		}

		it("reads the others and the rows while a person has to pick a copy", async () => {
			await manyRemoved();
			caller.prepare("UPDATE memory_items SET rev = 0 WHERE import_key = ?").run(FIRST);
			addCopy(caller, PEER, "first", { key: FIRST });

			await slowly();
			expect(titles(caller)).toEqual(new Set(["seed-managed", "only stored", "first"]));

			expect(spaceResult(await slowly())).toMatchObject({ in: "waiting" });

			expect(titles(caller)).toEqual(new Set(["seed-managed", "only stored", "first"]));
			expect(countExchangeWaiting(caller, streamOf(caller))).toBe(1);
		});

		it("keeps the rows back while it can't be applied yet, and then removes all of them", async () => {
			await manyRemoved();
			caller.exec(`CREATE TRIGGER no_removal BEFORE UPDATE OF active ON memory_items
				WHEN OLD.title = 'first' BEGIN SELECT RAISE(ABORT, 'transfer_paused'); END`);

			await slowly();
			expect(titles(caller)).toContain("first");
			// It is on the second page.
			expect(titles(caller)).toContain("gone 59");
			expect(titles(caller)).not.toContain("only stored");
			caller.exec("DROP TRIGGER no_removal");

			expect(spaceResult(await slowly())).toMatchObject({ in: "done" });
			expect(titles(caller)).toEqual(new Set(["seed-managed", "only stored"]));
			expect(countExchangeWaiting(caller, streamOf(caller))).toBe(0);
		});
	});
});

describe("a deletion that waits behind another waiting change and is free again", () => {
	const HOUR_MS = 60 * 60_000;

	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date"] });
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	/** Syncs every four hours, each time with current records. Says after how many it was gone. */
	async function hoursUntilGone(title: string): Promise<number> {
		for (let hours = 0; hours < 48; hours += 4) {
			for (const db of [caller, peer]) await confirmRecords(db, join(dir, deviceOf(db)));
			await pass();
			if (!titles(caller).has(title)) return hours;
			vi.setSystemTime(Date.now() + 4 * HOUR_MS);
		}
		throw new Error("never");
	}

	it.each([
		// The sync after a full day goes back to what waits, and the next one applies it.
		["is applied after a day behind the first page", { behind: true, settles: false }, 28],
		["is applied by the sync after the change in front", { behind: true, settles: true }, 4],
		["is applied at once on the first page", { behind: false, settles: false }, 0],
	])("%s", async (_what, { behind, settles }, hours) => {
		const waiting = newId(PEER);
		const pickOne = twoCopies(caller, waiting);
		const gone = written(peer, "gone");
		await pass();
		written(peer, "waits for a choice", { key: waiting });
		const between = behind ? ["large one", "large two"] : [];
		for (const title of between) written(peer, title, { body: LARGE });
		remove(peer, gone);
		caller.exec(`CREATE TRIGGER no_removal BEFORE UPDATE OF active ON memory_items
			WHEN OLD.title = 'gone' BEGIN SELECT RAISE(ABORT, 'transfer_paused'); END`);
		await pass();
		expect(countExchangeWaiting(caller, streamOf(caller))).toBe(2);

		caller.exec("DROP TRIGGER no_removal");
		if (settles) pickOne();

		expect(await hoursUntilGone("gone")).toBe(hours);
	});
});

describe("rows that are still to come in a start over", () => {
	it("keeps the rows back while this device can only take removals", async () => {
		forgetOlderPosition();
		stored("only stored");
		caller.prepare("DELETE FROM project_space_cache_state").run();

		expect(spaceResult(await pass())).toMatchObject({ in: "waiting" });

		expect(titles(caller)).not.toContain("only stored");
	});

	it("stores no text from a removals page while the Space only takes removals", async () => {
		forgetOlderPosition();
		written(peer, "sneaked in");
		caller.prepare("DELETE FROM project_space_cache_state").run();
		const withText = peer
			.prepare("SELECT * FROM replication_ops WHERE entity_id = 'key:sneaked in'")
			.get();
		const send = sendTo(peer);
		/** A peer that puts a memory's text into its answer to the request for removals. */
		const dishonest: ExchangeSend = async (kind, body) => {
			const reply = await send(kind, body);
			if (!new TextDecoder().decode(body).includes('"look_ahead"')) return reply;
			return { ...reply, body: { ...reply.body, ops: [withText] } };
		};

		const result = await pass({ send: dishonest });

		expect(spaceResult(result)).toMatchObject({ in: "refused" });
		// Refused as a page, so no change of it is taken in at all.
		expect(countExchangeWaiting(caller, streamOf(caller))).toBe(0);
		expect(titles(caller)).not.toContain("sneaked in");
	});

	it("stores no row when the Space stops taking content while the rows are on their way", async () => {
		forgetOlderPosition();
		stored("only stored");
		const send = sendTo(peer);

		const result = await pass({
			send: async (kind, body) => {
				const reply = await send(kind, body);
				if (reply.body.answer === "snapshot_page")
					caller.prepare("DELETE FROM project_space_cache_state").run();
				return reply;
			},
		});

		expect(spaceResult(result)).toMatchObject({ in: "more" });
		expect(titles(caller)).not.toContain("only stored");
	});

	it("waits, and counts no failed row, while this device's records refuse one", async () => {
		forgetOlderPosition();
		// A Project that this device's records place in the other Space.
		const id = stored("elsewhere");
		peer.prepare("UPDATE memory_items SET project = 'shed' WHERE id = ?").run(id);
		peer.prepare("UPDATE sessions SET project = 'shed'").run();
		await confirmTestProjectSpaces(peer, {
			coordinatorUrl: COORDINATOR,
			groupId: GROUP,
			records: { garden: SPACE, shed: SPACE },
		});
		vi.stubGlobal("fetch", async () => {
			throw new Error("unreachable");
		});

		const result = await pass();

		expect(spaceResult(result)).toMatchObject({ in: "waiting" });
		expect(titles(caller)).not.toContain("elsewhere");
		expect(caller.prepare("SELECT COUNT(*) FROM exchange_failures").pluck().get()).toBe(0);
	});
});

/** The peer has no position in the Space, also none of an earlier release. */
const forgetPeerPosition = () =>
	peer.prepare("DELETE FROM replication_cursors_v2 WHERE scope_id = ?").run(SPACE);
/** A memory that the caller has and that no entry of its log brings. */
const storedHere = (title: string) => addCopy(caller, CALLER, title);
const changeCallerFilter = (excluded: string) =>
	caller
		.prepare("UPDATE sync_peers SET projects_exclude_json = ? WHERE peer_device_id = ?")
		.run(toJson([excluded]), PEER);
const startsOf = (db: Store, role: "reader" | "writer") =>
	JSON.parse(
		(db
			.prepare("SELECT started_at FROM exchange_starts WHERE role = ? AND stream = ?")
			.pluck()
			.get(role, spaceStream(SPACE)) as string | undefined) ?? "[]",
	).length;
const fourRecentStarts = () => JSON.stringify(Array(4).fill(new Date().toISOString()));
const spendStarts = (db: Store, peerDeviceId: string, role: "reader" | "writer") =>
	db
		.prepare(`INSERT INTO exchange_starts (peer_device_id, stream, role, started_at)
			VALUES (?, ?, ?, ?)`)
		.run(peerDeviceId, spaceStream(SPACE), role, fourRecentStarts());

describe("a peer that only answers and has to read a Space from its start", () => {
	it("gets the stored memories and then the log from a caller, in one pass", async () => {
		forgetPeerPosition();
		storedHere("only stored");
		written(caller, "also in the log");

		expect(spaceResult(await pass())).toMatchObject({ out: "done" });

		expect(titles(peer)).toContain("only stored");
		expect(titles(peer)).toContain("also in the log");
		expect([startsOf(caller, "writer"), startsOf(peer, "reader")]).toEqual([1, 1]);
	});

	it("is started over when the caller's filter for it changed", async () => {
		storedHere("only stored");
		await pass();
		expect(titles(peer)).not.toContain("only stored");
		changeCallerFilter("another");

		expect(spaceResult(await pass())).toMatchObject({ out: "done" });

		expect(titles(peer)).toContain("only stored");
	});

	it("takes a removal before any row, and tries one that failed again", async () => {
		const doomed = written(caller, "doomed");
		await pass();
		remove(caller, doomed);
		storedHere("only stored");
		changeCallerFilter("another");
		peer.exec(`CREATE TRIGGER no_removal BEFORE UPDATE OF active ON memory_items
			WHEN NEW.active = 0 BEGIN SELECT RAISE(ABORT, 'not now'); END`);

		expect(spaceResult(await pass())).toMatchObject({ out: "waiting" });
		expect(titles(peer)).not.toContain("only stored");
		peer.exec("DROP TRIGGER no_removal");
		// As if the pause after a failed try were over.
		peer.prepare("UPDATE exchange_waiting SET tried_at = '2000-01-01T00:00:00.000Z'").run();

		expect(spaceResult(await pass())).toMatchObject({ out: "done" });
		expect(titles(peer)).not.toContain("doomed");
		expect(titles(peer)).toContain("only stored");
	});
});

describe("a change through another connection while this device's page waits to go out", () => {
	let elsewhere: Store;
	// A second connection needs a file, and only changes from one show up as another's.
	beforeEach(async () => {
		const path = join(dir, "caller.sqlite");
		await caller.backup(path);
		caller.close();
		caller = new Database(path);
		elsewhere = new Database(path);
	});
	afterEach(() => elsewhere.close());

	const run = (sql: string, ...values: unknown[]) => elsewhere.prepare(sql).run(...values);
	const CHANGES = {
		"the two unpair": () => run("DELETE FROM sync_peers"),
		"the memory turns Only me": () =>
			run("UPDATE memory_items SET visibility = 'private' WHERE title = 'waiting'"),
		"its Project is filtered out": () =>
			run("UPDATE sync_peers SET projects_exclude_json = ?", toJson([PROJECTS[SPACE]])),
	};
	const PAGES = {
		"a page of changes": {
			marker: '"ops":[{',
			prepare: () => written(caller, "waiting"),
			writtenAfterAnotherWrite: 1,
		},
		"a page of a first read": {
			marker: '"snapshot":{',
			// Any change holds this one back, so it goes with the next pass.
			writtenAfterAnotherWrite: 0,
			prepare: () => {
				forgetPeerPosition();
				storedHere("waiting");
			},
		},
	};

	/** Runs a pass in which `change` happens while the connection for the page opens. */
	async function passWhile(kind: keyof typeof PAGES, change: () => unknown) {
		const { marker, prepare } = PAGES[kind];
		prepare();
		const reach = sendTo(peer);
		const pages = { ready: 0, written: [] as string[] };
		await pass({
			send: (request, body, _signal, beforeWrite) => {
				const text = new TextDecoder().decode(body);
				const carries = request === "write" && text.includes(marker) && text.includes("waiting");
				if (carries) {
					pages.ready += 1;
					change();
				}
				beforeWrite?.();
				if (carries) pages.written.push(text);
				return reach(request, body);
			},
		});
		return pages;
	}

	describe.each(Object.keys(PAGES) as (keyof typeof PAGES)[])("%s", (kind) => {
		it.each(Object.keys(CHANGES) as (keyof typeof CHANGES)[])(
			"isn't written once %s",
			async (change) => {
				const pages = await passWhile(kind, CHANGES[change]);

				expect(pages.ready).toBeGreaterThan(0);
				expect(pages.written).toEqual([]);
				expect(titles(peer)).not.toContain("waiting");
			},
		);

		it("still reaches the peer when something else changed", async () => {
			const pages = await passWhile(kind, () => run("UPDATE sessions SET tool_version = 'other'"));
			expect(pages.written).toHaveLength(PAGES[kind].writtenAfterAnotherWrite);

			await pass();

			expect(titles(peer)).toContain("waiting");
		});
	});
});

describe("what a start over that a caller writes is held to", () => {
	it("isn't offered a start while it wouldn't take one", async () => {
		forgetPeerPosition();
		spendStarts(peer, CALLER, "reader");

		expect(spaceResult(await pass())).toMatchObject({ out: "start_over" });

		expect(startsOf(caller, "writer")).toBe(0);
	});

	it("holds to its limit, and forgets nothing, with a caller that offers a start anyway", async () => {
		await pass();
		const position = () =>
			peer
				.prepare("SELECT position FROM exchange_positions WHERE stream = ?")
				.pluck()
				.get(spaceStream(SPACE));
		const before = position();
		spendStarts(peer, CALLER, "reader");
		changeCallerFilter("another");
		const send = sendTo(peer);
		/** A caller that never learns that a start wouldn't be taken. */
		const deaf: ExchangeSend = async (kind, body) => {
			const reply = await send(kind, body);
			return JSON.parse(JSON.stringify(reply, (key, v) => (key === "start_later" ? false : v)));
		};

		expect(spaceResult(await pass({ send: deaf }))).toMatchObject({ out: "start_over" });

		expect(startsOf(peer, "reader")).toBe(4);
		expect(position()).toBe(before);
	});

	it("isn't started by a caller that has used up its starts", async () => {
		forgetPeerPosition();
		spendStarts(caller, PEER, "writer");

		expect(spaceResult(await pass())).toMatchObject({ out: "start_over" });

		expect(startsOf(peer, "reader")).toBe(0);
	});

	it("gets the rows of other devices over a direct connection only", async () => {
		forgetPeerPosition();
		caller.prepare("DELETE FROM memory_items").run();
		addCopy(caller, "third-device", "from a third device");
		// The author check can't confirm this author, so a row that arrives is listed.
		const listed = () => peer.prepare("SELECT reason FROM unapplied_changes").pluck().all();

		await pass();
		expect(listed()).toEqual([]);

		await pass({
			peer: { deviceId: PEER, publicKey: CANONICAL_PUBLIC_KEY, direct: true },
			send: sendTo(peer, { direct: true }),
		});
		expect(listed()).toEqual(["author_not_checked"]);
	});
});

describe("a start whose answer can't be saved", () => {
	it("is asked for again in the next pass, also when no write succeeds", async () => {
		forgetOlderPosition();
		stored("only stored");
		const send = sendTo(peer);
		let answered = false;
		const thenLocked: ExchangeSend = async (kind, body) => {
			const reply = await send(kind, body);
			if (answered || reply.body.answer !== "start") return reply;
			answered = true;
			// As when other work holds the store while the answer is being saved, for longer than a
			// write waits.
			for (const [name, write] of lockedWrites)
				caller.exec(`CREATE TEMP TRIGGER ${name} BEFORE ${write}
					BEGIN SELECT RAISE(ABORT, 'database is locked'); END`);
			return reply;
		};
		const lockedWrites = [
			["locked_positions", "UPDATE ON main.exchange_positions"],
			["locked_starts", "INSERT ON main.exchange_starts"],
			["locked_counts", "UPDATE ON main.exchange_starts"],
		];
		await pass({ send: thenLocked }).catch(() => {});
		expect(answered).toBe(true);
		for (const [name] of lockedWrites) caller.exec(`DROP TRIGGER ${name}`);

		await pass();

		expect(titles(caller)).toContain("only stored");
	});

	it("counts an answer that isn't valid, so that the peer isn't asked in the next pass", async () => {
		forgetOlderPosition();
		const send = sendTo(peer);
		let asked = 0;
		const invalid: ExchangeSend = async (kind, body) => {
			const reply = await send(kind, body);
			if (reply.body.answer !== "start") return reply;
			asked++;
			return { ...reply, body: { ...reply.body, mark: 1 } };
		};

		await pass({ send: invalid }).catch(() => {});
		await pass({ send: invalid }).catch(() => {});

		expect(asked).toBe(1);
	});
});

describe("what status says about a Space read over the exchange", () => {
	const received = () =>
		listPerPeerScopeSyncState(caller, {
			localDeviceId: CALLER,
			peerDeviceId: PEER,
			localSigningPublicKey: CANONICAL_PUBLIC_KEY,
			authenticatedPeerSigningKey: CANONICAL_PUBLIC_KEY,
		}).map(({ scope_id, bootstrapped }) => [scope_id, bootstrapped]);

	it("is received once the peer's stored memories are in, and not before", async () => {
		forgetOlderPosition();
		stored("only stored");
		expect(received()).toContainEqual([SPACE, false]);

		await pass();

		expect(received()).toContainEqual([SPACE, true]);
	});
});

describe("a start that gets no answer", () => {
	const lost = async () => {
		throw new Error("connection lost");
	};

	it.each<[string, (send: ExchangeSend) => ExchangeSend]>([
		["the request is lost", () => lost],
		[
			"the reply is lost",
			(send) => async (kind, body) => {
				await send(kind, body);
				return lost();
			},
		],
		["the peer is busy", () => async () => ({ status: 200, body: { answer: "later" } })],
	])("is asked for again in the next pass when %s", async (_why, fail) => {
		forgetOlderPosition();
		stored("only stored");
		const send = sendTo(peer);
		let failed = false;
		const once: ExchangeSend = (kind, body) => {
			if (failed || !new TextDecoder().decode(body).includes('"start_over":true'))
				return send(kind, body);
			failed = true;
			return fail(send)(kind, body);
		};
		await pass({ send: once });
		expect(failed).toBe(true);

		await pass();

		expect(titles(caller)).toContain("only stored");
	});
});

describe("a Space that a person has read again", () => {
	const stop = () =>
		recordProjectScopeWithdrawal(caller, {
			scopeId: SPACE,
			canonicalProjectIdentity: "garden",
			groupId: GROUP,
			now: new Date().toISOString(),
		});
	const resume = () =>
		resumeProjectScopeSync(caller, {
			scopeId: SPACE,
			deviceId: CALLER,
			now: new Date().toISOString(),
		});

	it.each([
		["a Project is resumed", stop, resume],
		["a listed change is asked for again", () => {}, () => readStreamAgain(caller, PEER, SPACE)],
	])("doesn't wait out an earlier start when %s", async (_action, before, act) => {
		// This device has only just copied the Space from its start.
		forgetOlderPosition();
		stored("first copy");
		await pass();
		expect(titles(caller)).toContain("first copy");
		before();
		// Only a read from the start brings a memory that the peer's log doesn't carry.
		stored("only stored");
		await pass();
		expect(titles(caller)).not.toContain("only stored");

		act();
		await pass();

		expect(titles(caller)).toContain("only stored");
	});
});

describe("a page of rows that arrives over relay", () => {
	/** Says that `author` wrote every row that the page carries. */
	function namingAuthor(items: { payload_json: string }[], author: string): void {
		for (const item of items)
			item.payload_json = JSON.stringify({
				...JSON.parse(item.payload_json),
				origin_device_id: author,
			});
	}
	/** A peer whose rows name `author`, whether it writes them or answers with them. */
	function rowsNaming(author: string, direct = false): ExchangeSend {
		const send = sendTo(peer, { direct });
		return async (kind, body) => {
			const asked = JSON.parse(new TextDecoder().decode(body));
			if (kind === "write" && asked.snapshot) namingAuthor(asked.snapshot.items, author);
			const reply = await send(kind, new TextEncoder().encode(JSON.stringify(asked)));
			if (reply.body.answer === "snapshot_page")
				namingAuthor(reply.body.items as { payload_json: string }[], author);
			return reply;
		};
	}
	const listed = (db: Store) => db.prepare("SELECT reason FROM unapplied_changes").pluck().all();
	const rowsLeft = (db: Store) =>
		db
			.prepare("SELECT snapshot_page FROM exchange_positions WHERE stream = ?")
			.pluck()
			.get(spaceStream(SPACE));

	it.each([
		["written to this device", forgetPeerPosition, () => storedHere("only stored"), () => peer],
		["this device asks for", forgetOlderPosition, () => stored("only stored"), () => caller],
	])("takes nothing of a page %s that names another author", async (_how, forget, make, reader) => {
		forget();
		make();

		await pass({ send: rowsNaming("third-device") }).catch(() => {});

		expect(titles(reader())).not.toContain("only stored");
		expect(listed(reader())).toEqual([]);
		// The page is still to come.
		expect(rowsLeft(reader())).toEqual(expect.any(String));
	});

	it("takes the peer's own memory that another device changed last", async () => {
		forgetOlderPosition();
		const id = stored("only stored");
		peer
			.prepare("UPDATE memory_items SET metadata_json = ? WHERE id = ?")
			.run(toJson({ clock_device_id: "third-device" }), id);

		expect(spaceResult(await pass())).toMatchObject({ in: "done" });

		expect(titles(caller)).toContain("only stored");
	});
});

describe("rows of other devices that a caller hasn't written yet", () => {
	it("is started again on the rows of other devices when they change before they went", async () => {
		forgetPeerPosition();
		caller.prepare("DELETE FROM memory_items").run();
		addCopy(caller, "third-device", "from a third device");
		// Over relay the peer's own part ends, and the rows of others stay to come.
		await pass();
		changeCallerFilter("another");
		// As if the wait after the first start were over.
		peer.prepare("DELETE FROM exchange_starts").run();

		const result = await pass({
			peer: { deviceId: PEER, publicKey: CANONICAL_PUBLIC_KEY, direct: true },
			send: sendTo(peer, { direct: true }),
		});

		expect(spaceResult(result)).toMatchObject({ out: "done" });
		const left = peer.prepare(
			"SELECT snapshot_others_page FROM exchange_positions WHERE stream = ?",
		);
		expect(left.pluck().get(spaceStream(SPACE))).toBeNull();
	});

	it("takes a new start on the rows of other devices while it waits for a page of them", async () => {
		forgetPeerPosition();
		// The last start and the last rows that the caller sent, to send the start once more.
		const sent: Record<string, Record<string, unknown>> = {};
		const send = sendTo(peer);
		await pass({
			send: (kind, body) => {
				const asked = JSON.parse(new TextDecoder().decode(body));
				if (kind === "write" && asked.space === SPACE && asked.start) sent.start = asked;
				if (kind === "write" && asked.space === SPACE && asked.snapshot) sent.rows = asked;
				return send(kind, body);
			},
		});
		peer.prepare("DELETE FROM exchange_starts").run();
		const { snapshot: _rows, ...head } = sent.rows ?? {};
		const again = { ...head, start: { ...(sent.start?.start as object), others: true } };
		const offer = async (direct: boolean) =>
			(await sendTo(peer, { direct })("write", new TextEncoder().encode(JSON.stringify(again))))
				.body.answer;

		// Not over relay, which can't bring those rows.
		expect(await offer(false)).toBe("stale");
		expect(await offer(true)).toBe("started");
	});

	it("gets no row while it only takes removals", async () => {
		forgetPeerPosition();
		storedHere("only stored");
		peer.prepare("DELETE FROM project_space_cache_state").run();

		expect(spaceResult(await pass())).toMatchObject({ out: "waiting" });

		expect(titles(peer)).not.toContain("only stored");
	});

	it("stores no row once it stops taking content, also with the rows already on their way", async () => {
		forgetPeerPosition();
		storedHere("only stored");
		const send = sendTo(peer);
		const answers: unknown[] = [];
		const unconfirmed: ExchangeSend = async (kind, body) => {
			const rows = new TextDecoder().decode(body).includes('"snapshot"');
			if (rows) peer.prepare("DELETE FROM project_space_cache_state").run();
			const reply = await send(kind, body);
			if (rows) answers.push(reply.body.answer);
			return reply;
		};

		expect(spaceResult(await pass({ send: unconfirmed }))).toMatchObject({ out: "waiting" });

		// Refused before a row is looked at.
		expect(answers).toEqual(["removals_only"]);
		expect(titles(peer)).not.toContain("only stored");
	});

	it("stops reading its Project records again for rows that a caller keeps sending", async () => {
		forgetPeerPosition();
		const id = storedHere("elsewhere");
		// A Project that the peer's records place in the other Space.
		caller.prepare("UPDATE memory_items SET project = 'shed' WHERE id = ?").run(id);
		caller.prepare("UPDATE sessions SET project = 'shed'").run();
		await confirmTestProjectSpaces(caller, {
			coordinatorUrl: COORDINATOR,
			groupId: GROUP,
			records: { garden: SPACE, shed: SPACE },
			revisions: { shed: 2 },
		});
		// The coordinator can't be reached, so the page stays and is sent again.
		vi.mocked(rereadProjectSpaces).mockClear().mockResolvedValue(null);
		const send = sendTo(peer);

		for (let passes = 0; passes < 13; passes++) await pass({ send });

		expect(rereadProjectSpaces).toHaveBeenCalledTimes(10);
		vi.mocked(rereadProjectSpaces).mockReset();
	});

	it("stores no row that it didn't ask for", async () => {
		forgetPeerPosition();
		storedHere("only stored");
		const send = sendTo(peer);
		/** The rows go out under another page than the one that the peer waits for. */
		const otherPage: ExchangeSend = (kind, body) => {
			const asked = JSON.parse(new TextDecoder().decode(body));
			if (asked.snapshot) asked.snapshot.page = asked.snapshot.mark;
			return send(kind, new TextEncoder().encode(JSON.stringify(asked)));
		};

		await pass({ send: otherPage });

		expect(titles(peer)).not.toContain("only stored");
	});
});

describe("cleanup notices", () => {
	it("go both ways in the same pass", async () => {
		noticed(caller, "key:mine");
		noticed(peer, "key:theirs");

		const result = await pass();

		expect(result.notices).toBe("done");
		expect(titles(caller)).not.toContain("to remove");
		expect(titles(peer)).not.toContain("to remove");
		expect(result.deletedMemoryIds).toHaveLength(1);
		expect(result).toMatchObject({ opsIn: 1, opsOut: 1 });
	});

	it("are read from the start again when the peer's filter for this device changed", async () => {
		noticed(caller, "key:first");
		await pass();
		peer
			.prepare("UPDATE sync_peers SET projects_exclude_json = ? WHERE peer_device_id = ?")
			.run(toJson(["another"]), CALLER);
		noticed(caller, "key:second");

		await pass();

		expect(titles(caller)).not.toContain("to remove");
		expect((await pass()).notices).toBe("done");
	});

	it("are sent from the start when only this device calls and its filter for the peer changed", async () => {
		noticed(peer, "key:first");
		await pass();
		caller
			.prepare("UPDATE sync_peers SET projects_exclude_json = ? WHERE peer_device_id = ?")
			.run(toJson(["another"]), PEER);
		noticed(peer, "key:second");

		const result = await pass();

		expect(result.notices).toBe("done");
		expect(titles(peer)).not.toContain("to remove");
	});

	it("says what was removed before a later request couldn't be sent", async () => {
		noticed(caller, "key:mine");
		noticed(peer, "key:theirs");
		const send = sendTo(peer);
		let asked = 0;

		const result = await pass({
			send: async (kind, body) => {
				if (kind === "notices" && ++asked === 2) throw new Error("connection_lost");
				return send(kind, body);
			},
		});

		expect(result.ended).toBe("send_failed");
		expect(result.deletedMemoryIds).toHaveLength(1);
	});

	it("that wait on the answering side are tried again when only this device calls", async () => {
		addCopy(peer, CALLER, "copy one", { key: "key:two" });
		const second = addCopy(peer, CALLER, "copy two", { key: "key:two" });
		notice(caller, "key:two");
		expect((await pass()).notices).toBe("waiting");
		const waiting = () => countExchangeWaiting(peer, streamOf(peer, "notices"));
		expect(waiting()).toBe(1);
		peer.prepare("DELETE FROM memory_items WHERE id = ?").run(second);
		peer.prepare("UPDATE exchange_waiting SET tried_at = ?").run("2026-01-01T00:00:00.000Z");

		await pass();
		await pass();

		expect(waiting()).toBe(0);
		expect(titles(peer)).not.toContain("copy one");
	});
});

describe("a notice for a memory that is shared there again", () => {
	const listed = () => readUndeliveredRemovals(caller, { visibleScopeIds: () => SPACES });

	it("isn't sent once the connection is open, nor after the sharing ends, and is listed then", async () => {
		noticed(peer, "key:back");
		const reach = sendTo(peer);
		let shared = false;
		const pages: string[] = [];

		await pass({
			send: (kind, body, _signal, beforeWrite) => {
				const { page } = JSON.parse(new TextDecoder().decode(body));
				if (page?.ops.length && !shared) {
					shared = true;
					addCopy(caller, CALLER, "shared again", { key: "key:back" });
				}
				beforeWrite?.();
				if (page?.ops.length) pages.push(kind);
				return reach(kind, body);
			},
		});

		expect(shared).toBe(true);
		expect(pages).toEqual([]);
		expect(titles(peer)).toContain("to remove");
		expect(listed()).toEqual([]);

		caller
			.prepare("UPDATE memory_items SET visibility = 'private' WHERE title = 'shared again'")
			.run();
		await pass();

		expect(pages).toEqual([]);
		expect(titles(peer)).toContain("to remove");
		expect(listed()).toHaveLength(1);
	});
});

describe("a notice that isn't stored under this device's ID", () => {
	it("is never sent, so nothing waits for it, and it stays listed", async () => {
		noticed(peer, "key:old");
		caller
			.prepare("UPDATE replication_ops SET device_id = 'local' WHERE entity_id = 'key:old'")
			.run();
		const listed = () => readUndeliveredRemovals(caller, { visibleScopeIds: () => SPACES });

		await pass();
		expect(listed()).toHaveLength(1);
		memory = newExchangeMemory();
		const result = await passFrom(peer);

		expect(result.notices).toBe("done");
		expect(titles(peer)).toContain("to remove");
		expect(countExchangeWaiting(peer, streamOf(peer, "notices"))).toBe(0);
		expect(listed()).toHaveLength(1);
	});
});

describe("cleanup notices that are too large for a request", () => {
	const HUGE = `key:${"k".repeat(NOTICE_LARGEST_BYTES)}`;

	it("are passed and recorded, and the ones behind them arrive", async () => {
		noticed(peer, HUGE);
		addCopy(peer, CALLER, "small", { key: "key:small" });
		notice(caller, "key:small");

		const result = await pass();

		expect(result.ended).toBeNull();
		expect(titles(peer)).toEqual(new Set(["to remove", "seed-managed"]));
		expect(readUndeliveredRemovals(caller, { visibleScopeIds: () => SPACES })).toEqual([
			{ peer_device_id: PEER, name: PEER, count: 1 },
		]);
	});

	it("each get their turn when this device answers", async () => {
		noticed(peer, HUGE);
		noticed(peer, `${HUGE}-2`);
		await pass();
		const left = () =>
			peer
				.prepare("SELECT COUNT(*) FROM memory_items WHERE title = 'to remove' AND active = 1")
				.pluck()
				.get();
		expect(left()).toBe(2);
		memory = newExchangeMemory();

		await passFrom(peer);
		await passFrom(peer);

		expect(left()).toBe(0);
	});

	it("go when this device answers instead", async () => {
		noticed(peer, HUGE);
		await pass();
		expect(titles(peer)).toContain("to remove");
		memory = newExchangeMemory();

		await passFrom(peer);

		expect(titles(peer)).not.toContain("to remove");
	});

	it("are listed until the other side has applied them, also while they wait there", async () => {
		addCopy(peer, CALLER, "copy one", { key: HUGE });
		const second = addCopy(peer, CALLER, "copy two", { key: HUGE });
		notice(caller, HUGE);
		await pass();
		memory = newExchangeMemory();
		const listed = () => readUndeliveredRemovals(caller, { visibleScopeIds: () => SPACES });
		await passFrom(peer);
		await passFrom(peer);
		// Two copies could be meant, so the notice waits there.
		expect(listed()).toHaveLength(1);

		peer.prepare("DELETE FROM memory_items WHERE id = ?").run(second);
		peer.prepare("UPDATE exchange_waiting SET tried_at = ?").run("2026-01-01T00:00:00.000Z");
		for (let n = 0; n < 3; n++) await passFrom(peer);

		expect(titles(peer)).not.toContain("copy one");
		expect(listed()).toEqual([]);
	});
});

describe("a change that no request can carry", () => {
	it("doesn't hold up the removals behind it", async () => {
		const doomed = written(caller, "doomed");
		await pass();
		written(caller, "huge", { body: "x".repeat(1_100_000) });
		remove(caller, doomed);

		expect(spaceResult(await pass())?.out).toBe("too_large");
		expect(titles(peer)).not.toContain("doomed");
		expect(spaceResult(await pass())?.out).toBe("too_large");
	});

	it("doesn't hold up the removals behind it when no connection could carry it", async () => {
		const doomed = written(caller, "doomed");
		await pass();
		written(caller, "enormous", { body: "x".repeat(CHANNEL_MAX_ENTRY_BYTES) });
		remove(caller, doomed);

		expect(spaceResult(await pass())).toMatchObject({ out: "too_large" });
		expect(titles(peer)).not.toContain("doomed");
	}, 30_000);

	it("doesn't hold up the peer's removals behind it either", async () => {
		const doomed = written(peer, "doomed");
		await pass();
		written(peer, "enormous", { body: "x".repeat(CHANNEL_MAX_ENTRY_BYTES) });
		remove(peer, doomed);

		expect(spaceResult(await pass())).toMatchObject({ in: "too_large" });
		expect(titles(caller)).not.toContain("doomed");
		expect(spaceResult(await pass())).toMatchObject({ in: "too_large" });
	}, 30_000);

	it("is left for the peer to read", async () => {
		written(caller, "huge", { body: "x".repeat(1_100_000) });

		expect(spaceResult(await pass())?.out).toBe("too_large");
		expect(titles(peer)).not.toContain("huge");

		await passFrom(peer);
		expect(titles(peer)).toContain("huge");
	});
});

describe("a stored memory that no request can carry", () => {
	const unsent = () => readUnsentMemories(caller, { visibleScopeIds: () => SPACES });
	const stored = (title: string, added: Added) => addCopy(caller, CALLER, title, added);

	it.each([
		["a request", 1_100_000],
		["an answer", CHANNEL_MAX_ENTRY_BYTES],
	])(
		"over what %s carries doesn't hold up the rows after it, and is named",
		async (_what, length) => {
			forgetPeerPosition();
			stored("huge", { key: "key:a", body: "x".repeat(length) });
			stored("after it", { key: "key:b" });

			// In the same pass.
			expect(spaceResult(await pass())).toMatchObject({ out: "too_large" });

			expect(titles(peer)).toContain("after it");
			expect(titles(peer)).not.toContain("huge");
			expect(unsent()).toEqual([{ peer_device_id: PEER, name: PEER, count: 1, titles: ["huge"] }]);
			expect(spaceResult(await pass())).toMatchObject({ out: "done" });
			expect(unsent()).toHaveLength(1);
			expect(readUndeliveredRemovals(caller, { visibleScopeIds: () => SPACES })).toEqual([]);
		},
		30_000,
	);

	it("is named although the reply to the page without it got lost", async () => {
		forgetPeerPosition();
		stored("huge", { key: "key:a", body: "x".repeat(1_100_000) });
		stored("after it", { key: "key:b" });
		const through = sendTo(peer);
		const losing: ExchangeSend = async (kind, body, signal, beforeWrite) => {
			const reply = await through(kind, body, signal, beforeWrite);
			const text = new TextDecoder().decode(body);
			if (text.includes('"items":[]')) throw new Error("the reply got lost");
			return reply;
		};

		expect(spaceResult(await pass({ send: losing }))).toMatchObject({ out: "failed" });

		expect(unsent()).toMatchObject([{ titles: ["huge"] }]);
		await pass();
		expect(titles(peer)).toContain("after it");
		expect(unsent()).toMatchObject([{ titles: ["huge"] }]);
	});

	it("goes without an author's statement that there is no room for", async () => {
		forgetPeerPosition();
		stored("first", { key: "key:a" });
		stored("second", { key: "key:b" });
		statements.length = 1_100_000;

		expect(spaceResult(await pass())).toMatchObject({ out: "done" });

		expect(titles(peer)).toContain("first");
		expect(titles(peer)).toContain("second");
		expect(unsent()).toEqual([]);
	});
});

/** Without the seeded memories, which the author check lists at every start over. */
const listedHere = () =>
	caller
		.prepare("SELECT reason, kind FROM unapplied_changes WHERE reason != 'author_not_checked'")
		.all();
/** A copy in a Space that the peer isn't in, of a memory whose key doesn't name its author. */
const blockingCopy = (title: string) =>
	addCopy(caller, PEER, "stale copy", { key: `key:${title}`, space: "third" });
const removeCopy = (id: number) => caller.prepare("DELETE FROM memory_items WHERE id = ?").run(id);
const liveHere = (title: string) =>
	caller
		.prepare("SELECT COUNT(*) FROM memory_items WHERE title = ? AND active = 1")
		.pluck()
		.get(title);

/** Passes that count the starts that this device asks the peer for in the Space. */
function counting() {
	const send = sendTo(peer);
	let starts = 0;
	const counted: ExchangeSend = (kind, body, signal, beforeWrite) => {
		const text = new TextDecoder().decode(body);
		if (text.includes('"start_over":true') && text.includes(`"${SPACE}"`)) starts++;
		return send(kind, body, signal, beforeWrite);
	};
	const passes = async (count: number) => {
		for (let done = 0; done < count; done++) await pass({ send: counted });
	};
	return { passes, starts: () => starts };
}

/** As if the starts so far were more than a day old. */
function aDayLater(): void {
	const back = (time: string) => `strftime('%Y-%m-%dT%H:%M:%fZ', ${time}, '-25 hours')`;
	for (const db of [caller, peer])
		db.prepare(`UPDATE exchange_starts SET started_at =
			(SELECT json_group_array(${back("value")}) FROM json_each(started_at))`).run();
	caller.prepare(`UPDATE exchange_starts SET read_again_at = ${back("read_again_at")}`).run();
}

describe("a row of a start over that is left out", () => {
	it("is listed, and arrives once by itself after the copy that blocks it is gone", async () => {
		forgetOlderPosition();
		stored("peer text");
		const copy = blockingCopy("peer text");
		const { passes, starts } = counting();

		await passes(3);
		aDayLater();
		await passes(3);

		expect(listedHere()).toEqual([{ reason: "copy_in_unshared_space", kind: "content" }]);
		expect(liveHere("peer text")).toBe(0);
		expect(starts()).toBe(1);

		removeCopy(copy);
		await passes(3);
		aDayLater();
		await passes(3);

		expect(liveHere("peer text")).toBe(1);
		expect(listedHere()).toEqual([]);
		expect(starts()).toBe(2);
	});

	it("keeps its place when the row can't be listed, and reads the row again", async () => {
		forgetOlderPosition();
		stored("peer text");
		stored("beside it");
		blockingCopy("peer text");
		caller.exec(`CREATE TEMP TRIGGER no_list BEFORE INSERT ON unapplied_changes
			WHEN NEW.reason = 'copy_in_unshared_space' BEGIN SELECT RAISE(ABORT, 'not now'); END`);
		const { passes, starts } = counting();

		await passes(2);

		// The page isn't taken, and the list says so without the row.
		expect(listedHere()).toEqual([{ reason: "unclear_placement", kind: "snapshot" }]);
		expect(liveHere("beside it")).toBe(0);

		caller.exec("DROP TRIGGER no_list");
		await passes(1);

		// The note about the page stays until someone marks it as seen.
		expect(listedHere()).toContainEqual({ reason: "copy_in_unshared_space", kind: "content" });
		expect(liveHere("beside it")).toBe(1);

		aDayLater();
		await passes(3);

		expect(starts()).toBe(1);
	});

	it("isn't listed when this Space already holds that version", async () => {
		forgetOlderPosition();
		stored("peer text");
		const { passes, starts } = counting();
		await passes(1);
		blockingCopy("peer text");
		changePeerFilter("another");
		aDayLater();

		await passes(1);

		expect(starts()).toBe(2);
		expect(listedHere()).toEqual([]);
	});

	it("doesn't list the row for the old side of a move as a deletion", async () => {
		forgetOlderPosition();
		const moved = stored("moved");
		// The peer moved it out of the Space, and its log no longer has the change.
		peer
			.prepare(`UPDATE memory_items SET active = 0, deleted_at = updated_at, rev = 2,
					metadata_json = json_set(metadata_json, '$.project_move_retraction_clock',
						json_array(2, updated_at, ?)) WHERE id = ?`)
			.run(PEER, moved);
		blockingCopy("moved");
		const { passes, starts } = counting();

		await passes(3);

		expect(starts()).toBe(1);
		expect(listedHere()).toEqual([]);
	});

	it("lists a version that can't be read", async () => {
		forgetOlderPosition();
		const id = stored("bad version");
		peer.prepare("UPDATE memory_items SET updated_at = 'never' WHERE id = ?").run(id);
		const { passes, starts } = counting();

		await passes(3);
		aDayLater();
		await passes(3);

		expect(listedHere()).toEqual([{ reason: "unreadable", kind: "content" }]);
		expect(liveHere("bad version")).toBe(0);
		expect(starts()).toBe(1);
	});
});

/** The peer joins the Space of the copy that blocks, so it may write that copy. */
async function shareBlockingSpace(): Promise<void> {
	caller
		.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type,
				coordinator_id, group_id, membership_epoch, status, created_at, updated_at)
			VALUES ('third', 'third', 'team', 'coordinator', 'coordinator-1', ?, 1, 'active', ?, ?)`)
		.run(GROUP, NOW, NOW);
	for (const deviceId of [CALLER, PEER])
		caller
			.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status,
					membership_epoch, updated_at) VALUES ('third', ?, 'member', 'active', 1, ?)`)
			.run(deviceId, NOW);
	await refreshTestScopeRows(caller, {}, { keysDir: join(dir, CALLER) });
}
/** As `forget` on the peer, which keeps proof of the deletion also without its log. */
function forgotten(id: number): void {
	remove(peer, id);
	const { import_key, rev, updated_at } = peer
		.prepare("SELECT import_key, rev, updated_at FROM memory_items WHERE id = ?")
		.get(id) as { import_key: string; rev: number; updated_at: string };
	retainPersonMoveDelete(peer, {
		key: import_key,
		scopeId: SPACE,
		author: PEER,
		clock: [rev, updated_at, PEER],
		verified: true,
	});
}
const copiesOf = (title: string) =>
	caller
		.prepare("SELECT scope_id, active FROM memory_items WHERE import_key = ? ORDER BY scope_id")
		.all(`key:${title}`);
const HELD_DELETION = { reason: "copy_in_unshared_space", kind: "deletion" };

describe("a deletion row of a start over that is held back", () => {
	it.each([
		["is still in the peer's log", "applies it", []],
		// A row removes a copy in another Space only when this device knows who made the memory.
		[
			"is only in the peer's rows",
			"keeps it listed",
			[{ reason: "copies_not_settled", kind: "deletion" }],
		],
	])(
		"lists a deletion that %s, and %s once the peer may write the copy",
		async (where, _then, listedAfter) => {
			forgetOlderPosition();
			forgotten(written(peer, "gone"));
			if (where === "is only in the peer's rows") peer.prepare("DELETE FROM replication_ops").run();
			blockingCopy("gone");
			const { passes, starts } = counting();

			await passes(3);
			aDayLater();
			await passes(3);

			expect(listedHere()).toEqual([HELD_DELETION]);
			expect(copiesOf("gone")).toEqual([{ scope_id: "third", active: 1 }]);
			expect(starts()).toBe(1);

			await shareBlockingSpace();
			aDayLater();
			await passes(3);
			aDayLater();
			await passes(3);

			expect(listedHere()).toEqual(listedAfter);
			expect(liveHere("stale copy")).toBe(listedAfter.length);
			expect(starts()).toBe(2);

			// A later start over sends the row again, which changes nothing about the two copies.
			changePeerFilter("another");
			aDayLater();
			await passes(3);
			aDayLater();
			await passes(3);

			expect(listedHere()).toEqual(listedAfter);
			expect(starts()).toBe(3);
		},
	);

	it("still deletes the copy in this Space, and lists the one it may not delete", async () => {
		forgetOlderPosition();
		const id = written(peer, "gone");
		await pass();
		blockingCopy("gone");
		forgotten(id);
		changePeerFilter("another");
		aDayLater();

		await counting().passes(1);

		expect(listedHere()).toEqual([HELD_DELETION]);
		expect(copiesOf("gone")).toEqual([
			{ scope_id: SPACE, active: 0 },
			{ scope_id: "third", active: 1 },
		]);
	});

	it("goes on past a full list, and marks that more was left out", async () => {
		forgetOlderPosition();
		const id = stored("bad version");
		peer.prepare("UPDATE memory_items SET updated_at = 'never' WHERE id = ?").run(id);
		stored("peer text");
		blockingCopy("peer text");
		stored("fine");
		const full = caller.prepare(`INSERT INTO unapplied_changes(peer_device_id, pairing_instance,
				stream, change_token, kind, reason, path, copy_ids, first_seen_at, last_seen_at)
			VALUES (?, ?, ?, ?, 'content', 'unreadable', 'snapshot', '[]', ?, ?)`);
		const pairing = readPairingInstanceId(caller, PEER);
		for (let entry = 0; entry < 1000; entry++)
			full.run(PEER, pairing, SPACE, `filler-${entry}`, NOW, NOW);

		await counting().passes(2);

		expect(liveHere("fine")).toBe(1);
		expect(
			caller.prepare("SELECT since FROM unapplied_change_marks WHERE peer_device_id = ?").get(PEER),
		).toBeDefined();
	});
});

describe("a deletion row that was held back before the two devices were paired again", () => {
	const PAIRED_AGAIN = "f47ac10b-58cc-4372-a567-0e02b2c3d479";
	const listedIn = (pairing: string) =>
		caller
			.prepare(`SELECT reason, kind FROM unapplied_changes
				WHERE pairing_instance = ? AND reason != 'author_not_checked'`)
			.all(pairing);

	/** The peer's log no longer has the deletion, which was listed in the earlier pairing. */
	async function heldBeforePairingAgain() {
		forgetOlderPosition();
		forgotten(written(peer, "gone"));
		peer.prepare("DELETE FROM replication_ops").run();
		const copy = blockingCopy("gone");
		const { passes } = counting();
		await passes(2);
		expect(listedHere()).toEqual([HELD_DELETION]);
		caller
			.prepare("UPDATE sync_peers SET pairing_instance_id = ? WHERE peer_device_id = ?")
			.run(PAIRED_AGAIN, PEER);
		aDayLater();
		return { copy, passes };
	}

	it("lists the deletion again, and stores it once the copy that blocks it is gone", async () => {
		const { copy, passes } = await heldBeforePairingAgain();
		await passes(3);
		expect(listedIn(PAIRED_AGAIN)).toEqual([HELD_DELETION]);
		expect(copiesOf("gone")).toEqual([{ scope_id: "third", active: 1 }]);

		removeCopy(copy);
		aDayLater();
		await passes(3);

		expect(copiesOf("gone")).toEqual([{ scope_id: SPACE, active: 0 }]);
		expect(listedHere()).toEqual([]);
	});

	it("still lists a copy that the peer may write by then, and that the row leaves", async () => {
		const { passes } = await heldBeforePairingAgain();
		await shareBlockingSpace();
		await passes(3);

		expect(liveHere("stale copy")).toBe(1);
		expect(listedIn(PAIRED_AGAIN)).toEqual([{ reason: "copies_not_settled", kind: "deletion" }]);
	});
});
