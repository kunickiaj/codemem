import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/vitest";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureMemorySourceIdentitySchema } from "./memory-source-identity.js";
import { refreshTestScopeRows } from "./scope-membership-cache-test-fixtures.js";
import {
	type ApplyReplicationOpsOptions,
	applyReplicationOps,
	DEFAULT_SYNC_SCOPE_ID,
} from "./sync-replication.js";
import { initTestSchema, insertTestPeer, pairedSender } from "./test-utils.js";
import type { ReplicationOp } from "./types.js";

/*
 * Local-only rows never sync, and the apply matches rows by import key. A pulled
 * or pushed op may change such a row only when it is the sender's own replica.
 * A row this device created is never changed. The op still applies to the
 * memory's other copies, so one protected row never refuses a whole batch.
 */

const LOCAL = "local-device";
const PEER = "peer-device";
const PROJECT = "shared-project";
const LOCAL_SCOPE = "local-notes";
const KEY = "local-row-key";
const T = "2026-01-01T00:00:00Z";

let db: InstanceType<typeof Database>;

async function initInboundFixture(db: InstanceType<typeof Database>) {
	initTestSchema(db);
	insertTestPeer(db, PEER);
	db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, coordinator_id,
		group_id, membership_epoch, status, created_at, updated_at)
		VALUES (?, ?, 'team', 'coordinator', 'coordinator-1', 'group-1', 1, 'active', ?, ?),
		(?, ?, 'user', 'local', NULL, NULL, 1, 'active', ?, ?)`).run(
		PROJECT,
		PROJECT,
		T,
		T,
		LOCAL_SCOPE,
		LOCAL_SCOPE,
		T,
		T,
	);
	for (const deviceId of [LOCAL, PEER]) {
		db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch,
			updated_at) VALUES (?, ?, 'member', 'active', 1, ?)`).run(PROJECT, deviceId, T);
	}
	await refreshTestScopeRows(db);
}

beforeEach(async () => {
	db = new Database(":memory:");
	await initInboundFixture(db);
});

afterEach(() => db.close());

function holdRow(
	db: InstanceType<typeof Database>,
	scopeId: string,
	origin: string,
	title = "Held",
) {
	const session = db
		.prepare("INSERT INTO sessions(started_at, project) VALUES (?, 'fixture')")
		.run(T).lastInsertRowid;
	db.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, confidence, tags_text,
		active, created_at, updated_at, metadata_json, import_key, origin_device_id, rev, visibility,
		scope_id) VALUES (?, 'discovery', ?, 'Held body', 0.5, '', 1, ?, ?, '{}', ?, ?, 1,
		'shared', ?)`).run(session, title, T, T, KEY, origin, scopeId);
}

function recordLocalCreation() {
	ensureMemorySourceIdentitySchema(db);
	db.prepare(`INSERT INTO memory_source_bindings(entity_id, source_device_id, evidence, created_at)
		VALUES (?, ?, 'local_creation', ?)`).run(KEY, LOCAL, T);
}

function peerOp(overrides: Partial<ReplicationOp>): ReplicationOp {
	return {
		op_id: "peer-op",
		entity_type: "memory_item",
		entity_id: KEY,
		op_type: "upsert",
		payload_json: JSON.stringify({
			kind: "discovery",
			title: "Overwritten",
			body_text: "Peer body",
			visibility: "shared",
			scope_id: PROJECT,
			origin_device_id: PEER,
		}),
		clock_rev: 9,
		clock_updated_at: "2026-01-02T00:00:00Z",
		clock_device_id: PEER,
		device_id: PEER,
		created_at: "2026-01-02T00:00:00Z",
		scope_id: PROJECT,
		...overrides,
	};
}

function move(side: "old" | "new", oldScopeId: string): ReplicationOp {
	const payload = {
		operation_id: "move-1",
		memory_id: KEY,
		old_scope_id: oldScopeId,
		new_scope_id: PROJECT,
		revision: 9,
		side,
		...(side === "new"
			? {
					kind: "discovery",
					title: "Moved",
					body_text: "Peer body",
					scope_id: PROJECT,
					origin_device_id: PEER,
				}
			: {}),
	};
	return peerOp({
		op_id: `move-${side}`,
		op_type: "reassign_scope",
		payload_json: JSON.stringify(payload),
		scope_id: side === "old" ? oldScopeId : PROJECT,
	});
}

const OPS = {
	upsert: () => peerOp({}),
	delete: () => peerOp({ op_id: "peer-delete", op_type: "delete", payload_json: null }),
	"move, new side": (scopeId: string) => move("new", scopeId),
	"move, old side": (scopeId: string) => move("old", scopeId),
} as const;

const MODES: Array<[string, ApplyReplicationOpsOptions]> = [
	["legacy validation", { inboundScopeValidation: { peerDeviceId: PEER, enabled: false } }],
	["scoped validation", { inboundScopeValidation: { peerDeviceId: PEER } }],
	["a push with no validation", { activityPeerDeviceId: PEER }],
];

/** The options with the pairing of the peer that they name, if any. */
function fromPeer(target: typeof db, options: ApplyReplicationOpsOptions = {}) {
	const named = Object.keys(options).length > 0;
	return named ? { ...pairedSender(target, PEER), ...options } : options;
}

function apply(op: ReplicationOp, options: ApplyReplicationOpsOptions) {
	return applyReplicationOps(db, [op], LOCAL, undefined, fromPeer(db, options));
}

function row(scopeId?: string) {
	return db
		.prepare(
			`SELECT title, scope_id, active FROM memory_items
			 WHERE import_key = ? AND (? IS NULL OR scope_id = ?) ORDER BY id LIMIT 1`,
		)
		.get(KEY, scopeId ?? null, scopeId ?? null);
}

/**
 * The peer's op writes, if anything, only a separate copy in its own Project. Only an op that
 * names the local scope itself, a move's old side, is refused.
 */
function expectOnlyProjectCopyWritten(
	result: ReturnType<typeof apply>,
	scopeId: string,
	op: ReplicationOp,
) {
	if (op.scope_id !== scopeId) expect(result.rejected).toBe(0);
	expect(row(scopeId)).toEqual({ ...HELD, scope_id: scopeId });
	const others = db
		.prepare("SELECT scope_id FROM memory_items WHERE import_key = ? AND scope_id != ?")
		.pluck()
		.all(KEY, scopeId);
	expect(others).toEqual(result.applied ? [PROJECT] : []);
}

const HELD = { title: "Held", active: 1 };

describe("a row this device created in a local-only scope", () => {
	const cases = [DEFAULT_SYNC_SCOPE_ID, LOCAL_SCOPE].flatMap((scopeId) =>
		MODES.flatMap(([mode, options]) =>
			(Object.keys(OPS) as Array<keyof typeof OPS>).map((name) => ({
				scopeId,
				mode,
				options,
				name,
			})),
		),
	);

	it.each(cases)(
		"is not changed by a $name in $scopeId under $mode",
		({ scopeId, options, name }) => {
			holdRow(db, scopeId, LOCAL);

			const op = OPS[name](scopeId);
			const result = apply(op, options);

			expectOnlyProjectCopyWritten(result, scopeId, op);
		},
	);

	it.each(MODES)("is not changed under %s even when it names the peer as origin", (_m, options) => {
		holdRow(db, LOCAL_SCOPE, PEER);
		recordLocalCreation();

		const op = peerOp({});
		expectOnlyProjectCopyWritten(apply(op, options), LOCAL_SCOPE, op);
	});
});

describe("a memory held for review after a coordinator's Space replaced the review's record", () => {
	const REVIEW = "legacy-shared-review";

	/** What an earlier version's refresh stored, with these devices as members. */
	async function replaceReviewRecord(members: readonly string[]) {
		db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type,
			coordinator_id, group_id, membership_epoch, status, created_at, updated_at)
			VALUES (?, 'Review', 'team', 'coordinator', 'coordinator-1', 'group-1', 1, 'active', ?, ?)`).run(
			REVIEW,
			T,
			T,
		);
		for (const deviceId of members)
			db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status,
				membership_epoch, updated_at) VALUES (?, ?, 'member', 'active', 1, ?)`).run(
				REVIEW,
				deviceId,
				T,
			);
	}

	const cases = [{ members: [] }, { members: [LOCAL, PEER] }].flatMap(({ members }) =>
		MODES.flatMap(([mode, options]) =>
			(Object.keys(OPS) as Array<keyof typeof OPS>).map((name) => ({
				members,
				count: members.length,
				mode,
				options,
				name,
			})),
		),
	);

	it.each(cases)(
		"is not changed by a $name under $mode, with $count members recorded",
		async ({ members, options, name }) => {
			await replaceReviewRecord(members);
			holdRow(db, REVIEW, LOCAL);

			const op = OPS[name](REVIEW);

			expectOnlyProjectCopyWritten(apply(op, options), REVIEW, op);
		},
	);

	it.each(MODES)(
		"still takes its author's delete and update, as an intact review does, under %s",
		async (_mode, options) => {
			db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type,
				membership_epoch, status, created_at, updated_at)
				VALUES (?, 'Review', 'system', 'local', 0, 'active', ?, ?)`).run(REVIEW, T, T);
			holdRow(db, REVIEW, PEER);
			const intact = new Database(db.serialize());
			db.prepare("DELETE FROM replication_scopes WHERE scope_id = ?").run(REVIEW);
			await replaceReviewRecord([]);

			const outcome = (target: typeof db, name: "delete" | "upsert") => {
				const trial = new Database(target.serialize());
				applyReplicationOps(trial, [OPS[name]()], LOCAL, undefined, fromPeer(trial, options));
				const rows = trial.prepare("SELECT title, scope_id, active FROM memory_items").all();
				trial.close();
				return rows;
			};

			expect(outcome(intact, "delete")).toEqual([{ title: "Held", scope_id: PROJECT, active: 0 }]);
			expect(outcome(db, "delete")).toEqual(outcome(intact, "delete"));
			expect(outcome(db, "upsert")).toEqual(outcome(intact, "upsert"));
			intact.close();
		},
	);

	it.each(MODES.filter(([, options]) => options.inboundScopeValidation))(
		"takes no new memory from a recorded member under %s",
		async (_mode, options) => {
			await replaceReviewRecord([LOCAL, PEER]);
			const payload_json = JSON.stringify({
				kind: "discovery",
				title: "New",
				scope_id: REVIEW,
				origin_device_id: PEER,
			});

			const result = apply(peerOp({ scope_id: REVIEW, payload_json }), options);

			expect(result).toMatchObject({ applied: 0, rejected: 1 });
			expect(row()).toBeUndefined();
		},
	);
});

describe("the peer's own replica held in the local default scope", () => {
	it.each(MODES)("is moved out by the peer's reassignment under %s", (_mode, options) => {
		holdRow(db, DEFAULT_SYNC_SCOPE_ID, PEER);

		expect(apply(move("old", DEFAULT_SYNC_SCOPE_ID), options)).toMatchObject({ applied: 1 });
		expect(row()).toEqual({ title: "Held", scope_id: DEFAULT_SYNC_SCOPE_ID, active: 0 });
	});

	it.each(MODES)("is brought into the Project by the peer's new side under %s", (_m, options) => {
		holdRow(db, DEFAULT_SYNC_SCOPE_ID, PEER);

		expect(apply(move("new", DEFAULT_SYNC_SCOPE_ID), options)).toMatchObject({ applied: 1 });
		expect(row()).toEqual({ title: "Moved", scope_id: PROJECT, active: 1 });
	});
});

describe("a memory held both in a local-only scope and in a shared Project", () => {
	it.each(MODES)("takes the peer's delete on the Project copy only, under %s", (_m, options) => {
		// Arrange: another device's memory, kept here in a local scope and in the Project.
		holdRow(db, LOCAL_SCOPE, "third-device");
		holdRow(db, PROJECT, "third-device", "Shared");
		const later = peerOp({
			op_id: "peer-later",
			entity_id: "other-key",
			payload_json: JSON.stringify({
				kind: "discovery",
				title: "Later",
				scope_id: PROJECT,
				origin_device_id: PEER,
			}),
		});

		// Act: the delete arrives in one batch with another op.
		const result = applyReplicationOps(
			db,
			[OPS.delete(), later],
			LOCAL,
			undefined,
			fromPeer(db, options),
		);

		// Assert: nothing is refused, the local copy is untouched, and both ops apply.
		expect(result).toMatchObject({ applied: 2, rejected: 0 });
		expect(row(LOCAL_SCOPE)).toEqual({ ...HELD, scope_id: LOCAL_SCOPE });
		expect(row(PROJECT)).toEqual({ title: "Shared", scope_id: PROJECT, active: 0 });
		expect(
			db.prepare("SELECT title FROM memory_items WHERE import_key = 'other-key'").pluck().get(),
		).toBe("Later");
	});
});

describe("a peer's delete of a memory held here only in a local-only scope", () => {
	it.each(MODES)(
		"is remembered, so an older upsert can't bring it back, under %s",
		(_m, options) => {
			// Arrange: another device's memory, kept here only in a local scope.
			holdRow(db, LOCAL_SCOPE, "third-device");

			// Act: the peer deletes it, then an older upsert of it arrives.
			const deleted = apply(OPS.delete(), options);
			const older = apply(
				peerOp({ op_id: "peer-older", clock_rev: 5, clock_updated_at: "2026-01-01T12:00:00Z" }),
				options,
			);

			// Assert: the local copy is untouched and no shared copy appears.
			expect(deleted.rejected).toBe(0);
			expect(older).toMatchObject({ applied: 0, rejected: 0 });
			expect(row(LOCAL_SCOPE)).toEqual({ ...HELD, scope_id: LOCAL_SCOPE });
			expect(row(PROJECT)).toBeUndefined();
		},
	);

	propTest(
		"preserves the protected local copy and rejects resurrection across delivery batches",
		{ failureDir: ".tmp/tear-failures" },
		property(
			gen.record({
				mode: gen.int({ min: 0, max: MODES.length - 1 }),
				repeatDelete: gen.bool(),
				upserts: gen.array(
					gen.record({
						revision: gen.int({ min: 2, max: 8 }),
						joinPreviousBatch: gen.bool(),
					}),
					{ minLength: 1, maxLength: 4 },
				),
			}),
			({ mode, repeatDelete, upserts }) => {
				const batches = [[OPS.delete()]];
				if (repeatDelete) batches.push([OPS.delete()]);
				for (const { revision, joinPreviousBatch } of upserts) {
					const upsert = peerOp({
						op_id: `peer-older-${revision}`,
						clock_rev: revision,
						clock_updated_at: "2026-01-01T12:00:00Z",
					});
					const previous = batches.at(-1);
					if (joinPreviousBatch && previous) previous.push(upsert);
					else batches.push([upsert]);
				}

				// Isolate every generated case without rebuilding the full schema each time.
				const trialDb = new Database(db.serialize());
				try {
					holdRow(trialDb, LOCAL_SCOPE, "third-device");
					const copies = trialDb.prepare(
						"SELECT * FROM memory_items WHERE import_key = ? AND scope_id = ? ORDER BY id",
					);
					const protectedBefore = copies.all(KEY, LOCAL_SCOPE);
					for (const batch of batches) {
						const sender = fromPeer(trialDb, MODES[mode]?.[1]);
						applyReplicationOps(trialDb, batch, LOCAL, undefined, sender);
						expect(copies.all(KEY, LOCAL_SCOPE), "protected local copy is unchanged").toEqual(
							protectedBefore,
						);
						expect(copies.all(KEY, PROJECT), "no shared copy is recreated").toEqual([]);
					}
				} finally {
					trialDb.close();
				}
			},
		).example([
			{ mode: 0, repeatDelete: false, upserts: [{ revision: 2, joinPreviousBatch: false }] },
		]),
	);
});

describe("an op for an entity the apply does not handle", () => {
	it.each([...MODES, ["no peer", {}] as [string, ApplyReplicationOpsOptions]])(
		"writes nothing under %s",
		(_mode, options) => {
			const result = apply(peerOp({ entity_type: "session", entity_id: "session-1" }), options);

			expect(result).toMatchObject({ applied: 0, rejected: 1 });
			expect(db.prepare("SELECT COUNT(*) FROM memory_items").pluck().get()).toBe(0);
			expect(db.prepare("SELECT COUNT(*) FROM replication_ops").pluck().get()).toBe(0);
		},
	);
});
