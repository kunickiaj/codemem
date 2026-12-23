# ADR 0011: Approve the exact memories and recipients of a move

**Date:** 2026-12-22

**Status:** Proposed

**Would amend:** [Project filing, ADR 0009](0009-one-coordinator-record-files-each-project.md), decisions 2, 5, 6 and 8.

**Related tasks:** `codemem-uqtib`, `codemem-0607q.4`, `codemem-0607q.5`

## Problem

Changing the Project of an existing memory can expose it to new readers.
Even in the same Space, a peer may include only the new Project, or a chosen
name may satisfy a filing check that a folder name failed. A peer that
excludes the new Project can retain the old copy without seeing the update.

An admin may have approved a Space change before an author proposed a
move. The notification can arrive after the move. A Project name alone
cannot tell the author which memories the admin reviewed.

## Containment before repair

A copy is disputed when its nonempty memory and session labels disagree
or unresolved evidence records an earlier conflict. A missing legacy label
alone does not qualify. A Project split across Spaces or missing a coordinator
record is a separate issue.

These disagreements can arise without a Spaces migration. In an isolated
reproduction, a [Feed move](../../packages/core/src/store.ts) changed the
session from Alpha to Beta. Both existing memories kept Alpha and the next
capture used Beta. In a separate [sync test](../../packages/core/src/sync-replication.ts),
an incoming update changed the memory to Beta while its session kept Alpha.
[CLI renames and normalization](../../packages/cli/src/commands/db.ts)
can also change session labels without updating the memories. These cases
show how a conflict arises. They do not tell us how often it happens or
whether anyone received a copy without permission.

### Evidence for continued delivery

The 0.52 policy decision (`codemem-0607q.11`) allows independent evidence
of prior permission when codemem's history is incomplete. The verified
author and the relevant sharing authority must review independently
verifiable records that predate the dispute. The records must identify the
source, exact copies, covered revisions and approved recipients. Keep the
evidence local. A new assertion or grant cannot supply missing history.

Compare the recipients under **each** name with the last valid approval
before the dispute and current permissions. Verify that the original rights
have continued without interruption. Check both directions of peer filters,
filing evidence, visibility, membership, revocations and forwarding. A prior
send, matching origin, equal counts or a common Space cannot prove permission.

| Result | Required action |
|---|---|
| Unchanged | Continue only the covered deliveries if every replica enforces the same restrictions. Check each later edit and new capture separately. |
| Changed | Refuse the proposed change and withhold disputed content. Honor revocations and cleanup immediately. Show authorized reviewers who would gain or lose access. |
| Unknown | Withhold the affected content. Show authorized operators what proof is missing and who can review it. Preserve authorized reads and unrelated sharing. |

Recheck permission before sending and on arrival. If evidence conflicts,
expires or no longer covers the copy, require fresh review. A review cannot
repair labels, confer publishing rights or override a revocation. Require
independent security review of the rule and its implementation before use.
Delay stable unless the candidate proves both containment and continuity
of authorized sharing. A blanket pause cannot satisfy these requirements.

### Enforcement across replicas

- Refuse unsafe changes before writing. A refusal changes no memory, session,
  default, mapping, record or queue. Report the affected selection and the
  reason. Keep authorized reads available. Preserve the original labels,
  stored Space and evidence for review.
- Bind the restriction to the identity of the memory and its source.
  Apply it to every copy across edits, retries, backfill,
  reimport, bootstrap, restart and restore. If identity is ambiguous, exclude
  all plausible matches from delivery. Never clear a restriction by name,
  record refresh, deletion, a matching later label or a change in precedence.
- Enforce it before new content leaves any sender, including incremental
  sync, snapshots, paired devices and forwarding. Do not queue work that
  can later bypass it. Apply the same restriction on arrival. Keep authorized
  revocations and cleanup working independently. A pause cannot recall bytes
  already sent. Report possible prior holders separately.
- Bind record processing to the issuing coordinator, group, Project and
  revision. A notice cannot choose another group's record or release history
  outside its approval. Separate revoking old access from granting new access.
  If a record or mapping change cannot prove the affected set and effective
  recipients, block the change. An unrelated Project must continue to sync.
- Prove all writers and serving replicas enforce this rule, including after
  downgrade. Support for today's record format alone is insufficient. Where
  an older writer, uncontactable replica or transfer in progress can bypass
  enforcement, exclude that route before enabling the change. If the affected
  traffic cannot be isolated safely, delay stable.

For example, a 0.51 replica that can still forward a disputed copy to a
third device blocks the mixed-version rollout. Filtering only the upgraded
author is insufficient. Require an upgrade or verifiable isolation of the
affected route. Do not disconnect an entire peer silently. If the supported
upgrade path cannot meet that condition while preserving unrelated delivery,
delay stable. An upgraded device cannot repair transfers between independent
older installations.

Show which deliveries paused, why, and that local reading can continue while
authorized. Keep uncontested delivery working under its own rules. Reviewing
a Project's Space cannot repair a disputed copy or authorize sending that
copy to a new recipient.

## Proposed move protocol

Use one assignment operation for Feed, CLI, bulk repair and Project inventory.
Offer one confirmation for a move between existing Projects. Keep changes
to a whole Project's Space on the coordinator. A record write does not confer
permission to rename every local row.

### 1. Determine authority before proposing changes

Classify each stored copy using [creation evidence](../../packages/core/src/memory-copy-provenance.ts).
Check actor, session, current read and write access, private restrictions and
source identity. An origin label, a matching import key or an admin credential
alone cannot prove authorship. Distinguish locally created copies, incoming
copies, imports and historical unknowns. A first sync can return a copy that
names this device as its origin.

Require immutable proof for the exact stored copy, for example
[`memoryWrittenHere`](../../packages/core/src/memory-copy-provenance.ts),
plus current authority to publish that revision. Legacy rules for continuing
delivery cannot grant this authority. Only the author can publish a revision
to the original. Leave other copies untouched. Count exclusions only within
the caller's authorized view. A user can request a correction from the
author. Personal feedback remains individual. A mixed session cannot
transfer another author's rights.

### 2. Preview the exact effect

Resolve the requested selection to specific copies. Refresh records and
membership for a configured coordinator. A device may see only its own Spaces.
Distinguish an absent record from an invisible one or a failed refresh.
If required evidence is unavailable, stop before changing the assignment and
explain which authorized device can review it. Retain explicit pairing rules
on devices without a coordinator.

Compute before and after with the same checks as delivery. Start with
[the Project preview](../../packages/core/src/project-record-preview.ts).
Account for membership epochs, grants and exclusions, personal scope,
visibility, approved remotes, filing evidence, capabilities and both
directions of each pairing filter. Include paths through other senders under
[ADR 0008](0008-spaces-are-the-visible-sharing-unit.md). A newly approved
remote can change access without changing a single membership.

For each copy distinguish eligible recipients from known or possible prior
holders. Show counts of gains, losses, unchanged recipients and unknowns by
person, device and Team where authorized. For example, if two peers in one
Space accept opposite Projects, one gains the memory and one needs cleanup.
An unknown audience blocks the affected change. An offline author with
uncounted history must review that history separately before it can move.

Bind the confirmation to the actor, device, selection and its exact expansion,
copy identities and revisions, names, source and target Spaces, visibility,
assignment evidence, record revisions, policy versions, membership epochs,
filters and cleanup plan. Include any change to future capture. Return an
opaque review token. Keep the underlying evidence private and short-lived.
Use the same comparison for first filing, edits to approved remotes, deletion
and bulk review. Checking the [record revision](../../packages/core/src/project-record-admin.ts)
alone cannot detect a roster change.

### 3. Apply locally and track delivery

Refresh remote evidence before applying. Require the coordinator to compare
the approved policy versions and audience when it authorizes a coordinated
change. A cached preview cannot authorize a remote write. Recompute the
local plan under an immediate SQLite transaction without network calls.
Reject stale confirmation with zero local writes and show a fresh preview.
A changed selection, revocation or newly eligible copy invalidates the plan.
A caller cannot submit its own list of authorized recipients.

In that transaction write the home Project, explicit choice on the selected
memory, actual Space, revision, outbound operations, cleanup and retry receipt.
Preserve the original capture evidence. Do not stamp the entire session as
chosen. Use one operation ID across retries and reject reuse with different
inputs. Avoid placing old names, local paths or former audiences in content
sent to new recipients.

The transaction covers one database. It cannot commit the coordinator and
offline peers. Keep durable progress for any work outside it:

| State | What the user can rely on |
|---|---|
| Needs review | No assignment has changed. Missing authority or stale evidence needs attention. |
| Applied locally | The assignment and queued operations survived the same commit. This says nothing about delivery. |
| Cleanup pending | Former readers may still have copies. Retry after restart or reconnection. |
| Cleanup verified | Every required holder acknowledged the exact removal. Report destination delivery separately. |

At send and arrival intersect the approved recipients with current authority.
Serve moved history only from the author until every forwarding path enforces
the same limit. Refuse expired authority at commit. If a later check reveals
a concurrent remote change, withhold delivery and require fresh review.
Reconcile interrupted work by operation ID. A coordinator record committed
without a local receipt does not prove local completion. Never repeat a
broad selection on retry.

**Open policy:** Should future Space members receive previously moved history?
The recommendation is to include that history explicitly in a later reviewed
audience change. Until then, withhold it from new recipients. Automatically
following membership would simplify enrollment but could expose history the
author approved for a smaller audience. This exception to normal Space
inheritance needs approval and enforceable support before shared moves ship.

### 4. Remove the old copy safely

Before changing access, stop new exports of the affected copy and account
for admitted transfers across processes, retries and crashes. Drain them or
include their recipients among possible holders. Recheck authorization before
releasing more bytes. Keep network waits outside SQLite write transactions.

Reuse [scope movement](../../packages/core/src/project-scope-settings.ts)
only where its delete, upsert and cleanup have the required meaning. Removal
must target the old source, copy, grant generation and recipient. Send a
content-free control independently of the new Project filter. Acknowledge
only after durable removal and replay protection. Authenticate both sides,
retry idempotently after reconnect and never delete a newer authorized copy
or another author's copy with the same key.

Require proof that old readers support the cleanup before a move that takes
away access. A pre-enrollment copy may record its creator as `local` and
reject cleanup. Block that move until a compatible repair exists. A queued
delete is insufficient proof of removal. A compatible offline holder keeps
cleanup pending. An unreachable or retired device without proof must never
count as verified. Revocation itself must not wait for acknowledgment.

[Scope retirement](../memory-scope-retirement.md) permanently excludes an
identity from a Space. Its [delivery](../memory-retirement-delivery.md) and
[snapshot reset](../memory-retirement-reset.md) prerequisites are inactive.
Reuse their authenticated controls and replay tests where applicable. They
cannot selectively remove one peer within a Space or support an ordinary
return move. Block those moves until a reviewed protocol distinguishes
successive grants and handles permanently retired peers.

## Historical recovery

Normalize formats separately from authority. Preserve known IDs, dates,
visibility, links and evidence. Import missing facts as unknown. Never infer
authorship from the current checkout, file references or model output.

Start with a read-only inventory. Separate ordinary sessions from synthetic
bootstrap sessions and verified creations from incoming, imported or unknown
copies. Report missing and conflicting evidence independently of the
suggested home. Offer a private link or a request to the author first.

For a writable derivative, keep the [recovery route](../memory-ownership-recovery.md)
unmounted until it enforces source rights. `local-default` alone cannot
guarantee isolation under [standalone pairing](../../packages/core/src/coordinator-free-lane.ts).
Preview exact originals and consequences. Require copying rights, then
create a new identity with lineage and a durable restriction on redistribution.
Keep the original and preserve privacy. Enforce the restriction through edits,
refiling, pairing, export, reimport, backfill and restore. Local creation of
the derivative gives no authority over the original.

Group original and recovered copies in ordinary results only when lineage
and current access support it. Let users inspect both and undo grouping.
Keep ratings and corrections attached to their actual subjects. Sharing a
recovered copy requires separate evidence of redistribution rights and an
explicit preview. Until supported, refuse redistribution.

**Open policy:** May a derivative survive loss of access to its source?
Default to no independent retention. Invalidate it and its derivatives on
revocation, then apply the source's erasure rules. Keeping a detached copy
would require explicit independent rights and a policy for later withdrawal.

## Acceptance and rollout

Start with an immutable historical baseline, disposable offline working copies
and synthetic cases in CI. Keep live operations disabled during rehearsal.
Before stable, verify both containment and sharing continuity on the exact
candidate. Run the full matrix before activating moves.

- Compare Feed, search, export, inventory, sync and removal on the same
  history before and after upgrade. Include sibling memories, a later capture
  and a peer update with and without a Project change. Check delivery to each
  authorized recipient and absence of delivery to excluded peers.
- Test an independently verified prior approval against missing, superseded
  and conflicting records. Change one recipient without changing the count.
  Reject evidence for a different copy or revision. Check that omitting a
  disputed copy from a snapshot cannot erase an authorized peer's copy or
  restore revoked access.
- Cover mixed authors, matching-origin bootstrap, reimport, missing creation
  records, old `local` creators and a session whose default already changed.
- Exercise both peer filter directions, local to shared, shared to another
  Space, private copies and an unapproved remote becoming eligible.
- Change membership, filters and rows without changing the record revision
  between preview and confirmation. Deliver an older notice after the move.
  Delete and recreate a record across groups that use the same name.
- Use three devices. Forward an update, disconnect the former reader, restart
  the writer, retry, reconnect and attempt stale snapshot replay. Check both
  removal and the absence of unauthorized delivery.
- Include an older replica, overlapping exporters, revocation during transfer,
  regrant and recovery followed by standalone pairing and source withdrawal.
  Use [the existing tear property tests](../../packages/core/src/sync-inbound-local-rows.test.ts)
  as a starting point. Generate sequences of grants, approvals, mutations
  and deliveries. Compare the observed recipients and surviving copies after
  each step to an independent model. Keep minimized failures and verify
  real process boundaries separately.
- Require equivalent effects from every UI and CLI entry point. Disable new
  moves without disabling containment, cleanup, receipts or authorized reads.
  Block incompatible writers. After restoring an older backup, reconcile
  revocations, erasures and receipts before serving affected data or syncing.
  If current authority cannot be recovered, keep affected data unavailable.

See [release gates](0010-project-identity-and-organization.md#delivery-and-release-gates).
