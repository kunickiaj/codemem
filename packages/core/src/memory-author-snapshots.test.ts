import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { toJson } from "./db.js";
import { assign, confirm, newId } from "./memory-author-test-fixtures.js";
import { recordMemoryScopeRetirement } from "./memory-scope-retirement.js";
import { recordProjectBoundaryMigration } from "./project-boundary-migration-records.js";
import { retainPersonMoveDelete } from "./project-move-deletion-evidence.js";
import { receivedEvidence } from "./received-memory-evidence.js";
import { refreshTestScopeRows } from "./scope-membership-cache-test-fixtures.js";
import type { MemoryStore } from "./store.js";
import {
	applyBootstrapSnapshot,
	type BootstrapApplicationOptions,
	mergeBootstrapSnapshot,
} from "./sync-bootstrap.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import { getReplicationCursor, setSyncResetState } from "./sync-replication.js";
import { initTestSchema, insertTestSession } from "./test-utils.js";
import type { SyncMemorySnapshotItem, SyncResetRequired } from "./types.js";

/** How many refusals each call to the record got. */
const recorded = vi.hoisted(() => ({ calls: [] as number[] }));
vi.mock("./refused-memory-text.js", async (original) => {
	const actual = await original<typeof import("./refused-memory-text.js")>();
	const recordRefusedChanges: typeof actual.recordRefusedChanges = (...args) => {
		recorded.calls.push(args[2].length);
		return actual.recordRefusedChanges(...args);
	};
	return { ...actual, recordRefusedChanges };
});

// The check is off until it's turned on for everyone.
vi.mock("./memory-author-switch.js", () => ({ MEMORY_AUTHOR_CHECK_ENABLED: true }));

const NOW = "2026-11-18T00:00:00.000Z";
const LATER = "2026-11-18T00:00:05.000Z";
const LOCAL = "device-local";
/** Created the memory, so what it sends about it has evidence. */
const AUTHOR = "device-author";
/** Admitted and in every Space, but not the creator and not confirmed as anyone's own device. */
const CARRIER = "device-carrier";
const SOURCE = "team:group-a:default";
const SECOND_SOURCE = "client-setup";
const BOUNDARY = "managed-project:project-p";
const KEY = newId(AUTHOR);
const CARRIERS_KEY = newId(CARRIER);
const MEMORIES_APPEARED = "needs_attention:shared_memories_appeared_during_bootstrap";

let db: InstanceType<typeof Database>;
let sessionId: number;

beforeEach(async () => {
	recorded.calls.length = 0;
	db = new Database(":memory:");
	initTestSchema(db);
	sessionId = insertTestSession(db);
	setSyncResetState(db, { generation: 1, snapshot_id: "snapshot-1", baseline_cursor: null });
	const fingerprint = fingerprintPublicKey(CANONICAL_PUBLIC_KEY);
	db.prepare(
		"INSERT INTO sync_device(device_id, public_key, fingerprint, created_at) VALUES (?, ?, ?, ?)",
	).run(LOCAL, CANONICAL_PUBLIC_KEY, fingerprint, NOW);
	for (const deviceId of [AUTHOR, CARRIER])
		db.prepare(
			`INSERT INTO sync_peers(peer_device_id, public_key, pinned_fingerprint,
				pairing_instance_id, created_at) VALUES (?, ?, ?, ?, ?)`,
		).run(deviceId, CANONICAL_PUBLIC_KEY, fingerprint, `pairing-${deviceId}`, NOW);
	for (const [scopeId, kind] of [
		[SOURCE, "team_default"],
		[SECOND_SOURCE, "client"],
		[BOUNDARY, "managed_project"],
	] as const) {
		db.prepare(
			`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, coordinator_id,
				group_id, membership_epoch, status, created_at, updated_at)
			VALUES (?, ?, ?, 'coordinator', 'https://coordinator.example.test', 'group-a', 1,
				'active', ?, ?)`,
		).run(scopeId, scopeId, kind, NOW, NOW);
		for (const deviceId of [LOCAL, AUTHOR, CARRIER])
			db.prepare(
				`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch,
					updated_at) VALUES (?, ?, 'member', 'active', 1, ?)`,
			).run(scopeId, deviceId, NOW);
	}
	await refreshTestScopeRows(db);
});

afterEach(() => db.close());

/** What an exchange with this peer hands to the apply step. */
function exchange(deviceId: string): NonNullable<BootstrapApplicationOptions["authorCheck"]> {
	const fingerprint = fingerprintPublicKey(CANONICAL_PUBLIC_KEY);
	const pairingInstanceId = `pairing-${deviceId}`;
	return { localDeviceId: LOCAL, sender: { deviceId, fingerprint, pairingInstanceId } };
}

function item({
	key = KEY,
	opType = "upsert",
	rev = 3,
	scopeId = BOUNDARY,
	origin = AUTHOR,
	payload = {},
}: {
	key?: string;
	opType?: SyncMemorySnapshotItem["op_type"];
	rev?: number;
	scopeId?: string;
	origin?: string;
	payload?: Record<string, unknown>;
} = {}): SyncMemorySnapshotItem {
	const deletion = opType === "delete" ? { active: 0, deleted_at: LATER } : {};
	return {
		entity_id: key,
		op_type: opType,
		payload_json: JSON.stringify({
			kind: "decision",
			title: "planted title",
			body_text: "planted body",
			project: "planted-project",
			visibility: "shared",
			workspace_kind: "shared",
			workspace_id: "shared:default",
			created_at: NOW,
			metadata_json: { clock_device_id: origin },
			origin_device_id: origin,
			scope_id: scopeId,
			...deletion,
			...payload,
		}),
		clock_rev: rev,
		clock_updated_at: LATER,
		clock_device_id: origin,
	};
}

/** A forwarded deletion that also carries text, a kind and a Project. */
const forwardedDelete = (inactiveKind = "deleted") =>
	item({ opType: "delete", payload: { inactive_kind: inactiveKind } });

function holdCopy(scopeId: string, { key = KEY, rev = 1, origin = AUTHOR } = {}): number {
	const row = db
		.prepare(
			`INSERT INTO memory_items(session_id, kind, title, body_text, active, created_at,
				updated_at, import_key, origin_device_id, rev, visibility, scope_id, metadata_json)
			VALUES (?, 'discovery', 'held title', 'held body', 1, ?, ?, ?, ?, ?, 'shared', ?, ?)`,
		)
		.run(
			sessionId,
			NOW,
			"2026-11-18T00:00:01.000Z",
			key,
			origin,
			rev,
			scopeId,
			toJson({ clock_device_id: origin }),
		);
	return Number(row.lastInsertRowid);
}

function moveRecord(additionalSourceScopeIds: string[]) {
	recordProjectBoundaryMigration(db, {
		boundaryScopeId: BOUNDARY,
		sourceScopeId: SOURCE,
		additionalSourceScopeIds,
		state: "committed",
		generation: 1,
		now: NOW,
	});
}

function resetInfo(scopeId = BOUNDARY): SyncResetRequired {
	return {
		reset_required: true,
		reason: "generation_mismatch",
		generation: 2,
		snapshot_id: "snapshot-2",
		baseline_cursor: `${LATER}|base-op`,
		retained_floor_cursor: null,
		scope_id: scopeId,
	};
}

const MERGE = { path: "merge", apply: mergeBootstrapSnapshot } as const;
const REPLACE = { path: "replacement", apply: applyBootstrapSnapshot } as const;
const PATHS = [MERGE, REPLACE] as const;

function deliver(
	apply: typeof applyBootstrapSnapshot,
	from: string,
	items: SyncMemorySnapshotItem[],
	options: BootstrapApplicationOptions = { authorCheck: exchange(from) },
) {
	return apply(db, from, items, resetInfo(), undefined, options);
}

/** Every column of every copy, and every lasting deletion record. */
function stored() {
	return {
		copies: db.prepare("SELECT * FROM memory_items ORDER BY id").all(),
		deletions: db.prepare("SELECT * FROM memory_tombstones ORDER BY import_key, scope_id").all(),
	};
}

function refusals() {
	return db
		.prepare(
			`SELECT peer_device_id, scope_id, entity_id, clock_rev, reason, refusals
			FROM refused_memory_text WHERE entity_id != '' ORDER BY entity_id, clock_rev`,
		)
		.all();
}

const cursor = () => getReplicationCursor(db, CARRIER, BOUNDARY)[0];

/** The cases of a deletion in a snapshot that doesn't deactivate the held copy in place. */
const DELETE_CASES = [
	{
		name: "one held copy, not in place",
		inactiveKind: "retracted",
		heldInSpace: true,
		setUp: () => {
			holdCopy(BOUNDARY);
		},
	},
	{
		name: "several held copies in the Space",
		inactiveKind: "deleted",
		heldInSpace: true,
		setUp: () => {
			holdCopy(BOUNDARY);
			holdCopy(BOUNDARY);
		},
	},
	{
		name: "a copy in another Space that a legacy plan replaces",
		inactiveKind: "deleted",
		heldInSpace: false,
		setUp: () => {
			moveRecord([SECOND_SOURCE]);
			holdCopy(SOURCE);
		},
	},
	{ name: "no held copy", inactiveKind: "deleted", heldInSpace: false, setUp: () => {} },
	{
		name: "a move plan that applies it",
		inactiveKind: "deleted",
		heldInSpace: false,
		setUp: () => {
			moveRecord([]);
			holdCopy(SOURCE);
		},
	},
	{
		name: "a move plan that only moves the copy",
		inactiveKind: "retracted",
		heldInSpace: false,
		setUp: () => {
			moveRecord([]);
			holdCopy(SOURCE);
		},
	},
	{
		name: "a move plan that only discards",
		inactiveKind: "deleted",
		heldInSpace: false,
		setUp: () => {
			moveRecord([]);
			holdCopy(SOURCE);
			retainPersonMoveDelete(db, {
				key: KEY,
				scopeId: SOURCE,
				author: AUTHOR,
				clock: [5, LATER, AUTHOR],
				verified: true,
			});
		},
	},
];

describe.each(DELETE_CASES)("a deletion in a snapshot: $name", (deletion) => {
	beforeEach(deletion.setUp);

	it("changes the copies as before when the creator serves it", () => {
		const before = stored();

		deliver(mergeBootstrapSnapshot, AUTHOR, [forwardedDelete(deletion.inactiveKind)]);

		expect(stored()).not.toEqual(before);
		expect(refusals()).toEqual([]);
	});

	it("does nothing when another device serves it", () => {
		const before = stored();

		const result = deliver(mergeBootstrapSnapshot, CARRIER, [
			forwardedDelete(deletion.inactiveKind),
		]);

		expect(result).toMatchObject({ ok: true, applied: 0, deleted: 0, authorRefusals: 1 });
		expect(stored()).toEqual(before);
		expect(cursor()).toBe(resetInfo().baseline_cursor);
		expect(refusals()).toMatchObject([
			{ peer_device_id: CARRIER, scope_id: BOUNDARY, entity_id: KEY, reason: "not_from_creator" },
		]);
	});

	it("does nothing in a replacement either", () => {
		const before = stored();

		const result = deliver(applyBootstrapSnapshot, CARRIER, [
			forwardedDelete(deletion.inactiveKind),
		]);

		// A replacement that lost an item doesn't delete what the Space already holds.
		expect(result).toMatchObject(
			deletion.heldInSpace ? { ok: false, error: MEMORIES_APPEARED } : { ok: true, deleted: 0 },
		);
		expect(stored()).toEqual(before);
		expect(cursor()).toBe(deletion.heldInSpace ? null : resetInfo().baseline_cursor);
	});
});

describe.each(PATHS)("an upsert in a $path", ({ apply }) => {
	it("doesn't add a memory that another device serves", () => {
		const result = deliver(apply, CARRIER, [item()]);

		expect(result).toMatchObject({ ok: true, applied: 0, authorRefusals: 1 });
		expect(stored().copies).toEqual([]);
		expect(cursor()).toBe(resetInfo().baseline_cursor);
		expect(refusals()).toMatchObject([{ entity_id: KEY, clock_rev: 3, refusals: 1 }]);
	});

	it("adds what its creator serves and records the evidence", () => {
		const result = deliver(apply, AUTHOR, [item()]);

		expect(result).toMatchObject({ ok: true, applied: 1, authorRefusals: 0 });
		const [copy] = stored().copies as Array<{ id: number }>;
		expect(receivedEvidence(db, copy?.id ?? 0)).toMatchObject({ kind: "creator" });
	});

	it("applies the item behind a refused one", () => {
		const own = item({ key: CARRIERS_KEY, origin: CARRIER });

		const result = deliver(apply, CARRIER, [item(), own]);

		expect(result).toMatchObject({ ok: true, applied: 1, authorRefusals: 1 });
		expect(stored().copies).toMatchObject([{ import_key: CARRIERS_KEY }]);
	});

	it("counts a refused version once and each offer of it", () => {
		expect(deliver(apply, CARRIER, [item()])).toMatchObject({ authorRefusals: 1 });
		expect(deliver(apply, CARRIER, [item()])).toMatchObject({ authorRefusals: 0 });
		expect(refusals()).toMatchObject([{ entity_id: KEY, clock_rev: 3, refusals: 2 }]);
	});

	it.each([
		{ problem: "no pinned fingerprint", change: { fingerprint: null } },
		{ problem: "no pairing instance", change: { pairingInstanceId: null } },
		{ problem: "another key", change: { fingerprint: "SHA256:another" } },
		{
			problem: "another device's sender",
			change: { deviceId: CARRIER, pairingInstanceId: `pairing-${CARRIER}` },
		},
		{ problem: "another pairing", change: { pairingInstanceId: "pairing-later" } },
	])("refuses the whole snapshot with $problem", ({ change }) => {
		const { sender } = exchange(AUTHOR);
		const result = deliver(apply, AUTHOR, [item()], {
			authorCheck: { localDeviceId: LOCAL, sender: { ...sender, ...change } },
		});

		expect(result.ok).toBe(false);
		expect(stored().copies).toEqual([]);
		expect(refusals()).toEqual([]);
		expect(getReplicationCursor(db, AUTHOR, BOUNDARY)).toEqual([null, null]);
	});

	it("refuses the whole snapshot without a sender", () => {
		const result = deliver(apply, AUTHOR, [item()], {});

		expect(result.ok).toBe(false);
		expect(stored().copies).toEqual([]);
		expect(getReplicationCursor(db, AUTHOR, BOUNDARY)).toEqual([null, null]);
	});
});

describe("a held copy", () => {
	it("keeps its text and version under a newer one that another device serves", () => {
		holdCopy(BOUNDARY);
		const before = stored();

		deliver(mergeBootstrapSnapshot, CARRIER, [item({ rev: 9 })]);

		expect(stored()).toEqual(before);
	});

	it.each([
		[null, true],
		["trusted", false],
	])("with %j as its trust is covered by a version that names none: %j", (trust, covered) => {
		const id = holdCopy(BOUNDARY);
		db.prepare("UPDATE memory_items SET trust_state = ?").run(trust);

		deliver(mergeBootstrapSnapshot, AUTHOR, [item()]);

		expect(stored().copies).toMatchObject([{ id, rev: 3, trust_state: trust }]);
		expect(receivedEvidence(db, id) !== null).toBe(covered);
	});

	it("takes later versions from the creator below the one that was refused", () => {
		holdCopy(BOUNDARY);
		deliver(mergeBootstrapSnapshot, CARRIER, [item({ rev: 9 })]);

		deliver(mergeBootstrapSnapshot, AUTHOR, [item({ rev: 3 })]);
		expect(stored().copies).toMatchObject([{ rev: 3, active: 1 }]);
		deliver(mergeBootstrapSnapshot, AUTHOR, [item({ opType: "delete", rev: 4 })]);
		expect(stored().copies).toMatchObject([{ rev: 4, active: 0 }]);
		deliver(mergeBootstrapSnapshot, AUTHOR, [item({ rev: 9 })]);
		expect(stored().copies).toMatchObject([{ rev: 9, active: 1 }]);
	});

	it.each([mergeBootstrapSnapshot, applyBootstrapSnapshot])(
		"may have a concept that isn't text",
		(apply) => {
			const concepts = [{ toString: null }, "Sync"];
			const result = deliver(apply, AUTHOR, [item({ payload: { concepts } })]);
			expect(result).toMatchObject({ ok: true, applied: 1 });
			const [stored] = db.prepare("SELECT tags_text, concepts FROM memory_items").all();
			expect(stored).toEqual({ tags_text: "decision sync", concepts: JSON.stringify(concepts) });
		},
	);

	it("is replaced as before when a replacement refuses no item", () => {
		holdCopy(BOUNDARY, { key: CARRIERS_KEY, origin: CARRIER });

		const result = deliver(applyBootstrapSnapshot, AUTHOR, [item()]);

		expect(result).toMatchObject({ ok: true, deleted: 1, applied: 1 });
		expect(stored().copies).toMatchObject([{ import_key: KEY }]);
	});

	it("isn't deleted by a replacement that refused an item", () => {
		holdCopy(BOUNDARY, { key: CARRIERS_KEY, origin: CARRIER });
		const before = stored();

		const result = deliver(applyBootstrapSnapshot, CARRIER, [item()]);

		expect(result).toMatchObject({ ok: false, error: MEMORIES_APPEARED });
		expect(stored()).toEqual(before);
	});
});

const listed = () =>
	db
		.prepare(
			"SELECT peer_device_id, pairing_instance, stream, reason, version FROM unapplied_changes",
		)
		.all();

describe("the list of refused items", () => {
	it("holds an entry for the pairing the snapshot started with", () => {
		deliver(mergeBootstrapSnapshot, CARRIER, [item()]);

		expect(listed()).toEqual([
			{
				peer_device_id: CARRIER,
				pairing_instance: `pairing-${CARRIER}`,
				stream: BOUNDARY,
				reason: "author_not_checked",
				version: 3,
			},
		]);
	});

	it("leaves out an item that differs from the held copy only by its version", () => {
		// The fields a sender takes from its own copy, so that the two can be compared.
		const payload = { active: 1, confidence: 0.5, tags_text: "sync", trust_state: "trusted" };
		deliver(mergeBootstrapSnapshot, AUTHOR, [item({ payload })]);

		const result = deliver(mergeBootstrapSnapshot, CARRIER, [item({ rev: 4, payload })]);

		expect(result).toMatchObject({ authorRefusals: 1 });
		expect(listed()).toEqual([]);
	});

	it("leaves out an item for the held version that lacks what was filled in here", () => {
		const payload = { active: 1, confidence: 0.5, trust_state: "trusted" };
		holdCopy(BOUNDARY);
		deliver(mergeBootstrapSnapshot, AUTHOR, [item({ payload: { ...payload, tags_text: "" } })]);
		db.prepare("UPDATE memory_items SET tags_text = 'decision', actor_id = 'claimed'").run();

		const again = item({ payload: { ...payload, tags_text: "" } });
		const other = item({ payload: { ...payload, tags_text: "", title: "Other" } });

		expect(deliver(mergeBootstrapSnapshot, CARRIER, [again])).toMatchObject({ authorRefusals: 1 });
		expect(listed()).toEqual([]);
		deliver(mergeBootstrapSnapshot, CARRIER, [other]);
		expect(listed()).toMatchObject([{ version: 3 }]);
	});

	/** What a snapshot says of a deleted memory. It carries none of its text. */
	const removal = (changes: Partial<SyncMemorySnapshotItem> = {}) => ({
		...item({ opType: "delete" }),
		payload_json: JSON.stringify({
			...{ scope_id: BOUNDARY, origin_device_id: AUTHOR },
			...{ active: 0, deleted_at: LATER, has_deleted_at: true },
		}),
		...changes,
	});
	const DELETED = { rev: 3, updated_at: LATER, active: 0, deleted_at: LATER };
	const holdWith = (changes: Record<string, unknown>, scopeId = BOUNDARY) => {
		const id = holdCopy(scopeId);
		for (const [column, value] of Object.entries(changes))
			db.prepare(`UPDATE memory_items SET ${column} = ? WHERE id = ?`).run(value, id);
	};
	const listedAfter = (sent: SyncMemorySnapshotItem) => {
		const result = deliver(mergeBootstrapSnapshot, CARRIER, [sent]);
		expect(result).toMatchObject({ applied: 0, authorRefusals: 1 });
		return listed();
	};

	it.each([
		["deleted", {}],
		["inactive", { deleted_at: null }],
	])("leaves out the deletion of a memory that is %s here at that version", (_, changes) => {
		holdWith({ ...DELETED, ...changes });
		expect(listedAfter(removal())).toEqual([]);
	});

	it.each<[string, Partial<SyncMemorySnapshotItem>]>([
		["a later", { clock_rev: 4 }],
		["an earlier", { clock_rev: 2 }],
		["another time's", { clock_updated_at: NOW }],
		["another device's", { clock_device_id: CARRIER }],
	])("has %s deletion of a memory that is deleted here", (_, version) => {
		holdWith(DELETED);
		expect(listedAfter(removal(version))).toHaveLength(1);
	});

	it("has a deletion of a memory that is live here", () => {
		holdWith({ rev: 3, updated_at: LATER });
		expect(listedAfter(removal())).toHaveLength(1);
	});

	it("has a deletion of a memory that is only deleted in another Space", () => {
		holdWith(DELETED, SOURCE);
		expect(listedAfter(removal())).toHaveLength(1);
	});

	it("has an item that only names another placement than the held copy", () => {
		const complete = { active: 1, confidence: 0.5, tags_text: "sync", trust_state: "trusted" };
		const [held, other] = ["1", "2"].map((n) => `${n.repeat(8)}-0000-4000-8000-000000000000`);
		const placed = (placement_id?: string) => item({ payload: { ...complete, placement_id } });
		deliver(mergeBootstrapSnapshot, AUTHOR, [placed(held)]);

		deliver(mergeBootstrapSnapshot, CARRIER, [{ ...placed(held), clock_rev: 4 }]);
		expect(listed()).toEqual([]);
		deliver(mergeBootstrapSnapshot, CARRIER, [{ ...placed(other), clock_rev: 4 }]);
		expect(listed()).toMatchObject([{ reason: "author_not_checked", version: 4 }]);
	});

	it("neither records nor lists an item for a memory retired here", () => {
		const input = { entityId: KEY, sourceDeviceId: AUTHOR, retiredScopeId: BOUNDARY };
		db.transaction(() =>
			recordMemoryScopeRetirement(db, input, { authenticatedSourceDeviceId: AUTHOR, now: NOW }),
		)();

		const result = deliver(mergeBootstrapSnapshot, CARRIER, [item()]);

		expect(result).toMatchObject({ ok: true, applied: 0, authorRefusals: 0 });
		expect(refusals()).toEqual([]);
		expect(listed()).toEqual([]);
	});
});

describe("a move that a snapshot applies", () => {
	it("records the evidence for the moved copy, and stores no name that nobody confirmed", () => {
		moveRecord([]);
		holdCopy(SOURCE);

		const claims = { actor_id: "somebody", actor_display_name: "Somebody" };
		const result = deliver(mergeBootstrapSnapshot, AUTHOR, [item({ payload: claims })]);

		expect(result).toMatchObject({ ok: true, applied: 1 });
		expect(
			db.prepare("SELECT actor_id, actor_display_name, origin_device_id FROM memory_items").all(),
		).toEqual([{ actor_id: null, actor_display_name: null, origin_device_id: AUTHOR }]);
		const [copy] = stored().copies as Array<{ id: number; scope_id: string }>;
		expect(copy).toMatchObject({ scope_id: BOUNDARY });
		expect(receivedEvidence(db, copy?.id ?? 0)).toMatchObject({ kind: "creator" });
	});
});

/** An ID from before IDs named their creator. What is stored decides who may send text for it. */
const OLD_KEY = "legacy:old-memory";

/** Something else in the same transaction gives the old memory to its author after the first item. */
const giveToAuthor = () =>
	db.exec(`CREATE TEMP TRIGGER give AFTER INSERT ON memory_items WHEN NEW.import_key = '${OLD_KEY}'
		BEGIN UPDATE memory_items SET origin_device_id = '${AUTHOR}' WHERE id = NEW.id; END`);

describe("an earlier item that changes the answer for an old ID", () => {
	const first = () => item({ key: OLD_KEY, origin: CARRIER, rev: 3 });
	const follows = (opType: SyncMemorySnapshotItem["op_type"]) =>
		item({ key: OLD_KEY, origin: CARRIER, opType, rev: 5, payload: { title: "second" } });

	it.each(["upsert", "delete"] as const)("keeps a later %s of it out of a merge", (opType) => {
		giveToAuthor();

		const result = deliver(mergeBootstrapSnapshot, CARRIER, [first(), follows(opType)]);

		expect(result).toMatchObject({ ok: true, applied: 1, authorRefusals: 1 });
		expect(stored().copies).toMatchObject([{ rev: 3, active: 1, title: "planted title" }]);
		expect(refusals()).toMatchObject([{ entity_id: OLD_KEY, clock_rev: 5 }]);
		expect(listed()).toMatchObject([{ reason: "author_not_checked", version: 5 }]);
	});

	it("isn't also noted as an unreadable version", () => {
		giveToAuthor();
		const unordered = { ...follows("upsert"), clock_updated_at: "not a time" };

		deliver(mergeBootstrapSnapshot, CARRIER, [first(), unordered]);

		expect(db.prepare("SELECT reason FROM sync_scope_rejections").all()).toEqual([]);
	});

	it("undoes a replacement that had deleted the Space's memories", () => {
		holdCopy(BOUNDARY, { key: OLD_KEY, origin: CARRIER });
		const before = stored();
		// Passes at the start, on the held copy. Without it, the item's own claim counts.
		const claimsAnother = item({ key: OLD_KEY, origin: AUTHOR });

		const result = deliver(applyBootstrapSnapshot, CARRIER, [claimsAnother]);

		expect(result).toEqual({ ok: false, applied: 0, deleted: 0, error: MEMORIES_APPEARED });
		expect(stored()).toEqual(before);
		expect(getReplicationCursor(db, CARRIER, BOUNDARY)).toEqual([null, null]);
	});
});

describe("this device", () => {
	afterEach(() => vi.unstubAllEnvs());

	it("is the one the exchange used, whatever the environment names", () => {
		// The carrier is confirmed as this person's own device, so it may pass on what is theirs.
		db.prepare(`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
			VALUES ('ada', 'Ada', 1, 'active', ?, ?)`).run(NOW, NOW);
		const person = { db, actorId: "ada" } as unknown as MemoryStore;
		assign(person, CARRIER);
		expect(confirm(person, CARRIER, fingerprintPublicKey(CANONICAL_PUBLIC_KEY))).toBe(true);
		vi.stubEnv("CODEMEM_DEVICE_ID", "device-elsewhere");
		const elsewhere = item({ key: newId("device-elsewhere"), origin: "device-elsewhere" });
		const here = item({ key: newId(LOCAL), origin: LOCAL });

		const result = deliver(mergeBootstrapSnapshot, CARRIER, [elsewhere, here]);

		expect(result).toMatchObject({ ok: true, applied: 1, authorRefusals: 1 });
		expect(stored().copies).toMatchObject([{ import_key: newId(LOCAL) }]);
	});
});

describe("what the check took out of a page", () => {
	it("is recorded in one call, whenever it was refused", () => {
		giveToAuthor();
		const first = item({ key: OLD_KEY, origin: CARRIER, rev: 3 });
		const refusedLate = item({ key: OLD_KEY, origin: CARRIER, rev: 5 });

		const result = deliver(mergeBootstrapSnapshot, CARRIER, [item(), first, refusedLate]);

		expect(result).toMatchObject({ ok: true, applied: 1, authorRefusals: 2 });
		expect(recorded.calls).toEqual([2]);
	});

	it("is listed although its writer and time can't be read as text", () => {
		const unreadable = { toString: 1 };
		const odd = { ...item(), clock_device_id: unreadable, clock_updated_at: unreadable };

		deliver(mergeBootstrapSnapshot, CARRIER, [odd as unknown as SyncMemorySnapshotItem]);

		expect(listed()).toMatchObject([{ reason: "author_not_checked" }]);
	});

	it("doesn't stop a merge over its legacy receipt", () => {
		holdCopy(SOURCE, { key: OLD_KEY, origin: CARRIER });
		giveToAuthor();
		const first = item({ key: OLD_KEY, origin: CARRIER, rev: 3 });
		const badReceipt = { metadata_json: { legacy_source_receipt: "not a receipt" } };
		const refusedLate = item({ key: OLD_KEY, origin: CARRIER, rev: 5, payload: badReceipt });
		const behind = item({ key: CARRIERS_KEY, origin: CARRIER });
		const fingerprint = fingerprintPublicKey(CANONICAL_PUBLIC_KEY);

		const result = deliver(mergeBootstrapSnapshot, CARRIER, [first, refusedLate, behind], {
			authorCheck: exchange(CARRIER),
			legacySourceInbound: {
				scopeIds: new Set([SOURCE]),
				verifiedSender: { deviceId: CARRIER, pinnedFingerprint: fingerprint },
			},
		});

		expect(result).toMatchObject({ ok: true, applied: 2, authorRefusals: 1 });
		expect(cursor()).toBe(resetInfo().baseline_cursor);
	});
});
