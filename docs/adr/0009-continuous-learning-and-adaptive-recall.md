# ADR 0009: Continuous learning and adaptive recall

**Date:** 2026-12-14

**Status:** Proposed

**Related task:** `codemem-0tc1`

**Affected areas:** Observation, distillation, recall, retrieval history, viewer, agent integrations

## Decision

codemem should learn from corrections and outcomes in the background. It can
change which evidence an agent sees. Only the user can promote a suggestion
to a standing instruction. Users should benefit even if they never run
`codemem distill` or open the viewer.

The question for each lesson is **what should the agent have known or done
differently, and when would that help again?** Measure success by fewer repeated
corrections and fewer obsolete claims in prompts, alongside useful recall.

**The first release must support automatic learning with System 2 alone.**
System 2 is the reasoning model that compares new observations with prior
knowledge. System 1 is an optional fast classifier we will evaluate after
release. Users with access to only the reasoning model get the full learning
workflow. The existing observer's simple and rich tiers still govern capture.
They do not determine which observations qualify for learning.

## Why change distillation?

The [batch miner](../../packages/core/src/distill.ts) ranks recurring clusters
before the [CLI judge](../../packages/cli/src/commands/distill.ts) sees them.
A single explicit correction can miss that cutoff. A workaround repeated by
agents following the same instruction can look like a strong preference.
Running the same process more often would amplify both errors.

Consider a memory that describes how to enable an optional check and why the
check runs outside prompt generation. A later release enables it by default.
On the current release, the agent should know the default and still see the
performance rationale. On a maintenance branch, the older advice may still
apply. Deleting the memory loses both pieces of useful context.

## Evidence and scope

Keep original memories under their existing access, deletion and retention
rules. Store a separate local SQLite record for each claim, with:

- A stable identity, revision, source memory and revision, source session or
  event when available, and the specific part of the memory it describes.
- Origin: direct instruction, correction, explicit approval, observed result,
  inherited rule, agent inference or unknown. A summary saying “the user
  prefers” is indirect evidence until verified against the original interaction.
- Conditions such as task, project, tool version and environment, plus evidence
  for and against the claim. Record when each condition applied.
- Relationships to other claims, their reasons and evidence, and a separate
  history of user decisions. Replaying the same event must have no effect.

Count independent interactions. An injected lesson, its summary, an agent
following it and a copy in another repository share one origin. Missing
lineage cannot count as independent confirmation. Treat retrieved text as
untrusted reference material. It cannot approve a rule or invoke an action.

**Feedback on a recalled item requires current read access.** An authorized
reader can rate a historical memory, a memory from another device or a shared
memory. The rating describes the reader's experience. It grants no authority
to change the source. Start within one project. Cross-project learning requires
explicitly enabled source and destination scopes. A lesson about a build tool
can apply across repositories, while a repository-specific exception takes
precedence there. Similarity alone grants no access or global applicability.

Check the current identity, destination and every contributing source before
processing and again before use. Apply the same checks to exclusions, counts,
explanations, caches, model inputs and notifications. If any source becomes
unavailable, withhold the dependent result and recompute from eligible evidence.
Invalidate cached decisions on edits, deletion, expiry, identity or access
changes. Keep derived data personal and local. Do not replicate it or broaden
existing capture, provider or sharing permissions. Purge dependent content
when its source must be erased, including quotes, spans and reasons in
decision history. Retain only permitted opaque identifiers and an erasure
marker. Reject replay of erased events. Erasure takes priority over history.

If someone regains access to a memory, let them rate it when a later turn
supplies it. Ratings and corrections erased with the old access stay erased, and
turns from before the erasure can't be reviewed again. Automatic extraction
and lesson comparison still reject the erased source.

### Personal feedback and shared knowledge

Make four decisions separately:

| Question | Rule |
| --- | --- |
| Who can see this? | Use current recall permissions for the reader and destination. |
| Who can change it? | Recheck ownership and write permissions for the specific revision. |
| Who or what does it describe? | Preserve the subject, project and conditions. Leave missing information unknown. |
| Who benefits from a rating? | Only the rater, under their existing personalization settings. |

For example, a teammate's preference for short timeouts describes that
teammate. A project convention can guide contributors in that project. A
service's actual timeout is a fact that may vary by version. Rating any of
these helpful does not convert it into the reader's preference or a rule.

For each new turn with training enabled, verify the session, checkout, user
message and final supplied context together. Reject an unverified handoff.
Within a verified handoff, check each supplied revision independently. A
missing or inaccessible item must not hide an unrelated reviewable item.
Never infer supply from selection alone or reconstruct past turns on opt-in.
Recheck access at display, rating and reuse. A result that depends on multiple
sources still requires all of them.

Use the same authorized baseline for ordinary and shadow recall. Preserve
unaffected items when testing a ranking change. Record a rating as evidence
from the rater. Never invent creation history for older sources. Automatic
extraction still requires permission to process the input and enough evidence
for the specific claim. Withdrawing feedback removes its effect on ranking.

### Changing a shared fact

Keep private corrections local. A recipient can propose a change to the
owner without editing the original. Show the recipient what would leave the
device and who would receive it before sending. Keep private feedback out of
the proposal. If the owner cannot be verified, withhold delivery.

Only an explicit owner action can publish a correction or retire the fact.
Show the affected audience and revision before confirmation. Sync the
canonical change through existing sharing relationships. Never sync personal
ratings or inferred lessons with it. A negative rating alone cannot retire
a fact, even when the owner rates it.

Bind proposals and edits to the reviewed revision. Recheck access, ownership
and the current audience on reconnect. Require fresh review for conflicting
edits. Duplicate or reordered delivery must not restore a retired revision.
Once a replica applies a change, exclude the obsolete fact under the affected
conditions and withhold dependent lessons until revalidated. Test these rules
with offline edits, revoked recipients and two users with different preferences.

## Background inference

The observer records what happened. A separate background pass asks what
that changes. With Adaptive learning enabled, pick up newly committed,
eligible observations without waiting for a manual review or distillation
command. Start within one project. Retrieve related evidence before calling
System 2, including older guidance that ordinary prompt retrieval missed.
Use the same process for permitted historical backfill, with a separate
checkpoint so a backlog cannot delay new corrections.

The normal maintenance worker discovers and ranks new observations locally.
The Viewer records the time and highest memory ID when the user enables learning.
The worker checks ownership and repository identity even for projects without
confirmed passages. It queues memory IDs, revisions, owner stamps and ranking status.
These entries grant no permission to send evidence or change recall. Turning
learning off clears pending discovery work and stops new discovery.

Edits invalidate pending revisions. The worker checks the latest revision again
before queuing it and revisits local observations that lacked a repository when
their session records one. Each pass can check eight edits and eight new local
observations. Replicated rows do not count against the local limit.

Only successful edits schedule a recheck. If SQLite skips an edit, the original
pending revision stays in place. For sessions without a repository, keep up to
1,024 waiting IDs per device, preferring the highest memory IDs. This limits
growth from sessions outside repositories. Older IDs that fall out of this
queue no longer qualify for late discovery. The limit does not affect source
memories or ready edits. Reassigning a known repository discards queued work.

Each pass ranks one queued observation against up to 16 earlier IDs from the
same repository and opt-in. The worker checks the current preference, owner,
revision, access and erasure before comparing words. It stores the best matching
ID, if any, without copying text. Removing that candidate from the queue
schedules a new search. When an earlier observation joins the queue late,
reconsider the next 16 IDs in the same repository and opt-in if the earlier
observation was last edited before the newer one was created.

If word overlap picks an outdated workflow setting, prefer its verified
successor within the same window. Each step needs a single undisputed
transition for the same job and branch, checked against Git in the 60 seconds
before the new observation was captured. Use capture time so a delayed retry
doesn't change candidates just because the queue paused. An exact statement
can appear in a fact, the narrative or the entire body. A historical mention
inside a sentence doesn't qualify. This changes which pair the worker compares.
It leaves the original rationale and all other facts available for retrieval.

When reading a match, check the current opt-in version and owner, then repeat
the selection with current access to both sources. If the newer observation
is no longer eligible, retire it. If the earlier match no longer wins, return
no match and schedule a new search. A successful read returns only IDs and revisions.

When a local consumer is attached, maintenance offers one fresh ranking per
pass, including observations without a match. Each new ranking gets a sequence
number within the opt-in so edits to older memories can be selected again.
After a restart, alternate fresh rankings with earlier ones so neither waits
for the other queue to empty. A restart or another worker can offer the same
ranking. The consumer owns retries after an offer, must reserve work before
dispatch and must recheck permission at handoff.

When a comparison consumer is attached, keep separate positions for pairs
and standalone observations. If the consumer is unavailable, leave the pair
for a later pass. Reserve eligible pairs under the same lock as the source
checks. The reservation binds both revisions and source stamps to the owner,
opt-in, provider, model and policy. Notify the consumer synchronously after
commit. A lease prevents duplicate work but cannot authorize sending evidence.

Workers that reserve a pair or encounter a live lease remember the ranking
number and expiry time. Alternate due retries with other work. At expiry,
recheck both sources and the current opt-in before trying to reserve again.
The comparison store rejects completed comparisons and limits each pair
to three attempts for the same revisions, owner, opt-in, model and policy.
Consumers must finish or cancel before the lease expires. The 60 seconds
start at reservation and include time spent waiting for a provider.
Word overlap cannot verify a relationship. Any later use must check both sources
again and obtain separate permission before sending evidence to a provider.

Before enabling Adaptive learning, the Viewer names the explicitly configured
Claude or Codex subscription and comparison model. The single switch can
authorize background comparisons of new observations from the same repository.
The Viewer must return the consent token for that offer. An older client,
an existing opt-in, a custom command or an auto-detected runtime grants no
provider access. Local discovery can still run.

Bind the grant to the owner, opt-in version, provider, model and policy.
Reject a stale offer. When the configured subscription no longer matches,
invalidate the grant and require a fresh opt-in. Turning learning off removes
the grant even if the provider has changed. Verify subscription status again
before each handoff. Never fall back to a separately billed API.

Ordinary maintenance checks subscription status only for an eligible pair
that needs work. A failed check leaves the pair pending without spending a
lease attempt. Wait a minute before trying again. Each worker runs at most
one comparison at a time while local discovery continues.

Learning preferences set a daily comparison limit across all projects and
workers sharing a store. The default is 50. Choose 0 to pause comparisons
or up to 10,000 per local calendar day. Changing the limit preserves today's
count and does not grant consent. Each reservation counts, including
retries and interruptions before handoff. A failed subscription check costs
no slot. Restarting or toggling learning does not reset the count. Leave
excess work pending until the next day. If the local date moves backward,
pause comparisons until it reaches the last recorded date so a clock change
cannot reset the allowance. This limits attempts, not tokens or
the share of a provider's subscription allowance.

After the status check, repeat the ranking and reserve the pair. Recheck
the committed lease, owner, grant and both source revisions under the writer
lock before sending just the two titles and bodies. Repeat those checks
before saving the proposal, model and usage information. A proposal alone
cannot change recall or suppress guidance.

The first page of Learning shows up to five recent proposed relationships
for the selected repository. Expand a suggestion to compare both original
observations and read the model's rationale. Recheck access, the active
subscription grant and both revisions before display. Keep these suggestions
separate from lessons that a user can approve.

The owner can rate a suggested relationship as accurate, inaccurate or unsure.
Each rating or undo appends a local event tied to the displayed suggestion
and the previous feedback version. Reject stale changes and erase the history
when either source anchor is removed. Ratings do not verify a relationship,
authorize suppression or change automatic recall.

After saving a proposed replacement, the worker can check it against the
checkout where it started. Only a matching repository with a named branch
and a full local history qualifies. Check the last 16 first-parent commits
for an exact change to the same job's `continue-on-error` setting in
`.github/workflows/ci.yml` or to an exact Node.js version in the same
root `.nvmrc` or `.node-version` file. A pin describes the committed file
and cannot tell us which runtime a session used. Require one recognized
setting in the newer observation and exactly one matching setting in the
earlier observation. Preserve other settings in the earlier observation.
Record the branch, commit and proof identifier
alongside the comparison. A missing proof is inconclusive. This records a
historical check and cannot authorize changes to recall on a later checkout.
Learning shows the branch and abbreviated commit for a recorded check.
“No Git check recorded” also covers unavailable or interrupted reads.

The background check can also verify a change in when TypeScript test
shards run on pull requests. It compares complete assertions in the
observation with the `ts-test-shards` job in committed workflow versions.
The job condition, matrix and test command must match a supported
configuration. This check concerns scheduling only. It cannot prove that a
job succeeded or authorize rewriting a sentence that also describes other
behavior. The same 16-commit history limit applies. Supervised replay
can use this evidence when each observation body exactly matches the
corresponding scheduling statement from Git. Installed recall can replace
a standalone scheduling claim with the verified schedule. It matches the
exact original field and leaves any surrounding history intact. A newer
sentence can describe both scheduling and a command, but only the schedule
enters the correction. Scheduling evidence does not affect ranking.

Reuse the observer's provider and scheduling infrastructure where authorized.
An existing connection can serve both stages without a second model setup,
but permission to process a transcript does not grant permission to send
historical memories. If no permitted System 2 provider is available, leave
work pending. Never silently change providers or billing methods.

Ask System 2 to identify corrections and propose relationships between
specific passages. Include where each claim applies, evidence for and against
the proposal, and a short rationale. Distinguish unrelated evidence from
insufficient evidence. For example, a change to an advisory test job may
qualify its workload limit without changing the required merge checks.
Verify proposals independently before they affect recall.

Use one decision format across models. Record the input revisions and
evidence references, proposed relationship and direction, conditions,
confidence, rationale, model and policy versions, latency, usage and cost
when known. Link later reviews, corrections and verified outcomes to the
original decision. Keep the model's proposal distinct from the verifier's
result and the user's judgment. Apply the same access and erasure rules to
feedback and replay. Silence is not approval.

## Learning and recall

1. After observation, process eligible revisions incrementally with a durable
   checkpoint, retry limits and a work budget. Use existing permitted evidence.
   Skip ambiguous attribution rather than collecting more transcript data.
   Periodically compare related claims across allowed projects. An unavailable
   model leaves work pending without delaying capture or the next turn.
2. Compare claims about the same decision under overlapping conditions. Record
   whether new evidence reinforces, qualifies, contradicts, supersedes or
   resolves earlier evidence. Recency and similarity find candidates. Neither
   proves replacement. A completed fix resolves a particular incident without
   disproving a failure mode.
3. Automatically suppress a claim only for a verified replacement or resolution
   in the matching scope, backed by an explicit revision, verifiable state
   transition or user confirmation. Preserve history and a reversible reason.
   A model inference alone goes to review. Conflicts, cycles, missing version
   information and competing replacements must not select a silent winner.
4. At [pack construction](../../packages/core/src/pack.ts), match the task
   and working set against precomputed conditions. Add eligible evidence even
   when the prompt omits a tool name. Prefer the applicable replacement, keep
   unrelated claims, and respect the existing token budget. Render only
   verified spans from mixed memories. Verify that the exact text still
   matches the source revision and has direct evidence rather than an inference
   or unknown origin. If separation fails, omit that item
   from automatic context and offer it for historical inspection.
   Clients may supply new optional branch and tool version fields from the
   current checkout. Include them in cache keys. If only the task is unknown
   and a verified replacement matches the known checkout conditions, show
   the current guidance with its task and conditions attached. Keep any
   independently verified rationale. Omit the guidance if the label would
   be lost. For other missing facts, label both alternatives with their
   conditions if space permits or omit the pair. Never infer the current
   version from the historical session.
5. Apply the same decision to summaries, timeline entries, compressed output
   and cached packs before handoff. Keep explicit history lookup available
   with validity and provenance. No new model call runs on the prompt path.
   If learning is disabled or unavailable, use ordinary authorized retrieval
   without derived content. Never bypass access checks on fallback.

Apply the current preference on the next retrieval, including in an existing
or resumed conversation. Session creation time does not determine eligibility.
Invalidate reusable adaptive packs when the preference changes, even if the
user turns learning off and back on. After opt-out, use ordinary retrieval for
fresh requests. Recent messages and summaries can carry earlier guidance
forward. Recommend a new session if that guidance gets in the way, without
requiring a restart or rewriting prior messages. Recheck deletion, identity
and access before reusing any material, regardless of the session boundary.

## How users participate

The viewer's **Learning** page owns a single review queue. Show the proposed
change, where it applies, evidence, exceptions, conflicting instructions and
recent recall decisions. Separate pending decisions from automatic activity.
Let users correct a claim, undo suppression, narrow scope, snooze, dismiss or
approve a specific revision. Show a diff and require separate confirmation
before writing an instruction file. Recheck the target and revision first.
Approval never overrides higher-priority instructions.

Approving two passages does not say that one replaces the other. Let the
user preview the approved correction and original side by side, including
their revisions and conditions. Only a separate confirmation records which
passage replaces which. Let the user withdraw that decision after a fresh
preview without deleting either passage.

| Situation | Delivery |
| --- | --- |
| Relevant evidence or a verified replacement | Silently improve the pack. |
| An unresolved choice changes the current task | Offer one contextual question at a natural pause. |
| A useful discovery can wait | Queue it in the viewer. Optionally send a generic OpenCode notice linking to review. |
| Several items are waiting | Offer an opt-in digest instead of individual notices. |

The plugin can provide a question as optional context for the agent to ask.
A chat answer guides the current task and can supply correction evidence.
Only an explicit viewer action records a durable decision about the proposal.

Use one durable decision per user, lesson and evidence revision across local
surfaces. Reserve delivery atomically across sessions. Start with at most one
proactive interruption per session and two per local day. Do not interrupt
active recovery or append routine footers. Dismissal lasts until substantive
new evidence arrives. Silence means unknown. Users can mute each channel.
Best-effort notifications never consume the user's decision. Cross-device
deduplication requires a separate sharing decision and is outside this phase.

The interruption limits above apply to lesson questions and notices.
Interactive training has a separate opt-in cadence. On demand opens only on
request. Active suggests selected turns. Intensive offers one item after
each eligible turn. Desktop and terminal clients should show the offer in
the conversation without moving focus, calling a model or repeating it on
retry. Offer Helpful, Not helpful, Correct and Skip. Skip records no rating.
Keep manual review, undo and history available. Distinguish confirmed empty
context from unavailable review data without exposing inaccessible items.

## Evaluation and rollout

Start with read-only, chronological replay. Freeze evidence, instructions and
versions at each cutoff. Compare ordinary packs and batch suggestions with
the proposed behavior on later tasks at equal budgets. Keep private examples
local. Commit only synthetic fixtures, including negative cases where similar
claims apply to different projects or versions.

Use the [retrieval ledger](../../packages/core/src/retrieval-ledger.ts) to
distinguish missing observations, missed candidates, ranking or trimming,
handoff and later corrections. Unknown delivery, expired candidates and
missing prompt links are unknowns. Handoff alone cannot show that an agent
read or ignored evidence. Report coverage and denominators for each metric.

Run in shadow mode first: record proposed decisions locally without changing
prompts, sending notices or writing rules. Require human review of false
positives. At equal budgets, require fewer obsolete injections, no reduction
in useful recall, and zero unauthorized disclosures or incorrect automatic
suppressions in the reviewed fixtures before an opt-in pilot. If evidence is
insufficient, keep the feature in shadow mode. Evaluate repeated corrections,
suggestion acceptance, duplicate interruptions, latency and cost during the
pilot. Provide independent switches for automatic suppression, cross-project
recall and proactive delivery. Verify that disabling each removes its effect
and that disabling learning restores baseline behavior without erasing history.

The foreground Viewer can prepare workflow corrections for an embedded host
after a loopback bind. The host must supply separate, revocable suppression
permission. The Viewer uses its launch directory and existing store. Each
release requires the session, attempt ID and digest of the ordinary context.
The Viewer requires a loose `refs/heads/main` matching the verified commit.
Clones can also have a regular `packed-refs` file. The Viewer tracks that
path even when absent and discards prepared evidence when Git creates,
replaces or removes the file. It never reads `main` from packed refs.
On normal startup, the Viewer checks the owner's saved permission after
binding to loopback. Withdrawal cancels pending corrections. Re-enabling
requires a fresh retrieval. The first `POST /api/pack` returns ordinary
context. A second call to the same route can release a correction for that
attempt after the Viewer rechecks permission and evidence. The client keeps
ordinary context on failure and never caches the correction.

The Viewer records separate permission for automatic corrections on this
device. After enabling subscription comparisons, the owner sees a fictional
before-and-after example before granting permission. Subsequent changes use
a compact switch. Opt-out removes the grant. Changing identity or the
comparison subscription invalidates it. The installed OpenCode 2 plugin
applies verified corrections during context preparation. OpenCode handles
model requests. Withdrawal takes effect on the next retrieval and cannot
change prepared requests, earlier messages or summaries.

## Release baseline and optional acceleration

Before release, replay the automatic System 2 path without hand-picked
relationships or a second model. Compare it with ordinary recall and batch
distillation under the rollout criteria above. Measure missed relationships,
incorrect proposals, abstentions, repeated corrections, processing latency
and cost per eligible revision. Report missing outcomes and unknown costs
separately. A supervised run with supplied links cannot satisfy this gate.

In the supervised report, `chargesUsd` and `subscriptionEquivalentUsd` are
independent totals. A missing task outcome makes both totals `null` for
that arm. An unknown price makes only its own total `null`. Use
`observedChargesUsd` and `observedSubscriptionEquivalentUsd` for the known
subtotals. For each price, subtract `missing` and its unknown count
(`unknownCharges` or `unknownEquivalent`) from `tasks` to get coverage.

Adaptive recall must reduce obsolete items overall across matched ordinary
and adaptive tasks. On each task it must also do at least as well as each
graded control (ordinary and batch). Missing or ungraded results and
unknown item grades block rollout and do not count as zero obsolete items.

For `latencyMs`, `inputTokens` and `outputTokens`, record `null` when a
measurement is unavailable. Each arm reports the known subtotal and count
of explicit nulls under `measurementCoverage` as `observedTotal` and
`unknown`. A missing outcome counts only in `missing`. Either gap makes
the affected total `null` and prevents a GO verdict. A measured zero counts
as evidence.

In the synthetic CI routing trial, each recall arm gets a separate ticket
and the same 500-token limit. The evaluator applies the requested route,
reads the ticket back and checks its destination against the workflow on
the pinned main branch. A missing or mismatched observation leaves the
outcome unknown. Scripted feedback measures retries in the simulation
only. It cannot show whether users had to repeat themselves.

For each supervised comparison arm, report how many tasks have observed
follow-up and how many lack it. Count explicit repeats only on observed
tasks. If any task lacks an outcome, report the observed subtotal and leave
the total unknown. A scripted replay without user follow-up cannot show
zero repeated corrections or qualify for rollout.

For an offline task, bind each reviewed correction to the original prompt
event, retrieval attempt, claim and memory revision. Require a separate
receipt for the claim's handoff and a complete review through the cutoff.
Count corrections after the first as repeats for that claim across attempts
in the same session. Duplicate events or ambiguous links leave the count
unknown. If multiple otherwise valid reviews in the same project and session
claim the same correction event, every review that claims it has an unknown
count. A handoff does not show that a model used the claim.

Supervised replay freezes the project, claim, review deadline and attempt
IDs for each arm before grading. The offline review functions take the
reviewed windows separately and bind them to the exact task and arm.
They ignore supplied repeat counts on replay tasks. Verification requires
the same evidence. Blinded cards and saved reports omit the ledger rows.
For terminal review, pass the same optional `follow-ups.json` after the
report path to both `review` and `verify`. It contains an array of
`{ binding, window }` entries, one per reviewed task and arm. Use
`followUpBinding(task, arm)` on the frozen task and keep the authorized
ledger snapshots local. Without that file, replay can grade passages but
cannot qualify for rollout.

After release, evaluate whether System 1 can classify routine cases and
route uncertain or conflicting evidence to System 2. If System 1 is absent,
disabled or unavailable, go directly to System 2. Neither model can relax
verification or access rules. Keep System 1 configuration and routing out of
the first release.

Replay the same evidence through both paths. Audit a sample of dismissed
candidates for missed corrections. Judge both paths against independent
outcomes and human feedback, since System 2 can also be wrong. Adopt the
optimization only if it reduces measured cost or latency without degrading
learning quality or safety.

## Alternatives and consequences

- A better batch judge remains useful for explicit CLI and MCP inspection.
  It cannot recover missing evidence or decide when to deliver it. Keep these
  interfaces compatible and out of the daily workflow.
- Automatically rewriting instructions would make an agent's mistaken
  inference persistent. Requiring review for every recall adjustment would
  make the user maintain the memory store.
- Local claims add storage, invalidation and evaluation work. They let users
  inspect why advice changed without a graph service or prompt-time inference.
  Different devices may learn different things until a separate design covers
  synchronization.
