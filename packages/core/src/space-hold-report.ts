/** Which Spaces' content waits on this device, and what to do about it, for every output. */
import type { CoordinatorSyncConfig } from "./coordinator-sync-config.js";
import type { Database } from "./db.js";
import { loadSpaceHolds, type SpaceHold } from "./space-content-hold.js";

export interface WaitingSpaces {
	reason: SpaceHold;
	/** Active Spaces this device is a member of. They are counted, because some may be hidden here. */
	spaces: number;
}

/** Nothing waits while no device is paired. */
export function readWaitingSpaces(
	db: Database,
	settings: { config?: CoordinatorSyncConfig; settingsPath?: string } = {},
): WaitingSpaces[] {
	const scopeIds = db
		.prepare<[], string>(
			`SELECT s.scope_id FROM replication_scopes s
			 JOIN scope_memberships m ON m.scope_id = s.scope_id AND m.status = 'active'
			 JOIN sync_device d ON d.device_id = m.device_id
			 WHERE s.status = 'active' AND EXISTS (SELECT 1 FROM sync_peers)
			 GROUP BY s.scope_id`,
		)
		.pluck()
		.all();
	if (scopeIds.length === 0) return [];
	const holds = loadSpaceHolds(db, settings.config, settings.settingsPath);
	const counts = new Map<SpaceHold, number>();
	for (const scopeId of scopeIds) {
		const reason = holds(scopeId);
		if (reason) counts.set(reason, (counts.get(reason) ?? 0) + 1);
	}
	return [...counts].map(([reason, spaces]) => ({ reason, spaces }));
}

/** Where the text is read decides which next step it can name. */
type Reader = "command" | "viewer";

const EXPLANATIONS: Record<SpaceHold, { cause: string; next: string | Record<Reader, string> }> = {
	no_coordinator: {
		cause: "no coordinator is configured on this device",
		next: {
			command:
				"Add the coordinator URL and group to the codemem config file. If the background service gets them from its environment, set CODEMEM_SYNC_COORDINATOR_URL and CODEMEM_SYNC_COORDINATOR_GROUP for this command too.",
			viewer:
				"Add the coordinator URL and group to the codemem config file on this device, or to the environment codemem starts with, and restart codemem.",
		},
	},
	coordinator_incomplete: {
		cause: "the coordinator URL or group is missing or can't be used",
		next: "Check both in the codemem config file on this device, or in the environment codemem starts with.",
	},
	settings_unreadable: {
		cause: "codemem can't read its config file on this device",
		next: "Check that it's valid JSON and that your user can read it.",
	},
	unknown_manager: {
		cause: "this version of codemem doesn't support how sharing is managed there",
		next: "Update codemem on this device.",
	},
	unfinished_move: {
		cause: "a move that started in codemem 0.51 isn't finished",
		next: {
			command: "Run `codemem sync once` to finish it.",
			viewer: "The next background sync finishes it.",
		},
	},
};

/** One line for each reason. They name no Space. */
export function waitingSpacesLines(waiting: readonly WaitingSpaces[], reader: Reader): string[] {
	return waiting.map(({ reason, spaces }) => {
		const { cause, next } = EXPLANATIONS[reason];
		const where = spaces === 1 ? "1 Space" : `${spaces.toLocaleString("en-US")} Spaces`;
		return `New memories and changes in ${where} are waiting to sync because ${cause}. Some deletions may be waiting too. ${typeof next === "string" ? next : next[reader]}`;
	});
}
