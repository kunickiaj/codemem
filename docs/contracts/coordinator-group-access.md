# Direct access changes and group state

A coordinator group is open unless `coordinator_group_access` has a row for it. No
command or route writes that row yet. In an open group, everything on this page
works as it did before migration `0067`.

| Change | Open group | Frozen group | Adopted group |
|---|---|---|---|
| Grant a device access to a Space, or repeat an earlier grant request | Allowed | Refused | Refused |
| Revoke access, or remove a device or Team member | Allowed | Allowed | Allowed |
| Change a Space's label | Allowed | Allowed | Allowed |
| Change its group, coordinator, manifest, epoch, kind or authority type | Allowed | Refused | Refused |
| Move a Space into the group from another one | Allowed | Refused | Refused |
| Preview, prepare or commit a source attachment | Allowed | Refused | Refused |
| Create a Space | Allowed | Allowed | Allowed, with an empty audience |
| Enroll a device, turn it on or change its key, turn an inactive Space active, or unarchive the group | Allowed | Refused if it restores access | Refused if it restores access |
| Turn a device off, make a Space inactive, or archive the group | Allowed | Allowed | Allowed |

- Some changes add no membership but can make a stored one count again. They are refused
  only when they would do that. "Restores access" means:
  - for a device: it has an active membership in one of the group's Spaces, and it isn't
    already on with the same key
  - for a Space: it has an active membership
  - for the group: one of its Spaces has an active membership
- That covers every way to enroll a device: by an admin, by an approved join request, by
  any kind of invitation, by owner sign-in and by a rejoin. A new device without such a
  membership can still enroll. It receives no Space.
- The membership isn't revoked instead, because a revoked membership can't be granted
  again. An admin can revoke it directly. This rule then no longer refuses the change.
- While a group is frozen, a device that is off and still has a membership can't be
  turned on. An owner who lost a device's key can't enroll that device ID again with a new
  key. Cancelling the freeze ends both refusals. The other enrollment rules still apply.
- A rejoin answers `device_rejoin_refused` with the reason `retry`, and owner sign-in
  answers `owner_enrollment_unavailable`. They don't name the group's state. If something
  else also refuses a rejoin, the answer can name that reason. Nothing is enrolled in any
  group then.
- A frozen group answers `409 group_access_frozen`. An adopted group answers
  `409 scope_membership_managed`.
- When the tables from migration `0067` don't match their definitions, these
  changes answer `503 scope_membership_authority_unavailable`. Source attachments
  answer `503 source_approval_unavailable`. Revokes still work, and so does enrolling a
  device, turning a Space active or unarchiving a group when it restores no access.
- The check runs in the same transaction or D1 batch as the write, so a group that
  is frozen after the first read is respected. A new Space whose group changed in
  between answers `scope_create_conflict` and can be created again. Rows written to the
  database by hand skip the check.
- A Space created in an adopted group belongs to that group's coordinator. It gets a
  `coordinator_managed_scopes` row at revision 1 and no audience entries. The
  request is refused if it names another coordinator or authority type.
- A new Space of a frozen or adopted group is refused with `scope_create_conflict`
  if its ID already has memberships.
- A repeated commit of an attachment that is already committed still answers as
  committed. An attempt that was prepared before the freeze can't commit. It
  expires after its normal deadline and can then be cancelled.

`coordinator-group-access-gate.ts` holds the check, and `coordinator-restored-access.ts`
the one for changes that restore access. `coordinator-membership-writers.test.ts` lists
every statement that writes a Space membership, and `coordinator-enrollment-writers.test.ts`
every statement that can leave a device enrolled and on.
