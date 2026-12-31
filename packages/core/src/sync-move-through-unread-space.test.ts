import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { confirmedOwnSender, newId } from "./memory-author-test-fixtures.js";
import { recordCopyRemovedHere } from "./memory-copy-provenance.js";
import {
	recordTestLocalIdentity,
	refreshTestScopeRows,
} from "./scope-membership-cache-test-fixtures.js";
import { SecretScanner } from "./secret-scanner.js";
import * as syncAuth from "./sync-auth.js";
import { applyBootstrapSnapshot, mergeBootstrapSnapshot } from "./sync-bootstrap.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import type { RequestJsonExecutor } from "./sync-http-client.js";
import * as identity from "./sync-identity.js";
import { syncOnce } from "./sync-pass.js";
import {
	applyReplicationOps,
	backfillReplicationOps,
	filterReplicationOpsForSync,
	getReplicationCursor,
	loadMemorySnapshotPageForPeer,
	recordReplicationOp,
	recordScopeReassignment,
	setReplicationCursor,
	setSyncResetState,
} from "./sync-replication.js";
import {
	initTestSchema,
	insertTestPeer,
	insertTestSession,
	pairedSender,
	pairedSnapshotSender,
} from "./test-utils.js";
import type { ReplicationOp } from "./types.js";
import { endArrivedMove, recordingUnapplied } from "./unapplied-changes.js";
import { readUnappliedChanges } from "./unapplied-changes-status.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("./coordinator-settings.js", () => ({ coordinatorGap: () => null }));

/*
 * This device is in FIRST and LAST. The author moves a memory from FIRST to MIDDLE and then on to
 * LAST, so this device is sent the old side of the first move and the new side of the second. The
 * second names MIDDLE as the Space it left, where this device never held a copy.
 */

type Db = InstanceType<typeof Database>;

const LOCAL = "through-local";
const AUTHOR = "through-author";
const FINGERPRINT = fingerprintPublicKey(CANONICAL_PUBLIC_KEY);
const FIRST = "space-first";
const MIDDLE = "space-middle";
const LAST = "space-last";
/** Another Space that only the author is in. */
const AWAY = "space-away";
const MEMBERS = {
	[FIRST]: [LOCAL, AUTHOR],
	[MIDDLE]: [AUTHOR],
	[LAST]: [LOCAL, AUTHOR],
	[AWAY]: [AUTHOR],
};
const START = "2026-12-01T00:00:00.000Z";
const BASELINE = `${START}|baseline`;
const BOUNDARY = {
	generation: 1,
	snapshot_id: "through-snapshot",
	baseline_cursor: BASELINE,
	retained_floor_cursor: null,
};
const MOVED = newId(AUTHOR);
const OTHER = "memory:other";

let local: Db;
let author: Db;
let hour: number;
/** Changes the author's device was still sending before the memory left the Space again. */
let sentEarlier: ReplicationOp[];

/** Each of the author's changes comes an hour after the one before. */
const nextTime = () => `2026-12-02T${String(++hour).padStart(2, "0")}:00:00.000Z`;

async function device(deviceId: string, peerId: string): Promise<Db> {
	const db = new Database(":memory:");
	initTestSchema(db);
	recordTestLocalIdentity(db, deviceId);
	insertTestPeer(db, peerId);
	db.prepare("UPDATE sync_peers SET public_key = ?, pinned_fingerprint = ?").run(
		CANONICAL_PUBLIC_KEY,
		FINGERPRINT,
	);
	for (const [scopeId, members] of Object.entries(MEMBERS)) {
		db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, coordinator_id,
			group_id, membership_epoch, status, created_at, updated_at)
			VALUES (?, ?, 'team', 'coordinator', 'coordinator-1', 'group-1', 1, 'active', ?, ?)`).run(
			scopeId,
			scopeId,
			START,
			START,
		);
		for (const member of members)
			db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch,
				updated_at) VALUES (?, ?, 'member', 'active', 1, ?)`).run(scopeId, member, START);
		setSyncResetState(db, BOUNDARY, scopeId);
	}
	await refreshTestScopeRows(db);
	return db;
}

function write(key: string, scopeId: string): number {
	const now = nextTime();
	const memoryId = Number(
		author
			.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
				import_key, rev, active, visibility, scope_id, origin_device_id, metadata_json)
				VALUES (?, 'discovery', ?, 'body', ?, ?, ?, 1, 1, 'shared', ?, ?, ?)`)
			.run(
				insertTestSession(author),
				key,
				now,
				now,
				key,
				scopeId,
				AUTHOR,
				JSON.stringify({ clock_device_id: AUTHOR }),
			).lastInsertRowid,
	);
	recordReplicationOp(author, { memoryId, opType: "upsert", deviceId: AUTHOR, createdAt: now });
	return memoryId;
}

function move(memoryId: number, oldScopeId: string, newScopeId: string) {
	recordScopeReassignment(author, {
		operationId: `${oldScopeId}-to-${newScopeId}`,
		memoryId,
		oldScopeId,
		newScopeId,
		deviceId: AUTHOR,
		createdAt: nextTime(),
	});
}

/** What the author's own rules let this device have, in stream order. */
function sentHere(): ReplicationOp[] {
	const ops = author
		.prepare("SELECT * FROM replication_ops ORDER BY created_at, op_id")
		.all() as ReplicationOp[];
	return filterReplicationOpsForSync(author, ops, LOCAL, {
		localDeviceId: AUTHOR,
		supportsReassignScope: true,
	})[0];
}

const sentInLast = () => sentHere().filter((op) => op.scope_id === LAST);

const applyFromAuthor = (ops: ReplicationOp[], unappliedStream?: string) =>
	applyReplicationOps(local, ops, LOCAL, undefined, {
		...pairedSender(local, AUTHOR),
		unappliedStream,
	});

const fromAuthorSnapshot = () => pairedSnapshotSender(local, LOCAL, AUTHOR);

const position = (op: ReplicationOp) => `${op.created_at}|${op.op_id}`;

/** The author's device, which serves each Space both devices are in as a stream of its own. */
const authorDevice: RequestJsonExecutor = async (method, url) => {
	const { pathname, searchParams } = new URL(url);
	if (pathname === "/v1/status")
		return [
			200,
			{
				fingerprint: FINGERPRINT,
				protocol_version: "2",
				sync_capability: "scoped",
				sync_features: ["reassign_scope"],
				sync_reset: { ...BOUNDARY, scope_id: null },
				authorized_scopes: [FIRST, LAST].map((scopeId) => ({
					scope_id: scopeId,
					label: scopeId,
					authority_type: "coordinator",
					membership_epoch: 1,
					sync_reset: { ...BOUNDARY, scope_id: scopeId },
				})),
			},
		];
	if (method === "POST") return [200, { applied: 0, skipped: 0, errors: [] }];
	const scopeId = searchParams.get("scope_id");
	const since = searchParams.get("since") ?? "";
	const ops = [...sentHere(), ...sentEarlier]
		.filter((op) => op.scope_id === scopeId && position(op) > since)
		.sort((a, b) => (position(a) < position(b) ? -1 : 1))
		.slice(0, Number(searchParams.get("limit")));
	const last = ops.at(-1);
	const page = { ...BOUNDARY, scope_id: scopeId, reset_required: false, skipped: 0 };
	return [200, { ...page, ops, next_cursor: last ? position(last) : null }];
};

/** `limit` is how many changes one pull reads. */
const pull = (limit = 200) =>
	syncOnce(local, AUTHOR, ["http://through.example.test:47337"], {
		requestExecutor: authorDevice,
		scanner: new SecretScanner(),
		limit,
	});

const copies = (key: string) =>
	local
		.prepare("SELECT scope_id, active FROM memory_items WHERE import_key = ? ORDER BY id")
		.all(key);

beforeEach(async () => {
	hour = 0;
	sentEarlier = [];
	vi.spyOn(process.stderr, "write").mockReturnValue(true);
	vi.spyOn(identity, "ensureDeviceIdentity").mockReturnValue([LOCAL, "ed25519 fixture"]);
	vi.spyOn(syncAuth, "buildDirectPeerAuthHeaders").mockReturnValue({});
	local = await device(LOCAL, AUTHOR);
	author = await device(AUTHOR, LOCAL);
	for (const scopeId of [undefined, FIRST, LAST])
		setReplicationCursor(local, AUTHOR, { lastApplied: BASELINE, lastAcked: BASELINE }, scopeId);
});

afterEach(() => {
	vi.restoreAllMocks();
	local.close();
	author.close();
});

const row = (key: string) =>
	JSON.stringify(local.prepare("SELECT * FROM memory_items WHERE import_key = ?").all(key));

const listed = () =>
	readUnappliedChanges(local, { visibleScopeIds: () => [FIRST, LAST] }).entries.map(
		({ kind, reason, space_id }) => ({ kind, reason, space_id }),
	);
const hiddenCount = () =>
	readUnappliedChanges(local, { visibleScopeIds: () => [LAST] }).hidden.count;
const MOVE_LISTED = [{ kind: "move_new", reason: "unclear_move", space_id: LAST }];

const recorded = () => local.prepare("SELECT op_id FROM replication_ops").pluck().all();
const readPosition = () => getReplicationCursor(local, AUTHOR, LAST)[0];
const lastSent = () => position(sentHere().at(-1) as ReplicationOp);

/** The memory leaves FIRST, and this device's copy there ends as removed by that move. */
async function leaveFirst(): Promise<number> {
	const memoryId = write(MOVED, FIRST);
	await pull();
	move(memoryId, FIRST, MIDDLE);
	await pull();
	expect(copies(MOVED)).toEqual([{ scope_id: FIRST, active: 0 }]);
	return memoryId;
}

/** Then it moves on to LAST, and the author writes an unrelated memory there. */
async function moveThroughMiddle(): Promise<number> {
	const memoryId = await leaveFirst();
	move(memoryId, MIDDLE, LAST);
	write(OTHER, LAST);
	return memoryId;
}

const LAST_RESET = {
	...BOUNDARY,
	reset_required: true,
	reason: "generation_mismatch",
	scope_id: LAST,
} as const;

const snapshotOfLast = () =>
	loadMemorySnapshotPageForPeer(author, {
		peerDeviceId: LOCAL,
		localDeviceId: AUTHOR,
		scopeId: LAST,
		generation: 1,
		snapshotId: BOUNDARY.snapshot_id,
		baselineCursor: BASELINE,
		limit: 100,
	}).items;

describe("a memory that comes back through a Space this device is not in", () => {
	it("lists the move, stores nothing and reads on", async () => {
		await moveThroughMiddle();
		const before = row(MOVED);
		expect(await pull()).toMatchObject({ ok: true });
		expect(row(MOVED)).toBe(before);
		expect(copies(OTHER)).toEqual([{ scope_id: LAST, active: 1 }]);
		expect(listed()).toEqual(MOVE_LISTED);
		expect(readPosition()).toBe(lastSent());
	});

	it("lets a later memory arrive when each pull reads one change", async () => {
		await moveThroughMiddle();
		for (let pass = 0; pass < 2; pass++) expect(await pull(1)).toMatchObject({ ok: true });
		expect(copies(OTHER)).toEqual([{ scope_id: LAST, active: 1 }]);
	});

	it("frees a store whose read position an earlier version held before the move", async () => {
		await moveThroughMiddle();
		// That version applied what came after the move, and kept its position.
		const [, ...later] = sentInLast();
		expect(applyFromAuthor(later).errors).toEqual([]);
		write("memory:waiting", LAST);
		const before = row(MOVED);

		expect(await pull(2)).toMatchObject({ ok: true });
		expect(listed()).toEqual(MOVE_LISTED);
		expect(readPosition()).toBe(position(later.at(-1) as ReplicationOp));
		await pull(2);
		expect(copies("memory:waiting")).toEqual([{ scope_id: LAST, active: 1 }]);
		expect(row(MOVED)).toBe(before);
	});

	it("stores nothing when such a store already read the move out of the Space", async () => {
		const memoryId = await moveThroughMiddle();
		sentEarlier = sentInLast().slice(0, 1);
		move(memoryId, LAST, AWAY);
		expect(applyFromAuthor(sentInLast()).errors).toEqual([]);
		const before = row(MOVED);

		expect(await pull()).toMatchObject({ ok: true });
		expect(row(MOVED)).toBe(before);
		expect(listed()).toEqual(MOVE_LISTED);
		expect(readPosition()).toBe(lastSent());
	});

	it("arrives with the author's next edit", async () => {
		const memoryId = await moveThroughMiddle();
		await pull();
		const now = nextTime();
		author
			.prepare(
				"UPDATE memory_items SET title = 'edited', updated_at = ?, rev = rev + 1 WHERE id = ?",
			)
			.run(now, memoryId);
		recordReplicationOp(author, { memoryId, opType: "upsert", deviceId: AUTHOR, createdAt: now });
		await pull();
		expect(copies(MOVED)).toEqual([{ scope_id: LAST, active: 1 }]);
		expect(JSON.parse(row(MOVED))).toMatchObject([{ title: "edited" }]);
		expect(listed()).toEqual([]);
	});

	it("arrives with the plain copy the author's daemon sends, which ends the entry", async () => {
		await moveThroughMiddle();
		await pull();
		expect(listed()).toEqual(MOVE_LISTED);
		expect(backfillReplicationOps(author)).toBe(1);
		await pull();
		// The plain copy takes over the removed one, so there is still one row.
		expect(copies(MOVED)).toEqual([{ scope_id: LAST, active: 1 }]);
		expect(listed()).toEqual([]);
	});

	it("arrives with the plain copy after the moves were read in the wrong order", async () => {
		for (const db of [local, author]) {
			db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status,
				membership_epoch, updated_at) VALUES (?, ?, 'member', 'active', 1, ?)`).run(
				...[MIDDLE, LOCAL, START],
			);
			await refreshTestScopeRows(db);
		}
		const entries = local.prepare("SELECT reason FROM unapplied_changes").pluck();
		const memoryId = write(MOVED, FIRST);
		await pull();
		move(memoryId, FIRST, MIDDLE);
		// On its way when the author moves the memory again, and read after that second move.
		const onItsWay = sentHere().slice(1);
		move(memoryId, MIDDLE, LAST);
		applyFromAuthor(sentInLast(), LAST);
		applyFromAuthor([...onItsWay, ...sentHere().filter((op) => op.scope_id === MIDDLE)]);
		expect(copies(MOVED)).toEqual([{ scope_id: MIDDLE, active: 0 }]);
		expect(entries.all()).toEqual(["unclear_move"]);

		expect(backfillReplicationOps(author)).toBe(1);
		expect(applyFromAuthor(sentInLast().slice(1), LAST)).toMatchObject({ applied: 1, errors: [] });
		expect(copies(MOVED)).toEqual([
			{ scope_id: MIDDLE, active: 0 },
			{ scope_id: LAST, active: 1 },
		]);
		expect(entries.all()).toEqual([]);
	});

	it.each([
		["fit in one pull", 6],
		["don't fit in one pull", 4],
	])("gets every memory when the moves and those plain copies %s", async (_, limit) => {
		const keys = [1, 2, 3].map((n) => `memory:moved-${n}`);
		const memoryIds = keys.map((key) => write(key, FIRST));
		await pull();
		for (const memoryId of memoryIds) move(memoryId, FIRST, MIDDLE);
		await pull();
		for (const memoryId of memoryIds) move(memoryId, MIDDLE, LAST);
		expect(backfillReplicationOps(author)).toBe(3);

		expect(await pull(limit)).toMatchObject({ ok: true });
		expect(listed()).toHaveLength(limit === 6 ? 0 : 2);
		expect(await pull(limit)).toMatchObject({ ok: true });
		for (const key of keys) expect(copies(key)).toEqual([{ scope_id: LAST, active: 1 }]);
		expect(listed()).toEqual([]);
	});
});

/** A refresh no longer lists this device in FIRST, which leaves its membership row revoked. */
async function leaveFirstSpace(): Promise<void> {
	for (const db of [local, author]) {
		db.prepare("DELETE FROM scope_memberships WHERE scope_id = ? AND device_id = ?").run(
			FIRST,
			LOCAL,
		);
		await refreshTestScopeRows(db);
		db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch,
			updated_at) VALUES (?, ?, 'member', 'revoked', 1, ?)`).run(FIRST, LOCAL, START);
	}
}

describe("a memory that then moves back to the first Space", () => {
	it("keeps the live copy when the memory is back in its first Space", async () => {
		const memoryId = await moveThroughMiddle();
		sentEarlier = sentInLast().slice(0, 1);
		move(memoryId, LAST, FIRST);

		expect(await pull()).toMatchObject({ ok: true });
		expect(JSON.parse(row(MOVED))).toMatchObject([{ scope_id: FIRST, active: 1, rev: 4 }]);
		expect(listed()).toEqual([]);
		expect(recorded()).toContain(sentEarlier[0]?.op_id);
		expect(readPosition()).toBe(position(sentInLast().at(-1) as ReplicationOp));
	});

	it("does not bring back an older move when the device then leaves the first Space", async () => {
		const memoryId = await moveThroughMiddle();
		sentEarlier = sentInLast().slice(0, 1);
		move(memoryId, LAST, FIRST);
		await pull();
		await leaveFirstSpace();
		// Its copy goes with the Space. The memory is no longer in LAST, so nothing is stored there.
		for (let pass = 0; pass < 2; pass++) await pull();
		expect(copies(MOVED)).toEqual([]);
		expect(copies(OTHER)).toEqual([{ scope_id: LAST, active: 1 }]);
	});
});

describe("a move older than a version that another device wrote", () => {
	const EDITOR = "through-editor";

	/** The first change of the memory again, as a later edit with this writer and metadata. */
	function editInFirst(writer: string, metadata: Record<string, unknown>): void {
		const [first] = sentHere();
		const at = nextTime();
		const payload = JSON.parse(first?.payload_json ?? "{}");
		const edit = {
			...(first as ReplicationOp),
			op_id: `edit-by-${writer}`,
			device_id: writer,
			clock_device_id: writer,
			clock_rev: 9,
			clock_updated_at: at,
			created_at: at,
			payload_json: JSON.stringify({ ...payload, title: "edited", metadata_json: metadata }),
		};
		// The person confirmed both devices as their own, so one may change what the other wrote.
		const person = { db: local, actorId: "local:person" };
		confirmedOwnSender(person, AUTHOR);
		const sender = confirmedOwnSender(person, writer);
		const result = applyReplicationOps(local, [edit], LOCAL, undefined, sender);
		expect(result).toMatchObject({ applied: 1, errors: [] });
	}

	it("is listed, and still counted when the copy goes with the first Space", async () => {
		const memoryId = write(MOVED, FIRST);
		await pull();
		editInFirst(EDITOR, { clock_device_id: EDITOR });
		const before = row(MOVED);
		move(memoryId, FIRST, MIDDLE);
		move(memoryId, MIDDLE, LAST);
		write(OTHER, LAST);
		backfillReplicationOps(author);

		expect(await pull()).toMatchObject({ ok: true });
		expect(row(MOVED)).toBe(before);
		expect(copies(OTHER)).toEqual([{ scope_id: LAST, active: 1 }]);
		expect(listed()).toEqual(MOVE_LISTED);
		expect(readPosition()).toBe(lastSent());

		await leaveFirstSpace();
		await pull();
		expect(copies(MOVED)).toEqual([]);
		// The entry involved FIRST, so it is now one of the changes in Spaces this device can't see.
		expect(hiddenCount()).toBe(1);

		const now = nextTime();
		author
			.prepare("UPDATE memory_items SET updated_at = ?, rev = 10 WHERE id = ?")
			.run(now, memoryId);
		const late = "2026-12-31T00:00:00.000Z";
		recordReplicationOp(author, { memoryId, opType: "upsert", deviceId: AUTHOR, createdAt: late });
		await pull();
		expect(copies(MOVED)).toEqual([{ scope_id: LAST, active: 1 }]);
		expect(local.prepare("SELECT * FROM unapplied_changes").all()).toEqual([]);
	});

	it.each([
		["the author", { clock_device_id: AUTHOR }],
		["another device", { clock_device_id: EDITOR }],
		["this device", { clock_device_id: LOCAL }],
		["nobody", {}],
		["something that isn't a name", { clock_device_id: 7 }],
	])("changes no copy when the stored metadata names %s as the writer", async (_, metadata) => {
		const memoryId = write(MOVED, FIRST);
		await pull();
		editInFirst(AUTHOR, metadata);
		// Whatever the arriving metadata said is what a reader finds, even where apply corrects it.
		local
			.prepare("UPDATE memory_items SET metadata_json = ? WHERE import_key = ?")
			.run(JSON.stringify(metadata), MOVED);
		const before = row(MOVED);
		move(memoryId, FIRST, MIDDLE);
		move(memoryId, MIDDLE, LAST);
		expect(await pull()).toMatchObject({ ok: true });
		expect(row(MOVED)).toBe(before);
		const named = "clock_device_id" in metadata && metadata.clock_device_id === AUTHOR;
		expect(listed()).toEqual(named ? [] : MOVE_LISTED);
	});
});

describe("a snapshot of the last Space", () => {
	it.each([mergeBootstrapSnapshot, applyBootstrapSnapshot])(
		"brings the memory and ends the entry through $name",
		async (applySnapshot) => {
			await moveThroughMiddle();
			await pull();
			expect(listed()).toEqual(MOVE_LISTED);
			applySnapshot(local, AUTHOR, snapshotOfLast(), LAST_RESET, undefined, fromAuthorSnapshot());
			expect(copies(MOVED)).toContainEqual({ scope_id: LAST, active: 1 });
			expect(listed()).toEqual([]);
			expect(copies(OTHER)).toEqual([{ scope_id: LAST, active: 1 }]);
		},
	);
});

describe("a move whose memory has only a removed copy here", () => {
	const setCopy = (changes: { rev: number; by: string }) =>
		local
			.prepare(`UPDATE memory_items SET active = 0, deleted_at = ?, updated_at = ?, rev = ?,
				metadata_json = json_set(metadata_json, '$.clock_device_id', ?) WHERE import_key = ?`)
			.run(nextTime(), nextTime(), changes.rev, changes.by, MOVED);

	it.each([
		["the author deleted", () => setCopy({ rev: 2, by: AUTHOR })],
		["this person forgot", () => setCopy({ rev: 2, by: LOCAL })],
		[
			"this person removed from this device",
			() => {
				setCopy({ rev: 1, by: AUTHOR });
				const id = local.prepare("SELECT id FROM memory_items WHERE import_key = ?").pluck();
				local.transaction(() => recordCopyRemovedHere(local, id.get(MOVED) as number))();
			},
		],
	])("leaves a copy that %s as it is, and lists the move", async (_, remove) => {
		const memoryId = write(MOVED, FIRST);
		await pull();
		remove();
		const before = row(MOVED);
		const provenance = () => local.prepare("SELECT * FROM replication_op_copies").all();
		const kept = provenance();
		// This device is never sent the move out of FIRST, so nothing else changes the copy.
		author
			.prepare("UPDATE memory_items SET scope_id = ?, rev = 5 WHERE id = ?")
			.run(MIDDLE, memoryId);
		move(memoryId, MIDDLE, LAST);

		expect(await pull()).toMatchObject({ ok: true });
		expect(row(MOVED)).toBe(before);
		expect(provenance()).toEqual(kept);
		expect(listed()).toEqual(MOVE_LISTED);
	});

	it("records a move older than the removal and does not list it", async () => {
		await moveThroughMiddle();
		setCopy({ rev: 9, by: AUTHOR });
		const before = row(MOVED);
		expect(await pull()).toMatchObject({ ok: true });
		expect(row(MOVED)).toBe(before);
		expect(listed()).toEqual([]);
		expect(recorded()).toContain(sentHere().find((op) => op.scope_id === LAST)?.op_id);
		expect(readPosition()).toBe(lastSent());
	});
});

describe("a move read while this device still has the memory live in its first Space", () => {
	/** The author moved the memory twice, and this device has yet to read the move out of FIRST. */
	async function readLastFirst(): Promise<void> {
		const memoryId = write(MOVED, FIRST);
		await pull();
		write("memory:ahead-in-first", FIRST);
		move(memoryId, FIRST, MIDDLE);
		move(memoryId, MIDDLE, LAST);
		write(OTHER, LAST);
	}

	it("lists the move, leaves the copy as it is and reads on", async () => {
		await readLastFirst();
		const before = row(MOVED);
		// One change per Space: the unrelated memory in FIRST, and the move in LAST.
		expect(await pull(1)).toMatchObject({ ok: true });
		expect(row(MOVED)).toBe(before);
		expect(listed()).toEqual(MOVE_LISTED);
		expect(readPosition()).toBe(position(sent(MOVE)[0] as ReplicationOp));

		// The move out of FIRST ends the old copy, and later memories in LAST arrive.
		expect(await pull(1)).toMatchObject({ ok: true });
		expect(copies(MOVED)).toEqual([{ scope_id: FIRST, active: 0 }]);
		expect(copies(OTHER)).toEqual([{ scope_id: LAST, active: 1 }]);
		expect(listed()).toEqual(MOVE_LISTED);
	});

	it("files the memory with the author's plain copy before it reads the move out of FIRST", async () => {
		await readLastFirst();
		backfillReplicationOps(author);
		const inLast = sentInLast().filter((op) => op.entity_id === MOVED);
		for (const op of inLast) applyReplicationOps(local, [op], LOCAL, undefined, fromAuthor());
		expect(copies(MOVED)).toEqual([{ scope_id: LAST, active: 1 }]);
		expect(listed()).toEqual([]);

		await pull();
		expect(copies(MOVED)).toEqual([{ scope_id: LAST, active: 1 }]);
		expect(readPosition()).toBe(lastSent());
	});

	it("receives the memory as before when it knows that it left FIRST", async () => {
		await readLastFirst();
		await leaveFirstSpace();
		await pull();
		expect(copies(MOVED)).toEqual([{ scope_id: LAST, active: 1 }]);
		expect(readPosition()).toBe(lastSent());
		expect(entries()).toBe(0);
	});

	it("is missing the memory until the plain copy when it learns later that it left FIRST", async () => {
		await readLastFirst();
		await pull(1);
		await leaveFirstSpace();
		await pull();
		expect(copies(MOVED)).toEqual([]);
		expect(copies(OTHER)).toEqual([{ scope_id: LAST, active: 1 }]);
		// The entry involved FIRST, so it is one of the changes in Spaces this device can't see.
		expect(hiddenCount()).toBe(1);

		backfillReplicationOps(author);
		await pull();
		expect(copies(MOVED)).toEqual([{ scope_id: LAST, active: 1 }]);
		expect(entries()).toBe(0);
	});
});

const entries = () =>
	local.prepare("SELECT COUNT(*) FROM unapplied_changes").pluck().get() as number;
const fromAuthor = () => ({ ...pairedSender(local, AUTHOR), unappliedStream: LAST });
const [MOVE, COPY] = ["reassign_scope", "upsert"];
const sent = (opType: string) =>
	sentHere().filter(
		(op) => op.entity_id === MOVED && op.scope_id === LAST && op.op_type === opType,
	);

describe("the entry of a move that was not applied", () => {
	it.each([
		["a reason that this version doesn't know", "reason = 'from_a_later_version'"],
		["another Space", `stream = '${FIRST}'`],
		["no Space", "stream = ''"],
		["another device", "peer_device_id = 'another-device'"],
		["another memory", "key_token = 'another-key'"],
		["a later version", "version = 99"],
		["a move out of the Space", "kind = 'move_old'"],
		["a deletion", "kind = 'deletion'"],
		["a change marked as seen", "dismissed_at = first_seen_at"],
	])("stays when it is for %s", async (_, change) => {
		await moveThroughMiddle();
		await pull();
		local.prepare(`UPDATE unapplied_changes SET ${change}`).run();
		backfillReplicationOps(author);
		await pull();
		expect(copies(MOVED)).toEqual([{ scope_id: LAST, active: 1 }]);
		expect(entries()).toBe(1);
	});

	/** Gives the entry the plain copy's own revision, and another part of the version. */
	it.each([
		["a later time", "changed_at = '2026-12-31T00:00:00.000Z'"],
		["an earlier time", "changed_at = '2026-12-01T00:00:00.000Z'"],
		["another writer", "writer_token = 'another-writer'"],
		["no readable time", "changed_at = NULL"],
	])("stays when it is for the same revision with %s", async (_, change) => {
		await moveThroughMiddle();
		await pull();
		local.prepare(`UPDATE unapplied_changes SET ${change}`).run();
		backfillReplicationOps(author);
		await pull();
		expect(copies(MOVED)).toEqual([{ scope_id: LAST, active: 1 }]);
		expect(entries()).toBe(1);
	});

	it("stays when the change was written to another Space, whatever copy is in that one", async () => {
		await moveThroughMiddle();
		await pull();
		// A copy of the same version is already live in LAST, but no change from the author put it there.
		local
			.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
				import_key, rev, active, visibility, scope_id, origin_device_id, metadata_json)
				SELECT session_id, kind, title, body_text, created_at, ?, import_key, ?, 1, visibility, ?,
				origin_device_id, metadata_json FROM memory_items WHERE import_key = ?`)
			.run(sent(MOVE)[0]?.clock_updated_at, sent(MOVE)[0]?.clock_rev, LAST, MOVED);
		endArrivedMove(local, { peerDeviceId: AUTHOR, scopeId: FIRST }, sent(MOVE)[0] as ReplicationOp);
		expect(entries()).toBe(1);
		// Nor does one count that is live only in another Space.
		const place = local.prepare("UPDATE memory_items SET scope_id = ? WHERE active = 1");
		place.run(FIRST);
		endArrivedMove(local, { peerDeviceId: AUTHOR, scopeId: LAST }, sent(MOVE)[0] as ReplicationOp);
		expect(entries()).toBe(1);
		place.run(LAST);
		endArrivedMove(local, { peerDeviceId: AUTHOR, scopeId: LAST }, sent(MOVE)[0] as ReplicationOp);
		expect(entries()).toBe(0);
	});
});

describe("what doesn't count as the memory arriving", () => {
	it("keeps the entry when the stored copy isn't live, or when neither time can be read", async () => {
		await moveThroughMiddle();
		await pull();
		const arrived = sent(MOVE)[0] as ReplicationOp;
		const end = (item: ReplicationOp) =>
			endArrivedMove(local, { peerDeviceId: AUTHOR, scopeId: LAST }, item);
		const store = local.prepare(
			"UPDATE memory_items SET scope_id = ?, rev = ?, active = ?, deleted_at = NULL, updated_at = ?",
		);
		store.run(LAST, arrived.clock_rev, 0, arrived.clock_updated_at);
		end(arrived);
		expect(entries()).toBe(1);

		store.run(LAST, arrived.clock_rev, 1, "unreadable");
		local.prepare("UPDATE unapplied_changes SET changed_at = NULL").run();
		end({ ...arrived, clock_updated_at: "unreadable" });
		expect(entries()).toBe(1);
	});

	it("keeps the entry when a snapshot brings a deletion beside a private copy of that version", async () => {
		const memoryId = await moveThroughMiddle();
		await pull();
		const now = nextTime();
		author
			.prepare(`UPDATE memory_items SET active = 0, deleted_at = ?, updated_at = ?, rev = rev + 1
				WHERE id = ?`)
			.run(now, now, memoryId);
		local
			.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
				import_key, rev, active, visibility, scope_id, origin_device_id, metadata_json)
				SELECT session_id, kind, title, body_text, created_at, ?, import_key, 4, 1, 'private', ?,
				origin_device_id, metadata_json FROM memory_items WHERE import_key = ?`)
			.run(now, LAST, MOVED);
		applyBootstrapSnapshot(
			local,
			AUTHOR,
			snapshotOfLast(),
			LAST_RESET,
			undefined,
			fromAuthorSnapshot(),
		);
		expect(copies(MOVED)).toContainEqual({ scope_id: LAST, active: 1 });
		expect(copies(MOVED)).toContainEqual({ scope_id: LAST, active: 0 });
		expect(entries()).toBe(1);
	});

	it("stays when the plain copy is older than the stored removal", async () => {
		await moveThroughMiddle();
		await pull();
		local.prepare("UPDATE memory_items SET rev = 9 WHERE import_key = ?").run(MOVED);
		backfillReplicationOps(author);
		await pull();
		expect(copies(MOVED)).toEqual([{ scope_id: FIRST, active: 0 }]);
		expect(listed()).toEqual(MOVE_LISTED);
	});

	it("is still written when the change that would end it is rolled back", async () => {
		await moveThroughMiddle();
		backfillReplicationOps(author);
		recordingUnapplied(local, () => {
			applyReplicationOps(local, sent(MOVE), LOCAL, undefined, fromAuthor());
			const failing = local.transaction(() => {
				const { applied } = applyReplicationOps(local, sent(COPY), LOCAL, undefined, fromAuthor());
				expect(applied).toBe(1);
				throw new Error("rolled back");
			});
			expect(() => recordingUnapplied(local, () => failing.immediate())).toThrow("rolled back");
		});
		expect(copies(MOVED)).toEqual([{ scope_id: FIRST, active: 0 }]);
		expect(listed()).toEqual(MOVE_LISTED);
	});
});

describe("a listed move of a memory that its author then deletes", () => {
	const deleteInLast = (memoryId: number) => {
		const now = nextTime();
		author
			.prepare(`UPDATE memory_items SET active = 0, deleted_at = ?, updated_at = ?, rev = rev + 1
				WHERE id = ?`)
			.run(now, now, memoryId);
		recordReplicationOp(author, { memoryId, opType: "delete", deviceId: AUTHOR, createdAt: now });
	};

	it("is no longer listed once the author's deletion was applied", async () => {
		const memoryId = await moveThroughMiddle();
		await pull();
		expect(listed()).toEqual(MOVE_LISTED);
		deleteInLast(memoryId);
		await pull();
		expect(copies(MOVED)).toEqual([{ scope_id: LAST, active: 0 }]);
		expect(listed()).toEqual([]);
	});

	it.each([
		["merged", mergeBootstrapSnapshot],
		["replacing", applyBootstrapSnapshot],
	])("is no longer listed once a %s snapshot brought the deletion", async (_how, apply) => {
		const memoryId = await moveThroughMiddle();
		await pull();
		deleteInLast(memoryId);
		apply(local, AUTHOR, snapshotOfLast(), LAST_RESET, undefined, fromAuthorSnapshot());
		expect(listed()).toEqual([]);
	});

	it("stays listed when a later edit by another device keeps the memory here", async () => {
		const memoryId = write(MOVED, FIRST);
		await pull();
		local
			.prepare(`UPDATE memory_items SET rev = 9,
				metadata_json = json_set(metadata_json, '$.clock_device_id', 'another-device')`)
			.run();
		author.prepare("UPDATE memory_items SET scope_id = ? WHERE id = ?").run(MIDDLE, memoryId);
		move(memoryId, MIDDLE, LAST);
		await pull();
		expect(listed()).toEqual(MOVE_LISTED);
		const before = row(MOVED);
		deleteInLast(memoryId);
		await pull();
		expect(row(MOVED)).toBe(before);
		expect(listed()).toEqual(MOVE_LISTED);
	});
});
