import type { SpaceAccessReview } from "@codemem/core";
import { expect, it } from "vitest";
import {
	invitationLines,
	spaceReviewText,
	unansweredInvitationLines,
} from "./space-access-text.js";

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

const cancels = (addresses?: string[]) => ({
	checked: true as const,
	cancelled: 3,
	mayBeOthers: false,
	addresses,
});

it("lists each address of the cancelled invitations once, with hidden characters written out", () => {
	const addresses = ["a@example.test", "a@example.test", "b\u202e\\c@example.test"];

	expect(invitationLines(cancels(addresses), { saved: true })).toEqual([
		"Cancelled 3 pending email invitations to this Space.",
		"  a@example.test",
		"  b\\u{202e}\\\\c@example.test",
	]);
});

it.each([
	[["a@example.test", "b@example.test"], "codemem couldn't list the address of 1 of them."],
	[[], "codemem couldn't list the addresses of 3 of them."],
])("says how many addresses it couldn't list (%j)", (addresses, said) => {
	expect(invitationLines(cancels(addresses)).at(-1)).toBe(said);
});

it("shows only the count from an older coordinator", () => {
	expect(invitationLines(cancels())).toEqual([
		"Saving cancels 3 pending email invitations to this Space.",
	]);
});

it("words what may have been cancelled after a lost answer", () => {
	const addresses = ["a@example.test", "b@example.test", "c@example.test"];

	expect(unansweredInvitationLines({ ...cancels(addresses), mayBeOthers: true })).toEqual([
		"Invitations to this Space for these addresses may have been cancelled. Send them again if needed.",
		"  a@example.test",
		"  b@example.test",
		"  c@example.test",
		"Someone removed had no device with access, so some of these may be for other people.",
		"Invitations created after your review may have been cancelled too.",
	]);
	expect(unansweredInvitationLines(cancels())).toEqual([
		"3 pending email invitations to this Space may have been cancelled. Send them again if needed.",
		"Invitations created after your review may have been cancelled too.",
	]);
	expect(unansweredInvitationLines({ checked: false, mayBeOthers: false })).toEqual([
		"The coordinator couldn't check email invitations. Pending ones to this Space may stay open.",
		"Invitations created after your review may have been cancelled too.",
	]);
});

it("says nothing after a lost answer when the save takes nobody out", () => {
	expect(unansweredInvitationLines(undefined)).toEqual([]);
});

it("warns of newer invitations after a lost answer when the review listed none", () => {
	const none = { ...cancels([]), cancelled: 0, mayBeOthers: true };

	expect(unansweredInvitationLines(none)).toEqual([
		"Invitations created after your review may have been cancelled.",
	]);
});
