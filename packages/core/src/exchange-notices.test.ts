import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readDeviceAnswers } from "./device-answers.js";
import { asExchangeWrite, startExchange } from "./exchange-log.js";
import {
	applyNoticePage,
	NOTICE_PAGE_LIMIT,
	type NoticePage,
	nextNoticePage,
	noticesAsSentNow,
} from "./exchange-notices.js";
import {
	ExchangePositionRefusedError,
	type ExchangeReading,
	type ExchangeStream,
	goBackToPosition,
	openExchangeStream,
	saveExchangeProgress,
	spaceStream,
} from "./exchange-positions.js";
import { checkNoticePosition } from "./exchange-sealed-position.js";
import {
	countExchangeWaiting,
	EXCHANGE_WAITING_LIMIT,
	noteExchangeWaiting,
} from "./exchange-waiting.js";
import { storePlacementId } from "./memory-placement.js";
import { readPairingInstanceId } from "./pairing-instance.js";
import { removePairingState } from "./pairing-removal.js";
import { recordOwnMemoryScopeMove } from "./project-scope-settings.js";
import { refreshTestScopeRows } from "./scope-membership-cache-test-fixtures.js";
import {
	applyReplicationOps,
	filterReplicationOpsForSyncWithStatus,
	loadReplicationOpsSince,
	recordAccessCleanupOp,
	recordReplicationOp,
	recordScopeReassignment,
} from "./sync-replication.js";
import { initTestSchema, initTestSchemaWithPeers, pairedSender } from "./test-utils.js";
import type { ReplicationOp } from "./types.js";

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
	initTestSchema(owner);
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
	writer: { deviceId: OWNER, pairingInstanceId: "writer-pairing" },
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

	it("is the copy in the notice's Space, also when another one was stored first", async () => {
		cleanup();
		const held = [{ scope: OTHER_SPACE }, {}];
		reader = await readerStore(held);
		todaysPull();
		expect(copies()).toHaveLength(2);
		reader.close();
		reader = await readerStore(held);

		exchange();

		expect(copies()).toMatchObject([{ scope: OTHER_SPACE }]);
	});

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

	it("stops reading ahead when the list of waiting changes is full", () => {
		reader.transaction(() => {
			for (let n = 0; n < EXCHANGE_WAITING_LIMIT; n++)
				noteExchangeWaiting(reader, {
					peerDeviceId: OWNER,
					stream: spaceStream(SPACE),
					memoryKey: `memory:waiting-${n}`,
					opId: `op-${n}`,
					opType: "upsert",
					reason: "apply_failed",
				});
		})();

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

	it("is forgotten with the pairing, together with what the writer held back", () => {
		exchange();
		reader
			.prepare("INSERT INTO withheld_notices VALUES (?, 'op', ?, ?, ?)")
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

	it("stores nothing from a change that isn't a removal", () => {
		share(addMemory(owner, { scope: LOCAL_ONLY, key: "memory:new" }), SPACE);
		const newSide = owner
			.prepare("SELECT * FROM replication_ops WHERE entity_id = 'memory:new' AND scope_id = ?")
			.all(SPACE) as ReplicationOp[];
		const at = reading();

		const result = apply(at, newSide, page(at.from).position);

		expect(newSide).toHaveLength(1);
		expect(result.applied).toBe(0);
		expect(copies()).toMatchObject([{ key: KEY }]);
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
	const revoke = () => {
		owner
			.prepare(
				"UPDATE scope_memberships SET status = 'revoked' WHERE scope_id = ? AND device_id = ?",
			)
			.run(SPACE, READER);
	};
	const todaysBytes = () => {
		const [log] = loadReplicationOpsSince(owner, null, 1000, OWNER, LOCAL_ONLY);
		const [sent] = filterReplicationOpsForSyncWithStatus(owner, log, READER, {
			localDeviceId: OWNER,
			supportsReassignScope: true,
		});
		return JSON.stringify(sent);
	};
	const sentBytes = () => JSON.stringify(noticesAsSentNow(owner, READER, page(null).ops));

	it.each([
		["a member of the new Space", SPACE, "reassign_scope"],
		["a device that isn't in it", CLOSED_SPACE, "access_cleanup"],
	])("is for %s what today's path sends, byte for byte", (_name, space, opType) => {
		share(addMemory(owner, { scope: LOCAL_ONLY }), space);

		expect(sentBytes()).toBe(todaysBytes());
		expect(JSON.parse(sentBytes())).toMatchObject([{ op_type: opType }]);
	});

	it("is the notice for a peer that lost the Space after the page was built", () => {
		share(addMemory(owner, { scope: LOCAL_ONLY }), SPACE);
		const built = page(null).ops;
		revoke();

		const sent = JSON.stringify(noticesAsSentNow(owner, READER, built));

		expect(built).toMatchObject([{ op_type: "reassign_scope" }]);
		expect(sent).toBe(todaysBytes());
		expect(JSON.parse(sent)).toMatchObject([{ op_type: "access_cleanup" }]);
		expect(sent).not.toContain(SPACE);
		expect(sentBytes()).toBe(todaysBytes());
	});

	it("isn't sent for a memory that was shared there again after the page was built", () => {
		cleanup();
		const built = page(null).ops;
		addMemory(owner);

		expect(built).toHaveLength(1);
		expect(noticesAsSentNow(owner, READER, built)).toEqual([]);
		expect(owner.prepare("SELECT peer_device_id FROM withheld_notices").all()).toHaveLength(1);
	});

	it("is the notice for a peer whose membership record is gone", () => {
		share(addMemory(owner, { scope: LOCAL_ONLY }), SPACE);
		const built = page(null).ops;
		owner.prepare("DELETE FROM scope_memberships WHERE device_id = ?").run(READER);

		expect(noticesAsSentNow(owner, READER, built)).toMatchObject([{ op_type: "access_cleanup" }]);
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
