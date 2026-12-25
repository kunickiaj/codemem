/*
 * codemem-b0snw.79: a device can hold one live copy of a peer's memory and a forgotten one in
 * another Space. The author's next change names the live copy's Space, so it can only mean that
 * copy, but it used to reach neither.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { copyRemovedHere, recordCopyRemovedHere } from "./memory-copy-provenance.js";
import { storedPlacementId, storePlacementId } from "./memory-placement.js";
import { retainedMemoryTombstoneClock } from "./memory-tombstones.js";
import {
	recordTestLocalIdentity,
	refreshTestScopeRows,
} from "./scope-membership-cache-test-fixtures.js";
import { SecretScanner } from "./secret-scanner.js";
import { MemoryStore } from "./store.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import { applyPeerReplicationOps, applyReplicationOps } from "./sync-replication.js";
import { insertTestPeer } from "./test-utils.js";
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

/** The person forgets the copy on this device, or the author's own deletion arrives. */
const FORGETTING = {
	"this person": (id: number) => store.forget(id),
	"the author": (_id: number, scopeId: string) => {
		expect(push(authorsDelete(scopeId))).toMatchObject({ applied: 1, errors: [] });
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
	forget: (id: number, scopeId: string) => void = FORGETTING["the author"],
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

describe.each(Object.entries(FORGETTING))("a copy that %s forgot", (_who, forget) => {
	it.each(directions)("lets an edit reach the live copy in $liveSpace", (spaces) => {
		const { live, forgotten, op, payload } = given(forget, [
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
		const { live, forgotten, op } = given(forget, [liveSpace, forgottenSpace]);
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
		activityPeerDeviceId: PEER,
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

/**
 * A deletion always takes a new revision of its own, so one with the copy's exact clock is what
 * hid it, also when a snapshot brought that revision first and the deletion then changed nothing.
 */
it("takes the author's deletion for proof when a snapshot brought the deleted copy first", () => {
	const { live, op, payload } = given((id) => {
		set(id, `active = 0, deleted_at = '${FORGOTTEN}', updated_at = '${FORGOTTEN}', rev = 2`);
		expect(push(authorsDelete(HOME))).toMatchObject({ applied: 0, conflicts: 1 });
	});

	expect(push(op, payload)).toMatchObject({ applied: 1, errors: [] });

	expect(row(live)).toMatchObject({ body_text: "edited text" });
});

/** A snapshot left the copy hidden by a move, and a deletion at the same clock changed nothing. */
it.each(["upsert", "delete"] as const)(
	"doesn't take a deletion that lost for proof (%s)",
	(opType) => {
		const arranged = given((id) => {
			const clock = [2, FORGOTTEN, PEER];
			const metadata = { clock_device_id: PEER, project_move_retraction_clock: clock };
			set(id, `active = 0, deleted_at = '${FORGOTTEN}', updated_at = '${FORGOTTEN}', rev = 2`);
			store.db
				.prepare("UPDATE memory_items SET metadata_json = ? WHERE id = ?")
				.run(JSON.stringify(metadata), id);
			expect(push(authorsDelete(HOME))).toMatchObject({ applied: 0, conflicts: 1 });
		});

		expectNothingChanged(arranged, opType);
	},
);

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

/** What leaves in doubt which copy a change means, who sent it, or whether it may be written. */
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
	[
		"the memory's key names another author",
		({ op }) => {
			store.db.prepare("UPDATE memory_items SET import_key = ?").run(keyBy(THIRD));
			store.db.prepare("UPDATE replication_ops SET entity_id = ?").run(keyBy(THIRD));
			op.entity_id = keyBy(THIRD);
		},
	],
	["the live copy names another origin", ({ live }) => set(live, `origin_device_id = '${THIRD}'`)],
	[
		"the forgotten copy names another origin",
		({ forgotten }) => set(forgotten, `origin_device_id = '${THIRD}'`),
	],
	["the live copy is Only me", ({ live }) => set(live, "visibility = 'private'")],
	["the forgotten copy was Only me", ({ forgotten }) => set(forgotten, "visibility = 'private'")],
	["a third copy is stored", () => void addCopy("space-other")],
	["the forgotten copy names no Space", ({ forgotten }) => set(forgotten, "scope_id = NULL")],
	["it names no Space", envelope({ scope_id: null })],
	[
		"it names Local only, where the live copy is",
		({ live, op, payload }) => {
			set(live, "scope_id = 'local-default'");
			op.scope_id = "local-default";
			payload.scope_id = "local-default";
		},
	],
	[
		"both copies are in one Space, the live one stored first",
		({ forgotten }) => {
			set(forgotten, `id = 99, scope_id = '${WORK}'`);
			store.db.prepare("UPDATE replication_ops SET scope_id = ?").run(WORK);
			store.db.prepare("DELETE FROM replication_op_copies").run();
		},
	],
	["both copies are in one Space", ({ forgotten }) => set(forgotten, `scope_id = '${WORK}'`)],
	[
		"nothing shows that the other copy was forgotten",
		() => void store.db.exec("DELETE FROM replication_ops"),
	],
	[
		"a cleanup hid the other copy",
		({ forgotten }) => set(forgotten, "active = 0, deleted_at = NULL"),
	],
	["the other copy is live", ({ forgotten }) => set(forgotten, "active = 1, deleted_at = NULL")],
	[
		"a move left the other copy behind",
		() => void store.db.exec("UPDATE replication_ops SET op_id = '~scope-reassign:a:0-delete'"),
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
	["its content can't be read", envelope({ payload_json: "{" })],
	["its content names another Space", envelope({ payload_json: `{"scope_id":"${HOME}"}` })],
	["it is the old side of a move", envelope({ op_id: "~scope-reassign:b:0-delete" })],
	["it only repeats a hidden row", envelope({ op_id: "backfill:delete" })],
	["it only repeats a hidden row in its Space", envelope({ op_id: "rescoped:backfill:delete" })],
];

function expectNothingChanged(arranged: Given, opType: "upsert" | "delete") {
	const before = [rows(), deletionClock(HOME), deletionClock(WORK)];

	const { op, payload } = arranged;
	const result = opType === "upsert" ? push(op, payload) : push({ ...op, op_type: "delete" });

	expect([rows(), deletionClock(HOME), deletionClock(WORK)]).toEqual(before);
	expect(result).toMatchObject({ applied: 0, skipped: 1, conflicts: 0, errors: [] });
	expect(recorded(op.op_id)).toBe(false);
}

describe.each(Object.entries(FORGETTING))("beside a copy that %s forgot", (_who, forget) => {
	it.each([...EITHER, ...EDITS])("an edit changes nothing when %s", (_when, arrange) => {
		const arranged = given(forget);
		arrange(arranged);
		expectNothingChanged(arranged, "upsert");
	});

	it.each([...EITHER, ...DELETIONS])("a deletion changes nothing when %s", (_when, arrange) => {
		const arranged = given(forget);
		arrange(arranged);
		expectNothingChanged(arranged, "delete");
	});
});
