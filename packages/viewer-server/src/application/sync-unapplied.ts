import {
	canChooseOneOf,
	isIncomplete,
	isWaiting,
	type MemoryStore,
	readUnappliedChanges,
	readWaitingChanges,
	unappliedLines,
	waitingLines,
} from "@codemem/core";

/**
 * Adds to each peer what it sent that this device did not apply, or can't apply yet, as this
 * device may see it now. Returns what that means for sync as a whole.
 */
export function addUnappliedChanges(
	store: MemoryStore,
	peers: Record<string, unknown>[],
): { incomplete: boolean; note?: string } {
	const access = { visibleScopeIds: () => store.visibleScopeIds() };
	const report = readUnappliedChanges(store.db, access);
	const waiting = readWaitingChanges(store.db, {
		...access,
		deviceId: store.deviceId,
		titleOf: (memoryId) => store.get(memoryId)?.title ?? null,
		canChoose: (copyIds) => canChooseOneOf(store, copyIds),
	});
	const ofPeer = <T extends { peer_device_id: string }>(
		devices: T[],
		peer: Record<string, unknown>,
	) => devices.find((device) => device.peer_device_id === peer.peer_device_id);
	for (const peer of peers) {
		const current = ofPeer(report.devices, peer);
		if (current) peer.unapplied = current;
		const earlier = ofPeer(report.earlier, peer);
		if (earlier) peer.unapplied_earlier = `From an earlier pairing: ${earlier.message}`;
		const waits = ofPeer(waiting.devices, peer);
		if (waits) peer.waiting = waits;
	}
	const { hidden, more } = report;
	const note = [
		...waitingLines({ devices: [], hidden: waiting.hidden }),
		...unappliedLines({ devices: [], earlier: [], hidden, more }),
	].join(" ");
	return {
		incomplete: isIncomplete(report) || isWaiting(waiting),
		...(note ? { note: `Sync is incomplete. ${note}` } : {}),
	};
}
