/**
 * Raw event flush orchestration — bridge between the sweeper and the ingest pipeline.
 *
 * Ports the core flush logic from codemem/raw_event_flush.py.
 *
 * Reads unflushed raw events for a session, creates a batch record,
 * builds an IngestPayload, runs it through the ingest pipeline,
 * and updates flush state on success (or records failure details).
 */

import { extractApplyPatchPaths, MUTATING_TOOL_NAMES } from "./apply-patch.js";
import {
	isDelegatedBriefOnlyBatch,
	partitionDelegatedBriefEvents,
	promptContextText,
} from "./capture-context.js";
import { SourcesUnavailableError } from "./held-sources.js";
import { extractAdapterEvent, projectAdapterToolEvent } from "./ingest-events.js";
import {
	type IngestOptions,
	ingest,
	RawEventObserverOutputError,
	rawEventObserverStatusFromError,
} from "./ingest-pipeline.js";
import {
	extractAssistantMessages,
	isTrivialRequest,
	normalizeAdapterEvents,
	normalizeEventsForSessionContext,
	visibleMessageTexts,
} from "./ingest-transcript.js";
import type { IngestPayload, SessionContext } from "./ingest-types.js";
import { ObserverAuthError, ObserverClient } from "./observer-client.js";
import { ObserverOutputError, ObserverOutputTransportError } from "./observer-output.js";
import {
	claimRawEventFlush,
	completeRawEventFlush,
	finalizeFailedRawEventFlush,
	getRawEventFlushBatchSnapshot,
	ownsRawEventFlushClaim,
	type RawEventFlushClaim,
	readPreferredRawEventFlushRange,
	repairCompletedRawEventFlush,
} from "./raw-event-flush-claim.js";
import { LIVE_RAW_EVENT_EXTRACTOR } from "./raw-event-flush-cursor.js";
import { isV2Event, oneHostGeneration } from "./raw-event-host-generation.js";
import { ScopeWriteAuthorityError } from "./scope-write-authority-error.js";
import type { MemoryStore } from "./store.js";
import { isSessionWithheld, unlessWithheld } from "./withheld-sessions.js";

/** Default batch size shared by background workers and CLI fallback extraction. */
export const DEFAULT_RAW_EVENT_FLUSH_MAX_EVENTS = 100;

/** Max flush attempts before a batch is permanently abandoned.
 *  Override via CODEMEM_RAW_EVENTS_MAX_FLUSH_ATTEMPTS. */
const DEFAULT_MAX_FLUSH_ATTEMPTS = 5;
const TERMINAL_NO_OUTPUT_MICROBATCH_MAX_EVENTS = 2;
const LEGACY_REDIAGNOSIS_FAILED_ERROR_TYPE = "RawEventLegacyFailure:rediagnosis_failed";
const OBSERVER_CALL_ERROR_TYPE = "RawEventObserverCallError";

export { oneHostGeneration } from "./raw-event-host-generation.js";

function hasImplicitObserverAuth(options: IngestOptions, explicitRuntime: boolean): boolean {
	const status = options.observer.getStatus();
	const configured = options.observer.toConfig();
	const autoSidecar =
		["codex_sidecar", "claude_sidecar"].includes(options.observer.runtime) && !explicitRuntime;
	if (!autoSidecar && status.auth.source !== "none" && status.auth.source !== "oauth") return false;
	if (configured.observerBaseUrl || configured.observerApiKey) return false;
	if (options.observer.provider === "anthropic" && process.env.CODEMEM_ANTHROPIC_ENDPOINT?.trim())
		return false;
	if (configured.observerAuthFile || configured.observerAuthCommand.length) return false;
	return Object.keys(configured.observerHeaders).length === 0;
}

export function observerForRawEvents(
	events: Record<string, unknown>[],
	options: IngestOptions,
	source: string,
): IngestOptions {
	if (["api_key", "opencode_v2"].includes(options.observer.runtime)) return options;
	if (source !== "opencode" || !events.every(isV2Event)) return options;
	const configured = options.observer.toConfig();
	const explicitRuntime =
		configured.observerExplicitConfigKeys?.includes("observerRuntime") ?? false;
	if (explicitRuntime && configured.observerRuntime !== "api_http") return options;
	if (configured.observerAuthSource !== "auto") return options;
	if (!hasImplicitObserverAuth(options, explicitRuntime)) return options;
	if (!["openai", "anthropic"].includes(options.observer.provider)) return options;
	return {
		...options,
		observer: new ObserverClient({ ...configured, observerRuntime: "opencode_v2" }),
	};
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Prepare transcript and tool output with the same budget the observer enforces. */
function withObserverBudget(options: IngestOptions): IngestOptions {
	return { ...options, observerMaxChars: options.observerMaxChars ?? options.observer.maxChars };
}

function truncateErrorMessage(message: string, limit = 280): string {
	const text = message.replace(/\s+/g, " ").trim();
	if (text.length <= limit) return text;
	return `${text.slice(0, limit - 3).trimEnd()}...`;
}

function providerDisplayName(provider: string | null | undefined): string {
	const normalized = (provider ?? "").trim().toLowerCase();
	if (normalized === "openai") return "OpenAI";
	if (normalized === "anthropic") return "Anthropic";
	if (normalized) return normalized.charAt(0).toUpperCase() + normalized.slice(1);
	return "Observer";
}

function summarizeObserverOutputFailure(exc: Error, providerTitle: string): string | null {
	if (exc instanceof ObserverOutputTransportError) {
		if (exc.code === "rate_limited") {
			return `${providerTitle} request was rate limited during raw-event processing.`;
		}
		if (exc.code === "observer_auth_missing") {
			return `${providerTitle} authentication is not configured for raw-event processing.`;
		}
		if (exc.code === "observer_timeout") {
			return `${providerTitle} request timed out during raw-event processing.`;
		}
		if (exc.code === "observer_output_too_large") {
			return `${providerTitle} returned a response above the XML output limit. Reduce the observer response size before retrying.`;
		}
		return `${providerTitle} request failed during raw-event processing.`;
	}
	if (!(exc instanceof ObserverOutputError)) return null;
	if (exc.reason === "structured_output_refused") {
		return `${providerTitle} refused the structured raw-event request.`;
	}
	if (exc.reason === "structured_output_truncated") {
		return `${providerTitle} truncated its structured raw-event response.`;
	}
	return `${providerTitle} structured response could not be processed.`;
}

function summarizeRawEventObserverFailure(
	exc: RawEventObserverOutputError,
	providerTitle: string,
): string {
	if (exc.reason === "no_processable_input") {
		return "Raw-event input contained no processable content. Observer inference was not called.";
	}
	if (exc.reason === "lossy_repair") {
		return `${providerTitle} returned structurally incomplete output that could not be repaired.`;
	}
	if (exc.reason === "unstorable_observer_output") {
		return `${providerTitle} output produced no storable content after validation and filtering.`;
	}
	if (exc.reason === "empty_observer_output") {
		return `${providerTitle} returned no usable output for raw-event processing.`;
	}
	return "Raw-event processing failed for an unspecified reason.";
}

function summarizeFlushFailure(exc: Error, provider: string | null | undefined): string {
	const providerTitle = providerDisplayName(provider);

	if (exc instanceof ObserverAuthError) {
		return `${providerTitle} authentication failed. Refresh credentials and retry.`;
	}
	if (exc instanceof RawEventObserverOutputError) {
		return summarizeRawEventObserverFailure(exc, providerTitle);
	}
	const observerOutputSummary = summarizeObserverOutputFailure(exc, providerTitle);
	if (observerOutputSummary) return observerOutputSummary;
	if (exc.name === "TimeoutError") {
		return `${providerTitle} request timed out during raw-event processing.`;
	}
	return `${providerTitle} processing failed during raw-event ingestion.`;
}

function flushFailureErrorType(error: Error): string {
	if (error instanceof ObserverAuthError) return "ObserverAuthError";
	if (error instanceof RawEventObserverOutputError) return `${error.name}:${error.reason}`;
	if (error instanceof ObserverOutputTransportError) return `${error.name}:${error.code}`;
	if (error instanceof ObserverOutputError) return `${error.name}:${error.reason}`;
	return error.name;
}

function releaseBatchForAuthFailure(
	store: MemoryStore,
	batchId: number,
	error: Error,
	status: ReturnType<NonNullable<IngestOptions["observer"]>["getStatus"]> | null,
): ObserverAuthError | null {
	const missingAuth =
		status?.lastError?.code === "auth_missing" &&
		((error instanceof RawEventObserverOutputError && error.reason === "empty_observer_output") ||
			(error instanceof ObserverOutputTransportError && error.code === "observer_auth_missing"));
	if (!(error instanceof ObserverAuthError || missingAuth)) return null;
	const authError =
		error instanceof ObserverAuthError
			? error
			: new ObserverAuthError("Observer authentication is not configured", {
					code: "auth_missing",
					message: "Observer authentication is not configured",
				});
	const released = store.releaseRawEventFlushBatchAfterAuthError(batchId, {
		code: authError.detail.code,
		provider: status?.provider ?? null,
		model: status?.model ?? null,
		runtime: status?.runtime ?? null,
		authSource: status?.auth?.source ?? null,
		authType: status?.auth?.type ?? null,
	});
	return released ? authError : null;
}

function normalizedFlushErrorType(
	error: Error,
	observerFailure: boolean,
	isNonErrorRejection: boolean,
	isLegacyRediagnosis: boolean,
): string {
	let type = flushFailureErrorType(error);
	if (type === "Error" && (observerFailure || isNonErrorRejection)) type = OBSERVER_CALL_ERROR_TYPE;
	if (type === "Error" && isLegacyRediagnosis) type = LEGACY_REDIAGNOSIS_FAILED_ERROR_TYPE;
	return type;
}

/** For errors that say nothing about the batch, so they don't count as an attempt. */
function admissionReleaseCode(exc: unknown): string | null {
	if (exc instanceof SourcesUnavailableError) return "session_withheld";
	return exc instanceof ScopeWriteAuthorityError ? "scope_authority" : null;
}

function recordFlushFailure(
	store: MemoryStore,
	ingestOpts: IngestOptions,
	batchId: number,
	isLegacyRediagnosis: boolean,
	exc: unknown,
): unknown {
	const releaseCode = admissionReleaseCode(exc);
	if (releaseCode) {
		store.releaseRawEventFlushBatchAfterAuthError(batchId, {
			code: releaseCode,
			provider: null,
			model: null,
			runtime: null,
			authSource: null,
			authType: null,
		});
		return exc;
	}
	const observerFailureStatus = rawEventObserverStatusFromError(exc);
	const err = exc instanceof Error ? exc : new Error(String(exc));
	const status = observerFailureStatus ?? ingestOpts.observer?.getStatus?.();
	const provider = status?.provider as string | undefined;
	const authError = releaseBatchForAuthFailure(store, batchId, err, status ?? null);
	if (authError) return authError;
	store.recordRawEventFlushBatchFailure(batchId, {
		message: truncateErrorMessage(summarizeFlushFailure(err, provider)),
		errorType: normalizedFlushErrorType(
			err,
			observerFailureStatus !== null,
			!(exc instanceof Error),
			isLegacyRediagnosis,
		),
		observerProvider: provider ?? null,
		observerModel: status?.model ?? null,
		observerRuntime: status?.runtime ?? null,
		observerAuthSource: status?.auth?.source ?? null,
		observerAuthType: status?.auth?.type ?? null,
		observerErrorCode: status?.lastError?.code ?? null,
		observerErrorMessage: truncateErrorMessage(status?.lastError?.message ?? "", 400) || null,
	});
	return exc;
}

function handleFlushFailure(
	store: MemoryStore,
	ingestOpts: IngestOptions,
	claim: RawEventFlushClaim,
	isLegacyRediagnosis: boolean,
	exc: unknown,
): { flushed: number; updatedState: number } {
	// Throw after the transaction commits so failure and admission-release writes survive.
	const error = store.db
		.transaction(() => {
			if (!ownsRawEventFlushClaim(store, claim)) return exc;
			return recordFlushFailure(store, ingestOpts, claim.batchId, isLegacyRediagnosis, exc);
		})
		.immediate();
	// Access ended while the request was on its way. The session waits like any other withheld one.
	if (error instanceof SourcesUnavailableError) return { flushed: 0, updatedState: 0 };
	throw error;
}

function isTerminalNoOutputBatch(
	events: Record<string, unknown>[],
	failure: {
		errorType: string | null;
		observerErrorCode: string | null;
		observerErrorMessage: string | null;
	},
): boolean {
	if (failure.observerErrorCode || failure.observerErrorMessage) return false;
	if (failure.errorType !== "RawEventObserverOutputError:no_processable_input") {
		return false;
	}
	const normalized = normalizeAdapterEvents(events);
	if (extractAssistantMessages(normalized).length > 0) return false;
	if (events.length <= TERMINAL_NO_OUTPUT_MICROBATCH_MAX_EVENTS) return true;
	// Larger ranges need positive content evidence. A filtered tool or an unknown event
	// is not an empty acknowledgement, even when an earlier runtime reported no input.
	return normalized.every((event, index) => {
		const raw = events[index];
		if (raw?._adapter != null) {
			const adapter = extractAdapterEvent(raw);
			if (adapter?.event_type !== "prompt") return false;
			if (typeof (adapter.payload as Record<string, unknown>).text !== "string") return false;
		}
		return (
			event.type === "user_prompt" &&
			typeof event.prompt_text === "string" &&
			isTrivialRequest(event.prompt_text)
		);
	});
}

function shouldRediagnoseLegacyNoOutputMicrobatch(
	events: Record<string, unknown>[],
	errorType: string | null,
): boolean {
	if (events.length > TERMINAL_NO_OUTPUT_MICROBATCH_MAX_EVENTS) return false;
	if (errorType !== "Error") return false;
	return extractAssistantMessages(normalizeAdapterEvents(events)).length === 0;
}

// ---------------------------------------------------------------------------
// Session context builder
// ---------------------------------------------------------------------------

function isDomainToolEvent(event: Record<string, unknown>): boolean {
	return event.type === "tool.execute.after" && event.execution_wrapper !== true;
}

/**
 * Build session context from raw events — extracts prompt count, tool count,
 * duration, files modified/read, and first user prompt.
 *
 * Port of build_session_context() from raw_event_flush.py.
 */
export function buildSessionContext(
	events: Record<string, unknown>[],
	{ contentEvents = events }: { contentEvents?: Record<string, unknown>[] } = {},
): SessionContext {
	let promptCount = 0;
	let toolCount = 0;

	for (const e of contentEvents) {
		if (e.type === "user_prompt") promptCount++;
		if (isDomainToolEvent(e)) toolCount++;
	}

	const tsValues: number[] = [];
	// Duration covers the complete event range even when delegated prompt content
	// is excluded from the content-derived fields below.
	for (const e of events) {
		const ts = e.timestamp_wall_ms;
		if (ts == null) continue;
		const num = Number(ts);
		if (!Number.isFinite(num)) continue;
		tsValues.push(num);
	}
	let durationMs = 0;
	if (tsValues.length > 0) {
		const firstTs = tsValues[0];
		if (firstTs == null) {
			throw new Error("Expected timestamp when tsValues is non-empty");
		}
		const restTs = tsValues.slice(1);
		let minTs = firstTs;
		let maxTs = firstTs;
		for (const v of restTs) {
			if (v < minTs) minTs = v;
			if (v > maxTs) maxTs = v;
		}
		durationMs = Math.max(0, maxTs - minTs);
	}

	const filesModified = new Set<string>();
	const filesRead = new Set<string>();
	for (const e of contentEvents) {
		if (e.type !== "tool.execute.after") continue;
		const tool = String(e.tool ?? "").toLowerCase();
		const args = e.args;
		if (args == null || typeof args !== "object") continue;
		const argsObj = args as Record<string, unknown>;

		// OpenCode's primary file-mutation tool is `apply_patch`, which does not
		// expose a `filePath` key — the paths live inside the `patchText` string
		// using the standard `*** Add File: <path>` / `*** Update File: <path>` /
		// `*** Delete File: <path>` markers. Extract those explicitly so the
		// session context reflects writes from `apply_patch` sessions.
		//
		// `*** Delete File:` entries are also recorded as `filesModified` because
		// session context tracks "files the session touched", not just writes —
		// a deletion is a mutation and downstream session-aware surfaces (pack,
		// injection) want to see deleted paths too.
		if (tool === "apply_patch") {
			const patchText = argsObj.patchText ?? argsObj.patch;
			if (typeof patchText === "string" && patchText) {
				for (const path of extractApplyPatchPaths(patchText)) {
					filesModified.add(path);
				}
			}
			continue;
		}

		// Support both OpenCode-style camelCase (`filePath`) and Claude Code-style
		// snake_case (`file_path`) tool input keys. Claude Code hook payloads use
		// `file_path` verbatim from the Claude Code schema.
		const filePath = argsObj.filePath ?? argsObj.file_path ?? argsObj.path;
		if (typeof filePath !== "string" || !filePath) continue;
		if (MUTATING_TOOL_NAMES.has(tool)) {
			filesModified.add(filePath);
		}
		if (tool === "read") filesRead.add(filePath);
	}

	const firstPrompt = firstVisiblePrompt(contentEvents);

	return {
		firstPrompt,
		promptCount,
		toolCount,
		durationMs,
		filesModified: [...filesModified].sort(),
		filesRead: [...filesRead].sort(),
	};
}

/** The first user prompt with visible text, scanned with the batch's other messages. */
function firstVisiblePrompt(events: Record<string, unknown>[]): string | undefined {
	const visible = visibleMessageTexts(events);
	for (const event of events) {
		const text = event.type === "user_prompt" ? visible.get(event) : undefined;
		if (text) return promptContextText(event, text);
	}
	return undefined;
}

function isTerminalLowSignalSession(
	events: Record<string, unknown>[],
	sessionContext: SessionContext,
): boolean {
	const promptCount = sessionContext.promptCount ?? 0;
	const toolCount = sessionContext.toolCount ?? 0;
	if (promptCount > 0 || toolCount > 0 || sessionContext.firstPrompt) {
		return false;
	}
	if (events.length > 4) return false;

	const normalizedEvents = normalizeAdapterEvents(events);
	const hasPromptOrAssistant = normalizedEvents.some((event) => {
		const type = String(event.type ?? "");
		return type === "user_prompt" || type === "assistant_message";
	});
	if (hasPromptOrAssistant) return false;

	const hasToolSignal = events.some((event) => {
		const adapter = extractAdapterEvent(event);
		if (adapter) return projectAdapterToolEvent(adapter, event) != null;
		return String(event.type ?? "") === "tool.execute.after";
	});
	if (hasToolSignal) return false;

	const allowedTopLevelTypes = new Set(["session.started", "session.idle", "session.ended"]);
	const allowedAdapterTypes = new Set(["session_start", "session_end", "error"]);
	return events.every((event) => {
		const adapter = extractAdapterEvent(event);
		if (adapter) {
			return allowedAdapterTypes.has(String(adapter.event_type ?? ""));
		}
		return allowedTopLevelTypes.has(String(event.type ?? ""));
	});
}

// ---------------------------------------------------------------------------
// Main flush function
// ---------------------------------------------------------------------------

export function buildFlushSessionContext(
	events: Record<string, unknown>[],
	{
		opencodeSessionId,
		streamId = opencodeSessionId,
		source,
		startEventSeq,
		lastEventSeq,
		batchId,
	}: {
		opencodeSessionId: string;
		streamId?: string;
		source: string;
		startEventSeq: number;
		lastEventSeq: number;
		batchId: number;
	},
): SessionContext {
	const normalizedEvents = normalizeEventsForSessionContext(events);
	const { primaryEvents } = partitionDelegatedBriefEvents(normalizedEvents);
	const context = buildSessionContext(normalizedEvents, { contentEvents: primaryEvents });
	context.opencodeSessionId = opencodeSessionId;
	context.source = source;
	context.streamId = streamId;
	context.flusher = "raw_events";
	context.flushBatch = {
		batch_id: batchId,
		start_event_seq: startEventSeq,
		end_event_seq: lastEventSeq,
		extractor_version: LIVE_RAW_EVENT_EXTRACTOR,
	};
	return context;
}

export interface FlushRawEventsOptions {
	opencodeSessionId: string;
	source?: string;
	cwd?: string | null;
	project?: string | null;
	startedAt?: string | null;
	maxEvents?: number | null;
	throughEventSeq?: number | null;
	/** Periodic background recovery only: retain oversized legacy retry identities. */
	allowOversizedRetry?: boolean;
}

function completeContextOnlyBatch(
	store: MemoryStore,
	events: Record<string, unknown>[],
	{
		source,
		opencodeSessionId,
		batchId,
		lastEventSeq,
	}: {
		source: string;
		opencodeSessionId: string;
		batchId: number;
		lastEventSeq: number;
	},
): { flushed: number; updatedState: number } | null {
	if (source !== "opencode" || !isDelegatedBriefOnlyBatch(events)) return null;
	return finishWithoutIngest(
		store,
		{ source, streamId: opencodeSessionId, batchId, lastEventSeq },
		events.length,
	);
}

function finishWithoutIngest(
	store: MemoryStore,
	context: { source: string; streamId: string; batchId: number; lastEventSeq: number },
	eventCount: number,
): { flushed: number; updatedState: number } {
	const finished = unlessWithheld(store, context, () => {
		const claim = claimRawEventFlush(store, context.batchId);
		if (!claim) return null;
		completeRawEventFlush(store, { ...context, claim });
		return { flushed: eventCount, updatedState: 1 };
	});
	return finished ?? { flushed: 0, updatedState: 0 };
}

function rawEventSequenceRange(
	events: Record<string, unknown>[],
): { startEventSeq: number; lastEventSeq: number } | null {
	const eventSeqs: number[] = [];
	for (const event of events) {
		if (event.event_seq == null) continue;
		const seq = Number(event.event_seq);
		if (Number.isFinite(seq)) eventSeqs.push(seq);
	}
	const firstEventSeq = eventSeqs[0];
	if (firstEventSeq == null) return null;
	let startEventSeq = firstEventSeq;
	let lastEventSeq = firstEventSeq;
	for (const seq of eventSeqs.slice(1)) {
		if (seq < startEventSeq) startEventSeq = seq;
		if (seq > lastEventSeq) lastEventSeq = seq;
	}
	return { startEventSeq, lastEventSeq };
}

function finalizeExhaustedBatch(
	store: MemoryStore,
	events: Record<string, unknown>[],
	batch: NonNullable<ReturnType<typeof getRawEventFlushBatchSnapshot>>,
	stream: { source: string; streamId: string; lastEventSeq: number },
): { result: { flushed: number; updatedState: number } | null; isLegacyRediagnosis: boolean } {
	const maxAttempts = Number.parseInt(process.env.CODEMEM_RAW_EVENTS_MAX_FLUSH_ATTEMPTS ?? "", 10);
	const effectiveMax =
		Number.isFinite(maxAttempts) && maxAttempts > 0 ? maxAttempts : DEFAULT_MAX_FLUSH_ATTEMPTS;
	if (batch.attemptCount < effectiveMax || !["failed", "error"].includes(batch.status)) {
		return { result: null, isLegacyRediagnosis: false };
	}
	// Legacy generic failures get one diagnosis before permanent finalization.
	if (shouldRediagnoseLegacyNoOutputMicrobatch(events, batch.errorType)) {
		return { result: null, isLegacyRediagnosis: true };
	}
	const completedNoOp = isTerminalNoOutputBatch(events, batch);
	const finalized = unlessWithheld(store, stream, () =>
		finalizeFailedRawEventFlush(
			store,
			{ claim: batch.snapshot, ...stream },
			completedNoOp ? "completed" : "gave_up",
		),
	);
	if (!finalized) return { result: { flushed: 0, updatedState: 0 }, isLegacyRediagnosis: false };
	return {
		result: { flushed: completedNoOp ? events.length : 0, updatedState: 1 },
		isLegacyRediagnosis: false,
	};
}

function planRawEventFlush(store: MemoryStore, opts: FlushRawEventsOptions & { source: string }) {
	const { opencodeSessionId: streamId, source, maxEvents, throughEventSeq } = opts;
	// Its events wait, without a batch, a request or a counted attempt, until access returns.
	if (isSessionWithheld(store, { source, streamId })) return null;
	const preferred = readPreferredRawEventFlushRange(store, { source, streamId });
	if (preferred) {
		if (throughEventSeq != null && preferred.lastEventSeq > throughEventSeq) return null;
		const enforceLimit = maxEvents != null && maxEvents > 0 && !opts.allowOversizedRetry;
		// One extra row detects an oversized retry without loading the entire legacy range.
		const events = store.rawEventsSinceBySeq(
			streamId,
			source,
			preferred.startEventSeq - 1,
			enforceLimit ? maxEvents + 1 : null,
			preferred.lastEventSeq,
		);
		if (events.length === 0 || (enforceLimit && events.length > maxEvents)) return null;
		// Never truncate a legacy mixed-host range and then commit its full endpoint.
		if (oneHostGeneration(events).length !== events.length) return null;
		return { events, range: preferred };
	}
	const cursor = store.rawEventFlushState(streamId, source);
	const events = oneHostGeneration(
		store.rawEventsSinceBySeq(streamId, source, cursor, maxEvents, throughEventSeq),
	);
	const range = rawEventSequenceRange(events);
	return range ? { events, range } : null;
}

function resolveFlushSessionMetadata(
	store: MemoryStore,
	opts: FlushRawEventsOptions & { source: string },
) {
	const meta = store.rawEventSessionMeta(opts.opencodeSessionId, opts.source);
	const project = opts.project ?? (meta.project as string | null) ?? null;
	// The recorded source describes the stream's name, so it does not carry to another one.
	const chosen =
		project !== null && project === meta.project && meta.project_name_source === "chosen";
	return {
		cwd: opts.cwd ?? (meta.cwd as string | null) ?? process.cwd(),
		project,
		projectNameSource: chosen ? ("chosen" as const) : undefined,
		startedAt: opts.startedAt ?? (meta.started_at as string | null) ?? null,
		hostSessionId: String(meta.opencode_session_id ?? opts.opencodeSessionId),
	};
}

/**
 * Flush raw events for a single session through the ingest pipeline.
 *
 * 1. Reads unflushed raw events from the store
 * 2. Creates/claims a flush batch for idempotency
 * 3. Builds session context and IngestPayload
 * 4. Calls ingest()
 * 5. Updates flush state on success; records failure details on error
 *
 * Port of flush_raw_events() from raw_event_flush.py.
 */
export async function flushRawEvents(
	store: MemoryStore,
	ingestOpts: IngestOptions,
	opts: FlushRawEventsOptions,
): Promise<{ flushed: number; updatedState: number }> {
	const source = (opts.source ?? "").trim().toLowerCase() || "opencode";
	const opencodeSessionId = opts.opencodeSessionId.trim();
	const meta = resolveFlushSessionMetadata(store, { ...opts, source, opencodeSessionId });

	const plan = planRawEventFlush(store, { ...opts, source, opencodeSessionId });
	if (!plan) return { flushed: 0, updatedState: 0 };
	const { events, range } = plan;
	const { startEventSeq, lastEventSeq } = range;

	// Get or create flush batch (idempotency guard)
	const batch = getRawEventFlushBatchSnapshot(
		store,
		opencodeSessionId,
		source,
		startEventSeq,
		lastEventSeq,
		LIVE_RAW_EVENT_EXTRACTOR,
	);
	if (!batch) return { flushed: 0, updatedState: 0 };
	const { batchId, status, snapshot } = batch;

	// If already completed, just advance flush state
	if (status === "completed") {
		const repaired = repairCompletedRawEventFlush(store, {
			claim: snapshot,
			source,
			streamId: opencodeSessionId,
			lastEventSeq,
		});
		return { flushed: 0, updatedState: repaired ? 1 : 0 };
	}
	const contextOnly = completeContextOnlyBatch(store, events, {
		source,
		opencodeSessionId,
		batchId,
		lastEventSeq,
	});
	if (contextOnly) return contextOnly;

	const { result, isLegacyRediagnosis } = finalizeExhaustedBatch(store, events, batch, {
		source,
		streamId: opencodeSessionId,
		lastEventSeq,
	});
	if (result) return result;

	const sessionContext = buildFlushSessionContext(events, {
		opencodeSessionId: meta.hostSessionId,
		streamId: opencodeSessionId,
		source,
		startEventSeq,
		lastEventSeq,
		batchId,
	});

	if (isTerminalLowSignalSession(events, sessionContext)) {
		return finishWithoutIngest(
			store,
			{
				source,
				streamId: opencodeSessionId,
				batchId,
				lastEventSeq,
			},
			events.length,
		);
	}
	// Recheck stream ownership and prefix after the snapshot, before any observer work.
	const claim = claimRawEventFlush(store, batchId);
	if (!claim) return { flushed: 0, updatedState: 0 };
	const rawFlushPersistence = { claim, source, streamId: opencodeSessionId, lastEventSeq };

	// Build ingest payload
	const payload: IngestPayload = {
		cwd: meta.cwd ?? undefined,
		project: meta.project ?? undefined,
		projectNameSource: meta.projectNameSource,
		startedAt: meta.startedAt ?? new Date().toISOString(),
		events,
		sessionContext,
	};

	// Run ingest pipeline
	try {
		await ingest(payload, store, {
			...withObserverBudget(observerForRawEvents(events, ingestOpts, source)),
			rawFlushPersistence,
		});
	} catch (exc) {
		return handleFlushFailure(store, ingestOpts, claim, isLegacyRediagnosis, exc);
	}

	// Ingest committed completion and the cursor together with content and usage.
	return { flushed: events.length, updatedState: 1 };
}
