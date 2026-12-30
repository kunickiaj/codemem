/** Why this machine refuses a device a Space, whatever its cached membership says. */
export type ScopeRefusalReason =
	/** An admin took the access away here, and the coordinator hasn't confirmed it yet. */
	| "ending_unfinished"
	/** The Team is disabled, or its recovery isn't verified. It serves none of its devices. */
	| "team_held"
	/** The Team's coordinator group is a conflict. */
	| "team_in_conflict"
	/** A Team recovery left the device out. Nothing lifts this. */
	| "left_out_by_recovery"
	/** The Team's latest completed setup listed the device and didn't include it. No review lifts this. */
	| "left_out_by_setup"
	/** An admin excluded the device in the Team's device review. Including it lifts this. */
	| "excluded"
	/** Nobody has decided about the device in a Team that takes reviewed devices only, or it has
	 * another person since. */
	| "not_reviewed"
	/** The device's person was removed from the Team, and nothing else gives it the Project. */
	| "person_removed"
	/** The Team includes the device but doesn't give it the Project now, and nothing else does. */
	| "no_other_access";

export interface ScopeRefusal {
	readonly reason: ScopeRefusalReason;
	/** The Team that refuses the device, or null when no Team does. */
	readonly teamId: string | null;
}

/** The Space and device that a rule is asked about. */
export interface ScopeDevice {
	readonly scopeId: string;
	readonly deviceId: string;
	/**
	 * Set when the coordinator says that the Space's group is adopted. This device's own records
	 * can't always tell, for a Space that it has no copy of.
	 */
	readonly inAdoptedGroup?: boolean;
}

/** Whether there is a refusal. It stops at the first one, so the rest is never worked out. */
export const hasRefusal = (refusals: Iterator<ScopeRefusal>): boolean => !refusals.next().done;
