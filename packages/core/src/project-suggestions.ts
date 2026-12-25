/**
 * Suggests Projects and Components from where sessions ran (ADR 0010, "Start at the repository
 * root"). Nothing here reads or writes a store, a folder or git. A suggestion is only something to
 * show for review: it is not a choice, and it must never decide a filing, a Space or a recipient.
 */
import { posix } from "node:path";
import { type GitRepositoryIdentity, normalizePathLike, projectNameFromRemote } from "./project.js";
import { cleanProjectIdentity } from "./project-identity.js";
import { displayProjectRemote, repositoryComparisonKey } from "./project-inventory-repository.js";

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
	/** Null when the repository's address has no last part that is safe to show as a name. */
	name: string | null;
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
 * it. `unclear_repository`: the checkout around the folder has no usable identity, or was listed with
 * two. `repository_changed`: the folder now holds another repository than the recorded one, which can
 * be a renamed remote or a reused folder.
 */
export type UnmatchedReason =
	| "no_folder"
	| "folder_missing"
	| "no_repository"
	| "outside_repository"
	| "unclear_repository"
	| "repository_changed";

export interface ProjectSuggestions {
	projects: ProjectSuggestion[];
	unmatched: Array<{ sessionId: number; reason: UnmatchedReason }>;
}

interface Repository {
	key: string;
	name: string | null;
	display: string;
}

interface Checkout {
	/** How many path segments its root has. */
	depth: number;
	/** Null when the checkout can't be told apart. It still hides the repository around it. */
	repository: Repository | null;
	spellings: string[];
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
/** What displayProjectRemote shows in place of a part that looks like a credential. */
const REDACTED = "[redacted]";
/** URL already drops the default ports of http and https. */
const DEFAULT_PORTS: Readonly<Record<string, string>> = { "ssh:": "22", "git:": "9418" };

/**
 * The last part of a remote's address. It is read from the part that every spelling shares, so they
 * all give one name. Null when that part could be a token or can't be shown.
 */
function remoteName(path: string): string | null {
	const last = path.split("/").at(-1);
	if (!last) return null;
	try {
		const name = decodeURIComponent(last);
		const shown = displayProjectRemote(`https://host/${encodeURIComponent(name)}`);
		return shown.includes(REDACTED) ? null : name;
	} catch {
		return null;
	}
}

function localName(display: string): string | null {
	try {
		// A repository without a remote is known by its git directory, `<folder>/.git`.
		const name = projectNameFromRemote(display) || projectNameFromRemote(posix.dirname(display));
		return name?.includes(REDACTED) ? null : name;
	} catch {
		return null;
	}
}

/** The remote as a URL, with git's short form `user@host:path` spelled out. Null for a local path. */
function remoteUrl(identity: string): URL | null {
	if (/^(?:https?|ssh|git):\/\//iu.test(identity)) return new URL(identity);
	const [, user = "", host, path] = /^([^/@:]+@)?([^/@:]{2,}):(?!\/\/)(.+)$/u.exec(identity) ?? [];
	if (!host || !path) return null;
	// In the short form these characters belong to the path.
	return new URL(`ssh://${user}${host}/${path.replace(/[%?#]/gu, encodeURIComponent)}`);
}

/**
 * The key is equal for two spellings of one remote. It only compares, so it also reads addresses
 * that would be unsafe to show or send. Two ports can be two servers, and two SSH users two home
 * folders. Null for a local path and for an address that can't be read.
 */
function readRemote(identity: string): Omit<Repository, "display"> | null {
	try {
		const url = remoteUrl(identity);
		if (!url?.hostname) return null;
		const { protocol, hostname, port, username, pathname } = url;
		const address = `${protocol}//${hostname}${pathname}`;
		const path = repositoryComparisonKey({ address, style: "url" });
		const host = hostname.toLowerCase();
		// Hosts such as ssh.github.com are the main host's SSH server on port 443, and on no other.
		const isAlternateHost = !path.startsWith(`${host}/`);
		const isMainServer = isAlternateHost && protocol === "ssh:" && port === "443";
		const alternateHost = isAlternateHost && !isMainServer ? host : "";
		const otherPort = isMainServer || port === DEFAULT_PORTS[protocol] ? "" : port;
		const user = protocol === "ssh:" && username !== "git" ? username : "";
		return {
			key: JSON.stringify([path, user, alternateHost, otherPort]),
			name: remoteName(path),
		};
	} catch {
		return null;
	}
}

function readRepository(value: string | null): Repository | null {
	const cleaned = cleanProjectIdentity(value);
	if (!value || !cleaned) return null;
	// A local git directory's name can end in a space, so only other identities are trimmed.
	const identity = value.startsWith("/")
		? value.replace(/(?<=.)\/+$/u, "")
		: normalizePathLike(cleaned);
	const display = displayProjectRemote(identity);
	const remote = readRemote(identity) ?? { key: identity, name: localName(display) };
	return { ...remote, display };
}

/** Null for a missing or relative path, which says nothing about where the folder is. */
function pathSegments(path: string | null): string[] | null {
	if (!path) return null;
	// A backslash separates folders only on Windows. Elsewhere it is part of a folder's name.
	const separated = /^(?:[a-z]:)?\\|^[a-z]:\//iu.test(path) ? path.replaceAll("\\", "/") : path;
	if (!/^(?:[a-z]:)?\//iu.test(separated)) return null;
	return posix.normalize(separated).split("/").filter(Boolean);
}

/**
 * The entry for the folder itself or the closest one above it. It goes up by whole segments, so
 * `/work/shop-tools` is not inside `/work/shop`, and its cost doesn't grow with the entries.
 */
function innermost<T>(folders: ReadonlyMap<string, T>, path: string[]): T | null {
	for (let depth = path.length; depth >= 0; depth -= 1) {
		const found = folders.get(path.slice(0, depth).join("/"));
		if (found !== undefined) return found;
	}
	return null;
}

/** Checkouts by their root. */
function readCheckouts(checkouts: readonly CheckoutLocation[]): Map<string, Checkout> {
	const found = new Map<string, Checkout>();
	for (const { root, repository: listed } of checkouts) {
		const segments = pathSegments(root);
		if (!segments) continue;
		const repository = readRepository(listed.identity);
		const spellings = repository ? [repository.display] : [];
		const key = segments.join("/");
		const earlier = found.get(key);
		if (!earlier) {
			found.set(key, { depth: segments.length, repository, spellings });
			continue;
		}
		earlier.spellings.push(...spellings);
		if (earlier.repository?.key !== repository?.key) earlier.repository = null;
	}
	return found;
}

function sameRepository(one: Checkout, other: Checkout | null): boolean {
	return one.repository !== null && one.repository.key === other?.repository?.key;
}

function matchSession(session: SessionLocation, checkouts: Map<string, Checkout>): SessionMatch {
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
	if (apparent && apparent !== checkout && !sameRepository(apparent, checkout))
		return { sessionId, reason: "outside_repository" };
	if (!checkout) return recordedOnly || { sessionId, reason: "no_repository" };
	if (!checkout.repository) return { sessionId, reason: "unclear_repository" };
	if (recorded && recorded.key !== checkout.repository.key)
		return { sessionId, reason: "repository_changed" };
	return {
		repository: checkout.repository,
		spellings: [...checkout.spellings, ...(recorded ? [recorded.display] : [])],
		evidence: {
			sessionId,
			basis: recorded ? "recorded" : "current_checkout",
			directory: realFolder.slice(checkout.depth).join("/"),
		},
	};
}

/** Folders below the root where several sessions started. Each session counts for its innermost one. */
function suggestComponents(evidence: SuggestionEvidence[]): ComponentSuggestion[] {
	const folders = new Map<string, ComponentSuggestion>();
	for (const [directory, starts] of Map.groupBy(evidence, (entry) => entry.directory)) {
		if (!directory || starts.length < MIN_COMPONENT_SESSIONS) continue;
		folders.set(directory, { name: posix.basename(directory), directory, evidence: [] });
	}
	for (const entry of evidence) {
		if (entry.directory) innermost(folders, entry.directory.split("/"))?.evidence.push(entry);
	}
	return [...folders.values()].sort((a, b) => compareText(a.directory, b.directory));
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
			sharesName: project.name !== null && (names.get(project.name)?.length ?? 0) > 1,
		})),
		unmatched: matches.flatMap((match) => ("reason" in match ? [match] : [])),
	};
}
