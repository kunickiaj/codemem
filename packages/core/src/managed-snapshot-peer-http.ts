import { randomBytes } from "node:crypto";
import { ed25519KeyId } from "./coordinator-ed25519-key-id.js";
import type { Database } from "./db.js";
import { type DirectNoiseEndpoint, directNoiseConnectionFactory } from "./direct-noise-client.js";
import { DIRECT_NOISE_LOGICAL_ORIGIN } from "./direct-noise-upgrade.js";
import { type ManagedSnapshotPagePlan, publishManagedSnapshot } from "./managed-snapshot-page.js";
import { applyManagedSnapshotWithPermit } from "./managed-snapshot-receiver.js";
import type { ManagedTransferPageBoundary } from "./managed-transfer-boundary.js";
import {
	type ManagedTransferContext,
	managedTransferRequestBody,
} from "./managed-transfer-permission-contract.js";
import { createPeerHttpExecutor } from "./peer-http-client.js";
import type { PeerHttpServerOptions } from "./peer-http-server.js";
import { readAuthenticatedRelayNoisePeerPin } from "./relay-noise.js";
import { SYNC_PAGE_MAX_BYTES } from "./sync-replication.js";
import { TransferPausedError } from "./transitioned-transfer-window.js";

const NONCE_HEADER = "x-codemem-managed-snapshot-nonce";
const MAX_WIRE_BYTES = Math.ceil(SYNC_PAGE_MAX_BYTES / 3) * 4 + 512;
export const MANAGED_SNAPSHOT_PATH = "/v1/managed-snapshot";
export type ManagedSnapshotLocalBoundary = Omit<
	ManagedTransferPageBoundary,
	"requestNonce" | "requestBytes"
> & {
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

export function managedSnapshotRequestBytes(target: string): Buffer {
	return Buffer.from(`GET ${target}`);
}

type OwnedDispatch = NonNullable<PeerHttpServerOptions["ownedDispatch"]>;

/** Publish only an exact local plan, with no peer-supplied permit context. */
export function managedSnapshotPublisher(
	db: Database,
	boundary: ManagedSnapshotLocalBoundary,
): OwnedDispatch {
	return async (request, publish) => {
		const context = structuredClone(boundary.permission.context);
		const plan = { ...boundary.snapshotPage };
		const nonce = request.headers[NONCE_HEADER];
		if (
			boundary.enabled !== true ||
			request.method !== "GET" ||
			request.bodyBytes.length !== 0 ||
			request.target !== managedSnapshotTarget(context) ||
			typeof nonce !== "string" ||
			!/^[a-f0-9]{32}$/u.test(nonce) ||
			(await ed25519KeyId(request.peerPin)) !== context.receiver.keyId
		)
			throw new TransferPausedError(context.scopeId);

		const { signal } = boundary.permission;
		const admitted = {
			enabled: true as const,
			requestNonce: nonce,
			requestBytes: managedSnapshotRequestBytes(request.target),
			permission: {
				...boundary.permission,
				context,
				signal: signal ? AbortSignal.any([signal, request.signal]) : request.signal,
			},
		};
		await publishManagedSnapshot(
			db,
			admitted,
			({ bytes, timestamp, signature }) =>
				publish({
					status: 200,
					headers: { "content-type": "application/json", "cache-control": "no-store" },
					bodyBytes: Buffer.from(
						JSON.stringify({ page: Buffer.from(bytes).toString("base64"), timestamp, signature }),
					),
				}),
			plan,
		);
	};
}

function decodeEnvelope(value: Record<string, unknown> | null) {
	if (
		!value ||
		typeof value.page !== "string" ||
		typeof value.timestamp !== "string" ||
		typeof value.signature !== "string" ||
		value.page.length > MAX_WIRE_BYTES
	)
		return null;
	const bytes = Buffer.from(value.page, "base64");
	if (bytes.length > SYNC_PAGE_MAX_BYTES || bytes.toString("base64") !== value.page) return null;
	return { bytes, timestamp: value.timestamp, signature: value.signature };
}

async function pullSnapshotPage(
	endpoint: DirectNoiseEndpoint,
	boundary: ManagedSnapshotLocalBoundary,
	scanner?: Parameters<typeof applyManagedSnapshotWithPermit>[3],
) {
	const context = boundary.permission.context;
	const { sender, receiver, scopeId } = context;
	if (receiver.deviceId !== endpoint.localDeviceId || sender.deviceId !== endpoint.peerDeviceId)
		throw new TransferPausedError(scopeId);
	const target = managedSnapshotTarget(context);
	const requestNonce = randomBytes(16).toString("hex");
	const factory = directNoiseConnectionFactory(endpoint);
	const execute = createPeerHttpExecutor({
		factory: {
			async open(limits) {
				const connection = await factory.open(limits);
				const key = readAuthenticatedRelayNoisePeerPin(connection.duplex);
				if (key && (await ed25519KeyId(key)) === sender.keyId) return connection;
				const error = new TransferPausedError(scopeId);
				await connection.dispose(error);
				throw error;
			},
		},
	});
	const [status, reply] = await execute("GET", new URL(target, DIRECT_NOISE_LOGICAL_ORIGIN).href, {
		headers: { [NONCE_HEADER]: requestNonce },
		maxResponseBytes: MAX_WIRE_BYTES,
		signal: boundary.permission.signal,
	});
	const page = status === 200 && decodeEnvelope(reply);
	if (!page) throw new TransferPausedError(scopeId);
	return applyManagedSnapshotWithPermit(
		endpoint.db,
		page,
		{
			...boundary,
			requestNonce,
			requestBytes: managedSnapshotRequestBytes(target),
		},
		scanner,
		boundary.snapshotPage.nextPageToken,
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
	const results = [];
	for (const boundary of captured) {
		const result = await pullSnapshotPage(endpoint, boundary, scanner);
		if (!result.permitCompleted) throw new TransferPausedError(boundary.permission.context.scopeId);
		results.push(result.result);
	}
	return results;
}
