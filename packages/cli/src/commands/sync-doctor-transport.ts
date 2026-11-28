import {
	type Database,
	httpsAddressMessage,
	legacyPlaintextAllowed,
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

function peerIssues(db: Database, row: PeerRow, allowLegacy: boolean): string[] {
	const label = row.name || row.peer_device_id;
	const issues: string[] = [];
	if (peerTransportBlocker(db, row.peer_device_id))
		issues.push(
			`peer ${label} has no saved public key. Import its pairing payload again with \`codemem sync pair --accept-file\`.`,
		);
	for (const address of savedAddresses(row)) {
		if (peerAddressPath(address)) issues.push(`peer ${label}: ${peerAddressPathMessage(address)}`);
		// Sync to an https:// address isn't Noise, so it runs only with the fallback on.
		else if (!allowLegacy && address.startsWith("https://"))
			issues.push(`peer ${label}: ${httpsAddressMessage(address)}`);
	}
	if (!allowLegacy && readPeerTransportPolicy(db, row.peer_device_id) === "legacy_plaintext")
		issues.push(
			`peer ${label} hasn't synced over an encrypted connection yet. If it runs an older codemem, update it. Until then, it can sync only through a relay.`,
		);
	return issues;
}

/** Peers direct sync can't reach as saved, and what to do about each. */
export function directSyncPeerIssues(db: Database): string[] {
	const rows = db
		.prepare("SELECT peer_device_id, name, addresses_json FROM sync_peers ORDER BY peer_device_id")
		.all() as PeerRow[];
	const allowLegacy = legacyPlaintextAllowed();
	return rows.flatMap((row) => peerIssues(db, row, allowLegacy));
}
