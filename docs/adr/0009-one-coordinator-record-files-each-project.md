# ADR 0009: One coordinator record files each Project into its Space

**Date:** 2026-12-19

**Status:** Proposed

**Amends:** [ADR 0008](0008-spaces-are-the-visible-sharing-unit.md) (Decision 2)

**Affected areas:** capture, Projects, Sharing, the coordinator, replication scopes, Project moves

**Related tasks:** `codemem-0g44n.15`, `codemem-0g44n.3`

## Summary

ADR 0008 Decision 2 says a Project is in at most one Space. Codemem does not
enforce it. Each device picks a new memory's Space from its own mapping rows,
and moving a Project changes only the memories of the device that runs the
move. One Project's memories can therefore sit in several Spaces, and each
Space's devices receive only part of the Project.

This ADR adds one record per Project on the coordinator. It says which Space
the Project is in, or that it is in none. Every device files
new memories by that record and sends a memory only in the Space the record
names. When the record changes, each author refiles its own memories and every
device drops its copies from the old Space. Spaces do not ship in a release
until this holds.

## Context

### How a memory gets its Space today

- **At capture**, the device resolves the Space from its local
  `project_scope_mappings` rows. A row matches a repository identity, a
  checkout path or a path pattern. Nothing syncs these rows, so two checkouts
  or two devices can disagree. An unmatched memory goes to `local-default`.
- **Save Space in Projects** writes one mapping row on this device and refiles
  only the memories this device wrote. Other devices' memories of the Project
  stay where they were.
- **A Space move** (`moveSpaceProject`) is keyed to one source Space. The
  coordinator stores only opaque assignment ids. Participating devices learn
  the Project name from the initiator over a signed device-to-device channel.
  A device that joins later never learns it, and capture never consults the
  move, so new memories can land in the old Space until the next restamp.
- **Sync** sends each memory only to members of its Space. No memory crosses a
  Space boundary, but nothing keeps a Project's memories together.

The Phase 4 cleanup in ADR 0008 moved Projects by hand on every device that
wrote memories for them. The Spaces list in Sharing then still found a Project
split across two Spaces.

### Without a coordinator

Named Spaces exist only on a coordinator. A device without one has a single
Space, Local only (`local-default`), and shares its shared memories in it with
devices paired through `codemem sync pair`. Every Project there is in the same
Space, so the rule holds without a record.

## Decisions

### 1. The coordinator stores one record per Project

- A record maps a Project name to one Space in the coordinator group. A
  Project with no record is in no Space and stays on the device that wrote it.
  Projects shows it as "This device only".
- The name is the one every memory carries, whoever wrote it. A remote MCP
  write names its Project explicitly or through `CODEMEM_PROJECT` and has no
  checkout. A local write can also name its Project explicitly, and that name
  takes precedence over the remote's.
- The record also lists the Git remotes approved for the Project, normalized
  without credentials. Decision 5 uses them to keep unrelated repositories out.
- The coordinator stores names and remotes in plain text. Its operator can
  read them. Today it sees only opaque ids for moves, though it already stores
  Space labels and device names.

### 2. Only the admin secret changes a record

- Creating, changing or deleting a record changes which devices receive
  memories, so it needs the admin secret, as ADR 0007 Decision 4 requires for
  Space grants.
- Before a change applies, the Viewer and the CLI show the preview that ADR
  0008 Decision 6 requires: each device, person and Team that gains or loses
  memories, with counts. A change whose evidence is incomplete waits for
  review.
- The coordinator keeps an audit entry for each change with a unique effect
  id, as it does for Space membership.

### 3. A device reads only the records for its own Spaces

- A device fetches the records whose Space it belongs to through the same
  device-signed, membership-filtered reads it uses for Spaces today. It never
  learns the Project names of Spaces it is not in.
- When a record leaves a Space, the coordinator keeps a removal notice in the
  old Space. Members of the old Space read it, ordered by the Space's epoch,
  so a device that was offline during a change still learns about it.
- A record change advances the epoch of every Space it touches.
- The admin view reads every record in the group.

### 4. A device sends a memory only where the record puts it

- A device sends a memory in a Space only when its records put the memory's
  Project in that Space and the coordinator confirmed that Space's current
  epoch during the same sync pass. Two peers with the same stale cache cannot
  detect a move from their caches, so a device that cannot reach the
  coordinator sends nothing in that Space.
- A device sends its own memory only when it passes the filing check in
  Decision 5. A memory that fails it stays on the device.
- This rule applies to copies received from other devices as well as to the
  device's own memories, and to snapshot and incremental sync alike.
- Without a coordinator there are no records, and sharing with paired devices
  in Local only works as it does today. With a coordinator configured, a
  memory with no record is never sent.

### 5. Capture files new memories by the record

- When a memory is written, its Space is the recorded Space of its Project if
  this device is a current member of that Space. Otherwise the memory stays on
  this device.
- Capture stores how each memory's name was set: chosen, from a Git remote,
  or from a folder. A name chosen on purpose files by name. That covers an
  explicit Project in a write, `CODEMEM_PROJECT`, and a name someone
  assigned in Projects. A session's repository identity is not evidence of
  how its name was set, because capture records it from the working
  directory even when the name was explicit.
- A name derived from a Git remote files only when that remote is on the
  record's list. A memory from any other remote with the same name stays on
  this device, and Projects shows one review item asking whether to add that
  remote to the record. Adding it is a record change under Decision 2.
- A name derived from a folder without a remote stays on this device. Another
  checkout with the same folder name would otherwise join an approved Space
  without appearing in its preview. Confirming the name in Projects makes it
  chosen, and it then files by name.
- Local mapping rows no longer choose a Space at capture. Checkout paths and
  patterns stop mattering for filing.
- A memory written with no Project stays on this device.
- A receiver refuses an arriving memory whose Space does not match its own
  record for that Project name.

### 6. Copies follow their author when a record changes

- Each device refiles the memories it wrote for that Project that pass the
  filing check in Decision 5: a delete in the old Space and an upsert in the
  new one, as Save Space does today for one device. A memory from an
  unapproved remote stays where it is and joins the Project's review item.
  Members of the new Space receive the refiled copy from its author.
  A memory marked Only me files with its Project like any other, and sync never sends it to another device.
- Every device removes its copies of other authors' memories from the old
  Space when it reads the removal notice. It does not refile them itself.
- A record write also notifies the other Spaces the Project's memories
  already sit in, such as those of a split folded under Decision 8, and their
  members treat it as the Project leaving those Spaces.
- A device moves a memory out of a coordinator Space it is still a member of
  only when it has read a removal notice for the Project in that Space, from
  any change. Each change
  that takes the Project out of a Space notifies that Space, so the latest
  notice always follows the last time the record named it. Without a notice, a
  member holding a copy that refuses the author's cleanup, such as one sent
  before the author had a sync identity, would keep it readable there. The admin device
  names only the Spaces its own database shows, so a memory in a Space it can't
  see stays there and keeps its review item until a write names that Space.
  The author's review prints `set` with `--source-space` for each such Space
  it's still an active member of, for the admin to run. Memories in Local only, and in a Space the device is
  no longer in, move on any change: the device can't send to that Space, so
  its own move changes nothing that Space's members hold. The coordinator lists
  a change to a former member only by the Spaces it is still in, so a notice
  for the Space it left never reaches it.
- A device reads which Spaces it is in after it reads the change, and only then
  moves its memories. Stored memberships can still list a Space the device was
  just removed from, which would leave its memories there. When that read
  fails, none of its memories move, and the change waits for the next sync. A
  snapshot of a Space that holds one of them waits too. Copies of other
  authors' memories still leave on the removal notice.
- A memory whose author is offline reaches the new Space when the author
  returns. A memory whose author is retired does not reach it. The preview
  counts both.

### 7. Older clients block a change instead of leaking

- A client from 0.51 or earlier files by its mapping rows, ignores records,
  and accepts arrivals by Space membership alone.
- A record change is held while any member of an affected Space runs an older
  version. The preview names those devices. The change applies once they
  upgrade or are removed from that Space.
- An older client that was not in an affected Space cannot receive the
  Project's memories, because Decision 4 keeps them out of its Spaces.

### 8. Existing splits are folded once

- On upgrade, each Project whose memories sit in more than one Space, or in
  a Space without a record, becomes one review item in Projects. The owner
  picks its Space, sees the access preview, and confirms. The record is then
  written and Decision 6 refiles everything.
- A memory written before this version has no record of how its name was
  set. It passes the filing check only when the repository identity its
  session recorded is a Git remote on the record's list. The session's
  `git_remote` column is not evidence, because capture leaves it empty for
  some sessions that have a remote. A memory with a missing or local-path
  identity counts as unknown. Any other memory stays on its device and joins
  the review item, which lists each remote with its memory count.
- Released mapping rows (0.51) seed the suggested Space for each review item.
  They are not consulted again after the record exists.
- Committed Space moves become records for their destination Space. The
  separate named-attachment path is then removed.
- Functionality that has not been released changes in place, without
  compatibility layers or migrations.

### 9. Joining a coordinator shows what paired devices lose

- Configuring a coordinator closes sharing without a coordinator. Devices
  paired with `codemem sync pair` stop receiving this device's Local only
  memories.
- Before joining, the Viewer and the CLI list those paired devices and the
  Projects whose future delivery stops, with counts, and the owner confirms.
- After joining, Local only memories stay in Local only. They move only when
  their Project gets a record and the owner confirms its preview.

## Not decided here

- **Filing a new Project into a Space by rule**, such as by Git host
  organization. ADR 0001 deferred it, and it stays deferred. A new Project
  stays on its device until someone records its Space.
- **Space audiences, device groups and recipients on a Space** (ADR 0008
  Decisions 4 and 5). They build on this record and get their own design.

## Consequences

### Positive

- One answer to "which Space is this Project in", the same on every device and
  checkout.
- Moving a Project is one confirmed change instead of one move per device.
- A new device files and receives Projects correctly on its first refresh.

### Negative

- The coordinator operator can read Project names.
- A Project stays on its device until someone with the admin secret records
  its Space, so a new Project is not shared by default.
- Moving a Project waits for every device in the affected Spaces to upgrade.
- Devices in a coordinator Space stop syncing that Space while the coordinator
  is unreachable, even with each other.
- A memory from a retired device never reaches the Project's new Space.
- Two unrelated Projects that someone names the same on purpose share one
  record.
- A repository without a remote is shared only after someone confirms its
  name in Projects.
- A record change makes every author resend its memories of that Project,
  which can be a large sync burst.

## Alternatives considered

### Hashed Project names on the coordinator

Rejected. It hides names from the operator, but every device needs the hash
key. Handing that key to a new device is a second key-distribution path that
needs its own review.

### A record synced between devices without the coordinator

Rejected. A new device learns the record only after its first sync with a
member, and two members can hold different records while they are offline.
It is also the most new code.

### Keep per-device mapping rows and warn about splits

Rejected. A warning admits the rule does not hold and fixes nothing.
