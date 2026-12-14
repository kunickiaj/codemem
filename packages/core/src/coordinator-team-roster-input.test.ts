import { describe, expect, it } from "vitest";
import {
	parseTeamRosterRequest,
	TEAM_ROSTER_MAX_BODY_BYTES,
	TEAM_ROSTER_MAX_DEVICE_CHOICES,
} from "./coordinator-team-roster-input.js";
import { LEGACY_TEAM_SETUP_MAX_DEVICES } from "./legacy-team-setup-limits.js";

const CHOICE = {
	device_id: "device:a",
	ownership_binding_id: "a1b2c3d4-e5f6-4789-abcd-1234567890ef",
	key_fingerprint: "a".repeat(64),
	decision: "included",
};
const REQUEST = {
	team_id: "team:a",
	group_id: "group:a",
	expected_revision: 1,
	dry_run: false,
	device_mode: "person_all_devices",
	member_identity_ids: ["identity:a"],
	device_choices: [CHOICE],
};
const INVALID = { ok: false, error: "invalid_input" };
const encode = (json: string) => new TextEncoder().encode(json);
const parse = (value: unknown) => parseTeamRosterRequest(encode(JSON.stringify(value)));

describe("Team roster request", () => {
	it.each([
		[null, false, "person_all_devices", "included"],
		[null, true, "reviewed_allowlist", "excluded"],
		[1, true, "person_all_devices", "excluded"],
		[Number.MAX_SAFE_INTEGER - 1, false, "reviewed_allowlist", "included"],
	])(
		"accepts expected revision %s, dry run %s, mode %s and choice %s",
		(revision, dryRun, mode, decision) => {
			const result = parse({
				...REQUEST,
				expected_revision: revision,
				dry_run: dryRun,
				device_mode: mode,
				device_choices: [{ ...CHOICE, decision }],
			});
			expect(result).toEqual({
				ok: true,
				input: {
					target: { teamId: REQUEST.team_id, groupId: REQUEST.group_id },
					expectedRevision: revision,
					dryRun,
					contents: {
						deviceMode: mode,
						memberIdentityIds: REQUEST.member_identity_ids,
						deviceChoices: [
							{
								deviceId: CHOICE.device_id,
								ownershipBindingId: CHOICE.ownership_binding_id,
								keyFingerprint: CHOICE.key_fingerprint,
								decision,
							},
						],
					},
				},
			});
		},
	);

	it("accepts explicitly empty member and choice lists", () => {
		expect(parse({ ...REQUEST, member_identity_ids: [], device_choices: [] })).toMatchObject({
			ok: true,
			input: { contents: { memberIdentityIds: [], deviceChoices: [] } },
		});
	});

	it("preserves a non-UUID ownership binding ID for the later exact ledger check", () => {
		const bindingId = "reviewed-binding:A";
		expect(
			parse({ ...REQUEST, device_choices: [{ ...CHOICE, ownership_binding_id: bindingId }] }),
		).toMatchObject({
			ok: true,
			input: { contents: { deviceChoices: [{ ownershipBindingId: bindingId }] } },
		});
	});

	it("preserves case and normalization without treating distinct IDs as duplicates", () => {
		const ids = ["identity:a", "identity:A", "identity:é", "identity:e\u0301", 'a":"b'];
		expect(parse({ ...REQUEST, member_identity_ids: ids })).toMatchObject({
			ok: true,
			input: { contents: { memberIdentityIds: ids } },
		});
	});

	it.each([
		["null root", null],
		["array root", [REQUEST]],
		["unknown field", { ...REQUEST, next_revision: 2 }],
		["adopter in body", { ...REQUEST, adopted_by_device_id: "device:a" }],
		["adoption time in body", { ...REQUEST, adopted_at: "2026-12-10T00:00:00Z" }],
		["missing revision", { ...REQUEST, expected_revision: undefined }],
		["missing dry-run flag", { ...REQUEST, dry_run: undefined }],
		["string dry-run flag", { ...REQUEST, dry_run: "false" }],
		["unknown device mode", { ...REQUEST, device_mode: "all" }],
		["missing member list", { ...REQUEST, member_identity_ids: undefined }],
		["missing choice list", { ...REQUEST, device_choices: undefined }],
		["null member list", { ...REQUEST, member_identity_ids: null }],
		["object choice list", { ...REQUEST, device_choices: CHOICE }],
		["duplicate member IDs", { ...REQUEST, member_identity_ids: ["identity:a", "identity:a"] }],
		[
			"conflicting device choices",
			{
				...REQUEST,
				device_choices: [
					CHOICE,
					{ ...CHOICE, decision: "excluded", key_fingerprint: "b".repeat(64) },
				],
			},
		],
	])("rejects %s", (_label, input) => {
		expect(parse(input)).toEqual(INVALID);
	});

	it("accepts 500 members and rejects the 501st", () => {
		const ids = Array.from({ length: 501 }, (_, i) => `identity:${i}`);
		expect(parse({ ...REQUEST, member_identity_ids: ids.slice(0, 500) })).toMatchObject({
			ok: true,
		});
		expect(parse({ ...REQUEST, member_identity_ids: ids })).toEqual(INVALID);
	});

	it("accepts 500 device choices and rejects the 501st", () => {
		const choices = Array.from({ length: 501 }, (_, i) => ({
			...CHOICE,
			device_id: `device:${i}`,
		}));
		expect(parse({ ...REQUEST, device_choices: choices.slice(0, 500) })).toMatchObject({
			ok: true,
		});
		expect(parse({ ...REQUEST, device_choices: choices })).toEqual(INVALID);
	});

	it("matches the legacy Team setup device limit", () => {
		expect(TEAM_ROSTER_MAX_DEVICE_CHOICES).toBe(LEGACY_TEAM_SETUP_MAX_DEVICES);
	});
});

describe("Team roster IDs and choice pins", () => {
	it.each(["", " id", "id ", "a\u0000b", "a\u200db", "a\ud800b", "a".repeat(257), 3])(
		"rejects an invalid ID (%j) in each roster ID field",
		(id) => {
			expect(parse({ ...REQUEST, team_id: id })).toEqual(INVALID);
			expect(parse({ ...REQUEST, group_id: id })).toEqual(INVALID);
			expect(parse({ ...REQUEST, member_identity_ids: [id] })).toEqual(INVALID);
			expect(parse({ ...REQUEST, device_choices: [{ ...CHOICE, device_id: id }] })).toEqual(
				INVALID,
			);
			expect(
				parse({ ...REQUEST, device_choices: [{ ...CHOICE, ownership_binding_id: id }] }),
			).toEqual(INVALID);
		},
	);

	it.each([
		["null choice", null],
		["unknown choice field", { ...CHOICE, identity_id: "identity:a" }],
		["unknown decision", { ...CHOICE, decision: "pending" }],
		["missing binding pin", { ...CHOICE, ownership_binding_id: undefined }],
		[
			"binding pin with a trailing newline",
			{ ...CHOICE, ownership_binding_id: `${CHOICE.ownership_binding_id}\n` },
		],
		["missing fingerprint", { ...CHOICE, key_fingerprint: undefined }],
		["short fingerprint", { ...CHOICE, key_fingerprint: "a".repeat(63) }],
		["uppercase fingerprint", { ...CHOICE, key_fingerprint: "A".repeat(64) }],
		[
			"fingerprint with a trailing newline",
			{ ...CHOICE, key_fingerprint: `${CHOICE.key_fingerprint}\n` },
		],
		["non-hex fingerprint", { ...CHOICE, key_fingerprint: "g".repeat(64) }],
	])("rejects %s", (_label, item) => {
		expect(parse({ ...REQUEST, device_choices: [item] })).toEqual(INVALID);
	});
});

describe("Team roster wire bytes", () => {
	it("accepts pretty-printed JSON", () => {
		const result = parseTeamRosterRequest(encode(JSON.stringify(REQUEST, null, 2)));
		expect(result).toEqual(parse(REQUEST));
		expect(result).toMatchObject({ ok: true });
	});

	it.each(["0", "-0", "-1", "9007199254740991", "9007199254740992", "1.5", "1e999", '"1"', "true"])(
		"rejects revision token %s",
		(token) => {
			const json = JSON.stringify(REQUEST).replace(
				'"expected_revision":1',
				`"expected_revision":${token}`,
			);
			expect(parseTeamRosterRequest(encode(json))).toEqual(INVALID);
		},
	);

	it.each([
		['"team_id":"team:a"', '"team_id":"wrong","team_id":"team:a"'],
		['"decision":"included"', '"\\u0064ecision":"excluded","decision":"included"'],
	])("uses the final JSON property value for %s like the coordinator", (before, after) => {
		const json = JSON.stringify(REQUEST).replace(before, after);
		expect(parseTeamRosterRequest(encode(json))).toEqual(parse(REQUEST));
	});

	it("rejects malformed JSON, invalid UTF-8, and a BOM", () => {
		expect(parseTeamRosterRequest(encode("{"))).toEqual(INVALID);
		expect(parseTeamRosterRequest(Uint8Array.of(0xc3, 0x28))).toEqual(INVALID);
		expect(parseTeamRosterRequest(encode(`\uFEFF${JSON.stringify(REQUEST)}`))).toEqual(INVALID);
	});

	it("caps raw bytes before parsing, including a multibyte ID and trailing whitespace", () => {
		expect(TEAM_ROSTER_MAX_BODY_BYTES).toBe(3 * 1024 * 1024);
		const json = JSON.stringify({ ...REQUEST, team_id: "團隊" });
		const exact = json + " ".repeat(TEAM_ROSTER_MAX_BODY_BYTES - encode(json).byteLength);
		expect(parseTeamRosterRequest(encode(exact))).toMatchObject({ ok: true });
		expect(parseTeamRosterRequest(encode(`${exact} `))).toEqual({
			ok: false,
			error: "body_too_large",
		});
	});
});
