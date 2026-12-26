/** Builds the pack of a prompt hook without the Viewer, and records which memories it gave out. */
import { randomUUID } from "node:crypto";
import {
	type MemoryFilters,
	MemoryStore,
	type PackArtifacts,
	recordPromptPackArtifacts,
	withShortPackWriteWait,
} from "@codemem/core";
import { logHookEvent } from "./claude-hook-plugin-log.js";

export type HookPackResult = {
	packText: string;
	items: number;
	packTokens: number;
};

export interface HookPackRequest {
	source: "claude" | "codex" | "pi";
	/** The conversation that gets the pack, as the host names it. */
	sessionId: string | null;
	context: string;
	filters: MemoryFilters;
	dbPath: string;
	/** How long the plugin lets this process run. After that it gives no pack at all. */
	timeLimitMs: number;
}

const LONGEST_RECORD_WAIT_MS = 500;
const SHORTEST_RECORD_WAIT_MS = 25;
/** Kept free for closing the store and handing the text over. */
const RESERVED_MS = 300;

/** What the record may wait for a busy database, so that the pack still arrives in time. */
export function recordWaitMs(timeLimitMs: number, sinceStartMs = performance.now()): number {
	const left = Math.floor(timeLimitMs - sinceStartMs - RESERVED_MS);
	return Math.max(SHORTEST_RECORD_WAIT_MS, Math.min(LONGEST_RECORD_WAIT_MS, left));
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
	const parsed = Number.parseInt(String(value ?? ""), 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** The pack is given out also when this fails. A pack without a memory has nothing to record. */
function recordHookPack(
	store: MemoryStore,
	request: HookPackRequest,
	startedAt: string,
	artifacts: PackArtifacts,
): void {
	if (artifacts.response.item_ids.length === 0) return;
	const outcome = withShortPackWriteWait(
		store.db,
		() =>
			recordPromptPackArtifacts(
				store.db,
				{
					attemptId: randomUUID(),
					startedAt,
					completedAt: new Date().toISOString(),
					source: request.source,
					streamId: request.sessionId,
					sourceSessionId: request.sessionId,
				},
				request.context,
				request.filters,
				artifacts,
			),
		recordWaitMs(request.timeLimitMs),
	);
	if (!outcome.ok)
		logHookEvent(`codemem ${request.source} pack given out without a record: ${outcome.reason}`);
}

export async function buildHookPack(request: HookPackRequest): Promise<HookPackResult> {
	const startedAt = new Date().toISOString();
	const store = new MemoryStore(request.dbPath);
	let sources: readonly string[] = [];
	try {
		const artifacts = await store.buildMemoryPackWithTraceAsync(
			request.context,
			parsePositiveInt(process.env.CODEMEM_INJECT_LIMIT, 8),
			parsePositiveInt(process.env.CODEMEM_INJECT_TOKEN_BUDGET, 800),
			request.filters,
			undefined,
			undefined,
			{
				usageLockWait: "short",
				onSources: (tokens) => {
					sources = tokens;
				},
			},
		);
		recordHookPack(store, request, startedAt, artifacts);
		const pack = artifacts.response;
		return {
			packText: String(pack.pack_text ?? "").trim(),
			items: Array.isArray(pack.items) ? pack.items.length : 0,
			packTokens: Number.isFinite(Number(pack.metrics?.pack_tokens))
				? Number(pack.metrics.pack_tokens)
				: 0,
		};
	} finally {
		await store.closeAsync(() => store.assertStillReadable(sources));
	}
}

/** The conversation that a hook's input names. */
export function hookSessionId(value: unknown): string | null {
	return typeof value === "string" ? value.trim() || null : null;
}
