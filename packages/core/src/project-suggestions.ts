/**
 * Suggests Projects and Components from where sessions ran (ADR 0010, "Start at the repository
 * root"). Nothing here reads or writes a store, a folder or git. A suggestion is only something to
 * show for review: it is not a choice, and it must never decide a filing, a Space or a recipient.
 */
import { posix } from "node:path";
import { type GitRepositoryIdentity, normalizePathLike, projectNameFromRemote } from "./project.js";
import { cleanProjectIdentity } from "./project-identity.js";
import {
	displayProjectRemote,
	projectRepositoryAddress,
	repositoryComparisonKey,
} from "./project-inventory-repository.js";

/** Where one session ran. Leave out sessions that sync or an import made: nobody worked in those. */
export interface SessionLocation {
	sessionId: number;
	/** The folder recorded at capture. */
	cwd: string | null;
	/** That folder today with symlinks resolved, or null when it is gone. */
	realCwd: string | null;
	/** The repository recorded at capture: a remote, or a git directory when it had none. */
	recordedRepository: string | null;
}

/** A checkout on this device today. Each worktree is its own entry with the same repository. */
export interface CheckoutLocation {
	/** The checkout's own top folder with symlinks resolved. */
	root: string;
	repository: Pick<GitRepositoryIdentity, "identity">;
}

export interface SuggestionEvidence {
	sessionId: number;
	/** "recorded" at capture is stronger than finding a "current_checkout" at the same path today. */
	basis: "recorded" | "current_checkout";
	/** The session's folder below the repository root, "" for the root, or null when unknown. */
	directory: string | null;
}

export interface ComponentSuggestion {
	name: string;
	directory: string;
	evidence: SuggestionEvidence[];
}

export interface ProjectSuggestion {
	name: string;
	/**
	 * Every spelling seen of this one repository, without credentials. A repository without a remote
	 * shows its local git directory, so keep this on the device.
	 */
	repositories: string[];
	/** True when another suggested repository has the same name. They stay separate Projects. */
	sharesName: boolean;
	evidence: SuggestionEvidence[];
	components: ComponentSuggestion[];
}

/**
 * Why a session suggests nothing. `outside_repository`: a symlink inside one repository leads out of
 * it. `repository_changed`: the folder now holds another repository than the recorded one, which can
 * be a renamed remote or a reused folder.
 */
export type UnmatchedReason =
	| "no_folder"
	| "folder_missing"
	| "no_repository"
	| "outside_repository"
	| "repository_changed";

export interface ProjectSuggestions {
	projects: ProjectSuggestion[];
	unmatched: Array<{ sessionId: number; reason: UnmatchedReason }>;
}

interface Repository {
	key: string;
	name: string;
	display: string;
}

interface Checkout {
	segments: string[];
	repository: Repository;
}

interface MatchedSession {
	repository: Repository;
	/** The recorded spelling and today's, which can differ for one repository. */
	spellings: string[];
	evidence: SuggestionEvidence;
}

type SessionMatch = MatchedSession | { sessionId: number; reason: UnmatchedReason };

/** One session can be a wrong turn. Two that started in the same folder are worth a suggestion. */
const MIN_COMPONENT_SESSIONS = 2;

function repositoryName(identity: string): string | null {
	try {
		const name = projectNameFromRemote(identity);
		if (name) return name;
		// A repository without a remote is known by its git directory, `<folder>/.git`.
		return projectNameFromRemote(posix.dirname(identity));
	} catch {
		return null;
	}
}

function readRepository(value: string | null): Repository | null {
	const cleaned = cleanProjectIdentity(value);
	if (!cleaned) return null;
	const identity = normalizePathLike(cleaned);
	const name = repositoryName(identity);
	if (!name) return null;
	const address = projectRepositoryAddress(identity);
	return {
		key: address ? repositoryComparisonKey(address) : identity,
		name,
		display: displayProjectRemote(identity),
	};
}

/** Null for a missing or relative path, which says nothing about where the folder is. */
function pathSegments(path: string | null): string[] | null {
	const normalized = path?.trim().replaceAll("\\", "/");
	if (!normalized || !/^(?:[a-z]:)?\//iu.test(normalized)) return null;
	return posix.normalize(normalized).split("/").filter(Boolean);
}

/** Compares whole segments, so `/work/shop-tools` is not inside `/work/shop`. */
function contains(parent: string[], child: string[]): boolean {
	return (
		parent.length <= child.length && parent.every((segment, index) => segment === child[index])
	);
}

function innermost<T extends { segments: string[] }>(candidates: T[], path: string[]): T | null {
	return candidates
		.filter((candidate) => contains(candidate.segments, path))
		.reduce<T | null>(
			(best, next) => (best && best.segments.length >= next.segments.length ? best : next),
			null,
		);
}

function readCheckouts(checkouts: readonly CheckoutLocation[]): Checkout[] {
	return checkouts.flatMap(({ root, repository: { identity } }) => {
		const segments = pathSegments(root);
		const repository = readRepository(identity);
		return segments && repository ? [{ segments, repository }] : [];
	});
}

function matchSession(session: SessionLocation, checkouts: Checkout[]): SessionMatch {
	const { sessionId } = session;
	const recorded = readRepository(session.recordedRepository);
	const recordedOnly: MatchedSession | null = recorded && {
		repository: recorded,
		spellings: [recorded.display],
		evidence: { sessionId, basis: "recorded", directory: null },
	};
	const folder = pathSegments(session.cwd);
	const realFolder = pathSegments(session.realCwd);
	// A checkout that contains a missing folder's path today may never have held the folder.
	if (!realFolder)
		return recordedOnly || { sessionId, reason: folder ? "folder_missing" : "no_folder" };

	const checkout = innermost(checkouts, realFolder);
	const apparent = folder && innermost(checkouts, folder);
	if (apparent && apparent.repository.key !== checkout?.repository.key)
		return { sessionId, reason: "outside_repository" };
	if (!checkout) return recordedOnly || { sessionId, reason: "no_repository" };
	if (recorded && recorded.key !== checkout.repository.key)
		return { sessionId, reason: "repository_changed" };
	return {
		repository: checkout.repository,
		spellings: [checkout.repository.display, ...(recorded ? [recorded.display] : [])],
		evidence: {
			sessionId,
			basis: recorded ? "recorded" : "current_checkout",
			directory: realFolder.slice(checkout.segments.length).join("/"),
		},
	};
}

/** Folders below the root where several sessions started. Each session counts for its innermost one. */
function suggestComponents(evidence: SuggestionEvidence[]): ComponentSuggestion[] {
	const located = evidence.flatMap((entry) =>
		entry.directory ? [{ entry, segments: entry.directory.split("/") }] : [],
	);
	const starts = Map.groupBy(located, ({ entry }) => entry.directory);
	const folders = [...starts.values()].flatMap(([first, ...others]) =>
		first && others.length + 1 >= MIN_COMPONENT_SESSIONS ? [{ segments: first.segments }] : [],
	);
	return folders
		.map((folder) => ({
			name: folder.segments.at(-1) ?? "",
			directory: folder.segments.join("/"),
			evidence: located
				.filter(({ segments }) => innermost(folders, segments) === folder)
				.map(({ entry }) => entry),
		}))
		.sort((a, b) => compareText(a.directory, b.directory));
}

function compareText(a: string, b: string): number {
	if (a === b) return 0;
	return a < b ? -1 : 1;
}

function suggestProject(
	repository: Repository,
	matches: MatchedSession[],
): Omit<ProjectSuggestion, "sharesName"> {
	const evidence = matches.map((match) => match.evidence);
	return {
		name: repository.name,
		repositories: [...new Set(matches.flatMap((match) => match.spellings))].sort(),
		evidence,
		components: suggestComponents(evidence),
	};
}

/**
 * One suggested Project per repository, most used first, with the sessions behind it. Folders never
 * split a repository into several Projects, and equal names never join two repositories. The result
 * does not depend on the order of the input.
 */
export function suggestProjects(input: {
	sessions: readonly SessionLocation[];
	checkouts: readonly CheckoutLocation[];
}): ProjectSuggestions {
	const checkouts = readCheckouts(input.checkouts);
	const matches = input.sessions
		.toSorted((a, b) => a.sessionId - b.sessionId)
		.map((session) => matchSession(session, checkouts));
	const matched = matches.flatMap((match) => ("evidence" in match ? [match] : []));
	const projects = [...Map.groupBy(matched, ({ repository }) => repository.key)]
		.toSorted(([a, one], [b, two]) => two.length - one.length || compareText(a, b))
		.flatMap(([, [first, ...rest]]) =>
			first ? [suggestProject(first.repository, [first, ...rest])] : [],
		);
	const names = Map.groupBy(projects, ({ name }) => name);
	return {
		projects: projects.map((project) => ({
			...project,
			sharesName: (names.get(project.name)?.length ?? 0) > 1,
		})),
		unmatched: matches.flatMap((match) => ("reason" in match ? [match] : [])),
	};
}
