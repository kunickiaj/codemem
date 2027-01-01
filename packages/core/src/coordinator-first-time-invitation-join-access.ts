/** What an approved first-time invitation gives the claimed device, for the pages that say so. */
import type { FirstTimeTeamPlan } from "./coordinator-first-time-invitation-plan.js";
import type { FirstTimeSpacePlan } from "./coordinator-first-time-invitation-space-plan.js";
import type { PersonInvitationDevice } from "./coordinator-person-invitation-device.js";

/**
 * How many of the Team's Spaces take the device: `all`, `some`, or no Space yet because an admin
 * still has to add it (`waiting`) or because the Team has none (`none`).
 */
export type FirstTimeJoinAccess = "all" | "some" | "waiting" | "none";

export interface FirstTimeJoin {
	readonly destinationKind: "team" | "space";
	/** The Team's or Space's, as the admin approved it. Escape it: another person chose it. */
	readonly name: string;
	readonly device: PersonInvitationDevice;
	readonly access: FirstTimeJoinAccess;
}

interface AdmittedSpaces {
	readonly admitted: number;
	/** The Team's active Spaces. */
	readonly spaces: number;
	readonly deviceMode: string;
}

export function joinAccess({ admitted, spaces, deviceMode }: AdmittedSpaces): FirstTimeJoinAccess {
	if (admitted > 0) return admitted === spaces ? "all" : "some";
	// Without Spaces, such a Team still has to review the device before it can get anything later.
	return spaces > 0 || deviceMode === "reviewed_allowlist" ? "waiting" : "none";
}

export function firstTimeJoinAccess(
	{ plan }: Pick<FirstTimeTeamPlan, "plan"> | Pick<FirstTimeSpacePlan, "plan">,
	deviceId: string,
): FirstTimeJoinAccess {
	const takes = ({
		gains,
		unchanged,
	}: {
		gains: readonly string[];
		unchanged: readonly string[];
	}) => gains.includes(deviceId) || unchanged.includes(deviceId);
	// A Space invitation names one Space and has no Team settings.
	if (!("spaces" in plan))
		return joinAccess({ admitted: Number(takes(plan)), spaces: 1, deviceMode: "" });
	const { spaces, contents } = plan;
	const admitted = spaces.filter(takes).length;
	return joinAccess({ admitted, spaces: spaces.length, deviceMode: contents.deviceMode });
}
