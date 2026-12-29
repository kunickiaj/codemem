import type { AdoptionPreviewAnswer } from "@codemem/core";
import { expect, it } from "vitest";
import { type AdoptionNames, adoptionPreviewText } from "./adoption-preview-text.js";

const NAMES: AdoptionNames = {
	devices: new Map([
		["d-1", "Laptop"],
		["d-2", "Desktop"],
		["d-3", "Tablet"],
	]),
	spaces: new Map([
		["s-1", "Work"],
		["s-2", "Notes"],
	]),
	teams: new Map([["t-1", "Home"]]),
	people: new Map([["p-1", "Ada"]]),
	spaceCoordinators: new Map([
		["s-1", "https://old.example.test"],
		["s-2", "https://old.example.test"],
	]),
};

const choice = (deviceId: string, decision: "included" | "excluded") => ({
	deviceId,
	decision,
	keyFingerprint: "a".repeat(64),
	ownershipBindingId: "binding",
});
const device = (deviceId: string, ownershipBindingId: string | null = "binding") => ({
	kind: "device" as const,
	deviceId,
	keyFingerprint: "a".repeat(64),
	ownershipBindingId,
});

const space = (
	changes: Partial<AdoptionPreviewAnswer["spaces"][number]> = {},
): AdoptionPreviewAnswer["spaces"][number] => ({
	scopeId: "s-1",
	entries: [device("d-1")],
	endings: [],
	deniedForGood: [],
	waitingForReview: [],
	...changes,
});

const text = (changes: Partial<AdoptionPreviewAnswer> = {}, names = NAMES) =>
	adoptionPreviewText(
		{
			groupId: "group-a",
			coordinatorId: "https://coordinator.example.test",
			stops: [],
			spaces: [space()],
			teams: [],
			archivedSpaces: 0,
			digest: "d",
			answer: {},
			...changes,
		},
		names,
	);

it("shows who keeps and who loses each Space, and each Team's roster", () => {
	const shown = text({
		spaces: [
			space({
				entries: [device("d-1"), device("d-2", null)],
				endings: [
					{ deviceId: "d-3", reason: "excluded", teamIds: ["t-1"] },
					{ deviceId: "d-9", reason: "not_enrolled", teamIds: [] },
				],
				deniedForGood: ["d-8"],
				waitingForReview: ["d-7"],
			}),
			space({ scopeId: "s-2", entries: [] }),
		],
		teams: [
			{
				teamId: "t-1",
				contents: {
					deviceMode: "reviewed_allowlist",
					memberIdentityIds: ["p-1"],
					deviceChoices: [choice("d-1", "included"), choice("d-3", "excluded")],
				},
				withoutRoster: null,
				peopleLeftOff: [{ identityId: "p-2", reason: "no_ownership_record" }],
				reviewsLeftOff: ["d-2"],
				deniedForGood: ["d-8"],
			},
			{
				teamId: "t-2",
				contents: null,
				withoutRoster: "no_records",
				peopleLeftOff: [],
				reviewsLeftOff: [],
				deniedForGood: [],
			},
		],
		archivedSpaces: 2,
	});

	expect(shown).toBe(`Nothing stops the adoption.

Space "Work"
  Keeps access: Laptop, Desktop
  Loses access for good:
    Tablet: left out by an admin (Team "Home")
    d-9: no longer enrolled
  Can never get access: d-8
  Without access, waiting for a review: d-7

Space "Notes"
  Keeps access: no device

Team "Home"
  On its roster: Ada
  Its devices: only those that an admin includes
  Included by an admin: Laptop
  Left out by an admin: Tablet
  Not on its roster yet: p-2, the coordinator has no ownership record for them
  Reviews that can't be stored yet: Desktop. The coordinator can't tie these devices to a person
  Refuses for good: d-8

Team "t-2"
  Gets no roster: no admin device has records of it

Without an ownership record on the coordinator: Desktop. They keep their access.
Archived Spaces, which can't be restored after the adoption: 2`);
});

it.each<[stop: AdoptionPreviewAnswer["stops"][number], shown: string]>([
	[{ kind: "coordinator_without_id" }, "The coordinator has no ID in its configuration."],
	[{ kind: "no_export" }, "No admin device's refusals were sent."],
	[
		{ kind: "space_without_coordinator", scopeId: "s-1" },
		'"Work" has no coordinator ID. Run: codemem coordinator domain fill-coordinator-id group-a s-1',
	],
	[
		{ kind: "space_of_other_coordinator", scopeId: "s-1" },
		'"Work" has the ID of another coordinator: https://old.example.test.',
	],
	[
		{
			kind: "exported_for_other_coordinator",
			exportedByDeviceId: "d-2",
			coordinatorId: "http://coordinator.example.test",
		},
		"Desktop reaches the coordinator at http://coordinator.example.test, but the coordinator's ID is https://coordinator.example.test.",
	],
	[
		{ kind: "spaces_not_checked", exportedByDeviceId: "d-2", scopeIds: ["s-1", "s-2"], count: 2 },
		'The file of Desktop doesn\'t cover "Work", "Notes". Export',
	],
	[
		{ kind: "spaces_not_checked", exportedByDeviceId: "d-2", scopeIds: ["s-1"], count: 3 },
		'"Work" and 2 more.',
	],
	[
		{
			kind: "access_undecided",
			scopeId: "s-1",
			deviceId: "d-3",
			reason: "not_reviewed",
			teamIds: ["t-1"],
		},
		'Tablet still has access to "Work", but nobody has reviewed it in Team "Home".',
	],
	[
		{
			kind: "access_undecided",
			scopeId: "s-1",
			deviceId: "d-3",
			reason: "ending_unfinished",
			teamIds: [],
		},
		"but an admin took it away and the coordinator hasn't confirmed that yet.",
	],
	[
		{ kind: "access_undecided", scopeId: "s-1", deviceId: "d-3", reason: "newer", teamIds: [] },
		"but of a reason that this version doesn't know (newer).",
	],
	[
		{ kind: "device_key_unverified", scopeId: "s-1", deviceId: "d-1" },
		"stored key details don't match its key.",
	],
	[{ kind: "team_held", teamId: "t-1" }, 'Team "Home" is on hold until its recovery is verified.'],
	[{ kind: "team_quarantined", teamId: "t-1" }, 'Team "Home" has to be set up again.'],
	[{ kind: "team_in_conflict", teamId: "t-1" }, "is connected to more than one group."],
	[
		{ kind: "team_not_bound", teamId: "t-1" },
		"the coordinator doesn't have it in this group. Run: codemem coordinator team connect t-1 group-a\n",
	],
	[
		{ kind: "too_large", what: "devices", count: 501, limit: 500 },
		"The group has 501 devices. An adoption can handle 500.",
	],
	[{ kind: "constructor" }, "Something that this version doesn't know (constructor)."],
])("explains the stop %o", (stop, shown) => {
	const all = text({ stops: [stop], spaces: [space(), space({ scopeId: "s-2" })] });
	expect(all).toContain("One thing stops the adoption:\n");
	expect(all).toContain(shown);
	expect(all).not.toContain("undefined");
});

it("says that the coordinator's own ID is probably wrong when every Space has the same other one", () => {
	const foreign = (scopeId: string) => ({ kind: "space_of_other_coordinator", scopeId });
	const spaces = [space(), space({ scopeId: "s-2" })];
	const hint = "is probably wrong";
	expect(text({ spaces, stops: [foreign("s-1"), foreign("s-2")] })).toContain(hint);
	expect(text({ spaces, stops: [foreign("s-1")] })).not.toContain(hint);
});

it("says how to connect a Team that would get no roster, unless something else stops the Team", () => {
	const teams = [
		{
			teamId: "t-1",
			memberIdentityIds: null,
			withoutRoster: "not_bound",
			peopleLeftOff: [],
			reviewsLeftOff: [],
			deniedForGood: [],
		},
	];
	const hint = "To connect it first, run: codemem coordinator team connect t-1 group-a";
	expect(text({ teams })).toContain(hint);
	const stops = [{ kind: "team_in_conflict", teamId: "t-1" }];
	expect(text({ teams, stops })).not.toContain("team connect");
});

it("shows IDs of devices with the same name, and prints no control characters", () => {
	const devices = new Map([
		["d-1", "Laptop"],
		["d-2", "Laptop"],
		["d-3", "Red\u001b[31m\nPhone"],
	]);
	const entries = ["d-1", "d-2", "d-3"].map((id) => device(id));
	const shown = text({ spaces: [space({ entries })] }, { ...NAMES, devices });
	expect(shown).toContain("Laptop (d-1), Laptop (d-2), Red [31m Phone");
});

it.each([
	["space 1", "'space 1'"],
	["space'; rm -rf ~; '", "<ID>"],
	["--json", "<ID>"],
	["space\u20281", "<ID>"],
])("suggests a command that is safe to paste for the ID %s", (scopeId, word) => {
	const shown = text({ stops: [{ kind: "space_without_coordinator", scopeId }] });
	expect(shown).toContain(`fill-coordinator-id group-a ${word}\n`);
});
