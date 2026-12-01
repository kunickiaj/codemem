import {
	type AttachmentKey,
	attachmentWireKey,
	readAttachmentWireKey,
} from "./coordinator-source-attachment-types.js";

export const SOURCE_ATTACHMENT_ACK_PATH = "/v1/project-moves/ack";

export function sourceAttachmentAckFields(key: AttachmentKey, sourceGeneration: number) {
	return { ...attachmentWireKey(key), source_generation: sourceGeneration };
}

export function readSourceAttachmentAck(data: Record<string, unknown> | null) {
	if (!data || Object.keys(data).length !== 6) return null;
	const key = readAttachmentWireKey(data);
	const sourceGeneration = data.source_generation;
	if (
		!key ||
		typeof sourceGeneration !== "number" ||
		!Number.isSafeInteger(sourceGeneration) ||
		sourceGeneration <= 0
	)
		return null;
	return { key, sourceGeneration };
}
