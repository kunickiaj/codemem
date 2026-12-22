import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { beginLearningAccess } from "./learning-access.js";
import { beginTurnFeedback } from "./learning-turn-feedback.js";
import { REPOSITORY_IDENTITY_METADATA_KEY } from "./project.js";
import { refreshScopeMembershipCache } from "./scope-membership-cache.js";
import {
	cacheMember,
	cacheScope,
	cacheTime,
	cacheWireSnapshot,
	recordTestLocalIdentity,
} from "./scope-membership-cache-test-fixtures.js";
import { MemoryStore } from "./store.js";
import {
	applyReplicationOps,
	filterReplicationOpsForSync,
	loadReplicationOpsSince,
	reconcileStalePeerReceivedRows,
} from "./sync-replication.js";
import type { ReplicationOp } from "./types.js";

vi.mock("./project.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./project.js")>()),
	resolveGitRepositoryIdentity: () => null,
}));
vi.mock("./vectors.js", () => ({ storeVectors: vi.fn(async () => {}) }));

const scope = cacheScope();
const author = "device-author";
const reader = "device-reader";
let owner: MemoryStore;
let replica: MemoryStore;
let id: number;

async function memberStore(deviceId: string, peer: string) {
	vi.stubEnv("CODEMEM_DEVICE_ID", deviceId);
	const store = new MemoryStore(":memory:", {
		runtimeSigningKey: { deviceId, publicKey: CANONICAL_PUBLIC_KEY },
	});
	recordTestLocalIdentity(store.db, deviceId);
	store.db
		.prepare(`INSERT INTO sync_peers(peer_device_id,public_key,claimed_local_actor,created_at)
			VALUES (?,?,0,?)`)
		.run(peer, CANONICAL_PUBLIC_KEY, cacheTime);
	await refreshMembers(store);
	store.db
		.prepare(`INSERT INTO project_scope_mappings(workspace_identity,project_pattern,scope_id,
			priority,source,created_at,updated_at) VALUES ('/fixture','/fixture',?,100,'user',?,?)`)
		.run(scope.scope_id, cacheTime, cacheTime);
	return store;
}

async function refreshMembers(store: MemoryStore, current = scope) {
	const snapshot = cacheWireSnapshot(current, [
		cacheMember(current, author),
		cacheMember(current, reader),
	]);
	const result = await refreshScopeMembershipCache(store.db, {
		coordinatorId: "server-a",
		groupIds: ["group-a"],
		now: new Date(),
		fetchers: {
			listScopes: async () => ({ version: 1, items: [current] }),
			getScopeSnapshot: async () => snapshot,
		},
	});
	expect(result.status).toBe("refreshed");
}

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"], now: new Date(cacheTime) });
	vi.stubEnv("CODEMEM_ACTOR_ID", "");
	replica = await memberStore(reader, author);
	owner = await memberStore(author, reader);
	vi.stubEnv("CODEMEM_DEVICE_ID", "");
	const session = owner.startSession({ cwd: "/fixture", project: "fixture" });
	id = owner.remember(session, "discovery", "Build", "Use oldtool.", 0.8, [], {
		visibility: "shared",
		narrative: "Use oldtool.",
		facts: ["Keep logs."],
	});
});

afterEach(() => {
	owner?.close();
	replica?.close();
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

function draft(replacement: string) {
	const { body, revision, visibility, audience } = owner.memoryCorrectionForUser(id);
	expect(audience).toMatchObject({ devices: 1 });
	return {
		body,
		revision,
		visibility,
		audienceToken: audience?.token,
		start: 4,
		end: body.indexOf("."),
		replacement,
	};
}

// Advance the cursor clock independently of random operation IDs.
function correct(replacement: string) {
	vi.setSystemTime(Date.now() + 1000);
	return owner.memoryCorrectionForUser(id, draft(replacement));
}

function retire() {
	vi.setSystemTime(Date.now() + 1000);
	expect(owner.forgetForUser(id)).toBe(true);
}

function outbound(since: string | null = null) {
	const [ops, cursor] = loadReplicationOpsSince(owner.db, since, 100, author, scope.scope_id);
	const [allowed] = filterReplicationOpsForSync(owner.db, ops, reader, { localDeviceId: author });
	return { ops: allowed, cursor };
}

// Capture each revision while it is current. Later syncs filter out old upserts.
function packet(since: string | null = null) {
	const { ops, cursor } = outbound(since);
	expect(ops).toHaveLength(1);
	expect(cursor).toBeTruthy();
	const op = ops[0];
	if (!op) throw new Error("Missing shared memory operation");
	return { op, cursor };
}

function deliver(op: ReplicationOp) {
	return applyReplicationOps(replica.db, [op], reader, replica.scanner, {
		inboundScopeValidation: { peerDeviceId: author },
	});
}

function expectCurrent(tool: string, obsolete: string[]) {
	expect(replica.search(tool).map((item) => item.body_text)).toEqual([
		`Use ${tool}.\n- Keep logs.`,
	]);
	for (const term of obsolete) expect(replica.search(term)).toEqual([]);
}

function feedback(store: MemoryStore, rating: string, note: string) {
	const claim = { selected: { id, rev: 1 }, field: "body_text", start: 0, end: 12 };
	store.db
		.prepare(`INSERT INTO local_training_feedback
		(target,attempt_id,claim_json,version,rating,correction) VALUES ('claim','turn',?,1,?,?)`)
		.run(JSON.stringify(claim), rating, note);
}

it("syncs the owner's correction without sharing edit history or either reader's rating", () => {
	const original = packet();
	expect(deliver(original.op).applied).toBe(1);
	expect(replica.search("oldtool")).toHaveLength(1);
	feedback(owner, "outdated", "privateauthornote");
	feedback(replica, "useful", "privatereadernote");

	const saved = correct("newtool");
	const { op } = packet(original.cursor);
	const result = deliver(op);

	expect(result).toMatchObject({ applied: 1, errors: [] });
	expectCurrent("newtool", ["oldtool"]);
	expect(saved.history).toHaveLength(1);
	expect(op.payload_json).not.toMatch(/oldtool|privateauthornote|outdated|history|feedback/);
	expect(replica.db.prepare("SELECT * FROM local_memory_corrections").all()).toEqual([]);
	expect(replica.db.prepare("SELECT rating,correction FROM local_training_feedback").all()).toEqual(
		[{ rating: "useful", correction: "privatereadernote" }],
	);
	expect(owner.db.prepare("SELECT rating,correction FROM local_training_feedback").all()).toEqual([
		{ rating: "outdated", correction: "privateauthornote" },
	]);
	expect(loadReplicationOpsSince(replica.db, null, 100, reader)[0]).toEqual([]);
});

// Automatic extraction requires local creation evidence. Seed an existing dependency
// to exercise the replica's invalidation path without granting inference authority.
function seedReviewedLesson(memoryId: number, revision: string) {
	const { db } = replica;
	db.prepare(`INSERT INTO learning_claim_revisions
		(revision_id,claim_key,claim_rev,memory_import_key,memory_rev,field,span_start,span_end,origin)
		SELECT ?,?,1,import_key,rev,'body_text',0,12,'unknown' FROM memory_items WHERE id=?`).run(
		revision,
		revision,
		memoryId,
	);
	db.prepare(`INSERT INTO learning_source_refs
		(memory_id,revision_id,owner_stamp,source_stamp,source_token,event_token)
		VALUES (?,?,?,?,?,'')`).run(memoryId, revision, revision, revision, revision);
	db.prepare(`INSERT INTO learning_claim_applicability (revision_id,version,valid_from)
		VALUES (?,1,?)`).run(revision, new Date().toISOString());
	db.prepare(`INSERT INTO project_learning_review_proposals
		(display_revision,owner_stamp,lesson_id,evidence_id,display_stamp,channel,is_current)
		VALUES (@key,@key,@key,@key,@key,'review',1)`).run({ key: revision });
	db.prepare(`INSERT INTO project_learning_review_dependencies
		(display_revision,claim_revision_id,applicability_version,role)
		VALUES (?,?,1,'supports')`).run(revision, revision);
	db.prepare(`INSERT INTO project_learning_review_decisions
		(display_revision,owner_stamp,lesson_id,evidence_id,decision_version,request_token,payload_token,action,decided_at_ms)
		VALUES (@key,@key,@key,@key,1,@key,@key,'approve',@now)`).run({
		key: revision,
		now: Date.now(),
	});
}

function readerPack(query: string) {
	return replica.buildMemoryPack(query, 10, null, undefined, {
		source: "opencode",
		hostSessionId: "reader-session",
	}).pack_text;
}

it.each(["correction", "retirement"])(
	"invalidates only the dependent lesson and removes obsolete recall after owner %s",
	(change) => {
		const original = packet();
		expect(deliver(original.op).applied).toBe(1);
		const [shared] = replica.search("oldtool");
		if (!shared) throw Error("Expected shared fact");
		const session = replica.startSession({ cwd: "/local", project: "local" });
		const local = replica.remember(session, "decision", "Storage", "Keep backups.", 0.8);
		const dependent = "a".repeat(64);
		const independent = "b".repeat(64);
		seedReviewedLesson(shared.id, dependent);
		seedReviewedLesson(local, independent);
		const approvals = replica.db
			.prepare("SELECT lesson_id FROM project_learning_review_decisions ORDER BY lesson_id")
			.pluck();
		expect(approvals.all()).toEqual([dependent, independent]);
		expect(readerPack("oldtool")).toContain("oldtool");

		if (change === "correction") correct("newtool");
		else retire();
		const update = packet(original.cursor);
		expect(deliver(update.op)).toMatchObject({ applied: 1, errors: [] });
		expect(approvals.all()).toEqual([independent]);
		expect(deliver(original.op)).toMatchObject({ applied: 0, errors: [] });
		expect(deliver(update.op)).toMatchObject({ applied: 0, errors: [] });
		expect(readerPack("oldtool")).not.toContain("oldtool");
		if (change === "correction") expect(readerPack("newtool")).toContain("newtool");
		expect(readerPack("backups")).toContain("Keep backups.");
		expect(approvals.all()).toEqual([independent]);
		expect(
			replica.db.prepare("SELECT revision_id FROM learning_claim_revisions").pluck().all(),
		).toEqual([independent]);
		expect(
			replica.db.prepare("SELECT lesson_id FROM project_learning_review_proposals").pluck().all(),
		).toEqual([independent]);
		expect(replica.db.pragma("foreign_key_check")).toEqual([]);
	},
);

it("keeps the newest correction when an unseen older edit and duplicates arrive later", () => {
	const original = packet();
	correct("interimtool");
	const interim = packet();
	correct("latesttool");
	const latest = packet();

	const results = [latest, interim, original, latest].map(({ op }) => deliver(op));

	expect(results.map((result) => result.applied)).toEqual([1, 0, 0, 0]);
	for (const result of results) expect(result.errors).toEqual([]);
	expectCurrent("latesttool", ["oldtool", "interimtool"]);
});

it("catches up from the last received cursor after two offline corrections", () => {
	const original = packet();
	expect(deliver(original.op).applied).toBe(1);
	correct("interimtool");
	correct("latesttool");
	expect(replica.search("oldtool")).toHaveLength(1);

	const catchup = packet(original.cursor);
	const result = deliver(catchup.op);

	expect(result.applied).toBe(1);
	expect(catchup.op.payload_json).not.toMatch(/oldtool|interimtool/);
	expectCurrent("latesttool", ["oldtool", "interimtool"]);
	expect(outbound(catchup.cursor).ops).toEqual([]);
});

it.each(["online", "offline"])(
	"keeps a retired fact out of search after %s delivery and replay",
	(mode) => {
		const original = packet();
		expect(deliver(original.op).applied).toBe(1);
		correct("newtool");
		const edit = packet();
		if (mode === "online") {
			expect(deliver(edit.op).applied).toBe(1);
			expectCurrent("newtool", ["oldtool"]);
		}

		retire();
		const deletion = packet(mode === "online" ? edit.cursor : original.cursor);
		const results = [deletion, edit, original, deletion].map(({ op }) => deliver(op));

		expect(deletion.op).toMatchObject({ op_type: "delete", payload_json: null });
		expect(results.map((result) => result.applied)).toEqual([1, 0, 0, 0]);
		for (const result of results) expect(result.errors).toEqual([]);
		expect(replica.search("oldtool")).toEqual([]);
		expect(replica.search("newtool")).toEqual([]);
		expect(replica.db.prepare("SELECT active FROM memory_items").all()).toEqual([{ active: 0 }]);
	},
);

it("rejects a stale owner edit and prevents the recipient from changing the shared fact", () => {
	const stale = draft("staletool");
	correct("newtool");
	const latest = packet();
	expect(deliver(latest.op).applied).toBe(1);
	const copy = replica.search("newtool")[0];
	if (!copy) throw new Error("Missing received fact");
	const edit = draft("othertool");

	expect(() => owner.memoryCorrectionForUser(id, stale)).toThrow("stale memory");
	expect(() => replica.memoryCorrectionForUser(copy.id, edit)).toThrow("memory not found");
	const forgotten = replica.forgetForUser(copy.id);

	expect(forgotten).toBe(false);
	expectCurrent("newtool", ["staletool", "othertool"]);
	expect(owner.memoryCorrectionForUser(id).history).toHaveLength(1);
	expect(outbound(latest.cursor).ops).toEqual([]);
	expect(loadReplicationOpsSince(replica.db, null, 100, reader)[0]).toEqual([]);
});

function revoke(store: MemoryStore, device: string) {
	const result = store.db
		.prepare(`UPDATE scope_memberships SET status='revoked'
		WHERE scope_id=? AND device_id=?`)
		.run(scope.scope_id, device);
	expect(result.changes).toBe(1);
}

function capturedTurn(api: ReturnType<typeof beginTurnFeedback>, messageId: string, query: string) {
	const turn = {
		location: "/fixture",
		sessionId: "ses_reader",
		messageId,
		attemptId: messageId,
		requestId: `request-${messageId}`,
	};
	const supply = api.prepare(turn);
	if (!supply) throw Error("Missing reader training permission");
	const [memory] = replica.search(query);
	if (!memory) throw Error("Expected authorized search result");
	const { db } = replica;
	db.prepare(`INSERT INTO retrieval_attempts
		(attempt_id,request_id,source_session_id,source,trigger,surface,contract_version,recorder_version,
		started_at,retrieval_status,delivery_status,candidate_count,selected_count,persisted_candidate_count)
		VALUES(?,?,?,'opencode','automatic','prompt_pack',1,'fixture',?,'succeeded','handed_off',1,1,1)`).run(
		turn.attemptId,
		turn.requestId,
		turn.sessionId,
		cacheTime,
	);
	db.prepare(`INSERT INTO retrieval_exposures
		(attempt_id,memory_id,memory_rev,memory_import_key,rank,disposition,handoff_status)
		SELECT ?,id,rev,import_key,1,'selected','handed_off' FROM memory_items WHERE id=?`).run(
		turn.attemptId,
		memory.id,
	);
	const selected = db
		.prepare<[number], { id: number; rev: number }>("SELECT id,rev FROM memory_items WHERE id=?")
		.get(memory.id);
	if (!selected) throw Error("Missing selected memory");
	const excerpt = memory.body_text;
	const finish = () =>
		supply([{ selected, field: "body_text", start: 0, end: excerpt.length, excerpt }]);
	return { turn, excerpt, finish };
}

function readerTurn(api: ReturnType<typeof beginTurnFeedback>, messageId: string, query: string) {
	const { turn, excerpt, finish } = capturedTurn(api, messageId, query);
	expect(finish()).toBe(true);
	const item = api.list(turn).find((entry) => entry.claim);
	expect(item).toMatchObject({ excerpt, rating: null, correction: null, version: 0 });
	if (!item) throw Error("Missing review item");
	return { turn, target: item.target };
}

it("accepts fresh feedback after membership returns without restoring erased feedback", async () => {
	const first = packet();
	expect(deliver(first.op).applied).toBe(1);
	const api = beginTurnFeedback(replica, "fixture/repository");
	const pref = api.preferences();
	if (!pref) throw Error("Missing reader preference");
	expect(api.preferences({ binding: pref.binding, enabled: true })?.enabled).toBe(true);
	const old = readerTurn(api, "before", "oldtool");
	const source = replica.db
		.prepare<[], { source_token: string; import_key: string }>(
			`SELECT r.source_token,m.import_key FROM learning_source_refs r
		JOIN memory_items m ON m.id=r.memory_id WHERE r.revision_id=''`,
		)
		.get();
	if (!source) throw Error("Missing feedback source");
	expect(
		api.rate(old.turn, {
			target: old.target,
			version: 0,
			action: "wrong",
			correction: "private note",
		}),
	).toBe(true);
	expect(api.list(old.turn).find((item) => item.claim)).toMatchObject({
		rating: "wrong",
		correction: "private note",
	});
	revoke(replica, reader);
	expect(replica.search("oldtool")).toEqual([]);
	expect(
		reconcileStalePeerReceivedRows(replica.db, { localDeviceId: reader, peerDeviceId: author })
			.deleted,
	).toBe(1);
	const saved = replica.db.prepare(
		"SELECT rating,correction FROM local_training_feedback WHERE rating IS NOT NULL OR correction IS NOT NULL",
	);
	expect(saved.all()).toEqual([]);
	const renewed = cacheScope({ membership_epoch: scope.membership_epoch + 1 });
	await refreshMembers(owner, renewed);
	correct("newtool");
	const update = packet(first.cursor);
	expect(deliver(update.op).rejected).toBe(1);
	await refreshMembers(replica, renewed);
	expect(deliver(update.op).applied).toBe(1);
	expect(replica.search("newtool")).toHaveLength(1);
	const restored = replica.db
		.prepare<[string], { id: number }>(
			"SELECT id FROM memory_items WHERE import_key=? AND active=1",
		)
		.get(source.import_key);
	if (!restored) throw Error("Missing reimported source");
	expect(replica.deliverableMemoryIds([restored.id]).has(restored.id)).toBe(true);
	expect(
		replica.db
			.prepare("SELECT 1 FROM learning_erasure_markers WHERE token=?")
			.pluck()
			.get(source.source_token),
	).toBe(1);
	replica.db
		.prepare("UPDATE sessions SET metadata_json=?")
		.run(JSON.stringify({ [REPOSITORY_IDENTITY_METADATA_KEY]: "fixture/repository" }));
	const learning = beginLearningAccess(replica, "fixture/repository");
	expect(learning.useShadowReads((read) => read.feedbackMemory(restored.id))).not.toBeNull();
	expect(learning.useShadowReads((read) => read.ordinaryBaseline(restored.id))).toBeNull();
	expect(api.list(old.turn)).toEqual([]);
	expect(api.rate(old.turn, { target: old.target, version: 1, action: "useful" })).toBe(false);
	expect(saved.all()).toEqual([]);
	const fresh = readerTurn(api, "after", "newtool");
	expect(api.rate(fresh.turn, { target: fresh.target, version: 0, action: "useful" })).toBe(true);
	expect(saved.all()).toEqual([{ rating: "useful", correction: null }]);
});

it("rejects a turn captured before its memory was deleted and restored unchanged", () => {
	expect(deliver(packet().op).applied).toBe(1);
	const api = beginTurnFeedback(replica, "fixture/repository");
	const pref = api.preferences();
	if (!pref) throw Error("Missing reader preference");
	api.preferences({ binding: pref.binding, enabled: true });
	const pending = capturedTurn(api, "pending", "oldtool");
	const { db } = replica;
	db.pragma("foreign_keys = OFF");
	db.exec(`CREATE TEMP TABLE saved AS SELECT * FROM memory_items;
		DELETE FROM memory_items;
		INSERT INTO memory_items SELECT * FROM saved;`);
	db.pragma("foreign_keys = ON");
	expect(replica.search("oldtool")).toHaveLength(1);

	expect(pending.finish()).toBe(false);

	expect(api.list(pending.turn)).toEqual([]);
	const fresh = readerTurn(api, "fresh", "oldtool");
	expect(api.rate(fresh.turn, { target: fresh.target, version: 0, action: "useful" })).toBe(true);
});

it("rechecks the owner's Space membership before committing a preview or retiring a fact", () => {
	const edit = draft("newtool");
	const before = loadReplicationOpsSince(owner.db, null)[0];
	revoke(owner, author);

	expect(() => owner.memoryCorrectionForUser(id, edit)).toThrow("memory not found");
	const forgotten = owner.forgetForUser(id);

	expect(forgotten).toBe(false);
	expect(owner.db.prepare("SELECT active,body_text FROM memory_items").all()).toEqual([
		{ active: 1, body_text: "Use oldtool." },
	]);
	expect(owner.db.prepare("SELECT * FROM local_memory_corrections").all()).toEqual([]);
	expect(loadReplicationOpsSince(owner.db, null)[0]).toEqual(before);
});

it("withholds reconnect updates from a revoked reader and rejects a packet already in flight", () => {
	const original = packet();
	expect(deliver(original.op).applied).toBe(1);
	correct("newtool");
	const pending = packet(original.cursor);
	revoke(owner, reader);
	revoke(replica, reader);

	const reconnect = outbound(original.cursor);
	const result = deliver(pending.op);

	expect(reconnect.ops).toEqual([]);
	expect(result).toMatchObject({ applied: 0, rejected: 1 });
	expect(replica.search("newtool")).toEqual([]);
	expect(replica.search("oldtool")).toEqual([]);
	expect(owner.search("newtool")).toHaveLength(1);
});
