import type { Database } from "better-sqlite3";

/*
 * Releases up to 0.52 held an offline step that renamed a store's content tables for
 * per-Project storage. No startup, command or coordinator route ran it. codemem no longer
 * reads those names, so it refuses such a store before any other statement runs: opening
 * it as an ordinary store would create empty tables beside the renamed ones.
 */
const RENAMED = [
	"project_sessions",
	"project_memory_items",
	"project_memory_fts",
	"project_memory_items_ai",
	"project_memory_items_au",
	"project_memory_items_ad",
	"project_memory_concept_refs",
	"project_memory_file_refs",
	"project_memory_local_creation_snapshots",
	"project_memory_corrections",
	"project_memory_vectors",
	"project_memory_vectors_rowids",
	"project_memory_vectors_v1",
	"project_memory_vectors_v1_rowids",
	"project_artifacts",
	"project_user_prompts",
	"project_session_summaries",
	"project_raw_events",
	"project_raw_event_flush_batches",
	"project_replication_ops",
	"project_sync_device",
	"project_learning_claim_revisions",
	"project_learning_claim_applicability",
	"project_learning_claim_evidence",
	"project_learning_claim_relationships",
	"project_learning_checkpoints",
	"project_learning_source_refs",
	"project_learning_erasure_markers",
	"project_learning_turn_feedback",
];

const renamedQuery = `SELECT 1 FROM main.sqlite_schema WHERE name IN (${RENAMED.map(
	(name) => `'${name}'`,
).join(",")}) LIMIT 1`;

/** Whether a store holds ordinary table names or renamed ones. Reads only. */
export function storageShape(db: Database): "legacy" | "transitioned" {
	return db.prepare(renamedQuery).get() ? "transitioned" : "legacy";
}

export function assertOrdinaryStorage(db: Database): void {
	if (storageShape(db) === "legacy") return;
	throw new Error(
		"This store was converted to per-Project storage, which this version of codemem can't open. Nothing was changed. Keep using your previous codemem version and report this at https://github.com/kunickiaj/codemem/issues",
	);
}

const PREPARATIONS = "scope_serving_preparations";

/*
 * Releases up to 0.52 could also prepare a group for per-Project serving, and limited that
 * group's transfers to a recently verified refresh. codemem no longer has the limit, so a
 * store that holds a preparation is refused rather than serving the group without it.
 */
export function assertNoPreparedServingGroups(db: Database): void {
	const table = db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = ?");
	if (!table.get(PREPARATIONS) || !db.prepare(`SELECT 1 FROM main.${PREPARATIONS} LIMIT 1`).get())
		return;
	throw new Error(
		`This store holds a group prepared for per-Project serving, which this version of codemem can't use (${PREPARATIONS}). Nothing was changed. Keep using your previous codemem version and report this at https://github.com/kunickiaj/codemem/issues`,
	);
}
