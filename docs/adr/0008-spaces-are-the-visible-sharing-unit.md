# ADR 0008: Spaces are the visible sharing unit

**Date:** 2026-12-10

**Status:** Accepted, amended 2026-12-17 to focus Phase 4 on Space audiences. Phase 4 verified 2026-12-18.

**Amends:** [ADR 0007](0007-one-sync-and-sharing-model-per-concept.md) (Decisions 1, 2, and 3, and the alternative "Keep Spaces as an advanced user choice")

**Related ADRs:** [ADR 0001](0001-project-recipient-policy-boundaries.md), [ADR 0005](0005-authenticated-identity-device-and-membership-lifecycle.md)

**Affected areas:** Viewer (Sharing, Projects, Devices), recipient policy, replication scopes, Team admission, pairing filters, the Space-to-Project move, invitations

**Related task:** `codemem-0g44n`

## Summary

ADR 0007 retired Space and made every shared Project its own sharing boundary.
Applying that to installs with real history meant moving every Space on every
device, and it would not have stopped a new device from receiving everything
its owner has.

This ADR keeps Space as the unit a person manages. A Space holds Projects and
lists who receives them. Projects with different audiences belong in different
Spaces. Owners group their devices. Team access can include new devices
automatically, and Sharing shows when it does. Before access changes, people
see which devices will gain or lose access and why.

The 0.51 retirement of Spaces is withdrawn. Space and device group join the
four concepts of ADR 0007 Decision 1. The rest of ADR 0007 stands: who can
change access, device removal and blocking, people and Teams in Sharing, one
place to accept an invitation, and what remains under Advanced.

## Context

ADR 0007 found that two rules decided who received a memory. People edited
recipients per Project. Sync enforced membership per Space, narrowed by a
project filter on each pairing. The ADR resolved the mismatch by making the
Project the unit for both.

The mismatch was the defect. Either unit removes it, as long as the unit a
person edits is the unit sync enforces.

### What retiring Spaces cost

Releases 0.50.0 through 0.50.5 shipped the per-Project boundary and an opt-in
move from older Spaces.

- **The move has to run on every device of a Space.** Each device upgrades,
  opts in, and confirms each Project. A device connected to two coordinator
  groups cannot take part (`codemem-qqx6v`). One device on an older version
  blocks its Space. 0.51 was going to refuse a store that still held unmoved
  Spaces, so one such device would have held back everyone who shares with it.
- **Most Projects did not need an audience of their own.** On the install that
  prompted this ADR, 30 Projects in two Spaces had two distinct audiences.
- **Project identity became the access boundary.** Five fixes in 0.50.5 (#3178
  to #3182) corrected Project identity and naming defects in sharing and
  admission. Inside a Space, the same defects mislabel a memory and leave its
  audience unchanged.
- **Memories without a Project had nowhere to go.** The move creates an
  "Unassigned" Project for each Space to hold them.

### What was wrong with Spaces

These are the defects this ADR has to remove.

- **Spaces were hidden.** Viewer copy stopped naming them while sync kept
  enforcing them.
- **A pairing filter still decided access.** It narrowed what one device sent
  another, and the Viewer had no editor for it.
- **Team sharing and admission used different units.** A Team's access was
  recorded per Project and admission was checked per Space. One Project that a
  Team could not receive made a device refuse the whole Space.
- **Nothing showed which Spaces a device belonged to.** Membership in a Space
  covers every Project in it. An employer-owned device was an active member of
  a private Space that held family Projects, and its owner found out by
  querying the database. How it became a member is not known.
- **Changing a Project's Space did not say who would gain what.** The Viewer
  showed a general warning about sync authorization. It did not list the
  devices that would receive memories or how many. One batch moved about
  13,700 memories from a Team's Space into a personal one, and its cause is
  still unknown (`codemem-ejvyw`).
- **A Project could sit in two Spaces.** Each memory took its Space from the
  checkout that wrote it.
- **One Project in a shared Space could not go to one more person.** The
  recipient was saved, and sync kept enforcing the Space, so nothing reached
  them until the Project was moved out of the Space.
- **Each device kept one mapping row per checkout path and remote URL**, and
  an unmapped Project fell into a hidden local scope.

## Decisions

### 1. A Space is the unit of sharing, and it is visible

- A Space has a name, the Projects in it, and an audience. An audience entry
  is a device group, a device, a person, or a Team.
- Sync enforces the audience with the existing coordinator membership check on
  the Space's boundary.
- Sharing shows every Space with its audience and its Projects. "Space" returns
  to user-facing copy. "Sharing domain", "scope", and "boundary" stay out of
  it.
- There is one kind of Space. A Space whose audience is only its owner's
  devices is private, and it stops being private when the owner adds someone.
  Nothing is converted or recreated.
- ADR 0007 Decision 1 gains two rows. Spaces are managed in Sharing. Device
  groups are managed with devices. Sharing shows which devices can receive
  each Project and where a pairing filter still limits delivery.

### 2. A Project is in at most one Space

- A Project in no Space stays on the device that wrote it. There is no default
  Space and no fallback scope. Projects shows such a Project as "This device
  only".
- When checkouts of one Project disagree about its Space, Projects shows one
  review item. The Project is not split without the owner seeing it.
- A memory with no Project keeps the Space it has. It needs no placeholder
  Project.
- A coordinator group's default Space becomes an ordinary Space. The
  preference that named a default is removed.

### 3. A Project inherits its Space's audience

- If a Project needs more or fewer recipients, choose a Space with that
  audience or create one. Review the access change before moving the Project.
- Phase 4 defers extra recipients on individual Projects. A second audience
  would require keeping two sets of permissions in sync for every Space edit.
- Existing `managed_project` scopes keep their grants and exclusions. No
  automatic conversion moves their memories or changes their recipients.

### 4. Devices are grouped by their owner

- A device group is a named set of one person's devices, such as home machines
  and employer machines. A device is in one group or in none.
- A group is an audience entry. The reconciler expands it to devices, as it
  expands a Team to its members' devices.
- A new device receives nothing through device groups or device entries until
  its owner puts it in a group or adds it to a Space.
- New Teams include devices their members enroll without a second approval,
  as specified in ADR 0005 Section 2. Existing Teams keep their mode,
  including explicit device review. Show automatic inclusion on the Team,
  in affected Spaces, and before adding such a Team to a Space. Explain that
  a new device can gain access through the Team before its owner places it
  in a group.
- Changing a group, or a Space's audience, changes which devices receive
  memories. It needs the admin secret, as ADR 0007 Decision 4 requires.
- Codemem does not infer whether a device is personal or employer-owned. A
  device's group is whatever its owner chose, and coordinator enrollment says
  nothing about it.
- Pairing filters are retired by conversion, following ADR 0007 Decision 3. A
  filter that group or Space membership can express becomes that membership.
  Any other filter keeps its current enforcement and becomes one review item.
  No filter is dropped while it still blocks something.

### 5. Recipients attach to the Space

- Record a Team's or a person's access on the Space. Admission reads the same
  record. A missing Project grant cannot block admission to the Space.
- A Space can be shared with several Teams and with people who belong to none
  of them.
- Defer invitations and Team sharing across coordinator groups. They need
  a separate protocol and security review to limit access to the invited Space.

### 6. Every change to access is shown before it applies

- Before a change applies, the Viewer and the CLI list each device, person,
  and Team that gains or loses memories, with counts.
- Compare effective access before and after the change. Apply each sender's
  Project filters in the direction sync uses. If one sender blocks a Project
  but another can forward it, show that the recipient can still receive it.
  Distinguish future delivery from copies already received.
- If evidence is missing, show what is unknown and hold the affected change
  for review. Only a verified unchanged audience can skip confirmation.
- This covers moving a Project between Spaces, editing an audience, editing a
  device group, changing Team device coverage, and any bulk reassignment.
- A path that changes a memory's Space without this review is a defect.

### 7. 0.51 does not retire Spaces

- Withdrawn: refusing to open a store with unmoved Spaces
  (`codemem-lvgba.57.1`), retiring emptied older scopes (`codemem-lvgba.57`),
  and deleting the older scope kinds.
- Kept from ADR 0007 Decision 3: approving a join request grants nothing.
- The optional Space-to-Project move is unnecessary for upgrades, Space
  audience edits and Team admission.
- A Space is the unit that older clients already sync, so a Space with an
  older device keeps working.

## Phase 4 acceptance

1. Show an existing Space's Projects, effective recipients and remaining
   filter exceptions. Preview an audience edit with gains, losses and counts.
   Verify that sync enforces the approved edit.
2. Share an existing Space containing two Projects with an existing Team
   that reviews devices. An eligible device receives both without individual
   Project grants. A device outside the audience receives neither.
3. Separately, verify an owner-only Project reaches the intended devices.
   An excluded device holding an old copy cannot forward it to another
   excluded device. Check snapshot and incremental sync, including legacy
   fallback after restart. Unrelated sharing must continue.

An owner-only test cannot prove Team admission. Neither test requires
converting every Space or retiring unrelated sync paths.

### Phase 4 verification (2026-12-18)

These checks ran on one owner's five devices with 0.51.0 and the preview
from [#3441](https://github.com/kunickiaj/codemem/pull/3441).

1. A new Space for all five devices received one repository's Project from two
   authors. Before each move, the preview listed the memories that would move
   and the devices that would gain or lose access. Every device then held every
   shared memory in the new Space and none in the old one. Two devices were
   then removed from an older Space. They reported that Space as inactive,
   stopped syncing it, and dropped the copies they had received from it.
2. An existing Team Space holds several Projects written by three member
   devices. A member device held shared memories from every one of those
   Projects, through Space membership alone. Three devices outside the Team
   held none.
3. An owner-only Project reached the owner's three personal devices. The two
   devices removed from its Space held no copies, so they had nothing to
   forward.

These sync problems turned up during the cleanup. Each is tracked as a
separate bug:

- When a receiving device holds an extra copy of a memory in a Space that the
  sender doesn't belong to, it refuses the sender's whole batch for the Space
  that memory moved to.
- The first sync between two devices that had never synced brought back older
  copies of moved memories as second copies in the old Space.
- When a device removed a copy of a memory locally, it didn't send the delete
  to other members of that Space.

## Not decided here

- **Filing a new Project into a Space by rule**, such as by Git host
  organization or path. ADR 0001 deferred it, and it stays deferred.
- **Everyone in an organization as one recipient**, and roles in place of the
  shared admin secret.
- **A recipient choosing which of their own devices receive a Space.** It
  depends on the signed self-withdrawal route that ADR 0007 deferred. Until
  then a recipient's active devices receive it, subject to Team device review.
- **Whether Teams keep the mode that includes all of a member's devices.** It
  lets a new device receive a Team's Spaces before its owner has placed it.
  ADR 0005 Section 2 requires that an owner can add a device without an
  admin's approval, so removing the mode depends on the same self-service
  route.
- **Extra recipients on one Project.** Revisit this if separate Spaces
  prove impractical for recurring sharing needs.
- **Screen design.** It has its own brief.

## Consequences

### Positive

- The unit on the screen is the unit sync enforces.
- No install has to move its history before a release.
- A Space with a device on an older version keeps syncing.
- Owners can see whether a device receives a Project through a group,
  direct membership or a Team, and where filters narrow delivery.

### Negative

- Each distinct audience can require a separate Space, even for one Project.
- Existing Project grants and pairing filters still need enforcement until
  an approved change replaces them.
- This reverses a direction that 0.50 documented. The user guide and upgrade
  notes that describe moving Spaces into Projects need rewriting, and Space
  management needs screens in Sharing.
- The older scope kinds and Project-to-Space mappings stay in the code.
- Sharing with people outside a coordinator group needs a new protocol.

## Alternatives considered

### Finish retiring Spaces as ADR 0007 decided

Rejected. It requires every device of every Space to move, and it gates a
release on devices their owner may not control. ADR 0007 also leaves two of
the defects above in place: nothing shows which Spaces a device belongs to,
and a change to a Project's Space does not say who gains what.

### Add recipients to individual Projects in Phase 4

Deferred. Sharing one repository with one more person may require another
Space. That cost affects the exception. Maintaining a second audience would
complicate every membership change, including removals.

### Projects only, with saved audiences a person applies to each Project

Rejected. Every Project repeats its audience on screen, and it still needs the
full move.

### A private kind of Space that cannot be shared

Rejected. Two kinds of Space that look alike and behave differently are harder
to reason about than one. The exposure that prompted the idea came from device
membership, which Decision 4 addresses.

### Infer whether a device is personal or employer-owned from enrollment

Rejected. An employer-owned machine can be enrolled in its user's personal
coordinator group, so enrollment does not say which kind it is.
