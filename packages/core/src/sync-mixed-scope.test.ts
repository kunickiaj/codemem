/* End-to-end mixed personal/work/OSS sync invariants for the
 * sharing-domain enforcement story. Exercises a single mixed device
 * against three peers — each authorized for one sharing scope — plus a
 * default-scope local-only memory and a rogue unauthenticated peer.
 *
 * Each test asserts a single boundary invariant: outbound filter,
 * snapshot bootstrap, revocation, personal-grant, peer project filter,
 * and per-peer-per-scope cursor independence. The intent is to lock
 * the cross-scope leak surface so that a regression in any one path
 * fails fast in CI rather than under a real mixed deployment. */

import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { toJson } from "./db.js";
import { recordOpCopy } from "./memory-copy-provenance.js";
import { resumeProjectScopeSync } from "./project-scope-resume.js";
import { putRecipientPolicyDenyOverlay } from "./recipient-policy-reconciliation.js";
import { getCachedScopeAuthorization } from "./scope-membership-cache.js";
import { refreshTestScopeRows } from "./scope-membership-cache-test-fixtures.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import {
	applyReplicationOps,
	DEFAULT_SYNC_SCOPE_ID,
	filterReplicationOpsForSyncWithStatus,
	getReplicationCursor,
	loadMemorySnapshotPageForPeer,
	peerCanSyncPrivateOpByPersonalScopeGrant,
	personalScopeGrantStatusForPeer,
	recordScopeReassignment,
	setReplicationCursor,
	setSyncResetState,
} from "./sync-replication.js";
import { initTestSchema, insertTestSession, pairedSender } from "./test-utils.js";
import type { ReplicationOp } from "./types.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("./coordinator-settings.js", () => ({ coordinatorGap: () => null }));

// Counts admission checks without changing their answers.
const admissionChecks = vi.hoisted(() => ({ count: 0 }));
vi.mock("./scope-device-admission.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./scope-device-admission.js")>();
	return {
		...actual,
		isScopeDeviceAdmissionRefused: (
			...args: Parameters<typeof actual.isScopeDeviceAdmissionRefused>
		) => {
			admissionChecks.count += 1;
			return actual.isScopeDeviceAdmissionRefused(...args);
		},
	};
});

// ---------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------

const LOCAL_DEVICE = "dev-local";
const LOCAL_ACTOR = "actor-local";

const PEER_PERSONAL = "dev-personal-laptop";
const PEER_ACME = "dev-acme";
const PEER_OSS = "dev-oss";
const PEER_ROGUE = "dev-rogue";

const PERSONAL_SCOPE = `personal:${LOCAL_ACTOR}`;
const ACME_SCOPE = "acme-work";
const OSS_SCOPE = "oss-shared";

interface MixedFixture {
	db: InstanceType<typeof Database>;
	sessions: Record<string, number>;
	ops: Record<string, ReplicationOp>;
}

async function setupMixedFixture(): Promise<MixedFixture> {
	const db = new Database(":memory:");
	initTestSchema(db);
	insertTestSession(db);

	// Per-scope replication reset boundary so the snapshot loader has the
	// matching anchor for each scope-limited bootstrap call.
	for (const scopeId of [PERSONAL_SCOPE, ACME_SCOPE, OSS_SCOPE]) {
		setSyncResetState(
			db,
			{
				generation: 1,
				snapshot_id: "snap-1",
				baseline_cursor: "2026-05-03T00:00:00Z|baseline-op",
				retained_floor_cursor: "2026-05-03T00:00:00Z|baseline-op",
			},
			scopeId,
		);
	}

	// Sessions per project — the snapshot loader joins memory_items to
	// sessions to pick up project metadata.
	const sessions = {
		personal: insertSessionWithProject(db, "personal"),
		acme: insertSessionWithProject(db, "acme/internal"),
		oss: insertSessionWithProject(db, "acme/oss"),
		experimental: insertSessionWithProject(db, "experimental"),
	};

	// Memberships:
	// - personal scope: only the local device + the user's other personal device.
	// - acme scope: local + the work peer.
	// - oss scope: local + the OSS peer.
	// dev-rogue is intentionally not granted any scope membership.
	grantScope(db, PERSONAL_SCOPE, [LOCAL_DEVICE, PEER_PERSONAL]);
	grantScope(db, ACME_SCOPE, [LOCAL_DEVICE, PEER_ACME]);
	grantScope(db, OSS_SCOPE, [LOCAL_DEVICE, PEER_OSS]);

	// Memories spanning every scope plus a local-only fallback.
	insertMemory(db, sessions.personal, {
		importKey: "key:personal-1",
		scopeId: PERSONAL_SCOPE,
		visibility: "private",
		workspaceId: PERSONAL_SCOPE,
		workspaceKind: "personal",
		actorId: LOCAL_ACTOR,
		project: "personal",
	});
	insertMemory(db, sessions.acme, {
		importKey: "key:work-1",
		scopeId: ACME_SCOPE,
		visibility: "shared",
		workspaceId: ACME_SCOPE,
		workspaceKind: "shared",
		project: "acme/internal",
	});
	insertMemory(db, sessions.oss, {
		importKey: "key:oss-1",
		scopeId: OSS_SCOPE,
		visibility: "shared",
		workspaceId: OSS_SCOPE,
		workspaceKind: "shared",
		project: "acme/oss",
	});
	insertMemory(db, sessions.experimental, {
		importKey: "key:local-1",
		scopeId: null,
		visibility: "shared",
		project: "experimental",
	});

	// One replication op per memory so the outbound filter has work to do.
	const ops: Record<string, ReplicationOp> = {
		personal: makeOp({
			opId: "op-personal-1",
			entityId: "key:personal-1",
			scopeId: PERSONAL_SCOPE,
			createdAt: "2026-05-03T00:00:01Z",
			payload: {
				project: "personal",
				visibility: "private",
				scope_id: PERSONAL_SCOPE,
				workspace_id: PERSONAL_SCOPE,
				workspace_kind: "personal",
				actor_id: LOCAL_ACTOR,
			},
		}),
		acme: makeOp({
			opId: "op-acme-1",
			entityId: "key:work-1",
			scopeId: ACME_SCOPE,
			createdAt: "2026-05-03T00:00:02Z",
			payload: {
				project: "acme/internal",
				visibility: "shared",
				scope_id: ACME_SCOPE,
				workspace_id: ACME_SCOPE,
				workspace_kind: "shared",
			},
		}),
		oss: makeOp({
			opId: "op-oss-1",
			entityId: "key:oss-1",
			scopeId: OSS_SCOPE,
			createdAt: "2026-05-03T00:00:03Z",
			payload: {
				project: "acme/oss",
				visibility: "shared",
				scope_id: OSS_SCOPE,
				workspace_id: OSS_SCOPE,
				workspace_kind: "shared",
			},
		}),
		local: makeOp({
			opId: "op-local-1",
			entityId: "key:local-1",
			// Use the explicit DEFAULT_SYNC_SCOPE_ID so the outbound filter's
			// default-scope guard branch is the one being exercised, not just
			// the project-filter fallthrough that a null scope would hit.
			scopeId: DEFAULT_SYNC_SCOPE_ID,
			createdAt: "2026-05-03T00:00:04Z",
			payload: {
				project: "experimental",
				visibility: "shared",
			},
		}),
	};

	for (const peer of [PEER_PERSONAL, PEER_ACME, PEER_OSS, PEER_ROGUE]) {
		db.prepare(
			"INSERT INTO sync_peers(peer_device_id, claimed_local_actor, created_at) VALUES (?, 0, ?)",
		).run(peer, "2026-05-03T00:00:00Z");
	}

	// Each peer narrows itself to its team's known projects. The
	// experimental project is in nobody's include list, so a default-scope
	// op carrying that project falls through every peer's filter and stays
	// local. The rogue peer's include list deliberately excludes every
	// project, so even if scope checks were bypassed it could not draw
	// content out of this device.
	setPeerProjectFilters(db, PEER_PERSONAL, ["personal"], null);
	setPeerProjectFilters(db, PEER_ACME, ["acme/internal"], null);
	setPeerProjectFilters(db, PEER_OSS, ["acme/oss"], null);
	setPeerProjectFilters(db, PEER_ROGUE, ["nothing-allowed"], null);

	await proveCoordinatorScopes(db);
	return { db, sessions, ops };
}

/** A new memory that the device created and sends itself. */
const inbound = (deviceId: string, scopeId: string, opId: string): ReplicationOp => ({
	...makeOp({
		opId,
		entityId: `key:${opId}`,
		scopeId,
		createdAt: "2026-05-03T00:00:06Z",
		payload: {
			project: opId,
			visibility: "shared",
			scope_id: scopeId,
			origin_device_id: deviceId,
		},
	}),
	clock_device_id: deviceId,
	device_id: deviceId,
});

/** What sync passes with ops from this peer. */
const fromPeer = (db: InstanceType<typeof Database>, peerDeviceId: string) => ({
	...pairedSender(db, peerDeviceId),
	inboundScopeValidation: { peerDeviceId },
});

/** The coordinator scopes' retained proofs, as a trusted refresh writes them. */
async function proveCoordinatorScopes(db: InstanceType<typeof Database>): Promise<void> {
	// The pins name the key the proofs are for.
	db.prepare(
		"UPDATE sync_peers SET public_key = ?, pinned_fingerprint = ? WHERE public_key IS NULL",
	).run(CANONICAL_PUBLIC_KEY, fingerprintPublicKey(CANONICAL_PUBLIC_KEY));
	db.prepare(
		`UPDATE replication_scopes SET coordinator_id = 'coordinator-1', group_id = 'group-1'
		 WHERE authority_type = 'coordinator'`,
	).run();
	await refreshTestScopeRows(db);
}

// ---------------------------------------------------------------------------
// Inline test helpers
// ---------------------------------------------------------------------------

function insertSessionWithProject(db: InstanceType<typeof Database>, project: string): number {
	const now = new Date().toISOString();
	const info = db
		.prepare(
			"INSERT INTO sessions(started_at, cwd, project, user, tool_version) VALUES (?, ?, ?, ?, ?)",
		)
		.run(now, `/tmp/${project}`, project, "test-user", "test");
	return Number(info.lastInsertRowid);
}

function insertMemory(
	db: InstanceType<typeof Database>,
	sessionId: number,
	opts: {
		importKey: string;
		scopeId: string | null;
		visibility: string;
		workspaceId?: string | null;
		workspaceKind?: string | null;
		actorId?: string | null;
		project: string;
	},
): void {
	const now = "2026-05-03T00:00:00Z";
	db.prepare(
		`INSERT INTO memory_items(
			session_id, kind, title, body_text, created_at, updated_at, import_key, rev,
			active, visibility, actor_id, workspace_id, workspace_kind, scope_id, metadata_json
		 ) VALUES (?, 'discovery', ?, 'body', ?, ?, ?, 1, 1, ?, ?, ?, ?, ?, ?)`,
	).run(
		sessionId,
		opts.importKey,
		now,
		now,
		opts.importKey,
		opts.visibility,
		opts.actorId ?? null,
		opts.workspaceId ?? null,
		opts.workspaceKind ?? null,
		opts.scopeId,
		toJson({ clock_device_id: LOCAL_DEVICE, project: opts.project }),
	);
}

function grantScope(
	db: InstanceType<typeof Database>,
	scopeId: string,
	deviceIds: string[],
	overrides: { membershipEpoch?: number; status?: string } = {},
): void {
	const now = "2026-05-03T00:00:00Z";
	const scopeKind = scopeId.startsWith("personal:") ? "personal" : "team";
	db.prepare(
		`INSERT INTO replication_scopes(
			scope_id, label, kind, authority_type, membership_epoch, status, created_at, updated_at
		 ) VALUES (?, ?, ?, 'coordinator', 1, 'active', ?, ?)
		 ON CONFLICT(scope_id) DO UPDATE SET status = 'active', updated_at = excluded.updated_at`,
	).run(scopeId, scopeId, scopeKind, now, now);
	for (const deviceId of deviceIds) {
		db.prepare(
			`INSERT INTO scope_memberships(
				scope_id, device_id, role, status, membership_epoch, updated_at
			 ) VALUES (?, ?, 'member', ?, ?, ?)
			 ON CONFLICT(scope_id, device_id) DO UPDATE SET
				status = excluded.status,
				membership_epoch = excluded.membership_epoch,
				updated_at = excluded.updated_at`,
		).run(scopeId, deviceId, overrides.status ?? "active", overrides.membershipEpoch ?? 1, now);
	}
}

function revokeScopeMembership(
	db: InstanceType<typeof Database>,
	scopeId: string,
	deviceId: string,
): void {
	const now = new Date().toISOString();
	db.prepare(
		`UPDATE scope_memberships
		 SET status = 'revoked', updated_at = ?
		 WHERE scope_id = ? AND device_id = ?`,
	).run(now, scopeId, deviceId);
	// Bump the scope epoch so cached authorization treats prior grants as stale.
	db.prepare(
		`UPDATE replication_scopes
		 SET membership_epoch = membership_epoch + 1, updated_at = ?
		 WHERE scope_id = ?`,
	).run(now, scopeId);
}

function setPeerProjectFilters(
	db: InstanceType<typeof Database>,
	peerDeviceId: string,
	include: string[] | null,
	exclude: string[] | null,
): void {
	db.prepare(
		`UPDATE sync_peers
		 SET projects_include_json = ?, projects_exclude_json = ?
		 WHERE peer_device_id = ?`,
	).run(include ? toJson(include) : null, exclude ? toJson(exclude) : null, peerDeviceId);
}

function makeOp(input: {
	opId: string;
	entityId: string;
	scopeId: string | null;
	createdAt: string;
	payload: Record<string, unknown>;
}): ReplicationOp {
	return {
		op_id: input.opId,
		entity_type: "memory_item",
		entity_id: input.entityId,
		op_type: "upsert",
		payload_json: toJson(input.payload),
		clock_rev: 1,
		clock_updated_at: input.createdAt,
		clock_device_id: LOCAL_DEVICE,
		device_id: LOCAL_DEVICE,
		created_at: input.createdAt,
		scope_id: input.scopeId,
	};
}

function filterForPeer(
	db: InstanceType<typeof Database>,
	ops: ReplicationOp[],
	peerDeviceId: string,
) {
	// Hand-built ops name the copy they stand for, as recorded ops do.
	for (const op of ops) {
		const memoryId = db
			.prepare("SELECT id FROM memory_items WHERE import_key = ?")
			.pluck()
			.get(op.entity_id) as number | undefined;
		if (memoryId) recordOpCopy(db, op.op_id, memoryId);
	}
	return filterReplicationOpsForSyncWithStatus(db, ops, peerDeviceId, {
		localDeviceId: LOCAL_DEVICE,
	});
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("mixed personal/work/OSS sync — boundary enforcement", () => {
	let fixture: MixedFixture;

	beforeEach(async () => {
		fixture = await setupMixedFixture();
	});

	afterEach(() => {
		fixture.db.close();
	});

	it("routes outbound ops to the peer authorized for their scope only", () => {
		const allOps = [fixture.ops.personal, fixture.ops.acme, fixture.ops.oss, fixture.ops.local];

		const [acmeOps] = filterForPeer(fixture.db, allOps, PEER_ACME);
		expect(acmeOps.map((op) => op.op_id)).toEqual(["op-acme-1"]);

		const [ossOps] = filterForPeer(fixture.db, allOps, PEER_OSS);
		expect(ossOps.map((op) => op.op_id)).toEqual(["op-oss-1"]);

		const [personalOps] = filterForPeer(fixture.db, allOps, PEER_PERSONAL);
		expect(personalOps.map((op) => op.op_id)).toEqual(["op-personal-1"]);
	});

	it("never routes default-scope local-only ops to any peer", () => {
		// Widen every peer's project filter so it would accept the
		// `experimental` project on its own merits. The default-scope guard
		// is the only thing left blocking the op — if that branch regresses,
		// the op leaks and this test fails.
		for (const peer of [PEER_PERSONAL, PEER_ACME, PEER_OSS, PEER_ROGUE]) {
			setPeerProjectFilters(fixture.db, peer, ["experimental"], null);
		}
		for (const peer of [PEER_PERSONAL, PEER_ACME, PEER_OSS, PEER_ROGUE]) {
			const [allowed, , skipped] = filterForPeer(fixture.db, [fixture.ops.local], peer);
			expect(allowed).toEqual([]);
			expect(skipped?.reason).toBe("scope_filter");
			expect(skipped?.scope_id).toBe(DEFAULT_SYNC_SCOPE_ID);
		}
	});

	it("never routes any scoped op to an unauthorized rogue peer", () => {
		const allOps = [fixture.ops.personal, fixture.ops.acme, fixture.ops.oss];
		const [allowed] = filterForPeer(fixture.db, allOps, PEER_ROGUE);
		expect(allowed).toEqual([]);
	});

	it("scope-limited snapshot bootstrap returns only memories for the requested scope", () => {
		const acmePage = loadMemorySnapshotPageForPeer(fixture.db, {
			peerDeviceId: PEER_ACME,
			scopeId: ACME_SCOPE,
			generation: 1,
			snapshotId: "snap-1",
			baselineCursor: "2026-05-03T00:00:00Z|baseline-op",
			limit: 50,
		});
		expect(acmePage.items.map((item) => item.entity_id)).toEqual(["key:work-1"]);

		const ossPage = loadMemorySnapshotPageForPeer(fixture.db, {
			peerDeviceId: PEER_OSS,
			scopeId: OSS_SCOPE,
			generation: 1,
			snapshotId: "snap-1",
			baselineCursor: "2026-05-03T00:00:00Z|baseline-op",
			limit: 50,
		});
		expect(ossPage.items.map((item) => item.entity_id)).toEqual(["key:oss-1"]);

		const personalPage = loadMemorySnapshotPageForPeer(fixture.db, {
			peerDeviceId: PEER_PERSONAL,
			scopeId: PERSONAL_SCOPE,
			generation: 1,
			snapshotId: "snap-1",
			baselineCursor: "2026-05-03T00:00:00Z|baseline-op",
			limit: 50,
		});
		expect(personalPage.items.map((item) => item.entity_id)).toEqual(["key:personal-1"]);
	});

	it("revoking the work peer halts further work-scope ops without touching other scopes", () => {
		revokeScopeMembership(fixture.db, ACME_SCOPE, PEER_ACME);

		const [acmeAfter] = filterForPeer(fixture.db, [fixture.ops.acme], PEER_ACME);
		expect(acmeAfter).toEqual([]);

		// Other scopes are unaffected.
		const [ossAfter] = filterForPeer(fixture.db, [fixture.ops.oss], PEER_OSS);
		expect(ossAfter.map((op) => op.op_id)).toEqual(["op-oss-1"]);
		const [personalAfter] = filterForPeer(fixture.db, [fixture.ops.personal], PEER_PERSONAL);
		expect(personalAfter.map((op) => op.op_id)).toEqual(["op-personal-1"]);
	});

	it("a pending policy deny blocks exact outbound ops and snapshots without touching sibling scopes", () => {
		putRecipientPolicyDenyOverlay(fixture.db, {
			canonicalProjectIdentity: "project:acme",
			scopeId: ACME_SCOPE,
			deviceId: PEER_ACME,
			generation: 4,
			reasonCode: "pending_revoke",
			now: "2026-05-03T00:00:05Z",
		});

		const [acmeOps] = filterForPeer(fixture.db, [fixture.ops.acme], PEER_ACME);
		expect(acmeOps).toEqual([]);
		const acmeSnapshot = loadMemorySnapshotPageForPeer(fixture.db, {
			peerDeviceId: PEER_ACME,
			scopeId: ACME_SCOPE,
			generation: 1,
			snapshotId: "snap-1",
			baselineCursor: "2026-05-03T00:00:00Z|baseline-op",
		});
		expect(acmeSnapshot.items).toEqual([]);

		const [ossOps] = filterForPeer(fixture.db, [fixture.ops.oss], PEER_OSS);
		expect(ossOps.map((op) => op.op_id)).toEqual(["op-oss-1"]);
		const ossSnapshot = loadMemorySnapshotPageForPeer(fixture.db, {
			peerDeviceId: PEER_OSS,
			scopeId: OSS_SCOPE,
			generation: 1,
			snapshotId: "snap-1",
			baselineCursor: "2026-05-03T00:00:00Z|baseline-op",
		});
		expect(ossSnapshot.items.map((item) => item.entity_id)).toEqual(["key:oss-1"]);
	});

	it("a pending sender deny rejects inbound ops only for the exact scope and device", () => {
		putRecipientPolicyDenyOverlay(fixture.db, {
			canonicalProjectIdentity: "project:acme",
			scopeId: ACME_SCOPE,
			deviceId: PEER_ACME,
			generation: 4,
			reasonCode: "pending_revoke",
			now: "2026-05-03T00:00:05Z",
		});
		const denied = applyReplicationOps(
			fixture.db,
			[inbound(PEER_ACME, ACME_SCOPE, "inbound-acme")],
			LOCAL_DEVICE,
			undefined,
			fromPeer(fixture.db, PEER_ACME),
		);
		expect(denied.rejections).toEqual([
			expect.objectContaining({ reason: "sender_not_member", scope_id: ACME_SCOPE }),
		]);

		const allowed = applyReplicationOps(
			fixture.db,
			[inbound(PEER_OSS, OSS_SCOPE, "inbound-oss")],
			LOCAL_DEVICE,
			undefined,
			fromPeer(fixture.db, PEER_OSS),
		);
		expect(allowed.rejected).toBe(0);
		expect(allowed.applied).toBe(1);
	});

	it("requires an explicit personal-scope grant for same-actor private sync", () => {
		const status = personalScopeGrantStatusForPeer(fixture.db, {
			peerDeviceId: PEER_PERSONAL,
			actorId: LOCAL_ACTOR,
		});
		expect(status).toMatchObject({ scope_id: PERSONAL_SCOPE, authorized: true });

		const payload = JSON.parse(fixture.ops.personal.payload_json ?? "null") as Record<
			string,
			unknown
		>;
		expect(
			peerCanSyncPrivateOpByPersonalScopeGrant(
				fixture.db,
				fixture.ops.personal,
				payload,
				PEER_PERSONAL,
			),
		).toBe(true);
		// A peer without the personal grant cannot ride the same-actor private path.
		expect(
			peerCanSyncPrivateOpByPersonalScopeGrant(
				fixture.db,
				fixture.ops.personal,
				payload,
				PEER_ACME,
			),
		).toBe(false);
	});

	it("a broad peer project filter narrows within scope but cannot widen across scopes", () => {
		setPeerProjectFilters(fixture.db, PEER_ACME, ["acme/internal", "acme/oss"], null);

		const [allowed, , skipped] = filterForPeer(
			fixture.db,
			[fixture.ops.acme, fixture.ops.oss],
			PEER_ACME,
		);
		expect(allowed.map((op) => op.op_id)).toEqual(["op-acme-1"]);
		// The OSS op is skipped because the peer is not in the OSS scope, even
		// though its project name is included in the broad project filter.
		expect(skipped?.reason).toBe("scope_filter");
	});

	it("advances replication cursors independently per peer and per scope", () => {
		setReplicationCursor(
			fixture.db,
			PEER_ACME,
			{ lastApplied: "2026-05-03T00:00:02Z|op-acme-1" },
			ACME_SCOPE,
		);
		setReplicationCursor(
			fixture.db,
			PEER_OSS,
			{ lastApplied: "2026-05-03T00:00:03Z|op-oss-1" },
			OSS_SCOPE,
		);

		expect(getReplicationCursor(fixture.db, PEER_ACME, ACME_SCOPE)[0]).toBe(
			"2026-05-03T00:00:02Z|op-acme-1",
		);
		expect(getReplicationCursor(fixture.db, PEER_OSS, OSS_SCOPE)[0]).toBe(
			"2026-05-03T00:00:03Z|op-oss-1",
		);
		// Cross reads come back null — the cursor is partitioned by (peer, scope).
		expect(getReplicationCursor(fixture.db, PEER_ACME, OSS_SCOPE)[0]).toBeNull();
		expect(getReplicationCursor(fixture.db, PEER_OSS, ACME_SCOPE)[0]).toBeNull();
		// The default scope for the work peer is also independent — moving its
		// scoped cursor must not bleed into its default cursor.
		expect(getReplicationCursor(fixture.db, PEER_ACME, DEFAULT_SYNC_SCOPE_ID)[0]).toBeNull();
	});
});

describe("a Project this device withdrew from", () => {
	let fixture: MixedFixture;

	beforeEach(async () => {
		fixture = await setupMixedFixture();
		// The work scope stands in for a Project's boundary that this device left.
		fixture.db
			.prepare(
				`INSERT INTO project_scope_withdrawals(
				 scope_id, canonical_project_identity, group_id, withdrawn_at
				 ) VALUES (?, 'git:acme/internal', 'group-a', '2026-05-03T00:00:05Z')`,
			)
			.run(ACME_SCOPE);
	});

	afterEach(() => {
		fixture.db.close();
	});

	it("stops sending its ops and snapshots, and leaves other scopes alone", () => {
		const [acmeOps] = filterForPeer(fixture.db, [fixture.ops.acme], PEER_ACME);
		const acmeSnapshot = loadMemorySnapshotPageForPeer(fixture.db, {
			peerDeviceId: PEER_ACME,
			scopeId: ACME_SCOPE,
			generation: 1,
			snapshotId: "snap-1",
			baselineCursor: "2026-05-03T00:00:00Z|baseline-op",
		});
		const [ossOps] = filterForPeer(fixture.db, [fixture.ops.oss], PEER_OSS);

		expect(acmeOps).toEqual([]);
		expect(acmeSnapshot.items).toEqual([]);
		expect(ossOps.map((op) => op.op_id)).toEqual(["op-oss-1"]);
	});

	it("keeps this device authorized to write the scope, so its own memories can still move into it", () => {
		const authorization = getCachedScopeAuthorization(fixture.db, {
			deviceId: LOCAL_DEVICE,
			scopeId: ACME_SCOPE,
		});

		expect(authorization.authorized).toBe(true);
	});

	it("gives nothing back on undo once this device has lost the scope", () => {
		// Arrange: while withdrawn, this device was removed from the scope.
		revokeScopeMembership(fixture.db, ACME_SCOPE, LOCAL_DEVICE);

		// Act
		resumeProjectScopeSync(fixture.db, {
			scopeId: ACME_SCOPE,
			deviceId: LOCAL_DEVICE,
			now: "2026-05-03T00:00:07Z",
		});
		const [acmeOps] = filterForPeer(fixture.db, [fixture.ops.acme], PEER_ACME);
		const inbound = applyReplicationOps(
			fixture.db,
			[
				{
					...makeOp({
						opId: "inbound-after-undo",
						entityId: "key:inbound-after-undo",
						scopeId: ACME_SCOPE,
						createdAt: "2026-05-03T00:00:08Z",
						payload: {
							project: "acme/internal",
							visibility: "shared",
							scope_id: ACME_SCOPE,
							origin_device_id: PEER_ACME,
						},
					}),
					clock_device_id: PEER_ACME,
					device_id: PEER_ACME,
				},
			],
			LOCAL_DEVICE,
			undefined,
			fromPeer(fixture.db, PEER_ACME),
		);

		// Assert
		expect(acmeOps).toEqual([]);
		expect(inbound.applied).toBe(0);
		expect(inbound.rejected).toBe(1);
	});

	it("skips incoming ops without rejecting them, so the peer keeps syncing", () => {
		const withdrawn = applyReplicationOps(
			fixture.db,
			[inbound(PEER_ACME, ACME_SCOPE, "inbound-acme")],
			LOCAL_DEVICE,
			undefined,
			fromPeer(fixture.db, PEER_ACME),
		);
		const other = applyReplicationOps(
			fixture.db,
			[inbound(PEER_OSS, OSS_SCOPE, "inbound-oss")],
			LOCAL_DEVICE,
			undefined,
			fromPeer(fixture.db, PEER_OSS),
		);

		expect(withdrawn).toMatchObject({ applied: 0, rejected: 0, skipped: 1, rejections: [] });
		expect(
			fixture.db.prepare("SELECT 1 FROM replication_ops WHERE op_id = 'inbound-acme'").get(),
		).toBeUndefined();
		expect(other).toMatchObject({ applied: 1, rejected: 0 });
	});
});

describe("outbound scope checks for a large page", () => {
	let fixture: MixedFixture;

	beforeEach(async () => {
		fixture = await setupMixedFixture();
	});

	afterEach(() => {
		fixture.db.close();
	});

	const page = () =>
		Array.from({ length: 25 }, (_, index) => ({
			...fixture.ops.oss,
			op_id: `${fixture.ops.oss.op_id}-${index}`,
		}));

	it("checks an authorized peer once per scope for a whole page", () => {
		admissionChecks.count = 0;

		const [allowed] = filterForPeer(fixture.db, page(), PEER_OSS);

		expect(allowed).toHaveLength(25);
		// The peer and this device are each checked once for the scope.
		expect(admissionChecks.count).toBeLessThanOrEqual(2);
	});

	it("checks a peer once per scope for a whole page of scope reassignments", () => {
		const memoryId = fixture.db
			.prepare("SELECT id FROM memory_items WHERE import_key = ?")
			.pluck()
			.get(fixture.ops.oss.entity_id) as number;
		recordScopeReassignment(fixture.db, {
			operationId: "move-oss",
			memoryId,
			oldScopeId: OSS_SCOPE,
			newScopeId: ACME_SCOPE,
			deviceId: LOCAL_DEVICE,
			createdAt: "2026-05-03T00:00:07Z",
		});
		const oldSide = fixture.db
			.prepare("SELECT * FROM replication_ops WHERE op_type = 'reassign_scope' AND scope_id = ?")
			.get(OSS_SCOPE) as ReplicationOp;
		const reassignments = Array.from({ length: 25 }, (_, index) => ({
			...oldSide,
			op_id: `${oldSide.op_id}-${index}`,
		}));
		admissionChecks.count = 0;

		filterReplicationOpsForSyncWithStatus(fixture.db, reassignments, PEER_OSS, {
			localDeviceId: LOCAL_DEVICE,
			supportsReassignScope: true,
		});

		expect(admissionChecks.count).toBeLessThanOrEqual(2);
	});

	it("checks a refused peer once per scope for a whole page", () => {
		putRecipientPolicyDenyOverlay(fixture.db, {
			canonicalProjectIdentity: "project:oss",
			scopeId: OSS_SCOPE,
			deviceId: PEER_OSS,
			generation: 4,
			reasonCode: "pending_revoke",
			now: "2026-05-03T00:00:05Z",
		});
		admissionChecks.count = 0;

		const [allowed] = filterForPeer(fixture.db, page(), PEER_OSS);

		expect(allowed).toHaveLength(0);
		expect(admissionChecks.count).toBeLessThanOrEqual(1);
	});
});

describe("inbound scope checks for a large batch", () => {
	let fixture: MixedFixture;

	beforeEach(async () => {
		fixture = await setupMixedFixture();
	});

	afterEach(() => {
		fixture.db.close();
	});

	it("checks a refused sender once per scope for a whole inbound batch", () => {
		putRecipientPolicyDenyOverlay(fixture.db, {
			canonicalProjectIdentity: "project:acme",
			scopeId: ACME_SCOPE,
			deviceId: PEER_ACME,
			generation: 4,
			reasonCode: "pending_revoke",
			now: "2026-05-03T00:00:05Z",
		});
		const batch = Array.from(
			{ length: 25 },
			(_, index): ReplicationOp => ({
				...makeOp({
					opId: `inbound-acme-${index}`,
					entityId: `key:inbound-acme-${index}`,
					scopeId: ACME_SCOPE,
					createdAt: "2026-05-03T00:00:06Z",
					payload: {
						project: "acme",
						visibility: "shared",
						scope_id: ACME_SCOPE,
						origin_device_id: PEER_ACME,
					},
				}),
				clock_device_id: PEER_ACME,
				device_id: PEER_ACME,
			}),
		);
		admissionChecks.count = 0;

		const denied = applyReplicationOps(
			fixture.db,
			batch,
			LOCAL_DEVICE,
			undefined,
			fromPeer(fixture.db, PEER_ACME),
		);

		expect(denied.rejections).toHaveLength(25);
		expect(admissionChecks.count).toBeLessThanOrEqual(2);
	});

	it("checks an accepted sender a fixed number of times per scope for a whole inbound batch", () => {
		const batch = Array.from(
			{ length: 25 },
			(_, index): ReplicationOp => ({
				...makeOp({
					opId: `inbound-oss-${index}`,
					entityId: `key:inbound-oss-${index}`,
					scopeId: OSS_SCOPE,
					createdAt: "2026-05-03T00:00:06Z",
					payload: {
						project: "oss",
						visibility: "shared",
						scope_id: OSS_SCOPE,
						origin_device_id: PEER_OSS,
					},
				}),
				clock_device_id: PEER_OSS,
				device_id: PEER_OSS,
			}),
		);
		admissionChecks.count = 0;

		const allowed = applyReplicationOps(
			fixture.db,
			batch,
			LOCAL_DEVICE,
			undefined,
			fromPeer(fixture.db, PEER_OSS),
		);

		expect(allowed.applied).toBe(25);
		// The scope validation and the sender pass each check once, not once per op.
		expect(admissionChecks.count).toBeLessThanOrEqual(3);
	});
});
