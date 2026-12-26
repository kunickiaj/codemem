import type { HiddenMemoryReport } from "@codemem/core";

const REASONS: Record<string, string> = {
	device_disabled: "the coordinator disabled this device",
	device_removed: "the coordinator removed this device",
	device_revoked: "the coordinator blocked this device",
	not_member: "this device is no longer a member",
};

/** Lists how many stored memories this device doesn't show, by Space ID. It names no memory. */
export function printHiddenMemories({ hidden, unclear }: HiddenMemoryReport): void {
	for (const { space_id, memories, reason } of hidden) {
		const why = REASONS[reason] ?? "this device has no confirmed access to the Space";
		console.log(`- Hidden memories: ${memories} in Space ${space_id}, because ${why}`);
	}
	for (const { space_id, memories } of unclear)
		console.log(
			`- Still shown: ${memories} in Space ${space_id}. A coordinator refused this device, but it's unclear whether it manages this Space.`,
		);
}
