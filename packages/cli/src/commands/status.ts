import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
	authorTriggerWarning,
	collectOperationalStatus,
	connectReadOnly,
	isEmbeddingDisabled,
	isIncomplete,
	type OperationalStatusSnapshot,
	outdatedPeerMessage,
	type RefusedAccessReport,
	type RefusedGroup,
	readCodememConfigFile,
	readCodememConfigFileAtPath,
	readCoordinatorSyncConfig,
	readRefusedAccessReport,
	readViewerPidFile,
	refusedAccessSummary,
	resolveDbPath,
	SENT_PERSON_TRIGGER,
	type UnappliedReport,
	unappliedLines,
	VERSION,
	type WaitingReport,
	type WithheldSessions,
	waitingLines,
} from "@codemem/core";
import { Command } from "commander";
import { helpStyle } from "../help-style.js";
import {
	addConfigOption,
	addDbOption,
	addJsonOption,
	type ConfigOpts,
	type DbOpts,
	type JsonOpts,
	resolveDbOpt,
} from "../shared-options.js";
import {
	observeViewerRuntime,
	parseViewerPidRecord,
	type ViewerRuntimeObservation,
} from "../viewer-runtime.js";
import {
	refusedGroupLines,
	restoredGroupLines,
	withheldSessionLines,
} from "./sync-doctor-hidden.js";

export type DatabaseState = "ready" | "missing" | "unavailable" | "unknown";
export type SyncState = "healthy" | "incomplete" | "degraded" | "disabled" | "error" | "unknown";
export type MaintenanceState = "idle" | "running" | "failed" | "unknown";
export type SemanticIndexState =
	| "healthy"
	| "pending"
	| "degraded"
	| "disabled"
	| "failed"
	| "unknown";
export type RawEventsState = "healthy" | "backlogged" | "failing" | "unknown";
export type ObserverState =
	| "healthy"
	| "idle"
	/** Retained for compatibility. The health-only status command does not emit backoff. */
	| "backoff"
	| "degraded"
	| "failed"
	| "unconfigured"
	| "unknown";
export type AttentionSeverity = "warning" | "error";

export interface StatusAttention {
	code: string;
	severity: AttentionSeverity;
	message: string;
}

export interface OperationalStatusReport {
	checked_at: string;
	ok: boolean;
	version: string;
	database: { state: DatabaseState };
	runtime: { viewer: ViewerRuntimeObservation["state"]; pid?: number };
	sync: {
		state: SyncState;
		unapplied?: Omit<UnappliedReport, "entries">;
		waiting?: WaitingReport;
		/** Coordinator groups that refuse this device. Missing without one. */
		refused_groups?: RefusedGroup[];
		/** Places where a device that this one refuses still has access. Missing without one. */
		refused_access?: number;
		restored_groups?: string[];
	};
	maintenance: { state: MaintenanceState };
	semantic_index: { state: SemanticIndexState };
	raw_events: {
		state: RawEventsState;
		pending: number;
		/** Sessions that extraction doesn't send until access to a Space returns. */
		withheld_sessions?: WithheldSessions[];
	};
	observer: { state: ObserverState };
	attention: StatusAttention[];
}

interface StatusOptions extends DbOpts, ConfigOpts, JsonOpts {}

export interface StatusDependencies {
	now: () => Date;
	exists: (path: string) => boolean;
	readText: (path: string) => string | null;
	readConfig: (path?: string) => Record<string, unknown>;
	resolveDbPath: (path?: string) => string;
	connectReadOnly: typeof connectReadOnly;
	collectDatabase: typeof collectOperationalStatus;
	readRefusedAccess: typeof readRefusedAccessReport;
	embeddingDisabled: () => boolean;
	fetch: typeof fetch;
	isProcessRunning: (pid: number) => boolean | null;
	env: NodeJS.ProcessEnv;
	writeStdout: (text: string) => void;
	writeStderr: (text: string) => void;
	setExitCode: (code: number) => void;
}

const MAX_ATTENTION = 20;
const DEFAULT_VIEWER_PORT = 38_888;
const RECENT_FAILURE_WINDOW_MS = 24 * 60 * 60 * 1000;
const OBSERVER_IDENTITY_KEYS = [
	"observer_provider",
	"observer_model",
	"observer_runtime",
	"observer_base_url",
	"observer_simple_provider",
	"observer_simple_model",
	"observer_rich_provider",
	"observer_rich_model",
] as const;

const defaultDependencies: StatusDependencies = {
	now: () => new Date(),
	exists: existsSync,
	readText: (path) => {
		try {
			return readFileSync(path, "utf8");
		} catch {
			return null;
		}
	},
	readConfig: (path) => (path ? readCodememConfigFileAtPath(path) : readCodememConfigFile()),
	resolveDbPath,
	connectReadOnly,
	collectDatabase: collectOperationalStatus,
	readRefusedAccess: readRefusedAccessReport,
	embeddingDisabled: isEmbeddingDisabled,
	fetch,
	isProcessRunning: (pid) => {
		try {
			process.kill(pid, 0);
			return true;
		} catch (error) {
			if (
				typeof error === "object" &&
				error !== null &&
				"code" in error &&
				error.code === "EPERM"
			) {
				return null;
			}
			return false;
		}
	},
	env: process.env,
	writeStdout: (text) => console.log(text),
	writeStderr: (text) => console.error(text),
	setExitCode: (code) => {
		process.exitCode = code;
	},
};

function boolValue(value: unknown): boolean | null {
	if (typeof value === "boolean") return value;
	if (typeof value !== "string") return null;
	const normalized = value.trim().toLowerCase();
	if (["1", "true", "yes", "on"].includes(normalized)) return true;
	if (["0", "false", "no", "off"].includes(normalized)) return false;
	return null;
}

function syncEnabled(config: Record<string, unknown>, env: NodeJS.ProcessEnv): boolean {
	return boolValue(env.CODEMEM_SYNC_ENABLED) ?? boolValue(config.sync_enabled) ?? false;
}

function observerConfigured(config: Record<string, unknown>, env: NodeJS.ProcessEnv): boolean {
	const fileConfigured = OBSERVER_IDENTITY_KEYS.some((key) => {
		const value = config[key];
		return typeof value === "string" && value.trim() !== "";
	});
	const envConfigured = OBSERVER_IDENTITY_KEYS.some((key) => {
		const value = env[`CODEMEM_${key.toUpperCase()}`];
		return typeof value === "string" && value.trim() !== "";
	});
	return fileConfigured || envConfigured;
}

function viewerDefaultTarget(env: NodeJS.ProcessEnv): { host: string; port: number } {
	const host = env.CODEMEM_VIEWER_HOST?.trim() || "127.0.0.1";
	const parsedPort = Number.parseInt(env.CODEMEM_VIEWER_PORT ?? "", 10);
	return {
		host,
		port:
			Number.isFinite(parsedPort) && parsedPort > 0 && parsedPort <= 65_535
				? parsedPort
				: DEFAULT_VIEWER_PORT,
	};
}

export function boundAttention(items: StatusAttention[]): StatusAttention[] {
	return items.slice(0, MAX_ATTENTION).map((item) => ({
		code: item.code.replace(/[^a-z0-9_]/gi, "_").slice(0, 64),
		severity: item.severity,
		message: item.message.slice(0, 500),
	}));
}

/** How long before `checkedAt` an ISO time was, such as "3h"; null when unparseable. */
function ageBefore(iso: string | null | undefined, checkedAt: Date): string | null {
	const parsed = Date.parse(iso ?? "");
	if (!Number.isFinite(parsed)) return null;
	const seconds = Math.max(0, Math.round((checkedAt.getTime() - parsed) / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.round(seconds / 60);
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.round(minutes / 60);
	if (hours < 48) return `${hours}h`;
	return `${Math.round(hours / 24)}d`;
}

function plural(count: number, singular: string, pluralForm: string): string {
	return `${count} ${count === 1 ? singular : pluralForm}`;
}

/**
 * A daemon error is a sync error only while no peer has synced since. When peers
 * sync after it, the error came from other daemon work, such as coordinator
 * maintenance, and syncing itself works.
 */
function peersSyncedSinceDaemonError(sync: OperationalStatusSnapshot["sync"]): boolean {
	const errorAt = Date.parse(sync.daemon_error_at ?? "");
	const syncedAt = Date.parse(sync.latest_peer_sync_at ?? "");
	return Number.isFinite(errorAt) && Number.isFinite(syncedAt) && syncedAt > errorAt;
}

function projectDaemonError(
	sync: OperationalStatusSnapshot["sync"],
	checkedAt: Date,
	attention: StatusAttention[],
): SyncState {
	const age = ageBefore(sync.daemon_error_at, checkedAt);
	const when = age ? ` ${age} ago` : "";
	if (!sync.needs_attention && peersSyncedSinceDaemonError(sync)) {
		const syncedAge = ageBefore(sync.latest_peer_sync_at, checkedAt);
		attention.push({
			code: "sync_daemon_warning",
			severity: "warning",
			message: `The sync daemon reported a problem${when}, but peers have synced since (last ${syncedAge} ago); run \`codemem sync doctor\``,
		});
		return "degraded";
	}
	attention.push({
		code: "sync_daemon_error",
		severity: "error",
		message: sync.needs_attention
			? "Sync requires attention; run `codemem sync doctor`"
			: `Sync has not succeeded since an error${when}; run \`codemem sync doctor\``,
	});
	return "error";
}

/** Asks for what only a person can answer about paired devices. It doesn't change the sync state. */
function addDeviceQuestions(
	open: OperationalStatusSnapshot["sync"]["device_questions"],
	attention: StatusAttention[],
): void {
	if (!open) return;
	if (open.approve_key > 0)
		attention.push({
			code: "device_key_changed",
			severity: "warning",
			message: `${plural(open.approve_key, "paired device has", "paired devices have")} another key than before; run \`codemem sync peers approve-key\``,
		});
	if (open.confirm_own_device > 0)
		attention.push({
			code: "own_device_unconfirmed",
			severity: "warning",
			message: `${plural(open.confirm_own_device, "of your devices waits", "of your devices wait")} for your confirmation; run \`codemem sync peers confirm\``,
		});
}

function projectSync(
	enabled: boolean,
	snapshot: OperationalStatusSnapshot | null,
	checkedAt: Date,
	attention: StatusAttention[],
): SyncState {
	if (!enabled) return "disabled";
	if (!snapshot) return "unknown";
	const state = projectPeerSync(snapshot, checkedAt, attention);
	addDeviceQuestions(snapshot.sync.device_questions, attention);
	return state;
}

function projectPeerSync(
	snapshot: OperationalStatusSnapshot,
	checkedAt: Date,
	attention: StatusAttention[],
): SyncState {
	if (snapshot.sync.daemon_error || snapshot.sync.needs_attention) {
		return projectDaemonError(snapshot.sync, checkedAt, attention);
	}
	if (snapshot.sync.peer_errors > 0) {
		// A peer that is offline or failing is a warning; the daemon error above
		// covers sync that is failing as a whole.
		attention.push({
			code: "sync_degraded",
			severity: "warning",
			message: `${plural(snapshot.sync.peer_errors, "peer", "peers")} failed the last sync attempt; run \`codemem sync peers\` or \`codemem sync doctor\``,
		});
		return "degraded";
	}
	if (!snapshot.sync.available) return "unknown";
	return "healthy";
}

/** Sync, and the groups that refuse this device. Those matter for sharing also while sync is off. */
function projectSyncReport(
	enabled: boolean,
	snapshot: OperationalStatusSnapshot | null,
	checkedAt: Date,
	attention: StatusAttention[],
): OperationalStatusReport["sync"] {
	const sync = projectSyncState(enabled, snapshot, checkedAt, attention);
	const { refused_groups, restored_groups } = snapshot?.sync ?? {};
	const outdated = enabled ? (snapshot?.sync.outdated_peers ?? []) : [];
	for (const label of outdated)
		attention.push({
			code: "peer_outdated",
			severity: "warning",
			message: outdatedPeerMessage(label),
		});
	for (const message of (enabled && snapshot?.sync.mismatched_peers) || [])
		attention.push({ code: "peer_syncs_differently", severity: "warning", message });
	for (const message of refusedGroupLines(refused_groups ?? []))
		attention.push({ code: "group_refuses_device", severity: "warning", message });
	for (const message of restoredGroupLines(restored_groups ?? []))
		attention.push({ code: "group_access_restored", severity: "warning", message });
	return {
		...sync,
		...(refused_groups && { refused_groups }),
		...(restored_groups && { restored_groups }),
	};
}

/** A sync that otherwise works is incomplete while changes from a paired device are missing. */
function projectSyncState(
	enabled: boolean,
	snapshot: OperationalStatusSnapshot | null,
	checkedAt: Date,
	attention: StatusAttention[],
): OperationalStatusReport["sync"] {
	const state = projectSync(enabled, snapshot, checkedAt, attention);
	const { unapplied: report, waiting } = snapshot?.sync ?? {};
	const notApplied = report !== undefined && isIncomplete(report);
	if (notApplied)
		attention.push({
			code: "sync_unapplied",
			severity: "warning",
			message: "Changes from paired devices were not applied; run `codemem sync unapplied`",
		});
	if (waiting)
		attention.push({
			code: "sync_waiting",
			severity: "warning",
			message: "Changes from paired devices are waiting; run `codemem sync unapplied`",
		});
	return {
		state: state === "healthy" && (notApplied || waiting) ? "incomplete" : state,
		...(report && { unapplied: withoutEntries(report) }),
		...(waiting && { waiting }),
	};
}

const withoutEntries = ({ entries: _, ...counts }: UnappliedReport) => counts;

/** What the snapshot says is missing, as far as the advice depends on it. */
function missingAuthorParts(sync: OperationalStatusSnapshot["sync"]): string[] {
	const lost: string[] = [];
	if (sync.database_accepted_keys_missing) lost.push("memory_author_keys");
	if (sync.database_sent_persons_missing) lost.push("sent_memory_persons");
	if (lost.length > 0) return lost;
	const statements = sync.database_statement_records_missing ? ["memory_writer_statements"] : [];
	if (sync.database_only_statement_records_missing) return statements;
	if (sync.database_only_sent_person_trigger_missing) return [...statements, SENT_PERSON_TRIGGER];
	return [...statements, "own_device_grants"];
}

function addTriggerAttention(
	snapshot: OperationalStatusSnapshot | null,
	dbPath: string,
	attention: StatusAttention[],
): void {
	if (!snapshot?.sync.database_trigger_missing) return;
	const message = authorTriggerWarning(missingAuthorParts(snapshot.sync), resolve(dbPath));
	attention.push({ code: "database_trigger_missing", severity: "warning", message });
}

function addDatabaseAttention(state: DatabaseState, attention: StatusAttention[]): void {
	if (state === "missing") {
		attention.push({
			code: "database_missing",
			severity: "error",
			message: "Database does not exist",
		});
	} else if (state === "unavailable") {
		attention.push({
			code: "database_unavailable",
			severity: "error",
			message: "Database could not be read",
		});
	}
}

function addRuntimeAttention(
	runtime: ViewerRuntimeObservation,
	attention: StatusAttention[],
): void {
	if (runtime.state === "stopped") {
		attention.push({
			code: "viewer_stopped",
			severity: "warning",
			message: "Service is stopped; run `codemem service start` if needed",
		});
		return;
	}
	if (runtime.state === "unreachable") {
		attention.push({
			code: "viewer_unreachable",
			severity: "warning",
			message: "Viewer did not answer its local health check",
		});
		return;
	}
	if (runtime.attention_code) {
		const messages: Record<NonNullable<ViewerRuntimeObservation["attention_code"]>, string> = {
			viewer_pid_malformed: "Viewer PID record is malformed",
			viewer_non_loopback: "Viewer PID record is not loopback; no request was made",
			viewer_not_ready: "Viewer is running but its database is not ready",
			viewer_unexpected_response: "Viewer returned an unexpected local health response",
			viewer_wrong_service: "Local health endpoint did not identify codemem viewer",
		};
		attention.push({
			code: runtime.attention_code,
			severity: "warning",
			message: messages[runtime.attention_code],
		});
	}
}

function withheldField({ raw_events }: OperationalStatusSnapshot) {
	const withheld = raw_events.withheld_sessions ?? [];
	return withheld.length > 0 ? { withheld_sessions: withheld } : {};
}

function projectDatabaseSubsystems(
	snapshot: OperationalStatusSnapshot | null,
	configuredObserver: boolean,
	checkedAt: Date,
	attention: StatusAttention[],
): Pick<OperationalStatusReport, "maintenance" | "semantic_index" | "raw_events" | "observer"> {
	if (!snapshot) {
		return {
			maintenance: { state: "unknown" },
			semantic_index: { state: "unknown" },
			raw_events: { state: "unknown", pending: 0 },
			observer: { state: configuredObserver ? "unknown" : "unconfigured" },
		};
	}
	if (snapshot.maintenance.state === "failed") {
		attention.push({
			code: "maintenance_failed",
			severity: "error",
			message: "Maintenance has failed jobs; run `codemem maintenance status`",
		});
	} else if (snapshot.maintenance.state === "running") {
		attention.push({
			code: "maintenance_running",
			severity: "warning",
			message: "Maintenance work is in progress",
		});
	}
	if (snapshot.semantic_index.state === "failed") {
		attention.push({
			code: "semantic_index_failed",
			severity: "error",
			message: "Semantic index maintenance failed; run `codemem maintenance status`",
		});
	} else if (snapshot.semantic_index.state === "pending") {
		attention.push({
			code: "semantic_index_pending",
			severity: "warning",
			message: "Semantic index maintenance is pending",
		});
	} else if (snapshot.semantic_index.state === "degraded") {
		attention.push({
			code: "semantic_index_degraded",
			severity: "warning",
			message: "Semantic search is unavailable; keyword search remains available",
		});
	}

	const pending = Math.max(0, Math.trunc(snapshot.raw_events.pending));
	let rawState: RawEventsState = snapshot.raw_events.available ? "healthy" : "unknown";
	if (snapshot.raw_events.failed_batches > 0) {
		rawState = "failing";
		attention.push({
			code: "raw_events_failing",
			severity: "error",
			message: "Event retries failed recently. Run `codemem diagnostics capture check`",
		});
	} else if (pending > 0) {
		rawState = "backlogged";
		attention.push({
			code: "raw_events_backlogged",
			severity: "warning",
			message: `${pending} captured events pending. Run \`codemem diagnostics capture status\``,
		});
	}

	let observerState: ObserverState = "unconfigured";
	if (configuredObserver) observerState = snapshot.observer.available ? "idle" : "unknown";
	if (configuredObserver && snapshot.observer.failed_batches > 0) {
		observerState = "failed";
		attention.push({
			code: "observer_failed",
			severity: "error",
			message: "Observer exhausted retries recently. Run `codemem diagnostics capture check`",
		});
	} else if (configuredObserver && snapshot.observer.recent_failed_batches > 0) {
		observerState = "degraded";
		attention.push({
			code: "observer_recent_failures",
			severity: "warning",
			message: recentObserverFailureMessage(snapshot.observer, checkedAt),
		});
	}
	return {
		maintenance: { state: snapshot.maintenance.state },
		semantic_index: { state: snapshot.semantic_index.state },
		raw_events: { state: rawState, pending, ...withheldField(snapshot) },
		observer: { state: observerState },
	};
}

/** "Recently" is the last 24 hours; the message says how many failed and how long ago. */
function recentObserverFailureMessage(
	observer: OperationalStatusSnapshot["observer"],
	checkedAt: Date,
): string {
	const failed = plural(observer.recent_failed_batches, "observer batch", "observer batches");
	const age = ageBefore(observer.latest_recent_failure_at, checkedAt);
	const latest = age ? `, most recently ${age} ago` : "";
	return `${failed} failed in the last 24 hours${latest}. Run \`codemem diagnostics capture status\``;
}

function recentFailureCutoff(checkedAt: Date): string {
	return new Date(checkedAt.getTime() - RECENT_FAILURE_WINDOW_MS).toISOString();
}

/** Says what an admin has to end by hand, and returns the count for the report. */
function addRefusedAccessAttention(
	report: RefusedAccessReport | null,
	now: Date,
	attention: StatusAttention[],
): { refused_access?: number } {
	const summary = report && refusedAccessSummary(report, now);
	if (!report || !summary) return {};
	attention.push({
		code: "refused_access_in_adopted_group",
		severity: "warning",
		message: `${summary} Run \`codemem sync doctor\` to check now.`,
	});
	if (report.state !== "checked" || report.entries.length === 0) return {};
	return { refused_access: report.entries.length };
}

interface StatusDatabaseRead {
	databaseState: DatabaseState;
	snapshot: OperationalStatusSnapshot | null;
	refusedAccess: RefusedAccessReport | null;
}

/** It reads what was last found and asks the coordinator nothing. Null when it can't be read. */
function lastRefusedAccess(
	deps: StatusDependencies,
	source: Parameters<typeof readRefusedAccessReport>[0],
): RefusedAccessReport | null {
	try {
		return deps.readRefusedAccess(source);
	} catch {
		return null;
	}
}

function readStatusDatabase(
	deps: StatusDependencies,
	input: { dbPath: string; config: Record<string, unknown>; checkedAt: Date; json: boolean },
): StatusDatabaseRead {
	const { dbPath, config, checkedAt } = input;
	const unread = { snapshot: null, refusedAccess: null };
	if (!deps.exists(dbPath)) return { databaseState: "missing", ...unread };
	let db: ReturnType<typeof connectReadOnly>;
	try {
		db = deps.connectReadOnly(dbPath, { warn: input.json ? () => {} : deps.writeStderr });
	} catch {
		return { databaseState: "unavailable", ...unread };
	}
	try {
		const snapshot = deps.collectDatabase(db, {
			embeddingDisabled: deps.embeddingDisabled(),
			recentFailureCutoff: recentFailureCutoff(checkedAt),
			coordinator: readCoordinatorSyncConfig(config),
		});
		const refusedAccess = lastRefusedAccess(deps, { db, dbPath, config, now: checkedAt });
		return { databaseState: "ready", snapshot, refusedAccess };
	} finally {
		db.close();
	}
}

export async function collectStatusReport(
	opts: StatusOptions,
	deps: StatusDependencies = defaultDependencies,
): Promise<OperationalStatusReport> {
	const checkedAt = deps.now();
	const config = deps.readConfig(opts.config);
	const dbPath = deps.resolveDbPath(resolveDbOpt(opts));
	const read = readStatusDatabase(deps, { dbPath, config, checkedAt, json: Boolean(opts.json) });
	const { databaseState, snapshot, refusedAccess } = read;

	// The current location, then where a Viewer from an earlier release wrote it.
	const parsedPid = parseViewerPidRecord(
		readViewerPidFile(dbPath, (path) => (deps.exists(path) ? deps.readText(path) : null)),
	);
	const runtime = await observeViewerRuntime(
		parsedPid,
		{
			fetch: deps.fetch,
			isProcessRunning: deps.isProcessRunning,
		},
		viewerDefaultTarget(deps.env),
	);
	const attention: StatusAttention[] = [];
	addDatabaseAttention(databaseState, attention);
	addRuntimeAttention(runtime, attention);
	const sync = projectSyncReport(syncEnabled(config, deps.env), snapshot, checkedAt, attention);
	addTriggerAttention(snapshot, dbPath, attention);
	const subsystems = projectDatabaseSubsystems(
		snapshot,
		observerConfigured(config, deps.env),
		checkedAt,
		attention,
	);
	const refused = addRefusedAccessAttention(refusedAccess, checkedAt, attention);
	const ok = !attention.some((item) => item.severity === "error");
	return {
		checked_at: checkedAt.toISOString(),
		ok,
		version: VERSION,
		database: { state: databaseState },
		runtime: runtime.pid ? { viewer: runtime.state, pid: runtime.pid } : { viewer: runtime.state },
		sync: { ...sync, ...refused },
		...subsystems,
		attention: boundAttention(attention),
	};
}

export function renderStatusReport(report: OperationalStatusReport): string {
	const lines = [
		`codemem service status ${report.ok ? "OK" : "ATTENTION"}`,
		`Database:       ${report.database.state}`,
		`Service:        ${report.runtime.viewer}${report.runtime.pid ? ` (pid ${report.runtime.pid})` : ""}`,
		`Sync:           ${report.sync.state}`,
		...(report.sync.unapplied
			? unappliedLines(report.sync.unapplied).map((line) => `  ${line}`)
			: []),
		...(report.sync.waiting ? waitingLines(report.sync.waiting).map((line) => `  ${line}`) : []),
		`Maintenance:    ${report.maintenance.state}`,
		`Semantic index: ${report.semantic_index.state}`,
		`Raw events:     ${report.raw_events.state}${
			report.raw_events.pending > 0 ? ` (${report.raw_events.pending} pending)` : ""
		}`,
		...withheldSessionLines(report.raw_events.withheld_sessions ?? []).map((line) => `  ${line}`),
		`Observer:       ${report.observer.state}`,
	];
	if (report.attention.length > 0) {
		lines.push(
			"Attention:",
			...report.attention.map((item) => `- ${item.severity}: ${item.message}`),
		);
	}
	return lines.join("\n");
}

export function createStatusCommand(overrides: Partial<StatusDependencies> = {}): Command {
	const deps: StatusDependencies = { ...defaultDependencies, ...overrides };
	const command = new Command("status")
		.configureHelp(helpStyle)
		.description("Show service health")
		.allowUnknownOption(true)
		.allowExcessArguments(true);
	addDbOption(command);
	addConfigOption(command);
	addJsonOption(command);
	return command.action(async (opts: StatusOptions, actionCommand: Command) => {
		if (actionCommand.args.length > 0) {
			const message = "status accepts only documented options and no positional arguments";
			if (opts.json) deps.writeStdout(JSON.stringify({ error: "usage_error", message }));
			else deps.writeStderr(message);
			deps.setExitCode(2);
			return;
		}
		try {
			const report = await collectStatusReport(opts, deps);
			deps.writeStdout(opts.json ? JSON.stringify(report) : renderStatusReport(report));
			deps.setExitCode(0);
		} catch {
			const error = { error: "status_failed", message: "Unable to collect operational status" };
			if (opts.json) deps.writeStdout(JSON.stringify(error));
			else deps.writeStderr(error.message);
			deps.setExitCode(1);
		}
	});
}

export const statusCommand = createStatusCommand();
