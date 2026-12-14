import { expect, it } from "vitest";
import {
	compareCurrentTeamRosterRecipients,
	compareTeamRosterAdoptionEvidence,
} from "./team-roster-adoption-preflight.js";

const context = {
	coordinatorId: "coordinator-a",
	teamId: "team-a",
	groupId: "group-a",
	revision: 0,
};

const current = {
	context,
	coverage: "complete",
	spaces: new Map([["space-a", { state: "verified" as const, recipientDeviceIds: ["device-a"] }]]),
} as const;

const historicalPolicy = {
	state: "verified",
	context,
	deviceMode: "person_all_devices",
} as const;

const side = { ...current, historicalPolicy: { ...historicalPolicy, denials: [] } };

it("refuses adoption when only the legacy evidence excludes an unbound device", () => {
	const input = {
		context,
		legacy: {
			...current,
			historicalPolicy: {
				...historicalPolicy,
				denials: [{ kind: "team_setup_device_decline", deviceId: "unbound-device" }],
			},
		},
		proposed: { ...current, historicalPolicy: { ...historicalPolicy, denials: [] } },
	} as const;

	expect(compareCurrentTeamRosterRecipients(input)).toEqual({ state: "current_recipients_match" });
	expect(compareTeamRosterAdoptionEvidence(input)).toEqual({
		state: "refused",
		reason: "historical_denials_differ",
	});
});

it("matches separately supplied policy sets with the same scoped denials", () => {
	const denials = [
		{ kind: "team_setup_device_decline", deviceId: "device-b" },
		{ kind: "team_recovery_device_exclusion", deviceId: "device-b" },
		{ kind: "group_device_removal", deviceId: "device-b" },
		{ kind: "team_identity_removal", identityId: "person-a" },
	] as const;
	const legacy = { ...current, historicalPolicy: { ...historicalPolicy, denials } };
	const proposed = {
		...current,
		historicalPolicy: { ...historicalPolicy, denials: denials.toReversed() },
	};

	expect(compareTeamRosterAdoptionEvidence({ context, legacy, proposed })).toEqual({
		state: "supplied_evidence_matches",
	});
});

it.each(["missing", "hold", "conflict"] as const)(
	"refuses %s historical policy on either side",
	(state) => {
		const unresolved = { ...current, historicalPolicy: { state } };

		expect([
			compareTeamRosterAdoptionEvidence({ context, legacy: unresolved, proposed: side }),
			compareTeamRosterAdoptionEvidence({ context, legacy: side, proposed: unresolved }),
		]).toEqual([
			{ state: "refused", reason: "historical_policy_unverified" },
			{ state: "refused", reason: "historical_policy_unverified" },
		]);
	},
);

it("distinguishes omitted historical policy from verified policy with no denials", () => {
	expect([
		compareTeamRosterAdoptionEvidence({ context, legacy: current, proposed: side }),
		compareTeamRosterAdoptionEvidence({ context, legacy: side, proposed: current }),
		compareTeamRosterAdoptionEvidence({ context, legacy: side, proposed: side }),
	]).toEqual([
		{ state: "refused", reason: "historical_policy_unverified" },
		{ state: "refused", reason: "historical_policy_unverified" },
		{ state: "supplied_evidence_matches" },
	]);
});

it.each([
	{ ...context, coordinatorId: "coordinator-b" },
	{ ...context, teamId: "team-b" },
	{ ...context, groupId: "group-b" },
	{ ...context, revision: 1 },
])("refuses mismatched context $coordinatorId/$teamId/$groupId/$revision", (otherContext) => {
	const wrongCurrent = { ...side, context: otherContext };
	const wrongPolicy = {
		...side,
		historicalPolicy: { ...side.historicalPolicy, context: otherContext },
	};

	expect([
		compareTeamRosterAdoptionEvidence({ context, legacy: wrongCurrent, proposed: side }),
		compareTeamRosterAdoptionEvidence({ context, legacy: side, proposed: wrongCurrent }),
		compareTeamRosterAdoptionEvidence({ context, legacy: wrongPolicy, proposed: side }),
		compareTeamRosterAdoptionEvidence({ context, legacy: side, proposed: wrongPolicy }),
	]).toEqual(Array.from({ length: 4 }, () => ({ state: "refused", reason: "context_mismatch" })));
});

it("refuses a changed device mode even when current recipients and denials match", () => {
	const proposed = {
		...side,
		historicalPolicy: { ...side.historicalPolicy, deviceMode: "reviewed_allowlist" },
	} as const;

	expect(compareTeamRosterAdoptionEvidence({ context, legacy: side, proposed })).toEqual({
		state: "refused",
		reason: "device_mode_differs",
	});
});

it.each(["team_setup_device_decline", "group_device_removal"] as const)(
	"refuses substitution of a %s for a Team recovery exclusion",
	(kind) => {
		const legacy = {
			...current,
			historicalPolicy: {
				...historicalPolicy,
				denials: [{ kind: "team_recovery_device_exclusion", deviceId: "device-b" }],
			},
		} as const;
		const proposed = {
			...current,
			historicalPolicy: { ...historicalPolicy, denials: [{ kind, deviceId: "device-b" }] },
		};

		expect(compareTeamRosterAdoptionEvidence({ context, legacy, proposed })).toEqual({
			state: "refused",
			reason: "historical_denials_differ",
		});
	},
);

it("refuses changed current recipients even when historical policy matches", () => {
	const proposed = {
		...side,
		spaces: new Map([["space-a", { state: "verified" as const, recipientDeviceIds: [] }]]),
	};

	expect(compareTeamRosterAdoptionEvidence({ context, legacy: side, proposed })).toEqual({
		state: "refused",
		reason: "current_recipients_unverified_or_changed",
	});
});
