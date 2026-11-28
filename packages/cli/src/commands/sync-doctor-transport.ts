import {
	type Database,
	httpsAddressMessage,
	legacyPlaintextAllowed,
	noiseRequiredHttpsMessage,
	peerAddressPath,
	peerAddressPathMessage,
	peerTransportBlocker,
	readPeerTransportPolicy,
} from "@codemem/core";

interface PeerRow {
	peer_device_id: string;
	name: string | null;
	addresses_json: string | null;
}

function savedAddresses(row: PeerRow): string[] {
	try {
		const parsed = JSON.parse(row.addresses_json ?? "[]") as unknown;
		return Array.isArray(parsed) ? parsed.filter((item) => typeof item === "string") : [];
	} catch {
		return [];
	}
}

/**
 * Why direct sync won't use an https:// address, or null when it will. A peer
 * that uses encrypted direct sync is never synced there, even with the
 * fallback on. Any other peer is synced there only with the fallback on.
 */
function httpsAddressIssue(address: string, noiseRequired: boolean, allowLegacy: boolean) {
	if (!address.startsWith("https://")) return null;
	if (noiseRequired) return noiseRequiredHttpsMessage(address);
	return allowLegacy ? null : httpsAddressMessage(address);
}

function peerIssues(db: Database, row: PeerRow, allowLegacy: boolean): string[] {
	const label = row.name || row.peer_device_id;
	const issues: string[] = [];
	const policy = readPeerTransportPolicy(db, row.peer_device_id);
	if (peerTransportBlocker(db, row.peer_device_id))
		issues.push(
			`peer ${label} has no saved public key. Import its pairing payload again with \`codemem sync pair --accept-file\`.`,
		);
	for (const address of savedAddresses(row)) {
		const issue = peerAddressPath(address)
			? peerAddressPathMessage(address)
			: httpsAddressIssue(address, policy === "noise_required", allowLegacy);
		if (issue) issues.push(`peer ${label}: ${issue}`);
	}
	if (!allowLegacy && policy === "legacy_plaintext")
		issues.push(
			`peer ${label} hasn't synced over an encrypted connection yet. If it runs an older codemem, update it. Until then, it can sync only through a relay.`,
		);
	return issues;
}

/**
 * Peers direct sync can't reach as saved, and what to do about each. `config`
 * is the config sync doctor loaded, so --config decides the fallback setting.
 */
export function directSyncPeerIssues(db: Database, config: Record<string, unknown>): string[] {
	const rows = db
		.prepare("SELECT peer_device_id, name, addresses_json FROM sync_peers ORDER BY peer_device_id")
		.all() as PeerRow[];
	const allowLegacy = legacyPlaintextAllowed(config);
	return rows.flatMap((row) => peerIssues(db, row, allowLegacy));
}
