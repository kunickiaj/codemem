/** The metadata sources of the import paths, this release's and earlier ones'. */
const IMPORT_SOURCES: ReadonlySet<unknown> = new Set(["export", "claude-mem"]);

/** The `origin_source` ownership recovery stores. */
export const RECOVERY_ORIGIN_SOURCE = "manual_recovery";

/**
 * Splits the import source off stored metadata, for a caller that rewrites the rest of it, such
 * as secret redaction. The source is one of two fixed words, and dropping it would make an
 * imported copy look like a capture.
 */
export function splitImportMark(metadata: object): { mark: { source?: unknown }; rest: object } {
	if (Array.isArray(metadata)) return { mark: {}, rest: metadata };
	const { source, ...rest } = metadata as { source?: unknown };
	if (!IMPORT_SOURCES.has(source)) return { mark: {}, rest: metadata };
	return { mark: { source }, rest };
}

/**
 * Whether this stored copy was imported, or made by ownership recovery, going by what that path
 * stored with the row when it created it. Later writes keep these fields, and earlier releases
 * wrote the same ones. A recovered copy has a creation record here, so `memoryWrittenHere`
 * alone doesn't tell it from a capture.
 */
export function importedOrRecoveredCopy(row: {
	metadata_json: string | null;
	origin_source: string | null;
}): boolean {
	if (row.origin_source === RECOVERY_ORIGIN_SOURCE) return true;
	const metadata = storedMetadata(row.metadata_json);
	return IMPORT_SOURCES.has(metadata.source) || metadata.recovered_copy === true;
}

/** Stored metadata, or nothing when it can't be read. Unlike `fromJson`, it never logs the text. */
function storedMetadata(text: string | null): { source?: unknown; recovered_copy?: unknown } {
	try {
		const parsed: unknown = JSON.parse(text ?? "null");
		return parsed && typeof parsed === "object" ? parsed : {};
	} catch {
		return {};
	}
}
