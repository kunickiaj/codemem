/** A transport-safe repository locator. Fixed Git SSH spellings can be restored without sending userinfo. */
export interface ProjectRepositoryAddress {
	address: string;
	style: "url" | "scp" | "git_scp" | "git_ssh";
}

const HOST = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/iu;
const COMPONENT = /^[a-z0-9][a-z0-9_.-]{0,99}$/iu;
const CREDENTIAL =
	/(?:^|[_.-])(?:access[_-]?token|oauth2|token|password|secret)(?:[_.-]|$)|^(?:gh[pousr]_|github_pat_|glpat-|xox[baprs]-|npm_)|^[0-9a-f]{24,}$/iu;
const TOKEN_CHARACTERS = /^[a-z0-9_+/.=-]{24,}$/iu;
const WORDS_WITH_VERSION =
	/^[a-z]{2,}(?:[-_.][a-z]{2,})+(?:[-_.]v?[0-9]{1,4}(?:\.[0-9]{1,4}){0,2})?$/iu;
const ALTERNATE_HOSTS: Readonly<Record<string, string>> = {
	"ssh.github.com": "github.com",
	"altssh.gitlab.com": "gitlab.com",
	"altssh.bitbucket.org": "bitbucket.org",
};

function looksLikeCredential(component: string): boolean {
	const name = component.replace(/\.git$/iu, "");
	return (
		CREDENTIAL.test(name) ||
		(TOKEN_CHARACTERS.test(component) &&
			/[a-z]/iu.test(component) &&
			/[0-9]/u.test(component) &&
			!WORDS_WITH_VERSION.test(name))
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

export function projectRepositoryLooksSecret(identity: string): boolean {
	const path = identity.includes("://")
		? /^[a-z]+:\/\/[^/]+\/([^?#]*)/iu.exec(identity)?.[1]
		: /^[^/:]+:([^?#]*)/u.exec(identity)?.[1];
	return path?.split("/").some(looksLikeCredential) ?? false;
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
