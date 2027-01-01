# Direct access changes and group state

A coordinator group is open unless `coordinator_group_access` has a row for it.
`codemem coordinator group adopt` writes that row. In an open group, everything on
this page works as it did before migration `0067`.

| Change | Open group | Frozen group | Adopted group |
|---|---|---|---|
| Grant a device access to a Space, or repeat an earlier grant request | Allowed | Refused | Refused |
| Revoke access, or remove a device or Team member | Allowed | Allowed | Allowed |
| Revoke access, sent by the [background sharing job](#requests-from-the-background-sharing-job) | Allowed | Allowed | Refused |
| Change a Space's label | Allowed | Allowed | Allowed |
| Change its group, coordinator, manifest, epoch, kind or authority type | Allowed | Refused | Refused |
| Move a Space into the group from another one | Allowed | Refused | Refused |
| Preview, prepare or commit a source attachment | Allowed | Refused | Refused |
| Create a Space | Allowed | Allowed | Allowed, with an empty audience |
| Edit who a Space admits | Refused | Refused | Allowed |
| Turn a device on | Allowed | Refused if it restores access | Allowed if every Space where its access would return still admits it |
| Enroll a device or change its key, turn an inactive Space active, or unarchive the group | Allowed | Refused if it restores access | Refused if it restores access |
| Turn a device off, make a Space inactive, or archive the group | Allowed | Allowed | Allowed |

- In an adopted group, removing a Team member also ends memberships. See
  [Remove a person from a Team](#remove-a-person-from-a-team).
- Some changes add no membership but can make a stored one count again. They are refused
  only when they would do that. "Restores access" means:
  - for a device: it has an active membership in one of the group's Spaces, and it isn't
    already on with the same key
  - for a Space: it has an active membership, or it has no audience in an adopted group
  - for the group: one of its Spaces has an active membership
- That covers every way to enroll a device: by an admin, by an approved join request, by
  any kind of invitation, by owner sign-in and by a rejoin. A new device without such a
  membership can still enroll. In an adopted group, a Team can then give it access. See
  [Give a device access after an event](#give-a-device-access-after-an-event).
- Turning the same device and key on is the one of these that an adopted group can allow.
  See [Turn a device on in an adopted group](#turn-a-device-on-in-an-adopted-group).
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
  device or unarchiving a group when it restores no access. A Space can't be turned active.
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

## Reading a group's state

`GET /v1/admin/groups/:group_id/scopes` returns the group's state as `group_access`: `open`,
`frozen` or `adopted`. It leaves the field out when the state can't be read.

For an archived group, this route and `GET /v1/admin/groups/:group_id/scopes/:scope_id/members`
answer `409 group_archived` unless the request has `archived_group=1`. With it they answer, and
`group_archived` says whether the group is archived. An admin device reads them this way to check
who would get access back before it unarchives a group.

`POST …/members/:device_id/revoke` also accepts an archived group, because it only ends access.
The effects and the rules of a frozen or adopted group are the same as in an active one. An older
coordinator answers `409 group_archived`. Grants, Space changes, invitations, audience and roster
edits and adoption still answer `409 group_archived`.

A device keeps a record of each group that it has seen as adopted, in
`adopted_coordinator_groups`. It treats such a group as adopted from then on, also when a later
answer says otherwise. `readCoordinatorGroupAccess` asks and keeps that record.

## Requests from the background sharing job

An admin device runs a job that compares a Space's members with its local sharing records, and
grants or ends access. In an adopted group the coordinator decides who is in a Space, so it
refuses both.

- The ID of every request from the job starts with `recipient-policy-reconciliation-effect-v1:`.
  Every release that has the job sends it. It tells the coordinator what sent a request. It doesn't protect
  against somebody who holds the admin secret.
- An admin who sends an ID of their own, with the CLI or the API, must not start it that way.
- A revoke with that ID answers `409 scope_membership_managed` in an adopted group, also when the
  membership has already ended or never existed. It stores nothing. A frozen group accepts it.
- The check covers the group of the Space and of the membership, as they are at the write.
- When the group's state can't be read, the job's revoke answers
  `503 scope_membership_authority_unavailable`. Every other revoke still ends access.
- A repeat of a request that committed before the group was adopted still answers as committed.

The job also asks for the group's state before each Project. In a group that is adopted, or that
the device has seen as adopted before, it sends nothing, creates no Space, and adds no local
refusal. Changes that it had not sent yet stay unsent.

A pass that is already running when the group is adopted can finish the one request that it was
about to send, such as creating an empty Space. Once the device has seen the adoption, that pass
adds or lifts no local refusal and moves no memory.

## Preview an adoption

`POST /v1/admin/groups/:group_id/adoption/preview` returns what would change if the coordinator
started to manage who is in the group's Spaces. It works for an open or a frozen group, and
changes nothing but the record of used nonces.

The request needs the admin secret and the signature of a device that is enrolled in the group.
Its body is `{"exports": [...]}`, with the files that
`codemem coordinator group export-refusals` saved on the admin devices. The coordinator doesn't
store them. **It can't check who wrote one.** An export can only end access, refuse a device or
stop the adoption. It can't give a device access to a Space. A stop about a single device goes away
when an export ends that device's access.

| Field | Meaning |
|---|---|
| `stops` | Why the group can't be adopted yet. The other fields are worked out either way, so one preview lists every stop |
| `spaces` | For each active Space: who keeps access (`entries`), who loses it for good and why (`endings`), who is refused for good (`denied_for_good`), and who a Team still has to review (`waiting_for_review`) |
| `teams` | The roster that each Team would get, and the people and inclusions that it can't store yet |
| `archived_spaces` | How many Spaces aren't active. The adoption gives them no audience, so they can't become active afterwards |
| `group_state` | `open` or `frozen` |
| `digest` | Changes when anything that the preview was worked out from changes. The time of an export doesn't count |

- A Space without the coordinator's own ID, or with another one, is a stop. So is an export from a
  device that reaches the coordinator at another URL than that ID.
- `team_not_bound` means that an admin device's Team refuses devices for good, but the coordinator
  has no group for the Team, so it couldn't store them. `codemem coordinator team connect` connects
  the Team through `POST /v1/admin/team-group-bindings`. That gives and ends no access on the
  coordinator.
- `spaces_not_checked` counts the Spaces that an export lacks, and names the first 20.
- **A roster has every device that an admin device excludes from the Team**, also one that isn't
  enrolled or has no ownership record. Such a choice has the `ownership_binding_id`
  `no-ownership-record` and a `key_fingerprint` of 64 zeros. It keeps the device out after sign-in,
  until an admin includes the device. An inclusion of such a device is listed in
  `reviews_left_off` instead, and an admin can include the device after it has signed in.
- All facts come from one transaction or D1 batch.

| Error | Meaning |
|---|---|
| `400 adoption_invalid` | An export has another form or version, is from another group, or two are from the same device |
| `409 group_already_adopted` | The coordinator manages the group already. `plan_digest` is the digest of the plan that was adopted |
| `409 group_partly_managed` | The group isn't adopted, but one of its Spaces has an audience or one of its Teams a roster, even one that can't be read |
| `409 group_archived` | The group is archived |
| `409 group_frozen_for_other_coordinator` | An older version froze the group for another coordinator ID. Cancel the freeze first |
| `409 space_unusable` | The record of the Space in `scope_id` is malformed, or its authority type isn't `coordinator` |
| `413 body_too_large` | The request is larger than 4 MB |
| `413 adoption_too_large` | One of the lists that the coordinator reads is larger than 1.5 MB, for example about 5,000 stored memberships |
| `503 adoption_unavailable` | The tables are missing or damaged, or a record can't be read |

A request can have 50 exports. `coordinator-group-adoption-plan.ts` works out the plan,
`coordinator-group-adoption-read.ts` reads the group, and `coordinator-group-adoption-route.ts`
serves the preview and the adoption.

## Adopt a group

`POST /v1/admin/groups/:group_id/adoption` stores what a preview showed. It needs the same secret
and signature as the preview. Its body is `{"exports": [...], "digest": "..."}`, and it answers with
`group_id`, `commit_id` and `digest`. **It can't be undone.**

- It reads the group and works the plan out again. The digest has to be the one of the preview.
- An export's author can't be checked here either. The admin who signs vouches for the files.
- An admin device older than 0.55 tries to end access that an admin gives later. When the coordinator
  reports `refuses_job_endings: true`, it refuses that, and `codemem coordinator group adopt` shows a
  notice. It asks the coordinator again right before the write. Without that report, it asks the
  admin whether every admin device is updated.
- There is no separate freeze. One transaction or D1 batch first checks that everything the plan was
  worked out from is unchanged, then freezes and adopts the group. If anything has changed, nothing is
  written, and the admin previews again. A group that was left frozen is adopted the same way.
- **It can't give anybody access.** Each device that keeps its access gets an entry of its own. The
  others lose their membership for good.
- Each Space starts at revision 1. So does each Team's roster.
- Only an adoption can put a person on a roster whose removal from the Team is already on record. A
  preview lists a removal that the coordinator lacks in `people_left_off`, with the reason
  `removal_not_recorded`. `codemem coordinator group adopt` records those removals first, after asking,
  and previews again.
- The record of each ending has the actor type `group_adoption`, and its request has `commitId`,
  `adoptionReason` and `teamIds`. It has no `reasons`, so nobody can take it for an ending that an
  admin can undo.
- `denied_for_good` is stored for the Space with the source `adoption`, and for the Team with the
  plan's digest as its evidence.
- The last statement compares what is stored with the plan, and undoes everything if they differ.

| Error | Meaning |
|---|---|
| `403 signer_not_current` | The signing device is turned off, removed or blocked, or has another key now |
| `409 adoption_plan_changed` | Something has changed since the preview. Nothing was stored |
| `409 adoption_stopped` | The plan still has a stop. A preview lists it |
| `503 adoption_unavailable` | The coordinator can't say whether the adoption was stored. A new preview answers `group_already_adopted` with the same `plan_digest` if it was |

The errors of the preview apply too. `coordinator-group-adoption-commit.ts` decides, and `coordinator-group-adoption-write.ts` has the
statements.

## Access that a device refused or removed

A device that knows a group is adopted leaves its memberships to the coordinator. So the
coordinator can still give access that this device refuses, or removed, for one of these reasons:

- The access was taken away on this device and the coordinator never confirmed it.
- A Team's setup or a Team recovery excluded the device.
- The device is excluded in a Team's device review.
- The device's person was removed from a Team.
- A person or Team was taken off a Project on this device, and the coordinator never heard of it.

A device doesn't sync a Space with a device that it refuses. Two of these reasons refuse nothing,
so sharing goes on until an admin ends the access:

- A removal from a Project that the sharing job never acted on.
- **The removal of a person from a Team by itself**, in a Space of a group that this device has seen
  as adopted. The coordinator's member list decides there. Admin devices record different Projects,
  so a check of their own would let one of them share with the person's device while another refuses
  it. That also goes for a Team from the Team setup that includes the device. Such a Team still
  refuses a device that it excludes or hasn't included, a device that was bound again since, and a
  Space with a Project whose sharing with the Team was ended.
  In every other Space, the removal still refuses the person's devices.

For the removed people, the list takes their devices from the coordinator's removals and ownership
records. It has each of these devices that the Space lists on its own, unless access was given again
after the person's last removal. So every admin device shows the same ones. An admin device adds
those that only its own records give to a removed person. It leaves out
[access that an admin kept](#remember-what-an-admin-kept). When this device can't read who a Space
lists, it shows every device of a removed person with access there and also says that it couldn't
check the group. A device is missing when neither the coordinator nor this device knows
whose it is.

On an admin device of an adopted group, a check lists each such device and Space. The
check asks the coordinator for the members and changes no access there:

- `codemem sync doctor` runs the check each time it finds the admin secret.
- The background service runs it when the last one is more than 15 minutes old.
- `codemem status` shows the count from the last check, and the Viewer's Devices tab shows its
  list. Both say how old it is, or that nothing was checked yet. They ask the coordinator nothing.

For each group in the config that this device doesn't know as adopted, the check first asks the
coordinator for the group's state and remembers an adoption. So an admin device without Teams or
shared Projects also gets the list. While no group is adopted, the service asks on every turn. With
an adopted group, it asks about the others together with the check, every 15 minutes. When a state
can't be read, the check is shown as incomplete, and the service also asks again after 15 minutes.

Each line names the command that ends the access. It shows who loses access and asks before it
saves:

| The device has access through | Command | Also ends |
|---|---|---|
| Its own entry only | `codemem coordinator domain access <group> <scope-id> --remove-device <device>` | Nothing |
| A Team, with or without its own entry | `codemem coordinator team exclude <team> <device>` | The device's access to every Space shared with the Team |
| A person that the Space is shared with | `codemem coordinator domain access <group> <scope-id> --remove-person <person>`, with `--remove-device <device>` when the device has its own entry too | Access to the Space for that person's other devices |

For a Team or a person, the line also names them and says what else the command ends. Without a
command, the line says why: the list of the Space or of a Team can't be read, or an ID holds
anything but letters, digits and `_.:@/+=-`, or doesn't start with a letter or digit.

When `--remove-device` takes out a device's own entry and a Team or person still admits the device,
the preview says so, and lists the Teams and people that the Space is shared with. The preview also
names the coordinator that the change is saved on.

Only the coordinator admin secret can list the members of a Space that the device isn't in, so the
check runs only where the device has it: `sync_coordinator_admin_secret` in the config file, or
`CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET`. It uses the coordinator address that sync uses. When the
secret doesn't belong to that address, such as when only an invitation wrote it, the check doesn't
send the secret, and `codemem sync doctor` says why. To read who a Space lists, the check also signs
with this device's key. A secret that is set only for the service isn't seen by a command in another
shell. `codemem sync doctor` then shows the last check on this device if it's less than 30 minutes
old and covered the current coordinator address and groups. Otherwise it says that nothing was
checked. Apart from the devices of removed people, the list covers only what this device's own
records show, so another admin device can list something else.

A device that is off, or that was given access after a removal was saved, isn't listed for that
removal. For a removal from a Project, the two times come from different clocks, so check before
ending access. A Viewer that
listens on the network refuses the list unless the person running it allows admin from the network.

## Edit who a Space admits

In an adopted group, a Space has an audience: a list of devices, people and Teams. The
coordinator gives a membership to the devices that the audience admits and ends the others.
Adopted groups don't exist yet, so these routes answer `409 group_not_adopted` for every group.

| Request | Does |
|---|---|
| `GET /v1/admin/groups/:group_id/scopes/:scope_id/audience` | Returns the audience, its revision, the Space's memberships, and the group's devices |
| `POST …/audience/preview` with `revision` and `entries` | Returns what the edit would change, and a `digest`. Changes nothing but the record of used nonces |
| `POST …/audience` with the same fields, `digest` and `admin_devices_upgraded` | Writes nothing and answers `409 codemem_update_required`, because it names no Projects |
| `POST …/audience/reviewed-projects` with the same fields and `reviewed_projects` | Writes the edit only while the Project records naming the Space are the reviewed ones |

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
| `loses` | Its membership ends. An admin can [add the device back](#add-a-device-back) |
| `lost_access` | Why a device in `loses` has no access although an entry still names it. See below |
| `unchanged` | Keeps its membership |
| `stays_removed` | The audience admits it, but its membership was revoked. An edit makes it active only when the request [names the device](#add-a-device-back) |
| `without_access` | Has its own entry, but is removed, blocked, denied for this Space, refused by a Team that the Space names, or turned off |
| `account_changed` | A device in `gains` whose person has been linked to more than one account. See below |
| `denied_for_good` | Will never be admitted to this Space again, because the edit takes out a Team that has a denial for it. Nothing lifts this |

- A device that is turned off keeps a membership that the audience still allows. It never gets
  a new one.
- A Team that the audience names can also refuse a device. Such a device isn't admitted by any
  entry: not by another Team, its person or its own entry. A Team refuses:
  - a device with a denial for the Team, which is permanent
  - a device that the Team's roster excludes, for as long as it does
  - with `reviewed_allowlist`, a device that the roster doesn't include, when its person is on the
    roster. Removed people stay on it. Including the device ends this
- **So an edit can end the access of a device that another entry admits.** Undoing the exclusion or
  reviewing the device later doesn't give the membership back by itself. An admin then has to
  [add the device back](#add-a-device-back). The preview and the commit list each such device in
  `lost_access`, with `device_id`, `entry_kind`, `entry_id`, `permanent` and a `problem`.
  With `returning_devices` in the request, `permanent` is `true` for `device_refused` only, because
  an admin can add a device back in the other two cases. Without the field it is always `true`,
  because an earlier client can't add a device back:
  - `device_excluded` or `device_not_reviewed`: the entry is the Team that excludes the device, or
    hasn't reviewed it.
  - `device_refused`: the device is removed, blocked, or denied for the Space or a Team. Each entry
    that names it is listed.
- Reading the audience also returns `needs_review`: each device with an active membership that the
  next edit of the Space ends because a Team hasn't reviewed it, as `device_id` and `team_id`. This
  happens when a device gets an ownership record, and its person is already on the roster of a Team
  with `reviewed_allowlist`. An admin can include the device in the Team before the next edit. A
  device of a person who was removed from the Team is listed too, but can't be included any more.
  The coordinator accepts such an edit. The CLI and the Viewer don't send it unless the admin takes
  the device out by name.
- When the stored audience can't be worked out, `needs_review` is `null` and `needs_review_problem`
  has the `problem` and the `subject_id`. When the Teams' data is too large to read, the problem is
  `team_unavailable`, and the subject is one of the Space's Teams.
- The record of each membership that an edit ends keeps the same reasons. They are in `reasons` of
  the receipt's request, in the form that a Team member removal uses. The list is empty when no
  entry names the device any more. The coordinator works the reasons out from what it has stored,
  and the write checks that all of that still holds. A caller can't send them.
- The same record has `audienceRevision`, the Space's audience revision after the edit. An
  audience edit stores the revision it writes. A Team edit stores the current one of each Space,
  not the Team's. While the Space's revision is still the same, nobody has edited its audience
  since the ending. A changed Team roster doesn't show there. A Team member removal, a block, a
  direct revoke and the removal of a device don't store it, and an edit from before it was
  stored doesn't have it either. Codemem 0.55.0 used it to decide whether a Space can be given
  back. No decision depends on it now.
- Whether a device can come back doesn't depend on how its access ended. What counts is
  [what holds when an admin adds it back](#add-a-device-back). A preview shows the stored endings,
  and whoever reads them has to follow these rules:
  - No `reasons` means that the reason is unknown. That goes for a direct revoke, the removal of a
    device, and every edit from before reasons were stored.
  - An empty list means that the device was taken out.
  - An edit never stores `device_excluded` or `device_not_reviewed` for a device that was also
    removed, blocked or denied at the time.
  - The record of a Team member removal names the Team and the person. It can have one of these two
    reasons for another Team. The person's removal from the Team stays, also when the device comes
    back.
  - The record of a block has `blockedDeviceId`, the device that was blocked, also when its list is
    empty. Nothing lifts a block.
  - A block, a denial or a removal can come later, so check what holds now as well.
  - A direct revoke can also come later. It gets its own receipt and audit row, with the epoch of
    the ended membership, and the membership itself doesn't change. So read every receipt of a
    revoke at the membership's current epoch. A later revoke by the background sharing job is
    stored only when the ending has `reasons`.
- `account_changed` lists the `device_id` and the `identity_id`. The edit adds these devices like
  any other, but [an event doesn't](#give-a-device-access-after-an-event). A person counts as soon
  as their links, past and present, name more than one account. Linking the same account again
  doesn't count. The list can include a device whose ownership record names another key than its
  enrollment does, while an event adds a device only when the two keys match.
- A preview also has `warnings`, a list of `code` and `message`. A client shows each message before
  the admin commits. `access_lost` comes with every edit that ends a membership, and
  `account_changed` with every edit that lists a device there.
- A device that the Team includes keeps what other entries give it after its person is removed
  from the Team.
- An edit that takes a Team out of a Space stores a Space denial for each device with a denial for
  that Team, and lists them in `denied_for_good`. They already count for that edit. A roster's
  exclusions and unreviewed devices are not stored, so the audience that is left decides about
  them. An edit always carries the whole audience, so this includes an edit that empties or
  replaces it. A Team can't be deleted, and archiving a Space or a group keeps its audience.
- The commit works the plan out again. It writes only if the plan has the reviewed `digest` and
  nothing it was based on has changed. The check and the writes run in one transaction or D1
  batch. Otherwise it answers `409 audience_plan_changed` or `409 audience_revision_conflict`,
  and the admin previews the edit again. The digest also covers whom each device that loses access
  belongs to, and the key, owner and ownership record of each device that gets access, here and in
  a roster edit.
- **The digest covers every Team that the new or the stored audience names,** because a Team can
  give access later without another edit of the Space. The preview lists them in `teams`, each with
  its `team_id` and `roster`: `device_mode`, `member_identity_ids`, `device_choices`, and
  `removed_identity_ids` for the people on it whose removal is on record. `roster` is `null` for a
  Team without one, or when it can't be read. When one of these has changed since the preview, the
  save is refused, also when nobody would gain or lose access. A preview without `teams` comes from
  an older coordinator, which doesn't check this. The CLI and the Viewer then refuse to add a Team.
- The first edit in a group that adds a device needs `admin_devices_upgraded: true`, which says
  that every admin device runs 0.55 or newer. An older admin device could revoke the new
  membership. The preview says when this is needed, in `needs_upgrade_confirmation`.
- A client doesn't ask the admin for that confirmation when the coordinator reports
  `refuses_job_endings: true` in the Space list, because such a coordinator refuses the old
  device's revoke. It shows a notice that says what the old device still does, and sends
  `admin_devices_upgraded: true`. `readCoordinatorRefusesJobEndings` asks, and the notice is
  `OLD_ADMIN_DEVICE_NOTICE`.
- A client asks again right before it writes, and doesn't keep an earlier answer. The response
  has `Cache-Control: no-store`.
- The answer speaks for the instance that gave it. Every instance that uses the same database has
  to run a version that reports `refuses_job_endings`, also after a rollback.
- Missing or contradictory evidence answers `409 audience_evidence_incomplete` with the
  `problem` and the `subject_id` it is about. It is never read as no access. For example, a
  person can't be admitted while one of their enabled devices has no ownership record.
- If the coordinator can't verify an adopted group's Team removal history, it refuses Space
  audience and Team roster edits. The current audience and roster remain visible. Admins can still
  remove Team members and block devices when the storage for those operations is available.
- One edit can hold 1,000 entries, 50 of them Teams. The group can have 500 enrolled devices, and
  the edit can change 2,000 memberships. A larger one answers `413 audience_too_large`.
  Revoking, removing and blocking have no such limit.
- **A save that takes a person out cancels their pending invitations to the Space,** in the same
  write. Taken out means that the stored audience named them, by their own entry, by one of their
  devices or through a Team, and the new one doesn't. An invitation counts as theirs as it does
  for a Team removal, below.
- When such a person had no device with access, nothing records that they were taken out. The save
  then also cancels the Space's unclaimed invitations to any address that isn't another account's,
  and these may have been meant for somebody else. An address that the person's own account shows
  is cancelled too, also when another account shows it. An address that only another account shows
  is left open. If the person's account comes to show it later, they can claim that invitation,
  and it still needs an admin's approval.
- While the coordinator can't check the invitations, such a save, for a person without a device,
  answers `409 audience_invitations_unchecked` and writes nothing. Every other save is written, and
  cancels nothing it couldn't check.
- A device entry can name a device that was removed from the group. This and the next point are only
  about devices that are no longer enrolled. A device that is still enrolled and has no recorded
  owner is nobody's: its access ends, which is recorded, and no invitation is cancelled for it.
  An invitation sent before that and claimed on that device later can't be approved.
  For a removed device, its owner is read from the
  device's ownership binding and this group's removal records, and counts as a person without a
  device. When those name nobody, or more than one person, the save also cancels the Space's
  unclaimed invitations to every address, except one that only accounts of people whom the Space
  still names show. A claimed invitation of an unknown owner isn't found, and it still needs an
  admin's approval. A save that can't look the owner up isn't written.
- A person whom only removed devices' entries name counts as taken out once any of those entries
  goes, also while another one stays. Their pending invitations are then cancelled, although the
  Space still lists that device.
- The preview and the answer of such a save have `invitations`: `checked`, `cancelled` when
  checked, and `may_be_others`. The `digest` doesn't cover it.
- After `503 audience_unavailable`, a commit may have been applied. Read the audience again.

### What the admin's own device checks

The coordinator can't see which devices an admin device refuses in its own sharing records. So the
admin device checks its own records before it saves an edit:

- It checks each device that gets a new or changed entry, and each device in `gains`. When it
  refuses one of them, it saves nothing in any Space of the change. No option skips this.
- It checks once for the review and again before each Space is saved.
- An admin device without sharing records can't refuse anybody. The review says so.
- A change to several Spaces is saved one Space at a time and stops at the first Space that isn't
  saved. The result says which Spaces are saved, not saved, or not started.
- When the coordinator doesn't answer, the device reads the audience again. If that doesn't show
  whether the edit was saved, the result is `unknown`.

`space-access-edit.ts` does this for the CLI and the Viewer.

`coordinator-space-audience-plan.ts` works out an edit, `coordinator-space-audience-commit.ts`
writes it, and `coordinator-space-audience-route.ts` serves both.

### Add a device back

An admin can add a device back to a Space that it lost, with an ordinary edit. It doesn't matter why
it lost the Space: an edit took it out, it was removed from the group and has rejoined, or the
adoption ended its access. Rejoining alone gives no Space back.

A preview and a save on `reviewed-projects` can carry `returning_devices`, a list of device IDs. The
edit adds back exactly these devices. [A Team edit](#edit-a-teams-roster) can add devices back too. Each has to be one that the new audience admits and whose
membership in this Space has ended. Otherwise the answer is `409 device_not_returnable` with the
`subject_id`, and nothing is written. So a device that is removed, blocked, turned off, denied for
the Space, or refused by a Team that the Space names can't be added back.

With the field, also when it is `[]`, the answer has two more lists:

| List | Meaning |
|---|---|
| `returning` | The named devices. They are in `gains` too |
| `can_return` | The devices in `stays_removed` that a request can name |

Each device in them has:

- `device_id`, `identity_id`, `owner_identity_id`, `key_fingerprint` and `ownership_binding_id`, as
  they are now
- `ended_at`, `recorded_as` and `reasons`: when and how the access ended. `recorded_as` is the actor
  type of the audit row, or `null`. `reasons` is empty when none is on record. Each has a `problem`,
  and `entry_kind` and `entry_id`, which are `null` when the adoption ended the access without a Team
- `earlier_key_fingerprint`: the key in the device's own stored entry, or the one it was last removed
  with, or `null` when neither is known
- `removal`: the latest removal of the device or its key from the group, with `removed_at` and
  `lifted_at`
- `team_removals`: the recorded removals of its person from any Team of the group. They don't stop
  the return, and the person stays out of the Team

The rules:

- **Without the field, the answers and the result are what they were before it existed.** A device
  whose membership ended is only listed in `stays_removed`.
- An earlier coordinator answers `400 audience_invalid` to a request with the field, and writes
  nothing. A client must not leave the field out and try again, because the save would then store
  the list without giving access.
- The `digest` covers the names and everything on record about these devices. When a device was
  removed and has rejoined, changed its key, or lost another membership since the preview, the save
  answers `409 audience_plan_changed`.
- The new membership's epoch is one above the highest of the ended membership's, the Space's and the
  coordinator's clock in milliseconds. An epoch that another device has already stored would make it
  refuse every new grant in the group. After the database was restored from a backup, only the clock
  is above those. It can't be when an admin had set a higher epoch with `--membership-epoch`, or when
  the clock ran ahead before. Then take the device out and add it back again, until the other devices
  accept the group's grants. Later losses add 1 to it, and other devices of the Space keep their epochs.
- When the coordinator's clock is past the year 2099, the save answers `503 coordinator_clock_wrong`
  and writes nothing, so that no such epoch is stored for good.
- The device receives the whole Space again. Memories that it recorded while it was out stay private.

`coordinator-space-returns.ts` reads what is on record and works out the epochs.
`space-access-returns.ts` chooses the names on an admin device: the devices that the change adds, and
those that an added Team or person covers. Other lost devices are only shown.

## Access and filed Projects

Who is in a Space and which Projects are filed in it are written separately. A device in a Space
receives the Projects filed there, so **each of the two is written only against the reviewed state
of the other**. The check runs in the same transaction or D1 batch as the write.

- An audience preview lists the Project records that name the Space in `projects`, each with
  `project_name` and the record's `revision`, sorted by name. The list is not part of the `digest`.
- A save on `…/audience/reviewed-projects` sends that list back as `reviewed_projects`, or `[]` when
  no record names the Space. When a record was added, removed, moved in or out, or written again
  since, it answers `409 audience_projects_changed` and writes nothing. The admin previews again.
  A list holds at most 1,000 records.
- A coordinator without this check answers 404 on that path and writes nothing.
- A roster preview lists the records in `projects`, with one `{"scope_id", "projects"}` for each
  Space in `scopes`. The list is not part of the `digest`. A save on `…/roster/reviewed-projects`
  sends it back as `reviewed_projects`, with `[]` for a Space that no record names. When the records
  of one of these Spaces have changed, it answers `409 audience_projects_changed` with the
  `scope_id` and writes nothing. A list that leaves a Space out or adds one answers
  `400 roster_invalid`. Each Space's list holds at most 1,000 records, and the whole request at most
  512 KiB.
- In an adopted group, only a Project record write that checks the access revision of each affected
  Space can set a Space: `POST /v1/admin/groups/:group_id/project-spaces/reviewed-access`. The other
  record writes answer `409 codemem_update_required`. Deleting a record is allowed on all of them.
  Open groups take every record write.

| Writer | Checks the other side |
|---|---|
| Project record write on `reviewed-access` | Yes: each affected Space's members and access revision |
| Audience save on `reviewed-projects` | Yes: the records that name the Space |
| Team roster save on `reviewed-projects` | Yes: the records that name each Space the edit works out |
| Team roster save on `POST …/roster` | It writes nothing: `409 codemem_update_required` |
| Give-back of a Space on `POST …/audience/give-back` | It writes nothing: `409 codemem_update_required` |
| Audience save on `POST …/audience` | It writes nothing: `409 codemem_update_required` |
| Sign-in, join and enrollment grants, turning a device on, and the adoption commit | No, and they can't. That is accepted because each applies access that an admin has already reviewed |

`coordinator-filed-projects.ts` holds the check on the records.

## Give a Space back

Codemem 0.55.0 gave a Space back with `POST …/audience/give-back/preview` and
`POST …/audience/give-back`. Both now answer `409 codemem_update_required` and write nothing, also
for a preview from before the coordinator was updated. The 0.55.0 command then asks for an update.
[An edit that names the device](#add-a-device-back) replaces them.

## Edit a Team's roster

A Team's roster says which people belong to it, and which of their devices count. Editing the
roster changes the memberships of every Space whose audience names the Team, in the same
transaction or D1 batch. These routes also answer `409 group_not_adopted` for every group today.

| Request | Does |
|---|---|
| `GET /v1/admin/groups/:group_id/teams/:team_id/roster` | Returns the roster, its revision, the Spaces that name the Team, the people removed from it, and the group's devices |
| `POST …/roster/preview` with the whole new roster and its `revision` | Returns what the edit would change in each Space, and a `digest`. Changes nothing but the record of used nonces |
| `POST …/roster/reviewed-projects` with the same fields, `digest`, `admin_devices_upgraded` and `reviewed_projects` | Writes the edit only while the Project records naming each Space in `scopes` are the reviewed ones |

The routes need the same admin secret and signature as an audience edit. The Team must be bound
to the group, or they answer `404 team_not_found`. A Team without a roster reads as revision 0,
and an edit of revision 0 gives it one. The roster has three fields:

- `device_mode`: with `person_all_devices`, all of a member's devices count unless a choice
  excludes one. With `reviewed_allowlist`, only the devices that a choice includes count, and an
  unreviewed device of a member is refused in every Space that names the Team.
- `member_identity_ids`: the people.
- `device_choices`: `{"device_id", "ownership_binding_id", "key_fingerprint", "decision"}`, with
  the decision `included` or `excluded`. A new or changed choice names the device's current key
  and ownership record. A stored choice can be sent again as it is.

A preview and a commit return `scopes`, with `scope_id`, `gains`, `loses`, `lost_access`,
`unchanged`, `stays_removed`, `needs_review` and `account_changed` for each Space that names the
Team. They also return `added_identity_ids`, the people that the edit adds. A preview has the same
`warnings` as an audience edit's.

- A device that another entry of the audience still admits keeps its membership, unless the new
  roster refuses it. An exclusion, or a change to `reviewed_allowlist` without a choice for the
  device, ends its access in every Space that names the Team, whichever entry gave it.
- **Two Teams with `reviewed_allowlist` can review a device one after the other.** An edit that
  includes a device for the first time doesn't end its active membership because another Team of the
  Space still has to review it. `needs_review` of the Space in `scopes` names the device and each
  such Team.
  - The device's person must be on the edited Team's roster, and the Team must have
    `reviewed_allowlist`. The edit adds no membership this way and keeps no other device.
  - It doesn't help a device that is removed, blocked or denied, that another Team excludes, or
    whose person was removed from a Team of the Space. This edit then ends the membership.
  - Any later edit ends it if a Team still hasn't reviewed the device, unless that edit includes the
    device in another Team.
- An exclusion counts for the device ID even after its key or owner has changed. An inclusion
  doesn't: it stops the edit with `team_choice_changed` until the device is reviewed again.
- One Space with missing or contradictory evidence stops the whole edit. The answer is
  `409 audience_evidence_incomplete` with the `scope_id`, the `problem` and the `subject_id`.
  When a Space can't be read at all, it is `503 audience_unavailable` with the `scope_id`.
- The edit leaves the memberships of a Space that isn't active alone, and lists the Space in
  `archived_scope_ids`. They give no access, and the Space can't become active while one of them
  is still active.
- **An edit can't take a person off the roster unless their removal from the Team is on record.** It
  answers `409 member_not_removed` with the person in `subject_id`, whatever the device mode is.
  Without this, a person's unreviewed devices could get in through another entry, and nothing
  would show later that the Team knew the person.
- An edit can't add a person whose removal is on record, and can't newly include one of their
  devices. It answers `409 member_removed`. So a person added by mistake can leave only through a
  recorded removal, and no edit can add them again. The preview of an edit that adds people warns
  about this, with the code `people_leave_only_by_removal`.
- **A removed person stays on the roster.** An edit that leaves them out keeps them, and its
  answer lists them. The Team gives them nothing. With `reviewed_allowlist`, their place
  on the roster is what keeps refusing their unreviewed devices. The refusal ends when the Team
  changes to `person_all_devices`, or in a Space that no longer names the Team. The preview shows
  each device that gains access. Neither change stores a denial or brings back a revoked
  membership.
- The commit works the plan out again and writes only what the admin reviewed, as an audience
  edit does. After another edit of the same Space, it is refused unless it would still change
  exactly what the preview said. A Team edit doesn't change an audience's revision.
- **An edit can add devices back to Spaces that they lost.** `returning_devices` is a list of
  `{"scope_id", "device_id"}`, and the [rules for a Space edit](#add-a-device-back) apply:
  - A device comes back only to the Spaces that the list names it for. In another Space of the Team
    it stays in `stays_removed`.
  - Each of `scopes` then has `returning` and `can_return`. A wrong pair answers
    `409 device_not_returnable` with its `scope_id` and `subject_id`. That includes a Space that
    doesn't name the Team, or that isn't active.
  - The `digest` also covers the revision of each Space that gets a device back. So any edit of that
    Space's audience since the preview refuses the save, also one that changed no membership.
- `admin_devices_upgraded` applies to the group's first added device, whichever kind of edit
  adds it.
- A roster can hold 500 people, removed ones included, and 500 device choices. One edit can
  change 500 Spaces, which can name 50 Teams between them, and 2,000 memberships. The group can
  have 500 enrolled devices. A larger edit answers `413 audience_too_large`, with the number of
  `spaces` and `changes` when they are known.
- D1 can't return a value over 2 MB, so each list the coordinator reads can be 1.5 MB. The first
  list to reach that is usually the stored memberships of the affected Spaces, at about 5,000 with
  36-character IDs. Revoked memberships count too. With `returning_devices`, the records of how
  they ended are read as well, and about 2,500 of those reach the limit.

`coordinator-team-roster-plan.ts` works out an edit, `coordinator-team-roster-commit.ts` writes
it, and `coordinator-team-roster-route.ts` serves both. `coordinator-access-edit-route.ts` holds
the checks that both kinds of route share.

## Give a device access after an event

In an adopted group, some events can make a Team admit a device. The coordinator then adds the
device to the Spaces of that Team, without an admin. No group is adopted yet, so no event adds
access today.

| Event | Stored as |
|---|---|
| A person enrolls a new device by signing in | `owner_enrolled` |
| A device gets its first ownership record, or its person on an enrollment, with its first account link or during device setup | `device_claimed` |
| A device moves to another person | `device_rebound` |
| A removed device rejoins | `device_rejoined` |
| An admin turns on a device that was off | `device_enabled` |

- A Space gets the device when a Team that it names admits it and no Team that it names refuses
  it. Each Space counts alone, so one event can add the device to one Space and not to another.
- When the device's person was removed from any Team that the Space names, the device waits, also
  when another Team of the Space still admits the person. An edit would add the device, because
  there an admin confirms it.
- **Only a Team adds access this way.** When the audience names the person or the device itself,
  the device waits until an admin edits that Space. The preview lists it under `gains`.
- A Space that the device was ever a member of stays as it is. A revoked membership is never made
  active again.
- **An event never adds the first device in a group.** The first edit that adds one needs
  `admin_devices_upgraded: true`, and an event can't ask for it. Until such an edit, every device
  waits.
- **The device's person needs a linked account at that moment.** The ownership record stays when
  the account is disconnected or revoked, but an event then adds nothing. An edit can still add
  the device.
- **After a person's linked account has changed, their devices wait for an admin's edit.** The
  preview names each such device in `account_changed`. This goes for every later device of that
  person too. Linking the same account again changes nothing.
- An event never ends a membership. When it makes a Team refuse the device, the next edit does,
  and until then `needs_review` lists the device.
- An invitation, a join request and an enrollment by an admin add nothing. They refuse a device or
  a key that has an ownership record, and a Team admits no device without one.
- The memberships are added in their own transaction or D1 batch, after the event is stored. It
  uses only what is stored by then. When something refuses the device in between, nothing is
  added.
- **When adding access fails, the event is still successful.** The device has no access then, and
  the next preview lists it under `gains`. Neither the device nor its owner is told.
- Evidence that is out of date about this device makes it wait, and so does a Team without a
  roster. Evidence about another device doesn't matter here, although it stops an edit.
- Each added membership has a receipt and an audit row, whose actor type is `device_event`. The
  row in `coordinator_access_commits` has the kind `event`, the event and the device.

`coordinator-event-grants.ts` holds these rules.

## Remove a person from a Team

`POST /v1/admin/team-member-removals` records that a person was removed from a Team. In an open
or frozen group it writes only that record. In an adopted group, the same transaction or D1
batch also ends the person's memberships in every active Space that names the Team.

- A device belongs to the person when its enrollment or its ownership record says so.
- A device keeps its membership when another entry of the Space admits it: its own entry, its
  person's, or another Team's. No Team that the Space names may refuse it. A Team with
  `reviewed_allowlist` refuses the unreviewed devices of the people on its roster. A removal of
  someone who was never on it ends nothing that another entry gives.
- **An unreviewed device of a removed person loses its access for good**, also when it has its own
  entry. An edit has usually ended it before. It can still be active when the device had no
  ownership record at the last edit and became this person's device afterwards.
- **Access that depends on evidence that is out of date ends for good.** The key, the ownership
  record or the Team's choice that an entry needs may have changed. An edit stops then, but a
  removal is never refused, so the entry doesn't count. A membership that ends is never made
  active again for that device ID, even after the entry is repaired.
- `POST /v1/admin/team-member-removals/preview` with the same body returns what the removal would
  end and writes nothing. An admin can repair an entry it lists, or review a device, before
  recording the removal. Afterwards it is too late.
  The CLI and the Viewer show it before they ask. **An admin device on 0.54 or older doesn't.**
- **A removal can be tied to its preview.** The preview returns a `digest` of every membership that
  would end and why, also of those that `lost_access` doesn't list. A request that sends it back as
  `digest` is recorded only while it would end exactly that. Otherwise it answers
  `409 team_member_removal_changed`, and nothing is recorded or ended. The check runs in the same
  transaction or D1 batch as the write.
- `digest` is optional in the request, and the preview's own request can't have it. A preview that
  returns none comes from an older coordinator, which refuses the field with `400 invalid_input`.
- A removal that was recorded has usually ended what its digest names, so repeating the request
  with that digest answers `409 team_member_removal_changed`. When an answer is lost, list the
  removals to see whether it was recorded.
- **The removal also cancels the person's pending Team invitations** that were created with
  `POST /v1/admin/person-invitations`, for every Team of the group. Approval would refuse them
  because of the removal. An invitation counts as the person's in three cases:
  - Its claim names the person.
  - Its claim names nobody, and the account that claimed it has only been connected to the person.
  - Nobody has claimed it, and it was sent to the verified address of the person's connected
    account. It doesn't count when another person's account shows the same verified address. The
    coordinator only knows the address from each account's last sign-in. If an address has passed
    to somebody else since then, their invitation can be cancelled and has to be sent again.
- An admin still has to cancel the person's other invitations. The coordinator can't recognize
  one that went to another address. Space invitations are cancelled like Team invitations. Repeating
  a removal leaves invitations alone that were created after it.
- The preview and the answer have the same `access` and `invitations` objects. An open or frozen
  group's answer has neither, and its preview answers `409 group_not_adopted`. A coordinator on
  0.55 sends no `invitations`.
- The `digest` doesn't cover invitations. One that expires or arrives after the preview doesn't
  stop the removal. Neither does a problem with the invitation tables: the removal is recorded, no
  invitation is cancelled, and `checked` is `false`.

| Field | Meaning |
|---|---|
| `ended` | How many memberships end |
| `lost_access` | Why a device loses its access although another entry names it: `scope_id`, `device_id`, `entry_kind`, `entry_id`, `problem` and `permanent`, which is always `true`. The `problem` says what is out of date about the entry. `device_not_reviewed` names the Team that hasn't reviewed the device. `device_excluded` names the Team that excludes it. `device_refused` means that a removal, a block or a denial refuses the device whatever the entry says |
| `truncated` | `true` when there are more than the 1,000 reasons listed |

`invitations` holds only numbers, so that it doesn't tell an admin which address belongs to whom:

| Field | Meaning |
|---|---|
| `checked` | `false` when the coordinator couldn't check the invitations. The other fields are missing then |
| `cancelled` | How many invitations the removal cancels. A repeated request counts only those that it cancels itself |
| `spaces_open` | Always `0`. A coordinator that left Space invitations open reported how many |

- Repeating the request ends whatever has become active since. Its answer covers everything that
  this removal has ended.
- The number of Spaces and memberships has no set limit. With a `digest`, the coordinator reads and
  compares all of them, so an extremely large removal can fail on D1. Then nothing is recorded, and
  the same request without the `digest` doesn't have this limit. The roster and the audiences stay
  as they are, and so do memberships in a Space that isn't active.
- An audience or roster edit that was previewed before the removal is refused with
  `409 audience_plan_changed`, unless it would still change exactly what the preview said. An
  audience edit is always refused when the person is on the roster of a Team in its `teams` and was
  removed from that Team.
- When the tables from migration `0067` are lost or don't match their definitions, the
  coordinator can't tell whether the group is adopted. The same goes for damage that appears
  while the request runs. It records the removal, also one with a `digest`, ends nothing and answers
  `503 scope_membership_authority_unavailable`. Repeat the request after repairing the tables.

`coordinator-team-member-removal-access.ts` holds these rules.

### Take out the person's own entries

An adoption gives each device its own entry, and a removal doesn't change audiences. So the admin
device that removes a person also takes their devices' own entries out of the Spaces:

- The person doesn't have to be in the admin device's records. Without a usable record there, the
  preview and the commit read the Team's roster. Somebody on it is named after their device and
  a short ID, which leaves out the start that most people's IDs share. `member_not_found` means that the roster was read and doesn't have
  them. A Team without a roster gives `member_unknown_here`, and a coordinator that can't be
  asked gives `coordinator_unavailable` or `rate_limited`.
- The preview lists each active Space where one of the person's devices has its own entry. It
  finds the devices in the admin device's records, the enrollments and the ownership records.
  When these disagree, it also names the other people, because it may not be this person's device.
- The admin decides about each device in each Space: take it out or keep it. A commit without a
  decision for every one of them is refused.
- The coordinator records the removal first. Then each Space is saved like any other audience
  edit, on its own: one that can't be saved doesn't keep the others from being saved. A Space where
  the edit would now change more than the admin has seen isn't saved. Neither is one where a device
  that the admin device refuses would get access. The preview names such a device. A Space also
  isn't saved when one of the devices to take out may have a new owner since the preview.
- The Spaces are read again at the end. The result is `removed` only when no entry is left that
  the admin didn't keep. Otherwise it is `incomplete` and names what is left. It is also
  `incomplete` when the Spaces can't be read again, even if every Space was saved.
- The Spaces are read one after another. Access that another admin gives while they are read can be
  missed, like access that is given after the removal.
- An incomplete removal can be run again, although the person is already removed. If no entry is
  left by then, the answer is `member_already_removed` with `accessChecked: true`.
- The preview also lists devices with their own entry whose owner nobody knows, and archived
  Spaces, whose audience can't be read.

`own-space-entries.ts` does this, and `team-member-removal-review.ts` calls it.

### Remember what an admin kept

When the admin keeps an entry, the admin device tells the coordinator after the removal is recorded.
The coordinator stores one row for each Space and device in `coordinator_kept_access` (migration
0071), and the list of access that was left doesn't name the entry any more on any admin device.

A row changes nothing else. It doesn't give, extend or protect access, and it doesn't stop a later
removal or block. Only the list reads it. It counts while all of this holds:

- The person hasn't been removed from another Team of the group since, or from the same Team again.
  After such a removal, the entry is listed until an admin decides again.
- The device still has the same entry, with the same key and ownership record, and the same
  membership.
- Every save of the Space since then carried the row on to its new revision. A save by a coordinator
  from before 0071 doesn't. The row also stops counting when carrying it on fails.

The list has no entry without access, so an entry is left out while its device is off or its
membership doesn't count. The admin's answer can't be stored then either. Turning a device off
deletes no row.

A save that takes the entry out deletes the row, right after it is stored. So do the removal or block
of the device, the removal of its enrollment, a direct revoke, and a Team edit or a removal from a
Team that ends the device's membership. None of them fails because of the table. After each of these
other changes, the coordinator waits at most 2 seconds for the delete and then answers. A row that is
still there doesn't count, even after the device gets access again.

`GET /v1/admin/groups/<group>/kept-access` returns:

- `removals`: the number of each person's newest removal from a Team in the group
- `entries`: the own entries of the active Spaces whose device has access now, with
  `membership_epoch`, the Space's `audience_revision`, and `kept_for`, the person for whom the entry
  was kept, or null

`POST` to the same path stores what an admin kept. Its body has `identity_id`, the `entries` as they
were reviewed, `reviewed_removal`, which is the person's number in `removals` at the review or 0, and
`removal_seq` from the admin's own removal. The coordinator stores an entry only when it is the same
as in the review, when the Space hasn't been saved since, and when no removal of the person except
that one was recorded since. When the admin's own removal saved the Space and the coordinator
confirmed that, the admin device sends the revision that this save made. `stored` names the entries
that count as kept. Both requests are signed by an enrolled device and need the admin secret. They
answer `503 kept_access_unavailable` when the table or the history of removals isn't as migrated.

When the answer can't be stored, the removal still succeeds. Its result names those entries in
`stillListed`, unless the coordinator says that the device has no access through them any more. When
the list can't read the whole answer of the `GET`, it leaves nothing out.

An entry that was kept before the coordinator had migration 0071 is listed until an admin runs
`codemem coordinator team remove-person <team> <person> --keep-space <scope-id>` again.

`coordinator-kept-access.ts` holds these rules, and `kept-access-client.ts` sends the requests.

## Turn a device on in an adopted group

Turning a device off keeps its memberships, and turning it on makes them count again. In an
adopted group, the coordinator allows that only when every active Space where the device holds
a membership at or above the Space's epoch still admits it. Each Space is worked out by the
rules of [Edit who a Space admits](#edit-who-a-space-admits), for this device only, as if it
were on. Records about other devices don't stop it.

- When every such Space admits the device, it is turned on. Its memberships move up one epoch
  as for any turn-on, and a Team can then give it access to more Spaces.
- When a Space refuses the device, or can't be worked out, the whole turn-on is refused.
  Nothing changes and no access ends. An admin changes who that Space admits, then turns the
  device on.
- A membership below its Space's epoch gives no access, so its Space isn't asked. An inactive
  Space isn't asked either. Making it active again is still refused while it has a membership.
- The refusal is `409 scope_membership_managed` with `refused_spaces`, a list of
  `{scope_id, label, reason}`. `reason` is one that an audience edit reports for a device it
  doesn't admit, or why the Space can't be worked out. The list is empty when the group is too
  large to check.
- The write first checks that nothing read for this has changed, including that the group is
  still adopted. When something has, the answer is `409 scope_membership_changed`. Try again.
- A Team that hasn't reviewed a device refuses its turn-on, although a device that stayed on
  keeps its access until someone edits the Space or the Team.

## Block a device

A block covers the whole coordinator, for good: the device ID with any key, and the key under any
device ID. In a group that manages its Spaces on the coordinator, the same transaction or D1 batch
also ends the active memberships, in every active Space, of the blocked device ID and of each
device enrolled in that group with the blocked key.

- No entry can keep such a membership, so the block doesn't wait for a review of the audience.
  Evidence that is out of date doesn't matter, and the coordinator sets no limit on the number of
  memberships.
- The receipt of each ended membership stores `blockedDeviceId`, and `device_refused` for each
  entry that names the device. The list is empty when none does.
- An open or frozen group gets no change beyond the block itself. Memberships in a Space that isn't
  active stay as they are, and so do the audiences.
- An enrollment whose stored key ID is the blocked one, but which has another key, isn't affected.
  When one with a new key gets that ID while the request runs, the block goes on record alone, as
  below.
- Repeating the block ends whatever has become active since.
- **The block goes on record even when ending the access fails**, for example because the tables
  from migration `0067` are lost or damaged. The answer is then `503 device_revocation_incomplete`.
  The device is already refused everywhere. Repeat the block after the repair to end its
  memberships.
- An audience or roster edit that was previewed before the block is refused with
  `409 audience_plan_changed`, unless it would still change exactly what the preview said.

`coordinator-device-block-access.ts` holds these rules.
[Device revocations](coordinator-device-revocations.md) describes the block itself.

## Source

`coordinator-group-access-gate.ts` holds the check, and `coordinator-restored-access.ts`
the one for changes that restore access. `coordinator-membership-writers.test.ts` lists
every statement that writes a Space membership or can take a Team out of a Space, and every call
that adds access after an event. `coordinator-enrollment-writers.test.ts` lists every statement
that can leave a device enrolled and on.
