import {
	readAttachmentWireKey,
	type SourceAttachmentApprovalRequest,
	type SourceAttachmentCandidate,
	type SourceAttachmentCommitRequest,
} from "./coordinator-source-attachment-types.js";

export const TEST_SOURCE_ATTACHMENT_ADMIN_PATH = "/v1/project-moves/test-attachment";
/** The admin's preview, prepare and commit of one Space's Project. */
export const SOURCE_ATTACHMENT_ADMIN_PATH = "/v1/project-moves/source-attachment";

const MAX_EXCLUDED_DEVICES = 64;

export function readSourceAttachmentAdminRequest(
	data: Record<string, unknown> | null,
): SourceAttachmentApprovalRequest | SourceAttachmentCommitRequest | null {
	if (!data) return null;
	const key = readAttachmentWireKey(data);
	const { action, create_destination, recipient_device_ids, approved_manifest } = data;
	if (!key || (create_destination !== undefined && create_destination !== true)) return null;
	const excluded = readExcluded(data, { createDestination: create_destination === true });
	if (!excluded) return null;
	const candidate: SourceAttachmentCandidate = {
		key,
		createDestination: create_destination === true,
		...(excluded.ids.length && { excludedDeviceIds: excluded.ids }),
	};
	const fields = 7 + (candidate.createDestination ? 1 : 0) + excluded.fields;
	if (action === "commit") return readCommit(data, candidate, fields);
	if (recipient_device_ids !== null) return null;
	if (action === "preview" && Object.keys(data).length === fields) return { ...candidate, action };
	if (
		action === "prepare" &&
		Object.keys(data).length === fields + 1 &&
		typeof approved_manifest === "string" &&
		approved_manifest.length > 0
	)
		return { ...candidate, action, approvedManifest: approved_manifest };
	return null;
}

/** Exclusions only apply to a Project this request creates. An empty list is not sent. */
function readExcluded(
	data: Record<string, unknown>,
	{ createDestination }: { createDestination: boolean },
): { ids: string[]; fields: number } | null {
	if (!("excluded_device_ids" in data)) return { ids: [], fields: 0 };
	const value = data.excluded_device_ids;
	if (
		!createDestination ||
		!validDeviceIds(value) ||
		value.length === 0 ||
		value.length > MAX_EXCLUDED_DEVICES
	)
		return null;
	return { ids: value.toSorted(), fields: 1 };
}

function readCommit(
	data: Record<string, unknown>,
	candidate: SourceAttachmentCandidate,
	fields: number,
): SourceAttachmentCommitRequest | null {
	const { source_generation: generation, recipient_device_ids: recipients } = data;
	// The prepared approval already binds the exclusions. A commit names its recipients instead.
	if (
		candidate.excludedDeviceIds ||
		Object.keys(data).length !== fields + 1 ||
		typeof generation !== "number" ||
		!Number.isSafeInteger(generation) ||
		generation <= 0 ||
		!(recipients === null || (validDeviceIds(recipients) && recipients.length > 0))
	)
		return null;
	return {
		...candidate,
		action: "commit",
		sourceGeneration: generation,
		recipientDeviceIds: recipients,
	};
}

function validDeviceIds(value: unknown): value is string[] {
	return (
		Array.isArray(value) &&
		new Set(value).size === value.length &&
		value.every(
			(id) =>
				typeof id === "string" &&
				id.length > 0 &&
				id.length <= 256 &&
				id === id.trim() &&
				!id.includes("\0"),
		)
	);
}
