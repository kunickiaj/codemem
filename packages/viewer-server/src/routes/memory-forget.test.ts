/* Viewer Forget of a copy that is already inactive, or that only looks deleted. Neither column shows
 * that a person forgot the memory, so the route has to report what core found in its history. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	applyReplicationOps,
	connect,
	deactivateLowSignalMemories,
	filterReplicationOpsForSync,
	importMemories,
	loadReplicationOpsSince,
	MemoryStore,
	recordScopeReassignment,
	setSyncDaemonPhase,
} from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "../../../core/src/coordinator-ed25519-key-id-test-fixtures.js";
import {
	openSamePersonDevices,
	type SamePersonDevices,
	storedState,
} from "../../../core/src/memory-sharing-test-fixtures.js";
import {
	cacheMember,
	cacheScope,
	refreshFixtureScopeMembershipCache,
} from "../../../core/src/scope-membership-cache-test-fixtures.js";
import { pairedSender } from "../../../core/src/test-utils.js";
import { memoryRoutes } from "./memory.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("../../../core/src/coordinator-settings.js", () => ({ coordinatorGap: () => null }));

/** One device's store and the memory's id in it. */
interface Held {
	store: MemoryStore;
	id: number;
}

let devices: SamePersonDevices;
let start: number;
const cleanup: (() => void)[] = [];

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	start = Date.now();
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	devices = await openSamePersonDevices();
	await addSecondSpace();
});

afterEach(() => {
	devices.close();
	for (const close of cleanup.splice(0).reverse()) close();
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

/** Lets both devices use a second Space, so that a memory can move there. */
async function addSecondSpace(): Promise<void> {
	const spaces = [cacheScope(), cacheScope({ scope_id: "scope-b" })];
	const stores = [devices.author, devices.second];
	for (const { db } of stores) {
		const { status } = await refreshFixtureScopeMembershipCache(db, {
			coordinatorId: "server-a",
			groupIds: ["group-a"],
			now: new Date(),
			fetchers: {
				listScopes: async () => spaces,
				listMemberships: async (_group, id) => {
					const space = spaces.find(({ scope_id }) => scope_id === id);
					return stores.map(({ deviceId }) => cacheMember(space, deviceId));
				},
			},
		});
		expect(status).toBe("refreshed");
	}
}

/** Moves the clock to this many seconds after the memory was saved. */
const at = (seconds: number) => vi.setSystemTime(start + seconds * 1000);

const authored = (): Held => ({ store: devices.author, id: devices.authoredId });
const received = (): Held => ({ store: devices.second, id: devices.copyId });
const HOLDERS = {
	"the device that created it": () => ({ held: authored(), other: received() }),
	"my other device": () => ({ held: received(), other: authored() }),
};
const holders = Object.entries(HOLDERS);

/** Opens the same data again from a file, as a new Viewer process does. */
function restart(held: Held): void {
	const directory = mkdtempSync(join(tmpdir(), "codemem-viewer-forget-"));
	const path = join(directory, "memory.sqlite");
	writeFileSync(path, held.store.db.serialize());
	const { deviceId } = held.store;
	const store = new MemoryStore(path, {
		runtimeSigningKey: { deviceId, publicKey: CANONICAL_PUBLIC_KEY },
	});
	cleanup.push(() => {
		store.close();
		rmSync(directory, { recursive: true, force: true });
	});
	expect(store.deviceId).toBe(deviceId);
	held.store = store;
}

/** The Viewer's whole answer, and whether it tried to write anything at all. */
async function forget({ store, id }: Held, filters: Record<string, string> = {}) {
	const before = storedState(store);
	const response = await memoryRoutes(() => store).request("/api/memories/forget", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ memory_id: id, ...filters }),
	});
	const body = await response.json();
	const after = storedState(store);
	const wrote = after.bytes !== before.bytes || after.written !== before.written;
	return { status: response.status, body, wrote };
}
const refused = (status: number, error: string) => ({ status, body: { error }, wrote: false });

const FORGOTTEN = { status: 200, body: { status: "ok" }, wrote: true };
const ALREADY_FORGOTTEN = { ...FORGOTTEN, wrote: false };
const MOVED = {
	status: 409,
	body: {
		error: "This memory moved. Try Forget again on a device where you can see it now.",
		code: "forget_memory_moved",
	},
	wrote: false,
};
const UNCERTAIN = {
	status: 409,
	body: {
		error:
			"This memory is already inactive on this device, but codemem can't verify that it was forgotten. Nothing changed, and no new deletion was sent.",
		code: "forget_history_uncertain",
	},
	wrote: false,
};

async function isInFeed({ store, id }: Held): Promise<boolean> {
	const response = await memoryRoutes(() => store).request("/api/observations?limit=100");
	const { items } = (await response.json()) as { items: { id: number }[] };
	return items.some((item) => item.id === id);
}

const row = ({ store, id }: Held) =>
	store.db
		.prepare("SELECT active, rev, deleted_at, scope_id FROM memory_items WHERE id = ?")
		.get(id) as { active: number; rev: number; deleted_at: string | null; scope_id: string };

/** The revisions of this memory's stored deletions, oldest first. */
const deletions = ({ store, id }: Held) =>
	store.db
		.prepare(`SELECT clock_rev FROM replication_ops WHERE op_type = 'delete'
			AND entity_id = (SELECT import_key FROM memory_items WHERE id = ?) ORDER BY clock_rev`)
		.pluck()
		.all(id);

/** Sends all that one device may offer the other from a Space, and returns how much applied. */
function sync({ store: from }: Held, { store: to }: Held, scopeId = "scope-a"): number {
	const localDeviceId = from.deviceId;
	const [stored] = loadReplicationOpsSince(from.db, null, 100, localDeviceId, scopeId);
	const [ops] = filterReplicationOpsForSync(from.db, stored, to.deviceId, {
		localDeviceId,
		supportsReassignScope: true,
	});
	const { applied, errors } = applyReplicationOps(to.db, ops, to.deviceId, to.scanner, {
		...pairedSender(to.db, localDeviceId),
		inboundScopeValidation: { peerDeviceId: localDeviceId },
	});
	expect(errors).toEqual([]);
	return applied;
}

/** Moves the memory on this device. Each Space gets one half, so syncing one sends only that half. */
function moveToSecondSpace({ store: { db, deviceId }, id: memoryId }: Held): void {
	const move = { operationId: "move", oldScopeId: "scope-a", newScopeId: "scope-b" };
	recordScopeReassignment(db, { ...move, memoryId, deviceId });
}

/** What hid the received copy, and what a permitted request without filters should hear. */
const HISTORIES = {
	forgotten: {
		answer: ALREADY_FORGOTTEN,
		hide: ({ store, id }: Held) => {
			expect(store.forgetForUser(id)).toBe(true);
		},
	},
	moved: {
		answer: MOVED,
		hide: (held: Held, other: Held) => {
			moveToSecondSpace(other);
			expect(sync(other, held)).toBe(1);
		},
	},
	uncertain: {
		answer: UNCERTAIN,
		// Pruning removes the op, and this device didn't create the memory, so it kept no other record.
		hide: ({ store, id }: Held) => {
			expect(store.forgetForUser(id)).toBe(true);
			store.db.prepare("DELETE FROM replication_ops WHERE op_type = 'delete'").run();
		},
	},
};
type History = keyof typeof HISTORIES;
const histories = Object.keys(HISTORIES) as History[];

function hiddenCopy(history: History): Held {
	const held = received();
	at(1);
	HISTORIES[history].hide(held, authored());
	at(2);
	expect(row(held)).toMatchObject({ active: 0, rev: 2 });
	expect(row(held).deleted_at).not.toBeNull();
	return held;
}

it.each(holders)("forgets a memory once, however often %s asks", async (_name, open) => {
	const { held, other } = open();
	at(1);

	expect(await forget(held)).toEqual(FORGOTTEN);
	at(2);
	expect(await forget(held)).toEqual(ALREADY_FORGOTTEN);
	restart(held);
	expect(await forget(held)).toEqual(ALREADY_FORGOTTEN);

	expect(deletions(held)).toEqual([2]);
	expect(sync(held, other)).toBe(1);
	expect(await isInFeed(other)).toBe(false);
	expect(await forget(other)).toEqual(ALREADY_FORGOTTEN);
});

/** Saves a memory on both devices that maintenance will hide when it runs. */
function saveLowSignal({ held, other }: { held: Held; other: Held }): void {
	const { author } = devices;
	const session = author.startSession({ cwd: "/fixture", project: "fixture" });
	const title = "Low signal";
	author.remember(session, "discovery", title, "No new deliverables", 0.8, [], {
		visibility: "shared",
	});
	expect(sync(authored(), received())).toBe(1);
	for (const device of [held, other]) {
		const find = device.store.db.prepare("SELECT id FROM memory_items WHERE title = ?").pluck();
		device.id = find.get(title) as number;
	}
}

function runMaintenance(held: Held): void {
	expect(deactivateLowSignalMemories(held.store.db).deactivated).toBe(1);
	expect(row(held)).toMatchObject({ active: 0, deleted_at: null });
}

function hideWithMaintenance(pair: { held: Held; other: Held }): void {
	saveLowSignal(pair);
	runMaintenance(pair.held);
}

it.each(holders)(
	"records the first Forget of a memory that maintenance hid on %s",
	async (_name, open) => {
		const pair = open();
		const { held, other } = pair;
		at(1);
		hideWithMaintenance(pair);
		const { rev } = row(held);
		at(2);

		expect(await forget(held)).toEqual(FORGOTTEN);

		const deleted = { active: 0, rev: rev + 1 };
		expect(row(held)).toMatchObject({ ...deleted, deleted_at: new Date().toISOString() });
		expect(deletions(held)).toContain(rev + 1);
		at(3);
		restart(held);
		expect(await forget(held)).toEqual(ALREADY_FORGOTTEN);
		sync(held, other);
		expect(row(other)).toMatchObject(deleted);
	},
);

it("saves nothing when the first Forget of a hidden memory fails, and works after a restart", async () => {
	const pair = HOLDERS["my other device"]();
	const { held } = pair;
	hideWithMaintenance(pair);
	const { rev } = row(held);
	held.store.db.exec(`CREATE TRIGGER fixture_failure AFTER INSERT ON replication_ops
		WHEN NEW.op_type = 'delete' BEGIN SELECT RAISE(ABORT, 'fixture_database_detail'); END`);
	const { bytes } = storedState(held.store);

	expect(await forget(held)).toMatchObject({
		status: 503,
		body: {
			error: "Could not forget this memory. Nothing changed. Try again.",
			code: "forget_not_saved",
		},
	});
	expect(storedState(held.store).bytes === bytes, "the stored bytes").toBe(true);

	restart(held);
	held.store.db.exec("DROP TRIGGER fixture_failure");
	expect(await forget(held)).toEqual(FORGOTTEN);
	expect(await forget(held)).toEqual(ALREADY_FORGOTTEN);
	expect(deletions(held)).toEqual([rev + 1]);
});

const MATCHING = { kind: "discovery", project: "fixture" };
const STALE_TIME = "2026-01-01T00:00:00.000Z";

/** An export file whose memory is active and still has an old deletion time. Import keeps both. */
function staleExport(actorId: string): Parameters<typeof importMemories>[0] {
	const now = new Date().toISOString();
	const memory = {
		...MATCHING,
		id: 1,
		session_id: 1,
		actor_id: actorId,
		import_key: "stale-import",
		title: "Stale import",
		body_text: "Imported with both flags",
		rev: 5,
		active: 1,
		deleted_at: STALE_TIME,
		created_at: now,
		updated_at: now,
	};
	return {
		version: "1.0",
		exported_at: now,
		export_metadata: {
			tool_version: "codemem",
			projects: [MATCHING.project],
			total_memories: 1,
			total_sessions: 1,
			include_inactive: false,
			filters: {},
		},
		sessions: [{ id: 1, started_at: now, project: MATCHING.project, cwd: "/elsewhere" }],
		memory_items: [memory],
		session_summaries: [],
		user_prompts: [],
	};
}

it.each([
	["without filters", {}],
	["with filters that match", MATCHING],
])("hides an active import that has an old deletion time, %s", async (_name, filters) => {
	const held = authored();
	restart(held);
	const { dbPath, actorId } = held.store;
	expect(importMemories(staleExport(actorId), { dbPath }).memory_items).toBe(1);
	const find = held.store.db.prepare("SELECT id FROM memory_items WHERE title = 'Stale import'");
	held.id = find.pluck().get() as number;
	expect(row(held)).toMatchObject({ active: 1, deleted_at: STALE_TIME });
	expect(await isInFeed(held)).toBe(true);
	at(1);

	expect(await forget(held, filters)).toEqual(FORGOTTEN);

	expect(row(held)).toMatchObject({ active: 0, deleted_at: new Date().toISOString() });
	restart(held);
	expect(await isInFeed(held)).toBe(false);
	expect(await forget(held)).toEqual(ALREADY_FORGOTTEN);
});

it("explains a half-moved memory, and forgets it once the move arrives", async () => {
	const held = hiddenCopy("moved");
	const mover = authored();

	// The whole body is compared, so it can't name the Space the memory went to.
	expect(await forget(held)).toEqual(MOVED);
	restart(held);
	expect(await forget(held)).toEqual(MOVED);
	expect(await isInFeed(mover)).toBe(true);

	expect(sync(mover, held, "scope-b")).toBe(1);
	expect(await isInFeed(held)).toBe(true);
	at(3);
	expect(await forget(held)).toEqual(FORGOTTEN);
	expect(row(held)).toMatchObject({ active: 0, scope_id: "scope-b" });
	expect(await forget(held)).toEqual(ALREADY_FORGOTTEN);
	expect(sync(held, mover, "scope-b")).toBe(1);
	expect(await isInFeed(mover)).toBe(false);
});

it("doesn't claim a Forget when nothing shows what hid the copy", async () => {
	const held = hiddenCopy("uncertain");

	expect(await forget(held)).toEqual(UNCERTAIN);
	restart(held);
	expect(await forget(held)).toEqual(UNCERTAIN);
});

const DENIALS: { name: string; deny: (held: Held) => void; answer: object }[] = [
	{
		name: "another person's memory",
		deny: ({ store, id }) => {
			store.db
				.prepare(`UPDATE memory_items SET actor_id = 'foreign-actor',
					origin_device_id = 'foreign-peer' WHERE id = ?`)
				.run(id);
		},
		answer: refused(403, "memory not owned by this device"),
	},
	{
		name: "a Space this device was removed from",
		deny: ({ store }) => {
			store.db.prepare("UPDATE scope_memberships SET status = 'revoked'").run();
		},
		answer: refused(404, "memory not found"),
	},
	{
		name: "a memory that doesn't exist",
		deny: (held) => {
			held.id = 99_999;
		},
		answer: refused(404, "memory not found"),
	},
];

it.each(histories.flatMap((history) => DENIALS.map((denial) => ({ history, ...denial }))))(
	"doesn't reveal $history history for $name",
	async ({ history, deny, answer }) => {
		const held = hiddenCopy(history);
		expect(await forget(held)).toEqual(HISTORIES[history].answer);

		deny(held);

		expect(await forget(held)).toEqual(answer);
	},
);

it.each(histories)(
	"answers a hidden copy with %s history the same way while sync needs attention",
	async (history) => {
		const held = hiddenCopy(history);
		setSyncDaemonPhase(held.store.db, "needs_attention");

		expect(await forget(held)).toEqual(refused(409, "sync_rebootstrap_in_progress"));
	},
);

it.each(histories)("finds no hidden copy with %s history through filters", async (history) => {
	const held = hiddenCopy(history);

	expect(await forget(held, MATCHING)).toEqual(refused(404, "not_found"));
	expect(await forget(held, { kind: "decision" })).toEqual(refused(404, "not_found"));
});

it("forgets only a memory that the filters match", async () => {
	const held = received();

	expect(await forget(held, { kind: "decision" })).toEqual(refused(404, "not_found"));
	expect(await isInFeed(held)).toBe(true);
	expect(await forget(held, MATCHING)).toEqual(FORGOTTEN);
	expect(await isInFeed(held)).toBe(false);
});

/** What can happen to a memory after filters match it, and what a request without them hears then. */
const LATE_CHANGES: {
	name: string;
	change: (held: Held, other: Held) => void;
	unfiltered: object;
}[] = [
	{ name: "maintenance hides it", change: runMaintenance, unfiltered: FORGOTTEN },
	{
		name: "its kind changes",
		change: ({ store, id }) => {
			store.db.prepare("UPDATE memory_items SET kind = 'decision' WHERE id = ?").run(id);
		},
		unfiltered: FORGOTTEN,
	},
	...histories.map((history) => ({
		name: `it is hidden with ${history} history`,
		change: HISTORIES[history].hide,
		unfiltered: HISTORIES[history].answer,
	})),
];

it.each(LATE_CHANGES)(
	"saves nothing through filters when $name after they matched",
	async ({ change, unfiltered }) => {
		const pair = HOLDERS["my other device"]();
		saveLowSignal(pair);
		const { held, other } = pair;
		const { store } = held;
		const matches = store.matchesForForget.bind(store);
		let changed: ReturnType<typeof storedState> | undefined;
		vi.spyOn(store, "matchesForForget").mockImplementationOnce((...args) => {
			const matching = matches(...args);
			expect(matching).toBe(true);
			at(1);
			change(held, other);
			changed = storedState(store);
			return matching;
		});
		at(2);

		const { status, body } = await forget(held, MATCHING);

		const after = storedState(store);
		const wrote = after.bytes !== changed?.bytes || after.written !== changed?.written;
		expect({ status, body, wrote }).toEqual(refused(404, "not_found"));
		expect(await forget(held)).toEqual(unfiltered);
	},
);

/** A memory in a file that another process has open too, without waiting for its locks. */
function openInAnotherProcess() {
	const held = received();
	restart(held);
	held.store.db.pragma("busy_timeout = 0");
	const another = connect(held.store.dbPath);
	another.pragma("busy_timeout = 0");
	cleanup.push(() => another.close());
	return { held, another };
}

it("lets no other process change a memory between the last filter check and the Forget", async () => {
	const { held, another } = openInAnotherProcess();
	const { store } = held;
	const forgetForUser = store.forgetForUser.bind(store);
	vi.spyOn(store, "forgetForUser").mockImplementationOnce((id) => {
		const hide = another.prepare("UPDATE memory_items SET active = 0 WHERE id = ?");
		expect(() => hide.run(id)).toThrow("database is locked");
		return forgetForUser(id);
	});

	expect(await forget(held, MATCHING)).toEqual(FORGOTTEN);
	expect(deletions(held)).toEqual([2]);
});

const NOT_SAVED = {
	status: 503,
	body: {
		error: "Could not forget this memory. Nothing changed. Try again.",
		code: "forget_not_saved",
	},
};
const REQUESTS = [
	{ name: "without filters", filters: {} },
	{ name: "with filters", filters: MATCHING },
];

it.each(REQUESTS)("asks to try again $name while another process writes", async ({ filters }) => {
	const { held, another } = openInAnotherProcess();
	another.exec("BEGIN IMMEDIATE");

	expect(await forget(held, filters)).toEqual({ ...NOT_SAVED, wrote: false });

	another.exec("ROLLBACK");
	expect(await forget(held, filters)).toEqual(FORGOTTEN);
});

it.each(REQUESTS)("saves nothing $name when the commit fails", async ({ filters }) => {
	const held = received();
	held.store.db.exec(`CREATE TABLE fixture_commit_check (
			session_id INTEGER REFERENCES sessions(id) DEFERRABLE INITIALLY DEFERRED
		);
		CREATE TRIGGER fixture_failure AFTER INSERT ON replication_ops
		BEGIN INSERT INTO fixture_commit_check VALUES (-1); END`);
	const { bytes } = storedState(held.store);

	expect(await forget(held, filters)).toMatchObject(NOT_SAVED);
	expect(storedState(held.store).bytes === bytes, "the stored bytes").toBe(true);

	held.store.db.exec("DROP TRIGGER fixture_failure");
	expect(await forget(held, filters)).toEqual(FORGOTTEN);
});
