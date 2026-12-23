# ADR 0012: Follow evidence across Projects during recall

**Date:** 2026-12-22

**Status:** Proposed

**Related tasks:** `codemem-0607q.7`, `codemem-0607q.17`, `codemem-0607q.26`

## Why link memories?

“Have we tried this before?” might require a rejected alternative, its test
results and a later decision that changed the constraints. A search for the
current API name can miss all three. Conversely, two very similar memories
can recommend opposite actions. Similarity alone cannot tell us which one
replaced the other.

## Proposed model

Keep the graph in SQLite alongside the existing memory store. Use indexed
tables for each relationship that has distinct integrity or access rules.
This lets one transaction update a memory and its links, and keeps backup,
offline operation and recovery within one database. Reconsider a separate
graph service only if measured queries justify another replication system.

| Relationship | Storage and meaning |
|---|---|
| Memory belongs to Project | At most one home under [ADR 0010](0010-project-identity-and-organization.md). |
| Memory concerns a Project or Component | Separate membership rows. A match can affect relevance without changing placement. |
| Memory mentions a concept or file | Reuse [reference indexes](../../packages/core/src/ref-populate.ts). Qualify file paths by repository when known. Preserve whether the file was read or changed. |
| Memory relates to another memory | A relevance hint with direction, source, revision, author and review state. It cannot suppress either result. |
| A claim supports, contradicts or replaces another | Reuse [claim revisions, evidence, applicability and typed relationships](../../packages/core/src/schema-migrations.ts) from continuous learning. |
| Source implements or tests a decision | Link the memory to evidence at a repository revision. Distinguish historical observations from later reconstruction. |

For example, a later test may disprove a retry limit on one platform without
invalidating the same memory's advice about logging. Use the existing
[claim resolver](../../packages/core/src/learning-resolver.ts) only with
verified evidence, applicable conditions and authorized revisions. If the
passage cannot stand alone, leave the memory intact. Never promote a file
match or a newer timestamp into a replacement. Keep claim resolution within
its approved Project scope. Use the trusted Project key and applicability
recorded for learning. Neither a display alias nor a local link can transfer
a lesson to another Project. An ambiguous binding excludes that lesson.

Index both directions of frequently traversed links. Use local keys inside
the database and resolve stable identities at import. Prevent duplicate links,
self-supersession and cycles in replacement chains. Concurrent replacements
require conflict review. Keep disputed alternatives available for inspection.
Five hundred memories mentioning a file need 500 references. Computing all
124,750 pairs would make edits expensive and imply relationships we never saw.

### Who can see and change a link?

Authorize the starting memory, link, evidence and destination independently
under the caller's current permissions. Apply the same checks to reverse
lookups, counts, explanations, exports and caches. An inaccessible endpoint
must leave no visible placeholder, name, count or hint. Revalidate before
returning results and invalidate affected caches on revocation or deletion.
Do not copy restricted text into a more widely visible explanation. A
hidden edge must not affect ordering, consume the visible candidate budget
or suppress an otherwise eligible result.

Keep inferred links local. An explicit link can travel only if the author
can share it and the recipient can read every required endpoint and the
relationship itself. Until peers can verify that, keep the link local too.
Never expand a Space or replicate another memory to satisfy a link.

Follow [continuous learning, ADR 0009](0009-continuous-learning-and-adaptive-recall.md).
Personal preferences, Project conventions, shared facts and statements about
another person have different subjects. Preserve attribution and uncertainty.
Only the owner can publish a correction, supersession or retirement through
existing sharing. Other readers can propose changes. An inferred conflict
cannot retire a memory. Keep personal ratings, ranking and learned preferences
private. Never adopt another reader's feedback as the current user's choice.
Require explicit enablement of both scopes for learning across Projects.
Invalidate dependent results as soon as access ends. Erase source-dependent
content, reasons and ratings as required. Regrant, restore and rebuild cannot
revive erased learning history.

### Retrieval and feedback

1. Start with authorized full-text and vector results, explicit Project scope
   and recent file context. Respect a user's hard filters throughout. A link
   out of Shop cannot widen a Shop-only request. Cross-Project search requires
   permission for both Projects and a request that includes them.
2. Start with one hop over repository-qualified changes and reviewed links.
   Cap fan-out, candidates and elapsed time. Skip common hubs and stop on
   repeated identities. Measure reads and concepts separately. Test a second
   hop only for a defined question, such as finding tests of an implementation.
3. Combine candidates within the original token budget. Prefer applicable
   claims for ordinary recall. Include superseded material for historical
   questions with dates and the reason for replacement when known. If a
   linked replacement is restricted, do not disclose its existence.
4. Deduplicate by identity and verified lineage without combining permissions.
   Record which individual memories reached the prompt. Every authorized
   recalled item must be independently reviewable, including historical,
   imported, cross-device and shared items. Recheck access on review and save.

Use the existing feedback modes and ledger. Distinguish returned candidates
from items actually delivered, and empty recall from missing delivery data.
Neither graph traversal nor feedback adds a model call or changes the stable
prompt prefix. A shadow run never delivers anything or records user feedback.

## Evaluation and fallback

1. Freeze tasks, expected evidence, negative cases and cutoffs before tuning.
   Reconstruct each store using only events available then, including links,
   mappings, permissions, corrections, source revisions and embeddings. A
   timestamp filter on today's graph lets future evidence influence the past.
   Include renames, abandoned approaches, shared libraries, common filenames,
   conflicting advice, missing references and questions with no good answer.
2. Compare the same tasks with ordinary search, [current file-aware recall](../../packages/core/src/pack.ts)
   (including candidates from modified files) and that same baseline plus
   traversal. Fix the query, scope, working set, renderer, tokenizer and budget.
   Count the whole rendered prompt contribution, including citations and
   explanations. Record truncation, empty answers, timeouts and missing runs.
3. Adapt the [supervised pilot](../../packages/core/src/learning-supervised.eval.ts)
   for new comparison groups and full token accounting. Randomize order and
   hide method labels. Independent reviewers grade answer usefulness, stale
   advice, incorrect suppression and citation support against the frozen
   evidence. Record disagreements and adjudicate before revealing methods.
   Report paired wins and regressions by task with uncertainty, duplicates,
   token use, cache reuse, p50/p95 latency and additional storage. Neither
   candidate counts nor lexical overlap measures answer quality.
4. Keep private cases local. [Learning replay](../../packages/core/src/learning-shadow-replay.ts)
   supports local evaluation only. Use a separate isolated multi-device suite
   for shared, imported, private and revoked cases. Compare with and without
   hidden data, including reverse queries, explanations, timing budgets,
   stale caches, erasure, regrant and individual review eligibility.

Before opening held-out results, register a minimum useful gain over the
file-aware baseline, tolerable losses per task class, sample size, latency
and storage limits. Missing grades or inconclusive results keep traversal
off. Require zero unauthorized disclosures, missed revocations, incorrect
suppression or lost feedback eligibility. Opt-in needs an independent review
of those results. Personal ranking has its own gate.

On timeout, missing indexes or disablement, discard graph candidates and
revalidate baseline results against current access and erasure rules. Omit
anything whose authority cannot be checked. Keep confirmed links intact.

See [release gates](0010-project-identity-and-organization.md#delivery-and-release-gates).
