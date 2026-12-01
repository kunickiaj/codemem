import type { AttachmentKey } from "./coordinator-source-attachment-types.js";
import {
	legacySourceGenerationFields,
	legacySourceResponseMatches,
	readLegacySourceQueryAdmission,
} from "./legacy-source-generation-wire.js";

export const PRIVATE_PROJECT_ASSIGNMENT_PATH = "/v1/project-assignment";

function assignmentKeyFields(key: AttachmentKey) {
	return {
		group_id: key.groupId,
		source_scope_id: key.sourceScopeId,
		destination_scope_id: key.destinationScopeId,
		attempt_id: key.attemptId,
		assignment_id: key.assignmentId,
	};
}

export function privateAssignmentFields(key: AttachmentKey, generation: number) {
	return {
		...assignmentKeyFields(key),
		scope_id: key.sourceScopeId,
		...legacySourceGenerationFields(key.sourceScopeId, {
			sourceScopeId: key.sourceScopeId,
			generation,
		}),
	};
}

function readId(query: URLSearchParams, field: string): string | null {
	const [value, extra] = query.getAll(field);
	if (
		!value ||
		extra !== undefined ||
		value.length > 256 ||
		value !== value.trim() ||
		value.includes("\0")
	)
		return null;
	return value;
}

export function readPrivateAssignmentQuery(query: URLSearchParams) {
	const groupId = readId(query, "group_id");
	const sourceScopeId = readId(query, "source_scope_id");
	const destinationScopeId = readId(query, "destination_scope_id");
	const attemptId = readId(query, "attempt_id");
	const assignmentId = readId(query, "assignment_id");
	if (
		query.size !== 7 ||
		!groupId ||
		!sourceScopeId ||
		!destinationScopeId ||
		!attemptId ||
		!assignmentId ||
		sourceScopeId === destinationScopeId ||
		attemptId === assignmentId
	)
		return null;
	try {
		const admission = readLegacySourceQueryAdmission(sourceScopeId, query);
		if (!admission?.generation) return null;
		return {
			key: { groupId, sourceScopeId, destinationScopeId, attemptId, assignmentId },
			sourceGeneration: admission.generation,
		};
	} catch {
		return null;
	}
}

/** undefined means refusal or malformed response. null is an authorized unnamed Project. */
export function readPrivateAssignmentName(
	payload: Record<string, unknown>,
	key: AttachmentKey,
	generation: number,
): string | null | undefined {
	if (payload.error !== undefined) return;
	if (!legacySourceResponseMatches({ sourceScopeId: key.sourceScopeId, generation }, payload))
		return;
	if (
		!Object.entries(assignmentKeyFields(key)).every(
			([field, expected]) => payload[field] === expected,
		)
	)
		return;
	const name = payload.project_name;
	if (typeof name === "string" || name === null) return name;
}
