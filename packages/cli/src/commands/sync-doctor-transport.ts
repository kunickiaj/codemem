import {
	type Database,
	httpsAddressMessage,
	noiseRequiredHttpsMessage,
	outdatedPeerMessage,
	outdatedPeers,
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

/** Why direct sync won't use an https:// address, or null for any other address. */
function httpsAddressIssue(address: string, noiseRequired: boolean) {
	if (!address.startsWith("https://")) return null;
	return noiseRequired ? noiseRequiredHttpsMessage(address) : httpsAddressMessage(address);
}

function peerIssues(db: Database, row: PeerRow): string[] {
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
			: httpsAddressIssue(address, policy === "noise_required");
		if (issue) issues.push(`peer ${label}: ${issue}`);
	}
	if (policy === "legacy_plaintext")
		issues.push(
			`peer ${label} hasn't synced over an encrypted connection yet. Check that both devices run the latest codemem, then try \`codemem sync once\`.`,
		);
	return issues;
}

/** Peers direct sync can't reach as saved, and what to do about each. */
export function directSyncPeerIssues(db: Database): string[] {
	const rows = db
		.prepare("SELECT peer_device_id, name, addresses_json FROM sync_peers ORDER BY peer_device_id")
		.all() as PeerRow[];
	const outdated = outdatedPeers(db).map((peer) => `peer ${outdatedPeerMessage(peer.label)}`);
	return [...outdated, ...rows.flatMap((row) => peerIssues(db, row))];
}
