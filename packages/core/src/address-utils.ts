/**
 * Shared address normalization utilities for the sync system.
 *
 * Used by both coordinator-store and sync-discovery to ensure
 * consistent address handling across the sync pipeline.
 */

/** Keep serial peer dialing bounded when network interfaces churn over time. */
export const MAX_PEER_ADDRESSES = 8;

/** Leave room for previously configured or successfully dialed fallback addresses. */
const COORDINATOR_FALLBACK_ADDRESSES = 2;

interface MergeAddressOptions {
	defaultHttpPort?: number;
	maxAddresses?: number;
}

/**
 * Normalize an address to a consistent URL form.
 *
 * Uses the built-in URL constructor for consistent normalization:
 * lowercases host, strips default ports (80/443), trims trailing slashes.
 * Returns empty string for invalid/empty input.
 */
export function normalizeAddress(address: string, options?: { defaultHttpPort?: number }): string {
	const value = address.trim();
	if (!value) return "";

	const hasScheme = value.includes("://");
	const withScheme = hasScheme ? value : `http://${value}`;
	const hasExplicitDefaultHttpPort = /^http:\/\/(?:\[[^\]]+\]|[^/?#:]+):0*80(?:[/?#]|$)/i.test(
		withScheme,
	);

	try {
		const url = new URL(withScheme);
		if (!url.hostname) return "";
		if (url.port && (Number(url.port) <= 0 || Number(url.port) > 65535)) return "";
		if (
			!url.port &&
			!hasExplicitDefaultHttpPort &&
			url.protocol === "http:" &&
			options?.defaultHttpPort
		) {
			const port = Math.trunc(options.defaultHttpPort);
			if (port <= 0 || port > 65535) return "";
			if (port !== 80 && (!hasScheme || /^http:\/\//i.test(value))) {
				url.port = String(port);
			}
		}
		return url.origin + url.pathname.replace(/\/+$/, "");
	} catch {
		return "";
	}
}

export function formatHostPort(host: string, port: number): string {
	const value = host.trim();
	if (!value) return "";
	const normalizedPort = Math.trunc(port);
	if (normalizedPort <= 0 || normalizedPort > 65535) return "";
	const authorityHost = value.includes(":") && !value.startsWith("[") ? `[${value}]` : value;
	return `${authorityHost}:${normalizedPort}`;
}

/**
 * Produce a dedupe key for an address while preserving scheme and path.
 */
export function addressDedupeKey(address: string): string {
	if (!address) return "";
	try {
		const url = new URL(address);
		const host = url.hostname.toLowerCase();
		if (host && url.port) return `${url.protocol}//${host}:${url.port}${url.pathname}`;
		if (host) return `${url.protocol}//${host}${url.pathname}`;
	} catch {
		// Not parseable
	}
	return address;
}

/**
 * Merge two address lists, normalizing and deduplicating.
 * Existing addresses come first, then new candidates.
 */
export function mergeAddresses(
	existing: string[],
	candidates: string[],
	options?: MergeAddressOptions,
): string[] {
	const normalized: string[] = [];
	const seen = new Set<string>();
	for (const address of [...existing, ...candidates]) {
		const cleaned = normalizeAddress(address, options);
		const key = addressDedupeKey(cleaned);
		if (!cleaned || seen.has(key)) continue;
		seen.add(key);
		normalized.push(cleaned);
		if (options?.maxAddresses && normalized.length >= options.maxAddresses) break;
	}
	return normalized;
}

/**
 * Merge address lists while preferring newly discovered candidates first.
 * Useful for coordinator presence refreshes where fresh addresses should beat
 * stale cached LAN/Docker addresses without dropping still-useful fallbacks.
 */
export function mergeAddressesPreferCandidates(
	existing: string[],
	candidates: string[],
	options?: MergeAddressOptions,
): string[] {
	return mergeAddresses(candidates, existing, options);
}

function isIpv6LinkLocalAddress(address: string): boolean {
	try {
		// URL hosts use brackets; fe80::/10 includes fe80 through febf.
		return /^\[fe[89ab][0-9a-f]:/i.test(new URL(address).hostname);
	} catch {
		// Preserve legacy normalization behavior for addresses without a URL origin.
		return false;
	}
}

/** Prefer coordinator results without letting a full response evict every existing fallback. */
export function mergeCoordinatorPeerAddresses(
	existing: string[],
	candidates: string[],
	manual: string[] = [],
	options?: { requiredFreshAddresses?: number; successfulAddress?: string },
): string[] {
	const pinned = mergeAddresses(manual, []);
	const manualFallbacks =
		pinned.length <= MAX_PEER_ADDRESSES
			? pinned
			: mergeAddresses(pinned.slice(0, 2), pinned.slice(-2));
	const protectedAddresses = mergeAddresses(
		options?.successfulAddress ? [options.successfulAddress] : [],
		manualFallbacks,
		{ maxAddresses: MAX_PEER_ADDRESSES },
	);
	const freshCandidates = mergeAddresses(candidates, []);
	// Explicit pairing keeps its supplied order; only coordinator presence is ranked.
	if (options?.requiredFreshAddresses === undefined) {
		freshCandidates.sort(
			(left, right) => Number(isIpv6LinkLocalAddress(left)) - Number(isIpv6LinkLocalAddress(right)),
		);
	}
	const fallbackFreshLimit = protectedAddresses.length
		? MAX_PEER_ADDRESSES - protectedAddresses.length
		: MAX_PEER_ADDRESSES - COORDINATOR_FALLBACK_ADDRESSES;
	const coordinatorFreshLimit =
		options?.requiredFreshAddresses === undefined
			? Math.min(freshCandidates.length, MAX_PEER_ADDRESSES - COORDINATOR_FALLBACK_ADDRESSES)
			: 0;
	const freshLimit = Math.max(
		fallbackFreshLimit,
		// A large manual archive must not crowd current coordinator addresses out of dialing.
		coordinatorFreshLimit,
		Math.min(
			options?.requiredFreshAddresses ?? (freshCandidates.length > 0 ? 1 : 0),
			MAX_PEER_ADDRESSES,
		),
	);
	if (freshLimit === 0) return protectedAddresses;
	const fresh = freshCandidates.slice(0, freshLimit);
	const withManual = mergeAddresses(
		fresh,
		protectedAddresses.slice(0, MAX_PEER_ADDRESSES - freshLimit),
		{
			maxAddresses: MAX_PEER_ADDRESSES,
		},
	);
	const withFallbacks = mergeAddresses(withManual, existing, { maxAddresses: MAX_PEER_ADDRESSES });
	return mergeAddresses(withFallbacks, freshCandidates, { maxAddresses: MAX_PEER_ADDRESSES });
}

/**
 * The path a peer address carries after its host and port, or "" for none.
 * The sync listener serves its routes at the root, and a request's signature
 * covers its path, so no transport can reach a listener through a path.
 */
export function peerAddressPath(address: string): string {
	const normalized = normalizeAddress(address);
	if (!normalized) return "";
	try {
		const { pathname } = new URL(normalized);
		return pathname === "/" ? "" : pathname;
	} catch {
		return "";
	}
}

/** The error for a peer address with a path, naming the address codemem needs instead. */
export function peerAddressPathMessage(address: string): string {
	const normalized = normalizeAddress(address) || address.trim();
	let root = normalized;
	try {
		root = new URL(normalized).origin;
	} catch {}
	return `Peer address ${normalized} has a path. codemem needs the address without a path, such as ${root}.`;
}

/** The first address in the list that has a path, or null when none does. */
export function firstPeerAddressWithPath(addresses: readonly string[]): string | null {
	return addresses.find((address) => peerAddressPath(address) !== "") ?? null;
}
