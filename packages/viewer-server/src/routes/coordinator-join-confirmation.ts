import { COORDINATOR_JOIN_CONFIRMATION_REQUIRED } from "@codemem/core";

/** The refusal for a join the user hasn't confirmed. Callers add `paired_devices`. */
export const COORDINATOR_JOIN_CONFIRMATION = {
	error: COORDINATOR_JOIN_CONFIRMATION_REQUIRED,
	detail:
		"Joining a coordinator permanently turns off syncing without a coordinator for this device's key, including other codemem profiles that use the same key.",
};
