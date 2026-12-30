import { normalizeCoordinatorAccountLinkOrigin } from "./coordinator-account-link-receiver.js";
import {
	readAccountLinkDevice,
	signAccountLinkRequest,
} from "./coordinator-account-link-signer.js";
import { isAuthControllerId } from "./coordinator-auth-controller.js";
import { ed25519KeyId } from "./coordinator-ed25519-key-id.js";
import { ed25519KeyIdForRevocation } from "./coordinator-ed25519-key-id-compat.js";
import { isRejoinTimestamp } from "./coordinator-rejoin-timestamp.js";
import type { CoordinatorSyncConfig } from "./coordinator-sync-config.js";
import type { DeviceIdentityServiceEvidence } from "./device-identity-inventory.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import { requestJson } from "./sync-http-client.js";

type Options = {
	dbPath: string;
	deviceId: string;
	config: CoordinatorSyncConfig;
	peerIds: ReadonlySet<string>;
	signal?: AbortSignal;
};
type Proof = { fingerprint: string; rejoinedAtMs: number | null };
type ListedDevice = Record<string, unknown> & { device_id: string };
type Discovery = {
	proofs: Map<string, Proof | null>;
	services: DeviceIdentityServiceEvidence[];
};

function emptyDiscovery(): Discovery {
	return { proofs: new Map(), services: [] };
}

function capturedTarget(options: Options) {
	const origin = normalizeCoordinatorAccountLinkOrigin(options.config.syncCoordinatorUrl);
	const groups = [...new Set(options.config.syncCoordinatorGroups)];
	if (!origin || groups.length === 0 || groups.length > 25 || !groups.every(isAuthControllerId))
		return null;
	const device = readAccountLinkDevice(options.dbPath);
	if (device.deviceId !== options.deviceId) return null;
	return { origin, groups, device, keysDir: process.env.CODEMEM_KEYS_DIR?.trim() || undefined };
}

async function readGroup(
	options: Options,
	target: NonNullable<ReturnType<typeof capturedTarget>>,
	group: string,
) {
	const url = new URL("/v1/peers", target.origin);
	url.searchParams.set("group_id", group);
	const headers = signAccountLinkRequest({
		dbPath: options.dbPath,
		keysDir: target.keysDir,
		device: target.device,
		method: "GET",
		url: url.href,
		bodyBytes: Buffer.alloc(0),
	});
	const [status, body] = await requestJson("GET", url.href, {
		headers,
		redirect: "error",
		timeoutS: Math.max(1, options.config.syncCoordinatorTimeoutS),
		maxResponseBytes: 1024 * 1024,
		signal: options.signal,
	});
	if (status !== 200 || !Array.isArray(body?.items)) throw new Error("Discovery unavailable.");
	return body.items as unknown[];
}

async function extractPeerProof(record: Record<string, unknown>): Promise<Proof | null> {
	const { public_key: key, fingerprint, rejoined_at_ms: timestamp } = record;
	if (
		typeof key !== "string" ||
		typeof fingerprint !== "string" ||
		fingerprintPublicKey(key) !== fingerprint ||
		!(await ed25519KeyId(key))
	)
		return null;
	return { fingerprint, rejoinedAtMs: isRejoinTimestamp(timestamp) ? timestamp : null };
}

function listedDevices(rows: unknown[]): ListedDevice[] {
	return rows.filter(
		(row): row is ListedDevice =>
			row !== null &&
			typeof row === "object" &&
			isAuthControllerId((row as Record<string, unknown>).device_id),
	);
}

async function collectProofs(records: ListedDevice[], peerIds: ReadonlySet<string>) {
	const proofs = new Map<string, Proof | null>();
	for (const record of records) {
		if (!peerIds.has(record.device_id)) continue;
		const proof = mergedProof(proofs.get(record.device_id), await extractPeerProof(record));
		proofs.set(record.device_id, proof);
	}
	return proofs;
}

function mergedProof(prior: Proof | null | undefined, proof: Proof | null): Proof | null {
	if (prior === null || !proof || (prior && prior.fingerprint !== proof.fingerprint)) return null;
	if (!prior) return proof;
	return (proof.rejoinedAtMs ?? -1) > (prior.rejoinedAtMs ?? -1) ? proof : prior;
}

async function listedKeyId(record: ListedDevice): Promise<string | null> {
	if (typeof record.public_key !== "string") return null;
	return await ed25519KeyIdForRevocation(record.public_key);
}

function isLabeledService(record: ListedDevice): boolean {
	return record.service_role === "relay_health_probe";
}

/**
 * The devices the coordinator labels as its own services. A device ID or key that any group
 * also lists without the label belongs to a person's device as well, so it isn't a service.
 * Keys are compared by the coordinator's own key ID, because one key can be written in
 * several ways.
 */
async function collectServices(records: ListedDevice[]): Promise<DeviceIdentityServiceEvidence[]> {
	const unlabeled = records.filter((record) => !isLabeledService(record));
	const deviceIds = new Set(unlabeled.map((record) => record.device_id));
	const keyIds = new Set(await Promise.all(unlabeled.map(listedKeyId)));
	const services: DeviceIdentityServiceEvidence[] = [];
	for (const record of records.filter(isLabeledService)) {
		if (deviceIds.has(record.device_id) || keyIds.has(await listedKeyId(record))) continue;
		const proof = await extractPeerProof(record);
		if (!proof) continue;
		services.push({
			deviceId: record.device_id,
			displayName: typeof record.display_name === "string" ? record.display_name : "",
			publicKey: String(record.public_key),
			fingerprint: proof.fingerprint,
		});
	}
	return services;
}

/**
 * Advisory evidence from the coordinator's signed peer listing: rejoin times for the given
 * peers, and the coordinator's own service devices. The key digests are for internal
 * comparison in the Viewer.
 */
export async function readCoordinatorDiscovery(options: Options): Promise<Discovery> {
	try {
		const target = capturedTarget(options);
		if (!target) return emptyDiscovery();
		const rows = (
			await Promise.all(target.groups.map((group) => readGroup(options, target, group)))
		).flat();
		const records = listedDevices(rows);
		const proofs = await collectProofs(records, options.peerIds);
		const services = await collectServices(records);
		const current = readAccountLinkDevice(options.dbPath);
		if (
			options.signal?.aborted ||
			current.deviceId !== target.device.deviceId ||
			current.publicKey !== target.device.publicKey
		)
			return emptyDiscovery();
		return { proofs, services };
	} catch {
		return emptyDiscovery();
	}
}
