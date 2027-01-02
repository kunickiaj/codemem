# Deploying the coordinator

The built-in TypeScript coordinator is the canonical **operator deployment** target for cross-network discovery. Normal teammate sharing is **Projects → Sharing → Devices → Health**; the coordinator, Teams, Spaces, grants, and direct-peer state are Advanced compatibility and operations mechanics.

The coordinator HTTP service is Hono-based, but the canonical deployment path today is still the built-in
`codemem coordinator serve` runtime on Node/Linux with a local SQLite database. If your end goal is Cloudflare,
validate this Linux/Node flow first, then use the dedicated Worker runbook in [Cloudflare coordinator deployment](cloudflare-coordinator-deployment.md).

If you want the fastest clean validation path, use [the coordinator E2E runbook](coordinator-e2e-runbook.md) alongside this guide.

## What the coordinator does (and does not do)

- It enrolls devices in a coordinator group and advertises fresh peer addresses.
- It does **not** grant a Project, create a direct peer relationship, or store memory payloads.
- If you turn on [relay](relay.md), it also passes encrypted sync traffic between devices that can't reach each other.
- **Sharing** manages Project recipients, while authoritative Team policy determines which member devices are eligible. **Devices** shows registered devices and direct Project access without inferring Team access from membership; **Health** distinguishes waiting from needs-attention recovery.
- Removing Project access stops future delivery but cannot erase a copy already delivered to a device.

Use the controls below only when you operate a coordinator, diagnose compatibility, or maintain an existing integration. Internal identifiers, fingerprints, addresses, scopes/grants, filters, epochs, and cursors belong in this operator surface—not the normal sharing workflow.

## Quick start (native)

```fish
# Install codemem CLI (makes the `codemem` command available)
npm install -g codemem

# Create a coordinator group
codemem coordinator group create my-team --db-path ~/.codemem/coordinator.sqlite

# Set an admin secret (required for creating invites via the API)
set -x CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET (openssl rand -base64 32)

# Start the coordinator
codemem coordinator serve --db-path ~/.codemem/coordinator.sqlite --coordinator-host 0.0.0.0 --coordinator-port 7347
```

The coordinator is now listening on port 7347. Devices on the same network can connect using this machine's IP address.

**Important:** Save the admin secret — you'll need it in your client config to create invites from the UI or API. The
coordinator rejects admin operations (invite creation, join request review) without it.

When you upgrade the coordinator, stop the earlier release before you start the new one on the same database, and
do not open that database with an earlier release afterwards. Join requests now keep only the digest of their
invitation token. An earlier release cannot find their invitation, so it would approve them without checking
whether the inviter was removed.

Invitation tokens are encrypted at rest only after one more step. Until then the coordinator stores each token as
earlier releases did, together with its digest. To start encrypting:

1. Stop every process that opens the coordinator database: `codemem coordinator serve`, its container, and any
   other codemem command pointed at the file.
2. Check that none is left. `lsof ~/.codemem/coordinator.sqlite` must print nothing.
3. Record that no earlier release opens the database, and encrypt the stored tokens:

   ```fish
   codemem coordinator invitation record-floor 1 --db-path ~/.codemem/coordinator.sqlite
   ```

4. Start the coordinator again with this release.

The command refuses a version above the one this release supports. It checks the key before it records anything:
a configured key must be a 32-byte key, and without one, the key file must be usable or the command creates it.
If the database sits on a filesystem without hard links, such as some network or FAT volumes, the command cannot
create the key file safely. It then records nothing and asks you to set `CODEMEM_INVITE_TOKEN_KEY` or
`sync_coordinator_invite_token_key` yourself. From then on the coordinator stores each
invitation token only as a digest and as ciphertext, so it can rebuild the link when an admin copies it again. Do
not open the database with an older codemem release afterwards: it would accept and hand out the stored
placeholders. On first use the coordinator creates the key in a file next to the database's real path,
`~/.codemem/coordinator.sqlite.invite-token-key` for the default path, readable only by its user, and logs
`created invite token key at <path>`. It refuses an existing key file that other users can read, that is a link,
or that holds no 32-byte key. Back that file up with the database. Losing it only stops **Copy invite** for
open invitations: they can still be accepted, and new invitations get a new key. A configured key always wins over
the file: `CODEMEM_INVITE_TOKEN_KEY`, or `sync_coordinator_invite_token_key` in the codemem config file. To rotate,
move the current value to `CODEMEM_INVITE_TOKEN_KEY_PREVIOUS` (or `sync_coordinator_invite_token_key_previous`) and
set a new key. [Rotate the key](cloudflare-coordinator-deployment.md#rotate-the-key) says when the previous key can
go. The Viewer never shows either key.

## CLI reference

### Coordinator server

```fish
codemem coordinator serve [OPTIONS]
```

| Option      | Default       | Description                            |
|-------------|---------------|----------------------------------------|
| `--db-path` | `~/.codemem/coordinator.sqlite` | Path to coordinator SQLite database    |
| `--coordinator-host` | `127.0.0.1`   | Bind address (`0.0.0.0` for all interfaces) |
| `--coordinator-port` | `7347`        | Listen port                            |
| `--coordinator-id` | none | The coordinator's own ID: the exact `sync_coordinator_url` its devices use. New Sharing domains get it when they name no ID. |

### Team management (Advanced/operator)

```fish
# Create a group
codemem coordinator group create <group-id> --db-path <path>

# List groups
codemem coordinator group list --db-path <path>

# Enroll a device directly (admin)
codemem coordinator device enroll <group-id> <device-id> \
  --fingerprint <fingerprint> --public-key-file <path> --db-path <path>

# List enrolled devices
codemem coordinator device list <group-id> --db-path <path>

# Rename, disable, enable, or remove a device
codemem coordinator device rename <group-id> <device-id> --name "work-laptop" --db-path <path>
codemem coordinator device disable <group-id> <device-id> --db-path <path>
codemem coordinator device enable <group-id> <device-id> --db-path <path>
codemem coordinator device remove <group-id> <device-id> --db-path <path>

# Invite / join-request commands
codemem coordinator invitation create --team <team> --review
codemem coordinator request list <group-id> --db-path <path>
codemem coordinator request approve <request-id> --db-path <path>
codemem coordinator request deny <request-id> --db-path <path>
```

### Invite and join flow

```fish
# Review, then create a Team invitation (Team admin, on their own device)
codemem coordinator invitation create --team <team> --review
codemem coordinator invitation create --team <team> --reviewed-onboarding-digest <digest>

# Import an invite (teammate)
codemem coordinator invitation accept <encoded-invite>

# List pending join requests (admin)
codemem coordinator request list <group-id> --db-path <path>

# Approve or deny (admin)
codemem coordinator request approve <request-id> --db-path <path>
codemem coordinator request deny <request-id> --db-path <path>

# Start encrypting invitation tokens once no older codemem release opens the database (admin)
codemem coordinator invitation record-floor 1 --db-path <path>
```

## Container deployment

No official Dockerfile is shipped yet. Here is a minimal example:

```dockerfile
FROM node:24-slim

RUN npm install -g codemem

VOLUME /data

EXPOSE 7347

ENTRYPOINT ["codemem", "coordinator", "serve", \
  "--db-path", "/data/coordinator.sqlite", \
  "--coordinator-host", "0.0.0.0", "--coordinator-port", "7347"]
```

Build and run:

```fish
docker build -t codemem-coordinator .
docker run -d --name coordinator -p 7347:7347 -v coordinator-data:/data codemem-coordinator
```

Initialize the group from the host:

```fish
docker exec coordinator codemem coordinator group create my-team --db-path /data/coordinator.sqlite
```

## Exposing the coordinator

Devices reach the coordinator over HTTPS. `codemem coordinator serve` speaks plain
HTTP, so put something that terminates TLS in front of it, such as Tailscale Funnel,
Cloudflare Tunnel or a reverse proxy. Two recommended options follow.

A device uses a coordinator URL only when it starts with `https://`, or with
`http://` for a coordinator on the same machine (`127.0.0.1`, `::1` or `localhost`).
A coordinator URL carries the admin secret and invitation tokens, and a device takes
other devices' keys from the coordinator's answers, so plain HTTP lets anyone on the
network path read and change them. With any other URL:

- `codemem sync connect` and `codemem coordinator invitation create` refuse it.
- An invitation that points to it is refused before anything is sent.
- A device that already has it configured stops using the coordinator, and
  `codemem sync doctor` says why. Change `sync_coordinator_url` to the `https://`
  address. A URL with no scheme, such as `coord.example.com`, is refused too.

Whatever terminates TLS in front of the coordinator is trusted as much as the
coordinator: it can rewrite membership answers, so run it on infrastructure you
control.

### Plain HTTP on a network you trust

To use a plain `http://` coordinator on another host anyway, for example in a
Docker test network, set this in the environment of every device that talks to it:

```fish
set -x CODEMEM_ALLOW_INSECURE_COORDINATOR_HTTP 1
```

It is an environment variable and not a config key, so the viewer and an invitation
cannot turn it on. The URL still needs its `http://` in front.

### Tailscale Funnel

Tailscale Funnel exposes a local port to the internet via your Tailscale network with automatic TLS.

```fish
# Start the coordinator
codemem coordinator serve --db-path ~/.codemem/coordinator.sqlite --coordinator-host 0.0.0.0 --coordinator-port 7347

# In another terminal, expose via Funnel
tailscale funnel 7347
```

Teammates configure their client with the Funnel URL (e.g. `https://your-machine.ts.net:443`).

### Cloudflare Tunnel

Cloudflare Tunnel exposes a local port through Cloudflare's network, giving you a stable public hostname with TLS.
This is the simplest way to put the built-in TS coordinator behind Cloudflare without changing the coordinator runtime
itself.

```fish
# Start the coordinator
codemem coordinator serve --db-path ~/.codemem/coordinator.sqlite --coordinator-host 127.0.0.1 --coordinator-port 7347

# Start the tunnel
cloudflared tunnel --url http://localhost:7347
```

Use the generated `*.trycloudflare.com` URL for quick testing, or configure a named tunnel with a custom domain for
production use.

## Client configuration (Advanced/operator)

Once the coordinator is reachable, teammates configure their codemem client:

**Admin's machine** (the device running the coordinator):

```json
{
  "sync_enabled": true,
  "sync_coordinator_url": "https://coord.example.com",
  "sync_coordinator_group": "my-team",
  "sync_coordinator_admin_secret": "<the secret you generated above>"
}
```

The admin secret lets you create invites and review join requests from the viewer UI or API. Only the admin needs this.

An admin secret belongs to one coordinator address, and codemem sends it nowhere else. This holds for
the secret in the config and the one in `CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET`, also with
`--remote-url`. A secret that you type with `--admin-secret` goes where you point it.

Which address depends on where the secret is:

- A secret in the config goes to the saved `sync_coordinator_url`.
- A secret in `CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET` goes to `CODEMEM_SYNC_COORDINATOR_URL` when that
  is set, and otherwise to the saved address.

Requests to any other address are refused. When the config and the variable hold the same secret, it goes
to both addresses. A coordinator address with a query or a fragment gets no admin secret. To use a saved secret with the address in the variable, set
`sync_coordinator_url` in the config to that address. Codemem then records the address as a salted hash
of the secret in `sync_coordinator_admin_secret_bindings`: when the service starts, when codemem is
about to change the saved address, and otherwise on the first admin request. If your coordinator moves
to another address and keeps its secret, remove `sync_coordinator_admin_secret_bindings` from the
config.

An address that only an invitation saved doesn't count. To use an admin secret with it, run
`codemem sync connect <address>` with that address. Codemem can't tell this for an address that an
invitation saved before this version.

Set the coordinator address first, then add the admin secret. Codemem removes the saved secret when
the address changes to another coordinator or is cleared, and tells you when it does. This applies to
`codemem sync connect`, `codemem config workspace --coordinator-url`, accepting an invitation and
enrolling an owner. Another spelling that leads to the same place, such as a slash at the end, keeps
the secret.

Codemem can't remove a secret that you set with `CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET`. While the
variable is set and no usable coordinator address is saved, an invitation is refused before anything is
sent. If the saved address is removed while the invitation is being accepted, the new one isn't saved.
Unset the variable first. `codemem sync connect` and `codemem config workspace` warn you when the
address changes while the variable is set. Both checks see only the variable of the process that runs
them. A service that already sent its secret keeps it to the old address; unset the variable there when
you change coordinators.

**Teammate devices:**

```json
{
  "sync_enabled": true,
  "sync_coordinator_url": "https://coord.example.com",
  "sync_coordinator_group": "my-team"
}
```

Or via environment variables:

```fish
set -x CODEMEM_SYNC_COORDINATOR_URL "https://coord.example.com"
set -x CODEMEM_SYNC_COORDINATOR_GROUP "my-team"
```

Or through the viewer UI: Settings → Device Sync → Coordinator URL / Group.

**Note:** Teammates who join via an invite link don't need to configure anything manually — the invite import
auto-configures `sync_coordinator_url` and `sync_coordinator_group`.

Joining the coordinator Team enrolls the device for coordinator-backed discovery, but it does not automatically create a local `sync_peers` relationship or Project grant. Direct sync still depends on explicit `sync_peers` state.

## Onboarding teammates (Advanced/operator)

### Admin-driven enrollment

The admin can enroll a teammate's device directly from the local coordinator machine:

```fish
codemem coordinator device enroll my-team <device-id> \
  --fingerprint <fingerprint> --public-key-file <path> \
  --db-path ~/.codemem/coordinator.sqlite
```

### Invite-driven enrollment (recommended)

A Team admin creates the invitation in the viewer under **Sharing → Invitations**, or from the CLI
on their own device. The CLI uses that device's memory database and config, which must hold the
coordinator admin secret. Review the Projects the invitation shares first, then create it with the
digest the review prints:

```fish
codemem coordinator invitation create --team "Platform" --review
codemem coordinator invitation create --team "Platform" --reviewed-onboarding-digest <digest>
```

Use `--add-device` instead of `--team` to invite another device for the person on this device.
The command no longer creates connection-only codes. To connect a device without sharing any
Projects, enroll it directly as shown above.

The teammate pastes the invitation in the viewer under **Sharing**, or accepts it in a terminal.
Either way, they review the access details of a Team-member or add-device invitation before joining.
For the commands, see [Review and accept recipient invitations](user-guide.md#review-and-accept-recipient-invitations).

Older connection-only codes can still be imported with
`codemem coordinator invitation accept <encoded-invite>` or in **Sharing**. For an exact-Project
invitation, use `--recipient-name "Your name"` or `--device-name "Your device"` to replace legacy
configured names that look like internal identifiers. A coordinator refuses a device whose name has
hidden or control characters or more than 120 characters. The code stays valid, so accept it again with
`--recipient-name` and another name. If an older code's policy is
`approval_required`, the teammate's join request appears in the admin's pending queue. The admin
approves it from the CLI or the viewer UI.

## Data model (operator terms)

The coordinator stores:

- group definitions
- enrolled device records (device ID, public key, fingerprint, display name, status)
- presence records (device addresses, TTL-based expiry)
- invite tokens (group-scoped, policy, expiry)
- join requests (pending, approved, denied)

All data lives in a single SQLite database. The coordinator does **not** store memory payloads. Devices sync
directly with each other, and [relay](relay.md), when you turn it on, passes their encrypted traffic when they
can't reach each other.

## Restore a backup

A restore erases later blocks, removals and refusals, and gives those devices access again. Follow
[Restore a backup](cloudflare-coordinator-deployment.md#restore-a-backup), which also has the steps for a self-hosted
coordinator.

## Troubleshooting

**Coordinator not reachable**: verify the `--coordinator-host` binding. Use `0.0.0.0` to listen on all interfaces. Check firewall
rules and that the tunnel/funnel is active.

**Device not enrolled**: run `codemem coordinator device list <group> --db-path <path>` to confirm enrollment.
Use the invite flow for self-service enrollment.

**Presence not refreshing**: check that the client's `sync_coordinator_url` matches the coordinator's reachable address
and that `sync_coordinator_group` matches a group the device is enrolled in.
