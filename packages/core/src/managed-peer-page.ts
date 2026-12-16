import { randomBytes } from "node:crypto";
import { ed25519KeyId } from "./coordinator-ed25519-key-id.js";
import { type DirectNoiseEndpoint, directNoiseConnectionFactory } from "./direct-noise-client.js";
import { DIRECT_NOISE_LOGICAL_ORIGIN } from "./direct-noise-upgrade.js";
import type {
	ManagedTransferPageBoundary,
	SignedManagedTransferPage,
} from "./managed-transfer-boundary.js";
import {
	decodeManagedTransferEnvelope,
	MANAGED_TRANSFER_MAX_WIRE_BYTES,
} from "./managed-transfer-envelope.js";
import type { ManagedTransferContext } from "./managed-transfer-permission-contract.js";
import { createPeerHttpExecutor } from "./peer-http-client.js";
import type { PeerHttpServerOptions } from "./peer-http-server.js";
import { readAuthenticatedRelayNoisePeerPin } from "./relay-noise.js";
import { TransferPausedError } from "./transitioned-transfer-window.js";

export type ManagedPeerLocalBoundary = Omit<
	ManagedTransferPageBoundary,
	"requestNonce" | "requestBytes"
>;
export type ManagedPeerDispatch = NonNullable<PeerHttpServerOptions["ownedDispatch"]>;

type PageRequest = {
	target(context: ManagedTransferContext): string;
	nonceHeader: string;
};

export function managedPeerRequestBytes(target: string): Buffer {
	return Buffer.from(`GET ${target}`);
}

export async function admitManagedPeerRequest(
	request: Parameters<ManagedPeerDispatch>[0],
	boundary: ManagedPeerLocalBoundary,
	page: PageRequest,
): Promise<ManagedTransferPageBoundary> {
	const context = structuredClone(boundary.permission.context);
	const nonce = request.headers[page.nonceHeader];
	if (
		boundary.enabled !== true ||
		request.method !== "GET" ||
		request.bodyBytes.length !== 0 ||
		request.target !== page.target(context) ||
		typeof nonce !== "string" ||
		!/^[a-f0-9]{32}$/u.test(nonce) ||
		(await ed25519KeyId(request.peerPin)) !== context.receiver.keyId
	)
		throw new TransferPausedError(context.scopeId);
	const { signal } = boundary.permission;
	return {
		enabled: true,
		requestNonce: nonce,
		requestBytes: managedPeerRequestBytes(request.target),
		permission: {
			...boundary.permission,
			context,
			signal: signal ? AbortSignal.any([signal, request.signal]) : request.signal,
		},
	};
}

export function managedPeerPageResponse({
	bytes,
	timestamp,
	signature,
}: SignedManagedTransferPage) {
	return {
		status: 200,
		headers: { "content-type": "application/json", "cache-control": "no-store" },
		bodyBytes: Buffer.from(
			JSON.stringify({ page: Buffer.from(bytes).toString("base64"), timestamp, signature }),
		),
	};
}

/** Only the authenticated Noise connection may supply the signed page. */
export async function readManagedPeerPage(
	endpoint: DirectNoiseEndpoint,
	boundary: ManagedPeerLocalBoundary,
	request: PageRequest,
) {
	const context = structuredClone(boundary.permission.context);
	const { sender, receiver, scopeId } = context;
	if (
		boundary.enabled !== true ||
		receiver.deviceId !== endpoint.localDeviceId ||
		sender.deviceId !== endpoint.peerDeviceId
	)
		throw new TransferPausedError(scopeId);
	const target = request.target(context);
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
		headers: { [request.nonceHeader]: requestNonce },
		maxResponseBytes: MANAGED_TRANSFER_MAX_WIRE_BYTES,
		signal: boundary.permission.signal,
	});
	const page = status === 200 && decodeManagedTransferEnvelope(reply);
	if (!page) throw new TransferPausedError(scopeId);
	const admitted: ManagedTransferPageBoundary = {
		...boundary,
		requestNonce,
		requestBytes: managedPeerRequestBytes(target),
		permission: { ...boundary.permission, context },
	};
	return { page, admitted };
}
