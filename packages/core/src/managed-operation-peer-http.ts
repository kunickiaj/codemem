import type { Database } from "./db.js";
import type { DirectNoiseEndpoint } from "./direct-noise-client.js";
import {
	applyManagedOperationsWithPermit,
	publishManagedOperations,
} from "./managed-incremental-transfer.js";
import {
	admitManagedPeerRequest,
	type ManagedPeerDispatch,
	type ManagedPeerLocalBoundary,
	managedPeerPageResponse,
	readManagedPeerPage,
} from "./managed-peer-page.js";
import type { ManagedTransferContext } from "./managed-transfer-permission-contract.js";
import { readPairingInstanceId } from "./pairing-instance.js";
import { TransferPausedError } from "./transfer-paused.js";

export const MANAGED_OPERATION_PATH = "/v1/managed-operations";
const operationRequest = {
	target: managedOperationTarget,
	nonceHeader: "x-codemem-managed-operation-nonce",
};

export interface ManagedOperationPublisherPlan {
	readonly read: Parameters<typeof publishManagedOperations>[1];
	readonly boundary: ManagedPeerLocalBoundary;
}

export function managedOperationTarget(
	context: Pick<ManagedTransferContext, "scopeId" | "window">,
) {
	if (context.window.kind !== "operations") throw new TransferPausedError(context.scopeId);
	const query = new URLSearchParams({
		scope_id: context.scopeId,
		through: context.window.throughCursor,
	});
	if (context.window.afterCursor !== null) query.set("after", context.window.afterCursor);
	return `${MANAGED_OPERATION_PATH}?${query}`;
}

export function managedOperationPublisher(
	db: Database,
	plan: ManagedOperationPublisherPlan,
): ManagedPeerDispatch {
	return async (request, publish) => {
		const read = { ...plan.read };
		const boundary = await admitManagedPeerRequest(request, plan.boundary, operationRequest);
		await publishManagedOperations(db, read, boundary, (result) => {
			if (result.reset_required) return publish({ status: 409, bodyBytes: new Uint8Array() });
			return publish(managedPeerPageResponse(result.page));
		});
	};
}

/** Fetch one exact operations window. Durable cursor finalization is opt-in. */
export async function pullManagedDirectOperations(
	endpoint: DirectNoiseEndpoint,
	boundary: ManagedPeerLocalBoundary,
	scanner?: Parameters<typeof applyManagedOperationsWithPermit>[1]["scanner"],
	options?: { finalizeCursor?: true },
) {
	const pairingInstanceId = readPairingInstanceId(endpoint.db, endpoint.peerDeviceId);
	if (options?.finalizeCursor && !pairingInstanceId)
		throw new TransferPausedError(boundary.permission.context.scopeId);
	const { page, admitted } = await readManagedPeerPage(endpoint, boundary, operationRequest);
	return applyManagedOperationsWithPermit(
		endpoint.db,
		{
			page,
			localDeviceId: endpoint.localDeviceId,
			peerDeviceId: endpoint.peerDeviceId,
			pairingInstanceId,
			scanner,
			...(options?.finalizeCursor && pairingInstanceId
				? { finalizeCursor: { pairingInstanceId } }
				: {}),
		},
		admitted,
	);
}
