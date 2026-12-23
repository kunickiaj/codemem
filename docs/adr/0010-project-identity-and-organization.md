# ADR 0010: A memory has one home Project and can concern several others

**Date:** 2026-12-22

**Status:** Proposed. Release targets and changes to existing contracts need review.

**Would amend:** [Project filing, ADR 0009](0009-one-coordinator-record-files-each-project.md), decisions 1 and 5.

**Related tasks:** `codemem-0607q` (roadmap), `codemem-0607q.11` (disputed copies)

## Why a session cannot own the assignment

A developer opens a monorepo at its root, fixes a client bug, reads a shared
library and then changes the server deployment. One conversation produced
knowledge about several parts of the system. On another device, the first
sync can put memories from unrelated conversations into one synthetic session.

Today a Feed move can change the session while leaving the memory under
its old name. [Filters](../../packages/core/src/filters.ts) and
[replication](../../packages/core/src/sync-replication.ts) can then use a
different name from [filing](../../packages/core/src/project-space-refile.ts)
and removal. Writing both names on every move would also move unrelated
siblings. A later sync could recreate the disagreement.

## Proposed model

| Question | Authoritative answer |
|---|---|
| Where did the work happen? | The session, checkout and evidence recorded at capture. |
| Where should a new memory start? | Use the existing filing context for shared capture. For local organization, use an explicit choice, an approved mapping or a capture default. |
| Where does this memory belong? | Its home Project. Unassigned is a valid state. |
| Where else is it useful? | Links to Projects, Components and other memories. |
| Which Space currently holds this copy? | The copy's stored scope. |
| Where should the Project be filed? | Its coordinator record in the relevant group. |
| Who can change this copy or receive it? | Authorship, permissions, visibility and current delivery policy, checked independently. |

An offline author may still hold a copy in the previous Space. Deriving its
current scope from the latest record would lose the information needed to
clean up old copies. A Project has at most one intended Space per group.
Keep actual and intended placement separate.

### Identity and names

Give each Project an opaque ID generated once, including offline, an editable
short name, an optional display title and description. Use the ID for links,
assignments and eventually coordinator records. Resolve names in the caller's
visible namespace. Require disambiguation on collisions. A rename preserves
the ID and history. Never recycle an alias into an existing reference.

Use a separate repository ID with verified remote aliases and local checkout
locations. A worktree or different checkout path does not create a Project.
Two independently created Projects with the same name or remote remain
distinct until their owners review a merge. Keep absolute paths local.

The current protocol keys records by group and name. Bind a local ID explicitly
to the coordinator, group and recorded name. Distinguish that binding from
the current record revision and its Space. During compatibility a local rename
changes display only. Show the shared name when it differs. Keep the name
used for filing, peer filters, removal, exports for interchange and replication
unchanged. A missing or conflicting binding cannot fall back to another group.

Before sharing IDs, decide who allocates the canonical ID, how devices adopt
it, how old names resolve and which capabilities protect renames and removals.
Require a unique verified mapping on every affected writer. Refuse ambiguous
operations on mixed versions. Never synthesize shared IDs from names or remotes.

### Separate organization from delivery

First compare the readers without changing their precedence. The
[store](../../packages/core/src/db.ts) can fill missing memory labels from
the session on open. Inventory an untouched backup before opening a working
copy. A populated label alone proves neither intent nor local creation.

For local organization, resolve one home per memory, with three distinct states:

| State | How to read it |
|---|---|
| Assigned | Use the memory's stable Project ID. Keep the source of the choice. |
| Explicitly unassigned | Ignore the session default. A historical copy keeps its Space under [ADR 0008](0008-spaces-are-the-visible-sharing-unit.md). |
| Legacy | Preserve both labels. Use a unique binding for an agreed name, or freeze a missing label's session fallback before changing the default. Flag disagreements and ambiguous bindings for review. |

Display and search may use this home **inside** the set the caller can
already read. Preserve original capture context separately from editable
defaults. If it was lost, record that gap. A reader can organize a received
memory with private links that follow its access lifetime. Those links cannot
replace the author's home. Changes to a filing name, a replicated assignment
or actual placement require [ADR 0011](0011-memory-moves-and-recovery.md).
Never use a local alias or classification to satisfy an access check.

- **Move memory** updates only the selected eligible copy after review.
- **Move session** previews its existing eligible memories and separately
  shows the effect on future captures. Synthetic sync sessions have no
  editable capture default.
- **Rename Project** changes its local label. A bulk reassignment changes
  which memories belong to it and requires a move review.
- **Change Space** changes policy for all authors through the coordinator.

### Start at the repository root

Start with one suggested Project for an unfamiliar repository. Users can
keep all plugins together without any configuration. Do not create a Project
or Component for every directory. Offer a directory picker and a preview of
the affected memories. An optional checked-in mapping can suggest structure
but cannot authorize a write or grant access.

| Repository | Relative directory | Home Project | Optional Component |
|---|---|---|---|
| `example.org/team/suite` | `projects/shop/client` | Shop | Client |
| `example.org/team/suite` | `projects/shop/server` | Shop | Server |
| `example.org/team/suite` | `projects/shop/common` | Shop | Common |
| `example.org/team/payments` | root | Payments | — |
| `example.org/team/ops` | `deployments/payments` | Payments | Deployment |

One Project may have many sources. A directory such as `libs/http` can be
related to both Shop and Payments without making either its exclusive owner.
Components have stable identities within the organization model and inherit
the Project's access limits. Use a separate Project for independent sharing.

1. Honor a user's explicit choice, including unassigned. Preserve capture
   evidence. A repository file can propose mappings for local review only.
2. Use [repository discovery](../../packages/core/src/project.ts) to identify
   the checkout. Match the longest approved directory on segment boundaries.
   Reject escapes, including symlinks. A basename cannot identify a repository.
3. Prefer modifications tied to this observation. A change to the client
   and a read of the server contract suggest Shop, Component Client, plus
   a link to Server. A read alone can suggest a link. Use the working
   directory and repository default when there is no stronger evidence.
4. When all primary matches agree on the Project, keep that home even if
   several Components match. When Projects conflict, propose links and leave
   a new home unresolved. Preserve an existing home until reviewed. Never
   mark a prediction as an explicit choice.

Never assign every observation the session's file list. Apply these rules
offline. No model call belongs on the prompt path.

During 0.53 compatibility, a local alias may differ from the shared name,
but a shared memory cannot have a different local home. Show both labels
for the same Project. Even an approved directory mapping to another Project
can only suggest a private link for shared work. It neither reroutes nor
pauses capture. If the user explicitly requests a different home, show the
filing conflict and refuse that change before writing. Never silently send
an explicitly redirected capture under its old default. Review any local
assignment again before first sharing.

### Restructuring

Users can attach or detach a source, combine or split Components, promote
a Component to a Project, or merge or split Projects. Preview changes to
future capture separately from historical reclassification. Show exclusive
matches, mixed evidence, unknowns and copies outside the caller's authority.
Suggest moving exclusive matches and linking mixed ones. Leave unknowns alone.
Detaching a source affects future classification by default.

For example, promoting Shop's Client to a Project can change future defaults
without moving history. A client-only observation can join a later move
preview. A client/server decision keeps its home and gains a reviewed link.
Keep an operation history with old IDs and membership changes. Redirect
retired IDs only within authorized views. Prevent redirect cycles. Undo
revalidates current access and intervening edits. It cannot retract a
disclosure. [ADR 0011](0011-memory-moves-and-recovery.md) covers changes
to recipients, including changes within one Space.

## Delivery and release gates

### 0.52 stable requires sharing continuity

Delay stable if the upgrade interrupts existing authorized sharing or
widens access without approval. Pausing every disputed copy indefinitely
could interrupt sharing for users who moved or renamed Projects without
ever migrating between Spaces. A warning alone cannot satisfy this
requirement. Full support for new moves can wait.

1. Prevent new disagreements. Check Feed, CLI rename and normalization,
   inventory, mappings, record changes and incoming updates. Refuse unsafe
   changes before writing. Keep the existing wire format and access checks.
   Preserve authorized reads and revocation. Prove
   [containment](0011-memory-moves-and-recovery.md#containment-before-repair)
   across supported writers and replicas, including older versions.
2. Rehearse isolated upgrades from 0.51 with unchanged Projects, prior
   moves and renames, and updates from peers. Compare actual recipients
   by identity for existing memories, later edits and new captures against
   the authorized baseline. Include unassigned, private, split and paired
   cases. Report changes and unknowns separately. Never bypass a permission
   check to reproduce an old delivery.
3. Test previously shared Projects without a coordinator record separately
   (`codemem-dr66m`). Show the reason for any pause and the next action in
   Projects, service status and upgrade instructions. Preview bulk confirmation
   per Project, block unknown changes and report partial results. Verify that
   authorized recipients receive updates after review. If the upgrade
   requires an interruption, delay stable pending an explicit decision.
4. Check the candidate itself. The paused status (#3722) and Sharing review
   correction (#3723, `codemem-qjsjo`) landed after `v0.52.0-rc.5`.
   Neither proves upgrade continuity. Installed feedback has a separate
   release check (`codemem-0tc1.78` and `codemem-0tc1.79`).

### Proposed roadmap

The task numbers below refer to children of `codemem-0607q`. The comparison
of existing readers and recipients (`.1`) informed the
[evidence required for disputed copies](0011-memory-moves-and-recovery.md#evidence-for-continued-delivery)
(`.11`). Containment checks and the upgrade rehearsal follow (`.12` through `.15`).

| Target | Deliverable | Gate or fallback |
|---|---|---|
| Alongside 0.52 | Read-only [storage and evidence inventory](0013-evidence-enrichment-and-retention.md) (`.8`, `.16`). | Report aggregates on copies. Stable does not depend on this work. |
| 0.53 | Local IDs, aliases and defaults (`.2`), then optional mappings, Components (`.3`) and private historical links (`.17`). | Rehearse migration, ambiguous bindings, mixed sessions and rollback. Leave shared names unchanged. |
| 0.53 | Read-only historical review (`.4`) and a file-aware [retrieval comparison](0012-knowledge-links-and-retrieval.md) in shadow mode (`.7`). | Use existing evidence. Neither requires shared moves or changes prompt content. |
| 0.54 or later | Local split, merge, promotion and detach (`.6`). Separately consider opt-in graph recall (`.26`). | Prove undo and access isolation for organization. Require independent retrieval results before opt-in. |
| No committed release | Exact previews (`.5`), shared identity decisions, cleanup, writable recovery and recipient-changing moves (`.18` through `.21`). | Each needs its own authority, compatibility and rollback proof under ADR 0011. Keep unsupported actions off. |
| Experiments | Classifiers (`.9`), source reconstruction, model comparisons, consolidation, archival and compaction (`.22` through `.25`). | Apply the independent [evaluation and lifecycle gates](0013-evidence-enrichment-and-retention.md). No automatic retention change. |
