import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { countProjectResume, readDeviceAnswers } from "./device-answers.js";
import {
	asExchangeWrite,
	mustStartOverWithEveryPeer,
	readExchangeLog,
	startExchange,
} from "./exchange-log.js";
import {
	ExchangePositionRefusedError,
	type ExchangeProgress,
	type ExchangeReading,
	type ExchangeStream,
	forgetExchangePositions,
	openExchangeStream,
	saveExchangeProgress,
	spaceStream,
	startOverWithEveryPeer,
} from "./exchange-positions.js";
import { addExchangeSchema } from "./exchange-schema.js";
import { readPairingInstanceId } from "./pairing-instance.js";
import { removePairingState } from "./pairing-removal.js";
import { upsertCachedScopeMemberships } from "./scope-membership-cache.js";
import { applyBootstrapSnapshot } from "./sync-bootstrap.js";
import { reconcileStalePeerReceivedRows } from "./sync-replication.js";
import {
	initTestSchemaWithPeers,
	insertTestPeer,
	insertTestSession,
	pairedSnapshotSender,
} from "./test-utils.js";

const LOCAL = "device-local";
const PEER = "device-peer";
const OTHER = "device-other";
const SPACE = "space-a";
const OLDER = "2026-12-01T00:00:00.000Z|older-op";
const NOW = "2026-12-02T00:00:00.000Z";
const WRITER = { writerLogId: "log-1", acceptFilterHash: "filter-1" };

const NOTHING_READ = {
	position: null,
	snapshotPage: null,
	snapshotOthersPage: null,
	lookAhead: null,
};

let dir: string;
let db: InstanceType<typeof Database>;

const path = () => join(dir, "mem.sqlite");

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "codemem-exchange-"));
	db = new Database(path());
	initTestSchemaWithPeers(db, [PEER, OTHER]);
});

afterEach(() => {
	db.close();
	rmSync(dir, { recursive: true, force: true });
});

/** Opens a stream as a pass does when it begins. */
function begin(peerDeviceId = PEER, stream: ExchangeStream = spaceStream(SPACE), writer = WRITER) {
	const pairingInstanceId = readPairingInstanceId(db, peerDeviceId) ?? "";
	const deviceAnswers = readDeviceAnswers(db);
	const opened = openExchangeStream(db, { peerDeviceId, stream, pairingInstanceId }, writer);
	const reading = {
		peerDeviceId,
		stream,
		pairingInstanceId,
		deviceAnswers,
		attempt: opened.attempt,
		savedPages: opened.savedPages,
	};
	return { opened, reading };
}

const savePage = (reading: ExchangeReading, to: Partial<ExchangeProgress>) =>
	db.transaction(() => saveExchangeProgress(db, reading, to)).immediate();
const save = (reading: ExchangeReading, position: string) => savePage(reading, { position });

const refused = (run: () => unknown) => expect(run).toThrow(ExchangePositionRefusedError);

/*
 * The writes of releases without the exchange, which don't say that they are their own.
 */
const earlier = {
	stores(position: string, peerDeviceId = PEER, space = SPACE, on = db) {
		on.prepare(`INSERT INTO replication_cursors_v2 (peer_device_id, scope_id, last_applied_cursor,
				updated_at) VALUES (?, ?, ?, ?)
			ON CONFLICT DO UPDATE SET last_applied_cursor = excluded.last_applied_cursor`).run(
			peerDeviceId,
			space,
			position,
			NOW,
		);
	},
	clears(peerDeviceId = PEER) {
		db.prepare(`UPDATE replication_cursors_v2 SET last_applied_cursor = NULL
			WHERE peer_device_id = ? AND scope_id = ?`).run(peerDeviceId, SPACE);
	},
	movesLogEnd(floor: string | null) {
		db.prepare(`INSERT INTO sync_reset_state_v2 (scope_id, generation, snapshot_id,
				retained_floor_cursor, updated_at) VALUES (?, 1, 'snapshot', ?, ?)
			ON CONFLICT DO UPDATE SET retained_floor_cursor = excluded.retained_floor_cursor`).run(
			SPACE,
			floor,
			NOW,
		);
	},
	answers() {
		db.prepare(`INSERT INTO authorship_recovery (peer_device_id, pairing_instance_id, scope_id,
				cause, next_page, requested_at) VALUES ('', '', '', 'key_approved', '1', ?)
			ON CONFLICT DO UPDATE SET next_page = CAST(next_page AS INTEGER) + 1`).run(NOW);
	},
};

/** What releases without the exchange do to their own positions in ordinary passes. */
function todaysSync(peerDeviceId = PEER): void {
	earlier.stores(OLDER, peerDeviceId);
	earlier.movesLogEnd(null);
	earlier.answers();
}

describe("a store that synced without the exchange", () => {
	it("goes on at the earlier position when the exchange first runs, although the triggers were there", () => {
		todaysSync();
		earlier.clears(OTHER);
		todaysSync();

		startExchange(db);

		expect(mustStartOverWithEveryPeer(db)).toBe(false);
		expect(begin().opened).toMatchObject({ position: null, olderCursor: OLDER, attempt: 1 });
	});

	it("starts over after it ran the exchange, went back and came again", () => {
		todaysSync();
		todaysSync(OTHER);
		startExchange(db);
		const { reading } = begin();
		const next = save(reading, "sealed-1");

		todaysSync();
		startExchange(db);

		expect(mustStartOverWithEveryPeer(db)).toBe(true);
		refused(() => save(next, "sealed-2"));
		refused(() => begin());
		startOverWithEveryPeer(db);
		expect(mustStartOverWithEveryPeer(db)).toBe(false);
		refused(() => save(next, "sealed-2"));
		// The other peer never had a position of the exchange. Its earlier one doesn't count either.
		for (const peer of [PEER, OTHER])
			expect(begin(peer).opened).toMatchObject({ position: null, olderCursor: null });
	});

	it("opens nothing for a pairing that was deleted or replaced", () => {
		startExchange(db);
		const deleted = {
			peerDeviceId: PEER,
			stream: spaceStream(SPACE),
			pairingInstanceId: "earlier",
		};
		refused(() => openExchangeStream(db, deleted, WRITER));
		expect(db.prepare("SELECT COUNT(*) FROM exchange_positions").pluck().get()).toBe(0);
	});

	it("saves nothing before the exchange has recorded that it runs", () => {
		refused(() => begin());
		db.exec("BEGIN");
		expect(() => startExchange(db)).toThrow("exchange_start_needs_own_transaction");
		db.exec("ROLLBACK");
	});
});

describe("a write by an earlier codemem after the exchange ran", () => {
	const row = "peer_device_id, scope_id, updated_at";
	const writes: Record<string, () => unknown> = {
		"stores a position": () => earlier.stores("p", PEER, "space-new"),
		"stores the same position": () => earlier.stores(OLDER),
		"clears a position": () => earlier.clears(),
		"replaces a position": () =>
			db.exec(
				`INSERT OR REPLACE INTO replication_cursors_v2 (${row}) VALUES ('${PEER}', '${SPACE}', 'now')`,
			),
		unpairs: () => db.exec(`DELETE FROM replication_cursors_v2 WHERE peer_device_id = '${PEER}'`),
		"moves the end of its log": () => earlier.movesLogEnd("f"),
		"deletes the end of its log": () => db.exec("DELETE FROM sync_reset_state_v2"),
		"answers about a device, resumes a Project or deletes copies of a lost Space": () =>
			earlier.answers(),
	};

	it.each(Object.entries(writes))("is noticed when it %s", (_name, write) => {
		todaysSync();
		startExchange(db);
		expect(mustStartOverWithEveryPeer(db)).toBe(false);

		write();

		expect(mustStartOverWithEveryPeer(db)).toBe(true);
	});

	it.each(Object.entries(writes))("isn't seen when the exchange itself %s", (_name, write) => {
		todaysSync();
		startExchange(db);

		asExchangeWrite(db, write);

		expect(mustStartOverWithEveryPeer(db)).toBe(false);
	});

	it("isn't confused with other rows about authorship", () => {
		startExchange(db);
		db.exec(`INSERT INTO authorship_recovery (peer_device_id, pairing_instance_id, scope_id, cause,
			requested_at) VALUES ('${PEER}', 'p', '', 'key_approved', 'now')`);
		expect(mustStartOverWithEveryPeer(db)).toBe(false);
	});

	it("is noticed from another connection, also after a write of the exchange", () => {
		startExchange(db);
		asExchangeWrite(db, () => todaysSync());
		const other = new Database(path());
		earlier.stores(OLDER, PEER, SPACE, other);
		other.close();
		expect(mustStartOverWithEveryPeer(db)).toBe(true);
	});

	it("is noticed after a write of the exchange that failed, also inside another one", () => {
		startExchange(db);
		const fail = () => {
			throw new Error("fixture");
		};
		db.transaction(() => {
			expect(() => asExchangeWrite(db, fail)).toThrow("fixture");
			asExchangeWrite(db, () => {
				expect(() => asExchangeWrite(db, fail)).toThrow("fixture");
				asExchangeWrite(db, () => todaysSync());
				todaysSync();
			});
		})();
		expect(mustStartOverWithEveryPeer(db)).toBe(false);
		todaysSync();
		expect(mustStartOverWithEveryPeer(db)).toBe(true);
	});

	it("can't be ruled out when a trigger is gone, until everything is read again", () => {
		startExchange(db);
		const { reading } = begin();
		db.exec("DROP TRIGGER exchange_sees_replication_cursors_v2_update");

		expect(mustStartOverWithEveryPeer(db)).toBe(true);
		refused(() => save(reading, "sealed-1"));
		startOverWithEveryPeer(db);
		expect(mustStartOverWithEveryPeer(db)).toBe(false);
		earlier.clears();
		todaysSync();
		expect(mustStartOverWithEveryPeer(db)).toBe(true);
	});
});

describe("releases before the exchange that delete received copies", () => {
	const received = () =>
		db
			.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
				import_key, rev, active, metadata_json, origin_device_id, scope_id, visibility)
				VALUES (?, 'discovery', 'Received', 'Body', ?, ?, 'key', 1, 1, '{}', ?, ?, 'shared')`)
			.run(insertTestSession(db), NOW, NOW, PEER, SPACE);
	const copies = () => db.prepare("SELECT COUNT(*) FROM memory_items").pluck().get();

	// An earlier release counts them among the answers about devices, which is noticed (above). This
	// release says that the write is its own, and forgets the exchange's positions with the others.
	it("are counted when this device lost the Space, without any earlier position there", () => {
		db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type,
			membership_epoch, status, created_at, updated_at)
			VALUES (?, 'A', 'team', 'coordinator', 3, 'active', ?, ?)`).run(SPACE, NOW, NOW);
		upsertCachedScopeMemberships(
			db,
			[LOCAL, PEER].map((device_id) => ({
				scope_id: SPACE,
				device_id,
				role: "member",
				status: device_id === LOCAL ? "revoked" : "active",
				membership_epoch: 3,
				coordinator_id: null,
				group_id: null,
				manifest_issuer_device_id: null,
				manifest_hash: null,
				signed_manifest_json: null,
				updated_at: NOW,
			})),
		);
		received();
		startExchange(db);
		const { reading } = begin();
		save(reading, "sealed-1");
		const answers = readDeviceAnswers(db);

		reconcileStalePeerReceivedRows(db, { localDeviceId: LOCAL, peerDeviceId: PEER });

		expect(copies()).toBe(0);
		expect(readDeviceAnswers(db)).not.toBe(answers);
		expect(mustStartOverWithEveryPeer(db)).toBe(false);
		expect(begin().opened).toMatchObject({ position: null, attempt: reading.attempt + 1 });
	});

	it("are all known, with why the copies come back or don't have to", () => {
		const known: Record<string, string> = {
			// Lost access. The test above. Copies in no shared Space aren't read from anywhere.
			"sync-replication.ts: DELETE FROM memory_items": "marks",
			// `deleteSyncedMemoriesInScope`, for a replacing snapshot. The test below.
			"sync-bootstrap.ts: return d.delete(schema.memoryItems)": "marks",
			// `deleteStoredCopies`. The arriving version is stored in the same transaction.
			"received-copy.ts: DELETE FROM memory_items": "replaces",
			// The creator's notice that this device may not keep the copy.
			"sync-replication.ts: d.delete(schema.memoryItems)": "valid removal",
			// `deleteMoveCopy`. Its callers are below.
			"project-move-arrival.ts: DELETE FROM memory_items": "see callers",
			// The extra copies of a move, and the one that an arriving deletion replaces.
			"sync-bootstrap.ts: deleteMoveCopy(target.db, copy.id)": "replaces",
			"sync-bootstrap.ts: deleteMoveCopy(db, id)": "valid removal",
			"sync-replication.ts: deleteMoveCopy(db, id)": "valid removal",
			// A Project's record left the Space. Each author sends its memories in the new one.
			"project-space-send.ts: deleteMoveCopy(db, id)": "valid removal",
		};
		const deletes =
			/DELETE FROM memory_items\b|(?:return )?(?:\bd)?\.delete\(schema\.memoryItems\)|(?<!function )\bdeleteMoveCopy\([^)]*\)/g;
		const found = readdirSync(import.meta.dirname)
			.filter((file) => file.endsWith(".ts") && !/\.test\.|test-/.test(file))
			.flatMap((file) =>
				[...readFileSync(join(import.meta.dirname, file), "utf8").matchAll(deletes)].map(
					([match]) => `${file}: ${match}`,
				),
			);
		expect(found.sort()).toEqual(Object.keys(known).sort());
	});

	it("are counted when a snapshot from one peer replaces a Space", () => {
		received();
		startExchange(db);

		applyBootstrapSnapshot(
			db,
			OTHER,
			[],
			{
				reset_required: true,
				reason: "initial_bootstrap",
				scope_id: SPACE,
				generation: 1,
				snapshot_id: "snapshot",
				baseline_cursor: null,
				retained_floor_cursor: null,
			},
			undefined,
			pairedSnapshotSender(db, LOCAL, OTHER),
		);

		expect(copies()).toBe(0);
		expect(mustStartOverWithEveryPeer(db)).toBe(false);
	});
});

describe("a saved position", () => {
	beforeEach(() => {
		todaysSync();
		startExchange(db);
	});

	it("is where the next pass goes on, and ends the use of the earlier one", () => {
		save(save(begin().reading, "sealed-1"), "sealed-2");
		expect(begin().opened).toEqual({
			attempt: 1,
			savedPages: 2,
			position: "sealed-2",
			snapshotPage: null,
			snapshotOthersPage: null,
			lookAhead: null,
			olderCursor: null,
		});
	});

	it("keeps the earlier position while only removals were read ahead", () => {
		savePage(begin().reading, { lookAhead: "ahead" });
		expect(begin().opened).toMatchObject({ lookAhead: "ahead", olderCursor: OLDER });
	});

	it("moves with the pages of a snapshot in one step", () => {
		const page = { position: null, snapshotPage: "page-2" };
		const next = savePage(begin().reading, page);
		expect(begin().opened).toMatchObject({ ...page, olderCursor: null });
		const done = { position: "sealed-1", snapshotPage: null };
		savePage(next, done);
		expect(begin().opened).toMatchObject(done);
	});

	it.each<Partial<ExchangeProgress>>([
		{ position: "first" },
		{ snapshotPage: "first" },
		{ snapshotOthersPage: "first" },
		{ lookAhead: "first" },
		{},
	])("refuses every other page that was asked for before %j was saved", (first) => {
		const { reading } = begin();
		savePage(reading, first);
		for (const key of Object.keys(NOTHING_READ))
			refused(() => savePage(reading, { [key]: "late" }));
		refused(() => savePage(reading, {}));
		expect(begin().opened).toMatchObject({ ...NOTHING_READ, ...first });
	});

	it("stays when the first change of a page waits, and keeps what else the page brought", () => {
		const store = (title: string, reading: ExchangeReading) =>
			db.transaction(() => {
				db.prepare("INSERT INTO sessions (started_at, project) VALUES (?, ?)").run(NOW, title);
				return saveExchangeProgress(db, reading, {});
			})();
		const { reading } = begin();

		const next = store("later change", reading);

		refused(() => store("the same page again", reading));
		expect(db.prepare("SELECT project FROM sessions").pluck().all()).toEqual(["later change"]);
		expect(begin().opened).toMatchObject({ ...NOTHING_READ, olderCursor: OLDER });
		save(next, "sealed-1");
		expect(begin().opened).toMatchObject({ position: "sealed-1", olderCursor: null });
	});

	it("needs the transaction that stores the page", () => {
		expect(() => saveExchangeProgress(db, begin().reading, { position: "sealed-1" })).toThrow(
			"exchange_position_transaction_required",
		);
	});

	it.each<[string, (reading: ExchangeReading) => unknown]>([
		["another process saved the same page", (reading) => save(reading, "sealed-1")],
		[
			"the position was forgotten",
			() => forgetExchangePositions(db, { peerDeviceId: PEER, stream: spaceStream(SPACE) }),
		],
		[
			"the peer's positions were forgotten",
			() => forgetExchangePositions(db, { peerDeviceId: PEER }),
		],
		[
			"the Space's positions were forgotten",
			() => forgetExchangePositions(db, { stream: spaceStream(SPACE) }),
		],
		["a device question was answered", () => asExchangeWrite(db, () => countProjectResume(db))],
		[
			"the pairing was deleted",
			() =>
				asExchangeWrite(db, () =>
					removePairingState(db, { reason: "disconnect", localDeviceId: LOCAL, deviceIds: [PEER] }),
				),
		],
		[
			"the pairing became another one",
			() => db.exec("UPDATE sync_peers SET pairing_instance_id = 'another'"),
		],
	])("is refused when %s since the pass began", (_name, change) => {
		const { reading } = begin();
		change(reading);
		refused(() => save(reading, "sealed-late"));
	});
});

describe("a position that doesn't count any more", () => {
	beforeEach(() => {
		todaysSync();
		startExchange(db);
	});

	it("is dropped when the peer has another log, a filter changed, or the pairing is new", () => {
		const read = () => {
			const { reading } = begin();
			save(reading, "sealed");
		};
		const startsOver = { position: null, olderCursor: null };
		read();
		expect(
			begin(PEER, spaceStream(SPACE), { ...WRITER, writerLogId: "log-2" }).opened,
		).toMatchObject({ ...startsOver, attempt: 2 });
		read();
		expect(
			begin(PEER, spaceStream(SPACE), { ...WRITER, acceptFilterHash: "filter-2" }).opened,
		).toMatchObject(startsOver);
		read();
		db.exec("UPDATE sync_peers SET pairing_instance_id = 'another'");
		expect(begin().opened).toMatchObject(startsOver);
	});

	it("ends the use of the earlier position when it is forgotten before the first page", () => {
		expect(begin().opened.olderCursor).toBe(OLDER);
		forgetExchangePositions(db, { peerDeviceId: PEER });
		expect(begin().opened).toMatchObject({ olderCursor: null, attempt: 2 });
	});

	it("is forgotten only for the named peer or Space", () => {
		const streams = [
			[PEER, spaceStream(SPACE)],
			[PEER, "notices"],
			[OTHER, spaceStream(SPACE)],
		] as const;
		for (const [peer, stream] of streams) save(begin(peer, stream).reading, "sealed");
		const positions = () => streams.map(([peer, stream]) => begin(peer, stream).opened.position);

		forgetExchangePositions(db, { peerDeviceId: OTHER });
		expect(positions()).toEqual(["sealed", "sealed", null]);
		forgetExchangePositions(db, { stream: spaceStream(SPACE) });
		expect(positions()).toEqual([null, "sealed", null]);
	});

	it("reads the list of cleanup notices from the start at the first contact", () => {
		expect(begin(PEER, "notices").opened).toMatchObject({ position: null, olderCursor: null });
	});

	it("goes with the pairing, so pairing again starts over", () => {
		save(begin().reading, "sealed-1");
		save(begin(OTHER).reading, "sealed-1");
		asExchangeWrite(db, () =>
			removePairingState(db, { reason: "disconnect", localDeviceId: LOCAL, deviceIds: [PEER] }),
		);
		expect(db.prepare("SELECT peer_device_id FROM exchange_positions").pluck().all()).toEqual([
			OTHER,
		]);
		insertTestPeer(db, PEER);
		expect(begin().opened).toMatchObject({ position: null, olderCursor: null });
	});
});

it("adds its tables to an existing store once, and gives the log one lasting identity", () => {
	todaysSync();
	startExchange(db);
	const log = readExchangeLog(db);
	save(begin().reading, "sealed-1");

	addExchangeSchema(db);

	expect(log.sealingKey).toHaveLength(32);
	expect(readExchangeLog(db)).toEqual(log);
	expect(begin().opened.position).toBe("sealed-1");
	expect(mustStartOverWithEveryPeer(db)).toBe(false);
});

/** Sync still uses only its earlier positions, and no route serves the exchange. */
it("is used by nothing but its schema step, unpairing, Project records, status and tests", () => {
	const packages = join(import.meta.dirname, "../..");
	const users = readdirSync(packages)
		.map((name) => join(name, "src"))
		.filter((src) => existsSync(join(packages, src)))
		.flatMap((src) =>
			readdirSync(join(packages, src), { recursive: true, encoding: "utf8" }).map((file) =>
				join(src, file).replaceAll("\\", "/"),
			),
		)
		.filter((file) => /\.tsx?$/.test(file) && !/\.test\.|test-fixtures/.test(file))
		.filter((file) => !file.startsWith("core/src/exchange-"))
		.filter((file) =>
			/\/exchange-(limits|log|notices|page|positions|schema|sealed-position|serve|serve-notices|waiting)\.js"|\/v3\/exchange|exchange_(log|positions|waiting)|withheld_notices/.test(
				readFileSync(join(packages, file), "utf8"),
			),
		);
	// Besides the exchange's own schema, unpairing and status: the writers of the earlier positions
	// say that a write is this codemem's own, and forget the exchange's positions with the ones they
	// clear. The relay runtime and the dispatcher carry the exchange.
	expect(users.sort()).toEqual([
		// A person's choice between copies lets waiting changes be tried again.
		"core/src/copy-choice.ts",
		"core/src/db.ts",
		"core/src/device-answers.ts",
		// Exports the read from the start that `codemem sync bootstrap` asks for.
		"core/src/index.ts",
		// Carries the exchange over relay.
		"core/src/internal/relay-runtime.ts",
		"core/src/managed-incremental-transfer.ts",
		"core/src/operational-status.ts",
		"core/src/pairing-removal.ts",
		// Starts a Space over when a Project comes back to it.
		"core/src/project-space-cache.ts",
		// Lets a change that was passed and listed be tried again after such a choice.
		"core/src/read-again-after-answer.ts",
		"core/src/replication-cursor-orphan-cleanup.ts",
		"core/src/schema-migrations.ts",
		"core/src/sync-bootstrap.ts",
		"core/src/sync-replication.ts",
		// Says which Spaces were received.
		"core/src/sync-scope-protocol.ts",
		// Leaves out what is already shown as waiting.
		"core/src/unapplied-changes-status.ts",
		"viewer-server/src/sync-channel-dispatch.ts",
	]);
});
