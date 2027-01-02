import {
	type AcceptedPairing,
	applyCoordinatorFreeOps,
	applyCoordinatorFreeSnapshot,
	COORDINATOR_FREE_LANE,
	COORDINATOR_FREE_PAIR_ACCEPTED_FIELD,
	COORDINATOR_FREE_SNAPSHOT,
	coordinatorFreeEligibility,
	coordinatorFreeOutboundOps,
	coordinatorFreeOutboundRules,
	DEFAULT_SYNC_SCOPE_ID,
	entriesWithinLimit,
	extractReplicationOps,
	fingerprintPublicKey,
	getSyncResetState,
	LaneApplyError,
	LOCAL_SYNC_CAPABILITY,
	LOCAL_SYNC_FEATURES,
	loadCoordinatorFreeSnapshotPage,
	loadReplicationOpsForPeer,
	type MemoryStore,
	PairingChangedError,
	type PreparedReply,
	prepareReply,
	prepareSnapshotReply,
	replyStatementsThatFit,
	SnapshotItemError,
	SyncEntryTooLargeError,
	snapshotResumeCursor,
	withAcceptedPairing,
} from "@codemem/core";
import type { Context } from "hono";
import { type ReadRecheck, readChange } from "../sync-server-mode.js";

/*
 * Serves sync without a coordinator. The caller reaches this only through the sync channel,
 * whose handshake proved the peer's pinned key, so a request over plain HTTP never gets here.
 * Every request rechecks this device's own eligibility for the peer.
 */

export interface CoordinatorFreeRequest {
	store: MemoryStore;
	peerDeviceId: string;
	peerSigningKey: string;
	/** The peer's pairing instance, read before the request was authenticated. */
	pairingInstanceId: string | null;
	localDeviceId: string;
	localFingerprint: string;
	keysDir: string | undefined;
	bodyBytes: Buffer;
	/** Largest single op the channel response can carry. */
	maxEntryBytes: number | undefined;
	/** Keeps a check for the channel to run right before it writes the response. */
	recheckBeforeSending?: (recheck: ReadRecheck) => void;
}

function laneBoundary(store: MemoryStore) {
	return { ...getSyncResetState(store.db), scope_id: DEFAULT_SYNC_SCOPE_ID };
}

function status(c: Context, input: CoordinatorFreeRequest, consent: boolean): Response {
	return c.json({
		device_id: input.localDeviceId,
		fingerprint: input.localFingerprint,
		protocol_version: "2",
		sync_capability: LOCAL_SYNC_CAPABILITY,
		sync_features: LOCAL_SYNC_FEATURES,
		coordinator_free: consent
			? {
					lane: COORDINATOR_FREE_LANE,
					consent: true,
					[COORDINATOR_FREE_PAIR_ACCEPTED_FIELD]: true,
					sync_reset: laneBoundary(input.store),
					snapshot: COORDINATOR_FREE_SNAPSHOT,
				}
			: { lane: COORDINATOR_FREE_LANE, consent: false },
	});
}

/**
 * A first pull starts from the beginning of history, so it can't be served once this device has
 * pruned any of it: the peer would miss the pruned memories and still advance its cursor.
 */
function prunedBeforeFirstPull(c: Context, input: CoordinatorFreeRequest): Response | null {
	if (c.req.query("since")) return null;
	const boundary = getSyncResetState(input.store.db);
	if (boundary.retained_floor_cursor == null) return null;
	return c.json(
		{
			error: "reset_required",
			reason: "stale_cursor",
			...boundary,
			scope_id: DEFAULT_SYNC_SCOPE_ID,
		},
		409,
	);
}

function pull(c: Context, input: CoordinatorFreeRequest, reply: PreparedReply): Response {
	const pruned = prunedBeforeFirstPull(c, input);
	if (pruned) return pruned;
	const query = (name: string) => c.req.query(name) ?? null;
	const rawLimit = Number.parseInt(query("limit") ?? "200", 10);
	const generation = Number.parseInt(query("generation") ?? "", 10);
	const result = loadReplicationOpsForPeer(input.store.db, {
		since: query("since"),
		limit: Number.isFinite(rawLimit) ? Math.max(1, Math.min(rawLimit, 1000)) : 200,
		deviceId: input.localDeviceId,
		generation: Number.isFinite(generation) ? generation : null,
		snapshotId: query("snapshot_id"),
		baselineCursor: query("baseline_cursor"),
		coordinatorFreeLane: true,
	});
	if (result.reset_required) {
		return c.json(
			{ error: "reset_required", ...result.reset, scope_id: DEFAULT_SYNC_SCOPE_ID },
			409,
		);
	}
	// The shared outbound decision builds each op from the copy it names, as stored now.
	const { allowed, nextCursor } = coordinatorFreeOutboundOps(input.store.db, result.ops, {
		localDeviceId: input.localDeviceId,
		peerDeviceId: input.peerDeviceId,
		keysDir: input.keysDir,
	});
	let ops: typeof allowed;
	try {
		const fitting = entriesWithinLimit("op", allowed, (op) => op.op_id, input.maxEntryBytes);
		ops = replyStatementsThatFit(fitting, input.maxEntryBytes);
	} catch (error) {
		if (error instanceof SyncEntryTooLargeError) return c.json(error.toResponseBody(), 409);
		throw error;
	}
	const pair = { localDeviceId: input.localDeviceId, peerDeviceId: input.peerDeviceId };
	const coordinatorFree = coordinatorFreeOutboundRules(input.store.db, {
		...pair,
		keysDir: input.keysDir,
	});
	reply.carries({ ops, options: { coordinatorFree } });
	return c.json({
		scope_id: DEFAULT_SYNC_SCOPE_ID,
		generation: result.boundary.generation,
		snapshot_id: result.boundary.snapshot_id,
		baseline_cursor: result.boundary.baseline_cursor,
		ops,
		next_cursor: result.nextCursor ?? nextCursor,
	});
}

function push(c: Context, input: CoordinatorFreeRequest): Response {
	let body: unknown;
	try {
		body = JSON.parse(input.bodyBytes.toString("utf8"));
	} catch {
		return c.json({ error: "invalid_json" }, 400);
	}
	const ops = extractReplicationOps(body);
	const sent = (body as { ops?: unknown } | null)?.ops;
	// A batch is applied whole or not at all, so one malformed op refuses it.
	if (!Array.isArray(sent) || ops.length !== sent.length)
		return c.json({ error: "invalid_ops" }, 400);
	if (ops.some((op) => op.device_id !== input.peerDeviceId))
		return c.json({ error: "invalid_op_device" }, 400);
	try {
		const applied = applyCoordinatorFreeOps(input.store.db, ops, {
			localDeviceId: input.localDeviceId,
			peerDeviceId: input.peerDeviceId,
			peerFingerprint: fingerprintPublicKey(input.peerSigningKey),
			pairingInstanceId: input.pairingInstanceId,
			scanner: input.store.scanner,
		});
		return c.json({
			scope_id: DEFAULT_SYNC_SCOPE_ID,
			applied: applied.applied,
			skipped: applied.skipped,
			rejected: applied.rejections.length,
			rejections: applied.rejections,
		});
	} catch (error) {
		if (error instanceof LaneApplyError) return c.json({ error: "apply_failed" }, 500);
		throw error;
	}
}

/**
 * One page of this device's current shared state for the peer. Eligibility was checked again
 * for this request, and every item is decided as it is read. A page names the boundary it was
 * read under, and the first page names the op cursor the peer continues from afterwards.
 */
function snapshot(c: Context, input: CoordinatorFreeRequest, pairing: AcceptedPairing): Response {
	const boundary = laneBoundary(input.store);
	const generation = Number.parseInt(c.req.query("generation") ?? "", 10);
	if (
		generation !== boundary.generation ||
		(c.req.query("snapshot_id") ?? null) !== boundary.snapshot_id
	)
		return c.json({ error: "reset_required", reason: "boundary_mismatch", ...boundary }, 409);
	const pageToken = c.req.query("page_token") ?? null;
	const rawLimit = Number.parseInt(c.req.query("limit") ?? "200", 10);
	const db = input.store.db;
	// Made before the rows are read, so that it sees what changes from then on.
	const reply = prepareSnapshotReply(db, input);
	try {
		// The first page's watermark is read before its rows, in one read transaction, so an
		// edit lands either in the page or in the ops after the watermark, never in neither.
		const read = db.transaction(() => ({
			resume: pageToken ? null : snapshotResumeCursor(db, input.localDeviceId),
			page: loadCoordinatorFreeSnapshotPage(db, {
				localDeviceId: input.localDeviceId,
				peerDeviceId: input.peerDeviceId,
				pageToken,
				limit: Number.isFinite(rawLimit) ? rawLimit : 200,
				maxEntryBytes: input.maxEntryBytes,
				keysDir: input.keysDir,
			}),
		}))();
		reply.carries(read.page.items);
		input.recheckBeforeSending?.(() => pairReadChange(input, pairing, reply));
		return c.json({
			scope_id: DEFAULT_SYNC_SCOPE_ID,
			generation: boundary.generation,
			snapshot_id: boundary.snapshot_id,
			items: replyStatementsThatFit(read.page.items, input.maxEntryBytes),
			next_page_token: read.page.nextPageToken,
			resume_cursor: read.resume,
		});
	} catch (error) {
		if (error instanceof SyncEntryTooLargeError) return c.json(error.toResponseBody(), 409);
		throw error;
	}
}

/**
 * A page of the peer's own snapshot. Every item is taken as the authenticated peer's, under
 * every rule an op from it follows, and the page carries no op IDs: receipts are keyed by the
 * authenticated peer, the snapshot it names, and each item's key and revision.
 */
function receiveSnapshot(c: Context, input: CoordinatorFreeRequest): Response {
	let body: { snapshot_id?: unknown; items?: unknown } | null;
	try {
		body = JSON.parse(input.bodyBytes.toString("utf8"));
	} catch {
		return c.json({ error: "invalid_json" }, 400);
	}
	const items = body?.items;
	const snapshotId = body?.snapshot_id;
	if (typeof snapshotId !== "string" || !snapshotId || !Array.isArray(items) || items.length > 1000)
		return c.json({ error: "invalid_snapshot" }, 400);
	try {
		const applied = applyCoordinatorFreeSnapshot(input.store.db, items, {
			localDeviceId: input.localDeviceId,
			peerDeviceId: input.peerDeviceId,
			peerFingerprint: fingerprintPublicKey(input.peerSigningKey),
			pairingInstanceId: input.pairingInstanceId,
			snapshotId,
			scanner: input.store.scanner,
		});
		return c.json({
			scope_id: DEFAULT_SYNC_SCOPE_ID,
			applied: applied.applied,
			skipped: applied.skipped,
			rejected: applied.rejections.length,
			rejections: applied.rejections,
		});
	} catch (error) {
		if (error instanceof LaneApplyError) return c.json({ error: "apply_failed" }, 500);
		if (error instanceof SnapshotItemError) return c.json({ error: "invalid_snapshot" }, 400);
		throw error;
	}
}

function eligibilityNow({ store, peerDeviceId, keysDir }: CoordinatorFreeRequest) {
	const input = { peerDeviceId, channelAuthenticated: true, keysDir };
	return coordinatorFreeEligibility(store.db, input);
}

export function serveCoordinatorFree(c: Context, input: CoordinatorFreeRequest): Response {
	const eligibility = eligibilityNow(input);
	const path = new URL(c.req.url).pathname;
	if (path === "/v1/status") return status(c, input, eligibility.eligible);
	// Content moves only when this device is eligible, its own acceptance included, and the
	// asking device says its person accepted too.
	if (!eligibility.eligible || c.req.query(COORDINATOR_FREE_PAIR_ACCEPTED_FIELD) !== "1")
		return refused(c);
	const pairing: AcceptedPairing = {
		peerDeviceId: input.peerDeviceId,
		fingerprint: fingerprintPublicKey(input.peerSigningKey),
		instanceId: input.pairingInstanceId,
		access: c.req.method === "GET" ? "read" : "write",
	};
	const { db } = input.store;
	const reply = prepareReply(db, input);
	if (path === "/v1/ops" && pairing.access === "read")
		input.recheckBeforeSending?.(() => pairReadChange(input, pairing, reply));
	try {
		return withAcceptedPairing(db, pairing, () => serveContent(c, input, { path, pairing, reply }));
	} catch (error) {
		if (error instanceof PairingChangedError) return refused(c);
		throw error;
	}
}

const NOT_ALLOWED = { status: 403, error: "coordinator_free_not_allowed" } as const;

function refused(c: Context): Response {
	return c.json({ error: NOT_ALLOWED.error }, NOT_ALLOWED.status);
}

/**
 * What of the prepared changes may still go to the pair. Once the two may not sync, or that can't
 * be checked, no memory does. The removals still go, because the next read may not pick them again.
 */
function pairReadChange(
	input: CoordinatorFreeRequest,
	pairing: AcceptedPairing,
	reply: Pick<PreparedReply, "revision" | "withoutContent">,
): ReturnType<ReadRecheck> {
	// Removals alone don't wait for a check, which could take longer than the peer does.
	if (reply.withoutContent() === null) return null;
	try {
		if (!eligibilityNow(input).eligible) throw new PairingChangedError();
		return withAcceptedPairing(input.store.db, pairing, () => readChange(reply.revision()));
	} catch (error) {
		const ended = error instanceof PairingChangedError;
		return readChange(reply.withoutContent(), ended ? NOT_ALLOWED : undefined);
	}
}

function serveContent(
	c: Context,
	input: CoordinatorFreeRequest,
	{ path, pairing, reply }: { path: string; pairing: AcceptedPairing; reply: PreparedReply },
): Response {
	if (path === "/v1/ops" && c.req.method === "GET") return pull(c, input, reply);
	if (path === "/v1/ops" && c.req.method === "POST") return push(c, input);
	if (path === "/v1/snapshot" && c.req.method === "GET") return snapshot(c, input, pairing);
	if (path === "/v1/snapshot" && c.req.method === "POST") return receiveSnapshot(c, input);
	return c.json({ error: "not found" }, 404);
}
