/** The words for sharing several Spaces with a Team at once. */
import type { SpaceAccessReview } from "@codemem/core";
import { type AccessNames, nameWithId } from "./access-names.js";
import {
	accessLines,
	keptOwnLines,
	projectLines,
	reviewLines,
	section,
} from "./space-access-text.js";

/** Display names of Spaces, next to those of devices, people and Teams. */
export interface ShareNames extends AccessNames {
	readonly spaces: ReadonlyMap<string, string>;
}

/** What sharing with the Team does in one Space, or why it is left out. */
export type SpaceShare = { readonly scopeId: string } & (
	| { readonly state: "ready"; readonly review: SpaceAccessReview }
	| { readonly state: "already_shared" }
	| {
			readonly state: "left_out";
			readonly code: string;
			readonly reason: string;
			/** Shares this Space alone, for a change that needs a decision of its own. */
			readonly command?: string | null;
			readonly review?: SpaceAccessReview;
	  }
);

export type LeftOut = Extract<SpaceShare, { state: "left_out" }>;

const STAYS_OUT = "Lost this Space before, and stays without access:";
const NOW_THROUGH_TEAM =
	"Keeps access, now through the Team. If the Team is removed from the Space later, it ends unless another Team or person covers the device:";

/** Devices with access whose own entry goes, because the Team covers them. */
export const nowThroughTeam = ({ replacedDeviceIds, preview }: SpaceAccessReview): string[] =>
	replacedDeviceIds.filter((deviceId) => preview.unchanged.includes(deviceId));

function changeLines(review: SpaceAccessReview, names: ShareNames): string[] {
	const throughTeam = nowThroughTeam(review);
	const changes = [
		...accessLines(review, names, STAYS_OUT),
		...section(
			"Would lose access only because nobody has reviewed it in its Team:",
			reviewLines(review.needsReview, names),
		),
	];
	return [
		...(changes.length > 0 ? changes : ["No device gets or loses access now."]),
		...section(
			NOW_THROUGH_TEAM,
			throughTeam.map((id) => nameWithId(names.devices, id)),
		),
		...keptOwnLines(review, names),
		...projectLines(review),
	];
}

const withCommand = ({ reason, command }: LeftOut) =>
	command ? `${reason} To share it anyway, run: ${command}` : reason;

function spaceLines(share: SpaceShare, names: ShareNames): string[] {
	if (share.state === "already_shared") return ["Already shared with this Team."];
	if (share.state === "ready") return changeLines(share.review, names);
	const { review } = share;
	const changes = review ? ["Sharing it would change:", ...changeLines(review, names)] : [];
	return [`Not included: ${withCommand(share)}`, ...changes];
}

/** The review of every Space, each under its own name. */
export const shareReviewText = (shares: readonly SpaceShare[], names: ShareNames): string =>
	shares
		.flatMap((share) => section(nameWithId(names.spaces, share.scopeId), spaceLines(share, names)))
		.join("\n");

export interface ShareResult {
	readonly saved: readonly string[];
	/** With the reason, when there is one. */
	readonly notSaved: readonly (readonly [scopeId: string, reason: string])[];
	readonly unknown: readonly string[];
	readonly notStarted: readonly string[];
	readonly leftOut: readonly LeftOut[];
}

/** What happened to each Space, after a save that shared some of them or none. */
export function shareResultText(result: ShareResult, names: ShareNames): string {
	const space = (scopeId: string) => nameWithId(names.spaces, scopeId);
	return [
		...section("Saved:", result.saved.map(space)),
		...section(
			"Not saved:",
			result.notSaved.map(([scopeId, reason]) => `${space(scopeId)}: ${reason}`),
		),
		...section(
			"The coordinator didn't answer, so this may or may not be saved:",
			result.unknown.map(space),
		),
		...section("Not started:", result.notStarted.map(space)),
		...section(
			"Not included:",
			result.leftOut.map((left) => `${space(left.scopeId)}: ${withCommand(left)}`),
		),
	].join("\n");
}
