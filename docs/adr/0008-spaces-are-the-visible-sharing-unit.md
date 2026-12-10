# ADR 0008: Spaces are the visible sharing unit

**Date:** 2026-12-10

**Status:** Accepted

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
lists who receives them. One Project can add a recipient of its own. A person
sorts their devices into groups, and a new device receives nothing from that
person's Spaces until it is placed. Every change to who receives something is
shown before it applies.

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
  groups are managed with devices. Which screen holds the controls for one
  Project's recipients is left to the screen design.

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

### 3. One Project can add recipients of its own

- An extra adds a person, a Team, a device, or a device group for one Project.
  It never removes a recipient that the Space has. A Project that needs fewer
  recipients than its Space moves to another Space.
- The Project stays listed in its Space, marked with its extras.
- A Project with an extra gets a boundary of its own, stored as the
  `managed_project` scope that ADR 0007 introduced. Its members are the
  Space's audience plus the extras. The per-Project move shipped in 0.50.4
  puts it there.
- That move needs every device in the Space on 0.50.4 or later. In a Space
  with an older device, extras are unavailable, and the Viewer names the
  device. The move also has to work on a device connected to two coordinator
  groups (`codemem-qqx6v`).
- Whether a Project's memories sit on the Space's boundary or on its own is an
  implementation detail and has no screen.
- Projects that the opt-in move already put on their own boundaries are placed
  in a Space with the same audience. No memories move back.

### 4. Devices are grouped by their owner

- A device group is a named set of one person's devices, such as home machines
  and employer machines. A device is in one group or in none.
- A group is an audience entry. The reconciler expands it to devices, as it
  expands a Team to its members' devices.
- A new device receives nothing through device groups or device entries until
  its owner puts it in a group or adds it to a Space.
- Access through a Team still follows the Team's device mode from ADR 0005
  Section 2. A Team that reviews devices does not reach a new device until it
  is included. A Team that includes all of a member's devices reaches it at
  once.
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

- A Team's or a person's access is recorded on the Space, or on one Project as
  an extra. Admission reads the same record. A device is never refused a Space
  because of one Project inside it.
- A Space can be shared with several Teams and with people who belong to none
  of them.
- A recipient from outside the Space's coordinator group joins by invitation
  and receives that Space only. They do not see the group's Teams, members, or
  other devices. A Space invitation, and a Team from another group as a
  recipient, both need a new protocol and a security review before
  implementation.

### 6. Every change to access is shown before it applies

- Before a change applies, the Viewer and the CLI list each device, person,
  and Team that gains or loses memories, with counts.
- A change that alters nobody's access applies without a prompt.
- This covers moving a Project between Spaces, editing an audience, editing a
  device group, adding or removing an extra, and any bulk reassignment.
- A path that changes a memory's Space without this review is a defect.

### 7. 0.51 does not retire Spaces

- Withdrawn: refusing to open a store with unmoved Spaces
  (`codemem-lvgba.57.1`), retiring emptied older scopes (`codemem-lvgba.57`),
  and deleting the older scope kinds.
- Kept from ADR 0007 Decision 3: approving a join request grants nothing.
- The Space-to-Project move stops being an upgrade step. It remains the
  mechanism behind Decision 3, one Project at a time.
- A Space is the unit that older clients already sync, so a Space with an
  older device keeps working.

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
- **The sync cost of many boundaries.** Each extra adds a boundary, and the
  cost per sync pass has not been measured.
- **Screen design.** It has its own brief.

## Consequences

### Positive

- The unit on the screen is the unit sync enforces.
- No install has to move its history before a release.
- A Space with a device on an older version keeps syncing.
- A Project identity defect cannot change who receives a memory inside a
  Space.
- An employer-owned or shared machine receives only what its owner placed it
  on.

### Negative

- A Project is stored in one of two ways, on its Space's boundary or on its
  own. The code has to keep both equivalent for the person using it.
- The number of Spaces grows with the number of distinct audiences, because an
  extra can only add.
- Extras wait for every device in a Space to reach 0.50.4.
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

### Spaces with no per-Project recipients

Rejected. Sharing one repository with one person is common, and it would force
a new Space for each exception.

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
