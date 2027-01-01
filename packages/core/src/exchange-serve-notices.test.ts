import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { readExchangeLog, startExchange } from "./exchange-log.js";
import { type NoticePage, nextNoticePage } from "./exchange-notices.js";
import { openExchangeStream } from "./exchange-positions.js";
import { createExchangeServer, type ExchangeAnswer } from "./exchange-serve.js";
import type { NoticesResult } from "./exchange-serve-notices.js";
import { storePlacementId } from "./memory-placement.js";
import { readPairingInstanceId } from "./pairing-instance.js";
import { recordAccessCleanupOp, recordScopeReassignment } from "./sync-replication.js";
import { initTestSchemaWithPeers } from "./test-utils.js";

const LOCAL = "dev-local";
const PEER = "dev-peer";
const SPACE = "space-a";
const KEY = "memory:one";
const STAMP = "2026-12-19T00:00:00.000Z";
const FILTER = "a".repeat(64);
const peer = { deviceId: PEER, publicKey: CANONICAL_PUBLIC_KEY };

type Store = InstanceType<typeof Database>;

/** This device's store, and the caller's. */
let db: Store;
let caller: Store;

beforeEach(() => {
	db = new Database(":memory:");
	initTestSchemaWithPeers(db, [PEER]);
	caller = new Database(":memory:");
	initTestSchemaWithPeers(caller, [LOCAL]);
	startExchange(caller);
});

afterEach(() => {
	db.close();
	caller.close();
});

/** A copy that this device received from the caller. */
function copy(key = KEY, placement?: string): void {
	const session = db.prepare("INSERT INTO sessions(started_at) VALUES (?)").run(STAMP);
	const id = Number(
		db
			.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, confidence, tags_text,
					active, created_at, updated_at, metadata_json, import_key, rev, visibility, scope_id,
					origin_device_id)
				VALUES (?, 'discovery', 'title', 'body', 0.8, '', 1, ?, ?, '{}', ?, 1, 'shared', ?, ?)`)
			.run(session.lastInsertRowid, STAMP, STAMP, key, SPACE, PEER).lastInsertRowid,
	);
	if (placement) storePlacementId(db, id, placement);
}

const cleanup = (store: Store, deviceId: string, target: string, key = KEY) =>
	recordAccessCleanupOp(store, {
		importKey: key,
		deviceId,
		cleanupScopeId: SPACE,
		targetPeerDeviceId: target,
		clockRev: 2,
		clockUpdatedAt: STAMP,
	});

const pairing = (store: Store, of: string) => readPairingInstanceId(store, of) ?? "";

const serve = () =>
	createExchangeServer({ db, localDeviceId: LOCAL, localPublicKey: CANONICAL_PUBLIC_KEY });

async function send(extra: Record<string, unknown> = {}): Promise<ExchangeAnswer> {
	const body = { pairing_instance_id: pairing(caller, LOCAL), ...extra };
	return serve()(peer, "notices", new TextEncoder().encode(JSON.stringify(body)));
}

const result = (answer: ExchangeAnswer) =>
	answer.body as unknown as Omit<NoticesResult, "deletedMemoryIds">;

/** The caller's page from where this device says it stopped, as the caller would send it. */
function callerPage(from: string | null = null, attempt = 1) {
	const next = nextNoticePage(caller, {
		writer: { deviceId: PEER, pairingInstanceId: pairing(caller, LOCAL) },
		reader: { deviceId: LOCAL, pairingInstanceId: pairing(db, PEER) },
		position: from,
		filterHash: FILTER,
	}) as Extract<NoticePage, { answer: "page" }>;
	const { logId } = readExchangeLog(caller);
	return { ops: next.ops, position: next.position, from, log_id: logId, attempt };
}

const activeCopies = () =>
	db.prepare("SELECT COUNT(*) FROM memory_items WHERE active = 1").pluck().get();

describe("the caller's page", () => {
	it("is applied, and the answer says how far it was read", async () => {
		copy();
		cleanup(caller, PEER, LOCAL);
		expect(result(await send()).read).toEqual({ position: null, from: null, attempt: 1 });
		const page = callerPage();

		const answer = await send({ page });

		expect(activeCopies()).toBe(0);
		expect(answer.deletedMemoryIds).toHaveLength(1);
		expect(result(answer).read).toEqual({
			position: page.position,
			from: page.position,
			attempt: 1,
		});
		expect(answer.body).not.toHaveProperty("deletedMemoryIds");
	});

	it("gets the same answer whether a copy existed", async () => {
		cleanup(caller, PEER, LOCAL);
		const page = callerPage();
		const answered = async () => {
			const { list, ...rest } = result(await send({ page }));
			return JSON.stringify([rest, list.answer === "page" && list.ops]);
		};
		const without = await answered();
		db.prepare("DELETE FROM exchange_positions").run();
		db.prepare("DELETE FROM replication_ops").run();
		copy();
		expect(await answered()).toBe(without);
		expect(activeCopies()).toBe(0);
	});

	it("is left unread when it was built from somewhere else", async () => {
		copy();
		cleanup(caller, PEER, LOCAL);
		for (const page of [callerPage(null, 2), { ...callerPage(), from: callerPage().position }]) {
			expect(result(await send({ page })).read).toEqual({ position: null, from: null, attempt: 1 });
			expect(activeCopies()).toBe(1);
		}
	});

	it("changes nothing for a late page, also from another log", async () => {
		cleanup(caller, PEER, LOCAL);
		await send({ page: callerPage() });
		const saved = () => db.prepare("SELECT * FROM exchange_positions").all();
		const before = saved();

		const late = await send({ page: { ...callerPage(), attempt: 7, log_id: "another-log" } });

		expect(saved()).toEqual(before);
		expect(result(late).read).toMatchObject({ attempt: 1 });
	});

	it("shows that a notice waits, and goes on behind it", async () => {
		copy(KEY, "0b6f3c1a-2d4e-4f8a-9b1c-7d5e3a2f1c01");
		copy(KEY);
		db.prepare("UPDATE memory_items SET origin_device_id = 'other' WHERE id = 1").run();
		db.prepare("DELETE FROM memory_copy_placements").run();
		cleanup(caller, PEER, LOCAL);
		const page = callerPage();

		expect(result(await send({ page })).read).toEqual({
			position: null,
			from: page.position,
			attempt: 1,
		});
		expect(activeCopies()).toBe(2);
		const next = callerPage(page.position);
		expect(result(await send({ page: next })).read).toMatchObject({ position: null });
	});

	it("tries a waiting notice again once the caller's list has ended", async () => {
		copy(KEY, "0b6f3c1a-2d4e-4f8a-9b1c-7d5e3a2f1c01");
		copy(KEY);
		db.prepare("UPDATE memory_items SET origin_device_id = 'other' WHERE id = 1").run();
		db.prepare("DELETE FROM memory_copy_placements").run();
		cleanup(caller, PEER, LOCAL);
		const page = callerPage();
		await send({ page });
		db.prepare("UPDATE exchange_waiting SET tried_at = ?").run("2026-01-01T00:00:00.000Z");
		const ended = callerPage(page.position);
		expect(ended.ops).toEqual([]);

		const answer = await send({ page: ended });

		expect(result(answer).read).toEqual({ position: null, from: null, attempt: 2 });
	});

	it("raises the attempt number of the Spaces that were read from the caller", async () => {
		startExchange(db);
		openExchangeStream(
			db,
			{ peerDeviceId: PEER, stream: `space:${SPACE}`, pairingInstanceId: pairing(db, PEER) },
			{ writerLogId: "log", acceptFilterHash: FILTER },
		);
		cleanup(caller, PEER, LOCAL);
		expect(result(await send()).attempts).toEqual([{ space: SPACE, attempt: 1 }]);
		expect(result(await send({ page: callerPage() })).attempts).toEqual([
			{ space: SPACE, attempt: 2 },
		]);
	});

	it("may hold 100 removals of the caller's own, and nothing else", async () => {
		copy();
		cleanup(caller, PEER, LOCAL);
		const page = callerPage();
		const [notice] = page.ops;
		for (const ops of [
			Array.from({ length: 101 }, () => notice),
			[{ ...notice, op_type: "upsert" }],
			[{ ...notice, device_id: "dev-other" }],
			[{ ...notice, clock_device_id: "dev-other" }],
			[{ op_id: "partial" }],
		])
			expect(await send({ page: { ...page, ops } })).toMatchObject({
				status: 400,
				body: { error: "invalid_request" },
			});
		expect(activeCopies()).toBe(1);
	});
});

describe("a restart of the caller's list", () => {
	it("is read from its start after the caller asks for a restart", async () => {
		cleanup(caller, PEER, LOCAL);
		const page = callerPage();
		await send({ page });

		const answer = await send({ restart: true });

		expect(result(answer).read).toEqual({ position: null, from: null, attempt: 2 });
	});

	it("isn't taken together with a restart, which forgets where it was built from", async () => {
		copy();
		cleanup(caller, PEER, LOCAL);
		for (const extra of [{ restart: true, page: callerPage() }, { restart: "yes" }])
			expect((await send(extra)).status).toBe(400);
		expect(activeCopies()).toBe(1);
	});
});

describe("this device's own list", () => {
	it("holds back a notice for a memory that is shared again before the answer is written", async () => {
		cleanup(db, LOCAL, PEER);
		cleanup(db, LOCAL, PEER, "memory:two");
		const answer = await send();
		const [first] = (result(answer).list as Extract<NoticePage, { answer: "page" }>).ops;
		expect(answer.recheck?.()).toBeNull();

		copy(first?.entity_id);
		const rechecked = answer.recheck?.()?.body as unknown as NoticesResult;
		const list = rechecked.list as Extract<NoticePage, { answer: "page" }>;

		expect(list).toMatchObject({ answer: "page", more: false });
		expect(list.ops.map((op) => op.entity_id)).toEqual(["memory:two"]);
		// The sharing ends again, and the reader goes on from the position it got.
		db.prepare("UPDATE memory_items SET active = 0").run();
		const later = result(await send({ position: list.position })).list;
		expect(later).toMatchObject({ answer: "page" });
		expect((later as typeof list).ops.map((op) => op.op_id)).toContain(first?.op_id);
	});

	it("keeps a held-back move out of Local only, which goes out as a cleanup", async () => {
		copy();
		db.prepare("UPDATE memory_items SET scope_id = 'local-default', origin_device_id = ?").run(
			LOCAL,
		);
		recordScopeReassignment(db, {
			operationId: "share",
			memoryId: 1,
			oldScopeId: "local-default",
			newScopeId: SPACE,
			deviceId: LOCAL,
			claimLocalOrigin: true,
		});
		// As an earlier release recorded it.
		db.prepare(
			"UPDATE replication_ops SET payload_json = json_remove(payload_json, '$.placement_id')",
		).run();
		const answer = await send();
		const [notice] = (result(answer).list as Extract<NoticePage, { answer: "page" }>).ops;
		expect(notice).toMatchObject({ op_type: "access_cleanup" });
		expect(notice?.op_id).toContain(`:cleanup:${PEER}`);

		// It is shared in Local only again before the answer is written, and then no longer.
		db.prepare("UPDATE memory_items SET scope_id = 'local-default', visibility = 'shared'").run();
		const rechecked = answer.recheck?.()?.body as unknown as NoticesResult;
		const list = rechecked.list as Extract<NoticePage, { answer: "page" }>;
		expect(list.ops).toEqual([]);
		db.prepare("UPDATE memory_items SET active = 0").run();

		const later = result(await send({ position: list.position })).list as typeof list;
		expect(later.ops.map((op) => op.op_id)).toEqual([notice?.op_id]);
	});

	it("is sent after the caller's position, without a shared Space", async () => {
		cleanup(db, LOCAL, PEER);
		const first = result(await send()).list as Extract<NoticePage, { answer: "page" }>;
		expect(first).toMatchObject({ answer: "page", more: false });
		expect(first.ops).toHaveLength(1);
		const again = result(await send({ position: first.position })).list;
		expect(again).toMatchObject({ answer: "page", ops: [] });
	});

	it("doesn't keep the caller's page from being applied when its position is bad", async () => {
		copy();
		cleanup(caller, PEER, LOCAL);
		const answer = await send({ position: "nothing this device sealed", page: callerPage() });
		expect(result(answer).list).toEqual({ answer: "bad_position" });
		expect(activeCopies()).toBe(0);
	});

	it("isn't sent once the pairing is gone", async () => {
		const answer = await send();
		expect(answer.recheck?.()).toBeNull();
		db.prepare("DELETE FROM sync_peers").run();
		expect(answer.recheck?.()?.status).toBe(401);
	});
});
