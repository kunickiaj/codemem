import type { AttachmentKey } from "./coordinator-source-attachment-types.js";

export interface LegacySourceHistoryEntry {
	key: AttachmentKey;
	sourceGeneration: number;
	state: "prepared" | "committed" | "cancelled";
	initiatorDeviceId: string;
	initiatorKeyId: string;
	participantDeviceIds: string[];
	createsDestination?: true;
}

export interface LegacySourceHistory {
	version: 2;
	complete: true;
	groupId: string;
	sourceScopeId: string;
	sourceGeneration: number;
	entries: LegacySourceHistoryEntry[];
}

export interface LegacySourceHistoryRequest {
	groupId: string;
	sourceScopeId: string;
	nonce: string;
}

export type RequestBoundLegacySourceHistory = LegacySourceHistory & { request_nonce: string };

export const MAX_LEGACY_SOURCE_HISTORY = 512;

function id(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= 256 &&
		value === value.trim() &&
		!value.includes("\0")
	);
}

function record(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function entry(
	raw: unknown,
	expected: { groupId: string; sourceScopeId: string; generation: number; last: boolean },
): LegacySourceHistoryEntry {
	const row = record(raw);
	const key = record(row?.key);
	const { groupId, sourceScopeId, generation, last } = expected;
	if (
		!row ||
		!key ||
		key.groupId !== groupId ||
		key.sourceScopeId !== sourceScopeId ||
		!id(key.attemptId) ||
		!id(key.assignmentId) ||
		!id(key.destinationScopeId) ||
		key.attemptId === key.assignmentId ||
		key.destinationScopeId === sourceScopeId ||
		row.sourceGeneration !== generation
	)
		throw new Error("legacy_source_history_invalid_entry");
	const state = row.state;
	if (state !== "committed" && state !== "cancelled" && !(state === "prepared" && last))
		throw new Error("legacy_source_history_invalid_state");
	const members: unknown = row.participantDeviceIds;
	if (
		!Array.isArray(members) ||
		!members.length ||
		!members.every((member) => id(member) && member !== "local") ||
		new Set(members).size !== members.length ||
		!id(row.initiatorDeviceId) ||
		typeof row.initiatorKeyId !== "string" ||
		!/^[a-f0-9]{64}$/u.test(row.initiatorKeyId)
	)
		throw new Error("legacy_source_history_invalid_cohort");
	return {
		key: {
			groupId,
			sourceScopeId,
			attemptId: key.attemptId,
			assignmentId: key.assignmentId,
			destinationScopeId: key.destinationScopeId,
		},
		sourceGeneration: generation,
		state,
		initiatorDeviceId: row.initiatorDeviceId,
		initiatorKeyId: row.initiatorKeyId,
		participantDeviceIds: members.toSorted(),
		...(row.createsDestination === true && { createsDestination: true }),
	};
}

/** A reader needs the entire ordered history. A complete empty history has generation zero. */
export function parseLegacySourceHistory(
	raw: unknown,
	groupId: string,
	sourceScopeId: string,
): LegacySourceHistory {
	const history = record(raw);
	const rows = history?.entries;
	if (
		history?.version !== 2 ||
		history.complete !== true ||
		history.groupId !== groupId ||
		history.sourceScopeId !== sourceScopeId ||
		!Array.isArray(rows) ||
		rows.length > MAX_LEGACY_SOURCE_HISTORY ||
		history.sourceGeneration !== rows.length
	)
		throw new Error("legacy_source_history_incomplete");
	const entries = rows.map((row, index) =>
		entry(row, {
			groupId,
			sourceScopeId,
			generation: index + 1,
			last: index === rows.length - 1,
		}),
	);
	if (new Set(entries.map(({ key }) => key.attemptId)).size !== entries.length)
		throw new Error("legacy_source_history_duplicate_attempt");
	return {
		version: 2,
		complete: true,
		groupId,
		sourceScopeId,
		sourceGeneration: rows.length,
		entries,
	};
}

/** Validate the response to an authenticated request, including its exact group and source. */
export function parseRequestBoundLegacySourceHistory(
	value: unknown,
	{ groupId, sourceScopeId, nonce }: LegacySourceHistoryRequest,
): RequestBoundLegacySourceHistory {
	if (!nonce || record(value)?.request_nonce !== nonce)
		throw new Error("legacy_source_history_unbound");
	return { ...parseLegacySourceHistory(value, groupId, sourceScopeId), request_nonce: nonce };
}
