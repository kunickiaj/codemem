import { createHash } from "node:crypto";
import { type DelegatedBriefContext, normalizeCaptureContext } from "./capture-context.js";
import { redactCapturedContent } from "./capture-secrets.js";
import { type Database, toJsonNullable } from "./db.js";
import { stripPrivate, stripPrivateObj } from "./ingest-sanitize.js";
import { accountRawEventWrite, rawEventTransaction } from "./learning-capture.js";
import { sanitizeRawEventEnvelope } from "./private-text.js";
import { cleanProjectIdentity } from "./project-identity.js";
import { ensureRawEventCaptureContextSchema } from "./schema-bootstrap.js";
import type { SecretScanner } from "./secret-scanner.js";

const SESSION_ID_KEYS = [
	"session_stream_id",
	"session_id",
	"stream_id",
	"opencode_session_id",
] as const;
const SOURCE_PATTERN = /^[a-z][a-z0-9._-]*$/;
const EVENT_FIELD_PATTERN = /^[A-Za-z0-9._:-]+$/;
const MAX_SOURCE_LENGTH = 64;
const MAX_EVENT_FIELD_LENGTH = 128;

export interface RawEventIngestStore {
	db: Database;
	/** Replaces secrets in payloads. Without a store, use `captureScannerFromConfig()`. */
	captureScanner: SecretScanner;
}

export interface RawEventIngestSession {
	source: string;
	streamId: string;
}

export interface RawEventIngestResult {
	inserted: number;
	skipped: number;
	received: number;
	sessions: RawEventIngestSession[];
}

export interface RawEventValidationResult {
	received: number;
	request: Record<string, unknown>;
}

interface NormalizedEvent {
	hostSessionId: string;
	captureContext: DelegatedBriefContext | null;
	streamId: string;
	eventId: string;
	eventIdAliases: string[];
	/** The payload differs from the one the event ID may have been made from. */
	redacted: boolean;
	eventType: string;
	payload: Record<string, unknown>;
	tsWallMs: number | null;
	tsMonoMs: number | null;
	cwd: string | null;
	project: string | null;
	/** "chosen" when the host took `project` from CODEMEM_PROJECT. It travels with `project`. */
	projectNameSource: ChosenProjectName;
	startedAt: string | null;
}

type ChosenProjectName = "chosen" | null;

interface NormalizedRequest {
	source: string;
	defaultStreamId: string | null;
	events: NormalizedEvent[];
	received: number;
	requestMeta: Pick<NormalizedEvent, "cwd" | "project" | "projectNameSource" | "startedAt">;
}

type SessionMetadata = NormalizedRequest["requestMeta"];

interface StreamIdResolution {
	streamId: string | null;
	error: RawEventIngestValidationError | null;
}

export class RawEventIngestValidationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "RawEventIngestValidationError";
	}
}

function validationError(message: string): never {
	throw new RawEventIngestValidationError(message);
}

function normalizeSource(value: unknown): string {
	if (value == null) return "opencode";
	if (typeof value !== "string") validationError("source must be string");
	const source = value.trim().toLowerCase();
	if (!source) validationError("source is required");
	if (source.length > MAX_SOURCE_LENGTH || !SOURCE_PATTERN.test(source)) {
		validationError("source must use 1-64 letters, digits, dots, underscores, or hyphens");
	}
	return source;
}

function resolveStreamId(value: Record<string, unknown>): string | null {
	const aliases = new Map<string, string>();
	for (const key of SESSION_ID_KEYS) {
		const raw = value[key];
		if (raw == null) continue;
		if (typeof raw !== "string") validationError(`${key} must be string`);
		const normalized = raw.trim();
		if (normalized) aliases.set(key, normalized);
	}
	if (aliases.size === 0) return null;
	if (new Set(aliases.values()).size !== 1) validationError("conflicting session id fields");
	const streamId = aliases.values().next().value;
	if (!streamId) return null;
	if (streamId.startsWith("msg_")) validationError("invalid session id");
	return streamId;
}

function resolveDefaultStreamId(value: Record<string, unknown>): StreamIdResolution {
	try {
		return { streamId: resolveStreamId(value), error: null };
	} catch (error) {
		if (!(error instanceof RawEventIngestValidationError)) throw error;
		if (error.message !== "invalid session id") throw error;
		return { streamId: null, error };
	}
}

function resolveEventStreamId(
	item: Record<string, unknown>,
	defaultStreamId: StreamIdResolution,
): string {
	const eventStreamId = resolveStreamId(item);
	if (eventStreamId) return eventStreamId;
	if (defaultStreamId.error) throw defaultStreamId.error;
	if (!defaultStreamId.streamId) validationError("session id required");
	return defaultStreamId.streamId;
}

function optionalString(value: Record<string, unknown>, key: string): string | null {
	const raw = value[key];
	if (raw == null) return null;
	if (typeof raw !== "string") validationError(`${key} must be string`);
	return raw || null;
}

/** Session metadata is captured content, so it loses private blocks before storage. */
function optionalProjectIdentity(
	value: Record<string, unknown>,
	key: "cwd" | "project",
): string | null {
	const identity = optionalString(value, key);
	return cleanProjectIdentity(identity == null ? null : stripPrivate(identity) || null);
}

/**
 * Reads the Project identity an envelope object carries. Only "chosen" is recorded, and only
 * beside a Project name. Other strings are ignored so a newer host's values do not fail ingest.
 */
function optionalProject(
	value: Record<string, unknown>,
): Pick<NormalizedEvent, "project" | "projectNameSource"> {
	const project = optionalProjectIdentity(value, "project");
	const source = optionalString(value, "project_name_source");
	return { project, projectNameSource: project && source === "chosen" ? "chosen" : null };
}

function optionalContentString(value: Record<string, unknown>, key: string): string | null {
	const text = optionalString(value, key);
	return text == null ? null : stripPrivate(text) || null;
}

function optionalNumber(value: Record<string, unknown>, key: string): number | null {
	const raw = value[key];
	if (raw == null) return null;
	if (typeof raw !== "number" && typeof raw !== "string") {
		validationError(`${key} must be number`);
	}
	const parsed = Number(raw);
	if (!Number.isFinite(parsed)) validationError(`${key} must be number`);
	return parsed;
}

function optionalEventSeq(value: Record<string, unknown>): number | null {
	const raw = value.event_seq;
	if (raw == null) return null;
	if (typeof raw !== "number" && typeof raw !== "string") {
		validationError("event_seq must be int");
	}
	if (typeof raw === "string" && !/^-?\d+$/.test(raw)) {
		validationError("event_seq must be int");
	}
	const parsed = Number(raw);
	if (!Number.isSafeInteger(parsed)) validationError("event_seq must be int");
	return parsed;
}

function validateEventField(value: unknown, field: "event_id" | "event_type"): string {
	if (typeof value !== "string") validationError(`${field} must be string`);
	const normalized = value.trim();
	if (!normalized) validationError(`${field} required`);
	if (normalized.length > MAX_EVENT_FIELD_LENGTH || !EVENT_FIELD_PATTERN.test(normalized)) {
		validationError(`${field} has invalid syntax`);
	}
	return normalized;
}

function stableStringify(value: unknown): string {
	return (
		JSON.stringify(value, (_key, item) => {
			if (item == null || typeof item !== "object" || Array.isArray(item)) return item;
			const sorted: Record<string, unknown> = {};
			for (const key of Object.keys(item as Record<string, unknown>).sort()) {
				sorted[key] = (item as Record<string, unknown>)[key];
			}
			return sorted;
		}) ?? ""
	);
}

/** Legacy normalized senders may omit event_id until Viewer ingress migrates in PR 3. */
function generatedEventId(
	eventType: string,
	payload: Record<string, unknown>,
	eventSeq: number | null,
	tsWallMs: number | null,
	tsMonoMs: number | null,
): string {
	const seed =
		eventSeq == null
			? { m: tsMonoMs, p: payload, t: eventType, w: tsWallMs }
			: { p: payload, s: eventSeq, t: eventType };
	const digest = createHash("sha256")
		.update(stableStringify(seed), "utf8")
		.digest("hex")
		.slice(0, 16);
	return eventSeq == null ? `legacy-${digest}` : `legacy-seq-${eventSeq}-${digest}`;
}

function legacyStringSequenceEventId(
	eventType: string,
	payload: Record<string, unknown>,
	eventSeq: string,
): string {
	const digest = createHash("sha256")
		.update(stableStringify({ p: payload, s: eventSeq, t: eventType }), "utf8")
		.digest("hex")
		.slice(0, 16);
	return `legacy-seq-${eventSeq}-${digest}`;
}

function eventHostGeneration(value: unknown, source: string): "v2" | null {
	if (value == null) return null;
	if (source !== "opencode" || value !== "v2") {
		validationError("host_generation must be v2 on an opencode event");
	}
	return "v2";
}

function normalizeEvent(
	item: Record<string, unknown>,
	defaultStreamId: StreamIdResolution,
	{ source, scanner }: { source: string; scanner: SecretScanner },
): NormalizedEvent {
	if (item.source != null && normalizeSource(item.source) !== source) {
		validationError("event source conflicts with request source");
	}
	const streamId = resolveEventStreamId(item, defaultStreamId);
	const eventType = validateEventField(item.event_type, "event_type");
	const eventSeq = optionalEventSeq(item);
	const tsWallMsValue = optionalNumber(item, "ts_wall_ms");
	const tsWallMs = tsWallMsValue == null ? null : Math.floor(tsWallMsValue);
	const tsMonoMs = optionalNumber(item, "ts_mono_ms");
	const rawPayload = item.payload ?? {};
	if (typeof rawPayload !== "object" || Array.isArray(rawPayload)) {
		validationError("payload must be an object");
	}
	const original = stripPrivateObj(rawPayload) as Record<string, unknown>;
	// This is routing provenance, never user-supplied event content. A legacy
	// payload must not impersonate a V2 host to change the account used by extraction.
	delete original.codemem_host_generation;
	if (eventHostGeneration(item.host_generation, source)) {
		// Keep provenance in the existing event JSON without changing source/stream identity.
		original.codemem_host_generation = "v2";
	}
	// Provenance is checked against the text as sent, before any of it is replaced.
	const provenance = normalizeCaptureContext(item.capture_context, {
		source,
		streamId,
		eventType,
		payload: original,
	});
	const { payload, captureContext } = redactCapturedContent(
		{ payload: original, captureContext: provenance },
		scanner,
	);
	// An ID made from the content uses the content as sent. After redaction, two events that
	// differ only in a secret would get the same ID.
	const rawEventId = item.event_id;
	const eventId =
		rawEventId == null || rawEventId === ""
			? generatedEventId(eventType, original, eventSeq, tsWallMs, tsMonoMs)
			: validateEventField(rawEventId, "event_id");
	const eventIdAliases = [eventId];
	if ((rawEventId == null || rawEventId === "") && typeof item.event_seq === "string") {
		const legacyEventId = legacyStringSequenceEventId(eventType, original, item.event_seq);
		if (legacyEventId !== eventId) eventIdAliases.push(legacyEventId);
	}
	return {
		hostSessionId: streamId,
		streamId,
		captureContext,
		eventId,
		eventIdAliases,
		redacted: payload !== original,
		eventType,
		payload,
		tsWallMs,
		tsMonoMs,
		cwd: optionalProjectIdentity(item, "cwd"),
		...optionalProject(item),
		startedAt: optionalContentString(item, "started_at"),
	};
}

function normalizeRequest(
	request: Record<string, unknown>,
	scanner: SecretScanner,
): NormalizedRequest {
	const source = normalizeSource(request.source);
	const defaultStreamId = resolveDefaultStreamId(request);
	const rawEvents = request.events == null ? [request] : request.events;
	if (!Array.isArray(rawEvents)) validationError("events must be a list");
	const events: NormalizedEvent[] = [];
	for (const rawEvent of rawEvents) {
		if (rawEvent == null || typeof rawEvent !== "object" || Array.isArray(rawEvent)) {
			validationError("event must be an object");
		}
		events.push(
			normalizeEvent(rawEvent as Record<string, unknown>, defaultStreamId, { source, scanner }),
		);
	}
	return {
		source,
		defaultStreamId: defaultStreamId.streamId,
		events,
		received: rawEvents.length,
		requestMeta: {
			cwd: optionalProjectIdentity(request, "cwd"),
			...optionalProject(request),
			startedAt: optionalContentString(request, "started_at"),
		},
	};
}

/** Duplicate-only batches can fill missing context, but only new events replace recorded context. */
function sessionMetadataForEvents({
	events,
	candidates,
	requestMeta,
	applyRequestMeta,
	previous,
}: {
	events: NormalizedEvent[];
	candidates: NormalizedEvent[];
	requestMeta: SessionMetadata;
	applyRequestMeta: boolean;
	previous?: SessionMetadata;
}): SessionMetadata {
	const metadataEvents = candidates.length > 0 ? candidates : events;
	const eventMeta = metadataEvents.reduce(
		(meta, event) => ({
			cwd: event.cwd ?? meta.cwd,
			...laterProject(event, meta),
			startedAt: event.startedAt ?? meta.startedAt,
		}),
		{ cwd: null, project: null, projectNameSource: null, startedAt: null } as SessionMetadata,
	);
	const fallback = applyRequestMeta
		? requestMeta
		: { cwd: null, project: null, projectNameSource: null, startedAt: null };
	const incoming = {
		cwd: eventMeta.cwd ?? fallback.cwd,
		...laterProject(eventMeta, fallback),
		startedAt: eventMeta.startedAt ?? fallback.startedAt,
	};
	if (candidates.length > 0) return incoming;
	return {
		cwd: previous?.cwd ?? incoming.cwd,
		...projectOf(previous ?? incoming, incoming),
		startedAt: previous?.startedAt ?? incoming.startedAt,
	};
}

/** The first Project name that is set, with how it was set. */
function projectOf(
	preferred: Pick<SessionMetadata, "project" | "projectNameSource">,
	fallback: Pick<SessionMetadata, "project" | "projectNameSource">,
): Pick<SessionMetadata, "project" | "projectNameSource"> {
	const picked = preferred.project ? preferred : fallback;
	return {
		project: picked.project,
		projectNameSource: picked.projectNameSource === "chosen" ? "chosen" : null,
	};
}

/**
 * A batch event's Project over the ones before it, or over the request's own. An event that
 * repeats the name without saying how it was set keeps an earlier choice, as it would arriving in
 * its own request. An event that names another Project drops it.
 */
function laterProject(
	event: Pick<SessionMetadata, "project" | "projectNameSource">,
	earlier: Pick<SessionMetadata, "project" | "projectNameSource">,
): Pick<SessionMetadata, "project" | "projectNameSource"> {
	if (event.project && event.project === earlier.project && !event.projectNameSource)
		return projectOf(earlier, event);
	return projectOf(event, earlier);
}

function attributedEvent(
	event: NormalizedEvent,
	request: NormalizedRequest,
	{ singleHost }: { singleHost: boolean },
): NormalizedEvent {
	if (event.payload.codemem_host_generation !== "v2") return event;
	const applyRequestMeta = singleHost || request.defaultStreamId === event.hostSessionId;
	const cwd = event.cwd ?? (applyRequestMeta ? request.requestMeta.cwd : null);
	const { project, projectNameSource } = applyRequestMeta
		? laterProject(event, request.requestMeta)
		: event;
	if (!cwd) return event;
	const digest = createHash("sha256")
		.update(JSON.stringify([event.hostSessionId, cwd, project]))
		.digest("hex");
	return {
		...event,
		cwd,
		project,
		projectNameSource,
		startedAt: event.startedAt ?? (applyRequestMeta ? request.requestMeta.startedAt : null),
		streamId: `opencode-v2:${digest}`,
	};
}

function unseenStreamEvents(
	store: RawEventIngestStore,
	source: string,
	hostSessionId: string,
	events: NormalizedEvent[],
): { candidates: NormalizedEvent[]; skippedDuplicate: number } {
	let skippedDuplicate = 0;
	const seenIds = new Set<string>();
	const uniqueCandidates = events.filter((event) => {
		if (event.eventIdAliases.some((eventId) => seenIds.has(eventId))) {
			skippedDuplicate++;
			return false;
		}
		for (const eventId of event.eventIdAliases) seenIds.add(eventId);
		return true;
	});
	const existingIds = new Set<string>();
	const candidateEventIds = [...new Set(uniqueCandidates.flatMap((event) => event.eventIdAliases))];
	for (let offset = 0; offset < candidateEventIds.length; offset += 500) {
		const eventIds = candidateEventIds.slice(offset, offset + 500);
		const placeholders = eventIds.map(() => "?").join(", ");
		const rows = store.db
			.prepare(
				`SELECT event_id FROM raw_events
				 WHERE source = ? AND opencode_session_id = ? AND event_id IN (${placeholders})`,
			)
			.all(source, hostSessionId, ...eventIds) as Array<{ event_id: string | null }>;
		for (const row of rows) {
			if (row.event_id) existingIds.add(row.event_id);
		}
	}
	const candidates = uniqueCandidates.filter(
		(event) => !event.eventIdAliases.some((eventId) => existingIds.has(eventId)),
	);
	skippedDuplicate += uniqueCandidates.length - candidates.length;
	return { candidates, skippedDuplicate };
}

function readStreamPosition(store: RawEventIngestStore, source: string, streamId: string) {
	const sessionRow = store.db
		.prepare(
			`SELECT last_received_event_seq, cwd, project, project_name_source AS projectNameSource,
				started_at AS startedAt
			 FROM raw_event_sessions WHERE source = ? AND stream_id = ?`,
		)
		.get(source, streamId) as (SessionMetadata & { last_received_event_seq: number }) | undefined;
	const maxRow = store.db
		.prepare(
			"SELECT MAX(event_seq) AS max_event_seq FROM raw_events WHERE source = ? AND stream_id = ?",
		)
		.get(source, streamId) as { max_event_seq: number | null };
	return {
		sessionRow,
		lastReceived: Math.max(
			Number(sessionRow?.last_received_event_seq ?? -1),
			Number(maxRow.max_event_seq ?? -1),
		),
	};
}

/** Records a stream's position and context. Existing context is kept unless an event brings new. */
const UPSERT_RAW_EVENT_SESSION = `INSERT INTO raw_event_sessions(
		source, stream_id, opencode_session_id, cwd, project, project_name_source, started_at,
		last_seen_ts_wall_ms, last_received_event_seq, last_flushed_event_seq, updated_at
	 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, -1, ?)
	 ON CONFLICT(source, stream_id) DO UPDATE SET
		opencode_session_id = excluded.opencode_session_id,
		cwd = COALESCE(excluded.cwd, raw_event_sessions.cwd),
		-- A new name brings its own source. The same name without one keeps a recorded choice.
		project_name_source = CASE
			WHEN excluded.project IS NOT NULL
				AND excluded.project IS NOT raw_event_sessions.project
			THEN excluded.project_name_source
			ELSE COALESCE(excluded.project_name_source, raw_event_sessions.project_name_source)
		END,
		project = COALESCE(excluded.project, raw_event_sessions.project),
		started_at = COALESCE(excluded.started_at, raw_event_sessions.started_at),
		last_seen_ts_wall_ms = CASE
			WHEN excluded.last_seen_ts_wall_ms IS NULL THEN raw_event_sessions.last_seen_ts_wall_ms
			WHEN raw_event_sessions.last_seen_ts_wall_ms IS NULL THEN excluded.last_seen_ts_wall_ms
			ELSE MAX(excluded.last_seen_ts_wall_ms, raw_event_sessions.last_seen_ts_wall_ms)
		END,
		last_received_event_seq = MAX(
			excluded.last_received_event_seq,
			raw_event_sessions.last_received_event_seq
		),
		updated_at = excluded.updated_at`;

/** Records the stream's position and the context its events carried. */
function writeStreamSession(
	store: RawEventIngestStore,
	stream: {
		source: string;
		streamId: string;
		hostSessionId: string;
		events: NormalizedEvent[];
		lastReceived: number;
		now: string;
	},
	{ cwd, project, projectNameSource, startedAt }: SessionMetadata,
): void {
	const lastSeen = stream.events.reduce<number | null>(
		(max, event) =>
			event.tsWallMs == null ? max : Math.max(max ?? event.tsWallMs, event.tsWallMs),
		null,
	);
	const session = store.db
		.prepare(UPSERT_RAW_EVENT_SESSION)
		.run(
			stream.source,
			stream.streamId,
			stream.hostSessionId,
			cwd,
			project,
			projectNameSource,
			startedAt,
			lastSeen,
			stream.lastReceived,
			stream.now,
		);
	accountRawEventWrite(store.db, session.changes);
}

function persistStream(
	store: RawEventIngestStore,
	source: string,
	streamId: string,
	events: NormalizedEvent[],
	request: NormalizedRequest,
	singleStream: boolean,
): { inserted: number; skippedDuplicate: number } {
	const hostSessionId = events[0]?.hostSessionId ?? streamId;
	const { candidates, skippedDuplicate } = unseenStreamEvents(store, source, hostSessionId, events);
	const position = readStreamPosition(store, source, streamId);
	let lastReceived = position.lastReceived;

	const now = new Date().toISOString();
	const insertEvent = store.db.prepare(
		`INSERT INTO raw_events(
			source, stream_id, opencode_session_id, event_id, event_seq,
			event_type, ts_wall_ms, ts_mono_ms, payload_json, created_at, capture_context_json
		 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	);
	let inserted = 0;
	for (const event of candidates) {
		const assignedSeq = lastReceived + 1;
		const written = insertEvent.run(
			source,
			streamId,
			hostSessionId,
			event.eventId,
			assignedSeq,
			event.eventType,
			event.tsWallMs,
			event.tsMonoMs,
			JSON.stringify(event.payload),
			now,
			toJsonNullable(event.captureContext),
		);
		accountRawEventWrite(store.db, written.changes);
		inserted++;
		lastReceived = assignedSeq;
	}

	const metadata = sessionMetadataForEvents({
		events,
		candidates,
		requestMeta: request.requestMeta,
		applyRequestMeta: singleStream || request.defaultStreamId === streamId,
		previous: position.sessionRow,
	});
	writeStreamSession(
		store,
		{ source, streamId, hostSessionId, events, lastReceived, now },
		metadata,
	);
	return { inserted, skippedDuplicate };
}

function recordIngestOutcome(
	store: RawEventIngestStore,
	inserted: number,
	skippedDuplicate: number,
): void {
	const now = new Date().toISOString();
	const skipped = skippedDuplicate;
	const sample = store.db
		.prepare(
			`INSERT INTO raw_event_ingest_samples(
				created_at, inserted_events, skipped_invalid, skipped_duplicate, skipped_conflict
			 ) VALUES (?, ?, 0, ?, ?)`,
		)
		.run(now, inserted, skippedDuplicate, 0);
	const stats = store.db
		.prepare(
			`INSERT INTO raw_event_ingest_stats(
				id, inserted_events, skipped_events, skipped_invalid,
				skipped_duplicate, skipped_conflict, updated_at
			 ) VALUES (1, ?, ?, 0, ?, ?, ?)
			 ON CONFLICT(id) DO UPDATE SET
				inserted_events = raw_event_ingest_stats.inserted_events + excluded.inserted_events,
				skipped_events = raw_event_ingest_stats.skipped_events + excluded.skipped_events,
				skipped_invalid = raw_event_ingest_stats.skipped_invalid + excluded.skipped_invalid,
				skipped_duplicate = raw_event_ingest_stats.skipped_duplicate + excluded.skipped_duplicate,
				skipped_conflict = raw_event_ingest_stats.skipped_conflict + excluded.skipped_conflict,
				updated_at = excluded.updated_at`,
		)
		.run(inserted, skipped, skippedDuplicate, 0, now);
	accountRawEventWrite(store.db, sample.changes + stats.changes);
}

export function ingestRawEvents(store: RawEventIngestStore, request: object): RawEventIngestResult {
	const normalized = normalizeRequest(request as Record<string, unknown>, store.captureScanner);
	ensureRawEventCaptureContextSchema(store.db);
	return rawEventTransaction(store.db, () => {
		const byStream = new Map<string, NormalizedEvent[]>();
		const singleHost = new Set(normalized.events.map((event) => event.hostSessionId)).size === 1;
		for (const input of normalized.events) {
			const event = attributedEvent(input, normalized, { singleHost });
			const events = byStream.get(event.streamId) ?? [];
			events.push(event);
			byStream.set(event.streamId, events);
		}
		let inserted = 0;
		let skippedDuplicate = 0;
		const sessions: RawEventIngestSession[] = [];
		const singleStream = byStream.size === 1;
		for (const [streamId, events] of byStream) {
			const result = persistStream(
				store,
				normalized.source,
				streamId,
				events,
				normalized,
				singleStream,
			);
			inserted += result.inserted;
			skippedDuplicate += result.skippedDuplicate;
			sessions.push({ source: normalized.source, streamId });
		}
		recordIngestOutcome(store, inserted, skippedDuplicate);
		return {
			inserted,
			skipped: skippedDuplicate,
			received: normalized.received,
			sessions,
		};
	});
}

/** A request's event with the payload and provenance that ingestion would keep. */
function withKeptContent(
	item: Record<string, unknown>,
	{ eventId, payload, captureContext, redacted }: NormalizedEvent,
): Record<string, unknown> {
	const kept = { ...item };
	if (redacted) kept.event_id = eventId;
	if (item.payload != null) {
		// The request says this beside the payload, and ingestion adds it again.
		const { codemem_host_generation: _generation, ...content } = payload;
		kept.payload = content;
	}
	// Unchecked provenance is dropped here. It could otherwise match the redacted text later.
	if (item.capture_context != null) kept.capture_context = captureContext;
	return kept;
}

export function validateRawEvents(
	request: object,
	scanner: SecretScanner,
): RawEventValidationResult {
	// Each event of a request is cleaned on its own, so one event cannot hide another's
	// fields. Payloads also lose sensitive fields; routing fields are left as sent.
	const sanitized = sanitizeRawEventEnvelope(request as Record<string, unknown>, stripPrivateObj);
	const { events, received } = normalizeRequest(sanitized, scanner);
	const kept = (item: unknown, index: number) =>
		withKeptContent(item as Record<string, unknown>, events[index] as NormalizedEvent);
	if (!Array.isArray(sanitized.events)) return { received, request: kept(sanitized, 0) };
	// Ingestion ignores these beside a list of events, so they are not kept unchecked.
	const { payload: _payload, capture_context: _context, ...batch } = sanitized;
	return { received, request: { ...batch, events: sanitized.events.map(kept) } };
}
