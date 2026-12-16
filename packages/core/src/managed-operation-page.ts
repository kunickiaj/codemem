import { createHash } from "node:crypto";
import type {
	ManagedTransferPageBoundary,
	SignedManagedTransferPage,
} from "./managed-transfer-boundary.js";
import {
	type ManagedTransferContext,
	managedTransferRequestBody,
} from "./managed-transfer-permission-contract.js";
import { buildAuthHeaders, verifySignature } from "./sync-auth.js";
import { extractReplicationOps, SYNC_PAGE_MAX_BYTES } from "./sync-replication.js";
import { TransferPausedError } from "./transitioned-transfer-window.js";

// Separate signature domain from requests, including signed GET /v1/ops.
const METHOD = "CODEMEM-MANAGED-OPERATION-PAGE";
const PATH = "/v1/managed-operation-page";
const SIGNING_URL = `https://managed-operation-page.invalid${PATH}`;

function signedMaterial(context: ManagedTransferContext, bytes: Uint8Array): Buffer {
	return Buffer.from(
		JSON.stringify([
			managedTransferRequestBody(context, "receiver"),
			createHash("sha256").update(bytes).digest("hex"),
		]),
	);
}

function validEnvelope(bytes: Uint8Array, nonce: string): boolean {
	return (
		bytes.byteLength > 0 && bytes.byteLength <= SYNC_PAGE_MAX_BYTES && /^[a-f0-9]{32}$/u.test(nonce)
	);
}

export function signManagedOperationPage(
	context: ManagedTransferContext,
	page: { ops: ReturnType<typeof extractReplicationOps>; next_cursor: string },
	boundary: ManagedTransferPageBoundary,
): SignedManagedTransferPage {
	const { requestNonce, permission } = boundary;
	const bytes = Buffer.from(JSON.stringify(page));
	if (!validEnvelope(bytes, requestNonce)) throw new TransferPausedError(context.scopeId);
	const headers = (permission.sign ?? buildAuthHeaders)(
		{
			method: METHOD,
			url: SIGNING_URL,
			bodyBytes: signedMaterial(context, bytes),
			nonce: requestNonce,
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

/** Verify first, then parse exactly the verified bytes. Do not accept a separate decoded page. */
export function verifyManagedOperationPage(
	context: ManagedTransferContext,
	envelope: SignedManagedTransferPage,
	nonce: string,
	publicKey: string,
) {
	const { bytes, timestamp, signature } = envelope;
	if (!validEnvelope(bytes, nonce) || !/^v2:[A-Za-z0-9+/]{86}==$/u.test(signature)) return null;
	if (
		!verifySignature({
			method: METHOD,
			pathWithQuery: PATH,
			bodyBytes: signedMaterial(context, bytes),
			nonce,
			timestamp,
			signature,
			publicKey,
			deviceId: context.sender.deviceId,
		})
	)
		return null;
	try {
		const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
		const ops = extractReplicationOps(value);
		if (
			context.window.kind !== "operations" ||
			value?.next_cursor !== context.window.throughCursor ||
			!ops.length ||
			ops.length !== value.ops.length ||
			!Buffer.from(bytes).equals(
				Buffer.from(JSON.stringify({ ops, next_cursor: value.next_cursor })),
			)
		)
			return null;
		return ops;
	} catch {
		return null;
	}
}
