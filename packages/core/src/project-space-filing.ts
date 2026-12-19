/**
 * Files a new memory by its Project's coordinator record (ADR 0009 Decision 5). A memory goes to
 * the recorded Space only when this device is a current member of it and the Project's name passes
 * the check for how it was set. Anything else stays on this device in Local only, which a device
 * with a coordinator never shares.
 */
import { type CoordinatorSyncConfig, coordinatorEnabled } from "./coordinator-sync-config.js";
import type { Database } from "./db.js";
import { projectNameFromRemote, repositoryIdentityFromMetadata } from "./project.js";
import { type CachedProjectSpace, readCachedProjectSpaces } from "./project-space-cache.js";
import { authorityId } from "./scope-membership-cache.js";
import { LOCAL_DEFAULT_SCOPE_ID } from "./scope-resolution.js";

/** Session metadata key for how its Project name was set. Only a chosen name is recorded. */
export const PROJECT_NAME_SOURCE_METADATA_KEY = "project_name_source";

/**
 * How a memory's Project name was set: chosen on purpose, derived from a Git remote, or derived
 * from a folder. Capture records only "chosen"; the other two are read from the session.
 */
export type ProjectNameSource = "chosen" | "remote" | "folder";

export interface SessionProjectEvidence {
	project: string | null;
	gitRemote: string | null;
	metadataJson: string | null;
}

export interface ProjectFiling {
	scopeId: string;
	nameSource: ProjectNameSource | null;
}

function parseMetadata(metadataJson: string | null): Record<string, unknown> {
	if (!metadataJson) return {};
	try {
		const parsed = JSON.parse(metadataJson) as unknown;
		return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}

/**
 * The approved-remote form of a repository identity: host and path without a user, `.git` or a
 * trailing slash, such as `example.test/team/repo`. A local path or `file:` remote has none.
 */
export function approvedRemoteForm(identity: string | null | undefined): string | null {
	const value = identity?.trim();
	if (!value) return null;
	let host: string;
	let path: string;
	if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(value)) {
		let url: URL;
		try {
			url = new URL(value);
		} catch {
			return null;
		}
		if (!["http:", "https:", "ssh:", "git:"].includes(url.protocol) || !url.host) return null;
		host = url.host;
		path = url.pathname;
	} else {
		const scp = value.match(/^(?:[^/@:]+@)?([^/:]+):(.+)$/u);
		// A one-letter host is a Windows drive, such as `C:/work/repo`.
		if (!scp?.[1] || !scp[2] || scp[1].length === 1) return null;
		host = scp[1];
		path = scp[2];
	}
	const segments = path
		.replace(/\.git\/?$/u, "")
		.split("/")
		.filter(Boolean);
	if (segments.length === 0) return null;
	return [host.toLowerCase(), ...segments].join("/");
}

function sessionRemote(session: SessionProjectEvidence): string | null {
	return (
		approvedRemoteForm(session.gitRemote) ??
		approvedRemoteForm(repositoryIdentityFromMetadata(session.metadataJson))
	);
}

/** How the session's Project name was set. Null when the session has no Project. */
export function sessionProjectNameSource(
	session: SessionProjectEvidence,
): ProjectNameSource | null {
	const project = session.project?.trim();
	if (!project) return null;
	if (parseMetadata(session.metadataJson)[PROJECT_NAME_SOURCE_METADATA_KEY] === "chosen")
		return "chosen";
	const remote = sessionRemote(session);
	if (remote && projectNameFromRemote(remote) === project) return "remote";
	return "folder";
}

/** Whether a name set this way may file into the record's Space. */
export function passesFilingCheck(
	record: CachedProjectSpace,
	session: SessionProjectEvidence,
	nameSource: ProjectNameSource,
): boolean {
	if (nameSource === "chosen") return true;
	if (nameSource === "folder") return false;
	const remote = sessionRemote(session);
	return remote !== null && record.approvedRemotes.includes(remote);
}

/** The Spaces the configured groups record for this Project, among those this device is in. */
function memberRecordScopes(
	db: Database,
	input: { project: string; canWrite: (scopeId: string) => boolean; config: CoordinatorSyncConfig },
): CachedProjectSpace[] {
	const coordinatorId = authorityId(input.config.syncCoordinatorUrl);
	const found: CachedProjectSpace[] = [];
	for (const groupId of new Set(input.config.syncCoordinatorGroups.map((group) => group.trim()))) {
		if (!groupId) continue;
		const authority = { coordinatorId, groupId };
		const record = readCachedProjectSpaces(db, authority).get(input.project);
		if (!record) continue;
		if (input.canWrite(record.scopeId)) found.push(record);
	}
	return found;
}

/**
 * Files a session's new memory by its Project record. Returns null without a coordinator, where
 * Local only is the one Space and capture keeps its current behavior.
 */
export function fileByProjectRecord(
	db: Database,
	input: {
		session: SessionProjectEvidence;
		/**
		 * Whether this device may write to a Space now, including the check that its signing key
		 * still matches its enrollment, so capture never files where later edits would be refused.
		 */
		canWrite: (scopeId: string) => boolean;
		config: CoordinatorSyncConfig;
	},
): ProjectFiling | null {
	if (!coordinatorEnabled(input.config)) return null;
	const nameSource = sessionProjectNameSource(input.session);
	const project = input.session.project?.trim();
	const held = { scopeId: LOCAL_DEFAULT_SCOPE_ID, nameSource };
	if (!project || !nameSource) return held;
	const records = memberRecordScopes(db, {
		project,
		canWrite: input.canWrite,
		config: input.config,
	});
	// Two groups that put one Project in different Spaces leave no single place to file it.
	if (new Set(records.map((record) => record.scopeId)).size !== 1) return held;
	const [record] = records;
	if (!record || !passesFilingCheck(record, input.session, nameSource)) return held;
	return { scopeId: record.scopeId, nameSource };
}
