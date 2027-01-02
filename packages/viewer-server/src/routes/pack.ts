import { isAbsolute, posix, resolve as resolvePath, win32 } from "node:path";
import type {
	AutomaticContext,
	AutomaticRecallWriteOutcome,
	MemoryFilters,
	MemoryStore,
	PackExecutionOptions,
	PackRenderOptions,
	PackResponse,
	PromptPackAttemptMetadata,
	RetrievalLedgerDeliveryOutcome,
	RetrievalLedgerFailureReason,
	RetrievalLedgerWriteOutcome,
	TurnHost,
} from "@codemem/core";
import {
	clonePromptPackAttempt,
	inOneSnapshot,
	isAutomaticRecallMeasurement,
	logSlowLookup,
	PROMPT_TRANSPORT_PROTOCOL_RANGE,
	packCheckoutSchema,
	packSources,
	promptPackArtifactFingerprint,
	recordAutomaticRecall,
	recordPromptPackArtifacts,
	recordPromptPackTerminal,
	reportedDbPath,
	resolveProjectRecallFilter,
	timeLookupPart,
	tryUpdateRetrievalDelivery,
	withAuthorChecks,
	withShortPackWriteWait,
} from "@codemem/core";
import { type Context, Hono, type Next } from "hono";
import * as z from "zod";
import type { ViewerRegistrations } from "../checkout-registration.js";
import { parseJsonObjectBody } from "../helpers.js";
import { type ViewerAuthorityOptions, viewerListenerReach } from "../viewer-authority.js";
import type { CheckoutSnapshot } from "./checkout-attempts.js";
import { currentIdentityTarget, validateViewerTarget } from "./target-validation.js";

type StoreFactory = () => MemoryStore;
type LedgerOutcome =
	| RetrievalLedgerWriteOutcome
	| RetrievalLedgerDeliveryOutcome
	| AutomaticRecallWriteOutcome;

const MAX_LEDGER_PAYLOAD_BYTES = 16 * 1024;
const MAX_METADATA_FIELD_CHARS = 512;
const MAX_WORKING_SET_FILES = 50;
const MAX_WORKING_SET_PATH_CHARS = 512;
const INVALID_JSON = Symbol("invalid-json");

/**
 * Asks for the source tokens of a pack. A header, because a Viewer from before 0.53 answers an
 * unknown body field with an error, and leaves out the tokens for an unknown header.
 */
const SOURCES_HEADER = "X-Codemem-Sources";
/** Tells a plugin that this Viewer serves `POST /api/pack/check`. */
const SOURCE_CHECK_CAPABILITY = "pack_source_check";
const MAX_CHECKED_SOURCES = 10_000;
/** Room for that many tokens. */
const MAX_SOURCE_CHECK_BYTES = 1_048_576;
const sourceCheckSchema = z.strictObject({
	db_path: z.string().min(1),
	identity_target: z.record(z.string(), z.unknown()),
	source_tokens: z.array(z.string().max(128)).max(MAX_CHECKED_SOURCES),
});

const FORBIDDEN_LEDGER_KEYS = new Set([
	"body",
	"context",
	"pack",
	"pack_text",
	"path",
	"preview",
	"prompt",
	"query",
	"raw_prompt",
	"title",
]);

function optionalMetadataString(field: string) {
	const error = `ledger metadata field ${field} is invalid`;
	return z.string({ error }).max(MAX_METADATA_FIELD_CHARS, { error }).nullish();
}

const attemptMetadataShape = {
	attempt_id: z
		.string({ error: "ledger metadata requires attempt_id" })
		.min(1, { error: "ledger metadata requires attempt_id" })
		.max(MAX_METADATA_FIELD_CHARS, { error: "ledger metadata field attempt_id is invalid" }),
	started_at: optionalMetadataString("started_at"),
	source: optionalMetadataString("source"),
	stream_id: optionalMetadataString("stream_id"),
	source_session_id: optionalMetadataString("source_session_id"),
	prompt_number: z
		.number({ error: "ledger metadata prompt_number must be a non-negative integer" })
		.int({ error: "ledger metadata prompt_number must be a non-negative integer" })
		.nonnegative({ error: "ledger metadata prompt_number must be a non-negative integer" })
		.nullish(),
	request_id: optionalMetadataString("request_id"),
};
const attemptPayloadSchema = z.strictObject(attemptMetadataShape, {
	error: "attempt must be an object",
});
const ledgerPayloadSchema = z.strictObject({
	...attemptMetadataShape,
	automatic_recall: z.unknown().optional(),
	evaluation_key: z.unknown().optional(),
	action: z.unknown().optional(),
	retrieval_status: z.unknown().optional(),
	delivery_status: z.unknown().optional(),
	failure_code: optionalMetadataString("failure_code"),
	failure_stage: optionalMetadataString("failure_stage"),
	original_attempt_id: optionalMetadataString("original_attempt_id"),
	db_path: z.unknown().optional(),
	identity_target: z.unknown().optional(),
});
const automaticContextPayloadSchema = z.strictObject(
	{
		source: z
			.string({ error: "automatic_context source is invalid" })
			.max(64, { error: "automatic_context source is invalid" })
			.trim()
			.min(1, { error: "automatic_context source is invalid" }),
		host_session_id: z
			.string({ error: "automatic_context host_session_id is invalid" })
			.max(MAX_METADATA_FIELD_CHARS, { error: "automatic_context host_session_id is invalid" })
			.trim()
			.min(1, { error: "automatic_context host_session_id is invalid" }),
	},
	{ error: "automatic_context must be an object or null" },
);
const packRequestPayloadSchema = z.strictObject({
	context: z.string({ error: "context required" }).trim().min(1, { error: "context required" }),
	limit: z
		.number({ error: "limit must be a positive int" })
		.int({ error: "limit must be a positive int" })
		.min(1, { error: "limit must be a positive int" })
		.nullish()
		.transform((value) => value ?? 10),
	token_budget: z
		.number({ error: "token_budget must be a non-negative int" })
		.int({ error: "token_budget must be a non-negative int" })
		.nonnegative({ error: "token_budget must be a non-negative int" })
		.nullish()
		.transform((value) => value ?? null),
	project: z
		.string({ error: "project must be a non-empty string" })
		.refine((value) => value.trim().length > 0, { error: "project must be a non-empty string" })
		.nullish(),
	cwd: z
		.string({ error: "cwd must be an absolute path" })
		.refine((value) => value.trim().length > 0, {
			error: "cwd must be an absolute path",
		})
		.nullish(),
	all_projects: z.boolean({ error: "all_projects must be a boolean" }).nullish(),
	checkout: packCheckoutSchema.optional(),
	working_set_files: z
		.array(
			z.string({ error: "working_set_files must be an array of repository-relative strings" }),
			{
				error: "working_set_files must be an array of repository-relative strings",
			},
		)
		.max(MAX_WORKING_SET_FILES, {
			error: `working_set_files must contain at most ${MAX_WORKING_SET_FILES} entries`,
		})
		.nullish(),
	compact: z.boolean({ error: "compact must be a boolean" }).nullish(),
	compact_detail_count: z
		.number({ error: "compact_detail_count must be a non-negative int" })
		.int({ error: "compact_detail_count must be a non-negative int" })
		.nonnegative({ error: "compact_detail_count must be a non-negative int" })
		.nullish(),
	db_path: z.unknown().optional(),
	identity_target: z.unknown().optional(),
	attempt: attemptPayloadSchema.nullable().optional(),
	automatic_context: automaticContextPayloadSchema.nullable().optional(),
});

type AttemptPayload = z.infer<typeof attemptPayloadSchema>;
type LedgerPayload = z.infer<typeof ledgerPayloadSchema>;
type PackRequestPayload = z.infer<typeof packRequestPayloadSchema>;
type AutomaticContextPayload = z.infer<typeof automaticContextPayloadSchema>;

type ValidatedPackRequest = {
	context: string;
	limit: number;
	tokenBudget: number | null;
	filters: MemoryFilters;
	renderOptions?: PackRenderOptions;
	attempt?: AttemptPayload;
	automaticContext?: AutomaticContext | null;
};

function invalidRequest(message: string) {
	return { error: { code: "invalid_request", message } };
}

function viewerIdentityMismatch() {
	return {
		error: {
			code: "viewer_identity_mismatch",
			message: "viewer identity does not match request",
		},
	};
}

function viewerContractUnsupported() {
	return {
		error: {
			code: "viewer_contract_unsupported",
			message: "viewer request contract is incompatible",
		},
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value != null && typeof value === "object" && !Array.isArray(value);
}

function firstUnknownKey(value: unknown, shape: Record<string, unknown>): string | null {
	if (!isRecord(value)) return null;
	return Object.keys(value).find((key) => !Object.hasOwn(shape, key)) ?? null;
}

function isAbsolutePath(value: string): boolean {
	return posix.isAbsolute(value) || win32.isAbsolute(value);
}

function normalizeWorkingSetPath(value: string): string | null {
	const trimmed = value.trim();
	if (!trimmed || trimmed.length > MAX_WORKING_SET_PATH_CHARS || isAbsolutePath(trimmed)) {
		return null;
	}
	const normalized = posix.normalize(trimmed.replaceAll("\\", "/")).replace(/^\.\//, "");
	if (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../")) {
		return null;
	}
	return normalized;
}

function validateMetadataEnvelope(
	payload: Record<string, unknown>,
	shape: Record<string, unknown>,
): string | null {
	if (Buffer.byteLength(JSON.stringify(payload), "utf8") > MAX_LEDGER_PAYLOAD_BYTES) {
		return "ledger metadata exceeds 16384 bytes";
	}
	for (const key of Object.keys(payload)) {
		if (FORBIDDEN_LEDGER_KEYS.has(key)) return `ledger metadata rejects sensitive field: ${key}`;
		if (!Object.hasOwn(shape, key)) return `ledger metadata contains unsupported field: ${key}`;
	}
	return null;
}

function validateMetadataPaths(payload: AttemptPayload | LedgerPayload): string | null {
	for (const key of [
		"attempt_id",
		"started_at",
		"source",
		"stream_id",
		"source_session_id",
		"request_id",
		"failure_code",
		"failure_stage",
		"original_attempt_id",
	] as const) {
		const field = (payload as Record<string, unknown>)[key];
		if (typeof field === "string" && isAbsolutePath(field)) {
			return `ledger metadata rejects absolute paths in field: ${key}`;
		}
	}
	return null;
}

function attemptMetadata(payload: AttemptPayload | LedgerPayload): PromptPackAttemptMetadata {
	return {
		attemptId: payload.attempt_id,
		startedAt: payload.started_at ?? new Date().toISOString(),
		completedAt: new Date().toISOString(),
		source: payload.source ?? "opencode",
		streamId: payload.stream_id ?? null,
		sourceSessionId: payload.source_session_id ?? null,
		promptNumber: payload.prompt_number ?? null,
		requestId: payload.request_id ?? null,
	};
}

function validateAutomaticContext(
	value: AutomaticContextPayload | null,
): AutomaticContext | null | string {
	if (value === null) return null;
	if (isAbsolutePath(value.host_session_id)) {
		return "automatic_context host_session_id is invalid";
	}
	return { source: value.source, hostSessionId: value.host_session_id };
}

function resolveRequestAutomaticContext(
	value: PackRequestPayload,
	attempt: AttemptPayload | undefined,
): AutomaticContext | null | undefined | string {
	if (Object.hasOwn(value, "automatic_context")) {
		const automaticContext = value.automatic_context;
		if (automaticContext === undefined) return "automatic_context must be an object or null";
		return validateAutomaticContext(automaticContext);
	}
	if (!attempt) return undefined;
	// Only the OpenCode plugin's older attempt metadata implies an automatic request.
	// Named non-OpenCode hook sources keep generic behavior so Viewer and their local
	// fallbacks agree; an attempt with no source is unknown origin and stays fail-closed.
	const source = typeof attempt.source === "string" ? attempt.source.trim().toLowerCase() : "";
	if (source && source !== "opencode") return undefined;
	const hostSessionId = attempt.source_session_id;
	if (source === "opencode" && typeof hostSessionId === "string" && hostSessionId.trim()) {
		return { source, hostSessionId: hostSessionId.trim() };
	}
	return null;
}

function packRenderOptions(value: PackRequestPayload): PackRenderOptions | undefined {
	if (value.compact == null && value.compact_detail_count == null) return undefined;
	return {
		compact: value.compact === true || value.compact_detail_count != null,
		...(value.compact_detail_count != null
			? { compactDetailCount: value.compact_detail_count as number }
			: {}),
	};
}

function packRequestArgs(
	request: ValidatedPackRequest,
	signal: AbortSignal,
	onSources?: PackExecutionOptions["onSources"],
) {
	return [
		request.context,
		request.limit,
		request.tokenBudget,
		request.filters,
		request.renderOptions,
		request.automaticContext,
		{ signal, usageLockWait: "short", onSources },
	] as const;
}

function packSchemaError(error: z.ZodError): string {
	const issue = error.issues[0];
	if (!issue) return "request body must be an object";
	if (issue.path[0] === "checkout") return "invalid checkout conditions";
	if (issue.code !== "unrecognized_keys") {
		return issue.path.length === 0 ? "request body must be an object" : issue.message;
	}
	const unexpectedKey = issue.keys[0] ?? "unknown";
	if (issue.path[0] === "attempt") {
		return `ledger metadata contains unsupported field: ${unexpectedKey}`;
	}
	if (issue.path[0] === "automatic_context") {
		return `automatic_context contains unsupported field: ${unexpectedKey}`;
	}
	return `request body contains unsupported field: ${unexpectedKey}`;
}

function normalizeWorkingSetFiles(values: string[]): string[] | string {
	const files: string[] = [];
	for (const value of values) {
		const normalized = normalizeWorkingSetPath(value);
		if (!normalized) return "working_set_files contains an invalid repository-relative path";
		if (!files.includes(normalized)) files.push(normalized);
	}
	return files;
}

function packFilters(request: PackRequestPayload, workingSetFiles: string[]): MemoryFilters {
	const filters: MemoryFilters = {};
	if (request.all_projects !== true) {
		const envProject = process.env.CODEMEM_PROJECT?.trim() || null;
		Object.assign(
			filters,
			resolveProjectRecallFilter(
				request.cwd ?? process.cwd(),
				request.project ?? (request.cwd == null ? envProject : undefined),
			),
		);
	}
	if (workingSetFiles.length > 0) filters.working_set_paths = workingSetFiles;
	if (request.checkout) filters.checkout = request.checkout;
	return filters;
}

function validatePackRequest(value: unknown): ValidatedPackRequest | string {
	const requestUnknownKey = firstUnknownKey(value, packRequestPayloadSchema.shape);
	if (requestUnknownKey) return `request body contains unsupported field: ${requestUnknownKey}`;
	if (isRecord(value) && isRecord(value.attempt)) {
		const attemptEnvelopeError = validateMetadataEnvelope(
			value.attempt,
			attemptPayloadSchema.shape,
		);
		if (attemptEnvelopeError) return attemptEnvelopeError;
	}
	const parsed = packRequestPayloadSchema.safeParse(value);
	if (!parsed.success) return packSchemaError(parsed.error);
	const request = parsed.data;
	if (request.attempt) {
		const attemptPathError = validateMetadataPaths(request.attempt);
		if (attemptPathError) return attemptPathError;
	}
	if (request.cwd != null && !isAbsolute(request.cwd)) return "cwd must be an absolute path";
	const workingSetFiles = normalizeWorkingSetFiles(request.working_set_files ?? []);
	if (typeof workingSetFiles === "string") return workingSetFiles;
	const attempt = request.attempt ?? undefined;
	const automaticContext = resolveRequestAutomaticContext(request, attempt);
	if (typeof automaticContext === "string") return automaticContext;

	return {
		context: request.context,
		limit: request.limit,
		tokenBudget: request.token_budget,
		filters: packFilters(request, workingSetFiles),
		renderOptions: packRenderOptions(request),
		attempt,
		automaticContext,
	};
}

function ledgerFailureStatus(reason: RetrievalLedgerFailureReason): 400 | 409 | 422 | 503 {
	if (reason === "idempotency_conflict") return 409;
	if (reason === "attempt_not_found" || reason === "attempt_incomplete") return 422;
	if (reason === "storage_unavailable") return 503;
	return 400;
}

function dispatchRecallMeasurement(
	store: MemoryStore,
	payload: LedgerPayload,
): AutomaticRecallWriteOutcome | string | null {
	const action = payload.action;
	if (payload.automatic_recall === undefined && action !== "recall") return null;
	const isValidMeasurement =
		isAutomaticRecallMeasurement(payload.automatic_recall) &&
		typeof payload.evaluation_key === "string" &&
		/^[a-f0-9]{64}$/.test(payload.evaluation_key);
	if (action === "delivery") {
		if (!isValidMeasurement) return null;
		try {
			recordAutomaticRecall(
				store.db,
				payload.attempt_id as string,
				payload.evaluation_key,
				payload.automatic_recall,
			);
		} catch {
			// Delivery diagnostics are best-effort after the receipt has been accepted.
		}
		return null;
	}
	if (action !== "recall" || !isValidMeasurement) {
		return "invalid automatic recall measurement";
	}
	return recordAutomaticRecall(
		store.db,
		payload.attempt_id as string,
		payload.evaluation_key,
		payload.automatic_recall,
	);
}

function dispatchLedger(
	store: MemoryStore,
	payload: LedgerPayload,
	training?: ReturnType<typeof trainingRequest>,
): LedgerOutcome | string {
	const action = payload.action;
	const metadata = attemptMetadata(payload);
	if (action === "delivery") {
		const status = payload.delivery_status;
		if (status !== "handed_off" && status !== "failed" && status !== "unknown") {
			return "delivery action requires a valid delivery_status";
		}
		const outcome = tryUpdateRetrievalDelivery(store.db, metadata.attemptId, status);
		if (outcome.ok) {
			dispatchRecallMeasurement(store, payload);
			optionalTraining(() => training?.delivery(metadata.attemptId));
		}
		return outcome;
	}
	const measurement = dispatchRecallMeasurement(store, payload);
	if (measurement !== null) return measurement;
	if (action === "cache_reuse") {
		if (typeof payload.original_attempt_id !== "string" || !payload.original_attempt_id) {
			return "cache_reuse action requires original_attempt_id";
		}
		const original = payload.original_attempt_id;
		const finish = optionalTraining(() => training?.retry(original, metadata));
		const cloned = clonePromptPackAttempt(store.db, original, metadata);
		optionalTraining(() => finish?.(cloned));
		return cloned;
	}
	if (action !== "record") return "ledger action is invalid";
	if (
		(payload.retrieval_status !== "skipped" && payload.retrieval_status !== "failed") ||
		typeof payload.failure_code !== "string" ||
		!payload.failure_code ||
		typeof payload.failure_stage !== "string" ||
		!payload.failure_stage
	) {
		return "record action requires retrieval_status, failure_code, and failure_stage";
	}
	return recordPromptPackTerminal(
		store.db,
		metadata,
		payload.retrieval_status,
		payload.failure_code,
		payload.failure_stage,
	);
}

type LedgerValidation =
	| { ok: true; payload: LedgerPayload }
	| {
			ok: false;
			status: 400 | 409;
			body: ReturnType<typeof invalidRequest> | ReturnType<typeof viewerContractUnsupported>;
	  };

function validateLedgerPayload(value: unknown): LedgerValidation {
	if (!isRecord(value)) {
		return { ok: false, status: 400, body: invalidRequest("request body must be an object") };
	}
	const validationError = validateMetadataEnvelope(value, ledgerPayloadSchema.shape);
	if (validationError?.startsWith("ledger metadata contains unsupported field:")) {
		return { ok: false, status: 409, body: viewerContractUnsupported() };
	}
	if (validationError) {
		return { ok: false, status: 400, body: invalidRequest(validationError) };
	}
	const parsed = ledgerPayloadSchema.safeParse(value);
	if (!parsed.success) {
		const message = parsed.error.issues[0]?.message ?? "request body must be an object";
		return { ok: false, status: 400, body: invalidRequest(message) };
	}
	const pathError = validateMetadataPaths(parsed.data);
	if (pathError) return { ok: false, status: 400, body: invalidRequest(pathError) };
	return { ok: true, payload: parsed.data };
}

/** The host can name a pack whose record still waits for the database. */
function storeEarlierRecords(store: MemoryStore, payload: AttemptPayload | LedgerPayload): void {
	const late = store.latePackRecords();
	late.storeNow(payload.attempt_id);
	if ("original_attempt_id" in payload && payload.original_attempt_id)
		late.storeNow(payload.original_attempt_id);
}

async function handleLedgerRequest(c: Context, getStore: StoreFactory, options: PackOptions) {
	const body = await c.req.json().catch(() => INVALID_JSON);
	if (body === INVALID_JSON) return c.json(invalidRequest("invalid json body"), 400);
	const validated = validateLedgerPayload(body);
	if (!validated.ok) return c.json(validated.body, validated.status);
	try {
		const store = getStore();
		const target = validateViewerTarget(store, validated.payload, {
			requireCurrentIdentity: true,
		});
		if (!target.ok) return c.json(target.body, target.status);
		const training = optionalTraining(() => trainingRequest(c, options, store, validated.payload));
		storeEarlierRecords(store, validated.payload);
		const outcome = withShortPackWriteWait(store.db, () =>
			dispatchLedger(store, validated.payload, training),
		);
		if (typeof outcome === "string") return c.json(invalidRequest(outcome), 400);
		if (outcome.ok) return c.json(outcome);
		return c.json(outcome, ledgerFailureStatus(outcome.reason));
	} catch {
		return c.json(
			{ error: { code: "ledger_failed", message: "prompt-pack ledger operation failed" } },
			500,
		);
	}
}

function handleProfileRequest(c: Context, getStore: StoreFactory, options: PackOptions) {
	c.header("Cache-Control", "no-store");
	try {
		const store = getStore();
		if (!store.hasCurrentIdentity()) return c.json(viewerIdentityMismatch(), 409);
		const address = options.registrations?.address(store);
		if (address) c.header("X-Codemem-Registration", address);
		if (
			optionalTraining(
				() =>
					options.turnHost?.enabled(store) ||
					(address &&
						store.db
							.prepare("SELECT enabled FROM local_training_preference WHERE id=1")
							.pluck()
							.get() === 1),
			)
		)
			c.header("X-Codemem-Training", "turn");
		if (options.turnHost && c.req.header("X-Codemem-Checkout") === options.turnHost.checkoutDigest)
			c.header("X-Codemem-Checkout", "matched");
		return c.json({
			service: "codemem-viewer",
			protocol_version: PROMPT_TRANSPORT_PROTOCOL_RANGE.protocolVersion,
			min_supported_protocol_version: PROMPT_TRANSPORT_PROTOCOL_RANGE.minSupportedProtocolVersion,
			db_path: resolvePath(reportedDbPath(store.dbPath)),
			identity_target: currentIdentityTarget(),
			// Optional routes this viewer serves. Clients treat a missing entry
			// (including older viewers that omit the field) as unsupported.
			// The source check is always listed. A plugin takes a complete profile without it for one of
			// a version before 0.53, and then keeps adding memories without checking them.
			capabilities: [SOURCE_CHECK_CAPABILITY, ...(options.capabilities ?? [])],
		});
	} catch {
		return c.json(
			{ error: { code: "profile_failed", message: "viewer profile could not be read" } },
			500,
		);
	}
}

function snapshotCheckout(checkout?: CheckoutSnapshot) {
	try {
		return checkout?.();
	} catch {
		// Checkout evidence is optional, even before the request can be parsed.
		return;
	}
}

function bindCheckout(
	snapshot: ReturnType<CheckoutSnapshot>,
	store: MemoryStore,
	body: PackRequestPayload,
	context: AutomaticContext | null | undefined,
) {
	if (!context) return;
	const sessionID = body.automatic_context?.host_session_id;
	const attempt = body.attempt;
	if (!snapshot || !body.cwd || !sessionID || body.automatic_context?.source !== "opencode") return;
	if (attempt?.source !== "opencode" || attempt.source_session_id !== sessionID) return;
	if (!body.db_path || !body.identity_target) return;
	try {
		return snapshot(store, { sessionID, attemptId: attempt.attempt_id, cwd: body.cwd, context });
	} catch {
		// Shadow metadata is optional even if checkout discovery fails.
		return;
	}
}

function packFingerprint(
	store: MemoryStore,
	request: ValidatedPackRequest,
	artifacts: Awaited<ReturnType<MemoryStore["buildMemoryPackWithTraceAsync"]>>,
) {
	try {
		return promptPackArtifactFingerprint(store.db, request.context, request.filters, artifacts);
	} catch {
		// Fingerprinting is instrumentation and must not block pack delivery.
		return undefined;
	}
}

function ledgerFields(
	fingerprint: string | undefined,
	outcome: RetrievalLedgerWriteOutcome | undefined,
) {
	return {
		...(fingerprint ? { ledger_artifact_fingerprint: fingerprint } : {}),
		...(outcome?.ok === false && outcome.reason === "idempotency_conflict"
			? { ledger_outcome: outcome }
			: {}),
	};
}

export type PackRelease = (
	store: MemoryStore,
	session: string,
	attempt: string,
	digest: string,
) => string | undefined;
const releaseRequest = z.strictObject({
	db_path: z.string().min(1),
	identity_target: z.record(z.string(), z.unknown()),
	release: z.strictObject({
		session_id: z.string().min(1).max(MAX_METADATA_FIELD_CHARS),
		attempt_id: z.string().min(1).max(MAX_METADATA_FIELD_CHARS),
		ordinary_digest: z.string().regex(/^[a-f0-9]{64}$/),
	}),
});
type PackOptions = {
	registrations?: ViewerRegistrations;
	turnHost?: TurnHost;
	capabilities?: readonly string[];
	checkout?: CheckoutSnapshot;
	authority?: ViewerAuthorityOptions;
	release?: PackRelease;
};

function optionalTraining<T>(read: () => T) {
	try {
		return read();
	} catch {
		// A stale owner or unavailable training store must not affect ordinary delivery.
		return;
	}
}

/** Memories the plugin left out because the session already has them. */
function omittedIds(header: string | undefined) {
	if (!header || !/^[1-9]\d{0,15}(,[1-9]\d{0,15}){0,99}$/.test(header)) return [];
	return header.split(",").map(Number);
}

function trainingRequest(c: Context, options: PackOptions, store: MemoryStore, body: unknown) {
	const host = options.turnHost;
	if (!host || !options.authority || c.req.raw.signal.aborted) return;
	if (c.req.header("Origin") !== undefined || c.req.header("Sec-Fetch-Site") !== undefined) return;
	if (c.req.header("Content-Type")?.split(";")[0]?.trim() !== "application/json") return;
	if (viewerListenerReach(options.authority, { requireBoundAddress: true }) !== "this_machine")
		return;
	// Both callers already validated the target. Training additionally requires explicit pairing.
	if (!isRecord(body) || !body.db_path || !body.identity_target) return;
	const messageId = c.req.header("X-Codemem-Message");
	function turn(metadata: PromptPackAttemptMetadata) {
		if (!messageId || !/^[a-zA-Z0-9_-]{1,512}$/.test(messageId)) return;
		const { attemptId, sourceSessionId: sessionId, requestId } = metadata;
		if (metadata.source !== "opencode" || !sessionId || !requestId) return;
		return { attemptId, sessionId, requestId, messageId };
	}
	return {
		prepare(request: PackRequestPayload) {
			if (!request.attempt || !request.cwd || request.automatic_context?.source !== "opencode")
				return;
			const input = turn(attemptMetadata(request.attempt));
			if (!input || request.automatic_context.host_session_id !== input.sessionId) return;
			return host.prepare(store, { ...input, location: request.cwd });
		},
		retry(original: string, metadata: PromptPackAttemptMetadata) {
			const input = turn(metadata);
			if (input) return host.retry(store, original, input);
		},
		delivery(id: string) {
			const digest = c.req.header("X-Codemem-Supplied");
			if (digest === "none") host.delivery(store, id, null);
			else if (digest && /^[a-f0-9]{64}$/.test(digest))
				host.delivery(store, id, digest, omittedIds(c.req.header("X-Codemem-Omitted")));
		},
	};
}

// Finalize the existing attempt without retrieving, recording or caching a second pack.
function releasePack(c: Context, getStore: StoreFactory, options: PackOptions, body: unknown) {
	c.header("Cache-Control", "no-store");
	if (
		!options.release ||
		!options.authority ||
		viewerListenerReach(options.authority, { requireBoundAddress: true }) !== "this_machine" ||
		c.req.header("Origin") !== undefined ||
		c.req.header("Sec-Fetch-Site") !== undefined ||
		c.req.header("Content-Type")?.split(";")[0]?.trim() !== "application/json"
	)
		return c.body(null, 403);
	const request = releaseRequest.safeParse(body);
	if (!request.success) return c.json(invalidRequest("invalid pack release"), 400);
	try {
		const store = getStore();
		const target = validateViewerTarget(store, request.data, {
			requireCurrentIdentity: true,
			requirePairedTargets: true,
		});
		if (!target.ok) return c.json(target.body, target.status);
		if (c.req.raw.signal.aborted) return c.body(null, 204);
		const { session_id, attempt_id, ordinary_digest } = request.data.release;
		const text = options.release(store, session_id, attempt_id, ordinary_digest);
		if (text) return c.json({ pack_text: text });
	} catch {
		// Permission or evidence may change between retrieval and handoff.
	}
	return c.body(null, 204);
}

// A hint only saves an unnecessary handoff. It authorizes neither release nor reuse.
function advertisePackCheck(
	c: Context,
	options: PackOptions,
	outcome: RetrievalLedgerWriteOutcome,
	finish: ReturnType<typeof bindCheckout>,
) {
	if (!finish) return;
	if (!outcome.ok || !outcome.value.inserted || !options.release || !options.authority) return;
	if (
		c.req.header("X-Codemem-Pack") !== "prepare" ||
		c.req.header("Origin") !== undefined ||
		c.req.header("Sec-Fetch-Site") !== undefined
	)
		return;
	if (viewerListenerReach(options.authority, { requireBoundAddress: true }) === "this_machine")
		c.header("X-Codemem-Pack", "check");
}

function packRequestError(c: Context, reason: string) {
	if (reason.startsWith("request body contains unsupported field:"))
		return c.json(viewerContractUnsupported(), 409);
	return c.json(invalidRequest(reason), 400);
}

function checkoutOptions(c: Context, getStore: StoreFactory, options: PackOptions): PackOptions {
	const lease = c.req.header("X-Codemem-Checkout-Lease");
	if (lease === undefined) return options;
	const { authority, capabilities, registrations } = options;
	const local =
		authority && viewerListenerReach(authority, { requireBoundAddress: true }) === "this_machine";
	const registered = local && optionalTraining(() => registrations?.read(getStore(), lease));
	// An expired or unknown lease cannot fall back to the launch checkout.
	return { authority, capabilities, registrations, ...(registered || {}) };
}

async function buildHeldArtifacts(
	store: MemoryStore,
	request: ValidatedPackRequest,
	signal: AbortSignal,
) {
	let sources: readonly string[] = [];
	const artifacts = await store.buildMemoryPackWithTraceAsync(
		...packRequestArgs(request, signal, (tokens) => {
			sources = tokens;
		}),
	);
	return { artifacts, sources };
}

/** Records the pack before it is given out, or keeps the record while the database is busy. */
function recordPack(
	store: MemoryStore,
	request: ValidatedPackRequest,
	attempt: AttemptPayload,
	artifacts: Awaited<ReturnType<MemoryStore["buildMemoryPackWithTraceAsync"]>>,
): RetrievalLedgerWriteOutcome {
	return timeLookupPart("save", () => {
		storeEarlierRecords(store, attempt);
		return withShortPackWriteWait(store.db, () =>
			recordPromptPackArtifacts(
				store.db,
				attemptMetadata(attempt),
				request.context,
				request.filters,
				artifacts,
				{ onNotStored: (record) => store.latePackRecords().add(record) },
			),
		);
	});
}

const asksForSources = (c: Context) => c.req.header(SOURCES_HEADER) === "tokens";

/** Always there when the plugin asked. A pack without it comes from an older Viewer. */
function sourceFields(c: Context, response: PackResponse, sources: readonly string[]) {
	return asksForSources(c) ? { source_tokens: packSources(response, sources) } : {};
}

/** Tokens are for plugins, and a plugin sends neither header. */
const isBrowser = (c: Context) =>
	c.req.header("Origin") !== undefined || c.req.header("Sec-Fetch-Site") !== undefined;

/** Answers a request for tokens that gets none, before the pack is built. */
async function refuseSources(c: Context, next: Next) {
	if (!asksForSources(c)) return next();
	c.header("Cache-Control", "no-store");
	if (isBrowser(c)) return c.body(null, 403);
	// A release gives out other text than the pack it belongs to, and can't name its memories.
	if (c.req.header("X-Codemem-Pack") === "release")
		return c.json(invalidRequest("a release has no source tokens"), 400);
	return next();
}

/** A release looks up nothing. */
const logSlow = (getStore: StoreFactory) => (c: Context, next: Next) =>
	c.req.header("X-Codemem-Pack") === "release"
		? next()
		: logSlowLookup(next, { getDb: () => getStore().db });

/** Which memories that a plugin added to a conversation are still readable and unchanged. */
async function checkSources(c: Context, getStore: StoreFactory) {
	c.header("Cache-Control", "no-store");
	if (isBrowser(c)) return c.body(null, 403);
	const body = await parseJsonObjectBody(c, MAX_SOURCE_CHECK_BYTES);
	if (body instanceof Response) return body;
	const request = sourceCheckSchema.safeParse(body);
	if (!request.success) return c.json(invalidRequest("invalid source check"), 400);
	try {
		const store = getStore();
		const target = validateViewerTarget(store, request.data, { requireCurrentIdentity: true });
		if (!target.ok) return c.json(target.body, target.status);
		return c.json({ held: [...store.stillReadable(request.data.source_tokens)] });
	} catch {
		return c.json(
			{ error: { code: "source_check_failed", message: "memories could not be checked" } },
			500,
		);
	}
}

export function packTransportRoutes(getStore: StoreFactory, defaults: PackOptions = {}) {
	const app = new Hono();

	app.get("/api/prompt-pack-profile", (c) =>
		handleProfileRequest(c, getStore, checkoutOptions(c, getStore, defaults)),
	);

	app.post("/api/pack/check", (c) => checkSources(c, getStore));

	app.post("/api/pack", refuseSources, logSlow(getStore), async (c) => {
		const options = checkoutOptions(c, getStore, defaults);
		// Taking a new snapshot retires the previous attempt before JSON parsing.
		if (c.req.header("X-Codemem-Pack") === "release")
			return releasePack(c, getStore, options, await c.req.json().catch(() => INVALID_JSON));
		const snapshot = snapshotCheckout(options.checkout);
		const parsed = await c.req.json().catch(() => INVALID_JSON);
		if (parsed === INVALID_JSON) return c.json(invalidRequest("invalid json body"), 400);
		const request = validatePackRequest(parsed);
		if (typeof request === "string") return packRequestError(c, request);
		try {
			const store = getStore();
			const target = validateViewerTarget(store, parsed, { requireCurrentIdentity: true });
			if (!target.ok) return c.json(target.body, target.status);
			const attempt = request.attempt;
			if (!attempt) return await handleUntracedPackRequest(c, store, request);
			const finish = bindCheckout(snapshot, store, parsed, request.automaticContext);
			const capture = optionalTraining(() =>
				trainingRequest(c, options, store, parsed)?.prepare(parsed),
			);
			const { artifacts, sources } = await buildHeldArtifacts(store, request, c.req.raw.signal);
			c.req.raw.signal.throwIfAborted();
			const ledgerArtifactFingerprint = packFingerprint(store, request, artifacts);
			let ledgerOutcome: RetrievalLedgerWriteOutcome | undefined;
			try {
				ledgerOutcome = recordPack(store, request, attempt, artifacts);
				finish?.(ledgerOutcome, artifacts)?.catch(() => {
					// Comparison runs synchronously, but delivery does not wait for observer promises.
				});
				advertisePackCheck(c, options, ledgerOutcome, finish);
				const recorded = ledgerOutcome;
				optionalTraining(() => capture?.(recorded, artifacts));
			} catch {
				// Ledger instrumentation is best-effort and must not block pack delivery.
			}
			store.assertStillReadable(sources);
			return c.json({
				...withCheckedItems(store, artifacts.response),
				...ledgerFields(ledgerArtifactFingerprint, ledgerOutcome),
				...sourceFields(c, artifacts.response, sources),
			});
		} catch {
			return c.json(
				{ error: { code: "pack_failed", message: "memory pack could not be built" } },
				500,
			);
		}
	});

	app.post("/api/prompt-pack-ledger", (c) =>
		handleLedgerRequest(c, getStore, checkoutOptions(c, getStore, defaults)),
	);

	return app;
}

/** A name from another device only where the check confirmed it, as the MCP pack answers. */
function withCheckedItems(store: MemoryStore, pack: PackResponse): PackResponse {
	const items = inOneSnapshot(store.db, () =>
		withAuthorChecks(store.db, store.deviceId, pack.items),
	);
	return { ...pack, items };
}

async function handleUntracedPackRequest(
	c: Context,
	store: MemoryStore,
	request: ValidatedPackRequest,
) {
	let sources: readonly string[] = [];
	const pack = await store.buildMemoryPackAsync(
		...packRequestArgs(request, c.req.raw.signal, (tokens) => {
			sources = tokens;
		}),
	);
	c.req.raw.signal.throwIfAborted();
	return c.json({ ...withCheckedItems(store, pack), ...sourceFields(c, pack, sources) });
}
