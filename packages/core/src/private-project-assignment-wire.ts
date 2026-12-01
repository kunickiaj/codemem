import {
	type AttachmentKey,
	attachmentWireKey,
	readAttachmentWireKey,
} from "./coordinator-source-attachment-types.js";
import {
	legacySourceGenerationFields,
	legacySourceResponseMatches,
	readLegacySourceQueryAdmission,
} from "./legacy-source-generation-wire.js";

export const PRIVATE_PROJECT_ASSIGNMENT_PATH = "/v1/project-assignment";

export function privateAssignmentFields(key: AttachmentKey, generation: number) {
	return {
		...attachmentWireKey(key),
		scope_id: key.sourceScopeId,
		...legacySourceGenerationFields(key.sourceScopeId, {
			sourceScopeId: key.sourceScopeId,
			generation,
		}),
	};
}

export function readPrivateAssignmentQuery(query: URLSearchParams) {
	if (query.size !== 7) return null;
	const key = readAttachmentWireKey(Object.fromEntries(query));
	if (!key) return null;
	try {
		const admission = readLegacySourceQueryAdmission(key.sourceScopeId, query);
		if (!admission?.generation) return null;
		return {
			key,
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
		!Object.entries(attachmentWireKey(key)).every(
			([field, expected]) => payload[field] === expected,
		)
	)
		return;
	const name = payload.project_name;
	if (typeof name === "string" || name === null) return name;
}
