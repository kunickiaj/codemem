import type { TeamRosterContents } from "./coordinator-team-roster.js";
import { isStrictRecipientPolicyId } from "./recipient-policy-identifiers.js";

// Match the legacy setup device ceiling. Allow fully escaped JSON for both
// full lists. Storage re-encodes the decoded lists, so wire escaping does not
// grow the SQL bindings. These are roster input limits, not fan-out limits.
export const TEAM_ROSTER_MAX_BODY_BYTES = 3 * 1024 * 1024;
export const TEAM_ROSTER_MAX_MEMBERS = 500;
export const TEAM_ROSTER_MAX_DEVICE_CHOICES = 500;

const REQUEST_FIELDS = [
	"team_id",
	"group_id",
	"expected_revision",
	"dry_run",
	"device_mode",
	"member_identity_ids",
	"device_choices",
] as const;
const CHOICE_FIELDS = ["device_id", "ownership_binding_id", "key_fingerprint", "decision"] as const;
const FINGERPRINT = /^[a-f0-9]{64}$/u;

interface TeamRosterRequest {
	target: { teamId: string; groupId: string };
	/** Null requests first adoption. The signed adopter is supplied outside this body. */
	expectedRevision: number | null;
	dryRun: boolean;
	contents: TeamRosterContents;
}

type ParseResult =
	| { ok: true; input: TeamRosterRequest }
	| { ok: false; error: "invalid_input" | "body_too_large" };
type Choice = TeamRosterContents["deviceChoices"][number];

function exactRecord<K extends string>(
	value: unknown,
	fields: readonly K[],
): value is Record<K, unknown> {
	return (
		value !== null &&
		typeof value === "object" &&
		!Array.isArray(value) &&
		Object.keys(value).length === fields.length &&
		fields.every((field) => Object.hasOwn(value, field))
	);
}

function isRosterId(value: unknown): value is string {
	// An escaped lone surrogate can survive JSON.parse but change during UTF-8 encoding.
	return isStrictRecipientPolicyId(value) && value.isWellFormed();
}

function isExpectedRevision(value: unknown): value is number | null {
	return (
		value === null ||
		(typeof value === "number" &&
			Number.isSafeInteger(value) &&
			value > 0 &&
			value < Number.MAX_SAFE_INTEGER)
	);
}

function readMembers(value: unknown): string[] | null {
	if (!Array.isArray(value) || value.length > TEAM_ROSTER_MAX_MEMBERS) return null;
	if (!value.every(isRosterId) || new Set(value).size !== value.length) return null;
	return value;
}

function readChoice(value: unknown): Choice | null {
	if (!exactRecord(value, CHOICE_FIELDS)) return null;
	const {
		device_id: deviceId,
		ownership_binding_id: ownershipBindingId,
		key_fingerprint: keyFingerprint,
		decision,
	} = value;
	if (!isRosterId(deviceId) || !isRosterId(ownershipBindingId)) return null;
	if (decision !== "included" && decision !== "excluded") return null;
	if (
		typeof keyFingerprint !== "string" ||
		keyFingerprint.length !== 64 ||
		!FINGERPRINT.test(keyFingerprint)
	)
		return null;
	return { deviceId, ownershipBindingId, keyFingerprint, decision };
}

function readChoices(value: unknown): Choice[] | null {
	if (!Array.isArray(value) || value.length > TEAM_ROSTER_MAX_DEVICE_CHOICES) return null;
	const ids = new Set<string>();
	const choices: Choice[] = [];
	for (const item of value) {
		const choice = readChoice(item);
		if (!choice || ids.has(choice.deviceId)) return null;
		ids.add(choice.deviceId);
		choices.push(choice);
	}
	return choices;
}

function readRequest(data: unknown): TeamRosterRequest | null {
	if (!exactRecord(data, REQUEST_FIELDS)) return null;
	const {
		team_id: teamId,
		group_id: groupId,
		expected_revision: expectedRevision,
		dry_run: dryRun,
		device_mode: deviceMode,
	} = data;
	if (!isRosterId(teamId) || !isRosterId(groupId)) return null;
	if (!isExpectedRevision(expectedRevision) || typeof dryRun !== "boolean") return null;
	if (deviceMode !== "person_all_devices" && deviceMode !== "reviewed_allowlist") return null;
	const memberIdentityIds = readMembers(data.member_identity_ids);
	const deviceChoices = readChoices(data.device_choices);
	if (!memberIdentityIds || !deviceChoices) return null;
	return {
		target: { teamId, groupId },
		expectedRevision,
		dryRun,
		contents: {
			deviceMode,
			memberIdentityIds,
			deviceChoices,
		},
	};
}

/** Validates the proposal only. The write must verify choice pins and the signed adopter. */
export function parseTeamRosterRequest(raw: Uint8Array): ParseResult {
	if (raw.byteLength > TEAM_ROSTER_MAX_BODY_BYTES) return { ok: false, error: "body_too_large" };
	try {
		const json = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
		const input = readRequest(JSON.parse(json));
		if (input) return { ok: true, input };
	} catch {
		return { ok: false, error: "invalid_input" };
	}
	return { ok: false, error: "invalid_input" };
}
