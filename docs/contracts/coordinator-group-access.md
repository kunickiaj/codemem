# Direct access changes and group state

A coordinator group is open unless `coordinator_group_access` has a row for it. No
command or route writes that row yet. In an open group, everything on this page
works as it did before migration `0067`.

| Change | Open group | Frozen group | Adopted group |
|---|---|---|---|
| Grant a device access to a Space, or repeat an earlier grant request | Allowed | Refused | Refused |
| Revoke access, or remove a device or Team member | Allowed | Allowed | Allowed |
| Change a Space's label or status | Allowed | Allowed | Allowed |
| Change its group, coordinator, manifest, epoch, kind or authority type | Allowed | Refused | Refused |
| Move a Space into the group from another one | Allowed | Refused | Refused |
| Preview, prepare or commit a source attachment | Allowed | Refused | Refused |
| Create a Space | Allowed | Allowed | Allowed, with an empty audience |
| Turn a device on, enroll it again with another key, or unarchive the group | Allowed | Allowed | Allowed |

- The changes in the last row, and turning an inactive Space active, add no
  membership, but they can make an existing one count again. The rules for them in
  a frozen or adopted group come with the change that applies device events to
  audiences, before any group can be frozen.
- A frozen group answers `409 group_access_frozen`. An adopted group answers
  `409 scope_membership_managed`.
- When the tables from migration `0067` don't match their definitions, these
  changes answer `503 scope_membership_authority_unavailable`. Source attachments
  answer `503 source_approval_unavailable`. Revokes still work.
- The check runs in the same transaction or D1 batch as the write, so a group that
  is frozen after the first read is respected. A new Space whose group changed in
  between answers `scope_create_conflict` and can be created again.
- A Space created in an adopted group belongs to that group's coordinator. It gets a
  `coordinator_managed_scopes` row at revision 1 and no audience entries. The
  request is refused if it names another coordinator or authority type.
- A new Space of a frozen or adopted group is refused with `scope_create_conflict`
  if its ID already has memberships.
- A repeated commit of an attachment that is already committed still answers as
  committed. An attempt that was prepared before the freeze can't commit. It
  expires after its normal deadline and can then be cancelled.

`coordinator-group-access-gate.ts` holds the check. `coordinator-membership-writers.test.ts`
lists every statement that writes a Space membership.
