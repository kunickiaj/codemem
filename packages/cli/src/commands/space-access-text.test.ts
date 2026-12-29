import type { SpaceAccessReview } from "@codemem/core";
import { expect, it } from "vitest";
import { spaceReviewText } from "./space-access-text.js";

const names = { devices: new Map(), people: new Map(), teams: new Map() };

it("says which losses an admin can still undo", () => {
	const loss = (deviceId: string, reason: string, permanent: boolean) => ({
		deviceId,
		entryKind: "team",
		entryId: "team",
		reason,
		permanent,
	});
	const preview = {
		gains: [],
		loses: ["taken-out", "blocked", "left-out", "new", "removed-before"],
		lostAccess: [
			loss("blocked", "device_refused", true),
			loss("left-out", "device_excluded", false),
			loss("new", "device_not_reviewed", false),
			loss("removed-before", "device_excluded", true),
		],
		staysRemoved: [],
		withoutAccess: [],
		deniedForGood: [],
		becomesPermanent: [],
	};
	const review = {
		preview,
		projects: null,
		checkedTeamIds: null,
		refusedHere: [],
		replacedDeviceIds: [],
		keptOwnEntries: [],
		addedTeams: [],
		// The admin takes the new device out by name.
		needsReview: [],
	} as unknown as SpaceAccessReview;
	expect(spaceReviewText(review, names).split("\n")).toEqual([
		"Loses access for good:",
		"  taken-out",
		"  blocked: it is removed, blocked or denied",
		"  removed-before: a Team excludes it",
		"Loses access because of a Team. An admin can undo that and give the Space back:",
		"  left-out: a Team excludes it",
		"  new: a Team hasn't reviewed it",
	]);
});
