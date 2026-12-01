import { readSourceAttachmentAck } from "./source-attachment-ack-wire.js";

export const SOURCE_ATTACHMENT_RECOVERY_PATH = "/v1/project-moves/recovery";

export function readSourceAttachmentRecovery(data: Record<string, unknown> | null) {
	if (!data) return null;
	const { action, ...ack } = data;
	if (action !== "inspect" && action !== "cancel_expired") return null;
	const request = readSourceAttachmentAck(ack);
	return request ? ({ ...request, action } as const) : null;
}
