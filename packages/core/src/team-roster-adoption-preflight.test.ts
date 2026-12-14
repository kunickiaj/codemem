import { describe, expect, it } from "vitest";
import { compareCurrentTeamRosterRecipients } from "./team-roster-adoption-preflight.js";

type Evidence = Parameters<typeof compareCurrentTeamRosterRecipients>[0]["legacy"];
type SpaceEvidence = NonNullable<ReturnType<Evidence["spaces"]["get"]>>;

function evidence(
	entries: readonly (readonly [string, SpaceEvidence])[] = [],
	coverage: Evidence["coverage"] = "complete",
): Evidence {
	return { coverage, spaces: new Map(entries) };
}

function verified(...recipientDeviceIds: string[]): SpaceEvidence {
	return { state: "verified", recipientDeviceIds };
}

describe("Team roster adoption recipient equivalence", () => {
	it("compares sets of exact device IDs within each Space regardless of input order", () => {
		const legacy = evidence([
			["space-b", verified("device-c")],
			["space-a", verified("device-b", "device-a", "device-b")],
		]);
		const proposed = evidence([
			["space-a", verified("device-a", "device-b")],
			["space-b", verified("device-c")],
		]);

		expect(compareCurrentTeamRosterRecipients({ legacy, proposed })).toEqual({
			state: "current_recipients_match",
		});
	});

	it("accepts matching verified-empty Spaces", () => {
		const legacy = evidence([["space-a", verified()]]);
		const proposed = evidence([["space-a", verified()]]);

		expect(compareCurrentTeamRosterRecipients({ legacy, proposed })).toEqual({
			state: "current_recipients_match",
		});
	});

	it("accepts an explicitly complete inventory with no affected Spaces", () => {
		expect(
			compareCurrentTeamRosterRecipients({ legacy: evidence(), proposed: evidence() }),
		).toEqual({ state: "current_recipients_match" });
	});
});

describe("refusing incomplete Team roster adoption evidence", () => {
	it("refuses a Space omitted on either side even when the other side verified it empty", () => {
		const legacy = evidence([["space-b", verified()]]);
		const proposed = evidence([["space-a", verified()]]);

		expect(compareCurrentTeamRosterRecipients({ legacy, proposed })).toEqual({
			state: "current_recipients_unverified_or_changed",
			coverage: { legacy: "complete", proposed: "complete" },
			spaces: [
				{ state: "blocked", spaceId: "space-a", legacy: "missing", proposed: "verified" },
				{ state: "blocked", spaceId: "space-b", legacy: "verified", proposed: "missing" },
			],
		});
	});

	it.each(["incomplete", "hold", "conflict"] as const)(
		"refuses %s coverage on either side even when all supplied sets match",
		(coverage) => {
			const complete = evidence([["space-a", verified("device-a")]]);
			const unresolved = evidence([["space-a", verified("device-a")]], coverage);

			expect([
				compareCurrentTeamRosterRecipients({ legacy: unresolved, proposed: complete }),
				compareCurrentTeamRosterRecipients({ legacy: complete, proposed: unresolved }),
			]).toEqual([
				{
					state: "current_recipients_unverified_or_changed",
					coverage: { legacy: coverage, proposed: "complete" },
					spaces: [],
				},
				{
					state: "current_recipients_unverified_or_changed",
					coverage: { legacy: "complete", proposed: coverage },
					spaces: [],
				},
			]);
		},
	);

	it("refuses matching empty inventories when one admin's evidence remains incomplete", () => {
		const legacy = evidence([], "incomplete");
		const proposed = evidence();

		expect(compareCurrentTeamRosterRecipients({ legacy, proposed })).toEqual({
			state: "current_recipients_unverified_or_changed",
			coverage: { legacy: "incomplete", proposed: "complete" },
			spaces: [],
		});
	});

	it.each(["hold", "conflict"] as const)(
		"keeps a Space blocked by a %s even when the other side verified a set",
		(state) => {
			const verifiedSpace = evidence([["space-a", verified("device-a")]]);
			const unresolvedSpace = evidence([["space-a", { state }]]);

			expect([
				compareCurrentTeamRosterRecipients({ legacy: unresolvedSpace, proposed: verifiedSpace }),
				compareCurrentTeamRosterRecipients({ legacy: verifiedSpace, proposed: unresolvedSpace }),
			]).toEqual([
				{
					state: "current_recipients_unverified_or_changed",
					coverage: { legacy: "complete", proposed: "complete" },
					spaces: [{ state: "blocked", spaceId: "space-a", legacy: state, proposed: "verified" }],
				},
				{
					state: "current_recipients_unverified_or_changed",
					coverage: { legacy: "complete", proposed: "complete" },
					spaces: [{ state: "blocked", spaceId: "space-a", legacy: "verified", proposed: state }],
				},
			]);
		},
	);
});

describe("Team roster adoption recipient changes", () => {
	it("reports sorted per-Space changes when the union of recipients did not change", () => {
		const legacy = evidence([
			["space-b", verified("device-d", "device-b")],
			["space-a", verified("device-c", "device-a")],
		]);
		const proposed = evidence([
			["space-b", verified("device-a", "device-c")],
			["space-a", verified("device-d", "device-b", "device-b")],
		]);

		expect(compareCurrentTeamRosterRecipients({ legacy, proposed })).toEqual({
			state: "current_recipients_unverified_or_changed",
			coverage: { legacy: "complete", proposed: "complete" },
			spaces: [
				{
					state: "changed",
					spaceId: "space-a",
					gainingDeviceIds: ["device-b", "device-d"],
					losingDeviceIds: ["device-a", "device-c"],
				},
				{
					state: "changed",
					spaceId: "space-b",
					gainingDeviceIds: ["device-a", "device-c"],
					losingDeviceIds: ["device-b", "device-d"],
				},
			],
		});
	});

	it("reports concrete changes beside missing, held, and conflicting Space evidence", () => {
		const legacy = evidence([
			["space-c", { state: "hold" }],
			["space-a", verified("device-a")],
			["space-b", verified("device-b")],
		]);
		const proposed = evidence([
			["space-a", verified()],
			["space-c", { state: "conflict" }],
			["space-b", { state: "missing" }],
		]);

		expect(compareCurrentTeamRosterRecipients({ legacy, proposed })).toEqual({
			state: "current_recipients_unverified_or_changed",
			coverage: { legacy: "complete", proposed: "complete" },
			spaces: [
				{
					state: "changed",
					spaceId: "space-a",
					gainingDeviceIds: [],
					losingDeviceIds: ["device-a"],
				},
				{ state: "blocked", spaceId: "space-b", legacy: "verified", proposed: "missing" },
				{ state: "blocked", spaceId: "space-c", legacy: "hold", proposed: "conflict" },
			],
		});
	});
});
