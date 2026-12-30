import type { ReturningDevice } from "@codemem/core";
import { expect, it } from "vitest";
import { returningLines } from "./returning-device-text.js";

const names = {
	devices: new Map([["phone", "Work phone"]]),
	people: new Map([["person", "Ada"]]),
	teams: new Map([["team", "Garden"]]),
};
const lost: ReturningDevice = {
	deviceId: "phone",
	identityId: null,
	ownerIdentityId: "person",
	keyFingerprint: "new-key",
	ownershipBindingId: "record",
	endedAt: "then",
	recordedAs: null,
	reasons: [],
	earlierKeyFingerprint: null,
	removal: null,
	teamRemovals: [],
};
const lines = (device: Partial<ReturningDevice>) =>
	returningLines([{ ...lost, ...device }], names).slice(1);

it("shows a removal from the group and from a Team, and that the key is new", () => {
	const device = {
		...lost,
		recordedAs: "device_removal",
		earlierKeyFingerprint: "old-key",
		removal: { removedAt: "Monday", liftedAt: "Tuesday" },
		teamRemovals: [{ teamId: "team", identityId: "person", removedAt: "Sunday" }],
	};
	expect(returningLines([device], names)).toEqual([
		"Work phone (phone), Ada (person)",
		"  Lost this Space then: it was removed from the group",
		"  Removed from the group Monday, back since Tuesday",
		"  Ada (person) was removed from Team Garden (team) Sunday, and stays out of it",
		"  New key new-key. Earlier key old-key",
	]);
});

it("says what isn't known", () => {
	expect(lines({})).toEqual([
		"  Lost this Space then: no reason recorded",
		"  Key new-key. Earlier key unknown",
	]);
	// A newer coordinator can store words that this version doesn't know.
	expect(lines({ recordedAs: "toString" })[0]).toContain(": no reason recorded");
	expect(
		lines({ reasons: [{ entryKind: "team", entryId: "team", reason: "new\u001b[2J" }] })[0],
	).toBe("  Lost this Space then: new [2J (Garden (team))");
});

it("shows a stored reason before what recorded it, and a known key once", () => {
	const reasons = [{ entryKind: "team", entryId: "team", reason: "device_excluded" }];
	expect(
		lines({ recordedAs: "space_audience", reasons, earlierKeyFingerprint: "new-key" }),
	).toEqual(["  Lost this Space then: a Team excluded it (Garden (team))", "  Key new-key"]);
});
