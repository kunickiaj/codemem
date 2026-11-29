/** A transport-safe repository locator. Fixed Git SSH spellings can be restored without sending userinfo. */
export interface ProjectRepositoryAddress {
	address: string;
	style: "url" | "scp" | "git_scp" | "git_ssh";
}

const PATH = /^(?:\/)?[a-zA-Z0-9_.~-]+(?:\/[a-zA-Z0-9_.~-]+)*\/?$/u;
const HOST = /^[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?$/u;

export function projectRepositoryAddress(identity: string): ProjectRepositoryAddress | null {
	if (identity.length > 512 || /^[a-z]:[\\/]/iu.test(identity)) return null;
	if (!identity.includes("://")) {
		const [, user, host, path] = /^(?:(git)@)?([a-zA-Z0-9.-]+):([^:]+)$/u.exec(identity) ?? [];
		if (!host || !path || !HOST.test(host) || !host.includes(".") || !PATH.test(path)) return null;
		return { address: `${host}:${path}`, style: user ? "git_scp" : "scp" };
	}
	try {
		const url = new URL(identity);
		if (
			!["https:", "http:", "ssh:", "git:"].includes(url.protocol) ||
			!HOST.test(url.hostname) ||
			!PATH.test(url.pathname)
		)
			return null;
		const style = url.protocol === "ssh:" && url.username === "git" ? "git_ssh" : "url";
		return {
			address: `${url.protocol}//${url.host}${url.pathname}`,
			style,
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
	const host = parts?.[0] ?? url?.hostname ?? "";
	const path = parts?.[1] ?? url?.pathname ?? "";
	return `${host.toLowerCase()}/${path.replace(/^\/|\/$/gu, "").replace(/\.git$/u, "")}`;
}
