import type { SpaceAccessReview } from "@codemem/core";
import { expect, it } from "vitest";
import { spaceReviewText } from "./space-access-text.js";

const names = { devices: new Map(), people: new Map(), teams: new Map() };

it("says why each device loses access", () => {
	const loss = (deviceId: string, reason: string, permanent: boolean) => ({
		deviceId,
		entryKind: "team",
		entryId: "team",
		reason,
		permanent,
	});
	const preview = {
		gains: [],
		loses: ["taken-out", "blocked", "left-out", "new"],
		lostAccess: [
			loss("blocked", "device_refused", true),
			loss("left-out", "device_excluded", false),
			loss("new", "device_not_reviewed", false),
		],
		staysRemoved: [],
		withoutAccess: [],
		deniedForGood: [],
		returning: [],
	};
	const review = {
		preview,
		projects: null,
		teams: null,
		refusedHere: [],
		replacedDeviceIds: [],
		keptCoveredDeviceIds: [],
		keptOwnEntries: [],
		addedTeams: [],
		// The admin takes the new device out by name.
		needsReview: [],
	} as unknown as SpaceAccessReview;
	expect(spaceReviewText(review, names).split("\n")).toEqual([
		"Loses access:",
		"  taken-out",
		"  blocked: it is removed, blocked or denied",
		"  left-out: a Team excludes it",
		"  new: a Team hasn't reviewed it",
	]);
});
