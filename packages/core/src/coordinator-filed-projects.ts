/**
 * The Project records that name a Space, and the check that they are still the ones an admin
 * reviewed. Who is in a Space and which Projects are filed in it are written separately, so a
 * write to the one checks, in its own batch, the reviewed state of the other.
 */
import type { AuthLinkBackend, AuthLinkStatement } from "./coordinator-auth-link.js";
import { snapshotGuard } from "./coordinator-auth-read-set.js";

export interface FiledProject {
	readonly projectName: string;
	/** The revision of the Project's record. */
	readonly revision: number;
}

interface FiledSpace {
	readonly groupId: string;
	readonly scopeId: string;
}

/** The records naming one Space. A roster edit reviews several. */
export interface SpaceFiledProjects {
	readonly scopeId: string;
	readonly projects: readonly FiledProject[];
}

/** The longest reviewed list that a write takes. */
export const MAX_FILED_PROJECTS = 1_000;
const MAX_PROJECT_NAME = 256;

const OF_SPACE = "main.coordinator_project_spaces WHERE group_id = ? AND scope_id = ?";

const validProject = ({ projectName, revision }: FiledProject) =>
	projectName.length >= 1 &&
	projectName.length <= MAX_PROJECT_NAME &&
	!projectName.includes("\0") &&
	Number.isSafeInteger(revision) &&
	revision >= 1;

/** What is wrong with the form of a reviewed list, or null when nothing is. */
export function filedProjectsProblem(
	projects: readonly FiledProject[],
): "invalid" | "too_large" | null {
	if (projects.length > MAX_FILED_PROJECTS) return "too_large";
	const names = new Set(projects.map(({ projectName }) => projectName));
	return names.size === projects.length && projects.every(validProject) ? null : "invalid";
}

type ProjectReader = Required<Pick<AuthLinkBackend, "readBatch">>;

/** The records that name the Space, by Project name. */
export async function readFiledProjects(
	backend: ProjectReader,
	{ groupId, scopeId }: FiledSpace,
): Promise<FiledProject[]> {
	const [found] = await readFiledProjectsOf(backend, groupId, [scopeId]);
	return found ? [...found.projects] : [];
}

/** The same for several Spaces, in one read batch. */
export async function readFiledProjectsOf(
	backend: ProjectReader,
	groupId: string,
	scopeIds: readonly string[],
): Promise<SpaceFiledProjects[]> {
	// D1 refuses an empty batch.
	if (scopeIds.length === 0) return [];
	const found = await backend.readBatch<FiledProject>(
		scopeIds.map((scopeId) => ({
			// The plus keeps SQLite on the index for the Space. Sorting by the bare column makes it read
			// every Project of the group, once per Space.
			sql: `SELECT project_name AS projectName, revision FROM ${OF_SPACE} ORDER BY +project_name`,
			values: [groupId, scopeId],
		})),
	);
	return scopeIds.map((scopeId, index) => ({
		scopeId,
		projects: (found[index] ?? []).map(({ projectName, revision }) => ({ projectName, revision })),
	}));
}

/**
 * An SQL condition: the records naming the Space are exactly the reviewed ones, each at its
 * reviewed revision. The list must have passed `filedProjectsProblem`, which refuses a name twice.
 */
export function filedProjectsAsReviewed(
	{ groupId, scopeId }: FiledSpace,
	reviewed: readonly FiledProject[],
): AuthLinkStatement {
	return {
		sql: `(SELECT count(*) FROM ${OF_SPACE}) = ? AND NOT EXISTS (
		 SELECT 1 FROM json_each(?) reviewed WHERE NOT EXISTS (
		  SELECT 1 FROM ${OF_SPACE}
		   AND project_name = json_extract(reviewed.value, '$.projectName')
		   AND revision = json_extract(reviewed.value, '$.revision')))`,
		values: [groupId, scopeId, reviewed.length, JSON.stringify(reviewed), groupId, scopeId],
	};
}

/**
 * A guard for the batch that changes who is in the Space. It aborts the batch, as a changed read
 * does, unless the records naming the Space are as reviewed.
 */
export function filedProjectsGuard(
	space: FiledSpace,
	reviewed: readonly FiledProject[],
): AuthLinkStatement {
	return snapshotGuard(filedProjectsAsReviewed(space, reviewed));
}
