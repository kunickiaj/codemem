/*
 * Every production file that reads stored text or sends it to a model either checks which Spaces
 * this device may read, or is listed here with the reason why it doesn't have to.
 *
 * It looks at whole files, so it can't tell when only one of a file's reads has a check.
 *
 * If this test names your file: apply the check before the text leaves the store, for example with
 * `buildFilterClauses`, `readableMemorySql` or `shownSessionSql`. List the file only if its text
 * stays in the store or its caller checks.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const PACKAGES = fileURLToPath(new URL("../..", import.meta.url));

const TABLES =
	"memory_items|memory_fts|session_summaries|sessions|user_prompts|artifacts|raw_events|raw_event_sessions";
const DRIZZLE_TABLES =
	"memoryItems|sessionSummaries|sessions|userPrompts|artifacts|rawEvents|rawEventSessions";
const READS_TEXT = new RegExp(
	[
		`\\b(?:FROM|JOIN)\\s+(?:main\\.)?(?:${TABLES})\\b`,
		`\\.(?:from|innerJoin|leftJoin)\\(\\s*(?:schema\\.)?(?:${DRIZZLE_TABLES})\\b(?!\\.)`,
		"await (?:client|observer)\\.observe\\(|\\.observeStructuredJson\\(",
	].join("|"),
);
const CHECKS_SPACES = new RegExp(
	[
		"CheckedReadContext|ownershipFilterContext|readContext|localReadContext",
		"buildFilterClauses|visibleScopeIds|resolveVisibleScopeIds|assertSessionReadable",
	].join("|"),
);

/** Files without a check of their own, by the reason. */
const UNCHECKED: Record<string, readonly string[]> = {
	"creates or upgrades the tables": [
		"core/src/db.ts",
		"core/src/learning-retry-schema.ts",
		"core/src/memory-fact-index-backfill.ts",
		"core/src/memory-fact-index-schema.ts",
		"core/src/schema-bootstrap.ts",
		"core/src/schema-migrations.ts",
		"core/src/schema.ts",
	],
	"stores, moves or sends copies, by the rules for sending": [
		"core/src/arriving-text-copy.ts",
		"core/src/coordinator-free-lane.ts",
		"core/src/copies-set-aside.ts",
		"core/src/exchange-sealed-position.ts",
		"core/src/exchange-passed.ts",
		"core/src/legacy-source-cutoff.ts",
		"core/src/local-copy-removal.ts",
		"core/src/local-origin-claim.ts",
		"core/src/lost-copies.ts",
		"core/src/memory-author-decision.ts",
		"core/src/memory-copy-lookups.ts",
		"core/src/memory-copy-provenance.ts",
		"core/src/memory-creation-provenance.ts",
		"core/src/memory-forget-history.ts",
		"core/src/memory-placement.ts",
		"core/src/memory-revision-writes.ts",
		"core/src/memory-sharing.ts",
		"core/src/memory-tombstones.ts",
		"core/src/project-move-arrival.ts",
		"core/src/project-move-deletion-evidence.ts",
		"core/src/project-scope-resume.ts",
		"core/src/project-space-refile.ts",
		"core/src/project-space-send.ts",
		"core/src/received-copy.ts",
		"core/src/received-memory-evidence.ts",
		"core/src/replication-backfill-state.ts",
		"core/src/replication-backfill.ts",
		"core/src/scope-backfill.ts",
		"core/src/scope-project-mappings.ts",
		"core/src/scope-stamping.ts",
		"core/src/session-export-identity-mutation.ts",
		"core/src/session-export-identity.ts",
		"core/src/share-provisioning.ts",
		"core/src/snapshot-cross-scope-reconcile.ts",
		"core/src/snapshot-moved-copy-guard.ts",
		"core/src/own-copy-change.ts",
		"core/src/sync-bootstrap.ts",
		"core/src/sync-memory-copies.ts",
		"core/src/sync-pass.ts",
		"core/src/sync-replication.ts",
		"core/src/unapplied-changes.ts",
	],
	"changes or indexes stored rows, and prints at most counts and IDs": [
		"core/src/exchange-notices.ts",
		"core/src/maintenance/backfill-narrative.ts",
		"core/src/maintenance/backfill-tags.ts",
		"core/src/maintenance/dedup-keys.ts",
		"core/src/maintenance/low-signal.ts",
		"core/src/raw-event-auth-recovery.ts",
		"core/src/ref-backfill.ts",
		"core/src/repository-discovery-cache.ts",
		"core/src/semantic/validated-vector-index-audit.ts",
		"core/src/semantic/validated-vector-index-mutations.ts",
		"core/src/session-context-backfill.ts",
		"core/src/session-repository-identity.ts",
		"core/src/summary-dedup-backfill.ts",
		"core/src/vector-index-upgrade.ts",
		"core/src/vector-migration.ts",
		"core/src/vector-writes.ts",
		"core/src/vectors.ts",
	],
	"gives only counts, IDs or a refusal": [
		"cli/src/commands/sync-bootstrap.ts",
		"core/src/boundary-readiness-inventory.ts",
		"core/src/coordinator-owner-review-local.ts",
		"core/src/exchange-skipped.ts",
		"core/src/local-project-inventory.ts",
		"core/src/maintenance/reliability.ts",
		"core/src/memory-duplicate-copies.ts",
		"core/src/project-change-unavailable.ts",
		"core/src/project.ts",
		"core/src/unapplied-outcome.ts",
		"viewer-server/src/routes/diagnostics.ts",
	],
	"records which memories were used": [
		"core/src/prompt-pack-ledger.ts",
		"core/src/retrieval-ledger.ts",
		"core/src/retrieval-surface-ledger.ts",
	],
	"gets the condition or the readable rows from its caller": [
		"core/src/shown-memory-author.ts",
		"core/src/maintenance/memory-artifact-report.ts",
		"core/src/maintenance/memory-role-report.ts",
		"core/src/project-candidates.ts",
		"core/src/repository-mapping-aliases.ts",
		"core/src/semantic/semantic-worker-ranking.ts",
		"core/src/text-ranking.ts",
	],
	"decides by every session, and its caller leaves out the names that aren't shown": [
		"core/src/team-recovery-projects.ts",
	],
	"opens a memory only after the store returned it as readable": ["core/src/memory-correction.ts"],
	"reads text only through learning-access.ts, which checks": [
		"core/src/learning-comparison-store.ts",
		"core/src/learning-confirmation-store.ts",
		"core/src/learning-delivery.ts",
		"core/src/learning-discovery.ts",
		"core/src/learning-fact-ranking.ts",
		"core/src/learning-local-candidates.ts",
		"core/src/learning-review.ts",
		"core/src/learning-shadow-replay.ts",
	],
	"reads only who a memory names, to hold it back": ["core/src/sent-memory-person.ts"],
	"names only sessions whose memories are all in Local only": ["core/src/project-relabel.ts"],
	"stores conversations of the coding tool, and prints at most counts": [
		"core/src/pi-sessions-import.ts",
	],
	"picks a session, whose memories its caller then reads with a check": [
		"core/src/automatic-continuity.ts",
	],
	"processes captured events, and `ingest-pipeline.ts` checks the session before each model request":
		[
			"core/src/ingest-pipeline.ts",
			"core/src/observer-output.ts",
			"core/src/raw-event-context.ts",
			"core/src/raw-event-flush-claim.ts",
			"core/src/raw-event-flush-cursor.ts",
			"core/src/raw-event-ingest.ts",
		],
};

function productionFiles(): string[] {
	return readdirSync(PACKAGES, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.flatMap((entry) => sourceFiles(join(PACKAGES, entry.name)))
		.map((path) => relative(PACKAGES, path));
}

const NOT_PRODUCTION = /\.test\.|\.test-|\.eval\.|\.perf\.|test-|-fixtures?\.|\.generated\./;
const SKIPPED_FOLDERS = new Set([
	"node_modules",
	"dist",
	"static",
	"scripts",
	"visual",
	"device-harness",
]);

function sourceFiles(folder: string): string[] {
	return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
		const path = join(folder, entry.name);
		if (entry.isDirectory()) return SKIPPED_FOLDERS.has(entry.name) ? [] : sourceFiles(path);
		const isSource = /\.(?:ts|tsx|js|mjs)$/.test(entry.name) && !NOT_PRODUCTION.test(entry.name);
		return isSource ? [path] : [];
	});
}

it("knows every file that reads stored text without a check on Spaces", () => {
	const unchecked = productionFiles().filter((file) => {
		const source = readFileSync(join(PACKAGES, file), "utf8");
		return READS_TEXT.test(source) && !CHECKS_SPACES.test(source);
	});
	expect(unchecked).toContain("core/src/sync-replication.ts");
	expect(unchecked.sort()).toEqual(Object.values(UNCHECKED).flat().sort());
});
