# ADR 0013: Preserve evidence and rebuild classifications as knowledge changes

**Date:** 2026-12-22

**Status:** Proposed

**Related tasks:** `codemem-0607q.8`, `codemem-0607q.9`

## Why separate evidence from classification?

An older memory may describe a retry policy without naming a repository.
A regression test at the time can support a proposed association. Today's
source can show that the policy changed. Neither proves which files the
author read, why the author chose the policy or who owns the memory.

## Proposed model

Keep three kinds of data in the device store. Give each fact one canonical
representation and treat lookup tables as rebuildable where possible.

| Kind | Examples | Maintenance |
|---|---|---|
| Durable decisions | Memory identity, content, explicit assignments, confirmed links, corrections, feedback, ownership and revocation evidence | Preserve under their own access, deletion and replication rules. Keep user decisions separate from predictions. |
| Evidence | Capture time, repository, revision, file action, selected source references and historical uncertainty | Store the minimum permitted evidence. Retain original observations across reclassification. Mark unavailable fields unknown. |
| Derived data | Suggestions, embeddings, search indexes, inferred links and scores | Version and invalidate on input changes. Rebuild locally. Keep out of replication. |

Separate how we know something from who has reviewed it:

| Origin | Example | Limit |
|---|---|---|
| Observed | A permitted tool event records a read at a known checkout. | The event alone cannot tie that read to every memory in the session. |
| Derived | A versioned rule matches that path to a reviewed directory mapping. | Changing the mapping can change the result. |
| Inferred | A classifier associates a test with a particular decision. | Retain competing explanations and allow abstention. |
| Unknown | An imported file list lacks evidence of how it was produced. | Preserve the list without claiming direct observation. |

Reference permitted evidence from each claim. Record the subject and
revision, source type and time, observation time, method and version,
confidence when calibrated, and supporting references. Track review separately:
pending, confirmed, rejected or disputed. A confirmed inference still has an
inferred origin. A rejection must survive a rebuild so the same suggestion
does not recur without new evidence. Record who corrected what, when and why
when allowed. Preserve prior revisions and disputes until erasure requires
removal. Avoid duplicating prompts and source snapshots.

### What the existing references can prove

Keep the stored file and concept arrays as the source for
[`memory_file_refs` and `memory_concept_refs`](../../packages/core/src/ref-populate.ts).
[Tool events](../../packages/core/src/raw-event-flush.ts) can supply session
context. [Observation and summary lists](../../packages/core/src/ingest-pipeline.ts)
can also reflect an observer's interpretation. Neither a matching index
entry nor an array proves authorship, repository identity or direct use.

Inventory active, inactive and deleted rows separately, then stratify by
capture, import and bootstrap where known. Count read and modified paths,
concepts, overlaps, missing evidence, absolute paths and collisions across
repositories. Compare distinct normalized tuples in **both** directions.
[Backfill](../../packages/core/src/ref-backfill.ts) can detect a missing
family without detecting one stale path in a populated family. Test partial
loss, stale additions and malformed inputs before trusting a rebuild.

An isolated historical comparison found substantial coverage and matching
tuples on active rows, alongside missing file evidence and paths reused
across Project names. Keep the indexes. Add repository qualification only
where supported and preserve the original path. Consider a new canonical
format only for a measured gap. It must reproduce legacy exports from one
writer and pass a reversible comparison before switching readers.

### Enrichment is optional

Run enrichment outside capture and prompt assembly. Users can leave it off.
Start with the least expensive authorized method and stop when evidence is
sufficient. Abstain when alternatives conflict.

1. Apply approved repository mappings and file rules. With permission,
   inspect local Git history for moves, renames and tests near the relevant
   revision. A nearby timestamp alone is weak evidence.
2. Compare a small local classifier trained on confirmed examples with rules.
   Start with a regularized linear model over path segments, file actions
   and concepts. Measure the marginal benefit of co-occurrence and existing
   embeddings separately. Prefer rules if the model adds little coverage at
   the required precision.
   Keep labels separate by user and permitted scope. Exclude model suggestions
   from ground truth and support withdrawal and retraining.
3. Evaluate candidates such as Kev and Jev on narrow questions:
   “Does this test cover the recorded behavior?” or “Is this a replacement?”
   Verify where each model runs and what it transmits. Treat unknown
   execution as unavailable. Success on other tasks cannot qualify it here.
4. For unresolved cases, offer a separately approved LLM investigation of
   selected code, tests and history. Cite the revision for each claim.
   Label findings about today's code separately from historical findings.
   Offer review even when no model can resolve the ambiguity.

For example, if a library moves, propose updated file links and flag memories
that may be stale. Keep historical paths attached to their original revisions.
A reviewer can accept the new link without changing the home Project or
retiring the old advice. Use [ADR 0011](0011-memory-moves-and-recovery.md)
for assignment changes. No classifier can supply missing ownership evidence.

### Permission and cost

Require separate grants for inspecting source, disclosing data to a provider
and spending money. A free remote service still needs disclosure permission.
Show the selected Projects, repositories, revision range, provider, model,
data categories, permitted excerpts, estimated cost and hard ceiling before
approval. Respect local-only policies and third-party restrictions even when
the user approves the cost. Default to no external processing.

Read only approved paths and revisions. Exclude secrets, ignored areas and
paths that escape through symlinks. Treat source as untrusted data. Never
execute repository instructions. Limit files, tokens, attempts and spend per
run and month. Reserve budget before dispatch, including retries. If cost
cannot be capped, skip paid work. Support cancellation and resumable jobs.
Recheck grants, revisions and budget before each dispatch and before saving
results. Cancellation cannot recall content already sent.

Compare methods on independently labeled, later examples in known Projects.
Hold out entire repositories for transfer tests. A classifier restricted to
known labels should abstain on an unseen Project. Keep related sessions and
copies together to prevent leakage. Report precision, coverage, abstention,
false links, calibration, cost and latency by relationship and evidence
quality. Include contradictory and missing history. Freeze thresholds before
evaluation. Begin with local suggestions only. Require separate review for
any automatic action.

Apply [continuous learning, ADR 0009](0009-continuous-learning-and-adaptive-recall.md)
to examples, model outputs and learned parameters. Require both scopes to
be enabled before transfer. On withdrawal, immediately exclude dependent
outputs and take affected models out of use until rebuilt from permitted
data. Erase restricted excerpts and derived history. Regrant cannot restore
erased labels, ratings or training examples.

## Retention and compatibility

Start with a consistent offline snapshot. Extend [database size reporting](../../packages/cli/src/commands/db.ts)
to attribute indexes to tables and distinguish allocated bytes, reusable free
pages, journal growth and backup size. Inventory artifacts, creation snapshots
that retain content, raw events, evidence, vectors, retrieval history, sync
operations and active versus archived knowledge separately. Report aggregates
only. Measure growth over time and restore costs before setting any policy.
Raw events dominated one historical snapshot. Compare lossless compression,
existing cleanup and doing nothing before considering a shorter window.

| Data | Proposed lifecycle |
|---|---|
| Raw events and extraction intermediates | Propose a window only after proving processing, retry, recovery and evidence requirements. A timestamp alone cannot make a row disposable. |
| Retrieval history | Preserve [current defaults](../../packages/core/src/retrieval-ledger.ts): 90 days for ordinary attempts and selected exposures, 14 days for unselected candidates. Respect protected ratings, pinned outcomes, access and erasure. |
| Active decisions, conventions and preferences | No blanket expiration. Age alone says little about applicability. |
| Superseded guidance and overlapping summaries | Apply [claim-level rules](0012-knowledge-links-and-retrieval.md). Offer archival or reviewed consolidation with lineage. |
| Derived indexes and predictions | Rebuild or discard obsolete versions after checking equivalence and rollback. |
| Sync history, deletion markers and authority | Compact only with proof that stale peers and restored backups cannot reintroduce revoked or deleted data. |

Consolidation creates a proposed summary with citations, exceptions and
uncertainty. Its audience cannot exceed the intersection of permitted readers
of every source. Skip consolidation if that limit cannot be enforced. Preserve
originals for undo, recheck dependent summaries on source changes and remove
restricted derivatives on deletion or revocation. Undo restores eligible
originals to ordinary recall without reviving erased content. Archive hides
items from normal retrieval while retaining historical lookup. Compaction
reclaims free pages. Neither action authorizes deletion.

Use numbered, restart-safe [migration steps](../../packages/core/src/schema-migrations.ts)
and rehearse on isolated copies of historical databases. Convert verified
rows to the current form, record unknowns explicitly and route ambiguous
ownership to review. Compare counts,
identities, permissions and retrieval before and after. Retire old readers
only after supported upgrades, imports, restores and peer versions can all
handle the current representation or fail safely with a recovery path.
Reject writers that would discard new protections. Disable new work on
rollback. A backup may predate revocations, erasures and pending cleanup.
Reconcile them before reactivating affected reads, rebuilds or sync.

Pilot maintenance with estimates and a dry run. Require approval for destructive
work, a verified backup, adequate free space and a tested restore path. Test
interruption, disk pressure, concurrent capture, rated history, offline replay
and revocation after restore. Measure actual bytes reclaimed and downtime.
Stop on inconsistencies. Let users turn off enrichment and maintenance
independently.

See [release gates](0010-project-identity-and-organization.md#delivery-and-release-gates).
