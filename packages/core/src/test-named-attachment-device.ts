import type { AttachmentKey } from "./coordinator-source-attachment-types.js";
import type { TestNamedAttachmentSelection } from "./coordinator-sync-config.js";
import type { Database } from "./db.js";
import { verifiedLocalKeyId } from "./device-retirement.js";
import { currentPeerPin, directNoiseConnectionFactory } from "./direct-noise-client.js";
import { DIRECT_NOISE_LOGICAL_ORIGIN } from "./direct-noise-upgrade.js";
import {
	readInstalledAttachmentKeys,
	readPreparedLegacyAssignment,
} from "./legacy-source-history-store.js";
import {
	persistPrivateProjectAssignment,
	readPrivateProjectAssignment,
	readPrivateProjectIntent,
} from "./opaque-project-assignment.js";
import { restampCommittedNamedAttachment } from "./project-move-device.js";
import { pullPreparedProjectAssignment } from "./sync-channel-pass.js";
import { buildBaseUrl } from "./sync-http-client.js";
import { recordScopeReassignment } from "./sync-replication.js";

interface DeviceContext {
	db: Database;
	dbPath: string;
	keysDir?: string;
	deviceId: string;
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

async function pullFromInitiator(context: DeviceContext, key: AttachmentKey, peerDeviceId: string) {
	const expectedPin = currentPeerPin(context.db, peerDeviceId);
	if (!expectedPin) return;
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
				await pullPreparedProjectAssignment(
					{
						...context,
						peerDeviceId,
						factory,
						scopeId: key.sourceScopeId,
						logicalOrigin: DIRECT_NOISE_LOGICAL_ORIGIN,
						signal: AbortSignal.timeout(3000),
					},
					key,
				)
			)
				return;
		} catch {
			// Keep the installed pause when the initiating peer is not reachable.
		}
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
		return counts.moved + counts.relabeled;
	} catch (error) {
		if (
			error instanceof Error &&
			(error.message === "named_attachment_unavailable" || error.message === "transfer_paused")
		)
			return 0;
		throw error;
	}
}

/** Device phases only. A persisted name is not evidence that in-flight sends have drained. */
export async function advanceTestNamedAttachmentDevice(
	context: Omit<DeviceContext, "deviceId">,
	selection: TestNamedAttachmentSelection,
) {
	const { db } = context;
	const deviceId = db
		.prepare<[], string>("SELECT device_id FROM sync_device LIMIT 1")
		.pluck()
		.get();
	const result = {
		moved: 0,
		remainingRows: 0,
		waitingForAssignment: 0,
		waitingForVerifiedDrain: 0,
	};
	if (!deviceId) return result;
	for (const sourceScopeId of selection.sourceScopeIds) {
		for (const { key, state } of readInstalledAttachmentKeys(
			db,
			selection.groupId,
			sourceScopeId,
		)) {
			if (state === "committed") {
				result.moved += await moveInstalledAssignment({ ...context, deviceId }, key);
				continue;
			}
			await installPreparedAssignment({ ...context, deviceId }, key);
			if (readPrivateProjectAssignment(db, key)) result.waitingForVerifiedDrain++;
			else result.waitingForAssignment++;
		}
		result.remainingRows +=
			db
				.prepare<[string], number>("SELECT count(*) FROM memory_items WHERE scope_id = ?")
				.pluck()
				.get(sourceScopeId) ?? 0;
	}
	return result;
}
