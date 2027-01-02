# codemem

[![CI](https://github.com/kunickiaj/codemem/actions/workflows/ci.yml/badge.svg)](https://github.com/kunickiaj/codemem/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/codemem)](https://www.npmjs.com/package/codemem) [![npm downloads per month](https://img.shields.io/npm/dm/codemem?label=npm%20downloads%2Fmonth)](https://www.npmjs.com/package/codemem) [![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

**The code is still there. The reasoning usually isn’t.**

codemem is persistent coding memory across sessions, machines, and teammates for [OpenCode](https://opencode.ai), [Claude Code](https://claude.ai/code), Codex, and the [Pi coding agent](https://github.com/earendil-works/pi). It captures decisions, dead ends, and repository-specific traps, then automatically brings relevant context into later prompts.

- **Automatic context injection** — relevant memories reach the agent without asking it to search; unchanged memories already in OpenCode context are not repeated
- **Optional sync and sharing** — peer-to-peer sync carries selected project memory across machines; share project knowledge with a teammate or Team when it helps
- **Local-first storage** — memories live in SQLite on your machine; observer processing uses your configured model provider and can incur costs or consume plan usage
- **Hybrid retrieval** — FTS5 BM25 lexical search + sqlite-vec semantic search, merged and re-ranked
- **Automatic injection for OpenCode 1 and 2** — the plugin injects context into every prompt, no manual steps; the OpenCode 2 integration is beta
- **Claude Code plugin support** — install from the codemem marketplace source
- **Multi-agent** — OpenCode, Claude Code, Codex, and pi share one project-scoped store
- **Pi coding agent** — session capture, automatic recall, and 15 native memory tools including `memory_session_search`, which the codemem MCP server also exposes; no MCP required for Pi
- **Built-in viewer** — browse memories, sessions, and observer output in a local web UI
- **Remote MCP access** — advanced single-user self-hosting can expose an OAuth-protected Streamable HTTP MCP endpoint to configured remote clients; keep the localhost viewer private ([guide](docs/remote-mcp-oauth.md))

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/docs-feed-dark.png">
  <img alt="codemem Feed showing invented coding decisions, discoveries, and fixes" src="docs/images/docs-feed-light.png">
</picture>

*Synthetic project memories, not real session data. Explore the [Feed, Facts, and Projects walkthrough](docs/user-guide.md#explore-the-viewer) to see how to inspect what was captured.*

## Quick start

**Prerequisites:** Node.js 24.15+ and npm (or pnpm). Native database support
covers macOS x64/arm64, Linux x64/arm64 (glibc 2.34+ or musl), and Windows x64.
32-bit targets, including Linux armv7, are not supported.

**Linux:** set `ONNXRUNTIME_NODE_INSTALL=skip` in your shell and the environment that launches OpenCode, Claude Code, Codex, or Pi **before the first package install**. This avoids downloading the unused ONNX Runtime GPU provider while keeping CPU inference. Setup-managed `npx` launchers cannot set it themselves.

### OpenCode

Codemem requires OpenCode 1.18.29 or newer. One installed
`@codemem/opencode-plugin` package serves both host generations: OpenCode 1 calls
its `server()` entrypoint and OpenCode 2 calls its `setup()` entrypoint. OpenCode 2
support is validated against the exact stable `@opencode/cli@2.6.4` and
`@opencode/plugin@2.6.4` releases; Codemem labels its OpenCode 2 integration
**beta** until it has shipped through a full release cycle.

On OpenCode 2 the plugin captures user and assistant messages, terminal usage,
tool results, and session lifecycle events, and exposes the same `mem-status`,
`mem-recent`, and `mem-stats` tools. Captured V2 `shell` command results use the
same observer filtering, privacy sanitization, and output limits as `bash` results.
Each V2 plugin instance captures activity from its own location. Sessions can move
between projects and worktrees without restarting. Earlier activity keeps its
original project and sharing scope, while new activity uses the destination's.
By default, Codemem names a Git project using the repository name from `origin`,
so linked worktrees and renamed checkout folders use the same project label.
If OpenCode needs a folder name as a fallback, Codemem uses the primary checkout’s
folder for linked worktrees that share its `.git` directory.
Set `CODEMEM_PROJECT` to choose the project name yourself. In OpenCode, it applies
to sessions in the folder OpenCode started in and the folders below it. With a sync coordinator
configured, automatically captured memories then go to the Space the coordinator
records for that project.
Unavailable ownership checks skip capture and recall.
Automatic recall runs through
`session.context`: the latest user-message ID is required, and a missing or blank
ID skips recall safely. Each identified turn performs one fresh retrieval; retries
and tool continuations reuse the ordinary pack and recheck correction permission. Compaction, title,
and generate hooks stay isolated. Both the default message surface and legacy
`CODEMEM_INJECT_SURFACE=system` surface work. See
[OpenCode host support, troubleshooting, and rollback](docs/plugin-reference.md#opencode-host-support-troubleshooting-and-rollback).

With Adaptive learning enabled, you can allow **Automatic corrections** in
the Viewer. The OpenCode 2 plugin can then replace outdated guidance in
model context when the Viewer verifies a newer fact in the same repository.
The Viewer checks `continue-on-error` for the same GitHub Actions job and
exact Node.js versions committed to `.nvmrc` or `.node-version` at the
repository root. For example, `.nvmrc pins Node.js to 24.12.0.` describes
the file, not the runtime in your shell. Both versions must come from the
same file. If a memory mixes a setting with history or other facts,
the plugin can show the current setting alongside the original explanation.
It can also correct a standalone claim about whether TypeScript test shards
require the `ci:full` label on pull requests. The Viewer checks the
`ts-test-shards` job in `.github/workflows/ci.yml`. If the old sentence
also describes a command, the plugin keeps the entire sentence and adds
the verified current schedule only if it fits without removing other context.
The Viewer checks the session's registered checkout or, for clients without
registration, its launch checkout. This correction requires `main`. Git can store other refs
in `packed-refs`, but `main` must still have its own loose ref. If Git packs
`main` and removes that ref, the claim is ambiguous, or the check fails,
OpenCode keeps ordinary recall. Original memories stay intact.

Turning off corrections affects the next retrieval, including in a resumed
session. Prepared requests, earlier messages and summaries may still contain
corrections. OpenCode handles all model requests.

1. Install the OpenCode plugin and MCP config:

```text
npx -y codemem setup --opencode-only
```

2. Restart OpenCode.

`npx` uses a downloaded or cached package to configure the OpenCode host; it does not create a durable `codemem` CLI installation. The configured plugin manages backend execution independently on both hosts, so no global install is required for automatic capture and context injection.

Setup writes the singular `plugin` key on purpose. OpenCode 1 requires that key, and OpenCode 2 translates it into its native `plugins` configuration, so one config entry works on both hosts. Keep one Codemem entry; if OpenCode loads Codemem twice for one project, the first registration wins and later copies skip their hooks with a warning.

3. Verify:

```text
# Works on fresh installs (no global codemem needed)
npx -y codemem memory stats
npx -y codemem diagnostics capture status
```

That's it. On either host, the plugin captures activity, builds memories, and injects relevant context from here on.

### Try a fresh-session recall

After completing a task, check that its decision appears in the local viewer at `http://localhost:38888`. Start a new OpenCode session in the same project and ask about that decision without supplying the answer. For example, if your task involved a database migration:

```text
What decision did we make about the database migration, and why?
```

Verify the answer against the stored decision and the original task evidence. If capture is still pending or recall is empty, inspect the local state:

```text
npx -y codemem status
npx -y codemem diagnostics capture status
```

### Observer access and external-model costs

The observer is the model that turns captured activity into memories. Choose an OpenCode account, an API key, or a local Claude/Codex session in Settings. Explicit connections never fall back to another account; existing automatic setups keep their current rules until you change them. Local storage does not mean local-only processing: captured context is sent to the configured model, and calls can incur charges or consume plan usage. See [configuration](#configuration) for options.

<details>
<summary>Installation, upgrades, and runtime details</summary>

codemem keeps one minimum Node.js version across published packages and workspace tooling.

If you want `codemem` on your `PATH` for manual commands and semantic retrieval, install the CLI globally. The CLI installs its matching embedding runtime by default:

```text
# Linux: skip the unused ONNX Runtime GPU provider download
env ONNXRUNTIME_NODE_INSTALL=skip npm install -g codemem

# Apple silicon macOS and Windows
npm install -g codemem
```

For a smaller keyword-only install, use `npm install -g codemem --omit=optional` and set `CODEMEM_EMBEDDING_DISABLED=1` in every Codemem process. The flag is required because npm also omits sqlite-vec's optional platform package; the CLI then remains functional with FTS5.

An npm-capable manager, such as pnpm or mise's `npm:codemem` backend, can also provide the durable CLI. Ensure `codemem` is on your `PATH`, then run `codemem setup --opencode-only`. For a pnpm-global CLI, `codemem update check` reports the exact paired `pnpm add -g codemem@<version> @codemem/embeddings@<version>` command. Canonical pnpm virtual-store detection provides guidance but does not prove ownership. An explicit `codemem update install` re-checks the active package and global-root ownership with bounded, neutral-directory `pnpm root -g`, `pnpm bin -g`, and `pnpm list -g --depth 0 --json` calls before it mutates anything; it accepts pnpm 9–11's `<list-root>/node_modules` root and pnpm 12's `<list-root>` root only. It then installs exact matching packages with default and `@codemem` registry pins and verifies registered package state plus the specific pnpm-bin launcher. The updater never runs a build-approval command: pnpm 9 still runs install scripts by default, while newer pnpm releases apply their configured build-script policy. For a mise-managed CLI, `codemem update check` reports the exact global update command. An explicit `codemem update install` confirms from bounded `mise ls --json` output that the active tool source matches a global source under the user's home directory and that its install path owns the running entry. It writes the exact release into mise's primary global config, confirms the global configured version, and runs the configured tool through `mise exec` outside the invoking project rather than through a possibly stale or locally overridden `PATH` entry.

Before upgrading to 0.53, [stop the local service, close MCP hosts and back up the device database](docs/user-guide.md#upgrading-a-device-to-053). The first upgrade needs exclusive access. If codemem asks for a new file, [recover into a separate copy](docs/user-guide.md#if-codemem-asks-for-a-new-database-file). Versions before 0.53 can't open the upgraded database.

Upgrade a durable CLI with the package manager that installed it, then rerun the corresponding setup command for an existing setup-managed integration. Setup replaces its old managed `npx -y codemem mcp` launcher and codemem MCP entries detected as UV/UVX-based so both packages share one runtime; other custom MCP commands remain unchanged. The host plugin is managed independently. Claude marketplace installs use the plugin's bundled MCP configuration and do not require a separate `setup --claude-only` step.

Upgrade the Codemem CLI and the OpenCode plugin or Pi extension together. These integrations call grouped CLI commands that older CLIs do not implement. Restart the host after updating.

Generated MCP configurations use the global `codemem` binary when available. Otherwise, setup-managed `npx` launchers request both packages in one temporary environment. Restart the updated host and the local service with `codemem service restart` after an installation change. An already-running Claude or Codex MCP host keeps lexical-only recall until it restarts; restarting the local service does not restart that child.

The semantic runtime is pinned to CPU inference on every platform. ONNX Runtime 1.30.0 does not ship a macOS x64 binary, so Intel Macs continue with FTS5 keyword retrieval when semantic runtime initialization fails.

</details>

<details>
<summary>OpenCode recall and source-checkout details</summary>

OpenCode plugin and CLI are now split intentionally:

- `@codemem/opencode-plugin` — OpenCode plugin package
- `codemem` — CLI and MCP commands
- `@codemem/embeddings` — optional semantic embedding runtime installed by the CLI

OpenCode treats configured npm plugins and checkout-local `.opencode/plugins/` files as separate
sources. The repository wrapper loads the checkout source on OpenCode 1 and acts as a no-op on
OpenCode 2. Before dogfooding OpenCode 1 source changes, temporarily remove the configured npm
plugin so it cannot initialize before the checkout wrapper; restore the npm entry after testing.
On OpenCode 2, the configured npm plugin remains the only active Codemem instance and loads the
package's `./tui` companion, which displays injection, compatibility, persistence, and update
notices emitted by the server plugin. Notices remain best-effort and never affect capture or recall.

When dogfooding unpublished TUI changes from a source checkout, add the checkout's
`packages/opencode-plugin` directory to the OpenCode 2 `cli.json` `plugins` list, temporarily
remove the configured npm plugin, restart the TUI, and restore the npm entry after testing.

OpenCode 2 support needs no storage change. Both hosts write the same raw-event stream and SQLite
database, so switching between OpenCode 1 and OpenCode 2, or setting `CODEMEM_PLUGIN_IGNORE=1` in
the OpenCode 2 environment to stop the V2 path, requires no database migration.

Capture follows the OpenCode 1.18.29 runtime contract: completed assistant
messages use `info.time.completed`, token usage comes from `info.tokens`, and
successful and failed tool executions are both recorded. OpenCode reports
successful tools through `tool.execute.after` and failed tools through errored
tool parts; Codemem normalizes both into the shared raw-event stream without
double-counting repeated failure updates.

OpenCode 2 Code Mode can expose individual nested tool results through the
plugin hook. Codemem records their call IDs and assistant message IDs when
available. OpenCode does not expose a parent call ID or guarantee a terminal
hook for an interrupted child. Codemem excludes OpenCode wrappers that report
memory calls from observer input. Those wrappers and their children may still
appear in raw events, subject to capture settings.

On OpenCode 2.4.1 and later 2.x releases, the plugin pins the memory search
index and batch fetch signatures in the Code Mode catalog. Other tools remain
discoverable, and tools configured for direct calls keep that exposure.

OpenCode 1 also preserves verified delegation provenance for individual task briefs.
A proven brief-only batch stays in raw storage without an observer call or learned
memory; later findings recover bounded earlier instructions from the same raw stream.
Recovered instructions follow new evidence so observer clipping does not replace
current findings with old task briefs.

Missing or ambiguous provenance retains normal extraction. See
[delegated brief capture](docs/plugin-reference.md#delegated-brief-capture-opencode-1)
for matching rules and limits. Restart OpenCode after updating the plugin.

Automatic OpenCode recall carries the host session ID through Viewer or CLI into
Core assembly. Summary memories are eligible only from the exact mapped session;
durable facts from other sessions remain eligible. If the mapping is not ready,
automatic recall omits summary continuity rather than guessing from project, a
missing host identity, or sibling IDs. Explicit `pack` and MCP requests keep
their existing behavior. See
[the requester-session contract](docs/opencode-retained-recall.md#requester-session-continuity).

OpenCode and Pi check the memories in a running conversation before each model request. Memories that
were changed, deleted or are no longer readable on this device leave the conversation. See
[what is checked and what isn't](docs/plugin-reference.md#memories-in-a-running-conversation-are-checked-again).

</details>

### Claude Code (marketplace install)

1. In [Claude Code](https://claude.ai/code), add the codemem marketplace source and install the plugin:

```text
/plugin marketplace add kunickiaj/codemem
/plugin install codemem
```

2. Restart Claude Code.

The plugin bundles its MCP configuration and capture/context-injection hooks, and starts MCP with the TS CLI (`codemem mcp`). No preliminary `codemem setup --claude-only` command or global CLI install is required. The prerequisites and observer-access requirements above still apply. The MCP launcher uses the stable codemem version pinned in the plugin manifest.

<details>
<summary>Claude and Codex adapter transport details</summary>

Claude hook ingestion accepts both queued HTTP `202` acknowledgements and legacy synchronous responses without starting a `codemem` or `npx` fallback process. A queued acknowledgement confirms durable acceptance, not completed extraction.
When HTTP delivery fails, Claude's hooks can use an installed `codemem` CLI. Ingest also saves undelivered events in a local spool for the Viewer to pick up on later hook calls. The hooks do not install npm packages.

The legacy `claude-hook-ingest` and `pi-hook-ingest` CLI paths extract at most 100 saved events per live fallback invocation. Remaining events stay saved for the Viewer or a later invocation, so new memories can be delayed while the Viewer is stopped. This event limit does not impose a deadline on an individual observer call.

Claude and Codex plugins normalize native hooks at the plugin edge and send the resulting envelope to the canonical `POST /api/raw-events` endpoint. New ingestion requests include the intended database path and runtime identity target; Viewer rejects a mismatch before writing, and the client uses its existing identity-correct command fallback. On a retryable Viewer failure, Codex persists that exact envelope before attempting command fallbacks and removes the spool only after a fallback succeeds; Claude uses the command fallbacks without a file spool. Claude `SessionEnd` asks Viewer to finish boundary extraction best-effort inside the host's 1.5-second default exit budget, reserving command-fallback time after preprocessing and across both HTTP attempts. `Stop` flushing remains opt-in and uses a 130-second host timeout for its 125-second internal extraction budget. Transcript fallback reads at most the final 16 MiB: it preserves the first record when the tail starts immediately after a newline, but discards the first fragment when the tail starts in the middle of a record. The checked-in dependency-free normalizers are generated from the TypeScript implementations in `packages/core/src/claude-hooks.ts` and `packages/core/src/codex-hooks.ts`. Named Viewer hook routes remain compatibility aliases for older packaged and plugin-free CLI paths; they now use the same durable queue when available, while ordinary CLI transport failures spool locally without opening SQLite. Claude terminal boundary failures retain direct ingest and flush as a final safeguard. Requests that omit targeting fields remain accepted for 0.41 compatibility.

Claude and Codex `UserPromptSubmit` hooks are dependency-free direct Viewer clients. They perform a
payload-free compatible-profile check, retrieve an identity-gated `POST /api/pack` response, return
host-compatible `additionalContext`, and record delivery best-effort (capped at 500 ms). Codemem also records
[which memories each conversation used](docs/plugin-reference.md#which-memories-a-conversation-used). Healthy retrieval
starts no `codemem` or `npx` child. Retryable Viewer/version/profile failures—including structured
request errors before a compatible handshake—use one local compatibility chain. Validated request errors
after compatibility is established, plus policy, authorization, and compatible-profile contract failures,
fail closed.
Prompt and event HTTP reject non-loopback Viewer hosts without fetching them. Codex reserves a total
4.5-second prompt-output budget within its 5-second host timeout.

</details>

### Codex

Codex installs through its own plugin marketplace:

1. Add the codemem marketplace and install the plugin:

```text
codex plugin marketplace add https://github.com/kunickiaj/codemem.git
codex plugin add codemem@codemem
```

2. Restart Codex.

The Codex plugin bundles its MCP config (`codemem mcp`), hooks, and generated normalizer. Healthy hook ingestion uses Viewer HTTP directly and starts no `codemem` or `npx` child; those commands are fallback-only. A global install remains optional and reduces fallback latency. Validated targets are Codex CLI 0.135+ and current Desktop builds. The plugin manifests on the repository's default branch pin the latest stable codemem release, so the plugin's MCP server and hook fallbacks run that version.

**API-key Codex Desktop (marketplace unavailable):** When plugin installation is greyed out (non-subscription / API-key Desktop), configure codemem without the plugin surface:

```text
npx -y codemem setup --codex-only
```

This merges `[mcp_servers.codemem]` into `~/.codex/config.toml` and writes `~/.codex/hooks.json` (SessionStart, UserPromptSubmit, PostToolUse, Stop) — backing up existing files and preserving unrelated entries. Restart Codex and approve the one-time prompt to trust the codemem hooks. MCP recall works immediately. If `codemem` is on your `PATH` the hooks call it directly; otherwise they use an `npx` launcher that requests both `codemem` and `@codemem/embeddings`. Honors `CODEX_HOME`; re-runnable (use `--force` to refresh).

Codex hook ingestion shares the same raw-event pipeline as Claude and OpenCode through normalized `POST /api/raw-events`. After a retryable HTTP failure it writes the exact envelope to `~/.codemem/codex-raw-event-spool`, attempts the `codemem enqueue-raw-event` command fallbacks, and removes the spooled envelope only after success. That spool is separate from the legacy native-hook spool. `UserPromptSubmit` runs capture ingest in the background and injects memory context via `additionalContext`; disable injection with `CODEMEM_INJECT_CONTEXT=0`. See [docs/plugin-reference.md](docs/plugin-reference.md) for details and troubleshooting.

> Was this repository previously installed as `opencode-mem`? See the [rename migration guide](docs/rename-migration.md). It covers this repository's former name, not importing data from [`tickernelz/opencode-mem`](https://github.com/tickernelz/opencode-mem).

### Pi

Codemem requires Pi 1.1.0 or newer, below 2.0; upgrade an older host with `pi update` before installing.

Install the durable CLI, then configure only Pi. On Linux, set `ONNXRUNTIME_NODE_INSTALL=skip` before the first install, as in Prerequisites above.

```text
npm install -g codemem
codemem setup --pi-only
```

Restart Pi.

Verify:

```text
codemem status
codemem memory stats
codemem diagnostics capture status
```

The extension captures Pi activity, recalls into the latest user message of the request copy, attaches context after a successful built-in `read`, and registers 15 native `memory_*` tools by default, including `memory_session_search` over stored Pi conversation text, scoped to the current project unless explicitly overridden. MCP is not required. The codemem MCP server also registers `memory_session_search` over the same stored user/assistant text for MCP-connected clients. Observer setup can fill unset settings from Pi API-key providers only. Pi OAuth-only credentials cannot be auto-derived for the observer; configure an observer connection separately ([observer auth](docs/user-guide.md#observer-auth-configuration)).

Pre-install Pi session history is not imported automatically. Backfill it with
`codemem session import`, then search stored user/assistant text with
`codemem session search <query>`.

Add `--extract` to process the captured Pi backlog in batches of at most 100 events. Events arriving after the extraction snapshot wait for a later run or the Viewer.

Setup, config, uninstall, and troubleshooting: [Pi extension](docs/plugin-reference.md#pi-extension) and [`packages/pi-extension/README.md`](packages/pi-extension/README.md).


> The workflow below illustrates the OpenCode 1 hook names. OpenCode 2 uses
> `session.context` for the same automatic recall behavior, with the latest
> user-message ID required for safe turn identity.
> Standard startup does not register an HTTP recall hook. Turning on Adaptive
> learning prepares reviews only. It does not change outgoing model requests.
> The [supervised client](docs/opencode-v2-contract.md#supervised-http-recall)
> runs only with a disposable store and a local recorder. In that client,
> the adapter hashes the exact ordinary context so the Viewer can detect edits
> before releasing a replacement. If the turn is disabled while the adapter
> waits for the replacement, the adapter sends ordinary context instead.
> The recorder tests both Chat Completions and Responses over local HTTP.
>
> Optional turn feedback starts off. When enabled, OpenCode 2 sends the local
> Viewer the user message ID and a digest of the context Codemem supplied.
> It also sends the IDs of any memories left out because the session already has
> them, so you can still rate the new ones.
> This identifies the turn for review without sending ratings to the model.
> Native review clients use a [location-scoped RPC](docs/opencode-v2-contract.md#native-feedback-rpc)
> separate from the notification queue.
> The experimental Desktop plugin adds **Review Codemem context** to your messages
> in local sessions. Interactive training is optional and starts off.
> **On demand** keeps review manual. **Active** offers
> selected turns and **Intensive** offers each eligible turn above the
> composer without moving focus. If Desktop reports completion before the
> conversation shows it, Codemem briefly rechecks the same reply.
> Choose **Helpful**, **Not helpful**,
> **Add correction** or **Skip**. Desktop hides the card while you switch windows
> and checks access when you return. Starting another turn clears the card
> and any draft correction. An open review panel also hides its text while you
> switch windows, then returns to the same item and unsent correction.
> If you already enabled it, new turns can include older memories, memories
> from your other devices and memories shared with you. Your ratings stay
> on this device. Rating a memory does not edit it or change anyone else's ranking.
> On macOS and Linux, OpenCode V2 automatically registers each verified
> session with a compatible local Viewer running under the same OS account.
> It sends checkout paths over a [private Unix socket](docs/opencode-v2-contract.md#local-checkout-registration)
> so you can review sessions in different Git checkouts. Older Viewers use
> the launch checkout. Ordinary recall still works if registration fails.
> When training is on, recall waits up to 250 ms for checkout registration
> when a session starts, when registration needs renewal or after a Viewer
> restart. This gives Codemem time to save the turn for review.
> In the OpenCode 2 TUI, open `/codemem-review` to review a turn using
> [keyboard shortcuts](docs/opencode-v2-contract.md#terminal-review).
> Press `h` for Helpful, `n` for Not helpful, `w` for Wrong or `o` for Outdated.
> On demand keeps review manual. Active offers feedback above the prompt on
> selected new turns. Intensive offers one item per eligible new turn.
> Click **Helpful**, **Not helpful**, **Add correction** or **Skip**, or keep typing.
> Feedback stays private, including ratings of shared or synced memories.
> In the local Viewer, open **Learning → Interactive training and feedback**
> to change the switch, undo a current rating or delete feedback from a past attempt.

## How it works

Adapters hook into runtime event systems (OpenCode plugin, Claude/Codex hooks, and the pi extension). They capture tool calls and conversation messages, flush them through an observer pipeline that produces typed memories, and surface retrieval context for future prompts.
```mermaid
sequenceDiagram
participant OC as OpenCode 1
participant PL as codemem plugin
participant VW as viewer HTTP
participant ST as MemoryStore
participant DB as SQLite

OC->>PL: tool.execute.after events
OC->>PL: experimental.chat.messages.transform
PL->>VW: POST /api/pack with shaped query
VW->>ST: build_memory_pack
ST->>DB: FTS5 BM25 lexical search
ST->>DB: sqlite vec semantic search
ST->>ST: merge rerank and section assembly
ST-->>VW: pack text
VW-->>PL: pack JSON
PL->>OC: inject codemem context
```

**Retrieval** combines keyword search via SQLite FTS5 with BM25 scoring and semantic similarity via sqlite-vec embeddings. Hybrid packs combine channel ranks rather than raw scores; recency and other preferences break exact ties. See the [ranking contract](docs/pack-ranking.md). Near-related memories stay fully rendered by default; use compact rendering or `CODEMEM_PACK_COMPRESSION=ids` only when you intentionally want ID-based expansion via `memory_get_observations`.

`memory_remember` takes an optional `visibility`. `private` keeps the memory on this device, and
leaving it out means `shared`. With the native OpenCode tools or the Pi extension, a `private` save
needs a CLI that has the option too, and fails with an older one.

In MCP and native OpenCode tools, pass `compact: true` to `memory_get_observations` to read the full text of selected memories without their metadata. Full rows are the default.

After OpenCode compacts a conversation, codemem skips the checkpoint summary when searching for memories. When combining the opening prompt with a new request, codemem drops the opener if the full query would exceed 250 characters or contain angle brackets.

**Injection** happens automatically. The plugin builds a query from the current session context (first prompt, latest prompt, project, recently modified files), asks the long-lived local viewer to build the pack, and appends the result to the latest user message via `experimental.chat.messages.transform`. Before sending prompt-derived POST data, it performs a payload-free viewer/profile handshake and rejects redirects. Retryable viewer transport, version, database-target, effective identity/config-target, compression-setting, embedding-setting mismatch, or pre-handshake structured request failures fall back to the existing CLI path; structured request errors become terminal only after compatibility is established. OpenCode waits up to 20 seconds for the Viewer to build the pack before it uses the CLI, because a large store can be slow to read from a cold disk. The profile and ledger requests wait 2 seconds. When a lookup takes longer than one second, OpenCode Desktop and the terminal show "Looking up memories…" next to the prompt until it finishes. The model does not see this message. In Desktop, a feedback card closes when you send the next prompt. Set `CODEMEM_INJECT_HTTP_MAX_TIME_S` to use one timeout for all of them. Prior injected message blocks are replayed byte-for-byte on later turns so provider prompt caches can keep the stable prefix. Set `CODEMEM_INJECT_SURFACE=system` to use the legacy system-prompt surface. Raw-event capture uses a separate queue-first path: Viewer durably accepts the envelope before SQLite ingestion and returns `202`; if Viewer is unavailable, OpenCode saves the exact envelope to a private local spool and retries it over HTTP without launching a per-event CLI process. Bounded database, identity, contract, and connection notices omit target values, paths, payloads, subprocess output, and addresses. Each retrieval and current-request cache reuse is recorded through the viewer-backed local evidence ledger with bounded memory identities, machine-readable reason codes, delivery status, and safe repository-relative working-set paths; retryable ledger transport failures retain the CLI fallback. Repository-contained absolute tool paths are converted to repository-relative `/` paths before retrieval; outside-repository, traversing, blank, and overlong paths are omitted. Prompts, pack text, memory content, and absolute paths are not copied into the ledger, historical message reconstruction creates no new attempts, and recording failures never block injection. After a plugin restart, usable context also remains fail-open when fresh ledger-identity repair fails; fallback bytes are injected without attributing delivery to either the conflicted or failed attempt.

**Private text** wrapped in `<private>` and `</private>` is removed before codemem stores an event or sends it to the observer. The OpenCode, Claude Code, Codex and Pi integrations also remove it before writing an event to a retry spool or saving session hints. A block protects only the message or tool field it is written in. Text stored before upgrading, explicit remember-tool saves, imported prompts and artifacts, and routing identifiers are not covered. See [Keep text out of memory](docs/user-guide.md#keep-text-out-of-memory-with-private) for the rules.

On Windows, the OpenCode plugin starts its CLI probes, plugin commands, startup checks, and viewer auto-start without visible console windows.

Raw-event degradation logs identify the Viewer stage and safe cause without exposing endpoints, paths, payloads, or subprocess output. Temporary failures do not show a user-facing warning when events are successfully spooled. An explicit `409 viewer_identity_mismatch` pauses OpenCode capture delivery for the current plugin runtime, shows one actionable warning, and records a content-free diagnostic in `~/.codemem/plugin.log` even when custom file logging is disabled. New events continue to spool within the existing capacity limit. Align the viewer and OpenCode `CODEMEM_*` settings, then restart both to resume saved events. Persistence failures and capacity exhaustion still show warnings.
OpenCode keeps the first durable serialization when a duplicate event differs only in delivery timestamps or valid runtime-local `cwd`, `project`, and `started_at` context. Later retries reuse those saved bytes and context. Payload, event identity, host generation, and `capture_context` differences still report a conflict, and the saved copy remains unchanged. Keep OpenCode running after a memory-only warning until the event is delivered or saved for retry.

The spool storage API can retain rejected entries outside active delivery while preserving their exact bytes. These entries count toward the same capacity limit. Inspect their metadata with `codemem diagnostics capture list-rejected --json` and `codemem diagnostics capture show-rejected '<receipt>' --json`. Explicit `--raw` includes private event text as an escaped JSON string, limited to 16 MiB.

After inspection, retry one selected receipt against an explicit current target:

```fish
codemem diagnostics capture recover-rejected '<receipt>' --db-path '~/.codemem/mem.sqlite' -y
```

The retained event's original target provenance is unknown. `--db-path` and `-y` confirm delivery to the current database and runtime identity. The command verifies the loopback Viewer profile, database, runtime identity, and advertised ingest size before it sends the retained bytes in one HTTP request. It does not follow redirects or fall back to SQLite. It removes the receipt only after a recognized queued or ingested acknowledgement and an unchanged-file check. Use `--json` for machine-readable output.

OpenCode automatically retains events rejected with a known payload-validation response or a verified oversized-request response. It preserves their saved bytes outside active retries so later healthy events can proceed. Each drain still processes at most 20 entries, so healthy events behind a full rejected batch wait for the next drain. Other failures keep their existing retry behavior. Retained receipts count toward the same spool capacity limit and require explicit operator recovery. If retention fails, automatic queue advancement is not guaranteed.

Recovery coordinates with retention through an ownership-checked lock. A timeout, an unrecognized response, or another ambiguous result retains the receipt because the Viewer may have accepted it. If delivery was acknowledged but cleanup needs inspection, inspect the receipt and recovery status. Do not retry blindly.

The Viewer acknowledges duplicate event IDs without comparing their content. If you suspect different content reused an ID, add `--keep-receipt` to preserve the original receipt after acknowledged delivery. The command reports success with `cleanup: "kept"`. Kept receipts still count toward the spool capacity limit. Without this option, a duplicate acknowledgement can remove the retained receipt.

Native Claude, Codex, and Pi receipts use a separate format: `codemem diagnostics capture list-rejected --format native-hook-v1 --provider claude --json`. Use the same format and provider with `codemem diagnostics capture show-rejected '<receipt>'` or `codemem diagnostics capture recover-rejected '<receipt>'`. Replace `claude` with `codex` or `pi` as needed. Recovery also requires `--db-path` and `-y`, verifies the current Viewer target, and supports `--keep-receipt`. Pi receipts carrying saved extraction cutoffs are kept untouched without a POST. Ambiguous native skip responses also leave receipts intact. Inspection shows retained receipts rather than the active hook backlog, and native hook storage has no entry limit equivalent to OpenCode's spool limit.

Native delivery automatically retains exact invalid-session rejections and verified oversized requests. Confirmed retention preserves the original bytes and allows later queue entries to proceed. Retention failures stop the drain and report that inspection is needed. Claude preserves the local fallback for the boundary event being ingested now. Older queued Claude boundaries can be retained and require explicit recovery, which requests a boundary flush. Pi keeps receipts with saved extraction cutoffs or pending boundary work retryable. A retained receipt has not been accepted by the Viewer. Oversized receipts may become recoverable after the configured target or body limit changes.

When a retry spool write fails, the local plugin log also records a safe failure stage and category (for example, an existing-entry conflict versus a filesystem error) without recording the event ID or content. Conflict diagnostics identify the comparison branch and reason, plus changed field names from a fixed allowlist. Other differences produce only `other=true`. This diagnostic does not change retry behavior; keep OpenCode running if it warns an event remains only in memory.

OpenCode pack and ledger HTTP failures also write structured `inject.transport` diagnostics to `~/.codemem/plugin.log`, even when debug logging is off. They distinguish disabled transport, backoff, profile mismatches, confirmed local deadlines, response failures, and malformed data, with elapsed milliseconds and the selected fallback runner category. Logs omit request content, errors, addresses, paths, identifiers, and tokens; fixed-size counters saturate, and each runtime writes at most one entry per 30 seconds without queuing log writes. Runner selection and fallback behavior are unchanged.

Without explicit runner overrides, OpenCode resolves a verified same-channel CLI once and reuses its Node entrypoint for command fallbacks and Viewer startup. A compatible `codemem` command that cannot be resolved to a direct Node entrypoint, such as a version-manager shim, keeps its existing invocation without npm bootstrap. Only the default npx runner may bootstrap the pinned CLI and embeddings through npm's supported executable PATH; later requests skip npm resolution. File replacement/removal and successful backend updates invalidate the cached command, while failed resolution waits 30 seconds before retrying. Explicit `CODEMEM_RUNNER` or `CODEMEM_RUNNER_FROM` settings retain their existing execution behavior. See [runner reuse details](docs/opencode-retained-recall.md#default-cli-runner-reuse).

OpenCode allows about 1,200 tokens per automatic injection. It reserves five for the `[codemem context]` prefix, leaving 1,195 for the pack. The estimate is `ceil(characters / 4)`, not the provider's tokenizer. Set `CODEMEM_INJECT_TOKEN_BUDGET=800` to keep the previous limit. Unset, zero, negative, and invalid values use the default. A positive override too small to leave pack capacity injects nothing instead of forwarding `0`, which means unlimited to the generic pack CLI.

Automatic message recall has an opt-in retained-context ceiling, off by default. Set `CODEMEM_INJECT_RETAINED_TOKEN_BUDGET` to a positive safe integer such as `8000` to enable it; unset, zero, or invalid values leave it off. Present historical blocks, including reconstructed blocks after restart, stay byte-identical even above a lowered ceiling. Allowance and local measurements count only blocks from the current hook session; foreign-session entries are preserved but do not consume its budget. Only actual message removal releases allowance; a compaction notification does not. The legacy system surface remains per-pack only, and explicit MCP recall is unaffected. See [retained recall lifecycle](docs/opencode-retained-recall.md).

New automatic message blocks omit unchanged memories already retained using renderer-owned IDs, content fingerprints, and spans. Changed facts remain eligible; missing legacy metadata defaults to eligibility rather than guessing from Markdown.

Exact continuation prompts can skip new injection when working context and retrieved facts are unchanged. Retrieval still checks for changed facts; explicit recall and substantive short prompts are not classified as continuations.

Named-topic continuations keep their topic query: `next`, `continue`, and `resume` alone no longer request a broad backlog pack. Automatic topical misses stay empty instead of adding unrelated recent memories or summaries; existing conversation context can stand without a fresh block. Explicit task browsing retains recent-memory fallback; explicit automatic recap may fall back only to the requester's own summary, while manual packs still support recent-memory browsing. See [topical retrieval and limits](docs/opencode-retained-recall.md#topical-retrieval).

Automatic non-task requests reject a semantic-only batch when scoped keyword retrieval finds no support. This deliberately misses useful paraphrases rather than treating nearest neighbors as confidence-qualified matches; manual semantic retrieval, supported hybrid batches, and direct file-reference retrieval remain available. All automatic requests skip timeline neighbor expansion; manual timeline browsing remains supported.

A bare `Continue` also produces no automatic items when ordinary retrieval has no eligible match. This is the result of retrieval without broadening or fallback, not a phrase denylist; an explicit topic query can still retrieve eligible facts under the same access rules.

With local plugin logging enabled, `inject.recall` records new/retained token estimates, duplicate counts, and bounded reason codes without content or identifiers. These measurements describe hook delivery, not provider usage or answer quality. Empty packs inject no headings; their artifact identity still distinguishes changed evaluations in Health. Rejected recall measurements do not trigger CLI fallback or mark a healthy Viewer unavailable. When the Viewer answers that the database is busy, the plugin writes that usage record through the CLI and keeps using the Viewer.

Health's collapsed **Automatic recall (advanced)** panel shows durable local duplicate hit rates, estimated injection tokens avoided, and metadata gaps. It summarizes at most the newest 1,000 eligible OpenCode retrieval attempts from the last 30 days, filtered to currently visible selected memories. Only recorded fresh evaluations enter the hit-rate denominator; old clients and failed recording mean unknown coverage, not zero savings. When host IDs are missing, evaluation identity uses local turn information rather than prompt text alone and resets at each reported session creation. See [measurement definitions and limits](docs/opencode-retained-recall.md#local-measurements).

The profile response advertises a closed compatibility range from
`min_supported_protocol_version` through `protocol_version`. OpenCode accepts
overlapping ranges, including legacy single-version profiles. Database/runtime
identity mismatch falls back locally once without reading or retrying that Viewer.
Validated request, policy, and authorization failures after a compatible handshake fail closed without a CLI child. A delivery receipt rejected specifically as `viewer_contract_unsupported` retries once against the same Viewer without optional measurement fields; other contract failures remain terminal.

**Memories** are typed — `bugfix`, `feature`, `refactor`, `change`, `discovery`, `decision`, `exploration` — with structured fields like `facts`, `concepts`, `files_read`, and `files_modified` that improve retrieval relevance. Low-signal events are filtered at multiple layers before persistence.

For architecture details, see [docs/architecture.md](docs/architecture.md). Release history lives in [CHANGELOG.md](CHANGELOG.md).

## CLI

Common starting points:

```text
codemem status
codemem memory list
codemem memory search "project decisions"
codemem service start
codemem update check
```

See the [command reference](docs/cli-reference.md) for command groups, memory management, sync diagnostics, and adapter plumbing.

Run `codemem --help` for the human-facing command list. Adapter plumbing commands (`claude-hook-*`, `codex-hook-*`, `pi-hook-*`, `enqueue-raw-event`, and `prompt-pack-ledger`) remain executable for packaged-plugin and stale-client compatibility but are hidden from help and shell completion. Root-level compatibility aliases and installed-integration commands remain hidden. Use `codemem memory export` and `codemem memory import` for transfers.

The local service runs the viewer, sync, raw-event ingestion, and maintenance. Use
`codemem status` to answer whether the local database, viewer, sync, maintenance,
semantic index, raw-event ingestion, and observer need attention. It is observational:
it does not create a missing database, repair state, inspect credentials, or contact
peers, coordinators, registries, or non-loopback hosts. Use `codemem status --json`
for the stable machine-readable report. `codemem service status` returns the same
report. `codemem memory stats` remains the inventory and usage command. `service status`
replaces `sync status` for operational health. Use `sync peers` for peer health and
per-scope received/pending work, `sync attempts` for recent passes, and `sync doctor`
for configuration diagnostics. Use `maintenance status` for background jobs and
`diagnostics capture status` for the ingestion backlog.

`codemem update check` is read-only: it derives `alpha`, `beta`, `rc`, or `latest` from the
installed version and reports the latest validated release on that same channel with
installation-specific guidance. If you're on a prerelease and a newer stable version is out, it tells
you how to switch to it. Results are cached for six hours;
pass `--refresh` to force a registry request or `--json` for one channel-aware status object.
The Viewer Health page reads the same status from `/api/update-status`. The OpenCode plugin
checks it after startup and shows at most one best-effort notification for each newly discovered
same-channel release. `notify` is the default. `codemem update install` performs the explicit, fail-closed
installation for proven npm-global, pnpm-global, and mise-managed CLIs. pnpm-global detection uses
canonical virtual-store evidence only, so the installer re-proves root and active-package ownership
with bounded neutral-directory pnpm queries before installing exact paired packages from the public npm registry;
it verifies both package state and the exact pnpm-bin launcher and never approves package builds.
Mise updates require matching active and
global machine-readable source records under the user's home directory plus matching install-path
evidence. A recognized user-level `~/.config/mise.toml` source may instead migrate when the bounded
global query succeeds with an empty result. Updates pin public default and `@codemem` npm registries, run
`mise use -g npm:codemem@<exact-version>` without a shell to write the exact release into the primary
global config, and verify with
an exact target in the post-update global `version` or `requested_version`, followed by
`mise exec -- codemem version` outside the invoking project. Linux also sets
`ONNXRUNTIME_NODE_INSTALL=skip`. Bare
`codemem update` remains non-mutating. Explicit plugin
`auto` policy may run a paired, version-pinned public-registry install of `codemem` and
`@codemem/embeddings` only
after the CLI reports a fresh, validated same-channel npm release observed for at least 24 hours
and an installation whose npm-global origin can be proven. Mise is never eligible for background
auto-update because changing its global tool configuration requires a direct user command. pnpm-global
is also never eligible for plugin background auto-install; use the direct `codemem update install`
command. Pinned, cross-channel, unsupported-channel,
downgrade, repository-development, stale, Docker, and unknown installs refuse execution. Set
`CODEMEM_BACKEND_UPDATE_POLICY=off` to disable release checks.
On Linux, plugin-owned auto-updates preserve the OpenCode environment and set
`ONNXRUNTIME_NODE_INSTALL=skip` for the install to avoid the unused GPU-provider download.
Docker guidance is always rebuild-and-restart guidance, never an in-container update.

Use `codemem memory context <task>` to print self-contained memory text for a task.
Add `--json` when a script needs the structured pack response and its metrics. For
token-constrained prompts, `--compact` renders an index plus top details.
Near-related compression is controlled by `--compression-mode off|compact|ids` (or
`CODEMEM_PACK_COMPRESSION`); MCP `memory_pack` exposes the same setting as
`compression_mode`. Use `ids` only when the agent can follow up with
`memory_get_observations`. `memory pack` remains a hidden compatibility entrypoint
for installed integrations and Pi callers.

### Distill recurring lessons

`codemem memory distill` finds repeated discoveries and decisions that may be worth promoting into project or user context.

```text
codemem memory distill --explain               # ranked candidates + evidence
codemem memory distill --all-projects --json   # machine-readable
codemem memory distill --no-judge              # skip the observer-model worthiness judgment
codemem memory distill --draft                 # draft an AGENTS.md rule for the top candidate and show a diff
codemem memory distill --draft --apply         # write it after confirmation
```

Candidate mining is deterministic, and by default an observer-model worthiness pass then drops clusters of recurring routine activity (release/CI status, review passes with no findings, context lookups) that recurrence scoring cannot distinguish from real lessons. Without a configured observer model the command falls back to unjudged output with a warning; `--no-judge` opts out entirely. `--draft` uses your configured observer model to turn the top candidate into a single `AGENTS.md` rule and renders a unified diff; nothing is written. `--apply` writes that rule into a codemem-managed `## Distilled lessons` block (delimited by `<!-- codemem:distilled:begin/end -->` markers, so all distilled edits stay in one place) after prompting for confirmation.

## MCP tools

To give the LLM direct access to memory tools (search, timeline, pack, distill candidates, remember, forget):

```text
codemem setup --opencode-only
```

This updates your OpenCode config to install the plugin and register the MCP server. Restart OpenCode to activate.

Pi registers the same memory tools natively by default and does not need MCP. See [Pi extension](docs/plugin-reference.md#pi-extension).

`memory_forget` marks a memory inactive in the selected database. The record and its text stay in the database, and earlier copies may still be readable on other devices.

By default OpenCode starts one `codemem mcp` process for each project directory. OpenCode 2.2.6 and later can share one process across projects (`pool: true`) when the server runs as `codemem mcp --caller-context required` and every project loads the codemem plugin, which tells the server which project each call came from. This is opt-in: run `codemem setup --opencode-only --opencode-mcp pooled` to write the shared entry, and the same command with `--opencode-mcp stdio` (the default) to go back. See [Shared MCP server](docs/plugin-reference.md#shared-mcp-server-on-opencode-2-opt-in) for the entry and its limits.

The standalone `codemem-mcp-ts` binary runs the same stdio server used by `codemem mcp`. Viewer autostart is on by default for both invocation paths; set `CODEMEM_VIEWER=0` or `CODEMEM_VIEWER_AUTO=0` to disable. MCP autostart and the `serve start`/`stop`/`restart` lifecycle identify a running viewer through `GET /api/health` (service discriminator `codemem-viewer`), with one bounded `GET /api/stats` compatibility probe when an older viewer returns `404`.

For local HTTP transport testing, run `codemem mcp http`. It listens on `127.0.0.1:38889` by default and exposes Streamable HTTP at `POST /mcp`; use `--host`, `--port`, and `--db-path` to override those values. OAuth discovery metadata and Dynamic Client Registration are available at `/.well-known/oauth-authorization-server`, `/.well-known/oauth-protected-resource/mcp`, and `/register`; set `--public-url` or `CODEMEM_MCP_HTTP_PUBLIC_URL` to the externally reachable `/mcp` URL so advertised endpoints use the public origin. `/authorize` redirects through a configured upstream OIDC provider before issuing public-client authorization codes, `/token` supports PKCE S256 exchange, and `/oauth/revoke` revokes access tokens. When a public URL or OIDC configuration is present, `POST /mcp` requires a valid bearer token; local-only HTTP mode remains unauthenticated for development and still applies loopback Host/Origin checks. Non-loopback binds are rejected unless you explicitly pass `--unsafe-public` or set `CODEMEM_MCP_HTTP_UNSAFE_PUBLIC=1`.

## Configuration

Config resolution precedence for runtime commands is:

1. explicit `CODEMEM_CONFIG`
2. workspace-scoped config derived from `CODEMEM_RUNTIME_ROOT` or `CODEMEM_WORKSPACE_ID`
3. legacy global config at `~/.config/codemem/config.json{c}`

Environment variables still override file values once a config file has been selected.

Claude `Read` hooks look up file context through the local Viewer after checking the file path and size. Healthy and empty HTTP results start no CLI child; unavailable transport uses a capability-checked CLI or an exact plugin-version-pinned fallback within one deadline. See [Claude integration](docs/plugin-reference.md#claude-marketplace-install) for delivery tracking and timeout details.

Pi prompt recall, file context, and the native tool surface are documented in [Pi extension](docs/plugin-reference.md#pi-extension).

Codemem config mutations use a same-directory lock and atomic replacement. Concurrent Codemem writers fail with a retryable conflict instead of silently losing an update; malformed or unreadable existing config is left unchanged. External editors do not participate in the lock, so Codemem checks that the file has not changed again immediately before replacement. Existing mode, owner, and group metadata is retained on POSIX systems. Atomic replacement also retains ACLs and extended attributes on macOS and on GNU/Linux systems whose `/bin/cp` supports explicit metadata preservation; a metadata-copy failure on those systems aborts the save before rename. Windows, non-GNU Linux, and other platforms retain the existing mode behavior, but Node does not provide a portable API for preserving their extended ACL metadata.

Common overrides:

| Variable | Purpose |
|----------|---------|
| `CODEMEM_DB` | SQLite database path |
| `CODEMEM_INJECT_CONTEXT` | `0` to disable automatic context injection |
| `CODEMEM_INJECT_SURFACE` | `message` (default) to inject near the latest OpenCode user message; `system` for the legacy OpenCode system-prompt surface |
| `CODEMEM_INJECT_TOKEN_BUDGET` | Positive approximate token cap for OpenCode's complete injected context (default `1200`); unset, zero, negative, and invalid values use the default |
| `CODEMEM_INJECT_LOG_COUNTS` | Set `1`, `true` or `yes` to log [message recall counts](docs/opencode-retained-recall.md#budget-policy) locally without enabling general OpenCode plugin logging. Off by default. |
| `CODEMEM_VIEWER_HOST`, `CODEMEM_VIEWER_PORT` | Host/port the plugin-managed viewer should start, probe, and restart |
| `CODEMEM_VIEWER_AUTO` | `0` to disable auto-starting the viewer |
| `CODEMEM_MCP_CALLER_CONTEXT` | `required` makes `codemem mcp` take each call's directory from an argument the host plugin adds, for a server shared by several project directories; calls without it fail. Default `process`. Same as `codemem mcp --caller-context`; see [plugin reference](docs/plugin-reference.md#shared-mcp-server-on-opencode-2-opt-in) |
| `CODEMEM_OPENCODE_NATIVE_TOOLS` | Experimental: `1` to have the OpenCode plugin register the codemem memory tools itself instead of relying on the MCP server (skipped while a `codemem` MCP server is configured); see [plugin reference](docs/plugin-reference.md#built-in-memory-tools-experimental-opt-in) |
| `CODEMEM_MCP_HTTP_HOST`, `CODEMEM_MCP_HTTP_PORT` | Host/port for `codemem mcp http` |
| `CODEMEM_MCP_HTTP_PUBLIC_URL` | Public `/mcp` URL advertised in MCP OAuth metadata |
| `CODEMEM_MCP_OIDC_ISSUER_URL`, `CODEMEM_MCP_OIDC_CLIENT_ID`, `CODEMEM_MCP_OIDC_CLIENT_SECRET` | Upstream OIDC provider used before MCP OAuth code issuance |
| `CODEMEM_MCP_OAUTH_ALLOWED_SUBJECT`, `CODEMEM_MCP_OAUTH_ALLOWED_EMAIL` | Single-user allowlist for upstream OIDC identity; at least one is required when OIDC is configured |
| `CODEMEM_MCP_HTTP_UNSAFE_PUBLIC` | `1`, `true`, or `yes` to allow non-loopback MCP HTTP binds |

Viewer note:

- The plugin manages one explicit viewer target per runtime. If you run multiple viewers, give each one its own DB/runtime folder instead of sharing `viewer.pid` state next to the same SQLite file.
- Every OpenCode plugin instance with viewer auto-start enabled monitors viewer liveness through `GET /api/health` and runs `codemem serve start` after repeated failures. Deleting a session no longer stops the viewer unless `CODEMEM_VIEWER_AUTO_STOP=1`. When an older viewer returns `404`, the plugin makes one compatibility probe to the legacy raw-event status endpoint; raw-event ingest preflight remains separate and is bounded by a 5-second timeout.
- **Sync all devices** in **Devices** shows persistent device-sync status in the header while its request is pending, including when you change tabs. Only Sync all devices is disabled. The result stays until dismissed or replaced by another manual sync; reloading the page clears this client-side status. If the response cannot be confirmed, check device sync status before retrying.

The viewer includes a grouped Settings modal (`Connection`, `Processing`, `Device Sync`) with shell-agnostic labels and an advanced-controls toggle for technical fields.
- Settings show effective values (configured or default) and only persist changed fields on save.
- The viewer HTTP service is intended for localhost-only use. It does not currently provide a general-purpose auth/session layer for safe public exposure.

Observer runtime/auth:

- Explicit runtime options: `api_key`, `opencode_v2` (OpenCode account), `claude_sidecar`, and `codex_sidecar`. API-key mode excludes cached subscription sign-ins and requires a configured API credential, including for custom endpoints. OpenCode-account mode uses the running local service for every source and never falls back to a direct API key. Missing credentials or an unavailable service produce a visible observer error.
- Legacy `api_http` and omitted runtime settings retain their existing rules until you select an explicit connection. Newly captured OpenCode 2 events with implicit credentials use the local service; older unmarked events and explicit credentials keep their prior route. Unrelated Settings edits do not migrate your connection. A stream crossing host generations is flushed in separate batches.
- V2 uses the selected provider and exact simple/rich model with OpenCode's active connection. It never silently switches providers or models or falls back to a paid direct API key. Account billing follows the connection selected in OpenCode (subscription or API). Settings may suggest models from the OpenCode V2 catalog; these suggestions do not guarantee access through the selected connection. If OpenCode briefly rejects that exact model before generation while its location plugins start, codemem retries for up to about eight seconds of backoff; other errors are not retried, and a model that remains unavailable fails visibly.
- OpenCode stateless generation has no provider-enforced output-token setting, separate system role, or provider token usage in its response. Local time and response-size guards are not token caps. Users who require provider-enforced output caps should select `api_key`; this may incur API charges. Codex/Claude sidecars and the legacy OpenCode OAuth Codex path likewise do not enforce a provider-side cap. Historical auth recovery continues through its configured observer rather than silently migrating to OpenCode.
- The built-in OpenAI tier defaults are GPT-6 Luna for simple batches and GPT-6.1 Terra for rich batches; explicit model choices take precedence. The recommended efforts are `medium` for rich batches and `low` or `medium` for simple ones; see [Recommended observer models and effort](docs/user-guide.md#recommended-observer-models-and-effort). Without tier routing, OpenAI direct API modes use `gpt-6-luna` unless you set `observer_model`. Settings shows backend model defaults as placeholders rather than saving those defaults as explicit choices.
- Anthropic direct API calls accept Anthropic model IDs/aliases. codemem maps the common Claude shorthand `claude-4.5-haiku` to Anthropic's direct API alias `claude-haiku-4-5`; you can also set a pinned snapshot like `claude-haiku-4-5-20251001` explicitly.
- `claude_sidecar` defaults to `claude-4.5-haiku`; if the selected `observer_model` is unsupported by Claude CLI, codemem retries once with Claude's CLI default model.
- `codex_sidecar` uses the local Codex CLI's authentication and defaults to `gpt-6-luna` unless `observer_model` is set. With tier routing enabled and no explicit base or tier model, simple batches use `gpt-6-luna` and rich batches use `gpt-6.1-terra`. Explicit model choices are preserved. See [observer auth modes](docs/plugin-reference.md#observer-auth-modes) for configuration and automatic selection rules.
- `claude_sidecar` command is configurable with `claude_command` (`CODEMEM_CLAUDE_COMMAND`) as a JSON argv array.
  - Config file example: `"claude_command": ["wrapper", "claude", "--"]`
  - Env var example: `CODEMEM_CLAUDE_COMMAND='["wrapper","claude","--"]'`
- Auth sources: `auto`, `env`, `file`, `command`, `none`.
- `observer_auth_command` must be a JSON string array (argv), not a space-separated string.
  - Config file example: `"observer_auth_command": ["iap-auth", "--audience", "example"]`
  - Env var example: `CODEMEM_OBSERVER_AUTH_COMMAND='["iap-auth","--audience","example"]'`
- Header templates support `${auth.token}`, `${auth.type}`, and `${auth.source}` (for example `Authorization: Bearer ${auth.token}`).
- Queue cadence is configurable with `raw_events_sweeper_interval_s` (seconds) in Settings/config.

## Export and import

Share project knowledge with teammates or back up memories across machines.

```text
# Export current project
codemem memory export project.json

# Import on another machine (idempotent, safe to re-run)
codemem memory import project.json --remap-project ~/workspace/myproject
```

See `codemem memory export --help` and `codemem memory import --help` for full options. Installed integrations may retain hidden compatibility entrypoints.

## Sharing and devices

Share selected project memories with a teammate, or use the same Project-first model to understand your own devices. The viewer's normal workflow is **Projects → Sharing → Devices → Health**; open **Sharing → Teams** to manage ongoing Team membership and inherited Project access. Sync internals live under **Advanced**.

The **My Account** card at the top of **Sharing** shows the local Identity, device, coordinator, and any verified Google account link. See [Link a Google account](docs/user-guide.md#link-a-google-account) for requirements and recovery steps.

See the [sharing guide](docs/sharing-guide.md) for a short walkthrough of Projects, Teams, Identities, devices, and when advanced Spaces matter.

### Share projects with a teammate

For ongoing collaboration:

1. Assign exact Projects to a **Team**.
2. Invite people to join it.

Team onboarding links Identities and devices. The invitation does not assign Projects to the Team, but a new member inherits every current and future Project assigned to it. Review the Team's Projects before sending or accepting the invitation. **Share exact Projects**, described below, invites one Identity to specific Projects without adding them to the Team.

For a legacy Team that needs setup, finish the reviewed setup on any upgraded device. The first valid finish becomes the Team's shared result; other upgraded devices apply it locally and stop showing that setup task. To finish setup, the device must list the Team's coordinator group in `sync_coordinator_groups`; scope-backed discovery can show a Team for review but cannot complete its setup. If a completed Team keeps asking for setup on one device, `codemem coordinator schema diagnose-team` dry-runs the completion there and names the failing check. See [Set up an existing Team](docs/user-guide.md#set-up-an-existing-team) for recovery and compatibility details.

**Share exact Projects** invitations are paused: nobody can create, accept or finish one. Projects you already share this way keep syncing. See [Share exact Projects](docs/user-guide.md#share-exact-projects) for the reason and for what to upgrade. When they aren't paused, choose **Sharing → Invitations → Share specific projects**. Team sharing must already be configured.

1. Choose or enter the teammate's **Identity display name**.
2. Select the exact projects to share and review each existing-memory count.
3. Confirm that existing memories **and future activity** from those projects will share, then send the one expiring invite.
4. The recipient reviews and accepts the invitation, then confirms their Identity and device display names. Codemem establishes trust and Project access, then starts the first sync.

Only the reviewed canonical projects are shared—similarly named or sibling projects are not included. A memory marked **Only me** stays local even when its project is shared, and so does a memory brought in with `codemem memory import` that doesn't name the device that wrote it; the review says how many such memories stay behind. Removing access stops future sharing; memories already copied to another device may remain there. Copies of imported memories without a known author that earlier versions shared may remain on recipients' devices.

### Add, disable, or restore devices

When an Identity adds another device, codemem shows the exact Projects it will inherit from direct shares and Team policies. Existing exclusions stay excluded. Review that list before sending the add-device invitation; acceptance links the new device to the same Identity without widening Project access.

Disabling a device's enrollment for one coordinator group revokes future delivery only for that group's Projects. The global identity device stays active in **Devices** and can retain access through other groups. In **Advanced → Team administration**, re-enable that group enrollment; the next owner reconciliation pass then restores only the Projects currently authorized through direct shares and Team policies for that group. An offline device simply waits: it keeps its access and catches up when it reconnects. A separate global identity-device revocation removes the device from the active **Devices** list. Neither action remotely erases copied memories.

### Check devices and health

**Devices** shows each device's **Owning Identity**, whether it is available, and the Projects it receives:

- **Direct** — the Project was shared with that Identity.
- **Team** — the Identity receives the Project through a Team policy.
- **Waiting** — acceptance, setup, or delivery is waiting; an offline device resumes on reconnect.
- **Needs attention** — setup reached a terminal failure; use the displayed retry action.

For a paired peer, the Sync column separately shows sync health, last sync, and operations received/sent in the past 24 hours (not bytes). Use **Sync this device** in that peer's action menu to run one targeted pass; local or unpaired devices do not offer that action. If peer status cannot refresh, counts are hidden rather than presented as current.

**Presence unavailable** means there is no current presence evidence, including when a coordinator announcement has expired; it does not mean the machine is powered off. A live paired connection or this viewer's local device is shown as **Available**, while an explicitly offline peer remains **Offline**. Devices without a known name appear as **Unnamed device**. Rename a configured device from its action menu; Advanced Sync retains deeper peer diagnostics.

Older coordinator and migration records may contain generated labels such as **Enrolled device** or **Peer device**. For those source-tagged records, Devices prefers a name from current inventory evidence. Historical records did not track whether those exact labels were generated or entered by a person, so that distinction cannot always be recovered. This display fallback does not rename stored devices. If inventory refresh fails, cached aliases cannot supply fresh peer status, versions, or rename actions; direct device-ID matches still work.

The viewer retains its canonical local device identity during inventory outages; aliases do not inherit **This device** status. Among validated peer aliases, Devices prefers a nonempty runtime version with the newest valid observation timestamp. Equal or missing timestamps prefer the direct device ID, then aliases sorted by ID; an undated version does not imply a fresh observation.

If the entire Devices refresh fails, the viewer keeps the previous snapshot and its alias evidence while disabling Identity changes. A snapshot that already had unavailable inventory keeps alias joins disabled until inventory refresh succeeds.

Use **Health** for the current status. Globally revoked identity devices are omitted from the active Devices list. A device disabled only for one coordinator group remains listed; use **Advanced → Team administration** to review or re-enable that group enrollment. Removing access prevents future delivery, but cannot erase a copy already delivered to another device.

### Advanced and compatibility

Pair devices from **Devices**. Actor assignment, Spaces, grants, and coordinator administration remain available in **Advanced** for existing integrations and diagnostics. They are not required for normal teammate sharing. Existing `#sync` and `#sync/diagnostics` links remain supported as Advanced compatibility routes. See [the user guide](docs/user-guide.md#advanced-operator-and-compatibility-guidance).

#### Managed memory access and signing keys

Plugin-injected context from coordinator-managed Projects requires retained version-1 scope authorization proof that matches the runtime's current signing key and current membership. An active membership row alone is insufficient; device or Identity labels and a memory's recorded author cannot substitute for that proof. Unknown scope authority types deny access rather than inheriting local/manual/invite behavior.

If managed context disappears after changing a runtime or key location, restore the original enrolled device's signing keys and use the same `CODEMEM_KEYS_DIR` and `CODEMEM_SYNC_KEY_STORE` settings across the plugin, MCP server, CLI, and viewer. The default key directory is `~/.config/codemem/keys`; file-backed runtimes need the original matching key pair there or in the configured directory, while keychain-backed runtimes need access to the original device's keychain entry. Restart affected processes after restoring their settings; do not generate a replacement key or edit membership rows to bypass denial.

If retained proof is missing, reconnect to the configured coordinator and let the normal sync daemon refresh scope authorization with those same keys and the original enrollment. A valid retained proof still works offline while the key, scope, membership, and policy remain authorized; an outage does not create proof or repair a key mismatch. Built-in local/default and shared-review visibility remains unchanged.

#### Optional coordinator account linking

Coordinator account linking is optional. On an active enrolled device whose current Identity matches coordinator eligibility, choose **Link Google account**, complete Google sign-in, and return to the Viewer. This client flow needs no administrator credential or command, and it changes no keys, enrollment, grants, history, or other device access. Local memory and direct sync remain usable without Google.

Operators can separately preview legacy ownership or enrollment cases; `--json` is always preview-only:

```text
codemem coordinator owner review team-alpha --coordinator "https://coord.example.com" --json
```

The review reads the existing local device database and current Identity without running maintenance, changing configuration or credentials, rotating keys, adopting an Identity, moving memories, or changing grants. Interactive review defaults to **No**; only an operator confirmation records ownership evidence, without changing device assignments or access. It requires the configured coordinator-admin credential.

After confirmed review, operators can separately run `codemem coordinator group grant-identity <attestation-id>` with the stored `controller-v1:` reference. It uses only the configured coordinator and existing admin credential; it accepts no Identity/group override. Interactive confirmation defaults to **No**; `--json` and noninteractive calls show only a local preview and send no request. This grants transport enrollment eligibility, not Team/Project access, and does not run Google sign-in or alter the local profile. See the [operator grant workflow](docs/user-guide.md#optional-coordinator-account-linking).

`codemem coordinator owner qualify <attestation-id>` previews a separate linked-account device-enrollment permission on the configured Worker with browser authentication and owner enrollment enabled. It requires a genuine operator review, the existing private admin credential, and complete current schemas, including migrations 0035 and 0036. Default/unconfigured Workers and local coordinator serving do not support issuance. Unlike the grant command, its preview contacts the configured coordinator; `--json` and noninteractive use never issue a qualification. The owner consumer accepts qualified links with an independently eligible transport-group grant; bare claims remain denied. No live configuration, migration, deployment or verified live two-device journey is included. See the [qualification contract](docs/contracts/coordinator-identity-group-grants.md#owner-qualification-api).

`codemem coordinator device revoke <group> <device>` previews coordinator-wide device-ID **and** canonical-key revocation over the network. The group supplies evidence only: confirmation revokes that device ID with any key, and that key under any device ID, across **all groups**. Another device continues only if both its ID and key differ. Confirmation defaults to **No**; JSON and noninteractive calls never commit, and there is no `--yes`. It reads credentials only from saved operator configuration, not environment overrides. Configured operator-context runtimes support these endpoints; legacy/unconfigured Workers and default `coordinator serve` do not. The CLI cannot activate server routes. See [operator device revocation](docs/user-guide.md#operator-device-revocation).

`codemem coordinator project set <project> <space>` files a Project into a Space for the whole group, and `codemem coordinator project delete <project>` deletes that record; `codemem coordinator project list` shows the records, and `codemem coordinator project review` lists the Projects whose memories are split across Spaces. Both changes first preview which devices, people and Teams start or stop receiving the Project's memories, with counts, then ask for confirmation. `--yes` skips the confirmation unless the evidence is incomplete. `set` writes nothing if the recipients changed after the preview or can't be confirmed. See [Choose a Project's Space](docs/cli-reference.md#choose-a-projects-space).

Ambiguous ownership stops the review; ownership records disappearing or changing during confirmation require a fresh preview. The interactive link command resolves the current configuration or environment Identity and readiness automatically. See [coordinator-backed discovery](docs/coordinator-discovery.md#optional-account-linking).

Keep any `CODEMEM_SYNC_COORDINATOR_URL` or `CODEMEM_KEYS_DIR` setting unchanged when selecting existing configuration or keys. If linking returns `auth_link_review_required`, check the current Identity and coordinator status again. If it still cannot link, ask the coordinator operator; do not run an administrator command or use administrator credentials as a client workaround.

A review conflict, revocation, or stopped review needs coordinator-operator help. A rejected link does not replace an existing link; do not create another Identity, key, or credential to work around it.

An account-link conflict may involve the Google account or the coordinator Identity, including a revoked binding. If the account already belongs to the intended Identity, sign in at the configured coordinator's `/auth/sign-in`; otherwise, ask the operator. Replacing or removing account links is not supported by these commands.

#### Optional coordinator owner enrollment

The maintained `codemem coordinator owner enroll` flow is for an operator-enabled coordinator owner enrollment. It does not configure Google or deploy a coordinator; see [Cloudflare coordinator deployment](docs/cloudflare-coordinator-deployment.md) for the operator setup.

This enrollment flow currently requires POSIX private-file checks. Windows enrollment stops before changing the profile because Windows ACL verification is not implemented; do not copy signing keys to work around this limitation.

Stop this profile's capture plugin, viewer, and sync daemon before preparing, and keep them stopped until the command reports `Verified coordinator Identity`:

```text
codemem coordinator owner enroll team-alpha --prepare --coordinator "https://coord.example.com"
```

The review shows the current Identity, device, key, and memory-author counts. Existing keys, history, and authorship stay unchanged. The command does not create Team or Project grants, merge Identities, populate existing Identity devices or access authorities, or transfer legacy ownership. Bootstrap state is populated only after immutable creation proof. A conflict, legacy enrollment, or already-enrolled key stops the review for operator help.

Preparation writes a private `capability-request.json` that includes the browser-start code. Submit that file unchanged through the operator's private process; never paste its contents into chat. After admission, resume with the review digest and capability using the same coordinator, configuration, database, and key selections:

```text
codemem coordinator owner enroll team-alpha --resume --review-digest '<review-digest>' --capability '<operator-provided-capability>' --coordinator "https://coord.example.com"
```

After an ambiguous failure with a retained final request, retry that exact request unchanged. If a start succeeded but no final request was saved, retain the old state and prepare a new attempt in a new `--state-dir`; do not delete or replace the earlier state. Google confirmation and a two-device workflow have not been verified live.

Account admission is a separate, explicit opt-in on coordinators that serve the authenticated `/auth/owner/admit` page. After the same preparation and local review, use this instead of `--capability`:

```text
codemem coordinator owner enroll team-alpha --resume --account-admission --review-digest '<review-digest>' --coordinator "https://coord.example.com"
```

Open the displayed fixed HTTPS link manually while signed in to the intended account, upload the unchanged private `capability-request.json`, and compare the displayed local fingerprint. Keep the command running and capture stopped until `Verified coordinator Identity` appears. The client sends no initial operator start request and needs no operator capability; never combine the two admission modes. Preparation still supports `--json`; resume requires an interactive terminal.

This mode requires an active, review-backed account link (`controller_attestation`) and existing eligible Identity group grants. An ordinary `device_claim` login is not sufficient until a one-time reviewed authority upgrade is available. Account admission creates no new grants or device-claim authority, and this client flag alone does not enable the server page. A retained final request needs no current capability or browser; a retained receipt supports offline config-only adoption. All local review, key, capture and lock checks still apply.

### Device pairing and compatibility

For a same-person device or compatibility workflow, open **Devices**, choose **Pair a device**, and copy the displayed command. Run it on the device you want to connect, copy that device's payload, then paste and review the payload back in **Devices**.

The equivalent CLI-only flow remains available:

```text
codemem sync enable        # generate device keys
codemem sync pair          # generate pairing payload
codemem service start      # start it; use service stop/restart for lifecycle management
codemem sync once          # run one immediate sync pass
```

Legacy pairing and legacy coordinator invitations do not grant project access by themselves. For advanced access details, compatibility, and recovery, see [the user guide](docs/user-guide.md).

For cross-network setups where peer addresses change frequently or mDNS does not cross VPN/network boundaries, codemem also supports optional coordinator-backed discovery with a self-hosted coordinator. The preferred deployment path is the built-in `codemem coordinator` service; see [docs/coordinator-discovery.md](docs/coordinator-discovery.md).

Update codemem on both devices before syncing. Direct sync and relay sync both require an encrypted Noise connection. For direct sync, use the other device's `http://` address. codemem upgrades the connection before sending memories. The old `sync_allow_legacy_plaintext` setting no longer enables plaintext or HTTPS peer sync. See [Encrypted direct sync](docs/direct-sync-encryption.md).

When a coordinator's operator turns on relay, the local service also syncs with a peer through that coordinator's relay when direct sync fails and the two devices share a coordinator-managed Project. Relay is live only and end-to-end encrypted: both devices must be online, and the relay stores nothing and grants no access. Each device pins the relay key per coordinator group and pauses relay for a group when the key changes. `codemem sync relay-keys` lists the pins, and `codemem sync approve-relay-key <group> --key <candidate>` approves a change. Set `sync_relay_enabled` to `false` to turn relay off, then run `codemem service restart`, because the service reads the setting at startup. See [Relay](docs/relay.md) for status messages, privacy limits, and operator switches.

## Semantic recall

Embeddings are stored in sqlite-vec and written automatically when memories are
created. File-backed stores run semantic ranking in one local worker, so the
calling process can continue serving other work while ranking is in progress.
Keyword retrieval remains available when semantic evidence is unavailable.

Opening an existing file-backed database with embeddings enabled upgrades its
vector layout automatically before requests begin. Close other codemem writers,
then reopen the database. The one-time copy can take time and needs temporary
disk space roughly comparable to the vector tables. Upgrade failure leaves the
older layout intact; if the database is busy, close the other writers and try
again. After upgrade, update every writer before using the database: older
runtimes cannot use semantic features with the new layout, and downgrade is not
automatic.

Set `CODEMEM_EMBEDDING_DISABLED=1` to keep keyword-only access. This skips the
upgrade and semantic retrieval. A custom `CODEMEM_EMBEDDING_MODEL` requires
`CODEMEM_EMBEDDING_REVISION`; mutable branches and tags resolve to their
canonical commit before vectors are labeled. Set `CODEMEM_EMBEDDING_OFFLINE=1`
with an explicit 40-character commit to load only cached model files without a
Hub request. Model files download to `~/.codemem/models`; set
`CODEMEM_EMBEDDING_CACHE_DIR` to use another writable directory. Changing the
model or revision rebuilds vectors in the background;
semantic retrieval can fall back to keyword results while vectors are repaired.
Use keyword-only mode if sqlite-vec cannot load.

## Alternative install methods

<details>
<summary>Local development, npx, git install</summary>

### Local development

```text
pnpm install
pnpm build
pnpm run codemem --help
```

### Via npx (no install)

```text
npx -y codemem memory stats
```

### Plugin for development

On OpenCode 1, temporarily remove the configured npm plugin, then start OpenCode inside the codemem
repo directory to auto-load the V1 plugin source from `.opencode/plugins/`; restore the npm entry
after testing. On OpenCode 2, that repository wrapper is a no-op: keep the configured npm plugin
for normal use, or follow the source-checkout steps above to load `packages/opencode-plugin`
explicitly while testing unpublished changes.

Contributor-only lint feedback covers Biome-included source files, including UI loopback tests, Playwright configs, visual tests, and visual scripts. See [Contributing](CONTRIBUTING.md#repository-lint-feedback) and the [plugin reference](docs/plugin-reference.md#repository-only-lint-feedback) for source-plugin testing. Installing codemem does not enable checkout tooling.

The repository lint ratchet matches include globs without regex backtracking, so repeated wildcards cannot trigger exponential matching work.

For method-based warning identities inside named, zero-argument `create*Command(): Command` function declarations, the matcher includes the factory name so unrelated handlers do not share one identity.

</details>

## Documentation

- [Documentation index](docs/README.md) — user guides, maintained contracts, operations, and design history
- [Architecture](docs/architecture.md) — data flow, retrieval, observer pipeline, design tradeoffs
- [Coordinator-backed discovery](docs/coordinator-discovery.md) — self-hosted cross-network peer discovery
- [User guide](docs/user-guide.md) — Projects, Sharing, Devices, Health, and Advanced operations
  - [Review and accept Team and device invitations](docs/user-guide.md#review-and-accept-recipient-invitations)
- [Coordinator deployment](docs/coordinator-deployment.md) — advanced operator deployment and discovery
  - [Apply Cloudflare D1 migrations 0045 to 0047](docs/cloudflare-coordinator-deployment.md#auth-schema-stages-0045-to-0047)
  - [Upgrade the auth schema on older SQLite coordinators](docs/contracts/coordinator-auth-protocol.md#operator-cutover)
- [Coordinator E2E runbook](docs/coordinator-e2e-runbook.md) — advanced coordinator validation
- [Plugin reference](docs/plugin-reference.md) — plugin behavior, env vars, stream reliability
- [Rename migration guide](docs/rename-migration.md) — this repository's former `opencode-mem` name; not an importer for `tickernelz/opencode-mem`
- [Contributing](CONTRIBUTING.md) — development setup, tests, linting, releases
