import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { chooseCopy, previewCopyChoice } from "./copy-choice.js";
import { readDeviceCopyChoices } from "./copy-choice-offers.js";
import { toJson } from "./db.js";
import { readDeviceAnswers } from "./device-answers.js";
import { applySpacePage, GO_BACK_AFTER_MS, goBackIfDue, newApplyPace } from "./exchange-apply.js";
import { APPLY_RETRY_MS, EXCHANGE_FAILURES_LIMIT } from "./exchange-failures.js";
import { readExchangeLog, startExchange } from "./exchange-log.js";
import {
	exchangeFilterHash,
	nextSpacePage,
	SPACE_PAGE_LIMIT,
	type SpaceReadFrom,
} from "./exchange-page.js";
import {
	deleteExchangePositions,
	ExchangePositionRefusedError,
	type ExchangeReading,
	forgetExchangePositions,
	goBackToPosition,
	openExchangeStream,
	readPositionForPeer,
	spaceStream,
} from "./exchange-positions.js";
import { createExchangeServer } from "./exchange-serve.js";
import { applyRowsPage } from "./exchange-start-apply.js";
import { nextSnapshotPage, SNAPSHOT_PAGE_ITEMS, startSpaceOver } from "./exchange-start-over.js";
import { nextStartOverStep, saveRemovalsRead, saveStart } from "./exchange-start-reading.js";
import { countExchangeWaiting, readExchangeWaiting } from "./exchange-waiting.js";
import {
	memoriesWaitingForAccess,
	readWaitingChanges,
	waitingLines,
} from "./exchange-waiting-status.js";
import { fillExchangeWaiting } from "./exchange-waiting-test-fixtures.js";
import { longerIdOf } from "./logged-op-id-test-fixtures.js";
import { getMaintenanceJob, updateMaintenanceJob } from "./maintenance-jobs.js";
import { newId } from "./memory-author-test-fixtures.js";
import { readPairingInstanceId } from "./pairing-instance.js";
import { recordProjectScopeWithdrawal } from "./project-scope-withdrawal.js";
import { refreshProjectSpaceCache } from "./project-space-cache.js";
import { PROJECT_NAME_SOURCE_METADATA_KEY } from "./project-space-filing.js";
import { confirmTestProjectSpaces } from "./project-space-test-fixtures.js";
import { authorityId } from "./scope-membership-cache.js";
import {
	recordTestLocalIdentity,
	refreshTestScopeRows,
} from "./scope-membership-cache-test-fixtures.js";
import { MemoryStore } from "./store.js";
import {
	applyReplicationOps,
	recordReplicationOp,
	recordScopeReassignment,
} from "./sync-replication.js";
import {
	initTestSchema,
	insertTestPeer,
	pairedSender,
	pairedSnapshotSender,
} from "./test-utils.js";
import type { ReplicationOp } from "./types.js";
import { readUnappliedChanges, unappliedLines } from "./unapplied-changes-status.js";
import { VECTOR_MODEL_MIGRATION_JOB } from "./vector-backfill-queue.js";

/** A change with this title makes the whole apply throw, which no single savepoint catches. */
const EXPLODES = "explodes";

vi.mock("./sync-replication.js", async (importOriginal) => {
	const original = await importOriginal<typeof import("./sync-replication.js")>();
	return {
		...original,
		applyReplicationOps: vi.fn((...args: Parameters<typeof original.applyReplicationOps>) => {
			if (args[1].some((op) => op.payload_json?.includes('"explodes"'))) throw new Error("boom");
			return original.applyReplicationOps(...args);
		}),
	};
});

const COORDINATOR = "https://coordinator.example.test";
const GROUP = "group-1";
const OWNER = "owner";
const READER = "recipient";
const NOW = "2026-07-20T14:00:00.000Z";
const SPACE = "managed";
const OTHER_SPACE = "other";
/** The reader is the only member, so nothing of it is in the owner's log for the reader. */
const THIRD_SPACE = "third";
const stream = spaceStream(SPACE);
/** A memory ID that names the owner as its author, so that picking a copy settles its changes. */
const TWO = newId(OWNER);

type Store = InstanceType<typeof Database>;

let dir: string;
let owner: Store;
let reader: Store;
let made = 0;
/** The owner's log starts with one change, for the reader's first request to go on from. */
let start = "";

const confirmRecords = (db: Store) =>
	confirmTestProjectSpaces(db, {
		coordinatorUrl: COORDINATOR,
		groupId: GROUP,
		records: { garden: SPACE },
	});

async function store(local: string, peer: string): Promise<Store> {
	const db = new Database(":memory:");
	initTestSchema(db);
	recordTestLocalIdentity(db, local);
	insertTestPeer(db, peer);
	for (const [scope, members] of [
		[SPACE, [OWNER, READER]],
		[OTHER_SPACE, [OWNER, READER]],
		[THIRD_SPACE, [READER]],
	] as const) {
		db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type,
				coordinator_id, group_id, membership_epoch, status, created_at, updated_at)
			VALUES (?, ?, 'team', 'coordinator', 'coordinator-1', ?, 1, 'active', ?, ?)`).run(
			scope,
			scope,
			GROUP,
			NOW,
			NOW,
		);
		for (const deviceId of members)
			db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status,
					membership_epoch, updated_at) VALUES (?, ?, 'member', 'active', 1, ?)`).run(
				scope,
				deviceId,
				NOW,
			);
	}
	await refreshTestScopeRows(db, {}, { keysDir: join(dir, local) });
	await confirmRecords(db);
	startExchange(db);
	return db;
}

const nextTime = () => new Date(Date.parse(NOW) + ++made).toISOString();

function addMemory(db: Store, key: string, title: string, scope = SPACE): number {
	const session = db
		.prepare(`INSERT INTO sessions(started_at, cwd, project, user, tool_version, metadata_json)
			VALUES (?, '', 'garden', 'user', 'test', ?)`)
		.run(NOW, toJson({ [PROJECT_NAME_SOURCE_METADATA_KEY]: "chosen" })).lastInsertRowid;
	return Number(
		db
			.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
					import_key, rev, active, visibility, workspace_id, workspace_kind, scope_id,
					origin_device_id, project, metadata_json)
				VALUES (?, 'discovery', ?, 'body', ?, ?, ?, 1, 1, 'shared', ?, 'shared', ?, ?, 'garden', ?)`)
			.run(session, title, NOW, NOW, key, scope, scope, OWNER, toJson({ clock_device_id: OWNER }))
			.lastInsertRowid,
	);
}

/** Files the change after the ones before it. */
function inOrder(opId: string): string {
	owner.prepare("UPDATE replication_ops SET created_at = ? WHERE op_id = ?").run(nextTime(), opId);
	return opId;
}

const record = (memoryId: number, opType: "upsert" | "delete" = "upsert") =>
	inOrder(recordReplicationOp(owner, { memoryId, opType, deviceId: OWNER }));

/** The owner's new memory and the change that carries it. */
function written(title: string, key = `key:${title}`): { id: number; op: string } {
	const id = addMemory(owner, key, title);
	return { id, op: record(id) };
}

function edit(id: number, title: string): string {
	owner.prepare("UPDATE memory_items SET title = ?, rev = rev + 1 WHERE id = ?").run(title, id);
	return record(id);
}

function remove(id: number): string {
	owner
		.prepare("UPDATE memory_items SET active = 0, deleted_at = ?, rev = rev + 1 WHERE id = ?")
		.run(NOW, id);
	return record(id, "delete");
}

const writtenMany = (count: number, name = "memory") =>
	Array.from({ length: count }, (_, index) => written(`${name}-${index}`));

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-exchange-apply-"));
	const config = join(dir, "config.json");
	writeFileSync(
		config,
		JSON.stringify({ sync_coordinator_url: COORDINATOR, sync_coordinator_group: GROUP }),
	);
	vi.stubEnv("CODEMEM_CONFIG", config);
	owner = await store(OWNER, READER);
	reader = await store(READER, OWNER);
	readExchangeLog(owner);
	const seed = written("seed");
	const row = owner
		.prepare("SELECT created_at FROM replication_ops WHERE op_id = ?")
		.pluck()
		.get(seed.op) as string;
	start = `${row}|${seed.op}`;
});

afterEach(() => {
	vi.unstubAllEnvs();
	owner.close();
	reader.close();
	rmSync(dir, { recursive: true, force: true });
});

function reading(): ExchangeReading {
	const pairingInstanceId = readPairingInstanceId(reader, OWNER) ?? "";
	const opened = openExchangeStream(
		reader,
		{ peerDeviceId: OWNER, stream, pairingInstanceId },
		{ writerLogId: "log", acceptFilterHash: "a".repeat(64) },
	);
	return {
		peerDeviceId: OWNER,
		stream,
		pairingInstanceId,
		deviceAnswers: readDeviceAnswers(reader),
		attempt: opened.attempt,
		savedPages: opened.savedPages,
	};
}

const saved = () => {
	const pairingInstanceId = readPairingInstanceId(reader, OWNER) ?? "";
	return readPositionForPeer(reader, { peerDeviceId: OWNER, stream, pairingInstanceId });
};

interface Ask {
	removalsOnly?: boolean;
	from?: SpaceReadFrom;
}

/** The owner's next page for what the reader has saved. */
function page({ removalsOnly = false, from }: Ask = {}) {
	const { position, lookAhead } = saved();
	let next: SpaceReadFrom = { kind: "older", value: start };
	if (position) next = { kind: "position", value: position };
	if (removalsOnly && lookAhead) next = { kind: "look_ahead", value: lookAhead };
	const answer = nextSpacePage(owner, {
		scopeId: SPACE,
		writer: { deviceId: OWNER, pairingInstanceId: "writer-pairing" },
		reader: { deviceId: READER, pairingInstanceId: "reader-pairing" },
		from: from ?? next,
		removalsOnly,
	});
	if (answer.answer !== "page") throw new Error(`no page: ${answer.answer}`);
	return answer;
}

/** How many changes the owner would send from the saved position. */
function changesAfterSaved(): number {
	return page().ops.length;
}

const inbound = () => {
	const sender = pairedSender(reader, OWNER);
	return {
		...sender,
		inboundScopeValidation: {
			peerDeviceId: OWNER,
			pinnedFingerprint: sender.admittedFingerprint,
		},
	};
};

const apply = (next = page(), pace = newApplyPace(), now?: () => number) =>
	applySpacePage(reader, {
		reading: reading(),
		page: next,
		localDeviceId: READER,
		options: inbound(),
		pace,
		now,
	});

const titles = () =>
	new Set(
		reader
			.prepare("SELECT title FROM memory_items WHERE active = 1 AND scope_id = ?")
			.pluck()
			.all(SPACE) as string[],
	);

const waiting = (memoryKey: string) =>
	readExchangeWaiting(reader, { peerDeviceId: OWNER, stream, memoryKey });

/** Makes storing a memory with this title fail with this message. */
function breakOn(title: string, message: string): () => void {
	reader.exec(`CREATE TRIGGER broken_${made} BEFORE INSERT ON memory_items
		WHEN NEW.title = '${title}' BEGIN SELECT RAISE(ABORT, '${message}'); END`);
	const name = `broken_${made++}`;
	return () => reader.exec(`DROP TRIGGER ${name}`);
}

/**
 * Two copies of one memory, so that a change can't tell which it is for. A text replaces two in its
 * own Space, and a deletion removes the only one there, so each needs the other setup.
 */
function twoCopies(key: string, secondSpace = OTHER_SPACE): () => void {
	addMemory(reader, key, "copy one");
	const second = addMemory(reader, key, "copy two", secondSpace);
	reader.prepare("UPDATE memory_items SET rev = 0 WHERE import_key = ?").run(key);
	return () => reader.prepare("DELETE FROM memory_items WHERE id = ?").run(second);
}

describe("applying a page", () => {
	it("stores the changes in batches and saves the place behind the last one", async () => {
		writtenMany(45);
		const pace = newApplyPace();
		const slow = [0, 500];
		let calls = 0;

		const result = await apply(page(), pace, () => slow[calls++ % 2] as number);

		expect(result.stopped).toBeNull();
		expect(result.applied).toBe(45);
		expect(result.reading.savedPages).toBeGreaterThan(1);
		expect(pace.batch).toBe(10);
		expect(changesAfterSaved()).toBe(0);
		expect(saved().lookAhead).toBeNull();
	});

	it("shrinks a batch that takes longer than a Viewer request may be kept waiting for", async () => {
		writtenMany(45);
		const pace = newApplyPace();
		const times = [0, 100];
		let calls = 0;

		await apply(page(), pace, () => times[calls++ % 2] as number);

		expect(pace.batch).toBe(10);
	});

	it("takes more changes at a time while a batch is quick", async () => {
		writtenMany(45);
		const pace = newApplyPace();

		await apply(page(), pace, () => 0);

		expect(pace.batch).toBe(40);
	});

	it("refuses a page with another device's change and stores nothing", async () => {
		writtenMany(2);
		const next = page();
		const forged = { ...next, ops: next.ops.map((op) => ({ ...op, device_id: "someone" })) };

		await expect(apply(forged)).rejects.toThrow("exchange_space_page_invalid");
		expect(titles().size).toBe(0);
	});

	it("refuses a page with a cleanup notice, which names a Space of its own", async () => {
		written("note");
		addMemory(reader, "key:note", "elsewhere", OTHER_SPACE);
		const next = page();
		const notice = {
			op_type: "access_cleanup",
			payload_json: toJson({ cleanup_scope_id: OTHER_SPACE }),
			clock_rev: 2,
		};
		const ops = next.ops.map((op) => ({ ...op, ...notice }));

		await expect(apply({ ...next, ops: ops as typeof next.ops })).rejects.toThrow(
			"exchange_space_page_invalid",
		);
		const kept = reader.prepare("SELECT active FROM memory_items WHERE title = 'elsewhere'");
		expect(kept.pluck().get()).toBe(1);
	});

	it("stores nothing once the positions were forgotten", async () => {
		writtenMany(2);
		const asked = reading();
		const next = page();
		forgetExchangePositions(reader, { peerDeviceId: OWNER });

		const late = applySpacePage(reader, {
			reading: asked,
			page: next,
			localDeviceId: READER,
			options: inbound(),
			pace: newApplyPace(),
		});

		await expect(late).rejects.toThrow(ExchangePositionRefusedError);
		expect(titles().size).toBe(0);
	});
});

describe("a change that waits for a copy to be picked", () => {
	it("keeps the position in front of it, and stores the rest of the page", async () => {
		twoCopies(TWO);
		writtenMany(12);
		written("new text", TWO);
		writtenMany(12, "later");

		const result = await apply();

		expect(result.stopped).toBeNull();
		expect(titles()).toContain("later-11");
		expect(waiting(TWO)?.reason).toBe("two_copies");
		// The last place in front of the waiting change is after ten changes.
		expect(changesAfterSaved()).toBe(25 - 10);
	});

	it("holds back later changes of that memory", async () => {
		twoCopies(TWO);
		const first = written("new text", TWO);
		await apply();
		edit(first.id, "newer text");

		await apply();

		expect(waiting(TWO)?.opId).toBe(first.op);
		expect(titles()).not.toContain("newer text");
		expect(changesAfterSaved()).toBe(1);
	});

	it("reads ahead for removals without moving the position", async () => {
		const gone = written("to be removed");
		await apply();
		twoCopies(TWO);
		written("new text", TWO);
		await apply();
		const before = saved().position;
		remove(gone.id);
		written("after the removal");

		await apply(page({ removalsOnly: true }));

		expect(titles()).not.toContain("to be removed");
		expect(titles()).not.toContain("after the removal");
		expect(saved().position).toBe(before);
		expect(saved().lookAhead).not.toBeNull();
	});

	it("waits for a deletion too, and removes the memory once one copy is left", async () => {
		const gone = written("peer text", TWO);
		const pickOne = twoCopies(TWO, SPACE);
		remove(gone.id);
		await apply();
		expect(waiting(TWO)?.reason).toBe("two_copies");
		pickOne();

		await apply();

		expect(reader.prepare("SELECT active FROM memory_items").pluck().all()).toEqual([0]);
		expect(changesAfterSaved()).toBe(0);
	});

	it("doesn't wait when picking a copy wouldn't settle the change", async () => {
		twoCopies("key:two");
		written("new text", "key:two");
		written("other");

		await apply();

		expect(titles()).toContain("other");
		expect(listed()).toEqual([{ reason: "copies_not_settled", kind: "content" }]);
		expect(countExchangeWaiting(reader, { peerDeviceId: OWNER })).toBe(0);
		expect(changesAfterSaved()).toBe(0);
	});

	it("isn't listed as left out while it waits", async () => {
		twoCopies(TWO);
		written("new text", TWO);

		await apply();

		expect(listed()).toEqual([]);
	});

	it("goes on once one copy is left, and ends reading ahead", async () => {
		const pickOne = twoCopies(TWO);
		written("new text", TWO);
		await apply();
		await apply(page({ removalsOnly: true }));
		pickOne();

		await apply();

		expect(titles()).toContain("new text");
		expect(countExchangeWaiting(reader, { peerDeviceId: OWNER })).toBe(0);
		expect(changesAfterSaved()).toBe(0);
		expect(saved().lookAhead).toBeNull();
	});

	it("stops when the rejection is about the page's own Space", async () => {
		writtenMany(2);
		const next = page();
		reader
			.prepare("UPDATE scope_memberships SET status = 'revoked' WHERE device_id = ?")
			.run(OWNER);

		const result = await apply(next);

		expect(result.stopped).toBe("refused");
		expect(titles().size).toBe(0);
		expect(saved().position).toBeNull();
	});
});

const loseOtherSpace = () =>
	reader
		.prepare("UPDATE scope_memberships SET status = 'revoked' WHERE scope_id = ? AND device_id = ?")
		.run(OTHER_SPACE, READER);

/** Lets the owner into the third Space too, so that a copy there counts for its changes. */
async function shareThirdSpace(): Promise<void> {
	reader
		.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch,
			updated_at) VALUES (?, ?, 'member', 'active', 1, ?)`)
		.run(THIRD_SPACE, OWNER, NOW);
	await refreshTestScopeRows(reader, {}, { keysDir: join(dir, READER) });
	await confirmRecords(reader);
}

/** Starts the reading device again, with what it has stored. Uses its store in between. */
function reopenReader<T>(use: (store: MemoryStore) => T): T {
	const path = join(dir, `reader-${made++}.sqlite`);
	writeFileSync(path, reader.serialize());
	reader.close();
	const runtimeSigningKey = { deviceId: READER, publicKey: CANONICAL_PUBLIC_KEY };
	const store = new MemoryStore(path, { runtimeSigningKey });
	const result = use(store);
	store.close();
	reader = new Database(path);
	return result;
}

/** What Devices and the commands say about the changes from the owner. */
function shownAbout(store: MemoryStore): string {
	const options = {
		visibleScopeIds: () => store.visibleScopeIds(),
		deviceId: READER,
		titleOf: (id: number) => store.get(id)?.title ?? null,
	};
	const waits = readWaitingChanges(store.db, options);
	const unapplied = readUnappliedChanges(store.db, options);
	const choices = readDeviceCopyChoices(store, 10);
	return JSON.stringify([
		waits,
		waitingLines(waits),
		unapplied,
		unappliedLines(unapplied),
		choices,
	]);
}

/** Applies pages until the owner has nothing more, as the passes do. */
async function applyAll(): Promise<void> {
	while (changesAfterSaved() > 0) {
		const before = saved().position;
		await apply();
		if (saved().position === before) return;
	}
}

/** Uses this copy, as the person does in the dialog. */
function use(store: MemoryStore, keepId: number): void {
	const found = previewCopyChoice(store, keepId);
	if (found.status !== "choice") throw new Error(found.status);
	const { shown } = found.choice;
	expect(chooseCopy(store, { keepId, shown, now: NOW }).status).toBe("chosen");
}

/** This device doesn't know its access to the other Space any more. The owner's is still known. */
const forgetOwnAccess = () =>
	reader
		.prepare(
			"DELETE FROM scope_membership_authorization_evidence WHERE scope_id = ? AND device_id = ?",
		)
		.run(OTHER_SPACE, READER);

describe("a text beside a copy in a Space with unknown access that it leaves alone", () => {
	const reasons: Record<string, (copyId: number) => unknown> = {
		"its author isn't in that Space": () =>
			reader
				.prepare(
					"UPDATE scope_memberships SET status = 'revoked' WHERE scope_id = ? AND device_id = ?",
				)
				.run(OTHER_SPACE, OWNER),
		"an earlier move retired it": (copyId) => {
			const last_scope_reassignment = {
				side: "old",
				memory_id: TWO,
				old_scope_id: OTHER_SPACE,
				new_scope_id: SPACE,
				revision: 0,
			};
			reader
				.prepare(
					"UPDATE memory_items SET active = 0, deleted_at = ?, metadata_json = ? WHERE id = ?",
				)
				.run(NOW, toJson({ clock_device_id: OWNER, last_scope_reassignment }), copyId);
		},
	};

	it.each(Object.keys(reasons))("asks for a choice, which applies it: %s", async (reason) => {
		await shareThirdSpace();
		const here = addMemory(reader, TWO, "copy here", SPACE);
		addMemory(reader, TWO, "copy in the third Space", THIRD_SPACE);
		const hidden = addMemory(reader, TWO, "hidden copy", OTHER_SPACE);
		reader.prepare("UPDATE memory_items SET rev = 0 WHERE import_key = ?").run(TWO);
		forgetOwnAccess();
		reasons[reason]?.(hidden);
		written("new text", TWO);
		await applyAll();
		expect(waiting(TWO)?.reason).toBe("two_copies");

		const shown = reopenReader((store) => {
			const options = { visibleScopeIds: () => store.visibleScopeIds(), deviceId: READER };
			expect(memoriesWaitingForAccess(store.db, options).size).toBe(0);
			const about = shownAbout(store);
			use(store, here);
			return about;
		});
		expect(shown).toMatch(/Waiting for your choice/);
		expect(shown).not.toMatch(/hidden copy|other/);

		expect(goBackIfDue(reader, { peerDeviceId: OWNER, stream }, Date.now())).toBe(true);
		await applyAll();
		expect(titles()).toContain("new text");
		expect(waiting(TWO)).toBeUndefined();
	});
});

it("asks for a choice only once this device knows its access again, and that one applies the text", async () => {
	await shareThirdSpace();
	const here = addMemory(reader, TWO, "copy here", SPACE);
	addMemory(reader, TWO, "copy in the third Space", THIRD_SPACE);
	addMemory(reader, TWO, "copy in the other Space", OTHER_SPACE);
	reader.prepare("UPDATE memory_items SET rev = 0 WHERE import_key = ?").run(TWO);
	forgetOwnAccess();
	written("new text", TWO);
	await applyAll();
	expect(waiting(TWO)?.reason).toBe("two_copies");
	const unknown = reopenReader(shownAbout);
	expect(unknown).toMatch(/1 change is waiting in a Space not available on this device/);
	expect(unknown).not.toMatch(/choice|other|third|cop(y|ies)/);

	await refreshTestScopeRows(reader, {}, { keysDir: join(dir, READER) });
	await confirmRecords(reader);
	await applyAll();
	expect(waiting(TWO)?.reason).toBe("two_copies");
	const known = reopenReader((store) => {
		const shown = shownAbout(store);
		use(store, here);
		return shown;
	});
	expect(known).toMatch(/Waiting for your choice/);

	expect(goBackIfDue(reader, { peerDeviceId: OWNER, stream }, Date.now())).toBe(true);
	await applyAll();
	expect(titles()).toContain("new text");
	expect(waiting(TWO)).toBeUndefined();
	expect(listed()).toEqual([]);
});

describe("a change that no choice of a copy would settle", () => {
	const forgetCopies = () =>
		reader
			.prepare("UPDATE memory_items SET active = 0, deleted_at = ? WHERE import_key = ?")
			.run(NOW, TWO);
	const inUse = () =>
		reader
			.prepare("SELECT COUNT(*) FROM memory_items WHERE import_key = ? AND active = 1")
			.pluck()
			.get(TWO);

	it("lets everything behind it arrive, also what is on a later page", async () => {
		twoCopies(TWO);
		forgetCopies();
		written("new text", TWO);
		writtenMany(SPACE_PAGE_LIMIT + 1, "later");

		await applyAll();

		expect(titles().size).toBe(SPACE_PAGE_LIMIT + 1);
		expect(changesAfterSaved()).toBe(0);
		expect(inUse()).toBe(0);
		expect(listed()).toEqual([{ reason: "copies_not_settled", kind: "content" }]);
	});

	it("is listed as a deletion when it is one", async () => {
		const gone = written("peer text", TWO);
		twoCopies(TWO, SPACE);
		forgetCopies();
		remove(gone.id);
		written("later");

		await applyAll();

		expect(titles()).toContain("later");
		expect(inUse()).toBe(0);
		expect(listed()).toContainEqual({ reason: "copies_not_settled", kind: "deletion" });
	});

	it("passes a text beside a copy in a Space that this device lost", async () => {
		twoCopies(TWO);
		loseOtherSpace();
		written("new text", TWO);
		written("later");

		await applyAll();

		expect(titles()).toEqual(new Set(["copy one", "later"]));
		expect(listed()).toHaveLength(1);
		expect(changesAfterSaved()).toBe(0);
	});

	it("waits beside a lost copy until a person chooses, then is listed and stays listed", async () => {
		await shareThirdSpace();
		twoCopies(TWO, THIRD_SPACE);
		addMemory(reader, TWO, "copy in the lost Space", OTHER_SPACE);
		loseOtherSpace();
		written("new text", TWO);
		writtenMany(SPACE_PAGE_LIMIT + 1, "later");
		await applyAll();
		expect(waiting(TWO)?.reason).toBe("two_copies");
		expect(titles()).not.toContain(`later-${SPACE_PAGE_LIMIT}`);

		const { before, after } = reopenReader((store) => {
			const before = shownAbout(store);
			const [offer] = readDeviceCopyChoices(store, 10);
			use(store, offer?.choices[0]?.memory_id as number);
			return { before, after: shownAbout(store) };
		});
		expect(before).toMatch(/Waiting for your choice/);
		for (const shown of [before, after]) expect(shown).not.toMatch(/other|lost Space/);

		expect(goBackIfDue(reader, { peerDeviceId: OWNER, stream }, Date.now())).toBe(true);
		await applyAll();

		for (const _pass of ["the next one", "after a restart"]) {
			expect(titles()).toContain(`later-${SPACE_PAGE_LIMIT}`);
			expect(titles()).not.toContain("new text");
			expect(countExchangeWaiting(reader, { peerDeviceId: OWNER })).toBe(0);
			expect(listed()).toEqual([{ reason: "copies_not_settled", kind: "content" }]);
			expect(changesAfterSaved()).toBe(0);
			expect(reopenReader(shownAbout)).not.toMatch(/other|lost Space|Waiting/);
			await applyAll();
		}
	});

	it("stops waiting once the last copy in use is forgotten, at the next return", async () => {
		twoCopies(TWO);
		written("new text", TWO);
		await apply();
		expect(waiting(TWO)?.reason).toBe("two_copies");
		forgetCopies();

		expect(
			goBackIfDue(reader, { peerDeviceId: OWNER, stream }, Date.now() + GO_BACK_AFTER_MS),
		).toBe(true);
		await applyAll();

		expect(waiting(TWO)).toBeUndefined();
		expect(listed()).toEqual([{ reason: "copies_not_settled", kind: "content" }]);
		expect(changesAfterSaved()).toBe(0);
	});
});

/** Everything stored about the copies of one memory, the record of who made them included. */
function storedFor(key: string): string {
	const ids = "SELECT id FROM memory_items WHERE import_key = @key";
	const copyIds = `SELECT copy_id FROM memory_copy_identities WHERE memory_id IN (${ids})`;
	const rows = [
		"SELECT * FROM memory_items WHERE import_key = @key",
		`SELECT * FROM memory_copy_identities WHERE memory_id IN (${ids})`,
		`SELECT * FROM memory_copy_creations WHERE copy_id IN (${copyIds})`,
	].map((sql) => reader.prepare(sql).all({ key }));
	// The record of another device's changes is made only once there is one.
	const has = reader.prepare("SELECT 1 FROM sqlite_master WHERE name = 'memory_foreign_revisions'");
	if (has.get())
		rows.push(
			reader.prepare("SELECT * FROM memory_foreign_revisions WHERE entity_id = @key").all({ key }),
		);
	return JSON.stringify(rows);
}

const listed = () => reader.prepare("SELECT reason, kind FROM unapplied_changes").all();

/** A copy in a Space that the owner isn't in, of a memory whose key doesn't name its author. */
const staleCopy = (key: string) => addMemory(reader, key, "stale copy", THIRD_SPACE);

const startOver = () => forgetExchangePositions(reader, { stream });

describe("a change to a copy in a Space that isn't shared", () => {
	/** The memory moved twice, and this device's copy is still where it started. */
	function movedTwice(): void {
		staleCopy("key:moved");
		const moved = addMemory(owner, "key:moved", "moved", OTHER_SPACE);
		recordScopeReassignment(owner, {
			operationId: "move",
			memoryId: moved,
			oldScopeId: OTHER_SPACE,
			newScopeId: SPACE,
			deviceId: OWNER,
		});
		owner
			.prepare("UPDATE replication_ops SET created_at = ? WHERE entity_id = 'key:moved'")
			.run(nextTime());
	}

	it("is left out and listed for a move, and the 50 changes behind it arrive", async () => {
		movedTwice();
		writtenMany(50);
		const before = storedFor("key:moved");
		const next = page();
		expect(next.ops.map((op) => op.op_type)).toContain("reassign_scope");

		const result = await apply(next);

		expect(result.stopped).toBeNull();
		expect(result.applied).toBe(50);
		expect(listed()).toEqual([{ reason: "copy_in_unshared_space", kind: "move_new" }]);
		expect(storedFor("key:moved")).toEqual(before);
		expect(countExchangeWaiting(reader, { peerDeviceId: OWNER })).toBe(0);
		expect(changesAfterSaved()).toBe(0);
	});

	it("is left out and listed for an edit, and arrives once the copy is gone and read again", async () => {
		const copy = staleCopy("key:note");
		written("peer edit", "key:note");
		written("other");
		const before = storedFor("key:note");

		await apply();

		expect(titles()).toContain("other");
		expect(titles()).not.toContain("peer edit");
		expect(storedFor("key:note")).toEqual(before);
		expect(listed()).toEqual([{ reason: "copy_in_unshared_space", kind: "content" }]);
		expect(changesAfterSaved()).toBe(0);

		reader.prepare("DELETE FROM memory_items WHERE id = ?").run(copy);
		startOver();
		await apply();

		expect(titles()).toContain("peer edit");
		expect(listed()).toEqual([]);
	});

	it("is left out and listed for a deletion", async () => {
		const gone = written("peer text", "key:note");
		await apply();
		staleCopy("key:note");
		remove(gone.id);

		await apply();

		expect(listed()).toEqual([{ reason: "copy_in_unshared_space", kind: "deletion" }]);
		expect(changesAfterSaved()).toBe(0);
	});
});

describe("what the position passes", () => {
	const breakList = () =>
		reader.exec(`CREATE TRIGGER nolist BEFORE INSERT ON unapplied_changes
			BEGIN SELECT RAISE(ABORT, 'boom'); END`);

	it("is never past a left-out change that couldn't be listed", async () => {
		staleCopy("key:note");
		written("peer edit", "key:note");
		written("other");
		breakList();

		await apply();

		expect(titles()).toContain("other");
		expect(waiting("key:note")?.reason).toBe("apply_failed");
		expect(changesAfterSaved()).toBe(2);
	});

	/** Fills the list as far as one device may fill it. */
	const fillList = () =>
		reader
			.prepare(`INSERT INTO unapplied_changes (peer_device_id, pairing_instance, stream,
					change_token, kind, reason, path, copy_ids, first_seen_at, last_seen_at)
				WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000)
				SELECT ?, 'earlier', 'earlier', i, 'content', 'unreadable', 'inbound', '[]', ?, ? FROM n`)
			.run(OWNER, NOW, NOW);
	/** The peers that are marked as having more that isn't listed. */
	const marked = () =>
		reader
			.prepare("SELECT peer_device_id FROM unapplied_change_marks WHERE since IS NOT NULL")
			.pluck()
			.all();

	it("is past a left-out change that a full list has no room for, and marks the peer", async () => {
		staleCopy("key:note");
		written("peer edit", "key:note");
		written("other");
		fillList();

		await apply();

		expect(titles()).toContain("other");
		expect(changesAfterSaved()).toBe(0);
		expect(listed()).toHaveLength(1000);
		expect(marked()).toEqual([OWNER]);
	});

	it("is never past a change that a full list has no room for when the mark fails", async () => {
		staleCopy("key:note");
		written("peer edit", "key:note");
		written("other");
		fillList();
		reader.exec(`CREATE TRIGGER nomark BEFORE INSERT ON unapplied_change_marks
			BEGIN SELECT RAISE(ABORT, 'boom'); END`);

		await apply();

		expect(titles()).toContain("other");
		expect(waiting("key:note")?.reason).toBe("apply_failed");
		expect(changesAfterSaved()).toBe(2);
		expect(marked()).toEqual([]);
	});

	it("lists a change of a type that this version doesn't apply", async () => {
		written("from later");
		written("other");
		const next = page();
		const ops = next.ops.map((op, at) => (at ? op : { ...op, op_type: "from_later" }));

		await apply({ ...next, ops: ops as typeof next.ops });

		expect(titles()).toEqual(new Set(["other"]));
		expect(listed()).toEqual([{ reason: "unreadable", kind: "content" }]);
	});

	it("refuses a page that uses one change ID twice", async () => {
		writtenMany(2);
		const next = page();
		const ops = next.ops.map((op) => ({ ...op, op_id: next.ops[0]?.op_id as string }));

		await expect(apply({ ...next, ops })).rejects.toThrow("exchange_space_page_invalid");
		expect(titles().size).toBe(0);
	});

	it("is nothing of a Space whose Project is withdrawn here", async () => {
		writtenMany(2);
		recordProjectScopeWithdrawal(reader, {
			scopeId: SPACE,
			canonicalProjectIdentity: "garden",
			groupId: GROUP,
			now: NOW,
		});

		const result = await apply();

		expect(result.stopped).toBe("refused");
		expect(titles().size).toBe(0);
		expect(saved().position).toBeNull();
	});
});

describe("a change that fails", () => {
	it("waits, while the others are stored", async () => {
		writtenMany(3);
		written("broken");
		writtenMany(3, "later");
		breakOn("broken", "boom");

		const result = await apply();

		expect(result.stopped).toBeNull();
		expect(result.applied).toBe(6);
		expect(waiting("key:broken")?.reason).toBe("apply_failed");
		expect(changesAfterSaved()).toBe(7);
	});

	it("is tried again only after a while", async () => {
		written("broken");
		const repair = breakOn("broken", "boom");
		await apply();
		repair();

		await apply();
		expect(titles()).not.toContain("broken");

		reader
			.prepare("UPDATE exchange_waiting SET tried_at = ?")
			.run(new Date(Date.now() - APPLY_RETRY_MS - 1).toISOString());
		await apply();
		expect(titles()).toContain("broken");
		expect(countExchangeWaiting(reader, { peerDeviceId: OWNER })).toBe(0);
	});

	it("is tried on every pass while it only lacks information", async () => {
		written("early");
		const repair = breakOn("early", "project_space_records_unconfirmed");
		await apply();
		expect(waiting("key:early")?.reason).toBe("missing_information");
		repair();

		await apply();

		expect(titles()).toContain("early");
	});

	it("ends the page when the computer fails, and notes nothing", async () => {
		writtenMany(12);
		written("unlucky");
		written("behind");
		breakOn("unlucky", "database or disk is full");

		const result = await apply();

		expect(result.stopped).toBe("device_failed");
		expect(titles()).toContain("memory-11");
		expect(titles()).not.toContain("unlucky");
		expect(countExchangeWaiting(reader, { peerDeviceId: OWNER })).toBe(0);
		expect(changesAfterSaved()).toBe(14 - 10);
	});

	it("is found change by change when the whole apply throws", async () => {
		writtenMany(3);
		written(EXPLODES);
		writtenMany(3, "later");

		const result = await apply();

		expect(result.stopped).toBeNull();
		expect(result.applied).toBe(6);
		expect(waiting(`key:${EXPLODES}`)?.reason).toBe("apply_failed");
		expect(changesAfterSaved()).toBe(7);
		expect(vi.mocked(applyReplicationOps).mock.calls.length).toBeGreaterThan(1);
	});

	it("stops the page when no more waiting changes can be noted", async () => {
		fillExchangeWaiting(reader, { peerDeviceId: OWNER, stream: spaceStream(OTHER_SPACE) });
		writtenMany(12);
		written("broken");
		written("behind");
		breakOn("broken", "boom");

		const result = await apply();

		expect(result.stopped).toBe("list_full");
		expect(waiting("key:broken")).toBeUndefined();
		expect(changesAfterSaved()).toBe(14 - 10);
	});
});

function fakeClock(): void {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date"] });
	});
	afterEach(() => {
		vi.useRealTimers();
	});
}

const HOUR = 60 * 60_000;
const MINUTE = 60_000;
const key = { peerDeviceId: OWNER, stream };

/** Moves the clock, and reads the records again as the daemon would. */
async function later(milliseconds: number): Promise<void> {
	vi.setSystemTime(Date.now() + milliseconds);
	await confirmRecords(owner);
	await confirmRecords(reader);
}
const counts = () =>
	reader.prepare("SELECT op_id AS opId, tries FROM exchange_failures").all() as {
		opId: string;
		tries: number;
	}[];

async function pass(times: number, apart: number, next = () => page()): Promise<void> {
	for (let index = 0; index < times; index++) {
		// The entry counts as due, so that the change is tried again whatever the clock says.
		reader.prepare("UPDATE exchange_waiting SET tried_at = '2000-01-01T00:00:00.000Z'").run();
		await apply(next());
		await later(apart);
	}
}

function broken() {
	const change = written("broken");
	breakOn("broken", "boom");
	return change;
}

describe("a change that keeps failing", () => {
	fakeClock();

	it("is left out and listed after ten tries over a day, and the Space goes on", async () => {
		broken();
		writtenMany(2, "later");

		await pass(9, 3 * HOUR);
		expect(waiting("key:broken")?.reason).toBe("apply_failed");
		expect(listed()).toEqual([]);
		await pass(1, 0);

		expect(listed()).toEqual([{ reason: "failed_repeatedly", kind: "content" }]);
		expect(waiting("key:broken")).toBeUndefined();
		expect(counts()).toEqual([]);
		expect(changesAfterSaved()).toBe(0);
	});

	it("is listed as a deletion when it is one", async () => {
		const doomed = written("doomed");
		await apply();
		reader.exec(`CREATE TRIGGER keep BEFORE UPDATE ON memory_items
			WHEN OLD.title = 'doomed' AND NEW.deleted_at IS NOT NULL
			BEGIN SELECT RAISE(ABORT, 'boom'); END`);
		remove(doomed.id);

		await pass(10, 3 * HOUR);

		expect(listed()).toEqual([{ reason: "failed_repeatedly", kind: "deletion" }]);
	});

	it("is not left out within a day, however often it was tried", async () => {
		broken();

		await pass(20, 3 * MINUTE);

		expect(counts()).toMatchObject([{ tries: 20 }]);
		expect(listed()).toEqual([]);
	});

	it("counts only tries that are two minutes apart, also after the clock jumped ahead", async () => {
		broken();
		await pass(1, 48 * HOUR);

		await pass(20, MINUTE / 2);

		expect(counts()).toMatchObject([{ tries: 6 }]);
		expect(listed()).toEqual([]);
	});

	it("starts its day over when the clock was set back", async () => {
		broken();
		await pass(8, 3 * HOUR);
		await later(-48 * HOUR);

		await pass(4, 3 * MINUTE);

		expect(counts()).toMatchObject([{ tries: 11 }]);
		expect(listed()).toEqual([]);
	});

	it("is not counted when the computer fails or information is missing", async () => {
		written("locked");
		written("early");
		breakOn("locked", "database is locked");
		breakOn("early", "project_space_records_unconfirmed");

		await pass(12, 3 * HOUR);

		expect(counts()).toEqual([]);
		expect(listed()).toEqual([]);
	});
});

describe("the count of a failing change", () => {
	fakeClock();

	it("stays while an earlier change holds the position behind the one left out", async () => {
		const pickOne = twoCopies(TWO);
		written("new text", TWO);
		broken();
		await pass(10, 3 * HOUR);
		expect(waiting("key:broken")).toBeUndefined();

		// Read again from the held position, at once and much later.
		await pass(2, 0);
		await pass(1, 3 * HOUR);

		expect(waiting("key:broken")).toBeUndefined();
		expect(listed()).toEqual([{ reason: "failed_repeatedly", kind: "content" }]);
		pickOne();
		await apply();
		expect(titles()).toContain("new text");
		expect(countExchangeWaiting(reader, { peerDeviceId: OWNER })).toBe(0);
		expect(counts()).toEqual([]);
		expect(changesAfterSaved()).toBe(0);
	});

	it.each([1, 2])("counts once when it is sent with %i hashes behind its ID", async (hashes) => {
		const change = broken();
		await pass(1, 3 * MINUTE);

		const next = page();
		await pass(1, 0, () => ({
			...next,
			ops: next.ops.map((op) => ({
				...op,
				op_id: op.op_id + longerIdOf(op).slice(op.op_id.length).repeat(hashes),
			})),
		}));

		expect(counts()).toEqual([{ opId: change.op, tries: 2 }]);
	});

	it("isn't counted or left out while the list of counts is full", async () => {
		const add = reader.prepare(`INSERT INTO exchange_failures (peer_device_id, stream, op_id,
				memory_key, op_type, clock_rev, tries, first_failed_at, last_failed_at)
			VALUES (?, 'space:elsewhere', ?, 'key', 'upsert', 1, 1, ?, ?)`);
		for (let index = 0; index < EXCHANGE_FAILURES_LIMIT; index++)
			add.run(OWNER, `op-${index}`, NOW, NOW);
		broken();

		await pass(12, 3 * HOUR);

		expect(counts()).toHaveLength(EXCHANGE_FAILURES_LIMIT);
		expect(waiting("key:broken")?.reason).toBe("apply_failed");
		expect(listed()).toEqual([]);
	});

	it("keeps its count over a return to the position, and loses it when reading starts over", async () => {
		broken();
		await pass(2, 3 * MINUTE);

		goBackToPosition(reader, key);
		expect(counts()).toMatchObject([{ tries: 2 }]);

		forgetExchangePositions(reader, { stream });
		expect(counts()).toEqual([]);
	});

	it("loses its count when the pairing is deleted", async () => {
		broken();
		await pass(1, 0);

		deleteExchangePositions(reader, OWNER);

		expect(counts()).toEqual([]);
	});

	it("loses its count when the rules refuse the Space", async () => {
		broken();
		await pass(1, 3 * MINUTE);
		written("another");
		reader
			.prepare("UPDATE scope_memberships SET status = 'revoked' WHERE device_id = ?")
			.run(OWNER);

		await pass(1, 0);

		expect(counts()).toEqual([]);
	});

	it("loses its count when a newer version of the memory is stored", async () => {
		const change = broken();
		await pass(3, 3 * MINUTE);
		edit(change.id, "fixed");

		goBackToPosition(reader, key);
		await apply();

		expect(titles()).toContain("fixed");
		expect(counts()).toEqual([]);
	});
});

describe("returning from reading ahead", () => {
	it("is due as soon as a waiting change is stored while others wait", async () => {
		const pickOne = twoCopies(TWO);
		written("new text", TWO);
		written("broken");
		breakOn("broken", "boom");
		await apply();
		const key = { peerDeviceId: OWNER, stream };
		expect(goBackIfDue(reader, key)).toBe(false);
		pickOne();

		await apply();

		expect(goBackIfDue(reader, key)).toBe(true);
		expect(goBackIfDue(reader, key)).toBe(false);
	});

	it("lets the newer version of a memory through, when the failed one is not sent any more", async () => {
		const broken = written("broken");
		breakOn("broken", "boom");
		await apply();
		edit(broken.id, "fixed");
		await apply();
		expect(titles()).not.toContain("fixed");

		goBackIfDue(reader, { peerDeviceId: OWNER, stream }, Date.now() + GO_BACK_AFTER_MS + 1);
		await apply();

		expect(titles()).toContain("fixed");
		expect(changesAfterSaved()).toBe(0);
	});

	it("happens when an entry was not tried for a day", async () => {
		written("broken");
		breakOn("broken", "boom");
		await apply();
		await apply(page({ removalsOnly: true }));
		const key = { peerDeviceId: OWNER, stream };

		expect(goBackIfDue(reader, key)).toBe(false);
		expect(goBackIfDue(reader, key, Date.now() + GO_BACK_AFTER_MS + 1)).toBe(true);
		expect(saved().lookAhead).toBeNull();
		expect(countExchangeWaiting(reader, key)).toBe(0);
	});
});

const devices = () => ({
	scopeId: SPACE,
	writer: { deviceId: OWNER, pairingInstanceId: "writer-pairing" },
	reader: { deviceId: READER, pairingInstanceId: "reader-pairing" },
});

/** The reader has no position, asks for a start and saves what the owner gave. */
function begin() {
	startOver();
	const answer = startSpaceOver(owner, devices(), { now: new Date() });
	if (answer.answer !== "start") throw new Error(`no start: ${answer.answer}`);
	saveStart(reader, reading(), answer);
	return answer;
}

function nextStep(direct = false) {
	const asked = reading();
	const opened = openExchangeStream(reader, asked, {
		writerLogId: "log",
		acceptFilterHash: "a".repeat(64),
	});
	return nextStartOverStep(reader, asked, opened, { direct, now: new Date() });
}

/** The next page of removals, applied. Says where the page ends and how to save that it is read. */
async function applyRemovals() {
	const next = page({ removalsOnly: true });
	const applied = await applySpacePage(reader, {
		reading: reading(),
		page: next,
		localDeviceId: READER,
		options: inbound(),
		pace: newApplyPace(),
		startingOver: true,
	});
	const save = () =>
		saveRemovalsRead(reader, applied.reading, { more: next.more, stopped: applied.stopped });
	return { end: next.positions.at(-1)?.value, save };
}

const removals = async () => void (await applyRemovals()).save();

/** The owner's page of rows for a step, by default the one that the reader is at. */
function rowsPage(step: { others: boolean; mark: string; page: string } | null = rowsStep()) {
	if (!step) throw new Error("no rows step");
	const answer = nextSnapshotPage(owner, { ...devices(), ...step });
	if (answer.answer !== "snapshot_page") throw new Error(`no rows: ${answer.answer}`);
	return { step, answer };
}

function rowsStep() {
	const step = nextStep();
	if (step?.step !== "rows") throw new Error(`no rows step: ${step?.step}`);
	return step;
}

/** The first rows as the owner has them now, before the reader has read the removals. */
const rowsNow = ({ mark, page }: { mark: string; page: string }) =>
	rowsPage({ others: false, mark, page });

function rows({ step, answer } = rowsPage()) {
	const options = pairedSnapshotSender(reader, READER, OWNER);
	const from = { reading: reading(), localDeviceId: READER, direct: true };
	const input = { ...from, step, answer, options };
	return applyRowsPage(reader, input);
}

/** Makes removing the memory with this title here fail, as when information is missing. */
function holdRemoval(title: string): () => void {
	reader.exec(`CREATE TRIGGER held BEFORE UPDATE ON memory_items
		WHEN NEW.title = '${title}' AND NEW.active = 0
		BEGIN SELECT RAISE(ABORT, 'transfer_paused'); END`);
	return () => reader.exec("DROP TRIGGER held");
}

describe("starting a Space over", () => {
	it("removes what was removed, stores the rows and goes on from the mark", async () => {
		const gone = written("removed");
		written("kept");
		await apply();
		remove(gone.id);
		written("new");
		addMemory(reader, "key:mine", "only here");

		begin();
		await removals();
		expect(titles()).not.toContain("removed");
		expect(titles()).not.toContain("new");
		expect(rows().stopped).toBeNull();
		written("written since");
		await apply();

		expect(titles()).toEqual(new Set(["seed", "kept", "new", "only here", "written since"]));
		expect(nextStep()).toBeNull();
		expect(changesAfterSaved()).toBe(0);
	});

	it("reads no rows while a removal waits, and applies the removals behind it", async () => {
		const first = written("removed first");
		const second = written("removed second");
		await apply();
		remove(first.id);
		remove(second.id);
		const release = holdRemoval("removed first");

		begin();
		await removals();

		expect(titles()).not.toContain("removed second");
		expect(titles()).toContain("removed first");
		expect(nextStep()?.step).toBe("removals");
		expect(goBackIfDue(reader, { peerDeviceId: OWNER, stream }, Date.now())).toBe(false);
		release();
		await removals();

		expect(titles()).not.toContain("removed first");
		expect(nextStep()?.step).toBe("rows");
		expect(countExchangeWaiting(reader, { peerDeviceId: OWNER })).toBe(0);
	});

	it("keeps the removals of a start over when a waiting change would be tried again", async () => {
		const gone = written("removed");
		await apply();
		remove(gone.id);
		holdRemoval("removed");
		begin();
		await removals();
		const held = saved().lookAhead;
		const later = Date.now() + GO_BACK_AFTER_MS + 1;

		expect(goBackIfDue(reader, { peerDeviceId: OWNER, stream }, later)).toBe(false);

		expect(saved().lookAhead).toBe(held);
		expect(countExchangeWaiting(reader, { peerDeviceId: OWNER })).toBe(1);
	});
});

describe("the vectors of a Space that is read from its start", () => {
	const job = () => getMaintenanceJob(reader, VECTOR_MODEL_MIGRATION_JOB);
	const queued = () => {
		const ids = job()?.metadata?.pending_upsert_memory_ids ?? [];
		return reader
			.prepare(`SELECT title FROM memory_items
				WHERE id IN (SELECT value FROM json_each(?)) ORDER BY title`)
			.pluck()
			.all(JSON.stringify(ids));
	};
	const finishJob = () =>
		updateMaintenanceJob(reader, VECTOR_MODEL_MIGRATION_JOB, { status: "completed", metadata: {} });
	const readFromStart = async () => {
		begin();
		await removals();
		expect(rows().stopped).toBeNull();
	};

	it("aren't queued again when nothing changed", async () => {
		written("kept");
		await readFromStart();
		expect(queued()).toEqual(["kept", "seed"]);
		finishJob();
		const before = job();

		await readFromStart();

		expect(job()).toEqual(before);
	});

	it("are queued for a memory that was added or changed since", async () => {
		const edited = written("old title");
		await readFromStart();
		finishJob();
		edit(edited.id, "new title");
		written("added");

		await readFromStart();

		expect(queued()).toEqual(["added", "new title"]);
		expect(job()?.metadata).toMatchObject({ trigger: "sync_incremental" });
	});

	it("are queued with each page, so stopping between two pages loses none", async () => {
		writtenMany(SNAPSHOT_PAGE_ITEMS);
		begin();
		await removals();

		expect(rows().stopped).toBeNull();

		expect(nextStep()?.step).toBe("rows");
		expect(new Set(queued())).toEqual(titles());
		expect(queued()).toHaveLength(SNAPSHOT_PAGE_ITEMS);
	});

	it("aren't queued for a page that couldn't be saved", async () => {
		written("kept");
		begin();
		await removals();
		reader.exec(`CREATE TRIGGER unsaved BEFORE UPDATE ON exchange_positions
			BEGIN SELECT RAISE(ABORT, 'not saved'); END`);

		expect(() => rows()).toThrow("not saved");

		expect(titles()).toEqual(new Set());
		expect(job()).toBeNull();
	});
});

describe("what a start over doesn't bring back", () => {
	it("goes on past a removal that waits for a person, and leaves that memory's row out", async () => {
		written("peer text", TWO);
		const early = rowsNow(begin());
		const id = owner.prepare("SELECT id FROM memory_items WHERE import_key = ?").pluck().get(TWO);
		remove(id as number);
		remove(id as number);
		twoCopies(TWO, SPACE);
		const before = storedFor(TWO);

		const read = await applyRemovals();
		// Neither removal holds the reading, so the pages behind this one can be read.
		expect(saved().lookAhead).toBe(read.end);
		read.save();

		expect(nextStep()?.step).toBe("rows");
		expect(waiting(TWO)?.reason).toBe("two_copies");
		expect(listed()).toEqual([{ reason: "two_copies", kind: "deletion" }]);
		// It counts once, as waiting.
		const visible = { visibleScopeIds: () => ["", SPACE, "other"] };
		expect(readUnappliedChanges(reader, visible)).toMatchObject({
			devices: [],
			hidden: { count: 0 },
		});
		expect(readWaitingChanges(reader, visible).devices).toMatchObject([{ count: 1 }]);
		expect(rows(early).stopped).toBeNull();
		expect(storedFor(TWO)).toBe(before);
	});

	it.each([
		["a memory", () => written("peer text", "key:gone").id],
		[
			"a memory that was moved into the Space",
			() => {
				const id = addMemory(owner, "key:gone", "peer text", OTHER_SPACE);
				recordScopeReassignment(owner, {
					operationId: "move",
					memoryId: id,
					oldScopeId: OTHER_SPACE,
					newScopeId: SPACE,
					deviceId: OWNER,
				});
				return id;
			},
		],
	])("doesn't store a row of %s whose removal it already read", async (_, make) => {
		const id = make();
		const early = rowsNow(begin());
		expect(early.answer.items.map((item) => item.entity_id)).toContain("key:gone");
		remove(id);

		await removals();
		rows(early);

		expect(titles()).not.toContain("peer text");
	});

	it("asks for a page of rows again when it may not be stored", async () => {
		written("peer text");
		begin();
		await removals();
		const asked = rowsPage();
		recordProjectScopeWithdrawal(reader, {
			scopeId: SPACE,
			canonicalProjectIdentity: "garden",
			groupId: GROUP,
			now: NOW,
		});

		const result = rows(asked);

		expect(result.stopped).toBe("project_withdrawn");
		expect(titles()).not.toContain("peer text");
		expect(rowsPage().step).toEqual(asked.step);
	});
});

describe("a row of a start over that fails to store", () => {
	fakeClock();

	async function asked(message = "boom") {
		written("broken");
		written("fine");
		const early = rowsNow(begin());
		await removals();
		const release = breakOn("broken", message);
		return { early, release };
	}

	it("holds the page, and the other rows arrive", async () => {
		const { early, release } = await asked();

		expect(rows().stopped).toBe("apply_failed");

		expect(titles()).toContain("fine");
		expect(rowsStep().page).toBe(early.step.page);
		release();
		expect(rows().stopped).toBeNull();
		expect(titles()).toContain("broken");
		expect(counts()).toEqual([]);
	});

	it("is listed and passed after ten tries over a day", async () => {
		await asked();
		for (let tries = 1; tries < 10; tries++) {
			expect(rows().stopped).toBe("apply_failed");
			await later(3 * HOUR);
		}

		expect(rows().stopped).toBeNull();

		expect(listed()).toEqual([{ reason: "failed_repeatedly", kind: "content" }]);
		expect(nextStep()).toBeNull();
		expect(counts()).toEqual([]);
	});

	it("isn't counted when the computer failed", async () => {
		await asked("database is locked");

		expect(() => rows()).toThrow("database is locked");

		expect(counts()).toEqual([]);
	});
});

const writingPeer = { deviceId: OWNER, publicKey: CANONICAL_PUBLIC_KEY };
const serve = () =>
	createExchangeServer({
		db: reader,
		localDeviceId: READER,
		localPublicKey: CANONICAL_PUBLIC_KEY,
		keysDir: join(dir, READER),
	});
const encode = (body: unknown) => new TextEncoder().encode(JSON.stringify(body));
const field = { position: "position", look_ahead: "look_ahead", older: "older_cursor" } as const;

/** The request that the owner sends for a page built from one of this device's places. */
async function write(
	from: SpaceReadFrom,
	{ removalsOnly = false, ...changed }: Record<string, unknown> = {},
) {
	const { ops, positions, more } = page({ from, removalsOnly: removalsOnly === true });
	const body = {
		space: SPACE,
		attempt: saved().attempt,
		pairing_instance_id: "writer-pairing",
		log_id: readExchangeLog(owner).logId,
		[field[from.kind]]: from.value,
		ops,
		positions,
		more,
		...changed,
	};
	return await serve()(writingPeer, "write", encode(body));
}

async function placeSaid(space = SPACE) {
	const answer = await serve()(writingPeer, "authorize", encode({ spaces: [space] }));
	return (answer.body.spaces as Record<string, unknown>[])[0] as Record<string, unknown>;
}

const older = (): SpaceReadFrom => ({ kind: "older", value: start });
const at = (value: unknown): SpaceReadFrom => ({ kind: "position", value: value as string });

/** This device with a position of an earlier release, as right after the upgrade. */
function upgraded(): void {
	reader
		.prepare(`INSERT INTO replication_cursors_v2
				(peer_device_id, scope_id, last_applied_cursor, updated_at) VALUES (?, ?, ?, ?)`)
		.run(OWNER, SPACE, start, NOW);
	// As after the upgrade, when the exchange first runs.
	reader.exec("UPDATE exchange_log SET older_wrote_at = NULL, older_positions_count = 1");
}

describe("a page that the peer writes", () => {
	beforeEach(upgraded);

	it("goes on from where an earlier release stopped, and then from the saved position", async () => {
		written("first");
		expect(await placeSaid()).toMatchObject({ position: null, older_cursor: start, attempt: 1 });

		const answer = await write(older());

		expect(answer.body).toMatchObject({ answer: "stored", space: SPACE, attempt: 1 });
		expect(answer.body).not.toHaveProperty("older_cursor");
		expect(answer.upsertMemoryIds).toHaveLength(1);
		expect(titles()).toContain("first");
		written("second");
		await write(at(answer.body.position));
		expect(titles()).toContain("second");
	});

	it("stores nothing when it was built from somewhere else", async () => {
		written("first");
		const stored = await write(older());
		written("second");
		for (const late of [
			await write(older()),
			await write(at(stored.body.position), { attempt: 7 }),
		])
			expect(late.body).toMatchObject({ answer: "stale", position: stored.body.position });
		expect(titles()).not.toContain("second");
	});

	it("is refused for a Space that isn't shared, with nothing more said", async () => {
		written("first");
		const answer = await write(older(), { space: THIRD_SPACE });
		expect(answer.body).toEqual({ answer: "no", space: THIRD_SPACE });
	});

	it("stores only removals while the content of the Space waits", async () => {
		const { id } = written("first");
		const stored = await write(older());
		remove(id);
		written("second");
		// The records can't be confirmed, so content waits.
		await refreshProjectSpaceCache(
			reader,
			{ coordinatorId: authorityId(COORDINATOR), groupId: GROUP },
			async () => {
				throw new Error("coordinator unreachable");
			},
		);

		const whole = await write(at(stored.body.position));
		const removals = await write(at(stored.body.position), { removalsOnly: true });

		expect(whole.body).toEqual({ answer: "removals_only", space: SPACE });
		expect(removals.body).toMatchObject({ answer: "stored", position: stored.body.position });
		expect(titles()).not.toContain("first");
		expect(titles()).not.toContain("second");
	});

	it("passes what this device's own filter refuses, as a page that is asked for does", async () => {
		reader
			.prepare("UPDATE sync_peers SET projects_exclude_json = ? WHERE peer_device_id = ?")
			.run(JSON.stringify(["garden"]), OWNER);
		written("first");

		const answer = await write(older());

		expect(answer.body).toMatchObject({ answer: "stored" });
		expect(answer.body.position).toEqual(expect.any(String));
		expect(titles()).not.toContain("first");
		written("second");
		expect((await apply()).stopped).toBeNull();
		expect(titles()).not.toContain("second");
		expect(changesAfterSaved()).toBe(0);
	});

	it("stores nothing more once this device doesn't take the page", async () => {
		writtenMany(45);
		let asked = 0;

		const result = await applySpacePage(reader, {
			reading: reading(),
			page: page(),
			localDeviceId: READER,
			options: inbound(),
			pace: newApplyPace(),
			now: () => 1_000 * asked,
			admit: () => asked++ === 0,
		});

		expect(result.stopped).toBe("refused");
		expect(result.applied).toBe(20);
		expect(changesAfterSaved()).toBe(25);
	});

	it("tries a waiting change again once reading ahead has reached the end", async () => {
		twoCopies(TWO);
		written("new text", TWO);
		const held = await write(older());
		expect(held.body).toMatchObject({ answer: "stored", position: null, older_cursor: start });
		reader
			.prepare("UPDATE exchange_waiting SET tried_at = ?")
			.run(new Date(Date.now() - 25 * 60 * 60_000).toISOString());

		const ahead = await write(older(), { removalsOnly: true });

		expect(ahead.body).toMatchObject({ answer: "stored", attempt: 2 });
		expect(ahead.body).not.toHaveProperty("look_ahead");
		expect(countExchangeWaiting(reader, { peerDeviceId: OWNER })).toBe(0);
	});

	it("isn't a page without its changes, places and whether the log goes on", async () => {
		written("first");
		for (const broken of [
			{ ops: undefined },
			{ positions: [{ after: 1 }] },
			{ more: "no" },
			{ log_id: "" },
			{ older_cursor: undefined },
		])
			expect((await write(older(), broken)).status).toBe(400);
		expect(titles()).not.toContain("first");
	});
});

/** A Space between the two moves, which this device was never in. */
const UNREAD_SPACE = "unread";
const READ_WAYS = [
	["that this device asks for", async () => (await apply()).stopped],
	[
		"that the peer writes",
		async () => ((await write(older())).body.answer === "stored" ? null : "no"),
	],
] as const;
const MEMORY_IDS = [
	["names its author", TWO],
	["doesn't name its author", "key:note"],
] as const;

describe.each(READ_WAYS)("a memory that moved on twice, in a page %s", (_way, readPage) => {
	/** This device got the memory in the first Space, which the author leaves after moving it on. */
	async function movedOn(key: string) {
		for (const db of [owner, reader])
			await confirmTestProjectSpaces(db, {
				coordinatorUrl: COORDINATOR,
				groupId: GROUP,
				records: { garden: OTHER_SPACE },
			});
		const id = addMemory(owner, key, "moved", OTHER_SPACE);
		const first = record(id);
		const op = owner.prepare("SELECT * FROM replication_ops WHERE op_id = ?").get(first);
		const got = applyReplicationOps(reader, [op as ReplicationOp], READER, undefined, inbound());
		expect(got).toMatchObject({ applied: 1, errors: [] });
		for (const db of [owner, reader]) await confirmRecords(db);
		for (const [from, to] of [
			[OTHER_SPACE, UNREAD_SPACE],
			[UNREAD_SPACE, SPACE],
		] as const)
			recordScopeReassignment(owner, {
				operationId: `to-${to}`,
				memoryId: id,
				oldScopeId: from,
				newScopeId: to,
				deviceId: OWNER,
			});
		owner
			.prepare("UPDATE replication_ops SET created_at = ? WHERE entity_id = ? AND op_id <> ?")
			.run(nextTime(), key, first);
		reader
			.prepare("DELETE FROM scope_memberships WHERE scope_id = ? AND device_id = ?")
			.run(OTHER_SPACE, OWNER);
		await refreshTestScopeRows(reader, {}, { keysDir: join(dir, READER) });
	}

	it.each(MEMORY_IDS)("is listed and changes nothing when its ID %s", async (_what, key) => {
		upgraded();
		await movedOn(key);
		written("behind the move");
		const before = storedFor(key);
		expect(page().ops.map(({ entity_id, op_type }) => [entity_id, op_type])).toEqual([
			[key, "reassign_scope"],
			["key:behind the move", "upsert"],
		]);

		expect(await readPage()).toBeNull();

		expect(titles()).toEqual(new Set(["behind the move"]));
		expect(storedFor(key)).toEqual(before);
		expect(listed()).toEqual([{ reason: "copy_in_unshared_space", kind: "move_new" }]);
		expect(changesAfterSaved()).toBe(0);
	});
});

describe("a written page that ends early", () => {
	beforeEach(upgraded);

	it("says what it stored before a later batch was refused", async () => {
		writtenMany(45);
		// Runs while the apply lets other requests be answered, after its first batch.
		setImmediate(() => forgetExchangePositions(reader, { peerDeviceId: OWNER }));

		const answer = await write(older());

		expect(answer.body).toMatchObject({ answer: "later" });
		expect(titles().size).toBe(20);
		expect(answer.upsertMemoryIds).toHaveLength(20);
	});
});

/** Sets this device's own Project filter for the peer. */
const filter = (include: string[], exclude: string[]) =>
	reader
		.prepare(
			"UPDATE sync_peers SET projects_include_json = ?, projects_exclude_json = ? WHERE peer_device_id = ?",
		)
		.run(toJson(include), toJson(exclude), OWNER);

/** How the peer's changes since the start reach the reader. */
/** How a memory's move to another Space reaches the reader, as a change and as a row. */
const WAYS = [
	[
		"as changes",
		async () => void (await apply()),
		async (id: number) => {
			recordScopeReassignment(owner, {
				operationId: "move",
				memoryId: id,
				oldScopeId: SPACE,
				newScopeId: OTHER_SPACE,
				deviceId: OWNER,
			});
			await apply();
		},
	],
	[
		"as the rows of a start over",
		async () => {
			begin();
			await removals();
			expect(rows().stopped).toBeNull();
		},
		// The row is written after the removals are read, so that only the rows show the move.
		async (id: number) => {
			begin();
			await removals();
			markMovedOut(id);
			expect(rows().stopped).toBeNull();
		},
	],
] as const;

/** Leaves the owner's memory as a received move does: inactive in the Space, saying where it went. */
function markMovedOut(id: number, from = SPACE, to = OTHER_SPACE): void {
	const key = owner.prepare("SELECT import_key FROM memory_items WHERE id = ?").pluck().get(id);
	const moved = {
		operation_id: "move",
		memory_id: key,
		revision: 2,
		side: "old",
		old_scope_id: from,
		new_scope_id: to,
	};
	owner
		.prepare(`UPDATE memory_items SET active = 0, deleted_at = ?, rev = 2, metadata_json = ?
			WHERE id = ?`)
		.run(NOW, toJson({ clock_device_id: OWNER, last_scope_reassignment: moved }), id);
}

/** [case, Projects included, excluded, whether the memory is taken]. Its Project is `garden`. */
const FILTERS = [
	["no filter", [], [], true],
	["its Project included", ["garden"], [], true],
	["another Project included", ["orchard"], [], false],
	["its Project excluded", [], ["garden"], false],
	["another Project excluded", [], ["orchard"], true],
] as const;

describe.each(WAYS)("this device's filter for the peer, %s", (_way, receive, receiveMove) => {
	it.each(FILTERS)(
		"takes a memory only when it may, with %s",
		async (_case, include, exclude, taken) => {
			written("new");
			filter([...include], [...exclude]);

			await receive();

			expect(titles().has("new")).toBe(taken);
			expect(listed()).toEqual([]);
			expect(countExchangeWaiting(reader, { peerDeviceId: OWNER })).toBe(0);
		},
	);

	it.each(FILTERS)(
		"removes a stored copy only when it may, with %s",
		async (_case, include, exclude, taken) => {
			const gone = written("removed");
			await apply();
			remove(gone.id);
			filter([...include], [...exclude]);

			await receive();

			expect(titles().has("removed")).toBe(!taken);
			expect(listed()).toEqual([]);
		},
	);

	it.each(FILTERS)("takes a move out of the Space, with %s", async (_case, include, exclude) => {
		const moved = written("moved");
		await apply();
		filter([...include], [...exclude]);

		await receiveMove(moved.id);

		expect(titles()).not.toContain("moved");
	});

	it("leaves out a private memory", async () => {
		const id = addMemory(owner, "key:private", "private");
		owner.prepare("UPDATE memory_items SET visibility = 'private' WHERE id = ?").run(id);
		record(id);

		await receive();

		expect(titles()).not.toContain("private");
		expect(listed()).toEqual([]);
	});
});

// Nothing shows that the third device wrote its memory, so a row that the filter takes is listed.
it("lists a row that can't be read and stores the others, with a filter set", async () => {
	written("readable");
	filter([], ["orchard"]);
	begin();
	await removals();
	const { step, answer } = rowsPage();
	const unreadable = { ...answer.items[0], entity_id: "key:unreadable", payload_json: {} };
	const items = [...answer.items, unreadable as unknown as (typeof answer.items)[number]];

	expect(rows({ step, answer: { ...answer, items } }).stopped).toBeNull();

	expect(titles()).toContain("readable");
	expect(listed()).toEqual([{ reason: "unreadable", kind: expect.any(String) }]);
});

it("asks the filter about a row whose move isn't out of this Space", async () => {
	const moved = written("moved");
	await apply();
	filter([], ["garden"]);
	begin();
	await removals();
	markMovedOut(moved.id, OTHER_SPACE, SPACE);

	expect(rows().stopped).toBeNull();

	expect(titles()).toContain("moved");
});

it.each(FILTERS)(
	"reads another device's row only when it may take it, with %s",
	async (_case, include, exclude, taken) => {
		const id = addMemory(owner, "key:theirs", "theirs");
		owner
			.prepare("UPDATE memory_items SET origin_device_id = 'third', metadata_json = ? WHERE id = ?")
			.run(toJson({ clock_device_id: "third" }), id);
		filter([...include], [...exclude]);
		begin();
		await removals();
		rows();
		const others = nextStep(true);
		if (others?.step !== "rows" || !others.others) throw new Error("no step for others' rows");

		expect(rows(rowsPage(others)).stopped).toBeNull();

		expect(listed()).toEqual(taken ? [{ reason: "author_not_checked", kind: "content" }] : []);
	},
);

it("starts a Space over once the filter is widened, so that the rows left out arrive", async () => {
	const open = () =>
		openExchangeStream(reader, reading(), {
			writerLogId: "log",
			acceptFilterHash: exchangeFilterHash(reader, OWNER),
		});
	written("left out");
	filter([], ["garden"]);
	open();
	begin();
	await removals();
	rows();
	expect(titles()).not.toContain("left out");

	filter([], []);
	expect(open().position).toBeNull();
	begin();
	await removals();
	rows();

	expect(titles()).toContain("left out");
});
