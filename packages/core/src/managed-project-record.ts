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

/** Another admin changed a record twice while this device was writing it. The step retries. */
export const PROJECT_RECORD_CONFLICT = "project_space_revision_conflict";

/** The coordinator admin calls that read and write a group's records. */
export interface ProjectSpaceRecordClient {
	list(groupId: string): Promise<CoordinatorProjectSpaceRecord[]>;
	/**
	 * Writes the record only while it is at `expectedRevision` (null: no record). Returns
	 * "unchanged" when the coordinator wrote nothing, and "conflict" when the record moved on.
	 */
	set(input: {
		groupId: string;
		projectName: string;
		scopeId: string;
		approvedRemotes: string[];
		effectId: string;
		expectedRevision: number | null;
	}): Promise<"recorded" | "unchanged" | "conflict">;
}

type Records = Map<string, CoordinatorProjectSpaceRecord>;

/**
 * The same request always gets the same effect id, so a replay after a crash repeats nothing. The
 * revision it expected is left out: a replay of a write that applied finds the record at the
 * revision that write made, and the coordinator answers it with the original change.
 */
function recordEffectId(input: RecordProjectSpacesInput, name: string, remotes: string[]): string {
	const digest = createHash("sha256")
		.update(JSON.stringify([input.operationId, input.scopeId, name, remotes]))
		.digest("hex");
	return `project-record:${digest.slice(0, 40)}`;
}

async function readRecords(client: ProjectSpaceRecordClient, groupId: string): Promise<Records> {
	return new Map((await client.list(groupId)).map((record) => [record.project_name, record]));
}

function assertNotElsewhere(records: Records, names: readonly string[], scopeId: string): void {
	if (names.some((name) => (records.get(name)?.scope_id ?? scopeId) !== scopeId))
		throw new Error(PROJECT_RECORDED_ELSEWHERE);
}

/**
 * Writes one name's record from the records last read, keeping the remotes it already approves.
 * Refuses when those records put the name in another Space: after a re-read, a later name may have
 * moved, and its fresh revision alone would let this write move it back. Returns false when the
 * record changed since that read.
 */
async function writeRecord(
	client: ProjectSpaceRecordClient,
	input: RecordProjectSpacesInput,
	name: string,
	records: Records,
): Promise<boolean> {
	assertNotElsewhere(records, [name], input.scopeId);
	const current = records.get(name);
	const approved = current?.approved_remotes ?? [];
	const remotes = [
		...new Set([...approved, ...(input.approvedRemote ? [input.approvedRemote] : [])]),
	].sort();
	if (current && JSON.stringify([...approved].sort()) === JSON.stringify(remotes)) return true;
	const result = await client.set({
		groupId: input.groupId,
		projectName: name,
		scopeId: input.scopeId,
		approvedRemotes: remotes,
		effectId: recordEffectId(input, name, remotes),
		expectedRevision: current?.revision ?? null,
	});
	return result !== "conflict";
}

/**
 * Records every name in the Space, keeping the remotes an existing record there already approves.
 * Refuses before writing anything when a name is recorded in another Space. Each write holds only
 * while the record is as read: when another admin changed it, the records are read once more and
 * the name is checked and merged again. A second change fails the step.
 *
 * Every write first checks its name against the records last read, so a name another admin moved
 * after a re-read is refused too. Names written before such a refusal stay recorded in this Space,
 * each a complete record. A retry refuses before writing anything, so the step needs the admin to
 * resolve the moved name; nothing is left for it to finish.
 */
export async function recordProjectSpacesWith(
	client: ProjectSpaceRecordClient,
	input: RecordProjectSpacesInput,
): Promise<void> {
	let records = await readRecords(client, input.groupId);
	const names = [...new Set(input.projectNames)];
	assertNotElsewhere(records, names, input.scopeId);
	for (const name of names) {
		if (await writeRecord(client, input, name, records)) continue;
		records = await readRecords(client, input.groupId);
		if (!(await writeRecord(client, input, name, records)))
			throw new Error(PROJECT_RECORD_CONFLICT);
	}
}
