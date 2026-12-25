/* Memory + summary + pack-trace endpoints — paginated list fetches
 * keyed off the current project, visibility toggles and forget
 * actions on individual memories, and the pack-trace debug call used
 * by the Inspector. */

import type { FeedContextResponse } from "@codemem/core/feed-contract";
import { fetchFeedCursorPage, validateFeedPagination } from "./feed-request";
import { buildProjectParams, fetchJson, payloadError, readJsonPayload } from "./internal";
import type { PackTrace, PaginatedResponse } from "./types";

type FeedPageOptions = {
	limit?: number;
	offset?: number;
	scope?: string;
	q?: string;
	signal?: AbortSignal;
	view?: "feed";
	paging?: "cursor";
	cursor?: string;
};

async function loadFeedPage(
	endpoint: string,
	project: string,
	options?: FeedPageOptions,
): Promise<PaginatedResponse> {
	const query = buildProjectParams(
		project,
		options?.limit,
		options?.paging === "cursor" ? undefined : options?.offset,
		options?.scope,
		options?.q,
	);
	const params = new URLSearchParams(query);
	if (options?.view === "feed") params.set("view", "feed");
	if (options?.paging === "cursor") {
		params.set("paging", "cursor");
		if (options.cursor !== undefined) params.set("cursor", options.cursor);
		return fetchFeedCursorPage(`${endpoint}?${params}`, { signal: options.signal });
	}
	return validateFeedPagination(
		await fetchJson<PaginatedResponse>(`${endpoint}?${params}`, {
			signal: options?.signal,
		}),
	);
}

export async function loadMemories(project: string): Promise<PaginatedResponse> {
	return loadMemoriesPage(project);
}

export async function loadMemoriesPage(
	project: string,
	options?: FeedPageOptions,
): Promise<PaginatedResponse> {
	return loadFeedPage("/api/observations", project, options);
}

export type MemoryCorrection = {
	audience: {
		space: string | null;
		devices: number;
		held: boolean;
		/** No Project record on the device matches the memory, so a correction is refused. */
		needsProjectConfirmation?: boolean;
		/** The memory and its session name different Projects, so a correction is refused. */
		projectsConflict?: boolean;
		token: string;
	} | null;
	revision: number;
	visibility: "private" | "shared";
	body: string;
	history: Array<{ before: string; after: string; changedAt: string }>;
};

type CorrectionEdit = Omit<MemoryCorrection, "history" | "audience"> & {
	audienceToken?: string;
	start: number;
	end: number;
	replacement: string;
};

export class CorrectionError extends Error {}

export const NO_MATCHING_PROJECT_RECORD =
	"You can’t correct this shared memory because no Project record on this device matches it. In Projects, a coordinator admin can select the Project’s entry in the Space column to open Choose Space, choose the intended Space, and approve the memory’s recorded Git remote if appropriate. Then sync this device, reopen the memory and try again. If the memory has no recorded Git remote, you may not be able to correct it while it’s shared.";

export const CONFLICTING_PROJECT_NAMES =
	"You can’t correct this shared memory because it’s recorded under two different Projects, and codemem can’t confirm which devices may receive it. This device won’t send it to other devices. You can still read or forget it. To correct it on this device only, first change it to Only me.";

async function conflictMessage(response: Response) {
	const { payload } = await readJsonPayload<{ code?: unknown } | null>(response);
	if (payload?.code === "project_confirmation_required") return NO_MATCHING_PROJECT_RECORD;
	if (payload?.code === "project_names_conflict") return CONFLICTING_PROJECT_NAMES;
	return "The memory or its audience changed, or sync is paused. Check sync and reopen the memory.";
}

function validAudience({ visibility, audience }: MemoryCorrection) {
	if (visibility === "private") return audience === null;
	return (
		audience &&
		typeof audience.held === "boolean" &&
		typeof audience.token === "string" &&
		/^[a-f0-9]{64}$/.test(audience.token) &&
		Number.isSafeInteger(audience.devices) &&
		audience.devices >= 0 &&
		(audience.space === null ||
			(typeof audience.space === "string" && audience.space.trim().length > 0))
	);
}

export async function requestMemoryCorrection(
	memoryId: number,
	options: { signal: AbortSignal } | { edit: CorrectionEdit },
): Promise<MemoryCorrection | null> {
	const response = await fetch("/api/memories/correction", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		signal: "signal" in options ? options.signal : AbortSignal.timeout(30_000),
		body: JSON.stringify({ memory_id: memoryId, ...("edit" in options ? options.edit : {}) }),
	});
	if (response.status === 404) return null;
	if (response.status === 409) throw new CorrectionError(await conflictMessage(response));
	if (response.status === 400)
		throw new CorrectionError("Check the selected text and replacement, then try again.");
	if (!response.ok) throw new Error("Refresh the Feed and try again.");
	const data: MemoryCorrection = await response.json();
	if (
		!Number.isSafeInteger(data?.revision) ||
		data.revision < 1 ||
		!["private", "shared"].includes(data.visibility) ||
		!validAudience(data) ||
		typeof data.body !== "string" ||
		!Array.isArray(data.history)
	)
		throw new Error("Refresh the Feed and try again.");
	return data;
}

export async function updateMemoryVisibility(
	memoryId: number,
	visibility: "private" | "shared",
): Promise<{ item?: unknown }> {
	const resp = await fetch("/api/memories/visibility", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ memory_id: memoryId, visibility }),
	});
	const { text, payload } = await readJsonPayload<{ item?: unknown }>(resp);
	if (!resp.ok) throw new Error(payloadError(payload) || text || "request failed");
	return payload;
}

export async function forgetMemory(memoryId: number): Promise<{ status?: string }> {
	const resp = await fetch("/api/memories/forget", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ memory_id: memoryId }),
	});
	const { text, payload } = await readJsonPayload<{ status?: string }>(resp);
	if (!resp.ok) throw new Error(payloadError(payload) || text || "request failed");
	return payload;
}

export async function loadSummaries(project: string): Promise<PaginatedResponse> {
	return loadSummariesPage(project);
}

export async function loadSummariesPage(
	project: string,
	options?: FeedPageOptions,
): Promise<PaginatedResponse> {
	return loadFeedPage("/api/summaries", project, options);
}

export async function loadMemoryContext(options: {
	id: number;
	project?: string;
	scope?: string;
	q?: string;
	classification?: "observation" | "summary";
	signal?: AbortSignal;
}): Promise<FeedContextResponse> {
	if (!Number.isSafeInteger(options.id) || options.id <= 0) {
		throw new Error("Invalid memory id.");
	}
	const query = new URLSearchParams();
	for (const key of ["project", "scope", "q", "classification"] as const) {
		if (options[key] !== undefined) query.set(key, options[key]);
	}
	try {
		const result = await fetchJson<unknown>(`/api/memory/${options.id}/context?${query}`, {
			signal: options.signal,
			cache: "no-store",
		});
		if (!result || typeof result !== "object") throw new Error("Invalid context response.");
		const response = result as Partial<FeedContextResponse>;
		if (
			!Number.isSafeInteger(response.id) ||
			response.id !== options.id ||
			typeof response.revision !== "string" ||
			typeof response.context !== "string"
		) {
			throw new Error("Invalid context response.");
		}
		return { id: Number(response.id), revision: response.revision, context: response.context };
	} catch {
		// Fetch failures can include URLs containing the user's search text.
		if (options.signal?.aborted) throw new DOMException("Request aborted", "AbortError");
		throw new Error("Full context unavailable. Try again.");
	}
}

export async function tracePack(payload: {
	context: string;
	project?: string | null;
	working_set_files?: string[];
	token_budget?: number | null;
	limit?: number;
}): Promise<PackTrace> {
	const resp = await fetch("/api/pack/trace", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(payload),
	});
	const { text, payload: data } = await readJsonPayload<PackTrace>(resp);
	if (!resp.ok) throw new Error(payloadError(data) || text || "request failed");
	return data;
}
