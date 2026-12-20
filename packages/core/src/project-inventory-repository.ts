/** A transport-safe repository locator. Fixed Git SSH spellings can be restored without sending userinfo. */
export interface ProjectRepositoryAddress {
	address: string;
	style: "url" | "scp" | "git_scp" | "git_ssh";
}

const HOST = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/iu;
const COMPONENT = /^[a-z0-9][a-z0-9_.-]{0,99}$/iu;
const CREDENTIAL =
	/(?:^|[_.-])(?:access[_-]?token|token|password|secret)(?:[_.-]|$)|^oauth2$|^(?:gh[pousr]_|github_pat_|glpat-|xox[baprs]-|npm_)|^[0-9a-f]{24,}$/iu;
const TOKEN_CHARACTERS = /^[a-z0-9_+/.=-]{24,}$/iu;
const SHORT_NUMBERED_WORD = /^[a-z]*[0-9]{1,4}[a-z]*$/iu;
const REDACTED = "[redacted]";
const ALTERNATE_HOSTS: Readonly<Record<string, string>> = {
	"ssh.github.com": "github.com",
	"altssh.gitlab.com": "gitlab.com",
	"altssh.bitbucket.org": "bitbucket.org",
};

function looksLikeSeparatedWords(name: string): boolean {
	const words = name.split(/[-_.]/u);
	return (
		words.length > 1 &&
		words.every(
			(word) => /^[a-z]+$/iu.test(word) || (word.length <= 16 && SHORT_NUMBERED_WORD.test(word)),
		)
	);
}

function looksLikeCredential(component: string): boolean {
	const name = component.replace(/\.git$/iu, "");
	return (
		CREDENTIAL.test(name) ||
		(TOKEN_CHARACTERS.test(component) &&
			/[a-z]/iu.test(component) &&
			/[0-9]/u.test(component) &&
			!looksLikeSeparatedWords(name))
	);
}

function supportedPath(path: string): boolean {
	// The leading slash in a remote URL belongs to the server. In scp form,
	// an absolute path starts with an empty component and is refused.
	return path
		.replace(/\/$/u, "")
		.split("/")
		.every((component) => COMPONENT.test(component) && !looksLikeCredential(component));
}

function displaySegment(segment: string): string {
	try {
		const decoded = decodeURIComponent(segment);
		if (
			/%[0-9a-f]{2}|[\p{Cc}\p{Cf}]/iu.test(decoded) ||
			(decoded !== segment && /[/\\?#]/u.test(decoded)) ||
			looksLikeCredential(decoded)
		)
			return REDACTED;
		return segment;
	} catch {
		return REDACTED;
	}
}

function displayAuthority(authority: string): string {
	try {
		const decoded = decodeURIComponent(authority);
		const userEnd = decoded.lastIndexOf("@");
		const host = decoded.slice(userEnd + 1);
		if (!/^[a-z0-9.:[\]-]*$/iu.test(host)) return REDACTED;
		// Keep the conventional SSH user, but only if there is no password or other userinfo.
		return authority.startsWith("git@") && userEnd === 3 ? `git@${host}` : host;
	} catch {
		return REDACTED;
	}
}

/** Folder names such as macOS's per-user temp folder look like tokens but are not secrets. */
function localPathDisplay(value: string) {
	const original = value.split(/([/\\])/u);
	const safe = original.map((segment) => (/[\p{Cc}\p{Cf}]/u.test(segment) ? REDACTED : segment));
	return {
		text: safe.join(""),
		suspectPath: safe.some((segment, index) => segment !== original[index]),
	};
}

function remoteDisplay(value: string) {
	if (/^managed-project:[0-9a-f]{64}$/u.test(value)) return { text: value, suspectPath: false };
	if (/^(?:\/|[a-z]:[\\/])/iu.test(value)) return localPathDisplay(value);
	const url = /^([a-z][a-z0-9+.-]*:\/\/)([^/?#]*)([^?#]*)/iu.exec(value);
	const scp =
		url || /^[a-z]:[\\/]/iu.test(value)
			? null
			: /^((?:[^/\\]*@)?[a-z0-9.-]+):([^?#]*)/iu.exec(value);
	const path = url?.[3] ?? scp?.[2] ?? value;
	const original = path.split(/([/\\])/u);
	const safe = original.map(displaySegment);
	let prefix = "";
	if (url) prefix = `${url[1]}${displayAuthority(url[2] ?? "")}`;
	if (scp) prefix = `${displayAuthority(scp[1] ?? "")}:`;
	return {
		text: prefix + safe.join(""),
		suspectPath: safe.some((segment, index) => segment !== original[index]),
	};
}

/** For display only. The stored identity and the address sent on the wire use separate rules. */
export function displayProjectRemote(value: string): string {
	return remoteDisplay(value).text;
}

export function projectRepositoryLooksSecret(identity: string): boolean {
	return remoteDisplay(identity).suspectPath;
}

export function projectRepositoryAddress(identity: string): ProjectRepositoryAddress | null {
	if (identity.length > 512 || /[%?#\\\s]/u.test(identity) || /^[a-z]:/iu.test(identity))
		return null;
	return identity.includes("://") ? urlAddress(identity) : scpAddress(identity);
}

function scpAddress(identity: string): ProjectRepositoryAddress | null {
	const [, user, host, path] = /^(?:(git)@)?([a-zA-Z0-9.-]+):([^:]+)$/u.exec(identity) ?? [];
	if (!host || !path || !HOST.test(host) || !host.includes(".") || !supportedPath(path))
		return null;
	return { address: `${host}:${path}`, style: user ? "git_scp" : "scp" };
}

function urlAddress(identity: string): ProjectRepositoryAddress | null {
	// Check raw segments before URL parsing can normalize traversals or empty userinfo.
	const [, scheme, user, host, path] =
		/^(https?|ssh|git):\/\/(git@)?([a-zA-Z0-9.-]+(?::[0-9]{1,5})?)\/(.+)$/u.exec(identity) ?? [];
	if (!scheme || !host || !path || (user && scheme !== "ssh") || !supportedPath(path)) return null;
	try {
		const url = new URL(identity);
		if (!HOST.test(url.hostname)) return null;
		return {
			address: `${scheme}://${host}/${path}`,
			style: user ? "git_ssh" : "url",
		};
	} catch {
		return null;
	}
}

export function projectRepositoryIdentity({ address, style }: ProjectRepositoryAddress) {
	if (style === "git_scp") return `git@${address}`;
	if (style === "git_ssh") return address.replace(/^ssh:\/\//u, "ssh://git@");
	return address;
}

export function repositoryComparisonKey({ address, style }: ProjectRepositoryAddress): string {
	const parts = style === "scp" || style === "git_scp" ? address.split(":") : null;
	const url = parts ? null : new URL(address);
	const host = (parts?.[0] ?? url?.hostname ?? "").toLowerCase();
	const path = parts?.[1] ?? url?.pathname ?? "";
	const comparisonHost = Object.hasOwn(ALTERNATE_HOSTS, host) ? ALTERNATE_HOSTS[host] : host;
	return `${comparisonHost}/${path.replace(/^\/|\/$/gu, "").replace(/\.git$/u, "")}`;
}
