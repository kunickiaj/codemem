import type { ReturningDevice } from "./coordinator-space-returns.js";

/* The words for why a device lost a Space, for the command and the Viewer. */

/** An edit and an adoption store their own words. */
const REASONS: Record<string, string> = {
	device_refused: "it was removed, blocked or denied",
	device_excluded: "a Team excluded it",
	device_not_reviewed: "a Team hadn't reviewed it",
	refused_by_coordinator: "it was removed, blocked or denied",
	not_enrolled: "it wasn't enrolled any more",
	membership_out_of_date: "its access was out of date",
	left_out_by_recovery: "it was excluded when its Team was recovered",
	left_out_by_setup: "it was excluded when its Team was set up",
	excluded: "it was excluded in its Team",
	person_removed: "its person was removed from its Team",
	no_other_access: "its Team didn't give it this Space",
};

/** What ended the access, when no reason is on record. */
const RECORDED_AS: Record<string, string> = {
	space_audience: "an admin changed who has access",
	admin: "an admin ended its access directly",
	device_removal: "it was removed from the group",
	device_block: "it was blocked",
	team_member_removal: "its person was removed from a Team",
	group_adoption: "the coordinator started to manage access",
};

const known = (words: Record<string, string>, key: string) =>
	Object.hasOwn(words, key) ? words[key] : undefined;

export interface SpaceLossReason {
	/** A newer coordinator's own word when this version doesn't know it. */
	readonly text: string;
	readonly teamId: string | null;
}

/** Why the device lost the Space, as far as it is on record. Never empty. */
export function spaceLossReasons({
	reasons,
	recordedAs,
}: Pick<ReturningDevice, "reasons" | "recordedAs">): SpaceLossReason[] {
	if (reasons.length > 0)
		return reasons.map(({ entryKind, entryId, reason }) => ({
			text: known(REASONS, reason) ?? reason,
			teamId: entryKind === "team" ? entryId : null,
		}));
	const text = (recordedAs && known(RECORDED_AS, recordedAs)) || "no reason recorded";
	return [{ text, teamId: null }];
}
