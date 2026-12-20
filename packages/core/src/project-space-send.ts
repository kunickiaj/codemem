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
 * running holds its copies instead of sending under records the coordinator may have changed.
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
import {
	type CachedProjectSpace,
	type ProjectSpaceAuthority,
	projectSpaceCacheConfirmedAt,
	readCachedProjectSpaces,
	readPendingProjectSpaceRemovals,
	refreshConfiguredProjectSpaceCache,
} from "./project-space-cache.js";
import { passesFilingCheck, sessionProjectNameSource } from "./project-space-filing.js";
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
	/** The Space the records put this Project in, or null without one or when groups disagree. */
	recordFor(project: string): CachedProjectSpace | null;
}

function configuredAuthorities(config: CoordinatorSyncConfig): ProjectSpaceAuthority[] {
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
	const at = confirmedAt ? Date.parse(confirmedAt) : Number.NaN;
	if (!Number.isFinite(at)) return false;
	const intervalS = config.syncIntervalS > 0 ? config.syncIntervalS : DEFAULT_SYNC_INTERVAL_S;
	// A clock set back also ends the confirmation, so a future stamp can't keep it current.
	return Math.abs(now - at) <= CONFIRMATION_INTERVALS * intervalS * 1000;
}

/** The rules with a coordinator configured, or null without one, where nothing here applies. */
export function loadProjectSpaceRules(
	db: Database,
	config: CoordinatorSyncConfig = readCoordinatorSyncConfig(),
): ProjectSpaceRules | null {
	if (!coordinatorEnabled(config)) return null;
	const authorities = configuredAuthorities(config);
	const groups = authorities.map((authority) => readCachedProjectSpaces(db, authority));
	const localDeviceId =
		(db.prepare("SELECT device_id FROM sync_device LIMIT 1").pluck().get() as string | undefined) ??
		null;
	const confirmations = authorities.map((authority) => projectSpaceCacheConfirmedAt(db, authority));
	// One coordinator serves every group, so one unconfirmed group means it was not reached.
	const confirmedAt = confirmations.every((at) => at !== null)
		? ((confirmations as string[]).sort()[0] ?? null)
		: null;
	return {
		// The oldest group decides, and it must be recent enough to stand for the records now.
		confirmed: confirmedAt !== null && confirmedRecently(confirmedAt, config),
		confirmedAt,
		localDeviceId,
		recordFor(project) {
			const found = groups.flatMap((records) => records.get(project) ?? []);
			return new Set(found.map((record) => record.scopeId)).size === 1 ? (found[0] ?? null) : null;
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
}

function clean(value: string | null | undefined): string | null {
	const text = value?.trim();
	return text ? text : null;
}

/** This device's own memory must also pass the filing check its capture applies. */
function ownCopyFiles(rules: ProjectSpaceRules, copy: CopyEvidence, scopeId: string): boolean {
	const session = {
		project: clean(copy.session_project) ?? clean(copy.memory_project),
		gitRemote: copy.git_remote,
		metadataJson: copy.metadata_json,
	};
	const nameSource = sessionProjectNameSource(session);
	const record = session.project ? rules.recordFor(session.project) : null;
	if (!nameSource || record?.scopeId !== scopeId) return false;
	return passesFilingCheck(record, session, nameSource);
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
	const row = db
		.prepare(
			`SELECT m.project AS memory_project, m.origin_device_id, s.project AS session_project,
				s.git_remote, s.metadata_json
			 FROM memory_items m LEFT JOIN sessions s ON s.id = m.session_id WHERE m.id = ?`,
		)
		.get(copy.memoryId) as CopyEvidence | undefined;
	if (!row) return "unrecorded";
	const names = [...new Set([clean(row.memory_project), clean(row.session_project)])].filter(
		(name): name is string => name !== null,
	);
	const scopeId = copy.scopeId?.trim() ?? "";
	if (!names.length || names.some((name) => rules.recordFor(name)?.scopeId !== scopeId))
		return "unrecorded";
	if (isOwnCopy(db, rules, copy.memoryId, row.origin_device_id))
		return ownCopyFiles(rules, row, scopeId) ? null : "unrecorded";
	return null;
}

/**
 * A copy this device wrote, the same rule the removal notices use to keep this device's own
 * copies. One captured before enrollment keeps the origin `local` or none, but a peer's copy can
 * carry those too, so an unattributed origin counts only with local evidence: the copy was created
 * here, or it is neither a received copy nor an import (`canClaimLocalOrigin`).
 */
function isOwnCopy(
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
 * Returns when this device may refuse an arrival for good: its records were confirmed after the
 * arrival was first refused, so a sender whose records were newer than this device's has been
 * caught up with. Before that it throws, which holds the op and its cursor, and asks for a refresh.
 */
export function settleArrivalRefusal(
	db: Database,
	rules: ProjectSpaceRules,
	arrivalKey: string,
): void {
	let held = firstRefusals.get(db);
	if (!held) {
		held = new Map();
		firstRefusals.set(db, held);
	}
	const firstRefusedAt = held.get(arrivalKey);
	if (firstRefusedAt === SETTLED) return;
	// A read stamped in the refusal's millisecond counts: the sender had to read its newer record
	// and send the op in between, which takes longer than that.
	if (firstRefusedAt && rules.confirmedAt && rules.confirmedAt >= firstRefusedAt) {
		held.set(arrivalKey, SETTLED);
		return;
	}
	if (!firstRefusedAt) {
		// The oldest held arrival is dropped first, and is held again when it next arrives.
		if (held.size >= MAX_HELD_REFUSALS) held.delete(held.keys().next().value as string);
		held.set(arrivalKey, new Date().toISOString());
	}
	refreshRequested.add(db);
	throw new Error(PROJECT_SPACE_RECHECK_ERROR);
}

/** Asks for a records refresh, as an arrival held on unconfirmed records does. */
export function requestProjectSpaceRefresh(db: Database): void {
	refreshRequested.add(db);
}

/**
 * Refreshes the records when an arrival was held since the last such refresh, so the sender's
 * retry is decided by records confirmed after the refusal. A failed refresh is recorded in the
 * cache state and leaves the arrival held.
 */
export async function refreshRequestedProjectSpaces(
	db: Database,
	options: { keysDir?: string | null; dbPath?: string } = {},
): Promise<void> {
	if (!refreshRequested.delete(db)) return;
	await refreshProjectSpacesForSync(db, options);
}

/**
 * Applies the removal notices this device has not applied: its copies of other authors' memories
 * of each Project leave the old Space. They are deleted here only, with no replicated delete, and
 * nothing is refiled; each author refiles its own. A Project whose record names the old Space again
 * keeps its copies. A group's notices wait until its last refresh read every page, so the records
 * they are checked against are current. Returns the deleted memory ids.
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
				const returned = rules.recordFor(removal.projectName)?.scopeId === removal.scopeId;
				const ids = returned ? [] : othersCopies(removal.scopeId, removal.projectName);
				// The same local removal a superseded move copy takes: refs and export keys first.
				for (const id of ids) deleteMoveCopy(db, id);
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
 * The groups whose last refresh read every page. Stale records may still name a Space a Project
 * left, which would settle its notice without applying it.
 */
function confirmedAuthorities(db: Database, config: CoordinatorSyncConfig) {
	return configuredAuthorities(config).filter(
		(authority) => projectSpaceCacheConfirmedAt(db, authority) !== null,
	);
}

/**
 * Refreshes the records and applies any removal notices. A sync pass calls this first, so what it
 * sends in a coordinator Space was confirmed during the pass. Notices also apply before the
 * refresh, while the last one's records are confirmed, so an unreachable coordinator delays none.
 */
export async function refreshProjectSpacesForSync(
	db: Database,
	options: { keysDir?: string | null; dbPath?: string; config?: CoordinatorSyncConfig } = {},
): Promise<void> {
	const config = options.config ?? readCoordinatorSyncConfig();
	if (!coordinatorEnabled(config)) return;
	applyProjectSpaceRemovals(db, config);
	await refreshConfiguredProjectSpaceCache(db, config, {
		keysDir: options.keysDir,
		dbPath: options.dbPath,
	});
	applyProjectSpaceRemovals(db, config);
}
