function stripTrailingSlashes(value: string): string {
	let end = value.length;
	while (end > 0 && value.charCodeAt(end - 1) === 47) end--;
	return end === value.length ? value : value.slice(0, end);
}

function hasUrlScheme(value: string): boolean {
	const separator = value.indexOf("://");
	if (separator <= 0) return false;
	const first = value.charCodeAt(0);
	if (!((first >= 65 && first <= 90) || (first >= 97 && first <= 122))) return false;
	for (let i = 1; i < separator; i++) {
		const code = value.charCodeAt(i);
		const isLetter = (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
		const isDigit = code >= 48 && code <= 57;
		if (!isLetter && !isDigit && code !== 43 && code !== 45 && code !== 46) return false;
	}
	return true;
}

/** Normalize a peer address, using HTTP when it has no scheme. */
export function buildBaseUrl(address: string): string {
	const trimmed = stripTrailingSlashes(address.trim());
	if (!trimmed) return "";
	if (hasUrlScheme(trimmed)) return trimmed;
	return `http://${trimmed}`;
}

/**
 * Normalize the scheme, host, path and query for a coordinator identity.
 * Only HTTP and HTTPS URLs without credentials can identify a coordinator.
 */
export function normalizedCoordinatorId(value: string): string | null {
	try {
		const normalized = buildBaseUrl(value);
		if (!normalized) return null;
		const parsed = new URL(normalized);
		if (
			(parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
			!parsed.host ||
			parsed.username ||
			parsed.password
		) {
			return null;
		}
		const path = parsed.pathname === "/" ? "" : parsed.pathname;
		return `${parsed.protocol}//${parsed.host}${path}${parsed.search}`;
	} catch {
		return null;
	}
}
