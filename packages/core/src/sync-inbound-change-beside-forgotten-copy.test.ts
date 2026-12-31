/*
 * codemem-b0snw.79: a device can hold one live copy of a peer's memory and a forgotten one in
 * another Space. The author's next change names the live copy's Space, so it can only mean that
 * copy, but it used to reach neither.
 *
 * codemem-smjkv: a deletion says less than an edit, because it only removes. It reaches the only copy
 * in its Space whatever the other copy is.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { copyRemovedHere, recordCopyRemovedHere, recordOpCopy } from "./memory-copy-provenance.js";
import { storedPlacementId, storePlacementId } from "./memory-placement.js";
import { retainedMemoryTombstoneClock } from "./memory-tombstones.js";
import {
	recordTestLocalIdentity,
	refreshTestScopeRows,
} from "./scope-membership-cache-test-fixtures.js";
import { SecretScanner } from "./secret-scanner.js";
import { MemoryStore } from "./store.js";
import { mergeBootstrapSnapshot } from "./sync-bootstrap.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import {
	type ApplyResult,
	applyPeerReplicationOps,
	applyReplicationOps,
} from "./sync-replication.js";
import { insertTestPeer, pairedSender, pairedSnapshotSender } from "./test-utils.js";
import type { ReplicationOp } from "./types.js";

const NOW = "2026-01-01T00:00:00.000Z";
const FORGOTTEN = "2026-01-02T00:00:00.000Z";
const CHANGED = "2026-01-03T00:00:00.000Z";
const LOCAL = "device-local";
const PEER = "device-peer";
const THIRD = "device-third";
const HOME = "space-home";
const WORK = "space-work";
const SPACES = [HOME, WORK];
const keyBy = (device: string) =>
	`memory-source-v1:${Buffer.from(device).toString("base64url")}:0f6b1c1e-5d1a-4c3b-9a51-2f0d8e3b7a10`;
const KEY = keyBy(PEER);

let directory: string;
let store: MemoryStore;

function insert(table: string, values: Record<string, string | number | null>): number {
	const columns = Object.keys(values);
	const sql = `INSERT INTO ${table}(${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`;
	return Number(store.db.prepare(sql).run(...Object.values(values)).lastInsertRowid);
}

beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "codemem-forgotten-copy-"));
	vi.stubEnv("CODEMEM_CONFIG", join(directory, "config.json"));
	vi.stubEnv("CODEMEM_KEYS_DIR", join(directory, "keys"));
	vi.stubEnv("CODEMEM_DEVICE_ID", LOCAL);
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	store = new MemoryStore(join(directory, "mem.sqlite"), {
		runtimeSigningKey: { deviceId: LOCAL, publicKey: CANONICAL_PUBLIC_KEY },
	});
	recordTestLocalIdentity(store.db, LOCAL);
	insertTestPeer(store.db, PEER);
	for (const scope_id of SPACES) {
		const scope = { scope_id, coordinator_id: "server-a", group_id: "group-a" };
		insert("replication_scopes", {
			...scope,
			label: scope_id,
			kind: "team",
			authority_type: "coordinator",
			membership_epoch: 1,
			status: "active",
			created_at: NOW,
			updated_at: NOW,
		});
		for (const device_id of [LOCAL, PEER])
			insert("scope_memberships", {
				...scope,
				device_id,
				role: "member",
				status: "active",
				membership_epoch: 1,
				updated_at: NOW,
			});
	}
	await refreshTestScopeRows(store.db);
});

afterEach(() => {
	store.close();
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

/** A copy of the peer's memory. */
function addCopy(scope_id: string): number {
	return insert("memory_items", {
		session_id: insert("sessions", { started_at: NOW, cwd: "", project: "garden" }),
		kind: "discovery",
		title: "note",
		body_text: "first text",
		metadata_json: JSON.stringify({ clock_device_id: PEER }),
		visibility: "shared",
		import_key: KEY,
		origin_device_id: PEER,
		scope_id,
		project: "garden",
		rev: 1,
		active: 1,
		created_at: NOW,
		updated_at: NOW,
	});
}

const authorsDelete = (scope_id: string, fields: Partial<ReplicationOp> = {}): ReplicationOp => ({
	op_id: `delete-${scope_id}`,
	entity_type: "memory_item",
	entity_id: KEY,
	op_type: "delete",
	payload_json: null,
	clock_rev: 2,
	clock_updated_at: FORGOTTEN,
	clock_device_id: PEER,
	device_id: PEER,
	created_at: FORGOTTEN,
	scope_id,
	...fields,
});

const forgetHere = (id: number) => store.forget(id);

/** A snapshot from the author hides the stored copy at the clock of `authorsDelete`. */
function hideBySnapshot(scopeId: string, metadata?: Record<string, unknown>): void {
	const payload = {
		scope_id: scopeId,
		origin_device_id: PEER,
		active: 0,
		deleted_at: FORGOTTEN,
		has_deleted_at: true,
		...metadata,
	};
	const item = {
		entity_id: KEY,
		op_type: "delete" as const,
		payload_json: JSON.stringify(payload),
		clock_rev: 2,
		clock_updated_at: FORGOTTEN,
		clock_device_id: PEER,
	};
	const merged = mergeBootstrapSnapshot(
		store.db,
		PEER,
		[item],
		{
			reset_required: true,
			reason: "missing_scope",
			generation: 1,
			snapshot_id: "snapshot",
			baseline_cursor: null,
			retained_floor_cursor: null,
			scope_id: scopeId,
		},
		undefined,
		pairedSnapshotSender(store.db, LOCAL, PEER),
	);
	expect(merged.error ?? null).toBeNull();
}

/** Every other way a copy can come to be hidden. None names the exact copy as forgotten here. */
const HIDDEN_ELSEWHERE: Record<string, (id: number, scopeId: string) => void> = {
	"the author deleted": (_id, scopeId) => {
		expect(push(authorsDelete(scopeId))).toMatchObject({ applied: 1, errors: [] });
	},
	"a snapshot hid": (_id, scopeId) => hideBySnapshot(scopeId),
	"a snapshot hid before the same deletion arrived": (_id, scopeId) => {
		hideBySnapshot(scopeId);
		expect(push(authorsDelete(scopeId))).toMatchObject({ applied: 0, conflicts: 1 });
	},
	"a snapshot hid as moved before the same deletion arrived": (_id, scopeId) => {
		hideBySnapshot(scopeId, { inactive_kind: "retracted" });
		expect(push(authorsDelete(scopeId))).toMatchObject({ applied: 0, conflicts: 1 });
	},
	"this person forgot and the author then deleted": (id, scopeId) => {
		store.forget(id);
		const later = { clock_rev: 3, clock_updated_at: "2099-01-01T00:00:00.000Z" };
		expect(push(authorsDelete(scopeId, later))).toMatchObject({ applied: 1, errors: [] });
	},
};

interface Given {
	op: ReplicationOp;
	payload: Record<string, unknown>;
	metadata: Record<string, unknown>;
	live: number;
	forgotten: number;
}

/** A forgotten copy, a live one in another Space, and an edit of the author's for the live one. */
function given(
	forget: (id: number, scopeId: string) => void = forgetHere,
	[liveSpace, forgottenSpace] = [WORK, HOME],
): Given {
	const forgotten = addCopy(forgottenSpace);
	forget(forgotten, forgottenSpace);
	const live = addCopy(liveSpace);
	const metadata = { clock_device_id: PEER };
	return {
		live,
		forgotten,
		metadata,
		payload: {
			kind: "discovery",
			title: "note",
			body_text: "edited text",
			visibility: "shared",
			active: 1,
			deleted_at: null,
			scope_id: liveSpace,
			project: "garden",
			origin_device_id: PEER,
			metadata_json: metadata,
		},
		op: {
			...authorsDelete(liveSpace),
			op_id: "change",
			op_type: "upsert",
			clock_rev: 4,
			clock_updated_at: CHANGED,
			created_at: CHANGED,
		},
	};
}

function push(op: ReplicationOp, payload?: Record<string, unknown>) {
	const sent = { ...op, payload_json: payload ? JSON.stringify(payload) : op.payload_json };
	return applyPeerReplicationOps({ db: store.db, scanner: new SecretScanner() }, [sent], LOCAL, {
		peerDeviceId: PEER,
		...pairedSender(store.db, PEER),
	});
}

const rows = () => store.db.prepare("SELECT * FROM memory_items ORDER BY id").all();
const row = (id: number) => store.db.prepare("SELECT * FROM memory_items WHERE id = ?").get(id);
const recorded = (opId: string) =>
	store.db.prepare("SELECT 1 FROM replication_ops WHERE op_id = ?").get(opId) !== undefined;
const deletionClock = (scopeId: string) =>
	retainedMemoryTombstoneClock(store.db, KEY, scopeId, PEER);
const set = (id: number, assignment: string) =>
	store.db.exec(`UPDATE memory_items SET ${assignment} WHERE id = ${id}`);

const directions = [
	{ liveSpace: WORK, forgottenSpace: HOME },
	{ liveSpace: HOME, forgottenSpace: WORK },
];

describe("beside a copy that was forgotten on this device", () => {
	it.each(directions)("lets an edit reach the live copy in $liveSpace", (spaces) => {
		const { live, forgotten, op, payload } = given(forgetHere, [
			spaces.liveSpace,
			spaces.forgottenSpace,
		]);
		const kept = row(forgotten);

		expect(push(op, payload)).toMatchObject({ applied: 1, skipped: 0, errors: [] });

		expect(row(live)).toMatchObject({
			body_text: "edited text",
			rev: 4,
			active: 1,
			deleted_at: null,
			visibility: "shared",
			project: "garden",
			scope_id: spaces.liveSpace,
		});
		expect(row(forgotten)).toEqual(kept);
		expect(rows()).toHaveLength(2);
		expect(recorded("change")).toBe(true);
	});

	it.each(directions)("lets a deletion reach the live copy in $liveSpace", (spaces) => {
		const { liveSpace, forgottenSpace } = spaces;
		const { live, forgotten, op } = given(forgetHere, [liveSpace, forgottenSpace]);
		const kept = row(forgotten);
		const keptClock = deletionClock(forgottenSpace);

		expect(push({ ...op, op_type: "delete" })).toMatchObject({ applied: 1, errors: [] });

		expect(row(live)).toMatchObject({ active: 0, rev: 4, scope_id: liveSpace });
		expect(row(forgotten)).toEqual(kept);
		expect(deletionClock(liveSpace)).toEqual([4, CHANGED, PEER]);
		expect(deletionClock(forgottenSpace)).toEqual(keptClock);
	});
});

it("applies the change in a pulled batch that checks its sender", () => {
	const { live, op, payload } = given();
	const sent = { ...op, payload_json: JSON.stringify(payload) };

	const result = applyReplicationOps(store.db, [sent], LOCAL, undefined, {
		...pairedSender(store.db, PEER),
		inboundScopeValidation: {
			peerDeviceId: PEER,
			pinnedFingerprint: fingerprintPublicKey(CANONICAL_PUBLIC_KEY),
		},
	});

	expect(result).toMatchObject({ applied: 1, errors: [] });
	expect(row(live)).toMatchObject({ body_text: "edited text" });
});

it("keeps the live copy's workspace and placement when the edit names the same", () => {
	const { live, op, payload } = given();
	set(live, "workspace_id = 'shared:garden', workspace_kind = 'shared'");
	storePlacementId(store.db, live, PLACEMENT);
	Object.assign(payload, { workspace_id: "shared:garden", placement_id: PLACEMENT });

	expect(push(op, payload)).toMatchObject({ applied: 1, errors: [] });

	expect(row(live)).toMatchObject({ workspace_id: "shared:garden", workspace_kind: "shared" });
	expect(storedPlacementId(store.db, live)).toBe(PLACEMENT);
});

describe.each(Object.entries(HIDDEN_ELSEWHERE))("beside a copy that %s", (how, hide) => {
	it.each(directions)("leaves out an edit for the live copy in $liveSpace", (spaces) => {
		const arranged = given(hide, [spaces.liveSpace, spaces.forgottenSpace]);
		// A snapshot can store the hidden copy as a new row.
		expect(rows()).toHaveLength(2);
		expect(rows()).toContainEqual(
			expect.objectContaining({ scope_id: spaces.forgottenSpace, active: 0 }),
		);

		if (!how.includes("hid as moved")) return expectNothingChanged(arranged, "upsert");
		// That row has no text and doesn't say that the memory was deleted.
		expect(push(arranged.op, arranged.payload)).toMatchObject({ applied: 1, errors: [] });
		expect(row(arranged.live)).toMatchObject({ body_text: "edited text" });
	});

	it.each(directions)("a deletion removes only the live copy in $liveSpace", (spaces) => {
		expectOnlyLiveDeleted(given(hide, [spaces.liveSpace, spaces.forgottenSpace]));
	});
});

it.each([1, -1])("an edit replaces a live and a forgotten copy in one Space (ID %i)", (sign) => {
	const { live, forgotten, op, payload } = given();
	set(forgotten, `scope_id = '${WORK}'`);
	set(live, `id = ${sign * live}`);

	expect(push(op, payload)).toMatchObject({ applied: 1, errors: [] });

	expect(rows()).toEqual([expect.objectContaining({ body_text: "edited text", active: 1 })]);
});

it("compares the change with the live copy only", () => {
	const { live, forgotten, op, payload } = given();
	set(live, "rev = 9");
	set(forgotten, "rev = 2");
	const before = rows();

	expect(push(op, payload)).toMatchObject({ applied: 0, conflicts: 1 });

	expect(rows()).toEqual(before);
});

type Case = [when: string, arrange: (given: Given) => void];
const send =
	(fields: Record<string, unknown>) =>
	({ payload }: Given) =>
		void Object.assign(payload, fields);
const envelope =
	(fields: Partial<ReplicationOp>) =>
	({ op }: Given) =>
		void Object.assign(op, fields);
const refile = { last_project_space_refile: { new_scope_id: WORK, updated_at: CHANGED } };

/** Gives this device's Forget another op ID. The op still names the copy. */
function renameForgetOp(opId: string): void {
	store.db
		.prepare("INSERT INTO replication_op_copies SELECT ?, copy_id FROM replication_op_copies")
		.run(opId);
	store.db.prepare("UPDATE replication_ops SET op_id = ?").run(opId);
}

/** A deletion at the copy's exact revision that doesn't say which copy it changed. */
function addUnnamedDeletion(id: number): void {
	const { rev, updated_at } = row(id) as { rev: number; updated_at: string };
	insert("replication_ops", {
		op_id: "unnamed",
		entity_type: "memory_item",
		entity_id: KEY,
		op_type: "delete",
		clock_rev: rev,
		clock_updated_at: updated_at,
		clock_device_id: LOCAL,
		device_id: LOCAL,
		created_at: updated_at,
		scope_id: HOME,
	});
}

/** What leaves in doubt which copy a change means, who sent it, or whether it may be written. */
/** The memory is another author's, by its key. */
function renameToThird({ op }: Given): void {
	store.db.prepare("UPDATE memory_items SET import_key = ?").run(keyBy(THIRD));
	store.db.prepare("UPDATE replication_ops SET entity_id = ?").run(keyBy(THIRD));
	op.entity_id = keyBy(THIRD);
}

const EITHER: Case[] = [
	[
		"the sender may not write to the Space",
		() =>
			void store.db.exec(
				`UPDATE scope_memberships SET status = 'revoked' WHERE device_id = '${PEER}'`,
			),
	],
	["another device's clock is on it", envelope({ clock_device_id: THIRD })],
	["another device recorded it", envelope({ device_id: THIRD })],
	["the live copy is Only me", ({ live }) => set(live, "visibility = 'private'")],
	["it names no Space", envelope({ scope_id: null })],
	[
		"it names Local only, where the live copy is",
		({ live, op, payload }) => {
			set(live, "scope_id = 'local-default'");
			op.scope_id = "local-default";
			payload.scope_id = "local-default";
		},
	],
];

/** What leaves in doubt how the other copy was hidden, or that both are the same author's. */
const OTHER_COPY: Case[] = [
	["the live copy names another origin", ({ live }) => set(live, `origin_device_id = '${THIRD}'`)],
	[
		"the forgotten copy names another origin",
		({ forgotten }) => set(forgotten, `origin_device_id = '${THIRD}'`),
	],
	["the forgotten copy was Only me", ({ forgotten }) => set(forgotten, "visibility = 'private'")],
	["a third copy is stored", () => void addCopy("space-other")],
	["the forgotten copy names no Space", ({ forgotten }) => set(forgotten, "scope_id = NULL")],
	[
		"nothing shows that the other copy was forgotten",
		() => void store.db.exec("DELETE FROM replication_ops"),
	],
	[
		"a cleanup hid the other copy",
		({ forgotten }) => set(forgotten, "active = 0, deleted_at = NULL"),
	],
	["the other copy is live", ({ forgotten }) => set(forgotten, "active = 1, deleted_at = NULL")],
	["a move left the other copy behind", () => renameForgetOp("~scope-reassign:a:0-delete")],
	...["backfill:delete", "rescoped:backfill:delete"].map(
		(opId): Case => [
			`only ${opId} names the other copy`,
			({ forgotten }) => {
				renameForgetOp(opId);
				addUnnamedDeletion(forgotten);
			},
		],
	),
	[
		"only an op that isn't a deletion names the other copy",
		({ forgotten }) => {
			store.db.exec("UPDATE replication_ops SET op_type = 'upsert', payload_json = NULL");
			addUnnamedDeletion(forgotten);
		},
	],
	[
		"the deletion of the other copy names no copy",
		() => void store.db.exec("DELETE FROM replication_op_copies"),
	],
	[
		"the deletion of the other copy names the live one",
		({ live, forgotten }) => {
			store.db.exec("DELETE FROM replication_op_copies");
			const opId = store.db.prepare("SELECT op_id FROM replication_ops").pluck().get();
			recordOpCopy(store.db, String(opId), live);
			addUnnamedDeletion(forgotten);
		},
	],
	[
		"another device's deletion names the other copy",
		() => void store.db.prepare("UPDATE replication_ops SET device_id = ?").run(THIRD),
	],
	[
		"the other copy was removed from this device only",
		({ forgotten }) => {
			store.db.transaction(() => recordCopyRemovedHere(store.db, forgotten))();
			expect(copyRemovedHere(store.db, forgotten)).toBe(true);
		},
	],
];

const PLACEMENT = "0f6b1c1e-5d1a-4c3b-9a51-2f0d8e3b7a10";
const OTHER_PLACEMENT = "1f6b1c1e-5d1a-4c3b-9a51-2f0d8e3b7a10";

const EDITS: Case[] = [
	["it names another workspace", send({ workspace_id: "shared:other" })],
	["it names another kind of workspace", send({ workspace_kind: "team" })],
	[
		"it names another placement in the Space",
		({ live, payload }) => {
			storePlacementId(store.db, live, PLACEMENT);
			payload.placement_id = OTHER_PLACEMENT;
		},
	],
	[
		"it leaves out the placement the live copy has",
		({ live }) => storePlacementId(store.db, live, PLACEMENT),
	],
	["it makes the memory private", send({ visibility: "private" })],
	["it moves the memory to another Project", send({ project: "orchard" })],
	["its content names another Space", send({ scope_id: HOME })],
	["it deactivates the memory", send({ active: 0 })],
	["it names another origin", send({ origin_device_id: THIRD })],
	[
		"it names a blank person",
		({ live, payload }) => {
			set(live, "actor_id = 'person'");
			payload.actor_id = "";
		},
	],
	["it brings the memory into the Space", ({ metadata }) => void Object.assign(metadata, refile)],
];

const DELETIONS: Case[] = [
	[
		"both copies are in one Space, the live one listed first",
		({ live, forgotten }) => {
			set(forgotten, `scope_id = '${WORK}'`);
			set(live, "id = -1");
		},
	],
	["both copies are in one Space", ({ forgotten }) => set(forgotten, `scope_id = '${WORK}'`)],
	["its content can't be read", envelope({ payload_json: "{" })],
	["its content names another Space", envelope({ payload_json: `{"scope_id":"${HOME}"}` })],
	["it is the old side of a move", envelope({ op_id: "~scope-reassign:b:0-delete" })],
	["it only repeats a hidden row", envelope({ op_id: "backfill:delete" })],
	["it only repeats a hidden row in its Space", envelope({ op_id: "rescoped:backfill:delete" })],
];

function expectNothingChanged(
	arranged: Given,
	opType: "upsert" | "delete",
	result: Partial<ApplyResult> = { skipped: 1 },
) {
	const before = [rows(), deletionClock(HOME), deletionClock(WORK)];

	const { op, payload } = arranged;
	const pushed = opType === "upsert" ? push(op, payload) : push({ ...op, op_type: "delete" });

	expect([rows(), deletionClock(HOME), deletionClock(WORK)]).toEqual(before);
	expect(pushed).toMatchObject({ applied: 0, conflicts: 0, errors: [], ...result });
	expect(recorded(op.op_id)).toBe(false);
}

/** The deletion names the live copy's Space, so it means that copy whatever else is stored. */
function expectOnlyLiveDeleted({ live, op }: Given): void {
	const others = () => rows().filter((stored) => (stored as { id: number }).id !== live);
	const before = others();

	expect(push({ ...op, op_type: "delete" })).toMatchObject({ applied: 1, errors: [] });

	expect(row(live)).toMatchObject({ active: 0, rev: op.clock_rev, scope_id: op.scope_id });
	expect(others()).toEqual(before);
	expect(recorded(op.op_id)).toBe(true);
}

it.each([...EITHER, ...OTHER_COPY, ...EDITS])(
	"an edit changes nothing when %s",
	(_when, arrange) => {
		const arranged = given();
		arrange(arranged);
		expectNothingChanged(arranged, "upsert");
	},
);

it("an edit is refused when the memory's key names another author", () => {
	const arranged = given();
	renameToThird(arranged);
	expectNothingChanged(arranged, "upsert", { skipped: 0, refused: 1 });
});

it("a deletion changes nothing when the memory's key names another author", () => {
	const arranged = given();
	renameToThird(arranged);
	expectNothingChanged(arranged, "delete");
});

it.each([...EITHER, ...DELETIONS])("a deletion changes nothing when %s", (_when, arrange) => {
	const arranged = given();
	arrange(arranged);
	expectNothingChanged(arranged, "delete");
});

it.each(OTHER_COPY)("a deletion removes only the copy in its Space when %s", (_when, arrange) => {
	const arranged = given();
	arrange(arranged);
	expectOnlyLiveDeleted(arranged);
});

it("a deletion leaves a copy that a move hid as it is, so that it still shows the move", () => {
	const { live, forgotten, op } = given();
	set(forgotten, "active = 1, deleted_at = NULL, rev = 9");
	const move = { side: "old", memory_id: KEY, old_scope_id: WORK, new_scope_id: HOME, revision: 1 };
	set(live, `active = 0, deleted_at = '${NOW}'`);
	store.db
		.prepare("UPDATE memory_items SET metadata_json = ? WHERE id = ?")
		.run(JSON.stringify({ clock_device_id: PEER, last_scope_reassignment: move }), live);
	const hidden = row(live);

	push({ ...op, op_type: "delete" });

	expect(row(live)).toEqual(hidden);
});

describe("a deletion for a Space with one of two live copies", () => {
	const twoLive = () => {
		const arranged = given();
		set(arranged.forgotten, "active = 1, deleted_at = NULL");
		return arranged;
	};

	it("removes a copy that was changed on this device before", () => {
		const arranged = twoLive();
		set(
			arranged.live,
			"rev = 3, metadata_json = json_set(metadata_json, '$.clock_device_id', 'device-local')",
		);

		expectOnlyLiveDeleted(arranged);
	});

	it("keeps a newer copy", () => {
		const { live, op } = twoLive();
		set(live, "rev = 9");
		const before = rows();

		expect(push({ ...op, op_type: "delete" })).toMatchObject({ applied: 0, conflicts: 1 });

		expect(rows()).toEqual(before);
	});

	it("keeps the copy deleted when it already was", () => {
		const { live, forgotten, op } = twoLive();
		store.forget(live);
		const other = row(forgotten);

		expect(push({ ...op, op_type: "delete" })).toMatchObject({ applied: 1, errors: [] });

		expect(row(live)).toMatchObject({ active: 0, scope_id: WORK });
		expect(row(forgotten)).toEqual(other);
	});

	it("stops the author's older text from coming back into that Space", () => {
		const { op, payload } = twoLive();
		push({ ...op, op_type: "delete", clock_rev: 6 });
		const before = rows();

		push({ ...op, op_id: "older edit" }, payload);

		expect(rows()).toEqual(before);
	});
});
