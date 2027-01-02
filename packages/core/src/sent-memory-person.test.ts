import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { applyCoordinatorFreeOps } from "./coordinator-free-lane.js";
import { connect, connectForWrite } from "./db.js";
import { connectAsEarlierRelease } from "./exclusive-store-upgrade-test-fixtures.js";
import { importMemories, readExport } from "./export-import.js";
import {
	change,
	type Db,
	FINGERPRINT,
	hold,
	MIA,
	openCheckedStore,
	pairingOf,
	receive,
	SELF,
	SELF_KEY,
	SPACE,
	START,
	TOM,
	text,
} from "./memory-author-check-test-fixtures.js";
import { missingMemoryAuthorTriggers } from "./memory-author-schema.js";
import { assign, confirm, recordBinding } from "./memory-author-test-fixtures.js";
import { recordCopyCreatedHere, recordForeignCopyChange } from "./memory-copy-provenance.js";
import { snapshotOwnershipPredicate } from "./memory-reads.js";
import { collectOperationalStatus } from "./operational-status.js";
import { assertAddDeviceIdentityAdoptionAllowed } from "./recipient-policy-onboarding.js";
import { applySchemaMigrations, SCHEMA_MIGRATIONS } from "./schema-migrations.js";
import { refreshTestScopeRows } from "./scope-membership-cache-test-fixtures.js";
import { arrivedWithoutPersonSql, sentMemoryNames } from "./sent-memory-person.js";
import { keptPersonNow } from "./sent-memory-person-test-fixtures.js";
import { MemoryStore } from "./store.js";
import { mergeBootstrapSnapshot } from "./sync-bootstrap.js";
import {
	filterReplicationOpsForSyncWithStatus,
	loadMemorySnapshotPageForPeer,
	recordReplicationOp,
	setSyncResetState,
} from "./sync-replication.js";
import type { ReplicationOp, SyncResetRequired } from "./types.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("./coordinator-settings.js", () => ({ coordinatorGap: () => null }));

/*
 * What this device sends on of a memory that it received, with the check of its author on and off.
 * Tom asks. He may read every Space here, so only the person that a memory names can hold it.
 */

const check = vi.hoisted(() => ({ on: true }));
// The stores here have a public key and no key file, which an export would need.
vi.mock("./sync-identity.js", async (original) => ({
	...(await original<typeof import("./sync-identity.js")>()),
	loadRuntimeSigningPublicKey: (db: Db) =>
		db.prepare("SELECT public_key FROM sync_device").pluck().get(),
}));
vi.mock("./memory-author-switch.js", () => ({
	get MEMORY_AUTHOR_CHECK_ENABLED() {
		return check.on;
	},
}));

const FIRST = "local:local";
const LANE = "local-default";
const RESET = { generation: 1, snapshot_id: "snapshot-1", baseline_cursor: null };
const PERSONAL = ["mia", "other", FIRST].map((person) => `personal:${person}`);

/** Whom somebody confirmed here for Mia's device: Ada, whose device this is, confirms it as her own. */
type Confirmed = "nobody" | "mia" | "ada";
const EVERYBODY = ["nobody", "mia", "ada"] as const;

let db: Db;
beforeEach(() => {
	check.on = true;
});
afterEach(() => db.close());

async function open({ on, confirmed }: { on: boolean; confirmed: Confirmed }) {
	check.on = on;
	db = await openCheckedStore();
	for (const scope of PERSONAL) {
		db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, coordinator_id,
			group_id, membership_epoch, status, created_at, updated_at)
			VALUES (?, ?, 'personal', 'coordinator', 'coordinator-1', 'group-1', 1, 'active', ?, ?)`).run(
			...[scope, scope, START, START],
		);
		for (const member of [SELF, MIA, TOM])
			db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status,
				membership_epoch, updated_at) VALUES (?, ?, 'member', 'active', 1, ?)`).run(
				...[scope, member, START],
			);
	}
	await refreshTestScopeRows(db, { [SELF]: SELF_KEY });
	for (const scope of [SPACE, ...PERSONAL]) setSyncResetState(db, RESET, scope);
	for (const [person, local] of [
		["ada", 1],
		["mia", 0],
	])
		db.prepare(`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
			VALUES (?, ?, ?, 'active', ?, ?)`).run(person, person, local, START, START);
	if (confirmed === "nobody") return;
	const store = { db, actorId: "ada" } as unknown as MemoryStore;
	assign(store, MIA, confirmed);
	if (confirmed === "ada") confirm(store, MIA, FINGERPRINT);
	else recordBinding(db, MIA);
}

interface Sent {
	person?: string | null;
	inMetadata?: string;
	visibility?: string;
	workspace: string | null;
	scope: string;
}

/** A memory arrives, then an update that can name other people and leaves out the visibility and workspace. */
const ARRIVALS: Sent[][] = [undefined, "", FIRST, "mia", "other"].flatMap((person) =>
	[undefined, FIRST, "mia", "other"].flatMap((inMetadata) =>
		[
			{ scope: SPACE, visibility: "shared", workspace: null },
			{ scope: "personal:mia", visibility: "private", workspace: null },
			{ scope: "personal:mia", visibility: "private", workspace: "personal:mia" },
		].flatMap((copy) => {
			const first = { person: "mia", ...copy };
			const named = { ...copy, person, inMetadata };
			// Without these, the stored ones stay, also where they don't fit the person it names.
			const bare = { person, inMetadata, scope: copy.scope, workspace: null };
			return [[named], [first, bare], [{ ...first, person: FIRST }, named]];
		}),
	),
);

const nameOf = (n: number) =>
	`memory-source-v1:${Buffer.from(MIA).toString("base64url")}:${String(n).padStart(8, "0")}-1111-4111-8111-111111111111`;
const describeArrival = (id: string) => ARRIVALS.find((_, n) => nameOf(n) === id);

function receiveAll(): string[] {
	ARRIVALS.forEach((arrival, n) => {
		arrival.forEach((sent, step) => {
			const payload = text(MIA, {
				actor_id: sent.person,
				metadata_json: { actor_id: sent.inMetadata },
				visibility: sent.visibility,
				workspace_id: sent.workspace,
				workspace_kind: sent.workspace ? "personal" : null,
				scope_id: sent.scope,
			});
			receive(db, MIA, [
				change(MIA, nameOf(n), { scope_id: sent.scope, clock_rev: 2 + step, payload }),
			]);
		});
	});
	return db.prepare("SELECT import_key FROM memory_items ORDER BY id").pluck().all() as string[];
}

const received = new Map<string, { ids: string[]; image: Buffer }>();

/** Opens a store that received every arrival. It is built once, and each caller gets a copy. */
async function openWithArrivals(options: Parameters<typeof open>[0]): Promise<string[]> {
	const key = JSON.stringify(options);
	const built = received.get(key);
	if (built) {
		check.on = options.on;
		db = new Database(built.image) as Db;
		return built.ids;
	}
	await open(options);
	const ids = receiveAll();
	received.set(key, { ids, image: db.serialize() });
	return ids;
}

const spaceOf = (id: string) =>
	db.prepare("SELECT scope_id FROM memory_items WHERE import_key = ?").pluck().get(id) as string;

/** The change that an edit made on this device records for a copy. */
function editHere(id: string): ReplicationOp {
	const memoryId = db
		.prepare("UPDATE memory_items SET rev = rev + 1 WHERE import_key = ? RETURNING id")
		.pluck()
		.get(id) as number;
	const opId = recordReplicationOp(db, { memoryId, opType: "upsert", deviceId: SELF });
	return db.prepare("SELECT * FROM replication_ops WHERE op_id = ?").get(opId) as ReplicationOp;
}

const deletionOf = (id: string) =>
	change(MIA, id, { op_type: "delete", scope_id: spaceOf(id), clock_rev: 6 });

/** The notice that a memory left the local default Space, which peers of that Space get. */
const noticeOf = (id: string) =>
	change(MIA, id, {
		op_type: "reassign_scope",
		scope_id: LANE,
		payload: {
			...{ operation_id: "move-1", memory_id: id, revision: 5, side: "old" },
			...{ old_scope_id: LANE, new_scope_id: spaceOf(id) },
		},
	});

/** Which of the received memories Tom gets or may change, in each way there is. */
function openToTom(ids: string[]) {
	const passes = (op: ReplicationOp, options: { applyScopeFilter?: boolean } = {}) => {
		const [sent] = filterReplicationOpsForSyncWithStatus(db, [op], TOM, {
			localDeviceId: SELF,
			supportsReassignScope: true,
			...options,
		});
		return sent.length > 0;
	};
	const items = [SPACE, ...PERSONAL].flatMap(
		(scopeId) =>
			loadMemorySnapshotPageForPeer(db, {
				...{ peerDeviceId: TOM, scopeId, limit: 5000, generation: 1 },
				...{ snapshotId: "snapshot-1", baselineCursor: null },
			}).items,
	);
	return {
		deletions: ids.filter((id) => passes(deletionOf(id))),
		"received deletions": ids.filter((id) => passes(deletionOf(id), { applyScopeFilter: false })),
		"move notices": ids.filter((id) => passes(noticeOf(id))),
		snapshots: items.map((item) => item.entity_id),
		changes: ids.filter((id) => passes(editHere(id))),
	};
}

async function compare(confirmed: Confirmed) {
	const run = async (on: boolean) => {
		const ids = await openWithArrivals({ on, confirmed });
		const result = { ids, open: openToTom(ids) };
		if (!on) db.close();
		return result;
	};
	return { off: await run(false), on: await run(true) };
}

it.each(EVERYBODY)(
	"opens nothing more to a peer, with %s confirmed",
	async (who) => {
		const { off, on } = await compare(who);
		expect(on.ids).toEqual(off.ids);
		for (const [way, without] of Object.entries(off.open)) {
			const now = on.open[way as keyof typeof on.open];
			const added = now.filter((id) => !without.includes(id));
			expect({ way, added: added.map(describeArrival) }).toEqual({ way, added: [] });
			// Each way lets some of them through and holds others, so both answers were compared.
			expect(without.length).toBeGreaterThan(0);
			expect(without.length).toBeLessThan(off.ids.length);
		}
	},
	30_000,
);

const FIRST_IDENTITY = `local:${SELF}`;
const arrive = (payload: object, id = nameOf(0)) =>
	receive(db, MIA, [change(MIA, id, { payload: text(MIA, payload) })]);
const idOf = (id = nameOf(0)) =>
	db.prepare("SELECT id FROM memory_items WHERE import_key = ?").pluck().get(id) as number;
const kept = () => db.prepare("SELECT * FROM sent_memory_persons").all();

it.each([true, false])(
	"refuses to replace an Identity that a received memory names, with the check %s",
	async (on) => {
		check.on = on;
		db = await openCheckedStore();
		const adopt = () => assertAddDeviceIdentityAdoptionAllowed(db, "ada", SELF);
		arrive({ actor_id: "mia" });
		expect(adopt).not.toThrow();
		arrive({ actor_id: FIRST_IDENTITY }, nameOf(1));
		expect(adopt).toThrow("invite_identity_conflict");
	},
);

it("keeps no row when everything that arrived is stored", async () => {
	await open({ on: true, confirmed: "mia" });
	arrive({ actor_id: "other" });
	expect(kept()).toHaveLength(1);
	receive(db, MIA, [
		change(MIA, nameOf(0), { clock_rev: 6, payload: text(MIA, { actor_id: "mia" }) }),
	]);
	expect(kept()).toEqual([]);
});

it("keeps the row through an edit and a deletion, and drops it with the copy", async () => {
	await open({ on: true, confirmed: "nobody" });
	arrive({ actor_id: FIRST });
	const before = kept();
	expect(before).toHaveLength(1);
	db.prepare("UPDATE memory_items SET title = 'Edited', rev = rev + 1").run();
	receive(db, MIA, [change(MIA, nameOf(0), { op_type: "delete", clock_rev: 8 })]);
	expect(db.prepare("SELECT active FROM memory_items").pluck().get()).toBe(0);
	expect(kept()).toEqual(before);
	db.prepare("DELETE FROM memory_items").run();
	expect(kept()).toEqual([]);
});

/** Which deletions Tom gets when each received memory is forgotten here. */
async function forgottenForTom(on: boolean, confirmed: Confirmed) {
	const ids = await openWithArrivals({ on, confirmed });
	const store = Object.assign(Object.create(MemoryStore.prototype) as MemoryStore, {
		...{ db, deviceId: SELF },
	});
	for (const id of ids) store.forget(idOf(id));
	const deletions = db
		.prepare("SELECT * FROM replication_ops WHERE op_type = 'delete' AND device_id = ?")
		.all(SELF) as ReplicationOp[];
	const [sent] = filterReplicationOpsForSyncWithStatus(db, deletions, TOM, { localDeviceId: SELF });
	return { recorded: deletions.length, sent: sent.map((op) => op.entity_id), rows: kept().length };
}

it.each(EVERYBODY)(
	"sends the deletions that Forget records to no other devices, with %s confirmed",
	async (who) => {
		const off = await forgottenForTom(false, who);
		db.close();
		const on = await forgottenForTom(true, who);
		expect(on.recorded).toBe(off.recorded);
		expect(on.rows).toBeGreaterThan(0);
		// Mia's personal Space doesn't fit Ada, so what is private in it stays held.
		if (who === "ada") expect(off.sent).toEqual(expect.arrayContaining(on.sent));
		else expect(on.sent).toEqual(off.sent);
		expect(off.sent.length).toBeGreaterThan(0);
		expect(off.sent.length).toBeLessThan(off.recorded);
		db.prepare("DELETE FROM memory_items").run();
		expect(kept()).toEqual([]);
	},
);

const SECRET = "someone-only-claimed";

it("never sends, exports or lists the person that a memory named", async () => {
	const written = vi.fn();
	for (const method of ["log", "info", "warn", "error", "debug"] as const)
		vi.spyOn(console, method).mockImplementation(written);
	for (const stream of [process.stdout, process.stderr])
		vi.spyOn(stream, "write").mockImplementation((text) => !!written(String(text)) || true);
	await open({ on: true, confirmed: "nobody" });
	arrive({ actor_id: SECRET, metadata_json: { actor_id: SECRET } });
	expect(JSON.stringify(kept())).toContain(SECRET);
	expect(sentMemoryNames(db, SECRET)).toBe(true);
	const errors: unknown[] = [];
	try {
		assertAddDeviceIdentityAdoptionAllowed(db, "ada", SELF);
	} catch (error) {
		errors.push(String(error));
	}
	const edit = editHere(nameOf(0));
	const sent = filterReplicationOpsForSyncWithStatus(db, [edit], TOM, { localDeviceId: SELF })[0];
	const page = loadMemorySnapshotPageForPeer(db, {
		...{ peerDeviceId: TOM, scopeId: SPACE, limit: 10, generation: 1 },
		...{ snapshotId: "snapshot-1", baselineCursor: null },
	});
	expect([sent.length, page.items.length]).toEqual([1, 1]);
	expect(
		JSON.stringify([
			edit,
			sent,
			page,
			readExport(db, { allProjects: true }),
			collectOperationalStatus(db),
		]),
	).not.toContain(SECRET);
	expect(JSON.stringify([errors, written.mock.calls])).not.toContain(SECRET);
	vi.restoreAllMocks();
});

/** A memory that somebody wrote on this device. */
function writeHere(): number {
	const id = hold(db, "written-here", { origin_device_id: SELF, actor_id: "ada" });
	db.transaction(() => recordCopyCreatedHere(db, id))();
	return id;
}

const LOSSES = {
	trigger: "DROP TRIGGER sent_memory_persons_forget",
	table: "DROP TRIGGER sent_memory_persons_forget; DROP TABLE sent_memory_persons",
};

it.each(Object.entries(LOSSES))("holds received copies once the %s is lost", async (_, loss) => {
	await open({ on: true, confirmed: "nobody" });
	arrive({ actor_id: "mia" });
	receive(db, MIA, [
		change(MIA, nameOf(1), {
			scope_id: "personal:mia",
			payload: text(MIA, {
				...{ actor_id: "mia", visibility: "private", scope_id: "personal:mia" },
				...{ workspace_id: "personal:mia", workspace_kind: "personal" },
			}),
		}),
	]);
	const own = writeHere();
	const ids = [nameOf(0), nameOf(1)];
	const tomGets = () => openToTom([...ids, "written-here"]);
	expect(tomGets().changes).toEqual([nameOf(0), "written-here"]);
	expect(sentMemoryNames(db, FIRST_IDENTITY)).toBe(false);
	db.exec(loss);
	expect(missingMemoryAuthorTriggers(db).length).toBeGreaterThan(0);
	const now = tomGets();
	expect(now.changes).toEqual(["written-here"]);
	expect(now.snapshots).toEqual(["written-here"]);
	expect(now.deletions).toEqual([nameOf(0), "written-here"]);
	expect(now["move notices"]).not.toContain(nameOf(1));
	expect(keptPersonNow(db, own)).toBeNull();
	expect(sentMemoryNames(db, FIRST_IDENTITY)).toBe(true);
	check.on = false;
	expect(keptPersonNow(db, idOf())).toBeNull();
	expect(sentMemoryNames(db, FIRST_IDENTITY)).toBe(false);
});

it.each(Object.entries(LOSSES))(
	"holds a memory made here that another own device changed, once the %s is lost",
	async (_, loss) => {
		await open({ on: true, confirmed: "nobody" });
		const id = writeHere();
		const changes = () => openToTom(["written-here"]).changes;
		expect(changes()).toEqual(["written-here"]);
		// What is stored then still names this device and this person, as it would for a memory of ours.
		db.prepare("UPDATE memory_items SET rev = 9, title = 'From the laptop' WHERE id = ?").run(id);
		db.transaction(() => recordForeignCopyChange(db, id))();
		db.exec(loss);
		expect(changes()).toEqual([]);
	},
);

/** Runs `write` between reading a copy and asking what it named, as another process can. */
function writeBeforeAsking(write: () => void): void {
	const prepare = db.prepare.bind(db);
	const spy = vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
		if (sql.includes("sent_memory_persons AS sent")) {
			spy.mockRestore();
			write();
		}
		return prepare(sql);
	});
}

it.each([
	["update", { payload: text(MIA, { actor_id: "mia", title: "Next" }) }],
	["deletion of the row", null],
])("holds the version it read when the next one arrives meanwhile, by %s", async (_, next) => {
	await open({ on: true, confirmed: "nobody" });
	arrive({ actor_id: FIRST });
	const page = () =>
		loadMemorySnapshotPageForPeer(db, {
			...{ peerDeviceId: TOM, scopeId: SPACE, limit: 10, generation: 1 },
			...{ snapshotId: "snapshot-1", baselineCursor: null },
		}).items;
	const write = vi.fn(() => {
		if (next) receive(db, MIA, [change(MIA, nameOf(0), { clock_rev: 6, ...next })]);
		else db.prepare("DELETE FROM memory_items").run();
	});
	writeBeforeAsking(write);
	expect(page()).toEqual([]);
	expect(write).toHaveBeenCalledOnce();
	expect(page()).toHaveLength(next ? 1 : 0);
});

/** Exports what is stored now and imports it into another store of the same Spaces, open as `db`. */
async function moveToNewStore({
	on,
	marks = true,
	version,
}: {
	on: boolean;
	marks?: boolean;
	version?: "1.0";
}) {
	const exported = JSON.parse(
		JSON.stringify(readExport(db, { allProjects: true, includeInactive: true })),
	);
	if (version) exported.version = version;
	if (!marks) for (const memory of exported.memory_items) delete memory.person_unknown;
	db.close();
	await open({ on, confirmed: "nobody" });
	const directory = mkdtempSync(join(tmpdir(), "codemem-sent-person-"));
	const path = join(directory, "mem.sqlite");
	writeFileSync(path, db.serialize());
	db.close();
	const file = connect(path);
	file.pragma("journal_mode = WAL");
	file.close();
	importMemories(exported, { dbPath: path });
	db = connect(path) as Db;
	return { exported, cleanUp: () => rmSync(directory, { recursive: true, force: true }) };
}

interface ExportedFrom {
	on: boolean;
	loss?: string;
	marks?: boolean;
}

/** What Tom gets of all arrivals after an export from one store and an import into another. */
async function openAfterImport(confirmed: Confirmed, from: ExportedFrom, on: boolean) {
	const ids = await openWithArrivals({ on: from.on, confirmed });
	if (from.loss) db.exec(from.loss);
	const { cleanUp } = await moveToNewStore({ on, marks: from.marks });
	const result = { ids, open: openToTom(ids) };
	db.close();
	cleanUp();
	return result;
}

function expectNothingAdded(
	on: ReturnType<typeof openToTom>,
	off: ReturnType<typeof openToTom>,
): void {
	for (const [way, without] of Object.entries(off)) {
		const added = on[way as keyof typeof on].filter((id) => !without.includes(id));
		expect({ way, added: added.map(describeArrival) }).toEqual({ way, added: [] });
		expect(without.length).toBeGreaterThan(0);
	}
}

const FILES: Array<[string, ExportedFrom]> = [
	["a file with marks", { on: true }],
	["a file from a store without the trigger", { on: true, loss: LOSSES.trigger }],
	["a file from a store without the table", { on: true, loss: LOSSES.table }],
	["a file from a release that has no marks", { on: false }],
];
// Whoever takes the marks out of a file could as well change the persons in it. The memories that
// name nobody are still held.
const UNMARKED: [string, ExportedFrom] = ["a file without its marks", { on: true, marks: false }];

describe.each(EVERYBODY)("an export and an import, with %s confirmed", (who) => {
	let off: Awaited<ReturnType<typeof openAfterImport>>;
	beforeAll(async () => {
		off = await openAfterImport(who, { on: false }, false);
	}, 30_000);

	it.each(who === "nobody" ? [...FILES, UNMARKED] : FILES)(
		"opens never more to a peer than without the check, from %s",
		{ timeout: 30_000 },
		async (_, from) => {
			const on = await openAfterImport(who, from, true);
			expect(on.ids).toEqual(off.ids);
			expectNothingAdded(on.open, off.open);
			db = await openCheckedStore();
		},
	);
});

type Fields = Record<string, unknown>;

/** The exported memories by ID, without what two stores of the same memories can't share. */
async function exportedFields(on: boolean, confirmed: Confirmed) {
	await openWithArrivals({ on, confirmed });
	const names = { actor_id: "other", actor_display_name: "Other", origin_device_id: MIA };
	const metadata_json = { ...names, note: "kept", import_metadata: { ...names, note: "kept" } };
	arrive({ actor_id: "other", metadata_json }, nameOf(ARRIVALS.length));
	const memories = readExport(db, { allProjects: true }).memory_items as Fields[];
	if (!on) db.close();
	return new Map(memories.map((memory) => [String(memory.import_key), memory]));
}

const NAME_FIELDS = ["actor_id", "actor_display_name", "origin_device_id"];

/** Whether `less` is `more` without names, on every level of an earlier import. */
function onlyLosesNames(less: Fields, more: Fields): boolean {
	return Object.entries(more).every(([key, value]) => {
		if (key === "import_metadata") return onlyLosesNames(less[key] as Fields, value as Fields);
		return NAME_FIELDS.includes(key) ? !(key in less) : less[key] === value;
	});
}

/*
 * An export carries the person confirmed here, not the one that the sender named. Without a confirmed
 * person it has less than without the check, never something else.
 */
it.each(EVERYBODY)(
	"exports the person confirmed here and no other field changed, with %s confirmed",
	{ timeout: 30_000 },
	async (confirmed) => {
		const off = await exportedFields(false, confirmed);
		const on = await exportedFields(true, confirmed);
		expect([...on.keys()]).toEqual([...off.keys()]);
		expect(on.size).toBe(131);
		const person = confirmed === "nobody" ? null : confirmed;
		const marks = [...on].map(([id, now]) => {
			const { person_unknown = false, metadata_json, ...fields } = now;
			const { metadata_json: before, ...sent } = off.get(id) as Fields;
			// The people here have their ID as their name.
			expect(fields).toEqual({ ...sent, actor_id: person, actor_display_name: person });
			expect(onlyLosesNames(metadata_json as Fields, before as Fields)).toBe(true);
			// It's marked unless the sender named exactly this person, and only in the memory's own field.
			const inMetadata = typeof (before as Fields).actor_id === "string";
			const same = (sent.actor_id ?? null) === person && !inMetadata;
			expect({ id, person_unknown }).toEqual({ id, person_unknown: !same });
			return person_unknown;
		});
		expect(marks).toContain(true);
	},
);

// How much less a peer gets. Every memory here is received, and nobody confirmed whose device sent it.
it.each([
	{ name: "without the check", from: false, to: false, snapshots: 44, deletions: 114 },
	{ name: "from a file without marks", from: false, to: true, snapshots: 28, deletions: 88 },
	{ name: "from a file with marks", from: true, to: true, snapshots: 0, deletions: 60 },
])("sends on $snapshots of 130 memories after an import $name", async (expected) => {
	const ids = await openWithArrivals({ on: expected.from, confirmed: "nobody" });
	expect(ids).toHaveLength(130);
	const { cleanUp } = await moveToNewStore({ on: expected.to });
	const { snapshots, deletions } = openToTom(ids);
	expect([snapshots.length, deletions.length]).toEqual([expected.snapshots, expected.deletions]);
	db.close();
	cleanUp();
	db = await openCheckedStore();
});

/** Mia's next version of a memory held here, which keeps its Space and who may see it. */
function nextVersion(id: string, person: string | null) {
	const held = db
		.prepare(
			"SELECT scope_id, visibility, workspace_id, workspace_kind FROM memory_items WHERE import_key = ?",
		)
		.get(id) as { scope_id: string };
	const payload = text(MIA, { ...held, actor_id: person });
	return change(MIA, id, { scope_id: held.scope_id, clock_rev: 7, payload });
}

const laneSender = () => ({
	...{ localDeviceId: SELF, peerDeviceId: MIA, peerFingerprint: FINGERPRINT },
	pairingInstanceId: pairingOf(db, MIA),
});

/** A version as a sync without a coordinator requires it. */
function inLane(id: string, person: string | null, clock_rev: number) {
	const nothing = [
		"subtitle narrative facts concepts files_read files_modified deleted_at workspace_id",
		"workspace_kind confidence origin_source trust_state actor_display_name",
	].flatMap((fields) => fields.split(" ").map((field) => [field, null]));
	const payload = text(MIA, {
		...Object.fromEntries(nothing),
		...{ tags_text: "", created_at: START, updated_at: START, project: "lane", metadata_json: {} },
		...{ scope_id: LANE, actor_id: person },
	});
	return change(MIA, id, { scope_id: LANE, clock_rev, payload });
}

const takeAll = (ops: ReplicationOp[]) => receive(db, MIA, ops).applied;

/** Merges one snapshot for each Space of the versions, and says how many it applied. */
function mergeSnapshots(ops: ReplicationOp[]): number {
	const sender = { deviceId: MIA, fingerprint: FINGERPRINT, pairingInstanceId: pairingOf(db, MIA) };
	const options = { authorCheck: { localDeviceId: SELF, sender } };
	let applied = 0;
	for (const scope_id of new Set(ops.map((op) => op.scope_id))) {
		const items = ops
			.filter((op) => op.scope_id === scope_id)
			.map((op) => ({ ...op, op_type: "upsert" as const }));
		const reset = { ...RESET, reset_required: true, reason: "initial_bootstrap", scope_id };
		const page = [db, MIA, items, reset as SyncResetRequired, undefined, options] as const;
		applied += mergeBootstrapSnapshot(...page).applied;
	}
	return applied;
}

describe("a version that arrives after an import", () => {
	const imported = new Map<boolean, { ids: string[]; image: Buffer }>();
	beforeAll(async () => {
		for (const on of [false, true]) {
			const ids = await openWithArrivals({ on, confirmed: "nobody" });
			const { cleanUp } = await moveToNewStore({ on });
			// A database in WAL mode can't be opened from an image.
			db.pragma("journal_mode = DELETE");
			imported.set(on, { ids, image: db.serialize() });
			db.close();
			cleanUp();
		}
	}, 30_000);

	// An update without a person keeps the stored one, so it keeps the hold. A version that replaces the
	// stored person does so without the check too, and both stores then decide on the same value.
	it.each([
		{ name: "an update with an empty person", person: "", arrives: takeAll },
		{ name: "an update with a blank person", person: " ", arrives: takeAll },
		{ name: "an update without a person", person: null, arrives: takeAll },
		{ name: "a merged snapshot", person: null, arrives: mergeSnapshots },
	])("opens nothing more, by $name", { timeout: 30_000 }, async ({ person, arrives }) => {
		const run = (on: boolean) => {
			const { ids, image } = imported.get(on) ?? { ids: [], image: Buffer.alloc(0) };
			check.on = on;
			db = new Database(image) as Db;
			expect(arrives(ids.map((id) => nextVersion(id, person)))).toBe(130);
			const result = openToTom(ids);
			db.close();
			return result;
		};
		const off = run(false);
		expectNothingAdded(run(true), off);
		db = await openCheckedStore();
	});
});

it("opens nothing more after an import and a sync without a coordinator", async () => {
	const people = [null, "", FIRST, "mia"];
	const ids = people.map((_, n) => nameOf(n));
	const run = async (on: boolean) => {
		await open({ on, confirmed: "nobody" });
		const first = people.map((person, n) => inLane(nameOf(n), person, 2));
		expect(applyCoordinatorFreeOps(db, first, laneSender())).toMatchObject({ applied: 4 });
		const { cleanUp } = await moveToNewStore({ on });
		const next = ids.map((id) => inLane(id, null, 7));
		expect(applyCoordinatorFreeOps(db, next, laneSender())).toMatchObject({ applied: 4 });
		expect(db.prepare("SELECT DISTINCT actor_id FROM memory_items").pluck().all()).toEqual([null]);
		db.prepare("UPDATE memory_items SET scope_id = ?").run(SPACE);
		const result = openToTom(ids);
		db.close();
		cleanUp();
		return result;
	};
	expect(await run(true)).toEqual(await run(false));
	db = await openCheckedStore();
});

it("keeps a mark through a store that has the check off", async () => {
	await open({ on: true, confirmed: "mia" });
	arrive({ actor_id: FIRST });
	const first = await moveToNewStore({ on: false });
	const second = await moveToNewStore({ on: true });
	expect(second.exported).toMatchObject({
		version: "1.1",
		memory_items: [{ actor_id: "mia", person_unknown: true }],
	});
	expect(openToTom([nameOf(0)])).toMatchObject({ snapshots: [], changes: [] });
	db.close();
	for (const { cleanUp } of [first, second]) cleanUp();
	db = await openCheckedStore();
});

it("takes an unmarked memory as unknown only when it names nobody and wasn't created here", async () => {
	await open({ on: false, confirmed: "nobody" });
	arrive({ actor_id: null });
	arrive({ actor_id: "mia" }, nameOf(1));
	hold(db, "written-here", { origin_device_id: SELF, actor_id: null });
	const { exported, cleanUp } = await moveToNewStore({ on: true });
	expect(exported.version).toBe("1.0");
	expect(JSON.stringify(exported)).not.toContain("person_unknown");
	expect(keptPersonNow(db, idOf())).toBe("lost");
	expect(keptPersonNow(db, idOf(nameOf(1)))).toBe(null);
	expect(keptPersonNow(db, idOf("written-here"))).toBe(null);
	expect(kept()).toHaveLength(1);
	db.close();
	cleanUp();
	db = await openCheckedStore();
});

it("marks an exported memory without saying whom it names, until its author names somebody", async () => {
	await open({ on: true, confirmed: "nobody" });
	arrive({ actor_id: SECRET, metadata_json: { actor_id: SECRET } });
	writeHere();
	const { exported, cleanUp } = await moveToNewStore({ on: true });
	expect(JSON.stringify(exported)).not.toContain(SECRET);
	// Releases that don't know the mark refuse this version.
	expect(exported.version).toBe("1.1");
	const marks = (exported.memory_items as Record<string, unknown>[]).map((memory) => [
		memory.import_key,
		memory.person_unknown,
	]);
	expect(new Map(marks as [string, unknown][])).toEqual(
		new Map<string, unknown>([
			[nameOf(0), true],
			["written-here", undefined],
		]),
	);
	const update = (clock_rev: number, payload: object) =>
		receive(db, MIA, [change(MIA, nameOf(0), { clock_rev, payload: text(MIA, payload) })]);
	expect(keptPersonNow(db, idOf())).toBe("lost");
	expect(sentMemoryNames(db, FIRST_IDENTITY)).toBe(true);
	const claimable = `SELECT import_key FROM memory_items WHERE ${arrivedWithoutPersonSql(db)}`;
	expect(db.prepare(claimable).pluck().all()).toEqual(["written-here"]);
	const marked = (
		readExport(db, { allProjects: true }).memory_items as { person_unknown?: true }[]
	).filter((memory) => memory.person_unknown);
	expect(marked).toHaveLength(1);
	// Without the check, an update that names nobody would keep whom the memory named before.
	update(6, { actor_id: null });
	expect(keptPersonNow(db, idOf())).toBe("lost");
	update(7, { actor_id: "mia" });
	expect(keptPersonNow(db, idOf())).toEqual({ actorId: "mia", metadataActorId: null });
	expect(sentMemoryNames(db, FIRST_IDENTITY)).toBe(false);
	db.close();
	cleanUp();
	db = await openCheckedStore();
});

it("holds a marked memory that names somebody, also from a file of the earlier version", async () => {
	await open({ on: true, confirmed: "mia" });
	arrive({ actor_id: FIRST });
	const { exported, cleanUp } = await moveToNewStore({ on: true, version: "1.0" });
	expect(exported.memory_items).toMatchObject([{ actor_id: "mia", person_unknown: true }]);
	expect(keptPersonNow(db, idOf())).toBe("lost");
	db.close();
	cleanUp();
	db = await openCheckedStore();
});

it("is added only while no earlier release has the store open, and none can open it afterwards", {
	timeout: 30_000,
}, () => {
	const step = SCHEMA_MIGRATIONS.findIndex(({ name }) => name === "sent_memory_persons");
	const directory = mkdtempSync(join(tmpdir(), "codemem-sent-person-"));
	const path = join(directory, "mem.sqlite");
	const idle = connectAsEarlierRelease(path, step);
	const steps = () => idle.prepare("SELECT COUNT(*) FROM schema_migrations").pluck().get();

	expect(() => connectForWrite(path)).toThrow("another process still has it open");
	expect(steps()).toBe(step);
	expect(idle.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'sent_memory_persons'").get()).toBe(
		undefined,
	);
	idle.close();

	connectForWrite(path).close();
	expect(() => connectAsEarlierRelease(path, step)).toThrow("A newer codemem changed this store");
	rmSync(directory, { recursive: true, force: true });
});

it("exports as before while the check is off", async () => {
	await open({ on: false, confirmed: "nobody" });
	arrive({ actor_id: "mia" });
	expect(readExport(db, { allProjects: true }).memory_items[0]).not.toHaveProperty(
		"person_unknown",
	);
});

it("is added to a store that already ran the earlier steps", async () => {
	db = await openCheckedStore();
	db.exec(LOSSES.table);
	db.exec("DELETE FROM schema_migrations WHERE id >= 46");
	expect(missingMemoryAuthorTriggers(db)).toEqual([]);
	expect(applySchemaMigrations(db)).toEqual([
		46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62,
	]);
	expect(kept()).toEqual([]);
	expect(missingMemoryAuthorTriggers(db)).toEqual([]);
});

it("still counts a memory stored before the upgrade by the person it names, and none that arrives later", async () => {
	await open({ on: false, confirmed: "nobody" });
	const [before, after] = [nameOf(1), nameOf(2)];
	const bringsAdas = (id: string) =>
		receive(db, MIA, [change(MIA, id, { payload: text(MIA, { actor_id: "ada" }) })]);
	bringsAdas(before);
	db.exec(LOSSES.table);
	db.exec("DELETE FROM schema_migrations WHERE id >= 46");
	expect(applySchemaMigrations(db)).toEqual([
		46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62,
	]);

	check.on = true;
	bringsAdas(after);

	const isMine = snapshotOwnershipPredicate({
		...{ db, actorId: "ada", deviceId: SELF },
		sameActorPeerIds: () => [],
	});
	const rows = db.prepare("SELECT * FROM memory_items").all() as Array<
		Parameters<typeof isMine>[0] & { import_key: string }
	>;
	expect(Object.fromEntries(rows.map((row) => [row.import_key, isMine(row)]))).toEqual({
		[before]: true,
		[after]: false,
	});
});
