/*
 * codemem-dr66m: a device can hold two copies of a peer's memory, the one in their Space and the
 * one from before Spaces that waits in the legacy review. The author's next edit used to reach
 * neither, and the pull that delivered it moved on, so no retry offered it again.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import {
	seedEarlierMappingMove,
	seedEarlierProjectMapping,
} from "./earlier-project-mapping-test-fixtures.js";
import { copyRemovedHere, recordCopyRemovedHere } from "./memory-copy-provenance.js";
import { ensureMemorySourceIdentitySchema } from "./memory-source-identity.js";
import { storeTombstone } from "./memory-tombstones.js";
import { confirmTestProjectSpaces } from "./project-space-test-fixtures.js";
import { populateMemoryRefs } from "./ref-populate.js";
import { ensureScopeBackfillScopes } from "./scope-backfill.js";
import { getCachedScopeAuthorization } from "./scope-membership-cache-read.js";
import {
	recordTestLocalIdentity,
	refreshTestScopeRows,
} from "./scope-membership-cache-test-fixtures.js";
import { SecretScanner } from "./secret-scanner.js";
import { personKeptByUpdate } from "./sent-memory-person.js";
import * as syncAuth from "./sync-auth.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import type { RequestJsonExecutor } from "./sync-http-client.js";
import * as syncIdentity from "./sync-identity.js";
import { syncOnce } from "./sync-pass.js";
import {
	type ApplyResult,
	applyPeerReplicationOps,
	filterReplicationOpsForSyncWithStatus,
	getReplicationCursor,
	getSyncResetState,
	loadMemorySnapshotPageForPeer,
	loadReplicationOpsForPeer,
	recordReplicationOp,
	setReplicationCursor,
	setSyncResetState,
} from "./sync-replication.js";
import { applyTeamMemberRemovals } from "./team-member-removal-policy.js";
import { linkTeamToCoordinatorGroup } from "./team-member-removal-test-fixtures.js";
import { initTestSchemaWithPeers, pairedSender } from "./test-utils.js";
import type { ReplicationOp } from "./types.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("./coordinator-settings.js", () => ({ coordinatorGap: () => null }));

type Db = InstanceType<typeof Database>;
type Fields = Record<string, string | number | null>;

const NOW = "2026-01-01T00:00:00.000Z";
const EDITED = "2026-01-02T00:00:00.000Z";
const LOCAL = "device-local";
const PEER = "device-peer";
const THIRD = "device-third";
const REVIEW = "legacy-shared-review";
const SPACE = "other-space";
const TEAM_SPACE = "team-space";
const TEAM_PROJECT = "team-project";
const COORDINATOR = "https://coord.example.test";
const GROUP = "group-a";
const keyBy = (device: string) =>
	`memory-source-v1:${Buffer.from(device).toString("base64url")}:0f6b1c1e-5d1a-4c3b-9a51-2f0d8e3b7a10`;
const KEY = keyBy(PEER);
const times = { created_at: NOW, updated_at: NOW };

let dir: string;
const open: Db[] = [];

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "codemem-review-edit-"));
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
});

afterEach(() => {
	for (const db of open.splice(0)) db.close();
	rmSync(dir, { recursive: true, force: true });
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

function openStore(path: string): Db {
	const db = new Database(path);
	open.push(db);
	return db;
}

function insert(db: Db, table: string, values: Fields): number {
	const columns = Object.keys(values);
	const sql = `INSERT INTO ${table}(${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`;
	return Number(db.prepare(sql).run(...Object.values(values)).lastInsertRowid);
}

/** A copy of the peer's memory, with a file and a concept of its own. */
function copy(db: Db, scope: string | null, fields: Fields = {}): number {
	const project = fields.project ?? "own-project";
	const id = insert(db, "memory_items", {
		session_id: insert(db, "sessions", { started_at: NOW, cwd: "", project }),
		kind: "discovery",
		title: "note",
		body_text: "first text",
		metadata_json: JSON.stringify({ clock_device_id: PEER }),
		visibility: "shared",
		import_key: KEY,
		origin_device_id: PEER,
		scope_id: scope,
		project,
		files_modified: '["first.ts"]',
		concepts: '["first"]',
		rev: 1,
		active: 1,
		...times,
		...fields,
	});
	populateMemoryRefs(db, id, null, ["first.ts"], ["first"]);
	return id;
}

/** Everything stored for one copy: its row, its session and its references. */
function stored(db: Db, id: number) {
	const all = (sql: string) => db.prepare(sql).all(id);
	return {
		row: all("SELECT * FROM memory_items WHERE id = ?"),
		session: all(
			"SELECT * FROM sessions WHERE id = (SELECT session_id FROM memory_items WHERE id = ?)",
		),
		files: all("SELECT * FROM memory_file_refs WHERE memory_id = ? ORDER BY file_path"),
		concepts: all("SELECT * FROM memory_concept_refs WHERE memory_id = ? ORDER BY concept"),
	};
}

const copyIds = (db: Db) =>
	db.prepare("SELECT id FROM memory_items WHERE import_key = ? ORDER BY id").pluck().all(KEY);
const spaceCopy = (db: Db) =>
	db
		.prepare("SELECT id, rev, body_text FROM memory_items WHERE import_key = ? AND scope_id = ?")
		.get(KEY, SPACE) as { id: number; rev: number; body_text: string };

/** Whether this device recorded the op, and how often it counted its receipt. */
function progress(db: Db, opId: string) {
	const count = (sql: string) => Number(db.prepare(sql).pluck().get(opId));
	return {
		recorded: count("SELECT COUNT(*) FROM replication_ops WHERE op_id = ?"),
		receipts: count(
			"SELECT COUNT(*) FROM sync_transfer_receipts WHERE transfer_id = ? AND direction = 'receive'",
		),
	};
}

const FINGERPRINT = fingerprintPublicKey(CANONICAL_PUBLIC_KEY);
const BASELINE = `${NOW}|baseline`;

/** One device in the Space, whose Team shares a Project that a review copy also names. */
async function device(self: string, path: string): Promise<{ db: Db; teamId: string }> {
	const db = openStore(path);
	initTestSchemaWithPeers(db, [self === LOCAL ? PEER : LOCAL]);
	recordTestLocalIdentity(db, self);
	const authority = { coordinatorId: COORDINATOR, groupId: GROUP };
	const teamId = linkTeamToCoordinatorGroup(db, { candidateId: "candidate-a", ...authority });
	const policy = { status: "active", provenance: "test", revision: "r1" };
	const managed = { ...policy, migration_state: "user_managed", ...times };
	insert(db, "policy_teams", {
		team_id: teamId,
		display_name: "Team",
		idempotency_key: "team",
		...managed,
	});
	for (const id of [LOCAL, PEER]) {
		const person = { identity_id: `person-${id}`, ...managed };
		insert(db, "identity_devices", {
			device_id: id,
			display_name: id,
			idempotency_key: `binding-${id}`,
			...person,
		});
		insert(db, "policy_team_memberships", {
			team_id: teamId,
			role: "member",
			idempotency_key: `membership-${id}`,
			...person,
		});
	}
	for (const scope_id of [TEAM_SPACE, SPACE]) {
		const scope = { scope_id, coordinator_id: COORDINATOR, group_id: GROUP, membership_epoch: 0 };
		const label = { label: scope_id, kind: "team", authority_type: "coordinator" };
		insert(db, "replication_scopes", { ...scope, ...label, status: "active", ...times });
		for (const device_id of [LOCAL, PEER]) {
			const member = { device_id, role: "member", status: "active", updated_at: NOW };
			insert(db, "scope_memberships", { ...scope, ...member });
		}
	}
	insert(db, "project_scope_mappings", {
		workspace_identity: TEAM_PROJECT,
		project_pattern: TEAM_PROJECT,
		scope_id: TEAM_SPACE,
		priority: 0,
		source: "user",
		...times,
	});
	insert(db, "project_recipients", {
		canonical_project_identity: TEAM_PROJECT,
		recipient_kind: "team",
		recipient_id: teamId,
		status: "active",
		provenance: "test",
		policy_revision: "r1",
		migration_state: "completed",
		idempotency_key: "recipient-team",
		...times,
	});
	await refreshTestScopeRows(db, {}, { keysDir: join(dir, `keys-${self}`) });
	ensureScopeBackfillScopes(db, NOW);
	return { db, teamId };
}

/** The author's answers, from its real page loader, outbound filter and snapshot reader. */
function answers(author: Db, served: string[]): RequestJsonExecutor {
	return async (method, url) => {
		const { pathname, searchParams } = new URL(url);
		if (method === "POST") return [200, { applied: 0, skipped: 0, errors: [] }];
		const scopeId = searchParams.get("scope_id");
		const state = getSyncResetState(author, scopeId);
		if (pathname === "/v1/status") {
			const scope = { scope_id: SPACE, label: SPACE, authority_type: "coordinator" };
			const sync_reset = getSyncResetState(author, SPACE);
			return [
				200,
				{
					fingerprint: FINGERPRINT,
					protocol_version: "2",
					sync_capability: "scoped",
					sync_reset: state,
					authorized_scopes: [{ ...scope, membership_epoch: 0, sync_reset }],
				},
			];
		}
		if (pathname === "/v1/snapshot") {
			const { items } = loadMemorySnapshotPageForPeer(author, {
				peerDeviceId: LOCAL,
				localDeviceId: PEER,
				scopeId,
				generation: state.generation,
				snapshotId: state.snapshot_id,
				baselineCursor: state.baseline_cursor,
				limit: 100,
			});
			served.push(...items.map((item) => `snapshot rev ${item.clock_rev}`));
			return [200, { ...state, scope_id: scopeId, items, has_more: false, next_page_token: null }];
		}
		const page = loadReplicationOpsForPeer(author, {
			since: searchParams.get("since"),
			limit: 100,
			scopeId: scopeId ?? undefined,
			deviceId: PEER,
			generation: Number(searchParams.get("generation")),
			snapshotId: searchParams.get("snapshot_id"),
			baselineCursor: searchParams.get("baseline_cursor"),
		});
		if (page.reset_required) throw new Error(`reset: ${page.reset.reason}`);
		const [ops] = filterReplicationOpsForSyncWithStatus(author, page.ops, LOCAL, {
			localDeviceId: PEER,
			supportsReassignScope: true,
		});
		served.push(...ops.map((op) => `${op.op_type} rev ${op.clock_rev}`));
		const body = { ops, next_cursor: page.nextCursor, skipped: page.ops.length - ops.length };
		return [200, { ...page.boundary, scope_id: scopeId, reset_required: false, ...body }];
	};
}

/** One real sync pass by the receiver. Returns what the author served in it. */
async function sync(receiver: Db, author: Db): Promise<string[]> {
	const served: string[] = [];
	const result = await syncOnce(receiver, PEER, ["http://peer.example.test:47337"], {
		requestExecutor: answers(author, served),
		scanner: new SecretScanner(),
		directNoise: { active: false },
	});
	expect(result, result.error).toMatchObject({ ok: true });
	return served;
}

/** The author edits the memory where it is. Returns the op that carries the edit. */
function edit(author: Db, word: string): ReplicationOp {
	const { id, rev } = spaceCopy(author);
	const now = new Date().toISOString();
	author
		.prepare(`UPDATE memory_items SET body_text = ?, files_modified = ?, concepts = ?, rev = ?,
			updated_at = ? WHERE id = ?`)
		.run(`${word} text`, `["${word}.ts"]`, `["${word}"]`, rev + 1, now, id);
	recordReplicationOp(author, { memoryId: id, opType: "upsert", deviceId: PEER, createdAt: now });
	return author
		.prepare("SELECT * FROM replication_ops ORDER BY rowid DESC LIMIT 1")
		.get() as ReplicationOp;
}

interface Pushed {
	db: Db;
	op: ReplicationOp;
	payload: Record<string, unknown>;
	metadata: Record<string, unknown>;
	inSpace: number;
	inReview: number;
}

function pushed(): Pushed {
	const db = openStore(":memory:");
	initTestSchemaWithPeers(db, [PEER]);
	recordTestLocalIdentity(db, LOCAL);
	ensureScopeBackfillScopes(db, NOW);
	const authority = { authority_type: "coordinator", coordinator_id: COORDINATOR };
	const scope = { scope_id: SPACE, label: SPACE, kind: "team", group_id: GROUP, ...authority };
	insert(db, "replication_scopes", { ...scope, status: "active", ...times });
	const inReview = copy(db, REVIEW);
	const inSpace = copy(db, SPACE, { rev: 3 });
	const op: ReplicationOp = {
		op_id: "edit",
		entity_type: "memory_item",
		entity_id: KEY,
		op_type: "upsert",
		payload_json: null,
		clock_rev: 4,
		clock_updated_at: EDITED,
		clock_device_id: PEER,
		device_id: PEER,
		created_at: EDITED,
		scope_id: SPACE,
	};
	const metadata = { clock_device_id: PEER };
	const payload = {
		kind: "discovery",
		title: "note",
		body_text: "edited text",
		visibility: "shared",
		active: 1,
		deleted_at: null,
		scope_id: SPACE,
		project: "own-project",
		origin_device_id: PEER,
		metadata_json: metadata,
	};
	return { db, op, payload, metadata, inSpace, inReview };
}

function push({ db, op, payload }: Pushed, ops = [op]) {
	const sent = ops.map((each) => ({ ...each, payload_json: JSON.stringify(payload) }));
	const store = { db, scanner: new SecretScanner() };
	// A peer with no pinned key here can't be authenticated, so it has nothing to name.
	const pinned = db.prepare("SELECT 1 FROM sync_peers WHERE public_key IS NOT NULL").get();
	const sender = pinned ? pairedSender(db, PEER) : {};
	return applyPeerReplicationOps(store, sent, LOCAL, { peerDeviceId: PEER, ...sender });
}

const set = (id: "inSpace" | "inReview", assignment: string) => (given: Pushed) => {
	given.db.exec(`UPDATE memory_items SET ${assignment} WHERE id = ${given[id]}`);
};
const send = (fields: Record<string, unknown>) => (given: Pushed) => {
	Object.assign(given.payload, fields);
};
const envelope = (fields: Partial<ReplicationOp>) => (given: Pushed) => {
	Object.assign(given.op, fields);
};
const run = (sql: string) => (given: Pushed) => {
	given.db.exec(sql);
};
const rename = (key: string) => (given: Pushed) => {
	given.db.prepare("UPDATE memory_items SET import_key = ?").run(key);
	given.op.entity_id = key;
};
const verifyCreator =
	(device: string) =>
	({ db, op }: Pushed) => {
		ensureMemorySourceIdentitySchema(db);
		insert(db, "memory_source_bindings", {
			entity_id: op.entity_id,
			source_device_id: device,
			evidence: "authenticated_namespace",
			created_at: NOW,
		});
	};
/** The person the Space copy names, and the one the update names, if it says. */
const people = (held: string | null, named?: unknown) => (given: Pushed) => {
	given.db.prepare("UPDATE memory_items SET actor_id = ? WHERE id = ?").run(held, given.inSpace);
	given.payload.actor_id = named;
};
/** The move records the update carries, and the ones the Space copy already has. */
const moves = (incoming: object, held: object) => (given: Pushed) => {
	Object.assign(given.metadata, incoming);
	given.db
		.prepare("UPDATE memory_items SET metadata_json = ? WHERE id = ?")
		.run(JSON.stringify({ clock_device_id: PEER, ...held }), given.inSpace);
};
const membership = `INSERT INTO scope_memberships(scope_id, device_id, role, status,
	membership_epoch, updated_at) VALUES ('${REVIEW}', '${LOCAL}', 'member', 'revoked', 0, '${NOW}')`;
const refusal = `INSERT INTO recipient_policy_deny_overlays(canonical_project_identity, scope_id,
	device_id, generation, reason_code, created_at, updated_at)
	VALUES ('own-project', '${REVIEW}', '${LOCAL}', 1, 'pending_revoke', '${NOW}', '${NOW}')`;
const refile = (updated_at: string) => ({
	last_project_space_refile: { old_scope_id: "next-space", new_scope_id: SPACE, updated_at },
});
const mapped = (updated_at: string) => ({
	last_project_scope_mapping: { mapping_id: 1, new_scope_id: SPACE, updated_at },
});
const reassigned = (fields: object) => ({
	last_scope_reassignment: { old_scope_id: "next-space", new_scope_id: SPACE, ...fields },
});

type Case = [when: string, arrange: (given: Pushed) => void];

/** What can hold while an edit is still an ordinary one. */
const ORDINARY_EDITS: Case[] = [
	["nothing else is unusual", () => {}],
	["it leaves out whether the memory is active", send({ active: undefined })],
	["it says null for whether the memory is active", send({ active: null })],
	["it says the memory is active as text", send({ active: "1" })],
	[
		"it still records moves the Space copy already has",
		(given) => {
			const past = { ...refile(NOW), ...mapped(NOW), ...reassigned({ revision: 3 }) };
			moves(past, past)(given);
		},
	],
	["only the review copy names a person", set("inReview", "actor_id = 'person'")],
	["it names the same person as the Space copy", people("person", "person")],
	["it leaves out the person the Space copy names", people("person")],
	["it says null for the person the Space copy names", people("person", null)],
	["it names a person and the Space copy names none", people(null, "person")],
	["it names a person and the Space copy's is blank", people("", "person")],
	["it leaves out a person the Space copy names with spaces", people(" person ")],
	[
		"the review copy was removed from this device only",
		(given) => {
			set("inReview", `active = 0, deleted_at = '${NOW}'`)(given);
			given.db.transaction(() => recordCopyRemovedHere(given.db, given.inReview))();
			expect(copyRemovedHere(given.db, given.inReview)).toBe(true);
		},
	],
];

/** What each leaves in doubt: who wrote the update, which copy it means, or whether it is an edit. */
const OTHER_UPDATES: Case[] = [
	["another device recorded it", envelope({ device_id: THIRD })],
	["another device's clock is on it", envelope({ clock_device_id: THIRD })],
	["the memory's key names no author", rename("memory:from-before-named-keys")],
	[
		"only a stored record of its creator names the author, not the memory's key",
		(given) => {
			rename("memory:from-before-named-keys")(given);
			verifyCreator(PEER)(given);
		},
	],
	["it names another origin", send({ origin_device_id: THIRD })],
	["it names no origin", send({ origin_device_id: null })],
	["the Space copy names another origin", set("inSpace", `origin_device_id = '${THIRD}'`)],
	[
		"it names another person than the Space copy",
		(given) => {
			set("inSpace", "actor_id = 'person'")(given);
			send({ actor_id: "someone-else" })(given);
		},
	],
	[
		"the review copy names another person",
		(given) => {
			set("inReview", "actor_id = 'someone-else'")(given);
			send({ actor_id: "person" })(given);
		},
	],
	["it names a blank person", people("person", "")],
	["it names only spaces as the person", people("person", "  ")],
	["it names the same person with spaces", people("person", " person ")],
	["it names the Space copy's person without that copy's spaces", people(" person ", "person")],
	["it names a number where the Space copy names nobody", people(null, 5)],
	["it names the Space copy's person as a number", people("5", 5)],
	["a third copy is stored", ({ db }) => void copy(db, "next-space")],
	[
		"neither copy is in the Space",
		(given) => {
			set("inSpace", "scope_id = 'next-space'")(given);
			send({ scope_id: null })(given);
		},
	],
	["the Space copy is inactive", set("inSpace", "active = 0")],
	["the Space copy is deleted", set("inSpace", `deleted_at = '${NOW}'`)],
	["the Space copy is private", set("inSpace", "visibility = 'private'")],
	["the other copy is not filed in the review yet", set("inReview", "scope_id = NULL")],
	["the review copy is private", set("inReview", "visibility = 'private'")],
	["the review copy was deleted", set("inReview", `active = 0, deleted_at = '${NOW}'`)],
	["a policy refuses the review to this device", run(refusal)],
	["this device's membership in the review was revoked", run(membership)],
	[
		"the review was archived",
		run(`UPDATE replication_scopes SET status = 'archived' WHERE scope_id = '${REVIEW}'`),
	],
	["it deactivates the memory", send({ active: 0 })],
	["it deactivates the memory as text", send({ active: "0" })],
	["it deactivates the memory as padded text", send({ active: " 0 " })],
	["it stores another number than active", send({ active: 2 })],
	["it stores another number than active, as text", send({ active: "2" })],
	["it deletes the memory", send({ deleted_at: EDITED })],
	["it makes the memory private", send({ visibility: "private" })],
	["its content names another Space", send({ scope_id: "next-space" })],
	["it is a delete", envelope({ op_type: "delete" })],
	[
		"the Space is only on this device",
		run(`UPDATE replication_scopes SET authority_type = 'local' WHERE scope_id = '${SPACE}'`),
	],
	["a refile brought it back into the Space", moves(refile(EDITED), {})],
	["it records another refile than the Space copy", moves(refile(EDITED), refile(NOW))],
	["it records an old refile the Space copy lacks", moves(refile(NOW), {})],
	["it dropped the refile the Space copy records", moves({}, refile(NOW))],
	["the refile both record is this update", moves(refile(EDITED), refile(EDITED))],
	["an earlier version's mapping moved it", moves(mapped(EDITED), {})],
	["the mapping move both record is this update", moves(mapped(EDITED), mapped(EDITED))],
	["a reassignment moved it", moves(reassigned({ reassigned_at: EDITED }), {})],
	[
		"the timed reassignment both record is this update",
		moves(reassigned({ reassigned_at: EDITED }), reassigned({ reassigned_at: EDITED })),
	],
	[
		"the numbered reassignment both record is this update",
		moves(reassigned({ revision: 4 }), reassigned({ revision: 4 })),
	],
];

describe.each([
	{ team: "a member of the Team", removed: false, review: "not_authorized" },
	{ team: "removed from the Team", removed: true, review: "policy_denied" },
])("a sync with the author, on a device whose person is $team", ({ removed, review }) => {
	beforeEach(() => {
		vi.spyOn(syncIdentity, "ensureDeviceIdentity").mockReturnValue([LOCAL, "ed25519 fixture"]);
		const noHeaders = {} as syncAuth.DirectPeerAuthHeaders;
		vi.spyOn(syncAuth, "buildDirectPeerAuthHeaders").mockReturnValue(noHeaders);
	});

	it("brings edits to the Space copy, before and after a restart, and leaves the review copy", async () => {
		const files = { author: join(dir, "author.sqlite"), receiver: join(dir, "receiver.sqlite") };
		const author = await device(PEER, files.author);
		const receiver = await device(LOCAL, files.receiver);
		// A Team Project in the review is what makes the removal refuse the review too.
		copy(receiver.db, REVIEW, { import_key: "holder", project: TEAM_PROJECT });
		const reviewId = copy(receiver.db, REVIEW, { body_text: "text from before Spaces" });
		const reviewCopy = stored(receiver.db, reviewId);
		// The author's memory left its own review as an earlier version moved it, so every later
		// edit carries the record of that old move.
		const mapping = { workspaceIdentity: "own", projectPattern: "own-project", scopeId: SPACE };
		const move = {
			memoryId: copy(author.db, REVIEW),
			mappingId: seedEarlierProjectMapping(author.db, mapping),
			deviceId: PEER,
			oldScopeId: REVIEW,
			newScopeId: SPACE,
		};
		author.db.transaction(() => seedEarlierMappingMove(author.db, move))();
		const newest = author.db.prepare(
			"SELECT created_at || '|' || op_id FROM replication_ops ORDER BY created_at DESC, op_id DESC",
		);
		const boundary = { generation: 1, snapshot_id: "snapshot" };
		setSyncResetState(author.db, { ...boundary, baseline_cursor: BASELINE });
		const baseline_cursor = String(newest.pluck().get());
		setSyncResetState(author.db, { ...boundary, baseline_cursor }, SPACE);
		setReplicationCursor(receiver.db, PEER, { lastApplied: BASELINE });

		expect(await sync(receiver.db, author.db)).toEqual(["snapshot rev 3"]);
		if (removed)
			for (const { db, teamId } of [author, receiver]) {
				const removal = { group_id: GROUP, team_id: teamId, identity_id: `person-${LOCAL}` };
				const notice = { removal_seq: 1, removed_at: NOW, removed_by_device_id: null };
				const removals = [{ ...removal, ...notice }];
				const input = { coordinatorId: COORDINATOR, groupId: GROUP, removals, now: NOW };
				expect(applyTeamMemberRemovals(db, input).revoked).toHaveLength(1);
			}
		const access = { deviceId: LOCAL, scopeId: REVIEW };
		expect(getCachedScopeAuthorization(receiver.db, access).state).toBe(review);
		const { id } = spaceCopy(receiver.db);
		const before = stored(receiver.db, id);

		const op = edit(author.db, "edited");
		expect(await sync(receiver.db, author.db)).toEqual(["upsert rev 4"]);

		const after = stored(receiver.db, id);
		expect(after.row).toMatchObject([{ rev: 4, body_text: "edited text", scope_id: SPACE }]);
		expect(after.session).toEqual(before.session);
		expect(after.files).toMatchObject([{ file_path: "edited.ts" }]);
		expect(after.concepts).toMatchObject([{ concept: "edited" }]);
		expect(progress(receiver.db, op.op_id)).toEqual({ recorded: 1, receipts: 1 });
		expect(getReplicationCursor(receiver.db, PEER, SPACE)[0]).toBe(newest.pluck().get());

		for (const db of open.splice(0)) db.close();
		const [authorAgain, receiverAgain] = [openStore(files.author), openStore(files.receiver)];
		expect(await sync(receiverAgain, authorAgain)).toEqual([]);
		const store = { db: receiverAgain, scanner: new SecretScanner() };
		const delivery = { peerDeviceId: PEER, ...pairedSender(receiverAgain, PEER) };
		expect(applyPeerReplicationOps(store, [op], LOCAL, delivery)).toMatchObject({ skipped: 1 });
		expect(stored(receiverAgain, id)).toEqual(after);
		expect(progress(receiverAgain, op.op_id)).toEqual({ recorded: 1, receipts: 1 });
		edit(authorAgain, "later");
		expect(await sync(receiverAgain, authorAgain)).toEqual(["upsert rev 5"]);
		expect(spaceCopy(receiverAgain)).toEqual({ id, rev: 5, body_text: "later text" });

		expect(stored(receiverAgain, reviewId)).toEqual(reviewCopy);
		expect(copyIds(receiverAgain)).toEqual([reviewId, id]);
	});
});

describe("an edit pushed by the author", () => {
	it.each(ORDINARY_EDITS)("changes only the Space copy when %s", (_when, arrange) => {
		const given = pushed();
		arrange(given);
		const { db, inSpace, inReview } = given;
		const reviewCopy = stored(db, inReview);
		const wasRemovedHere = copyRemovedHere(db, inReview);
		const person = db.prepare("SELECT actor_id FROM memory_items WHERE id = ?").pluck();
		const sentPerson = given.payload.actor_id ?? person.get(inSpace);

		expect(push(given)).toMatchObject({ applied: 1, skipped: 0, conflicts: 0, errors: [] });

		expect(spaceCopy(db)).toEqual({ id: inSpace, rev: 4, body_text: "edited text" });
		expect(stored(db, inSpace).row).toMatchObject([
			{ active: 1, deleted_at: null, actor_id: null },
		]);
		// Nobody confirmed the author's device, so the person it names is kept as its claim only.
		expect(personKeptByUpdate(db, inSpace)).toBe(sentPerson);
		expect(progress(db, "edit")).toEqual({ recorded: 1, receipts: 1 });
		expect(stored(db, inReview)).toEqual(reviewCopy);
		expect(copyRemovedHere(db, inReview)).toBe(wasRemovedHere);
		expect(copyIds(db)).toEqual([inReview, inSpace]);
	});

	it.each(OTHER_UPDATES)("changes neither copy when %s", (_when, arrange) => {
		const given = pushed();
		arrange(given);
		const { db, inSpace, inReview } = given;
		const all = () => db.prepare("SELECT * FROM memory_items ORDER BY id").all();
		const before = [all(), stored(db, inSpace), stored(db, inReview)];

		const result = push(given);

		expect([all(), stored(db, inSpace), stored(db, inReview)]).toEqual(before);
		expect(result).toMatchObject({ applied: 0, skipped: 1, conflicts: 0, errors: [] });
		expect(progress(db, "edit")).toEqual({ recorded: 0, receipts: 0 });
	});

	it("replaces both copies when both are older and in the Space", () => {
		const given = pushed();
		set("inReview", `scope_id = '${SPACE}'`)(given);

		expect(push(given)).toMatchObject({ applied: 1, skipped: 0, errors: [] });
		expect(copyIds(given.db)).toEqual([given.inSpace]);
		expect(spaceCopy(given.db)).toMatchObject({ rev: 4, body_text: "edited text" });
	});

	/** Changes that nothing shows the author sent. They are refused, where others are skipped. */
	const NOT_FROM_AUTHOR: [...Case, Partial<ApplyResult>][] = [
		[
			"the author has no pinned key here",
			run("UPDATE sync_peers SET public_key = NULL, pinned_fingerprint = ''"),
			{ rejected: 1, errors: ["op edit: rejected — sender_not_member"] },
		],
		["the memory's key names another author", rename(keyBy(THIRD)), { refused: 1, errors: [] }],
		["this device verified another creator", verifyCreator(THIRD), { refused: 1, errors: [] }],
	];

	it.each(NOT_FROM_AUTHOR)("is refused when %s", (_when, arrange, refusal) => {
		const given = pushed();
		arrange(given);
		const { db, inSpace, inReview } = given;
		const all = () => db.prepare("SELECT * FROM memory_items ORDER BY id").all();
		const before = [all(), stored(db, inSpace), stored(db, inReview)];

		const result = push(given);

		expect([all(), stored(db, inSpace), stored(db, inReview)]).toEqual(before);
		expect(result).toMatchObject({ applied: 0, skipped: 0, conflicts: 0, ...refusal });
		expect(progress(db, "edit")).toEqual({ recorded: 0, receipts: 0 });
	});

	it("loses to a newer Space copy, and is recorded so it isn't compared again", () => {
		const given = pushed();
		set("inSpace", "rev = 9")(given);
		const before = stored(given.db, given.inSpace);

		expect(push(given)).toMatchObject({ applied: 0, conflicts: 1 });

		expect(stored(given.db, given.inSpace)).toEqual(before);
		expect(progress(given.db, "edit")).toEqual({ recorded: 1, receipts: 0 });
	});

	it("doesn't undo the author's newer delete", () => {
		const given = pushed();
		const before = stored(given.db, given.inSpace);
		const deleted = { clock_rev: 5, clock_updated_at: EDITED, clock_device_id: PEER };
		const tombstone = { import_key: KEY, scope_id: SPACE, author_device_id: PEER, verified: true };
		storeTombstone(given.db, { ...tombstone, ...deleted }, { replaceClock: true });

		expect(push(given)).toMatchObject({ applied: 0, skipped: 1 });

		expect(stored(given.db, given.inSpace)).toEqual(before);
		expect(progress(given.db, "edit")).toEqual({ recorded: 0, receipts: 0 });
	});

	it("is checked against the Space copy's Project when it names none", async () => {
		const config = join(dir, "config.json");
		const coordinator = { sync_coordinator_url: COORDINATOR, sync_coordinator_group: GROUP };
		writeFileSync(config, JSON.stringify(coordinator));
		vi.stubEnv("CODEMEM_CONFIG", config);
		const given = pushed();
		set("inReview", "project = 'unrecorded-project'")(given);
		send({ project: null })(given);
		const records = { "own-project": SPACE };
		const group = { coordinatorUrl: COORDINATOR, groupId: GROUP };
		await confirmTestProjectSpaces(given.db, { ...group, records });

		expect(push(given)).toMatchObject({ applied: 1, errors: [] });

		expect(spaceCopy(given.db)).toMatchObject({ rev: 4, body_text: "edited text" });
	});

	it("asks who may read the review once per batch, however many edits it holds", () => {
		const policyReads = (edits: number) => {
			const given = pushed();
			const prepare = vi.spyOn(given.db, "prepare");
			const ops = Array.from({ length: edits }, (_, index) => ({
				...given.op,
				op_id: `edit-${index}`,
				clock_rev: 4 + index,
			}));
			expect(push(given, ops)).toMatchObject({ applied: edits });
			return prepare.mock.calls.filter(([sql]) => /FROM recipient_policy_deny_overlays/.test(sql))
				.length;
		};

		const once = policyReads(1);

		expect(once).toBeGreaterThan(0);
		expect(policyReads(3)).toBe(once);
	});
});
