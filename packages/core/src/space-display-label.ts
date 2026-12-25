import { coordinatorConfigured } from "./coordinator-free-attestation.js";
import {
	type CoordinatorSyncConfig,
	readCoordinatorSyncConfig,
} from "./coordinator-sync-config.js";
import { LOCAL_DEFAULT_SCOPE_ID } from "./scope-resolution.js";

/**
 * The device-local Space's name when no coordinator is configured. Devices paired with
 * `codemem sync pair` then receive its shared memories.
 */
export const PAIRED_DEVICES_SPACE_LABEL = "Paired devices";

/** The device-local Space's name when a coordinator is configured. Nothing in it leaves this device. */
export const THIS_DEVICE_ONLY_SPACE_LABEL = "This device only";

/**
 * The name users see for a Space. The device-local Space is named for who receives it, which
 * depends on whether a coordinator is configured, so its stored label is not shown. Every other
 * Space keeps its stored label.
 */
export function spaceDisplayLabel(
	space: { scopeId: string; label: string },
	options: { coordinatorConfigured: boolean },
): string {
	if (space.scopeId !== LOCAL_DEFAULT_SCOPE_ID) return space.label;
	return options.coordinatorConfigured ? THIS_DEVICE_ONLY_SPACE_LABEL : PAIRED_DEVICES_SPACE_LABEL;
}

/** Whether this device's sync config names a coordinator URL or any coordinator group. */
export function deviceCoordinatorConfigured(
	config: CoordinatorSyncConfig = readCoordinatorSyncConfig(),
): boolean {
	return coordinatorConfigured(config);
}

/** The device-local Space's name for this device's current sync config. */
export function localSpaceDisplayLabel(
	config: CoordinatorSyncConfig = readCoordinatorSyncConfig(),
): string {
	return spaceDisplayLabel(
		{ scopeId: LOCAL_DEFAULT_SCOPE_ID, label: "" },
		{ coordinatorConfigured: coordinatorConfigured(config) },
	);
}
