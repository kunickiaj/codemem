import type { Database } from "./db.js";

/** Every refusal reads the same, so it can't reveal which memory or label caused it. */
export class ProjectChangeUnavailableError extends Error {
	readonly code = "project_change_unavailable";
	constructor() {
		super(
			"Project change unavailable: codemem can't confirm that the same devices would keep receiving these memories. No memories changed.",
		);
		this.name = "ProjectChangeUnavailableError";
	}
}

/** The same refusal for the Space a folder's mapping chooses. */
export class ProjectMappingChangeUnavailableError extends Error {
	readonly code = "project_mapping_change_unavailable";
	constructor() {
		super(
			"Space change unavailable: codemem can't confirm that the same devices would keep receiving this folder's memories. No memories changed.",
		);
		this.name = "ProjectMappingChangeUnavailableError";
	}
}

/**
 * The same refusal for a memory shared before Spaces, which no record ties to the device that wrote
 * it. Moving one could send a copy whose author has since kept or forgotten the memory.
 */
export class LegacySharedReviewReassignmentUnavailableError extends Error {
	readonly code = "legacy_shared_review_reassignment_unavailable";
	constructor() {
		super(
			"Space change unavailable: codemem can't confirm which device wrote these older shared memories or who should receive them. No memories changed.",
		);
		this.name = "LegacySharedReviewReassignmentUnavailableError";
	}
}

/**
 * Whether the session has exactly this Project and no memory in it, forgotten ones included, has a
 * different label. Only a null label counts as missing: some readers use a blank one as the name.
 */
export function sessionIsInProject(db: Database, sessionId: number, project: string): boolean {
	const match = db
		.prepare(
			`SELECT 1 FROM sessions
			 WHERE id = ? AND project = ? AND NOT EXISTS (
				SELECT 1 FROM memory_items
				WHERE session_id = sessions.id AND memory_items.project <> sessions.project
			 )`,
		)
		.get(sessionId, project);
	return match !== undefined;
}
