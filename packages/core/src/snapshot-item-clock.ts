import type { SyncMemorySnapshotItem } from "./types.js";

export type SnapshotItemClock = [revision: number, time: string, writer: string];

/**
 * The revision, time and writer of a snapshot item, or null when one of them can't order versions.
 * The peer sent the item, so any field can be missing or have another type. Codemem writes ISO
 * times, but an import keeps the file's own, so every format that names a moment counts.
 */
export function readSnapshotItemClock(item: SyncMemorySnapshotItem): SnapshotItemClock | null {
	const received: Partial<Record<keyof SyncMemorySnapshotItem, unknown>> = item;
	const { clock_rev: rev, clock_updated_at: time, clock_device_id: writer } = received;
	if (typeof rev !== "number" || !Number.isSafeInteger(rev) || rev < 0) return null;
	if (typeof time !== "string" || Number.isNaN(Date.parse(time))) return null;
	if (typeof writer !== "string" || !writer.trim()) return null;
	return [rev, time, writer];
}
