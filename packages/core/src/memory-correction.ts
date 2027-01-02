import { fromJson, toJson } from "./db.js";
import { memoryWrittenHere } from "./memory-copy-provenance.js";
import { correctionAudience } from "./memory-correction-audience.js";
import { writeMemoryRevision } from "./memory-revision-writes.js";
import type { MemoryStore } from "./store.js";
import { localReplicationDeviceId, shownVisibility } from "./sync-replication.js";

export interface MemoryCorrection {
	audienceToken?: string;
	revision: number;
	visibility: "private" | "shared";
	body: string;
	start: number;
	end: number;
	replacement: string;
}

interface Source {
	project: string | null;
	session_project: string | null;
	title: string;
	body_text: string;
	narrative: string | null;
	facts: string | null;
	metadata_json: string;
	rev: number;
	visibility: "private" | "shared";
	workspace_id: string | null;
	workspace_kind: string | null;
}

// Packs prefer structured fields over the body. Include independent facts in
// the preview before folding those fields into one authoritative corrected body.
function editableBody(row: Source): string {
	let facts: unknown;
	try {
		facts = JSON.parse(row.facts ?? "[]");
	} catch {
		throw new Error("memory not found");
	}
	if (!Array.isArray(facts) || !facts.every((fact) => typeof fact === "string"))
		throw new Error("memory not found");
	let body = row.body_text;
	if (row.narrative && !body.includes(row.narrative)) body += `\n\n${row.narrative}`;
	for (const fact of facts) {
		if (!row.body_text.includes(fact) && !row.narrative?.includes(fact)) body += `\n- ${fact}`;
	}
	return body;
}

function correctedBody(body: string, edit: MemoryCorrection) {
	const { start, end, replacement } = edit;
	if (
		!Number.isSafeInteger(start) ||
		!Number.isSafeInteger(end) ||
		start < 0 ||
		start >= end ||
		end > body.length ||
		!replacement.trim() ||
		replacement.length > 4096
	)
		throw new Error("invalid correction");
	const result = body.slice(0, start) + replacement + body.slice(end);
	if (
		result === body ||
		result.length > 65536 ||
		result.includes("\0") ||
		/[\uD800-\uDFFF]/u.test(result)
	)
		throw new Error("invalid correction");
	return result;
}

function save(store: MemoryStore, id: number, row: Source, body: string, edit: MemoryCorrection) {
	if (edit.body !== body || edit.revision !== row.rev || edit.visibility !== shownVisibility(row))
		throw new Error("stale memory");
	const after = correctedBody(body, edit);
	if (store.scanner.scan(after).redacted !== after) throw new Error("invalid correction");
	const now = new Date().toISOString();
	const metadata = fromJson(row.metadata_json);
	delete metadata.narrative;
	delete metadata.facts;
	store.db
		.prepare(`INSERT INTO local_memory_corrections
		(memory_id,revision,before_text,after_text,changed_at) VALUES (?,?,?,?,?)`)
		.run(id, row.rev + 1, body, after, now);
	const written = writeMemoryRevision(store.db, {
		memoryId: id,
		expectedRev: row.rev,
		now,
		changes: { body_text: after, narrative: null, facts: null, metadata_json: toJson(metadata) },
	});
	if (!written) throw new Error("stale memory");
	return after;
}

export function memoryCorrection(
	store: MemoryStore,
	id: number,
	edit?: MemoryCorrection,
	keysDir?: string,
) {
	const { db } = store;
	const row = db
		.prepare(`SELECT m.*, s.project AS session_project FROM memory_items m
		JOIN sessions s ON s.id=m.session_id WHERE m.id = ? AND active = 1 AND deleted_at IS NULL
		AND rev >= 1 AND body_text IS NOT NULL`)
		.get(id) as Source | undefined;
	// A value that is neither counts only where the memory is kept on this device.
	const visibility = row && shownVisibility(row);
	if (
		!row ||
		(visibility !== "private" && visibility !== "shared") ||
		!store.getForMutation(id) ||
		!store.memoryOwnedBySelf({ ...row }) ||
		!memoryWrittenHere(db, id, localReplicationDeviceId(db))
	)
		throw new Error("memory not found");
	const original = editableBody(row);
	if (
		!original.trim() ||
		original.length > 65536 ||
		store.scanner.scan(original).redacted !== original
	)
		throw new Error("memory not found");
	const { project: memory_project, session_project } = row;
	const audience =
		visibility === "shared"
			? correctionAudience(store, id, { memory_project, session_project }, keysDir)
			: null;
	if (edit && edit.audienceToken !== audience?.token) throw new Error("stale memory");
	// The token can't show these: a preview held for another reason can have the same one.
	if (edit && audience?.projectsConflict) throw new Error("project names conflict");
	if (edit && audience?.needsProjectConfirmation) throw new Error("project confirmation required");
	const body = edit ? save(store, id, row, original, edit) : original;
	const history = db
		.prepare(`SELECT before_text AS before,after_text AS after,changed_at AS changedAt
		FROM local_memory_corrections WHERE memory_id=? ORDER BY revision DESC LIMIT 10`)
		.all(id) as { before: string; after: string; changedAt: string }[];
	return {
		title: row.title,
		audience,
		body,
		visibility,
		revision: row.rev + (edit ? 1 : 0),
		history: history.filter(
			({ before, after }) =>
				store.scanner.scan(before).redacted === before &&
				store.scanner.scan(after).redacted === after,
		),
	};
}
