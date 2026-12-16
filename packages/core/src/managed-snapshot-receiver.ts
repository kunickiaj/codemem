import { createHash } from "node:crypto";
import type { Database } from "./db.js";
import { verifyManagedSnapshotSignature } from "./managed-snapshot-page.js";
import {
	type ManagedTransferEffectResult,
	type ManagedTransferPageBoundary,
	runWithManagedTransferPermit,
	type SignedManagedTransferPage,
} from "./managed-transfer-boundary.js";
import type { ManagedTransferContext } from "./managed-transfer-permission-contract.js";
import {
	memorySourceNamespace,
	verifyAuthenticatedMemorySource,
} from "./memory-source-identity.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import {
	applyReplicationOps,
	replicationOpRequiresPersonalScopeAuthorization,
	SYNC_PAGE_MAX_BYTES,
	scopesWrittenByInboundOp,
	snapshotScopeBlocked,
} from "./sync-replication.js";
import { syncVisibilityAllowed } from "./sync-visibility.js";
import { TransferPausedError } from "./transitioned-transfer-window.js";
import type { ReplicationOp } from "./types.js";

type Scanner = Parameters<typeof applyReplicationOps>[3];

function object(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function sharedSnapshotOp(value: unknown, context: ManagedTransferContext): ReplicationOp | null {
	const item = object(value);
	const { scopeId, sender } = context;
	if (
		item?.op_type !== "upsert" ||
		typeof item.entity_id !== "string" ||
		memorySourceNamespace(item.entity_id) !== sender.deviceId ||
		item.clock_device_id !== sender.deviceId ||
		typeof item.clock_updated_at !== "string" ||
		!Number.isFinite(Date.parse(item.clock_updated_at)) ||
		typeof item.clock_rev !== "number" ||
		!Number.isSafeInteger(item.clock_rev) ||
		item.clock_rev < 1 ||
		typeof item.payload_json !== "string"
	)
		return null;
	const payload = object(JSON.parse(item.payload_json));
	if (
		!payload ||
		JSON.stringify(payload) !== item.payload_json ||
		payload.scope_id !== scopeId ||
		payload.import_key !== item.entity_id ||
		payload.origin_device_id !== sender.deviceId ||
		payload.active !== 1 ||
		payload.deleted_at != null ||
		payload.has_deleted_at === true ||
		!syncVisibilityAllowed(payload) ||
		replicationOpRequiresPersonalScopeAuthorization({ scope_id: scopeId }, payload)
	)
		return null;
	const digest = createHash("sha256")
		.update(JSON.stringify([scopeId, item]))
		.digest("hex");
	return {
		op_id: `managed-snapshot:${digest}`,
		entity_type: "memory_item",
		entity_id: item.entity_id,
		op_type: "upsert",
		payload_json: item.payload_json,
		clock_rev: item.clock_rev,
		clock_updated_at: item.clock_updated_at,
		clock_device_id: sender.deviceId,
		device_id: sender.deviceId,
		created_at: item.clock_updated_at,
		scope_id: scopeId,
	};
}

function parseVerifiedPage(
	context: ManagedTransferContext,
	envelope: SignedManagedTransferPage,
	nextPageToken: string | null,
) {
	try {
		const text = new TextDecoder("utf-8", { fatal: true }).decode(envelope.bytes);
		const value = object(JSON.parse(text));
		if (
			!value ||
			!Array.isArray(value.items) ||
			value.nextPageToken !== nextPageToken ||
			JSON.stringify({ items: value.items, nextPageToken }) !== text
		)
			return null;
		const ops: ReplicationOp[] = [];
		const seen = new Set<string>();
		for (const item of value.items) {
			const op = sharedSnapshotOp(item, context);
			if (!op || seen.has(op.entity_id)) return null;
			seen.add(op.entity_id);
			ops.push(op);
		}
		return ops;
	} catch {
		return null;
	}
}

function currentSenderKey(db: Database, context: ManagedTransferContext): string | null {
	const { scopeId, groupId, coordinatorId, membershipEpoch, sender, receiver } = context;
	const scope = db
		.prepare(`SELECT 1 FROM replication_scopes WHERE scope_id=? AND group_id=?
	 AND coordinator_id=? AND membership_epoch=? AND authority_type='coordinator' AND status='active'`)
		.get(scopeId, groupId, coordinatorId, membershipEpoch);
	if (
		!scope ||
		snapshotScopeBlocked(db, scopeId, sender.deviceId) ||
		snapshotScopeBlocked(db, scopeId, receiver.deviceId)
	)
		return null;
	const local = db
		.prepare("SELECT public_key,fingerprint FROM sync_device WHERE device_id=?")
		.get(receiver.deviceId) as { public_key: string; fingerprint: string } | undefined;
	const peer = db
		.prepare("SELECT public_key,pinned_fingerprint FROM sync_peers WHERE peer_device_id=?")
		.get(sender.deviceId) as
		| { public_key: string | null; pinned_fingerprint: string | null }
		| undefined;
	if (
		!local ||
		local.fingerprint !== receiver.fingerprint ||
		fingerprintPublicKey(local.public_key) !== receiver.fingerprint ||
		!peer?.public_key ||
		peer.pinned_fingerprint !== sender.fingerprint ||
		fingerprintPublicKey(peer.public_key) !== sender.fingerprint
	)
		return null;
	return peer.public_key;
}

/** Apply one planned additive snapshot page, without clearing data or advancing cursors. */
export async function applyManagedSnapshotWithPermit(
	db: Database,
	page: SignedManagedTransferPage,
	boundary: ManagedTransferPageBoundary,
	scanner?: Scanner,
	nextPageToken: string | null = null,
) {
	const context = structuredClone(boundary.permission.context);
	if (page.bytes.byteLength > SYNC_PAGE_MAX_BYTES) throw new TransferPausedError(context.scopeId);
	const envelope = { ...page, bytes: Uint8Array.from(page.bytes) };
	const key = currentSenderKey(db, context);
	if (!key || !verifyManagedSnapshotSignature(context, envelope, boundary.requestNonce, key))
		throw new TransferPausedError(context.scopeId);
	const ops = parseVerifiedPage(context, envelope, nextPageToken);
	if (!ops) throw new TransferPausedError(context.scopeId);
	const captured = { ...boundary, permission: { ...boundary.permission, context } };
	return runWithManagedTransferPermit(captured, "receiver", () =>
		applySnapshotTransaction(db, () => commitSnapshot(db, context, key, ops, scanner)),
	);
}

function applySnapshotTransaction<T>(
	db: Database,
	commit: () => T,
): ManagedTransferEffectResult<T> {
	if (db.inTransaction) throw new Error("Managed snapshot requires its own transaction.");
	let callbackFailure: { error: unknown } | undefined;
	const apply = db.transaction(() => {
		try {
			return commit();
		} catch (error) {
			callbackFailure = { error };
			throw error;
		}
	});
	try {
		return { kind: "finished", result: apply.immediate() };
	} catch (error) {
		// Do not treat an error during commit or rollback as proof that nothing committed.
		if (!callbackFailure || callbackFailure.error !== error || db.inTransaction) throw error;
		return { kind: "no-effect", error };
	}
}

function commitSnapshot(
	db: Database,
	context: ManagedTransferContext,
	key: string,
	ops: ReplicationOp[],
	scanner?: Scanner,
) {
	const { scopeId, sender, receiver } = context;
	const assertScope = (op: ReplicationOp) => {
		if (
			scopesWrittenByInboundOp(db, op, sender.deviceId, { includeAllStoredScopes: true }).some(
				(id) => id !== scopeId,
			)
		)
			throw new TransferPausedError(scopeId);
	};
	if (currentSenderKey(db, context) !== key) throw new TransferPausedError(scopeId);
	for (const op of ops) {
		assertScope(op);
		verifyAuthenticatedMemorySource(db, {
			entityId: op.entity_id,
			verifiedPeerDeviceId: sender.deviceId,
		});
	}
	const result = applyReplicationOps(db, ops, receiver.deviceId, scanner, {
		activityPeerDeviceId: sender.deviceId,
		requiredInboundWriteScope: scopeId,
		inboundScopeValidation: {
			enabled: true,
			peerDeviceId: sender.deviceId,
			pinnedFingerprint: sender.fingerprint,
		},
	});
	if (result.rejected || result.errors.length) throw new TransferPausedError(scopeId);
	// Local routing may move an incoming copy. Roll back rather than let that
	// path write outside the exact Space named by the permit.
	for (const op of ops) assertScope(op);
	return result;
}
