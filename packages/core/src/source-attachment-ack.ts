import type { AttachmentKey } from "./coordinator-source-attachment-types.js";
import type { Database } from "./db.js";
import { verifiedLocalKeyId } from "./device-retirement.js";
import { readPreparedLegacyAssignment } from "./legacy-source-history-store.js";
import { readPrivateProjectAssignment } from "./opaque-project-assignment.js";
import { tableExists } from "./schema-lookups.js";
import {
	SOURCE_ATTACHMENT_ACK_PATH,
	sourceAttachmentAckFields,
} from "./source-attachment-ack-wire.js";
import { buildAuthHeaders } from "./sync-auth.js";
import { type RequestJsonExecutor, requestJson } from "./sync-http-client.js";

interface AckOptions {
	coordinatorUrl: string;
	keysDir?: string;
	requestExecutor?: RequestJsonExecutor;
	/** The caller must keep all new legacy sends fenced and drain sends admitted before this pause. */
	drainLegacySends(pause: { sourceScopeId: string; sourceGeneration: number }): Promise<boolean>;
}

function ackCandidate(db: Database, key: AttachmentKey) {
	const prepared = readPreparedLegacyAssignment(db, key);
	if (!prepared || !readPrivateProjectAssignment(db, key) || !tableExists(db, "sync_device"))
		return null;
	const identity = db
		.prepare<[], { deviceId: string; publicKey: string; fingerprint: string }>(
			"SELECT device_id AS deviceId, public_key AS publicKey, fingerprint FROM sync_device LIMIT 1",
		)
		.get();
	if (!identity || !prepared.participantDeviceIds.includes(identity.deviceId)) return null;
	const keyId = verifiedLocalKeyId(db, identity.deviceId);
	return keyId ? { identity, keyId, sourceGeneration: prepared.sourceGeneration } : null;
}

function remainsAckCandidate(
	db: Database,
	key: AttachmentKey,
	expected: NonNullable<ReturnType<typeof ackCandidate>>,
) {
	const current = ackCandidate(db, key);
	return (
		current?.identity.deviceId === expected.identity.deviceId &&
		current.keyId === expected.keyId &&
		current.sourceGeneration === expected.sourceGeneration
	);
}

function ackUrl(value: string): string {
	const url = new URL(value);
	if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash)
		throw new Error("source_ack_requires_https");
	url.pathname = `${url.pathname.replace(/\/$/u, "")}${SOURCE_ATTACHMENT_ACK_PATH}`;
	return url.href;
}

/** Explicit coordinator call. The only name-bearing state is read in local SQLite. */
export async function acknowledgeInstalledProjectAssignment(
	db: Database,
	key: AttachmentKey,
	options: AckOptions,
): Promise<boolean> {
	try {
		// A nested SQLite transaction only releases a savepoint. The candidate must be committed.
		if (db.inTransaction) return false;
		const url = ackUrl(options.coordinatorUrl);
		const expected = db.transaction(() => ackCandidate(db, key))();
		if (
			!expected ||
			!(await options.drainLegacySends({
				sourceScopeId: key.sourceScopeId,
				sourceGeneration: expected.sourceGeneration,
			}))
		)
			return false;
		const bodyBytes = Buffer.from(
			JSON.stringify(sourceAttachmentAckFields(key, expected.sourceGeneration)),
		);
		if (db.inTransaction) return false;
		const headers = db.transaction(() => {
			if (!remainsAckCandidate(db, key, expected)) return null;
			return buildAuthHeaders(
				{
					deviceId: expected.identity.deviceId,
					method: "POST",
					url,
					bodyBytes,
					keysDir: options.keysDir,
				},
				expected.identity,
			);
		})();
		if (!headers) return false;
		const [status, response] = await (options.requestExecutor ?? requestJson)("POST", url, {
			headers: { ...headers, "Content-Type": "application/json" },
			bodyBytes,
			redirect: "error",
			maxResponseBytes: 4096,
		});
		return (
			status === 200 &&
			response?.kind === "acknowledged" &&
			response.request_nonce === headers["X-Opencode-Nonce"] &&
			db.transaction(() => remainsAckCandidate(db, key, expected))()
		);
	} catch {
		return false;
	}
}
