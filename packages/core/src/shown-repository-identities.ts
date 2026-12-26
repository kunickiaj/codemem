import type { Database } from "./db.js";
import type { CheckedReadContext } from "./filters.js";
import {
	canonicalRepositoryProjectIdentity,
	normalizeRepositoryWorkspaceIdentity,
	type RepositoryIdentitySnapshot,
	readRepositoryIdentitySnapshot,
	repositoryIdentitiesByWorkspace,
} from "./repository-mapping-aliases.js";
import { everySessionShown, shownSessionSql } from "./session-reads.js";

/**
 * The evidence for what is shown: only sessions without an unreadable memory tell a folder's
 * repository. Decisions read every session, as does this function without a context.
 */
export function readShownRepositoryIdentitySnapshot(
	db: Database,
	readContext: CheckedReadContext | undefined,
): RepositoryIdentitySnapshot {
	return readRepositoryIdentitySnapshot(db, shownSessionSql(readContext, "sessions.id"));
}

export interface RepositoryIdentitySnapshots {
	/** From every session, for decisions. */
	all: RepositoryIdentitySnapshot;
	/** From the sessions that are shown. */
	shown: RepositoryIdentitySnapshot;
}

/** Both snapshots, read once where they are the same. */
export function readRepositoryIdentitySnapshots(
	db: Database,
	readContext: CheckedReadContext | undefined,
): RepositoryIdentitySnapshots {
	const all = readRepositoryIdentitySnapshot(db);
	if (!readContext || everySessionShown(db, readContext)) return { all, shown: all };
	return { all, shown: readShownRepositoryIdentitySnapshot(db, readContext) };
}

/** What every session tells about folders, and what the shown ones tell. */
export interface ShownRepositoryIdentities {
	all: ReadonlyMap<string, string>;
	shown: ReadonlyMap<string, string>;
	/** The evidence behind `shown`. */
	shownSnapshot: RepositoryIdentitySnapshot;
}

export interface SavedProjectNames {
	/** The Project a saved identity stands for, by every session. Only decide with it. */
	policyIdentity(saved: string): string;
	/** The entries of the lists that this Project has. */
	shownAs(saved: string): string[];
	/** The entry of the lists for this identity, if that has the same policies. Otherwise itself. */
	shownIdentity(asked: string): string;
}

function foldersByHiddenRepository(identities: ShownRepositoryIdentities): Map<string, string[]> {
	const { all, shown, shownSnapshot } = identities;
	const folders = new Map<string, string[]>();
	for (const { cwd } of shownSnapshot.workspaces) {
		const folder = normalizeRepositoryWorkspaceIdentity(cwd);
		const repository = folder && !shown.has(folder) ? all.get(folder) : undefined;
		if (!folder || !repository) continue;
		folders.set(repository, [...new Set([...(folders.get(repository) ?? []), folder])]);
	}
	return folders;
}

/**
 * Names saved Projects as the lists do. A repository that only withheld sessions tell is listed by
 * the folders of shown sessions, so what is saved for it belongs to each of them. Without such a
 * folder, the saved identity itself is shown, and never what a withheld session tells about it.
 */
export function savedProjectNames(identities: ShownRepositoryIdentities): SavedProjectNames {
	const listed = new Set(identities.shown.values());
	for (const recorded of identities.shownSnapshot.recordedByWorkspace.values())
		for (const repository of recorded) listed.add(repository);
	const folders = foldersByHiddenRepository(identities);
	const policyIdentity = (saved: string) =>
		canonicalRepositoryProjectIdentity(identities.all, saved);
	return {
		policyIdentity,
		shownAs(saved) {
			const project = policyIdentity(saved);
			if (listed.has(project)) return [project];
			return folders.get(project) ?? [normalizeRepositoryWorkspaceIdentity(saved) ?? saved];
		},
		shownIdentity(asked) {
			// Shown sessions can tell another repository for a folder than all sessions do.
			const entry = canonicalRepositoryProjectIdentity(identities.shown, asked);
			return policyIdentity(entry) === policyIdentity(asked) ? entry : asked;
		},
	};
}

/** What every session tells and what the shown ones tell, read in the caller's transaction. */
export function readShownRepositoryIdentities(
	db: Database,
	readContext?: CheckedReadContext,
): ShownRepositoryIdentities {
	const { all, shown } = readRepositoryIdentitySnapshots(db, readContext);
	return {
		all: repositoryIdentitiesByWorkspace(db, { repositoryIdentitySnapshot: all }),
		shown: repositoryIdentitiesByWorkspace(db, { repositoryIdentitySnapshot: shown }),
		shownSnapshot: shown,
	};
}

/** `savedProjectNames` for identities that are read here, in the caller's transaction. */
export function readSavedProjectNames(
	db: Database,
	readContext?: CheckedReadContext,
): SavedProjectNames {
	return savedProjectNames(readShownRepositoryIdentities(db, readContext));
}
