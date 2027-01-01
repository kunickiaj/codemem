import { randomBytes, randomUUID } from "node:crypto";
import { EXPECTED_KEY_ID } from "./coordinator-ed25519-key-id-test-fixtures.js";
import type { Database } from "./db.js";
import type { LegacySourceHistoryEntry } from "./legacy-source-history.js";
import {
	installAuthoritativeLegacySourceHistory,
	LEGACY_SOURCE_HISTORY_SCHEMA_SQL,
	pinLegacySourceTransport,
} from "./legacy-source-history-store.js";
import type { LocalReader } from "./local-read-context.js";
import { refreshProjectSpaceCache } from "./project-space-cache.js";
import { listProjectSplitReview, type ProjectSplitReview } from "./project-split-review.js";
import { authorityId } from "./scope-membership-cache.js";

export interface TestProjectSpaceChange {
	revision: number;
	project_name: string;
	left_scope_id: string | null;
	entered_scope_id?: string | null;
}

interface TestProjectSpaces {
	/** Each Project's Space. */
	records?: Record<string, string>;
	/** Each Project's approved remotes, none when left out. */
	approvedRemotes?: Record<string, string[]>;
	/** Each record's revision, 1 when left out. */
	revisions?: Record<string, number>;
	changes?: TestProjectSpaceChange[];
}

/** The page with which a coordinator answers the request with this nonce. */
export function testProjectSpacesPage(
	nonce: string,
	{ records = {}, approvedRemotes, revisions, changes = [] }: TestProjectSpaces,
) {
	const left = changes.flatMap((change) =>
		[change.left_scope_id, change.entered_scope_id].filter((scope): scope is string => !!scope),
	);
	return {
		version: 1,
		scope_ids: [...new Set([...Object.values(records), ...left])],
		records: Object.entries(records).map(([project_name, scope_id]) => ({
			project_name,
			scope_id,
			approved_remotes: approvedRemotes?.[project_name] ?? [],
			revision: revisions?.[project_name] ?? 1,
		})),
		changes,
		complete: true,
		request_nonce: nonce,
	};
}

/**
 * Confirms a group's Project records as a refresh from its coordinator would: each Project name
 * maps to its Space, and `changes` lists the Projects that left or entered a Space.
 */
export function confirmTestProjectSpaces(
	db: Database,
	options: TestProjectSpaces & {
		coordinatorUrl: string;
		groupId: string;
		/** Runs while the coordinator's reply is on its way, after the read started. */
		beforeReply?: () => void;
	},
) {
	return refreshProjectSpaceCache(
		db,
		{ coordinatorId: authorityId(options.coordinatorUrl), groupId: options.groupId },
		async ({ nonce }) => {
			options.beforeReply?.();
			return testProjectSpacesPage(nonce, options);
		},
	);
}

type TestSpaceMove = {
	groupId: string;
	sourceScopeId: string;
	projectName: string;
	deviceId: string;
};

/** Installs a 0.51 Space move as prepared, the state the coordinator's history first reports. */
function installTestPreparedSpaceMove(db: Database, options: TestSpaceMove) {
	const request = {
		groupId: options.groupId,
		sourceScopeId: options.sourceScopeId,
		nonce: "fixture-history",
	};
	const install = (entries: LegacySourceHistoryEntry[]) =>
		installAuthoritativeLegacySourceHistory(
			db,
			{
				...request,
				request_nonce: request.nonce,
				version: 2,
				complete: true,
				sourceGeneration: entries.length,
				entries,
			},
			request,
		);
	db.exec(LEGACY_SOURCE_HISTORY_SCHEMA_SQL);
	install([]);
	const key = {
		groupId: options.groupId,
		sourceScopeId: options.sourceScopeId,
		destinationScopeId: `managed-project:${randomBytes(32).toString("hex")}`,
		assignmentId: randomUUID(),
		attemptId: randomUUID(),
	};
	const prepared: LegacySourceHistoryEntry = {
		key,
		sourceGeneration: 1,
		state: "prepared",
		initiatorDeviceId: options.deviceId,
		initiatorKeyId: EXPECTED_KEY_ID,
		participantDeviceIds: [options.deviceId],
		createsDestination: true,
	};
	install([prepared]);
	return { install, key, prepared };
}

/**
 * Installs a committed 0.51 Space move of `projectName` out of `sourceScopeId`, with this device
 * (`deviceId`, holding the canonical test key) as its initiator. Returns the move's destination.
 */
export function installTestCommittedSpaceMove(db: Database, options: TestSpaceMove): string {
	const { install, key, prepared } = installTestPreparedSpaceMove(db, options);
	// The table a 0.51 device kept its Project names in, written as it wrote them.
	db.exec(`CREATE TABLE IF NOT EXISTS legacy_source_private_assignments (
		attempt_id TEXT PRIMARY KEY NOT NULL REFERENCES legacy_source_cutoff_attempts(attempt_id),
		project_name TEXT NOT NULL COLLATE BINARY,
		unnamed_before_binding INTEGER
	)`);
	db.prepare("INSERT INTO legacy_source_private_assignments VALUES (?, ?, NULL)").run(
		key.attemptId,
		options.projectName,
	);
	install([{ ...prepared, state: "committed" }]);
	return key.destinationScopeId;
}

/**
 * Leaves the state a 0.51 device kept while a Space move waited for confirmations: the move
 * prepared and the Space pinned to the move's transport, so its sync is paused.
 */
export function installTestPendingSpaceMove(
	db: Database,
	options: TestSpaceMove & { coordinatorId: string },
): void {
	installTestPreparedSpaceMove(db, options);
	pinLegacySourceTransport(
		db,
		options.coordinatorId,
		options.groupId,
		new Set([options.sourceScopeId]),
	);
}

/** The split review of the device that `recordTestLocalIdentity` recorded. */
export function listTestSplitReview(db: Database): ProjectSplitReview {
	const reader = db
		.prepare("SELECT device_id AS deviceId, public_key AS publicKey FROM sync_device")
		.get() as LocalReader | undefined;
	return listProjectSplitReview({
		db,
		localReader: () => reader ?? { deviceId: "local", publicKey: null },
	});
}

/** Records a Space that a person set up here, so its memories are readable without a coordinator. */
export function addReadableTestSpace(db: Database, scopeId: string): void {
	db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type,
			membership_epoch, status, created_at, updated_at)
		VALUES (?, ?, 'team', 'local', 0, 'active', 'now', 'now')
		ON CONFLICT(scope_id) DO UPDATE SET authority_type = 'local'`).run(scopeId, `Label ${scopeId}`);
}
