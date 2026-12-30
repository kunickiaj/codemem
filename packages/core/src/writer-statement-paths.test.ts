/**
 * A writer's statement on every outgoing and arriving path, between real stores with real device
 * keys. A statement changes no decision: these tests read only what is sent and what is kept.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	applyCoordinatorFreeOps,
	applyCoordinatorFreeSnapshot,
	coordinatorFreeOutboundOps,
	coordinatorFreeSendableNow,
} from "./coordinator-free-lane.js";
import { exportMemories, importMemories } from "./export-import.js";
import { backfillNarrativeFromBody } from "./maintenance/backfill-narrative.js";
import { recordPairAcceptance } from "./pair-acceptance.js";
import { readPairingInstanceId } from "./pairing-instance.js";
import { refreshTestScopeRows } from "./scope-membership-cache-test-fixtures.js";
import { MemoryStore } from "./store.js";
import { applyBootstrapSnapshot, mergeBootstrapSnapshot } from "./sync-bootstrap.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import type { RequestJsonExecutor } from "./sync-http-client.js";
import { ensureDeviceIdentity, loadPublicKey } from "./sync-identity.js";
import { syncOnce } from "./sync-pass.js";
import { updatePeerAddresses } from "./sync-peer-addresses.js";
import {
	applyReplicationOps,
	filterReplicationOpsForSyncWithStatus,
	getSyncResetState,
	keepWriterStatement,
	loadCoordinatorFreeSnapshotPage,
	loadMemorySnapshotPageForPeer,
	loadReplicationOpsSince,
	opsStillSendableToPeer,
	recordReplicationOp,
} from "./sync-replication.js";
import { initTestSchema } from "./test-utils.js";
import type { ReplicationOp, SyncMemorySnapshotItem } from "./types.js";
import { writerContentDigest } from "./writer-statement.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("./coordinator-settings.js", () => ({ coordinatorGap: () => null }));

const authorCheck = vi.hoisted(() => ({ enabled: false }));
vi.mock("./memory-author-switch.js", () => ({
	get MEMORY_AUTHOR_CHECK_ENABLED() {
		return authorCheck.enabled;
	},
}));

const SPACE = "space-writer";
const NOW = "2026-12-01T00:00:00.000Z";

interface Device {
	store: MemoryStore;
	id: string;
	keysDir: string;
	publicKey: string;
}

let directory: string;
let writer: Device;
let receiver: Device;
let third: Device;

function device(name: string): Device {
	const keysDir = join(directory, `${name}-keys`);
	const path = join(directory, `${name}.sqlite`);
	const db = new Database(path);
	initTestSchema(db);
	const [id] = ensureDeviceIdentity(db, { keysDir });
	db.close();
	const store = new MemoryStore(path, { keysDir });
	return { store, id, keysDir, publicKey: loadPublicKey(keysDir) ?? "" };
}

function pair(self: Device, other: Device): void {
	updatePeerAddresses(self.store.db, other.id, ["127.0.0.1:7337"], {
		pinnedFingerprint: fingerprintPublicKey(other.publicKey),
		publicKey: other.publicKey,
		replaceTrust: true,
	});
	recordPairAcceptance(self.store.db, other.id);
}

/** A Space that all three devices belong to, as each store would have it from the coordinator. */
function joinSpace({ store }: Device, members: Device[]): void {
	store.db
		.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, coordinator_id,
			group_id, membership_epoch, status, created_at, updated_at)
			VALUES (?, 'Team', 'team', 'coordinator', 'coordinator', 'group', 0, 'active', ?, ?)`)
		.run(SPACE, NOW, NOW);
	const member = store.db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status,
		membership_epoch, coordinator_id, group_id, updated_at)
		VALUES (?, ?, 'member', 'active', 0, 'coordinator', 'group', ?)`);
	for (const { id } of members) member.run(SPACE, id, NOW);
}

beforeEach(() => {
	authorCheck.enabled = false;
	directory = mkdtempSync(join(tmpdir(), "writer-statement-"));
	writeFileSync(join(directory, "config.json"), "{}");
	vi.stubEnv("CODEMEM_CONFIG", join(directory, "config.json"));
	writer = device("writer");
	receiver = device("receiver");
	third = device("third");
	const all = [writer, receiver, third];
	for (const self of all) for (const other of all) if (other !== self) pair(self, other);
});

afterEach(() => {
	for (const { store } of [writer, receiver, third]) store.close();
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

/** Every block but sync without a coordinator, which serves only a device with none. */
function inOneSpace(): void {
	beforeEach(async () => {
		const all = [writer, receiver, third];
		for (const self of all) joinSpace(self, all);
		// An exchange checks the key that each member is enrolled with.
		for (const self of all) await enrollMembers(self);
	});
}

async function enrollMembers(at: Device): Promise<void> {
	const members = [writer, receiver, third];
	const keys = Object.fromEntries(members.map(({ id, publicKey }) => [id, publicKey]));
	await refreshTestScopeRows(at.store.db, keys, { keysDir: at.keysDir, now: new Date() });
}

interface Written {
	title?: string;
	kind?: string;
	body?: string;
	tags?: string[];
	metadata?: Record<string, unknown>;
	project?: string;
	/** Null files the memory for sync without a coordinator. */
	space?: string | null;
}

/** A memory the writer saves, filed where it is to be sent from, with the op for that version. */
function write(input: Written = {}): { id: number; key: string } {
	const { store } = writer;
	const session = store.startSession({ cwd: directory, project: input.project ?? "alpha" });
	const id = store.remember(
		session,
		input.kind ?? "discovery",
		input.title ?? "A title",
		input.body ?? "A body",
		0.5,
		input.tags,
		{ visibility: "shared", ...input.metadata },
	);
	const space = input.space === undefined ? SPACE : input.space;
	if (space) {
		store.db.prepare("UPDATE memory_items SET scope_id = ? WHERE id = ?").run(space, id);
		recordReplicationOp(store.db, { memoryId: id, opType: "upsert", deviceId: writer.id });
	}
	const key = store.db.prepare("SELECT import_key FROM memory_items WHERE id = ?").pluck().get(id);
	return { id, key: String(key) };
}

/** A memory as releases before IDs named their creator stored it: no record of its creation. */
function writeWithOldId(): number {
	const { store } = writer;
	const session = store.startSession({ cwd: directory, project: "alpha" });
	const metadata = JSON.stringify({ clock_device_id: writer.id });
	const { lastInsertRowid } = store.db
		.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, import_key, scope_id,
			visibility, origin_device_id, metadata_json, rev, created_at, updated_at)
			VALUES (?, 'discovery', 'Old', 'A body', 'old-id', ?, 'shared', ?, ?, 1, ?, ?)`)
		.run(session, SPACE, writer.id, metadata, NOW, NOW);
	const id = Number(lastInsertRowid);
	recordReplicationOp(store.db, { memoryId: id, opType: "upsert", deviceId: writer.id });
	return id;
}

/** Another version of the writer's memory, made the way a local edit makes one. */
function rewrite(id: number, change: string): void {
	writer.store.db
		.prepare(`UPDATE memory_items SET ${change}, rev = rev + 1, updated_at = ? WHERE id = ?`)
		.run(new Date(Date.now() + 1000).toISOString(), id);
	recordReplicationOp(writer.store.db, { memoryId: id, opType: "upsert", deviceId: writer.id });
}

const writerOps = () => loadReplicationOpsSince(writer.store.db, null, 1000, writer.id)[0];

function windowOps(keysDir = writer.keysDir): ReplicationOp[] {
	const [ops] = filterReplicationOpsForSyncWithStatus(writer.store.db, writerOps(), receiver.id, {
		localDeviceId: writer.id,
		keysDir,
	});
	return ops.filter((op) => op.scope_id === SPACE);
}

const sendNow = (ops: ReplicationOp[]) =>
	opsStillSendableToPeer(writer.store.db, ops, receiver.id, writer.id, { keysDir: writer.keysDir });

/** Applies the writer's ops as they arrive over the wire. */
function receive(ops: ReplicationOp[], at = receiver) {
	const result = applyReplicationOps(
		at.store.db,
		JSON.parse(JSON.stringify(ops)),
		at.id,
		at.store.scanner,
		// What a sync exchange with the writer passes.
		{
			activityPeerDeviceId: writer.id,
			inboundScopeValidation: {
				peerDeviceId: writer.id,
				pinnedFingerprint: fingerprintPublicKey(writer.publicKey),
			},
			admittedPairing: readPairingInstanceId(at.store.db, writer.id),
			unappliedStream: SPACE,
		},
	);
	expect(result.errors).toEqual([]);
	return result;
}

function snapshotFrom(from: Device, to: Device) {
	const boundary = getSyncResetState(from.store.db, SPACE);
	const { items } = loadMemorySnapshotPageForPeer(from.store.db, {
		scopeId: SPACE,
		peerDeviceId: to.id,
		localDeviceId: from.id,
		generation: boundary.generation,
		snapshotId: boundary.snapshot_id,
		baselineCursor: boundary.baseline_cursor,
		keysDir: from.keysDir,
	});
	return { boundary, items };
}

function bootstrap(
	items: SyncMemorySnapshotItem[],
	boundary: ReturnType<typeof getSyncResetState>,
) {
	const wire = JSON.parse(JSON.stringify(items)) as SyncMemorySnapshotItem[];
	applyBootstrapSnapshot(
		receiver.store.db,
		writer.id,
		wire,
		{ reset_required: true, reason: "initial_bootstrap", scope_id: SPACE, ...boundary },
		receiver.store.scanner,
		{
			authorCheck: {
				localDeviceId: receiver.id,
				sender: {
					deviceId: writer.id,
					fingerprint: fingerprintPublicKey(writer.publicKey),
					pairingInstanceId: readPairingInstanceId(receiver.store.db, writer.id),
				},
			},
		},
	);
}

interface Signed {
	author_statement?: unknown;
}

interface Kept {
	import_key: string;
	payload: string;
	by_statement: number;
}

const kept = (at = receiver) =>
	at.store.db
		.prepare(`SELECT memory.import_key, statement.payload, statement.by_statement
			FROM memory_writer_statements AS statement
			JOIN memory_copy_identities AS copy USING (copy_id)
			JOIN memory_items AS memory ON memory.id = copy.memory_id ORDER BY memory.import_key`)
		.all() as Kept[];

const keptKeys = () => kept().map((row) => row.import_key);
/** The entry as it would be if its clock, or anyone who sent it, named this writer. */
const asWrittenBy =
	(writerId: string) =>
	<T extends { clock_device_id: string; payload_json: string | null }>(entry: T): T => {
		const payload = JSON.parse(entry.payload_json ?? "{}");
		const metadata = { ...payload.metadata_json, clock_device_id: writerId };
		return {
			...entry,
			clock_device_id: writerId,
			payload_json: JSON.stringify({ ...payload, metadata_json: metadata }),
		};
	};
const unsigned = <T extends object>({ author_statement: _, ...entry }: T & Signed) => entry as T;
const statementOf = (entry: { author_statement?: unknown } | undefined) =>
	entry?.author_statement as { payload: string; signature: string } | undefined;
const signedDigest = (payload: string) =>
	(JSON.parse(payload) as { content_sha256: string }).content_sha256;

/** Memories of the shapes that a store holds: saved by hand, observed, and summaries. */
const SHAPES: Array<[string, Written]> = [
	["saved by hand, without tags", {}],
	["saved with tags", { tags: ["zeta", "alpha"] }],
	[
		"observed",
		{
			kind: "feature",
			tags: ["feature", "parser", "parser-ts"],
			metadata: {
				subtitle: "Sub",
				narrative: "What happened",
				facts: ["one", "two"],
				concepts: ["parser"],
				files_read: ["src/parser.ts"],
				files_modified: [],
				prompt_number: 2,
			},
		},
	],
	[
		"a session summary without tags",
		{
			kind: "session_summary",
			metadata: { is_summary: true, request: "r", completed: "c", next_steps: "n" },
		},
	],
	["non-ASCII text", { title: "Überprüfung 工作 🚀", body: "İstanbul\n\tK" }],
	["a Project name with spaces around it", { project: "  beta  " }],
	["files and concepts but no tags", { metadata: { concepts: ["a b"], files_read: ["x/y/z.ts"] } }],
	[
		"a concept and a file that can't be turned into text, and no tags",
		{ metadata: { concepts: [{ toString: null }, "a b"], files_read: [{ toString: 1 }] } },
	],
	[
		"imported twice, with names at each level",
		{
			metadata: {
				import_metadata: {
					actor_id: "first",
					note: "kept",
					import_metadata: { actor_display_name: "Ada", origin_device_id: "elsewhere" },
				},
			},
		},
	],
	[
		"imported, with the earlier metadata as JSON text",
		{ metadata: { import_metadata: JSON.stringify({ actor_id: "first", note: "kept" }) } },
	],
];

// With the check on, a receiver that nobody told about the writer's person stores none.
describe.each([false, true])("the writer and a receiver, with the author check %s", (enabled) => {
	inOneSpace();
	beforeEach(() => {
		authorCheck.enabled = enabled;
	});
	const persons = () =>
		receiver.store.db.prepare("SELECT actor_id FROM memory_items").pluck().all();

	it.each(SHAPES)("over incremental ops, for a memory %s", (_label, shape) => {
		const { key } = write(shape);
		const sent = sendNow(windowOps());

		receive(sent);

		expect(statementOf(sent[0])).toBeDefined();
		expect(kept()).toEqual([
			{ import_key: key, payload: statementOf(sent[0])?.payload, by_statement: 0 },
		]);
		expect(persons()).toEqual([enabled ? null : expect.any(String)]);
	});

	it.each(SHAPES)("in a Space snapshot, for a memory %s", (_label, shape) => {
		const { key } = write(shape);
		const { items, boundary } = snapshotFrom(writer, receiver);

		bootstrap(items, boundary);

		expect(statementOf(items[0])).toBeDefined();
		expect(keptKeys()).toEqual([key]);
	});

	it.each(["ops", "snapshot"])(
		"and so does a device that passes on a memory received without tags, from %s",
		(path) => {
			write({ metadata: { concepts: ["parser"] } });
			const sent = sendNow(windowOps());
			if (path === "ops") receive(sent);
			else {
				const { items, boundary } = snapshotFrom(writer, receiver);
				bootstrap(items, boundary);
			}

			const [forwarded] = snapshotFrom(receiver, third).items;

			const payload = JSON.parse(forwarded?.payload_json ?? "{}");
			const version = { updatedAt: forwarded?.clock_updated_at ?? "" };
			expect(writerContentDigest(payload, version)).toBe(
				signedDigest(statementOf(sent[0])?.payload ?? "{}"),
			);
			expect(statementOf(forwarded)).toBeUndefined();
		},
	);
});

describe("a push from a direct exchange", () => {
	inOneSpace();

	it("carries the statement", async () => {
		write();
		const posted: ReplicationOp[] = [];
		const boundary = getSyncResetState(writer.store.db);
		/** A peer that reads nothing and takes what is pushed. */
		const requestExecutor: RequestJsonExecutor = async (method, url, options = {}) => {
			if (new URL(url).pathname === "/v1/status")
				return [
					200,
					{
						fingerprint: fingerprintPublicKey(receiver.publicKey),
						protocol_version: "2",
						sync_capability: "scoped",
						sync_features: [],
						sync_reset: { ...boundary, scope_id: null },
						authorized_scopes: [],
					},
				];
			if (method !== "POST")
				return [
					200,
					{
						...boundary,
						scope_id: null,
						reset_required: false,
						skipped: 0,
						ops: [],
						next_cursor: null,
					},
				];
			const { bodyBytes } = options.prepare?.() ?? options;
			posted.push(...JSON.parse(Buffer.from(bodyBytes ?? []).toString()).ops);
			return [200, { applied: posted.length, skipped: 0, errors: [] }];
		};

		await syncOnce(writer.store.db, receiver.id, ["http://push.example.test:47337"], {
			keysDir: writer.keysDir,
			scanner: writer.store.scanner,
			requestExecutor,
		});

		expect(posted.length).toBeGreaterThan(0);
		expect(posted.every((op) => statementOf(op))).toBe(true);
	});
});

describe("sync without a coordinator", () => {
	const lane = () => ({
		localDeviceId: writer.id,
		peerDeviceId: receiver.id,
		keysDir: writer.keysDir,
	});
	const from = () => ({
		localDeviceId: receiver.id,
		peerDeviceId: writer.id,
		peerFingerprint: fingerprintPublicKey(writer.publicKey),
	});

	function laneOps(): ReplicationOp[] {
		const window = coordinatorFreeOutboundOps(writer.store.db, writerOps(), lane()).allowed;
		return coordinatorFreeSendableNow(writer.store.db, window, lane());
	}

	const laneItems = () =>
		loadCoordinatorFreeSnapshotPage(writer.store.db, lane()).items as SyncMemorySnapshotItem[];

	it("carries the statement in ops and snapshot pages, and the receiver keeps it", () => {
		const first = write({ space: null });
		const ops = laneOps();
		applyCoordinatorFreeOps(receiver.store.db, JSON.parse(JSON.stringify(ops)), from());
		expect(statementOf(ops[0])).toBeDefined();
		expect(keptKeys()).toEqual([first.key]);

		const second = write({ space: null, title: "Second" });
		const items = laneItems();
		applyCoordinatorFreeSnapshot(receiver.store.db, JSON.parse(JSON.stringify(items)), {
			...from(),
			snapshotId: "snapshot-1",
		});

		expect(items.every((item) => statementOf(item))).toBe(true);
		expect(keptKeys()).toEqual([first.key, second.key].sort());
	});

	it("keeps the statement of an edit that changes what the tags come from", () => {
		const { id } = write({ space: null });
		applyCoordinatorFreeOps(receiver.store.db, laneOps(), from());

		writer.store.db
			.prepare(
				`UPDATE memory_items SET kind = 'bugfix', rev = rev + 1, updated_at = ? WHERE id = ?`,
			)
			.run(new Date(Date.now() + 1000).toISOString(), id);
		recordReplicationOp(writer.store.db, { memoryId: id, opType: "upsert", deviceId: writer.id });
		applyCoordinatorFreeOps(receiver.store.db, laneOps().slice(-1), from());

		expect(kept().map((row) => JSON.parse(row.payload).rev)).toEqual([2]);
	});

	it.each(["ops", "a snapshot"])(
		"drops the statement when a newer version arrives without one in %s",
		(path) => {
			const { id } = write({ space: null });
			applyCoordinatorFreeOps(receiver.store.db, laneOps(), from());
			expect(keptKeys()).toHaveLength(1);
			rewrite(id, "title = 'Edited'");

			if (path === "ops")
				applyCoordinatorFreeOps(receiver.store.db, laneOps().slice(-1).map(unsigned), from());
			else
				applyCoordinatorFreeSnapshot(receiver.store.db, laneItems().map(unsigned), {
					...from(),
					snapshotId: "snapshot-2",
				});

			expect(receiver.store.db.prepare("SELECT title FROM memory_items").pluck().all()).toEqual([
				"Edited",
			]);
			expect(kept()).toEqual([]);
		},
	);
});

describe("no statement goes out", () => {
	inOneSpace();

	it("for a memory another device wrote", () => {
		write();
		receive(sendNow(windowOps()));

		expect(snapshotFrom(receiver, third).items.map(statementOf)).toEqual([undefined]);
	});

	it("for a received memory whose clock names this device as its writer", () => {
		write();
		const { items, boundary } = snapshotFrom(writer, receiver);
		bootstrap(items.map(asWrittenBy(receiver.id)), boundary);

		const [passedOn] = snapshotFrom(receiver, third).items;

		expect(passedOn?.clock_device_id).toBe(receiver.id);
		expect(statementOf(passedOn)).toBeUndefined();
	});

	it("for a memory whose ID names no creator, also after its writer edits it", () => {
		const id = writeWithOldId();

		expect(windowOps().map(statementOf)).toEqual([undefined]);
		rewrite(id, "title = 'Edited'");

		expect(snapshotFrom(writer, receiver).items.map(statementOf)).toEqual([undefined]);
	});

	it("for a memory created here once another device has changed it", () => {
		write();
		const [op] = windowOps().map(unsigned);
		const changed = asWrittenBy(writer.id)({ ...(op as ReplicationOp), clock_rev: 2 });
		const payload = JSON.parse(changed.payload_json as string);
		applyReplicationOps(
			writer.store.db,
			[
				{
					...changed,
					op_id: "from-third",
					device_id: third.id,
					payload_json: JSON.stringify({ ...payload, title: "Changed elsewhere" }),
				},
			],
			writer.id,
			writer.store.scanner,
		);

		const [sentOn] = snapshotFrom(writer, receiver).items;

		expect(JSON.parse(sentOn?.payload_json as string).title).toBe("Changed elsewhere");
		expect(statementOf(sentOn)).toBeUndefined();
	});

	it("for a row changed without a new revision's own clock", () => {
		const { id } = write();
		writer.store.db
			.prepare("UPDATE memory_items SET updated_at = '2030-01-01T00:00:00.000Z' WHERE id = ?")
			.run(id);

		expect(windowOps().map(statementOf)).toEqual([undefined]);
	});

	it("when the device key can't be read, and the content still goes", () => {
		write();

		const ops = windowOps(join(directory, "no-keys"));

		expect(ops).toHaveLength(1);
		expect(statementOf(ops[0])).toBeUndefined();
	});

	it.each([
		["a blob in a text column", "subtitle = x'0102'"],
		["text that isn't a list", "facts = '{\"a\":1}'"],
	])("for %s, and nothing throws", (_label, change) => {
		const { id } = write();
		writer.store.db.prepare(`UPDATE memory_items SET ${change} WHERE id = ?`).run(id);

		const ops = windowOps();

		expect(ops).toHaveLength(1);
		expect(statementOf(ops[0])).toBeUndefined();
		expect(snapshotFrom(writer, receiver).items.map(statementOf)).toEqual([undefined]);
	});

	it("on the second pass once the row no longer holds the version it was signed for", () => {
		const { id } = write();
		const window = windowOps();
		writer.store.db.prepare("UPDATE memory_items SET updated_at = 'later' WHERE id = ?").run(id);

		expect(sendNow(window).map(statementOf)).toEqual([undefined]);
	});
});

/** The writer's memory as another device could send it back: newer, and naming the writer. */
function fromElsewhere<T extends { clock_rev: number; payload_json: string | null }>(entry: T) {
	const payload = JSON.parse(entry.payload_json ?? "{}");
	return asWrittenBy(writer.id)({
		...unsigned(entry),
		clock_rev: entry.clock_rev + 1,
		clock_updated_at: new Date(Date.now() + 60_000).toISOString(),
		payload_json: JSON.stringify({ ...payload, title: "Changed elsewhere" }),
	} as T & { clock_device_id: string });
}

/** The writer takes another device's version of its own memory from a snapshot. */
function takeSnapshotFromElsewhere(apply: typeof applyBootstrapSnapshot) {
	const { items, boundary } = snapshotFrom(writer, receiver);
	expect(items.map(statementOf)).not.toContain(undefined);
	const sent = items.map(fromElsewhere);
	apply(
		writer.store.db,
		third.id,
		sent,
		{ reset_required: true, reason: "initial_bootstrap", scope_id: SPACE, ...boundary },
		writer.store.scanner,
	);
	return sent;
}

function takeOpFromElsewhere() {
	const [op] = windowOps();
	const sent = { ...fromElsewhere(op as ReplicationOp), op_id: "from-third", device_id: third.id };
	applyReplicationOps(writer.store.db, [sent], writer.id, writer.store.scanner);
}

const heldByWriter = () =>
	writer.store.db
		.prepare(`SELECT title, rev, updated_at, narrative,
			json_extract(metadata_json, '$.clock_device_id') AS clock
			FROM memory_items WHERE active = 1`)
		.all() as Array<Record<string, unknown>>;

const sentByWriter = () => snapshotFrom(writer, receiver).items.map(statementOf);

describe("no statement goes out for another device's version that names this device", () => {
	inOneSpace();

	it.each([
		["a first read or a re-read", applyBootstrapSnapshot],
		["a merged snapshot", mergeBootstrapSnapshot],
	])("when %s brings it for a memory created here", (_label, apply) => {
		write();

		const [sent] = takeSnapshotFromElsewhere(apply);

		expect(heldByWriter()).toEqual([
			expect.objectContaining({
				title: "Changed elsewhere",
				rev: sent?.clock_rev,
				updated_at: sent?.clock_updated_at,
				clock: writer.id,
			}),
		]);
		expect(sentByWriter()).toEqual([undefined]);
	});

	it("when an import brings it", () => {
		const { id } = write();
		const dbPath = writer.store.db.name;
		const file = exportMemories({ dbPath, allProjects: true, keysDir: writer.keysDir });
		for (const memory of file.memory_items) memory.title = "Changed elsewhere";

		// An import writes nothing over a memory that is here.
		importMemories(file, { dbPath });
		expect(heldByWriter()).toEqual([expect.objectContaining({ title: "A title" })]);
		writer.store.db.prepare("DELETE FROM memory_items WHERE id = ?").run(id);
		importMemories(file, { dbPath });

		expect(heldByWriter()).toEqual([expect.objectContaining({ title: "Changed elsewhere" })]);
		expect(sentByWriter()).toEqual([undefined]);
		// The imported row names no writer. It goes unsigned also once it names this device.
		writer.store.db
			.prepare("UPDATE memory_items SET metadata_json = json_set(metadata_json, ?, ?)")
			.run("$.clock_device_id", writer.id);

		expect(heldByWriter()).toEqual([expect.objectContaining({ clock: writer.id })]);
		expect(sentByWriter()).toEqual([undefined]);
	});

	it.each([
		["a snapshot", () => takeSnapshotFromElsewhere(applyBootstrapSnapshot)],
		["an op", takeOpFromElsewhere],
	])("after the narrative backfill rewrites what %s brought", (_label, take) => {
		const body = "## Completed\nShipped the parser\n\n## Learned\nQuotes need escaping";
		write({ kind: "session_summary", body, metadata: { is_summary: true } });
		take();

		expect(backfillNarrativeFromBody(writer.store.db)).toMatchObject({ updated: 1 });

		expect(heldByWriter()).toEqual([
			expect.objectContaining({ title: "Changed elsewhere", narrative: expect.any(String) }),
		]);
		expect(sentByWriter()).toEqual([undefined]);
	});
});

describe("no statement is kept", () => {
	inOneSpace();

	const sent = () => {
		write();
		return sendNow(windowOps());
	};

	it("for a copy that this device's scanner redacts", () => {
		write({ space: SPACE });
		const [op] = sendNow(windowOps());
		const secret = `ghp_${"a1B2".repeat(9)}`;
		writer.store.db.prepare("UPDATE memory_items SET body_text = ?").run(secret);
		const [leaked] = sendNow([op as ReplicationOp]);

		receive([leaked as ReplicationOp]);

		expect(statementOf(leaked)).toBeDefined();
		expect(receiver.store.db.prepare("SELECT body_text FROM memory_items").pluck().get()).not.toBe(
			secret,
		);
		expect(kept()).toEqual([]);
	});

	it("for a memory whose writer's codemem has no statement for its lists", () => {
		write({ metadata: { concepts: [{ toString: null }, "Sync"] } });
		const ops = sendNow(windowOps()).map((op) => unsigned(op));

		expect(receive(ops)).toMatchObject({ applied: 1 });

		const tags = receiver.store.db.prepare("SELECT tags_text FROM memory_items").pluck();
		expect(tags.all()).toEqual(["discovery sync"]);
		expect(kept()).toEqual([]);
	});

	it("when the content was changed on the way", () => {
		const [op] = sent();
		const payload = { ...JSON.parse(op?.payload_json ?? "{}"), title: "Another title" };

		receive([{ ...(op as ReplicationOp), payload_json: JSON.stringify(payload) }]);

		expect(receiver.store.db.prepare("SELECT title FROM memory_items").pluck().get()).toBe(
			"Another title",
		);
		expect(kept()).toEqual([]);
	});

	it("from a device other than the writer", () => {
		applyReplicationOps(receiver.store.db, sent(), receiver.id, receiver.store.scanner, {
			activityPeerDeviceId: third.id,
		});

		expect(kept()).toEqual([]);
	});

	it("without a current pin for the writer's key", () => {
		const ops = sent();
		updatePeerAddresses(receiver.store.db, writer.id, ["127.0.0.1:7337"], {
			pinnedFingerprint: fingerprintPublicKey(third.publicKey),
			publicKey: third.publicKey,
			replaceTrust: true,
		});

		// A sync exchange would stop before apply, so this hands the ops straight to it.
		applyReplicationOps(receiver.store.db, ops, receiver.id, receiver.store.scanner, {
			activityPeerDeviceId: writer.id,
		});
		expect(receiver.store.db.prepare("SELECT COUNT(*) FROM memory_items").pluck().get()).toBe(1);

		expect(kept()).toEqual([]);
	});

	it("for a copy filed in another Space than the statement names", () => {
		const [op] = sent();
		receive([op as ReplicationOp]);
		receiver.store.db.prepare("DELETE FROM memory_writer_statements").run();
		receiver.store.db.prepare("UPDATE memory_items SET scope_id = 'elsewhere'").run();
		const id = receiver.store.db.prepare("SELECT id FROM memory_items").pluck().get() as number;
		const from = { senderDeviceId: writer.id, scopeId: SPACE };

		keepWriterStatement(receiver.store.db, id, op as ReplicationOp, from);

		expect(kept()).toEqual([]);
	});

	it.each([
		["null", null],
		["a string", "statement"],
		["an empty object", {}],
		["a signature that is not the writer's", { payload: "{}", signature: "AA==" }],
	])("for %s in place of a statement, and the memory arrives as without one", (_label, value) => {
		const [op] = sent();

		receive([{ ...(op as ReplicationOp), author_statement: value }]);
		receive([{ ...(op as ReplicationOp), author_statement: undefined }], third);

		const rows = (at: Device) =>
			at.store.db
				.prepare("SELECT import_key, title, body_text, tags_text, rev, scope_id FROM memory_items")
				.all();
		expect(rows(receiver)).toEqual(rows(third));
		expect(rows(receiver)).toHaveLength(1);
		expect(kept()).toEqual([]);
	});
});

describe("a newer stored version without a statement removes it", () => {
	inOneSpace();

	const received = () => {
		const written = write();
		receive(sendNow(windowOps()));
		expect(keptKeys()).toEqual([written.key]);
		return written;
	};
	const latest = () =>
		windowOps()
			.slice(-1)
			.map(({ author_statement: _, ...op }) => op);
	const stored = () =>
		receiver.store.db.prepare("SELECT COUNT(*) FROM memory_writer_statements").pluck().get();

	it("when it arrives as an edit", () => {
		const { id } = received();
		rewrite(id, "title = 'Edited'");

		receive(latest());

		expect(stored()).toBe(0);
	});

	it("when it arrives as a deletion", () => {
		const { id } = received();
		writer.store.forget(id);

		receive(writerOps().filter((op) => op.op_type === "delete"));

		expect(receiver.store.db.prepare("SELECT active FROM memory_items").pluck().get()).toBe(0);
		expect(stored()).toBe(0);
	});

	it("when a snapshot replaces the copy", () => {
		const { id } = received();
		rewrite(id, "title = 'Edited'");
		const { items, boundary } = snapshotFrom(writer, receiver);

		bootstrap(
			items.map(({ author_statement: _, ...item }) => item),
			boundary,
		);

		expect(receiver.store.db.prepare("SELECT title FROM memory_items").pluck().all()).toEqual([
			"Edited",
		]);
		expect(stored()).toBe(0);
	});

	it("when this device changes the copy itself", () => {
		received();
		const id = receiver.store.db.prepare("SELECT id FROM memory_items").pluck().get() as number;

		receiver.store.forget(id);

		expect(stored()).toBe(0);
	});

	it("and a newer version with one replaces it", () => {
		const { id } = received();
		rewrite(id, "title = 'Edited'");

		receive(windowOps().slice(-1));

		expect(kept().map((row) => JSON.parse(row.payload).rev)).toEqual([2]);
	});
});

describe("a statement changes no decision", () => {
	inOneSpace();

	const rows = (at: Device) =>
		at.store.db
			.prepare(`SELECT import_key, title, body_text, tags_text, rev, updated_at, scope_id, active,
				origin_device_id, metadata_json FROM memory_items ORDER BY import_key`)
			.all();

	/** A new memory, an edit of it, and a deletion of another. */
	function history(): ReplicationOp[] {
		const edited = write({ title: "First" });
		const removed = write({ title: "Second" });
		rewrite(edited.id, "title = 'Edited'");
		writer.store.forget(removed.id);
		return windowOps();
	}

	it.each([false, true])("when the author check is %s", (enabled) => {
		authorCheck.enabled = enabled;
		const ops = history();
		expect(ops.some((op) => statementOf(op))).toBe(true);
		// The writer itself, and then a device that passes the writer's changes on.
		for (const sender of [writer, third]) {
			const apply = (at: Device, sent: ReplicationOp[]) =>
				applyReplicationOps(
					at.store.db,
					JSON.parse(JSON.stringify(sent)),
					at.id,
					at.store.scanner,
					{ activityPeerDeviceId: sender.id },
				);

			const withStatements = apply(receiver, ops);
			const without = apply(third, ops.map(unsigned));

			expect(withStatements).toEqual(without);
			expect(rows(receiver)).toEqual(rows(third));
		}
	});
});
