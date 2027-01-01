/* Which stored copy of a memory this device uses. Core decides what can be chosen. A choice sends
 * back `shown`, so the Viewer stores it only for the copies that the person saw. */

import type {
	CopiesToCompare,
	CopyWithAnswer,
	DeviceCopyChoices,
	SetAsideCopy,
	ShowCopyResult,
} from "@codemem/core";
import { fetchJson, payloadError, readJsonPayload } from "./internal";

export type { CopyWithAnswer, DeviceCopyChoices, SetAsideCopy };
export type ComparedCopies = Extract<CopiesToCompare, { status: "copies" }>;

export interface DeviceCopies {
	/** Whether this Viewer can store a choice. Otherwise only the command can. */
	can_choose: boolean;
	devices: DeviceCopyChoices[];
	not_used: { copies: SetAsideCopy[]; total: number };
}

export interface ChosenCopy {
	set_aside: number[];
	reads_again: boolean;
}

const PATH = "/api/memories/copies";
const LOCAL_ONLY =
	"You can choose a copy only in a Viewer that other computers can't reach. Nothing was stored.";
const BUSY = "Codemem is saving other changes. Nothing was stored. Try again.";
const GONE = "This memory is no longer available. Refresh the page.";

const CHOICE_FAILURES = new Map([
	["local_viewer_required", LOCAL_ONLY],
	["busy", BUSY],
	["not_found", GONE],
	["not_saved", "Your choice wasn't stored. Try again."],
]);
/** The other refusals all mean that the dialog showed something else than what is stored now. */
const CHANGED =
	"The copies changed after they were shown. Nothing was stored. Check them, then choose again.";
// The answer may have been lost after the choice was stored, so this doesn't claim either.
const UNKNOWN_CHOICE =
	"Could not confirm that your choice was stored. The copies below are as they are now.";

const SHOW_FAILURES = new Map([
	["local_viewer_required", LOCAL_ONLY],
	["busy", BUSY],
	["not_found", GONE],
	["not_set_aside", "This copy is already shown on this device."],
]);
const SHOW_FAILED = "Could not confirm that the copy is shown again. Try again.";

/** Null when there is nothing to choose. */
export async function loadCopies(
	memoryId: number,
	signal?: AbortSignal,
): Promise<ComparedCopies | null> {
	const response = await fetch(`${PATH}?memory_id=${memoryId}`, {
		signal: signal ?? AbortSignal.timeout(30_000),
	});
	const { payload } = await readJsonPayload<CopiesToCompare>(response);
	if (!response.ok) {
		const known = new Map([
			["not_found", GONE],
			["local_viewer_required", LOCAL_ONLY],
		]);
		throw new Error(known.get(payloadError(payload) ?? "") ?? "Could not load the copies.");
	}
	if (payload.status === "nothing_to_choose") return null;
	if (payload.status !== "copies" || !Array.isArray(payload.copies))
		throw new Error("Could not load the copies.");
	return payload;
}

/** Sends a change. `other` is said for an answer without a known error, `lost` for no answer. */
async function send<T>(
	action: "use" | "show",
	body: Record<string, unknown>,
	{ known, other, lost }: { known: Map<string, string>; other: string; lost: string },
): Promise<T> {
	let response: Response;
	let payload: T;
	try {
		response = await fetch(`${PATH}/${action}`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			signal: AbortSignal.timeout(30_000),
			body: JSON.stringify(body),
		});
		({ payload } = await readJsonPayload<T>(response));
	} catch {
		throw new Error(lost);
	}
	if (response.ok) return payload;
	const code = payloadError(payload) ?? "";
	throw new Error(known.get(code) ?? (response.status === 409 ? other : lost));
}

export const useCopy = (memoryId: number, shown: string): Promise<ChosenCopy> =>
	send(
		"use",
		{ memory_id: memoryId, shown },
		{ known: CHOICE_FAILURES, other: CHANGED, lost: UNKNOWN_CHOICE },
	);

export const showCopy = (memoryId: number): Promise<Extract<ShowCopyResult, { status: "shown" }>> =>
	send(
		"show",
		{ memory_id: memoryId },
		{ known: SHOW_FAILURES, other: SHOW_FAILED, lost: SHOW_FAILED },
	);

export const loadDeviceCopies = (signal?: AbortSignal): Promise<DeviceCopies> =>
	fetchJson<DeviceCopies>("/api/sync/devices/copies", { signal });
