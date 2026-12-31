import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COORDINATOR_FREE_CURSOR_SCOPE } from "./coordinator-free-lane.js";
import { ensureAdditiveSchemaCompatibility } from "./db.js";
import { countDeletedCopies, countDeviceAnswer, countProjectResume } from "./device-answers.js";
import { mustStartOverWithEveryPeer, startExchange } from "./exchange-log.js";
import {
	type ExchangeStream,
	openExchangeStream,
	readOlderPositionForPeer,
	saveExchangeProgress,
	spaceStream,
} from "./exchange-positions.js";
import { readPairingInstanceId } from "./pairing-instance.js";
import { removePairingState } from "./pairing-removal.js";
import { resumeProjectScopeSync } from "./project-scope-resume.js";
import { readAgainAfterAnswer } from "./read-again-after-answer.js";
import { recordRefusedChanges } from "./refused-memory-text.js";
import { deleteOrphanReplicationCursorsOnce } from "./replication-cursor-orphan-cleanup.js";
import { applyBootstrapSnapshot } from "./sync-bootstrap.js";
import {
	clearReplicationCursorLastApplied,
	DEFAULT_SYNC_SCOPE_ID,
	getReplicationCursor,
	getSyncResetState,
	reconcileStalePeerReceivedRows,
	setReplicationCursor,
	setSyncResetState,
} from "./sync-replication.js";
import { initTestSchemaWithPeers, insertTestSession, pairedSnapshotSender } from "./test-utils.js";

vi.mock("./memory-author-switch.js", () => ({ MEMORY_AUTHOR_CHECK_ENABLED: true }));

const LOCAL = "device-local";
/** Synced through the exchange. */
const GROUP = "device-group";
/** Synced without it, as a pair without a coordinator is. */
const MANUAL = "device-manual";
const SPACE = "space-a";
const OTHER_SPACE = "space-b";
const NOW = "2026-12-02T00:00:00.000Z";
const CURSOR = "2026-12-01T00:00:00.000Z|op";

let db: InstanceType<typeof Database>;

beforeEach(() => {
	db = new Database(":memory:");
	initTestSchemaWithPeers(db, [GROUP, MANUAL]);
});
afterEach(() => db.close());

function open(peerDeviceId: string, stream: ExchangeStream) {
	const pairingInstanceId = readPairingInstanceId(db, peerDeviceId) ?? "";
	const writer = { writerLogId: "log", acceptFilterHash: "filter" };
	const opened = openExchangeStream(db, { peerDeviceId, stream, pairingInstanceId }, writer);
	const { attempt, savedPages } = opened;
	return { opened, reading: { peerDeviceId, stream, pairingInstanceId, attempt, savedPages } };
}

/** Starts the exchange and gives each of these streams a position. */
function readWithExchange(...streams: [string, ExchangeStream][]) {
	startExchange(db);
	for (const [peer, stream] of streams) {
		const { reading } = open(peer, stream);
		db.transaction(() => saveExchangeProgress(db, reading, { position: "sealed" })).immediate();
	}
	return () => streams.map(([peer, stream]) => open(peer, stream).opened.position);
}

const receivedCopy = (scopeId: string) =>
	db
		.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
			import_key, rev, active, metadata_json, origin_device_id, scope_id, visibility)
			VALUES (?, 'discovery', 'Received', 'Body', ?, ?, ?, 1, 1, '{}', ?, ?, 'shared')`)
		.run(insertTestSession(db), NOW, NOW, `key-${scopeId}`, GROUP, scopeId);

/** A snapshot from the manual pair that replaces the Space with nothing. */
const replaceSpace = (scopeId: string, baseline: string | null = null) =>
	applyBootstrapSnapshot(
		db,
		MANUAL,
		[],
		{
			reset_required: true,
			reason: "initial_bootstrap",
			scope_id: scopeId,
			generation: 1,
			snapshot_id: "snapshot",
			baseline_cursor: baseline,
			retained_floor_cursor: null,
		},
		undefined,
		pairedSnapshotSender(db, LOCAL, MANUAL),
	);

const refusedFrom = (peerDeviceId: string, scopeId: string) =>
	db.transaction(() => {
		db.prepare(`INSERT OR IGNORE INTO replication_scopes(scope_id, label, kind, authority_type,
			membership_epoch, status, created_at, updated_at)
			VALUES (?, 'A', 'team', 'coordinator', 1, 'active', ?, ?)`).run(scopeId, NOW, NOW);
		const change = {
			scope_id: scopeId,
			entity_id: "entity",
			clock_rev: 1,
			clock_updated_at: NOW,
			clock_device_id: peerDeviceId,
		};
		recordRefusedChanges(db, peerDeviceId, [{ change, reason: "writer_unconfirmed" as never }]);
	})();

/** A Space of which this device is no longer a member, with a copy from there. */
function loseSpace(scopeId: string): void {
	db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type,
		membership_epoch, status, created_at, updated_at)
		VALUES (?, 'A', 'team', 'coordinator', 3, 'active', ?, ?)`).run(scopeId, NOW, NOW);
	db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch,
		updated_at) VALUES (?, ?, 'member', 'revoked', 3, ?)`).run(scopeId, LOCAL, NOW);
	receivedCopy(scopeId);
}

const answerAbout = (deviceId: string) =>
	db.transaction(() =>
		readAgainAfterAnswer(db, { kind: "approve_key", deviceId }, "actor-local"),
	)();

const unpair = (deviceId: string) =>
	removePairingState(db, { reason: "disconnect", localDeviceId: LOCAL, deviceIds: [deviceId] });

/** Run before the exchange starts, so that only the write itself is judged. */
const legacyPosition = () =>
	db
		.prepare(`INSERT INTO replication_cursors (peer_device_id, last_applied_cursor, updated_at)
			VALUES (?, ?, ?)`)
		.run(MANUAL, CURSOR, NOW);
const legacyResetState = () =>
	db
		.prepare(`INSERT INTO sync_reset_state (id, generation, snapshot_id, updated_at)
			VALUES (1, 1, 'snapshot', ?)`)
		.run(NOW);
const positionRows = () => db.prepare("SELECT COUNT(*) FROM replication_cursors_v2").pluck().get();
const resetRows = () => db.prepare("SELECT COUNT(*) FROM sync_reset_state_v2").pluck().get();

interface OwnWrite {
	before?: () => unknown;
	write: () => unknown;
}

describe("this codemem's writes to what earlier releases use", () => {
	const writes: Record<string, OwnWrite> = {
		"stores a position": {
			write: () => setReplicationCursor(db, MANUAL, { lastApplied: CURSOR }, SPACE),
		},
		"stores a position in the default stream": {
			write: () => setReplicationCursor(db, MANUAL, { lastApplied: CURSOR }),
		},
		"clears a position": {
			before: () => setReplicationCursor(db, MANUAL, { lastApplied: CURSOR }, SPACE),
			write: () => clearReplicationCursorLastApplied(db, MANUAL, SPACE),
		},
		"copies a position from the oldest table when it reads it": {
			before: legacyPosition,
			write: () => expect(getReplicationCursor(db, MANUAL)[0]).toBe(CURSOR),
		},
		"copies a position from the oldest table when it opens the store": {
			before: legacyPosition,
			write: () => {
				ensureAdditiveSchemaCompatibility(db);
				expect(positionRows()).toBe(1);
			},
		},
		"copies the end of its log from the oldest table when it reads it": {
			before: legacyResetState,
			write: () => expect(getSyncResetState(db).snapshot_id).toBe("snapshot"),
		},
		"copies the end of its log from the oldest table when it opens the store": {
			before: legacyResetState,
			write: () => {
				ensureAdditiveSchemaCompatibility(db);
				expect(resetRows()).toBe(1);
			},
		},
		"starts the log of a Space": { write: () => getSyncResetState(db, SPACE) },
		"moves the end of its log": {
			write: () => setSyncResetState(db, { retained_floor_cursor: CURSOR }, SPACE),
		},
		"counts an answer about a device": { write: () => countDeviceAnswer(db, "approve_key") },
		"counts a resumed Project": { write: () => countProjectResume(db) },
		"counts deleted copies": { write: () => countDeletedCopies(db) },
		unpairs: {
			before: () => setReplicationCursor(db, MANUAL, { lastApplied: CURSOR }, SPACE),
			write: () => unpair(MANUAL),
		},
		"cleans up after devices that aren't paired": {
			before: () => {
				setReplicationCursor(db, MANUAL, { lastApplied: CURSOR }, SPACE);
				db.prepare("DELETE FROM sync_peers WHERE peer_device_id = ?").run(MANUAL);
			},
			write: () => expect(deleteOrphanReplicationCursorsOnce(db)?.replicationCursorsV2).toBe(1),
		},
		"replaces a Space with a snapshot": {
			before: () => receivedCopy(SPACE),
			write: () => replaceSpace(SPACE),
		},
		"replaces a Space with a snapshot that has a position": {
			before: () => setReplicationCursor(db, MANUAL, { lastAcked: CURSOR }, SPACE),
			write: () => replaceSpace(SPACE, CURSOR),
		},
		"clears the positions of a lost Space": {
			before: () => {
				setReplicationCursor(db, MANUAL, { lastApplied: CURSOR }, SPACE);
				loseSpace(SPACE);
			},
			write: () => {
				reconcileStalePeerReceivedRows(db, { localDeviceId: LOCAL, peerDeviceId: GROUP });
				expect(getReplicationCursor(db, MANUAL, SPACE)[0]).toBeNull();
			},
		},
		"reads a pair without a coordinator again after an answer": {
			before: () =>
				setReplicationCursor(db, MANUAL, { lastApplied: CURSOR }, COORDINATOR_FREE_CURSOR_SCOPE),
			write: () => {
				refusedFrom(MANUAL, DEFAULT_SYNC_SCOPE_ID);
				answerAbout(MANUAL);
				expect(getReplicationCursor(db, MANUAL, COORDINATOR_FREE_CURSOR_SCOPE)[0]).toBeNull();
			},
		},
	};

	it.each(Object.entries(writes))("isn't taken for an earlier one when it %s", (_name, own) => {
		own.before?.();
		startExchange(db);

		own.write();

		expect(mustStartOverWithEveryPeer(db)).toBe(false);
	});

	it("lets the first exchange go on where the passes before it stopped", () => {
		setReplicationCursor(db, GROUP, { lastApplied: CURSOR }, SPACE);
		startExchange(db);

		expect(open(GROUP, spaceStream(SPACE)).opened.olderCursor).toBe(CURSOR);
	});

	it("leaves a group pair's position through a manual pair, an answer and an unpairing", () => {
		const positions = readWithExchange([GROUP, spaceStream(SPACE)], [GROUP, "notices"]);

		setReplicationCursor(db, MANUAL, { lastApplied: CURSOR, lastAcked: CURSOR });
		setReplicationCursor(db, MANUAL, { lastApplied: CURSOR }, OTHER_SPACE);
		setSyncResetState(db, { retained_floor_cursor: CURSOR }, SPACE);
		refusedFrom(MANUAL, OTHER_SPACE);
		answerAbout(MANUAL);
		unpair(MANUAL);

		expect(mustStartOverWithEveryPeer(db)).toBe(false);
		expect(positions()).toEqual(["sealed", "sealed"]);
	});
});

describe("where an earlier position is cleared, the exchange's is too", () => {
	const streams = () =>
		readWithExchange(
			[GROUP, spaceStream(SPACE)],
			[GROUP, spaceStream(OTHER_SPACE)],
			[GROUP, "notices"],
			[MANUAL, spaceStream(SPACE)],
		);

	it("forgets one peer's Space after that peer reset it", () => {
		const positions = streams();

		clearReplicationCursorLastApplied(db, GROUP, SPACE);

		expect(positions()).toEqual([null, "sealed", "sealed", "sealed"]);
	});

	it("forgets the notices with the default stream that carried them", () => {
		const positions = streams();

		clearReplicationCursorLastApplied(db, GROUP, DEFAULT_SYNC_SCOPE_ID);

		expect(positions()).toEqual(["sealed", "sealed", null, "sealed"]);
	});

	it("forgets nothing for a reset that arrives after a new pairing", () => {
		const positions = streams();

		clearReplicationCursorLastApplied(db, GROUP, SPACE, "an-earlier-pairing");

		expect(positions()).toEqual(["sealed", "sealed", "sealed", "sealed"]);
	});

	it("forgets a Space for every peer when a snapshot from one replaces its copies", () => {
		receivedCopy(SPACE);
		const positions = streams();

		replaceSpace(SPACE);

		expect(positions()).toEqual([null, "sealed", "sealed", null]);
	});

	it.each([
		["had already run", true],
		["had not run yet", false],
	])(
		"doesn't go on at an earlier position past replaced copies, when the exchange %s",
		(_, ran) => {
			setReplicationCursor(db, GROUP, { lastApplied: CURSOR }, SPACE);
			setReplicationCursor(db, GROUP, { lastApplied: CURSOR }, OTHER_SPACE);
			receivedCopy(SPACE);
			if (ran) startExchange(db);

			replaceSpace(SPACE);
			startExchange(db);

			const stream = spaceStream(SPACE);
			const pairingInstanceId = readPairingInstanceId(db, GROUP) ?? "";
			const asked = { peerDeviceId: GROUP, stream, pairingInstanceId };
			expect(readOlderPositionForPeer(db, asked)).toBeNull();
			expect(open(GROUP, stream).opened).toMatchObject({ position: null, olderCursor: null });
			expect(open(GROUP, spaceStream(OTHER_SPACE)).opened.olderCursor).toBe(CURSOR);
			// Today's sync goes on as before.
			expect(getReplicationCursor(db, GROUP, SPACE)[0]).toBe(CURSOR);
		},
	);

	it("reads a resumed Project again from a peer that only the exchange has read", () => {
		db.prepare(`INSERT INTO project_scope_withdrawals(scope_id, canonical_project_identity, group_id,
			withdrawn_at) VALUES (?, 'git:atlas', 'group-a', ?)`).run(SPACE, NOW);
		const positions = streams();

		const resumed = resumeProjectScopeSync(db, { scopeId: SPACE, deviceId: LOCAL, now: NOW });

		expect(resumed.resumed).toBe(true);
		expect(mustStartOverWithEveryPeer(db)).toBe(false);
		expect(positions()).toEqual([null, "sealed", "sealed", null]);
	});

	it("reads refused content again from a peer that only the exchange has read", () => {
		const positions = streams();
		refusedFrom(GROUP, SPACE);

		answerAbout(GROUP);

		expect(mustStartOverWithEveryPeer(db)).toBe(false);
		expect(positions()).toEqual([null, "sealed", "sealed", "sealed"]);
	});
});
