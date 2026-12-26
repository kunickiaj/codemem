import {
	isIncomplete,
	type MemoryStore,
	readUnappliedChanges,
	unappliedLines,
} from "@codemem/core";

/**
 * Adds to each peer what it sent that this device did not apply, as this device may see it now.
 * Returns what that means for sync as a whole.
 */
export function addUnappliedChanges(
	store: MemoryStore,
	peers: Record<string, unknown>[],
): { incomplete: boolean; note?: string } {
	const report = readUnappliedChanges(store.db, {
		visibleScopeIds: () => store.visibleScopeIds(),
	});
	const ofPeer = (devices: typeof report.devices, peer: Record<string, unknown>) =>
		devices.find((device) => device.peer_device_id === peer.peer_device_id);
	for (const peer of peers) {
		const current = ofPeer(report.devices, peer);
		if (current) peer.unapplied = current;
		const earlier = ofPeer(report.earlier, peer);
		if (earlier) peer.unapplied_earlier = `From an earlier pairing: ${earlier.message}`;
	}
	const { hidden, more } = report;
	const note = unappliedLines({ devices: [], earlier: [], hidden, more }).join(" ");
	return {
		incomplete: isIncomplete(report),
		...(note ? { note: `Sync is incomplete. ${note}` } : {}),
	};
}
