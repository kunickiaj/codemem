/**
 * SQL shared by the SQLite and D1 coordinator stores for ADR 0009 Project-to-Space records.
 * Each change is one conditional insert, so both stores apply the same checks atomically: the
 * next revision, a fresh effect id, an active destination Space in the group, a real change,
 * and no active member of an affected Space whose last presence lacks the record feature.
 */

/** A device advertises this sync feature once it files and sends by Project-to-Space records. */
export const PROJECT_SPACE_RECORDS_FEATURE = "project_space_records_v1";

export interface CoordinatorProjectSpaceRecord {
	group_id: string;
	project_name: string;
	scope_id: string;
	approved_remotes: string[];
	revision: number;
	updated_at: string;
}

export interface CoordinatorProjectSpaceChange {
	group_id: string;
	revision: number;
	effect_id: string;
	project_name: string;
	from_scope_id: string | null;
	to_scope_id: string | null;
	approved_remotes: string[];
	actor_type: "admin";
	actor_id: string | null;
	created_at: string;
}

export interface CoordinatorSetProjectSpaceInput {
	groupId: string;
	projectName: string;
	/** The Space the Project is in from now on, or null for no Space. */
	scopeId: string | null;
	approvedRemotes: readonly string[];
	effectId: string;
	actorId?: string | null;
}

export interface CoordinatorListProjectSpaceChangesInput {
	groupId: string;
	/** Only changes that moved a Project into or out of one of these Spaces. */
	scopeIds: readonly string[];
	afterRevision?: number;
	limit?: number;
}

export type ProjectSpaceErrorCode =
	| "invalid_project_space_input"
	| "project_space_effect_conflict"
	| "project_space_scope_not_found"
	| "project_space_unchanged"
	| "project_space_older_members";

export class CoordinatorProjectSpaceError extends Error {
	constructor(readonly code: ProjectSpaceErrorCode) {
		super(code);
		this.name = "CoordinatorProjectSpaceError";
	}
}

export interface SqlStatement {
	sql: string;
	values: unknown[];
}

/**
 * Turns `?N` references into plain `?` placeholders with their values in order. The SQL reads
 * better with each value named once, and plain placeholders bind the same way in SQLite and D1.
 */
function positional(sql: string, values: readonly unknown[]): SqlStatement {
	const ordered: unknown[] = [];
	const text = sql.replace(/\?(\d+)/gu, (_match, index: string) => {
		ordered.push(values[Number(index) - 1]);
		return "?";
	});
	return { sql: text, values: ordered };
}

interface NormalizedInput {
	groupId: string;
	projectName: string;
	scopeId: string | null;
	remotesJson: string;
	effectId: string;
	actorId: string | null;
}

const RECORDS = "coordinator_project_spaces";
const CHANGES = "coordinator_project_space_changes";
const MAX_TEXT = 256;
const MAX_EFFECT_ID = 128;
const MAX_REMOTES = 64;
const MAX_LIST = 1000;

function cleanText(value: unknown, max: number): string | null {
	if (typeof value !== "string") return null;
	const text = value.trim();
	if (!text || text.length > max || text.includes("\0")) return null;
	return text;
}

/**
 * An approved remote is a host and repository path, such as `example.test/team/repo`. A scheme,
 * user name, password or query cannot fit this form, so no credential reaches the coordinator.
 */
const APPROVED_REMOTE = /^[A-Za-z0-9.-]+(?::\d{1,5})?(?:\/[A-Za-z0-9._~-]+)+$/u;

function normalizeRemotes(remotes: readonly string[]): string[] | null {
	if (!Array.isArray(remotes) || remotes.length > MAX_REMOTES) return null;
	const cleaned = remotes.map((remote) => cleanText(remote, MAX_TEXT));
	if (cleaned.some((remote) => remote === null || !APPROVED_REMOTE.test(remote))) return null;
	return [...new Set(cleaned as string[])].sort();
}

function normalizeSetProjectSpaceInput(input: CoordinatorSetProjectSpaceInput): NormalizedInput {
	const groupId = cleanText(input.groupId, MAX_TEXT);
	const projectName = cleanText(input.projectName, MAX_TEXT);
	const effectId = cleanText(input.effectId, MAX_EFFECT_ID);
	const scopeId = input.scopeId === null ? null : cleanText(input.scopeId, MAX_TEXT);
	const remotes = normalizeRemotes(input.approvedRemotes);
	if (!groupId || !projectName || !effectId || (input.scopeId !== null && !scopeId) || !remotes) {
		throw new CoordinatorProjectSpaceError("invalid_project_space_input");
	}
	if (scopeId === null && remotes.length) {
		throw new CoordinatorProjectSpaceError("invalid_project_space_input");
	}
	return {
		groupId,
		projectName,
		scopeId,
		remotesJson: JSON.stringify(remotes),
		effectId,
		actorId: cleanText(input.actorId, MAX_TEXT),
	};
}

const CURRENT_SCOPE = `(SELECT scope_id FROM ${RECORDS} WHERE group_id = ?1 AND project_name = ?2)`;

/**
 * Current members of the active Spaces a change touches whose last presence in the group does not
 * advertise the record feature. A device that never reported presence counts as older. Current
 * means what isCurrentScopeMember checks: an active row at the Space's epoch, bound to its source.
 */
const OLDER_MEMBER = `SELECT 1 FROM coordinator_scope_memberships m
	JOIN coordinator_scopes s ON s.scope_id = m.scope_id AND s.status = 'active'
	WHERE m.status = 'active'
		AND m.membership_epoch >= s.membership_epoch
		AND (m.group_id IS NULL OR m.group_id IS s.group_id)
		AND (m.coordinator_id IS NULL OR m.coordinator_id IS s.coordinator_id)
		AND (m.manifest_issuer_device_id IS NULL OR m.manifest_issuer_device_id IS s.manifest_issuer_device_id)
		AND (m.manifest_hash IS NULL OR m.manifest_hash IS s.manifest_hash)
		AND (m.scope_id = ?3 OR m.scope_id = ${CURRENT_SCOPE})
		AND NOT EXISTS (
			SELECT 1 FROM presence_records p,
				json_each(
					CASE WHEN json_valid(p.capabilities_json) THEN p.capabilities_json ELSE '{}' END,
					'$.sync_features'
				) f
			WHERE p.group_id = ?1 AND p.device_id = m.device_id
				AND f.type = 'text' AND f.value = '${PROJECT_SPACE_RECORDS_FEATURE}'
		)`;

const UNCHANGED = `(?3 IS NULL AND ${CURRENT_SCOPE} IS NULL)
	OR EXISTS (
		SELECT 1 FROM ${RECORDS}
		WHERE group_id = ?1 AND project_name = ?2 AND scope_id = ?3 AND approved_remotes_json = ?4
	)`;

/**
 * The change this effect id recorded, only when it is this request's. Two requests that reuse an
 * effect id can both miss the first lookup, and the one whose change was not recorded must not
 * apply the other's.
 */
const THIS_REQUEST = `c.effect_id = ?5 AND c.group_id = ?1 AND c.project_name = ?2
	AND c.to_scope_id IS ?3 AND c.approved_remotes_json = ?4`;

const ACTIVE_DESTINATION = `?3 IS NULL OR EXISTS (
	SELECT 1 FROM coordinator_scopes
	WHERE scope_id = ?3 AND group_id = ?1 AND status = 'active'
)`;

/** The statements that record one change and apply it to the Project's record, in order. */
function setProjectSpaceStatements(input: NormalizedInput, now: string): SqlStatement[] {
	const values = [
		input.groupId,
		input.projectName,
		input.scopeId,
		input.remotesJson,
		input.effectId,
		input.actorId,
		now,
	];
	return [
		positional(
			`INSERT INTO ${CHANGES} (group_id, revision, effect_id, project_name, from_scope_id,
					to_scope_id, approved_remotes_json, actor_type, actor_id, created_at)
				SELECT ?1, COALESCE((SELECT MAX(revision) FROM ${CHANGES} WHERE group_id = ?1), 0) + 1,
					?5, ?2, ${CURRENT_SCOPE}, ?3, ?4, 'admin', ?6, ?7
				WHERE NOT EXISTS (SELECT 1 FROM ${CHANGES} WHERE effect_id = ?5)
					AND (${ACTIVE_DESTINATION})
					AND NOT (${UNCHANGED})
					AND NOT EXISTS (${OLDER_MEMBER})`,
			values,
		),
		// Applies the change this effect inserted only while it is the group's latest change, so a
		// replay of an older effect cannot overwrite a newer record.
		positional(
			`INSERT INTO ${RECORDS} (group_id, project_name, scope_id, approved_remotes_json,
					revision, updated_at)
				SELECT group_id, project_name, to_scope_id, approved_remotes_json, revision, created_at
				FROM ${CHANGES} c
				WHERE ${THIS_REQUEST} AND c.to_scope_id IS NOT NULL
					AND c.revision = (SELECT MAX(revision) FROM ${CHANGES} WHERE group_id = c.group_id)
				ON CONFLICT (group_id, project_name) DO UPDATE SET
					scope_id = excluded.scope_id,
					approved_remotes_json = excluded.approved_remotes_json,
					revision = excluded.revision,
					updated_at = excluded.updated_at`,
			values,
		),
		positional(
			`DELETE FROM ${RECORDS}
				WHERE group_id = ?1 AND project_name = ?2
					AND EXISTS (
						SELECT 1 FROM ${CHANGES} c
						WHERE ${THIS_REQUEST} AND c.to_scope_id IS NULL
							AND c.revision > ${RECORDS}.revision
					)`,
			values,
		),
	];
}

/** Reads the change an effect id recorded, if any. */
function changeByEffectStatement(effectId: string): SqlStatement {
	return positional(`SELECT * FROM ${CHANGES} WHERE effect_id = ?1`, [effectId]);
}

/** Checks, in order, why a change with this input was not recorded. */
function refusalStatements(input: NormalizedInput): Array<[ProjectSpaceErrorCode, SqlStatement]> {
	const values = [input.groupId, input.projectName, input.scopeId, input.remotesJson];
	return [
		[
			"project_space_scope_not_found",
			positional(`SELECT NOT (${ACTIVE_DESTINATION}) AS refused`, values),
		],
		["project_space_unchanged", positional(`SELECT (${UNCHANGED}) AS refused`, values)],
		[
			"project_space_older_members",
			positional(`SELECT EXISTS (${OLDER_MEMBER}) AS refused`, values),
		],
	];
}

function listProjectSpacesStatement(groupId: string, scopeIds?: readonly string[]): SqlStatement {
	if (!scopeIds) {
		return positional(`SELECT * FROM ${RECORDS} WHERE group_id = ?1 ORDER BY project_name`, [
			groupId,
		]);
	}
	return positional(
		`SELECT * FROM ${RECORDS}
			WHERE group_id = ?1 AND scope_id IN (SELECT value FROM json_each(?2))
			ORDER BY project_name`,
		[groupId, JSON.stringify(scopeIds)],
	);
}

function listProjectSpaceChangesStatement(
	input: CoordinatorListProjectSpaceChangesInput,
): SqlStatement {
	const limit = Math.min(Math.max(1, Math.trunc(input.limit ?? MAX_LIST)), MAX_LIST);
	return positional(
		`SELECT * FROM ${CHANGES}
			WHERE group_id = ?1 AND revision > ?2
				AND (from_scope_id IN (SELECT value FROM json_each(?3))
					OR to_scope_id IN (SELECT value FROM json_each(?3)))
			ORDER BY revision LIMIT ?4`,
		[
			input.groupId,
			Math.max(0, Math.trunc(input.afterRevision ?? 0)),
			JSON.stringify(input.scopeIds),
			limit,
		],
	);
}

interface RecordRow {
	group_id: string;
	project_name: string;
	scope_id: string;
	approved_remotes_json: string;
	revision: number;
	updated_at: string;
}

interface ChangeRow extends Omit<CoordinatorProjectSpaceChange, "approved_remotes"> {
	approved_remotes_json: string;
}

function projectSpaceRecordFromRow(row: RecordRow): CoordinatorProjectSpaceRecord {
	const { approved_remotes_json, ...rest } = row;
	return { ...rest, approved_remotes: JSON.parse(approved_remotes_json) as string[] };
}

function projectSpaceChangeFromRow(row: ChangeRow): CoordinatorProjectSpaceChange {
	const { approved_remotes_json, ...rest } = row;
	return { ...rest, approved_remotes: JSON.parse(approved_remotes_json) as string[] };
}

/** A replayed effect id must repeat the same request. */
function assertSameProjectSpaceRequest(
	change: CoordinatorProjectSpaceChange,
	input: NormalizedInput,
): void {
	const same =
		change.group_id === input.groupId &&
		change.project_name === input.projectName &&
		change.to_scope_id === input.scopeId &&
		JSON.stringify(change.approved_remotes) === input.remotesJson;
	if (!same) throw new CoordinatorProjectSpaceError("project_space_effect_conflict");
}

/** How a coordinator store runs this module's statements. */
export interface ProjectSpaceSql {
	/** Runs the statements in order, all or none. */
	transaction(statements: readonly SqlStatement[]): Promise<void>;
	get<T>(statement: SqlStatement): Promise<T | null>;
	all<T>(statement: SqlStatement): Promise<T[]>;
}

/**
 * Records a Project's Space, or that it is in none, and returns the change. Replaying an effect
 * id with the same request returns its original change.
 */
export async function setProjectSpace(
	sql: ProjectSpaceSql,
	input: CoordinatorSetProjectSpaceInput,
	now = new Date().toISOString(),
): Promise<CoordinatorProjectSpaceChange> {
	const normalized = normalizeSetProjectSpaceInput(input);
	const prior = await sql.get<ChangeRow>(changeByEffectStatement(normalized.effectId));
	if (!prior) await sql.transaction(setProjectSpaceStatements(normalized, now));
	const row = prior ?? (await sql.get<ChangeRow>(changeByEffectStatement(normalized.effectId)));
	if (row) {
		const change = projectSpaceChangeFromRow(row);
		assertSameProjectSpaceRequest(change, normalized);
		return change;
	}
	for (const [code, statement] of refusalStatements(normalized)) {
		const result = await sql.get<{ refused: number }>(statement);
		if (result?.refused) throw new CoordinatorProjectSpaceError(code);
	}
	throw new Error("Project-to-Space change was not recorded.");
}

export async function listProjectSpaces(
	sql: ProjectSpaceSql,
	groupId: string,
	scopeIds?: readonly string[],
): Promise<CoordinatorProjectSpaceRecord[]> {
	const rows = await sql.all<RecordRow>(listProjectSpacesStatement(groupId, scopeIds));
	return rows.map(projectSpaceRecordFromRow);
}

export async function listProjectSpaceChanges(
	sql: ProjectSpaceSql,
	input: CoordinatorListProjectSpaceChangesInput,
): Promise<CoordinatorProjectSpaceChange[]> {
	const rows = await sql.all<ChangeRow>(listProjectSpaceChangesStatement(input));
	return rows.map(projectSpaceChangeFromRow);
}
