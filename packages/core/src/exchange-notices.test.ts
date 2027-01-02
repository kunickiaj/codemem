import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readDeviceAnswers } from "./device-answers.js";
import { asExchangeWrite, startExchange } from "./exchange-log.js";
import {
	applyNoticePage,
	NOTICE_LARGEST_BYTES,
	NOTICE_PAGE_BYTES,
	NOTICE_PAGE_LIMIT,
	NOTICE_SCAN_LIMIT,
	type NoticePage,
	type NoticeRequest,
	nextNoticePage,
} from "./exchange-notices.js";
import {
	ExchangePositionRefusedError,
	type ExchangeReading,
	type ExchangeStream,
	forgetExchangePositions,
	goBackToPosition,
	openExchangeStream,
	saveExchangeProgress,
	spaceStream,
	startOverWithEveryPeer,
} from "./exchange-positions.js";
import { checkNoticePosition } from "./exchange-sealed-position.js";
import { countExchangeWaiting } from "./exchange-waiting.js";
import { readUndeliveredRemovals } from "./exchange-waiting-status.js";
import { fillExchangeWaiting } from "./exchange-waiting-test-fixtures.js";
import { pinLegacySourceTransport } from "./legacy-source-history-store.js";
import { recordLocalCreationSnapshot } from "./memory-creation-provenance.js";
import { storePlacementId } from "./memory-placement.js";
import { ensureMemorySourceIdentitySchema } from "./memory-source-identity.js";
import { readPairingInstanceId } from "./pairing-instance.js";
import { removePairingState } from "./pairing-removal.js";
import { recordOwnMemoryScopeMove } from "./project-scope-settings.js";
import {
	recordTestLocalIdentity,
	refreshTestScopeRows,
} from "./scope-membership-cache-test-fixtures.js";
import {
	applyReplicationOps,
	filterReplicationOpsForSyncWithStatus,
	loadReplicationOpsSince,
	recordAccessCleanupOp,
	recordReplicationOp,
	recordScopeReassignment,
} from "./sync-replication.js";
import { initTestSchemaWithPeers, pairedSender } from "./test-utils.js";
import type { ReplicationOp } from "./types.js";

// The coordinator of these Spaces is set up here. Otherwise their content is held back.
vi.mock("./coordinator-settings.js", () => ({ coordinatorGap: () => null }));

const OWNER = "owner";
const READER = "recipient";
const NOW = "2026-07-20T14:00:00.000Z";
const KEY = "memory:one";
/** A key that names the owner as the memory's creator, as new memories have. */
const OWNED = `memory-source-v1:${Buffer.from(OWNER).toString("base64url")}:5f0c1f4e-8a51-4c7e-9d0e-1a2b3c4d5e6f`;
const FILTER = "a".repeat(64);
const LOCAL_ONLY = "local-default";
/** The reader is a member of the first two Spaces and not of the third. */
const SPACE = "managed";
const OTHER_SPACE = "other";
const CLOSED_SPACE = "closed";

const ENDED = "0b6f3c1a-2d4e-4f8a-9b1c-7d5e3a2f1c01";
const ANOTHER = "0b6f3c1a-2d4e-4f8a-9b1c-7d5e3a2f1c02";

type Store = InstanceType<typeof Database>;

interface Held {
	scope?: string;
	origin?: string;
	placement?: string;
	key?: string;
	active?: 0 | 1;
	visibility?: string;
}

let owner: Store;
let reader: Store;

function addMemory(db: Store, held: Held = {}): number {
	const { scope = SPACE, origin = OWNER, placement, key = KEY, active = 1 } = held;
	const session = db
		.prepare("INSERT INTO sessions(started_at, project, git_remote) VALUES (?, 'api', ?)")
		.run(NOW, "https://example.invalid/acme/api.git");
	const id = Number(
		db
			.prepare(`INSERT INTO memory_items(
				session_id, kind, title, body_text, confidence, tags_text, active, created_at,
				updated_at, metadata_json, import_key, rev, visibility, scope_id, origin_device_id
			) VALUES (?, 'discovery', 'title', 'body', 0.8, '', ?, ?, ?, '{}', ?, 1, ?, ?, ?)`)
			.run(
				Number(session.lastInsertRowid),
				active,
				NOW,
				NOW,
				key,
				held.visibility ?? "shared",
				scope,
				origin,
			).lastInsertRowid,
	);
	if (placement) storePlacementId(db, id, placement);
	return id;
}

async function addSpaces(db: Store): Promise<void> {
	for (const [scope, members] of [
		[SPACE, [OWNER, READER]],
		[OTHER_SPACE, [OWNER, READER]],
		[CLOSED_SPACE, [OWNER]],
	] as const) {
		db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type,
				coordinator_id, group_id, membership_epoch, status, created_at, updated_at)
			VALUES (?, ?, 'team', 'coordinator', 'coordinator-1', 'group-1', 1, 'active', ?, ?)`).run(
			scope,
			scope,
			NOW,
			NOW,
		);
		for (const deviceId of members) {
			db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status,
					membership_epoch, updated_at) VALUES (?, ?, 'member', 'active', 1, ?)`).run(
				scope,
				deviceId,
				NOW,
			);
		}
	}
	await refreshTestScopeRows(db);
}

async function readerStore(held: Held[]): Promise<Store> {
	const db = new Database(":memory:");
	initTestSchemaWithPeers(db, [OWNER]);
	await addSpaces(db);
	for (const copy of held) addMemory(db, copy);
	startExchange(db);
	return db;
}

beforeEach(async () => {
	owner = new Database(":memory:");
	initTestSchemaWithPeers(owner, [READER]);
	await addSpaces(owner);
});

afterEach(() => {
	owner.close();
	reader?.close();
});

/** Moves the owner's memory to another Space, as filing a Project again does. */
function move(id: number, from: string, to: string): void {
	const row = owner
		.prepare("SELECT id, import_key, rev, metadata_json FROM memory_items WHERE id = ?")
		.get(id) as Parameters<typeof recordOwnMemoryScopeMove>[1];
	owner.transaction(() =>
		recordOwnMemoryScopeMove(owner, row, {
			deviceId: OWNER,
			oldScopeId: from,
			newScopeId: to,
			now: new Date().toISOString(),
			reason: { key: "last_project_space_refile", value: {} },
		}),
	)();
}

function share(id: number, to: string, operationId = "share"): void {
	recordScopeReassignment(owner, {
		operationId,
		memoryId: id,
		oldScopeId: LOCAL_ONLY,
		newScopeId: to,
		deviceId: OWNER,
		claimLocalOrigin: true,
	});
}

function cleanup(scope = SPACE, extra: { target?: string; key?: string } = {}): string {
	return recordAccessCleanupOp(owner, {
		importKey: extra.key ?? KEY,
		deviceId: OWNER,
		cleanupScopeId: scope,
		targetPeerDeviceId: extra.target,
		clockRev: 2,
		clockUpdatedAt: NOW,
	});
}

const reading = (stream: ExchangeStream = "notices"): ExchangeReading & { from: string | null } => {
	const pairingInstanceId = readPairingInstanceId(reader, OWNER) ?? "";
	const opened = openExchangeStream(
		reader,
		{ peerDeviceId: OWNER, stream, pairingInstanceId },
		{ writerLogId: "log", acceptFilterHash: FILTER },
	);
	return {
		peerDeviceId: OWNER,
		stream,
		pairingInstanceId,
		deviceAnswers: readDeviceAnswers(reader),
		attempt: opened.attempt,
		savedPages: opened.savedPages,
		from: opened.lookAhead ?? opened.position,
	};
};

const request = (position: string | null, limit = NOTICE_PAGE_LIMIT) => ({
	writer: { deviceId: OWNER, pairingInstanceId: readPairingInstanceId(owner, READER) ?? "gone" },
	reader: { deviceId: READER, pairingInstanceId: "reader-pairing" },
	position,
	filterHash: FILTER,
	limit,
});

function page(position: string | null, limit?: number): Extract<NoticePage, { answer: "page" }> {
	const next = nextNoticePage(owner, request(position, limit));
	if (next.answer !== "page") throw new Error(next.answer);
	return next;
}

const inbound = () => ({
	...pairedSender(reader, OWNER),
	inboundScopeValidation: { peerDeviceId: OWNER },
});

function apply(at: ExchangeReading, ops: readonly ReplicationOp[], position: string) {
	return applyNoticePage(reader, {
		reading: at,
		ops,
		position,
		localDeviceId: READER,
		options: inbound(),
	});
}

/** One pass over the list, as a caller of the exchange makes it. */
function exchange() {
	const at = reading();
	const next = page(at.from);
	return apply(at, next.ops, next.position);
}

/** What today's pull of the Local-only log does with the same removals. */
function todaysPull(): void {
	const [log] = loadReplicationOpsSince(owner, null, 1000, OWNER, LOCAL_ONLY);
	const [sent] = filterReplicationOpsForSyncWithStatus(owner, log, READER, {
		localDeviceId: OWNER,
		supportsReassignScope: true,
	});
	applyReplicationOps(reader, sent, READER, undefined, inbound());
}

const copies = () =>
	reader
		.prepare(`SELECT import_key AS key, scope_id AS scope, origin_device_id AS origin, active
			FROM memory_items ORDER BY import_key, scope_id, origin_device_id, active`)
		.all();

const stored = (select: string) => reader.prepare(select).all();

/** Each arranges the owner's removals and says what the reader holds and keeps of it. */
const SAME_AS_TODAY: Array<[string, () => Held[], number]> = [
	[
		"a memory moved to another Space",
		() => {
			move(addMemory(owner), SPACE, OTHER_SPACE);
			return [{}];
		},
		0,
	],
	[
		"a move, for the copy with the placement that ended",
		() => {
			move(addMemory(owner, { key: OWNED, placement: ENDED }), SPACE, OTHER_SPACE);
			return [{ key: OWNED, placement: ENDED }];
		},
		0,
	],
	[
		"a move, for a copy that was received without a placement",
		() => {
			move(addMemory(owner, { key: OWNED, placement: ENDED }), SPACE, OTHER_SPACE);
			return [{ key: OWNED }];
		},
		0,
	],
	[
		"a move, for a copy with another placement",
		() => {
			move(addMemory(owner, { key: OWNED, placement: ENDED }), SPACE, OTHER_SPACE);
			return [{ key: OWNED, placement: ANOTHER }];
		},
		1,
	],
	[
		"a move, for the named copy beside two without a placement",
		() => {
			move(addMemory(owner, { key: OWNED, placement: ENDED }), SPACE, OTHER_SPACE);
			return [{ key: OWNED, placement: ENDED }, { key: OWNED }, { key: OWNED }];
		},
		2,
	],
	[
		"a cleanup, for the copy without a placement beside one with",
		() => {
			cleanup();
			return [{}, { placement: ANOTHER }];
		},
		1,
	],
	[
		"a cleanup stored without a Space, as older releases could leave it",
		() => {
			cleanup();
			owner.prepare("UPDATE replication_ops SET scope_id = NULL").run();
			return [{}];
		},
		0,
	],
	[
		"a cleanup of a Local-only copy",
		() => {
			cleanup(LOCAL_ONLY);
			return [{ scope: LOCAL_ONLY }];
		},
		0,
	],
	[
		"a cleanup of a hidden copy",
		() => {
			cleanup();
			return [{ active: 0 }];
		},
		0,
	],
	[
		"a cleanup that names another device",
		() => {
			cleanup(SPACE, { target: "someone-else" });
			return [{}];
		},
		1,
	],
	[
		"a cleanup of a copy that another device made",
		() => {
			cleanup();
			return [{ origin: "another-device" }];
		},
		1,
	],
	[
		"a cleanup of a memory made on the reader",
		() => {
			cleanup();
			return [{ origin: READER }];
		},
		1,
	],
	[
		"a move out of Local only into a Space the reader can't read",
		() => {
			share(addMemory(owner, { scope: LOCAL_ONLY }), CLOSED_SPACE);
			return [{ scope: LOCAL_ONLY }];
		},
		0,
	],
	[
		"a move out of Local only into a Space the reader is in, which hides the copy",
		() => {
			share(addMemory(owner, { scope: LOCAL_ONLY }), SPACE);
			return [{ scope: LOCAL_ONLY }];
		},
		0,
	],
	[
		"a memory that was moved twice before the reader asked",
		() => {
			const id = addMemory(owner, { scope: LOCAL_ONLY });
			share(id, SPACE);
			move(id, SPACE, OTHER_SPACE);
			return [{ scope: LOCAL_ONLY }];
		},
		0,
	],
];

describe("what a reader removes", () => {
	it.each(SAME_AS_TODAY)("is what today's pull removes: %s", async (_name, arrange, kept) => {
		const held = arrange();
		reader = await readerStore(held);
		todaysPull();
		const today = copies();
		reader.close();
		reader = await readerStore(held);

		exchange();

		expect(copies()).toEqual(today);
		expect(stored("SELECT 1 FROM memory_items WHERE active = 1")).toHaveLength(
			held.every((copy) => copy.active === 0) ? 0 : kept,
		);
	});

	it("is nothing while two copies without a placement could be meant", async () => {
		cleanup();
		const held = [{}, {}];
		reader = await readerStore(held);
		todaysPull();
		expect(copies()).toHaveLength(1);
		reader.close();
		reader = await readerStore(held);

		exchange();

		expect(copies()).toHaveLength(2);
		expect(stored("SELECT reason FROM exchange_waiting")).toEqual([{ reason: "two_copies" }]);
	});

	it.each([
		["another one was stored first", [{ scope: OTHER_SPACE }, {}], 2],
		["it was stored first", [{}, { scope: OTHER_SPACE }], 1],
	] as Array<[string, Held[], number]>)(
		"is the copy in the notice's Space, when %s",
		async (_order, held, leftToday) => {
			cleanup();
			reader = await readerStore(held);
			todaysPull();
			// Today's pull looks only at the copy that was stored first.
			expect(copies()).toHaveLength(leftToday);
			reader.close();
			reader = await readerStore(held);

			exchange();

			expect(copies()).toMatchObject([{ scope: OTHER_SPACE }]);
		},
	);

	it("isn't a copy that its creator shares in that Space again", async () => {
		const id = addMemory(owner);
		move(id, SPACE, OTHER_SPACE);
		move(id, OTHER_SPACE, SPACE);
		reader = await readerStore([{}]);

		exchange();

		expect(copies()).toHaveLength(1);
		expect(stored("SELECT 1 FROM exchange_waiting")).toEqual([]);
		expect(owner.prepare("SELECT peer_device_id, scope_id FROM withheld_notices").all()).toEqual([
			{ peer_device_id: READER, scope_id: SPACE },
		]);
	});
});

describe("a memory that came back to the Space", () => {
	/** Only a memory that this device provably created gets a new placement when it returns. */
	function createdByOwner(id: number): void {
		recordTestLocalIdentity(owner, OWNER);
		owner
			.prepare("INSERT INTO memory_source_bindings VALUES (?, ?, 'local_creation', ?)")
			.run(OWNED, OWNER, NOW);
		owner.transaction(() => recordLocalCreationSnapshot(owner, id))();
	}

	/** The Space's log, which the exchange applies with the same code. */
	function receiveSpace(): void {
		const [log] = loadReplicationOpsSince(owner, null, 1000, OWNER, SPACE);
		const [sent] = filterReplicationOpsForSyncWithStatus(owner, log, READER, {
			localDeviceId: OWNER,
			supportsReassignScope: true,
		});
		expect(sent.map((op) => op.op_type)).toContain("upsert");
		const { errors, rejected } = applyReplicationOps(reader, sent, READER, undefined, inbound());
		expect({ errors, rejected }).toEqual({ errors: [], rejected: 0 });
	}

	const live = () => stored("SELECT scope_id FROM memory_items WHERE active = 1");

	it.each([
		["after the return", ["space", "notice"]],
		["before the return", ["notice", "space"]],
	])(
		"stays when the page with its old notice arrives %s, until it leaves again",
		async (_name, order) => {
			const id = addMemory(owner, { key: OWNED, placement: ENDED });
			createdByOwner(id);
			reader = await readerStore([{ key: OWNED, placement: ENDED }]);
			move(id, SPACE, OTHER_SPACE);
			const late = page(null);
			expect(late.ops.map((op) => op.entity_id)).toContain(OWNED);
			move(id, OTHER_SPACE, SPACE);

			for (const arrives of order) {
				if (arrives === "space") receiveSpace();
				else apply(reading(), late.ops, late.position);
			}

			expect(live()).toEqual([{ scope_id: SPACE }]);
			move(id, SPACE, CLOSED_SPACE);
			exchange();
			expect(live()).toEqual([]);
		},
	);
});

describe("the writer", () => {
	beforeEach(() => {
		cleanup(SPACE, { key: "memory:one" });
		cleanup(SPACE, { key: "memory:two" });
	});

	it("records nothing as sent, so the same position gets the same page", () => {
		const first = page(null);

		expect(page(null).ops).toEqual(first.ops);
		expect(first.ops).toHaveLength(2);
		expect(first.more).toBe(false);
	});

	it("goes on after the position that the reader sends back", () => {
		const first = page(null, 1);
		const second = page(first.position, 1);

		expect(first).toMatchObject({ more: true, ops: [{ entity_id: "memory:one" }] });
		expect(second).toMatchObject({ more: false, ops: [{ entity_id: "memory:two" }] });
		expect(page(second.position).ops).toEqual([]);
	});

	it("stops after the entries it may look through, and says that there is more", () => {
		share(addMemory(owner, { scope: LOCAL_ONLY, key: "memory:three" }), SPACE);
		const within = (position: string | null) =>
			nextNoticePage(owner, { ...request(position), scanLimit: 1 });
		const seen: string[] = [];
		let next = within(null);
		expect(next).toMatchObject({ ops: [expect.anything()], more: true });

		while (next.answer === "page") {
			seen.push(...next.ops.map((op) => op.entity_id));
			if (!next.more) break;
			next = within(next.position);
		}

		expect(seen).toEqual(["memory:one", "memory:two", "memory:three"]);
	});

	it("moves its position past entries that aren't notices", () => {
		recordReplicationOp(owner, {
			memoryId: addMemory(owner, { scope: LOCAL_ONLY, key: "memory:local" }),
			opType: "upsert",
			deviceId: OWNER,
		});
		const newest = owner
			.prepare("SELECT op_id FROM replication_ops ORDER BY created_at DESC, op_id DESC")
			.pluck()
			.get() as string;

		const first = page(null);

		expect(first.ops).toHaveLength(2);
		expect(checkNoticePosition(owner, { ...request(null) }, first.position)).toMatchObject({
			place: expect.stringContaining(newest),
		});
	});

	it("refuses a position it didn't give, and starts over when the filter changed", () => {
		const first = page(null);

		expect(nextNoticePage(owner, request("x".repeat(first.position.length))).answer).toBe(
			"bad_position",
		);
		expect(
			nextNoticePage(owner, { ...request(first.position), filterHash: "b".repeat(64) }),
		).toEqual({ answer: "start_over", reason: "filter_changed" });
	});

	it("sends a notice that names a placement, also for a memory that is shared there again", () => {
		const id = addMemory(owner, { key: "memory:three", placement: ENDED });
		move(id, SPACE, OTHER_SPACE);
		move(id, OTHER_SPACE, SPACE);

		expect(
			page(null)
				.ops.filter((op) => op.entity_id === "memory:three")
				.map((op) => JSON.parse(op.payload_json ?? "{}").placement_id),
		).toContain(ENDED);
	});

	it("lists only what this device recorded", () => {
		const own = page(null).ops.map((op) => op.op_id);
		owner
			.prepare(`INSERT INTO replication_ops(op_id, entity_type, entity_id, op_type, payload_json,
					clock_rev, clock_updated_at, clock_device_id, device_id, created_at, scope_id)
				SELECT 'from-another', entity_type, entity_id, op_type, payload_json, clock_rev,
					clock_updated_at, 'another', 'another', created_at, scope_id
				FROM replication_ops WHERE op_id = ?`)
			.run(own[0]);

		expect(page(null).ops.map((op) => op.op_id)).toEqual(own);
	});

	it("sends a notice for a memory that is in that Space again without being shared", () => {
		cleanup(SPACE, { key: "memory:kept" });
		addMemory(owner, { key: "memory:kept", visibility: "private" });

		expect(page(null).ops.map((op) => op.entity_id)).toContain("memory:kept");
		expect(owner.prepare("SELECT 1 FROM withheld_notices").all()).toEqual([]);
	});

	it("leaves out a stored cleanup that names no Space, so that later notices still go", () => {
		const own = page(null).ops.map((op) => op.op_id);
		owner
			.prepare(`INSERT INTO replication_ops(op_id, entity_type, entity_id, op_type, payload_json,
					clock_rev, clock_updated_at, clock_device_id, device_id, created_at, scope_id)
				SELECT 'unnamed', entity_type, entity_id, op_type, '{}', clock_rev, clock_updated_at,
					clock_device_id, device_id, '2000-01-01T00:00:00.000Z', scope_id
				FROM replication_ops WHERE op_id = ?`)
			.run(own[0]);

		expect(page(null).ops.map((op) => op.op_id)).toEqual(own);
	});

	it("never lists a change that adds or changes a memory", () => {
		share(addMemory(owner, { scope: LOCAL_ONLY, key: "memory:three" }), SPACE);
		// A move into Local only files its new side, with the memory's text, in the same log.
		recordScopeReassignment(owner, {
			operationId: "unshare",
			memoryId: addMemory(owner, { key: "memory:four" }),
			oldScopeId: SPACE,
			newScopeId: LOCAL_ONLY,
			deviceId: OWNER,
		});

		expect(page(null).ops.map((op) => [op.entity_id, op.op_type])).toEqual([
			["memory:one", "access_cleanup"],
			["memory:two", "access_cleanup"],
			["memory:three", "reassign_scope"],
		]);
		expect(
			page(null)
				.ops.map((op) => op.payload_json)
				.join(),
		).not.toContain('"side":"new"');
	});
});

describe("a log with entries that name no Space", () => {
	beforeEach(() => {
		cleanup(SPACE, { key: "memory:one" });
		cleanup(SPACE, { key: "memory:two" });
	});

	it.each([
		["a page holds one", { limit: 1 }],
		["a request may look through one", { scanLimit: 1 }],
	])(
		"reads entries without a Space in their place, and goes on from one, when %s",
		(_name, most) => {
			cleanup(SPACE, { key: "memory:three" });
			const file = owner.prepare(
				"UPDATE replication_ops SET scope_id = ?, created_at = ? WHERE entity_id = ?",
			);
			file.run(null, "2026-01-01T00:00:01.000Z", "memory:one");
			file.run(LOCAL_ONLY, "2026-01-01T00:00:02.000Z", "memory:two");
			file.run(null, "2026-01-01T00:00:03.000Z", "memory:three");
			const after = (position: string | null) =>
				nextNoticePage(owner, { ...request(position), ...most });
			const seen: string[] = [];
			let next = after(null);
			for (let pages = 0; next.answer === "page" && pages < 5; pages++) {
				seen.push(...next.ops.map((op) => op.entity_id));
				if (!next.more) break;
				next = after(next.position);
			}

			expect(seen).toEqual(["memory:one", "memory:two", "memory:three"]);
			expect(next.answer === "page" && after(next.position)).toMatchObject({
				answer: "page",
				ops: [],
			});
		},
	);
});

describe("a notice that waits", () => {
	beforeEach(async () => {
		cleanup(SPACE, { key: "memory:one" });
		cleanup(SPACE, { key: "memory:two" });
		reader = await readerStore([{}, {}, { key: "memory:two" }]);
	});

	it("leaves later ones to apply, and keeps the position in front of itself", () => {
		const result = exchange();

		expect(result).toMatchObject({ applied: 1, listFull: false });
		expect(copies()).toHaveLength(2);
		expect(stored("SELECT position, look_ahead IS NULL AS unread FROM exchange_positions")).toEqual(
			[{ position: null, unread: 0 }],
		);
	});

	it("isn't passed by a later notice for the same memory", () => {
		exchange();
		cleanup(LOCAL_ONLY);
		addMemory(reader, { scope: LOCAL_ONLY });

		exchange();

		expect(copies()).toHaveLength(3);
	});

	it("applies after going back, once only one copy is left", () => {
		exchange();
		reader.prepare("DELETE FROM memory_items WHERE id = 1").run();
		goBackToPosition(reader, { peerDeviceId: OWNER, stream: "notices" });

		exchange();

		expect(copies()).toEqual([]);
		expect(countExchangeWaiting(reader, { peerDeviceId: OWNER })).toBe(0);
		expect(stored("SELECT position IS NULL AS unread, look_ahead FROM exchange_positions")).toEqual(
			[{ unread: 0, look_ahead: null }],
		);
	});

	it("is neither in the log nor recorded as a removal before it applies", async () => {
		cleanup(SPACE, { key: OWNED });
		reader.close();
		reader = await readerStore([{ key: OWNED }, { key: OWNED }]);
		const logged = () =>
			stored(
				`SELECT 1 FROM replication_ops WHERE op_type = 'access_cleanup' AND entity_id = '${OWNED}'`,
			);
		const recorded = () => stored(`SELECT 1 FROM memory_tombstones WHERE import_key = '${OWNED}'`);

		exchange();
		expect([copies().length, logged(), recorded()]).toEqual([2, [], []]);

		reader.prepare("DELETE FROM memory_items WHERE id = 1").run();
		goBackToPosition(reader, { peerDeviceId: OWNER, stream: "notices" });
		exchange();
		expect([copies().length, logged().length, recorded().length]).toEqual([0, 1, 1]);
	});

	it("stops reading ahead when the list of waiting changes is full", () => {
		fillExchangeWaiting(reader, { peerDeviceId: OWNER, stream: spaceStream(SPACE) });

		const result = exchange();

		expect(result).toMatchObject({ applied: 0, listFull: true });
		expect(copies()).toHaveLength(3);
		expect(stored("SELECT position, look_ahead FROM exchange_positions")).toEqual([
			{ position: null, look_ahead: null },
		]);
	});

	it("waits too when applying it fails", () => {
		reader.exec(`CREATE TRIGGER refuse_delete BEFORE DELETE ON memory_items
			BEGIN SELECT RAISE(ABORT, 'refused'); END`);

		exchange();

		expect(copies()).toHaveLength(3);
		expect(stored("SELECT reason FROM exchange_waiting ORDER BY memory_key")).toEqual([
			{ reason: "two_copies" },
			{ reason: "apply_failed" },
		]);
	});

	it.each([
		[
			"the writer has another log",
			() => {
				const pairingInstanceId = readPairingInstanceId(reader, OWNER) ?? "";
				openExchangeStream(
					reader,
					{ peerDeviceId: OWNER, stream: "notices", pairingInstanceId },
					{ writerLogId: "another", acceptFilterHash: FILTER },
				);
			},
		],
		[
			"the stream is forgotten",
			() => forgetExchangePositions(reader, { peerDeviceId: OWNER, stream: "notices" }),
		],
		["every peer starts over", () => startOverWithEveryPeer(reader)],
	])("is tried again from the start when %s", (_name, startOver) => {
		exchange();

		startOver();

		expect(stored("SELECT 1 FROM exchange_waiting")).toEqual([]);
	});

	it("is forgotten with the pairing, together with what the writer held back", () => {
		exchange();
		reader
			.prepare(`INSERT INTO withheld_notices (peer_device_id, op_id, memory_key, scope_id, withheld_at)
				VALUES (?, 'op', ?, ?, ?)`)
			.run(OWNER, KEY, SPACE, NOW);

		asExchangeWrite(reader, () =>
			removePairingState(reader, {
				reason: "disconnect",
				localDeviceId: READER,
				deviceIds: [OWNER],
			}),
		);

		expect(stored("SELECT 1 FROM exchange_waiting")).toEqual([]);
		expect(stored("SELECT 1 FROM withheld_notices")).toEqual([]);
	});
});

describe("a page of notices", () => {
	beforeEach(async () => {
		cleanup();
		reader = await readerStore([{}]);
	});

	it("changes nothing when it arrives again, also after a new copy did", () => {
		const at = reading();
		const next = page(at.from);
		apply(at, next.ops, next.position);
		addMemory(reader);

		apply(reading(), next.ops, next.position);

		expect(copies()).toHaveLength(1);
		addMemory(reader);
		apply(reading(), next.ops, next.position);
		expect(stored("SELECT 1 FROM exchange_waiting")).toEqual([]);
	});

	it("holds what fits the channel, and the next one goes on from there", () => {
		// Only an imported key can be this long.
		const long = ["a", "b", "c"].map((name) => `memory:${name.repeat(200_000)}`);
		for (const key of long) cleanup(SPACE, { key });
		const sent: string[] = [];
		let position: string | null = null;
		let next: ReturnType<typeof page>;
		do {
			next = page(position);
			const bytes = next.ops.reduce((sum, op) => sum + Buffer.byteLength(JSON.stringify(op)), 0);
			expect(bytes <= NOTICE_PAGE_BYTES || next.ops.length === 1).toBe(true);
			sent.push(...next.ops.map((op) => op.entity_id));
			position = next.position;
		} while (next.more && sent.length < 10);

		expect(sent).toEqual([KEY, ...long]);
	});

	it("goes on past a notice with the same time and memory as the one before it", () => {
		const key = `memory:${"a".repeat(400_000)}`;
		const written = [cleanup(SPACE, { key }), cleanup(OTHER_SPACE, { key })];
		owner.prepare("UPDATE replication_ops SET created_at = ? WHERE entity_id = ?").run(NOW, key);
		const sent: string[] = [];
		let position: string | null = null;
		for (let pages = 0; pages < 4; pages++) {
			const next = page(position);
			sent.push(...next.ops.map((op) => op.op_id));
			position = next.position;
			if (!next.more) break;
		}

		expect(sent).toEqual(expect.arrayContaining(written));
		expect(page(position).ops).toEqual([]);
	});

	it("is applied when another device has used the ID of its notice", () => {
		const at = reading();
		const next = page(at.from);
		reader
			.prepare(`INSERT INTO replication_ops(op_id, entity_type, entity_id, op_type, clock_rev,
				clock_updated_at, clock_device_id, device_id, created_at)
				VALUES (?, 'memory_item', 'memory:other', 'upsert', 1, ?, 'another', 'another', ?)`)
			.run(next.ops[0]?.op_id, NOW, NOW);

		apply(at, next.ops, next.position);

		expect(copies()).toEqual([]);
	});

	it("is refused as a whole when one entry isn't a removal", () => {
		share(addMemory(owner, { scope: LOCAL_ONLY, key: "memory:new" }), SPACE);
		const newSide = owner
			.prepare("SELECT * FROM replication_ops WHERE entity_id = 'memory:new' AND scope_id = ?")
			.all(SPACE) as ReplicationOp[];
		const at = reading();
		const next = page(at.from);

		expect(newSide).toHaveLength(1);
		expect(() => apply(at, [...next.ops, ...newSide], next.position)).toThrow(
			"exchange_notice_page_invalid",
		);
		expect(copies()).toMatchObject([{ key: KEY }]);
		expect(stored("SELECT position FROM exchange_positions")).toEqual([{ position: null }]);
	});

	it("is refused as a whole when a cleanup names no Space", () => {
		const at = reading();
		const next = page(at.from);
		const unnamed = { ...next.ops[0], op_id: "unnamed", payload_json: "{}" } as ReplicationOp;

		expect(() => apply(at, [...next.ops, unnamed], next.position)).toThrow(
			"exchange_notice_page_invalid",
		);
		expect(copies()).toMatchObject([{ key: KEY }]);
		expect(stored("SELECT position FROM exchange_positions")).toEqual([{ position: null }]);
		expect(stored("SELECT 1 FROM replication_ops WHERE op_id = 'unnamed'")).toEqual([]);
	});

	it("is refused when it holds more than a page may", () => {
		const at = reading();
		const next = page(at.from);
		const many = Array.from({ length: NOTICE_PAGE_LIMIT + 1 }, () => next.ops[0] as ReplicationOp);

		expect(() => apply(at, many, next.position)).toThrow("exchange_notice_page_invalid");
		expect(stored("SELECT position FROM exchange_positions")).toEqual([{ position: null }]);
	});

	it("refuses the Space pages that were asked for before it", () => {
		const space = reading(spaceStream(SPACE));

		exchange();

		expect(() =>
			reader.transaction(() => saveExchangeProgress(reader, space, { position: "late" }))(),
		).toThrow(ExchangePositionRefusedError);
	});

	it("removes nothing when its position can't be saved", () => {
		const at = reading();
		const next = page(at.from);

		expect(() => apply({ ...at, attempt: at.attempt + 1 }, next.ops, next.position)).toThrow(
			ExchangePositionRefusedError,
		);
		expect(copies()).toHaveLength(1);
	});
});

/**
 * A memory moved out of Local only keeps the old side of the move for members of the new Space. It
 * names that Space, so only they may get it.
 */
describe("a move out of Local only, as it is sent", () => {
	const setMembership = (status: "active" | "revoked") => {
		owner
			.prepare("UPDATE scope_memberships SET status = ? WHERE scope_id = ? AND device_id = ?")
			.run(status, SPACE, READER);
	};
	const todaysBytes = () => {
		const [log] = loadReplicationOpsSince(owner, null, 1000, OWNER, LOCAL_ONLY);
		const [sent] = filterReplicationOpsForSyncWithStatus(owner, log, READER, {
			localDeviceId: OWNER,
			supportsReassignScope: true,
		});
		return JSON.stringify(sent);
	};
	const sentBytes = () => JSON.stringify(page(null).ops);

	it.each([
		["a member of the new Space", SPACE, "reassign_scope"],
		["a device that isn't in it", CLOSED_SPACE, "access_cleanup"],
	])("is for %s what today's path sends, byte for byte", (_name, space, opType) => {
		share(addMemory(owner, { scope: LOCAL_ONLY }), space);

		expect(sentBytes()).toBe(todaysBytes());
		expect(JSON.parse(sentBytes())).toMatchObject([{ op_type: opType }]);
	});

	it("is decided again at every send, when access ends and when it returns", () => {
		share(addMemory(owner, { scope: LOCAL_ONLY }), SPACE);
		const member = sentBytes();

		setMembership("revoked");
		const lost = sentBytes();
		expect(lost).toBe(todaysBytes());
		expect(JSON.parse(lost)).toMatchObject([{ op_type: "access_cleanup" }]);
		expect(lost).not.toContain(SPACE);

		setMembership("active");
		expect(sentBytes()).toBe(member);
		expect(JSON.parse(member)).toMatchObject([{ op_type: "reassign_scope" }]);
	});

	it("is the notice for a peer whose membership record is gone", () => {
		share(addMemory(owner, { scope: LOCAL_ONLY }), SPACE);
		owner.prepare("DELETE FROM scope_memberships WHERE device_id = ?").run(READER);

		expect(page(null).ops).toMatchObject([{ op_type: "access_cleanup" }]);
	});

	/** The case for review: moved out of Local only and moved again before the peer synced. */
	describe("when the memory moved again before the peer synced", () => {
		const spaceLogs = () =>
			owner
				.prepare("SELECT * FROM replication_ops WHERE scope_id <> ? ORDER BY created_at, op_id")
				.all(LOCAL_ONLY) as ReplicationOp[];
		const applySpaceLogs = () => {
			const [sent] = filterReplicationOpsForSyncWithStatus(owner, spaceLogs(), READER, {
				localDeviceId: OWNER,
				supportsReassignScope: true,
			});
			applyReplicationOps(reader, sent, READER, undefined, inbound());
		};
		const applyNotices = () => {
			const at = reading();
			const next = page(at.from);
			apply(at, next.ops, next.position);
			return next;
		};
		/** The two ways in which a memory moves again. Each records different changes. */
		const again = {
			"a refile": (id: number) => move(id, SPACE, OTHER_SPACE),
			"a second reassignment": (id: number) => {
				recordScopeReassignment(owner, {
					operationId: "again",
					memoryId: id,
					oldScopeId: SPACE,
					newScopeId: OTHER_SPACE,
					deviceId: OWNER,
				});
			},
		};
		const movedTwice = async (how: keyof typeof again): Promise<unknown[]> => {
			const id = addMemory(owner, { scope: LOCAL_ONLY });
			share(id, SPACE);
			again[how](id);
			reader = await readerStore([{ scope: LOCAL_ONLY }]);
			todaysPull();
			applySpaceLogs();
			const today = copies();
			reader.close();
			reader = await readerStore([{ scope: LOCAL_ONLY }]);
			expect(today).not.toContainEqual(expect.objectContaining({ scope: LOCAL_ONLY, active: 1 }));
			return today;
		};

		const orders = [
			["the notices first", [applyNotices, applySpaceLogs]],
			["the Space logs first", [applySpaceLogs, applyNotices]],
		] as const;

		describe.each(["a refile", "a second reassignment"] as const)("by %s", (how) => {
			it.each(orders)("ends as today, with %s", async (_name, steps) => {
				const today = await movedTwice(how);

				for (const step of steps) step();

				expect(copies()).toEqual(today);
			});

			it("ends as today when the old side arrives twice", async () => {
				const today = await movedTwice(how);
				const first = applyNotices();

				apply(reading(), first.ops, first.position);
				applySpaceLogs();

				expect(first.ops[0]).toMatchObject({ op_type: "reassign_scope" });
				expect(copies()).toEqual(today);
			});
		});
	});
});

describe("a list for a pairing", () => {
	it.each([
		["is gone", "DELETE FROM sync_peers WHERE peer_device_id = ?"],
		[
			"isn't pinned",
			"UPDATE sync_peers SET public_key = NULL, pinned_fingerprint = NULL WHERE peer_device_id = ?",
		],
		[
			"was made again",
			"UPDATE sync_peers SET pairing_instance_id = 'another' WHERE peer_device_id = ?",
		],
	])("that %s isn't built, and notes nothing", (_name, change) => {
		cleanup();
		addMemory(owner);
		const before = request(null);
		owner.prepare(change).run(READER);

		expect(nextNoticePage(owner, before)).toEqual({ answer: "not_paired" });
		expect(owner.prepare("SELECT 1 FROM withheld_notices").all()).toEqual([]);
	});

	it("keeps its position in front of a notice that is held here, and still sends later ones", () => {
		cleanup();
		cleanup(OTHER_SPACE, { key: "memory:two" });
		// An unfinished move from 0.51 holds everything about its Space, also its cleanup notices.
		pinLegacySourceTransport(owner, "coordinator-1", "group-1", new Set([SPACE]));
		const sent = (next: ReturnType<typeof page>) => next.ops.map((op) => op.entity_id);

		const held = page(null);
		expect(sent(held)).toEqual(["memory:two"]);
		expect(held.more).toBe(false);
		expect(page(null, 1)).toMatchObject({ ops: [], more: false });
		expect(sent(page(held.position))).toEqual(["memory:two"]);

		owner.prepare("DELETE FROM legacy_source_transport_sources").run();
		expect(sent(page(held.position))).toEqual([KEY, "memory:two"]);
	});

	it("never goes past the page and scan limits", () => {
		owner.transaction(() => {
			const insert = owner.prepare(`INSERT INTO replication_ops(op_id, entity_type, entity_id,
					op_type, payload_json, clock_rev, clock_updated_at, clock_device_id, device_id,
					created_at, scope_id)
				VALUES (?, 'memory_item', ?, 'upsert', '{}', 1, ?, ?, ?, ?, ?)`);
			for (let n = 0; n < NOTICE_SCAN_LIMIT; n++)
				insert.run(`filler-${n}`, `memory:${n}`, NOW, OWNER, OWNER, NOW, LOCAL_ONLY);
		})();
		cleanup();

		const first = nextNoticePage(owner, { ...request(null), scanLimit: 1e9 });
		expect(first).toMatchObject({ ops: [], more: true });

		owner.prepare("DELETE FROM replication_ops WHERE op_id LIKE 'filler-%'").run();
		for (let n = 0; n < NOTICE_PAGE_LIMIT; n++) cleanup(SPACE, { key: `memory:extra-${n}` });
		expect(page(null, 1e9).ops).toHaveLength(NOTICE_PAGE_LIMIT);
	});
});

/** What this device can't apply now waits, and what it would never apply doesn't. */
describe("a notice and two copies", () => {
	const twoLocalCopies = () => readerStore([{ scope: LOCAL_ONLY }, { scope: LOCAL_ONLY }]);

	it("waits when it is the old side of a move and either copy could be meant", async () => {
		share(addMemory(owner, { scope: LOCAL_ONLY }), SPACE);
		reader = await twoLocalCopies();

		const result = exchange();

		expect(result.applied).toBe(0);
		expect(stored("SELECT reason FROM exchange_waiting")).toEqual([
			{ reason: "copies_not_settled" },
		]);
		expect(stored("SELECT position FROM exchange_positions")).toEqual([{ position: null }]);
	});

	it("doesn't wait when the memory was created here", async () => {
		cleanup(LOCAL_ONLY);
		reader = await twoLocalCopies();
		ensureMemorySourceIdentitySchema(reader);
		reader
			.prepare("INSERT INTO memory_source_bindings VALUES (?, ?, 'local_creation', ?)")
			.run(KEY, READER, NOW);
		const at = reading();

		apply(at, page(at.from).ops, page(at.from).position);

		expect(copies()).toHaveLength(2);
		expect(stored("SELECT 1 FROM exchange_waiting")).toEqual([]);
	});

	it.each([
		["for another device", () => cleanup(LOCAL_ONLY, { target: "somebody" })],
		[
			"from a device that didn't create the memory",
			() =>
				cleanup(LOCAL_ONLY, {
					key: OWNED.replace(
						Buffer.from(OWNER).toString("base64url"),
						Buffer.from("else").toString("base64url"),
					),
				}),
		],
	])("doesn't wait when it is %s", async (_name, arrange) => {
		arrange();
		const key = owner.prepare("SELECT entity_id FROM replication_ops").pluck().get() as string;
		reader = await readerStore([
			{ scope: LOCAL_ONLY, key },
			{ scope: LOCAL_ONLY, key },
		]);
		const at = reading();
		const ops = owner.prepare("SELECT * FROM replication_ops").all() as ReplicationOp[];

		apply(at, ops, page(at.from).position);

		expect(copies()).toHaveLength(2);
		expect(stored("SELECT 1 FROM exchange_waiting")).toEqual([]);
	});
});

describe("a notice that is too large for a request", () => {
	const HUGE = `memory:${"h".repeat(NOTICE_LARGEST_BYTES)}`;

	/** The keys on a page, shortened, for a request or for an answer. */
	function carried(position: string | null, inRequest = false) {
		const next = nextNoticePage(owner, { ...request(position), inRequest });
		if (next.answer !== "page") throw new Error(next.answer);
		const keys = next.ops.map((op) => op.entity_id.replace(HUGE, "huge"));
		return { keys, position: next.position };
	}
	const undelivered = () => readUndeliveredRemovals(owner, { visibleScopeIds: () => [SPACE] });

	it("is passed and recorded in a request, and the ones behind it go", () => {
		cleanup(SPACE, { key: HUGE });
		cleanup();

		const sent = carried(null, true);

		expect(sent.keys).toEqual([KEY]);
		expect(carried(sent.position, true).keys).toEqual([]);
		expect(undelivered()).toMatchObject([{ peer_device_id: READER, count: 1 }]);
	});

	it("goes when this device answers, and two of them take turns", () => {
		cleanup(SPACE, { key: `${HUGE}-1` });
		cleanup(SPACE, { key: `${HUGE}-2` });
		const { position } = carried(null, true);

		const [first = [], second = [], third] = [1, 2, 3].map(() => carried(position).keys);

		// Either may go first, when both were recorded within one millisecond.
		expect([...first, ...second].sort()).toEqual(["huge-1", "huge-2"]);
		expect(third).toEqual(first);
	});

	it("isn't sent by an answer once the memory is shared there again", () => {
		cleanup(SPACE, { key: HUGE });
		const { position } = carried(null, true);
		addMemory(owner, { key: HUGE });

		expect(carried(position).keys).toEqual([]);
	});
});

describe("a withheld notice and what its reader has", () => {
	const HUGE = `memory:${"h".repeat(NOTICE_LARGEST_BYTES)}`;
	const listed = () => readUndeliveredRemovals(owner, { visibleScopeIds: () => [SPACE] }).length;

	/** A request of a reader that reads from `position` and has applied everything up to `applied`. */
	function asks(position: string | null, applied = position, extra: Partial<NoticeRequest> = {}) {
		const next = nextNoticePage(owner, { ...request(position), applied, ...extra });
		if (next.answer !== "page") throw new Error(next.answer);
		const keys = next.ops.map((op) => op.entity_id.replace(HUGE, "huge"));
		return { keys, ops: next.ops, position: next.position };
	}

	/** Writes the large notice and passes it in a request of this device's. */
	function passed(): string {
		cleanup(SPACE, { key: HUGE });
		return asks(null, null, { inRequest: true }).position;
	}

	it("isn't listed or sent again once the reader has applied the answer that carried it", () => {
		const before = passed();
		const answer = asks(before);
		expect(answer.keys).toEqual(["huge"]);
		expect(listed()).toBe(1);

		expect(asks(answer.position).keys).toEqual([]);
		expect(listed()).toBe(0);
	});

	it("stays after a lost answer, although the list didn't move", () => {
		const before = passed();
		asks(before);

		// The reader asks again from where it was, which is the same place as after the lost answer.
		expect(asks(before).keys).toEqual(["huge"]);
		expect(listed()).toBe(1);
	});

	it("stays while the reader has only read ahead past it", () => {
		const before = passed();
		const answer = asks(before);

		expect(asks(answer.position, before).keys).toEqual(["huge"]);
		expect(listed()).toBe(1);
	});

	it("goes again when the reader reads the list from its start", () => {
		const answer = asks(passed());
		asks(answer.position);

		expect(asks(null).keys).toEqual(["huge"]);
		expect(listed()).toBe(1);
	});

	it("keeps the position of its answer when that answer is decided again", () => {
		const before = passed();
		const answer = asks(before);
		asks(before, before, { unsent: answer.ops });

		asks(answer.position);

		expect(listed()).toBe(0);
	});

	it("notes the position of a page that replaces an answer", () => {
		const keys = [`${HUGE}-a`, `${HUGE}-b`];
		for (const key of keys) cleanup(SPACE, { key });
		const before = asks(null, null, { inRequest: true }).position;
		const answer = asks(before);
		const first = answer.ops[0]?.entity_id;

		addMemory(owner, { key: first });
		const replaced = asks(before, before, { unsent: answer.ops });
		expect(replaced.ops.map((op) => op.entity_id)).toEqual(keys.filter((key) => key !== first));
		asks(replaced.position);

		expect(listed()).toBe(0);
	});

	it.each([
		["large", HUGE],
		["small", KEY],
	])(
		"that is %s is never sent once the memory was shared again, and is listed after that",
		(_n, key) => {
			cleanup(SPACE, { key });
			const memoryId = addMemory(owner, { key });
			recordReplicationOp(owner, { memoryId, opType: "upsert", deviceId: OWNER });
			const before = asks(null, null, { inRequest: true }).position;
			expect(asks(before).keys).toEqual([]);
			expect(listed()).toBe(0);

			owner.prepare("UPDATE memory_items SET visibility = 'private'").run();

			expect(listed()).toBe(1);
			for (const from of [before, null]) expect(asks(from).keys).toEqual([]);
		},
	);

	it("is never sent once it was held back, also when the log doesn't say why", () => {
		cleanup();
		addMemory(owner);
		const before = asks(null).position;

		owner.prepare("UPDATE memory_items SET visibility = 'private'").run();

		for (const from of [before, null]) expect(asks(from).keys).toEqual([]);
	});
});

describe("a change after a notice", () => {
	/** A change of the memory that the notice is for, as this device stores it. */
	function logged(held: { scope?: string | null; by?: string; visibility?: string; at?: string }) {
		const {
			scope = SPACE,
			by = OWNER,
			visibility = "shared",
			at = "2099-01-01T00:00:00.000Z",
		} = held;
		owner
			.prepare(`INSERT INTO replication_ops(op_id, entity_type, entity_id, op_type, payload_json,
					clock_rev, clock_updated_at, clock_device_id, device_id, created_at, scope_id)
				VALUES ('later', 'memory_item', ?, 'upsert', ?, 9, ?, ?, ?, ?, ?)`)
			.run(KEY, JSON.stringify({ visibility }), at, by, by, at, scope);
	}

	it.each([
		["that shares it in the Space", {}],
		["from before devices had IDs", { by: "local" }],
	])("%s holds the notice back", (_name, change) => {
		cleanup();
		logged(change);

		expect(page(null).ops).toEqual([]);
	});

	it("that shares it in Local only holds the notice back, also when it names no Space", () => {
		cleanup(LOCAL_ONLY);
		logged({ scope: null });

		expect(page(null).ops).toEqual([]);
	});

	it.each([
		["in another Space", { scope: OTHER_SPACE }],
		["from another device", { by: READER }],
		["of a private memory", { visibility: "private" }],
		["from before it", { at: "2000-01-01T00:00:00.000Z" }],
	])("%s doesn't", (_name, change) => {
		cleanup();
		logged(change);

		expect(page(null).ops).toHaveLength(1);
	});
});
