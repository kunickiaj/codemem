import type { AttachmentKey } from "./coordinator-source-attachment-types.js";
import type { Database } from "./db.js";
import {
	type LegacySourceHistory,
	type LegacySourceHistoryEntry,
	type LegacySourceHistoryRequest,
	parseRequestBoundLegacySourceHistory,
} from "./legacy-source-history.js";
import { tableExists } from "./schema-lookups.js";
import { normalizedCoordinatorId } from "./sync-http-client.js";

const ATTEMPTS = "legacy_source_cutoff_attempts";
const FENCES = "legacy_source_fences";
const MISSING_HISTORY = "legacy_source_missing_history";
const TRANSPORT_SOURCES = "legacy_source_transport_sources";
/** Owned by opaque-project-assignment.ts, which imports this module. */
const PRIVATE_ASSIGNMENTS = "legacy_source_private_assignments";

/** Pin the fixture's transport rollout independently of its runtime settings. */
export function pinLegacySourceTransport(
	db: Database,
	coordinatorId: string,
	groupId: string,
	sources: ReadonlySet<string>,
): void {
	db.transaction(() => {
		stageLegacySourceHistoryRefresh(db, groupId, sources);
		db.exec(`CREATE TABLE IF NOT EXISTS ${TRANSPORT_SOURCES} (
			source_scope_id TEXT PRIMARY KEY REFERENCES ${FENCES}(source_scope_id),
			coordinator_id TEXT NOT NULL, group_id TEXT NOT NULL
		)`);
		const existing = db.prepare<[string], { coordinator_id: string; group_id: string }>(
			`SELECT coordinator_id, group_id FROM ${TRANSPORT_SOURCES} WHERE source_scope_id = ?`,
		);
		const insert = db.prepare(`INSERT INTO ${TRANSPORT_SOURCES} VALUES (?, ?, ?)`);
		// Equivalent spellings of one coordinator URL, such as a trailing slash, name the same pin.
		const coordinator = normalizedCoordinatorId(coordinatorId) ?? coordinatorId;
		for (const id of sources) {
			const pin = existing.get(id);
			if (!pin) {
				insert.run(id, coordinatorId, groupId);
				continue;
			}
			const pinned = normalizedCoordinatorId(pin.coordinator_id) ?? pin.coordinator_id;
			if (pinned !== coordinator || pin.group_id !== groupId)
				throw new Error("legacy_source_history_authority_conflict");
		}
	}).immediate();
}

/**
 * Removes every transport pin. Only a test fixture pins Spaces now, so a device without one
 * clears pins that an earlier Space migration release left behind. Those pins sent all of the
 * device's sync through relay and refused Space snapshots once migration was turned off.
 * Returns how many pins it removed.
 */
export function clearLegacySourceTransportPins(db: Database): number {
	if (!tableExists(db, TRANSPORT_SOURCES)) return 0;
	return db.prepare(`DELETE FROM ${TRANSPORT_SOURCES}`).run().changes;
}

/**
 * Releases every pause a 0.51 Space move left on this device. This device no longer confirms
 * moves, so a move it has not committed can never finish here. Without this, a Space that a
 * move paused before the upgrade would stay paused once no 0.51 device is left to cancel it.
 *
 * It drops the transport pins, each paused attempt with the Project name pulled for it, and the
 * holds that wait for a fresh coordinator history. It writes no terminal state, because only the
 * coordinator decides how a move ends, and this device no longer reads that history.
 * Committed attempts, their Project names and the fences stay, so the split review can still
 * suggest a committed move's destination. The Project records decide what this device sends
 * and accepts in the released Spaces.
 */
export function releaseUncommittedLegacySourcePauses(db: Database): void {
	if (!tableExists(db, FENCES)) return;
	db.transaction(() => {
		if (tableExists(db, TRANSPORT_SOURCES)) db.prepare(`DELETE FROM ${TRANSPORT_SOURCES}`).run();
		if (tableExists(db, ATTEMPTS)) {
			// The private names reference their attempts, so they go first.
			if (tableExists(db, PRIVATE_ASSIGNMENTS))
				db.prepare(`DELETE FROM ${PRIVATE_ASSIGNMENTS} WHERE attempt_id IN
					(SELECT attempt_id FROM ${ATTEMPTS} WHERE state = 'paused')`).run();
			db.prepare(`DELETE FROM ${ATTEMPTS} WHERE state = 'paused'`).run();
		}
		if (tableExists(db, MISSING_HISTORY)) db.prepare(`DELETE FROM ${MISSING_HISTORY}`).run();
	}).immediate();
}

export function pinnedLegacySourceTransports(db: Database) {
	if (!tableExists(db, TRANSPORT_SOURCES)) return [];
	return db
		.prepare<[], { source_scope_id: string; coordinator_id: string; group_id: string }>(
			`SELECT source_scope_id, coordinator_id, group_id FROM ${TRANSPORT_SOURCES}`,
		)
		.all();
}

export function legacySourceTransportScopes(db: Database, selected?: ReadonlySet<string>) {
	const pinned = pinnedLegacySourceTransports(db);
	if (!pinned.length) return selected;
	return new Set([...(selected ?? []), ...pinned.map((source) => source.source_scope_id)]);
}

/** Dormant device schema. No database startup or transport path installs it. */
export const LEGACY_SOURCE_HISTORY_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS ${ATTEMPTS} (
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
CREATE INDEX IF NOT EXISTS legacy_source_cutoff_attempts_source ON ${ATTEMPTS}(source_scope_id, state);
CREATE UNIQUE INDEX IF NOT EXISTS legacy_source_cutoff_one_pause ON ${ATTEMPTS}(source_scope_id) WHERE state = 'paused';
CREATE TABLE IF NOT EXISTS ${FENCES} (
	source_scope_id TEXT PRIMARY KEY NOT NULL,
	group_id TEXT,
	generation INTEGER NOT NULL CHECK(generation >= -1)
);
CREATE TABLE IF NOT EXISTS ${MISSING_HISTORY} (
	source_scope_id TEXT PRIMARY KEY NOT NULL REFERENCES ${FENCES}(source_scope_id)
);`;

type LocalState = "paused" | "committed" | "cancelled";
type AttemptRow = {
	attachment_key_json: string;
	participants_json: string;
	source_generation: number | null;
	initiator_device_id: string | null;
	initiator_key_id: string | null;
	creates_destination: number;
	state: LocalState;
};

function validId(id: string): boolean {
	return typeof id === "string" && id.length > 0 && id === id.trim() && !id.includes("\0");
}

function requireLegacySource(sourceScopeId: string) {
	if (!validId(sourceScopeId) || sourceScopeId === "local-default")
		throw new Error("legacy_source_history_invalid_source");
}

export function attachmentKeyJson(key: AttachmentKey): string {
	return JSON.stringify([
		key.attemptId,
		key.assignmentId,
		key.groupId,
		key.sourceScopeId,
		key.destinationScopeId,
	]);
}

/** Record that a known source needs history before it can take part in a cutover. */
export function stageLegacySourceWithoutHistory(db: Database, sourceScopeId: string): void {
	requireLegacySource(sourceScopeId);
	db.prepare(`INSERT INTO ${FENCES}(source_scope_id, generation) VALUES (?, -1)
		ON CONFLICT DO NOTHING`).run(sourceScopeId);
}

/** Stage every explicitly selected source in its group and hold it before any remote read. */
export function stageLegacySourceHistoryRefresh(
	db: Database,
	groupId: string,
	sources: ReadonlySet<string>,
): void {
	if (!sources.size) return;
	if (!validId(groupId)) throw new Error("legacy_source_history_invalid_group");
	db.transaction(() => {
		db.exec(LEGACY_SOURCE_HISTORY_SCHEMA_SQL);
		const stage = db.prepare(`INSERT INTO ${FENCES}(source_scope_id, group_id, generation)
			VALUES (?, ?, -1)
			ON CONFLICT(source_scope_id) DO UPDATE SET group_id = excluded.group_id
			WHERE group_id IS NULL OR group_id = excluded.group_id`);
		for (const source of sources) {
			requireLegacySource(source);
			if (stage.run(source, groupId).changes !== 1)
				throw new Error("legacy_source_history_authority_conflict");
		}
		holdLegacySourcesWithoutFreshHistory(db, sources);
	}).immediate();
}

/** Retain previously installed history while waiting for a fresh authenticated read. */
export function holdLegacySourcesWithoutFreshHistory(
	db: Database,
	sources: Iterable<string>,
): void {
	if (!tableExists(db, FENCES)) return;
	db.transaction(() => {
		const hold = db.prepare(`INSERT INTO ${MISSING_HISTORY}(source_scope_id)
			SELECT source_scope_id FROM ${FENCES} WHERE source_scope_id = ?
			ON CONFLICT DO NOTHING`);
		for (const source of sources) hold.run(source);
	}).immediate();
}

export type DeviceLegacySourceHistoryState =
	| { kind: "untracked" }
	| { kind: "history_required" }
	| { kind: "prepared"; generation: number; attemptId: string }
	| { kind: "installed"; generation: number };

/** Inspect only durable state. A prepared attempt never times out on the device. */
export function readLegacySourceHistoryState(
	db: Database,
	sourceScopeId: string,
): DeviceLegacySourceHistoryState {
	if (!tableExists(db, FENCES)) return { kind: "untracked" };
	const row = db
		.prepare<
			[string],
			{
				generation: number;
				waiting: number;
				attempt_id: string | null;
			}
		>(`SELECT f.generation, (f.generation = -1 OR m.source_scope_id IS NOT NULL) AS waiting,
			a.attempt_id
		FROM ${FENCES} f LEFT JOIN ${MISSING_HISTORY} m USING(source_scope_id)
		LEFT JOIN ${ATTEMPTS} a ON a.source_scope_id = f.source_scope_id AND a.state = 'paused'
		WHERE f.source_scope_id = ?`)
		.get(sourceScopeId);
	if (!row) return { kind: "untracked" };
	if (row.waiting === 1) return { kind: "history_required" };
	if (row.attempt_id)
		return { kind: "prepared", generation: row.generation, attemptId: row.attempt_id };
	return { kind: "installed", generation: row.generation };
}

/** The authority pinned by installation, independent of the history freshness flag. */
export function readLegacySourceHistoryGroup(db: Database, sourceScopeId: string): string | null {
	if (!tableExists(db, FENCES)) return null;
	return (
		db
			.prepare<[string], string | null>(`SELECT group_id FROM ${FENCES} WHERE source_scope_id = ?`)
			.pluck()
			.get(sourceScopeId) ?? null
	);
}

function readInstalledLegacyAttempt(db: Database, key: AttachmentKey) {
	if (!tableExists(db, ATTEMPTS)) return;
	return db
		.prepare<[string, string, string], AttemptRow & { fence_generation: number }>(
			`SELECT a.*, f.generation AS fence_generation FROM ${ATTEMPTS} a
			JOIN ${FENCES} f USING(source_scope_id)
			LEFT JOIN ${MISSING_HISTORY} m USING(source_scope_id)
			WHERE a.attempt_id = ? AND a.attachment_key_json = ? AND f.group_id = ?
			AND m.source_scope_id IS NULL AND a.source_generation <= f.generation`,
		)
		.get(key.attemptId, attachmentKeyJson(key), key.groupId);
}

/** The prepared tuple still matches the currently installed source generation. */
export function readPreparedLegacyAssignment(db: Database, key: AttachmentKey) {
	const row = readInstalledLegacyAttempt(db, key);
	if (
		row?.state !== "paused" ||
		row.source_generation === null ||
		row.source_generation !== row.fence_generation ||
		!row.initiator_device_id ||
		!row.initiator_key_id
	)
		return null;
	const { groupId, sourceScopeId, destinationScopeId, assignmentId, attemptId } = key;
	return {
		key: { groupId, sourceScopeId, destinationScopeId, assignmentId, attemptId },
		sourceGeneration: row.source_generation,
		initiatorDeviceId: row.initiator_device_id,
		initiatorKeyId: row.initiator_key_id,
		participantDeviceIds: JSON.parse(row.participants_json) as string[],
		createsDestination: row.creates_destination === 1,
	};
}

export function isInstalledCancelledLegacyAssignment(db: Database, key: AttachmentKey): boolean {
	return readInstalledLegacyAttempt(db, key)?.state === "cancelled";
}

/** A committed assignment can supply proof only while its source's current window is open. */
export function readCommittedLegacyAssignment(db: Database, key: AttachmentKey) {
	const row = readInstalledLegacyAttempt(db, key);
	if (row?.state !== "committed" || !row.initiator_key_id) return null;
	const source = readLegacySourceHistoryState(db, key.sourceScopeId);
	if (source.kind !== "installed" || source.generation !== row.fence_generation) return null;
	return {
		sourceGeneration: source.generation,
		participantDeviceIds: JSON.parse(row.participants_json) as string[],
	};
}

/** Every committed attempt installed on this device, across all older sources. */
export function readCommittedAttachmentKeys(db: Database) {
	if (!tableExists(db, FENCES)) return [];
	const sources = db
		.prepare<[], { source_scope_id: string; group_id: string }>(
			`SELECT source_scope_id, group_id FROM ${FENCES} WHERE group_id IS NOT NULL`,
		)
		.all();
	return sources.flatMap(({ source_scope_id, group_id }) =>
		readInstalledAttachmentKeys(db, group_id, source_scope_id)
			.filter(({ state }) => state === "committed")
			.map(({ key }) => key),
	);
}

/** Installed attempts for one explicitly declared source. This is not a discovery of legacy senders. */
export function readInstalledAttachmentKeys(db: Database, groupId: string, sourceScopeId: string) {
	const state = readLegacySourceHistoryState(db, sourceScopeId);
	if (state.kind !== "installed" && state.kind !== "prepared") return [];
	const rows = db
		.prepare<[string, string], { attachment_key_json: string; state: "paused" | "committed" }>(
			`SELECT a.attachment_key_json, a.state FROM ${ATTEMPTS} a JOIN ${FENCES} f USING(source_scope_id)
		WHERE a.source_scope_id = ? AND f.group_id = ? AND a.source_generation <= f.generation
			AND a.state IN ('paused', 'committed') AND a.initiator_key_id IS NOT NULL
		ORDER BY a.source_generation`,
		)
		.all(sourceScopeId, groupId);
	return rows.map(({ attachment_key_json, state }) => {
		const [attemptId, assignmentId, , , destinationScopeId] = JSON.parse(attachment_key_json) as [
			string,
			string,
			string,
			string,
			string,
		];
		return { key: { attemptId, assignmentId, groupId, sourceScopeId, destinationScopeId }, state };
	});
}

/** Check the union of all committed cohorts, excluding prepared and cancelled attempts. */
export function hasCommittedLegacySourceHistory(
	db: Database,
	sourceScopeId: string,
	{ participantDeviceId }: { participantDeviceId?: string } = {},
): boolean {
	const device = participantDeviceId ?? null;
	return Boolean(
		db
			.prepare(`SELECT 1 FROM ${ATTEMPTS} a
		WHERE a.source_scope_id = ? AND a.state = 'committed'
			AND (? IS NULL OR EXISTS (SELECT 1 FROM json_each(a.participants_json) WHERE value = ?))
		LIMIT 1`)
			.get(sourceScopeId, device, device),
	);
}

/** A source receipt refers to a committed attempt and to a sender in that attempt's cohort. */
export function hasCommittedLegacySourceReceipt(
	db: Database,
	input: CommittedReceipt & { sourceScopeId: string; destinationScopeId: string },
): boolean {
	const scopes = committedLegacyReceiptScopes(db, input);
	return scopes?.source === input.sourceScopeId && scopes.boundary === input.destinationScopeId;
}

interface CommittedReceipt {
	attemptId: string;
	assignmentId: string;
	generation: number;
	author: string;
}

export function committedLegacyReceiptScopes(
	db: Database,
	{ attemptId, assignmentId, generation, author }: CommittedReceipt,
): { source: string; boundary: string } | undefined {
	if (!tableExists(db, ATTEMPTS)) return undefined;
	return db
		.prepare<[string, number, string, string], { source: string; boundary: string }>(
			`SELECT a.source_scope_id AS source, json_extract(a.attachment_key_json, '$[4]') AS boundary
		FROM ${ATTEMPTS} a
		WHERE a.attempt_id = ? AND a.state = 'committed'
		AND a.source_generation <= ? AND a.initiator_key_id IS NOT NULL
		AND json_extract(a.attachment_key_json, '$[1]') = ?
		AND EXISTS (SELECT 1 FROM json_each(a.participants_json) WHERE value = ?)`,
		)
		.get(attemptId, generation, assignmentId, author);
}

function readHistoryBaseline(db: Database, history: LegacySourceHistory): number {
	const { groupId, sourceScopeId, sourceGeneration } = history;
	const row = db
		.prepare<[string], { generation: number; group_id: string | null }>(
			`SELECT generation, group_id FROM ${FENCES} WHERE source_scope_id = ?`,
		)
		.get(sourceScopeId);
	if (row && row.group_id !== null && row.group_id !== groupId)
		throw new Error("legacy_source_history_authority_conflict");
	if (row && sourceGeneration < row.generation) throw new Error("legacy_source_history_stale");
	if (!row || row.generation === -1) {
		if (db.prepare(`SELECT 1 FROM ${ATTEMPTS} WHERE source_scope_id = ?`).get(sourceScopeId))
			throw new Error("legacy_source_history_baseline_conflict");
		return 0;
	}
	return row.generation;
}

function assertSameAttempt(
	saved: AttemptRow,
	entry: LegacySourceHistoryEntry,
	keyJson: string,
	participants: string,
	state: LocalState,
) {
	if (
		saved.attachment_key_json !== keyJson ||
		saved.participants_json !== participants ||
		saved.source_generation !== entry.sourceGeneration ||
		(saved.state !== "paused" && saved.state !== state)
	)
		throw new Error("legacy_source_history_attempt_conflict");
	if (
		saved.initiator_device_id !== entry.initiatorDeviceId ||
		saved.initiator_key_id !== entry.initiatorKeyId ||
		(saved.creates_destination === 1) !== (entry.createsDestination === true)
	)
		throw new Error("legacy_source_history_initiator_conflict");
}

function applyHistoryEntry(db: Database, entry: LegacySourceHistoryEntry, baseline: number) {
	const { key, sourceGeneration, participantDeviceIds, initiatorDeviceId, initiatorKeyId } = entry;
	const saved = db
		.prepare<[string], AttemptRow>(
			`SELECT attachment_key_json, participants_json, state, initiator_device_id, initiator_key_id,
			source_generation, creates_destination FROM ${ATTEMPTS} WHERE attempt_id = ?`,
		)
		.get(key.attemptId);
	const keyJson = attachmentKeyJson(key);
	const participants = JSON.stringify(participantDeviceIds);
	const state = entry.state === "prepared" ? "paused" : entry.state;
	if (saved) {
		assertSameAttempt(saved, entry, keyJson, participants, state);
		if (saved.state !== state)
			db.prepare(`UPDATE ${ATTEMPTS} SET state = ? WHERE attempt_id = ?`).run(state, key.attemptId);
		return;
	}
	if (sourceGeneration <= baseline) throw new Error("legacy_source_history_attempt_conflict");
	db.prepare(`INSERT INTO ${ATTEMPTS}(
		attempt_id, source_scope_id, attachment_key_json, participants_json, source_generation,
		initiator_device_id, initiator_key_id, creates_destination, state
	) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
		key.attemptId,
		key.sourceScopeId,
		keyJson,
		participants,
		sourceGeneration,
		initiatorDeviceId,
		initiatorKeyId,
		entry.createsDestination ? 1 : 0,
		state,
	);
}

/** Install the response to the current signed request. The caller authenticates the coordinator. */
export function installAuthoritativeLegacySourceHistory(
	db: Database,
	response: unknown,
	request: LegacySourceHistoryRequest,
): void {
	const { groupId, sourceScopeId } = request;
	requireLegacySource(sourceScopeId);
	if (!validId(groupId)) throw new Error("legacy_source_history_invalid_group");
	const history = parseRequestBoundLegacySourceHistory(response, request);
	db.transaction(() => {
		const baseline = readHistoryBaseline(db, history);
		for (const entry of history.entries) applyHistoryEntry(db, entry, baseline);
		db.prepare(`INSERT INTO ${FENCES}(source_scope_id, group_id, generation) VALUES (?, ?, ?)
			ON CONFLICT(source_scope_id) DO UPDATE SET group_id = excluded.group_id, generation = excluded.generation`).run(
			sourceScopeId,
			groupId,
			history.sourceGeneration,
		);
		db.prepare(`DELETE FROM ${MISSING_HISTORY} WHERE source_scope_id = ?`).run(sourceScopeId);
	}).immediate();
}
