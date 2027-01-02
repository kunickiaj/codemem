/**
 * MemoryStore — the main read/write surface for the codemem memory store.
 *
 * Manages a better-sqlite3 connection to the on-disk database and exposes
 * CRUD, search, pack, and sync helpers. Fresh databases are auto-bootstrapped
 * on first construction: if the connected file has no schema (user_version 0),
 * `bootstrapSchema` runs before `assertSchemaReady` so every CLI/MCP entry
 * point gets a ready-to-use store without requiring an explicit
 * `codemem db init` invocation first.
 */

import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { resolve } from "node:path";
import { and, desc, eq, gt, inArray, isNotNull, lt, lte, or, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { normalizeCaptureContext } from "./capture-context.js";
import {
	type CapturedContent,
	createCaptureScanner,
	redactCapturedContent,
} from "./capture-secrets.js";
import { readCoordinatorSyncConfig } from "./coordinator-sync-config.js";
import { notSetAsideSql } from "./copies-set-aside.js";
import {
	type DatabaseFileIdentity,
	databaseFileAt,
	databaseFileOpened,
} from "./database-file-identity.js";
import type { Database } from "./db.js";
import {
	assertSchemaReady,
	connectUpgraded,
	DEFAULT_DB_PATH,
	ensureAdditiveSchemaCompatibility,
	ensurePlannerStats,
	fromJson,
	isEmbeddingDisabled,
	loadSqliteVec,
	optimizeWithoutWaiting,
	resolveDbPath,
	tableExists,
	toJson,
	toJsonNullable,
} from "./db.js";
import {
	buildFilterBranchesWithContext,
	type CheckedReadContext,
	withSetAsideCopies,
} from "./filters.js";
import { saveForget } from "./forget-not-saved.js";
import type { HeldPack } from "./held-pack.js";
import { SourcesUnavailableError } from "./held-sources.js";
import { spaceClassifier } from "./hidden-memories.js";
import { LatePackRecords } from "./late-pack-records.js";
import {
	accountCaptureWrite,
	accountRawEventWrite,
	accountSessionWrite,
	captureTransaction,
	insertWithCaptureCheck,
	rawEventTransaction,
} from "./learning-capture.js";
import { assertLocalIdentityCurrent } from "./local-identity-generation.js";
import { type LocalReader, readableMemoryIds } from "./local-read-context.js";
import { forgetUnrecordedRevision, memoryWrittenHere } from "./memory-copy-provenance.js";
import { type MemoryCorrection, memoryCorrection } from "./memory-correction.js";
import {
	recordForeignMemoryRevision,
	recordLocalCreationSnapshot,
} from "./memory-creation-provenance.js";
import { buildMemoryDedupKey, normalizeMemoryDedupTitle } from "./memory-dedup.js";
import {
	copiesOfMemory,
	ForgetDeviceNotYoursError,
	isDeletedCopy,
} from "./memory-forget-history.js";
import { validateMemoryKind } from "./memory-kinds.js";
import {
	adoptLocalCapture,
	assertLocalCaptureAdoptionActors,
	hasPendingLocalCapture,
} from "./memory-local-capture.js";
import {
	cleanStr,
	deliverableMemoryIds,
	getMemory,
	inOneSnapshot,
	readableRowsStoredTwice,
	readableSessionMemoryIds,
	recentMemories,
	recentMemoriesByKinds,
	resolveOwnershipFilterContext,
	snapshotOwnershipPredicate,
} from "./memory-reads.js";
import { writeMemoryRevision } from "./memory-revision-writes.js";
import {
	assertMayTurnOnSharing,
	hasMemoryVisibility,
	visibilityWorkspaceIds,
} from "./memory-sharing.js";
import { allocateLocalCaptureMemorySource } from "./memory-source-identity.js";
import { readCodememConfigFile } from "./observer-config.js";
import type { PackArtifacts, PackAssemblyRequest } from "./pack.js";
import {
	buildMemoryPack,
	buildMemoryPackAsync,
	buildMemoryPackTrace,
	buildMemoryPackTraceAsync,
	buildMemoryPackWithTrace,
	buildMemoryPackWithTraceAsync,
} from "./pack.js";
import { beginPackDelivery, type PackDeliveryGuard } from "./pack-worker/pack-delivery-proof.js";
import {
	createPackWorkerExecutor,
	type PackWorkerExecutor,
} from "./pack-worker/pack-worker-executor.js";
import { REPOSITORY_IDENTITY_METADATA_KEY, resolveGitRepositoryIdentity } from "./project.js";
import {
	LegacySharedReviewReassignmentUnavailableError,
	ProjectChangeUnavailableError,
	sessionIsInProject,
} from "./project-change-unavailable.js";
import { cleanProjectIdentity } from "./project-identity.js";
import {
	fileByProjectRecord,
	PROJECT_NAME_SOURCE_METADATA_KEY,
	type ProjectNameSource,
	type SessionProjectEvidence,
	type SpaceAccess,
	sessionProjectNameSource,
} from "./project-space-filing.js";
import { type CopyProjects, copyProjectsConflict } from "./project-space-send.js";
import { hydrateRawEvent, loadPriorDelegatedBriefEvents } from "./raw-event-context.js";
import { populateMemoryRefs } from "./ref-populate.js";
import type { RefQueryOptions, RefQueryResult } from "./ref-queries.js";
import { findByConcept as findByConceptFn, findByFile as findByFileFn } from "./ref-queries.js";
import { resolveSameActorPeerIds } from "./same-actor-peers.js";
import * as schema from "./schema.js";
import { belongsInLegacyReview } from "./scope-backfill.js";
import { LEGACY_SHARED_REVIEW_SCOPE_ID } from "./scope-resolution.js";
import {
	ensureMemoryScopeId,
	resolveMemoryScopeId,
	resolveSessionScopeId,
} from "./scope-stamping.js";
import { resolveVisibleScopeIds, type ScopeVisibilityOptions } from "./scope-visibility.js";
import { ScopeWriteAuthorityError } from "./scope-write-authority-error.js";
import {
	activeMemoryMatches,
	type ExplainOptions,
	explain as explainFn,
	search as searchFn,
	timeline as timelineFn,
} from "./search.js";
import {
	loadScannerOptionsFromConfig,
	mergeDetections,
	type ScanDetection,
	SecretScanner,
} from "./secret-scanner.js";
import {
	getSemanticExecutorOverride,
	isSemanticIdentityChangedError,
	isSemanticStoreClosedError,
	type PackSemanticExecutor,
	type SemanticSearchInput,
	SemanticStoreClosedError,
} from "./semantic/semantic-executor-seam.js";
import {
	createSemanticExecutor,
	hasReadySemanticCatalog,
} from "./semantic/semantic-worker-executor.js";
import { summarySessionId } from "./semantic/semantic-worker-ranking.js";
import { arrivedWithoutPersonSql, ownedAsItArrived } from "./sent-memory-person.js";
import { shownSessionSql } from "./session-reads.js";
import { sourceTokens, stillReadable } from "./source-tokens.js";
import { hasSpaceReadDenials } from "./space-read-denials.js";
import { loadRuntimeSigningPublicKey } from "./sync-identity.js";
import {
	effectiveSyncProjectFilters,
	recordForgottenMemoryTombstone,
	recordReplicationOp,
	shownVisibility,
	syncCopyAllowedByFilters,
} from "./sync-replication.js";
import type {
	AutomaticContext,
	ClassifiedUsageEventRow,
	ExplainResponse,
	MemoryFilters,
	MemoryItem,
	MemoryItemResponse,
	MemoryResult,
	PackExecutionOptions,
	PackRenderOptions,
	PackResponse,
	PackTrace,
	SemanticExecutionOptions,
	StoreStats,
	TimelineItemResponse,
	UsageEventRow,
} from "./types.js";
import { queueVectorBackfill } from "./vector-backfill-queue.js";
import { configuredVectorIndexModel, VectorIndexMaintenance } from "./vector-index-maintenance.js";
import { ensureVectorIndexReady } from "./vector-index-upgrade.js";
import { vectorStoreExists } from "./vector-layout.js";
import { type SemanticSearchResult, semanticSearch, storeVectors } from "./vectors.js";
import { notWithheldSql } from "./withheld-sessions.js";

/** Memories moved per write transaction when this device adopts its identity. */
const ACTOR_CANONICALIZATION_BATCH = 500;

// Recovery debits and per-batch call clocks are private accounting, not observer usage.
const PUBLIC_USAGE_EVENT_PREDICATE =
	"event != 'observer_recovery_scope_denial' AND event NOT GLOB 'observer_recovery_call_clock:*'";

function classifiedUsageSql(sourceSql: string): string {
	return `WITH classified_usage AS (
		SELECT usage_events.*,
			CASE WHEN json_valid(usage_events.metadata_json)
				THEN json_extract(usage_events.metadata_json, '$.token_usage.source')
				ELSE NULL
			END AS usage_source
		${sourceSql}
	)
	SELECT event,
		COUNT(*) AS count,
		COALESCE(SUM(CASE WHEN event = 'observer_call' AND usage_source IS NOT 'provider' THEN 0 ELSE COALESCE(tokens_read, 0) END), 0) AS tokens_read,
		COALESCE(SUM(CASE WHEN event = 'observer_call' AND usage_source IS NOT 'provider' THEN 0 ELSE COALESCE(tokens_written, 0) END), 0) AS tokens_written,
		COALESCE(SUM(COALESCE(tokens_saved, 0)), 0) AS tokens_saved,
		SUM(CASE WHEN usage_source = 'provider' THEN 1 ELSE 0 END) AS measured_count,
		SUM(CASE WHEN usage_source = 'estimate' OR (event = 'pack' AND usage_source IS NULL) THEN 1 ELSE 0 END) AS estimated_count,
		SUM(CASE WHEN event = 'observer_call' AND usage_source IS NOT NULL AND usage_source != 'provider' THEN 1 ELSE 0 END) AS unavailable_count,
		SUM(CASE WHEN event = 'observer_call' AND usage_source IS NULL THEN 1 ELSE 0 END) AS legacy_text_length_count,
		SUM(CASE WHEN event != 'observer_call' AND event != 'pack' AND usage_source IS NULL THEN 1 ELSE 0 END) AS legacy_unclassified_count
	FROM classified_usage
	WHERE ${PUBLIC_USAGE_EVENT_PREDICATE}
	GROUP BY event`;
}

function mapClassifiedUsageRow(row: Record<string, unknown>): ClassifiedUsageEventRow {
	return {
		event: String(row.event),
		count: Number(row.count ?? 0),
		tokens_read: Number(row.tokens_read ?? 0),
		tokens_written: Number(row.tokens_written ?? 0),
		tokens_saved: Number(row.tokens_saved ?? 0),
		token_unit: "tokens",
		measured_count: Number(row.measured_count ?? 0),
		estimated_count: Number(row.estimated_count ?? 0),
		unavailable_count: Number(row.unavailable_count ?? 0),
		legacy_text_length_count: Number(row.legacy_text_length_count ?? 0),
		legacy_unclassified_count: Number(row.legacy_unclassified_count ?? 0),
	};
}

function usageProvenance(events: ClassifiedUsageEventRow[]): StoreStats["usage"]["provenance"] {
	const totals = events.reduce(
		(sum, event) => ({
			token_unit: "tokens" as const,
			measured_count: sum.measured_count + event.measured_count,
			estimated_count: sum.estimated_count + event.estimated_count,
			unavailable_count: sum.unavailable_count + event.unavailable_count,
			legacy_text_length_count: sum.legacy_text_length_count + event.legacy_text_length_count,
			legacy_unclassified_count: sum.legacy_unclassified_count + event.legacy_unclassified_count,
		}),
		{
			token_unit: "tokens" as const,
			measured_count: 0,
			estimated_count: 0,
			unavailable_count: 0,
			legacy_text_length_count: 0,
			legacy_unclassified_count: 0,
		},
	);
	return {
		events: events.map(
			({
				event,
				count: _count,
				tokens_read: _read,
				tokens_written: _written,
				tokens_saved: _saved,
				...provenance
			}) => ({ event, ...provenance }),
		),
		totals,
	};
}

function buildUsageStats(events: ClassifiedUsageEventRow[]): StoreStats["usage"] {
	const sorted = events.sort((a, b) => b.count - a.count || a.event.localeCompare(b.event));
	return {
		events: sorted.map(({ event, count, tokens_read, tokens_written, tokens_saved }) => ({
			event,
			count,
			tokens_read,
			tokens_written,
			tokens_saved,
		})),
		totals: {
			events: sorted.reduce((sum, event) => sum + event.count, 0),
			tokens_read: sorted.reduce((sum, event) => sum + event.tokens_read, 0),
			tokens_written: sorted.reduce((sum, event) => sum + event.tokens_written, 0),
			tokens_saved: sorted.reduce((sum, event) => sum + event.tokens_saved, 0),
		},
		provenance: usageProvenance(sorted),
	};
}

// Helpers

/** ISO 8601 timestamp in UTC. */
function observerAdmissionErrorDetails(code: string): { type: string; message: string } {
	if (code === "scope_authority") {
		return {
			type: "ScopeWriteAuthorityError",
			message: "Scope write authority is unavailable; refresh scope membership and retry.",
		};
	}
	if (code === "session_withheld") {
		return {
			type: "SessionWithheldError",
			message: "A memory was used in this session that this device may not read any more.",
		};
	}
	if (code === "model_unavailable") {
		return {
			type: "ObserverModelUnavailable",
			message: "Selected model is unavailable in the OpenCode service; choose a model in Settings.",
		};
	}
	if (code === "service_unavailable") {
		return {
			type: "ObserverServiceUnavailable",
			message: "OpenCode service is unavailable; start it and retry.",
		};
	}
	return {
		type: "ObserverAuthError",
		message: "Observer authentication failed; waiting for credentials.",
	};
}

function nowIso(): string {
	return new Date().toISOString();
}

function memoryCreatedAt(requested: string | undefined, now: string): string {
	if (!requested) return now;
	const occurredAt = Date.parse(requested);
	if (!Number.isFinite(occurredAt) || occurredAt > Date.now() + 60_000) {
		throw new Error("invalid memory event time");
	}
	return new Date(occurredAt).toISOString();
}

function projectBasename(value: string | null | undefined): string {
	const raw = cleanStr(value);
	if (!raw) return "";
	const parts = raw.replace(/\\/g, "/").split("/").filter(Boolean);
	return parts[parts.length - 1] ?? raw;
}

/** Whether a memory belongs to the Project: by its session, or its own name when that has none. */
function showsUnderProject(copy: CopyProjects, selected: string): boolean {
	const name = cleanStr(copy.session_project) ?? cleanStr(copy.memory_project);
	return name === selected || projectBasename(name) === projectBasename(selected);
}

const LEGACY_SYNC_ACTOR_DISPLAY_NAME = "Legacy synced peer";
const LEGACY_SHARED_WORKSPACE_ID = "shared:legacy";
const DEFAULT_CROSS_SESSION_DEDUP_WINDOW_MS = 3_600_000;
const CROSS_SESSION_DEDUP_WINDOW_ENV = "CODEMEM_MEMORY_CROSS_SESSION_DEDUP_WINDOW_MS";
const MAX_CROSS_SESSION_DEDUP_WINDOW_MS = 8_640_000_000_000_000;
const CODEMEM_DEBUG_ENV = "CODEMEM_DEBUG";

type DedupHit = {
	id: number;
	scope: "same_session" | "cross_session";
};

function getMemoryDedupMatchText(title: string): string | null {
	const normalized = normalizeMemoryDedupTitle(title);
	const fallback = title.toLowerCase().replace(/\s+/g, " ").trim();
	return normalized || fallback || null;
}
function resolveCrossSessionDedupWindowMs(): number {
	const raw = process.env[CROSS_SESSION_DEDUP_WINDOW_ENV]?.trim();
	if (!raw) return DEFAULT_CROSS_SESSION_DEDUP_WINDOW_MS;
	const parsed = Number(raw);
	if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_CROSS_SESSION_DEDUP_WINDOW_MS;
	return Math.min(Math.floor(parsed), MAX_CROSS_SESSION_DEDUP_WINDOW_MS);
}

function isSameSessionDedupConstraintError(error: unknown): boolean {
	const message = error instanceof Error ? error.message.toLowerCase() : "";
	return (
		message.includes("idx_memory_items_same_session_dedup_unique") ||
		(message.includes("unique constraint failed") && message.includes("memory_items.session_id"))
	);
}

/** The Space a memory is in before it moves. Refuses to move one out of the legacy review. */
function scopeBeforeReassignment(db: Database, row: MemoryItem, newScopeId: string): string {
	// A memory the backfill hasn't filed yet must not take its Project's Space here first.
	const scopeId = belongsInLegacyReview(row)
		? LEGACY_SHARED_REVIEW_SCOPE_ID
		: ensureMemoryScopeId(db, row.id);
	if (!scopeId) throw new Error("memory scope could not be resolved");
	if (scopeId === LEGACY_SHARED_REVIEW_SCOPE_ID && scopeId !== newScopeId) {
		throw new LegacySharedReviewReassignmentUnavailableError();
	}
	return scopeId;
}

function sessionMetadata(
	cwd: string | null,
	metadata: Record<string, unknown> | undefined,
): Record<string, unknown> {
	const result = { ...metadata };
	delete result[REPOSITORY_IDENTITY_METADATA_KEY];
	if (!cwd) return result;
	const repositoryIdentity = resolveGitRepositoryIdentity(cwd)?.identity;
	if (repositoryIdentity) result[REPOSITORY_IDENTITY_METADATA_KEY] = repositoryIdentity;
	return result;
}

/** Pin file connections at open time so later worker opens do not depend on cwd. */
function connectionPath(dbPath: string): string {
	if (dbPath === ":memory:") return dbPath;
	return resolve(dbPath);
}

interface NormalizedRawEventBatchItem {
	captureContext: unknown;
	eventId: string;
	eventType: string;
	payload: Record<string, unknown>;
	tsWallMs: unknown;
	tsMonoMs: unknown;
}

interface NormalizedRawEventBatch {
	events: NormalizedRawEventBatchItem[];
	skippedDuplicate: number;
	skippedInvalid: number;
}

/** The newest event still stored for the session aliased `s`: one index seek. */
const NEWEST_STORED_EVENT_SEQ_SQL = `(
	SELECT MAX(e.event_seq) FROM raw_events e
	WHERE e.source = s.source AND e.stream_id = s.stream_id
)`;

function toStreamIdentity(row: { source: string; stream_id: string }) {
	return { source: String(row.source ?? "opencode"), streamId: String(row.stream_id ?? "") };
}

// MemoryStore

export interface MemoryStoreOptions {
	/** Directory already used by this runtime's sync signing setup. */
	keysDir?: string;
	/** Verified runtime context for callers that cannot access private keys. */
	runtimeSigningKey?: { deviceId: string; publicKey: string };
}

/** Identity only: post-commit vector inputs must come from the persisted row. */
export interface CreatedMemory {
	memoryId: number;
	importKey: string;
}

interface RememberOptions {
	createdAt?: string;
	replicate?: boolean;
	/** Internal new-row notification; deduplication never invokes this callback. */
	onCreated?: (created: CreatedMemory) => void;
}

/** What decides the visibility a memory is shown with. Metadata is cut to that, so rows group. */
const SHOWN_VISIBILITY_COLUMNS = {
	visibility: schema.memoryItems.visibility,
	workspace_id: schema.memoryItems.workspace_id,
	workspace_kind: schema.memoryItems.workspace_kind,
	metadata_json: sql<string | null>`CASE WHEN json_valid(${schema.memoryItems.metadata_json})
		THEN json_object(
			'visibility', json_extract(${schema.memoryItems.metadata_json}, '$.visibility'),
			'workspace_id', json_extract(${schema.memoryItems.metadata_json}, '$.workspace_id'),
			'workspace_kind', json_extract(${schema.memoryItems.metadata_json}, '$.workspace_kind'),
			'metadata_json', json_extract(${schema.memoryItems.metadata_json}, '$.metadata_json'))
		END`.as("shown_metadata"),
};
const SHOWN_VISIBILITY_GROUPS = [
	schema.memoryItems.visibility,
	schema.memoryItems.workspace_id,
	schema.memoryItems.workspace_kind,
	sql`shown_metadata`,
];

export class MemoryStore {
	readonly db: Database;
	readonly dbPath: string;
	private readonly openedDatabaseFile: DatabaseFileIdentity | null;
	deviceId: string;
	actorId: string;
	actorDisplayName: string;
	readonly crossSessionDedupWindowMs: number;
	private actorIdUsesDeviceFallback: boolean;
	private readonly identityChangeListeners = new Set<() => void>();
	private readonly runtimeKeyOptions: MemoryStoreOptions;
	/**
	 * Per-store secret scanner. Lives on the instance (not as a module global)
	 * so workspace-level rule overrides and allowlists can be wired without
	 * coupling between stores in the same process. Mutable so tests and
	 * follow-on issues (codemem-ben8, codemem-jasn) can swap it.
	 */
	scanner: SecretScanner;
	/** The scanner for captured events, which has more rules than the one for memories. */
	captureScanner: SecretScanner;
	private readonly pendingVectorWrites = new Set<Promise<void>>();
	private readonly vectorWriteAbort = new AbortController();
	private semanticExecutor: PackSemanticExecutor | undefined;
	private lateRecords: LatePackRecords | undefined;
	private packWorkerEnabled = false;
	private identityChanges = 0;
	private packWorker: PackWorkerExecutor | undefined;
	private vectorIndexMaintenance: VectorIndexMaintenance | undefined;
	private readonly pendingSemanticSearches = new Set<Promise<SemanticSearchResult[]>>();
	private semanticClosing = false;
	private closePromise: Promise<void> | undefined;
	private closed = false;

	/** Lazy Drizzle ORM wrapper — shares the same better-sqlite3 connection. */
	private _drizzle: ReturnType<typeof drizzle> | null = null;
	private get d() {
		if (!this._drizzle) this._drizzle = drizzle(this.db);
		return this._drizzle;
	}

	constructor(dbPath: string = DEFAULT_DB_PATH, options: MemoryStoreOptions = {}) {
		this.runtimeKeyOptions = {
			keysDir: options.keysDir ?? (process.env.CODEMEM_KEYS_DIR?.trim() || undefined),
			runtimeSigningKey: options.runtimeSigningKey ? { ...options.runtimeSigningKey } : undefined,
		};
		this.dbPath = resolveDbPath(dbPath);
		const path = connectionPath(this.dbPath);
		// Identified around the open, so that later openers of the path can be compared with
		// the file this connection holds.
		const fileBeforeOpen = databaseFileAt(path);
		this.db = connectUpgraded(path);
		this.openedDatabaseFile = databaseFileOpened(fileBeforeOpen, path);
		try {
			loadSqliteVec(this.db);
			assertSchemaReady(this.db);
			ensureAdditiveSchemaCompatibility(this.db);
			ensurePlannerStats(this.db);
		} catch (err) {
			this.db.close();
			throw err;
		}

		// Read config once and use it for both actor identity and scanner
		// rule overrides. Workspace-scoped rules and allowlist live under the
		// `secret_scanner` block (see loadScannerOptionsFromConfig).
		const config = readCodememConfigFile();
		const scannerOptions = loadScannerOptionsFromConfig(config);
		this.scanner = new SecretScanner(scannerOptions);
		this.captureScanner = createCaptureScanner(scannerOptions);

		// Resolve device ID: env var → sync_device table → stable "local" fallback.
		// Python uses exactly this order and fallback.
		const envDeviceId = process.env.CODEMEM_DEVICE_ID?.trim();
		if (envDeviceId) {
			this.deviceId = envDeviceId;
		} else {
			// Guard: sync_device may not exist in older/minimal schemas
			let dbDeviceId: string | undefined;
			try {
				const row = this.d
					.select({ device_id: schema.syncDevice.device_id })
					.from(schema.syncDevice)
					.limit(1)
					.get();
				dbDeviceId = row?.device_id;
			} catch {
				// Table doesn't exist — fall through to stable default
			}
			this.deviceId = dbDeviceId ?? "local";
		}

		// Resolve actor identity — matches Python load_config() precedence:
		// config file, then env override, then local fallbacks.
		const configActorId = Object.hasOwn(process.env, "CODEMEM_ACTOR_ID")
			? cleanStr(process.env.CODEMEM_ACTOR_ID)
			: (cleanStr(config.actor_id) ?? null);
		this.actorIdUsesDeviceFallback = !configActorId;
		this.actorId = configActorId || `local:${this.deviceId}`;

		const configDisplayName = Object.hasOwn(process.env, "CODEMEM_ACTOR_DISPLAY_NAME")
			? cleanStr(process.env.CODEMEM_ACTOR_DISPLAY_NAME)
			: (cleanStr(config.actor_display_name) ?? null);
		this.actorDisplayName =
			configDisplayName || process.env.USER?.trim() || process.env.USERNAME?.trim() || this.actorId;
		this.crossSessionDedupWindowMs = resolveCrossSessionDedupWindowMs();
		this.initializeVectorIndex();
	}

	private initializeVectorIndex(): void {
		// Non-reopenable databases retain inline compatibility; disabled stores do not upgrade vectors.
		if (this.db.name === ":memory:" || this.db.name === "" || isEmbeddingDisabled()) return;
		try {
			ensureVectorIndexReady(this.db, { configuredModel: configuredVectorIndexModel(this.db) });
			this.vectorIndexMaintenance = new VectorIndexMaintenance(this.db, () => this.semanticClosing);
		} catch (error) {
			this.db.close();
			throw error;
		}
	}

	hasCurrentIdentity(): boolean {
		const envDeviceId = process.env.CODEMEM_DEVICE_ID?.trim();
		let dbDeviceId: string | undefined;
		if (!envDeviceId) {
			try {
				const row = this.d
					.select({ device_id: schema.syncDevice.device_id })
					.from(schema.syncDevice)
					.limit(1)
					.get();
				dbDeviceId = row?.device_id;
			} catch {
				// Older/minimal schemas use the stable local fallback.
			}
		}
		const deviceId = envDeviceId || dbDeviceId || "local";
		return this.configuredIdentityMatches(deviceId);
	}

	/** Refuses writes from a process whose Identity a local switch superseded. */
	assertLocalIdentityCurrent(): void {
		assertLocalIdentityCurrent(this.db, this.actorId);
	}

	hasCurrentConfiguredIdentity(): boolean {
		const deviceId = process.env.CODEMEM_DEVICE_ID?.trim() || this.deviceId;
		return this.configuredIdentityMatches(deviceId);
	}

	private configuredIdentityMatches(deviceId: string): boolean {
		const config = readCodememConfigFile();
		const configActorId = Object.hasOwn(process.env, "CODEMEM_ACTOR_ID")
			? cleanStr(process.env.CODEMEM_ACTOR_ID)
			: (cleanStr(config.actor_id) ?? null);
		const actorId = configActorId || `local:${deviceId}`;
		return deviceId === this.deviceId && actorId === this.actorId;
	}

	onIdentityChanged(listener: () => void): () => void {
		this.identityChangeListeners.add(listener);
		return () => this.identityChangeListeners.delete(listener);
	}

	/** How many times this process has changed its Identity. */
	identityChangeCount(): number {
		return this.identityChanges;
	}

	private notifyIdentityChanged(): void {
		this.identityChanges += 1;
		for (const listener of this.identityChangeListeners) {
			try {
				listener();
			} catch {
				// Identity persistence must not fail because an observer failed.
			}
		}
	}

	private publishEnsuredDeviceIdentity(
		deviceId: string,
		actor?: { id: string; displayName: string },
	): void {
		this.deviceId = deviceId;
		if (actor) {
			this.actorId = actor.id;
			this.actorDisplayName = actor.displayName;
		}
		this.notifyIdentityChanged();
	}

	private fallbackActorForDeviceAdoption(
		fallbackActorId: string,
	): { display_name: string } | undefined {
		if (!tableExists(this.db, "actors")) return undefined;
		return this.db
			.prepare(
				`SELECT display_name FROM actors WHERE actor_id = ?
				 AND (? = 1 OR (is_local = 1 AND status = 'active'))`,
			)
			.get(fallbackActorId, this.actorIdUsesDeviceFallback ? 1 : 0) as
			| { display_name: string }
			| undefined;
	}

	refreshPersistedLocalIdentity(expectedActorId: string): boolean {
		const actorId = cleanStr(expectedActorId);
		if (!actorId) return false;
		try {
			if (!tableExists(this.db, "actors")) return false;
			const actor = this.db
				.prepare(
					`SELECT display_name FROM actors
					 WHERE actor_id = ? AND is_local = 1 AND status = 'active'
					   AND merged_into_actor_id IS NULL`,
				)
				.get(actorId) as { display_name: string } | undefined;
			const displayName = cleanStr(actor?.display_name);
			if (!actor || !displayName) return false;
			this.actorId = actorId;
			this.actorDisplayName = displayName;
			this.actorIdUsesDeviceFallback = false;
			this.notifyIdentityChanged();
			return true;
		} catch {
			return false;
		}
	}

	/** Read-only preflight; callers that mutate actors must keep it in their write transaction. */
	/** Whether local capture still awaits adoption by this device's actor. */
	hasPendingLocalCapture(): boolean {
		return hasPendingLocalCapture(this.db);
	}

	assertPendingLocalCaptureAdoptionActors(): void {
		if (!hasPendingLocalCapture(this.db)) return;
		assertLocalCaptureAdoptionActors(this.db, this.deviceId, this.actorId);
	}

	adoptEnsuredDeviceIdentity(deviceId: string): void {
		const normalizedDeviceId = deviceId.trim();
		if (!normalizedDeviceId || normalizedDeviceId === "local") return;
		if (this.deviceId !== "local") {
			this.resumeFallbackActorCanonicalization();
			return;
		}
		const previousDeviceId = this.deviceId;
		const fallbackActorId = `local:${previousDeviceId}`;
		const fallbackActor = this.fallbackActorForDeviceAdoption(fallbackActorId);
		if (!this.actorIdUsesDeviceFallback && !fallbackActor) {
			this.db
				.transaction(() => {
					this.assertLocalIdentityCurrent();
					assertLocalCaptureAdoptionActors(this.db, normalizedDeviceId, this.actorId);
					this.adoptLocalCaptureForDevice(normalizedDeviceId);
				})
				.immediate();
			this.publishEnsuredDeviceIdentity(normalizedDeviceId);
			return;
		}

		const nextActorId = this.actorIdUsesDeviceFallback
			? `local:${normalizedDeviceId}`
			: this.actorId;
		const nextActorDisplayName = this.displayNameForDeviceAdoption(
			fallbackActorId,
			nextActorId,
			fallbackActor,
		);
		this.persistDeviceAdoption(
			normalizedDeviceId,
			fallbackActorId,
			nextActorId,
			nextActorDisplayName,
			fallbackActor,
		);
		// Publish only after every persistence mutation commits.
		if (this.actorIdUsesDeviceFallback) {
			this.publishEnsuredDeviceIdentity(normalizedDeviceId, {
				id: nextActorId,
				displayName: nextActorDisplayName,
			});
		} else {
			this.publishEnsuredDeviceIdentity(normalizedDeviceId);
		}
		this.canonicalizeFallbackActorRows(fallbackActorId, nextActorId);
	}

	/** Moves memories to the canonical actor, leaving what fails for the next identity check. */
	private canonicalizeFallbackActorRows(fallbackActorId: string, nextActorId: string): void {
		try {
			this.moveFallbackActorRows(fallbackActorId, nextActorId);
		} catch (err) {
			// The identity is already adopted; the rest of the rows move on the next check.
			console.warn(
				`[codemem] adoptEnsuredDeviceIdentity: moving memories to the canonical actor stopped: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	}

	/**
	 * Finishes moving memories to the canonical actor when an earlier adoption was
	 * interrupted. Only a store that adopted this identity resumes: its capture
	 * identity was adopted by this device, or its fallback actor was merged into
	 * this store's actor. A refused adoption moves nothing.
	 */
	private resumeFallbackActorCanonicalization(): void {
		const adopted =
			(tableExists(this.db, "memory_local_capture_adoption") &&
				this.db
					.prepare("SELECT 1 FROM memory_local_capture_adoption WHERE device_id = ?")
					.get(this.deviceId) !== undefined) ||
			this.db
				.prepare(
					"SELECT 1 FROM actors WHERE actor_id = 'local:local' AND status = 'merged' AND merged_into_actor_id = ?",
				)
				.get(this.actorId) !== undefined;
		if (adopted) this.canonicalizeFallbackActorRows("local:local", this.actorId);
	}

	/**
	 * Moves this device's memories that still carry the fallback actor to the
	 * canonical one: rows whose origin is blank, `local` or this device, since
	 * sharing can name this device as the origin before a row's batch lands.
	 * origin_device_id remains historical provenance, and a personal workspace
	 * follows the canonical actor. Sync withholds a row until it moves. A memory this device created takes a revision
	 * with its op, so peers that hold it learn its actor.
	 *
	 * Each batch is its own short write transaction, so adoption never holds the
	 * write lock for the whole store. Rows an interrupted run left behind move on
	 * the next identity check.
	 */
	private moveFallbackActorRows(fallbackActorId: string, nextActorId: string): void {
		const batch = this.db.prepare(
			`SELECT id, workspace_id FROM memory_items
			 WHERE actor_id = ?
			   AND (COALESCE(TRIM(origin_device_id), '') IN ('', 'local') OR origin_device_id = ?)
			 ORDER BY id LIMIT ?`,
		);
		const moveBatch = this.db.transaction(() => {
			const rows = batch.all(
				fallbackActorId,
				this.deviceId,
				ACTOR_CANONICALIZATION_BATCH,
			) as Array<{
				id: number;
				workspace_id: string | null;
			}>;
			const now = nowIso();
			for (const row of rows) {
				const workspaceId =
					row.workspace_id === `personal:${fallbackActorId}`
						? `personal:${nextActorId}`
						: row.workspace_id;
				writeMemoryRevision(this.db, {
					memoryId: row.id,
					changes: { actor_id: nextActorId, workspace_id: workspaceId },
					now,
				});
			}
			return rows.length;
		});
		// A full batch may leave more; a short one was the last.
		let moved: number;
		do moved = moveBatch.immediate();
		while (moved === ACTOR_CANONICALIZATION_BATCH);
	}

	private persistDeviceAdoption(
		deviceId: string,
		fallbackActorId: string,
		nextActorId: string,
		nextActorDisplayName: string,
		fallbackActor: { display_name: string } | undefined,
	): void {
		const now = nowIso();
		this.db
			.transaction(() => {
				this.assertLocalIdentityCurrent();
				assertLocalCaptureAdoptionActors(this.db, deviceId, this.actorId);
				this.adoptLocalCaptureForDevice(deviceId);
				if (fallbackActor) {
					this.db
						.prepare(
							`INSERT INTO actors(
						 actor_id, display_name, is_local, status, merged_into_actor_id, created_at, updated_at
						 ) VALUES (?, ?, 1, 'active', NULL, ?, ?)
						 ON CONFLICT(actor_id) DO UPDATE SET
						 display_name = excluded.display_name, is_local = 1, status = 'active',
						 merged_into_actor_id = NULL, updated_at = excluded.updated_at`,
						)
						.run(nextActorId, nextActorDisplayName, now, now);
				}
				// The memories move to the canonical actor after this commits, a batch at a time.
				if (!fallbackActor) return;
				this.db
					.prepare(
						`UPDATE actors SET is_local = 0, status = 'merged', merged_into_actor_id = ?, updated_at = ?
					 WHERE actor_id = ?`,
					)
					.run(nextActorId, now, fallbackActorId);
			})
			.immediate();
	}

	private adoptLocalCaptureForDevice(deviceId: string): void {
		const configuredDevice = process.env.CODEMEM_DEVICE_ID?.trim();
		if (configuredDevice && configuredDevice !== deviceId) return;
		if (!this.hasCurrentConfiguredIdentity()) return;
		const injected = this.runtimeKeyOptions.runtimeSigningKey;
		adoptLocalCapture(this.db, deviceId, {
			actorId: this.actorId,
			runtimeDeviceId: configuredDevice || this.deviceId,
			loadExpectedPublicKey: () => {
				if (injected) return injected.deviceId === deviceId ? injected.publicKey : undefined;
				return (
					loadRuntimeSigningPublicKey(this.db, {
						deviceId,
						keysDir: this.runtimeKeyOptions.keysDir,
					}) ?? undefined
				);
			},
		});
	}

	private displayNameForDeviceAdoption(
		fallbackActorId: string,
		nextActorId: string,
		fallbackActor: { display_name: string } | undefined,
	): string {
		const fallbackDisplayName = cleanStr(fallbackActor?.display_name);
		if (
			this.actorIdUsesDeviceFallback &&
			fallbackDisplayName &&
			fallbackDisplayName !== fallbackActorId
		)
			return fallbackDisplayName;
		return this.actorDisplayName === fallbackActorId ? nextActorId : this.actorDisplayName;
	}

	private findExistingDuplicateMemory(
		sessionId: number,
		kind: string,
		title: string,
		dedupKey: string | null,
		scopeId: string,
		provenance: {
			visibility: string;
			workspace_id: string;
		},
		now: string,
	): DedupHit | null {
		if (!dedupKey) return null;
		const matchTitle = getMemoryDedupMatchText(title);
		if (!matchTitle) return null;

		const sameSessionRows = this.db
			.prepare(
				`SELECT id, title
					 FROM memory_items
					 WHERE active = 1
				   AND session_id = ?
				   AND kind = ?
				   AND visibility = ?
				   AND workspace_id = ?
				   AND (scope_id = ? OR scope_id IS NULL OR TRIM(scope_id) = '')
				   AND (dedup_key = ? OR dedup_key IS NULL)
				 ORDER BY created_at DESC, id DESC`,
			)
			.all(
				sessionId,
				kind,
				provenance.visibility,
				provenance.workspace_id,
				scopeId,
				dedupKey,
			) as Array<{
			id: number;
			title: string;
		}>;
		for (const row of sameSessionRows) {
			if (getMemoryDedupMatchText(row.title) === matchTitle) {
				return { id: row.id, scope: "same_session" };
			}
		}

		// Cross-session matching is intentionally best-effort. We want to avoid
		// obvious duplicate bursts from adjacent sessions, but we do not enforce
		// a global uniqueness constraint because the time-window heuristic is not
		// strong enough to be a durable identity rule.
		if (this.crossSessionDedupWindowMs <= 0) return null;

		const since = new Date(Date.parse(now) - this.crossSessionDedupWindowMs).toISOString();
		const crossSessionRows = this.db
			.prepare(
				`SELECT id, title
					 FROM memory_items
					 WHERE active = 1
				   AND deleted_at IS NULL
				   AND session_id != ?
				   AND kind = ?
				   AND visibility = ?
				   AND workspace_id = ?
				   AND scope_id = ?
				   AND created_at >= ?
				   AND (dedup_key = ? OR dedup_key IS NULL)
				   AND ${notSetAsideSql(this.db, "memory_items.id")}
				 ORDER BY confidence DESC, created_at DESC, id DESC`,
			)
			.all(
				sessionId,
				kind,
				provenance.visibility,
				provenance.workspace_id,
				scopeId,
				since,
				dedupKey,
			) as Array<{
			id: number;
			title: string;
		}>;
		for (const row of crossSessionRows) {
			if (getMemoryDedupMatchText(row.title) === matchTitle) {
				return { id: row.id, scope: "cross_session" };
			}
		}
		return null;
	}

	/**
	 * Resolves a new memory's scope while the caller holds the write lock, so no Project mapping
	 * changes before the insert, and finds an existing duplicate in that scope. Without one, it
	 * refuses a shared write while sync requires attention. It never answers with a Space whose
	 * coordinator refuses this device: the settings can change after the caller's own check.
	 */
	private lockedWriteScope(
		sessionId: number,
		provenance: ReturnType<MemoryStore["resolveProvenance"]>,
		memory: {
			kind: string;
			title: string;
			dedupKey: string | null;
			now: string;
			metadata: Record<string, unknown>;
		},
	): { scopeId: string; dedupKey: string | null; existingHit: DedupHit | null } {
		const { scopeId, nameSource } = this.fileSession(sessionId, provenance.workspace_id);
		if (this.isRefusedSpace(scopeId)) throw new ScopeWriteAuthorityError();
		if (nameSource) memory.metadata[PROJECT_NAME_SOURCE_METADATA_KEY] = nameSource;
		const existingHit = this.findExistingDuplicateMemory(
			sessionId,
			memory.kind,
			memory.title,
			memory.dedupKey,
			scopeId,
			provenance,
			memory.now,
		);
		if (!existingHit) this.assertSharedMutationAllowed(provenance.visibility);
		const isKeyHeld = this.isDedupKeyHeldElsewhere(sessionId, provenance, { ...memory, scopeId });
		return { scopeId, dedupKey: isKeyHeld ? null : memory.dedupKey, existingHit };
	}

	/**
	 * Whether a memory of this session in another Space holds the title's dedup key, which only one
	 * active memory may do. The new one is then stored without a key, as after a change of
	 * visibility: the Space it goes to can change within a session, and that must not lose it.
	 */
	private isDedupKeyHeldElsewhere(
		sessionId: number,
		{ visibility, workspace_id }: ReturnType<MemoryStore["resolveProvenance"]>,
		{ kind, dedupKey, scopeId }: { kind: string; dedupKey: string | null; scopeId: string },
	): boolean {
		if (!dedupKey) return false;
		return !!this.db
			.prepare(`SELECT 1 FROM memory_items WHERE active = 1 AND session_id = ? AND kind = ?
				AND visibility = ? AND workspace_id = ? AND dedup_key = ? AND scope_id <> ?`)
			.get(sessionId, kind, visibility, workspace_id, dedupKey, scopeId);
	}

	/**
	 * Where a session's new memory files and how its Project name was set. With a coordinator, the
	 * Project's record decides. Without one, this device's mapping rows still do.
	 */
	private fileSession(
		sessionId: number,
		workspaceId: string | null,
		options: { readOnly?: boolean } = {},
	): { scopeId: string; nameSource: ProjectNameSource | null } {
		const session = this.sessionProjectEvidence(sessionId);
		const filed = fileByProjectRecord(this.db, {
			session,
			...this.spaceAccess(),
			config: readCoordinatorSyncConfig(),
		});
		if (filed) return filed;
		return {
			scopeId: resolveSessionScopeId(this.db, { sessionId, workspaceId, ...options }),
			nameSource: sessionProjectNameSource(session),
		};
	}

	private sessionProjectEvidence(sessionId: number): SessionProjectEvidence {
		const row = this.db
			.prepare("SELECT project, git_remote, metadata_json FROM sessions WHERE id = ?")
			.get(sessionId) as
			| { project: string | null; git_remote: string | null; metadata_json: string | null }
			| undefined;
		return {
			project: row?.project ?? null,
			gitRemote: row?.git_remote ?? null,
			metadataJson: row?.metadata_json ?? null,
		};
	}

	private logDedupHit(hit: DedupHit, kind: string, title: string): void {
		if (process.env[CODEMEM_DEBUG_ENV] !== "1") return;
		process.stderr.write(
			`[codemem] memory dedup hit scope=${hit.scope} existing_id=${hit.id} kind=${kind} title=${JSON.stringify(title)}\n`,
		);
	}

	/**
	 * Throw if sync is in a blocking phase and the memory has shared visibility.
	 * Private memories are always safe to write regardless of sync state.
	 *
	 * Uses the store's existing Drizzle instance to avoid re-instantiation on
	 * every mutation. The underlying query is a PK lookup on a 0-or-1-row table,
	 * so the cost is negligible.
	 */
	private assertSharedMutationAllowed(visibility: string | null | undefined): void {
		if (!visibility || visibility === "private") return;
		const row = this.d
			.select({ phase: schema.syncDaemonState.phase })
			.from(schema.syncDaemonState)
			.where(eq(schema.syncDaemonState.id, 1))
			.get();
		if (row?.phase === "needs_attention") {
			throw new Error("sync_rebootstrap_in_progress");
		}
	}

	/** Raw best-effort embedding queue; user writes use enqueueCommittedVectorWrites. */
	enqueueVectorWrite(memoryId: number, title: string, bodyText: string): void {
		if (this.db.inTransaction || this.semanticClosing || this.closed || isEmbeddingDisabled())
			return;
		let op: Promise<void> | null = null;
		op = storeVectors(this.db, memoryId, title, bodyText, { signal: this.vectorWriteAbort.signal })
			.catch(() => {
				// Non-fatal — keep memory writes resilient when embeddings are unavailable
			})
			.finally(() => {
				if (op) this.pendingVectorWrites.delete(op);
			});
		this.pendingVectorWrites.add(op);
	}

	async flushPendingVectorWrites(): Promise<void> {
		if (this.pendingVectorWrites.size === 0) return;
		await Promise.allSettled([...this.pendingVectorWrites]);
	}

	/**
	 * Lazy read-only actual-key context for managed access and proven local history. It follows the
	 * device this store runs as.
	 */
	scopeResolutionDeviceContext(): ScopeVisibilityOptions {
		const injected = this.runtimeKeyOptions.runtimeSigningKey;
		return {
			loadExpectedPublicKey: () => {
				const deviceId = this.deviceId;
				if (injected) return injected.deviceId === deviceId ? injected.publicKey : undefined;
				return (
					loadRuntimeSigningPublicKey(this.db, {
						deviceId,
						keysDir: this.runtimeKeyOptions.keysDir,
					}) ?? undefined
				);
			},
		};
	}

	/**
	 * Build the ownership/scope-visibility filter context for SQL filter
	 * builders. Snapshots claimed same-actor peers (and their legacy-sync actor
	 * ids) once so `ownership_scope=mine/theirs` SQL matches
	 * {@link buildOwnershipPredicate}. Shared by core read paths and viewer
	 * routes to keep a single source of truth for "is this mine?".
	 */
	ownershipFilterContext(
		options: ScopeVisibilityOptions = this.scopeResolutionDeviceContext(),
	): CheckedReadContext {
		return resolveOwnershipFilterContext(this, options);
	}

	/** Who reads, for a thread that opens the database itself and has no access to the keys. */
	localReader(): LocalReader {
		const publicKey = this.scopeResolutionDeviceContext().loadExpectedPublicKey?.();
		return { deviceId: this.deviceId, publicKey: publicKey ?? null };
	}

	private scopeVisibleFilterContext(): CheckedReadContext {
		return this.ownershipFilterContext();
	}

	// get

	/** The Spaces this device may see now. Being able to read a memory doesn't include its Space. */
	visibleScopeIds(): string[] {
		return resolveVisibleScopeIds(this.db, this.deviceId, this.scopeResolutionDeviceContext());
	}

	isScopeWritable(scopeId: string | null): boolean {
		return this.visibleScopeIds().includes(scopeId ?? "");
	}

	/** The Space access that filing a new memory by its Project record asks about. */
	spaceAccess(): SpaceAccess {
		return {
			canWrite: (scopeId) => this.isScopeWritable(scopeId),
			isRefused: (scopeId) => this.isRefusedSpace(scopeId),
		};
	}

	/** Whether a coordinator's refusal is all that keeps this device out of the Space. */
	private isRefusedSpace(scopeId: string): boolean {
		if (!hasSpaceReadDenials(this.db, this.deviceId)) return false;
		// Also keeps a Space without a coordinator independent of the signing key.
		if (this.isScopeWritable(scopeId)) return false;
		const { expectedPublicKey, loadExpectedPublicKey } = this.scopeResolutionDeviceContext();
		const publicKey = expectedPublicKey ?? loadExpectedPublicKey?.();
		return !!publicKey && spaceClassifier(this, publicKey)(scopeId).reason !== null;
	}

	/** Current scope authority for user-facing mutations, not authored-history read access. */
	canMutateMemory(memoryId: number): boolean {
		const scopeId = resolveMemoryScopeId(this.db, memoryId);
		return scopeId != null && this.isScopeWritable(scopeId);
	}

	/**
	 * Whether a person may forget this copy. That needs the access an edit needs, with one exception:
	 * while a coordinator refuses this device, a copy that was created here can still be forgotten,
	 * even when another device changed its text and it isn't shown any more. A copy that the person
	 * set aside isn't shown either, and can be forgotten as before.
	 */
	canForgetMemory(memoryId: number): boolean {
		if (this.canMutateMemory(memoryId) && this.mayRead(memoryId)) return true;
		const scopeId = resolveMemoryScopeId(this.db, memoryId);
		if (scopeId == null || !this.isRefusedSpace(scopeId)) return false;
		return memoryWrittenHere(this.db, memoryId, this.deviceId);
	}

	/** Whether this device may read the memory, also when the person set this copy aside. */
	private mayRead(memoryId: number): boolean {
		return inOneSnapshot(this.db, () => {
			const context = withSetAsideCopies(this.ownershipFilterContext());
			return readableMemoryIds(this.db, context, [memoryId]).has(memoryId);
		});
	}

	/** Keep read eligibility and current write authority separate at mutation entrypoints. */
	getForMutation(memoryId: number): MemoryItemResponse | null {
		if (!this.canMutateMemory(memoryId)) return null;
		return this.get(memoryId);
	}

	/**
	 * Fetch a single memory item by ID.
	 * Returns null if not found (does not filter by active status).
	 */
	get(memoryId: number): MemoryItemResponse | null {
		return getMemory(this, memoryId);
	}

	// startSession / endSession

	/**
	 * Create a new session row. Returns the session ID.
	 * Matches Python's store.start_session().
	 */
	startSession(opts: {
		cwd?: string;
		project?: string | null;
		gitRemote?: string | null;
		gitBranch?: string | null;
		user?: string;
		toolVersion?: string;
		metadata?: Record<string, unknown>;
	}): number {
		const now = nowIso();
		const cwd = opts.cwd == null ? process.cwd() : cleanProjectIdentity(opts.cwd);
		const metadata = sessionMetadata(cwd, opts.metadata);
		const rows = this.d
			.insert(schema.sessions)
			.values({
				started_at: now,
				cwd,
				project: cleanProjectIdentity(opts.project),
				git_remote: cleanProjectIdentity(opts.gitRemote),
				git_branch: cleanProjectIdentity(opts.gitBranch),
				user: opts.user ?? process.env.USER ?? "unknown",
				tool_version: opts.toolVersion ?? "manual",
				metadata_json: toJson(metadata),
				// New native rows get immutable bookkeeping keys, never ownership proof.
				// Reuse, imports, and historical reads must not mint or repair these keys.
				import_key: randomUUID(),
			})
			.returning({ id: schema.sessions.id })
			.all();
		const id = rows[0]?.id;
		if (id == null) throw new Error("session insert returned no id");
		return id;
	}

	getOrCreateSessionForOpencodeSession(opts: {
		opencodeSessionId: string;
		streamId?: string;
		source?: string;
		cwd?: string;
		project?: string | null;
		metadata?: Record<string, unknown>;
		startedAt?: string | null;
		toolVersion?: string;
		user?: string;
	}): number {
		const [source, streamId] = this.normalizeStreamIdentity(
			opts.source ?? "opencode",
			opts.streamId ?? opts.opencodeSessionId,
		);
		const existing = this.d
			.select({ session_id: schema.opencodeSessions.session_id })
			.from(schema.opencodeSessions)
			.where(
				and(
					eq(schema.opencodeSessions.source, source),
					eq(schema.opencodeSessions.stream_id, streamId),
				),
			)
			.get();
		if (existing?.session_id != null) {
			return Number(existing.session_id);
		}

		const startedAt = opts.startedAt ?? nowIso();
		const cwd = opts.cwd == null ? process.cwd() : cleanProjectIdentity(opts.cwd);
		const project = cleanProjectIdentity(opts.project);
		const metadata = sessionMetadata(cwd, opts.metadata);
		const sessionRows = this.d
			.insert(schema.sessions)
			.values({
				started_at: startedAt,
				cwd,
				project,
				git_remote: null,
				git_branch: null,
				user: opts.user ?? process.env.USER ?? "unknown",
				tool_version: opts.toolVersion ?? "raw_events",
				metadata_json: toJson(metadata),
				import_key: randomUUID(),
			})
			.returning({ id: schema.sessions.id })
			.all();
		const sessionId = sessionRows[0]?.id;
		if (sessionId == null) throw new Error("session insert returned no id");

		this.linkOpencodeSession({
			source,
			streamId,
			sessionId,
			opencodeSessionId: opts.opencodeSessionId,
		});
		return Number(sessionId);
	}

	private linkOpencodeSession(opts: {
		source: string;
		streamId: string;
		sessionId: number;
		opencodeSessionId?: string;
	}): void {
		const { source, streamId, sessionId } = opts;
		this.d
			.insert(schema.opencodeSessions)
			.values({
				opencode_session_id: opts.opencodeSessionId ?? streamId,
				source,
				stream_id: streamId,
				session_id: sessionId,
				created_at: nowIso(),
			})
			.onConflictDoUpdate({
				target: [schema.opencodeSessions.source, schema.opencodeSessions.stream_id],
				set: {
					opencode_session_id: sql`excluded.opencode_session_id`,
					session_id: sql`excluded.session_id`,
				},
			})
			.run();
	}

	/**
	 * End a session by recording ended_at.
	 * FIX: merges incoming metadata with existing instead of replacing.
	 * No-op if session doesn't exist.
	 */
	endSession(sessionId: number, metadata?: Record<string, unknown>): void {
		const now = nowIso();
		if (metadata) {
			// Read existing metadata and merge — prevents clobbering earlier fields
			const existing = this.d
				.select({ metadata_json: schema.sessions.metadata_json })
				.from(schema.sessions)
				.where(eq(schema.sessions.id, sessionId))
				.get();
			const existingMetadata = fromJson(existing?.metadata_json);
			const repositoryIdentity = existingMetadata[REPOSITORY_IDENTITY_METADATA_KEY];
			const merged = { ...existingMetadata, ...metadata };
			delete merged[REPOSITORY_IDENTITY_METADATA_KEY];
			if (typeof repositoryIdentity === "string" && repositoryIdentity) {
				merged[REPOSITORY_IDENTITY_METADATA_KEY] = repositoryIdentity;
			}
			const ended = this.d
				.update(schema.sessions)
				.set({ ended_at: now, metadata_json: toJson(merged) })
				.where(eq(schema.sessions.id, sessionId))
				.run();
			accountSessionWrite(this.db, ended.changes);
		} else {
			this.d
				.update(schema.sessions)
				.set({ ended_at: now })
				.where(eq(schema.sessions.id, sessionId))
				.run();
		}
	}

	// remember

	/**
	 * Require current authority before dedup or insert. Caller-owned transactions must
	 * collect identities and enqueueCommittedVectorWrites after committing for immediate
	 * inference. Durable repair intent is recorded with content even when inference is disabled.
	 * No text is collected.
	 */
	rememberForUser(
		sessionId: number,
		kind: string,
		title: string,
		bodyText: string,
		confidence = 0.5,
		tags?: string[],
		metadata?: Record<string, unknown>,
		options: { createdAt?: string; replicate?: boolean; createdMemories?: CreatedMemory[] } = {},
	): number {
		const validKind = validateMemoryKind(kind);
		const outerTransaction = this.db.inTransaction;
		const suppressVectors = isEmbeddingDisabled();
		if (outerTransaction && !options.createdMemories && !suppressVectors) {
			throw new Error("rememberForUser requires createdMemories inside a caller-owned transaction");
		}
		const created: CreatedMemory[] = [];
		const memoryId = captureTransaction(this.db, () => {
			this.assertLocalIdentityCurrent();
			this.assertSessionScopeWritable(sessionId, metadata);
			return this.remember(sessionId, validKind, title, bodyText, confidence, tags, metadata, {
				...options,
				onCreated: (identity) => created.push(identity),
			});
		});
		if (options.createdMemories) options.createdMemories.push(...created);
		if (!outerTransaction && !suppressVectors) this.enqueueCommittedVectorWrites(created);
		return memoryId;
	}

	/** Read committed, active rows by both identities; rolled-back/reused IDs are ignored. */
	committedVectorInputs(
		created: readonly CreatedMemory[],
	): Array<{ memoryId: number; title: string; bodyText: string }> {
		if (this.db.inTransaction) throw new Error("vector inputs require a committed transaction");
		const inputs: Array<{ memoryId: number; title: string; bodyText: string }> = [];
		const seen = new Set<number>();
		const read = this.db.prepare(
			`SELECT id AS memoryId, title, body_text AS bodyText FROM memory_items
			 WHERE id = ? AND import_key = ? AND active = 1 AND deleted_at IS NULL`,
		);
		for (const identity of created) {
			const row = read.get(identity.memoryId, identity.importKey) as
				| { memoryId: number; title: string; bodyText: string }
				| undefined;
			if (!row || seen.has(row.memoryId)) continue;
			seen.add(row.memoryId);
			inputs.push(row);
		}
		return inputs;
	}

	/** Call only after the actual outer commit; explicit global suppression remains a no-op. */
	enqueueCommittedVectorWrites(created: readonly CreatedMemory[]): void {
		const inputs = this.committedVectorInputs(created);
		if (isEmbeddingDisabled()) return;
		for (const row of inputs) this.enqueueVectorWrite(row.memoryId, row.title, row.bodyText);
	}

	/** Admission check; persistence callers must check again inside their transaction. */
	assertSessionScopeWritable(sessionId: number, metadata?: Record<string, unknown>): void {
		const scannedMetadata = this.scanner.redactValue(metadata ?? {});
		const provenance = this.resolveProvenance(scannedMetadata.value as Record<string, unknown>);
		// The same filing capture uses, so a stale mapping row cannot refuse a write the record allows.
		const { scopeId } = this.fileSession(sessionId, provenance.workspace_id, { readOnly: true });
		if (!this.isScopeWritable(scopeId)) throw new ScopeWriteAuthorityError();
	}

	/**
	 * Create a new memory item. Returns the new memory ID.
	 *
	 * Validates and normalizes the kind. Resolves provenance fields (actor_id,
	 * visibility, workspace_id, trust_state) matching Python's
	 * _resolve_memory_provenance logic.
	 */
	remember(
		sessionId: number,
		kind: string,
		title: string,
		bodyText: string,
		confidence = 0.5,
		tags?: string[],
		metadata?: Record<string, unknown>,
		options: RememberOptions = {},
	): number {
		const validKind = validateMemoryKind(kind);
		const now = nowIso();
		const createdAt = memoryCreatedAt(options.createdAt, now);

		// Scan for secrets BEFORE any further processing. The redacted forms are
		// what get deduped, embedded, and persisted; the originals never reach
		// disk. There is no override flag — see secret-scanner.ts.
		const scanner = this.scanner;
		const titleScan = scanner.scan(title);
		const bodyScan = scanner.scan(bodyText);
		const safeTitle = titleScan.redacted;
		const safeBody = bodyScan.redacted;

		// Tags are written verbatim into tags_text and mirrored into the FTS
		// index. Scan each one so a malformed caller can't use a tag as a
		// scanner bypass.
		const tagDetections: ScanDetection[] = [];
		const safeTags = tags
			? tags.map((t) => {
					const r = scanner.scan(t);
					tagDetections.push(...r.detections);
					return r.redacted;
				})
			: undefined;
		const tagsText = safeTags ? [...new Set(safeTags)].sort().join(" ") : "";

		const metaScan = scanner.redactValue(metadata ?? {});
		const metaPayload = { ...(metaScan.value as Record<string, unknown>) };
		const dedupKey = buildMemoryDedupKey(safeTitle);

		metaPayload.clock_device_id ??= this.deviceId;

		// Extract dedicated columns from metadata before they get buried in metadata_json
		const subtitle = typeof metaPayload.subtitle === "string" ? metaPayload.subtitle : null;
		const narrative = typeof metaPayload.narrative === "string" ? metaPayload.narrative : null;
		const facts = Array.isArray(metaPayload.facts) ? metaPayload.facts : null;
		const concepts = Array.isArray(metaPayload.concepts) ? metaPayload.concepts : null;
		const filesRead = Array.isArray(metaPayload.files_read) ? metaPayload.files_read : null;
		const filesModified = Array.isArray(metaPayload.files_modified)
			? metaPayload.files_modified
			: null;
		const promptNumber =
			typeof metaPayload.prompt_number === "number" ? metaPayload.prompt_number : null;
		const userPromptId =
			typeof metaPayload.user_prompt_id === "number" ? metaPayload.user_prompt_id : null;

		// Resolve provenance fields
		const provenance = this.resolveProvenance(metaPayload);
		let scopeId = "";

		// Denormalize the session's project name onto memory_items so that
		// cross-device sync (which does not replicate sessions) can still
		// surface this memory under its real project identity on peers.
		const sessionProject = this.sessionProjectEvidence(sessionId).project;

		let created: CreatedMemory | { existingHit: DedupHit };
		try {
			// Take the write lock before source-identity reads to prevent a stale snapshot at the first insert.
			created = captureTransaction(this.db, () => {
				const locked = this.lockedWriteScope(sessionId, provenance, {
					kind: validKind,
					title: safeTitle,
					dedupKey,
					now,
					metadata: metaPayload,
				});
				scopeId = locked.scopeId;
				if (locked.existingHit) return { existingHit: locked.existingHit };
				const importKey = this.memoryCreationImportKey(metadata, metaPayload);
				metaPayload.import_key = importKey;
				const id = this.insertMemoryRow({
					session_id: sessionId,
					kind: validKind,
					title: safeTitle,
					subtitle,
					body_text: safeBody,
					confidence,
					tags_text: tagsText,
					active: 1,
					created_at: createdAt,
					updated_at: now,
					metadata_json: toJson(metaPayload),
					actor_id: provenance.actor_id,
					actor_display_name: provenance.actor_display_name,
					visibility: provenance.visibility,
					workspace_id: provenance.workspace_id,
					workspace_kind: provenance.workspace_kind,
					origin_device_id: provenance.origin_device_id,
					origin_source: provenance.origin_source,
					trust_state: provenance.trust_state,
					narrative,
					facts: toJsonNullable(facts),
					concepts: toJsonNullable(concepts),
					files_read: toJsonNullable(filesRead),
					files_modified: toJsonNullable(filesModified),
					prompt_number: promptNumber,
					user_prompt_id: userPromptId,
					deleted_at: null,
					rev: 1,
					dedup_key: locked.dedupKey,
					import_key: importKey,
					scope_id: scopeId,
					project: sessionProject,
				});

				populateMemoryRefs(this.db, id, filesRead, filesModified, concepts);

				this.recordNewMemoryWrite(id, metadata, options);

				return { memoryId: id, importKey };
			});
		} catch (error) {
			if (!isSameSessionDedupConstraintError(error)) throw error;
			const existingSameSessionHit = this.findExistingDuplicateMemory(
				sessionId,
				validKind,
				safeTitle,
				dedupKey,
				scopeId,
				provenance,
				now,
			);
			if (existingSameSessionHit != null) {
				this.logDedupHit(existingSameSessionHit, validKind, safeTitle);
				return existingSameSessionHit.id;
			}
			throw error;
		}
		if ("existingHit" in created) {
			this.logDedupHit(created.existingHit, validKind, safeTitle);
			return created.existingHit.id;
		}

		this.scheduleRememberVectors(created, safeTitle, safeBody, options);

		const detections = mergeDetections(
			titleScan.detections,
			bodyScan.detections,
			metaScan.detections,
		);
		if (detections.length > 0) {
			this.logSecretRedactions(created.memoryId, validKind, detections);
		}

		return created.memoryId;
	}

	private insertMemoryRow(values: typeof schema.memoryItems.$inferInsert): number {
		return insertWithCaptureCheck(this.db, () => {
			const rows = this.d
				.insert(schema.memoryItems)
				.values(values)
				.returning({
					id: schema.memoryItems.id,
				})
				.all();
			const id = rows[0]?.id;
			if (id == null) throw new Error("memory insert returned no id");
			return id;
		});
	}

	private scheduleRememberVectors(
		created: CreatedMemory,
		title: string,
		bodyText: string,
		options: RememberOptions,
	): void {
		if (options.onCreated) options.onCreated(created);
		else this.enqueueVectorWrite(created.memoryId, title, bodyText);
	}

	private hasSuppliedMemoryIdentity(metadata: Record<string, unknown> | undefined): boolean {
		return ["import_key", "origin_device_id", "clock_device_id"].some((key) =>
			Object.hasOwn(metadata ?? {}, key),
		);
	}

	private recordNewMemoryProvenance(
		memoryId: number,
		metadata: Record<string, unknown> | undefined,
	): void {
		if (!this.hasSuppliedMemoryIdentity(metadata)) {
			recordLocalCreationSnapshot(this.db, memoryId);
			return;
		}
		const entityId = this.db
			.prepare("SELECT import_key FROM memory_items WHERE id = ?")
			.pluck()
			.get(memoryId);
		if (typeof entityId === "string") recordForeignMemoryRevision(this.db, entityId, "import");
	}

	private memoryCreationImportKey(
		metadata: Record<string, unknown> | undefined,
		scanned: Record<string, unknown>,
	): string {
		const configuredDevice = process.env.CODEMEM_DEVICE_ID?.trim();
		if (configuredDevice && configuredDevice !== this.deviceId) return randomUUID();
		// Caller-supplied identity fields cannot mint proof, even when empty or malformed.
		// This runs only after dedup, inside the new-memory transaction.
		if (this.hasSuppliedMemoryIdentity(metadata)) {
			return typeof scanned.import_key === "string" && scanned.import_key
				? scanned.import_key
				: randomUUID();
		}
		return (
			allocateLocalCaptureMemorySource(this.db, this.deviceId, this.scopeResolutionDeviceContext())
				?.entityId ?? randomUUID()
		);
	}

	private recordNewMemoryWrite(
		memoryId: number,
		metadata: Record<string, unknown> | undefined,
		options: { replicate?: boolean },
	): void {
		this.recordNewMemoryProvenance(memoryId, metadata);
		queueVectorBackfill(this.db, { upsertMemoryIds: [memoryId], deleteMemoryIds: [] });
		if (options.replicate === false) return;
		try {
			recordReplicationOp(this.db, { memoryId, opType: "upsert", deviceId: this.deviceId });
		} catch {
			// Non-fatal — don't block memory creation
		}
	}

	/**
	 * Log secret-redaction events for observability. Records the kind and
	 * count only — never the matched value. Gated on CODEMEM_DEBUG so normal
	 * use stays quiet, but the call site always runs so test coverage and
	 * future structured-logging hooks have a single chokepoint to grow into.
	 */
	private logSecretRedactions(memoryId: number, kind: string, detections: ScanDetection[]): void {
		if (process.env[CODEMEM_DEBUG_ENV] !== "1") return;
		const summary = detections.map((d) => `${d.kind}=${d.count}`).join(",");
		process.stderr.write(
			`[codemem] secret_scanner redacted memory_id=${memoryId} kind=${kind} detections=${summary}\n`,
		);
	}

	// provenance resolution

	/**
	 * Resolve provenance fields for a new memory, matching Python's
	 * _resolve_memory_provenance. Uses metadata overrides when present,
	 * falls back to store-level defaults.
	 */
	private resolveProvenance(metadata: Record<string, unknown>): {
		actor_id: string | null;
		actor_display_name: string | null;
		visibility: string;
		workspace_id: string;
		workspace_kind: string;
		origin_device_id: string;
		origin_source: string | null;
		trust_state: string;
	} {
		const clean = (v: unknown): string | null => {
			if (v == null) return null;
			const s = String(v).trim();
			return s.length > 0 ? s : null;
		};

		const actorId = clean(metadata.actor_id) ?? this.actorId;
		const actorDisplayName = clean(metadata.actor_display_name) ?? this.actorDisplayName;

		const explicitWorkspaceKind = clean(metadata.workspace_kind);
		const explicitWorkspaceId = clean(metadata.workspace_id);

		// Visibility defaults to "shared". A value that names neither choice must not become shared.
		const visibility = clean(metadata.visibility) ?? "shared";
		if (visibility !== "private" && visibility !== "shared") {
			throw new Error("visibility must be private or shared");
		}

		// Workspace kind derives from visibility
		let workspaceKind = explicitWorkspaceKind ?? "shared";
		if (workspaceKind !== "personal" && workspaceKind !== "shared") {
			workspaceKind = visibility === "shared" ? "shared" : "personal";
		} else if (visibility === "shared") {
			workspaceKind = "shared";
		} else if (visibility === "private") {
			workspaceKind = "personal";
		}

		// Workspace ID with fallback — matches Python's _default_workspace_id
		const workspaceId =
			explicitWorkspaceId ??
			(workspaceKind === "personal" ? `personal:${actorId}` : "shared:default");

		const originDeviceId = clean(metadata.origin_device_id) ?? this.deviceId;
		const originSource = clean(metadata.origin_source) ?? clean(metadata.source) ?? null;
		const trustState = clean(metadata.trust_state) ?? "trusted";

		return {
			actor_id: actorId,
			actor_display_name: actorDisplayName,
			visibility,
			workspace_id: workspaceId,
			workspace_kind: workspaceKind,
			origin_device_id: originDeviceId,
			origin_source: originSource,
			trust_state: trustState,
		};
	}

	// ownership check

	/**
	 * Check if a memory item is owned by this actor/device.
	 * Port of Python's memory_owned_by_self().
	 *
	 * Python checks:
	 * 1. actor_id == self.actor_id → owned
	 * 2. origin_device_id in claimed_same_actor_peers → owned
	 * 3. actor_id in legacy sync actor ids → owned
	 */
	memoryOwnedBySelf(item: MemoryItem | MemoryResult | Record<string, unknown>): boolean {
		// Always re-reads sync_peers via sameActorPeerIds(). This method
		// authorizes mutating APIs (forgetMemory / setMemoryVisibility /
		// reassignMemoryScope etc.) so it must reflect peer claim changes
		// the moment they land — no caching here. Callers that legitimately
		// loop over many memories (search ranking, widening filters) should
		// snapshot once via buildOwnershipPredicate() and reuse the closure.
		return this.buildOwnershipPredicate()(item);
	}

	/**
	 * Snapshot the current ownership state into a fast inline predicate.
	 *
	 * Used to amortize the sync_peers SELECTs across hot loops in the
	 * search ranker. The closure captures the actor + device + claimed-peer
	 * sets at construction time and returns synchronous boolean checks
	 * without touching sqlite. Because the snapshot is frozen, callers
	 * should rebuild the predicate once per request — never share one
	 * across requests where peer claims could change in between.
	 */
	buildOwnershipPredicate(): (
		item: MemoryItem | MemoryResult | Record<string, unknown>,
	) => boolean {
		return snapshotOwnershipPredicate(this);
	}

	/** `mayChangeForOthers` for many memories. Build it again for each request. */
	buildChangeForOthersPredicate(): (memoryId: number) => boolean {
		const isOwned = this.buildOwnershipPredicate();
		const stored = this.db.prepare("SELECT * FROM memory_items WHERE id = ?");
		return (memoryId) => {
			const row = stored.get(memoryId) as MemoryItem | undefined;
			if (!row || !isOwned(row)) return false;
			return ownedAsItArrived(this.db, row, isOwned);
		};
	}

	/**
	 * Whether this user may make a change to the memory that other devices receive, such as Forget. It
	 * has to be theirs, and not only because they once confirmed its device.
	 */
	mayChangeForOthers(memoryId: number): boolean {
		return this.buildChangeForOthersPredicate()(memoryId);
	}

	// forget

	/**
	 * Recheck user write authority after taking the write lock, before any delete effects.
	 *
	 * Repeating this on a deleted copy succeeds without a write. A newer deletion would hide
	 * what another device did to the memory since the first. It doesn't restore a missing op.
	 * Throws, also without a write, ForgetMemoryMovedError when a move to another Space left this
	 * copy behind, ForgetHistoryUncertainError when nothing here shows what hid it, and
	 * ForgetDeviceNotYoursError when `mayChangeForOthers` is the only thing against it.
	 *
	 * `onlyIf` is asked under the lock too. A caller that found the memory by what this device shows
	 * needs it: a refusal can hide the memory in between, and this would still forget it.
	 */
	forgetForUser(memoryId: number, { onlyIf }: { onlyIf?: () => boolean } = {}): boolean {
		return saveForget(
			this.db.transaction(() => {
				if (!this.canForgetMemory(memoryId) || onlyIf?.() === false) return false;
				const row = this.d
					.select()
					.from(schema.memoryItems)
					.where(eq(schema.memoryItems.id, memoryId))
					.get();
				if (!row || !this.memoryOwnedBySelf(row)) return false;
				if (!this.mayChangeForOthers(memoryId)) throw new ForgetDeviceNotYoursError();
				// While sync pauses Forget, say nothing about this copy's history either.
				this.assertSharedMutationAllowed(row.visibility);
				// While the Space is refused, hidden copies in other Spaces don't change the answer.
				const among = this.canMutateMemory(memoryId) ? undefined : copiesOfMemory(this.db, row);
				if (isDeletedCopy(this.db, row, this.deviceId, among)) return true;
				this.forget(memoryId);
				return true;
			}),
		);
	}

	/**
	 * Soft-delete a memory item (set active = 0, record deleted_at).
	 * Updates metadata_json with clock_device_id for replication tracing.
	 * No-op if the memory doesn't exist.
	 *
	 * The change and its delete op are saved together or not at all. The backfills can't be relied
	 * on to add a missing op: another device's delete at the same revision hides the row from them.
	 */
	forget(memoryId: number): void {
		saveForget(
			this.db.transaction(() => {
				const row = this.d
					.select({
						rev: schema.memoryItems.rev,
						metadata_json: schema.memoryItems.metadata_json,
						visibility: schema.memoryItems.visibility,
					})
					.from(schema.memoryItems)
					.where(eq(schema.memoryItems.id, memoryId))
					.get();
				if (!row) return;

				// Block shared-memory deletes while sync requires attention.
				this.assertSharedMutationAllowed(row.visibility);

				const meta = fromJson(row.metadata_json);
				meta.clock_device_id = this.deviceId;

				const now = nowIso();
				const rev = (row.rev ?? 0) + 1;

				this.d
					.update(schema.memoryItems)
					.set({
						active: 0,
						deleted_at: now,
						updated_at: now,
						metadata_json: toJson(meta),
						rev,
					})
					.where(eq(schema.memoryItems.id, memoryId))
					.run();

				recordReplicationOp(this.db, { memoryId, opType: "delete", deviceId: this.deviceId });
				recordForgottenMemoryTombstone(this.db, memoryId, this.deviceId);
			}),
		);
	}

	// recent

	/**
	 * Return recent active memories, newest first.
	 * Supports optional filters via buildFilterClauses.
	 */
	recent(
		limit = 10,
		filters?: MemoryFilters | null,
		offset = 0,
		summarySessionId?: number | null,
	): MemoryItemResponse[] {
		return recentMemories(this, { limit, filters, offset, summarySessionId });
	}

	// recentByKinds

	/**
	 * Return recent active memories filtered to specific kinds, newest first.
	 */
	recentByKinds(
		kinds: string[],
		limit = 10,
		filters?: MemoryFilters | null,
		offset = 0,
		summarySessionId?: number | null,
	): MemoryItemResponse[] {
		return recentMemoriesByKinds(this, kinds, { limit, filters, offset, summarySessionId });
	}

	// usageAggregate

	/**
	 * Public token/event aggregate over usage_events, grouped by
	 * event kind. This is the shared SQL aggregate used by both stats() and the
	 * viewer /api/usage route so neither has to scan the (potentially large)
	 * usage_events table into JS to sum it. The COALESCE on tokens_saved matches
	 * the historical stats() semantics (treat NULL saved as 0). When
	 * projectFilter is a non-empty string, rows are restricted to the given
	 * project via the sessions join; otherwise every public row is aggregated.
	 * Internal recovery budget debits are excluded in both cases.
	 * Callers sort the returned rows as needed.
	 */
	usageAggregate(projectFilter?: string | null): UsageEventRow[] {
		return this.classifiedUsageAggregate(projectFilter).map(
			({ event, count, tokens_read, tokens_written, tokens_saved }) => ({
				event,
				count,
				tokens_read,
				tokens_written,
				tokens_saved,
			}),
		);
	}

	classifiedUsageAggregate(
		projectFilter?: string | null,
		context?: CheckedReadContext,
	): ClassifiedUsageEventRow[] {
		// The global variant avoids a needless sessions join; both paths share the
		// same projection so historical observer-length handling cannot drift.
		const hasProject = typeof projectFilter === "string" && projectFilter.length > 0;
		// A session with an unreadable memory doesn't tell its Project, so it matches none.
		const shown = shownSessionSql(
			hasProject ? (context ?? this.ownershipFilterContext()) : undefined,
			"sessions.id",
		);
		const sourceSql = hasProject
			? `FROM usage_events
				 JOIN sessions ON sessions.id = usage_events.session_id
				 WHERE sessions.project = ? AND ${shown.sql}`
			: "FROM usage_events";
		const aggregateSql = classifiedUsageSql(sourceSql);
		const rows = hasProject
			? (this.db.prepare(aggregateSql).all(projectFilter, ...shown.params) as Record<
					string,
					unknown
				>[])
			: (this.db.prepare(aggregateSql).all() as Record<string, unknown>[]);
		return rows.map(mapClassifiedUsageRow);
	}

	private visibleMemoryStats() {
		const visibleBranches = buildFilterBranchesWithContext(null, this.scopeVisibleFilterContext());
		// Disjoint branches let ordinary scope reads stay on the covering index;
		// an OR with provenance exceptions would fetch the wide memory rows.
		const visibleSource = visibleBranches
			.map(
				(branch) => `SELECT
			memory_items.active, memory_items.session_id,
			TRIM(memory_items.tags_text) != '' AS has_tags
			FROM memory_items WHERE ${branch.clauses.join(" AND ") || "1 = 1"}`,
			)
			.join(" UNION ALL ");
		const counts = this.db
			.prepare(
				`SELECT
				 COUNT(*) AS total_memories,
				 COUNT(CASE WHEN active = 1 THEN 1 END) AS active_memories,
				 COUNT(DISTINCT CASE WHEN active = 1 THEN session_id END) AS sessions,
				 COUNT(CASE WHEN active = 1 AND has_tags THEN 1 END)
				  AS tags_filled
				 FROM (${visibleSource})`,
			)
			.get(...visibleBranches.flatMap((branch) => branch.params)) as
			| {
					total_memories: number;
					active_memories: number;
					sessions: number;
					tags_filled: number;
			  }
			| undefined;
		return {
			visibleBranches,
			totalMemories: counts?.total_memories ?? 0,
			activeMemories: counts?.active_memories ?? 0,
			sessions: counts?.sessions ?? 0,
			tagsFilled: counts?.tags_filled ?? 0,
		};
	}

	// stats

	/**
	 * Return database statistics matching the Python stats() output shape.
	 */
	stats(): StoreStats {
		// biome-ignore lint/suspicious/noExplicitAny: Drizzle table union type is unwieldy
		const countRows = (tbl: any) =>
			this.d.select({ c: sql<number>`COUNT(*)` }).from(tbl).get()?.c ?? 0;
		const { visibleBranches, totalMemories, activeMemories, sessions, tagsFilled } =
			this.visibleMemoryStats();
		const artifacts = countRows(schema.artifacts);
		const rawEvents = countRows(schema.rawEvents);

		let vectorCount = 0;
		if (!isEmbeddingDisabled() && vectorStoreExists(this.db)) {
			try {
				const visibleIds = visibleBranches
					.map(
						(branch) => `SELECT memory_items.id
					FROM memory_items WHERE memory_items.active = 1
					AND ${branch.clauses.join(" AND ") || "1 = 1"}`,
					)
					.join(" UNION ALL ");
				const row = this.db
					.prepare(
						// Do not let SQLite flatten visibility into a row lookup for every
						// vector chunk. Preserve vector row (not distinct-memory) counts.
						`WITH visible_ids AS MATERIALIZED (${visibleIds})
						 SELECT COUNT(*) AS c
						 FROM memory_vectors
						 JOIN visible_ids ON visible_ids.id = memory_vectors.memory_id`,
					)
					.get(...visibleBranches.flatMap((branch) => branch.params)) as
					| { c: number | null }
					| undefined;
				vectorCount = row?.c ?? 0;
			} catch {
				vectorCount = 0;
			}
		}
		const vectorCoverage = activeMemories > 0 ? Math.min(1, vectorCount / activeMemories) : 0;

		const tagsCoverage = activeMemories > 0 ? Math.min(1, tagsFilled / activeMemories) : 0;

		let sizeBytes = 0;
		try {
			sizeBytes = statSync(this.dbPath).size;
		} catch {
			// File may not exist yet or be inaccessible
		}

		const usage = buildUsageStats(this.classifiedUsageAggregate());

		return {
			identity: {
				device_id: this.deviceId,
				actor_id: this.actorId,
				actor_display_name: this.actorDisplayName,
			},
			database: {
				path: this.dbPath,
				size_bytes: sizeBytes,
				sessions,
				memory_items: totalMemories,
				active_memory_items: activeMemories,
				artifacts,
				vector_rows: vectorCount,
				vector_coverage: vectorCoverage,
				tags_filled: tagsFilled,
				tags_coverage: tagsCoverage,
				raw_events: rawEvents,
			},
			usage,
		};
	}

	memoryCorrectionForUser(memoryId: number, edit?: MemoryCorrection) {
		const { title, ...result } = this.db
			.transaction(() => {
				const current = memoryCorrection(this, memoryId, edit, this.runtimeKeyOptions.keysDir);
				if (edit) {
					// The stored value gates the write, whatever the preview shows.
					this.assertSharedMutationAllowed(
						this.db
							.prepare("SELECT visibility FROM memory_items WHERE id = ?")
							.pluck()
							.get(memoryId) as string | null,
					);
					queueVectorBackfill(this.db, { upsertMemoryIds: [memoryId], deleteMemoryIds: [] });
				}
				return current;
			})
			.immediate();
		if (edit) this.enqueueVectorWrite(memoryId, title, result.body);
		return result;
	}

	// updateMemoryVisibility

	/** Asks what Forget and Move ask: a confirmation of a memory's device alone isn't enough. */
	private assertUsersToChange(row: MemoryItem): void {
		if (!this.memoryOwnedBySelf(row) || !this.mayChangeForOthers(row.id))
			throw new Error("memory not owned by this device");
	}

	/** Read eligibility alone cannot authorize a user visibility change. */
	updateMemoryVisibilityForUser(memoryId: number, visibility: string): MemoryItemResponse {
		return this.db
			.transaction(() => {
				if (!this.getForMutation(memoryId)) throw new Error("memory not found");
				return this.updateMemoryVisibility(memoryId, visibility, { keepScope: true });
			})
			.immediate();
	}

	/**
	 * Update the visibility of an active memory item.
	 * Throws if visibility is invalid, memory not found, memory is inactive,
	 * or memory is not owned by this device/actor. Turning sharing on also throws
	 * unless this device created the stored copy (memory-sharing.ts).
	 *
	 * A memory that already has the visibility is returned without a write.
	 */
	updateMemoryVisibility(
		memoryId: number,
		visibility: string,
		options: { keepScope?: boolean } = {},
	): MemoryItemResponse {
		const cleaned = visibility.trim();
		if (cleaned !== "private" && cleaned !== "shared") {
			throw new Error("visibility must be private or shared");
		}

		// Block promoting to shared while sync requires attention.
		this.assertSharedMutationAllowed(cleaned);

		return this.db
			.transaction(() => {
				const row = this.d
					.select()
					.from(schema.memoryItems)
					.where(and(eq(schema.memoryItems.id, memoryId), eq(schema.memoryItems.active, 1)))
					.get() as MemoryItem | undefined;
				if (!row) {
					throw new Error("memory not found");
				}

				this.assertUsersToChange(row);

				const settled = this.settledMemoryVisibility(row, cleaned);
				if (settled) return settled;
				// Keep the authorized assignment stable when visibility changes workspace_id.
				if (options.keepScope) ensureMemoryScopeId(this.db, memoryId);

				const rowActorId = cleanStr(row.actor_id) ?? this.actorId;
				const workspaceKind = cleaned === "shared" ? "shared" : "personal";
				const workspaceIds = visibilityWorkspaceIds(row, cleaned, rowActorId);

				const meta = fromJson(row.metadata_json);
				meta.visibility = cleaned;
				meta.workspace_kind = workspaceKind;
				meta.workspace_id = workspaceIds.metadata;
				meta.clock_device_id = this.deviceId;

				const now = nowIso();
				const rev = (row.rev ?? 0) + 1;

				const write = this.d
					.update(schema.memoryItems)
					.set({
						visibility: cleaned,
						workspace_kind: workspaceKind,
						workspace_id: workspaceIds.row,
						updated_at: now,
						metadata_json: toJson(meta),
						rev,
					})
					.where(eq(schema.memoryItems.id, memoryId));
				this.runVisibilityWrite(memoryId, cleaned, write);

				const op = { memoryId, opType: "upsert", deviceId: this.deviceId } as const;
				try {
					// The op and the copy it names, or neither.
					this.db.transaction(() => recordReplicationOp(this.db, op))();
				} catch (err) {
					forgetUnrecordedRevision(this.db, memoryId);
					// Non-fatal for the visibility write itself, but surface
					// the failure: peers won't learn about this change until
					// the next reconciliation pass, and a silent swallow
					// hides whatever broke the replication path.
					console.warn(
						`[codemem] updateMemoryVisibility: replication-op emit failed for memory ${memoryId}: ${err instanceof Error ? err.message : String(err)}`,
					);
				}

				const updated = this.get(memoryId);
				if (!updated) {
					throw new Error("memory not found after update");
				}
				return updated;
			})
			.immediate();
	}

	/**
	 * Only one active memory per session, kind, visibility and workspace may hold a title's dedup
	 * key. When a private memory already holds it, Only me drops this memory's key instead of
	 * failing. The dedup job adds the key back once nothing else holds it.
	 */
	private runVisibilityWrite(
		memoryId: number,
		visibility: "private" | "shared",
		write: { run(): unknown },
	): void {
		try {
			write.run();
		} catch (error) {
			if (visibility !== "private" || !isSameSessionDedupConstraintError(error)) throw error;
			this.db.prepare("UPDATE memory_items SET dedup_key = NULL WHERE id = ?").run(memoryId);
			write.run();
		}
	}

	/** The memory as it is when it already has the visibility, or null when it may be changed. */
	private settledMemoryVisibility(
		row: MemoryItem,
		visibility: "private" | "shared",
	): MemoryItemResponse | null {
		if (!hasMemoryVisibility(row, visibility)) {
			if (visibility === "shared") assertMayTurnOnSharing(this, row);
			return null;
		}
		const current = this.get(row.id);
		if (!current) throw new Error("memory not found");
		return current;
	}

	// reassignMemoryScope

	/**
	 * Move an active, locally owned memory to another Sharing domain.
	 *
	 * Scope assignment is effectively immutable once a memory may have replicated,
	 * so this is not a bare `scope_id` update. The transaction emits an old-scope
	 * delete/tombstone op followed by a new-scope upsert op with a newer Lamport
	 * revision. Old-scope recipients learn to stop syncing the memory, while
	 * already-copied data on those devices may still remain outside this store.
	 *
	 * A memory shared before Spaces can't leave the legacy review, this device's
	 * own originals and those the backfill hasn't filed there yet included: it throws
	 * LegacySharedReviewReassignmentUnavailableError and changes nothing.
	 */
	reassignMemoryScope(memoryId: number, newScopeId: string): MemoryItemResponse {
		const cleanedScopeId = newScopeId.trim();
		if (!cleanedScopeId) throw new Error("scope_id must be a non-empty string");

		return this.db
			.transaction(() => {
				const row = this.d
					.select()
					.from(schema.memoryItems)
					.where(and(eq(schema.memoryItems.id, memoryId), eq(schema.memoryItems.active, 1)))
					.get() as MemoryItem | undefined;
				if (!row) throw new Error("memory not found");
				if (!this.mayChangeForOthers(memoryId)) throw new Error("memory not owned by this device");

				const targetScope = this.d
					.select({ scope_id: schema.replicationScopes.scope_id })
					.from(schema.replicationScopes)
					.where(
						and(
							eq(schema.replicationScopes.scope_id, cleanedScopeId),
							eq(schema.replicationScopes.status, "active"),
						),
					)
					.get();
				if (!targetScope) throw new Error(`scope not found or inactive: ${cleanedScopeId}`);

				const oldScopeId = scopeBeforeReassignment(this.db, row, cleanedScopeId);
				if (oldScopeId === cleanedScopeId) {
					const current = this.get(memoryId);
					if (!current) throw new Error("memory not found after scope check");
					return current;
				}

				// Block shared-memory scope moves while sync requires attention.
				this.assertSharedMutationAllowed(row.visibility);

				const now = nowIso();
				const reassignmentOpPrefix = `~scope-reassign:${randomUUID()}`;
				const oldRev = row.rev ?? 0;
				const tombstoneRev = oldRev + 1;
				const upsertRev = oldRev + 2;
				const meta = fromJson(row.metadata_json);
				meta.clock_device_id = this.deviceId;
				meta.last_scope_reassignment = {
					old_scope_id: oldScopeId,
					new_scope_id: cleanedScopeId,
					reassigned_at: now,
					warning:
						"Already-copied data may remain on devices that previously received the old scope.",
				};

				this.d
					.update(schema.memoryItems)
					.set({
						scope_id: cleanedScopeId,
						updated_at: now,
						metadata_json: toJson(meta),
						rev: upsertRev,
					})
					.where(eq(schema.memoryItems.id, memoryId))
					.run();

				recordReplicationOp(this.db, {
					memoryId,
					opType: "delete",
					deviceId: this.deviceId,
					scopeId: oldScopeId,
					clockRev: tombstoneRev,
					clockUpdatedAt: now,
					clockDeviceId: this.deviceId,
					createdAt: now,
					opId: `${reassignmentOpPrefix}:0-delete`,
				});
				recordReplicationOp(this.db, {
					memoryId,
					opType: "upsert",
					deviceId: this.deviceId,
					scopeId: cleanedScopeId,
					clockRev: upsertRev,
					clockUpdatedAt: now,
					clockDeviceId: this.deviceId,
					createdAt: now,
					opId: `${reassignmentOpPrefix}:1-upsert`,
				});

				const updated = this.get(memoryId);
				if (!updated) throw new Error("memory not found after scope reassignment");
				return updated;
			})
			.immediate();
	}

	// moveMemoryProject

	/** moveMemoryProject for a user. Both apply the same access checks. */
	moveMemoryProjectForUser(
		memoryId: number,
		project: string,
	): { session_id: number; project: string; moved_memory_count: number } {
		return this.moveMemoryProject(memoryId, project);
	}

	/**
	 * Whether this device can both read and change every memory in the session, forgotten ones
	 * included. Neither implies the other: captured history stays readable after access ends, and
	 * a whitespace-only scope can be writable but not readable.
	 */
	private canAccessWholeSession(sessionId: number): boolean {
		const readable = readableSessionMemoryIds(this, sessionId);
		const memories = this.db
			.prepare("SELECT id FROM memory_items WHERE session_id = ?")
			.all(sessionId) as Array<{ id: number }>;
		return memories.every(({ id }) => readable.has(id) && this.canMutateMemory(id));
	}

	/**
	 * Confirm that a memory's session is already in the project. Any other
	 * project is refused with ProjectChangeUnavailableError. Neither writes.
	 *
	 * The session's project decides which peers receive its memories, where a
	 * coordinator files them and where the next capture goes. This store can't
	 * prove who was approved under the current name, so it can't show that
	 * another name reaches the same devices. Private visibility, a shared Space
	 * or having no peers describes only the present. See
	 * docs/adr/0011-memory-moves-and-recovery.md.
	 *
	 * Throws if the memory is not found, inactive, or not owned by this
	 * device. If any memory in the session is hidden from this device, the
	 * answer is "not found" whatever the labels are, so they can't be probed.
	 * Trims the project argument and rejects empty values.
	 */
	moveMemoryProject(
		memoryId: number,
		project: string,
	): { session_id: number; project: string; moved_memory_count: number } {
		const cleanedProject = project.trim();
		if (!cleanedProject) {
			throw new Error("project must be a non-empty string");
		}

		return this.db.transaction(() => {
			const row = this.d
				.select()
				.from(schema.memoryItems)
				.where(and(eq(schema.memoryItems.id, memoryId), eq(schema.memoryItems.active, 1)))
				.get() as MemoryItem | undefined;
			if (!row || !this.canAccessWholeSession(row.session_id)) {
				throw new Error("memory not found");
			}
			if (!this.memoryOwnedBySelf(row)) {
				throw new Error("memory not owned by this device");
			}
			if (!sessionIsInProject(this.db, row.session_id, cleanedProject)) {
				throw new ProjectChangeUnavailableError();
			}
			return { session_id: row.session_id, project: cleanedProject, moved_memory_count: 0 };
		})();
	}

	// search

	/**
	 * Full-text search for memories using FTS5.
	 *
	 * Delegates to search.ts to keep the search logic decoupled.
	 * Results are ranked by BM25 score, recency, and kind bonus.
	 */
	search(query: string, limit = 10, filters?: MemoryFilters): MemoryResult[] {
		return searchFn(this, query, limit, filters);
	}

	// timeline

	/**
	 * Return a chronological window of memories around an anchor.
	 *
	 * Finds an anchor by memoryId or query, then fetches neighbors
	 * in the same session. Delegates to search.ts.
	 */
	timeline(
		query?: string | null,
		memoryId?: number | null,
		depthBefore = 3,
		depthAfter = 3,
		filters?: MemoryFilters | null,
		summarySessionId?: number | null,
	): TimelineItemResponse[] {
		return timelineFn(this, query, memoryId, depthBefore, depthAfter, filters, summarySessionId);
	}

	/** Whether a Forget with these filters applies to this memory. */
	matchesForForget(memoryId: number, filters?: MemoryFilters | null): boolean {
		return activeMemoryMatches(this, memoryId, filters);
	}

	// explain

	/**
	 * Explain search results with scoring breakdown.
	 *
	 * Returns detailed scoring components for each result, merging
	 * query-based and ID-based lookups. Delegates to search.ts.
	 */
	explain(
		query?: string | null,
		ids?: unknown[] | null,
		limit = 10,
		filters?: MemoryFilters | null,
		options?: ExplainOptions,
	): ExplainResponse {
		return explainFn(this, query, ids, limit, filters, options);
	}

	// buildMemoryPack

	/**
	 * Build a formatted memory pack from search results.
	 *
	 * Categorizes memories into summary/timeline/observations sections,
	 * with optional token budgeting. Delegates to pack.ts.
	 */
	buildMemoryPack(
		context: string,
		limit?: number,
		tokenBudget?: number | null,
		filters?: MemoryFilters,
		automaticContext?: AutomaticContext | null,
	): PackResponse {
		return buildMemoryPack(
			this,
			context,
			limit,
			tokenBudget ?? null,
			filters,
			undefined,
			undefined,
			automaticContext,
		);
	}

	buildMemoryPackTrace(
		context: string,
		limit?: number,
		tokenBudget?: number | null,
		filters?: MemoryFilters,
		automaticContext?: AutomaticContext | null,
	): PackTrace {
		return buildMemoryPackTrace(
			this,
			context,
			limit,
			tokenBudget ?? null,
			filters,
			undefined,
			undefined,
			automaticContext,
		);
	}

	buildMemoryPackWithTrace(
		context: string,
		limit?: number,
		tokenBudget?: number | null,
		filters?: MemoryFilters,
		renderOptions?: PackRenderOptions,
		automaticContext?: AutomaticContext | null,
	): PackArtifacts {
		return buildMemoryPackWithTrace(
			this,
			context,
			limit,
			tokenBudget ?? null,
			filters,
			undefined,
			renderOptions,
			automaticContext,
		);
	}

	/** Lazily owns one file-backed ranking worker; in-memory stores retain inline ranking. */
	semanticSearchAsync(
		input: SemanticSearchInput,
		executionOptions?: SemanticExecutionOptions,
	): Promise<SemanticSearchResult[]> {
		if (this.semanticClosing || this.closed) return Promise.reject(new SemanticStoreClosedError());
		const operation = this.runSemanticSearch(input, executionOptions);
		this.pendingSemanticSearches.add(operation);
		void operation.then(
			() => this.pendingSemanticSearches.delete(operation),
			() => this.pendingSemanticSearches.delete(operation),
		);
		return operation;
	}

	private async runSemanticSearch(
		input: SemanticSearchInput,
		executionOptions?: SemanticExecutionOptions,
	): Promise<SemanticSearchResult[]> {
		executionOptions?.signal?.throwIfAborted();
		try {
			const results = await this.dispatchSemanticSearch(input, executionOptions);
			executionOptions?.signal?.throwIfAborted();
			return results;
		} catch (error) {
			if (isSemanticIdentityChangedError(error) || isSemanticStoreClosedError(error)) throw error;
			executionOptions?.signal?.throwIfAborted();
			throw error;
		}
	}

	private async dispatchSemanticSearch(
		input: SemanticSearchInput,
		executionOptions?: SemanticExecutionOptions,
	): Promise<SemanticSearchResult[]> {
		const override = getSemanticExecutorOverride(this);
		if (override) return override.search(input, executionOptions);
		// In-memory databases cannot be reopened by a worker; preserve their inline compatibility.
		// Neither can a file that changed while the store opened it: there is no identity a
		// worker's connection could be checked against, so the store's own connection reads.
		if (this.db.name === ":memory:" || this.db.name === "" || !this.databaseFile()) {
			return semanticSearch(
				this.db,
				input.query,
				input.limit,
				input.filters,
				this.ownershipFilterContext(),
				summarySessionId(this.db, input.automaticContext, input.filters?.project),
			);
		}
		if (isEmbeddingDisabled() || input.query.trim().length < 3) return [];
		this.vectorIndexMaintenance?.schedule();
		if (!this.semanticExecutor) {
			if (!hasReadySemanticCatalog(this.db)) return [];
			this.semanticExecutor = createSemanticExecutor({ store: this });
		}
		return this.semanticExecutor.search(input, executionOptions);
	}

	async buildMemoryPackAsync(
		context: string,
		limit?: number,
		tokenBudget?: number | null,
		filters?: MemoryFilters,
		renderOptions?: PackRenderOptions,
		automaticContext?: AutomaticContext | null,
		executionOptions?: PackExecutionOptions,
	): Promise<PackResponse> {
		return buildMemoryPackAsync(
			this,
			context,
			limit,
			tokenBudget ?? null,
			filters,
			renderOptions,
			automaticContext,
			executionOptions,
		);
	}

	async buildMemoryPackWithTraceAsync(
		context: string,
		limit?: number,
		tokenBudget?: number | null,
		filters?: MemoryFilters,
		renderOptions?: PackRenderOptions,
		automaticContext?: AutomaticContext | null,
		executionOptions?: PackExecutionOptions,
	): Promise<PackArtifacts> {
		return buildMemoryPackWithTraceAsync(
			this,
			context,
			limit,
			tokenBudget ?? null,
			filters,
			renderOptions,
			automaticContext,
			executionOptions,
		);
	}

	async buildMemoryPackTraceAsync(
		context: string,
		limit?: number,
		tokenBudget?: number | null,
		filters?: MemoryFilters,
		renderOptions?: PackRenderOptions,
		automaticContext?: AutomaticContext | null,
		executionOptions?: SemanticExecutionOptions,
	): Promise<PackTrace> {
		return buildMemoryPackTraceAsync(
			this,
			context,
			limit,
			tokenBudget ?? null,
			filters,
			renderOptions,
			automaticContext,
			executionOptions,
		);
	}

	// Raw event helpers

	/**
	 * Normalize source/streamId to match Python's _normalize_stream_identity().
	 * Trims whitespace, lowercases source, defaults to "opencode".
	 */
	private normalizeStreamIdentity(source: string, streamId: string): [string, string] {
		const s = source.trim().toLowerCase() || "opencode";
		const sid = streamId.trim();
		if (!sid) throw new Error("stream_id is required");
		return [s, sid];
	}

	// Raw event query methods (ports from codemem/store/raw_events.py)

	/**
	 * Find sessions that have unflushed events and have been idle long enough.
	 */
	rawEventSessionsPendingIdleFlush(
		idleBeforeTsWallMs: number,
		limit = 25,
	): { source: string; streamId: string }[] {
		return this.rawEventSessionsPendingFlushQuery(limit, idleBeforeTsWallMs);
	}

	/** Find unflushed sessions, oldest first; source filters before the cap, null removes it. */
	rawEventSessionsPendingFlush(
		limit: number | null = 25,
		source?: string,
	): { source: string; streamId: string }[] {
		return this.rawEventSessionsPendingFlushQuery(limit, undefined, source);
	}

	/**
	 * Sessions with events past their flush cursor, oldest activity first.
	 *
	 * Starts from the partial index over sessions whose received sequence is ahead of their
	 * flushed one, so the cost follows the sessions with work and not the size of
	 * `raw_events`. Every writer of raw events advances the received sequence. The newest
	 * stored event is still checked per session, because retention can remove events a
	 * session received. Withheld sessions are left out, so that they don't take the place of others.
	 */
	private rawEventSessionsPendingFlushQuery(
		limit: number | null,
		idleBeforeTsWallMs?: number,
		source?: string,
	): { source: string; streamId: string }[] {
		const filters: string[] = [];
		const parameters: Array<string | number> = [];
		if (source !== undefined) {
			filters.push("AND s.source = ?");
			parameters.push(source);
		}
		if (idleBeforeTsWallMs != null) {
			filters.push("AND s.last_seen_ts_wall_ms <= ?");
			parameters.push(idleBeforeTsWallMs);
		}
		const notWithheld = notWithheldSql(this);
		filters.push(notWithheld.sql);
		parameters.push(...notWithheld.params);
		const rows = this.db
			.prepare(
				`SELECT s.source, s.stream_id FROM raw_event_sessions s
				 WHERE s.last_received_event_seq > s.last_flushed_event_seq
				 AND s.last_seen_ts_wall_ms IS NOT NULL
				 ${filters.join(" ")}
				 AND ${NEWEST_STORED_EVENT_SEQ_SQL} > s.last_flushed_event_seq
				 ORDER BY s.last_seen_ts_wall_ms LIMIT ?`,
			)
			.all(...parameters, limit ?? -1) as Array<{ source: string; stream_id: string }>;
		return rows.filter((row) => row.stream_id).map(toStreamIdentity);
	}

	/**
	 * Sessions with unflushed events and a flush batch waiting to be retried, oldest
	 * waiting batch first. Port of raw_event_sessions_with_pending_queue().
	 *
	 * Like the query above it starts from the sessions with work, so batches left in a
	 * retry status by sessions that have nothing to flush are not read on every tick.
	 */
	rawEventSessionsWithPendingQueue(limit = 25): { source: string; streamId: string }[] {
		const notWithheld = notWithheldSql(this);
		const rows = this.db
			.prepare(
				`SELECT source, stream_id FROM (
					SELECT s.source, s.stream_id, (
						SELECT MIN(b.updated_at) FROM raw_event_flush_batches b
						WHERE b.source = s.source AND b.stream_id = s.stream_id
						AND b.status IN ('pending', 'failed', 'started', 'error')
					) AS oldest_pending_update
					FROM raw_event_sessions s
					WHERE s.last_received_event_seq > s.last_flushed_event_seq
					AND ${NEWEST_STORED_EVENT_SEQ_SQL} > s.last_flushed_event_seq
					${notWithheld.sql}
				 )
				 WHERE oldest_pending_update IS NOT NULL
				 ORDER BY oldest_pending_update LIMIT ?`,
			)
			.all(...notWithheld.params, limit) as Array<{ source: string; stream_id: string }>;
		return rows.filter((row) => row.stream_id).map(toStreamIdentity);
	}

	/**
	 * Delete raw events older than max_age_ms. Returns count of deleted raw_events rows.
	 * Port of purge_raw_events() + purge_raw_events_before().
	 */
	purgeRawEvents(maxAgeMs: number): number {
		if (maxAgeMs <= 0) return 0;
		const nowMs = Date.now();
		const cutoffTsWallMs = nowMs - maxAgeMs;
		const cutoffIso = new Date(cutoffTsWallMs).toISOString();

		return this.db.transaction(() => {
			this.d
				.delete(schema.rawEventIngestSamples)
				.where(sql`${schema.rawEventIngestSamples.created_at} < ${cutoffIso}`)
				.run();
			const result = this.d
				.delete(schema.rawEvents)
				.where(
					and(
						isNotNull(schema.rawEvents.ts_wall_ms),
						lt(schema.rawEvents.ts_wall_ms, cutoffTsWallMs),
					),
				)
				.run();
			return Number(result.changes ?? 0);
		})();
	}

	/**
	 * Report raw_events storage usage and how many rows fall before an age cutoff.
	 *
	 * Age-based only (mirrors planReplicationOpsAgePrune / estimateReplicationOps
	 * style): counts total rows, estimates the on-disk bytes for the raw_events
	 * table and its indexes, and counts rows with ts_wall_ms older than the
	 * cutoff implied by maxAgeMs. Used by the prune-raw-events dry-run report.
	 */
	rawEventsRetentionStatus(maxAgeMs: number): {
		total_rows: number;
		estimated_bytes: number;
		candidate_rows: number;
		cutoff_ts_wall_ms: number | null;
	} {
		const totalRow = this.d.select({ total: sql<number>`COUNT(*)` }).from(schema.rawEvents).get();
		const totalRows = Number(totalRow?.total ?? 0);

		let candidateRows = 0;
		let cutoffTsWallMs: number | null = null;
		if (maxAgeMs > 0) {
			cutoffTsWallMs = Date.now() - maxAgeMs;
			const candidateRow = this.d
				.select({ total: sql<number>`COUNT(*)` })
				.from(schema.rawEvents)
				.where(
					and(
						isNotNull(schema.rawEvents.ts_wall_ms),
						lt(schema.rawEvents.ts_wall_ms, cutoffTsWallMs),
					),
				)
				.get();
			candidateRows = Number(candidateRow?.total ?? 0);
		}

		return {
			total_rows: totalRows,
			estimated_bytes: this.estimateRawEventsBytes(),
			candidate_rows: candidateRows,
			cutoff_ts_wall_ms: cutoffTsWallMs,
		};
	}

	private estimateRawEventsBytes(): number {
		try {
			const row = this.db
				.prepare(
					`SELECT COALESCE(SUM(pgsize), 0) AS total_bytes
					 FROM dbstat
					 WHERE name = 'raw_events'
					    OR name LIKE 'idx_raw_events_%'
					    OR name LIKE 'sqlite_autoindex_raw_events_%'`,
				)
				.get() as { total_bytes?: number | string | null } | undefined;
			const total = Number(row?.total_bytes ?? 0);
			return Number.isFinite(total) && total >= 0 ? total : 0;
		} catch {
			return 0;
		}
	}

	/**
	 * Mark stuck flush batches (started/running/pending/claimed) as failed.
	 * Port of mark_stuck_raw_event_batches_as_error().
	 */
	markStuckRawEventBatchesAsError(olderThanIso: string, limit = 100): number {
		const now = new Date().toISOString();
		const result = this.db
			.prepare(
				`WITH candidates AS (
            SELECT id
            FROM raw_event_flush_batches
            WHERE status IN ('started', 'running', ?, ?) AND updated_at < ?
            ORDER BY updated_at
            LIMIT ?
        )
        UPDATE raw_event_flush_batches
        SET status = ?,
            updated_at = ?,
            error_message = 'Flush retry timed out.',
            error_type = 'RawEventBatchStuck',
            observer_provider = NULL,
            observer_model = NULL,
            observer_runtime = NULL,
            observer_auth_source = NULL,
            observer_auth_type = NULL,
            observer_error_code = NULL,
            observer_error_message = NULL
        WHERE id IN (SELECT id FROM candidates)`,
			)
			.run(
				"pending", // RAW_EVENT_QUEUE_PENDING
				"claimed", // RAW_EVENT_QUEUE_CLAIMED
				olderThanIso,
				limit,
				"failed", // RAW_EVENT_QUEUE_FAILED
				now,
			);

		return result.changes;
	}

	// Raw event per-session methods (ports for flush pipeline)

	/**
	 * Get session metadata (cwd, project, started_at, etc.) for a raw event stream.
	 * Port of raw_event_session_meta().
	 */
	rawEventSessionMeta(opencodeSessionId: string, source = "opencode"): Record<string, unknown> {
		const [s, sid] = this.normalizeStreamIdentity(source, opencodeSessionId);
		const row = this.d
			.select({
				cwd: schema.rawEventSessions.cwd,
				opencode_session_id: schema.rawEventSessions.opencode_session_id,
				project: schema.rawEventSessions.project,
				// Added by schema step 30, after the Drizzle baseline.
				project_name_source: sql<string | null>`project_name_source`,
				started_at: schema.rawEventSessions.started_at,
				last_seen_ts_wall_ms: schema.rawEventSessions.last_seen_ts_wall_ms,
				last_received_event_seq: schema.rawEventSessions.last_received_event_seq,
				last_flushed_event_seq: schema.rawEventSessions.last_flushed_event_seq,
			})
			.from(schema.rawEventSessions)
			.where(and(eq(schema.rawEventSessions.source, s), eq(schema.rawEventSessions.stream_id, sid)))
			.get();
		if (!row) return {};
		return {
			cwd: row.cwd,
			opencode_session_id: row.opencode_session_id,
			project: row.project,
			project_name_source: row.project_name_source,
			started_at: row.started_at,
			last_seen_ts_wall_ms: row.last_seen_ts_wall_ms,
			last_received_event_seq: row.last_received_event_seq,
			last_flushed_event_seq: row.last_flushed_event_seq,
		};
	}

	/**
	 * Get the last flushed event_seq for a session. Returns -1 if no state.
	 * Port of raw_event_flush_state().
	 */
	rawEventFlushState(opencodeSessionId: string, source = "opencode"): number {
		const [s, sid] = this.normalizeStreamIdentity(source, opencodeSessionId);
		const row = this.d
			.select({ last_flushed_event_seq: schema.rawEventSessions.last_flushed_event_seq })
			.from(schema.rawEventSessions)
			.where(and(eq(schema.rawEventSessions.source, s), eq(schema.rawEventSessions.stream_id, sid)))
			.get();
		if (!row) return -1;
		return Number(row.last_flushed_event_seq);
	}

	/**
	 * Get raw events after a given event_seq, ordered by event_seq ASC.
	 * Returns enriched event objects with type, timestamps, event_seq, event_id.
	 * Port of raw_events_since_by_seq().
	 */
	rawEventsSinceBySeq(
		opencodeSessionId: string,
		source = "opencode",
		afterEventSeq = -1,
		limit?: number | null,
		throughEventSeq?: number | null,
	): Record<string, unknown>[] {
		const [s, sid] = this.normalizeStreamIdentity(source, opencodeSessionId);
		const baseQuery = this.d
			.select({
				event_seq: schema.rawEvents.event_seq,
				event_type: schema.rawEvents.event_type,
				ts_wall_ms: schema.rawEvents.ts_wall_ms,
				ts_mono_ms: schema.rawEvents.ts_mono_ms,
				payload_json: schema.rawEvents.payload_json,
				capture_context_json: schema.rawEvents.capture_context_json,
				event_id: schema.rawEvents.event_id,
			})
			.from(schema.rawEvents)
			.where(
				and(
					eq(schema.rawEvents.source, s),
					eq(schema.rawEvents.stream_id, sid),
					gt(schema.rawEvents.event_seq, afterEventSeq),
					throughEventSeq == null ? undefined : lte(schema.rawEvents.event_seq, throughEventSeq),
				),
			)
			.orderBy(schema.rawEvents.event_seq);

		const rows = limit != null && limit > 0 ? baseQuery.limit(limit).all() : baseQuery.all();

		return rows.map((row) =>
			hydrateRawEvent(row, { source: s, streamId: sid, scanner: this.captureScanner }),
		);
	}

	/** Read at most four earlier provenance-bearing events from the exact raw stream. */
	priorDelegatedBriefEvents(
		opencodeSessionId: string,
		source: string,
		beforeEventSeq: number,
	): Record<string, unknown>[] {
		const [s, sid] = this.normalizeStreamIdentity(source, opencodeSessionId);
		return loadPriorDelegatedBriefEvents(this.db, {
			source: s,
			streamId: sid,
			beforeEventSeq,
			scanner: this.captureScanner,
		});
	}

	/** Get or create a flush batch record, preserving the existing idempotency boundary. */
	getOrCreateRawEventFlushBatch(
		opencodeSessionId: string,
		source: string,
		startEventSeq: number,
		endEventSeq: number,
		extractorVersion: string,
	): {
		batchId: number;
		status: string;
		attemptCount: number;
		errorType: string | null;
		observerErrorCode: string | null;
		observerErrorMessage: string | null;
	} {
		const [s, sid] = this.normalizeStreamIdentity(source, opencodeSessionId);
		const now = new Date().toISOString();

		// Atomic UPSERT to avoid SELECT+INSERT races. We intentionally do NOT
		// heartbeat claimed/running batches: their updated_at stays unchanged so
		// stuck-batch recovery can still age them out.
		const t = schema.rawEventFlushBatches;
		const row = this.d
			.insert(t)
			.values({
				source: s,
				stream_id: sid,
				opencode_session_id: String(this.rawEventSessionMeta(sid, s).opencode_session_id ?? sid),
				start_event_seq: startEventSeq,
				end_event_seq: endEventSeq,
				extractor_version: extractorVersion,
				status: "pending",
				created_at: now,
				updated_at: now,
			})
			.onConflictDoUpdate({
				target: [t.source, t.stream_id, t.start_event_seq, t.end_event_seq, t.extractor_version],
				set: {
					updated_at: sql`CASE
						WHEN ${t.status} IN ('claimed', 'running')
						THEN ${t.updated_at}
						ELSE excluded.updated_at
					END`,
				},
			})
			.returning({
				id: t.id,
				status: t.status,
				attempt_count: t.attempt_count,
				error_type: t.error_type,
				observer_error_code: t.observer_error_code,
				observer_error_message: t.observer_error_message,
			})
			.get();

		if (!row) throw new Error("Failed to create flush batch");
		accountRawEventWrite(this.db, 1);
		// Canonicalize legacy DB statuses to match Python's _RAW_EVENT_QUEUE_DB_TO_CANONICAL
		const rawStatus = String(row.status);
		const canonicalStatus =
			rawStatus === "started"
				? "pending"
				: rawStatus === "running"
					? "claimed"
					: rawStatus === "error"
						? "failed"
						: rawStatus;
		return {
			batchId: Number(row.id),
			status: canonicalStatus,
			attemptCount: Number(row.attempt_count ?? 0),
			errorType: row.error_type,
			observerErrorCode: row.observer_error_code,
			observerErrorMessage: row.observer_error_message,
		};
	}

	/**
	 * Attempt to claim a flush batch for processing.
	 * Returns true if successfully claimed, false if already claimed/completed.
	 * Generation advances independently of attempts so admission refunds cannot recreate ownership.
	 * Port of claim_raw_event_flush_batch().
	 */
	claimRawEventFlushBatch(
		batchId: number,
		{ countAttempt = true }: { countAttempt?: boolean } = {},
	): boolean {
		const now = new Date().toISOString();
		const row = this.d
			.update(schema.rawEventFlushBatches)
			.set({
				status: "claimed",
				updated_at: now,
				claim_generation: sql`${schema.rawEventFlushBatches.claim_generation} + 1`,
				...(countAttempt
					? { attempt_count: sql`${schema.rawEventFlushBatches.attempt_count} + 1` }
					: {}),
			})
			.where(
				and(
					eq(schema.rawEventFlushBatches.id, batchId),
					inArray(schema.rawEventFlushBatches.status, ["pending", "failed", "started", "error"]),
					// Never wrap or lose integer precision, even for attempt-neutral claims.
					sql`typeof(${schema.rawEventFlushBatches.claim_generation}) = 'integer'
						AND ${schema.rawEventFlushBatches.claim_generation} >= 0
						AND ${schema.rawEventFlushBatches.claim_generation} < ${Number.MAX_SAFE_INTEGER}`,
				),
			)
			.returning({ id: schema.rawEventFlushBatches.id })
			.get();
		if (row) accountRawEventWrite(this.db, 1);
		return row != null;
	}

	/** Keep admission failures retryable without consuming an observer attempt. */
	releaseRawEventFlushBatchAfterAuthError(
		batchId: number,
		failure: {
			code: string;
			provider: string | null;
			model: string | null;
			runtime: string | null;
			authSource: string | null;
			authType: string | null;
		},
	): boolean {
		const row = this.d
			.update(schema.rawEventFlushBatches)
			.set({
				status: "failed",
				updated_at: new Date().toISOString(),
				attempt_count: sql`MAX(0, ${schema.rawEventFlushBatches.attempt_count} - 1)`,
				error_type: observerAdmissionErrorDetails(failure.code).type,
				error_message: observerAdmissionErrorDetails(failure.code).message,
				observer_provider: failure.provider,
				observer_model: failure.model,
				observer_runtime: failure.runtime,
				observer_auth_source: failure.authSource,
				observer_auth_type: failure.authType,
				observer_error_code: ["scope_authority", "session_withheld"].includes(failure.code)
					? null
					: failure.code,
				observer_error_message: null,
			})
			.where(
				and(
					eq(schema.rawEventFlushBatches.id, batchId),
					eq(schema.rawEventFlushBatches.status, "claimed"),
				),
			)
			.returning({ id: schema.rawEventFlushBatches.id })
			.get();
		return row != null;
	}

	/**
	 * Update the status of a flush batch.
	 * Port of update_raw_event_flush_batch_status().
	 */
	updateRawEventFlushBatchStatus(
		batchId: number,
		status: string,
		{ resetAttempts = false }: { resetAttempts?: boolean } = {},
	): void {
		const now = new Date().toISOString();
		if (status === "failed" || status === "gave_up") {
			// Preserve existing error details when marking as failed/gave_up
			this.d
				.update(schema.rawEventFlushBatches)
				.set({ status, updated_at: now })
				.where(eq(schema.rawEventFlushBatches.id, batchId))
				.run();
		} else {
			// Clear error details for non-failure statuses
			const updated = this.d
				.update(schema.rawEventFlushBatches)
				.set({
					status,
					updated_at: now,
					...(resetAttempts ? { attempt_count: 0 } : {}),
					error_message: null,
					error_type: null,
					observer_provider: null,
					observer_model: null,
					observer_runtime: null,
					observer_auth_source: null,
					observer_auth_type: null,
					observer_error_code: null,
					observer_error_message: null,
				})
				.where(eq(schema.rawEventFlushBatches.id, batchId))
				.run();
			if (status === "completed") accountCaptureWrite(this.db, updated);
		}
	}

	/**
	 * Record a flush batch failure with error details.
	 * Port of record_raw_event_flush_batch_failure().
	 */
	recordRawEventFlushBatchFailure(
		batchId: number,
		opts: {
			message: string;
			errorType: string;
			observerProvider?: string | null;
			observerModel?: string | null;
			observerRuntime?: string | null;
			observerAuthSource?: string | null;
			observerAuthType?: string | null;
			observerErrorCode?: string | null;
			observerErrorMessage?: string | null;
		},
	): void {
		const now = new Date().toISOString();
		this.d
			.update(schema.rawEventFlushBatches)
			.set({
				status: "failed",
				updated_at: now,
				error_message: opts.message,
				error_type: opts.errorType,
				observer_provider: opts.observerProvider ?? null,
				observer_model: opts.observerModel ?? null,
				observer_runtime: opts.observerRuntime ?? null,
				observer_auth_source: opts.observerAuthSource ?? null,
				observer_auth_type: opts.observerAuthType ?? null,
				observer_error_code: opts.observerErrorCode ?? null,
				observer_error_message: opts.observerErrorMessage ?? null,
			})
			.where(eq(schema.rawEventFlushBatches.id, batchId))
			.run();
	}

	/**
	 * Update the last flushed event_seq for a session.
	 * Port of update_raw_event_flush_state().
	 */
	updateRawEventFlushState(
		opencodeSessionId: string,
		lastFlushed: number,
		source = "opencode",
	): void {
		const [s, sid] = this.normalizeStreamIdentity(source, opencodeSessionId);
		const now = new Date().toISOString();
		const cursor = this.d
			.insert(schema.rawEventSessions)
			.values({
				opencode_session_id: sid,
				source: s,
				stream_id: sid,
				last_flushed_event_seq: lastFlushed,
				updated_at: now,
			})
			.onConflictDoUpdate({
				target: [schema.rawEventSessions.source, schema.rawEventSessions.stream_id],
				set: {
					last_flushed_event_seq: sql`excluded.last_flushed_event_seq`,
					updated_at: sql`excluded.updated_at`,
				},
			})
			.run();
		accountCaptureWrite(this.db, cursor);
	}

	// Raw event ingestion methods (ports for POST /api/raw-events)

	/**
	 * Update ingest stats counters (sample + running totals).
	 * Port of _update_raw_event_ingest_stats().
	 */
	private updateRawEventIngestStats(
		inserted: number,
		skippedInvalid: number,
		skippedDuplicate: number,
		skippedConflict: number,
	): void {
		const now = nowIso();
		const skippedEvents = skippedInvalid + skippedDuplicate + skippedConflict;
		const sample = this.d
			.insert(schema.rawEventIngestSamples)
			.values({
				created_at: now,
				inserted_events: inserted,
				skipped_invalid: skippedInvalid,
				skipped_duplicate: skippedDuplicate,
				skipped_conflict: skippedConflict,
			})
			.run();
		const stats = this.d
			.insert(schema.rawEventIngestStats)
			.values({
				id: 1,
				inserted_events: inserted,
				skipped_events: skippedEvents,
				skipped_invalid: skippedInvalid,
				skipped_duplicate: skippedDuplicate,
				skipped_conflict: skippedConflict,
				updated_at: now,
			})
			.onConflictDoUpdate({
				target: schema.rawEventIngestStats.id,
				set: {
					inserted_events: sql`${schema.rawEventIngestStats.inserted_events} + excluded.inserted_events`,
					skipped_events: sql`${schema.rawEventIngestStats.skipped_events} + excluded.skipped_events`,
					skipped_invalid: sql`${schema.rawEventIngestStats.skipped_invalid} + excluded.skipped_invalid`,
					skipped_duplicate: sql`${schema.rawEventIngestStats.skipped_duplicate} + excluded.skipped_duplicate`,
					skipped_conflict: sql`${schema.rawEventIngestStats.skipped_conflict} + excluded.skipped_conflict`,
					updated_at: sql`excluded.updated_at`,
				},
			})
			.run();
		accountRawEventWrite(this.db, sample.changes + stats.changes);
	}

	/**
	 * Record a single raw event. Returns true if inserted, false if duplicate.
	 * Port of record_raw_event().
	 */
	recordRawEvent(opts: {
		opencodeSessionId: string;
		source?: string;
		eventId: string;
		eventType: string;
		payload: Record<string, unknown>;
		captureContext?: unknown;
		tsWallMs?: number | null;
		tsMonoMs?: number | null;
	}): boolean {
		if (!opts.opencodeSessionId.trim()) throw new Error("opencode_session_id is required");
		if (!opts.eventId.trim()) throw new Error("event_id is required");
		if (!opts.eventType.trim()) throw new Error("event_type is required");

		const [source, streamId] = this.normalizeStreamIdentity(
			opts.source ?? "opencode",
			opts.opencodeSessionId,
		);

		const kept = this.keptCapturedContent(opts.payload, opts.captureContext, {
			source,
			streamId,
			eventType: opts.eventType,
		});

		const record = () => {
			const now = nowIso();

			// Check for duplicate
			const existing = this.d
				.select({ one: sql<number>`1` })
				.from(schema.rawEvents)
				.where(
					and(
						eq(schema.rawEvents.source, source),
						eq(schema.rawEvents.stream_id, streamId),
						eq(schema.rawEvents.event_id, opts.eventId),
					),
				)
				.get();
			if (existing != null) {
				this.updateRawEventIngestStats(0, 0, 1, 0);
				return false;
			}

			this.ensureRawEventSession(source, streamId, now);
			const eventSeq = this.allocateRawEventSeqRange(source, streamId, 1, now);

			const inserted = this.d
				.insert(schema.rawEvents)
				.values({
					source,
					stream_id: streamId,
					opencode_session_id: streamId,
					event_id: opts.eventId,
					event_seq: eventSeq,
					event_type: opts.eventType,
					ts_wall_ms: opts.tsWallMs ?? null,
					ts_mono_ms: opts.tsMonoMs ?? null,
					payload_json: toJson(kept.payload),
					capture_context_json: toJsonNullable(kept.captureContext),
					created_at: now,
				})
				.run();
			accountRawEventWrite(this.db, inserted.changes);
			this.updateRawEventIngestStats(1, 0, 0, 0);
			return true;
		};
		return rawEventTransaction(this.db, record, "deferred");
	}

	/** Checks an event's provenance as sent, then replaces the secrets in its payload. */
	private keptCapturedContent(
		content: Record<string, unknown>,
		captureContext: unknown,
		event: { source: string; streamId: string; eventType: string },
	): CapturedContent {
		// Objects such as URLs hold their text only once they are serialized.
		const payload = JSON.parse(toJson(content)) as Record<string, unknown>;
		const provenance = normalizeCaptureContext(captureContext, { ...event, payload });
		return redactCapturedContent({ payload, captureContext: provenance }, this.captureScanner);
	}

	private ensureRawEventSession(source: string, streamId: string, updatedAt: string): void {
		const exists = this.d
			.select({ one: sql<number>`1` })
			.from(schema.rawEventSessions)
			.where(
				and(
					eq(schema.rawEventSessions.source, source),
					eq(schema.rawEventSessions.stream_id, streamId),
				),
			)
			.get();
		if (exists != null) return;
		const created = this.d
			.insert(schema.rawEventSessions)
			.values({
				opencode_session_id: streamId,
				source,
				stream_id: streamId,
				updated_at: updatedAt,
			})
			.run();
		accountRawEventWrite(this.db, created.changes);
	}

	private normalizeRawEventBatch(events: Record<string, unknown>[]): NormalizedRawEventBatch {
		let skippedInvalid = 0;
		let skippedDuplicate = 0;
		const normalized: NormalizedRawEventBatchItem[] = [];
		const seenIds = new Set<string>();
		for (const event of events) {
			const eventId = String(event.event_id ?? "");
			const eventType = String(event.event_type ?? "");
			if (!eventId || !eventType) {
				skippedInvalid++;
				continue;
			}
			if (seenIds.has(eventId)) {
				skippedDuplicate++;
				continue;
			}
			seenIds.add(eventId);
			const rawPayload = event.payload;
			const payload =
				rawPayload != null && typeof rawPayload === "object" && !Array.isArray(rawPayload)
					? (rawPayload as Record<string, unknown>)
					: {};
			normalized.push({
				captureContext: event.capture_context,
				eventId,
				eventType,
				payload,
				tsWallMs: event.ts_wall_ms,
				tsMonoMs: event.ts_mono_ms,
			});
		}
		return { events: normalized, skippedDuplicate, skippedInvalid };
	}

	private newRawEventBatchItems(
		source: string,
		streamId: string,
		events: NormalizedRawEventBatchItem[],
	): { events: NormalizedRawEventBatchItem[]; skippedDuplicate: number } {
		const existingIds = new Set<string>();
		const chunkSize = 500;
		for (let offset = 0; offset < events.length; offset += chunkSize) {
			const eventIds = events.slice(offset, offset + chunkSize).map((event) => event.eventId);
			const rows = this.d
				.select({ event_id: schema.rawEvents.event_id })
				.from(schema.rawEvents)
				.where(
					and(
						eq(schema.rawEvents.source, source),
						eq(schema.rawEvents.stream_id, streamId),
						inArray(schema.rawEvents.event_id, eventIds),
					),
				)
				.all();
			for (const row of rows) {
				if (row.event_id) existingIds.add(row.event_id);
			}
		}
		const newEvents = events.filter((event) => !existingIds.has(event.eventId));
		return { events: newEvents, skippedDuplicate: events.length - newEvents.length };
	}

	private allocateRawEventSeqRange(
		source: string,
		streamId: string,
		count: number,
		updatedAt: string,
	): number {
		const seqRow = this.d
			.update(schema.rawEventSessions)
			.set({
				last_received_event_seq: sql`${schema.rawEventSessions.last_received_event_seq} + ${count}`,
				updated_at: updatedAt,
			})
			.where(
				and(
					eq(schema.rawEventSessions.source, source),
					eq(schema.rawEventSessions.stream_id, streamId),
				),
			)
			.returning({ last_received_event_seq: schema.rawEventSessions.last_received_event_seq })
			.get();
		if (!seqRow) throw new Error("Failed to allocate raw event seq");
		accountRawEventWrite(this.db, 1);
		return Number(seqRow.last_received_event_seq) - count + 1;
	}

	private insertRawEventBatch(
		source: string,
		streamId: string,
		events: NormalizedRawEventBatchItem[],
		startSeq: number,
		createdAt: string,
	): number {
		const rows = events.map((event, offset) => {
			const { eventType } = event;
			const kept = this.keptCapturedContent(event.payload, event.captureContext, {
				source,
				streamId,
				eventType,
			});
			return {
				source,
				stream_id: streamId,
				opencode_session_id: streamId,
				event_id: event.eventId,
				event_seq: startSeq + offset,
				event_type: eventType,
				ts_wall_ms: typeof event.tsWallMs === "number" ? event.tsWallMs : null,
				ts_mono_ms: typeof event.tsMonoMs === "number" ? event.tsMonoMs : null,
				payload_json: toJson(kept.payload),
				capture_context_json: toJsonNullable(kept.captureContext),
				created_at: createdAt,
			};
		});
		const result = this.d.insert(schema.rawEvents).values(rows).onConflictDoNothing().run();
		accountRawEventWrite(this.db, result.changes);
		return Number(result.changes ?? 0);
	}

	private reconcileRawSeq(
		inserted: number,
		attempted: number,
		previousWatermark: number,
		source: string,
		streamId: string,
		updatedAt: string,
	): number {
		const skippedConflict = attempted - inserted;
		if (skippedConflict === 0) return 0;

		// Retention may remove flushed rows, so reconciliation must never cross the prior watermark.
		this.d
			.update(schema.rawEventSessions)
			.set({
				last_received_event_seq: sql`MAX(
					${previousWatermark},
					COALESCE((
						SELECT MAX(${schema.rawEvents.event_seq})
						FROM ${schema.rawEvents}
						WHERE ${schema.rawEvents.source} = ${source}
							AND ${schema.rawEvents.stream_id} = ${streamId}
					), -1)
				)`,
				updated_at: updatedAt,
			})
			.where(
				and(
					eq(schema.rawEventSessions.source, source),
					eq(schema.rawEventSessions.stream_id, streamId),
				),
			)
			.run();
		return skippedConflict;
	}

	private completeRawEventBatch(
		inserted: number,
		skippedInvalid: number,
		skippedDuplicate: number,
		skippedConflict: number,
	): { inserted: number; skipped: number } {
		this.updateRawEventIngestStats(inserted, skippedInvalid, skippedDuplicate, skippedConflict);
		return { inserted, skipped: skippedInvalid + skippedDuplicate + skippedConflict };
	}

	/**
	 * Record a batch of raw events for a single session. Returns { inserted, skipped }.
	 * Port of record_raw_events_batch().
	 */
	recordRawEventsBatch(
		opencodeSessionId: string,
		events: Record<string, unknown>[],
	): { inserted: number; skipped: number } {
		if (!opencodeSessionId.trim()) throw new Error("opencode_session_id is required");
		const [source, streamId] = this.normalizeStreamIdentity("opencode", opencodeSessionId);

		return rawEventTransaction(this.db, () => {
			const now = nowIso();
			this.ensureRawEventSession(source, streamId, now);
			const normalized = this.normalizeRawEventBatch(events);
			if (normalized.events.length === 0) {
				return this.completeRawEventBatch(
					0,
					normalized.skippedInvalid,
					normalized.skippedDuplicate,
					0,
				);
			}

			const candidates = this.newRawEventBatchItems(source, streamId, normalized.events);
			const skippedDuplicate = normalized.skippedDuplicate + candidates.skippedDuplicate;
			if (candidates.events.length === 0) {
				return this.completeRawEventBatch(0, normalized.skippedInvalid, skippedDuplicate, 0);
			}

			const startSeq = this.allocateRawEventSeqRange(
				source,
				streamId,
				candidates.events.length,
				now,
			);
			const inserted = this.insertRawEventBatch(source, streamId, candidates.events, startSeq, now);
			const skippedConflict = this.reconcileRawSeq(
				inserted,
				candidates.events.length,
				startSeq - 1,
				source,
				streamId,
				now,
			);
			return this.completeRawEventBatch(
				inserted,
				normalized.skippedInvalid,
				skippedDuplicate,
				skippedConflict,
			);
		});
	}

	/**
	 * UPSERT session metadata (cwd, project, started_at, last_seen_ts_wall_ms).
	 * Port of update_raw_event_session_meta().
	 */
	updateRawEventSessionMeta(opts: {
		opencodeSessionId: string;
		source?: string;
		cwd?: string | null;
		project?: string | null;
		startedAt?: string | null;
		lastSeenTsWallMs?: number | null;
	}): void {
		const [source, streamId] = this.normalizeStreamIdentity(
			opts.source ?? "opencode",
			opts.opencodeSessionId,
		);
		const now = nowIso();
		const cwd = cleanProjectIdentity(opts.cwd);
		const project = cleanProjectIdentity(opts.project);
		const t = schema.rawEventSessions;
		this.d
			.insert(t)
			.values({
				opencode_session_id: streamId,
				source,
				stream_id: streamId,
				cwd,
				project,
				started_at: opts.startedAt ?? null,
				last_seen_ts_wall_ms: opts.lastSeenTsWallMs ?? null,
				updated_at: now,
			})
			.onConflictDoUpdate({
				target: [t.source, t.stream_id],
				set: {
					opencode_session_id: sql`excluded.opencode_session_id`,
					cwd: sql`COALESCE(excluded.cwd, ${t.cwd})`,
					project: sql`COALESCE(excluded.project, ${t.project})`,
					started_at: sql`COALESCE(excluded.started_at, ${t.started_at})`,
					last_seen_ts_wall_ms: sql`CASE
						WHEN excluded.last_seen_ts_wall_ms IS NULL THEN ${t.last_seen_ts_wall_ms}
						WHEN ${t.last_seen_ts_wall_ms} IS NULL THEN excluded.last_seen_ts_wall_ms
						WHEN excluded.last_seen_ts_wall_ms > ${t.last_seen_ts_wall_ms} THEN excluded.last_seen_ts_wall_ms
						ELSE ${t.last_seen_ts_wall_ms}
					END`,
					updated_at: sql`excluded.updated_at`,
				},
			})
			.run();
	}

	/**
	 * Get totals of pending (unflushed) raw events.
	 * Port of raw_event_backlog_totals().
	 */
	rawEventBacklogTotals(): { pending: number; sessions: number } {
		// Materialize one indexed maximum seek per stream instead of scanning all events.
		const row = this.d.get<{ sessions: number | null; pending: number | null }>(sql`
			WITH per_session AS MATERIALIZED (
				SELECT s.last_flushed_event_seq,
					(SELECT MAX(e.event_seq) FROM raw_events e
					 WHERE e.source = s.source AND e.stream_id = s.stream_id) AS max_seq
				FROM raw_event_sessions s
			)
			SELECT
				COUNT(1) AS sessions,
				COALESCE(SUM(max_seq - last_flushed_event_seq), 0) AS pending
			FROM per_session
			WHERE max_seq > last_flushed_event_seq
		`);
		if (!row) return { sessions: 0, pending: 0 };
		return {
			sessions: Number(row.sessions ?? 0),
			pending: Number(row.pending ?? 0),
		};
	}

	/**
	 * Get the latest failed flush batch, or null if none.
	 * Port of latest_raw_event_flush_failure().
	 */
	latestRawEventFlushFailure(source?: string | null): Record<string, unknown> | null {
		const conditions = [inArray(schema.rawEventFlushBatches.status, ["error", "failed"])];
		if (source != null) {
			conditions.push(
				eq(schema.rawEventFlushBatches.source, source.trim().toLowerCase() || "opencode"),
			);
		}

		const row = this.d
			.select({
				id: schema.rawEventFlushBatches.id,
				source: schema.rawEventFlushBatches.source,
				stream_id: schema.rawEventFlushBatches.stream_id,
				opencode_session_id: schema.rawEventFlushBatches.opencode_session_id,
				start_event_seq: schema.rawEventFlushBatches.start_event_seq,
				end_event_seq: schema.rawEventFlushBatches.end_event_seq,
				extractor_version: schema.rawEventFlushBatches.extractor_version,
				status: schema.rawEventFlushBatches.status,
				updated_at: schema.rawEventFlushBatches.updated_at,
				attempt_count: schema.rawEventFlushBatches.attempt_count,
				error_message: schema.rawEventFlushBatches.error_message,
				error_type: schema.rawEventFlushBatches.error_type,
				observer_provider: schema.rawEventFlushBatches.observer_provider,
				observer_model: schema.rawEventFlushBatches.observer_model,
				observer_runtime: schema.rawEventFlushBatches.observer_runtime,
				observer_auth_source: schema.rawEventFlushBatches.observer_auth_source,
				observer_auth_type: schema.rawEventFlushBatches.observer_auth_type,
				observer_error_code: schema.rawEventFlushBatches.observer_error_code,
				observer_error_message: schema.rawEventFlushBatches.observer_error_message,
			})
			.from(schema.rawEventFlushBatches)
			.where(and(...conditions))
			.orderBy(desc(schema.rawEventFlushBatches.updated_at))
			.limit(1)
			.get();
		if (!row) return null;
		return { ...row, status: "error" };
	}

	getSyncDaemonState(): Record<string, unknown> | null {
		const row = this.d
			.select({
				last_error: schema.syncDaemonState.last_error,
				last_traceback: schema.syncDaemonState.last_traceback,
				last_error_at: schema.syncDaemonState.last_error_at,
				last_ok_at: schema.syncDaemonState.last_ok_at,
			})
			.from(schema.syncDaemonState)
			.where(eq(schema.syncDaemonState.id, 1))
			.get();
		return row ? { ...row } : null;
	}

	sameActorPeerIds(): string[] {
		return resolveSameActorPeerIds(this.db, this.actorId);
	}

	/** Which of these memories may be delivered to the current Identity: visible and not forgotten. */
	deliverableMemoryIds(memoryIds: readonly number[]): Set<number> {
		return deliverableMemoryIds(this, memoryIds);
	}

	/**
	 * A token for each of these memories that may be delivered now. Ask in the same read
	 * transaction that picked the text, so the token stands for the version the text came from.
	 */
	sourceTokens(memoryIds: readonly number[]): Map<number, string> {
		return sourceTokens(this, memoryIds);
	}

	/** Which source tokens still hold: this store made them, and the memory is readable and unchanged. */
	stillReadable(tokens: readonly string[]): Set<string> {
		return stillReadable(this, tokens);
	}

	/** Throws unless all of these tokens still hold. For a check after the last wait. */
	assertStillReadable(tokens: readonly string[]): void {
		if (this.stillReadable(tokens).size !== new Set(tokens).size) {
			throw new SourcesUnavailableError();
		}
	}

	/** The memories {@link get} would return whose key is stored more than once. */
	readableRowsStoredTwice(): MemoryItem[] {
		return readableRowsStoredTwice(this);
	}

	/** The file this store's connection opened, identified when it opened it. */
	databaseFile(): DatabaseFileIdentity | null {
		return this.openedDatabaseFile ?? null;
	}

	/**
	 * Assemble prompt packs in a worker thread from now on. For a process that answers
	 * requests while packs are built. Its owner must close the store with `closeAsync()`.
	 */
	enablePackWorker(): void {
		this.packWorkerEnabled = true;
	}

	/**
	 * See {@link StoreHandle.beginPackDelivery}. A process that answers requests while it
	 * builds packs holds each request to the Identity it began under.
	 */
	beginPackDelivery(): PackDeliveryGuard | null {
		// A closing or closed store refuses the build itself, with its own error.
		if (!this.packWorkerEnabled || this.semanticClosing || this.closed) return null;
		return beginPackDelivery(this);
	}

	/** See {@link StoreHandle.assemblePackOffThread}. */
	async assemblePackOffThread(
		request: PackAssemblyRequest,
		options?: { signal?: AbortSignal },
	): Promise<HeldPack | null> {
		if (!this.packWorkerEnabled || this.semanticClosing || this.closed) return null;
		if (!this.packWorker) {
			// Without a file identified at open there is nothing a second connection could be
			// checked against.
			if (!this.databaseFile()) return null;
			this.packWorker = createPackWorkerExecutor({ store: this });
		}
		return this.packWorker.assemble(request, options);
	}

	claimedSameActorLegacyActorIds(): string[] {
		return this.sameActorPeerIds().map((peerId) => `legacy-sync:${peerId}`);
	}

	claimableLegacyDeviceIds(): Record<string, unknown>[] {
		const rows = this.d
			.select({
				origin_device_id: schema.memoryItems.origin_device_id,
				memory_count: sql<number>`COUNT(*)`,
				last_seen_at: sql<string | null>`MAX(${schema.memoryItems.created_at})`,
			})
			.from(schema.memoryItems)
			.where(
				and(
					isNotNull(schema.memoryItems.origin_device_id),
					sql`TRIM(${schema.memoryItems.origin_device_id}) != ''`,
					sql`${schema.memoryItems.origin_device_id} != 'unknown'`,
					sql`(
						(${schema.memoryItems.actor_id} IS NULL OR TRIM(${schema.memoryItems.actor_id}) = '' OR ${schema.memoryItems.actor_id} LIKE 'legacy-sync:%')
						AND (
							${schema.memoryItems.actor_id} IS NULL
							OR TRIM(${schema.memoryItems.actor_id}) = ''
							OR ${schema.memoryItems.actor_id} LIKE 'legacy-sync:%'
							OR ${schema.memoryItems.actor_display_name} = ${LEGACY_SYNC_ACTOR_DISPLAY_NAME}
							OR ${schema.memoryItems.workspace_id} = ${LEGACY_SHARED_WORKSPACE_ID}
							OR ${schema.memoryItems.trust_state} = 'legacy_unknown'
						)
					)`,
					sql`${schema.memoryItems.origin_device_id} != ${this.deviceId}`,
					sql`${schema.memoryItems.origin_device_id} NOT IN (
						SELECT ${schema.syncPeers.peer_device_id}
						FROM ${schema.syncPeers}
						WHERE ${schema.syncPeers.peer_device_id} IS NOT NULL
					)`,
					// Such a device sent memories under its own key, so it isn't one from before sync.
					sql`${schema.memoryItems.origin_device_id} NOT IN (SELECT device_id FROM memory_author_keys)`,
					sql.raw(arrivedWithoutPersonSql(this.db)),
				),
			)
			.groupBy(schema.memoryItems.origin_device_id)
			.orderBy(
				desc(sql`MAX(${schema.memoryItems.created_at})`),
				schema.memoryItems.origin_device_id,
			)
			.all();
		return rows
			.filter((row) => cleanStr(row.origin_device_id))
			.map((row) => ({
				origin_device_id: String(row.origin_device_id),
				memory_count: Number(row.memory_count ?? 0),
				last_seen_at: row.last_seen_at ?? null,
			}));
	}

	sharingReviewSummary(project?: string | null): Record<string, unknown>[] {
		const selectedProject = cleanStr(project);
		const claimedPeers = this.sameActorPeerIds();
		const legacyActorIds = this.claimedSameActorLegacyActorIds();
		const ownershipConditions = [eq(schema.memoryItems.actor_id, this.actorId)];
		if (claimedPeers.length > 0) {
			ownershipConditions.push(inArray(schema.memoryItems.origin_device_id, claimedPeers));
		}
		if (legacyActorIds.length > 0) {
			ownershipConditions.push(inArray(schema.memoryItems.actor_id, legacyActorIds));
		}
		const ownershipWhere =
			ownershipConditions.length === 1 ? ownershipConditions[0] : or(...ownershipConditions);
		const rows = this.d
			.select({
				peer_device_id: schema.syncPeers.peer_device_id,
				name: schema.syncPeers.name,
				actor_id: schema.syncPeers.actor_id,
				actor_display_name: schema.actors.display_name,
				session_project: schema.sessions.project,
				memory_project: schema.memoryItems.project,
				...SHOWN_VISIBILITY_COLUMNS,
				total: sql<number>`COUNT(*)`,
			})
			.from(schema.syncPeers)
			.leftJoin(schema.actors, eq(schema.actors.actor_id, schema.syncPeers.actor_id))
			.innerJoin(schema.memoryItems, sql`1 = 1`)
			.innerJoin(schema.sessions, eq(schema.sessions.id, schema.memoryItems.session_id))
			.where(
				and(
					eq(schema.memoryItems.active, 1),
					isNotNull(schema.syncPeers.actor_id),
					sql`TRIM(${schema.syncPeers.actor_id}) != ''`,
					sql`${schema.syncPeers.actor_id} != ${this.actorId}`,
					ownershipWhere,
				),
			)
			.groupBy(
				schema.syncPeers.peer_device_id,
				schema.syncPeers.name,
				schema.syncPeers.actor_id,
				schema.actors.display_name,
				schema.sessions.project,
				schema.memoryItems.project,
				...SHOWN_VISIBILITY_GROUPS,
			)
			.orderBy(schema.syncPeers.name, schema.syncPeers.peer_device_id)
			.all();
		const byPeer = new Map<string, Record<string, unknown>>();
		// Sync sends a memory whose session names another Project to no device.
		for (const row of rows.filter((copy) => !copyProjectsConflict(copy))) {
			const peerDeviceId = String(row.peer_device_id ?? "").trim();
			const actorId = String(row.actor_id ?? "").trim();
			if (!peerDeviceId || !actorId || actorId === this.actorId) continue;
			if (selectedProject && !showsUnderProject(row, selectedProject)) continue;
			const filters = effectiveSyncProjectFilters(this.db, peerDeviceId);
			if (!syncCopyAllowedByFilters(row, filters)) continue;
			const current = byPeer.get(peerDeviceId) ?? {
				peer_device_id: peerDeviceId,
				peer_name: cleanStr(row.name) ?? peerDeviceId,
				actor_id: actorId,
				actor_display_name: cleanStr(row.actor_display_name) ?? actorId,
				project: selectedProject,
				scope_label: selectedProject ?? "All allowed projects",
				shareable_count: 0,
				private_count: 0,
			};
			const total = Number(row.total ?? 0);
			if (shownVisibility(row) === "private") {
				current.private_count = Number(current.private_count ?? 0) + total;
			} else {
				current.shareable_count = Number(current.shareable_count ?? 0) + total;
			}
			byPeer.set(peerDeviceId, current);
		}
		const results = [...byPeer.values()].map((item) => ({
			...item,
			total_count: Number(item.shareable_count ?? 0) + Number(item.private_count ?? 0),
		}));
		return results.sort(
			(a: Record<string, unknown>, b: Record<string, unknown>) =>
				String(a.peer_name ?? "").localeCompare(String(b.peer_name ?? "")) ||
				String(a.peer_device_id ?? "").localeCompare(String(b.peer_device_id ?? "")),
		);
	}

	// ref queries

	/** Find memories associated with a file path via the junction table index. */
	findByFile(filePath: string, options?: RefQueryOptions): RefQueryResult[] {
		return findByFileFn(this.db, filePath, () => this.ownershipFilterContext(), options);
	}

	/** Find memories associated with a concept via the junction table index. */
	findByConcept(concept: string, options?: RefQueryOptions): RefQueryResult[] {
		return findByConceptFn(this.db, concept, () => this.ownershipFilterContext(), options);
	}

	// close

	/**
	 * Records of packs that the database didn't take in time. They are written until they are
	 * stored, at the latest when this store closes.
	 */
	latePackRecords(): LatePackRecords {
		this.lateRecords ??= new LatePackRecords(this.db, (message) =>
			console.warn(`[codemem pack-records] ${message}`),
		);
		return this.lateRecords;
	}

	/** Cancels best-effort derived writes. Semantic/audit owners must await closeAsync(). */
	close(): void {
		if (this.closed) return;
		if (
			this.semanticExecutor ||
			this.packWorker ||
			this.pendingSemanticSearches.size ||
			this.vectorIndexMaintenance?.requiresAsyncClose ||
			this.closePromise
		) {
			throw new Error("semantic_store_close_async_required");
		}
		this.semanticClosing = true;
		this.vectorWriteAbort.abort();
		this.closeDatabase();
	}

	/**
	 * Flushes admitted derived writes and joins semantic/audit work before closing SQLite.
	 * `lastRead` runs after those waits, while the store can still be read.
	 */
	closeAsync(lastRead?: () => void): Promise<void> {
		if (this.closePromise) return this.closePromise;
		this.semanticClosing = true;
		this.closePromise = this.finishAsyncClose(lastRead);
		return this.closePromise;
	}

	private async finishAsyncClose(lastRead?: () => void): Promise<void> {
		await this.semanticExecutor?.close();
		await this.packWorker?.close();
		await Promise.allSettled([...this.pendingSemanticSearches]);
		const maintenance = await Promise.allSettled([this.vectorIndexMaintenance?.close()]);
		await this.flushPendingVectorWrites();
		if (!this.closed) {
			try {
				lastRead?.();
			} finally {
				this.closeDatabase();
			}
		}
		const outcome = maintenance[0];
		if (outcome?.status === "rejected") throw outcome.reason;
	}

	private closeDatabase(): void {
		this.identityChangeListeners.clear();
		try {
			this.lateRecords?.close();
			optimizeWithoutWaiting(this.db);
		} finally {
			this.db.close();
			this.closed = true;
		}
	}
}
