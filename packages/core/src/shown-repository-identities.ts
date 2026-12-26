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

/** The repositories that all sessions tell, and those that only the shown ones tell. */
export interface ShownRepositoryIdentities {
	all: ReadonlyMap<string, string>;
	shown: ReadonlyMap<string, string>;
	/** The folders of the shown sessions. */
	shownFolders: Iterable<string>;
}

/**
 * Names a stored Project as the lists do. A repository that only withheld sessions tell is listed by
 * the folder of a shown session, so what is saved for the repository belongs to that folder.
 */
export function shownRepositoryIdentityReader(identities: ShownRepositoryIdentities) {
	const { all, shown, shownFolders } = identities;
	const listed = new Set(shown.values());
	const folders = new Map<string, string>();
	for (const value of shownFolders) {
		const folder = normalizeRepositoryWorkspaceIdentity(value);
		const repository = folder && !shown.has(folder) ? all.get(folder) : undefined;
		if (folder && repository && !folders.has(repository)) folders.set(repository, folder);
	}
	return (value: string): string => {
		const identity = canonicalRepositoryProjectIdentity(shown, value);
		return listed.has(identity) ? identity : (folders.get(identity) ?? identity);
	};
}

/** `shownRepositoryIdentityReader` for identities that are read here, in the caller's transaction. */
export function shownProjectIdentityReader(db: Database, readContext?: CheckedReadContext) {
	const { all, shown } = readRepositoryIdentitySnapshots(db, readContext);
	return shownRepositoryIdentityReader({
		all: repositoryIdentitiesByWorkspace(db, { repositoryIdentitySnapshot: all }),
		shown: repositoryIdentitiesByWorkspace(db, { repositoryIdentitySnapshot: shown }),
		shownFolders: shown.workspaces.map(({ cwd }) => cwd),
	});
}
