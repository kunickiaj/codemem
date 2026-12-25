/**
 * Reads the Project names a 0.51 device held for its Space moves. Nothing writes these rows any
 * more. A committed move still suggests a Project record and blocks renaming its names.
 */
import type { AttachmentKey } from "./coordinator-source-attachment-types.js";
import type { Database } from "./db.js";
import {
	attachmentKeyJson,
	readInstalledAttachmentKeys,
	readLegacySourceHistoryGroup,
} from "./legacy-source-history-store.js";
import { tableExists } from "./schema-lookups.js";

const PRIVATE = "legacy_source_private_assignments";

function installationName(name: string): string | null {
	return name === "" ? null : name;
}

/**
 * Every committed attachment of one older Space installed here, with the Project name this
 * device holds for it. Both the initiator and a participant that pulled the name have it. A
 * null `projectName` with `named: false` means this device never received the name.
 */
export function readCommittedSpaceAttachments(db: Database, sourceScopeId: string | null) {
	if (!sourceScopeId) return [];
	const groupId = readLegacySourceHistoryGroup(db, sourceScopeId);
	if (!groupId) return [];
	return readInstalledAttachmentKeys(db, groupId, sourceScopeId)
		.filter(({ state }) => state === "committed")
		.map(({ key }) => {
			const assignment = readPrivateProjectAssignment(db, key);
			return { key, named: assignment !== null, projectName: assignment?.projectName ?? null };
		});
}

/** Reads local storage only. This does not authorize a send or an acknowledgement. */
export function readPrivateProjectAssignment(db: Database, key: AttachmentKey) {
	if (!tableExists(db, PRIVATE)) return null;
	const row = db
		.prepare<
			[string, string],
			{
				project_name: string;
				unnamed_before_binding: number | null;
			}
		>(`SELECT p.project_name, p.unnamed_before_binding
		FROM ${PRIVATE} p JOIN legacy_source_cutoff_attempts a USING(attempt_id)
		WHERE a.attempt_id = ? AND a.attachment_key_json = ?
	`)
		.get(key.attemptId, attachmentKeyJson(key));
	return row
		? {
				projectName: installationName(row.project_name),
				unnamedBeforeBinding: row.unnamed_before_binding,
			}
		: null;
}
