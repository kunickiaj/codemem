# Architecture

codemem has five main pieces: **adapters** that capture shell/runtime activity, an **ingest pipeline** that turns raw events into typed memories, a **store** backed by SQLite, a **retrieval system** that combines keyword and semantic search, and a **viewer** for browsing everything.

## Components

| Component | What it does | Key files |
|-----------|-------------|-----------|
| Adapters | Capture and normalize agent events before enqueueing raw events | `packages/opencode-plugin/.opencode/plugins/codemem.js`, `packages/opencode-plugin/.opencode/lib/runtime.js`, `plugins/claude/scripts/ingest-hook.mjs`, `plugins/codex/scripts/ingest-hook.mjs`, `packages/core/src/claude-hooks.ts`, `packages/core/src/codex-hooks.ts`, `packages/core/src/pi-hooks.ts`, `packages/pi-extension/` |
| Ingest pipeline | Extracts tool events, builds transcripts, runs the observer | `packages/core/src/ingest-pipeline.ts`, `packages/core/src/ingest-events.ts` |
| Observer | Produces typed observations and session summaries from transcripts | `packages/core/src/observer-output.ts`, `packages/core/src/observer-output-schema.ts`, `packages/core/src/ingest-xml-parser.ts` |
| Store | SQLite persistence for sessions, memories, artifacts, embeddings | `packages/core/src/store.ts`, `packages/core/src/schema.ts` |
| Viewer | Local web UI + JSON APIs for stats, sessions, and memory items | `packages/viewer-server/src/`, `packages/ui/src/` |
| MCP server | Exposes memory tools (search, timeline, pack, remember, forget) plus stored Pi session search to OpenCode and other MCP clients | `packages/mcp-server/src/` |
| CLI | Ties everything together: ingest, serve, search, export/import, sync | `packages/cli/src/` |

The viewer trust model is intentionally local-first: it is designed for loopback access from the same machine, with
cross-origin protections for browser callers and limited config-route guardrails, but not a full remote auth/session
boundary.

## Data flow

```mermaid
flowchart LR
    OC["OpenCode"] -->|tool/message events| OCA["OpenCode adapter"]
    OCA -->|POST /api/raw-events| VW["Viewer API"]
    OCA -->|fallback: enqueue-raw-event CLI| DB
    CH["Claude hooks"] -->|normalize once; POST /api/raw-events| VW
    CH -->|same envelope: enqueue-raw-event| DB
    CX["Codex hooks"] -->|normalize once; POST /api/raw-events| VW
    CX -->|same envelope: enqueue-raw-event/spool| DB
    PI["pi extension"] -->|POST /api/pi-hooks (alias)| VW
    PI -->|fallback: pi-hook-ingest direct enqueue/spool| DB
    VW --> DB["SQLite"]
    DB -->|flush batch claimed| IN["Ingest pipeline"]
    IN --> OB["Observer"]
    OB -->|typed observations\nsession summary| IN
    IN -->|memories, artifacts| DB
    DB -->|search, pack| MCP["MCP server"]
    DB --> VW
```

1. Adapters capture tool/conversation lifecycle events and normalize them into raw events with optional `_adapter` envelopes.
2. OpenCode streams raw events to the viewer ingest API (`POST /api/raw-events`) with preflight checks (`GET /api/raw-events/status`) and can fall back to CLI queue enqueue when stream writes fail. Prompt-time packs and prompt-pack ledger transitions also use viewer POST APIs first, with CLI fallback only for retryable transport or version failures.
3. Claude and Codex use checked-in, dependency-free normalizers generated from their core TypeScript implementations. Each detached event wrapper normalizes once, posts the exact envelope to `POST /api/raw-events`, and reuses that serialization for `enqueue-raw-event` or durable spool fallback. The canonical endpoint accepts additive adapter metadata. Named hook routes remain compatibility aliases used by older packaged or plugin-free CLI paths; the current packaged-wrapper audit found no named-route strings, so the aliases are not primary but cannot be removed yet. The pi extension posts pi lifecycle payloads to `POST /api/pi-hooks`, a compatibility alias that maps the payload through `buildRawEventEnvelopeFromPiEvent` and runs `ingestNormalizedEnvelope` with `source: "pi"` — the same event identity as `POST /api/raw-events` with `source: "pi"` — with `codemem pi-hook-ingest` (plus spool) as the fallback.
4. The viewer/store persists raw events and queues durable flush batches.
5. Idle and sweeper workers claim batches and run them through ingest.
6. Before building session context, raw events are passed through `normalizeEventsForSessionContext` (in `ingest-transcript.ts`) which projects adapter-enveloped events (`_adapter` schema v1.0) into the flat `user_prompt` / `tool.execute.after` shapes that `buildSessionContext` scans. This is critical for Claude Code hook events which always arrive wrapped in the adapter envelope.
7. Ingest builds a transcript from user prompts and assistant messages, then hands it to the observer.
8. The observer returns typed observations and an optional session summary through a capability-selected JSON Schema or legacy XML contract.
9. Ingest writes artifacts (transcript, context snapshots), observations, and summaries to SQLite.
10. The viewer, MCP server, and CLI all read from the same SQLite database.

Raw-event IDs are deduplicated per source and stream. Duplicate-only requests can fill null `cwd`, `project`, and `started_at` fields without replacing existing non-null values. Mixed batches derive context updates from newly inserted events and the existing request-level fallback. First-seen events still update context by arrival order, and ingestion stores `started_at` as supplied.

### Raw-event batch ownership

Each successful flush claim advances a durable `claim_generation`, independently of its attempt count and wall-clock timestamp. Admission failures can refund attempts without reusing ownership. In one immediate SQLite transaction, the current worker verifies the batch ID, generation, and status, then commits memories, observer usage, batch completion, and cursor progress together. Intentional skips commit usage and completion together. Superseded workers can record actual observer cost, tagged as superseded with zero observations and no summary, but cannot publish memories or progress. A session-cleanup failure after commit leaves the batch completed on retry.

Live flushes also serialize claims per source and stream in SQLite, including differently sized overlapping ranges. A competing flush defers before observer work. Completion advances only from the committed prefix and cannot skip earlier stored events or rewind the cursor. Retention-purged gaps are allowed. Stuck claims use the sweeper's existing expiry window. If `CODEMEM_RAW_EVENTS_STUCK_BATCH_MS` is zero or negative, an abandoned claim blocks the entire stream until manual recovery clears the claim. Historical authorization recovery retains its separate ownership path and does not advance the live cursor.

Retries reuse the original batch endpoints and attempt budget even when new events arrive or retention removes some boundary rows. Admission rechecks the preferred range inside the SQLite transaction. A caller's event ceiling remains a hard limit. Live hooks and imports also retain their batch-size limits, deferring a larger existing retry instead of splitting it. Periodic sweeper processing can retry an older oversized batch intact. Fully purged ranges do not pin later work. Legacy ranges containing multiple host generations use the existing generation-separated processing path instead of pinning incompatible endpoints. Their original batch rows remain unchanged.

After upgrading, restart every process that can directly flush raw events before relying on generation fencing and stream serialization. Older binaries can open the additive schema but do not enforce these checks. Recognized writable databases receive the generation column automatically. Read-only and unrecognized databases remain unchanged.

## Adapter support matrix and rollout

Support tiers describe operational expectations for each adapter path:

- Supported: shipped in normal workflows, covered by integration tests, and maintained for reliability regressions.
- Partial: usable for targeted workflows, but with known gaps and narrower guarantees.
- Beta: feature-complete and covered by contract plus packed-host smoke tests against an exact pinned host release, but not yet proven through a full release cycle; rollback stays a host-edge change with no storage migration.
- Experimental: architecture path or branch exists, but not ready for general use.

| Adapter | Tier | Notes |
|---|---|---|
| OpenCode 1 plugin | Supported | Primary reference adapter for lifecycle events and injection behavior. Minimum host 1.18.29. |
| OpenCode 2 plugin | Beta | Same package, `setup()` entrypoint, validated on the exact stable `@opencode/cli@2.6.4` and `@opencode/plugin@2.6.4` releases. Captures conversation, tool, terminal usage, and lifecycle activity with bounded cleanup and keeps the hyphenated `mem-status`, `mem-recent`, and `mem-stats` tool IDs. `session.context` performs automatic recall only when the latest user message has a non-empty, non-whitespace ID. Retries and tool continuations reuse ordinary context and recheck correction permission. Compaction, title, and generate hooks stay isolated. Disable with `CODEMEM_PLUGIN_IGNORE=1` or return to OpenCode 1 without a database migration. |
| Claude hooks/plugin | Supported | Hook-first queue path with CLI/runtime fallback and parity slices tracked in adapter stack PRs. |
| pi extension | Supported | Minimum host 1.1.0 (below 2.0). Thin pi-package (`packages/pi-extension`, `packages/core/src/pi-hooks.ts`): extension → `POST /api/pi-hooks` alias → canonical ingest envelope (`source: "pi"`) → observer → memories; injection into request-copy user messages on the `context` event without modifying the system prompt or saved session; 15 native `memory_*` tools including `memory_session_search` (the codemem MCP server also registers `memory_session_search`); session search on CLI, viewer REST, the native tool, and the MCP tool plus explicit `codemem session import` history backfill; observe-only compaction boundary; fork/resume-aware streams; Git-root project identity. Observer derivation from pi config is API-key-only in v1 (OAuth → explicit `unconfigured (oauth-only)`). |
| Codex plugin (hooks + MCP) | Supported | Functional capture pipeline (`plugins/codex/`, `packages/core/src/codex-hooks.ts`) dogfooded end-to-end: edge normalization → `POST /api/raw-events` → observer → memories. Prompt-time injection is present and env-gated but not fully validated on strict models. |
| Windsurf integration | Experimental | Planned via shared adapter contract after OpenCode/Claude stabilization. |
| Cursor integration | Experimental | Planned via shared adapter contract after OpenCode/Claude stabilization. |

Rollout sequencing:

1. Stabilize adapter schema + queue/flush reliability.
2. Reach OpenCode parity on ingest + retrieval quality.
3. Ship Claude MVP, then close parity gaps (injection/capture/lifecycle).
4. Keep Claude in Supported tier by enforcing reliability and review gates.
5. Add additional adapters (Windsurf/Cursor) behind the same contract.

Explicit non-goals:

- No generic bash/zsh/fish shell-hook wrapper strategy.
- No "one script fits all shells" ingestion shim.
- No adapter-specific storage schema forks; adapters share one normalized raw-event/store path.

## Retrieval

Retrieval has two search backends and a merge/re-rank layer that combines them for pack construction.

### Lexical search (FTS5 + BM25)

The `memory_fts` virtual table is an FTS5 index over `title`, `body_text`, and `tags_text` from `memory_items`. It's kept in sync automatically via SQLite triggers on insert, update, and delete.

Search queries go through `_expand_query` (OR-joined tokens) and are scored with `-bm25(memory_fts, 1.0, 1.0, 0.25)`. Results are ordered by a weighted combination of BM25 score and recency in the SQL query itself:

```sql
ORDER BY (score * 1.5 + recency) DESC
```

where `recency = 1.0 / (1.0 + (days_ago / 7.0))`.

This is the baseline search path used by `codemem memory search`, MCP `memory_search`, and as input to pack construction.

Contributor-aware retrieval layers on top of this baseline without changing the storage model:

- actor filters: `include_actor_ids` / `exclude_actor_ids`
- visibility filters: `include_visibility` / `exclude_visibility` with `private|shared`
- workspace filters: `include_workspace_ids`, `exclude_workspace_ids`, `include_workspace_kinds`, `exclude_workspace_kinds`
- `personal_first`: enabled by default, adding a ranking bonus for memories authored by the local actor

New memories default to `visibility=shared`. Private memories (`visibility=private`) remain part of the same retrieval corpus but never replicate. A shared memory replicates only to a peer that is a member of the memory's Sharing domain, and those memberships come from a coordinator. A memory in a scope this device created locally never crosses a peer boundary. A memory in the local default scope crosses only one: sync without a coordinator, between two explicitly paired devices that never used one and have each accepted the pairing with `codemem sync pair`, over the encrypted direct sync channel, and only for shared memories the sending device wrote. A copy it imported or recovered is not sent. The sync listener answers that path, but no sync pass starts it yet, so no memory replicates without a coordinator until a later release does. See ADR 0007, Amendment 1.

`trust_state` is intentionally lightweight in MVP:

- `trusted` - normal fully-known local/shared provenance
- `legacy_unknown` - older synced data backfilled from incomplete provenance
- `unreviewed` - reserved for future review workflows

It does not currently gate sync or retrieval. See `docs/plans/2026-03-08-shared-memory-trust-state-semantics.md` for the contract.

### Semantic search (sqlite-vec)

The `codemem` package installs its matching optional `@codemem/embeddings` runtime by default. When available, `memory_vectors` (a `vec0` virtual table from sqlite-vec) stores 384-dimensional float vectors keyed by `memory_id`. Vectors are written automatically when memories are created, or backfilled with `codemem maintenance embeddings`. Processes started with `CODEMEM_EMBEDDING_DISABLED=1` use lexical retrieval without loading Transformers or ONNX Runtime. An install made with `--omit=optional` also omits sqlite-vec's platform package and therefore requires this flag.

New memories, active imports, and ownership-recovery copies record vector repair intent in the same SQLite transaction as their content. Queue failures prevent that transaction from committing, and rollbacks remove both content and intent. Post-commit inference still runs immediately where supported. Failed or cancelled inference leaves persisted work for the maintenance worker after restart. Disabling embeddings suppresses inference while preserving repair intent. Local creation waits for the worker's periodic check, normally on a 60-second idle cadence, without adding a new wake mechanism.

Local creation preserves an existing migration's status and diagnostics when recording repair intent. Failed migrations continue retrying on the maintenance worker's existing cadence. Cancelled full migrations stay stopped while local repair IDs drain. New sync work retains its existing incremental-repair behavior after cancellation. The queue currently stores pending IDs individually, so prolonged disabled mode grows the metadata that each enqueue reads and rewrites.

Scheduling sync bootstrap resets scan progress while retaining pending repair IDs and their queue revision. Reading the old intent and scheduling the new job happen in one write transaction, so bootstrap cannot overwrite a repair request committed between those operations.

Reading a Space from its start over the exchange doesn't schedule that scan. Each page queues the memories it added, changed or deleted in its own transaction, and a page that changed nothing leaves the job as it is. Up to 5,000 memories wait this way. Beyond that, a page starts one complete scan, and later pages leave added memories to it. A running scan keeps its position, and memories that already have vectors stay queued so that search keeps checking them against the current text. Stores without the indexed metadata table keep every waiting memory queued, because a page must not read the virtual table.

A scan passes over memories whose vectors are complete, up to 250 in one step, and embeds only the others.

Each replacement of the vector maintenance job increments a persisted `job_generation` in its metadata. The runner captures that identity before asynchronous work and checks it inside write transactions before changing job state. A displaced pass stops without acknowledging queued work or restoring its old progress, including when two replacements have the same start timestamp. Existing jobs without the field use generation zero until replacement. Invalid or exhausted generations prevent replacement without changing the prior job. This also rolls back a memory write or redaction that needs a replacement job. The invalid metadata is retained for diagnosis rather than reset automatically. Bootstrap scans current chunk coverage rather than treating any existing vector row as proof of completion.

Title and body redactions record repair intent in the same per-memory transaction as the content and reference updates. Metadata-only changes and dry runs do not enqueue repair. This bookkeeping works without loading the vector extension or an inference runtime.

Inline and backfill vector writes capture the memory's source identity before inference and recheck it inside the write transaction. Each accepted chunk must also match the current text at its original chunk index. Obsolete results are discarded. Metadata-only edits that advance the revision or update timestamp also discard in-flight results, even when the text still matches. Pending repair IDs remain queued until coverage is complete, allowing a later retry. A replacement that copies every persisted identity field cannot be distinguished without an additional generation marker.

While a memory has pending repair intent, inline and worker semantic searches accept only its rows whose chunk index and content hash match the current title and body. Fresh matching rows remain searchable. Authorization restricts which pending memories supply text for hashing, and the check shares the ranking query's read snapshot. Both ranking paths exclude stale rows before calculating distance. Invalid queue metadata yields no semantic candidates rather than skipping the freshness check.

Catalog pruning offers an `active-only` scope that retains vectors for inactive or missing memories. It rechecks that the memory is active and has complete current-hash coverage inside the delete transaction. Active memories with blank text require no hashes, so their target-model rows are obsolete. Existing migration callers use the default `all` scope. Coverage helpers can either count incomplete active memories or return their IDs using the same checks.

Each vector row carries a canonical identity for model repository, revision,
runtime generation, fp32 dtype, mean pooling, L2 normalization, and dimensions.
The default label is about 154 bytes, roughly 130 bytes more than the former
bare-model label per vector row, plus SQLite storage overhead. Runtime package
version is diagnostic metadata and does not change vector compatibility by
itself.

The v4 rollout builds a revision-aware corpus in the background and removes the
legacy corpus in batches after checking complete target coverage. Each delete
transaction rechecks the row's model and its memory's current target coverage,
preserving fallback rows when coverage has been lost. Semantic
search may keep using the measured-compatible legacy default corpus during that
one migration; every other source/target change falls back to FTS5 until
cutover. Custom model repositories require an explicit
`CODEMEM_EMBEDDING_REVISION`. The runtime resolves mutable Hub refs to a
canonical 40-character commit before it embeds or labels vectors; offline and
local-model configurations must provide that canonical identity directly.
`CODEMEM_EMBEDDING_OFFLINE=1` maps Codemem's offline mode to Transformers.js'
`allowRemoteModels=false`, preventing both canonicalization and model-download
requests while allowing cached commit-pinned models to load.
Synchronous FTS-only paths do not perform network resolution and remain pending
until runtime-resolved identity metadata is available.

Cutover hashes memory bodies outside the writer transaction against one saved
target metadata catalog. Ordinary `memory_items` triggers track changes to ID,
title, body, and active state; no-op rewrites and unrelated fields do not change
that epoch. The final immediate transaction checks the epoch, schema, current
job and queue, and exact rowid/memory/model/hash equality with the saved catalog.
Stores with the indexed metadata table compare against that table. Versions that
know the table write both, and the `memory_vectors` view rejects inserts and
updates from older ones and deletes from both. Other stores read the virtual
table, which also catches vector-only writers from older versions without
triggers on the virtual table or its shadow tables. Blob-only and chunk-index-only changes
do not affect hash coverage and do not invalidate that proof.

The metadata comparison checks a two-second budget between rows and retries
instead of completing if it exceeds that budget. A single native SQLite step
or filesystem stall cannot be interrupted by this JavaScript deadline. Missing
epoch schema retains the conservative `data_version`/`total_changes()` fence.
Cleanup keeps the saved catalog until its final check, closes it on every exit,
and records only the maximum rowid actually scanned. IDs outside JavaScript's
exact integer range fail closed rather than comparing rounded metadata.
The migration runner reports these unsupported identities as a failed job and
returns to its idle polling interval instead of repeating full validation on
every active tick. No rows from the rejected cleanup batch are deleted.

Semantic search embeds the query text, then runs a nearest-neighbor lookup against `memory_vectors`. Distance is converted to a similarity score: `1.0 / (1.0 + distance)`.

If sqlite-vec or the optional embedding runtime cannot load, Codemem warns once per process and continues with keyword search.

### Hybrid merge and re-rank (pack path)

In the pack-building path — CLI `pack`/`inject`, MCP `memory_pack`, and plugin injection — keyword and semantic candidates are combined with equal-weight reciprocal rank fusion in `packages/core/src/pack-fusion.ts`, called from `packages/core/src/pack.ts`:

1. Run FTS5 search to get lexical candidates.
2. Run semantic search to get vector candidates.
3. Merge candidates, deduplicating by memory ID.
4. Sort by fused relevance, using existing preferences only to break exact ties.

Each channel contributes by rank rather than raw score:

```
fused_score = 1 / (60 + keyword_rank) + 1 / (60 + semantic_rank)
```

Ranks start at one; a missing channel contributes zero. Recency, kind, ownership, trust, and path preferences break exact fused-score ties, followed by memory ID. Public raw scores retain their existing meaning. Later section allocation, deduplication, and budgeting can change final pack membership; see [Pack candidate ranking](pack-ranking.md) for the maintained contract.

**Scope note:** Hybrid merge/re-rank only runs in the pack-building path. Direct search endpoints (`codemem memory search`, MCP `memory_search`) use FTS5 scoring with recency weighting, actor/workspace filters, and personal-first ranking bias, but don't merge semantic results.

```mermaid
flowchart TD
    Q["Context query"] --> L["FTS5 lexical search with BM25 scoring"]
    Q --> S["sqlite-vec semantic nearest neighbor search"]
    L --> M["Merge and deduplicate candidates"]
    S --> M
    M --> R["Re-rank: fts score + recency + kind bonus + semantic boost"]
    R --> P["Assemble pack sections: Summary, Timeline, Observations"]
    P --> B["Apply item limit and token budget trimming"]
    B --> OUT["Pack text for injection"]
```

## Context injection

The OpenCode 1 plugin injects a memory pack automatically on every turn. Volatile recall output is appended beside the latest user message by default so provider prompt caches can keep the stable system/history prefix. The OpenCode 2 entrypoint (beta integration, validated on 2.6.4) uses `session.context` only: it requires a non-empty, non-whitespace latest user-message ID, skips safely when that identity is absent or blank, and performs one fresh retrieval per identified turn. Retries and tool continuations reuse ordinary context. If you withdraw correction permission, the next retry gets the ordinary pack. Compaction, title, and generate hooks do not receive automatic recall. Both the default message surface and legacy system surface are supported.

### Packaged Claude and Codex hooks

The packaged `UserPromptSubmit` hooks are dependency-free direct Viewer clients. Each performs a
payload-free profile handshake, accepts an overlapping protocol range (a missing minimum means a
single-version legacy profile), then sends an identity-gated `POST /api/pack`. The returned pack is
rendered as host-compatible `additionalContext`; delivery-ledger recording is best-effort and capped at
500 ms. Prompt and event HTTP reject non-loopback Viewer hosts.

Clients that know the current checkout can include `checkout` in `POST /api/pack`
or local pack filters, for example `{"branch":"release/2","tool_version":"2.4"}`.
Omit unknown fields and omit the object when both are unknown. These hints
distinguish pack fingerprints. They grant no access and the retrieval ledger
excludes them from its filter summary.

A plugin that keeps a pack in a conversation can check it again later. With the header
`X-Codemem-Sources: tokens`, the answer to `POST /api/pack` has a `source_tokens` list with one opaque
token per memory. `POST /api/pack/check` takes these tokens with `db_path` and `identity_target`, and
returns in `held` the ones whose memory is still stored, readable and unchanged. It gives no reason for
the others. A Viewer that serves the check lists `pack_source_check` among the `capabilities` of its
profile. Without a Viewer, `codemem memory pack --internal-ledger --json` adds the list when
`CODEMEM_PACK_SOURCES=tokens` is set, and `codemem memory check-sources` reads
`{"source_tokens": [...]}` from standard input. Tokens must stay out of messages, logs and model
requests. The Viewer refuses them to browsers and in a pack release, and the list names only memories
that are in the pack.

Healthy retrieval starts no `codemem` or `npx` prompt child. Retryable Viewer transport, version,
profile mismatch, or structured request errors before a compatible handshake use one local compatibility
chain. Validated request errors after compatibility is established, plus policy, authorization, and
compatible-profile contract defects, fail closed. Codex applies a total 4.5-second prompt-output budget
within its 5-second host timeout. Detached event ingest is independent of prompt retrieval: it normalizes
once and posts the same envelope to `POST /api/raw-events`, reusing it for enqueue/spool fallback.

Compatibility tests simulate both supported version-skew windows: a protocol-v1 client accepts a
protocol-v2/min-v1 Viewer, and a current client interprets a legacy v1 profile without a minimum as a
single-version profile. These are simulated compatibility windows, not execution against historical
artifacts.

Feed and retrieval surfaces can scope the corpus without splitting storage into separate pools:

- `all` - all memories visible to the local actor
- `mine` - only memories authored by the current `actor_id`
- `shared` - only memories marked `visibility=shared`

### How the query is built

The plugin constructs a search query from the current session's working set (`resolveInjectQuery` in the plugin):

- **First prompt** — supplies the original intent when it fits alongside the latest request
- **Latest prompt** — adds current focus (skipped if identical to first prompt or trivially short)
- **Project name** — scopes results to the active project
- **Recently modified files** — last 5 filenames from `tool.execute.after` events with `edit`/`write` tools

OpenCode skips a leading `<conversation-checkpoint>` block in either prompt and keeps any request after its closing tag. If the block is incomplete, the plugin ignores that prompt. When the latest request is distinct and longer than five characters, the plugin includes the opener only if the whole query fits in 250 characters and contains no angle brackets. Otherwise the query sanitizer could select a question from the opener. The final query is capped at 500 characters.

Claude's hook uses the same project-then-last-five-basenames suffix. Both transports provide up to eight modified-file paths as working-set metadata. Core uses an exact suffix reconstructed from the supplied project and working-set metadata only to classify task intent. It retains the complete query for retrieval and query identity and does not guess missing, mismatched, or truncated suffixes.

### How the pack is built

`buildMemoryPack` (`packages/core/src/pack.ts`) assembles three sections:

1. **Summary** — the first eligible summary in retrieval order; explicit automatic recap may instead use the requester's own latest eligible summary
2. **Timeline** — non-summary retrieval results in relevance order; manual recap can expand a timeline around an anchor
3. **Observations** — remaining non-summary results in retrieval order; browsing fallback may supplement from eligible kinds (`decision`, `feature`, `bugfix`, `refactor`, `change`, `discovery`, `exploration`, and legacy `note`)

Items are deduplicated across sections. Task browsing recognizes bare collections (`pending tasks`, `backlog`) and conservative `show`/`list` forms (`show tasks for Orchid`). Continuation verbs alone and technical clauses such as `show the pending tasks table schema` do not request task expansion, even with appended hook context. Task recency/summary filters and intentional recap groups remain, but generic word overlap, kind, and recency no longer override retrieval order within those policies. Only supplemental browsing observations use tag-overlap ordering.

Automatic non-browsing misses remain empty. Explicit recap uses the existing `queryPrefersRecap` policy and may fall back only to an eligible requester-owned summary, without recent durable observations or unrelated timeline neighbors. Manual browsing retains its fallback behavior. See [topical retrieval and limits](opencode-retained-recall.md#topical-retrieval).

For automatic non-task requests, assembly drops semantic-only batches when scoped keyword retrieval finds no eligible support; it uses no distance threshold and knowingly loses useful paraphrases. Supported hybrid batches can still contain semantic-only items, and direct file-reference retrieval remains independent. All automatic requests suppress timeline neighbor expansion; manual semantic and timeline retrieval remain supported.

Recalled context labels a memory `[author not confirmed as the current user]` when its author columns name neither the reader nor one of their linked devices. Without the label, a teammate's "I prefer X" would read as the current user's own preference. Memories written on this device before sync was set up get no label. Imports from a store that never set up sync do, because their author columns name no particular device. For a memory from another device that the author check looked at, the check decides instead: `[from another device, author not verified]` when it didn't verify the author, and the label above only when the verified author is somebody else. The label doesn't change who can read, rank or rate the memory.

### Limits

- **Item limit** (`limit`, default from `pack_observation_limit` config, typically 50) — caps total memory items considered
- **Token budget** (`token_budget`) — `null` and `0` leave generic pack calls unlimited. A positive value caps the fully rendered pack, including headings, separators, and the compact footer, so it can select fewer items; earlier sections (Summary, Timeline) keep priority.

Pack tokens use the approximate `ceil(characters / 4)` estimator rather than a provider tokenizer. In plugin mode, limits can be overridden via `CODEMEM_INJECT_LIMIT` and `CODEMEM_INJECT_TOKEN_BUDGET`. OpenCode defaults the injection budget to 1,200, reserves the estimated cost of its `[codemem context]` prefix, and sends the remaining positive budget through both Viewer and CLI pack transports.

OpenCode's message surface supports an opt-in retained ceiling, off by default, derived from actual automatic blocks after host adoption and replay. Only an explicit positive `CODEMEM_INJECT_RETAINED_TOKEN_BUDGET` enables it. No lifetime counter resets on compaction. Renderer-owned `rendered_items` spans and content fingerprints let the plugin omit unchanged retained facts without parsing Markdown; explicit recall remains unchanged, while positive generic-pack budgets account for the whole rendered pack and may select fewer items. [Retained recall](opencode-retained-recall.md) documents reconstruction, conservative continuations, and privacy-safe per-transform measurements.

### Injection hook

The OpenCode 1 plugin uses `experimental.chat.messages.transform` to append the current pack text to the latest user message. Earlier injected message blocks are cached by message ID and replayed byte-for-byte on later turns, preserving the stable prompt prefix for provider prompt caches while only the newest user turn receives volatile recall output. Scope revocation affects newly built packs, but historical injected blocks in the same OpenCode session are not retroactively scrubbed; start a new session after revoking access if prompt history must be clean. Set `CODEMEM_INJECT_SURFACE=system` to use the legacy `experimental.chat.system.transform` system-prompt surface. A toast notification shows injection stats on first inject per session.

Before each pack build, the plugin derives stable attempt and request identities from safe request components so an exact adapter retry is idempotent. At the tool-event boundary, repository-contained absolute working-set paths are converted to repository-relative `/` paths; outside-repository, traversing, blank, and overlong paths are discarded. The same normalized set feeds pack retrieval and its ledger metadata. Before sending prompt-derived POST data, the plugin performs a payload-free, redirect-disabled handshake that verifies the Codemem viewer marker plus resolved database, identity/config, compression, and embedding targets. The viewer also verifies that its cached store identity still matches current database/config resolution before retrieval or ledger writes. Connection failures, timeouts, unavailable endpoints, unrecognized responses, server failures, unusable success responses, profile-target mismatches, and structured request errors before a compatible handshake use the compatible CLI fallback. Structured request errors become terminal only after compatibility is established. Pack assembly returns its legacy response and trace from the same retrieval pass, then the local evidence ledger stores at most 50 selected exposures and 20 diagnostics. Exposure snapshots contain bounded identity, revision, scope, score, and reason-code fields; working-set evidence is limited to normalized repository-relative paths. Attempt recording, handoff, skipped attempts, and cache reuse use the viewer ledger dispatcher on healthy paths and retain classified CLI fallback. A cache hit for the current request creates and delivers one new attempt without modifying the original, while byte-for-byte reconstruction of historical message parts creates no attempts. Ledger writes are fail-open and do not alter retrieval, rendering, or injection.

```mermaid
sequenceDiagram
participant OC as OpenCode
participant PL as codemem plugin
participant VW as viewer HTTP
participant CLI as codemem pack
participant ST as MemoryStore
participant DB as SQLite

OC->>PL: tool.execute.after events
PL->>PL: update session context
OC->>PL: experimental.chat.messages.transform
PL->>PL: build injection query from working set
PL->>VW: POST /api/pack with query, working set, render options, attempt
alt retryable viewer failure
PL->>CLI: codemem pack fallback
CLI->>ST: build_memory_pack
else healthy viewer
VW->>ST: build_memory_pack
end
ST->>DB: FTS5 BM25 lexical search
ST->>DB: sqlite-vec semantic search
ST->>ST: merge, rerank, assemble sections
ST-->>PL: pack text and metrics through selected transport
PL->>VW: POST /api/prompt-pack-ledger delivery
PL->>OC: append codemem context to latest user message
```

### Pi request-copy injection

`packages/pi-extension/src/index.ts` wires Pi's `context` event to `packages/pi-extension/src/inject.ts`. Decisions live in a `Map` keyed by user-message identity (session, role, text, and timestamp when present). Each call replays historical blocks exactly and fetches one pack for the latest undecided user message. The query is that message's text, trimmed and cut at 500 characters, or `recent work` when empty; project scope is separate. Dedup uses renderer item ids, fingerprints, and spans when the pack carries them.

Defaults are 8 items, 800 approximate pack tokens, and 16000 characters. Without a retained ceiling, 800 is the pack request budget and does not reserve the header. A positive `CODEMEM_INJECT_RETAINED_TOKEN_BUDGET` enables the ceiling; zero, negative, and invalid values leave it uncapped. When the ceiling is on, the header is reserved, and a full ceiling fetches nothing new.

Decisions clear on `session_start`. Ingest cursors are separate `codemem.cursor` metadata via `appendEntry`. `session_compact` skips one new fetch only when `willRetry` is set and `reason` is not `manual`. Failed compaction, `agent_settled`, and a later user message clear that skip. Manual and non-retry threshold compactions do not arm that skip; normal cached-decision behavior still applies.

Pack transport is profile-proof, then `POST /api/pack`, then `codemem memory pack --json`, then `pi-hook-inject`. The HTTP pack attempt times out at 2 seconds. `@codemem/core` is not loaded in the Pi process.

## Observer pipeline

The observer turns raw session transcripts into typed, structured memories. It's the quality gate — everything that ends up in the store passes through here.

### Runtime and auth adapter

- The observer still uses one pipeline (extract -> prompt -> parse -> persist); runtime/auth choices are adapter inputs, not a separate path.
- Explicit runtime values are `api_key`, `opencode_v2` (OpenCode account), `claude_sidecar`, and `codex_sidecar`; `api_http` retains legacy automatic routing.
- `claude_sidecar` executes observer prompts through local Claude runtime auth and bypasses provider API-key client initialization.
- `claude_sidecar` command launch is configurable with `claude_command` / `CODEMEM_CLAUDE_COMMAND` (JSON argv; default `["claude"]`).
- OpenAI and Codex runtime defaults use `gpt-6-luna`; `claude_sidecar` uses `claude-haiku-4-5` unless explicitly overridden. Tiered OpenAI/Codex requests use Luna for Simple and `gpt-6.1-terra` for Rich; saved model choices remain unchanged.
- For capability-safe paths, tier routing can default on without an explicit user toggle. Current safe classes are OpenAI/Anthropic over `api_http`, `api_key`, or `opencode_v2` without a custom base URL, and Claude subscription usage over `claude_sidecar`.
- OpenAI tier routing over `api_http`, `api_key`, and `opencode_v2` defaults to `gpt-6-luna` for simple batches and `gpt-6.1-terra` for rich batches. Official OpenAI and OAuth `codex_consumer` requests always use Responses and send reasoning effort `medium` unless explicitly overridden. `observer_openai_use_responses: false` is reserved for an explicitly configured custom `observer_base_url`; both tiers then use chat completions and clear effective reasoning effort/summary because those controls are not transmitted. Official OpenAI cannot opt out of Responses.
- `observer_output_mode` defaults to `legacy_xml` for rollback safety. `auto` selects the versioned JSON envelope only for official OpenAI Responses and direct Anthropic API-key calls; unsupported auth/runtime paths select XML before calling the provider and record the fallback reason. `json_schema` may explicitly enable a compatible custom OpenAI gateway through `observer_base_url` or Anthropic gateway through `CODEMEM_ANTHROPIC_ENDPOINT`.
- The provider-neutral `record_memories` forced-tool contract uses the same envelope schema and requires exactly one call. It is a tested transport seam, not an enabled provider/runtime cell; OAuth consumers, sidecars, and unproven gateways remain on XML until executable request/response tests prove their behavior.
- Constrained responses fail closed on refusal, truncation, missing output, invalid JSON, or local envelope validation. They are never reparsed as XML; raw-event retry and terminal-state policies remain unchanged.
- XML remains a measured compatibility path during rollout. Codemem will remove XML prompts, parsing, and repair only in a later compatibility-breaking release after a bounded observation window shows negligible fallback use and every supported access path has an intentional tested contract.
- Legacy XML extraction scans forwards and indexes closing tags instead of retrying body searches at every malformed opening.
- Initial and repair XML responses are limited to 1,048,576 UTF-16 code units, the same size as the existing SSE buffer ceiling. Oversized responses fail before parsing with `observer_output_too_large`, without truncation or partial-memory retention. An oversized initial response does not trigger repair; an oversized repair response fails the whole call, leaving existing raw-event retry rules in control.
- The public `parseObserverResponse` and `inspectObserverResponseStructure` helpers throw `RangeError` above this limit.
- The transcript `observer_max_chars` setting controls the input budget, not this XML output limit. Instructions are never cut to fit it; only the observed content is clipped.
- Simple-tier reasoning uses the global `observer_reasoning_effort` / `observer_reasoning_summary` overrides; the corresponding `observer_rich_reasoning_*` settings take precedence for rich-tier requests.
- If a configured `observer_model` is not available in Claude CLI, codemem retries once with Claude's default model.
- When a tier-selected path cannot honor the requested runtime/provider/model combination, codemem records the requested-versus-actual details plus a visible fallback reason rather than silently masking the downgrade.
- Supported auth sources are `auto`, `env`, `file`, `command`, `none`.
- `observer_auth_command` is argv data and must be a JSON string array when passed via env (`CODEMEM_OBSERVER_AUTH_COMMAND`).
- Header templating supports `${auth.token}`, `${auth.type}`, `${auth.source}`.
- `file`/`command` auth resolution caches successful tokens for TTL and does not cache failures.
- Custom provider auth does not implicitly consume OpenCode/IAP env fallback tokens.

### Memory taxonomy

Observations use a fixed set of kinds defined in `packages/core/src/store.ts`:

| Kind | When to use | Example |
|------|------------|---------|
| `decision` | A tradeoff was made or an approach chosen | "Switched to async cache to avoid lock contention" |
| `discovery` | Something new was learned about the codebase or domain | "The billing service uses event sourcing internally" |
| `bugfix` | A bug was identified and fixed | "Fixed retry loop that caused duplicate webhook delivery" |
| `feature` | New functionality was added | "Added CSV export to the reports page" |
| `refactor` | Code was restructured without changing behavior | "Extracted auth middleware into shared package" |
| `change` | A general code change that doesn't fit the above | "Updated CI config to run tests in parallel" |
| `exploration` | Something was tried but not shipped (preserves "why not") | "Tried Redis for session store, reverted due to complexity" |
| `note` | Small useful facts worth remembering | "The staging DB password rotates weekly" |
| `observation` | General observations from session activity | "Test suite takes 4 minutes on this repo" |
| `session_summary` | Auto-generated session summary and session handoff context | (produced by the observer, not typically created manually) |
| `entities` | Notable services, components, or domains mentioned | (auto-extracted) |

### Low-signal filtering

Noise control happens at three layers:

1. **Event extraction** (`packages/core/src/ingest-events.ts`) — Low-signal tool types (`tui`, `shell`, `task`, `slashcommand`, `skill`, `todowrite`, `askuserquestion`) are dropped before they reach the observer. Internal codemem memory tools (anything starting with `codemem_memory_`) are also excluded to prevent feedback loops.

2. **Observer prompt guidance** (`packages/core/src/ingest-prompts.ts`) — The observer prompt instructs the LLM to skip routine/noise-only work and focus on meaningful changes, decisions, and discoveries.

3. **Post-observer text filtering** (`packages/core/src/ingest-filters.ts`) — `isLowSignalObservation` applies regex patterns to catch formulaic low-value outputs that the observer sometimes produces despite guidance (e.g., "no code changes were recorded", "only file inspection occurred").

### Structured fields

Each observation is persisted with structured metadata that improves retrieval:

- **`facts`** — discrete factual statements extracted from the observation
- **`concepts`** — domain concepts and technical terms mentioned
- **`files_read`** / **`files_modified`** — file paths involved in the work
- **`narrative`** — the full observation text
- **`tags_text`** — auto-derived from kind, concepts, and file paths (`packages/core/src/tags.ts`); used in FTS5 indexing

These fields feed into tag derivation and retrieval scoring. Pack assembly preserves the resulting relevance order within its recap/task policies; tag overlap sorts supplemental browsing observations only.

```mermaid
flowchart TD
A["Raw OpenCode events"] --> B["Extract relevant events"]
B --> C["Filter low signal tools and internal memory calls"]
C --> D["Build transcript and bounded tool context"]
D --> E["Resolve requested mode and runtime capability"]
E --> F["Validate JSON envelope or parse preselected legacy XML"]
F --> G["Apply low signal text checks"]
G --> H["Persist memory items with structured fields"]
G --> I["Persist session summary"]
H --> J["Write to memory_fts and memory_vectors"]
```

## Adapter flush strategy

The OpenCode adapter streams each captured event to the viewer API (`captureEvent` -> `emitRawEvent`) and keeps an in-memory event list for session accounting and reset behavior.

When Viewer delivery is unavailable, the adapter durably spools the normalized event and returns without starting a CLI process. Retained entries retry over HTTP at bounded startup or session boundaries with the same event ID.

Claude detached hook ingest normalizes once and posts to canonical `POST /api/raw-events`; retryable
delivery reuses the exact envelope for CLI enqueue fallback. The named `POST /api/claude-hooks` route
remains a compatibility alias/caller for older packaged or plugin-free CLI paths. The queue/sweeper
behavior and `CODEMEM_CLAUDE_HOOK_FLUSH_ON_STOP=1` opt-in for `Stop` remain unchanged.

Pi extension ingest posts pi lifecycle payloads to the `POST /api/pi-hooks` compatibility alias, which
normalizes them through `buildRawEventEnvelopeFromPiEvent` and runs `ingestNormalizedEnvelope` with
`source: "pi"` (same event identity as canonical `POST /api/raw-events`); retryable delivery reuses the
payload for `codemem pi-hook-ingest` plus a pi-specific spool. Boundary flush events
(`session_before_compact`, `session_shutdown`) always attempt the CLI so extraction can run; a failed attempt is fail-open and does not break the session. The preferred HTTP pack path — prove `GET /api/prompt-pack-profile`, then
targeted `POST /api/pack` — is unledgered (no opencode retrieval-ledger row). The queue/sweeper
behavior is shared with the other adapters.

A history-import primitive rounds out the pi flow. The core `importPiSessions`/
`parsePiSessionJsonl` import walks `~/.pi/agent/sessions/**/*.jsonl` (honoring
`PI_CODING_AGENT_DIR`) and inserts the same `source: "pi"` raw events with deterministic ids, so
re-imports dedupe against live-captured sessions. Imports are append-only: existing message ids must
remain in transcript order, and new messages must follow the last stored event. Unsafe partial overlap
(including already-flushed history or an unrepresented live tail) returns per-file `status: "error"`
with a `partial_import:` reason, increments `filesErrored`, and leaves events, flush state, and file
skip state untouched. The importer does not resequence events or rewrite extracted memories; use a
separate destination database for a complete historical import. Validation and insertion share an
immediate transaction so concurrent live capture cannot invalidate the ordering check. Idempotency
is per destination database: unchanged files (size/mtime) are skipped via a `pi_import_state` table
inside that database, and deterministic event ids dedupe reprocessing.

A lexical search primitive complements the import: core `searchPiSessions`/`extractPiSessionText`
query the existing `raw_events` store (`source: "pi"`) directly — no new tables, indexes, or
migrations. Stored payload envelopes are scanned most-recent-first with a bounded recency window
(no FTS index by design). Matching uses the first 8,192 input characters and the first 64 effective
tokens from the memory-search lexical primitives, in input order, before constructing SQL. This
bounds both SQL expression depth and LIKE-pattern size. Excess characters or effective tokens
are ignored, with `query_truncated: true` independently marking the shortened matching query;
counts and snippets reflect only that effective query. Snippet windows retain matching text even
at short caps. Serialized responses are capped at 50,000 characters, including JSON escaping in
query echoes. The `query` echo preserves the original input when it fits the response budget,
otherwise it becomes a bounded prefix. Aggregate `truncated` is true when matching input, the
echo, results, or the recency scan are shortened. The response shape is the shared contract across
the CLI (`codemem session search`), the viewer REST route, the pi-extension native tool, and the
codemem MCP `memory_session_search` tool. Only raw user/assistant transcript text can match: a term
stored only in metadata or in an extracted memory never does.

Both primitives are exposed on the CLI. `codemem session import` walks
`~/.pi/agent/sessions/**/*.jsonl` (honors `PI_CODING_AGENT_DIR`), streaming per-file progress;
`--extract` (off by default, observer-model cost scales with backlog) drains pending Pi sessions
through the standard `flushRawEvents` sweeper path so extracted memories carry Pi attribution.
The command takes a source-filtered, uncapped snapshot and attempts each Pi stream once,
so unrelated backlog or failed attempts cannot starve later sessions. Import JSON adds extraction
counts and errors to the existing flat summary; incomplete extraction exits with code 1.
Without it, the command stores searchable events without running extraction; a running viewer's
sweeper can still pick them up like any other backlog. `codemem session search <query>` queries
the same `searchPiSessions` primitive and prints a `Found N results` listing with attributed
snippet lines, or the exact shared response object with `--json`.
Human search output warns about a truncated matching query for both empty and nonempty results.

### OpenCode session finalization triggers
- `session.idle` — finalizes current local buffer
- `session.created` — finalizes before switching to a new session
- `/new` command — detected from user prompt text, finalizes before context switch
- `session.error` — immediate finalize

### Threshold-based force flush
- 50+ tool executions OR 15+ prompts
- 10+ minutes of continuous work

### OpenCode stream reliability
- Preflight check: `GET /api/raw-events/status?limit=0` with periodic re-checks (`CODEMEM_RAW_EVENTS_STATUS_CHECK_MS`), bounded by a 5-second timeout
- Backoff on failure: configurable via `CODEMEM_RAW_EVENTS_BACKOFF_MS`; failed delivery writes the exact envelope to the private OpenCode spool instead of invoking `enqueue-raw-event`
- Retained spool entries retry over HTTP at bounded startup or session boundaries; successfully spooled events do not show a user warning
- Once events are accepted by the Viewer inbox, its single drainer writes bounded batches to SQLite and retries failed batches outside the request path

### Claude hook flush boundaries
- `SessionEnd` immediately flushes by default; `CODEMEM_CLAUDE_HOOK_FLUSH=0` disables the attempt
- `CODEMEM_CLAUDE_HOOK_FLUSH_ON_STOP=1` extends immediate flush to `Stop` when boundary flush is enabled; the packaged hook allows 130 seconds for the 125-second internal boundary budget
- Direct Viewer transport waits for boundary extraction while reserving command-fallback time from the live budget after preprocessing and across both HTTP attempts; `CODEMEM_CLAUDE_HOOK_BOUNDARY_TIMEOUT_MS` can override the derived request limit

## Bootstrap grant verification flow

During fleet bootstrap, a worker device presents a `X-Codemem-Bootstrap-Grant` header to the seed peer's `/v1/status` and `/v1/snapshot` endpoints. These are the only sync protocol endpoints that accept bootstrap grant authentication; `/v1/ops` requires full peer-to-peer signature auth.

The seed's viewer-server calls the coordinator's admin API (`GET /v1/admin/bootstrap-grants/:grantId`) to verify the grant. This creates a **runtime dependency: seed → coordinator** during active bootstrap load. The seed must be able to reach the coordinator to verify any bootstrap grant.

**Failure mode:** if the coordinator is unreachable during verification, bootstrap fails with a generic `bootstrap_grant_invalid` error on the wire. The specific failure reason (`bootstrap_grant_lookup_failed`, `bootstrap_grant_expired`, `bootstrap_grant_revoked`, etc.) is logged server-side only — wire responses use a generic reason to prevent information disclosure to unauthenticated callers.

The system **fails closed**: unverifiable grants are rejected. A grant that cannot be looked up, has expired, has been revoked, or whose worker/seed device IDs do not match is always denied.

Rate limiting is applied at the unauthenticated bucket level **before** grant verification. This prevents unauthenticated callers from using grant verification as an oracle or amplification vector against the coordinator.

## Viewer Health reads

Health and Devices sync refreshes load primary sync status without requesting
Advanced-only actor, coordinator-admin, or share-operation data. They retain the
last auxiliary data and the stored inventory and share-operation error flags.
Advanced refreshes still load those resources.

The observer backlog summary looks up each stream's latest stored event through
the sequence index, then subtracts its flushed sequence number. It does not count
retained event rows, so retention and sequence gaps keep their existing meaning.

Global classified usage totals use a partial covering index over public usage
events, token counters, session IDs, and the JSON token-source expression. This
avoids fetching and repeatedly decoding event metadata on each Health load.
The aggregate SQL and project-filtered reads keep their existing semantics;
this access path adds no result or authorization cache.

Bootstrap and additive compatibility install the derived index on writable
databases, including databases already marked current. Later opens only check
its presence. Read-only, locked, or partial legacy schemas keep the ordinary
query path and can retry installation on a later writable open. The index uses
built-in JSON functions so older clients can maintain it. Its one-time build,
storage, and per-event write costs trade against repeated dashboard scans.

## Where a slow lookup spent its time

When a pack request to the Viewer takes 5 seconds or longer, the Viewer logs one
line that starts with `codemem: slow memory lookup:`, also when the request
failed or the client gave up. It holds durations in milliseconds and the kinds
of maintenance jobs that ran meanwhile, never the query or a memory's text.
Nothing is stored. Parts that didn't happen are left out.

| Field | Time |
|---|---|
| `semantic_wait_ms` | Until the worker for meaning-based search was free |
| `query_vector_ms` | Making the query's vector, with loading the model |
| `semantic_search_ms` | Meaning-based search, until its answer or its time limit |
| `pack_wait_ms` | Until the pack worker was free, or until it failed |
| `keyword_search_ms` | Keyword search |
| `pack_build_ms` | The other reads and the text of the pack |
| `save_ms` | Saving that the lookup happened, with any wait for the database lock |
| `other_ms` | The rest of `total_ms` |
| `thread_busy_ms` | The Viewer's main thread ran something, for this or another request |
| `thread_cpu_ms` | The part of it that used the processor |

If `thread_busy_ms` is much larger than `thread_cpu_ms`, the main thread was
waiting for the disk or the database lock. `maintenance` names only jobs that
Health shows.

## Prompt packs in a worker thread

Assembling a prompt pack is synchronous SQL. In the Viewer it stopped every
other request for about 200 ms per pack on a large store. The Viewer's store
therefore assembles packs in a worker thread (`packages/core/src/pack-worker/`).
The semantic search that precedes assembly already runs off the event loop and
is unchanged. Other processes assemble packs on their own thread, as before.

- **What the worker can do.** It opens the store read-only and reads through
  `createMemoryReadHandle`, the same functions `MemoryStore` uses for `get`,
  `recent` and its ownership checks. It learns who is asking from the request
  alone: the actor ID, the device ID and the device's public key. It is started
  with an empty environment and reads no configuration or key file.
- **Who the pack is for.** The Viewer takes a proof for each pack request
  before it retrieves anything: the Identity, the device key and the Identity
  generation persisted in the store. A local Identity switch commits that
  generation in the store before the configuration names the new Identity, so a
  request is refused when the generation names another Identity than the
  process runs as. The proof is read again as the last step before delivery,
  after the pack is assembled and its memories are checked, whether the worker
  assembled it or the main thread did. If anything changed, the request fails,
  nothing is delivered and no usage is recorded. The worker makes the same
  generation check on its own connection and refuses a request that does not
  match.
- **Which file.** The store identifies its file when it opens its connection:
  device and inode of the database file, and of its write-ahead log when there
  is one, read as bigints. The worker opens the same path later, so it compares
  the path with that identity before and after it opens, and the main thread
  compares again before asking and before delivery. A file replaced at the path
  fails the request. Not covered: a process that can write to the store's
  directory putting another file at the path only for the instant of the
  worker's open. Such a process can already read and change the store.
- **Which memories.** The main thread lists every memory the pack and its
  trace name, from tables in `pack-memory-ids.ts` that have an entry for each
  field of a pack. A field added without an entry does not compile, and a pack
  with a field the tables do not know has no list. With one query under the
  current Identity it checks that each listed memory is visible, active and not
  deleted. If one is not, the pack is assembled again on the main thread.
- **Writes.** The worker writes nothing. The main thread records the pack in
  `usage_events` after the checks, and the route records the retrieval ledger
  as before.
- **Failure.** When the worker cannot start, reports an error or takes longer
  than 10 seconds, the pack is assembled on the main thread. After three
  failures in a row the worker is not used again until restart, and one warning
  is logged.
- **Loading.** An installed package runs `dist/pack-worker-entry.js`. From
  source the thread is started through the tsx loader, because `store.ts` and
  its imports use TypeScript syntax that Node's type stripping rejects.

### Local learning shadow replay

[ADR 0009](adr/0009-continuous-learning-and-adaptive-recall.md) separates
learning from delivery. The device-wide **Adaptive learning** switch defaults to off. When it is on,
ordinary maintenance prepares reviews only from explicit local confirmation
receipts. A review decision does not create a receipt, enable recall, write an
instruction, or enable delivery.

Supervised extraction and pack comparison require explicit in-process
injection. No CLI flag, configuration file, or environment variable enables
them. The checkout shadow client is an internal evaluation path: it can prepare
and compare a candidate with a baseline, but it does not pass candidate facts
or text to prompt recall and never replaces a delivered pack.

The OpenCode V2 adapter also accepts an injected `supervisedHttpRecall` bridge
for disposable HTTP evaluations. Only a primary request to the configured
loopback chat endpoint can consume a pending turn. The host carries a random
placeholder. The bridge must consume only the named session's turn, set a
release deadline and check the preference binding, checkout and access again
at release. It supplies fresh ordinary recall if eligibility changed.
The hook edits only the outgoing request copy. If the request is unsupported,
the turn is unavailable or release fails, the request keeps its placeholder
and contains no recall from that turn. Standard startup supplies no bridge.
This does not cover WebSockets or verify delivery to external providers.

Internal evaluations can call `replayLearningShadowPack` with an actual baseline pack,
the exact recorded repository identity, current checkout conditions, and a working set
of recorded file paths. Replay can add a verified claim outside the baseline's top
results when its task key or file matches and its conditions apply. Blank or missing
checkout facts stay unknown. Standard sections retain their baseline membership and
order for reauthorized rows, and replay never copies their text from the baseline.
Replay reauthorizes each compressed member independently. It projects verified
excerpts from tracked members in the original section and recomputes ordinary
groups from current rows, so a withdrawn member leaves no related ID.

Replay checks the current Identity and repository in one SQLite transaction. It
re-reads baseline IDs, both directions of the claim graph, and sibling claims on
each source memory. A separate, synchronous verifier in the same transaction must
supply exact original excerpts, active relationship proofs, and whether excerpts
can stand on their own. Stored text and relationship reason codes supply no proof.
Missing facts about a replacement or contradiction can hide both alternatives
and earlier advice that depends on them. Uncertain reinforcement leaves
independently applicable guidance visible.
When a local comparison verifies the original assembly and its retrieval ledger,
it can keep an ordinary historical or shared item alongside a verified change
to another item. Replay checks the current reader's access, repository, import
key and revision. If access changes or the replacement would truncate that
item at the original token budget, the comparison is unavailable. Keeping the
item grants no permission to infer a change from it, send it to a provider,
or release a replacement. Replay without a verified attempt still requires
local learning sources for every row. A retained learning source
reference blocks ordinary fallback even after invalidation removes its claim.
A scan receipt alone does not block fallback. When a worker records a claim before
its conditions are known, replay withholds that memory but keeps unrelated guidance.
If the claim has a sibling or a relationship, replay stops rather than resolve an
incomplete graph.

Replay scans up to 512 candidate IDs. Contextual hints must have a matching exact
excerpt before they count toward the 128-memory limit. Replay only traverses the
claim graph from accepted seeds. It limits that graph to 128 revisions and 256
relationships, and accepts up to 32 working-set paths. An incomplete or oversized
graph, competing active applicability versions, or a condition or proof that expires
during assembly prevents a shadow result.
Replay can verify local confirmation receipts and explicit replacement decisions.
It supports one local
repository and does not write usage, cache output, or feed any production transport.

The [frozen comparison](../packages/core/src/learning-shadow.eval.test.ts) did
not meet the pilot criteria. Across four synthetic prompts with 512 tokens each,
ordinary and shadow packs both included all six useful facts and one of three
obsolete facts. In the version 2 case, replay removed the verified manual setup
instruction, but an unlinked copy still told the reader to enable the check.
Text similarity alone cannot prove that the replacement also applies to the copy.
The evaluation checks pack contents before delivery. It cannot measure what an
agent used or whether a later correction was necessary.

Offline replay cannot test whether delivery rejects a stale attempt. It reports
`staleAttemptRejected: false`, so the supervised result is **NO GO** with
`rollback_unverified` even if every scripted removal succeeds.

A separate synthetic replay gives the copied passage the original interaction
ID and verifies that the version 2 change applies to both passages. Both
manual instructions then disappear on version 2 and remain on version 1.
Without the second replacement proof, the copy survives. The fixture supplies
that proof separately. A Viewer confirmation alone cannot provide it, so the
original pilot decision stands.

### Confirm source evidence and replacements

In **Learning**, a user can preview and confirm one exact passage from a memory
revision as a request or correction. The confirmation records local evidence
and its conditions. It does not attribute the historical memory to the user,
approve a lesson, or change live recall.

The Viewer can also preview two approved lessons as a replacement pair. The
preview shows both passages, what each one describes, their revisions and their
conditions. A personal preference and a project convention cannot replace each
other, and neither can replace or be replaced by someone else's preference. The
preview shows "Not identified" for wording that Codemem does not recognize, so
the reviewer decides from the passages. Confirming a pair
records a local relationship for shadow replay only. Withdrawing the pair keeps
both passages and requires a fresh preview. Changes to either review, expiry,
or source access invalidate the preview.

### Offline task and checkout evidence

The supervised offline task runner begins a local configuration or test-selection job
before retrieval, binds that job to one session, and rechecks the checkout and
installed tool before it returns a candidate. An ordinary context observation
supplies no operation and cannot authorize a later turn.

The paired evaluation keeps its captured HTTP packs unchanged when task evidence
is absent. Its task-aware candidate uses separately supplied jobs, checkout
registrations, and installations. Those fixtures do not give the live HTTP
integration trusted task evidence, so ordinary recall remains in use.

### Conditions when the task is unknown

ADR 0009 permits future conditional current guidance only when a verified
replacement matches the known checkout conditions and the rendered guidance
retains its task and conditions. The task is not inferred from historical
sessions. Current automatic recall has no such trusted task input and remains
outside that delivery path.

### Local review interruptions

Questions, notices and digests start muted. The internal reservation service
checks the current review decision, source access and channel preference
under one SQLite write lock. It skips active recovery and unknown recovery
status. A session can reserve one interruption, and the same local user can
reserve two per calendar day across all projects and channels. The day
follows the local time zone of the process making the reservation.

The service retains opaque keys for the session and the lesson's evidence
after source erasure because an interruption may already have reached the user.
Rewording a lesson or switching away from an account and back does not
permit a second attempt. A reservation records neither delivery nor a user
decision. The passive review queue does not consume this budget. No agent
or notification channel sends these interruptions yet.

### Proactive delivery decision: no-go

The two-day synthetic replay in `learning-review-repository.test.ts` uses
two SQLite clients. It reserves three of 21 opportunities: a question at a
pause about an unresolved build command, a notice while idle, and a digest
the next day. The daily totals are two and one. All three lessons remain
pending. Delivery and acceptance are unknown for all three.

None of the 18 negative cases reserved a slot: four muted attempts, eight
timing, task or recovery mismatches, one wrong repository, one dismissal,
two attempts to repeat the same evidence, one repeat session and one attempt
over the daily limit. The test supplies the task, pause and conflict labels.
It represents the digest with one proposal and does not verify deduplication
across all members of a real digest. No human has judged the relevance of
these three interruptions. Keep questions, notices and digests off until
those checks pass and a reviewer approves the timing.

### Cross-project replay

The [synthetic transfer evaluation](../packages/core/src/learning-transfer.eval.test.ts)
did not qualify for a pilot. At a budget of 512 tokens, the ordinary pack
contained one of two useful passages. Adding a reviewed lesson from another
project supplied the second, but both packs retained the same obsolete
instruction. The experiment only adds a passage. It cannot test suppression.

The test simulates separate consent for one direction, one reviewed revision
and two exact repository identities. The destination must match the task,
tool, version and environment, and a local exception takes precedence. The
test checks 22 denials plus a baseline without consent. It creates no live
grants and never sends the result to an agent.

### Local Viewer comparison

Open an approved lesson in **Learning** and select a different destination
under **Cross-project comparison**. The Viewer requires a single undisputed
claim with a task, tool, version and environment. It excludes branch-specific,
amended and narrowed lessons. For a generated lesson, the Viewer also checks
the confirmation and excludes claims with additional evidence. The worker's
own copy of the confirmed passage counts once.

For a project-specific lesson, choose **Preview applicability** and check the
source, destination, passage and conditions. **Confirm applicability** records
your judgment for this view only. The lesson keeps its original project scope.

Choose **Preview comparison** to check the direction, revision and validity
dates. **Confirm for this comparison** shows the passage that would be added
if all conditions matched. Each step rechecks the owner, lesson and project list.
**Revoke consent** removes the simulated addition. **Revoke applicability**
clears both decisions. Leaving the lesson or losing the destination also clears
both. The Viewer does not save either decision, share the passage or change recall.

### Maintenance for explicit confirmations

Turn on **Adaptive learning** in the Viewer to prepare pending reviews from
passages you explicitly confirmed. This device-wide preference defaults to off.
The maintenance worker checks for changes while running. Turning it off stops
preparation and preserves existing reviews. Turning it back on starts a new
pass, even if the previous pass was still running when you switched it off.

The worker discovers projects from local confirmation receipts. For each project
it checks the current owner and preference version again before committing.
A trusted in-process caller can instead inject a single repository runner with
`learningConfirmation: { enabled: true, repositoryIdentity }`. No CLI flag,
configuration file or environment variable supplies that override.

The runner starts from current confirmation receipts for that repository and
owner. An identity change ends that pass. Ordinary maintenance checks the new
owner on the next pass. An injected runner requires a fresh injection after
an identity change. The runner uses a separate checkpoint and checks
that a receipt is still active before reading its source, including on retries.
Once a receipt expires, review and replay also withhold the recorded passage.
A periodic sweep picks up receipts added to older memories. Ordinary
memories without receipts are neither scanned by this runner nor marked as
unknown. The worker checks access and receipt expiry again before recording.
The decision is local and deterministic. A synthetic scan's earlier skip does
not override a current explicit confirmation. The runner saves each new claim,
its pending review and the checkpoint in one transaction. If the review cannot
load its evidence, the transaction rolls back so the runner can retry the receipt.
Preparing a review makes no provider calls and does not change recall. Shutdown
cancels the timer and waits for any active pass before closing the store.

### Local learning review

The review queue distinguishes the passages a person saw from the evidence
behind a lesson. A new passage retires the displayed revision, even if it
comes from the same interaction. A decision on the old revision then fails.
Replaying an identical passage leaves the display intact. A paraphrase with
the same interaction roots, positions for or against the lesson, and scope
keeps the same decision history.

Each display shows all eligible passages for its claims, including repeated
observations. Only independent roots count toward the evidence behind a
decision. Each claim pins one version of its conditions. Adding a separate
version or a relationship does not change the passages on that display.

Proposals store references to claim revisions. The Viewer can request the
exact passages only while the current owner can read every source, including
opposing evidence. If one source becomes unavailable, the entire detail is
unavailable. Deleting a claim removes the dependent proposals and decision
history in the same transaction so an older approval cannot resurface.
Shadow proposals are read-only. A review decision never writes an instruction
file or enables adaptive recall.

`POST /api/account/learning` requires a loopback listener, the viewer's own
origin and an account CSRF token. Like the rest of the local account API,
it trusts programs running as the same operating system user. The request
specifies the exact `repositoryIdentity` and an `operation`:

- `list` returns up to 20 eligible items. Pass `next` as `after` for another page.
- `listStanding` takes the current adaptive preference binding and returns up
  to 12 eligible confirmed passages. Pass `next` as `after` to continue.
  `previewStanding` rechecks the selected passage and returns its context and
  conditions. Only `confirmStanding` with the matching action and preview
  token can save or withdraw a standing instruction. A recognized fact or
  someone else's preference is not offered.
  Review distinguishes a personal preference from a project convention,
  a fact or someone else's preference. The interpreter recognizes a limited
  set of explicit phrases. It checks the surrounding field before assigning
  “I prefer” to the speaker. Ambiguous passages keep an unknown subject
  and cannot become automatic defaults.
- `detail` takes a `displayRevision` and returns the passages, original
  conditions, and current decision state, including any narrower scope.
- `decide` takes that revision, `expectedVersion`, a random 32-byte
  `requestToken` encoded as lowercase hex, and a `decision`. Retry an
  interrupted submission with the same token and payload. Approval also
  requires the `approvalToken` from the full detail for that revision and version.
- After a correction or scope change, `preview` takes the revision and
  `expectedVersion`. It returns the full detail for a new revision. Show the
  amended lesson and its evidence before offering approval.

If the viewer receives a 409, discard the displayed evidence and reload the
queue. The response does not distinguish a revoked source from a stale revision.

Open **Learning** and choose a project to see **Needs review** and **Recent
activity**. The picker uses the repository identity from the project inventory,
so projects with the same name remain separate. In **Proposed relationships**,
compare the original and newer passages and check the model's rationale.
Rating a suggestion records feedback without editing a memory or changing recall.

The offline personal ranking preview compares tied candidates with the same
rendered token cost. It rechecks the original turn, current access and revision,
and uses only the current reader's ratings in that repository. Helpful moves a
memory up and Not helpful moves it down. Conflicting ratings and factual flags
are neutral. Skipping casts no vote. A stale candidate invalidates the
comparison. The evaluator must supply a frozen snapshot from before the task
being evaluated. Live ranking requires separate consent and a passing evaluation.

Open **Review evidence** to see the passages, opposing evidence, and conditions.
**Correct lesson** starts with the current correction or a single supporting
passage. It changes the lesson without editing the source memory in Feed.
**Narrow scope** keeps existing conditions and lets you add a task, branch or
environment. **Advanced tool restrictions** lets you limit the lesson to a tool
or version. After either change, open **Review updated lesson** to check the
revised wording and conditions before approval. Shadow previews are read-only.

With adaptive learning enabled, open **Standing instructions** and choose
**Show confirmed evidence**. Select a passage to check its context and scope
before confirming or withdrawing an instruction. This decision is separate
from lesson approval. **Advanced evidence and replay tools** keeps manual
passage confirmation and replay-only corrections separate from ratings.

The tab keeps evidence and approval tokens in memory only. Manual refresh or
leaving the tab clears the displayed passages and cancels pending reads.
Background checks preserve an open editor while its evidence and revision
remain current. They leave submissions and pending retries alone. The detail
shows the source memory ID and revision next to each authorized passage.

**Delivery preferences** stores choices for questions, notices, and digests
for the current local owner. All three start muted. These choices apply across
projects on this device and do not enable delivery, notifications, or agent
prompts. The viewer's loopback account endpoint reads them with `preferences`
and saves one channel with `setPreference`. These operations take no
`repositoryIdentity`. Writes require the opaque owner binding returned by the
read, so a delayed write cannot change a different owner's preferences.

## Periodic work on the Viewer's event loop

The sync daemon and the raw-event sweeper run inside the Viewer process, and
SQLite calls there are synchronous. A statement that reads a whole table stops
the Viewer from answering anything, for as long as the read takes. On a store
of several gigabytes that is hundreds of milliseconds while the pages are
cached and many seconds when they are not. Periodic paths should therefore
read only rows with work.

- **Sync pass preflight.** Memories written without a replication op, and
  legacy import keys, are found incrementally. A `maintenance_jobs` row of kind
  `replication_op_backfill` records the highest memory ID checked and a position
  in `updated_at` order. A sync tick reads the rows above those marks for at
  most 25 ms. When that is not enough, as in the first full check of an existing
  store, the slice records that it stopped early and the maintenance worker
  finishes the check in short slices. The worker looks for such a check once a
  minute and never begins one: a memory with no import key and no op has never
  left the device, and sharing its Project moves it without waiting for other
  devices, so a store that does not sync keeps those memories as they are. A
  legacy key whose device-scoped form belongs to another memory is tried once,
  counted in the job's message and reported in one warning. Pruning replication
  ops requests a full recheck, because a memory whose current op was pruned
  needs a new one.
- **Received-row cleanup.** A direct sync pass lists a peer's scopes from the
  `(origin_device_id, active, scope_id)` index and reads rows only in scopes
  cleanup can delete from: no scope, the default scope, or a scope this device
  is not authorized for.
- **Sweeper session queries.** Sessions with events to flush come from the
  partial index over sessions whose received sequence is ahead of their flushed
  one. Flush batches are read only for those sessions, so batches left in a
  retry status by idle sessions are not read on every tick. History recovery
  reads two partial indexes that hold only the batches it can act on.
- **Repository identity of a workspace.** A workspace with a live Git
  repository and no recorded identity is identified by its origin remote, which
  `git config` reads in a child process. A synchronous child process blocks the
  thread for its lifetime, about 8 ms each. `repositoryIdentitiesByWorkspace`
  and the repository discovery snapshot both ask for every such workspace and
  recheck the file system every 5 seconds. `originRemote` in `project.ts`
  therefore keeps git's answer with the text of the config file it was given
  for, and asks git again only when the file reads differently. A file that
  mentions an include is asked about every time, because the answer then
  depends on other files. Both callers still read the `sessions` table in full
  on each rebuild.

`GET /api/health` reports whether the process holds an open database
connection. It runs no statement, so it cannot wait on the database.

`capturePlans` and `statementsScanning` in
`packages/core/src/query-plan-test-fixtures.ts` let a test assert that a path
prepares no statement whose plan scans a named table.

## Viewer sync-status reads

Sync-status counts use a partial index of active memories with nonblank text and
a covering index over replication operation type, device ID, and creation time.
The queries preserve exact counts while avoiding memory text reads and full
operation-log scans. SQLite maintains both indexes as rows change, including
changes made by older clients.

Bootstrap and additive compatibility install missing indexes on writable
databases. Building them takes a write lock and can extend the first startup
after an upgrade on a large database. Other processes can exceed their five-second
write timeout during this build and fail with `SQLITE_BUSY`. Stop other codemem
processes before the first writable startup after upgrading, then restart them
after index installation completes. Later opens only check for index presence.
Read-only connections skip installation. Locked, query-only, or partial legacy
databases retain the original queries and retry on a later writable check.

The UI shares concurrent sync-status requests with identical parameters. Each
caller can cancel independently, and cancelling every caller aborts the shared
request. Joining callers use the existing request's deadline. Completed responses
are not retained for subsequent refreshes.

## Feed list projection and Full context

`/api/observations` and `/api/summaries` accept `view=feed` for a versioned,
allowlisted list shape. Omitting it keeps the existing full-row response and
offset pagination. The projection retains all currently visible summary text,
key points, legacy body text, tags, files, and provenance. It omits duplicate
legacy text, unused metadata, and text already hidden under an observation's
closed Full context disclosure. Low-signal and query-match evidence are derived
before that text is omitted, preserving current substring search behavior.

The Feed requests the projection for initial and continuation pages. Cards still
start expanded. Opening a projected Full context starts a card-local read with
loading and retry states. Closing or unmounting the disclosure discards its read,
and actor, filter, or text-revision changes invalidate pending responses. Older
full-row responses continue to render their inline context. Search excerpts stay
visible until matching content is actually rendered. If the text revision changes,
the disclosure offers to reload the Feed from its first page. Background and
mutation refreshes retain older loaded cards.

`GET /api/memory/:id/context` reads that hidden text when requested. It applies
the same current active-row and read filters as the list, with optional project,
ownership scope, classification, and query narrowing. Missing, inactive,
unreadable, or context-free rows and rows outside those filters return the same
404 response. Target mismatches return 409 through the existing `db_path` and
`identity_target` guard.
The text revision identifies content changes. Read eligibility is checked
independently on every request, and context responses use `Cache-Control: no-store`.
The existing `/api/memory` endpoint remains a recent-list endpoint.

Projection reduces response bytes and client parsing. SQLite can still need
body and metadata columns to evaluate classification, search, and authored-history
read rules.

### Optional cursor paging

Both list endpoints accept `paging=cursor`, independently of `view=feed`. Omit
`cursor` for the first page, then pass the response's `pagination.next_cursor`
unchanged for the next page. Cursor responses include `paging: "cursor"`,
`has_more`, and a string `next_cursor` when more rows exist. The cursor is `null`
on the last page, and `offset` and `next_offset` are always `null` in this mode.
Requests without `paging=cursor` retain the existing offset response.

The Feed starts both streams in cursor mode and tracks observations and summaries
separately. A first-page refresh keeps each stream's older-page continuation,
including whether that stream is exhausted. Changing the project, ownership
scope, or search query discards that progress, as does an explicit restart.
Resolving the viewer identity on startup keeps the initial page and progress.
Switching between known viewer identities restarts the active Feed immediately.
Failed reads keep the last continuation and show a retry action.

If an older server returns offset pagination, the Feed continues with offsets.
If a cursor request returns `409` with `cursor_unavailable`, the Feed restarts both
streams from the first page in offset mode. Other errors use the normal retry
state. Cursor values remain opaque to the browser.

Continuation uses the stored `(created_at, id)` pair in descending order. It
preserves timestamp text exactly, including numeric time-zone offsets, and works
after the anchor row is deleted. New rows ahead of the cursor appear on a fresh
first-page read. These pages do not represent a database snapshot.

Each cursor binds the classification, project, normalized ownership scope and
search query, and viewer identity. Clients can change the page limit or projection
without restarting. A changed filter requires a new first page. Malformed,
mismatched, or oversized cursors return `400` with `{"error":"invalid_cursor"}`.
Cursor requests cannot include an offset other than the literal `0`.

Tokens are limited to 4,096 characters and preserve up to 256 UTF-16 code units
of timestamp text. If a stored anchor cannot fit these limits, the endpoint
returns `409` with `{"error":"cursor_unavailable"}`. Clients can restart from the
first page using offset mode, which continues to support those rows.
Tokens identify a position and grant no read permission. Every
page applies current visibility and read rules again. Cursor responses use
`Cache-Control: no-store`.

## Design tradeoffs

codemem is built for **episodic memory** — remembering what happened across coding sessions: what was tried, changed, decided, and learned. It's good at:

- Recalling past decisions and their rationale
- Surfacing relevant context from previous sessions automatically
- Tracking what was explored but not shipped (and why)
- Low-friction integration that works without changing how you use OpenCode

It's **not** a structural code intelligence engine. It doesn't build symbol graphs, parse ASTs, or maintain a full map of your codebase structure. If you need "find all callers of this function" or "show me the dependency graph for this module", that's a different tool.

The bet is that for day-to-day coding with an LLM, session-level episodic memory (what you worked on, what you decided, what you learned) is the highest-value context to inject — and that it should happen automatically without any manual bookkeeping.
