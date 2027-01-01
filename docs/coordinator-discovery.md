# Coordinator-backed discovery

Use coordinator-backed discovery when peers are usually reachable but their addresses change often or mDNS does not cross
the network boundary you care about (for example VPNs).

## What it does

- gives devices a stable discovery/presence plane through a self-hosted coordinator
- lets devices publish current dialable addresses
- lets peers look up fresh addresses before direct sync
- keeps direct peer-to-peer sync as the normal data path
- can [relay](relay.md) encrypted sync traffic between devices that can't reach each other, when its operator turns relay on
- can make same-group devices visible for operator review and future onboarding flows

## What it does not do

- it does not store memory payloads, including the ones it relays
- it does not queue offline sync data
- it does not replace local SQLite as the source of truth
- it is not a codemem-hosted public service
- it does not turn discovery-group membership into project access
- joining a coordinator group does not, by itself, create an active sync relationship
- joining a coordinator group does not, by itself, grant access to any Sharing domain

The normal viewer flow can still use the coordinator to complete a Team, direct-Project, or add-device invitation. Those flows create explicit identity, trust, and Project-access records; discovery-group membership alone does not.

## Config

Set these to enable coordinator-backed discovery:

- `sync_coordinator_url`
- either `sync_coordinator_group` or `sync_coordinator_groups`

Optional knobs:

- `sync_coordinator_timeout_s` - request timeout for coordinator calls (default: `3`). Viewer account ownership reviews wait at least 10 seconds.
- `sync_coordinator_presence_ttl_s` - advertised presence TTL in seconds (default: `180`)
- `sync_mdns` - keep LAN mDNS discovery enabled or disable it independently
- `sync_advertise` - controls which local addresses are published to peers and the coordinator

Environment variable equivalents:

- `CODEMEM_SYNC_COORDINATOR_URL`
- `CODEMEM_SYNC_COORDINATOR_GROUP`
- `CODEMEM_SYNC_COORDINATOR_GROUPS`
- `CODEMEM_SYNC_COORDINATOR_TIMEOUT_S`
- `CODEMEM_SYNC_COORDINATOR_PRESENCE_TTL_S`

Example config:

```json
{
  "sync_enabled": true,
  "sync_coordinator_url": "https://coord.example.com",
  "sync_coordinator_group": "team-alpha",
  "sync_coordinator_timeout_s": 3,
  "sync_coordinator_presence_ttl_s": 180,
  "sync_advertise": "tailscale"
}
```

Multi-group config is also supported:

```json
{
  "sync_coordinator_url": "https://coord.example.com",
  "sync_coordinator_groups": ["team-alpha", "lab"]
}
```

Backward compatibility:

- `sync_coordinator_group` still works
- when only the legacy single-group field is set, codemem treats it as a one-item `sync_coordinator_groups`
- when `sync_coordinator_groups` is set, the first entry becomes the legacy single-group value for compatibility with
  older surfaces

### Project migration setting

`sync_boundary_migration` (or `CODEMEM_SYNC_BOUNDARY_MIGRATION`) turned on the automatic Project moves of the
0.50.0 beta. Devices now ignore it: they no longer finish or adopt those moves or list their Projects to the
coordinator, and the `codemem sync migration` commands are gone. To move a Project between Spaces,
see [Move Spaces into Projects](user-guide.md#move-spaces-into-projects).

An install that has only used basic peer sync needs no Project migration. Pairing
connects two devices. It does not give either device access to local Project history.
Teams, verified identities, linking a device to a person and choosing a person as a
recipient require a coordinator. A managed install does not become a basic peer
install when its coordinator goes offline.

### Fill in a missing coordinator ID

A Sharing domain created without a coordinator ID still syncs, but a coordinator can only manage the
access of domains that name it. `fill-coordinator-id` writes the coordinator's own ID on the domain and on
its members. Roles, statuses and epochs don't change, and no device gains or loses access.

```fish
codemem coordinator domain fill-coordinator-id team-alpha acme-work
```

The command talks to a running coordinator, with the URL and admin secret from the codemem config, or the
secret from `CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET`. It shows the members and asks before it writes. With
`--json`, or outside a terminal, it only prints the preview. Run it again with `--digest <digest>` to
write exactly that preview. `--undo` takes the ID out of the domain and all its members again, also those
who joined later.

It changes nothing and names the reason when:

- the coordinator has no ID in its configuration. The Cloudflare coordinator uses `coordinatorId` from its
  browser authentication settings, and `codemem coordinator serve` takes `--coordinator-id`
- the domain already has an ID, or another domain of the group has a different one. An undo needs the
  domain to have this coordinator's ID
- a member already has an ID, or for an undo a different one
- the change would make a member current, or end that
- the coordinator manages the domain's access, or is about to
- after the preview, the domain or its members changed, the group was archived, or its other domains'
  coordinator IDs changed

A device that is reading the domain's members at that moment can miss that one refresh, and with it the
relay. It keeps its last answer, and its next sync pass works.

Before an undo, let every device sync once on 0.47 or newer. Older versions stored the domain's ID as the
coordinator sent it. If that wasn't the device's own coordinator URL, the device can't refresh after the undo.
Fill the ID in again, let the device sync, then undo.

Don't use `domain update --coordinator-id` for this. It ends the access of every member until you grant it
again.

## Built-in coordinator service

The preferred self-hosted deployment path is the first-party TypeScript coordinator service shipped in the main
`codemem` CLI. Its HTTP surface is implemented with Hono and exposed through `codemem coordinator serve`.

`coordinator` is now a **top-level command** (`codemem coordinator ...`). The legacy path `codemem sync coordinator ...`
still works as a compatibility alias but is hidden from help and shell completion.

Current shipped local coordinator CLI surface:

```fish
codemem coordinator group create team-alpha --db-path ~/.codemem/coordinator.sqlite
codemem coordinator group list --db-path ~/.codemem/coordinator.sqlite
codemem coordinator device enroll team-alpha <device-id> --fingerprint <fingerprint> --public-key-file ~/.codemem/keys/device.key.pub --db-path ~/.codemem/coordinator.sqlite
codemem coordinator device list team-alpha --db-path ~/.codemem/coordinator.sqlite
codemem coordinator domain list team-alpha --db-path ~/.codemem/coordinator.sqlite
codemem coordinator domain create team-alpha acme-work --label "Acme Work" --db-path ~/.codemem/coordinator.sqlite
codemem coordinator domain update team-alpha acme-work --label "Acme Work" --db-path ~/.codemem/coordinator.sqlite
codemem coordinator domain fill-coordinator-id team-alpha acme-work
codemem coordinator domain members team-alpha acme-work --db-path ~/.codemem/coordinator.sqlite
codemem coordinator domain grant team-alpha acme-work <device-id> --effect-id <effect-id> --db-path ~/.codemem/coordinator.sqlite
codemem coordinator domain revoke team-alpha acme-work <device-id> --effect-id <effect-id> --db-path ~/.codemem/coordinator.sqlite
codemem coordinator device rename team-alpha <device-id> --name "work-laptop" --db-path ~/.codemem/coordinator.sqlite
codemem coordinator device disable team-alpha <device-id> --db-path ~/.codemem/coordinator.sqlite
codemem coordinator device enable team-alpha <device-id> --db-path ~/.codemem/coordinator.sqlite
codemem coordinator device remove team-alpha <device-id> --db-path ~/.codemem/coordinator.sqlite
codemem coordinator grant list team-alpha --db-path ~/.codemem/coordinator.sqlite
codemem coordinator grant revoke <grant-id> --db-path ~/.codemem/coordinator.sqlite
codemem coordinator serve --db-path ~/.codemem/coordinator.sqlite --coordinator-host 0.0.0.0 --coordinator-port 7347
codemem coordinator invitation create --team "Platform" --review
codemem coordinator invitation create --team "Platform" --reviewed-onboarding-digest '<digest>'
codemem coordinator invitation accept <invite>
codemem coordinator invitation accept '<recipient-invite>' --review --json
codemem coordinator invitation accept '<recipient-invite>' --reviewed-onboarding-digest '<digest>' --json
codemem coordinator request list team-alpha --db-path ~/.codemem/coordinator.sqlite
codemem coordinator request approve <request-id> --db-path ~/.codemem/coordinator.sqlite
codemem coordinator request deny <request-id> --db-path ~/.codemem/coordinator.sqlite
```

This keeps the primary deployment path inside the main `codemem` artifact and reuses the current TypeScript sync
auth/signature verification code directly.

Recipient Team/add-device invites require explicit review and digest acceptance;
the bare import above is for legacy invitations. Review needs an initialized
device and matching keys and does not change local state or consume the invite.
Use the same profile and device-name override for review and acceptance. Invitation
requests reject redirects to keep the token at its original endpoint. See
[recipient invitation review](user-guide.md#review-and-accept-recipient-invitations).

These group/device management commands operate on the built-in local coordinator store only in the current TS CLI.
Remote coordinator admin for invites and join-request review exists separately; remote device-admin parity remains a
follow-up.

### Admin actions that give access back

Turning a device on, approving a join request, enrolling a device, making a Space active and
unarchiving a group can all make stored Space access count again. Before the CLI or Viewer saves one
of these, it checks the sharing records on the device that you run it on:

- If the records exclude a device that would get access back, nothing is saved. The message names the
  device and the Space and says what to do next. No option skips the check.
- If any list that the check reads from the coordinator fails or is incomplete, nothing is saved.
  In a group with many Spaces, unarchiving can wait a few minutes for the coordinator's limit on
  reads.
- A device without sharing records says that it couldn't check, and saves the change.

A direct grant of a Space to a device, with `codemem coordinator domain grant` or in Viewer, is
checked the same way. A refusal names the Space, the device and why this device's records keep it
out, and what to do where something can change that.

The check reads this device's database (`CODEMEM_DB`, or the default one). On these commands,
`--db-path` names the coordinator's database. The members of a Space can change between the check
and the save.

To unarchive a group, the check needs a coordinator that lists an archived group's Spaces. With an
older coordinator, a device with sharing records says to update it. On a hosted coordinator, turning
a device on or approving a join request in an archived group says to unarchive it first.

If unarchiving is refused, you can remove the named device's access while the group stays archived:

```sh
codemem coordinator domain revoke <group-id> <space-id> <device-id> --effect-id <new-id>
```

The refusal names the `--db-path` or `--remote-url` to add, so that the command reaches the same
coordinator. An admin can give the device that Space again later, if the group is adopted, isn't
archived, and the admin device's records allow it. See
[Add a device back](contracts/coordinator-group-access.md#add-a-device-back).

## Optional account linking

On an active enrolled device whose current Identity matches coordinator eligibility, users can link Google through the normal `device_claim` path without an administrator credential or review command. It links only that current Identity; it does not change keys, enrollment, grants, history, or another device's access. That path cannot enroll a separate owner profile until a future qualified authority upgrade exists. For the reviewed bootstrap alternative, follow the [first-owner bootstrap recipe](user-guide.md#first-owner-bootstrap-before-teams).

The review below is a separate administrator workflow for legacy ownership or enrollment. It uses the configured coordinator-admin credential; it grants no new access and does not enable Google, relay, or account-link routes.

For that operator review, run this on the existing device:

```fish
codemem coordinator owner review team-alpha --coordinator "https://coord.example.com"
```

The command opens the existing device memory database read-only and previews the
device, current Identity, memory-author counts, and active Team/direct-Project
counts. The preview does **not** move memories, change keys, enroll a device,
adopt an Identity, or change access. It also does not infer ownership from memory
origin metadata.

The first request is preview-only. In an interactive terminal, a second request
is sent only after an explicit confirmation; the default answer is **No**. JSON
and non-terminal runs stay preview-only. Before confirming, the command rereads
the local device and Identity and stops if either or the coordinator endpoint
changed.

The reread also compares whether the current Identity and device-assignment records
exist. Records appearing or disappearing during confirmation require a fresh
preview, even when the derived Identity and device key are unchanged.

The coordinator records an immutable controller review only after that explicit
confirmation. It recomputes server-owned evidence before writing, so a changed
enrollment, key, group, or reviewed invitation stops the request without a
write. Existing conflicting or revoked reviews are never overwritten.
The database compares all matching invitation evidence atomically during insertion
and retry, so changes after the preview read cannot approve stale evidence.
The CLI displays the total reviewed invitation count; JSON includes at most ten
invitation references, but every matching invitation is checked.

If the local database lacks the required actor or binding tables or columns, has another
active local actor, or identifies a revoked or differently bound device, the
command fails closed with `needs_review`. It does not initialize or migrate the
database. Missing count tables display as unknown, not zero.

The command reads the existing coordinator configuration for its endpoint and
admin credential. Do not place that credential in command arguments or output.
When using `--config`, ensure its Identity setting matches the configuration used
by the runtime; selecting a review configuration does not change runtime settings.
A differing `CODEMEM_DEVICE_ID` override stops the review without a write.
`--config` selects that configuration, and `--db-path` selects the device memory
database, not the coordinator's server database.

Run the interactive link command from a terminal on the device being linked. It resolves the current configuration or environment Identity and readiness automatically:

```fish
codemem coordinator account link team-alpha --coordinator "https://coord.example.com"
codemem coordinator account link team-alpha --coordinator "https://coord.example.com" --loopback-host "::1"
```

`--config` selects the saved coordinator configuration, and `--db-path` selects the **device's memory database**, not the coordinator database used by admin commands. `CODEMEM_KEYS_DIR` selects existing device keys when configured. The command never creates keys, enrolls a device, adopts another Identity, or changes Project access. Remote coordinators require HTTPS; literal HTTP loopback origins are allowed only for local development.

Open the private link printed to terminal stderr, review the account, Identity,
and device in the browser, then return to the coordinator tab to finish. Do not
share or log the link. JSON and nonterminal execution are rejected before an
attempt starts so the private URL cannot enter structured output.

The command holds an exact IPv4 or IPv6 loopback listener before creating the
attempt, signs its requests with the existing device key, and waits at most ten
minutes. Interrupting it attempts to cancel only its own request. If cancellation
or the final reply cannot be confirmed, the command reports that uncertainty
instead of claiming a rollback; an already completed link may still exist.

If linking returns `auth_link_review_required`, check the current Identity and coordinator status again. If it still cannot link, ask the coordinator operator; do not run an administrator command or use administrator credentials as a client workaround.

If review conflicts, is revoked, or stops, ask the coordinator operator. A
rejected request does not replace any existing account link, so do not create
another Identity, key, or credential as a workaround.

An account-link conflict can involve the Google account or the coordinator
Identity, including a revoked binding; changing accounts does not necessarily
resolve it. If this account already belongs to the intended Identity, sign in at
the configured coordinator's `/auth/sign-in`; otherwise ask the operator.
Replacing or removing account links is not supported by these commands.

## Discovery groups vs sync peers

Coordinator group membership and sync peer relationships are not the same thing.

- **Coordinator group membership** means a device is enrolled and can participate in coordinator-backed discovery.
- **Sync peer** means a local device has an explicit `sync_peers` relationship it will use for direct replication.
- **Sharing-domain membership** means a device is explicitly granted access to a `scope_id` such as `acme-work`.

Today, coordinator-backed discovery refreshes dialable addresses for sync, but it does not automatically create, repair,
or remove local `sync_peers` entries. That means a same-group device can be enrolled and discoverable without becoming
an active sync peer.

The same separation applies to Sharing domains: being in `team-alpha` does not
authorize a device to receive `acme-work`, `personal:<actor_id>`, or any other
domain. The coordinator group is the administrative container. The Sharing
domain grant is the data-access decision. No grant covers private memories: they
stay on the device where you wrote them.

In the normal viewer vocabulary, people join **Teams**, share exact **Projects**, and review inherited Projects when adding a **device**. **Spaces** are the user-facing access boundaries. Advanced coordinator commands expose the underlying group, Sharing-domain, grant, and `scope_id` records used to enforce those choices.

## Project-first sharing and advanced administration

For an ongoing group, use two separate steps:

1. Assign exact **Projects** to a **Team**.
2. Send **Invite Team member**.

That onboarding invitation does not create Project-to-Team assignments. It links the Identity and device, then inherits every current and future Project already assigned to the Team. Review those Projects before sending or accepting the invitation.

For a direct share, which is [paused](user-guide.md#share-exact-projects):

1. Choose **Share exact Projects** and select one Identity and the exact Projects.
2. Review existing-memory counts and future sharing, then send the expiring invitation.
3. The recipient reviews and accepts it before initial sync starts.

When an existing Identity adds another device, create an add-device invitation and review the exact Projects inherited from that Identity's direct and Team access. Acceptance cannot add unrelated Projects or remove existing exclusions.

The coordinator remains the authority for the invite and access steps, but its groups, devices, Spaces, and grants are advanced administration—not normal teammate setup. The Viewer no longer creates connection-only coordinator invites. Advanced and Coordinator Administration send you to **Sharing**, where invitations are Team or add-device invitations. Older connection-only codes and manual pairing still work, but they don't grant Project access by themselves.

## Sharing-domain membership and revocation

Use coordinator Sharing-domain commands when a group needs explicit access
boundaries inside the same discovery/admin group. A common setup is one group
for `team-alpha`, with separate domains such as `acme-work`, `oss-codemem`, and
possibly one personal domain for the shared memories on a person's own devices.

Minimal flow:

```fish
codemem coordinator domain create team-alpha acme-work --label "Acme Work" --db-path ~/.codemem/coordinator.sqlite
codemem coordinator domain grant team-alpha acme-work <device-id> --effect-id <effect-id> --db-path ~/.codemem/coordinator.sqlite
codemem coordinator domain members team-alpha acme-work --db-path ~/.codemem/coordinator.sqlite
```

Operational rules:

- Effect ids make membership mutations deterministic and idempotent; use a stable unique value for each intended mutation.
- Grants and revocations are explicit per `(group, scope_id, device_id)`.
- Membership epochs make cached grants stale after revocation or replacement.
- Revocation stops future sync after peers refresh membership. It does not erase
  memories already copied to a revoked device.
- Revoking a device that is already revoked succeeds, changes nothing, and doesn't
  record the effect id. If other requests keep changing the membership during a
  revocation, the coordinator answers `409 scope_membership_changed`. The same
  request can be sent again.
- A new grant or a retry cannot restore revoked access to a domain. If the
  request passes the other grant checks, the coordinator returns
  `scope_membership_revoked`. The device keeps its access to other domains.
- If a Project is still shared with a revoked device, that refusal does not stop
  scheduled reconciliation from granting the Project's other approved devices. The
  Project needs attention until the revoked device is no longer one of its
  recipients. Codemem checks what every approved device supports before it grants
  any of them, so new grants still wait while the revoked device is offline.
- Disabling a device enrollment revokes future delivery only for that coordinator group; merely being offline does not. The global identity device can remain active and retain access through other groups.
- Only an admin can turn that group enrollment back on. Accepting an invitation, approving a join request and enrolling the device again are refused while it is off. Re-enabling clears the disabled state. The next owner reconciliation pass grants only the Projects currently authorized through direct shares and Team policies for the group; unrelated Projects stay absent. A Project whose access was already revoked while the enrollment was disabled stays revoked. A global identity-device revocation is separate and is not restored by re-enabling a group enrollment.
- Project include/exclude filters can only narrow data after the Sharing-domain
  membership check passes.
- Local-only domains and migration review domains are not valid broad sharing
  targets.

If the coordinator is unavailable, peers can still attempt direct sync using
cached peer addresses and cached membership state. They must not treat a
coordinator outage as permission to widen access. When membership cannot be
verified for a scoped operation, fail closed or keep data local until the cache
is refreshed.

### Compatibility and reassignment

Project-first sharing may move selected project history into a managed boundary. For history that could already have replicated, participating owner devices must negotiate support for `reassign_scope`. If a required device lacks that capability, setup fails closed before any partial migration; update that device and retry the sharing operation.

Older invitations and pairing payloads continue to parse through their legacy enrollment paths. They remain valid for compatibility, but are clearly separate from a project-scoped invite and cannot silently acquire its access.

## How discovery works

With coordinator-backed discovery enabled, codemem uses three sources of peer addresses:

1. fresh coordinator presence records
2. locally cached peer addresses in `sync_peers.addresses_json`
3. mDNS-discovered addresses on LANs where mDNS works

Dial preference is intentionally conservative:

1. coordinator responses refresh the stored peer-address cache
2. if mDNS returns addresses on the current LAN, codemem still tries those first
3. otherwise codemem uses the stored address cache, which may have been refreshed by the coordinator

Codemem keeps at most eight normalized addresses per peer in the active cache and during direct dialing. Fresh coordinator
candidates come first, with up to six slots reserved when enough candidates exist, even if paired addresses fill the cache.
Coordinator IPv6 link-local candidates come after other fresh candidates; order within each group stays unchanged. This
keeps link-local interface addresses from crowding out candidates usable across network boundaries, without guessing which
IPv4 address or network will work. Link-local addresses remain eligible, including manually paired and successful fallbacks.

When six fresh candidates occupy the active cache, up to two protected fallbacks remain, with the last successful address
first, followed by manually paired addresses. Fewer fresh candidates leave more room for fallbacks. Explicitly paired
addresses retain their separate stored copy across refreshes. Verified re-pairing preserves the supplied address order and
reserves enough slots for those addresses (up to eight), even when that leaves less room for fallbacks.

For older peers whose addresses predate source tracking, codemem retains the original list separately and includes the
first and last two as fallback candidates when it compacts the active cache; available fallback slots determine how many
remain active. This preserves the original data without allowing thousands of obsolete Docker, VPN, DHCP, or temporary
IPv6 addresses to consume a daemon tick in serial attempts.

If the coordinator is unavailable, codemem falls back to cached addresses and mDNS.

Address storage is normalized to explicit base URLs (for example `http://host:7337`) so equivalent discovery results do
not accumulate as mixed `host:port` and `http://host:port` variants in local peer caches.

## Auth model

- the coordinator is self-hosted/operator-run
- devices authenticate with their existing sync keypair
- enrollment is explicit per device/group
- there is no username/password or codemem-operated account layer in this model

Direct sync authentication failures always return a generic `401 unauthorized` response. Recipient mismatches and
signature downgrades are recorded only in server-side diagnostics so publicly reachable listeners do not disclose peer
enrollment or signature-validation details.

## Remote admin flow

Built-in local coordinator management commands operate directly on the local SQLite store.

For remote coordinators, the first admin model uses a separate operator-managed admin secret. The currently shipped TS
CLI uses that remote admin path for invite creation and join-request review; remote device-admin parity is deferred.

Device participation auth still uses the enrolled device keypair for `presence` and `peers` endpoints; the admin secret
is only for remote mutation/listing endpoints.

Admin requests do not follow HTTP redirects, even to another path on the same
origin. Configure `sync_coordinator_url` or `--coordinator` with the final API URL
if a proxy or URL alias redirects requests. This prevents forwarding the admin
credential; ordinary discovery and direct-sync request behavior is unchanged.

## Canonical deployment target

The built-in coordinator (`codemem coordinator serve`) is the canonical deployment target for ongoing product
development, E2E validation, and dogfooding.

Recommended deployment patterns:

- **Native**: run `codemem coordinator serve` on a reachable machine (VPS, homelab, always-on workstation)
- **Container**: run via Docker/Podman with the coordinator SQLite volume mounted
- **Exposure**: use Tailscale Funnel or Cloudflare Tunnel to make the coordinator reachable from outside a local network

This keeps the deployment path inside the main `codemem` artifact and ensures new coordinator features (invites, join
requests, admin flows) are immediately available. It is also the fastest path to validate coordinator behavior before
introducing Cloudflare-specific runtime/storage constraints.

## Cloudflare Worker reference deployment

A Cloudflare Worker deployment path exists for the coordinator contract. The current Worker implementation source lives in
`packages/cloudflare-coordinator-worker/`, while `examples/cloudflare-coordinator/` now only provides a Wrangler config
wrapper around that package worker.

If you are deploying on Cloudflare Workers + D1, use `docs/cloudflare-coordinator-deployment.md` as the canonical
runbook.

It remains useful for experimentation, but it is not the canonical runtime for current product development.

The long-term Cloudflare direction should build from the TypeScript coordinator contract rather than from the old Python
era deployment story. Today, the practical sequence is:

1. validate the built-in TS coordinator on Node/Linux with `codemem coordinator serve`
2. adapt/package that validated coordinator surface for Cloudflare

Use the Worker reference path only when you specifically want a serverless/edge experiment and are comfortable with
feature lag — new coordinator capabilities may land in the built-in coordinator first and may not be ported to the
reference Worker immediately. When you do choose it, follow the dedicated Cloudflare runbook instead of relying on the
older scattered example notes.

## Direct peer HTTP connections

Recipient-bound direct peer requests close their HTTP connection after each response, including status and snapshot reads. Sync preparation can block the sender's event loop long enough for an earlier connection to exceed the peer's idle timeout; reusing that connection can then fail before a write receives an HTTP response.

This connection policy does not change signatures, device trust, sharing grants, request bodies, or cursor acknowledgements. It does not retry failed writes automatically. Coordinator and administrator requests keep their existing connection policy. The tradeoff is an extra connection handshake for each direct peer request.

## Peer-memory cleanup

Peer-memory cleanup resolves authorization once per scope within each cleanup transaction, rather than repeating the same database queries for every memory. Each new cleanup transaction starts with fresh lookups, so membership, revocation, and policy changes are not hidden by a cache shared across sync passes.

## Always-on peers

If you need a high-uptime sync backstop, deploy an anchor peer separately from
the coordinator. The anchor peer is a normal codemem peer with explicit
Sharing-domain grants and its own local SQLite database. See
[`docs/anchor-peer-deployment.md`](anchor-peer-deployment.md).

## Current limitations

- no offline buffered delivery yet
- no central search or server-side memory store
- no richer enrollment UX beyond explicit operator setup

Those are deliberate non-goals for the coordinator MVP.
