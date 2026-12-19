/* Observer/config endpoints — observer connectivity status, and the
 * load/save cycle for the settings tab's editable config. saveConfig
 * keeps its own JSON-parse fallback so partial failures still surface
 * the raw response body as an error message. */

import type { ReadRequestOptions } from "../read-request";
import { fetchJson, payloadError } from "./internal";
import { CoordinatorJoinConfirmationRequiredError } from "./sync";

export async function loadObserverStatus(options: ReadRequestOptions = {}): Promise<unknown> {
	return fetchJson("/api/observer-status", options);
}

export async function loadConfig(options: ReadRequestOptions = {}): Promise<unknown> {
	return fetchJson("/api/config", options);
}

export async function applyObserverConfig(): Promise<unknown> {
	const response = await fetch("/api/config/apply-observer", { method: "POST" });
	const payload: unknown = await response.json();
	if (!response.ok)
		throw new Error(payloadError(payload) || "Observer settings could not be applied");
	return payload;
}

export async function saveConfig(
	payload: Record<string, unknown>,
	options: { confirmCoordinatorJoin?: boolean } = {},
): Promise<unknown> {
	const body = options.confirmCoordinatorJoin
		? { config: payload, confirm_coordinator_join: true }
		: payload;
	const resp = await fetch("/api/config", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	const text = await resp.text();
	let parsed: unknown = null;
	if (text) {
		try {
			parsed = JSON.parse(text);
		} catch {}
	}
	if (!resp.ok) {
		const message = payloadError(parsed) || text || "request failed";
		const refusal = parsed as { detail?: unknown; paired_devices?: unknown } | null;
		if (message === "coordinator_join_confirmation_required")
			throw new CoordinatorJoinConfirmationRequiredError(
				typeof refusal?.detail === "string" ? refusal.detail : message,
				refusal?.paired_devices,
			);
		throw new Error(message);
	}
	return parsed;
}
