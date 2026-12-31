import { createHash, generateKeyPairSync } from "node:crypto";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { toJson } from "./db.js";
import type { LegacySourceHistoryEntry } from "./legacy-source-history.js";
import {
	installAuthoritativeLegacySourceHistory,
	LEGACY_SOURCE_HISTORY_SCHEMA_SQL,
} from "./legacy-source-history-store.js";
import { LEGACY_SOURCE_RECEIPT_FIELD } from "./legacy-source-receipt.js";
import { confirmedOwnSender } from "./memory-author-test-fixtures.js";
import { recordCopyCreatedHere } from "./memory-copy-provenance.js";
import {
	ensureMemorySourceIdentitySchema,
	verifyAuthenticatedMemorySource,
} from "./memory-source-identity.js";
import { olderThanPrivateOrMovedCopy } from "./own-copy-change.js";
import {
	type ProjectBoundaryMigrationState,
	recordProjectBoundaryMigration,
} from "./project-boundary-migration-records.js";
import { projectMovePairs } from "./project-move-arrival.js";
import { retainPersonMoveDelete } from "./project-move-deletion-evidence.js";
import { refreshTestScopeRows } from "./scope-membership-cache-test-fixtures.js";
import {
	applyBootstrapSnapshot as applySnapshot,
	type BootstrapApplicationOptions,
	mergeBootstrapSnapshot as mergeSnapshot,
} from "./sync-bootstrap.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import {
	getReplicationCursor,
	recordReplicationOp,
	setSyncResetState,
} from "./sync-replication.js";
import { initTestSchema, insertTestSession, pairedSnapshotSender } from "./test-utils.js";
import type { SyncMemorySnapshotItem, SyncResetRequired } from "./types.js";

/** Each snapshot names the paired peer that sends it, as a sync pass does. */
const fromPairedPeer =
	(apply: typeof applySnapshot): typeof applySnapshot =>
	(target, sender, items, info, scanner, options) =>
		apply(target, sender, items, info, scanner, {
			...pairedSnapshotSender(target, LOCAL, sender),
			...options,
		});
const applyBootstrapSnapshot = fromPairedPeer(applySnapshot);
const mergeBootstrapSnapshot = fromPairedPeer(mergeSnapshot);

const NOW = "2026-11-18T00:00:00.000Z";
const LOCAL = "device-local";
const AUTHOR = "device-author";
const CARRIER = "device-carrier";
const LATE = "device-added-later";
const SOURCE = "team:group-a:default";
const SECOND_SOURCE = "client-setup";
const BOUNDARY = "managed-project:project-p";
const OTHER_BOUNDARY = "managed-project:project-q";
const KEY = "memory-key-1";
const SNAPSHOT_TIME = "2026-11-18T00:00:05.000Z";

let db: InstanceType<typeof Database>;
let sessionId: number;

/** A second valid device key, so a pinned key can differ from the one the coordinator proved. */
function anotherPublicKey(): string {
	const raw = generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" });
	const type = Buffer.from("ssh-ed25519");
	const blob = Buffer.concat([
		Buffer.from([0, 0, 0, type.length]),
		type,
		Buffer.from([0, 0, 0, 32]),
		raw.subarray(raw.length - 32),
	]);
	return `ssh-ed25519 ${blob.toString("base64")}`;
}

function scope(scopeId: string, kind: string) {
	db.prepare(
		`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, coordinator_id,
		 group_id, membership_epoch, status, created_at, updated_at)
		 VALUES (?, ?, ?, 'coordinator', 'https://coordinator.example.test', 'group-a', 1, 'active', ?, ?)`,
	).run(scopeId, scopeId, kind, NOW, NOW);
}

function member(scopeId: string, deviceId: string) {
	db.prepare(
		`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch, updated_at)
		 VALUES (?, ?, 'member', 'active', 1, ?)`,
	).run(scopeId, deviceId, NOW);
}

/** The coordinator stops listing the device, and the next refresh records that. */
async function leave(scopeId: string, deviceId: string) {
	db.prepare("DELETE FROM scope_memberships WHERE scope_id = ? AND device_id = ?").run(
		scopeId,
		deviceId,
	);
	await refreshTestScopeRows(db);
}

function pair(deviceId: string, publicKey = CANONICAL_PUBLIC_KEY) {
	db.prepare(
		`INSERT INTO sync_peers(peer_device_id, public_key, pinned_fingerprint, created_at)
		 VALUES (?, ?, ?, ?)`,
	).run(deviceId, publicKey, fingerprintPublicKey(publicKey), NOW);
}

interface CopyOptions {
	scopeId: string;
	importKey?: string;
	rev?: number;
	origin?: string | null;
	active?: boolean;
	visibility?: string;
	updatedAt?: string;
}

function holdCopy(options: CopyOptions) {
	const origin = options.origin === undefined ? AUTHOR : options.origin;
	const metadata = { clock_device_id: origin ?? AUTHOR };
	db.prepare(
		`INSERT INTO memory_items(session_id, kind, title, body_text, active, deleted_at, created_at,
		 updated_at, import_key, origin_device_id, rev, visibility, scope_id, metadata_json)
		 VALUES (?, 'discovery', 'older title', 'older body', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	).run(
		sessionId,
		options.active === false ? 0 : 1,
		options.active === false ? NOW : null,
		NOW,
		options.updatedAt ?? "2026-11-18T00:00:01.000Z",
		options.importKey ?? KEY,
		origin,
		options.rev ?? 1,
		options.visibility ?? "shared",
		options.scopeId,
		toJson(metadata),
	);
}

function snapshotItem(
	scopeId: string,
	rev = 3,
	opType: SyncMemorySnapshotItem["op_type"] = "upsert",
	origin: string | null = AUTHOR,
): SyncMemorySnapshotItem {
	return {
		entity_id: KEY,
		op_type: opType,
		payload_json: JSON.stringify({
			kind: "discovery",
			title: "newer title",
			body_text: "newer body",
			visibility: "shared",
			workspace_kind: "shared",
			workspace_id: "shared:default",
			created_at: NOW,
			metadata_json: { clock_device_id: AUTHOR },
			origin_device_id: origin ?? undefined,
			scope_id: scopeId,
		}),
		clock_rev: rev,
		clock_updated_at: SNAPSHOT_TIME,
		clock_device_id: AUTHOR,
	};
}

function resetInfo(scopeId: string): SyncResetRequired {
	return {
		reset_required: true,
		reason: "generation_mismatch",
		generation: 2,
		snapshot_id: "snapshot-2",
		baseline_cursor: "2026-11-18T00:00:05Z|base-op",
		retained_floor_cursor: null,
		scope_id: scopeId,
	};
}

function record(
	state: ProjectBoundaryMigrationState,
	overrides: { boundary?: string; additionalSources?: string[] } = {},
) {
	recordProjectBoundaryMigration(db, {
		boundaryScopeId: overrides.boundary ?? BOUNDARY,
		sourceScopeId: SOURCE,
		additionalSourceScopeIds: overrides.additionalSources ?? [SECOND_SOURCE],
		state,
		generation: 1,
		now: NOW,
	});
}

/** The coordinator still lists this device, but the proof for its key was not retained. */
function loseProof(scopeId: string, deviceId: string) {
	const removed = db
		.prepare(
			"DELETE FROM scope_membership_authorization_evidence WHERE scope_id = ? AND device_id = ?",
		)
		.run(scopeId, deviceId);
	expect(removed.changes).toBe(1);
}

/** This device verified, when the memory arrived, which device created it. */
function verifyCreator(deviceId: string) {
	ensureMemorySourceIdentitySchema(db);
	db.prepare(
		`INSERT INTO memory_source_bindings(entity_id, source_device_id, evidence, created_at)
		 VALUES (?, ?, 'authenticated_namespace', ?)`,
	).run(KEY, deviceId, NOW);
}

/**
 * The creator and the device that serves its memory both belong to the person, who confirmed them,
 * so that device may pass the memory on.
 */
function letForward(servingPeer: string, creator = AUTHOR) {
	verifyCreator(creator);
	for (const device of new Set([creator, servingPeer]))
		confirmedOwnSender({ db, actorId: "local:person" }, device);
}

function copies(importKey = KEY) {
	return db
		.prepare(
			`SELECT scope_id, rev, active, title, origin_device_id FROM memory_items
			 WHERE import_key = ? ORDER BY scope_id`,
		)
		.all(importKey);
}

const movedCopy = {
	scope_id: BOUNDARY,
	rev: 3,
	active: 1,
	title: "newer title",
	origin_device_id: AUTHOR,
};
const olderCopy = {
	scope_id: SOURCE,
	rev: 1,
	active: 1,
	title: "older title",
	origin_device_id: AUTHOR,
};

/** Ways this device stops being authorized in the older setup. A later refresh can undo each. */
const LOST_ACCESS = [
	{ name: "no longer listed", lose: () => leave(SOURCE, LOCAL) },
	{
		name: "revoked",
		lose: async () => {
			db.prepare(
				"UPDATE scope_memberships SET status = 'revoked' WHERE scope_id = ? AND device_id = ?",
			).run(SOURCE, LOCAL);
		},
	},
	{
		name: "behind the setup's membership epoch",
		lose: async () => {
			db.prepare("UPDATE replication_scopes SET membership_epoch = 2 WHERE scope_id = ?").run(
				SOURCE,
			);
		},
	},
	{
		name: "setup archived",
		lose: async () => {
			db.prepare("UPDATE replication_scopes SET status = 'archived' WHERE scope_id = ?").run(
				SOURCE,
			);
		},
	},
] as const;

/** Both ways a scoped snapshot is applied: a first pull, and a pull into a scope that has rows. */
const SNAPSHOT_PATHS = [
	{ path: "first pull of the scope", apply: applyBootstrapSnapshot },
	{ path: "merge into a scope that already has rows", apply: mergeBootstrapSnapshot },
] as const;

beforeEach(async () => {
	db = new Database(":memory:");
	initTestSchema(db);
	sessionId = insertTestSession(db);
	setSyncResetState(db, { generation: 1, snapshot_id: "snapshot-1", baseline_cursor: null });
	db.prepare(
		"INSERT INTO sync_device(device_id, public_key, fingerprint, created_at) VALUES (?, ?, ?, ?)",
	).run(LOCAL, CANONICAL_PUBLIC_KEY, fingerprintPublicKey(CANONICAL_PUBLIC_KEY), NOW);
	for (const deviceId of [AUTHOR, CARRIER, LATE]) pair(deviceId);
	scope(SOURCE, "team_default");
	scope(SECOND_SOURCE, "client");
	scope(BOUNDARY, "managed_project");
	scope(OTHER_BOUNDARY, "managed_project");
	for (const deviceId of [LOCAL, AUTHOR, CARRIER]) {
		member(SOURCE, deviceId);
		member(SECOND_SOURCE, deviceId);
		member(BOUNDARY, deviceId);
	}
	member(BOUNDARY, LATE);
	await refreshTestScopeRows(db);
});

afterEach(() => db.close());

function stageSourceBaseline() {
	db.exec(LEGACY_SOURCE_HISTORY_SCHEMA_SQL);
	const request = { groupId: "group-a", sourceScopeId: SOURCE, nonce: "fixture-request" };
	installAuthoritativeLegacySourceHistory(
		db,
		{
			...request,
			request_nonce: request.nonce,
			version: 2,
			complete: true,
			sourceGeneration: 0,
			entries: [],
		},
		request,
	);
	return {
		legacySourceInbound: {
			scopeIds: new Set([SOURCE]),
			admission: { sourceScopeId: SOURCE, generation: 0 },
		},
	};
}

it.each(SNAPSHOT_PATHS)(
	"does not change a selected source copy using an unrelated snapshot ($path)",
	({ apply }) => {
		record("committed");
		holdCopy({ scopeId: SOURCE });
		const options = stageSourceBaseline();
		const item = snapshotItem(BOUNDARY);
		const earlier = { ...item, entity_id: "earlier-unrelated-item" };
		const before = createHash("sha256").update(db.serialize()).digest("hex");
		expect(() =>
			apply(db, AUTHOR, [earlier, item], resetInfo(BOUNDARY), undefined, options),
		).toThrow(expect.objectContaining({ name: "TransferPausedError", scopeId: SOURCE }));
		expect(createHash("sha256").update(db.serialize()).digest("hex")).toBe(before);
		expect(copies()).toEqual([olderCopy]);
		expect(getReplicationCursor(db, AUTHOR, BOUNDARY)).toEqual([null, null]);
	},
);

const receiptEntity = `memory-source-v1:${Buffer.from(AUTHOR).toString("base64url")}:00000000-0000-4000-8000-000000000001`;

function seedReceiptCopy({ withBinding = true } = {}) {
	holdCopy({ scopeId: SOURCE, importKey: receiptEntity });
	ensureMemorySourceIdentitySchema(db);
	if (withBinding)
		db.transaction(() =>
			verifyAuthenticatedMemorySource(db, {
				entityId: receiptEntity,
				verifiedPeerDeviceId: AUTHOR,
			}),
		)();
}

function installSnapshotReceiptHistory({
	initialState = "committed",
	latestState = "cancelled",
	sourceScopeId = SOURCE,
	destinationScopeId = BOUNDARY,
}: {
	initialState?: LegacySourceHistoryEntry["state"];
	latestState?: LegacySourceHistoryEntry["state"];
	sourceScopeId?: string;
	destinationScopeId?: string;
} = {}) {
	db.exec(LEGACY_SOURCE_HISTORY_SCHEMA_SQL);
	const request = { groupId: "group-a", sourceScopeId, nonce: "fixture-request" };
	const entry = (sourceGeneration: number, state: LegacySourceHistoryEntry["state"]) => ({
		key: {
			groupId: request.groupId,
			sourceScopeId,
			destinationScopeId: sourceGeneration === 1 ? destinationScopeId : OTHER_BOUNDARY,
			attemptId: `receipt-attempt-${sourceGeneration}`,
			assignmentId: `receipt-assignment-${sourceGeneration}`,
		},
		sourceGeneration,
		state,
		initiatorDeviceId: LOCAL,
		initiatorKeyId: "a".repeat(64),
		participantDeviceIds: [AUTHOR, CARRIER],
	});
	installAuthoritativeLegacySourceHistory(
		db,
		{
			...request,
			request_nonce: request.nonce,
			version: 2,
			complete: true,
			sourceGeneration: 2,
			entries: [entry(1, initialState), entry(2, latestState)],
		},
		request,
	);
}

function snapshotReceiptItem({
	generation = 2,
	assignmentId = "receipt-assignment-1",
	origin = AUTHOR,
	clockAuthor = AUTHOR,
	opType = "upsert",
}: {
	generation?: number;
	assignmentId?: string;
	origin?: string;
	clockAuthor?: string;
	opType?: SyncMemorySnapshotItem["op_type"];
} = {}) {
	const item = snapshotItem(BOUNDARY);
	if (item.payload_json === null) throw new Error("expected fixture snapshot payload");
	const payload = JSON.parse(item.payload_json);
	return {
		...item,
		entity_id: receiptEntity,
		op_type: opType,
		clock_device_id: clockAuthor,
		payload_json: JSON.stringify({
			...payload,
			origin_device_id: origin,
			metadata_json: {
				...payload.metadata_json,
				[LEGACY_SOURCE_RECEIPT_FIELD]: {
					attempt_id: "receipt-attempt-1",
					assignment_id: assignmentId,
					source_generation: generation,
				},
			},
		}),
	};
}

function snapshotReceiptOptions(deviceId = AUTHOR): BootstrapApplicationOptions {
	return { legacySourceInbound: { scopeIds: new Set([SOURCE]), verifiedSender: { deviceId } } };
}

function expectSnapshotReceiptRefusal(run: () => unknown, { preflight = true } = {}) {
	const changes = db.prepare("SELECT total_changes()").pluck();
	const cursor = getReplicationCursor(db, AUTHOR, BOUNDARY);
	const before = createHash("sha256").update(db.serialize()).digest("hex");
	const initialChanges = changes.get();
	expect(run).toThrow(expect.objectContaining({ scopeId: SOURCE, name: "TransferPausedError" }));
	if (preflight) expect(changes.get()).toBe(initialChanges);
	else expect(changes.get()).toBeGreaterThan(Number(initialChanges));
	expect(createHash("sha256").update(db.serialize()).digest("hex")).toBe(before);
	expect(getReplicationCursor(db, AUTHOR, BOUNDARY)).toEqual(cursor);
}

describe.each(SNAPSHOT_PATHS)("scoped snapshot receipts ($path)", ({ apply }) => {
	function receive(
		items = [snapshotReceiptItem()],
		options = snapshotReceiptOptions(),
		peer = AUTHOR,
	) {
		return apply(db, peer, items, resetInfo(BOUNDARY), undefined, options);
	}

	it("uses the committed source pair only for the verified author's snapshot item", () => {
		seedReceiptCopy();
		installSnapshotReceiptHistory();
		expect(projectMovePairs(db)).toEqual([]);
		expect(receive().ok).toBe(true);
		expect(copies(receiptEntity)).toEqual([movedCopy]);
		expect(getReplicationCursor(db, AUTHOR, BOUNDARY)[0]).toBe(resetInfo(BOUNDARY).baseline_cursor);
		expect(projectMovePairs(db)).toEqual([]);
	});

	it("keeps a newer destination copy when a validated receipt replays an older revision", () => {
		seedReceiptCopy();
		holdCopy({ scopeId: BOUNDARY, importKey: receiptEntity, rev: 5 });
		installSnapshotReceiptHistory();
		expect(projectMovePairs(db)).toEqual([]);
		expect(getReplicationCursor(db, AUTHOR, BOUNDARY)).toEqual([null, null]);

		expect(receive().ok).toBe(true);

		expect(copies(receiptEntity)).toEqual([
			{ ...olderCopy, scope_id: BOUNDARY, rev: 5 },
			olderCopy,
		]);
		expect(getReplicationCursor(db, AUTHOR, BOUNDARY)[0]).toBe(resetInfo(BOUNDARY).baseline_cursor);
	});

	it("refuses stale or mismatched receipts before deleting any destination rows", () => {
		seedReceiptCopy();
		holdCopy({ scopeId: BOUNDARY, importKey: receiptEntity, rev: 5 });
		holdCopy({ scopeId: BOUNDARY });
		installSnapshotReceiptHistory();
		for (const wrong of [
			{ generation: 1 },
			{ generation: 3 },
			{ assignmentId: "another" },
			{ origin: CARRIER },
			{ clockAuthor: CARRIER },
			{ opType: "delete" as const },
		])
			expectSnapshotReceiptRefusal(() => receive([snapshotReceiptItem(wrong)]));
		expectSnapshotReceiptRefusal(() =>
			receive(undefined, { legacySourceInbound: { scopeIds: new Set([SOURCE]) } }),
		);
		expectSnapshotReceiptRefusal(() =>
			receive(undefined, {
				legacySourceInbound: {
					scopeIds: new Set([SOURCE]),
					verifiedSender: { deviceId: AUTHOR, pinnedFingerprint: "stale-pin" },
				},
			}),
		);
	});

	it.each([
		{ case: "source", sourceScopeId: SECOND_SOURCE },
		{ case: "destination", destinationScopeId: OTHER_BOUNDARY },
		{ case: "cancelled attachment", initialState: "cancelled" as const },
		{ case: "source pause", latestState: "prepared" as const },
	])("does not apply a receipt without the matching $case", ({ case: _, ...history }) => {
		seedReceiptCopy();
		installSnapshotReceiptHistory(history);
		expectSnapshotReceiptRefusal(() => receive());
	});

	it.each([SOURCE, BOUNDARY])(
		"does not let a receipt substitute for current access to %s",
		(scopeId) => {
			seedReceiptCopy();
			installSnapshotReceiptHistory();
			loseProof(scopeId, AUTHOR);
			expectSnapshotReceiptRefusal(() => receive());
		},
	);

	it("denies a replica carrier and never creates a missing author's immutable binding", () => {
		for (const device of [AUTHOR, CARRIER])
			confirmedOwnSender({ db, actorId: "local:person" }, device);
		seedReceiptCopy({ withBinding: false });
		installSnapshotReceiptHistory();
		expectSnapshotReceiptRefusal(() => receive());
		db.transaction(() =>
			verifyAuthenticatedMemorySource(db, {
				entityId: receiptEntity,
				verifiedPeerDeviceId: AUTHOR,
			}),
		)();
		expectSnapshotReceiptRefusal(() => receive(undefined, snapshotReceiptOptions(), CARRIER));
		const forwarded = snapshotReceiptItem({ origin: CARRIER, clockAuthor: CARRIER });
		expectSnapshotReceiptRefusal(() =>
			receive([forwarded], snapshotReceiptOptions(CARRIER), CARRIER),
		);
	});

	it("rolls back an earlier receipt move when a later snapshot item has no cross-source proof", () => {
		seedReceiptCopy();
		holdCopy({ scopeId: SOURCE });
		record("committed");
		installSnapshotReceiptHistory();
		expectSnapshotReceiptRefusal(() => receive([snapshotReceiptItem(), snapshotItem(BOUNDARY)]), {
			preflight: false,
		});
		expect(copies(receiptEntity)).toEqual([olderCopy]);
	});
});

it("adds no replacement protection for unrelated keys or receipt fields without a source copy", () => {
	seedReceiptCopy();
	holdCopy({ scopeId: BOUNDARY, rev: 5 });
	const absentKey = "absent-from-snapshot";
	holdCopy({ scopeId: BOUNDARY, importKey: absentKey });
	installSnapshotReceiptHistory();

	const receipt = snapshotReceiptItem();
	const result = applyBootstrapSnapshot(
		db,
		AUTHOR,
		[receipt, { ...receipt, entity_id: KEY }],
		resetInfo(BOUNDARY),
		undefined,
		snapshotReceiptOptions(),
	);

	expect(result.ok).toBe(true);
	expect(copies(receiptEntity)).toEqual([movedCopy]);
	expect(copies()).toEqual([movedCopy]);
	expect(copies(absentKey)).toEqual([]);
});

it.each(SNAPSHOT_PATHS)(
	"does not use a selected source generation to remove a boundary copy ($path)",
	({ apply }) => {
		record("rolled_back");
		holdCopy({ scopeId: BOUNDARY });
		const options = stageSourceBaseline();
		const before = createHash("sha256").update(db.serialize()).digest("hex");
		expect(() =>
			apply(db, AUTHOR, [snapshotItem(SOURCE)], resetInfo(SOURCE), undefined, options),
		).toThrow(expect.objectContaining({ name: "TransferPausedError", scopeId: SOURCE }));
		expect(createHash("sha256").update(db.serialize()).digest("hex")).toBe(before);
		expect(copies()).toEqual([{ ...olderCopy, scope_id: BOUNDARY }]);
		expect(getReplicationCursor(db, AUTHOR, SOURCE)).toEqual([null, null]);
	},
);

it.each(SNAPSHOT_PATHS)(
	"applies unrelated source content past a stale item retained in the boundary ($path)",
	({ apply }) => {
		record("committed", { additionalSources: [] });
		holdCopy({ scopeId: BOUNDARY, rev: 5 });
		const options = stageSourceBaseline();
		const stale = snapshotItem(SOURCE, 3, "upsert", AUTHOR);
		const fresh = { ...stale, entity_id: "unrelated-source-item" };
		const reset = resetInfo(SOURCE);
		const boundaryRow = () =>
			db
				.prepare("SELECT * FROM memory_items WHERE scope_id = ? AND import_key = ?")
				.get(BOUNDARY, KEY);
		const before = boundaryRow();

		expect(apply(db, AUTHOR, [stale, fresh], reset, undefined, options)).toMatchObject({
			ok: true,
			applied: 1,
			deleted: 0,
		});
		expect(boundaryRow()).toEqual(before);
		expect(
			db.prepare("SELECT import_key FROM memory_items WHERE scope_id = ?").pluck().all(SOURCE),
		).toEqual([fresh.entity_id]);
		expect(getReplicationCursor(db, AUTHOR, SOURCE)).toEqual([reset.baseline_cursor, null]);
	},
);

it.each(SNAPSHOT_PATHS)(
	"still fences a boundary discard from a stale source item ($path)",
	({ apply }) => {
		record("committed", { additionalSources: [] });
		holdCopy({ scopeId: BOUNDARY });
		const options = stageSourceBaseline();
		retainPersonMoveDelete(db, {
			key: KEY,
			scopeId: SOURCE,
			author: AUTHOR,
			clock: [5, SNAPSHOT_TIME, AUTHOR],
			verified: true,
		});
		const stale = snapshotItem(SOURCE, 3, "upsert", AUTHOR);
		const reset = resetInfo(SOURCE);
		const digest = () => createHash("sha256").update(db.serialize()).digest("hex");
		const before = digest();

		expect(() => apply(db, AUTHOR, [stale], reset, undefined, options)).toThrow(
			expect.objectContaining({ name: "TransferPausedError", scopeId: SOURCE }),
		);
		expect(digest()).toBe(before);
		expect(getReplicationCursor(db, AUTHOR, SOURCE)).toEqual([null, null]);
		expect(apply(db, AUTHOR, [stale], reset)).toMatchObject({ ok: true, applied: 0, deleted: 1 });
		expect(copies()).toEqual([]);
	},
);

describe.each(SNAPSHOT_PATHS)(
	"a snapshot with no migration record for the move ($path)",
	({ apply }) => {
		function pull(from: string, scopeId = BOUNDARY, rev = 3) {
			return apply(db, from, [snapshotItem(scopeId, rev)], resetInfo(scopeId));
		}

		/** A merge moves the copy, as a change does. A first pull adds the new one beside it. */
		const expected = apply === mergeBootstrapSnapshot ? [movedCopy] : [movedCopy, olderCopy];

		it("takes the older copy along only in a merge", () => {
			holdCopy({ scopeId: SOURCE });

			pull(AUTHOR);

			expect(copies()).toEqual(expected);
		});

		it("delivers past a row that a move left at the same version", () => {
			holdCopy({ scopeId: SOURCE, active: false, rev: 3, updatedAt: SNAPSHOT_TIME });

			pull(AUTHOR);

			expect(copies()).toContainEqual(movedCopy);
		});

		it("still delivers a memory whose older copy was tombstoned by a share", () => {
			holdCopy({ scopeId: SOURCE, active: false });

			pull(AUTHOR);

			expect(copies()).toContainEqual(movedCopy);
		});

		it("is unchanged when the only record is for another Project's boundary", () => {
			record("committed", { boundary: OTHER_BOUNDARY });
			holdCopy({ scopeId: SOURCE });

			pull(AUTHOR);

			expect(copies()).toEqual(expected);
		});
	},
);

describe.each(SNAPSHOT_PATHS)(
	"a committed move: the older copy is replaced ($path)",
	({ apply }) => {
		function pull(from: string, scopeId = BOUNDARY, rev = 3, origin?: null) {
			return apply(db, from, [snapshotItem(scopeId, rev, "upsert", origin)], resetInfo(scopeId));
		}

		beforeEach(() => record("committed"));

		it("replaces the older copy when the author serves the moved one", () => {
			holdCopy({ scopeId: SOURCE });

			pull(AUTHOR);

			expect(copies()).toEqual([movedCopy]);
		});

		it("replaces the older copy when another device from the older setup serves the moved one", () => {
			holdCopy({ scopeId: SOURCE });

			letForward(CARRIER);
			pull(CARRIER);

			expect(copies()).toEqual([movedCopy]);
		});

		it("replaces a copy held under a second older setup the record names", () => {
			holdCopy({ scopeId: SECOND_SOURCE });

			letForward(CARRIER);
			pull(CARRIER);

			expect(copies()).toEqual([movedCopy]);
		});

		it("accepts the device that created the memory after it left the older setup", async () => {
			verifyCreator(AUTHOR);
			await leave(SOURCE, AUTHOR);
			holdCopy({ scopeId: SOURCE });

			pull(AUTHOR);

			expect(copies()).toEqual([movedCopy]);
		});

		it("delivers the memory to a device that has left the older setup, and leaves its older copy", async () => {
			await leave(SOURCE, LOCAL);
			holdCopy({ scopeId: SOURCE });

			letForward(LATE);
			pull(LATE);

			expect(copies()).toEqual([movedCopy, olderCopy]);
		});

		it.each(LOST_ACCESS)(
			"does not let a device added later delete a copy in a setup this device may regain: $name",
			async ({ lose }) => {
				await lose();
				holdCopy({ scopeId: SOURCE });

				letForward(LATE);
				apply(db, LATE, [snapshotItem(BOUNDARY, 3, "delete")], resetInfo(BOUNDARY));

				expect(copies()).toHaveLength(2);
				expect(copies()).toContainEqual(olderCopy);
			},
		);

		it("replaces a copy in a setup this device has left when a member of that setup serves the item", async () => {
			await leave(SOURCE, LOCAL);
			holdCopy({ scopeId: SOURCE });

			letForward(CARRIER);
			pull(CARRIER);

			expect(copies()).toEqual([movedCopy]);
		});

		it("keeps the device that created the memory when the snapshot does not name it", () => {
			holdCopy({ scopeId: SOURCE, origin: "device-retired-author" });

			letForward(CARRIER, "device-retired-author");
			pull(CARRIER, BOUNDARY, 3, null);

			expect(copies()).toEqual([{ ...movedCopy, origin_device_id: "device-retired-author" }]);
		});
	},
);

function recordSharedVersionOfPrivateCopy(): SyncMemorySnapshotItem {
	const echo = { ...snapshotItem(BOUNDARY), clock_device_id: LOCAL };
	holdCopy({ scopeId: BOUNDARY, rev: 4, origin: LOCAL, visibility: "private" });
	const { id } = db.prepare("SELECT MAX(id) AS id FROM memory_items").get() as { id: number };
	ensureMemorySourceIdentitySchema(db);
	db.transaction(() => {
		recordCopyCreatedHere(db, id);
		db.prepare(`INSERT INTO memory_source_bindings(entity_id, source_device_id, evidence, created_at)
			VALUES (?, ?, 'local_creation', ?)`).run(KEY, LOCAL, NOW);
		const { clock_rev: clockRev, clock_updated_at: clockUpdatedAt } = echo;
		const payload = JSON.parse(echo.payload_json ?? "{}");
		const version = { clockRev, clockUpdatedAt, clockDeviceId: LOCAL, payload };
		recordReplicationOp(db, { memoryId: id, opType: "upsert", deviceId: LOCAL, ...version });
	})();
	return echo;
}

it("does not add a shared echo beside the private original during an ordinary merge", () => {
	const echo = recordSharedVersionOfPrivateCopy();
	const held = db.prepare("SELECT * FROM memory_items WHERE import_key = ? ORDER BY id");
	const before = held.all(KEY);

	const result = mergeBootstrapSnapshot(db, AUTHOR, [echo], resetInfo(BOUNDARY));

	expect(result).toMatchObject({ ok: true, applied: 0, deleted: 0 });
	expect(held.all(KEY)).toEqual(before);
});

it.each([
	["the clock writer", AUTHOR, "older title", "older body", 0],
	["a forwarding device", CARRIER, "", "", 1],
] as const)(
	"handles a deletion from %s during an ordinary merge",
	(_case, servingPeer, title, body, deleted) => {
		letForward(servingPeer);
		holdCopy({ scopeId: BOUNDARY });
		const deletion = {
			...snapshotItem(BOUNDARY, 3, "delete"),
			payload_json: JSON.stringify({ scope_id: BOUNDARY, origin_device_id: AUTHOR }),
		};

		const result = mergeBootstrapSnapshot(db, servingPeer, [deletion], resetInfo(BOUNDARY));

		expect(result).toMatchObject({ ok: true, applied: 1, deleted });
		expect(copies()).toEqual([
			{ scope_id: BOUNDARY, rev: 3, active: 0, title, origin_device_id: AUTHOR },
		]);
		expect(
			db.prepare("SELECT body_text FROM memory_items WHERE import_key = ?").pluck().get(KEY),
		).toBe(body);
	},
);

describe("a committed move, merged beside a copy already in the boundary", () => {
	const merge = (item: SyncMemorySnapshotItem) =>
		mergeBootstrapSnapshot(db, AUTHOR, [item], resetInfo(BOUNDARY));

	beforeEach(() => {
		record("committed");
		holdCopy({ scopeId: SOURCE });
	});

	it("replaces both copies with one deletion", () => {
		holdCopy({ scopeId: BOUNDARY, rev: 2 });

		expect(merge(snapshotItem(BOUNDARY, 3, "delete"))).toMatchObject({ applied: 1, deleted: 2 });

		expect(copies()).toEqual([expect.objectContaining({ scope_id: BOUNDARY, rev: 3, active: 0 })]);
	});

	it("replaces the older copy also when the item is older than a private one", () => {
		const echo = recordSharedVersionOfPrivateCopy();
		confirmedOwnSender({ db, actorId: "local:person" }, AUTHOR);
		const { entity_id: key, clock_rev, clock_updated_at, clock_device_id } = echo;
		const clock = [clock_rev, clock_updated_at, clock_device_id] as const;
		expect(olderThanPrivateOrMovedCopy(db, { key, clock })).toBe(true);

		expect(merge(echo)).toMatchObject({ applied: 1, deleted: 1 });

		const ownCopy = { ...movedCopy, origin_device_id: LOCAL };
		expect(copies()).toEqual([expect.objectContaining({ rev: 4 }), ownCopy]);
	});
});

describe.each(SNAPSHOT_PATHS)("a committed move: the older copy is kept ($path)", ({ apply }) => {
	function pull(from: string, scopeId = BOUNDARY, rev = 3) {
		return apply(db, from, [snapshotItem(scopeId, rev)], resetInfo(scopeId));
	}

	beforeEach(() => record("committed"));

	it("keeps the older copy when a device added to the Project later serves it", () => {
		holdCopy({ scopeId: SOURCE });

		pull(LATE);

		expect(copies()).toEqual([olderCopy]);
	});

	it("does not take a peer's word that it created the memory", async () => {
		await leave(SOURCE, AUTHOR);
		holdCopy({ scopeId: SOURCE });

		pull(AUTHOR);

		expect(copies()).toEqual([olderCopy]);
	});

	it("does not accept a membership row in the older setup without proof for the pinned key", async () => {
		db.prepare("UPDATE sync_peers SET public_key = ? WHERE peer_device_id = ?").run(
			anotherPublicKey(),
			CARRIER,
		);
		holdCopy({ scopeId: SOURCE });

		pull(CARRIER);

		expect(copies()).toEqual([olderCopy]);
	});

	it("keeps a copy that is as new as the snapshot, and adds no second row", () => {
		holdCopy({ scopeId: SOURCE, rev: 5 });

		pull(AUTHOR);

		expect(copies()).toEqual([{ ...olderCopy, rev: 5 }]);
	});

	it("leaves a private copy alone", () => {
		holdCopy({ scopeId: SOURCE, visibility: "private" });

		pull(AUTHOR);

		expect(copies()).toHaveLength(2);
	});

	it("does not pull a memory back out of the boundary", () => {
		holdCopy({ scopeId: BOUNDARY });

		pull(AUTHOR, SOURCE);

		expect(copies()).toContainEqual({ ...olderCopy, scope_id: BOUNDARY });
	});
});

describe.each(SNAPSHOT_PATHS)(
	"a committed move: a copy this device may not give up ($path)",
	({ apply }) => {
		function pull(from: string, scopeId = BOUNDARY, rev = 3) {
			return apply(db, from, [snapshotItem(scopeId, rev)], resetInfo(scopeId));
		}

		beforeEach(() => record("committed"));

		it.each(["upsert", "delete"] as const)(
			"keeps the older copy when only this device's proof for the older setup is missing (%s)",
			(opType) => {
				loseProof(SOURCE, LOCAL);
				holdCopy({ scopeId: SOURCE });

				apply(db, LATE, [snapshotItem(BOUNDARY, 3, opType)], resetInfo(BOUNDARY));

				expect(copies()).toEqual([olderCopy]);
			},
		);

		it.each([
			{ name: "this device created", origin: LOCAL },
			{ name: "has no recorded creator", origin: null },
		])("keeps a copy that $name, even in a setup this device has left", async ({ origin }) => {
			await leave(SOURCE, LOCAL);
			holdCopy({ scopeId: SOURCE, origin });

			pull(LATE);

			expect(copies()).toEqual([{ ...olderCopy, origin_device_id: origin }]);
		});
	},
);

describe.each(SNAPSHOT_PATHS)(
	"a committed move: tombstones and copies the boundary already held ($path)",
	({ apply }) => {
		function pull(from: string, scopeId = BOUNDARY, rev = 3) {
			return apply(db, from, [snapshotItem(scopeId, rev)], resetInfo(scopeId));
		}

		beforeEach(() => record("committed"));

		it("delivers the live copy past a tombstone the older setup left, at the same revision", () => {
			holdCopy({ scopeId: SOURCE, active: false, rev: 3, updatedAt: SNAPSHOT_TIME });

			pull(AUTHOR);

			expect(copies()).toContainEqual(movedCopy);
		});

		it("delivers the live copy past a tombstone when a device added later serves it", () => {
			holdCopy({ scopeId: SOURCE, active: false });

			letForward(LATE);
			pull(LATE);

			expect(copies()).toContainEqual(movedCopy);
		});

		it("keeps a copy the boundary already held when the older copy is not replaced", () => {
			holdCopy({ scopeId: SOURCE });
			holdCopy({ scopeId: BOUNDARY, rev: 2 });

			letForward(LATE);
			pull(LATE);

			expect(copies()).toEqual([movedCopy, olderCopy]);
		});
	},
);

describe.each(SNAPSHOT_PATHS)(
	"a snapshot of the older setup after the move was undone ($path)",
	({ apply }) => {
		function pull(from: string, scopeId = BOUNDARY, rev = 3) {
			return apply(db, from, [snapshotItem(scopeId, rev)], resetInfo(scopeId));
		}

		it("replaces the copy in the boundary with the one returned to the older setup", () => {
			record("rolled_back");
			holdCopy({ scopeId: BOUNDARY });

			pull(AUTHOR, SOURCE);

			expect(copies()).toEqual([{ ...movedCopy, scope_id: SOURCE }]);
		});

		it("does not pull a memory out of a boundary that was shared before the attach", () => {
			record("detached");
			holdCopy({ scopeId: BOUNDARY });

			pull(AUTHOR, SOURCE);

			expect(copies()).toContainEqual({ ...olderCopy, scope_id: BOUNDARY });
		});
	},
);
