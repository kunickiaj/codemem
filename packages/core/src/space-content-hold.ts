/**
 * Why the content of a Space waits on this device, whichever way a sync starts or is answered.
 *
 * A hold ends by itself once its cause is gone, so nothing is passed over: the position stays in
 * front of the content. Removals in the log never ask here, because a peer must always be able to
 * drop what it may no longer have. Local only keeps its own rules, so sync between devices paired
 * without a coordinator is not affected.
 */
import { type CoordinatorGap, coordinatorGap } from "./coordinator-settings.js";
import {
	type CoordinatorSyncConfig,
	readCoordinatorSyncConfig,
} from "./coordinator-sync-config.js";
import type { Database } from "./db.js";
import { pinnedLegacySourceTransports } from "./legacy-source-history-store.js";
import { LOCAL_DEFAULT_SCOPE_ID } from "./scope-resolution.js";

export type SpaceHold =
	/** A move from 0.51 is unfinished here. The next daemon tick or `sync once` ends it. */
	| "unfinished_move"
	/** The Space names a kind of manager this version does not know. */
	| "unknown_manager"
	/** A coordinator manages the Space, and the settings were read and name none. */
	| "no_coordinator"
	/** A coordinator manages the Space, and its URL or group is missing or refused. */
	| "coordinator_incomplete"
	/** A coordinator manages the Space, and the settings file can't be read. */
	| "settings_unreadable";

/**
 * Answers for one page or batch. Read the Project rules from the same `config`: a file repaired
 * between two reads would end the hold while the page still had no rules.
 */
export type SpaceHolds = (scopeId: string | null | undefined) => SpaceHold | null;

const HOLD_BY_GAP: Record<CoordinatorGap, SpaceHold> = {
	none: "no_coordinator",
	incomplete: "coordinator_incomplete",
	unreadable: "settings_unreadable",
};

/** The managers whose Spaces the membership checks already keep on this device. */
const NEVER_SENT: ReadonlySet<string> = new Set(["local", "manual", "invite"]);

export function loadSpaceHolds(
	db: Database,
	config: CoordinatorSyncConfig = readCoordinatorSyncConfig(),
	settingsPath?: string,
): SpaceHolds {
	const pinned = new Set(pinnedLegacySourceTransports(db).map((pin) => pin.source_scope_id));
	const manager = db
		.prepare<[string], string>("SELECT authority_type FROM replication_scopes WHERE scope_id = ?")
		.pluck();
	const gap = coordinatorGap(config, settingsPath);
	const withoutCoordinator = gap ? HOLD_BY_GAP[gap] : null;
	return (scopeId) => {
		const id = scopeId?.trim() ?? "";
		if (!id || id === LOCAL_DEFAULT_SCOPE_ID) return null;
		if (pinned.has(id)) return "unfinished_move";
		const authority = manager.get(id);
		if (authority === undefined || NEVER_SENT.has(authority)) return null;
		return authority === "coordinator" ? withoutCoordinator : "unknown_manager";
	};
}

/**
 * Whether a snapshot of the Space may not be applied yet. It would add content that nothing here
 * can vouch for, or drop copies this device can't check. Without a coordinator, snapshots are
 * applied as before.
 */
export function snapshotArrivalWaits(
	db: Database,
	scopeId: string | null | undefined,
	config?: CoordinatorSyncConfig,
): boolean {
	const hold = loadSpaceHolds(db, config)(scopeId);
	return hold === "unknown_manager" || hold === "settings_unreadable";
}
