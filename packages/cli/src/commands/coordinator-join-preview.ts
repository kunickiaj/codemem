import type { CoordinatorJoinPairedPreview, PairedDeliveryLoss } from "@codemem/core";

export const COORDINATOR_JOIN_WARNING =
	"Joining a coordinator permanently turns off syncing without a coordinator for this device's key, including other codemem profiles that use the same key.";

const memories = (count: number) => (count === 1 ? "1 memory" : `${count} memories`);

function deviceLine(device: PairedDeliveryLoss): string {
	const name = device.name ?? device.device_id;
	if (device.projects.length === 0) return `- ${name}: no memories yet`;
	const projects = device.projects
		.map((entry) => `${entry.project ?? "no Project"}: ${entry.memories}`)
		.join(", ");
	return `- ${name}: ${memories(device.memories)} (${projects})`;
}

/**
 * The paired devices that stop receiving shared memories from this device after the
 * join, one line each. Empty when no paired device is affected.
 */
export function pairedDeliveryLossLines(preview: CoordinatorJoinPairedPreview): string[] {
	if (preview.paired_devices.length === 0) return [];
	return [
		"After joining, these memories stay on this device and don't sync to these paired devices:",
		...preview.paired_devices.map(deviceLine),
	];
}
