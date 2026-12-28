# Coordinator device-revocation admission

**Scope:** Revocation storage, signed-request admission, and optional configured
operator HTTP preview/commit. No automatic revocation-subject backfill, owner
enrollment, or live migration is enabled. Existing public writers and effective authorization reads
check revocation as inventoried below. Durable handler tests cover SQLite and
native D1; mounted runtime tests cover trusted context, transport, and store lifetime.

**Planned for 0.50:** [Device removals](#device-removals-planned-for-050) specifies
a removal that a new invitation can lift, next to the permanent revocation this
document already describes. That section records the reviewed design and its
implementation status. Every other section describes current behavior.

## Subjects and scope

`coordinator_device_revocations` keeps immutable subjects of two kinds:

- `device_id`: prevents that identifier from regaining access through a new key.
- `ed25519_key`: the canonical key ID prevents the same key from regaining access
  through another device ID or SSH text representation.

Subjects apply to the whole coordinator database. Legacy groups, enrollments and
nonces already share that database and have no coordinator-ID tenant boundary.
Browser-auth coordinator namespaces do not partition these records. There is no
caller-selected coordinator, group or Project scope that bypasses the check.

Records retain exact enrollment evidence, an audit actor when supplied, a
server-generated revocation ID and creation time. Audit metadata is not ownership
proof. Records have no foreign keys, expiry, update or deletion operation; the
first record for a subject remains unchanged.

The [canonical key metadata path](coordinator-ed25519-key-identity.md) uses the
standard Buffer decoder in both server runtimes. Legacy text fingerprints and
signature-verifier acceptance remain unchanged.

## Internal recording and queries

The existing admin-authenticated Block preview and commit also accept an optional
`required_removal_id` alongside their existing fields. Compound Remove-then-Block
callers copy this identifier from the verified Remove receipt and supply it to
both actions. It requires the active tombstone with that exact identifier in the
requested group for the requested device. An enrollment cannot substitute for it.
The preview digest binds the selector as well as the exact public key and
fingerprint. Commit checks the same identifier, tuple, unlifted state, and absence
of an enrollment inside the transaction that writes both revocation subjects.
A lifted, replaced, or changed tombstone cannot authorize those writes.

Without the selector, enrollment-first evidence and the existing digest preimage
are unchanged. The selector adds no authority and uses the same admin authentication.
It requires no schema migration.

`createDeviceRevocation` requires the exact current group/device/public-key/
legacy-fingerprint tuple, including disabled enrollments. It records the device
subject and, for a recognized Ed25519 key, the key subject in one transaction.
An opaque fixture or unsupported key can produce only a device subject.

The method is a trusted internal capability, not an authenticated endpoint.
Future management callers must authorize the operator separately; an enrollment
actor hint is not sufficient ownership proof. Removal of the current tuple
prevents creation and exact retry. Already-removed device evidence needs a
separately reviewed path; retained records can still be queried. The planned
path is [revocation from a removal tombstone](#revocation-from-a-removal-tombstone).
Legacy identifiers longer than the 256-character subject limit remain eligible
for signed admission, but this primitive cannot create their device-ID tombstone.
Management must define a reviewed key-only or equivalent path before claiming
such devices can be revoked; it must not silently report success.

`listDeviceRevocations` matches only the supplied subject filters:

- `{deviceId}` returns matching device-ID subjects, not an implicit lookup of keys.
- `{publicKey}` derives the canonical key ID and returns matching key subjects.
- Both fields return their union. An empty query is rejected.

Queries are not permission checks and do not discover all aliases or historical
keys automatically. Future management and discovery code must use the relevant
key as well as the device ID; inspection alone cannot authorize access.

## Atomic signed-request admission

First-party signed coordinator requests must call `recordAuthorizedNonce`, not
the retained low-level `recordNonce` compatibility primitive. Signature validation
occurs first; unsigned or invalid signatures cannot probe revocation status.
Custom coordinator stores must implement the new required storage methods; there
is no optional fallback to the old nonce primitive.

Nonce insertion checks the current exact enrollment key, enabled state,
unarchived group and both revocation subjects in one guarded SQL operation.
SQLite and D1 execute insertion and denial classification in one transaction.
The insertion is the admission point: a prior committed revocation denies the
request; already-admitted work is not retroactively cancelled.

Successful insertion returns `recorded`. Denials distinguish replay, revocation,
missing or changed enrollment, disabled device, and missing or archived group.
A zero-row insertion never becomes success through a later read. A valid
signature on a revoked device returns `403 device_revoked` on legacy signed
routes. Account-link routes preserve their existing masked
`auth_link_unavailable` denial instead of exposing this detail. Bad signatures
retain their existing rejection behavior.

Backend exceptions or incomplete results reject with the fixed error
`device_revocation_incomplete`. This prevents raw database diagnostics from
crossing the boundary. An unconfirmed write is not proof that nothing changed;
the caller must reconcile rather than claim success or rollback.

The actual Worker entry now uses the standard `node:buffer` metadata bridge.
Only that supported builtin is added to the bundle import policy; other blocked
Node modules, native packages and assets remain blocked. Node compatibility flags
are unchanged, and native tests and bundle checks gate this integration.

## Direct enrollment and re-enable guards

Direct enrollment/upsert and `setDeviceEnabled(..., true)` now check device-ID
and canonical-key subjects in the statement that changes the enrollment. A
separate pre-read is not permission to write. SQLite direct enrollment runs in
an immediate transaction; D1 uses a guarded insert/upsert.

D1 captures enrollment input values before asynchronous hashing. Enabling also
pins the public key read for that device and compares it in the guarded update;
revocation or key drift cannot enable a different unchecked key. An enable denial
returns `false`, while an enrollment denial uses the fixed `device_revoked` error.
Existing authenticated admin/join acceptance paths translate that error to 403
where the shared enrollment primitive can reject it.

Disabling, removal, raw fingerprints, and existing Identity-conflict checks retain
their behavior. With no revocation subjects, ordinary enrollment remains unchanged.
Removing an enrollment does not remove retained revocation subjects.

The shared synchronous SQLite enrollment primitive also protects callers already
inside a transaction. Invitation/join batch consumption, retries, and
bootstrap/controller/link/group-grant authority writes have their own checks,
described below; they do not rely solely on this shared primitive.

### Turning a device on

Only the admin enable action, `setDeviceEnabled(..., true)`, turns a device on.
Every other writer refuses with `device_disabled` and changes nothing while the
group has a disabled enrollment with the same device ID or the same key. That
covers every kind of invitation, join approval and direct admin enrollment. An
invitation that needs approval creates no join request. The statement that writes
the enrollment checks this itself, so a device that is turned off after the first
read is refused too. HTTP answers are `403`.

- `device_revoked`, `device_removed` and ownership refusals can be returned
  instead when they apply as well. A team-member, add-device or Project invitation
  for a device ID that is enrolled with another key answers
  `invite_identity_conflict`.
- On D1, an admin can turn a device off after its acceptance committed and before
  the answer is sent. The answer is then `device_disabled` too, but the invitation
  stays bound to that device and the enrollment stays, turned off. Once an admin
  turns the device on, the same device can repeat the acceptance.
- The key is compared by its canonical key ID. An enrollment without a stored key
  ID is compared by its exact key text.
- Other groups are not affected.
- A removal deletes the enrollment, disabled or not, and the removal record then
  decides how the device can return. A rejoin leaves out a group where another
  device ID with the same key is disabled, with the reason `device_disabled`. The
  rejoin lifts that group's removal with the others, as it does for every group
  that it leaves out, because a removal that is active in any group refuses the
  key everywhere. No removal then names the device in that group, so a later
  rejoin does not bring it back there.
- The admin action turns on a device that has an ownership binding when the binding
  has the same device ID and canonical key as the enrollment, and the enrollment
  names no person or the person in the binding. It changes no key, person or
  binding. Any other binding for the device ID or key refuses it with
  `device_ownership_requires_verified_identity`, also when the binding is added
  after the first read. Don't remove such an enrollment just to bring the device
  back. "Lifting a removal by owner sign-in" needs a binding for the same device ID
  and key, and a removal that names the device ID with another key also stops the
  device that has the binding from signing in again.
- A frozen group refuses the admin action while the device has a membership there. An
  adopted group checks every Space first. See
  [Turn a device on in an adopted group](coordinator-group-access.md#turn-a-device-on-in-an-adopted-group).
- Turning on a device that is off also raises `membership_epoch` by one on each of
  its active memberships in the group's Spaces, in the same transaction or batch,
  including Spaces that are archived. The member list leaves out a device that is
  off, so a client that refreshed in the meantime stored the membership as revoked,
  and it accepts the device again only at a later epoch. Until then the client
  refuses the whole list of the group.
  - A repeated enable raises nothing, and neither does an enable that is refused.
  - An ended membership is never touched.
  - A membership below its Space's epoch gives no access and is left alone. So is
    one at `2^53 - 1`, the highest epoch that clients accept.
  - It writes no receipt and no audit row, because nobody's access was decided.
  - Requests that depend on the earlier epoch have to be made again. A revoke that
    names an epoch must name a later one, and a revoke without an epoch always works.
    An approved source attachment that includes the device is refused with
    `stale_approval` and needs a new approval.
  - Released clients name epoch 1 when an admin device sets up a Project's Space. For
    an active membership, a grant whose epoch is below the member's and not below the
    Space's is handled as a grant that names no epoch: the membership keeps its epoch,
    and the role, `updated_at`, the receipt and the audit row are written as usual. A
    new grant below the Space's epoch and any grant of an ended membership are still
    refused. As for every grant, a repeat with the same effect ID and request gets the
    first answer again and writes nothing, also when the device is off by then or the
    Space's epoch has risen. It gives no access.
- An owner enrollment inserts only new devices and refuses any enrolled device ID
  or key.

`coordinator-enrollment-writers.test.ts` lists every statement in the source and
the migrations that can write an enabled enrollment, and fails when one is added.

## Recipient invitation guards

Team-member and add-device invitation acceptance checks both the recipient and
the recorded inviter. Each check uses the device ID and the canonical key derived
from its actual public key. Inviter key evidence comes from the current enrollment,
including disabled rows; no historical invitation-time key is inferred after removal.
A retained inviter device-ID subject still denies acceptance after removal.

SQLite checks participants inside an immediate transaction, guards enrollment and
identity repair at their writes, and rechecks before returning. A denial rolls back
the invitation binding, enrollment, and any grant created in that transaction.
D1 pins the inspected invitation and current inviter tuple in each sensitive
statement, including binding, enrollment, identity repair, and grant recovery.
A zero-row binding cannot authorize a downstream statement by itself.

Already-bound retries must pass the same participant checks. Missing or disabled
inviters retain the existing no-grant behavior unless a revocation subject applies.
Changed D1 evidence fails closed instead of silently switching to a different seed.
Recipient acceptance maps `device_revoked` to 403 after normal invitation validation;
inspection responses remain unchanged.

D1 acceptance and later repair/recovery can span separate commits. A revocation
that arrives after a successful batch prevents later protected writes and success,
but does not undo that earlier batch. Callers must not describe such rejection as
proof that no state changed. Existing grants and their history remain intact.

## Project invitation guards

Project invitation consumption and bound retries check recipient and current
inviter device-ID/canonical-key subjects too. The write predicates pin the reviewed
Project intent, operation, invitation evidence, current inviter tuple, and exact
recipient binding. Changed evidence cannot silently authorize a different seed
or recipient. Each D1 binding, enrollment, grant, and identity-repair statement
owns its guard; a zero-row binding is not permission for later writes.

SQLite uses an immediate transaction and final participant checks, so denial rolls
back its acceptance effects. D1 can reject after a prior batch committed; later
denial is not proof of rollback. Existing grants and historical records remain
untouched. Missing/disabled inviters retain no-grant behavior unless revoked, and
removed historical inviter keys are not inferred. Existing Project acceptance
maps `device_revoked` to 403 after normal invitation validation.

D1 denial checks the pinned revocation subjects before inspecting fresh state.
Revoking that captured inviter key still produces `device_revoked` if the
enrollment is removed or rotated before execution; it does not become a generic
incomplete response merely because the current enrollment no longer holds that key.

## Join approval guards

Pending join approval checks the requested device's ID and canonical key and,
when issuing a bootstrap grant, the current enabled seed's ID and canonical key.
Seed authority remains current enrollment in the same group with a different
device ID; a reviewer name or actor hint does not prove ownership.

SQLite reads pending state inside an immediate transaction. Enrollment, optional
grant, and the conditional status transition share that transaction. D1 requires
an atomic batch for approval, pins the request and seed evidence, and chains each
writer to the previous statement's affected-row count. An approved status with
the same timestamp is not proof that this invocation won the pending transition.
Lost transitions return the existing `_no_transition` result without granting
authority. Denial remains available for revoked pending devices and on D1 adapters
without batch support; already-reviewed requests retain their existing precedence.

The API returns fixed `503 join_review_unavailable` when atomic approval is not
available and `503 join_review_incomplete` for stale or unconfirmed outcomes.
Applicable device revocation retains `403 device_revoked`. SQL assertion failures
abort the batch for detected evidence drift; database diagnostics are not returned.
Malformed receipts and synthetic triggers that suppress a write without raising
a SQL error can produce an incomplete response after commit. That response is not
proof of rollback, and callers must reconcile current state rather than retry as
though nothing changed.

## Trusted Identity-group grant issuance

Issuance and exact retry derive a canonical key ID from the actual current
controller enrollment. Both SQL operations independently check device-ID/key
subjects and pin the enrollment key, fingerprint, Identity, and group alongside
the existing controller evidence. D1 cannot authorize a write from an earlier
pre-read after that tuple changes; SQLite derives the key inside its immediate
transaction.

A revoked or changed source returns the existing `grant_authority_unavailable`
rejection. Invalid input retains `invalid_grant_input`. Backend exceptions use
the fixed `identity_group_grant_write_incomplete` error rather than database
details; an unconfirmed write is not proof that no grant was committed.

Already-issued grants remain independent of their former source device. Listing,
revision comparison, and explicit grant revocation do not depend on that device's
current enrollment or revocation state. Source-device revocation blocks issuance
and success retries, but does not silently revoke transport grants or memberships.

## Current controller authority

Controller attestation creation, exact retries, snapshot-aware retries, and active
lookups now check device-ID and canonical-key revocation subjects. Each operation
derives the key from the actual enrollment and pins its group, device ID, key,
fingerprint, and Identity in the final SQL. A pre-read cannot authorize a later
insert or active result after that tuple changes.

Existing reviewed evidence and ownership requirements remain intact. Creation and
retry retain their existing rejection codes; unavailable active lookups return
`null`. Ordinary active-read Identity eligibility is unchanged, including an
unassigned enrollment later binding to the same attested Identity. Snapshot-aware
review retries still require the exact reviewed snapshot.

Stored attestations, account links, browser sessions, and already-issued grants
are not deleted or silently revoked. D1 can insert an attestation before a later
active lookup detects revocation; its incomplete result does not imply rollback
of that earlier insert.

Account-link creation/finalization reconstruct controller authority in separate
SQL; active-controller lookups alone are not permission for their later writes.

## Reviewed account-link authority

Existing first-account linking now guards attempt creation, exact creation retry,
and final consumption against device-ID/canonical-key subjects. Authority metadata
comes from the actual enrollment. The final SQL pins its group, device, exact key,
fingerprint, and nullable Identity alongside the controller Identity, attestation,
review receipt, and revision captured before hashing.

These checks add denial conditions; they do not replace ownership or completion
proofs. Both runtime-verifier and completion-secret hashes, exact signer binding,
confirmed state, configuration, expiry, and existing browser/OIDC proofs remain
required. Consumption, account-link insertion, and the redacted audit event remain
atomic, with downstream effects tied to this invocation's fresh link ID.

Revocation or tuple drift before the guarded write cannot create a new account
link. Existing masked errors and status codes remain unchanged. Already-finalized
receipts are historical results, not proof of current device authority; stored
links and browser sessions are not silently revoked or deleted. A write accepted
before later revocation is not retroactively undone.

## Standalone raw bootstrap issuance

Standalone grant creation checks both participant device IDs and canonical keys
from their current enrollments when available, including disabled enrollments.
The INSERT pins each captured key/fingerprint/Identity tuple or the absence of an
enrollment. D1 cannot silently use a participant that appeared or changed during
hashing; SQLite performs capture, hashing, and insertion in an immediate transaction.

Raw grant records are not authorization. Existing no-revocation creation behavior
for unenrolled, disabled, or identical participant IDs remains unchanged. No
historical key or ownership is inferred from a fingerprint, actor hint, or stored
grant. Retained device-ID revocation still denies creation after enrollment removal.

Subject denial uses `device_revoked`; stale evidence and unconfirmed failures use
the fixed `bootstrap_grant_write_incomplete` error. D1 returns only its own guarded
INSERT result, not success reconstructed from a later raw read. After a lost D1
receipt, neither an incomplete response nor a subsequent `device_revoked` denial
proves that no grant was committed; callers must reconcile current state.

Existing raw reads, history, and explicit grant revocation remain unchanged.
Current authorization of both participants is required in signed/admin lookup
paths; raw issuance guards alone do not close bootstrap access.
These writer slices do not enable public revocation management, new owner
enrollment, durable ownership, or a live authentication configuration.

## Current bootstrap authorization read

`getBootstrapGrantAuthorization` is a required store capability, separate from raw
inspection. It accepts a grant ID, server-trusted time, and optional seed constraints
from verified request admission. Its authorized result carries version 1, the grant,
and both current enrollments from the final SQL decision—not from earlier snapshots.

The decision requires an unrevoked, unexpired grant, an unarchived group, both
participants currently enrolled and enabled in that group, and no device-ID or
canonical-key revocation. It derives both key IDs from actual enrollment keys and
pins the captured grant fields and participant tuples across hashing. Changed
evidence cannot silently authorize a replacement key. Invalid expiry dates fail
closed. Authorization requires an ISO timestamp with seconds and an explicit `Z`
or numeric timezone offset; timezone-less and free-form dates fail closed rather
than expiring at different instants on different hosts. Backend or unconfirmed
results use `bootstrap_authorization_unavailable`.
Calendar dates, clock times, and timezone offsets must have valid components;
overflow values such as February 30 or `24:00:00` are rejected before parsing
can normalize them into a later expiry.

Missing grants or mismatched seed expectations retain `grant_not_found`; missing
or disabled participants use `seed_enrollment_not_found` or
`worker_enrollment_not_found`. Other denials distinguish grant revocation, expiry,
group archival, and participant device revocation without database diagnostics.
Raw records, history, and explicit grant revocation remain independently readable.
Incomplete enrollment metadata, including empty fingerprints or creation times,
also fails closed as unavailable without changing raw inspection.

Both single-grant API lookup routes authenticate before this read. The signed
route constrains the decision to the actual key and fingerprint used during
request verification; the admin route independently checks both participants.
No optional raw-getter fallback can substitute for the authorization decision.

Successful lookup responses require `authorization_version: 1`, `grant`,
`seed_enrollment`, and `worker_enrollment`. The viewer checks the version, both
enabled enrollment tuples and fingerprints, group/device bindings, strict expiry,
and its freshly read local seed key before recording a nonce or trusting the peer.
Malformed or unversioned responses fail closed with the existing generic peer 401.

Older coordinators must be upgraded before a new viewer can admit a new bootstrap
connection. Ordinary local use and already configured direct-peer authentication
do not require this response version. Raw grant listing and explicit revocation
remain separate from authorization.

Lookup denial statuses are 404 for missing grants, missing/disabled participants,
or mismatched seed constraints; 403 for grant revocation, expiry, or device
revocation; 409 for group archival; and 503 for unavailable or unconfirmed
authorization. Invalid signed requests retain their existing admission errors and
never invoke the authorization read.

## Revocation-aware peer discovery

`listGroupPeers` omits candidates with a coordinator-wide device-ID or canonical-key
revocation. Omission includes their key, fingerprint, addresses, and capabilities;
raw enrollment inspection and retained grant/history records are unchanged.

Discovery captures enabled candidate tuples and derives key IDs from their actual
public keys. The final SQL read pins those tuples and checks current revocations,
then joins current presence by both group and device ID. Changed or removed
candidates are omitted rather than silently authorizing replacement keys. SQLite
keeps capture, synchronous hashing, and the final read in one transaction; D1
copies every tuple before hashing and uses a single guarded final read.

Healthy enabled peers with missing or expired presence remain visible as stale,
with empty addresses. Results retain device-ID ordering. Opaque legacy keys retain
device-ID-only checks. One JSON parameter carries captured tuples without a new
schema or a variable bind count for large groups. Backend per-value size limits
still apply; oversized reads fail closed rather than silently truncating peers.

The public route authenticates and rate-limits the requester before discovery.
Unconfirmed backend responses or discovery failures return the fixed
`peer_discovery_unavailable` error with HTTP 503, without database diagnostics.
This is a fresh discovery snapshot, not a permanent permission or immediate
revocation of already cached direct-peer trust.

## Revoked marks in admin device listings

`GET /v1/admin/devices` adds `revoked: true` to each enrollment whose device ID or
canonical key matches a revocation subject. The coordinator reads all subjects in
one bounded query and fails open: a missing store method, a failed read, or more
than 5,000 subjects leaves enrollments unmarked, as older coordinators return them.
The viewer keeps the mark only when it is exactly `true`. The device inventory then
reports `retired` for any evidence group with a marked enrollment. That state
outranks setup and review states, suggests no Identity, rejects binding with
`device_retired`, and counts the device in Devices' revoked total instead of
listing it.

## Pinned-peer revocation check

`POST /v1/peers/revocations?group_id=<group>` lets an enrolled, enabled device ask
which peers it already pinned are revoked. The request uses the same device
signature, nonce admission, and rate limits as `/v1/peers`, with the JSON body
`{ "peers": [{ "device_id": "...", "public_key": "..." }] }` and at most 25 peers.
The key may be omitted for an ID-only check, and the list may be empty.
With a supplied key, each entry checks both revocation subjects, so a revoked
device ID with any key and a revoked key under any device ID both match.
The reply is `{ "version": 1, "revoked": [...], "removed": [...],
"enrolled": [...], "removal_seq": <integer> }`. The matching rules are specified
under [Removed peers in the pinned-peer check](#removed-peers-in-the-pinned-peer-check).
Readiness, the maximum sequence and the entries come from two reads in one
statement batch, independent of the number of entries.

Any enrolled device can learn whether a device ID or key it names is revoked
anywhere in the coordinator database, including devices outside its own groups.
The reply carries only requested IDs and the sequence, with no key, group,
revocation evidence, actor, or time. Device IDs use the same
rules as revocation subjects. Malformed lists return `400 peers_invalid`, and a
failed or incomplete snapshot returns `503 peer_revocation_unavailable`.
After successful signed admission, rate limiting and parsing, the route calls
`fillEnrollmentKeyIds({ limit: 200 })` once. It never loops. The subsequent
snapshot determines readiness. Missing removal storage or triggers, or any
remaining null enrollment key ID, returns the same 503 instead of a partial reply.

The sync daemon runs this check at the start of each coordinator refresh, before
presence and peer lookups, because those fail when any one group rejects the
device. It checks every
`sync_peers` row with a stored key and any trust provenance, skipping rows whose
IDs or keys the coordinator would reject. It tries each configured group until one
authorizes the request, so a disabled or removed enrollment in one group doesn't
block the check. It deletes each confirmed peer's row and both replication cursor
tables in one transaction, and ignores IDs it didn't send. Any other failure keeps
every pairing for the next refresh. A 404 means the coordinator predates the check.
Other failures log one sync daemon warning until the result changes. The saved
public key of the removed peer stays in `memory_retirement_peer_trust`, and
nothing reads it. Project membership authority,
removed-device ownership evidence, and public revocation management remain separate.

No release contains this check. It landed after 0.49.1, so the planned section
below changes its reply before the first release that ships it.

## Device removals (planned for 0.50)

**Status:** design accepted by the owner on 2026-11-16, from
[the removal design note](../plans/2026-11-16-device-remove-and-block-design.md).
The [test plan](../plans/2026-11-16-device-remove-and-block-test-plan.md) lists
the tests that come first.

Implemented so far: removal storage and enrollment triggers, writers that store
key IDs and invitation sequences, preview/full-commit/listing store operations,
and all seven cleanup steps for both full and single-group removals. The legacy
remove route uses the single-group form. Membership grant statements now require
live enabled enrollment for grouped scopes. The complete pinned-peer lookup reply
and its bounded key-ID fill are implemented.
New removal HTTP routes, removal predicates and invitation ordering in enrollment
writers, lifting, and tombstone-based signed admission are not implemented yet.

A removal deletes a device's enrollments and records why they are gone. Unlike a
revocation subject, a removal can be lifted. An invitation created after it
lifts it, or, for a device with an ownership binding, its owner's sign-in.
Revocation always takes precedence over removal.

### Removal tombstones

`coordinator_device_removals` holds one row for each deleted enrollment:

- `removal_seq`: an `INTEGER PRIMARY KEY AUTOINCREMENT`. It is the only value
  that orders a removal against an invitation.
- `removal_id`: server-generated, shared by the rows of one removal request.
- `group_id`, `device_id`, `public_key`, `fingerprint`: the exact enrollment
  tuple at removal, including a disabled enrollment.
- `key_id`: the canonical Ed25519 key ID, or null for an opaque key.
- `identity_id`, `display_name`, `actor_id`: listing and audit metadata. None of
  them is ownership proof.
- `removed_at`: server time for display. No decision reads it.
- `lifted_at`, `lifted_by_invite_id`, `lifted_by_attempt_id`: null while the
  tombstone is active. A lift sets `lifted_at` and exactly one of the other two.

A partial unique index allows one active tombstone for each `group_id` and
`device_id`. Triggers reject every delete, and every update except one that sets
the lift columns that way on a row where all three are null. A trigger before
insert rejects a row that is already lifted, a row whose `removal_seq` is taken,
and a second active row for the same `group_id` and `device_id`, so a replacing
insert cannot erase a tombstone. A trigger after insert rejects a `removal_seq`
below 1. Tombstones apply to the whole
coordinator database, like revocation subjects, and have no expiry.

A tombstone **matches** a device ID and key when its `device_id` equals the
device ID, or its `key_id` equals the key's canonical ID. For an opaque key the
exact key text is compared instead.

`coordinator_invites.issued_after_removal_seq` is set by the statement that
inserts the invitation to `COALESCE(MAX(removal_seq), 0)` over all tombstones.
Invitations that predate the column keep null. A renewed invitation keeps its
original value, so a renewal does not move it past a later removal. A join
request copies the value of its invitation when it is created.

`enrolled_devices.key_id` holds the canonical key ID of the enrollment's key, or
an empty string for an opaque key. Every enrollment writer stores it from the key
ID it already derives for the revocation check. Null means a row is not filled
yet. The removal routes and the `removed` list are unavailable while any
enrollment has a null `key_id`.

Existing rows are filled in two ways. A SQLite coordinator fills them when it
opens the file. D1 cannot compute the key ID in SQL, so no migration fills them
there. The store operation `fillEnrollmentKeyIds` fills a limited number of rows
for each call, and the removal preview and lookup routes call it. Its result
counts the rows it filled, the rows it left because an active tombstone matches
them (`blocked`), and rows changed by another write or individually oversized (`skipped`).
Each bound JSON value is at most 1,000,000 serialized UTF-8 bytes. Pages consume a
contiguous prefix: an ordinary row that does not fit waits for the next page.
An individually oversized row stays null, counts as skipped, and advances the
cursor so later rows can be processed. It needs operator inspection, not a blind
rerun. The cursor includes oversized skips; `remaining` reports only rows beyond it.
A blocked row keeps its null `key_id`, and removal stays unavailable until an operator has
looked at that enrollment.

### Enrollment triggers

Triggers on `enrolled_devices` apply to every writer, including an older codemem
that opens a migrated SQLite coordinator database directly:

- `BEFORE INSERT`, and `BEFORE UPDATE` that changes `group_id`, `device_id`,
  `public_key`, or `key_id`: abort with `device_removed` when an active
  tombstone matches the new device ID or `key_id`. When the new `key_id` is
  empty, the new `public_key` text is compared with each active tombstone's
  `public_key` instead. Abort with `enrollment_key_id_required` when the new
  `key_id` is null and any tombstone exists. The update rule acts only on a real
  change. A writer that restates those columns with their current values is not
  stopped by a tombstone that matches the device in another group.
- `BEFORE UPDATE` of `public_key`: abort with `enrollment_key_id_stale` when the
  key text changes and `key_id` keeps its value. An opaque key is exempt: its
  `key_id` is empty, it is matched by its text, and it has no ID that could go
  stale. The exemption requires that the new text is also opaque. A text is
  opaque unless the key parser reads it as SSH Ed25519, which it does when the
  first token after leading white space is exactly `ssh-ed25519`.
- `BEFORE INSERT`: abort with `enrollment_collision` when a row with the same
  `group_id` and `device_id`, or the same `rowid`, exists. `BEFORE UPDATE`, with
  no column list: abort when another row has the new `group_id` and `device_id`
  or the new `rowid`. A column list would miss an update that names the row ID
  as `_rowid_` or `oid`. With recursive triggers off, conflict replacement
  deletes the other row without firing its delete trigger, as the ownership
  binding schema already notes.
- After an insert, and before any update: abort with `enrollment_rowid` when the
  row ID is below 1. An automatic row ID reads as -1 before the insert, so a row
  stored there would collide with every later insert.
- `BEFORE DELETE`: abort with `enrollment_delete_requires_removal` unless an
  active tombstone holds the row's `group_id`, `device_id`, and `public_key`.
- `BEFORE UPDATE` of `enabled` to 1: abort with `device_removed` when an active
  tombstone of the same group matches the row. Abort with
  `enrollment_key_id_required` when the row's `key_id` is null and any tombstone
  exists, because a null ID cannot be compared with a tombstone.

Enrollment writers therefore use an `UPDATE` for an existing row and an insert
only when no row exists. They use no `ON CONFLICT` clause and no `OR REPLACE` on
this table. The removal operation inserts a tombstone before it deletes the
enrollment. A lift sets the lift columns before it inserts the enrollment. The
triggers are a second check behind the statement checks below. They do not
evaluate invitations.

A trigger cannot tell a restated `key_id` from one that was left alone. A writer
that changes the key text within one key, for example a key that lost its
comment, therefore uses two statements: it sets `key_id` to the empty string,
then writes the text, the fingerprint, and the ID. A read in the same
transaction or batch raises unless the second statement happened, so the reset
is never committed alone.

A SQLite coordinator installs the triggers when it opens the file, and restores
its definitions when a stored trigger is missing or differs. D1 gets them from
migration `0049`. A removal requires each trigger by name, so a database that
has the tombstone table and not yet the triggers answers
`device_removal_unavailable`. Because an installed coordinator restores its own
definitions, a later release that needs a different rule adds a trigger under a
new name and leaves these as they are.

### Removal operation

`removeDeviceEnrollments` is the only store operation that deletes an enrollment.
Its target set is every enrollment, in any group, whose `device_id` is one of the
named device IDs or whose `key_id` equals the single non-empty `key_id` of those
enrollments. In one SQLite immediate transaction, or one D1 batch whose
statements each select that set again and pin the previewed tuples, it:

1. checks that the target set still equals the previewed tuples and that no
   enrollment has a null `key_id`, and writes nothing otherwise
2. inserts one tombstone for each enrollment
3. deletes each enrollment and its presence row
4. deletes reciprocal approvals that name the device
5. revokes each active scope membership of the device through the existing
   membership revocation, which advances the epoch and writes the audit row
6. revokes unexpired bootstrap grants that name the device as seed or worker
7. marks the device's pending join requests denied.

A backend exception or an incomplete result returns the fixed error
`device_removal_incomplete`. The outcome may be unknown, and the caller reads the
removal listing before it retries. Step 5 is required for correctness. A
membership left active would authorize again when the device re-enrolls, and peer
caches refuse a member that returns at the epoch at which they recorded its
revocation.

The single-group form used by the legacy route targets one `group_id` and
`device_id` and does not expand by key. A read in its transaction or batch
raises `device_removal_incomplete` when the tombstone was written and a row it
deletes is still there, so a tombstone is never committed next to a surviving
enrollment.

`grantScopeMembership` changes with this operation. On both stores the statement
that inserts or updates the membership requires an enabled enrollment of that
device in the scope's group, in the same statement. The effect receipt and audit
row are written only when that statement changed a row. A grant that read the
enrollment before a removal therefore writes nothing after it.

The same statement never updates a revoked membership, at any epoch. A device
whose access to a scope was revoked, by an administrator or by a removal, stays
out of that scope after it enrolls again. For an otherwise valid grant, including
an exact retry of a grant from before revocation,
`POST /v1/admin/groups/:group_id/scopes/:scope_id/members` returns
`409 scope_membership_revoked`. Invalid epochs and conflicting uses of an effect
ID still return their own errors. No operation restores such a membership
yet. First grants, updates of active memberships, other devices, and other scopes
are unaffected.

Account links, browser sessions, Identity-group grants, ownership bindings,
invitations, and stored memories are not rewritten.

### Removal routes

`POST /v1/admin/devices/removal-preview` and `POST /v1/admin/devices/removal`
use the same admin-secret verification and rate limits as the other
`/v1/admin/devices` routes. They do not require the `deviceRevocation` operator
context.

- Preview accepts exactly `{ "device_ids": [...] }` with one to eight device
  IDs under the controller identifier rules. It reads every enrollment of those
  IDs in every group, archived or not. It returns `404 removal_target_not_enrolled`
  when none exists and `409 removal_target_conflict` when those enrollments carry
  more than one canonical key or differing opaque key text. It then adds every
  enrollment with the same `key_id` under another device ID, and returns
  `409 removal_target_too_large` above 50 enrollments. Success is
  `{ state: "ready", version: 1, device_ids, key_id, enrollments, rejoin, expected_digest }`.
  `rejoin` is `invitation` for a device with no ownership binding, `sign_in`
  when the binding, account link, and at least one destination group would pass
  the sign-in checks below at this moment, and `none` otherwise. It is advice
  for the confirmation text and authorizes nothing.
  Each enrollment entry has `group_id`, `device_id`, `fingerprint`,
  `display_name`, and `identity_id`. Preview writes nothing.
- The SHA-256 digest binds an action and version domain, the sorted device IDs,
  and each sorted enrollment tuple with its canonical key ID. It is not a secret
  or an access token.
- Commit accepts exactly `device_ids` and `expected_digest`. A mismatch,
  including an enrollment of the same key that appeared after the preview,
  returns `409 removal_preview_stale`. Success is
  `{ state: "removed", version: 1, removal_id, removal_seq, device_ids, key_id, removals }`,
  where each entry has `group_id`, `device_id`, and `removal_seq`.
- `GET /v1/admin/devices/removals` returns
  `{ version: 1, items, next_before_seq }` with at most 500 active tombstones,
  newest first. Items carry `removal_id`, `removal_seq`, `group_id`, `device_id`,
  `fingerprint`, `key_id`, `display_name`, `identity_id`, and `removed_at`. They
  omit the public key. Three optional query parameters make every active
  tombstone reachable:
  - `before_seq` returns tombstones with a lower `removal_seq`. The reply's
    `next_before_seq` is the value for the next page, or null on the last page.
  - `device_id` returns only tombstones that match that device ID, so a caller
    can fetch one device's removals without paging.
  - `include_blocked=1` includes tombstones whose device ID or key has a
    revocation subject, each marked `revoked: true`. Without it they are
    omitted, because a blocked device needs no further action and its
    tombstones never lift.
- A coordinator whose schema lacks the table returns
  `503 device_removal_unavailable` from all three routes and from the legacy
  route below.

The legacy `POST /v1/admin/devices/remove` keeps its `{ group_id, device_id }`
body and its reply. It calls the same operation for that one enrollment without
a preview.

### Removal checks on enrollment writers

Every statement that creates or enables an enrollment carries a removal check
next to its revocation check: direct enrollment and upsert, `setDeviceEnabled`,
recipient and Project invitation consumption and their bound retries, join
approval, and owner enrollment. Rebinding and device-claim binding change
existing enrollments only and gain no check.

- A statement that creates an enrollment with no invitation, or with an
  enrollment-only invitation or join request, is denied while an active
  tombstone in any group matches the device ID or key. A remaining enrollment of
  that device or key in another group is no exception.
- `setDeviceEnabled(..., true)` is denied when an active tombstone of the same
  group matches the enrollment.
- A statement that acts on an invitation of any kind, including an
  enrollment-only invitation and a join request, is denied when any tombstone,
  active or lifted, in any group, that
  matches the device ID or key has a `removal_seq` above the
  invitation's `issued_after_removal_seq`. A null value is below every
  `removal_seq`.
- A statement that acts on an invitation with a recorded inviter device is
  denied when any tombstone that matches the inviter's device ID or key has a
  `removal_seq` above the invitation's value. This applies to every acceptor.

Denial is `403 device_removed`, except that the inviter case returns the
existing invalid-invitation error for that invitation kind and account-link
routes keep their masked denial. `device_revoked` takes precedence when both
apply. A zero-row write never becomes success through a later read.

### Lifting a removal

An acceptance is a **lift** when an active tombstone in any group matches the
joining device ID or key and the checks above pass. A lift also requires:

- the invitation kind is `team_member`, `add_device`, or Project share
- the invitation is unconsumed. A retry of a consumed invitation never lifts.
- a recorded inviter device is currently enrolled and enabled in the
  invitation's group, and no revocation subject matches it
- every active tombstone whose `device_id` equals the joining device ID records
  the joining key
- the `POST /v1/join` request carries the signed-request headers, the header
  device ID equals the body `device_id`, and the signature verifies against the
  body `public_key` within the verifier's freshness window. The signature covers
  the body, which contains the token.

One SQLite transaction or one atomic D1 batch consumes the invitation, writes the
enrollment, and sets `lifted_at` and `lifted_by_invite_id` on every active
tombstone, in any group, that matches the joining device ID or key. On D1 each
of those
statements repeats the checks, and a later repair or recovery commit never
lifts. An acceptance that passes the checks and fails the lift requirements
returns `403 device_removed` and consumes nothing.

The signed join records no nonce, because the device has no enrollment to admit
it against. A repeated request finds the invitation consumed, and a consumed
invitation cannot lift.

A lift enrolls the device in the invitation's group only. It restores no scope
membership, grant, or enrollment in another group. Enrollment-only invitations
and join requests never lift.

The existing ownership check is unchanged. A device that has a coordinator
ownership binding is refused by every invitation path, lift or not, with
`device_ownership_requires_verified_identity`. Its removal is lifted only by the
owner sign-in below.

### Lifting a removal by owner sign-in

A device with a coordinator ownership binding lifts its removal through a
ceremony that follows the rebind ceremony in the
[account-link protocol](coordinator-auth-protocol.md). Its wire protocol is
[Device rejoin routes](coordinator-auth-protocol.md#device-rejoin-routes) in
that contract. This section fixes what the ceremony must prove and what it
writes.

All of these hold in the statements that write:

- the request runs under a server-trusted coordinator ID. A coordinator without
  one refuses.
- one ownership binding row has both the device ID and the canonical key ID, no
  other binding row matches either of them, and the binding's `coordinator_id`
  equals the trusted coordinator ID
- at least one active tombstone has exactly that device ID and that `key_id`.
  These are the **own tombstones**.
- no active tombstone has that device ID with another key. The ceremony refuses
  such a history, and an operator resolves it.
- an attempt-bound OIDC sign-in resolves, by issuer and subject, to a live
  account link of the binding's `identity_id` under that coordinator ID. The
  link is an attestation-backed link, an explicitly qualified device-claim
  link, or a plain device-claim link. The owner accepted the plain device-claim
  link on 2026-11-17 for this ceremony only. Here it authorizes one thing: the
  return of the device that the ownership binding already names. It remains
  refused for owner enrollment of another device, for Identity-group grants,
  and for invitations.
- a signature over the attempt verifies against the `public_key` of an own
  tombstone. The signature has its own purpose label and is not a signed
  coordinator request.
- the browser confirmation for the attempt was given. It names the account, the
  Identity, the device, and the groups to be written.
- no revocation subject matches the device ID or key
- the Identity's rejoin count for the day is under the limit.

A group is a **destination** when an own tombstone names it, it is not archived,
the existing owner-enrollment exclusion check does not exclude the device there,
and one of these holds for the binding's Identity in that group under the
coordinator ID:

- an active Identity-group grant exists
- no Identity-group grant row exists, in any status, and the own tombstone of
  that group records an `identity_id` equal to the binding's Identity.

A group with a revoked grant row is never a destination. A group with no grant
row whose tombstone records another Identity, or none, is not a destination
either. A device that changed Identity after it left a group does not return to
that group without an active grant for its new Identity. The owner accepted the
second case on 2026-11-17. A group without a grant row has no coordinator record
of which Identities belong to it, so the coordinator cannot tell that a person
left such a group, and the rejoin restores the enrollment the removal took.

One SQLite transaction or one atomic D1 batch finalizes the attempt, sets
`lifted_at` on every active tombstone whose `key_id` equals the binding's,
inserts one enrollment for each destination with the binding's `identity_id`,
the binding's device ID, and the key tuple of the own tombstone, and writes an
audit event. A tombstone of another device ID that shares the key is lifted and
never enrolled. When there is no destination, the ceremony returns a fixed
refusal and writes nothing, so the tombstones stay active and remain evidence
for a revocation. A lift by sign-in therefore always leaves at least one
enrollment. `lifted_by_invite_id` stays null, and a new `lifted_by_attempt_id`
column records the attempt. The binding row is not changed. No scope membership,
grant, or enrollment in a group that is not a destination is written.

A browser session alone, a sign-in without the signature, and a signature
without the sign-in each write nothing.

The protocol that implements this section must also meet these requirements,
which its own review checks:

- The attempt, the confirmation, and the signature bind the exact own
  tombstones by `removal_seq` and tuple, the tombstones to be lifted, the
  destinations with their grant revision or the absence of a grant row, and the
  account link's generation and kind. The final statements compare all of them
  again. A later removal, a grant row that changed or appeared, or a replaced
  link makes the attempt fail.
- Finalization is single use. A retry of a finalized attempt returns the stored
  receipt and writes nothing. It never repairs an enrollment or lifts a later
  tombstone. Status and recovery reads write nothing.
- On D1, finalization, lifts, enrollments, the audit event, and the daily-limit
  count depend on one winning statement. A write that changes no row aborts
  every dependent write.
- The revocation check and the destination check run in the final statements,
  so a block or a grant revocation between confirmation and finalization stops
  the rejoin.
- Only the store operation of a finalized attempt sets `lifted_by_attempt_id`.
  The lift-column trigger protects the row's shape and is not authorization.

A device with no ownership binding cannot use this ceremony. A first sign-in on
a device with no binding and no tombstone is the owner enrollment that already
exists, and this section does not change it.

### Removed peers in the pinned-peer check

`POST /v1/peers/revocations` keeps its request rules, with two changes. An entry
may omit `public_key`, and then only the device ID is checked. The list may be
empty, and a client with no entries still sends one request with an empty list,
to learn `removal_seq`. The reply becomes
`{ "version": 1, "revoked": [...], "removed": [...], "enrolled": [...], "removal_seq": <integer> }`.

- A requested entry is in `removed` when an active tombstone matches it and no
  enrollment in any group has that tombstone's `key_id`. For an opaque key the
  exact key text is compared. An enrollment of the same device ID under another
  key does not keep the entry out of `removed`. An entry in `revoked` is never
  also in `removed`.
- A requested entry is in `enrolled` when any enrollment in any group, archived
  or not, enabled or disabled, has its device ID, the `key_id` of its key, or
  for an opaque key its exact key text. `enrolled` is independent of the other
  two arrays. Signed peer discovery cannot answer this question, because it
  returns only enabled enrollments of the caller's group.
- `removal_seq` is the highest `removal_seq` in the table, or 0, read in the same
  statement batch as the entries.
- The reply carries no enrollment or tombstone evidence, group, actor, or time.
  Any enrolled device can learn whether a device ID or key it names is enrolled
  or removed anywhere in the coordinator database.
- The route reads revocations, tombstones, and enrollments with a fixed number
  of statements that take the entries as one JSON parameter, so 25 entries stay
  within D1's per-request query budget.

- The reply also carries `key_evidence: { "removed": [...], "enrolled": [...] }`.
  It looks at the key each entry was sent with, and only at devices related to
  the caller: the device ID and that key are, or were, enrolled together in a
  group where the caller has an enabled enrollment under the key it signed with,
  and that group is not archived. These are the groups whose enabled devices
  peer discovery would show the caller. The lookup reads them in its own
  snapshot, and only while the enrollment the request was authenticated with is
  still enabled under the key the signature was verified with and its group is
  not archived. Otherwise the reply has no key evidence. An ID is in `key_evidence.removed` when
  an active tombstone of such a group holds the ID and the sent key, and no
  enrollment in any group still has that key. An ID is in
  `key_evidence.enrolled` when an enabled enrollment of such a group holds the
  ID and the sent key, and every entry the request sent for that ID matched.
  Both lists state only positive facts. An ID in neither list has no evidence,
  which never means "not removed" or "not enrolled": entries sent without a key,
  devices unrelated to the caller and revoked IDs are always left out. Both
  lists are sorted and hold only requested IDs, and every ID in
  `key_evidence.enrolled` is also in `enrolled`. Coordinators from before this
  field omit it, and clients from before it ignore it. The evidence never turns
  a reply into an error: a caller the evidence cannot use, such as a legacy
  device ID longer than 256 characters, and an evidence read that breaks its
  contract both get the legacy fields with empty `key_evidence`.

`key_evidence` tells apart a device that has an older key removed everywhere and
a current key still enrolled in a group the caller shares with it. The ID-based
arrays list such a device as both removed and enrolled, because the tombstone
matches by device ID. The evidence pairs an ID with a key only through a group
the caller is in. It is not limited to those groups in every respect:
`key_evidence.removed` also states that no enrollment of that key survives in
any group, including groups the caller is not in. The legacy arrays already
answer such questions about any key, coordinator-wide: `enrolled` says whether
any enrollment has the key and `removed` whether a removal of it has no
surviving enrollment. The legacy arrays keep their meaning.

A client that decides how to remove a device treats an entry as absent from the
coordinator only when a 200 reply lists it in none of the three arrays. A failed
or missing reply is no answer, and the client then changes nothing.

Removing a peer with `codemem sync peers remove` or the Viewer's peer removal
route only deletes that client's own pairing and sync progress. It never ends
the device's Identity binding or cached scope authorization and never wakes a
Project policy, on an admin device or any other, and it does not read this
reply. Remove device ends the binding. Unpairing keeps the device's last
verified pin in a record that is read only to ask this lookup about the key,
to record a retired alias, and to remove the device. No sync path reads it. It
is cleared when the device is removed, answered as removed, or revoked, and when
a different verified pin is saved for the same device ID.

A client requires the three arrays and the integer. A reply without them is invalid,
and the client keeps every pairing. For each `removed` ID that it sent, the
client deletes the pairing, both replication cursor tables, and the peer's
`sync_channel_progress` rows, and sets the
device's `identity_devices.status` to `removed`, in one transaction. It retains
memory retirement trust and records no retired alias. For each `revoked` ID it
does what it does today and also ends the binding. A lookup is complete when
every batch of the client's entries returned 200 and was applied. After a
complete lookup the client stores the lowest `removal_seq` among its replies and
advertises it as `applied_removal_seq` in the `capabilities` of its next presence
update, with the sync feature `peer_removal_check`. An incomplete lookup leaves
the stored value unchanged. The coordinator returns each device's advertised
value in the `/v1/peers` and `/v1/admin/devices` replies.

The stored value covers only the entries the lookup sent. The client keeps a
local generation counter. Every write that changes what a lookup would send
increments it in its own transaction: an insert of a pairing or binding, a
reactivation of a binding, and an update of a pairing's device ID, `public_key`,
or `pinned_fingerprint`, which includes a coordinator key rotation. The same
transaction sets the stored `applied_removal_seq` to 0. A lookup reads the counter in the transaction
that reads its entries, and stores its result only when the counter is unchanged
in the storing transaction.

### Signed requests from a removed device

When a signed request names a group and device ID with no enrollment and an
active tombstone, the coordinator verifies the signature against the tombstone's
`public_key`. A valid signature returns `403 device_removed`. Anything else
returns `unknown_device` as today, so only the key holder learns of the removal.
No nonce is recorded and no route handler runs.

### Refusals that name their request

`GET /v1/scopes`, `GET /v1/scopes/:scope_id/members` and `GET /v1/group-view` add
four fields to a `403` with `device_disabled`, `device_removed` or `device_revoked`:

| Field | Value |
| --- | --- |
| `request_nonce` | The nonce that the request signed |
| `group_id` | The group whose record refuses the device |
| `device_id` | The device ID in that record |
| `key_id` | The canonical Ed25519 key ID of the key that the signature was checked against |

`error` and the status are the same as without the fields, and the answer carries
`Cache-Control: no-store`. The coordinator adds the fields only when both of these
hold:

1. The signature covers this method, path, query, timestamp and nonce, and matches
   the key of the device's enrollment in this group. For a removed device that is
   the key of its active tombstone.
2. A read after the signature check still finds the record with the same key. For an
   enrollment that was refused as disabled, it must still be disabled. A block is
   never undone, so for a blocked device that is still enrolled only the key is
   confirmed. For a removed device, this read confirms the active tombstone. An
   earlier read, also after the signature check, says whether the device is blocked.

A signature doesn't cover the device ID, so two device IDs that share a key can each
use a request that the other one signed. `device_id` names the record that was
checked. A client must compare all four fields with its own request, group, device ID
and current key, and ignore the fields when one differs.

If a check fails or can't be completed, the refusal is sent without the fields. This
includes a stored key that has no canonical key ID, and a device that is enabled,
removed or given another key during the check. A removal that is lifted during the
check returns `unknown_device`. A `401`, `404` or `409` never carries the fields, and
neither does `scope_membership_required`. A device that was never enrolled gets the
same `unknown_device` as before.

The fields describe the moment of the last read. An enable or lift that comes later
doesn't change an answer that was already sent. A removed device that is blocked
between the two reads still gets `device_removed`. While its tombstone is active, its
next request with a valid signature gets `device_revoked`, unless it is over the rate
limit.

Refusals with the fields have their own limit for each device in a group on each of the
three routes. It counts only requests whose signature matches the stored key, and
applies before the extra read of the enrollment. Every other refusal, including a
signed one over that limit, counts against the limit for its method and path, which all
devices share. Over that one, the answer is `429`. Requests whose signature doesn't
match can therefore use up neither the limit for the device's signed refusals nor the
extra reads.

The signature is verified before either limit, as it is for an enabled device. For a
removed device, the reads of its tombstone and of its blocks also come before both. A
`HEAD` request never gets the fields or causes the extra read. No nonce is stored for a
refusal, so the same signed request can be answered again while its timestamp is
accepted, and counts again.

Clients must treat a refusal without the fields as before. Coordinators from before
this change never send them.

### Revocation from a removal tombstone

The operator preview and commit keep their request bodies. When no enrollment
exists for the requested group and device ID, they read the active tombstone for
that pair and use its four-field tuple as evidence. `createDeviceRevocation`
accepts that tuple when the active tombstone still holds it. The digest
additionally binds the evidence kind, `enrollment` or `removal_tombstone`, and a
change between preview and commit returns `revocation_preview_stale`. A lifted
tombstone is never evidence, and an enrollment in the requested group always
takes precedence over a tombstone. The Ed25519 requirement and the two-subject result
are unchanged.

### Compatibility

- A coordinator without these routes returns 404. A client then reports that the
  coordinator must be updated and changes nothing. It never substitutes the
  legacy enrollment delete.
- A peer that predates the check never reads `removed`. It stops exchanging
  coordinator-managed scopes with the removed device at its next authorization
  refresh, because the device has no enrollment and its memberships are revoked.
  Its direct pairing remains. Administrators see such peers because their
  presence advertises no `applied_removal_seq`.
- A removed device on a version that cannot sign `/v1/join` cannot lift its
  removal.
- An older CLI that opens a migrated SQLite coordinator database directly is
  stopped by the enrollment triggers. Its removal always fails. Its enrollment
  of a device that is already enrolled in the group always fails too, because it
  writes an upsert and the collision trigger aborts the insert before the
  upsert's update runs. Its enrollment of a new device fails once any tombstone
  exists. An older Worker on a D1 schema that has the triggers behaves the same
  way, so migration `0049` is applied with the 0.50 Worker.
- An enrollment deleted before 0.50 has no tombstone. That device is not
  reported to peers as removed, and a revocation cannot take a tombstone as
  evidence for it.
- This adds no push delivery and no offline expiry. A peer that cannot reach the
  coordinator keeps its pairing until a later check succeeds.

## Current scope authorization foundation

`getScopeAuthorization({ groupId, scopeId })` is a required internal store
decision, separate from raw scope and membership inspection. Both stores return an
`authorizationVersion: 1` snapshot containing the scope and effective members,
each with its captured membership, current enrollment, and canonical key ID.

The scope must have `authority_type: coordinator`, be active, and be explicitly
bound to the requested unarchived group.
Active membership epochs must meet or exceed the scope epoch. Null legacy member
source fields inherit the scope source; conflicting source fields omit the member.

Legacy coordinator scopes may retain a null coordinator ID when their group is
explicitly bound. That metadata is neither a tenant boundary nor owner proof.
Local scopes cannot produce coordinator authorization through this method.

Only enabled enrollments in that group with usable Ed25519 keys can contribute
authority. Missing, disabled, revoked, or changed member tuples are omitted.
Opaque legacy keys remain inspectable but cannot substitute for current key evidence.

SQLite captures the entire roster before synchronous hashing inside an immediate
transaction. One final SQL statement pins every captured scope, membership, and
enrollment field and checks current device-ID and canonical-key revocations.

It never replaces a captured key with a newer unchecked key.

Empty presentation names or Identity hints do not invalidate otherwise eligible
members. Inactive membership history cannot authorize and is omitted before
validating its other fields; malformed active authority still rejects the snapshot.

Missing or inactive scopes, source mismatch, and archived groups have fixed
rejection codes; malformed storage or unconfirmed reads return
`scope_authorization_unavailable` without database diagnostics. The snapshot is
not account-owner proof or a permanent permission.

D1 copies scope, membership, and enrollment DTOs before asynchronous canonical-key
hashing. Its final atomic SQL read uses two JSON parameters and checks the same
captured fields and revocation subjects as SQLite, without refreshing changed keys.

D1 captures matching enrollments in one query, so a successful snapshot uses five
reads regardless of roster size. This avoids per-member queries exceeding the
Worker invocation query quota.

A missing or malformed roster receipt is unavailable, not an empty authorized
roster. Final results must match the captured scope and contain only exact captured
member tuples; validated members sort by device ID in both stores.

Neither backend falls back to raw membership getters.

### Signed scope responses

`GET /v1/scopes` returns `{ version: 1, items: scope[] }` as a discovery catalogue.
Its metadata is not member or key permission; consumers must fetch the current
authorization snapshot for each scope before using it as cache authority.

`GET /v1/scopes/:scope_id/members` requires signed admission and rate limiting
before calling `getScopeAuthorization` once. It returns
`{ authorization_version: 1, scope, items: [{ membership, enrollment, key_id }] }`.

The requester must appear in the current snapshot with the exact group, device,
public key, fingerprint, and Identity captured before signature verification.
Removal, disablement, revocation, or a principal change cannot grant access through
a newly read enrollment. Failure returns `403 scope_membership_required`.

Missing, inactive, foreign-source, or archived scope decisions return the masked
`404 scope_not_found`. Unconfirmed snapshots and storage failures return fixed
`503 scope_authorization_unavailable`, without database diagnostics.

Raw admin listings remain inspection-only, and bootstrap responses are unchanged.
Older cache clients that expect raw membership rows cannot consume this format;
deploy the wire and cache changes together.

### Current-authority cache refresh

Remote refresh always uses the runtime device's signed requests, including when
an admin secret is configured. An admin secret alone cannot populate access
caches: a runtime without an enrolled signing device keeps its cache stale.
Raw admin APIs still support inspection and management.

Local refresh reads `getScopeAuthorization` directly from coordinator storage.
`coordinatorDbPath` selects that database separately from the memory/signing
database selected by `dbPath`. This local read uses the store's current decision;
it does not add a new browser, account-owner, or signed-request ceremony.

Both paths require numeric version 1 and complete current scope/member/key
evidence. Malformed, unversioned, duplicate, foreign-source, or superseded
snapshots fail rather than falling back to raw history or an empty roster.
The cache validates each enrollment's usable key, device/group tuple, fingerprint
field shape, and canonical key ID. Legacy stored fingerprints remain unchanged
tuple evidence; the decoder does not require them to equal a newly computed hash.
Validated key evidence is retained with the cache as described below; it is not
a new signed permission or account-owner proof.

The current snapshot's scope metadata replaces catalogue metadata. The configured
cache authority can be a URL rather than the server's coordinator ID; source
tuples are checked before mapping them into that cache namespace.

Refresh gathers and validates every scope in a group before committing scope
rows, members, omissions, and successful freshness together. Malformed snapshots
and source or epoch conflicts preserve that group's prior cache and success time
and record it as stale. Other groups can still refresh independently.

Member epochs are compared only when the current snapshot includes that member.
A validated omission revokes its cached row even when the member epoch is newer
than the unchanged scope epoch, without lowering the cached epoch.

If a snapshot re-adds a cached revoked device at the same epoch, refresh grants
nothing but still applies validated omissions and scope archiving in one
transaction. The group stays stale and keeps its last success time, while other
members' removal still takes effect. The coordinator must advance the re-added
device's membership epoch before that group can become fresh again.

The cache keeps its existing freshness lifetime and monotonic revocation rules.
Version 1 is a format, not a new lease. Coordinator-managed reader adoption,
including direct-SQL consumers, remains a separate slice; ordinary local and
direct-peer authentication is unchanged.

### Retained managed-key evidence

Successful refresh retains version-1 scope, membership, enrollment, and canonical
key evidence in `scope_membership_authorization_evidence`. Evidence replacement,
cache rows, omissions, and freshness commit in the same group transaction.
Only known public DTO fields are stored, not unknown fields or provider secrets.

Refresh captures the group's local `refresh_revision` before fetching snapshots.
The transaction compares it before writing and advances it with committed state.
A superseded response cannot restore an older key or archived scope, or move the
latest success time backward. The revision is write ordering, not a lease or
membership epoch; cold schema upgrades preserve legacy history without proof
backfill, and effective reads still perform no schema writes.

A delayed failure also leaves newer committed state unchanged. If the revision
cannot be read or failure state cannot be written, the refresh returns a stale
result for that group without changing its stored state; other groups continue.
Raw compatibility reads also perform no schema writes, including on legacy
read-only databases that lack the revision column.

`getEffectiveCachedScopeAuthorization` requires matching retained evidence for
coordinator-managed scopes. Old or unproven rows cannot grant access through this
helper until a successful current refresh; timestamps and pinned keys do not
backfill proof or infer a historical server-ID-to-URL alias.

The helper compares authority-relevant fields, not presentation labels or dates.
Missing, malformed, or mismatched evidence denies without creating tables or
writing during the read. Its optional `expectedPublicKey` checks the canonical
key blob, accepting text aliases of the same key while rejecting another key.

Previously verified evidence keeps the existing offline behavior; this helper
adds no expiry or freshness requirement. Unmanaged/manual scopes keep their
existing behavior. Removal-only refreshes can prune evidence but cannot mint
proof or grant access.

The raw cached helper remains available for history and compatibility. Network
and local direct-SQL consumers still require separate adoption of the effective
decision; retaining evidence alone does not complete reader enforcement.

Scoped request admission and scope advertisement require retained evidence for
both devices and compare the local signing key and the authenticated peer key.
Manual and direct-peer scopes retain their existing rules. Coordinator-derived
peer trust checks the discovered or stored peer key; missing proof cannot become
authorization through stale-cache fallback. Replication, snapshot selection, and
remaining local consumers still need adoption before end-to-end enforcement is
complete.

Policy-derived peers with a missing stored key or no retained key evidence lose
automatic trust, including while offline. A later valid refresh can restore that
trust, but removing the peer row also removes its stored name and addresses.

Pushed batches also check every declared operation scope, reassignment source
and destination, and the stored scope of any targeted memory mutation. Omitting
the envelope scope or changing the entity label cannot bypass managed proof.
Failure rejects the entire batch before applying operations; existing input-error
precedence and origin-bound cleanup after revocation remain unchanged.

Local store, search, semantic filters, viewer statistics, and exports now use
retained managed proof with the runtime's actual signing key. Key loading happens
when coordinator scope or matching local-history candidates need it; reads do not
create or repair keys or write schema. Resolved visibility and the database-backed filter fallback use
the same decision, while a fallback without database access cannot grant managed
access.

Legacy origin-based authorship keeps history readable after losing membership
only in explicitly unmanaged `local`, `manual`, or `invite` scopes, regardless
of scope status. Imported rows with a legacy `local` origin and an import key
do not count as local authorship. Managed and unknown scopes cannot use mutable
origin fields to bypass current access checks. Immutable creation evidence supplies
a separate historical-read alternative, as described below.
This read exception does not permit new writes: MCP remember checks current
resolved-scope permission inside its rollback transaction. Import permissions,
additional share inviters, and policy inheritance still need separate adoption.

Automatic raw-event ingestion checks scope authority before observer inference
and again during persistence. A scope denial keeps the batch queued without
consuming observer failure attempts or advancing the event cursor. Refreshing
scope membership allows the same batch to resume.

## Local capture association during enrollment

Local capture still requires neither Google sign-in nor a signing key. A verified
device-identity ensure can associate a pending unsigned capture with its actual
device ID, Ed25519 public key, and fingerprint once. A new device tuple and its
capture association commit together; reensure validates the existing private key
before attempting the association. Configured device mismatches skip association.

Foreign, inactive, or merged actor conflicts leave the capture association pending
without blocking otherwise valid enrollment. Only the exact plain
`device_adoption_actor_conflict` condition is nonfatal: SQLite failures, including
an identical error message, still propagate. Explicit store identity relabelling
rejects actor conflicts and rolls back association, actor, and memory changes before
publishing the new runtime identity.

Viewer actor initialization repeats the pending-capture actor check before
changing locality flags, in the same immediate transaction as those changes.
An actor conflict skips automatic initialization without demoting other actors
or promoting the conflicting actor. Listing actors remains available, and a
later enrollment retry still sees the original conflict. Other database failures
propagate; an identical SQLite error message is not treated as an actor conflict.

While that conflict remains pending, peer identity assignment and actor merge
return `409 device_adoption_actor_conflict` rather than reporting a successful
claim or uniting actors. Successful capture adoption permits normal initialization.
This is not actor recovery, reassignment, or permission to backfill creator proof.

The early viewer preflight is not permission to mutate. Peer identity updates and
actor merges repeat the pending-capture check inside their actual immediate write
transactions. Actor-dependent invitation and review operations also reject skipped
initialization; actor listing and explicitly device-only operations remain usable.

Accepted Project invitations recheck the local inviter after fetching coordinator
state, inside the same immediate transaction as local acceptance writes. Pending
capture actor drift returns `409 device_adoption_actor_conflict` without repairing
the actor or changing peers and sharing policy. The transaction's assertion never
initializes or relabels actors. When no capture is pending, the existing sharing
policy checks still reject an outdated inviter without restoring its locality.
Local rejection does not roll back an acceptance already recorded remotely.

Non-recipient invitation import checks the resolved actor before contacting the
coordinator and again before its local actor upsert. If the actor changes during
the coordinator request, local persistence rejects without repairing the actor or
writing local trust/config changes. Remote acceptance may already have committed:
local rejection does not prove remote rollback or authorize a replacement attempt.

The association is not an OIDC session, a membership grant, or permission to sync.
It does not backfill creation proof for unproven rows.

Store constructors and ordinary memory reads do not create this association or
repair keys. Sync request handlers that call device-identity ensure may complete
a pending association after validating the actual local signing key.

## Local history during sync cleanup

Sync reconciliation preserves rows whose immutable local creation evidence still
matches their original content, scope, and actual runtime key. Unsigned capture
can supply its own recorded creation source without generating a signing key.
Recorded originals also survive missing or wrong keys, content or scope edits,
and foreign revisions, but these cases report `unverified_local_creation` rather
than matching creation proof.

Unproven local-looking rows in coordinator-managed scopes remain stored with the
same diagnostic. Legacy local-device labels retain their prior preservation
behavior in local, manual, invite, default, and shared-review scopes; those labels
are retention compatibility only, not evidence of authorship.

Inbound access cleanup cannot delete a recorded local original, even if its
mutable origin label names the sender. Genuine foreign rows still require the
matching sender and scope before deletion. Existing reference cleanup, session
export-key snapshots, operation acknowledgments, and committed vector effects
remain part of the deletion path.

Preserving a row grants no historical read, current write, membership, or network
permission. Cleanup diagnostics do not enroll a device, repair keys, associate
pending captures, or backfill proof. Historical reads require their own matching
creation evidence or current read permission.

## Historical reads from local creation evidence

The shared read filter permits an original local memory after scope access is lost
only when its immutable creation binding and original content and scope still
match, with no recorded foreign revision. Enrolled or adopted history also requires
the runtime's actual signing key to match the recorded device/key association.
Unsigned local capture remains readable without generating a signing key.

Copied origin labels, actor aliases, and authenticated namespaces do not supply
creation proof. Missing or wrong keys, content or scope edits, and applied foreign
revisions disable this historical-read alternative; retention still preserves the
row. Current scope permission may independently allow a read. Older rows without
creation snapshots receive no new historical access or automatic backfill.

Get, search, semantic and file-based packs, exports, and viewer read filters share
this decision. Explicit caller scope exclusions and project/date filters still
narrow results. Reads never enroll, adopt, repair keys, create schema, or write
creation facts. Historical readability grants neither current mutation authority
nor permission to transmit the memory to another device.

## Activation limits

### Optional configured operator HTTP routes

The coordinator runtime mounts POST `/v1/admin/devices/revoke-preview` and
`/v1/admin/devices/revoke`, delegating to the existing handler's `preview` and
`commit` actions. Activation requires an explicit server composition option
`deviceRevocation: { coordinatorId }` in `createCoordinatorApp`,
`createBetterSqliteCoordinatorApp`, or `createD1CoordinatorApp`. The selected ID
must satisfy controller identifier validation and match every supplied auth-link,
browser-auth, or account-change coordinator ID. The runtime pairs it with its own
captured concrete database factory; a caller cannot select another store in HTTP.
Factories must return a per-request owned store, not an externally owned shared one.

The configured Worker supplies the ID only from already validated, enabled trusted
configuration, paired with the captured `COORDINATOR_DB` binding. It checks the
same configuration/binding pin as configured authentication and operator account
qualification and refuses drift whichever operator route runs first. Admin
credentials are captured per request, not stored in that shared binding pin.
Operator requests bypass browser setup, owner admission, and maintenance. This
uses the configuration's coordinator identity, not any browser role or session.
Account qualification additionally requires owner enrollment to be enabled; global
operator revocation does not depend on that separate flag.
Legacy/unconfigured Worker factories and default `coordinator serve` do not infer
an ID; these routes remain unavailable there. The maintained operator CLI uses
these configured routes; no owner self-service journey is activated.

Every request consumes the existing unauthenticated rate-limit budget before body
reads; authenticated requests also consume the admin budget. Native WebCrypto admin
verification remains the only authority: missing/wrong admin credentials return
401 (or 429 when rate limited), while valid admin with missing, conflicting, or
invalid trusted context returns 503. No general admin string-comparison fallback
is used. Context and factory are pinned at composition; credentials are captured
at request start before the first await.

After authentication and context checks, transport admission requires POST and
`application/json` (optionally `charset=utf-8`), rejects query strings, encoded
content and ambiguous/malformed length framing, and caps declared and streamed
bodies at 4096 bytes. Unsupported methods return 405, media types 415, invalid
framing 400, and oversized bodies 413. Stream reads race request abort and a
10-second deadline through native AbortSignal seams. Cancellation never waits on
an uncooperative producer; read failures return a fixed 503 without opening a store.
The handler's exact field/key/digest checks still apply after transport admission.

Stores open lazily only after authentication and input validation and close in
`finally`, including handler failures. SQLite opens only an existing database for
these routes, without schema initialization or repair; D1 construction issues no
schema writes. Shared browser/runtime objects are not acquired or closed.

The factory captures a selected store, server-trusted coordinator ID, and optional
configured coordinator-wide admin secret. Missing/invalid context fails closed;
request origins, group metadata, and nullable coordinator IDs cannot supply it.
Admin authentication precedes body parsing and enrollment lookup. There is no
OIDC owner, group admin, actor hint, or alternate authority fallback.

Preview accepts exactly `group_id` and `device_id`; commit additionally requires
`expected_digest`. IDs retain the controller identifier rules (no trimming,
maximum 256 characters, no control/format/surrogate characters). Bodies are limited
to 4096 bytes. Callers cannot nominate keys, fingerprints, Identities, or actors.
The direct current enrollment supplies the exact group/device/public-key/fingerprint
tuple, including disabled devices. Only complete SSH Ed25519 wire keys with the
correct inner type, 32-byte key, and no trailing bytes qualify; opaque targets deny
instead of receiving weaker device-only revocation.

The SHA-256 preview digest binds an action/version domain, trusted coordinator
context, exact four-field tuple, and canonical key ID. It is not a secret, access
token, revision, or enrollment-incarnation identifier. Commit reads again, compares
the digest, then passes that captured tuple to the atomic primitive. The primitive's
exact tuple predicate rejects later key drift. Delete/recreate with identical four
fields is indistinguishable; this handler promises no stronger compare-and-swap.
Preview performs no repair, grant creation, schema writes, or tombstone writes.

Commit success returns `{ state: "revoked", version: 1, coordinator_id, group_id,
device_id, key_id, scope, revocations }`. `revocations` contains exactly two retained
per-subject references, in device-ID then canonical-key order, each with only
`subject_kind`, `subject_value`, `revocation_id`, and `created_at`. IDs and timestamps
must be nonempty strings without NUL characters; retained timestamp text is
preserved without reparsing or normalizing it. Missing, duplicate, or malformed
expected references cannot produce success; unrelated returned records are not
exposed.

Earlier overlapping revocations may retain different IDs and timestamps; each
reference preserves its own first record, not a new caller action ID. The handler
does not rewrite retained actor or evidence metadata and infers no audit actor.
Exceptions or incomplete receipts return fixed `device_revocation_incomplete`;
the outcome may be unknown, and this response promises neither rollback nor
compensation. Responses omit raw keys, credentials, actor/evidence metadata, and
backend diagnostics. Returned revocation references are not credentials.

The effect spans the whole selected database: that device ID with any key, and
that canonical key with any device ID, across all groups. Another device continues
only when both its subjects differ. This adds no propagation, push notification,
offline enforcement, or manual/direct-peer trust policy. Existing account links,
sessions, Identity grants, and stored data are not rewritten. Memberships are ended only in a
group that manages its Spaces on the coordinator; see
[Block a device](coordinator-group-access.md#block-a-device).

Existing group disable/removal does not create global subjects automatically.
Account links, browser sessions, Identity-group grants, memberships, and stored
memories are not rewritten. Revoking a signing key does not sign out Google or
revoke an account's browser session.

A global management caller must be a coordinator-wide operator or a current
OIDC-verified owner with exclusive server-verified ownership of the target
device ID and canonical key. Team/group authority alone is insufficient. Legacy
join can insert a public device ID/key without proving possession; a planted
enrollment row or actor hint cannot turn that group authority into global power.
Writer guards must preserve owner-bound ID/key uniqueness before the owner path
can activate. Ambiguous legacy targets go to the coordinator operator, not an
unverified owner or a new universal ownership framework.

### Operator CLI client

`codemem coordinator device revoke <group> <device>` is an operator-only HTTP
client for this contract, not route activation. Configured operator-context runtimes
mount the endpoints as described above; legacy/unconfigured Workers and default
`coordinator serve` leave them unavailable. It adds no owner or
group-authority fallback and makes no source-profile, database or schema writes.

Preview POSTs `{ group_id, device_id }` to `/v1/admin/devices/revoke-preview`.
JSON and noninteractive use stop after this network read. Terminal confirmation
defaults to No, has no `--yes`, rereads saved operator configuration, and POSTs
`{ group_id, device_id, expected_digest }` to `/v1/admin/devices/revoke` once.
Missing/malformed/changed saved configuration prevents dispatch. Credentials come
only from saved operator configuration, never secret arguments or environment
overrides. Strict HTTPS-origin/literal-loopback-HTTP validation precedes credential
transmission; admin requests reject redirects and do not retry.

The Core action captures request fields, phase and optional expected coordinator/
key context before awaiting transport. Only HTTP 200 with a complete phase-specific
version-1 response and exact scope/target can succeed. Preview requires `ready` and
a 64-lowercase-hex digest/key ID. Commit requires `revoked`, the reviewed coordinator
and key when expected context is supplied, and exactly two ordered subject references.
The client returns only validated public fields and preserves retained timestamp
text without date parsing. HTTP 409 `revocation_preview_stale` and
`revocation_target_unavailable` are definitive denials only at that status. Other
post-dispatch failures, including malformed commit success, have unknown outcomes;
they never imply rollback, compensation or permission to retry automatically.

### Existing revocation checks and their limits

Existing public effective writers, signed nonce admission, bootstrap and scope
authorization, and peer-candidate discovery check revocation. The existing tests
cover these paths in the core/SQLite and native D1 runtimes:

| Path | Core/SQLite tests | Native D1 tests |
| --- | --- | --- |
| Device subjects and nonce admission | [Device revocation](../../packages/core/src/coordinator-device-revocation-store.test.ts) | [Device revocation](../../packages/cloudflare-coordinator-worker/test/device-revocation.integration.test.ts) |
| Enrollment and re-enable | [Enrollment](../../packages/core/src/coordinator-enrollment-revocation.test.ts) | [Enrollment](../../packages/cloudflare-coordinator-worker/test/enrollment-revocation.integration.test.ts) |
| Recipient invitations | [Recipient](../../packages/core/src/coordinator-recipient-revocation.test.ts) | [Recipient](../../packages/cloudflare-coordinator-worker/test/recipient-revocation.integration.test.ts) |
| Project invitations | [Project](../../packages/core/src/coordinator-project-revocation.test.ts) | [Project](../../packages/cloudflare-coordinator-worker/test/project-revocation.integration.test.ts) |
| Join approval | [Join](../../packages/core/src/coordinator-join-revocation.test.ts) | [Join](../../packages/cloudflare-coordinator-worker/test/join-revocation.integration.test.ts) |
| Controller and account-link authority | [Controller](../../packages/core/src/coordinator-controller-revocation.test.ts), [link](../../packages/core/src/coordinator-auth-link-revocation.test.ts) | [Controller](../../packages/cloudflare-coordinator-worker/test/controller-revocation.integration.test.ts), [link](../../packages/cloudflare-coordinator-worker/test/auth-link-revocation.integration.test.ts) |
| Identity-group grant issuance | [Grant](../../packages/core/src/coordinator-identity-grant-revocation.test.ts) | [Grant](../../packages/cloudflare-coordinator-worker/test/identity-grant-revocation.integration.test.ts) |
| Bootstrap issuance and authorization | [Issuance](../../packages/core/src/coordinator-bootstrap-revocation.test.ts), [authorization](../../packages/core/src/coordinator-bootstrap-authorization.test.ts) | [Issuance](../../packages/cloudflare-coordinator-worker/test/bootstrap-revocation.integration.test.ts), [authorization](../../packages/cloudflare-coordinator-worker/test/bootstrap-authorization.integration.test.ts) |
| Peer-candidate discovery | [Peers](../../packages/core/src/coordinator-peer-discovery-revocation.test.ts) | [Peers](../../packages/cloudflare-coordinator-worker/test/peer-discovery-revocation.integration.test.ts) |
| Effective scope authorization | [Scope](../../packages/core/src/coordinator-scope-authorization.test.ts), [API](../../packages/core/src/coordinator-scope-authorization-api.test.ts) | [Scope](../../packages/cloudflare-coordinator-worker/test/scope-authorization.integration.test.ts), [API](../../packages/cloudflare-coordinator-worker/test/scope-authorization-api.integration.test.ts) |

Raw scope/membership metadata and historical receipts may retain revoked subjects;
they are inspection/history, not current eligibility. Effective authorization
denies those subjects without deleting their history. Internal opaque-key
compatibility likewise is not authentication proof; the operator handler
requires strict SSH Ed25519 evidence and both global subjects.

Signed requests validate cryptography before atomic nonce admission checks the
current exact enrollment key and revocation subjects. Work admitted before a later
revocation may finish. `/v1/peers` filters candidates in its final read but does not
repeat requester admission there; it retains that admission boundary rather than
promising a new requester check at response time.

Legacy unsigned `/v1/join` can return `already_enrolled` from row existence alone.
That status is not current eligibility, a key match, or authorization, and cannot
restore access. These inspection and admission boundaries require no new store
operation or changed semantics.

A managed peer learns omissions after a successful current authorization refresh.
This is not push delivery, immediate revocation of cached direct-peer access, a new
offline expiry, or a change to independent manual trust. Whole-database device-ID
and canonical-key revocation lets another device continue only when both its
subjects differ. Operator management requires the explicit trusted runtime context
described above; it does not enable an owner self-service path.
