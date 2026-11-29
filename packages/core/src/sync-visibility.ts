import { fromJson } from "./db.js";

export function syncVisibilityAllowed(payload: Record<string, unknown> | null): boolean {
	if (!payload) return false;
	const visibility = String(payload.visibility ?? "")
		.trim()
		.toLowerCase();
	const metadata =
		payload.metadata_json &&
		typeof payload.metadata_json === "object" &&
		!Array.isArray(payload.metadata_json)
			? (payload.metadata_json as Record<string, unknown>)
			: {};
	const metadataVisibility = String(metadata.visibility ?? "")
		.trim()
		.toLowerCase();
	// Legacy payloads without a visibility in either field are sync-eligible.
	const effectiveVisibility = visibility || metadataVisibility;
	return !effectiveVisibility || effectiveVisibility === "shared";
}

export function storedSyncVisibilityAllowed(row: {
	visibility: string | null;
	metadata_json: string | null;
}): boolean {
	return syncVisibilityAllowed({ ...row, metadata_json: fromJson(row.metadata_json) });
}
