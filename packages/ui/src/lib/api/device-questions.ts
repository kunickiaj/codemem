/* What only a person can answer about a paired device: whether it is theirs, and whether another
 * key than before belongs to it. An answer names the question that this page showed. */

import { fetchJson, payloadError, readJsonPayload } from "./internal";

export interface DeviceQuestion {
	kind: "approve_key" | "confirm_own_device";
	device_id: string;
	name: string | null;
	fingerprint: string;
	earlier_fingerprints: string[];
	/** Whether the device is assigned to the person who is asked. */
	assigned: boolean;
	/** Names the question exactly as it was shown. The answer sends it back. */
	revision: string;
}

const PATH = "/api/sync/devices/questions";

const NETWORK_VIEWER =
	"This Viewer listens on the network, so it can't store the answer. Use a Viewer on the same machine or the codemem CLI.";

const FAILURES = new Map([
	["device_changed", "This device's details changed. Check them again below."],
	["local_viewer_required", NETWORK_VIEWER],
	["viewer_network_admin_disabled", NETWORK_VIEWER],
]);

export async function loadDeviceQuestions(): Promise<DeviceQuestion[]> {
	const { items } = await fetchJson<{ items?: DeviceQuestion[] }>(PATH);
	if (!Array.isArray(items)) throw new Error("device_questions_invalid");
	return items;
}

export async function answerDeviceQuestion(question: DeviceQuestion): Promise<void> {
	const response = await fetch(PATH, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ revision: question.revision }),
	});
	if (response.ok) return;
	const { payload } = await readJsonPayload(response);
	throw new Error(
		FAILURES.get(payloadError(payload) ?? "") ?? "The answer wasn't stored. Try again.",
	);
}
