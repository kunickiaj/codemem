/**
 * Where a memory may travel once a coordinator is configured (ADR 0009 Decisions 4 to 6). A memory
 * goes out in a Space, and is accepted in one, only where its Project's record puts it. Local only
 * (`local-default`) keeps its own rules, and without a coordinator nothing here applies.
 *
 * Freshness: every sync pass starts by refreshing the records (`refreshProjectSpacesForSync`),
 * and a failed refresh records its error, so `projectSpaceCacheConfirmedAt` is non-null only
 * while the latest refresh succeeded. During a pass that latest refresh is the pass's own or a
 * later one, so a non-null confirmation is at least the pass's start. A device answering a peer's
 * request between its own passes sends only while its latest refresh succeeded, and the peer's
 * pass checks what arrives against the records that peer just confirmed. A confirmation also ends
 * three sync intervals after it was made (`confirmedRecently`), so a device whose refreshes stopped
 * running holds its copies instead of sending under records the coordinator may have changed. A pass
 * or a daemon tick that outlasts an interval reads them again (`rereadDueProjectSpaces`).
 */
import {
	type CoordinatorSyncConfig,
	coordinatorEnabled,
	readCoordinatorSyncConfig,
} from "./coordinator-sync-config.js";
import type { Database } from "./db.js";
import { canClaimLocalOrigin, hasUnattributedOrigin } from "./local-origin-claim.js";
import { memoryWrittenHere } from "./memory-copy-provenance.js";
import { deleteMoveCopy } from "./project-move-arrival.js";
import { recordDeletionBeforeRemoval } from "./project-move-deletion-evidence.js";
import {
	type CachedProjectSpace,
	type ProjectSpaceAuthority,
	projectSpaceCacheAttemptedAt,
	projectSpaceCacheConfirmedAt,
	readCachedProjectSpaces,
	readEverRecordedProjects,
	readPendingProjectSpaceRemovals,
} from "./project-space-cache.js";
import { memoryFilingCheck } from "./project-space-filing.js";
import { isReservedSpaceId } from "./reserved-space-ids.js";
import { authorityId } from "./scope-membership-cache.js";
import { LOCAL_DEFAULT_SCOPE_ID } from "./scope-resolution.js";
import { queueVectorBackfillForIncrementalSync } from "./vector-migration.js";

/**
 * Why a memory may not travel in a Space now. `unconfirmed`: the records were not confirmed, so
 * the transfer waits and is retried. `unrecorded`: the records do not put it there.
 */
export type ProjectSpaceRefusal = "unconfirmed" | "unrecorded";

/** The records and confirmation one decision reads, loaded once for a page or a batch. */
export interface ProjectSpaceRules {
	confirmed: boolean;
	/** When the oldest group's records were last confirmed, or null when any group is not. */
	confirmedAt: string | null;
	localDeviceId: string | null;
	/**
	 * The Space the records put this Project in. Null without one, when groups disagree, or when the
	 * record names a Space no coordinator may manage.
	 */
	recordFor(project: string): CachedProjectSpace | null;
	/** Whether some group's record names a Space no coordinator may manage. */
	recordNamesReservedSpace(project: string): boolean;
	/** Whether any group ever recorded this Project, as far as this device read. */
	everRecorded(project: string): boolean;
}

export function configuredAuthorities(config: CoordinatorSyncConfig): ProjectSpaceAuthority[] {
	const coordinatorId = authorityId(config.syncCoordinatorUrl);
	const groups = new Set(config.syncCoordinatorGroups.map((group) => group.trim()));
	return [...groups].filter(Boolean).map((groupId) => ({ coordinatorId, groupId }));
}

/**
 * How many sync intervals a confirmation stays current. Every daemon tick refreshes the records, so
 * a healthy device reconfirms them each interval. Three intervals allow for one or two slow or
 * failed refreshes before the copies are held.
 */
const CONFIRMATION_INTERVALS = 3;
const DEFAULT_SYNC_INTERVAL_S = 120;

/**
 * Whether records confirmed at that time may still decide sends and arrivals. A device whose
 * refreshes keep failing between successful ones, or that answers peers without refreshing, would
 * otherwise keep sending under a record the coordinator has since changed.
 */
export function confirmedRecently(
	confirmedAt: string | null,
	config: Pick<CoordinatorSyncConfig, "syncIntervalS">,
	now: number = Date.now(),
): boolean {
	return withinIntervals(confirmedAt, CONFIRMATION_INTERVALS, { config, now });
}

/** Whether the time is at most this many sync intervals away. */
function withinIntervals(
	time: string | null,
	intervals: number,
	{ config, now }: { config: Pick<CoordinatorSyncConfig, "syncIntervalS">; now: number },
): boolean {
	const at = time ? Date.parse(time) : Number.NaN;
	if (!Number.isFinite(at)) return false;
	const intervalS = config.syncIntervalS > 0 ? config.syncIntervalS : DEFAULT_SYNC_INTERVAL_S;
	// A clock set back also ends the confirmation, so a future stamp can't keep it current.
	return Math.abs(now - at) <= intervals * intervalS * 1000;
}

/**
 * Whether a whole interval went by since some group's records were last read. A read that failed
 * counts too, so a coordinator that can't be reached is asked once an interval.
 */
export function projectSpaceReadIsDue(db: Database, config: CoordinatorSyncConfig): boolean {
	return configuredAuthorities(config).some((authority) => {
		const attemptedAt = projectSpaceCacheAttemptedAt(db, authority);
		return attemptedAt !== null && !withinIntervals(attemptedAt, 1, { config, now: Date.now() });
	});
}

/**
 * The rules with a coordinator configured. Null without one: a Space's content then doesn't go out
 * (`loadSpaceHolds`), and arrivals are not checked against records.
 */
export function loadProjectSpaceRules(
	db: Database,
	config: CoordinatorSyncConfig = readCoordinatorSyncConfig(),
): ProjectSpaceRules | null {
	if (!coordinatorEnabled(config)) return null;
	return readProjectSpaceRules(db, configuredAuthorities(config), config);
}

export function readProjectSpaceRules(
	db: Database,
	authorities: ProjectSpaceAuthority[],
	config: Pick<CoordinatorSyncConfig, "syncIntervalS">,
): ProjectSpaceRules {
	const groups = authorities.map((authority) => readCachedProjectSpaces(db, authority));
	const localDeviceId =
		(db.prepare("SELECT device_id FROM sync_device LIMIT 1").pluck().get() as string | undefined) ??
		null;
	const confirmations = authorities.map((authority) => projectSpaceCacheConfirmedAt(db, authority));
	// One coordinator serves every group, so one unconfirmed group means it was not reached.
	const confirmedAt = confirmations.every((at) => at !== null)
		? ((confirmations as string[]).sort()[0] ?? null)
		: null;
	// Read on first use, because most decisions never ask.
	let everRecorded: ReadonlySet<string> | undefined;
	return {
		// The oldest group decides, and it must be recent enough to stand for the records now.
		confirmed: confirmedAt !== null && confirmedRecently(confirmedAt, config),
		confirmedAt,
		localDeviceId,
		recordFor(project) {
			const found = groups.flatMap((records) => records.get(project) ?? []);
			const [record] = found;
			if (!record || new Set(found.map(({ scopeId }) => scopeId)).size !== 1) return null;
			return isReservedSpaceId(record.scopeId) ? null : record;
		},
		recordNamesReservedSpace(project) {
			return groups.some((records) => isReservedSpaceId(records.get(project)?.scopeId ?? ""));
		},
		everRecorded(project) {
			everRecorded ??= new Set(
				authorities.flatMap((authority) => readEverRecordedProjects(db, authority)),
			);
			return everRecorded.has(project);
		},
	};
}

/** Whether a Space follows the records: every Space but Local only, with a coordinator. */
export function followsProjectRecords(
	rules: ProjectSpaceRules | null,
	scopeId: string | null | undefined,
): rules is ProjectSpaceRules {
	const scope = scopeId?.trim();
	return rules !== null && !!scope && scope !== LOCAL_DEFAULT_SCOPE_ID;
}

interface CopyEvidence {
	memory_project: string | null;
	origin_device_id: string | null;
	session_project: string | null;
	git_remote: string | null;
	metadata_json: string | null;
	memory_metadata_json: string | null;
}

function clean(value: string | null | undefined): string | null {
	const text = value?.trim();
	return text ? text : null;
}

/**
 * This device's own memory must also pass the filing check its capture applies, or for an older
 * memory the check by its session's repository identity.
 */
function ownCopyFiles(rules: ProjectSpaceRules, copy: CopyEvidence, scopeId: string): boolean {
	const evidence = {
		project: clean(copy.session_project) ?? clean(copy.memory_project),
		gitRemote: copy.git_remote,
		metadataJson: copy.metadata_json,
		memoryMetadataJson: copy.memory_metadata_json,
	};
	const record = evidence.project ? rules.recordFor(evidence.project) : null;
	if (record?.scopeId !== scopeId) return false;
	return memoryFilingCheck(record, evidence) === "passes";
}

function readCopyEvidence(db: Database, memoryId: number): CopyEvidence | undefined {
	return db
		.prepare(
			`SELECT m.project AS memory_project, m.origin_device_id, s.project AS session_project,
				s.git_remote, s.metadata_json, m.metadata_json AS memory_metadata_json
			 FROM memory_items m LEFT JOIN sessions s ON s.id = m.session_id WHERE m.id = ?`,
		)
		.get(memoryId) as CopyEvidence | undefined;
}

export type CopyProjects = Pick<CopyEvidence, "memory_project" | "session_project">;

/** Every Project name the copy can be sent under. */
export function copyProjectNames(row: CopyProjects): string[] {
	return [...new Set([clean(row.memory_project), clean(row.session_project)])].filter(
		(name): name is string => name !== null,
	);
}

/**
 * Whether the memory and its session name different Projects, as a Project change up to 0.52.0-rc.5
 * left them. Each name can reach different devices, and nothing here shows which ones were approved,
 * so sync sends the copy's content to none (docs/adr/0011). A missing name is not a conflict.
 */
export function copyProjectsConflict(row: CopyProjects): boolean {
	return copyProjectNames(row).length > 1;
}

/**
 * Whether a copy refused as `unrecorded` only waits for its Project's first record, as one queued
 * before the upgrade that needs records does. Every name the records don't put in the copy's Space
 * must never have been recorded. A Project that was removed, or recorded in another Space, was
 * decided, so its copies don't wait.
 *
 * A Project recorded only in Spaces this device isn't in reads as never recorded. Its copies wait
 * too, unsent, because nothing here tells the two apart.
 */
export function copyAwaitsFirstRecord(
	db: Database,
	rules: ProjectSpaceRules | null,
	copy: { memoryId: number; scopeId: string | null },
): boolean {
	if (!followsProjectRecords(rules, copy.scopeId) || !rules.confirmed) return false;
	const row = readCopyEvidence(db, copy.memoryId);
	if (!row) return false;
	const scopeId = copy.scopeId?.trim();
	const missing = copyProjectNames(row).filter(
		(name) => rules.recordFor(name)?.scopeId !== scopeId,
	);
	return missing.length > 0 && !missing.some((name) => rules.everRecorded(name));
}

/**
 * A Project name of the copy that the confirmed records don't put in its Space, or null when they put
 * every name there.
 */
export function projectOutsideSpace(
	db: Database,
	rules: ProjectSpaceRules | null,
	copy: { memoryId: number; scopeId: string | null },
): string | null {
	if (!followsProjectRecords(rules, copy.scopeId) || !rules.confirmed) return null;
	const row = readCopyEvidence(db, copy.memoryId);
	if (!row) return null;
	const scopeId = copy.scopeId?.trim();
	return copyProjectNames(row).find((name) => rules.recordFor(name)?.scopeId !== scopeId) ?? null;
}

/**
 * Why a stored copy may not go out in its Space, or null when it may. Every Project name the copy
 * can be sent under must be recorded in that Space.
 */
export function copySendRefusal(
	db: Database,
	rules: ProjectSpaceRules | null,
	copy: { memoryId: number; scopeId: string | null },
): ProjectSpaceRefusal | null {
	if (!followsProjectRecords(rules, copy.scopeId)) return null;
	if (!rules.confirmed) return "unconfirmed";
	const row = readCopyEvidence(db, copy.memoryId);
	if (!row) return "unrecorded";
	const names = copyProjectNames(row);
	const scopeId = copy.scopeId?.trim() ?? "";
	if (!names.length || names.some((name) => rules.recordFor(name)?.scopeId !== scopeId))
		return "unrecorded";
	if (isOwnCopy(db, rules, copy.memoryId, row.origin_device_id))
		return ownCopyFiles(rules, row, scopeId) ? null : "unrecorded";
	return null;
}

/**
 * Whether the records this device holds put a stored copy in its Space, whether or not the latest
 * lookup confirmed them. Always true where the records don't apply, as in Local only.
 */
export function recordsMatchCopy(
	db: Database,
	rules: ProjectSpaceRules | null,
	copy: { memoryId: number; scopeId: string | null },
): boolean {
	return copySendRefusal(db, rules && { ...rules, confirmed: true }, copy) === null;
}

/**
 * A copy this device wrote, the same rule the removal notices use to keep this device's own
 * copies. One captured before enrollment keeps the origin `local` or none, but a peer's copy can
 * carry those too, so an unattributed origin counts only with local evidence: the copy was created
 * here, or it is neither a received copy nor an import (`canClaimLocalOrigin`).
 */
export function isOwnCopy(
	db: Database,
	rules: ProjectSpaceRules,
	memoryId: number,
	origin: string | null | undefined,
): boolean {
	const device = origin?.trim() ?? "";
	if (rules.localDeviceId && device === rules.localDeviceId) return true;
	if (!hasUnattributedOrigin(device)) return false;
	if (rules.localDeviceId && memoryWrittenHere(db, memoryId, rules.localDeviceId)) return true;
	return canClaimLocalOrigin(db, memoryId);
}

/**
 * Why this device refuses a memory arriving in a Space, or null when it accepts it: its own record
 * for the Project must name that Space.
 */
export function arrivalRefusal(
	rules: ProjectSpaceRules | null,
	scopeId: string | null | undefined,
	project: unknown,
): ProjectSpaceRefusal | null {
	if (!followsProjectRecords(rules, scopeId)) return null;
	if (!rules.confirmed) return "unconfirmed";
	const name = typeof project === "string" ? project.trim() : "";
	return name && rules.recordFor(name)?.scopeId === scopeId?.trim() ? null : "unrecorded";
}

/** The error that holds a refused arrival until records confirmed after the refusal decide it. */
export const PROJECT_SPACE_RECHECK_ERROR = "project_space_record_recheck";
/** The error that holds an arrival while the records are unconfirmed. */
export const PROJECT_SPACE_UNCONFIRMED_ERROR = "project_space_records_unconfirmed";

/**
 * Per database, when each held arrival was first refused, or that its refusal is settled. A settled
 * entry stays, so a replay that holds a newer arrival with it skips it again instead of holding it
 * anew. Lost on restart, which only holds longer.
 */
const firstRefusals = new WeakMap<Database, Map<string, string>>();
const SETTLED = "settled";
const MAX_HELD_REFUSALS = 10_000;
/** Databases that held an arrival since their records were last refreshed on request. */
const refreshRequested = new WeakSet<Database>();

/**
 * Whether this device may refuse an arrival for good: its records were confirmed after the arrival
 * was first refused, so a sender whose records were newer than this device's has been caught up
 * with. Until then it remembers the refusal and asks for a refresh.
 */
export function arrivalRefusalSettled(
	db: Database,
	rules: ProjectSpaceRules,
	arrivalKey: string,
): boolean {
	let held = firstRefusals.get(db);
	if (!held) {
		held = new Map();
		firstRefusals.set(db, held);
	}
	const firstRefusedAt = held.get(arrivalKey);
	if (firstRefusedAt === SETTLED) return true;
	// A read stamped in the refusal's millisecond counts: the sender had to read its newer record
	// and send the op in between, which takes longer than that.
	if (firstRefusedAt && rules.confirmedAt && rules.confirmedAt >= firstRefusedAt) {
		held.set(arrivalKey, SETTLED);
		return true;
	}
	if (!firstRefusedAt) {
		// The oldest held arrival is dropped first, and is held again when it next arrives.
		if (held.size >= MAX_HELD_REFUSALS) held.delete(held.keys().next().value as string);
		held.set(arrivalKey, new Date().toISOString());
	}
	refreshRequested.add(db);
	return false;
}

/** Asks for a records refresh, as an arrival held on unconfirmed records does. */
export function requestProjectSpaceRefresh(db: Database): void {
	refreshRequested.add(db);
}

/** Whether an arrival was held since the last refresh it asked for, clearing the request. */
export function takeProjectSpaceRefreshRequest(db: Database): boolean {
	return refreshRequested.delete(db);
}

/** The same local removal a superseded move copy takes: refs and export keys first. */
function dropCopies(db: Database, ids: readonly number[]): void {
	// Whether a deletion is recorded depends on the other copies, so none goes before all are asked.
	for (const id of ids) recordDeletionBeforeRemoval(db, id);
	for (const id of ids) deleteMoveCopy(db, id);
}

/**
 * Applies the removal notices this device has not applied: its copies of other authors' memories
 * of each Project leave the old Space. They are deleted here only, with no replicated delete, and
 * nothing is refiled; each author refiles its own. A Project whose record names the old Space again
 * keeps its copies, and so does a Space every device keeps for itself. A group's notices wait until
 * its last refresh read every page, so the records they are checked against are current. Returns the
 * deleted memory ids.
 */
export function applyProjectSpaceRemovals(
	db: Database,
	config: CoordinatorSyncConfig = readCoordinatorSyncConfig(),
): number[] {
	const rules = loadProjectSpaceRules(db, config);
	if (!rules) return [];
	const copies = db.prepare(
		`SELECT m.id, m.origin_device_id FROM memory_items m LEFT JOIN sessions s ON s.id = m.session_id
		 WHERE m.scope_id = ? AND COALESCE(NULLIF(TRIM(m.project), ''), s.project) = ?`,
	);
	const othersCopies = (scopeId: string, project: string) =>
		(copies.all(scopeId, project) as Array<{ id: number; origin_device_id: string | null }>)
			.filter((row) => !isOwnCopy(db, rules, row.id, row.origin_device_id))
			.map((row) => row.id);
	const markApplied = db.prepare(
		`UPDATE project_space_removals SET applied_at = ?
		 WHERE coordinator_id = ? AND group_id = ? AND revision = ? AND scope_id = ?`,
	);
	const deleted: number[] = [];
	db.transaction(() => {
		for (const authority of confirmedAuthorities(db, config)) {
			for (const removal of readPendingProjectSpaceRemovals(db, authority)) {
				const kept =
					isReservedSpaceId(removal.scopeId) ||
					rules.recordFor(removal.projectName)?.scopeId === removal.scopeId;
				const ids = kept ? [] : othersCopies(removal.scopeId, removal.projectName);
				dropCopies(db, ids);
				deleted.push(...ids);
				markApplied.run(
					new Date().toISOString(),
					authority.coordinatorId,
					authority.groupId,
					removal.revision,
					removal.scopeId,
				);
			}
		}
	}).immediate();
	queueVectorBackfillForIncrementalSync(db, { upsertMemoryIds: [], deleteMemoryIds: deleted });
	return deleted;
}

/**
 * Whether a Space holds a memory this device wrote for a Project whose record changed, while the
 * refile notice hasn't been applied. The memory may be about to leave, so nothing may replace the
 * Space's rows before the next pass applies the notice.
 */
export function awaitsRefile(
	db: Database,
	scopeId: string,
	config: CoordinatorSyncConfig = readCoordinatorSyncConfig(),
): boolean {
	const rules = loadProjectSpaceRules(db, config);
	if (!rules) return false;
	const pending = db.prepare(
		`SELECT m.id, m.origin_device_id FROM memory_items m LEFT JOIN sessions s ON s.id = m.session_id
		 WHERE m.scope_id = ? AND m.active = 1
			AND COALESCE(NULLIF(TRIM(m.project), ''), s.project) IN (
				SELECT project_name FROM project_space_refiles
				WHERE coordinator_id = ? AND group_id = ? AND applied_at IS NULL)`,
	);
	return configuredAuthorities(config).some(({ coordinatorId, groupId }) =>
		(
			pending.all(scopeId, coordinatorId, groupId) as Array<{
				id: number;
				origin_device_id: string | null;
			}>
		).some((row) => isOwnCopy(db, rules, row.id, row.origin_device_id)),
	);
}

/**
 * The groups whose last refresh read every page. Stale records may still name a Space a Project
 * left, which would settle its notice without applying it.
 */
export function confirmedAuthorities(db: Database, config: CoordinatorSyncConfig) {
	return configuredAuthorities(config).filter(
		(authority) => projectSpaceCacheConfirmedAt(db, authority) !== null,
	);
}
