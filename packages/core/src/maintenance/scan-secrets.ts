/**
 * Retroactive secret-scan sweep over already-stored memories.
 *
 * Day-one users of the scanner have an unscanned backlog: memories written
 * before the scanner shipped retain whatever secret-shaped content was in
 * their bodies, titles, narratives, etc. This sweep walks `memory_items`,
 * scans every content-bearing column, writes redacted versions back, and
 * refreshes junction tables (`memory_concept_refs`, `memory_file_refs`)
 * derived from the redacted columns so they cannot retain stale unredacted
 * concept strings.
 *
 * Idempotent — scanning an already-redacted string yields the same string
 * (the `[REDACTED:<kind>]` markers do not match any default rule), so a
 * second run is a no-op except for the work of reading rows.
 *
 * Concurrency — each row is updated in its own transaction with a
 * `WHERE rev = ?` guard so a concurrent legitimate write that bumped `rev`
 * is not silently clobbered. Removing local correction history alone must
 * never advance the live revision or generate a replication op.
 */

import type { Database } from "../db.js";
import type { CheckedReadContext } from "../filters.js";
import { RECOVERY_ORIGIN_SOURCE, splitImportMark } from "../imported-copy.js";
import { localReadContext, readableMemorySql } from "../local-read-context.js";
import { memoryWrittenHere } from "../memory-copy-provenance.js";
import { inOneSnapshot } from "../memory-reads.js";
import { writeMemoryRevision } from "../memory-revision-writes.js";
import { normalizeConcept } from "../ref-populate.js";
import { mergeDetections, type ScanDetection, SecretScanner } from "../secret-scanner.js";
import { DEFAULT_SYNC_SCOPE_ID, localReplicationDeviceId } from "../sync-replication.js";
import { queueVectorBackfill } from "../vector-backfill-queue.js";

export interface ScanSecretsRetroactiveOptions {
	/** Max rows to scan in this run. Omit (or pass null/0) for "everything". */
	limit?: number | null;
	/** Preview redactions without writing. */
	dryRun?: boolean;
	/** Custom scanner. Defaults to a fresh `SecretScanner` with built-in rules. */
	scanner?: SecretScanner;
	/**
	 * Per-row content length above which we skip and count rather than spend
	 * scanner CPU on a single huge body. Default 1 MiB. Note: this is a CPU
	 * cap, not a memory cap — the row's columns are already loaded into Node
	 * before this check.
	 */
	maxRowBytes?: number;
	/** Which Spaces this device may read, resolved after the scan. Defaults to what the store says. */
	readContext?: () => CheckedReadContext;
}

/**
 * Per-row summary of what got redacted. The redacted title is safe to display
 * (markers, not the original value) and lets a caller manually look the
 * memory up in the DB to confirm a hit was a real secret vs. a false positive
 * before committing to a non-dry-run sweep. It is null for a memory that this device may not read.
 */
export interface ScanSecretsRetroactiveSample {
	id: number;
	redactedTitle: string | null;
	detections: ScanDetection[];
}

/**
 * A memory redacted on this device only, though sync may already have delivered
 * its content: no revision can carry the redaction, because this device cannot
 * show it created this copy. Its peers keep the unredacted copy until it is redacted
 * where it was written, or removed from them.
 */
export interface UnpropagatedRedaction {
	id: number;
	scope_id: string | null;
}

export interface ScanSecretsRetroactiveResult {
	checked: number;
	updated: number;
	skippedOversized: number;
	staleWrites: number;
	detections: ScanDetection[];
	samples: ScanSecretsRetroactiveSample[];
	unpropagatedRedactions: UnpropagatedRedaction[];
}

/**
 * The report entry for a redaction that stays on this device although sync may
 * already have delivered the memory: it sits in a scope that sync serves, by
 * ops or by snapshot pages. Whether an op for it survives here does not matter,
 * since snapshots carry memories without ops and retention prunes old ops.
 */
function unpropagatedRedaction(
	db: Database,
	row: Pick<MemoryRow, "id" | "import_key" | "scope_id">,
	deviceId: string,
): UnpropagatedRedaction | null {
	if (!row.import_key || !row.scope_id || row.scope_id === DEFAULT_SYNC_SCOPE_ID) return null;
	if (memoryWrittenHere(db, row.id, deviceId)) return null;
	const served = db
		.prepare("SELECT 1 FROM replication_scopes WHERE scope_id = ? AND authority_type != 'local'")
		.get(row.scope_id);
	return served ? { id: row.id, scope_id: row.scope_id } : null;
}

interface MemoryRow {
	id: number;
	rev: number;
	import_key: string | null;
	scope_id: string | null;
	title: string | null;
	subtitle: string | null;
	body_text: string | null;
	narrative: string | null;
	tags_text: string | null;
	facts: string | null;
	concepts: string | null;
	files_read: string | null;
	files_modified: string | null;
	metadata_json: string | null;
	actor_display_name: string | null;
	origin_source: string | null;
}

const DEFAULT_MAX_ROW_BYTES = 1024 * 1024;

function rowBytes(row: MemoryRow): number {
	let total = 0;
	for (const v of [
		row.title,
		row.subtitle,
		row.body_text,
		row.narrative,
		row.tags_text,
		row.facts,
		row.concepts,
		row.files_read,
		row.files_modified,
		row.metadata_json,
		row.actor_display_name,
		row.origin_source,
	]) {
		if (typeof v === "string") total += v.length;
	}
	return total;
}

function scanArrayJson(
	json: string | null,
	scanner: SecretScanner,
): {
	json: string | null;
	detections: ScanDetection[];
	changed: boolean;
} {
	if (json == null || json.length === 0) return { json, detections: [], changed: false };
	let parsed: unknown;
	try {
		parsed = JSON.parse(json);
	} catch {
		return { json, detections: [], changed: false };
	}
	if (!Array.isArray(parsed)) return { json, detections: [], changed: false };
	const lists: ScanDetection[][] = [];
	const next: unknown[] = [];
	let changed = false;
	for (const item of parsed) {
		if (typeof item === "string") {
			const r = scanner.scan(item);
			if (r.redacted !== item) changed = true;
			lists.push(r.detections);
			next.push(r.redacted);
		} else {
			next.push(item);
		}
	}
	return {
		json: changed ? JSON.stringify(next) : json,
		detections: mergeDetections(...lists),
		changed,
	};
}

function scanMetadataJson(
	json: string | null,
	scanner: SecretScanner,
): {
	json: string | null;
	detections: ScanDetection[];
	changed: boolean;
} {
	if (json == null || json.length === 0) return { json, detections: [], changed: false };
	let parsed: unknown;
	try {
		parsed = JSON.parse(json);
	} catch {
		return { json, detections: [], changed: false };
	}
	if (parsed === null || typeof parsed !== "object") {
		return { json, detections: [], changed: false };
	}
	const { mark, rest } = splitImportMark(parsed);
	const r = scanner.redactValue(rest);
	if (r.detections.length === 0) {
		// Nothing matched. Preserve the original JSON bytes — re-stringifying a
		// parse round-trip would canonicalize whitespace and key order, which
		// makes every row with metadata report `changed=true` and triggers a
		// spurious UPDATE for content that was never actually touched.
		return { json, detections: [], changed: false };
	}
	const value = Array.isArray(r.value) ? r.value : { ...mark, ...(r.value as object) };
	return { json: JSON.stringify(value), detections: r.detections, changed: true };
}

function scanTagsText(
	text: string | null,
	scanner: SecretScanner,
): {
	text: string | null;
	detections: ScanDetection[];
	changed: boolean;
} {
	if (text == null || text.length === 0) return { text, detections: [], changed: false };
	const parts = text.split(/\s+/).filter(Boolean);
	const lists: ScanDetection[][] = [];
	const next: string[] = [];
	let changed = false;
	for (const part of parts) {
		const r = scanner.scan(part);
		if (r.redacted !== part) changed = true;
		lists.push(r.detections);
		next.push(r.redacted);
	}
	return {
		text: changed ? next.join(" ") : text,
		detections: mergeDetections(...lists),
		changed,
	};
}

/** The recovery origin is a fixed word that marks the copy, so it is not scanned. */
function scanOriginSource(value: string | null, scanner: SecretScanner) {
	if (value === RECOVERY_ORIGIN_SOURCE) return { value, detections: [], changed: false };
	return scanString(value, scanner);
}

function scanString(
	value: string | null,
	scanner: SecretScanner,
): { value: string | null; detections: ScanDetection[]; changed: boolean } {
	if (value == null || value.length === 0) {
		return { value, detections: [], changed: false };
	}
	const r = scanner.scan(value);
	return { value: r.redacted, detections: r.detections, changed: r.redacted !== value };
}

function asStringArray(json: string | null): string[] | null {
	if (json == null || json.length === 0) return null;
	try {
		const parsed = JSON.parse(json);
		if (!Array.isArray(parsed)) return null;
		return parsed.filter((v): v is string => typeof v === "string");
	} catch {
		return null;
	}
}

/** Accept the row update only after its embedding-source repair intent is persisted. */
function finishRedactionUpdate(
	db: Database,
	memoryId: number,
	update: { changes: number },
	embeddingSources: readonly { changed: boolean }[],
): boolean {
	if (update.changes === 0) return false;
	if (update.changes === 1 && embeddingSources.some((source) => source.changed)) {
		queueVectorBackfill(db, { upsertMemoryIds: [memoryId], deleteMemoryIds: [] });
	}
	return true;
}

/**
 * The condition for writing a redaction. Another device's version can arrive during the scan at the
 * same revision. The metadata names its writer, which the older reading would overwrite.
 */
const stillAsScanned = ({ rev, metadata_json }: MemoryRow) => ({
	expectedRev: rev,
	expectedValues: { metadata_json },
});

function historyScanner(db: Database, scanner: SecretScanner) {
	const entries = db.prepare<[number], { before_text: string; after_text: string }>(
		"SELECT before_text, after_text FROM local_memory_corrections WHERE memory_id = ?",
	);
	return (id: number) => {
		let detections: ScanDetection[] = [];
		let changed = false;
		for (const entry of entries.iterate(id)) {
			const before = scanString(entry.before_text, scanner);
			const after = scanString(entry.after_text, scanner);
			if (!before.changed && !after.changed) continue;
			changed = true;
			detections = mergeDetections(detections, before.detections, after.detections);
		}
		return { changed, detections };
	};
}

function eraseHistoryAtRevision(db: Database, row: MemoryRow) {
	return (
		db
			.prepare(`DELETE FROM local_memory_corrections WHERE memory_id = ?
		AND EXISTS (SELECT 1 FROM memory_items WHERE id = ? AND rev IS ?)`)
			.run(row.id, row.id, row.rev).changes > 0
	);
}

function refreshFileRefs(db: Database, id: number, read: string | null, modified: string | null) {
	db.prepare("DELETE FROM memory_file_refs WHERE memory_id = ?").run(id);
	const insert = db.prepare(
		"INSERT OR IGNORE INTO memory_file_refs (memory_id, file_path, relation) VALUES (?, ?, ?)",
	);
	for (const path of asStringArray(read) ?? []) {
		if (path) insert.run(id, path, "read");
	}
	for (const path of asStringArray(modified) ?? []) {
		if (path) insert.run(id, path, "modified");
	}
}

function refreshConceptRefs(db: Database, id: number, json: string | null) {
	db.prepare("DELETE FROM memory_concept_refs WHERE memory_id = ?").run(id);
	const concepts = asStringArray(json);
	if (!concepts) return;
	const insert = db.prepare(
		"INSERT OR IGNORE INTO memory_concept_refs (memory_id, concept) VALUES (?, ?)",
	);
	for (const concept of concepts) {
		const normalized = normalizeConcept(concept);
		if (normalized) insert.run(id, normalized);
	}
}

export function scanSecretsRetroactive(
	db: Database,
	opts: ScanSecretsRetroactiveOptions = {},
): ScanSecretsRetroactiveResult {
	const scanner = opts.scanner ?? new SecretScanner();
	const dryRun = opts.dryRun === true;
	const maxRowBytes = opts.maxRowBytes ?? DEFAULT_MAX_ROW_BYTES;
	const hasLimit = typeof opts.limit === "number" && Number.isInteger(opts.limit) && opts.limit > 0;
	const limitClause = hasLimit ? `LIMIT ${Number(opts.limit)}` : "";

	const rows = db
		.prepare(
			`SELECT id, rev, import_key, scope_id, title, subtitle, body_text, narrative, tags_text,
			        facts, concepts, files_read, files_modified, metadata_json,
			        actor_display_name, origin_source
			 FROM memory_items
			 ORDER BY id ASC
			 ${limitClause}`,
		)
		.all() as MemoryRow[];

	// Accumulate detections inline into a single map. We previously kept an
	// array-of-arrays and called `mergeDetections(...detectionLists)` at the
	// end; spreading >65k entries into a function call trips V8's argument-
	// stack limit on large stores ("Maximum call stack size exceeded").
	const detectionCounts = new Map<string, number>();
	const recordDetections = (list: ScanDetection[]): void => {
		for (const d of list) detectionCounts.set(d.kind, (detectionCounts.get(d.kind) ?? 0) + d.count);
	};
	const samples: ScanSecretsRetroactiveSample[] = [];
	const unpropagatedRedactions: UnpropagatedRedaction[] = [];
	const deviceId = localReplicationDeviceId(db);
	const scanHistory = historyScanner(db, scanner);
	let checked = 0;
	let updated = 0;
	let skippedOversized = 0;
	let staleWrites = 0;

	for (const row of rows) {
		checked++;
		const history = scanHistory(row.id);
		if (rowBytes(row) > maxRowBytes) {
			skippedOversized++;
			// Correction bodies have their own size limit. Never report an unscanned title.
			if (!history.changed) continue;
			if (!dryRun && !eraseHistoryAtRevision(db, row)) {
				staleWrites++;
				continue;
			}
			recordDetections(history.detections);
			samples.push({ id: row.id, redactedTitle: null, detections: history.detections });
			updated++;
			continue;
		}

		const titleResult = scanString(row.title, scanner);
		const subtitleResult = scanString(row.subtitle, scanner);
		const bodyResult = scanString(row.body_text, scanner);
		const narrativeResult = scanString(row.narrative, scanner);
		const actorNameResult = scanString(row.actor_display_name, scanner);
		const originSourceResult = scanOriginSource(row.origin_source, scanner);
		const tagsResult = scanTagsText(row.tags_text, scanner);
		const factsResult = scanArrayJson(row.facts, scanner);
		const conceptsResult = scanArrayJson(row.concepts, scanner);
		const filesReadResult = scanArrayJson(row.files_read, scanner);
		const filesModifiedResult = scanArrayJson(row.files_modified, scanner);
		const metaResult = scanMetadataJson(row.metadata_json, scanner);

		// Aggregate detections + sample only when the operation will actually
		// land. For dry-run that is "always" — the read-only path always
		// reports what it would have done. For real runs we defer recording
		// until after the transaction-with-rev-guard succeeds, so a stale
		// write (concurrent rev bump) does not appear in `detections` /
		// `samples` as if it had been redacted.
		const fieldResults = [
			titleResult,
			subtitleResult,
			bodyResult,
			narrativeResult,
			actorNameResult,
			originSourceResult,
			tagsResult,
			factsResult,
			conceptsResult,
			filesReadResult,
			filesModifiedResult,
			metaResult,
		];
		const changed = fieldResults.some((result) => result.changed);
		if (!changed && !history.changed) continue;
		const results = [...fieldResults, history];
		const recordResult = (): void => {
			for (const result of results) recordDetections(result.detections);
			const perRow = mergeDetections(...results.map((result) => result.detections));
			samples.push({
				id: row.id,
				redactedTitle: titleResult.value,
				detections: perRow,
			});
			if (!changed) return;
			const unpropagated = unpropagatedRedaction(db, row, deviceId);
			if (unpropagated) unpropagatedRedactions.push(unpropagated);
		};

		if (dryRun) {
			recordResult();
			updated++;
			continue;
		}

		// Single-row transaction so a concurrent legitimate writer that bumped
		// `rev` is not silently clobbered. Junction-table refresh is done in
		// the same transaction so the row's stored columns and its derived
		// indexes never disagree.
		const ok = db.transaction(() => {
			if (!changed) return eraseHistoryAtRevision(db, row);
			// A redaction of a copy this device created is a new revision with its op, so
			// peers that hold it get it. Any other redaction stays here and is reported.
			const written = writeMemoryRevision(db, {
				memoryId: row.id,
				changes: {
					title: titleResult.value,
					subtitle: subtitleResult.value,
					body_text: bodyResult.value,
					narrative: narrativeResult.value,
					tags_text: tagsResult.text,
					facts: factsResult.json,
					concepts: conceptsResult.json,
					files_read: filesReadResult.json,
					files_modified: filesModifiedResult.json,
					metadata_json: metaResult.json,
					actor_display_name: actorNameResult.value,
					origin_source: originSourceResult.value,
				},
				...stillAsScanned(row),
			});
			const result = { changes: Number(written) };
			if (!finishRedactionUpdate(db, row.id, result, [titleResult, bodyResult])) return false;
			// Redacting a title or metadata alone does not fire the body erasure trigger.
			db.prepare("DELETE FROM local_memory_corrections WHERE memory_id = ?").run(row.id);
			// Junction tables derive from concepts and files_read/files_modified
			// and index the raw strings. If we redacted any of those columns,
			// the junction tables still hold the unredacted form and act as a
			// side-channel for queries / exports that read them.
			if (conceptsResult.changed) {
				refreshConceptRefs(db, row.id, conceptsResult.json);
			}
			if (filesReadResult.changed || filesModifiedResult.changed) {
				refreshFileRefs(db, row.id, filesReadResult.json, filesModifiedResult.json);
			}
			return true;
		})();

		if (ok) {
			recordResult();
			updated++;
		} else {
			staleWrites++;
		}
	}

	return {
		checked,
		updated,
		skippedOversized,
		staleWrites,
		detections: Array.from(detectionCounts.entries()).map(([kind, count]) => ({ kind, count })),
		samples: shownSamples(db, { samples, scanner, readContext: opts.readContext }),
		unpropagatedRedactions,
	};
}

/**
 * Hidden memories are redacted like the others, but reported without their title. A shown title is
 * read again, because the scanned one can be from before this device could read the memory.
 */
function shownSamples(
	db: Database,
	options: {
		samples: ScanSecretsRetroactiveSample[];
		scanner: SecretScanner;
		readContext?: () => CheckedReadContext;
	},
): ScanSecretsRetroactiveSample[] {
	const { samples, scanner, readContext = () => localReadContext(db) } = options;
	if (samples.length === 0) return samples;
	const titles = inOneSnapshot(db, () => {
		const readable = readableMemorySql(readContext());
		return new Map(
			db
				.prepare(`SELECT id, title FROM memory_items
					WHERE id IN (SELECT value FROM json_each(?)) AND ${readable.sql}`)
				.raw()
				.all(JSON.stringify(samples.map(({ id }) => id)), ...readable.params) as Array<
				[number, string | null]
			>,
		);
	});
	return samples.map((sample) => {
		if (sample.redactedTitle === null) return sample;
		const title = titles.get(sample.id) ?? null;
		return { ...sample, redactedTitle: scanString(title, scanner).value };
	});
}
