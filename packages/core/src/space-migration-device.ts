import type { AttachmentKey } from "./coordinator-source-attachment-types.js";
import type { SpaceMigrationSelection } from "./coordinator-sync-config.js";
import type { Database } from "./db.js";
import { verifiedLocalKeyId } from "./device-retirement.js";
import { currentPeerPin, directNoiseConnectionFactory } from "./direct-noise-client.js";
import { DIRECT_NOISE_LOGICAL_ORIGIN } from "./direct-noise-upgrade.js";
import {
	readInstalledAttachmentKeys,
	readLegacySourceHistoryState,
	readPreparedLegacyAssignment,
} from "./legacy-source-history-store.js";
import {
	persistPrivateProjectAssignment,
	readPrivateProjectAssignment,
	readPrivateProjectIntent,
} from "./opaque-project-assignment.js";
import type { RelayPeerClient } from "./relay-peer-client.js";
import { acknowledgeInstalledProjectAssignment } from "./source-attachment-ack.js";
import { restampCommittedNamedAttachment } from "./space-migration-restamp.js";
import {
	pullPreparedProjectAssignment,
	type ScopedChannelSyncOptions,
} from "./sync-channel-pass.js";
import { buildBaseUrl, type RequestJsonExecutor } from "./sync-http-client.js";
import { recordScopeReassignment } from "./sync-replication.js";

/** The relay channel to one peer for this tick, when relay is configured and reaches it. */
export type RelayAssignmentRoute = (
	db: Database,
	peerDeviceId: string,
) => Promise<{ relay: RelayPeerClient; logicalOrigin: string } | undefined>;

interface DeviceContext {
	db: Database;
	dbPath: string;
	keysDir?: string;
	deviceId: string;
	/** Tests replace the coordinator call for an acknowledgment. */
	ackRequestExecutor?: RequestJsonExecutor;
	/** Reaches the admin device over relay when no direct address answers. */
	relayRoute?: RelayAssignmentRoute;
}

function peerAddresses(db: Database, peer: string): string[] {
	const value = db
		.prepare<[string], string | null>(
			"SELECT addresses_json FROM sync_peers WHERE peer_device_id = ?",
		)
		.pluck()
		.get(peer);
	try {
		const parsed: unknown = JSON.parse(value ?? "[]");
		return Array.isArray(parsed)
			? parsed.filter((address): address is string => typeof address === "string").slice(0, 3)
			: [];
	} catch {
		return [];
	}
}

function pullOverChannel(
	context: DeviceContext,
	key: AttachmentKey,
	peerDeviceId: string,
	channel: Pick<ScopedChannelSyncOptions, "factory" | "logicalOrigin">,
): Promise<boolean> {
	return pullPreparedProjectAssignment(
		{
			...context,
			...channel,
			peerDeviceId,
			scopeId: key.sourceScopeId,
			signal: AbortSignal.timeout(3000),
		},
		key,
	);
}

async function pullDirect(
	context: DeviceContext,
	key: AttachmentKey,
	peerDeviceId: string,
	expectedPin: string,
): Promise<boolean> {
	for (const address of peerAddresses(context.db, peerDeviceId)) {
		try {
			const endpoint = new URL(buildBaseUrl(address));
			if (endpoint.protocol !== "http:" || endpoint.pathname !== "/") continue;
			const factory = directNoiseConnectionFactory({
				...context,
				localDeviceId: context.deviceId,
				peerDeviceId,
				expectedPin,
				host: endpoint.hostname.replace(/^\[|\]$/g, ""),
				port: Number(endpoint.port || 80),
			});
			if (
				await pullOverChannel(context, key, peerDeviceId, {
					factory,
					logicalOrigin: DIRECT_NOISE_LOGICAL_ORIGIN,
				})
			)
				return true;
		} catch {
			// Try the next address, then relay.
		}
	}
	return false;
}

/**
 * Fetches the Project name from the admin device over direct Noise, then over relay. Both are
 * Noise sessions pinned to the admin device's key, so the relay carries only ciphertext.
 */
async function pullFromInitiator(context: DeviceContext, key: AttachmentKey, peerDeviceId: string) {
	const expectedPin = currentPeerPin(context.db, peerDeviceId);
	if (!expectedPin) return;
	if (await pullDirect(context, key, peerDeviceId, expectedPin)) return;
	try {
		const route = await context.relayRoute?.(context.db, peerDeviceId);
		if (!route) return;
		await pullOverChannel(context, key, peerDeviceId, {
			factory: route.relay.factory(peerDeviceId, expectedPin),
			logicalOrigin: route.logicalOrigin,
		});
	} catch {
		// Keep the installed pause when the initiating peer is not reachable.
	}
}

async function installPreparedAssignment(context: DeviceContext, key: AttachmentKey) {
	const { db, deviceId } = context;
	const prepared = readPreparedLegacyAssignment(db, key);
	if (!prepared?.participantDeviceIds.includes(deviceId) || readPrivateProjectAssignment(db, key))
		return;
	if (prepared.initiatorDeviceId !== deviceId) {
		await pullFromInitiator(context, key, prepared.initiatorDeviceId);
		return;
	}
	const intent = readPrivateProjectIntent(db, key);
	const initiatorKeyId = verifiedLocalKeyId(db, deviceId);
	if (intent && initiatorKeyId)
		persistPrivateProjectAssignment(db, key, {
			...prepared,
			initiatorKeyId,
			localDeviceId: deviceId,
			projectName: intent.projectName,
		});
}

async function moveInstalledAssignment(context: DeviceContext, key: AttachmentKey) {
	try {
		const counts = await restampCommittedNamedAttachment(context, key, recordScopeReassignment);
		return { moved: counts.moved + counts.relabeled, repaired: counts.repaired };
	} catch (error) {
		if (
			error instanceof Error &&
			(error.message === "named_attachment_unavailable" || error.message === "transfer_paused")
		)
			return { moved: 0, repaired: 0 };
		throw error;
	}
}

/**
 * A Space move keeps the same audience, so sends already in flight need no drain. Once this
 * device holds the Project name and its own pause for the exact generation, it can
 * acknowledge. Sends of that Space stay refused until the coordinator commits or cancels.
 */
async function acknowledgeSpaceMove(
	context: DeviceContext,
	key: AttachmentKey,
	coordinatorUrl: string,
): Promise<boolean> {
	return acknowledgeInstalledProjectAssignment(context.db, key, {
		coordinatorUrl,
		keysDir: context.keysDir,
		...(context.ackRequestExecutor && { requestExecutor: context.ackRequestExecutor }),
		drainLegacySends: async ({ sourceScopeId, sourceGeneration }) => {
			const state = readLegacySourceHistoryState(context.db, sourceScopeId);
			return state.kind === "prepared" && state.generation === sourceGeneration;
		},
	});
}

async function advancePreparedAssignment(
	context: DeviceContext,
	key: AttachmentKey,
	selection: SpaceMigrationSelection,
): Promise<"waitingForAssignment" | "waitingForVerifiedDrain" | "acknowledged"> {
	await installPreparedAssignment(context, key);
	if (!readPrivateProjectAssignment(context.db, key)) return "waitingForAssignment";
	if (!selection.spaceMigration) return "waitingForVerifiedDrain";
	const acknowledged = await acknowledgeSpaceMove(context, key, selection.coordinatorUrl);
	// A refused ACK retries on the next tick while the attempt is still prepared.
	return acknowledged ? "acknowledged" : "waitingForVerifiedDrain";
}

/** Device phases only. A test fixture acknowledges explicitly. A Space migration does it here. */
export async function advanceSpaceMigrationDevice(
	context: Omit<DeviceContext, "deviceId">,
	selection: SpaceMigrationSelection,
) {
	const { db } = context;
	const deviceId = db
		.prepare<[], string>("SELECT device_id FROM sync_device LIMIT 1")
		.pluck()
		.get();
	const result = {
		moved: 0,
		repaired: 0,
		remainingRows: 0,
		waitingForAssignment: 0,
		waitingForVerifiedDrain: 0,
		acknowledged: 0,
	};
	if (!deviceId) return result;
	for (const sourceScopeId of selection.sourceScopeIds) {
		for (const { key, state } of readInstalledAttachmentKeys(
			db,
			selection.groupId,
			sourceScopeId,
		)) {
			if (state === "committed") {
				const counts = await moveInstalledAssignment({ ...context, deviceId }, key);
				result.moved += counts.moved;
				result.repaired += counts.repaired;
				continue;
			}
			result[await advancePreparedAssignment({ ...context, deviceId }, key, selection)]++;
		}
		result.remainingRows +=
			db
				.prepare<[string], number>("SELECT count(*) FROM memory_items WHERE scope_id = ?")
				.pluck()
				.get(sourceScopeId) ?? 0;
	}
	return result;
}
