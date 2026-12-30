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
import { isReservedSpaceId } from "./reserved-space-ids.js";
import { authorityId } from "./scope-membership-cache.js";
import { LOCAL_DEFAULT_SCOPE_ID } from "./scope-resolution.js";

/**
 * Metadata key for how a Project name was set. A session records only "chosen". Each memory
 * captured by this version records its own source, so a memory without one is older.
 */
export const PROJECT_NAME_SOURCE_METADATA_KEY = "project_name_source";

/**
 * How a memory's Project name was set: chosen on purpose, derived from a Git remote, or derived
 * from a folder. A session records only "chosen"; the other two are read from the session.
 */
export type ProjectNameSource = "chosen" | "remote" | "folder";

const NAME_SOURCES: readonly unknown[] = ["chosen", "remote", "folder"];

/** A stored memory's filing evidence: its session's and the source the memory recorded. */
export interface MemoryFilingEvidence extends SessionProjectEvidence {
	memoryMetadataJson: string | null;
}

/** Whether a stored memory may file into a record's Space, or "unknown" without evidence. */
export type MemoryFilingCheck = "passes" | "fails" | "unknown";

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

/** The approved-remote form of the remote a session ran in, or null without one. */
export function sessionRemote(session: SessionProjectEvidence): string | null {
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
	record: Pick<CachedProjectSpace, "approvedRemotes">,
	session: SessionProjectEvidence,
	nameSource: ProjectNameSource,
): boolean {
	if (nameSource === "chosen") return true;
	if (nameSource === "folder") return false;
	const remote = sessionRemote(session);
	return remote !== null && record.approvedRemotes.includes(remote);
}

/**
 * How a stored memory's name was set, or null for a memory written before this version recorded
 * it. A session's recorded choice still counts.
 */
export function memoryNameSource(evidence: MemoryFilingEvidence): ProjectNameSource | null {
	const recorded = parseMetadata(evidence.memoryMetadataJson)[PROJECT_NAME_SOURCE_METADATA_KEY];
	if (NAME_SOURCES.includes(recorded)) return recorded as ProjectNameSource;
	return parseMetadata(evidence.metadataJson)[PROJECT_NAME_SOURCE_METADATA_KEY] === "chosen"
		? "chosen"
		: null;
}

/**
 * The remote a stored memory files by. An older memory has only its session's recorded
 * repository identity, because capture leaves the `git_remote` column empty for some sessions
 * that have a remote. Null for a missing or local-path identity.
 */
export function memoryRemote(evidence: MemoryFilingEvidence): string | null {
	if (memoryNameSource(evidence)) return sessionRemote(evidence);
	return approvedRemoteForm(repositoryIdentityFromMetadata(evidence.metadataJson));
}

/**
 * The filing check for a memory already stored (ADR 0009 Decisions 5 and 8). A memory with a
 * recorded source takes the capture check. An older one passes only when its session's repository
 * identity is an approved remote, and is unknown without a remote identity.
 */
export function memoryFilingCheck(
	record: Pick<CachedProjectSpace, "approvedRemotes">,
	evidence: MemoryFilingEvidence,
): MemoryFilingCheck {
	const source = memoryNameSource(evidence);
	if (source) return passesFilingCheck(record, evidence, source) ? "passes" : "fails";
	const remote = memoryRemote(evidence);
	if (!remote) return "unknown";
	return record.approvedRemotes.includes(remote) ? "passes" : "fails";
}

/** Why a session's new memory stays in Local only on a device with a coordinator. */
export type ProjectHold =
	| "no_project"
	| "no_record"
	| "groups_disagree"
	| "no_access"
	| "refused"
	| "folder_name"
	| "remote_not_approved";

export interface ProjectFilingDecision extends ProjectFiling {
	/** Null when the record files the memory in its Space. */
	hold: ProjectHold | null;
	/** The record the Project's groups agree on, when this device can use or name one. */
	record: CachedProjectSpace | null;
}

interface RecordLookup {
	config: CoordinatorSyncConfig;
	/** Reads a group's cached records. A report that decides many Projects reads each group once. */
	readRecords?: typeof readCachedProjectSpaces;
}

/** The record each configured group caches for this Project. */
function groupRecords(
	db: Database,
	{ project, config, readRecords = readCachedProjectSpaces }: RecordLookup & { project: string },
): CachedProjectSpace[] {
	const coordinatorId = authorityId(config.syncCoordinatorUrl);
	const groups = new Set(config.syncCoordinatorGroups.map((group) => group.trim()));
	return [...groups].filter(Boolean).flatMap((groupId) => {
		return readRecords(db, { coordinatorId, groupId }).get(project) ?? [];
	});
}

/**
 * The record that decides where this Project files, or why none does. Only records of Spaces this
 * device is in count. A reserved Space is kept, so that a record naming one leaves no single place
 * to file the memory. So is one whose coordinator refuses this device now, or the memory would go
 * to another group's Space.
 */
function decidingRecord(
	db: Database,
	input: SpaceAccess & RecordLookup & { project: string },
): CachedProjectSpace | ProjectHold {
	const all = groupRecords(db, input);
	const records = all.filter(
		({ scopeId }) =>
			isReservedSpaceId(scopeId) || input.canWrite(scopeId) || input.isRefused(scopeId),
	);
	const [record] = records;
	if (!record) return all.length > 0 ? "no_access" : "no_record";
	// Two groups that put one Project in different Spaces leave no single place to file it.
	if (new Set(records.map(({ scopeId }) => scopeId)).size !== 1) return "groups_disagree";
	return isReservedSpaceId(record.scopeId) ? "no_record" : record;
}

export interface SpaceAccess {
	/**
	 * Whether this device may write to a Space now, including the check that its signing key
	 * still matches its enrollment, so capture never files where later edits would be refused.
	 */
	canWrite: (scopeId: string) => boolean;
	/** Whether a coordinator's refusal is all that keeps this device out of the Space. */
	isRefused: (scopeId: string) => boolean;
}

/**
 * Where a session's new memory files, and why it stays on this device when it does. Returns null
 * without a coordinator, where Local only is the one Space and capture keeps its current behavior.
 */
export function decideProjectFiling(
	db: Database,
	input: SpaceAccess & RecordLookup & { session: SessionProjectEvidence },
): ProjectFilingDecision | null {
	if (!coordinatorEnabled(input.config)) return null;
	const nameSource = sessionProjectNameSource(input.session);
	const project = input.session.project?.trim();
	const held = (hold: ProjectHold, record: CachedProjectSpace | null = null) => ({
		scopeId: LOCAL_DEFAULT_SCOPE_ID,
		nameSource,
		hold,
		record,
	});
	if (!project || !nameSource) return held("no_project");
	const record = decidingRecord(db, { ...input, project });
	if (typeof record === "string") return held(record);
	if (!input.canWrite(record.scopeId)) return held("refused", record);
	if (!passesFilingCheck(record, input.session, nameSource))
		return held(nameSource === "folder" ? "folder_name" : "remote_not_approved", record);
	return { scopeId: record.scopeId, nameSource, hold: null, record };
}

/** Files a session's new memory by its Project record. Returns null without a coordinator. */
export function fileByProjectRecord(
	db: Database,
	input: SpaceAccess & { session: SessionProjectEvidence; config: CoordinatorSyncConfig },
): ProjectFiling | null {
	const decision = decideProjectFiling(db, input);
	return decision && { scopeId: decision.scopeId, nameSource: decision.nameSource };
}
