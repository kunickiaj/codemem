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
| Edit who a Space admits | Refused | Refused | Allowed |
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

## Edit who a Space admits

In an adopted group, a Space has an audience: a list of devices, people and Teams. The
coordinator gives a membership to the devices that the audience admits and ends the others.
Adopted groups don't exist yet, so these routes answer `409 group_not_adopted` for every group.

| Request | Does |
|---|---|
| `GET /v1/admin/groups/:group_id/scopes/:scope_id/audience` | Returns the audience, its revision, the Space's memberships, and the group's devices |
| `POST …/audience/preview` with `revision` and `entries` | Returns what the edit would change, and a `digest`. Changes nothing but the record of used nonces |
| `POST …/audience` with the same fields, `digest` and `admin_devices_upgraded` | Writes the edit |

Each request needs the admin secret and the signature of a device that is enrolled in the
group. `entries` is the whole new audience. An entry is one of these:

- `{"kind": "device", "device_id", "key_fingerprint", "ownership_binding_id"}`. It names the
  device's current key and ownership record, or `null` when it has no record. An entry that is
  already stored can be sent again as it is.
- `{"kind": "identity", "identity_id"}` admits the devices with an ownership record for that
  person.
- `{"kind": "team", "team_id"}` admits the devices that the Team's roster admits.

A preview and a commit return these lists of device IDs:

| List | Meaning |
|---|---|
| `gains` | Gets a membership |
| `loses` | Its membership ends |
| `unchanged` | Keeps its membership |
| `stays_removed` | The audience admits it, but its membership was revoked. A revoked membership is never made active again |
| `without_access` | Has its own entry, but is removed, blocked, denied for this Space, or turned off |

- A device that is turned off keeps a membership that the audience still allows. It never gets
  a new one.
- The commit works the plan out again. It writes only if the plan has the reviewed `digest` and
  nothing it was based on has changed. The check and the writes run in one transaction or D1
  batch. Otherwise it answers `409 audience_plan_changed` or `409 audience_revision_conflict`,
  and the admin previews the edit again.
- The first edit in a group that adds a device needs `admin_devices_upgraded: true`, which says
  that every admin device runs 0.53 or newer. An older admin device could revoke the new
  membership. The preview says when this is needed, in `needs_upgrade_confirmation`.
- Missing or contradictory evidence answers `409 audience_evidence_incomplete` with the
  `problem` and the `subject_id` it is about. It is never read as no access. For example, a
  person can't be admitted while one of their enabled devices has no ownership record.
- One edit can hold 1,000 entries, 50 of them Teams. The group can have 500 enrolled devices, and
  the edit can change 2,000 memberships. A larger one answers `413 audience_too_large`.
  Revoking, removing and blocking have no such limit.
- After `503 audience_unavailable`, a commit may have been applied. Read the audience again.

`coordinator-space-audience-plan.ts` works out an edit, `coordinator-space-audience-commit.ts`
writes it, and `coordinator-space-audience-route.ts` serves both.

## Source

`coordinator-group-access-gate.ts` holds the check, and `coordinator-restored-access.ts`
the one for changes that restore access. `coordinator-membership-writers.test.ts` lists
every statement that writes a Space membership, and `coordinator-enrollment-writers.test.ts`
every statement that can leave a device enrolled and on.
