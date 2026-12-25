/**
 * The state a release from 0.50.4 to 0.52.0 could leave on a device for a Space it moved.
 * The tables and rows are written as those releases wrote them, not through current code.
 */
import { EXPECTED_KEY_ID } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { readCoordinatorSyncConfig } from "./coordinator-sync-config.js";
import type { Database } from "./db.js";
import { releaseSpaceMovePauses } from "./sync-daemon.js";

/** The same in every release from 0.50.4-rc.1 to 0.52.0. */
const RELEASED_TABLES = `
CREATE TABLE IF NOT EXISTS legacy_source_cutoff_attempts (
	attempt_id TEXT PRIMARY KEY NOT NULL,
	source_scope_id TEXT NOT NULL,
	attachment_key_json TEXT NOT NULL,
	participants_json TEXT NOT NULL CHECK(json_valid(participants_json) AND json_type(participants_json) = 'array'),
	source_generation INTEGER,
	initiator_device_id TEXT,
	initiator_key_id TEXT,
	creates_destination INTEGER NOT NULL DEFAULT 0,
	state TEXT NOT NULL CHECK(state IN ('paused', 'committed', 'cancelled'))
);
CREATE INDEX IF NOT EXISTS legacy_source_cutoff_attempts_source ON legacy_source_cutoff_attempts(source_scope_id, state);
CREATE UNIQUE INDEX IF NOT EXISTS legacy_source_cutoff_one_pause ON legacy_source_cutoff_attempts(source_scope_id) WHERE state = 'paused';
CREATE TABLE IF NOT EXISTS legacy_source_fences (
	source_scope_id TEXT PRIMARY KEY NOT NULL,
	group_id TEXT,
	generation INTEGER NOT NULL CHECK(generation >= -1)
);
CREATE TABLE IF NOT EXISTS legacy_source_missing_history (
	source_scope_id TEXT PRIMARY KEY NOT NULL REFERENCES legacy_source_fences(source_scope_id)
);
CREATE TABLE IF NOT EXISTS legacy_source_local_assignment_ids (
	source_scope_id TEXT NOT NULL REFERENCES legacy_source_fences(source_scope_id),
	project_name TEXT NOT NULL COLLATE BINARY,
	destination_scope_id TEXT NOT NULL CHECK (destination_scope_id <> source_scope_id),
	creates_destination INTEGER NOT NULL CHECK (creates_destination IN (0, 1)),
	assignment_id TEXT NOT NULL UNIQUE,
	attempt_id TEXT NOT NULL UNIQUE CHECK (attempt_id <> assignment_id),
	PRIMARY KEY (source_scope_id, project_name),
	UNIQUE (source_scope_id, destination_scope_id)
);
CREATE TABLE IF NOT EXISTS legacy_source_private_assignments (
	attempt_id TEXT PRIMARY KEY NOT NULL REFERENCES legacy_source_cutoff_attempts(attempt_id),
	project_name TEXT NOT NULL COLLATE BINARY,
	unnamed_before_binding INTEGER
);
CREATE TABLE IF NOT EXISTS legacy_source_transport_sources (
	source_scope_id TEXT PRIMARY KEY REFERENCES legacy_source_fences(source_scope_id),
	coordinator_id TEXT NOT NULL, group_id TEXT NOT NULL
);`;

export interface ReleasedSourceState {
	name: string;
	/** -1 until a release installed the coordinator's history. */
	generation: number;
	attempt?: "paused" | "committed" | "cancelled";
	/** This device received the move's Project name. */
	named?: boolean;
	/** The release still waited for a fresh history. */
	awaitingHistory?: boolean;
	/** 0.50.4-rc.1 pinned the Space's transport at startup. */
	pinned?: boolean;
}

export const RELEASED_SOURCE_STATES: readonly ReleasedSourceState[] = [
	{ name: "staged, with no history yet", generation: -1, awaitingHistory: true },
	{ name: "staged and pinned", generation: -1, awaitingHistory: true, pinned: true },
	{ name: "a history with no move", generation: 0 },
	{ name: "an interrupted move", generation: 1, attempt: "paused", named: true },
	{
		name: "an interrupted move, pinned",
		generation: 1,
		attempt: "paused",
		named: true,
		pinned: true,
	},
	{
		name: "an interrupted move awaiting fresh history",
		generation: 1,
		attempt: "paused",
		awaitingHistory: true,
		pinned: true,
	},
	{ name: "a committed move", generation: 1, attempt: "committed", named: true },
	{ name: "a committed move with no Project name", generation: 1, attempt: "committed" },
	{ name: "a committed move, pinned", generation: 1, attempt: "committed", pinned: true },
	{
		name: "a committed move awaiting fresh history",
		generation: 1,
		attempt: "committed",
		named: true,
		awaitingHistory: true,
	},
	{ name: "a cancelled move", generation: 1, attempt: "cancelled" },
];

export interface ReleasedSourceIds {
	sourceScopeId: string;
	groupId: string;
	coordinatorId: string;
	localDeviceId: string;
	peerDeviceId: string;
}

const ATTEMPT_ID = "11111111-1111-4111-8111-111111111111";
const ASSIGNMENT_ID = "22222222-2222-4222-8222-222222222222";
const DESTINATION = "managed-project:released-destination";

export function writeReleasedSourceState(
	db: Database,
	state: ReleasedSourceState,
	ids: ReleasedSourceIds,
): void {
	db.exec(RELEASED_TABLES);
	const { sourceScopeId, groupId } = ids;
	const insert = (table: string, ...values: unknown[]) =>
		db.prepare(`INSERT INTO ${table} VALUES (${values.map(() => "?").join(",")})`).run(...values);
	insert("legacy_source_fences", sourceScopeId, groupId, state.generation);
	if (state.awaitingHistory) insert("legacy_source_missing_history", sourceScopeId);
	if (state.pinned)
		insert("legacy_source_transport_sources", sourceScopeId, ids.coordinatorId, groupId);
	if (!state.attempt) return;
	const key = [ATTEMPT_ID, ASSIGNMENT_ID, groupId, sourceScopeId, DESTINATION];
	insert(
		"legacy_source_cutoff_attempts",
		ATTEMPT_ID,
		sourceScopeId,
		JSON.stringify(key),
		// Both devices took part, so a withheld copy would include each of theirs.
		JSON.stringify([ids.localDeviceId, ids.peerDeviceId]),
		state.generation,
		ids.localDeviceId,
		EXPECTED_KEY_ID,
		1,
		state.attempt,
	);
	insert(
		"legacy_source_local_assignment_ids",
		sourceScopeId,
		"released-project",
		DESTINATION,
		1,
		ASSIGNMENT_ID,
		ATTEMPT_ID,
	);
	if (state.named)
		insert("legacy_source_private_assignments", ATTEMPT_ID, "released-project", null);
}

/**
 * What `serve`, the daemon and `sync once` run before they sync, with the settings those
 * releases used still in the config file and the test variable unset. Returns the Spaces
 * those settings select, which is what the relay route and the Project name route need.
 */
export function startUpAsReleased(db: Database, ids: ReleasedSourceIds) {
	const config = readCoordinatorSyncConfig({
		sync_space_migration: "on",
		sync_test_named_source_scope: ids.sourceScopeId,
		sync_coordinator_url: ids.coordinatorId,
		sync_coordinator_group: ids.groupId,
	});
	releaseSpaceMovePauses(db, config.spaceMigrationSelection);
	return config.spaceMigrationSelection;
}
