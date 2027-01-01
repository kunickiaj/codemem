import {
	type CoordinatorSyncConfig,
	readCoordinatorSyncConfig,
} from "./coordinator-sync-config.js";
import { columnExists, type Database, tableExists } from "./db.js";
import { countDeviceQuestions, type DeviceQuestionKind } from "./device-questions.js";
import { isWaiting, readWaitingChanges, type WaitingReport } from "./exchange-waiting-status.js";
import {
	irreplaceableTables,
	isWriterStatementPart,
	missingMemoryAuthorTriggers,
	SENT_PERSON_TRIGGER,
} from "./memory-author-schema.js";
import { inOneSnapshot } from "./memory-reads.js";
import {
	groupsNotSyncedSinceRestored,
	type RefusedGroup,
	refusedGroups,
} from "./refused-groups.js";
import { resolveVisibleScopeIds } from "./scope-visibility.js";
import { hasSpaceReadDenials } from "./space-read-denials.js";
import { loadRuntimeSigningPublicKey } from "./sync-identity.js";
import { mismatchedPeers, outdatedPeers } from "./sync-outdated-peers.js";
import {
	isIncomplete,
	readUnappliedChanges,
	type UnappliedReport,
} from "./unapplied-changes-status.js";
import { vectorStoreExists } from "./vector-layout.js";
import { VECTOR_MODEL_MIGRATION_JOB } from "./vector-migration.js";
import {
	localSessionReader,
	type WithheldSessions,
	withheldSessionReport,
} from "./withheld-sessions.js";

export type OperationalMaintenanceState = "idle" | "running" | "failed" | "unknown";
export type OperationalSemanticState =
	| "healthy"
	| "pending"
	| "degraded"
	| "disabled"
	| "failed"
	| "unknown";

export interface OperationalStatusSnapshot {
	sync: {
		available: boolean;
		daemon_error: boolean;
		needs_attention: boolean;
		peer_errors: number;
		/** Names of paired devices that need a newer codemem. Missing when none does. */
		outdated_peers?: string[];
		/** What to do about each paired device that syncs in a different way. Missing when none does. */
		mismatched_peers?: string[];
		/** When the daemon recorded the error behind `daemon_error`. */
		daemon_error_at?: string | null;
		/** The most recent successful sync with any peer. */
		latest_peer_sync_at?: string | null;
		/** Changes that weren't applied, as this device may see them now. */
		unapplied?: UnappliedReport;
		/** Changes that can't be applied yet, as this device may see them now. */
		waiting?: WaitingReport;
		/** Open questions about paired devices that a person has to answer. */
		device_questions?: Record<DeviceQuestionKind, number>;
		/** Coordinator groups that refuse this device. Missing without one. */
		refused_groups?: RefusedGroup[];
		/** Groups that accept this device again, when it hasn't synced since. */
		restored_groups?: string[];
		/** Set when the store lacks a trigger, so what depends on it doesn't count. */
		database_trigger_missing?: true;
		/** What is missing includes the accepted keys, which the repair command can't restore. */
		database_accepted_keys_missing?: true;
		/** The same for the record of who received memories named. */
		database_sent_persons_missing?: true;
		/** Only the trigger on that record is gone, so confirmations and other records still count. */
		database_only_sent_person_trigger_missing?: true;
		/** The stored writer statements lost their table or a trigger. */
		database_statement_records_missing?: true;
		/** Nothing else did. */
		database_only_statement_records_missing?: true;
	};
	maintenance: {
		state: OperationalMaintenanceState;
		running: number;
		failed: number;
	};
	semantic_index: {
		state: OperationalSemanticState;
		vector_table_present: boolean;
	};
	raw_events: {
		available: boolean;
		pending: number;
		failed_batches: number;
		/** Sessions that extraction doesn't send until access to a Space returns. */
		withheld_sessions?: WithheldSessions[];
	};
	observer: {
		available: boolean;
		failed_batches: number;
		/** @deprecated Historical failed/error count, not evidence of an active runtime pause. */
		backoff_batches: number;
		/** When the most recent row counted in `recent_failed_batches` was updated. */
		latest_recent_failure_at?: string | null;
		/** Failed/error rows within the requested window. Does not predict retry eligibility. */
		recent_failed_batches: number;
	};
}

function authorTriggerState(db: Database) {
	const missing = missingMemoryAuthorTriggers(db);
	if (missing.length === 0) return {};
	const lost = irreplaceableTables(missing);
	const others = missing.filter((name) => !isWriterStatementPart(name));
	return {
		database_trigger_missing: true as const,
		...(lost.includes("memory_author_keys")
			? { database_accepted_keys_missing: true as const }
			: {}),
		...(lost.includes("sent_memory_persons")
			? { database_sent_persons_missing: true as const }
			: {}),
		...(others.length < missing.length
			? { database_statement_records_missing: true as const }
			: {}),
		...(others.length === 0 ? { database_only_statement_records_missing: true as const } : {}),
		...(others.length > 0 && others.every((name) => name === SENT_PERSON_TRIGGER)
			? { database_only_sent_person_trigger_missing: true as const }
			: {}),
	};
}

function count(row: { count?: unknown } | undefined): number {
	const value = Number(row?.count ?? 0);
	return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

function aggregateCount(
	db: Database,
	table: string,
	query: string,
	params: unknown[] = [],
): number | null {
	if (!tableExists(db, table)) return null;
	try {
		return count(db.prepare(query).get(...params) as { count?: unknown } | undefined);
	} catch {
		return null;
	}
}

function collectRefusingPeers(
	db: Database,
): Pick<OperationalStatusSnapshot["sync"], "outdated_peers" | "mismatched_peers"> {
	try {
		const labels = outdatedPeers(db).map((peer) => peer.label);
		const messages = mismatchedPeers(db).map((peer) => peer.message);
		return {
			...(labels.length > 0 && { outdated_peers: labels }),
			...(messages.length > 0 && { mismatched_peers: messages }),
		};
	} catch {
		// An older table shape: the failing peer is still counted.
		return {};
	}
}

function collectSync(
	db: Database,
	config: CoordinatorSyncConfig,
): OperationalStatusSnapshot["sync"] {
	const daemonTablePresent = tableExists(db, "sync_daemon_state");
	const peersTablePresent = tableExists(db, "sync_peers");
	let daemonError = false;
	let needsAttention = false;
	let daemonErrorAt: string | null = null;
	if (daemonTablePresent) {
		// `phase` is an additive column; guard it so an older compatible
		// database still reports daemon errors instead of failing the whole
		// query into the catch below.
		const phaseExpression = columnExists(db, "sync_daemon_state", "phase")
			? "CASE WHEN phase IN ('needs_attention', 'space_copy_incomplete') THEN 1 ELSE 0 END"
			: "0";
		try {
			const row = db
				.prepare(
					`SELECT
						CASE WHEN last_error_at IS NOT NULL
							AND (last_ok_at IS NULL OR last_error_at > last_ok_at) THEN 1 ELSE 0 END AS daemon_error,
						last_error_at,
						${phaseExpression} AS needs_attention
					 FROM sync_daemon_state WHERE id = 1`,
				)
				.get() as
				| { daemon_error?: unknown; needs_attention?: unknown; last_error_at?: unknown }
				| undefined;
			daemonError = Number(row?.daemon_error ?? 0) === 1;
			needsAttention = Number(row?.needs_attention ?? 0) === 1;
			daemonErrorAt = daemonError ? timestamp(row?.last_error_at) : null;
		} catch {
			// Optional or older table shape: leave the bounded summary unknown/empty.
		}
	}

	const unapplied = collectUnapplied(db);
	const waiting = collectWaiting(db);
	return {
		...(unapplied ? { unapplied } : {}),
		...(waiting ? { waiting } : {}),
		// One snapshot, so that a lift meanwhile can't make a group both refuse and accept this device.
		...inOneSnapshot(db, () => ({
			...collectRefusedGroups(db, config),
			...collectRestoredGroups(db),
		})),
		...authorTriggerState(db),
		available: daemonTablePresent && peersTablePresent,
		daemon_error: daemonError,
		needs_attention: needsAttention,
		peer_errors:
			aggregateCount(
				db,
				"sync_peers",
				"SELECT COUNT(*) AS count FROM sync_peers WHERE last_error IS NOT NULL AND TRIM(last_error) != ''",
			) ?? 0,
		...collectRefusingPeers(db),
		daemon_error_at: daemonErrorAt,
		latest_peer_sync_at: peersTablePresent
			? latestTimestamp(db, "SELECT MAX(last_sync_at) AS at FROM sync_peers")
			: null,
		device_questions: deviceQuestions(db),
	};
}

function deviceQuestions(db: Database): Record<DeviceQuestionKind, number> {
	try {
		return countDeviceQuestions(db);
	} catch {
		return { approve_key: 0, confirm_own_device: 0 };
	}
}

function timestamp(value: unknown): string | null {
	return typeof value === "string" && value.trim() !== "" ? value : null;
}

/** One timestamp from an aggregate query, or null when the query fails or finds none. */
function latestTimestamp(db: Database, sql: string, params: unknown[] = []): string | null {
	try {
		const row = db.prepare(sql).get(...params) as { at?: unknown } | undefined;
		return timestamp(row?.at);
	} catch {
		return null;
	}
}

/** This device's ID and signing key, resolved without opening the store. */
function thisDevice(db: Database) {
	const enrolled = tableExists(db, "sync_device")
		? (db.prepare("SELECT device_id FROM sync_device LIMIT 1").pluck().get() as string)
		: undefined;
	const deviceId = process.env.CODEMEM_DEVICE_ID?.trim() || enrolled || "local";
	const keysDir = process.env.CODEMEM_KEYS_DIR?.trim() || undefined;
	const loadPublicKey = () => loadRuntimeSigningPublicKey(db, { deviceId, keysDir });
	return { deviceId, loadPublicKey };
}

/** The Spaces this device may see now. */
function visibleSpaces(db: Database): string[] {
	const { deviceId, loadPublicKey } = thisDevice(db);
	return resolveVisibleScopeIds(db, deviceId, {
		loadExpectedPublicKey: () => loadPublicKey() ?? undefined,
	});
}

/** The groups that refuse this device. Without a stored refusal the key isn't loaded. */
function collectRefusedGroups(db: Database, config: CoordinatorSyncConfig) {
	try {
		const { deviceId, loadPublicKey } = thisDevice(db);
		if (!hasSpaceReadDenials(db, deviceId)) return {};
		const groups = refusedGroups(db, { deviceId, publicKey: loadPublicKey() }, config);
		return groups.length > 0 ? { refused_groups: groups } : {};
	} catch {
		return {};
	}
}

/** A store that isn't upgraded yet lacks the column that this reads. */
function collectRestoredGroups(db: Database) {
	try {
		const groups = groupsNotSyncedSinceRestored(db);
		return groups.length > 0 ? { restored_groups: groups } : {};
	} catch {
		return {};
	}
}

/** Reads the record as this device reads memories. Undefined when there is nothing to say. */
function collectUnapplied(db: Database): UnappliedReport | undefined {
	if (!tableExists(db, "unapplied_changes")) return undefined;
	try {
		const report = readUnappliedChanges(db, { visibleScopeIds: () => visibleSpaces(db) });
		const said = isIncomplete(report) || report.devices.length || report.earlier.length;
		return said ? report : undefined;
	} catch {
		return undefined;
	}
}

/** The same for changes that wait. */
function collectWaiting(db: Database): WaitingReport | undefined {
	if (!tableExists(db, "exchange_waiting")) return undefined;
	try {
		const report = readWaitingChanges(db, {
			visibleScopeIds: () => visibleSpaces(db),
			deviceId: thisDevice(db).deviceId,
		});
		return isWaiting(report) ? report : undefined;
	} catch {
		return undefined;
	}
}

function collectMaintenance(db: Database): OperationalStatusSnapshot["maintenance"] {
	if (!tableExists(db, "maintenance_jobs")) {
		return { state: "unknown", running: 0, failed: 0 };
	}
	try {
		const row = db
			.prepare(
				`SELECT
					SUM(CASE WHEN status IN ('pending', 'running') THEN 1 ELSE 0 END) AS running,
					SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed
				 FROM maintenance_jobs
				 WHERE kind <> ?`,
			)
			.get(VECTOR_MODEL_MIGRATION_JOB) as { running?: unknown; failed?: unknown } | undefined;
		const running = count({ count: row?.running });
		const failed = count({ count: row?.failed });
		return { state: failed > 0 ? "failed" : running > 0 ? "running" : "idle", running, failed };
	} catch {
		return { state: "unknown", running: 0, failed: 0 };
	}
}

function semanticStateFromJob(
	status: string | null,
	vectorTablePresent: boolean,
): OperationalSemanticState {
	if (status === "failed") return "failed";
	if (status === "pending" || status === "running") return "pending";
	if (!vectorTablePresent) return "degraded";
	return "healthy";
}

function collectSemanticIndex(
	db: Database,
	embeddingDisabled: boolean,
): OperationalStatusSnapshot["semantic_index"] {
	const vectorTablePresent = vectorStoreExists(db);
	// Disabled embeddings also stop the catch-up runner, so a queued job would
	// otherwise read as pending forever.
	if (embeddingDisabled) {
		return { state: "disabled", vector_table_present: vectorTablePresent };
	}
	if (!tableExists(db, "maintenance_jobs")) {
		return {
			state: vectorTablePresent ? "unknown" : "degraded",
			vector_table_present: vectorTablePresent,
		};
	}
	try {
		const row = db
			.prepare("SELECT status FROM maintenance_jobs WHERE kind = ?")
			.get(VECTOR_MODEL_MIGRATION_JOB) as { status?: unknown } | undefined;
		const status = typeof row?.status === "string" ? row.status : null;
		return {
			state: semanticStateFromJob(status, vectorTablePresent),
			vector_table_present: vectorTablePresent,
		};
	} catch {
		return { state: "unknown", vector_table_present: vectorTablePresent };
	}
}

function collectRawEvents(
	db: Database,
	recentFailureCutoff?: string,
): OperationalStatusSnapshot["raw_events"] {
	const sessionsTablePresent = tableExists(db, "raw_event_sessions");
	const eventsTablePresent = tableExists(db, "raw_events");
	const batchesTablePresent = tableExists(db, "raw_event_flush_batches");
	let pending = 0;
	if (sessionsTablePresent && eventsTablePresent) {
		try {
			pending = count(
				db
					.prepare(
						`SELECT COALESCE(SUM(max_seq - last_flushed_event_seq), 0) AS count
						 FROM (
							SELECT s.last_flushed_event_seq,
								(SELECT MAX(e.event_seq)
								 FROM raw_events e
								 WHERE e.source = s.source AND e.stream_id = s.stream_id) AS max_seq
							FROM raw_event_sessions s
						 )
						 WHERE max_seq > last_flushed_event_seq`,
					)
					.get() as { count?: unknown } | undefined,
			);
		} catch {
			pending = 0;
		}
	}
	const available = sessionsTablePresent && eventsTablePresent && batchesTablePresent;
	return {
		available,
		pending,
		withheld_sessions: available ? withheldSessionReport(localSessionReader(db)) : [],
		failed_batches:
			aggregateCount(
				db,
				"raw_event_flush_batches",
				recentFailureCutoff
					? "SELECT COUNT(*) AS count FROM raw_event_flush_batches WHERE status = 'gave_up' AND updated_at >= ?"
					: "SELECT COUNT(*) AS count FROM raw_event_flush_batches WHERE status = 'gave_up'",
				recentFailureCutoff ? [recentFailureCutoff] : [],
			) ?? 0,
	};
}

function collectObserver(
	db: Database,
	recentFailureCutoff?: string,
): OperationalStatusSnapshot["observer"] {
	const available =
		tableExists(db, "raw_event_flush_batches") &&
		columnExists(db, "raw_event_flush_batches", "observer_error_code");
	if (!available) {
		return { available: false, failed_batches: 0, backoff_batches: 0, recent_failed_batches: 0 };
	}
	return {
		available,
		failed_batches:
			aggregateCount(
				db,
				"raw_event_flush_batches",
				recentFailureCutoff
					? `SELECT COUNT(*) AS count FROM raw_event_flush_batches
				 WHERE status = 'gave_up' AND updated_at >= ?
				   AND observer_error_code IS NOT NULL
				   AND TRIM(observer_error_code) != ''`
					: `SELECT COUNT(*) AS count FROM raw_event_flush_batches
				 WHERE status = 'gave_up'
				   AND observer_error_code IS NOT NULL
				   AND TRIM(observer_error_code) != ''`,
				recentFailureCutoff ? [recentFailureCutoff] : [],
			) ?? 0,
		backoff_batches:
			aggregateCount(
				db,
				"raw_event_flush_batches",
				`SELECT COUNT(*) AS count FROM raw_event_flush_batches
				 WHERE status IN ('error', 'failed')
				   AND observer_error_code IS NOT NULL
				   AND TRIM(observer_error_code) != ''`,
			) ?? 0,
		recent_failed_batches:
			aggregateCount(
				db,
				"raw_event_flush_batches",
				`SELECT COUNT(*) AS count FROM raw_event_flush_batches
				 WHERE status IN ('error', 'failed')
				   AND observer_error_code IS NOT NULL
				   AND TRIM(observer_error_code) != ''${recentFailureCutoff ? " AND updated_at >= ?" : ""}`,
				recentFailureCutoff ? [recentFailureCutoff] : [],
			) ?? 0,
		latest_recent_failure_at: latestTimestamp(
			db,
			`SELECT MAX(updated_at) AS at FROM raw_event_flush_batches
			 WHERE status IN ('error', 'failed')
			   AND observer_error_code IS NOT NULL
			   AND TRIM(observer_error_code) != ''${recentFailureCutoff ? " AND updated_at >= ?" : ""}`,
			recentFailureCutoff ? [recentFailureCutoff] : [],
		),
	};
}

/** Collect bounded operational aggregates from an already-open database without writing schema. */
export function collectOperationalStatus(
	db: Database,
	options: {
		embeddingDisabled?: boolean;
		recentFailureCutoff?: string;
		/** Tells which refused groups the settings still name. Read from the settings by default. */
		coordinator?: CoordinatorSyncConfig;
	} = {},
): OperationalStatusSnapshot {
	return {
		sync: collectSync(db, options.coordinator ?? readCoordinatorSyncConfig()),
		maintenance: collectMaintenance(db),
		semantic_index: collectSemanticIndex(db, options.embeddingDisabled === true),
		raw_events: collectRawEvents(db, options.recentFailureCutoff),
		observer: collectObserver(db, options.recentFailureCutoff),
	};
}
