/** An earlier memory's metadata as an object, also from JSON in text. Null when it is anything else. */
export function normalizeImportMetadata(importMetadata: unknown): Record<string, unknown> | null {
	if (importMetadata == null) return null;
	if (typeof importMetadata === "string") {
		try {
			const parsed = JSON.parse(importMetadata) as unknown;
			return parsed != null && typeof parsed === "object" && !Array.isArray(parsed)
				? (parsed as Record<string, unknown>)
				: null;
		} catch {
			return null;
		}
	}
	return typeof importMetadata === "object" && !Array.isArray(importMetadata)
		? ({ ...(importMetadata as Record<string, unknown>) } as Record<string, unknown>)
		: null;
}
