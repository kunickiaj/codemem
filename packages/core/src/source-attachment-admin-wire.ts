import {
	readAttachmentWireKey,
	type TestAttachmentApprovalRequest,
} from "./coordinator-source-attachment-types.js";

export const TEST_SOURCE_ATTACHMENT_ADMIN_PATH = "/v1/project-moves/test-attachment";

export function readTestAttachmentApprovalRequest(
	data: Record<string, unknown> | null,
): TestAttachmentApprovalRequest | null {
	if (!data) return null;
	const key = readAttachmentWireKey(data);
	const { action, create_destination, recipient_device_ids, approved_manifest } = data;
	if (
		!key ||
		(create_destination !== undefined && create_destination !== true) ||
		recipient_device_ids !== null
	)
		return null;
	const candidate = { key, createDestination: create_destination === true };
	const fields = 7 + (candidate.createDestination ? 1 : 0);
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
