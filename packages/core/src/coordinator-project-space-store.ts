/**
 * SQL shared by the SQLite and D1 coordinator stores for ADR 0009 Project-to-Space records.
 * Each change is one conditional insert, so both stores apply the same checks atomically: the
 * next revision, a fresh effect id, an active destination Space in the group, the record revision
 * the caller read when it gives one, the affected Spaces' members and the Project's last change an
 * admin reviewed when it gives them, a real change, active source Spaces in the group, and no active
 * member of an affected Space whose last presence lacks the record feature.
 *
 * Source Spaces are where the admin's preview found the Project's memories besides the old Space.
 * The coordinator cannot see memories, so the admin names them, and their members read the change
 * as they would a move out of the old Space: authors refile and other members drop their copies.
 */
import {
	audienceAsReviewedSql,
	type ReviewedSpaceMember,
	reviewedAudienceJson,
} from "./coordinator-project-space-audience.js";
import { usableDeviceIdSql } from "./coordinator-scope-authorization.js";
import { isReservedSpaceId } from "./reserved-space-ids.js";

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
	/** Other Spaces the Project's memories sat in when the change was written. */
	source_scope_ids: string[];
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
	/**
	 * The revision of the Project's record the caller read, or null when it saw none. When given,
	 * the change is refused unless the record is still at that revision. Omitted means no check.
	 */
	expectedRevision?: number | null;
	/**
	 * Other Spaces the Project's memories sit in, which the change also notifies. Each must be an
	 * active Space in the group, and none the destination. Omitted means none.
	 */
	sourceScopeIds?: readonly string[];
	/**
	 * Every current member of the old, new and source Spaces, as the admin's preview read them. When
	 * given, the change is refused unless those Spaces still have exactly these members. Omitted
	 * means no check.
	 */
	reviewedAudience?: readonly ReviewedSpaceMember[];
	/**
	 * The Project's last change when the admin's preview read it (`lastProjectSpaceChange`), or null
	 * when it had none. Required with `reviewedAudience`: a Project without a record looks the same
	 * before and after another admin files it and deletes the record, and only this tells them apart.
	 */
	reviewedLastChange?: number | null;
	/**
	 * The access revision of each affected Space as the admin's preview read it, or null for a
	 * Space without managed access. When given, the change is refused unless each affected Space is
	 * listed with the revision it has now, so any access change saved since the preview refuses the
	 * write. Needs `reviewedAudience`.
	 */
	reviewedAccessRevisions?: readonly ReviewedSpaceRevision[];
}

export interface ReviewedSpaceRevision {
	scope_id: string;
	revision: number | null;
}

export interface CoordinatorListProjectSpaceChangesInput {
	groupId: string;
	/** Only changes that moved a Project into or out of one of these Spaces, or named it a source. */
	scopeIds: readonly string[];
	afterRevision?: number;
	limit?: number;
}

export type ProjectSpaceErrorCode =
	| "invalid_project_space_input"
	| "project_space_effect_conflict"
	| "project_space_scope_not_found"
	| "project_space_unchanged"
	| "project_space_revision_conflict"
	| "project_space_audience_changed"
	| "project_space_older_members"
	/** An adopted group takes a Space only from a write that checks access revisions. */
	| "codemem_update_required";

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
	/** Whether the change is conditional, and the revision it expects (null: no record). */
	conditional: 0 | 1;
	expectedRevision: number | null;
	sourcesJson: string;
	/** The reviewed members, or null for no check of them or of the reviewed last change. */
	audienceJson: string | null;
	lastChange: number | null;
	/** The reviewed access revisions, or null for no check of them. */
	revisionsJson: string | null;
}

const RECORDS = "coordinator_project_spaces";
const CHANGES = "coordinator_project_space_changes";
const MAX_TEXT = 256;
const MAX_EFFECT_ID = 128;
const MAX_REMOTES = 64;
const MAX_SOURCES = 64;
/** The old Space, the new one and the sources. */
const MAX_REVIEWED_SPACES = MAX_SOURCES + 2;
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

/** The source Spaces, sorted and without repeats, or null when they are not valid. */
function normalizeSources(
	sources: readonly string[] | undefined,
	destination: string | null,
): string[] | null {
	if (sources === undefined) return [];
	if (!Array.isArray(sources) || sources.length > MAX_SOURCES) return null;
	const cleaned = sources.map((scopeId) => cleanText(scopeId, MAX_TEXT));
	if (cleaned.some((id) => id === null || id === destination || isReservedSpaceId(id))) return null;
	return [...new Set(cleaned as string[])].sort();
}

const isRevision = (value: unknown): value is number =>
	Number.isSafeInteger(value) && (value as number) >= 1;

/** The reviewed revisions as the statement reads them, or null when a Space is named twice. */
function reviewedRevisionsJson(revisions: unknown): string | null {
	if (!Array.isArray(revisions) || revisions.length > MAX_REVIEWED_SPACES) return null;
	const spaces = new Map<string, number | null>();
	for (const item of revisions as Array<Partial<ReviewedSpaceRevision> | null>) {
		const { scope_id: scopeId, revision } = item ?? {};
		if (typeof scopeId !== "string" || !scopeId || spaces.has(scopeId)) return null;
		if (revision !== null && !isRevision(revision)) return null;
		spaces.set(scopeId, revision);
	}
	return JSON.stringify([...spaces].map(([scope_id, revision]) => ({ scope_id, revision })));
}

/** What the reviewed write checks, or nulls for what the caller doesn't give. */
async function normalizeReview(
	input: CoordinatorSetProjectSpaceInput,
): Promise<Pick<NormalizedInput, "audienceJson" | "lastChange" | "revisionsJson">> {
	const { reviewedAudience, reviewedLastChange: lastChange, reviewedAccessRevisions } = input;
	const revisionsJson =
		reviewedAccessRevisions === undefined ? null : reviewedRevisionsJson(reviewedAccessRevisions);
	const badRevisions =
		reviewedAccessRevisions !== undefined &&
		(revisionsJson === null || reviewedAudience === undefined);
	if (badRevisions) throw new CoordinatorProjectSpaceError("invalid_project_space_input");
	if (reviewedAudience === undefined)
		return { audienceJson: null, lastChange: null, revisionsJson };
	const audienceJson = await reviewedAudienceJson(reviewedAudience);
	if (audienceJson === null || (lastChange !== null && !isRevision(lastChange)))
		throw new CoordinatorProjectSpaceError("invalid_project_space_input");
	return { audienceJson, lastChange, revisionsJson };
}

function normalizeSetProjectSpaceInput(
	input: CoordinatorSetProjectSpaceInput,
): Omit<NormalizedInput, "audienceJson" | "lastChange" | "revisionsJson"> {
	const groupId = cleanText(input.groupId, MAX_TEXT);
	const projectName = cleanText(input.projectName, MAX_TEXT);
	const effectId = cleanText(input.effectId, MAX_EFFECT_ID);
	const scopeId = input.scopeId === null ? null : cleanText(input.scopeId, MAX_TEXT);
	const remotes = normalizeRemotes(input.approvedRemotes);
	const sources = normalizeSources(input.sourceScopeIds, scopeId);
	if (
		!groupId ||
		!projectName ||
		!effectId ||
		(input.scopeId !== null && (!scopeId || isReservedSpaceId(scopeId))) ||
		!remotes ||
		!sources
	) {
		throw new CoordinatorProjectSpaceError("invalid_project_space_input");
	}
	if (scopeId === null && remotes.length) {
		throw new CoordinatorProjectSpaceError("invalid_project_space_input");
	}
	const expected = input.expectedRevision;
	if (expected != null && !isRevision(expected)) {
		throw new CoordinatorProjectSpaceError("invalid_project_space_input");
	}
	return {
		groupId,
		projectName,
		scopeId,
		remotesJson: JSON.stringify(remotes),
		effectId,
		actorId: cleanText(input.actorId, MAX_TEXT),
		conditional: expected === undefined ? 0 : 1,
		expectedRevision: expected ?? null,
		sourcesJson: JSON.stringify(sources),
	};
}

const CURRENT_SCOPE = `(SELECT scope_id FROM ${RECORDS} WHERE group_id = ?1 AND project_name = ?2)`;

/**
 * Current members of the active Spaces a change touches: the old, new and source Spaces. Current
 * means what isCurrentScopeMember checks: an active row at the Space's epoch, bound to its source.
 */
const AFFECTED_MEMBERS = `FROM coordinator_scope_memberships m
	JOIN coordinator_scopes s ON s.scope_id = m.scope_id AND s.status = 'active'
	WHERE m.status = 'active' AND ${usableDeviceIdSql("m.device_id")}
		AND m.membership_epoch >= s.membership_epoch
		AND (m.group_id IS NULL OR m.group_id IS s.group_id)
		AND (m.coordinator_id IS NULL OR m.coordinator_id IS s.coordinator_id)
		AND (m.manifest_issuer_device_id IS NULL OR m.manifest_issuer_device_id IS s.manifest_issuer_device_id)
		AND (m.manifest_hash IS NULL OR m.manifest_hash IS s.manifest_hash)
		AND (m.scope_id = ?3 OR m.scope_id = ${CURRENT_SCOPE}
			OR m.scope_id IN (SELECT value FROM json_each(?10)))`;

/**
 * An affected member whose last presence in the group does not advertise the record feature. A
 * device that never reported presence counts as older.
 */
const OLDER_MEMBER = `SELECT 1 ${AFFECTED_MEMBERS}
		AND NOT EXISTS (
			SELECT 1 FROM presence_records p,
				json_each(
					CASE WHEN json_valid(p.capabilities_json) THEN p.capabilities_json ELSE '{}' END,
					'$.sync_features'
				) f
			WHERE p.group_id = ?1 AND p.device_id = m.device_id
				AND f.type = 'text' AND f.value = '${PROJECT_SPACE_RECORDS_FEATURE}'
		)`;

/**
 * Deleting a record that doesn't exist changes nothing. Writing the record it already has does: the
 * new revision reaches the devices in its Space and in each source Space. Each files its own
 * memories that sit outside the record's Space, and drops other authors' copies in the source
 * Spaces, as after any change.
 */
const UNCHANGED = `?3 IS NULL AND ${CURRENT_SCOPE} IS NULL`;

/**
 * The change this effect id recorded, only when it is this request's. Two requests that reuse an
 * effect id can both miss the first lookup, and the one whose change was not recorded must not
 * apply the other's.
 */
const THIS_REQUEST = `c.effect_id = ?5 AND c.group_id = ?1 AND c.project_name = ?2
	AND c.to_scope_id IS ?3 AND c.approved_remotes_json = ?4 AND c.source_scope_ids_json = ?10`;

/** The record is at the revision the caller read, or the caller asked for no check. */
const EXPECTED_REVISION = `?8 = 0 OR (SELECT revision FROM ${RECORDS}
	WHERE group_id = ?1 AND project_name = ?2) IS ?9`;

/** The latest change to one Project. Its history keeps the changes that deleted a record. */
const lastChangeSql = (groupId: string, projectName: string) =>
	`SELECT MAX(revision) FROM ${CHANGES} WHERE group_id = ${groupId} AND project_name = ${projectName}`;

/** Nothing changed the Project since the admin reviewed it, or the caller asked for no check. */
const LAST_CHANGE_AS_REVIEWED = `?11 IS NULL OR (${lastChangeSql("?1", "?2")}) IS ?12`;

/** The affected Spaces have the members the admin reviewed, or the caller asked for no check. */
const AUDIENCE_AS_REVIEWED = `?11 IS NULL OR (${audienceAsReviewedSql(AFFECTED_MEMBERS, {
	audience: "?11",
	groupId: "?1",
})})`;

const ACTIVE_DESTINATION = `?3 IS NULL OR EXISTS (
	SELECT 1 FROM coordinator_scopes
	WHERE scope_id = ?3 AND group_id = ?1 AND status = 'active'
)`;

/** Every source Space is an active Space in the group. */
const ACTIVE_SOURCES = `NOT EXISTS (
	SELECT 1 FROM json_each(?10) source
	WHERE NOT EXISTS (
		SELECT 1 FROM coordinator_scopes
		WHERE scope_id = source.value AND group_id = ?1 AND status = 'active'
	)
)`;

/**
 * Each affected Space, old, new and source, is listed with the revision it has now, or the caller
 * asked for no check.
 */
const ACCESS_AS_REVIEWED = `?13 IS NULL OR NOT EXISTS (
	SELECT 1 FROM (
		SELECT ?3 AS scope_id UNION SELECT ${CURRENT_SCOPE} UNION SELECT value FROM json_each(?10)
	) affected
	WHERE affected.scope_id IS NOT NULL AND NOT EXISTS (
		SELECT 1 FROM json_each(?13) reviewed
		WHERE json_extract(reviewed.value, '$.scope_id') = affected.scope_id
			AND json_extract(reviewed.value, '$.revision') IS (
				SELECT revision FROM coordinator_managed_scopes WHERE scope_id = affected.scope_id
			)
	)
)`;

/**
 * An adopted group manages access itself, so there a write that sets a Space has to check access
 * revisions. A deletion only withdraws access.
 */
const lacksAccessCheck = ({ scopeId, revisionsJson }: NormalizedInput) =>
	scopeId !== null && revisionsJson === null;

const GROUP_NOT_ADOPTED = `NOT EXISTS (
	SELECT 1 FROM coordinator_group_access WHERE group_id = ?1 AND state = 'adopted'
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
		input.conditional,
		input.expectedRevision,
		input.sourcesJson,
		input.audienceJson,
		input.lastChange,
		input.revisionsJson,
	];
	return [
		positional(
			`INSERT INTO ${CHANGES} (group_id, revision, effect_id, project_name, from_scope_id,
					to_scope_id, source_scope_ids_json, approved_remotes_json, actor_type, actor_id,
					created_at)
				SELECT ?1, COALESCE((SELECT MAX(revision) FROM ${CHANGES} WHERE group_id = ?1), 0) + 1,
					?5, ?2, ${CURRENT_SCOPE}, ?3, ?10, ?4, 'admin', ?6, ?7
				WHERE NOT EXISTS (SELECT 1 FROM ${CHANGES} WHERE effect_id = ?5)
					AND (${ACTIVE_DESTINATION})
					AND (${ACTIVE_SOURCES})
					AND (${EXPECTED_REVISION})
					AND (${LAST_CHANGE_AS_REVIEWED})
					AND (${AUDIENCE_AS_REVIEWED})
					AND (${ACCESS_AS_REVIEWED})
					AND (${lacksAccessCheck(input) ? GROUP_NOT_ADOPTED : "1"})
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
	const values = [
		input.groupId,
		input.projectName,
		input.scopeId,
		input.remotesJson,
		null,
		null,
		null,
		input.conditional,
		input.expectedRevision,
		input.sourcesJson,
		input.audienceJson,
		input.lastChange,
		input.revisionsJson,
	];
	const update: Array<[ProjectSpaceErrorCode, SqlStatement]> = lacksAccessCheck(input)
		? [
				[
					"codemem_update_required",
					positional(`SELECT NOT (${GROUP_NOT_ADOPTED}) AS refused`, values),
				],
			]
		: [];
	return [
		...update,
		[
			"project_space_scope_not_found",
			positional(`SELECT NOT ((${ACTIVE_DESTINATION}) AND (${ACTIVE_SOURCES})) AS refused`, values),
		],
		["project_space_unchanged", positional(`SELECT (${UNCHANGED}) AS refused`, values)],
		[
			"project_space_revision_conflict",
			positional(
				`SELECT NOT ((${EXPECTED_REVISION}) AND (${LAST_CHANGE_AS_REVIEWED})) AS refused`,
				values,
			),
		],
		[
			"project_space_audience_changed",
			positional(
				`SELECT NOT ((${AUDIENCE_AS_REVIEWED}) AND (${ACCESS_AS_REVIEWED})) AS refused`,
				values,
			),
		],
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
					OR to_scope_id IN (SELECT value FROM json_each(?3))
					OR EXISTS (SELECT 1 FROM json_each(source_scope_ids_json) source
						WHERE source.value IN (SELECT value FROM json_each(?3))))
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

interface ChangeRow
	extends Omit<CoordinatorProjectSpaceChange, "approved_remotes" | "source_scope_ids"> {
	approved_remotes_json: string;
	source_scope_ids_json: string;
}

function projectSpaceRecordFromRow(row: RecordRow): CoordinatorProjectSpaceRecord {
	const { approved_remotes_json, ...rest } = row;
	return { ...rest, approved_remotes: JSON.parse(approved_remotes_json) as string[] };
}

function projectSpaceChangeFromRow(row: ChangeRow): CoordinatorProjectSpaceChange {
	const { approved_remotes_json, source_scope_ids_json, ...rest } = row;
	return {
		...rest,
		source_scope_ids: JSON.parse(source_scope_ids_json) as string[],
		approved_remotes: JSON.parse(approved_remotes_json) as string[],
	};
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
		JSON.stringify(change.approved_remotes) === input.remotesJson &&
		JSON.stringify(change.source_scope_ids) === input.sourcesJson;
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
 * id with the same request returns its original change, even once the revision it expected is
 * stale: the change it made is what moved the record on.
 */
export async function setProjectSpace(
	sql: ProjectSpaceSql,
	input: CoordinatorSetProjectSpaceInput,
	now = new Date().toISOString(),
): Promise<CoordinatorProjectSpaceChange> {
	const normalized = {
		...normalizeSetProjectSpaceInput(input),
		...(await normalizeReview(input)),
	};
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

/** The revision of the Project's last change, a deletion included, or null when it has none. */
export function listSpaceAccessRevisions(
	sql: ProjectSpaceSql,
	groupId: string,
): Promise<Array<{ scope_id: string; revision: number }>> {
	return sql.all(
		positional(
			`SELECT scope_id, revision FROM coordinator_managed_scopes
				WHERE group_id = ?1 ORDER BY scope_id`,
			[groupId],
		),
	);
}

export async function lastProjectSpaceChange(
	sql: ProjectSpaceSql,
	groupId: string,
	projectName: string,
): Promise<number | null> {
	const row = await sql.get<{ revision: number | null }>(
		positional(`SELECT (${lastChangeSql("?1", "?2")}) AS revision`, [groupId, projectName.trim()]),
	);
	return row?.revision ?? null;
}

export async function listProjectSpaceChanges(
	sql: ProjectSpaceSql,
	input: CoordinatorListProjectSpaceChangesInput,
): Promise<CoordinatorProjectSpaceChange[]> {
	const rows = await sql.all<ChangeRow>(listProjectSpaceChangesStatement(input));
	return rows.map(projectSpaceChangeFromRow);
}
