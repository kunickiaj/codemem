import { createHash } from "node:crypto";
import type { Database } from "./db.js";
import {
	type ManagedTransferEffectResult,
	type ManagedTransferPageBoundary,
	runWithManagedTransferPermit,
	type SignedManagedTransferPage,
} from "./managed-transfer-boundary.js";
import {
	type ManagedTransferContext,
	managedTransferRequestBody,
} from "./managed-transfer-permission-contract.js";
import { getVerifiedMemorySource, memorySourceNamespace } from "./memory-source-identity.js";
import { buildAuthHeaders, verifySignature } from "./sync-auth.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import {
	getSyncResetState,
	loadMemorySnapshotPageForPeer,
	SYNC_PAGE_MAX_BYTES,
	snapshotScopeBlocked,
} from "./sync-replication.js";
import { TransferPausedError } from "./transitioned-transfer-window.js";

const METHOD = "CODEMEM-MANAGED-SNAPSHOT-PAGE";
const PATH = "/v1/managed-snapshot-page";
const SIGNING_URL = `https://managed-snapshot-page.invalid${PATH}`;

function signedMaterial(context: ManagedTransferContext, bytes: Uint8Array) {
	return Buffer.from(
		JSON.stringify([
			managedTransferRequestBody(context, "receiver"),
			createHash("sha256").update(bytes).digest("hex"),
		]),
	);
}

export interface ManagedSnapshotPagePlan {
	/** The locally planned successor, or null for a terminal page. */
	readonly nextPageToken: string | null;
	/** The sender's planned page size. The peer cannot supply it. */
	readonly limit?: number;
}

function validPageToken(token: string | null, sourceDeviceId: string): boolean {
	if (token === null) return true;
	const separator = token.lastIndexOf("|");
	if (separator < 1) return false;
	const id = token.slice(separator + 1);
	return (
		/^[1-9][0-9]*$/u.test(id) &&
		Number.isSafeInteger(Number(id)) &&
		memorySourceNamespace(token.slice(0, separator)) === sourceDeviceId
	);
}

function validEnvelope(context: ManagedTransferContext, bytes: Uint8Array, nonce: string) {
	return (
		context.window.kind === "snapshot" &&
		validPageToken(context.window.pageToken, context.sender.deviceId) &&
		bytes.byteLength > 0 &&
		bytes.byteLength <= SYNC_PAGE_MAX_BYTES &&
		/^[a-f0-9]{32}$/u.test(nonce)
	);
}

/** Verifies only the envelope. A receiver still needs scoped validation and a commit permit. */
export function verifyManagedSnapshotSignature(
	context: ManagedTransferContext,
	envelope: SignedManagedTransferPage,
	nonce: string,
	publicKey: string,
) {
	return (
		validEnvelope(context, envelope.bytes, nonce) &&
		fingerprintPublicKey(publicKey) === context.sender.fingerprint &&
		/^v2:[A-Za-z0-9+/]{86}==$/u.test(envelope.signature) &&
		verifySignature({
			method: METHOD,
			pathWithQuery: PATH,
			bodyBytes: signedMaterial(context, envelope.bytes),
			nonce,
			timestamp: envelope.timestamp,
			signature: envelope.signature,
			publicKey,
			deviceId: context.sender.deviceId,
		})
	);
}

/** Opt-in publisher primitive. The caller must own the transport and await the actual handoff. */
export function publishManagedSnapshot(
	db: Database,
	boundary: ManagedTransferPageBoundary,
	publish: (page: SignedManagedTransferPage) => Promise<void>,
	plan: ManagedSnapshotPagePlan = { nextPageToken: null },
) {
	const { context } = boundary.permission;
	if (
		context.window.kind !== "snapshot" ||
		!validPageToken(context.window.pageToken, context.sender.deviceId) ||
		!validPageToken(plan.nextPageToken, context.sender.deviceId) ||
		!/^[a-f0-9]{32}$/u.test(boundary.requestNonce)
	)
		throw new TransferPausedError(context.scopeId);
	const captured = { ...boundary, permission: { ...boundary.permission } };
	const pagePlan = { ...plan };
	return runWithManagedTransferPermit(
		captured,
		"sender",
		async (context): Promise<ManagedTransferEffectResult<void>> => {
			let page: SignedManagedTransferPage;
			try {
				page = signSnapshotPage(db, context, captured, pagePlan);
			} catch (error) {
				// No transport handoff was attempted.
				return { kind: "no-effect", error };
			}
			await publish(page);
			return { kind: "finished", result: undefined };
		},
	);
}

function signSnapshotPage(
	db: Database,
	context: ManagedTransferContext,
	boundary: ManagedTransferPageBoundary,
	plan: ManagedSnapshotPagePlan,
): SignedManagedTransferPage {
	const page = db.transaction(() => readSnapshotPage(db, context, plan)).deferred();
	const bytes = Buffer.from(JSON.stringify(page));
	const { requestNonce, permission } = boundary;
	if (!validEnvelope(context, bytes, requestNonce)) throw new TransferPausedError(context.scopeId);
	const headers = (permission.sign ?? buildAuthHeaders)(
		{
			method: METHOD,
			url: SIGNING_URL,
			nonce: requestNonce,
			bodyBytes: signedMaterial(context, bytes),
			deviceId: context.sender.deviceId,
			keysDir: permission.keysDir,
		},
		permission.device,
	);
	return {
		bytes,
		timestamp: headers["X-Opencode-Timestamp"],
		signature: headers["X-Opencode-Signature"],
	};
}

function readSnapshotPage(
	db: Database,
	context: ManagedTransferContext,
	plan: ManagedSnapshotPagePlan,
) {
	const { scopeId, groupId, coordinatorId, membershipEpoch, window, sender, receiver } = context;
	const peer = db
		.prepare("SELECT public_key, pinned_fingerprint FROM sync_peers WHERE peer_device_id=?")
		.get(receiver.deviceId) as
		| { public_key: string | null; pinned_fingerprint: string | null }
		| undefined;
	const scope = db
		.prepare(`SELECT 1 FROM replication_scopes WHERE scope_id=? AND group_id=?
	 AND coordinator_id=? AND membership_epoch=? AND authority_type='coordinator' AND status='active'`)
		.get(scopeId, groupId, coordinatorId, membershipEpoch);
	const reset = getSyncResetState(db, scopeId);
	if (
		!scope ||
		!peer?.public_key ||
		peer.pinned_fingerprint !== receiver.fingerprint ||
		fingerprintPublicKey(peer.public_key) !== receiver.fingerprint ||
		snapshotScopeBlocked(db, scopeId, receiver.deviceId) ||
		window.kind !== "snapshot" ||
		reset.snapshot_id !== window.snapshotId
	)
		throw new TransferPausedError(scopeId);
	const result = loadMemorySnapshotPageForPeer(db, {
		sharedOnly: true,
		scopeId,
		localDeviceId: sender.deviceId,
		sourceDeviceId: sender.deviceId,
		peerDeviceId: receiver.deviceId,
		generation: reset.generation,
		snapshotId: reset.snapshot_id,
		baselineCursor: reset.baseline_cursor,
		pageToken: window.pageToken,
		limit: plan.limit,
	});
	if (
		result.hasMore !== (plan.nextPageToken !== null) ||
		result.nextPageToken !== plan.nextPageToken ||
		(result.nextPageToken !== null && result.nextPageToken === window.pageToken) ||
		result.items.some(
			(item) =>
				item.op_type !== "upsert" ||
				item.clock_device_id !== sender.deviceId ||
				getVerifiedMemorySource(db, item.entity_id)?.sourceDeviceId !== sender.deviceId,
		)
	)
		throw new TransferPausedError(scopeId);
	// This primitive does not advance a cursor or replace a receiver snapshot.
	return { items: result.items, nextPageToken: result.nextPageToken };
}
