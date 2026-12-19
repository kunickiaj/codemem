/**
 * Records the Projects a share gives a managed Space (ADR 0009 Decision 8): one coordinator record
 * per Project name its memories carry, all naming that Space. A memory travels in a coordinator
 * Space only where its Project's record puts it, so a share that wrote no record would carry
 * nothing.
 */
import { createHash } from "node:crypto";
import type { CoordinatorProjectSpaceRecord } from "./coordinator-project-space-store.js";

/** A name is already recorded in another Space. Moving it is a separate, previewed change. */
export const PROJECT_RECORDED_ELSEWHERE = "project_recorded_elsewhere";

export interface RecordProjectSpacesInput {
	groupId: string;
	scopeId: string;
	projectNames: readonly string[];
	/** The remote form of the Project's repository identity, or null when it has no network remote. */
	approvedRemote: string | null;
	operationId: string;
}

/** The coordinator admin calls that read and write a group's records. */
export interface ProjectSpaceRecordClient {
	list(groupId: string): Promise<CoordinatorProjectSpaceRecord[]>;
	/** Returns "unchanged" when the record already says exactly this. */
	set(input: {
		groupId: string;
		projectName: string;
		scopeId: string;
		approvedRemotes: string[];
		effectId: string;
	}): Promise<"recorded" | "unchanged">;
}

/** The same request always gets the same effect id, so a replay after a crash repeats nothing. */
function recordEffectId(input: RecordProjectSpacesInput, name: string, remotes: string[]): string {
	const digest = createHash("sha256")
		.update(JSON.stringify([input.operationId, input.scopeId, name, remotes]))
		.digest("hex");
	return `project-record:${digest.slice(0, 40)}`;
}

/**
 * Records every name in the Space, keeping the remotes an existing record there already approves.
 * Refuses before writing anything when a name is recorded in another Space.
 */
export async function recordProjectSpacesWith(
	client: ProjectSpaceRecordClient,
	input: RecordProjectSpacesInput,
): Promise<void> {
	const records = new Map(
		(await client.list(input.groupId)).map((record) => [record.project_name, record]),
	);
	const names = [...new Set(input.projectNames)];
	if (names.some((name) => (records.get(name)?.scope_id ?? input.scopeId) !== input.scopeId))
		throw new Error(PROJECT_RECORDED_ELSEWHERE);
	for (const name of names) {
		const current = records.get(name)?.approved_remotes ?? [];
		const remotes = [
			...new Set([...current, ...(input.approvedRemote ? [input.approvedRemote] : [])]),
		];
		remotes.sort();
		const unchanged =
			records.has(name) && JSON.stringify([...current].sort()) === JSON.stringify(remotes);
		if (unchanged) continue;
		await client.set({
			groupId: input.groupId,
			projectName: name,
			scopeId: input.scopeId,
			approvedRemotes: remotes,
			effectId: recordEffectId(input, name, remotes),
		});
	}
}
