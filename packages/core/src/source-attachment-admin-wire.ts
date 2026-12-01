import {
	readAttachmentWireKey,
	type TestAttachmentApprovalRequest,
	type TestAttachmentCandidate,
	type TestAttachmentCommitRequest,
} from "./coordinator-source-attachment-types.js";

export const TEST_SOURCE_ATTACHMENT_ADMIN_PATH = "/v1/project-moves/test-attachment";

export function readTestAttachmentAdminRequest(
	data: Record<string, unknown> | null,
): TestAttachmentApprovalRequest | TestAttachmentCommitRequest | null {
	if (!data) return null;
	const key = readAttachmentWireKey(data);
	const { action, create_destination, recipient_device_ids, approved_manifest } = data;
	if (!key || (create_destination !== undefined && create_destination !== true)) return null;
	const candidate = { key, createDestination: create_destination === true };
	const fields = 7 + (candidate.createDestination ? 1 : 0);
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

function readCommit(
	data: Record<string, unknown>,
	candidate: TestAttachmentCandidate,
	fields: number,
): TestAttachmentCommitRequest | null {
	const { source_generation: generation, recipient_device_ids: recipients } = data;
	if (
		Object.keys(data).length !== fields + 1 ||
		typeof generation !== "number" ||
		!Number.isSafeInteger(generation) ||
		generation <= 0 ||
		!validRecipients(recipients)
	)
		return null;
	return {
		...candidate,
		action: "commit",
		sourceGeneration: generation,
		recipientDeviceIds: recipients,
	};
}

function validRecipients(value: unknown): value is string[] | null {
	if (value === null) return true;
	return (
		Array.isArray(value) &&
		value.length > 0 &&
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
