# Coordinator Project moves

**Scope:** The coordinator side of moving each shared Project from an older scope
(`team`, `team_default`, `org`, `client`) to its own `managed_project` boundary,
the mechanism new shares already use (ADR 0007 Decision 2). The move is
automatic and one-way. No build sends a move yet.

The admin device asks the coordinator to move one Project at a time. In one
transaction the coordinator creates the Project's boundary, gives it the older
scope's authorized members with the roles they hold there, and logs the move.
Each device then reads the log, maps its copy of the Project to the boundary and
moves its own memories. Nothing undoes a move. The D1 backup taken before the
deploy is the safety net.

## Trust model

- The devices a person paired, the devices enrolled in the coordinator group,
  admin devices and the coordinator are trusted to follow the protocol. A move
  does not defend against an enrolled device that lies.
- A move must not widen who can read a memory by mistake, must not lose data,
  and must keep out unenrolled, removed and revoked devices.
- Downgrading below 0.50 is unsupported and is announced as a breaking change.

## Storage (migration 0058)

`coordinator_project_moves` keeps one row per boundary, keyed by
`boundary_scope_id`: the group, the older scope, the admin device that asked,
the devices granted as `[{ "device_id", "role" }]` sorted by device ID, the
members the request excluded and members without an SSH Ed25519 key, sorted, and
the time. Triggers refuse
every update and delete, so the log only grows.

A coordinator without migration 0058 answers `503 project_moves_unavailable`. A
coordinator without the routes answers 404. A client treats both as "nothing
has moved".

## Which Projects move

A boundary ID comes from the group and the Project's canonical identity, as for
any new share (`managedProjectScopeId`). Memories with no Project in an older
scope move as one more Project of that scope, shown as "Unassigned". Its
identity is `unassignedProjectIdentity(source_scope_id)`.

**Version gate.** A Project moves only when every authorized member of its older
scope lists the sync feature `project_boundary_migration_v1` in its stored
presence, which a device does once it runs the code that moves its own
memories. Otherwise the move is refused with `devices_not_updated` and the
devices that don't list it yet, so the Viewer can say what it is waiting for.
The gate trusts stored presence: a device that downgrades after it listed the
feature still counts as updated, which is acceptable because downgrading below
0.50 is unsupported. Excluded devices are not copied, so they are not gated.

## Move

`POST /v1/admin/groups/:group_id/project-moves` with the admin secret:

```json
{
  "source_scope_id": "team:g1:default",
  "boundary_scope_id": "managed-project:<64 hex>",
  "device_id": "dev-admin",
  "excluded_device_ids": ["dev-b"],
  "team_removal_seq": 12
}
```

`excluded_device_ids` is required and may be empty: an array of at most 1,000
device ID strings, each non-empty. Duplicates count once. These are authorized
members of the older scope that must not be copied, such as devices of people
removed from the Team or deactivated. The admin device computes the list from the
roster it enforces, and the coordinator does not check it. An ID that is not an
authorized member is ignored. Anything else answers 400
`excluded_device_ids_invalid`.

`team_removal_seq` is required: the group's highest Team removal sequence
(`removal_seq`) the admin device had applied when it built
`excluded_device_ids`, or 0 when the group has none. Team removals don't revoke
the older scope's membership rows, so a removal recorded after the admin device
read its roster could otherwise still be copied. A move whose group has a
different highest sequence is refused with `team_removals_changed`, and the
admin device rebuilds the list on its next pass. A value that is not a
non-negative integer answers 400 `team_removal_seq_required`.

It writes only when all of these hold inside its transaction:

- `device_id` has an enabled enrollment in the group and is not revoked. Its
  key ID is filled in, so its key can be checked against revocations. Otherwise
  the move is refused with `device_keys_missing` naming that device, or with
  `device_not_enrolled` when its key isn't SSH Ed25519.
- The group's highest Team removal sequence equals `team_removal_seq`.
- The older scope is an active coordinator scope of the group, not itself a
  boundary, with at least one authorized member that is not excluded: an active
  membership at the scope's epoch, an enabled enrollment, and no revocation of
  the device or its key.
- Every such member has a filled key ID, so its key can be checked against
  revocations. Otherwise the move is refused with `device_keys_missing` and those
  devices, and it waits like the version gate until the key IDs are filled in.
  The coordinator fills them as devices make signed revocation checks, and a
  SQLite coordinator also fills them when it starts. The copy is never partial.
- A member whose key isn't SSH Ed25519 has an empty key ID that no fill changes.
  It can't sign a request, and the coordinator's scope authorization already
  leaves it out, so the move leaves it out too, doesn't wait for it, and logs it
  in `excluded_devices`.
- A removal record doesn't change what the move copies. A removal deletes the
  device's enrollment in that group only. An enrollment of the same device in
  another group survives with its key ID and is copied like any other member, so
  it keeps the access it has now. A member whose key ID is unfilled can't match a
  removal record: a removal needs every key ID filled, and afterwards the
  enrollment triggers refuse an unfilled one.
- No scope and no membership row exists for the boundary yet. A logged move of
  the same boundary from the same group and older scope is returned with
  `"repeated": true` and nothing is written, whatever exclusions the repeat
  names.
- Every authorized member that is not excluded passes the version gate.

The transaction then creates the boundary (epoch 1, labelled with its own ID).
One `INSERT ... SELECT` reads the older scope's authorized members as they are at
that moment and makes those that are not excluded the boundary's only active
members, with their roles. The transaction writes one membership audit row each
(`actor_type` `project_move`) and logs the move with the granted and the
excluded members. It reads and writes nothing of readiness.

| Status | Body |
| --- | --- |
| 200 | `{ "move": {…}, "repeated": false }` |
| 409 | `{ "error": "project_move_refused", "reason": "<refusal>", "device_ids": [] }` |
| 400 | `{ "error": "<field>_required" }`, `excluded_device_ids_invalid` or `team_removal_seq_required` |
| 503 | `{ "error": "project_moves_unavailable" }` |

Refusals: `boundary_scope_invalid`, `device_not_enrolled`,
`source_scope_invalid`, `source_has_no_members`, `boundary_exists`,
`team_removals_changed`, `device_keys_missing`, `devices_not_updated` and
`changed_during_commit`, which means something the
move read changed before its write and the caller may ask again.
`device_keys_missing` and `devices_not_updated` name their devices in
`device_ids`.

A move record:

```json
{
  "version": 1,
  "group_id": "g1",
  "boundary_scope_id": "managed-project:<64 hex>",
  "source_scope_id": "team:g1:default",
  "committed_by_device_id": "dev-admin",
  "granted_devices": [{ "device_id": "dev-a", "role": "member" }],
  "excluded_devices": ["dev-b"],
  "created_at": "2026-11-29T00:00:00.000Z"
}
```

## What the admin device records

A person removed from a Team stops receiving its Projects once they move, unless
another share still gives them access. Until 0.51 retires older sharing setups,
the person may still receive Projects that have not moved through an older setup.

With migration enabled, the device tries to read the move log before starting
sync. The startup check has a 15-second deadline. If it fails, sync starts with
the information this device already has. The daemon refreshes every 120 seconds
by default (`sync_interval_s`). A memory written after a move is logged and
before the device's next refresh can still go out through the older setup.

Before asking the coordinator to move a Project, the admin device saves the
Project identity and older setup in a local `requested` record. The request
pauses membership reconciliation and boundary provisioning. Sync still treats
the Project as unmoved until the coordinator confirms it. The admin checks that
it can repoint the Project mapping and calculates exclusions and the Team
removal sequence each time it sends the request. Before retrying, the admin
reads the group's move log for that pass. If the log confirms the move, the
admin refreshes Team removals and reads the boundary's current membership.
It does not send another request. If the log
cannot be read, the admin keeps the request without sending or discarding it.
If the log shows no move, the admin resends the request only while migration
is on and drops it otherwise.
Once a current log shows no move, a refusal or a plan that rules out the move
discards the request.

After the coordinator confirms a new or repeated move, the admin refreshes
Team removals before reading the boundary's current members. The same rules
apply before the request and during finalization. An explicit Team link can
carry over. An assumed Team link carries over only if every active member has
an eligible device on the scope. If the current plan would have blocked the
request, the admin finishes with direct shares for the people whose devices
are still members, reactivating existing direct recipient rows as needed.
Only this fallback retires an existing Team recipient that the plan rules
out. The admin does not add a direct
share for someone removed from the linked Team or deactivated. Existing
direct shares retain their policy. Migration-created direct shares cover
the person's active devices except those explicitly excluded from the
linked Team. Ordinary reconciliation removes a device bound to nobody or to
a person who isn't active.

The admin records the recipients and mapping and ends the reconciliation skip
in one transaction. Before ending the skip, the admin derives access from the
written policy and checks that it covers every eligible current member device.
A conflicting mapping or an uncovered device rolls back the transaction and
keeps the skip in place for the next pass. The device
that requested the move can finish it without a local mapping or memory. A
second admin device can take over only if it can identify the Project, because
the coordinator's move log does not contain the Project identity. If another
admin requested the same boundary from a different older setup, the losing
device discards its request. The admin that requested the logged move
finishes it. Devices
without the admin secret cannot reconcile membership, so their local skip
does not need to clear.

- Ordinary reconciliation can restore a membership you revoke by hand between
  the boundary membership read and the recipient transaction because recorded
  recipients decide access, so stop sharing with the person, remove them from
  the Team, or deactivate them to take away the Project.
- Sharing with a person covers their active devices, including a device revoked
  from the older setup, which the pre-move report lists as “will start
  receiving” unless you remove the device in Devices to keep it out.

Recipients are people and Teams, never devices:

- A scope explicitly shared with a Team can give each of its Projects that
  Team as recipient. An assumed Team must already be represented on the scope.
- A device in the scope that is bound to a person outside the Team keeps access
  through a direct share with that person.
- A scope that authorizes a device bound to no person waits, like the version
  gate, until the device is linked to a person or removed. The admin device
  checks this before it asks for a move.
- A Project found in two older scopes is held in 0.50 and listed in the report,
  so each boundary has exactly one older scope in the log.

## How a device learns its Project moved

`GET /v1/project-moves?group_id=<group>`, signed by an enrolled device of the
group, answers `{ "moves": [ … ] }` with every logged move of the group, oldest
first. A device records moves for boundaries it can access, even when it has
no Project mapping. Snapshots and incremental updates in either scope use the
same rule: when the device holds one non-private copy with the same memory key
and stored origin, it keeps the newest revision under the boundary. A recorded
author that conflicts with the stored origin prevents this reconciliation.
An empty origin or the legacy `local` value cannot identify an author, so
those copies follow ordinary sync rules.
If a legacy snapshot omits the origin, the serving device can stand in for
the creator only when the receiver already verified that device created the
memory. The older scope's snapshot rules otherwise apply.
If the device pulled both copies before seeing the move, it compares them when
it records the move. An older-scope arrival can identify its boundary only
when the boundary already holds that memory. Ambiguous arrivals update only
their own scope.
`codemem sync duplicates` lists copies that still share a memory key.

A live version wins a clock tie. A user deletion can replace live content
only with a strictly newer clock. An old-side reassignment marker records
that a memory left the older scope. It cannot remove a live copy, even when
the live copy has an older clock. Older inactive rows without evidence of a
deletion cannot suppress live content. That can make an older deleted memory
reappear. A person can delete it again, while a live memory lost silently is
harder to recover.

Peers that advertise Project move support receive the reason a snapshot row
is inactive: a proven deletion, a reassignment marker, or an unknown cause.
The receiver keeps deletion evidence on the row even if it learns about the
move later. It retains the deletion clock when the creator sends a delete or
serves its own deletion. During a move, a tombstone for the same key and
creator counts as proof only if it has that stored deletion clock or a
matching delete op that was not part of a re-filing. An older backfill could
record both kinds of ops as tombstones. Once the op is pruned, a backfilled
clock alone is unknown. Ordinary sync still uses the existing tombstone rules.

The move rule checks proven deletions in both authorized scopes. A proven
deletion blocks a fresh live arrival at the same or an older clock. It removes
stored live copies only when it is newer than every matching live version,
and it leaves no live copy to re-file. If the same author and legacy key
match multiple live rows without a verified memory identity, the move leaves
those rows readable for manual repair.

A delete targets an attributed copy only when the authenticated sender created
it or the coordinator's retained proofs bind both devices to the same identity
in the copy's scope. The ordinary delete rules still apply to unattributed
copies.

A device remaps a Project only when it still maps to the move's source scope
and the derived boundary ID matches. It then restamps only memories it wrote
itself. A device that was offline during the move learns of it when it next
refreshes. `codemem sync once` and manual sync in the Viewer restamp adopted
Project moves before contacting peers, including when the daemon is stopped.

If a device loses access to a moved Project, it keeps the copies it wrote in
the older scope locally and unsent until the Project is shared with the device
again and restamping can run.

Before restamping, a device saves one private SQLite backup beside its store
as `<store>.before-project-moves.sqlite` and syncs the file and its parent
directory to disk. A backup failure leaves all source memories in place.
codemem keeps this backup until you remove it. Run
`codemem sync migration status` to see the backup path and size, and how many
rows still carry each older scope on this device.

Incremental pulls can continue delivering other memories from the older setup
while these copies wait. The reply's `next_cursor` stops before the first held
copy. A peer can send the reply's separate `scan_cursor` as `scan_since` on its
next request to keep looking ahead. The serving device checks the held window
again on every pull, and the peer never saves the scan position as its
acknowledgement.

The TypeScript types are in `packages/core/src/coordinator-project-moves.ts`.

### Signed attachment history for one legacy source

Add `source_scope_id=<scope>` to the signed GET to read the attachment history
for that source. The signature covers both query parameters. The enrolled
caller must have current access to the legacy source. A managed Project scope
cannot serve as the source.

A successful response has `version: 2`, `complete: true`, ordered `entries`,
and `request_nonce` equal to the request's `X-Opencode-Nonce`. An empty history
has `sourceGeneration: 0`. Responses use `Cache-Control: no-store`. If the
coordinator cannot read the complete history, it returns `503` instead of a
partial result.

## Project discovery

An enrolled device with migration enabled uses signed `PUT /v1/project-inventory` over HTTPS
to replace its list for a group, up to 256 Projects and 64 KiB. Each item names
the older scope, the Git address without credentials, its address style, and an
optional label. Local paths and workspace IDs stay on the device.

The coordinator receives each eligible Project’s Git remote address as Git
records it, without credentials in the user part. Codemem withholds addresses
that look like they contain a secret or a local path. The path in a Git server
URL can name an absolute location on that server. File URLs, home or absolute
paths in scp form, query strings, and fragments are excluded. The fixed `git`
SSH user is represented by the address style.

An admin device reads `GET /v1/admin/groups/:group_id/project-inventory` only
over HTTPS. If the coordinator URL uses plain HTTP, devices skip both inventory
requests. A Project the admin device could find only through a teammate's list
stays in its older setup.

The coordinator checks the reporter's current enrollment and source membership on
write and read. A reporter can leave after the read without changing who
receives the Project: the move transaction copies the source’s current members
and does not rely on the reporter. `0059_add_project_inventory.sql` adds the
inventory on D1.
The coordinator leaves out entries for logged moves when writing and reading
an inventory, even if a reporter submitted an older list.
Different spellings of the same repository in a group wait for review, even when
they come from different older setups. When a move from the inventory adds
recipients' other devices, the Projects view and migration report list the
devices that will start receiving it.
