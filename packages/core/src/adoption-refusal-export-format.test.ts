import { expect, it } from "vitest";
import { isRefusalExport } from "./adoption-refusal-export-format.js";

const REFUSAL = { deviceId: "tablet", reason: "excluded", teamId: "team-a" };
const PERMANENT = {
	deviceId: "phone",
	keyFingerprint: "a".repeat(64),
	reason: "left_out_by_setup",
};
const TEAM = {
	teamId: "team-a",
	state: "active",
	group: "this_group",
	deviceMode: "reviewed_allowlist",
	memberIdentityIds: ["person-a"],
	removedIdentityIds: ["person-b"],
	choices: [{ deviceId: "tablet", decision: "excluded" }],
	permanentRefusals: [PERMANENT],
};
const EXPORT = {
	version: 1,
	coordinatorId: "https://coordinator.example.test",
	groupId: "group-a",
	deviceId: "admin",
	exportedAt: "2026-10-01T00:00:00.000Z",
	spaces: [{ scopeId: "space-a", refusals: [REFUSAL, { ...REFUSAL, teamId: null }] }],
	teams: [TEAM],
};

const withRefusal = (changes: object) => ({
	...EXPORT,
	spaces: [{ scopeId: "space-a", refusals: [{ ...REFUSAL, ...changes }] }],
});
const withTeam = (changes: object) => ({ ...EXPORT, teams: [{ ...TEAM, ...changes }] });

it("takes an export with every part filled in", () => {
	expect(isRefusalExport(JSON.parse(JSON.stringify(EXPORT)))).toBe(true);
	expect(isRefusalExport({ ...EXPORT, spaces: [], teams: [] })).toBe(true);
});

it.each<[what: string, value: unknown]>([
	["a list", [EXPORT]],
	["null", null],
	["another version", { ...EXPORT, version: 2 }],
	["an unknown field", { ...EXPORT, names: {} }],
	["no Teams field", { ...EXPORT, teams: undefined }],
	["an empty device ID", { ...EXPORT, deviceId: "" }],
	["a time that isn't one", { ...EXPORT, exportedAt: "yesterday" }],
	["Spaces that aren't a list", { ...EXPORT, spaces: {} }],
	["a Space without its refusals", { ...EXPORT, spaces: [{ scopeId: "space-a" }] }],
	["a reason it doesn't know", withRefusal({ reason: "other" })],
	["a reason that every object has", withRefusal({ reason: "constructor" })],
	["a refusal without a device", withRefusal({ deviceId: null })],
	["a refusal with an unknown field", withRefusal({ since: "then" })],
	["a Team in an unknown state", withTeam({ state: "paused" })],
	["a Team in an unknown group", withTeam({ group: "other_group" })],
	["a person ID that is too long", withTeam({ memberIdentityIds: ["x".repeat(257)] })],
	["an unknown decision", withTeam({ choices: [{ deviceId: "tablet", decision: "maybe" }] })],
	["a short fingerprint", withTeam({ permanentRefusals: [{ ...PERMANENT, keyFingerprint: "a" }] })],
	[
		"a permanent refusal that an admin can lift",
		withTeam({ permanentRefusals: [{ ...PERMANENT, reason: "excluded" }] }),
	],
])("refuses %s", (_what, value) => {
	expect(isRefusalExport(value)).toBe(false);
});
