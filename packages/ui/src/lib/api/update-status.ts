import type { ReadRequestOptions } from "../read-request";
import { fetchJson } from "./internal";
import type { UpdateStatus } from "./types";

export async function loadUpdateStatus(options: ReadRequestOptions = {}): Promise<UpdateStatus> {
	return fetchJson<UpdateStatus>("/api/update-status", options);
}

export function unavailableUpdateStatus(error: unknown): UpdateStatus {
	return {
		unavailable: true,
		current_version: "unknown",
		channel: null,
		latest_version: null,
		update_available: false,
		first_seen_at: null,
		checked_at: null,
		stale: false,
		install_kind: "unknown",
		auto_update_eligible: false,
		recommended_action: "Check network access and try again.",
		newer_stable_version: null,
		newer_stable_action: null,
		error: error instanceof Error ? error.message : "Update status request failed.",
	};
}
