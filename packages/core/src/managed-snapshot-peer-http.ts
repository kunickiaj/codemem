import type { Database } from "./db.js";
import type { DirectNoiseEndpoint } from "./direct-noise-client.js";
import {
	admitManagedPeerRequest,
	type ManagedPeerDispatch,
	type ManagedPeerLocalBoundary,
	managedPeerPageResponse,
	readManagedPeerPage,
} from "./managed-peer-page.js";
import { type ManagedSnapshotPagePlan, publishManagedSnapshot } from "./managed-snapshot-page.js";
import { applyManagedSnapshotWithPermit } from "./managed-snapshot-receiver.js";
import {
	type ManagedTransferContext,
	managedTransferRequestBody,
} from "./managed-transfer-permission-contract.js";
import { readPairingInstanceId } from "./pairing-instance.js";
import { TransferPausedError } from "./transfer-paused.js";

const snapshotRequest = {
	target: managedSnapshotTarget,
	nonceHeader: "x-codemem-managed-snapshot-nonce",
};
export const MANAGED_SNAPSHOT_PATH = "/v1/managed-snapshot";
export type ManagedSnapshotLocalBoundary = ManagedPeerLocalBoundary & {
	readonly snapshotPage: ManagedSnapshotPagePlan;
};

export function managedSnapshotTarget(context: Pick<ManagedTransferContext, "scopeId" | "window">) {
	if (context.window.kind !== "snapshot") throw new TransferPausedError(context.scopeId);
	const query = new URLSearchParams({
		scope_id: context.scopeId,
		snapshot_id: context.window.snapshotId,
	});
	if (context.window.pageToken !== null) query.set("page_token", context.window.pageToken);
	return `${MANAGED_SNAPSHOT_PATH}?${query}`;
}

export { managedPeerRequestBytes as managedSnapshotRequestBytes } from "./managed-peer-page.js";

/** Publish only an exact local plan, with no peer-supplied permit context. */
export function managedSnapshotPublisher(
	db: Database,
	boundary: ManagedSnapshotLocalBoundary,
): ManagedPeerDispatch {
	return async (request, publish) => {
		const plan = { ...boundary.snapshotPage };
		const admitted = await admitManagedPeerRequest(request, boundary, snapshotRequest);
		await publishManagedSnapshot(
			db,
			admitted,
			(page) => publish(managedPeerPageResponse(page)),
			plan,
		);
	};
}

async function pullSnapshotPage(
	endpoint: DirectNoiseEndpoint,
	boundary: ManagedSnapshotLocalBoundary,
	pairingInstanceId: string | null,
	scanner?: Parameters<typeof applyManagedSnapshotWithPermit>[3],
) {
	const { page, admitted } = await readManagedPeerPage(endpoint, boundary, snapshotRequest);
	return applyManagedSnapshotWithPermit(
		endpoint.db,
		page,
		admitted,
		scanner,
		boundary.snapshotPage.nextPageToken,
		pairingInstanceId,
	);
}

function snapshotIdentity(context: ManagedTransferContext): string {
	if (context.window.kind !== "snapshot") throw new TransferPausedError(context.scopeId);
	return managedTransferRequestBody(
		{
			...context,
			requestHash: "0".repeat(64),
			window: { ...context.window, pageToken: null },
		},
		"receiver",
	);
}

function validateSnapshotSequence(pages: readonly ManagedSnapshotLocalBoundary[]) {
	const first = pages[0]?.permission.context;
	if (!first) throw new TransferPausedError("unknown");
	const identity = snapshotIdentity(first);
	let expected: string | null = null;
	const seen = new Set<string | null>();
	for (const [
		index,
		{
			permission: { context },
			snapshotPage,
			enabled,
		},
	] of pages.entries()) {
		const next = snapshotPage.nextPageToken;
		if (
			enabled !== true ||
			context.window.kind !== "snapshot" ||
			snapshotIdentity(context) !== identity ||
			context.window.pageToken !== expected ||
			seen.has(expected) ||
			(next === null) !== (index === pages.length - 1)
		)
			throw new TransferPausedError(first.scopeId);
		seen.add(expected);
		expected = next;
	}
}

/** Pull only locally planned pages. Earlier pages are additive; no cursor is advanced. */
export async function pullManagedDirectSnapshotSequence(
	endpoint: DirectNoiseEndpoint,
	pages: readonly ManagedSnapshotLocalBoundary[],
	scanner?: Parameters<typeof applyManagedSnapshotWithPermit>[3],
) {
	const captured = pages.map((page) => ({
		...page,
		snapshotPage: { ...page.snapshotPage },
		permission: { ...page.permission, context: structuredClone(page.permission.context) },
	}));
	validateSnapshotSequence(captured);
	const pairingInstanceId = readPairingInstanceId(endpoint.db, endpoint.peerDeviceId);
	const results = [];
	for (const boundary of captured) {
		const result = await pullSnapshotPage(endpoint, boundary, pairingInstanceId, scanner);
		if (!result.permitCompleted) throw new TransferPausedError(boundary.permission.context.scopeId);
		results.push(result.result);
	}
	return results;
}
