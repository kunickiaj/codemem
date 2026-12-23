# OpenCode 2 contract

OpenCode 2.6.4 provides the hook separation Codemem uses for safe recall
correlation. Automatic recall runs only through `session.context` and requires a
non-empty, non-whitespace latest user-message ID. The installed schema permits
missing IDs, so missing or blank identities skip safely rather than inferring
identity.

## Pinned test host

The executable contract uses matching exact versions; moving tags and semver
ranges are intentionally unsupported.

- `@opencode/cli@2.6.4`
- `@opencode/client@2.6.4`
- `@opencode/plugin@2.6.4`
- CLI identity: `opencode v2.6.4`

All three packages are stable, published releases. Codemem still labels its own
OpenCode 2 integration beta; see the
[adapter support matrix](architecture.md#adapter-support-matrix-and-rollout).

`pnpm --filter @codemem/opencode-plugin test:opencode-v2-contract` packs the
Codemem plugin, installs that tarball in an isolated project, and activates the
fixture from the installed package directory. The smoke uses an isolated home,
a loopback-only provider, bounded waits, and no inherited provider credentials.

The contract-only TypeScript fixture is present in the published-file allowlist
so the smoke can load it from the installed tarball. It is not a supported
consumer API.

## Verified request contract

OpenCode 2.6.4 separates primary context mutation from auxiliary model work:

- `session.context` handles primary agent-loop requests.
- `session.compaction`, `session.generate`, and `session.title` handle auxiliary
  requests without invoking `session.context`.
- Repeated primary-context calls receive fresh mutable `system`, `messages`,
  `options`, and `tools` values. The fixture checks system-marker reuse separately
  from options and tracks incoming and replacement system, message, and tool
  references with per-hook weak sets. The smoke checks auxiliary hooks for mutable
  request fields but invokes each auxiliary hook only once.
- Observed primary histories retain stable IDs on user messages. The message
  schema makes `id` optional, so Codemem keys a coalesced turn by the latest
  user-message ID only when it is a non-empty, non-whitespace string. Missing or
  blank identity skips recall rather than reusing an older user ID or inferring a
  key from timing or adjacency.
- `model.request` identifies `primary`, `compaction`, `title`, and `generate`
  through `kind`. The smoke verifies `primary` identity and header propagation
  through `http.request` and `http.response`; their auxiliary kinds are declared
  by the SDK but not asserted here. Retry hooks expose the attempt and mutable
  decision.

The packed-host smoke triggers a provider retry, tool continuations, transient
generation, host-initiated title generation, and manual compaction. It also holds
a primary provider request until an overlapping steering prompt has been submitted,
then checks that subsequent contexts retain both user IDs and use the newest ID
across continuations.

The smoke requires distinct non-empty prompt IDs and validates every primary
context against its active prompt and newest transcript user ID. It waits for the
generation hook before starting compaction, then asserts hook separation and
fresh primary inputs without contacting a hosted model.

## Historical development-host result behavior

The earlier `0.0.0-dev-19439` probe found that assigning `input.result` in the
compaction and title hooks did not suppress the corresponding model requests.
The current fixture does not test that short-circuit behavior, so its status on the
pinned release remains unverified.

## Other verified surfaces

- `Plugin.define({ id, setup })` returns a plugin whose cleanup runs on shutdown.
- `context.location.directory` identifies the active directory, while
  `context.location.project` carries worktree and canonical project identity.
- `context.options` exposes plugin options, and `context.storage` supports
  set/get/remove round trips.
- Event subscriptions accept an abort signal and stop during cleanup. The
  fixture records event family and type, never prompt, argument, result, or error
  content.
- Prompt hooks carry `sessionID` and `messageID`. Tool completion hooks distinguish
  completed and error outcomes and retain call, message, session, agent, tool,
  and input identity.
- `tool.transform` preserves the hyphenated `mem-status`, `mem-recent`, and
  `mem-stats` IDs with `codemode: false`.
- The promise-plugin context exposes neither logging nor toast methods, so the V2
  adapter retains local diagnostics and treats user notifications as unavailable.

## Session capture isolation

OpenCode subscriptions deliver events across projects. Codemem routes events by
the host envelope's publication location, matching the exact directory and optional
workspace ID against the plugin instance. This preserves earlier attribution when
an event is delivered after a session move. Tool completion hooks, recall hooks,
and events without publication locations use a fresh `session.get` read that also
checks the session and project IDs. Positive lookup decisions are never cached.
Missing, deleted, invalid, or unreadable ownership evidence skips the operation with the fixed
`v2_session_ownership_unavailable` diagnostic, without recording content.

Delegated sessions use their own location rather than inheriting their parent's.
Nested directories retain separate plugin registrations even when they share a
working-copy root. Capture metadata continues to use that root.

Each raw stream has one extraction scope. V2 ingestion separates streams by the
original host session ID, captured working-copy root, and effective project label.
The original host ID stays separate from the internal stream ID throughout raw
storage, extraction, native sessions, and recovery. A move from A to B and back to
A continues capture and reuses A's stream. Frozen delivery envelopes retain their
original attribution, and event retries are deduplicated across the host's streams.
Earlier rows and memories are not relabeled. This does not repair historical
misattribution.

Automatic recall keeps summary continuity inside the requested project, including
across its worktrees. When one host session has multiple capture streams and no
project filter is supplied, automatic summary recall skips the ambiguous lookup.
Explicit project names and existing repository scope mappings retain their meaning.

The native-memory-tools host smoke treats wrong attribution and duplicate prompts
as failures. It also verifies exact prompt and assistant counts for two projects
and a nested directory, plus one session moving across two projects and a linked
worktree. Core tests verify extraction into each project's sharing scope and recall
after those moves. These tests use isolated providers and databases.

## Viewer corrections in OpenCode 2

The installed plugin uses the Viewer's Automatic corrections permission.
Corrected guidance travels with ordinary model context under OpenCode's
provider settings, including its redirect policy.

OpenCode requests ordinary context from `POST /api/pack` with
`X-Codemem-Pack: prepare`. The adapter only calls the same route
again if the fresh response includes `X-Codemem-Pack: check`. Older Viewers
and Viewers without a prepared check need no second call. The header grants
no permission and the adapter never reuses it from the cache.

During the `context` hook the adapter sends the same database and identity targets with
`X-Codemem-Pack: release` and a `release` object containing `session_id`, `attempt_id` and
`ordinary_digest`. The Viewer rechecks permission and the original attempt
without building another pack. A 204 response, error or timeout leaves the
ordinary request intact. This path needs no separate listener.

The installed plugin changes only the outgoing context part. OpenCode
owns provider requests, authentication, streaming and retries. This client
does not register a model HTTP hook or send a model request. It keeps the
ordinary pack in the cache and discards returned copies of corrected parts
before the next retrieval. Turning corrections off cannot change a request
that OpenCode already prepared, earlier messages or summaries.

## Local turn feedback

When the loopback Viewer advertises `X-Codemem-Training: turn` on the current
profile response, the installed adapter sends `X-Codemem-Message` on pack and
cache reuse requests. Delivery uses `X-Codemem-Supplied` with the SHA-256
digest of the final marked part after correction, or `none` when absent.
On both message and system surfaces, the adapter queues delivery updates
until the correction check finishes, even when training is off. Failed and
unknown deliveries report `none` when training is on.
When a later turn leaves out memories that the session already has, delivery
also sends their IDs in `X-Codemem-Omitted`. The Viewer removes them from its
own rendering and accepts the result only if the digest matches.
The adapter keeps each retry's digest separate even if the ledger write finishes
later. These headers never enter CLI arguments or model requests.

The Viewer matches complete claims against its own rendering. Later plugins
or the host can change the context. This record cannot prove that a provider
received it or that the model used it.

### Native feedback RPC

The `./rpc` export provides `CodememFeedback` (`codemem.feedback`). Pass the
current OpenCode location with each call. All five methods require `sessionId`.
`trainingPreferences` reads the store-wide switch. `setTraining` takes its
current `binding` and `enabled`. Changing identities keeps the switch but
invalidates the previous owner's controls.

`listTurn` also requires the exact user `messageId`. Each target identifies
one attempt and includes the current version, rating, excerpt and replacement
flag. A null excerpt allows a missing-context report. Only a whole-attempt
target with a verified `no_results` retrieval and zero selections includes
`empty: true`. A null excerpt alone can also mean the service could not
attribute the supplied text. An absent `empty` field makes no claim about
retrieval. The plugin sends `X-Codemem-Turn-Empty: 1` on the Viewer request
so older plugins with strict response schemas never receive the extra field.

`rateTurn` takes `sessionId`, `messageId`, `target`, `version`, `action` and
an optional `correction`. The service
does not broadcast ratings or return correction text. On `{ unavailable: true }`,
refresh the list before another edit. Never replay a write automatically.

The server checks session ownership before contacting the local Viewer, before
posting to the Learning API and before returning the result. It checks the
Viewer's database and identity against the plugin configuration. For a registered
session it checks the session directory. Older clients use the launch directory.
The service registers no model tools or notification events.

### Local checkout registration

Registration requires support on both sides. On macOS and Linux, a loopback
Viewer advertises its private Unix socket in `X-Codemem-Registration` on
`/api/prompt-pack-profile`. Clients that ignore this header use the launch
checkout. A registering plugin must check the directory and socket owner and
permissions. Processes running as the same OS user share this trust. The plugin
must verify session ownership with OpenCode before sending its location.
The Viewer verifies the nearest Git root, the shared project directory and
the checkout's private Git metadata. A project filter never grants access.

OpenCode V2 checks session ownership before registration and again before
using the result. It sends the session ID, checkout root, canonical directory,
session directory, database path and identity target over the socket.
When training is on and the Viewer supports registration, the first retrieval
for a message waits up to 250 ms if registration is missing or due for renewal.
Later steps of that message do not repeat the wait. It ends early if registration
fails or the session moves or is deleted. Without training, prompt delivery
does not wait. The plugin confirms delivery with the checkout that handled
retrieval. If registration takes longer than the wait, the first unleased pack
can still receive feedback when the Viewer already verified its launch
checkout. A different checkout needs a registered pack.
Moving the session or losing the original lease discards the pending feedback
proof. The plugin never retries a leased request against the launch checkout.

On the next owned user message or review after 50 seconds, the plugin
requests a fresh lease. A lookup can arrive before the message event.
If renewal finishes within the wait, the lookup uses the new lease.
Otherwise, the plugin uses the old lease only while it is still valid. It
stops sending the old lease at 55 seconds and revokes it when a session
moves, is deleted or loses ownership, or when the plugin shuts down.

A restarted Viewer has a new socket path and does not know earlier registrations.
When the path in the profile response differs from the one the plugin registered
with, the plugin drops the old registration, checks session ownership and registers
again. That retrieval waits up to 250 ms, as the first one in a session does.

The Viewer accepts up to 16 concurrent session registrations. Each expires
after 60 seconds. A move replaces the previous registration for that session.
Changes to the owner, watched Git files or permission versions invalidate it.
The plugin sends the registration ID in `X-Codemem-Checkout-Lease` for the
matching session. Pack requests cannot register paths. An expired ID leaves
ordinary recall available and cannot select the launch checkout for feedback.
Training and corrections still require their own permissions.

### Experimental Desktop review

The `./gui-experimental` manifest targets contract 1.22 and requests only
`server-rpc`. The user message menu supplies both IDs for manual review.
Each window clears the manual panel on a route change, focus loss or panel close.
Reopen **Review Codemem context** to read the current ratings. The panel distinguishes
retries and labels replacements. These excerpts show what the plugin supplied.
They cannot confirm what the model received or used.

For new turns, an existing training opt-in covers authorized excerpts from
historical, synced and shared memories. The Viewer checks the session and
final context, then checks read access and the recorded revision for each
item at capture, display and rating. If a reader loses membership, an
unrelated authorized excerpt can still be reviewed. Whole-turn feedback
requires access to every contributing source. Ratings are private and do
not grant permission to edit a source or send it to a provider.

When a source changes or is deleted, codemem clears ratings that depended
on it and the whole-turn rating. It also clears every correction note for
that attempt because a note can quote another memory. You can still review
and undo independent ratings. After the store upgrades to migration 33,
older clients must upgrade before reopening it.

The Desktop mode button and TUI `v` shortcut change one device-wide setting.
On demand opens the usual list. Active prioritizes replacements, then
recent fallback items with uncertain relevance. The Viewer flags a fallback
only when search returned no matches and the selected item had no text, tag,
file-path or working-set overlap. This signal affects review order only.
Active samples one in sixteen other turns by the first hex digit of the keyed turn ID.
Intensive suggests one item per eligible turn. Switching
between enabled modes preserves earlier cards. Disabling training invalidates open controls and turning
it back on starts in On demand.

Desktop shows the suggestion above the composer without moving focus.
**Helpful** records useful, **Not helpful** records irrelevant, **Add correction**
lets you save a private correction with a wrong rating, and **Skip** dismisses
the card without a rating. If a save is uncertain, **Check feedback** reads
the current item before letting you try again. It never repeats the write.

After `session.step.ended` and `session.execution.succeeded`, Desktop sends
the final assistant ID to `suggestTurn`. The server reads `session.context`
and requires a successful idle marker, the matching final assistant step
and exactly one user message in that execution. It skips ambiguous or
compacted turns. The assistant footer alone cannot identify the user message.
If history ends at the matching assistant reply, the plugin checks history
again after 50 ms and, if necessary, another 150 ms within the original RPC
deadline. Both message IDs must still match. Only the history read repeats.

Only in-process tests that import the source modules can inspect
`desktopReviewDiagnostics()`, `feedbackDiagnostics()` and `turnLookupDiagnostics()`.
These cumulative counters distinguish completion, RPC, lookup and
source validation failures. They count events, not unique turns. They contain
no identifiers, excerpts or error text and do not travel in review responses.

Desktop hides the card on focus loss. For a turn that finishes in the
background, it keeps only the latest identifiers until the window regains
focus. To restore an existing card and draft, `suggestTurn` accepts `resume`
with the user message ID, target and version. It rechecks the execution and
reads the item without sampling again. Desktop checks the preference binding
before displaying the fresh excerpt. Opening manual review, changing routes
or starting another execution clears the inline card and draft.

The review panel lists the supplied memories first and the question about the
whole attempt last. It removes memory text when the window loses focus. When
focus returns it reads the turn again and restores the selected item and any
unsent correction. If you can no longer read that item, the draft is discarded.

Both clients send the current
preference binding with the turn lookup. The Viewer records the sampling
reason and probability before returning a suggested target. A second client
can still review the same items but receives no duplicate suggestion.
An unanswered suggestion is neither a rating nor proof that anyone saw it.

Run `pnpm exec tsc -p packages/opencode-plugin/gui` to check the Desktop SDK
contract separately from the server and TUI. The mocked window tests do not
verify native layout, focus or menu placement.

### Terminal review

On demand keeps review manual. In Active and Intensive modes the OpenCode 2.6.4
TUI can show one excerpt above the prompt after a successful execution.
It labels replacements and leaves the prompt focused. Click **Helpful** or
**Not helpful** to rate the excerpt, **Add correction** to enter a private correction
and mark it wrong, or **Skip** to dismiss it without a rating. No action sends
a chat message. Shared and synced memories you can read are eligible.
If the full excerpt and controls won't fit in three rows, or the terminal
is under 16 rows tall, the TUI shows only `/codemem-review` and **Skip**.
Open the panel to read and rate the full excerpt.

The TUI remembers the latest new user turn for up to 64 sessions in memory.
It needs the session and message in the host cache at completion and a matching
checkout. It waits for the active session before requesting a suggestion.
After a session switch or background execution it checks an unanswered item
again by ID and version without storing its text or requesting another draw.
Switching away while the first lookup is in flight can lose the suggestion
if the Viewer already recorded it. Use manual review for missed turns,
including after a restart or when another turn has superseded the offer.

Open `/codemem-review` or **Review Codemem context** in the command palette.
OpenCode owns the `session.panel` layout and uses full screen in narrow
terminals. The panel starts on the latest user message. Use ← and → to
change turns and `j` or `k` to move between items, including retries.

- `t` turns interactive training on or off across projects on this device.
- `h`, `n`, `w` and `o` rate an excerpt helpful, not helpful, wrong or outdated.
  `r` flags an incorrect replacement. `m` reports missing context on an attempt.
- `c` adds a local correction to the next rating for this item. Moving away
  discards the draft. `s` skips without grading and closes the panel on the
  last item. `z` undoes the current rating.
- `f` refreshes the review. Use it after an uncertain save. The panel never
  retries a write automatically. `Esc` closes the panel.

### Viewer feedback history

In the local Viewer, **Learning → Interactive training and feedback** lists
the current owner’s rated turns across projects, 20 at a time. Each entry shows
the time, each rating and the title of the rated memory. A memory the reader
can’t open now appears as **Memory unavailable**. The history omits prompts,
memory excerpts and correction text.

Turns without a rating expire with the retrieval ledger after 90 days. Rated
turns stay until you delete or undo their ratings. The next cleanup then
removes any that are past 90 days. Deleting a session or a memory still removes
the feedback that depended on it. **Delete all feedback** removes every rating
and correction note on the device, including ones saved under an earlier
identity, which the history can’t show.

An undo clears the rating and its correction. Turning training off closes that
period permanently. You can still delete an attempt’s feedback after turning
training off, even if the retrieval ledger retains the attempt.

Migration 27 adds an owner tag to new training attempts. Older attempts have
no tag because their turn digests alone cannot prove ownership. The Viewer
does not assign them to the person running the upgrade.

## Supervised HTTP recall

The host explicitly loads `supervised-client.mjs` and creates a disposable
store with `createComparisonPilot`. `createSupervisedClient` rejects ordinary
stores. Pass its `viewer` options to the local Viewer and its `exchange`
callback to the private loopback recorder. The recorder binds a single-use
ticket to the checkout and session. The adapter sends the ordinary context
digest at release. Only the outgoing Chat Completions request receives the
replacement. Abort the client before closing the store. Standard plugin
startup and the public Viewer routes do not expose this exchange.

The local recording test uses a disposable Viewer and a single checkout.
With adaptive learning enabled, the supervisor checks the installed Vitest
version before the session starts. It binds the original pack to a new ledger
entry for that session. At release, it rechecks the checkout and preference
generation and runs confirmed replay against current approvals and access.
A newer pack request retires the previous selection. The harness supplies
synthetic evidence and review decisions and records the outgoing HTTP requests.

The recorder accepts plain JSON at one configured loopback path, either
`/chat/completions` or `/responses`. The recorder checks for Responses
context in the final `input_text` part of the latest user message or in
the latest `developer` message. The test checks the original ordinary pack
after opt-out on both surfaces. It does not test compressed requests,
WebSockets or delivery to an external subscription provider.

A separate loopback test exercises `experimental.ws.handshake`, `send` and
`receive` with two standalone processes. It changes a fixed synthetic prompt
in the first outgoing frame. On resume, the recorder must see the original
prompt and the assistant reply. Only title requests may use HTTP. This checks
the host hooks without registering adaptive recall on a WebSocket.

The supervised WebSocket test keeps one process and socket open. The local
recorder turns learning off through the Viewer before returning a tool call.
With ordinary context, OpenCode sends the tool result with `previous_response_id`.
With a staged replacement, the first request contains a unique marker before
the send hook substitutes the verified passage. The ordinary context on the
next step differs from that staged request, so OpenCode sends the full ordinary
pack and the tool result without referencing the earlier provider response.
The WebSocket hook exists only in the recording fixture.

If the recorder rejects the WebSocket upgrade, OpenCode falls back to HTTP
`/responses`. The fixture restores the staged ordinary text without requesting
a replacement. The test checks both surfaces with learning still enabled and
with Viewer opt-out before the recorder rejects the upgrade.

The recorder also rejects a transmitted frame with close code `1009` before
sending any response events. OpenCode retries the original request over HTTP.
The fixture keeps the ordinary text and marker for that retry without retaining
the release callback. The recorder sees the adaptive passage once on the socket
and the ordinary passage on HTTP, even if learning is still enabled. Opt-out
cannot retract the frame the recorder already received.

If the recorder drops the connection after reading the frame without sending
a close code or response event, OpenCode cannot tell whether the provider
accepted the request. It reconnects and requests context again. The fixture
issues only one WebSocket ticket per run. Both surfaces retry with ordinary
context and no previous response ID, with or without Viewer opt-out.

Each disposable supervisor counts selections and the result of the first
release attempt per selection. Its in-memory diagnostics distinguish
replacements, supplements, digest mismatches, unavailable evidence and
denied suppression. A released candidate can still be discarded by the
adapter. Only the recorded request shows what the local endpoint received.

The rollback harness can also pass a fixed synthetic prompt and workflow
fact to a test responder. It selects those literals from the outgoing
messages and never forwards the full request. In retry tests the local endpoint
discards the first answer and returns HTTP 429. It streams the retry answer
back to OpenCode so the resumed session can verify the recorded reply.
In successful-turn tests the endpoint streams the first answer instead.
After OpenCode exits, the test disables learning through the Viewer API and
resumes the session in a new process. The assistant's reply is part of the
conversation history. The resumed request must contain the ordinary passage
without the adaptive injection or its placeholder.
Only `true`, `false` and `absent` are accepted. The default tests use a local
responder. A separately authorized subscription trial tests this bridge,
not a native provider connection.

The disposable host must separately allow automatic suppression when it
creates the supervisor. Without that permission, or if the host revokes it
before release, the supervisor keeps ordinary passages. It can still add a
verified supplement that preserves every original passage. Revoking
suppression leaves the learning preference and recorded judgments intact.
The workflow pilot accepts an exact job query with or without the project
name OpenCode appends. The suffix must match the pack's project. Extra
terms prevent the supplement. If the comparison abstains, the pilot can
still add the requested setting when the pinned checkout verifies both
distinct jobs and both passages fit. The recorded decision stays an
abstention and cannot authorize a replacement.

The workflow pilot uses a separate disposable store. Before the prompt, the
comparison worker selects related observations, a synthetic model returns a
judgment, and the supervisor reads the pinned history of `main`. At release,
it checks the original Viewer attempt, current source revisions, grant and
checkout stamps without running Git or inference. Only a verified workflow
setting can replace the ordinary passage. A changed ref or revoked grant
restores ordinary recall. This test uses a local recording endpoint.

The disposable workflow supervisor schedules a fresh check of the same
commit after 45 seconds. Each request keeps the evidence it started with.
At 60 seconds that evidence expires, even if a later check succeeded. A
failed check stops renewal. Changing the pinned commit or turning learning
off and back on requires a new supervisor.

Only the local evaluation harness registers the HTTP hook. The adapter calls
`prepare(sessionID)` for the latest user's ordinary recall. The supervisor
can decline or return a function that accepts the turn synchronously. The
adapter rechecks the session, user message and ordinary text before it passes
an immutable snapshot of `ordinaryText`, `ordinaryDigest`, the session ID,
surface and marker to that function. The adapter computes `ordinaryDigest`
with SHA-256 over the exact UTF-8 text, including the prefix and whitespace.
Only an explicit `true` replaces the outgoing copy with the marker. The
cache keeps the ordinary text. At release the fixture forwards the digest.
If it differs from the digest of the Viewer pack, the supervisor consumes
the selection without returning a candidate.
The adapter restores the copy it staged, including any local filtering.

If the supervisor disables the turn before release, the hook restores
ordinary context without requesting adaptive text. The hook checks again
before applying a replacement. If the turn is now disabled, the release
failed or the text is unusable, the hook restores ordinary context.
It consumes the turn once, even on failure, and leaves cancelled or
replaced requests alone.

## Supervised checkout discovery

The adapter can associate a fresh Viewer injection with its ledger attempt
after the context transform completes. It keeps that ID out of the model
context. Cached retries and CLI fallback cannot supply a fresh Viewer attempt.
The ID alone grants no permission to replace guidance.

The standard plugin does not use the evaluation endpoint. A supervised evaluation
can pass `checkoutViaViewer: true` to the adapter to use an enabled viewer
at `127.0.0.1` or `::1`. An explicit `createCheckoutShadow` factory takes
precedence. Neither option changes retrieval or the context sent to the model.

The client sends checkout paths at setup and session IDs with subsequent
events to `/api/checkout-shadow`. The viewer returns a registration ID and
keeps checkout facts local. The client serializes events without delaying
recall and stops the registration on delivery failure or queue overflow.
The client drops events received before setup completes. The viewer ends
the registration after 60 seconds. Count missed observations separately
when evaluating recall.

Setup can prepare facts for the current directory. The adapter associates
them with a session only after it verifies ownership of a user inbox event.
Session deletion cancels that session's preparation. Adapter disposal or a
capture timeout stops discovery for the whole instance because delayed
capture can block later deletion events.

## Command capture

During adapter projection, a validated OpenCode `tool_result` with retained V2
host provenance, the exact tool name `shell`, and a nonblank string
`tool_input.command` is normalized to `bash` for observer input and session
context. This preserves command-only batches as processable input and applies
existing bash privacy sanitization, output compaction, deduplication, and budgets
to the adapter result. Raw envelopes remain unchanged. Legacy or unmarked shell
events, non-command inputs, and namespaced shell tools retain their existing
exclusion. Command failures retain sanitized error details.

## Local observer service connection

Observer generation and model discovery use OpenCode's service discovery for
the port and service-owned authentication. A wildcard listener address is not a
client destination: Codemem maps `0.0.0.0` to `127.0.0.1` and `[::]` to `[::1]`
before making requests. Both operations remain HTTP-only and loopback-only;
remote addresses are rejected.

The packed smoke accepts a `404 ModelNotFoundError` from stateless generation
only if it names the exact provider and model from the request. Other 404
responses still fail the route check.

## Automatic recall gate

The pinned host separates primary and auxiliary requests. When the
latest user-message ID is non-empty and non-whitespace, it can identify a
deliberately coalesced model turn across retries and continuations. Dedicated
hooks keep compaction, title, and transient generation away from primary recall
injection.

Codemem translates the OpenCode 2 message shape and performs one fresh retrieval per
identified turn. Retries and tool continuations reuse the ordinary pack
and recheck correction permission. The default message surface and legacy
system surface both work; missing or blank latest-user identity skips safely.
