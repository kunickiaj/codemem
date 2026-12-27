import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { refreshTestScopeRows } from "./scope-membership-cache-test-fixtures.js";
import { SecretScanner } from "./secret-scanner.js";
import * as syncAuth from "./sync-auth.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import type { RequestJsonExecutor } from "./sync-http-client.js";
import * as http from "./sync-http-client.js";
import * as identity from "./sync-identity.js";
import { syncOnce } from "./sync-pass.js";
import { getReplicationCursor, setReplicationCursor } from "./sync-replication.js";
import { initTestSchema } from "./test-utils.js";
import type { ReplicationOp } from "./types.js";

/*
 * A peer can answer a scoped request with `transfer_paused`, as it does for a
 * pinned legacy source or a managed transfer it has not finished checking. The
 * pass is not a failure, and this device keeps its cursors and applies nothing.
 */

const LOCAL = "window-local";
const PEER = "window-peer";
const FINGERPRINT = fingerprintPublicKey(CANONICAL_PUBLIC_KEY);
const SHARED = "window-shared";
const T = "2026-01-01T00:00:00Z";
const BASELINE = `${T}|baseline`;
const BOUNDARY = {
	generation: 1,
	snapshot_id: "window-snapshot",
	baseline_cursor: BASELINE,
	retained_floor_cursor: null,
};
const BASE_URL = "http://window.example.test:47337";
let db: InstanceType<typeof Database>;
beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date("2026-11-02T12:00:00Z"));
	db = new Database(":memory:");
	initTestSchema(db);
	vi.spyOn(identity, "ensureDeviceIdentity").mockReturnValue([LOCAL, "ed25519 fixture"]);
	vi.spyOn(syncAuth, "buildDirectPeerAuthHeaders").mockReturnValue({});
	vi.spyOn(http, "requestJson").mockImplementation(async () => {
		throw new Error("unexpected_default_http");
	});
	db.prepare(
		"INSERT INTO sync_device(device_id, public_key, fingerprint, created_at) VALUES (?, ?, 'fp-local', ?)",
	).run(LOCAL, CANONICAL_PUBLIC_KEY, T);
	db.prepare(
		"INSERT INTO sync_peers(peer_device_id, public_key, pinned_fingerprint, created_at) VALUES (?, ?, ?, ?)",
	).run(PEER, CANONICAL_PUBLIC_KEY, FINGERPRINT, T);
	db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, coordinator_id,
		group_id, membership_epoch, status, created_at, updated_at)
		VALUES (?, ?, 'team', 'coordinator', 'coordinator-1', 'group-1', 1, 'active', ?, ?)`).run(
		SHARED,
		SHARED,
		T,
		T,
	);
	for (const deviceId of [LOCAL, PEER])
		db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch,
			updated_at) VALUES (?, ?, 'member', 'active', 1, ?)`).run(SHARED, deviceId, T);
	setReplicationCursor(db, PEER, { lastApplied: BASELINE, lastAcked: BASELINE });
	await refreshTestScopeRows(db, {}, { now: new Date() });
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	db.close();
});

function peerOp(id: string, scopeId = SHARED, createdAt = "2026-01-02T00:00:00Z"): ReplicationOp {
	return {
		op_id: id,
		entity_type: "memory_item",
		entity_id: `${id}-memory`,
		op_type: "upsert",
		payload_json: JSON.stringify({
			kind: "discovery",
			title: `Peer ${id}`,
			body_text: "Peer content",
			visibility: "shared",
			scope_id: scopeId,
		}),
		clock_rev: 5,
		clock_updated_at: createdAt,
		clock_device_id: PEER,
		device_id: PEER,
		created_at: createdAt,
		scope_id: scopeId,
	};
}

interface PeerAnswers {
	scopedOps?: ReplicationOp[];
	/** Serve the snapshot in two pages. */
	twoPages?: boolean;
	snapshotItems?: unknown[];
	/** The scoped boundary the peer's status names for an initial bootstrap. */
	statusResetScope?: string;
	/** The default pull answers with a reset that names no Space. */
	defaultReset?: boolean;
	/** What the peer pauses: SHARED's scoped ops, or a snapshot's second page. */
	peerPauses: "scoped-ops" | "second-page";
}

const PAUSED_REPLY: Reply = [503, { error: "transfer_paused" }];

type Reply = Awaited<ReturnType<RequestJsonExecutor>>;

function statusReply(answers: PeerAnswers): Reply {
	return [
		200,
		{
			fingerprint: FINGERPRINT,
			protocol_version: "2",
			sync_capability: "scoped",
			sync_reset: { ...BOUNDARY, scope_id: answers.statusResetScope ?? null },
			authorized_scopes: [SHARED].map((id) => ({
				scope_id: id,
				label: id,
				authority_type: "coordinator",
				membership_epoch: 1,
				sync_reset: { ...BOUNDARY, scope_id: id },
			})),
		},
	];
}

function snapshotReply(
	answers: PeerAnswers,
	scopeId: string | null,
	pageToken: string | null,
): Reply {
	const first = answers.twoPages === true && !pageToken;
	return [
		200,
		{
			...BOUNDARY,
			scope_id: scopeId,
			reset_required: false,
			skipped: 0,
			items: answers.snapshotItems ?? [],
			has_more: first,
			next_page_token: first ? "page-2" : null,
		},
	];
}

function opsReply(answers: PeerAnswers, scopeId: string | null): Reply {
	if (answers.defaultReset && !scopeId)
		return [409, { ...BOUNDARY, reset_required: true, reason: "stale_cursor", scope_id: null }];
	const ops = (scopeId ? answers.scopedOps : []) ?? [];
	const last = ops.at(-1);
	return [
		200,
		{
			...BOUNDARY,
			scope_id: scopeId,
			reset_required: false,
			skipped: 0,
			ops,
			next_cursor: last ? `${last.created_at}|${last.op_id}` : null,
		},
	];
}

/** A peer that lists the scope and pauses one part of serving it. */
function peer(answers: PeerAnswers, requests: string[]): RequestJsonExecutor {
	return async (method, url) => {
		const { pathname, searchParams } = new URL(url);
		const scopeId = searchParams.get("scope_id");
		requests.push(`${method} ${pathname}${scopeId ? `?scope_id=${scopeId}` : ""}`);
		if (pathname === "/v1/status") return statusReply(answers);
		if (method === "POST") return [200, { applied: 0, skipped: 0, errors: [] }];
		if (pathname === "/v1/snapshot") {
			if (answers.peerPauses === "second-page" && searchParams.get("page_token"))
				return PAUSED_REPLY;
			return snapshotReply(answers, scopeId, searchParams.get("page_token"));
		}
		if (answers.peerPauses === "scoped-ops" && scopeId === SHARED) return PAUSED_REPLY;
		return opsReply(answers, scopeId);
	};
}

async function pull(answers: PeerAnswers) {
	const requests: string[] = [];
	const result = await syncOnce(db, PEER, [BASE_URL], {
		requestExecutor: peer(answers, requests),
		scanner: new SecretScanner(),
	});
	return { result, requests };
}

const memories = () =>
	db
		.prepare("SELECT title FROM memory_items WHERE scope_id = ? ORDER BY title")
		.pluck()
		.all(SHARED);

/** A pass whose only effect was pausing SHARED: not a failure, and SHARED reported as paused. */
function expectPausedPass(result: Awaited<ReturnType<typeof pull>>["result"]) {
	expect(result.ok, JSON.stringify(result)).toBe(true);
	expect(result.error).toBeUndefined();
	expect(result.perScopeResults?.find((scope) => scope.scope_id === SHARED)).toMatchObject({
		paused: true,
		error: "transfer_paused",
	});
}

describe("a peer that pauses a transfer", () => {
	const snapshotItem = {
		entity_id: "peer-paused-key",
		op_type: "upsert",
		payload_json: JSON.stringify({
			kind: "discovery",
			title: "Peer paused memory",
			body_text: "Peer paused body",
			active: 1,
			created_at: T,
			updated_at: T,
			scope_id: SHARED,
			visibility: "shared",
		}),
		clock_rev: 1,
		clock_updated_at: T,
		clock_device_id: PEER,
	};
	const sharedResult = (result: Awaited<ReturnType<typeof pull>>["result"]) =>
		result.perScopeResults?.find((scope) => scope.scope_id === SHARED);

	it("pauses the scope's pull without failing the pass, and keeps its cursor", async () => {
		setReplicationCursor(db, PEER, { lastApplied: BASELINE, lastAcked: BASELINE }, SHARED);

		const { result } = await pull({ scopedOps: [peerOp("unused")], peerPauses: "scoped-ops" });

		expect(result.ok, JSON.stringify(result)).toBe(true);
		expect(result.error).toBeUndefined();
		expect(sharedResult(result)).toMatchObject({ paused: true, error: "transfer_paused" });
		expect(getReplicationCursor(db, PEER, SHARED)).toEqual([BASELINE, BASELINE]);
	});

	it("pauses a scope's snapshot between pages without failing the pass", async () => {
		const before = getReplicationCursor(db, PEER, SHARED);

		const { result } = await pull({
			snapshotItems: [snapshotItem],
			twoPages: true,
			peerPauses: "second-page",
		});

		expect(result.ok, JSON.stringify(result)).toBe(true);
		expect(sharedResult(result)).toMatchObject({ paused: true });
		expect(memories()).toEqual([]);
		expect(getReplicationCursor(db, PEER, SHARED)).toEqual(before);
	});

	it("pauses a direct bootstrap between pages and changes nothing", async () => {
		for (const table of ["replication_cursors", "replication_cursors_v2"])
			db.prepare(`DELETE FROM ${table} WHERE peer_device_id = ?`).run(PEER);

		const { result } = await pull({
			statusResetScope: SHARED,
			snapshotItems: [snapshotItem],
			twoPages: true,
			peerPauses: "second-page",
		});

		expectPausedPass(result);
		expect(memories()).toEqual([]);
		expect(getReplicationCursor(db, PEER)).toEqual([null, null]);
	});

	it("pauses a reset of the default stream between pages and changes nothing", async () => {
		const reset = () => db.prepare("SELECT * FROM sync_reset_state_v2").all();
		const before = reset();

		const { result, requests } = await pull({
			defaultReset: true,
			twoPages: true,
			peerPauses: "second-page",
		});

		expect(requests.filter((request) => request === "GET /v1/snapshot")).toHaveLength(2);
		expect(result.ok, JSON.stringify(result)).toBe(true);
		expect(result.perScopeResults).toMatchObject([{ paused: true, error: "transfer_paused" }]);
		expect(reset()).toEqual(before);
		expect(getReplicationCursor(db, PEER)).toEqual([BASELINE, BASELINE]);
	});
});
