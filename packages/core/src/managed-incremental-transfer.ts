import type { Database } from "./db.js";
import { asExchangeWrite } from "./exchange-log.js";
import { signManagedOperationPage, verifyManagedOperationPage } from "./managed-operation-page.js";
import {
	applyManagedTransferTransaction,
	handOffManagedTransfer,
	type ManagedTransferPageBoundary,
	runWithManagedTransferPermit,
	type SignedManagedTransferPage,
} from "./managed-transfer-boundary.js";
import type { ManagedTransferContext } from "./managed-transfer-permission-contract.js";
import { readPairingInstanceId } from "./pairing-instance.js";
import { statementsThatFit } from "./sync-entry-size.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import {
	applyReplicationOps,
	filterReplicationOpsForSyncWithStatus,
	type LoadReplicationOpsForPeerOptions,
	loadReplicationOpsForPeer,
	memoryPersonalScopeRequirement,
	replicationOpRequiresPersonalScopeAuthorization,
	SYNC_PAGE_MAX_BYTES,
	scopesWrittenByInboundOp,
	takeOutRefusedChanges,
} from "./sync-replication.js";
import { TransferPausedError } from "./transfer-paused.js";

/** Publish under one permit. The callback must finish handing off bytes before it resolves. */
export function publishManagedOperations(
	db: Database,
	options: LoadReplicationOpsForPeerOptions,
	boundary: ManagedTransferPageBoundary,
	publish: (page: ReturnType<ReturnType<typeof prepareManagedRelease>>) => Promise<void>,
) {
	const prepare = prepareManagedRelease(db, options, boundary);
	return runWithManagedTransferPermit(boundary, "sender", (context) =>
		handOffManagedTransfer(() => db.transaction(() => prepare(context)).deferred(), publish),
	);
}

function prepareManagedRelease(
	db: Database,
	options: LoadReplicationOpsForPeerOptions,
	boundary: ManagedTransferPageBoundary,
) {
	const read = { ...options };
	const pageBoundary = { ...boundary, permission: { ...boundary.permission } };
	return (context: ManagedTransferContext) => {
		const { scopeId, sender, receiver, window } = context;
		if (
			window.kind !== "operations" ||
			read.scopeId !== scopeId ||
			read.deviceId !== sender.deviceId ||
			(read.since ?? null) !== window.afterCursor ||
			!matchesLocalScope(db, context) ||
			!pairedPublicKey(db, receiver.deviceId, receiver.fingerprint)
		)
			throw new TransferPausedError(scopeId);
		const page = loadReplicationOpsForPeer(db, read);
		if (page.reset_required) return page;
		if (
			page.nextCursor !== window.throughCursor ||
			!ordinaryPage(page.ops, scopeId, sender.deviceId, window)
		)
			throw new TransferPausedError(scopeId);
		const [allowed] = filterReplicationOpsForSyncWithStatus(db, page.ops, receiver.deviceId, {
			localDeviceId: sender.deviceId,
			applyScopeFilter: true,
			keysDir: pageBoundary.permission.keysDir,
		});
		// A changed page needs a new window. Do not acknowledge any omitted operation.
		if (
			allowed.length !== page.ops.length ||
			!ordinaryPage(allowed, scopeId, sender.deviceId, window)
		)
			throw new TransferPausedError(scopeId);
		return {
			reset_required: false as const,
			page: signManagedOperationPage(
				context,
				{ ops: statementsThatFit(allowed), next_cursor: window.throughCursor },
				pageBoundary,
			),
		};
	};
}

type ApplyArgs = Parameters<typeof applyReplicationOps>;

function matchesLocalScope(db: Database, context: ManagedTransferContext): boolean {
	return !!db
		.prepare(`SELECT 1 FROM replication_scopes
		WHERE scope_id=? AND coordinator_id=? AND group_id=? AND membership_epoch=?
		 AND authority_type='coordinator' AND status='active'`)
		.get(context.scopeId, context.coordinatorId, context.groupId, context.membershipEpoch);
}

function pairedPublicKey(db: Database, deviceId: string, fingerprint: string): string | null {
	const peer = db
		.prepare("SELECT public_key, pinned_fingerprint FROM sync_peers WHERE peer_device_id = ?")
		.get(deviceId) as { public_key: string | null; pinned_fingerprint: string | null } | undefined;
	return peer?.public_key &&
		peer.pinned_fingerprint === fingerprint &&
		fingerprintPublicKey(peer.public_key) === fingerprint
		? peer.public_key
		: null;
}

function ordinaryPage(
	ops: ApplyArgs[1],
	scopeId: string,
	author: string,
	window: { afterCursor: string | null; throughCursor: string },
): boolean {
	let previous = window.afterCursor;
	for (const op of ops) {
		const cursor = `${op.created_at}|${op.op_id}`;
		if (
			op.scope_id !== scopeId ||
			op.device_id !== author ||
			op.clock_device_id !== author ||
			(op.op_type !== "upsert" && op.op_type !== "delete") ||
			!sharedOperation(op) ||
			(previous !== null && cursor <= previous) ||
			cursor > window.throughCursor
		)
			return false;
		previous = cursor;
	}
	return ops.length > 0 && previous === window.throughCursor;
}

function sharedOperation(op: ApplyArgs[1][number]): boolean {
	if (op.payload_json === null) {
		return (
			op.entity_type === "memory_item" &&
			op.op_type === "delete" &&
			!replicationOpRequiresPersonalScopeAuthorization(op, null)
		);
	}
	try {
		const payload = JSON.parse(op.payload_json);
		return (
			payload !== null &&
			typeof payload === "object" &&
			!Array.isArray(payload) &&
			!memoryPersonalScopeRequirement(op, payload).private
		);
	} catch {
		return false;
	}
}

/** Apply only the authorized page, with the stored-copy scope check inside the write transaction. */
interface ManagedApplyInput {
	page: SignedManagedTransferPage;
	localDeviceId: string;
	peerDeviceId: string;
	/** The sender's pairing, read before the page was requested. */
	pairingInstanceId?: string | null;
	scanner?: ApplyArgs[3];
	/** Opt in with the sender pairing instance captured before fetching the window. */
	finalizeCursor?: { pairingInstanceId: string };
}

function prepareCursorFinalization(
	db: Database,
	context: ManagedTransferContext,
	pairingInstanceId: string,
) {
	const { scopeId, sender, window } = context;
	if (
		window.kind !== "operations" ||
		!pairingInstanceId ||
		readPairingInstanceId(db, sender.deviceId) !== pairingInstanceId
	)
		throw new TransferPausedError(scopeId);
	const current = db
		.prepare(`SELECT last_applied_cursor FROM replication_cursors_v2
		WHERE peer_device_id=? AND scope_id=?`)
		.get(sender.deviceId, scopeId) as { last_applied_cursor: string | null } | undefined;
	// Only an initialized receiver can resume; a missing row is not a null starting cursor.
	if (!current || current.last_applied_cursor !== window.afterCursor)
		throw new TransferPausedError(scopeId);
	return () => {
		const changed = asExchangeWrite(db, () =>
			db
				.prepare(`UPDATE replication_cursors_v2
				SET last_applied_cursor=?, updated_at=?
				WHERE peer_device_id=? AND scope_id=? AND last_applied_cursor IS ?
				AND EXISTS (SELECT 1 FROM sync_peers WHERE peer_device_id=? AND pairing_instance_id=?)`)
				.run(
					window.throughCursor,
					new Date().toISOString(),
					sender.deviceId,
					scopeId,
					window.afterCursor,
					sender.deviceId,
					pairingInstanceId,
				),
		);
		if (changed.changes !== 1) throw new TransferPausedError(scopeId);
	};
}

export async function applyManagedOperationsWithPermit(
	db: Database,
	input: ManagedApplyInput,
	boundary: ManagedTransferPageBoundary,
) {
	return runWithManagedTransferPermit(
		boundary,
		"receiver",
		prepareManagedApply(db, input, boundary),
	);
}

function prepareManagedApply(
	db: Database,
	input: ManagedApplyInput,
	boundary: ManagedTransferPageBoundary,
) {
	const { localDeviceId, peerDeviceId, scanner } = input;
	const pairingInstanceId = input.finalizeCursor?.pairingInstanceId;
	if (input.page.bytes.byteLength > SYNC_PAGE_MAX_BYTES)
		throw new TransferPausedError(boundary.permission.context.scopeId);
	const envelope = { ...input.page, bytes: Uint8Array.from(input.page.bytes) };
	const nonce = boundary.requestNonce;
	return (context: ManagedTransferContext) => {
		const { scopeId, sender, receiver, window } = context;
		if (
			window.kind !== "operations" ||
			receiver.deviceId !== localDeviceId ||
			sender.deviceId !== peerDeviceId
		)
			throw new TransferPausedError(scopeId);
		return applyManagedTransferTransaction(db, () => {
			if (!matchesLocalScope(db, context)) throw new TransferPausedError(scopeId);
			const key = pairedPublicKey(db, sender.deviceId, sender.fingerprint);
			const ops = key && verifyManagedOperationPage(context, envelope, nonce, key);
			if (!ops || !ordinaryPage(ops, scopeId, sender.deviceId, window))
				throw new TransferPausedError(scopeId);
			const options = {
				activityPeerDeviceId: peerDeviceId,
				requiredInboundWriteScope: scopeId,
				unappliedStream: scopeId,
				admittedPairing: input.pairingInstanceId,
				inboundScopeValidation: {
					enabled: true,
					peerDeviceId: sender.deviceId,
					pinnedFingerprint: sender.fingerprint,
				},
			};
			const checked = takeOutRefusedChanges(db, { ops }, localDeviceId, options);
			assertInboundOperationsStayInScope(db, checked.ops, peerDeviceId, scopeId);
			const finishCursor =
				pairingInstanceId === undefined
					? undefined
					: prepareCursorFinalization(db, context, pairingInstanceId);
			const result = applyReplicationOps(db, checked.ops, localDeviceId, scanner, {
				...options,
				refusedEarlier: checked.refusedEarlier,
			});
			if (result.rejected || result.errors.length) throw new TransferPausedError(scopeId);
			finishCursor?.();
			return result;
		});
	};
}

function assertInboundOperationsStayInScope(
	db: Database,
	ops: ApplyArgs[1],
	peer: string,
	scopeId: string,
) {
	for (const op of ops) {
		if (
			op.scope_id !== scopeId ||
			[...scopesWrittenByInboundOp(db, op, peer)].some((scope) => scope !== scopeId)
		)
			throw new TransferPausedError(scopeId);
	}
}
