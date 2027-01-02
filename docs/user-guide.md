# User Guide

## Upgrading a device to 0.56

A device on 0.56 and a device on an earlier version don't sync with each other. Update all your paired devices, also those that you paired without a coordinator. Their pairings stay, and changes made in the meantime arrive after the update. `codemem sync doctor` and **Devices** on an updated device say when a device that it reaches directly still needs the update.

Devices that share through a coordinator sync in a new way from 0.56. Their first sync after the update can read a Space again from its start, which takes longer for a large Space.

A change that a device can't store yet waits there while later deletions still arrive. Once nothing holds it back, sync usually stores it on the next run. If another change in front of it still waits, and many changes came in between the two, it can take about a day.

## Upgrading a device to 0.53

The first upgrade needs exclusive access to the device database, and versions before 0.53 can't open the database afterwards.

1. Quit any app that runs a codemem MCP server. Stop the local service with `codemem service stop` and close any standalone Viewer or sync process that uses the same database.
2. Before opening the database with the new version, [copy it](#copy-the-database-before-053). A memory export alone won't preserve your pairing or pending changes.
3. Update the CLI and your integrations. Start the updated service with `codemem service start` if you use it, then reopen your apps.

If codemem reports that the database is in use, close the other clients and retry. If it asks for a new database file, [upgrade a separate copy](#if-codemem-asks-for-a-new-database-file).

With a coordinator, devices on 0.51, or on a 0.52 release candidate up to rc.5, don't sync with updated devices until you update them too. Their pairings stay and nothing needs repair. Changes made in the meantime arrive after the update. For devices paired without a coordinator, see [Sync without a coordinator](#sync-without-a-coordinator).

### Copy the database before 0.53

These commands use the default database, `~/.codemem/mem.sqlite`. If you use `--db-path` or `CODEMEM_DB`, or your database is still at an [older default location](#upgrading-a-device-to-052), change the paths. Copy the database with the SQLite CLI:

```fish
sqlite3 "file:$HOME/.codemem/mem.sqlite?mode=rw" ".backup '$HOME/.codemem/mem.sqlite.before-0.53'"
```

Don't add `-readonly`. After codemem stops, `sqlite3 -readonly` can fail to open the database and leave an empty copy.

Then check the copy:

```fish
sqlite3 "file:$HOME/.codemem/mem.sqlite.before-0.53?mode=rw" "PRAGMA quick_check" "SELECT count(*) FROM memory_items"
```

Upgrade only if this prints `ok` and then the number of stored memories, which is more than 0 unless you never saved one. Keep the copy until you've verified the upgrade.

To go back to an older version, use the backup you made before upgrading. It won't include changes made since you took it.

## Upgrading a device to 0.52

The first upgrade needs exclusive access to the device database, including when you upgrade from an earlier 0.52 release candidate. An older client with the database open can overwrite newer edits.

If you use the default location, check which file to back up. When `~/.codemem/mem.sqlite` is missing, codemem looks for `~/.codemem.sqlite` first, then `~/.opencode-mem.sqlite`. It uses the first file it finds without moving it. If you set `--db-path` or `CODEMEM_DB` to a different location, back up that file instead.

1. Quit any app that runs a codemem MCP server. Stop the local service with `codemem service stop` and close any standalone Viewer or sync process that uses the same database. Restarting the service alone leaves MCP servers running.
2. Before opening the database with the new version, make a private backup using a SQLite backup tool. Keep the backup until you've verified the upgrade. A memory export alone won't preserve your pairing or pending changes.
3. Update the CLI and your integrations. Start the updated service with `codemem service start` if you use it, then reopen your apps.

If codemem reports that the database is in use, close the other clients and retry. After the upgrade, you can run the service and your apps together again.

To go back to an older version, use the backup you made before upgrading. Keep the upgraded database separately. The backup won't include changes made since you took it. Never open the upgraded database with an older client, even if it lets you.

### Check pending changes after upgrading from 0.51

If you use a coordinator, a successful sync can leave new memories and redactions waiting for the first record of their Project. Other Projects and Forget can still sync. Until the redaction arrives, another device may still show the original text.

In **Projects**, ask a coordinator admin to check the **Space** column. If the Project needs a record, use **Choose Space** to confirm the intended Space and review the Git remotes before saving. Approve only the repositories that belong in that Space. Approving a remote later won’t automatically resend changes that sync already skipped.

Sync the devices again and check the affected memories on each intended recipient. Keep your backup and avoid pruning sync history until you’ve verified delivery. A snapshot can omit waiting changes, and sync needs their original history to send them later.

### If codemem asks for a new database file

Some restored databases don't use SQLite's write-ahead log (WAL). SQLite can't tell codemem whether an older client still has one of these files open. Closing the client alone won't let the upgrade proceed. Keep the original untouched and upgrade a separate copy on the same device.

With all clients stopped, use the SQLite CLI to make a backup and restore it into a new WAL database. This fish example assumes your home directory is on a local disk with room for two copies. Set `original` to the absolute path of the database you want to recover. Run the block together so each step depends on the previous one.

```fish
set original "$HOME/.codemem/mem.sqlite"
test -s "$original"
and set recovery (mktemp -d "$HOME/codemem-recovery.XXXXXXXX")
and cd "$recovery"
and sqlite3 -readonly -bail "$original" '.backup before.sqlite'
and sqlite3 -bail mem.sqlite 'PRAGMA journal_mode=WAL;' '.restore before.sqlite' 'PRAGMA journal_mode;' 'PRAGMA quick_check;'
and pwd
```

Continue only if you see `wal` twice, `ok`, and the new directory path. If a step fails, keep the original and the backup. Use a fresh directory for any retry.

In the same terminal, upgrade the new copy and check for familiar memories:

```fish
codemem memory list --all-projects --db-path "$recovery/mem.sqlite"
```

Before restarting, point **every** client at the new `mem.sqlite`. Use `--db-path` for the CLI and service, or set `CODEMEM_DB` in each app that starts codemem. An explicit `--db-path` takes precedence. Keep the original and `before.sqlite` offline. If the original changed after the backup, stop and recover from the latest copy before you sync.

## Upgrading from 0.49.1 to 0.50.0

Upgrade the CLI and the OpenCode plugin or Pi extension together, then restart the Viewer and the agent hosts.
A coordinator needs its own upgrade, described below, before devices use what 0.50.0 adds: Teams, removing a
person or a device, rejoining after a removal, and invitation tokens encrypted at rest.

To move legacy Spaces into Projects after the upgrade, see [Move Spaces into Projects](#move-spaces-into-projects).
Direct sync requires compatible clients by default, so upgrade devices that sync directly with each
other. Devices that both use relay can keep using it during the upgrade.

### Cloudflare coordinator

0.50.0 adds thirteen D1 migrations. Apply them in order, in the same window as the 0.50.0 Worker deploy:

| Migration | What it adds |
| --- | --- |
| `0048_add_device_removals.sql` | Device removal records, the removal sequence each invitation was issued after, and a key ID for each enrollment. |
| `0049_add_enrollment_removal_triggers.sql` | Triggers that apply removals to every enrollment write. After it, a Worker or CLI from before 0.50 can no longer remove a device, or enroll a device already enrolled in the group. |
| `0050_add_boundary_readiness.sql` | Tables for retired Project migration readiness records. The coordinator ignores them. |
| `0051_add_device_rejoin.sql` | Storage for a removed device that returns through Google sign-in with `codemem sync rejoin`, with an audit log. |
| `0052_add_team_member_removals.sql` | Permanent records of a person removed from one Team. |
| `0053_add_team_group_bindings.sql` | The coordinator group each Team belongs to. |
| `0054_add_coordinator_metadata.sql` | A table where the Worker records its invitation token lookup version and you record the rollback floor. |
| `0055_seal_invite_tokens.sql` | Columns for each invitation token's ciphertext and the ID of the key that sealed it. |
| `0056_add_readiness_preparations.sql` | An unused group column from the retired Project migration readiness protocol. |
| `0057_bind_boundary_readiness.sql` | An unused group column and tables from the retired Project migration readiness protocol. |
| `0058_add_project_moves.sql` | The log of the automatic Project moves, which are retired. Nothing uses it. |
| `0059_add_project_inventory.sql` | Project lists for the retired automatic Project moves. Nothing uses it. |
| `0060_add_source_attachments.sql` | Records for a later Project cutover. Applying this migration doesn't start one. |
| `0061_add_team_rosters.sql` | Empty tables for Team rosters. Applying this migration does not adopt any Teams or change access. |
| `0062_add_managed_scope_storage.sql` | Empty tables for managed Space revisions, historical Team recovery denials and preserved Space vetoes. Applying this migration does not switch authority or change access. |

If you've already applied the beta.5 migrations, `0058` and `0059` are the two new migrations for `0.50.0-beta.6`.

Upgrade in this order. The [Cloudflare deployment guide](cloudflare-coordinator-deployment.md) has the full
request and response of each step.

1. [Back up the database](cloudflare-coordinator-deployment.md#back-up-the-database). Pause auth writers, and
   ask every admin not to approve join requests until step 6.
2. Apply the migrations from the repository root:

   ```fish
   pnpm --filter @codemem/cloudflare-coordinator-worker exec wrangler d1 migrations apply codemem-coordinator --remote --config ../../examples/cloudflare-coordinator/wrangler.toml
   ```

3. Set the invitation token key. The value goes from the generator straight to Wrangler, so it is never shown,
   logged or saved. The 0.49.1 Worker ignores it:

   ```fish
   openssl rand -hex 32 | pnpm --filter @codemem/cloudflare-coordinator-worker exec wrangler secret put CODEMEM_INVITE_TOKEN_KEY --config ../../examples/cloudflare-coordinator/wrangler.toml
   ```

4. Deploy the 0.50.0 Worker as a full cutover with `wrangler deploy`, never `wrangler versions deploy` with a
   percentage. Wait until `wrangler deployments list` shows only the new version, at 100 percent, for every Worker
   bound to the database. An earlier Worker would approve the join requests this one stores without checking
   whether the inviter was removed.
5. Fill the key IDs of existing enrollments with `POST /v1/admin/devices/key-id-fill` until `remaining` is false
   and no row is blocked or skipped. Removing a device stays unavailable until then. See
   [Auth schema stages](cloudflare-coordinator-deployment.md#auth-schema-stages-0045-to-0047).
6. Give older invitations and join requests their token digests with `POST /v1/admin/invite-tokens/digests`
   until both `remaining` counts are `0`. Then resume auth writers and join approvals. Until then, an older
   invitation cannot be accepted, and a pending join request for one cannot be approved.
7. Once no earlier Worker serves the database, record the rollback floor with
   `POST /v1/admin/invite-tokens/lookup-floor` and the body `{"min_serving_lookup_version":1}`. See
   [Invitation token digests](cloudflare-coordinator-deployment.md#invitation-token-digests-rollback-floor).
8. Encrypt the tokens stored before the floor with `POST /v1/admin/invite-tokens/seal` until
   `remaining_plaintext_invites`, `remaining_plaintext_join_requests` and `remaining_spent_ciphertext` are all `0`.
   See [Invitation token key](cloudflare-coordinator-deployment.md#invitation-token-key-0055).

From step 7 on, the coordinator keeps each invitation token only as its SHA-256 digest, which acceptance looks up,
and as AES-GCM ciphertext under the key, which **Copy invite** decrypts to rebuild the link. Invitation links do
not change. Without the key, creating an invitation and **Copy invite** answer `503 invite_token_key_unavailable`,
and accepting an invitation keeps working. After recording the floor, roll back only to 0.50.0 or later.

### Self-hosted coordinator (SQLite)

`codemem coordinator serve` adds the same storage as migrations `0048` through `0061` when it opens its database
file. It also fills the enrollment key IDs and the token digests, so there is no migration command to run.

1. Stop the 0.49.1 coordinator before you start 0.50.0 on the same database, and never open that database with
   an earlier release again. An earlier release can no longer remove a device there, or enroll one already enrolled, and it would
   approve join requests without checking whether the inviter was removed.
2. Start 0.50.0 with `codemem coordinator serve --db-path <path>`.
3. To encrypt invitation tokens at rest, stop every process that opens the database and check that
   `lsof <path>` prints nothing. Then record the floor, which also encrypts the stored tokens, and start the
   coordinator again:

   ```fish
   codemem coordinator invitation record-floor 1 --db-path <path>
   ```

The coordinator encrypts nothing until this step. A key set in `CODEMEM_INVITE_TOKEN_KEY`, or in
`sync_coordinator_invite_token_key` in the codemem config file, is used first. Without one, the command creates
the key in a file next to the database's real path, `<database>.invite-token-key`, readable only by its user.
Back that file up with the database. The command checks the key, or creates the file, before it records
anything, and on a filesystem without hard links it asks for a configured key instead. See
[Coordinator deployment](coordinator-deployment.md).

### What changes for users

- **Retire device** is gone. In **Devices**, a device's menu offers **Remove device**, which stops sharing with
  it and lets it rejoin, and **Block device permanently**, for a lost or compromised device.
- Join requests are reviewed in **Devices → Join requests**, with **Approve** and **Deny**, on a device that
  holds the coordinator admin secret. **Advanced → Coordinator administration** no longer has that tab.
- **Unpair device…** in a device's menu in **Devices**, and `codemem sync peers remove`, stop only this device from
  syncing with that device. They need no admin secret and change nothing on the coordinator or on other devices.
  With a coordinator, the confirmation says "This device stops syncing with {name}. If both devices share a Team
  Project, codemem can pair them again automatically. To stop syncing with {name} on all your devices, use Remove
  device." Without one, it says "This device stops syncing with {name}. {name} keeps syncing with your other
  devices." **Advanced → Sync** device cards no longer offer it.
- Pairing and device sync moved from **Advanced → Sync** into **Devices**. **Pair a device** reviews a pasted
  pairing code, **Devices waiting for review** lists the team devices to pair with or approve, **Sync all devices** is
  the former **Sync now** button, and **Older device history** replaces **Legacy device history**. **Advanced → Sync** no
  longer has the **Join a team** form. Accept invitations in **Sharing → Invitations**.
- **Rename device** in **Devices** is the only way to rename a device.
- Assigning a device to a person, and adding, renaming, merging or removing a person, need the coordinator admin
  secret. Other devices list people without these controls and say why.
- Joining a coordinator asks for confirmation first, because the join permanently turns off syncing without a
  coordinator for this device's key. Scripts that run `codemem coordinator invitation accept` with `--json` or
  without a terminal must add `--confirm-coordinator-join`.
- Before joining, the Viewer and `codemem coordinator invitation accept` list the devices paired with
  `codemem sync pair` that this device's memories will not sync to, with each device's Projects and memory
  counts. `codemem sync connect` shows the same list and asks before saving the coordinator URL. Without a terminal
  it saves nothing until you add `--confirm-coordinator-join`. When no paired device is affected, it doesn't ask.
  Saving a coordinator group in the Viewer's settings shows the same list and asks before saving.
- Secret redaction now reaches peers for memories this device created. `codemem maintenance memory redact-secrets`
  lists as "Redacted here only" the memories in a synced scope that this device cannot show it created, because
  peers that received them keep the unredacted copy. Redact them on the device that wrote them, or remove them from
  the peers.
  If a memory changes while the command scans it, the command tells you how many it couldn't finish. Run the
  command again to retry what remains.
- Teams, sharing Projects with people, and assigning devices to people all need a coordinator. Memories move
  between devices only through Sharing domains that a coordinator manages, so two devices paired without one can
  reach each other but still exchange no memories.
- Giving a Project you have never shared to a Team or a person in **Projects → Update sharing** now sets it up for
  sharing, as **Share exact Projects** does. Before, the recipient was saved but nothing synced. Projects refuses
  the change, and saves nothing, when the Project has no Git remote, when its settings already send its memories
  somewhere else, when the Space for sharing it already holds a different Project, or when the device manages more
  than one coordinator group. See the [Sharing guide](sharing-guide.md).
- **Share exact Projects** now refuses a Project with no Git remote, as **Projects → Update sharing** does. Before,
  the invitation was sent but none of the Project's memories reached the recipient. The review's existing-memory
  count now includes only memories the recipient can receive. See [Share exact Projects](#share-exact-projects).
- Approving a join request no longer shares anything. The approved device can find and pair with the group's
  devices, but it receives no memories until you share a Project with that person or add them to a Team. See
  [Share exact Projects](#share-exact-projects) and [Set up an existing Team](#set-up-an-existing-team).
- Downgrading a device or a coordinator below 0.50 after upgrading it isn't supported. An older release opens the
  store but can leave memories duplicated or unsynced. Upgrade again to fix it.

### Move Spaces into Projects

With a coordinator, each Project's record chooses the Space its memories file into. To move a Project
that sits in more than one Space, run `codemem coordinator project review` on any device, then set the
Project's record with `codemem coordinator project set` on the admin device. Devices move their memories
only when a change to the record reaches them. A device moves a memory out of another Space it's still in only
after some change has named that Space, and out of a Space it has left on any change. The admin device names the Spaces where its own database holds the Project's memories.
For a Space it can't see, the review on the device whose memories sit there prints the `set` command with
`--source-space` for that Space. Run it on the admin device.
When the record already names the right Space but memories still sit elsewhere, the review shows a `set`
command anyway: it writes the same record again, and its preview lists the memories that will move and who
stops receiving them. See
[Choose a Project's Space](cli-reference.md#choose-a-projects-space).

`codemem sync migration plan`, `move`, `cancel` and `refile` are gone, and devices ignore
`"sync_space_migration": "on"`. A Project an earlier Space move committed shows in the review list with that
move's destination as the suggested Space. Its memories stay where they are until you set its record. If a
move was still waiting for devices to confirm when you upgraded, the upgraded device drops it and resumes
syncing that Space when it starts, and each Project's record decides what it sends and accepts there. The
coordinator can no longer commit that move once its 10-minute deadline passes. A device that still runs 0.51
keeps the Space paused until you upgrade it too. A move the coordinator commits after this device upgrades
doesn't become this device's suggested Space.

A device that upgraded from 0.51 keeps the store copy that earlier moves wrote next to the store, named after
it with `.before-project-moves.sqlite` added. Delete it yourself once you're satisfied.

## Coordinator authentication and account-management upgrades

An older coordinator can keep serving ordinary device-signed sync while optional
auth reports `coordinator_auth_schema_upgrade_required`. The operator must pause
auth writers and back up the coordinator database before running
`codemem coordinator schema upgrade-auth --db-path coordinator.sqlite --json`.
A D1 deployment applies the same cutover as numbered migration `0045`;
`codemem coordinator schema upgrade-auth --export-sql` still prints that SQL for review.
Never replay historical migrations on a deployment without a migration ledger.

**Refresh profile**, **Unlink Google account**, and later same- or different-account
linking need account management, which coordinators now install through their normal
schema path. A SQLite coordinator installs it at startup when its auth schema is intact
V2 or the earlier account extension. A D1 deployment gets it from numbered migrations
`0046` and `0047`, after the `0045` authority cutover. Pause auth writers, drain pending
attempts, back up the database and obtain separate approval before applying them, as the
[deployment guide](cloudflare-coordinator-deployment.md#auth-schema-stages-0045-to-0047)
describes. That section also covers a D1 database built from `schema.sql` or an exported
install, which needs its migration ledger created and baselined first.

The explicit commands remain for local files and exports:

```fish
codemem coordinator schema upgrade-account --db-path coordinator.sqlite
codemem coordinator schema upgrade-account --export-sql --json
```

Owner-resolution receipt storage is a separate, explicit extension that requires
the current account-management schema first. After pausing auth writers, draining
pending attempts, making a backup and obtaining separate approval, an operator can
install it on an existing regular SQLite file:

```fish
codemem coordinator schema upgrade-account --owner-resolution --db-path 'coordinator.sqlite'
codemem coordinator schema upgrade-account --owner-resolution --export-sql --json
```

This mode installs empty, immutable receipt storage only: it does not resolve an
owner, change access or provide a recovery UI. It rejects partial or unknown receipt
schemas instead of repairing them. The command does not pause writers, drain attempts
or make a backup; `--export-sql` opens no database and applies nothing, even when
`CODEMEM_DB` is set. Export cannot be combined with a database path, and
`--owner-resolution` cannot be combined with `--device-unlink`.

For local apply, use a trusted maintenance account that owns the regular database
file and its containing folder. Group/world-writable files or folders, unsafe parent
locations and detected path or identity changes are rejected; inspect the file and
parent ownership/permissions before retrying. The command does not change permissions.
Keep all writers stopped and protect the database, SQLite companion files and parent
paths from changes throughout maintenance. Canonical-path and identity rechecks detect
observed replacements but do not prove which file descriptor SQLite opened or prevent
a hostile same-account swap-and-restore race, including in WAL mode. ACL and platform
limits require separate operator inspection; see the
[local maintenance requirements](cloudflare-coordinator-deployment.md#optional-owner-resolution-receipt-storage).

## Explore the viewer

The Feed shows captured memories in the same order used when packing context: the full title, narrative, then every fact. Cards open by default; use **Collapse memory** or **Expand memory** to hide or reveal content and supplemental provenance, and use search to narrow the list.

For a memory you own and created on this device, choose **Correct memory…** in the card menu. Check the revision and audience, select the passage, enter the replacement, then choose **Review correction**. Correction history stays on this device. A private memory stays private. Its corrected text follows the same rules as the original, including any existing personal Space grants.

For shared memories, the dialog shows potential recipients in the Space or direct pairings for the session’s project. A count does not confirm delivery. **Sync is on hold** means the current project records or device state prevent sending. You can still save locally, unless no Project record on this device matches the memory or it is recorded under two Projects. Saving grants no new access.

With a coordinator, codemem refuses to correct a shared memory in a Space when no Project record on this device matches it, and saves nothing. In **Projects**, a coordinator admin can select the Project's entry in the **Space** column to open **Choose Space**, choose the intended Space, and approve the memory's recorded Git remote if appropriate. After the admin confirms the change, sync this device, reopen the memory and try again. An older memory with no recorded Git remote can't match a record, so you can't correct it while it is shared. You can still correct private memories and forget shared ones.

A shared memory can also be recorded under two different Projects, one on the memory and one on its session. Project moves and renames up to 0.52.0-rc.5 could leave it that way. Each name can reach different devices, and codemem has no record of which ones were approved. It refuses to correct such a memory while it is shared, and doesn't send its text to any device, with or without a coordinator. That includes devices that received it before. They keep the copy they have, but get no later changes. Approving a Space or a Git remote doesn't resolve this, and codemem can't merge the two names yet. You can still read or forget the memory, or change it to **Only me** and correct it, which changes only this device's copy. Memories recorded under one Project sync as before.

If the revision or audience changes before you save, reopen the memory and review it again. If Space membership is out of date, refresh sync first.

The viewer checks status every five seconds while visible and focused. Health's detailed statistics refresh automatically no more than once every 30 seconds; opening Health, returning focus, or requesting a refresh loads them immediately. While the viewer is visible but unfocused, tab data stops polling and lightweight status checks slow to every 30 seconds. Hiding the tab or opening Settings pauses regular polling.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/docs-feed-dark.png">
  <img alt="Feed showing captured memories" src="images/docs-feed-light.png">
</picture>

Optionally, use **Projects** to review project-level information. This example uses synthetic fixture data with a fictional coordinator: the **Space** column, and one Project under **Split Projects** whose memories sit in two Spaces. It does not show a successful sharing or sync flow.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/docs-projects-dark.png">
  <img alt="Projects view with fixture data: Split Projects lists garden-api in two Spaces, and the table shows each Project's Space" src="images/docs-projects.png">
</picture>

All screenshots use invented data. Maintainers can reproduce them with the [screenshot guide](docs-screenshots.md).

## Check for updates

Use the read-only release check to compare the running CLI with the latest npm release on its
installed channel. Stable versions use `latest`; prereleases use `alpha`, `beta`, or `rc`:

```fish
codemem update check
codemem update check --refresh
codemem update check --json
```

- If you're on a prerelease and a newer stable version is out, the check says so and shows the command
  to switch to it. This still works after the prerelease's npm tag has been removed.
  `codemem update install` and automatic updates stay on the installed channel.
- Results are cached locally for six hours; `--refresh` bypasses a fresh cache.
- `--json` prints one channel-aware status object and uses a non-zero exit code when no validated fresh
  or stale status is available.
- Stale validated cache data remains clearly labeled and may provide guidance when the registry is
  unavailable.
- This command never installs or executes an update. Release installation remains outside this
  read-only check. For a pnpm-global CLI, it reports the exact paired
  `pnpm add -g codemem@<exact-version> @codemem/embeddings@<exact-version>` action. Path-based
  pnpm-global detection recognizes a canonical global virtual-store entry but does not prove mutable ownership. For a
  mise-managed CLI, it reports the exact global mise action; on Linux that action is
  `env ONNXRUNTIME_NODE_INSTALL=skip mise use -g npm:codemem@<exact-version>`.
- `codemem update install` is the separate, fail-closed installer. Proven npm-global installations
  retain the 24-hour first-seen delay and install exact matching `codemem` and
  `@codemem/embeddings` versions from the public npm registry. For pnpm-global installations, it
  first runs bounded, neutral-directory `pnpm root -g`, `pnpm bin -g`, and
  `pnpm list -g --depth 0 --json` queries without a shell. It accepts only pnpm 9–11's
  `<list-root>/node_modules` root or pnpm 12's `<list-root>` root. The registered Codemem path and
  resolved entry must agree before it installs with explicit default and `@codemem` registry pins; it then verifies exact registered
  package versions and the exact launcher from the reported pnpm bin directory. It never runs a pnpm build-approval
  command; pnpm 9 still runs install scripts by default, while newer releases apply their configured build-script policy. Before a mise mutation, the installer
  reads bounded JSON from `mise ls --current` and `mise ls --global`, requires the active source
  to match a global source under the user's home directory, and requires its canonical install path
  to own the running CLI entrypoint. System, unresolved, and ambiguous custom sources are refused. It then runs
  `mise use -g npm:codemem@<exact-version>` with inherited
  environment, public default and `@codemem` registries, and Linux's CPU-only ONNX setting. Mise
  writes that exact release into the primary global config, which may move a declaration from a
  user `conf.d` or recognized user-level `~/.config/mise.toml` source to `config.toml`. Verification re-reads global state and requires `version`
  or `requested_version` to match the target,
then uses `mise exec -- codemem --version` from outside the invoking project, avoiding stale `PATH`
  entries and project-local overrides. Both paths refresh release status and stay on the installed channel. It refuses npx, Docker, pinned,
  development, stale, cross-channel, downgrade, unsupported-channel, and unknown installations. Bare `codemem update`
  remains non-mutating. As with a
  manual npm install, npm runs the packages' installation scripts for native CPU dependencies.
- Mise and pnpm-global installations are never eligible for plugin background auto-install. Changing
  either global installation requires the direct `codemem update install` command or the reported
  manual action.

## Start, stop, or restart the local service

The local service runs the viewer, sync, raw-event ingestion, and maintenance.

- `codemem service start` runs the local service in the background.
- `codemem service start -f` or `codemem service start --foreground` keeps it in the foreground.
- `codemem service stop` stops the local service, and `codemem service restart` restarts it in the background.
- `codemem service status` returns the same local operational report as `codemem status`.
- `codemem serve` remains a compatibility entrypoint. Existing `serve` invocations continue to work, and bare `codemem serve` runs the local service in the foreground.
- Only one local service runs per database, even when the database is reached through a symlink. A second start on the same database stops with "Another codemem viewer is already using …", even on another port, and `codemem service start` exits with an error instead of reporting a start. The running service holds a lock file next to the database (`mem.sqlite.viewer-lock`) until it exits, and the lock is released if the process crashes. To run two services, give each its own database.
- The lock file must sit on a local filesystem next to the database. Keep the database's folder on a local disk, and in a container mount that whole folder: mounting only the database file into a container is unsupported, because the service creates its lock file beside it and two services on either side of the mount would not see each other's lock. SQLite's own locking is unreliable on network filesystems for the same reason; see [SQLite over a network](https://www.sqlite.org/useovernet.html).
- A start waits up to 10 seconds for a service that is still shutting down to release the database. `codemem service restart` waits for the old service to exit before it starts the new one.
- A start refused because the database is locked names the process recorded next to the lock (`mem.sqlite.viewer-lock.owner`): its PID, start time and port. That record is unverified. If it is a running codemem service, stop it with `codemem service stop` using the same `--db-path` and `--port`; otherwise end that process (`kill <pid>` on macOS and Linux, `taskkill /PID <pid>` on Windows). `codemem service stop` never signals a process because the record names it: when nothing answers but the database is locked, it reports "The database is locked by another process" with the recorded PID and exits with an error.
- `codemem service stop` and `codemem service restart` signal a running service only after confirming that it serves this database. The service must be the process listening on its port. A service that holds the database's lock must be named by the lock record next to the database, with the start time `ps` reports for it, and the lock must be held. A service from 0.50.0-beta.3 or earlier records no lock, so it must report this database in its prompt-pack profile and have the database file, or its write-ahead log, open, as `lsof` shows. On macOS and Linux, the command refuses when `lsof` cannot run (not installed, not permitted, or too slow) and names the reason. On native Windows there is no `lsof` or `ps`, so a service cannot be identified there and nothing is stopped, as before. A service that fails a check is left running: the command reports "could not be confirmed to serve …" with its PID, port and the reason, and exits with an error, and a restart starts nothing. Stop such a service with the `--db-path` and `--port` it was started with, or end the process yourself after checking it.
- Each signal goes only to the process that was confirmed. Right before SIGTERM, and again before the SIGKILL sent to a service that ignores the stop request for 30 seconds, the command runs the same database check and then reads the process's start time and command line, which must still match. A service that no longer passes is not signalled.
- `codemem service start` in the background waits up to 15 seconds for the new service to report. If the service holds the database but is still preparing it when that wait ends, the command reports it as starting and leaves it running.

## Viewer trust model

- The viewer and its JSON APIs are designed for **localhost-only** use.
- codemem relies on listener-based Host validation, loopback-origin checks, and local-process assumptions. It does not provide general-purpose viewer authentication.
- Binding the viewer to `0.0.0.0`, putting it behind a reverse proxy, or exposing it through a tunnel can make local APIs reachable in ways the current trust model was not built for.
- Treat the viewer as a local tool. If you must expose it beyond loopback, add your own auth and network restrictions first.
- A viewer that listens on a network address does not change sharing, sync settings or config, does not show invitation links, and does not use the coordinator admin secret. See [A viewer on a network address](#a-viewer-on-a-network-address).
- This warning applies to the viewer HTTP service, not the separate sync/coordinator listeners documented elsewhere.
- Viewer JavaScript and Lucide icons are bundled locally, so loading icons does not contact a CDN. Fonts may still load from Google Fonts.

### Listener and embedding behavior

For a loopback listener started by the local service, every viewer request must have
a `Host` matching its request URL and the actual listening port, including when
`--port 0` chooses an available port. This check runs before preflight and route
handlers, including for requests without an `Origin` from CLI or hook callers.
Missing, malformed, unexpected, or wrong-port authorities receive `403`.
Forwarding headers do not override the listener or request authority.

The allowed names follow the configured listener. `127.0.0.1` accepts that address
and `localhost`, `::1` accepts `[::1]` and `localhost`, and `localhost` accepts all
three. Other addresses in `127.0.0.0/8` and IPv4-mapped loopback IPv6 addresses
accept their canonical address and `localhost`. Supported numeric listener
shorthand such as `127.1` is canonicalized to `127.0.0.1`. Raw shorthand in a
request's `Host` is rejected. Account routes retain their stricter listener,
same-origin, and CSRF requirements.

The CLI uses the actual bound IP to decide whether the listener is loopback,
even when the configured hostname is a custom DNS name. When that name binds to
loopback, allowed names include the configured name, the actual IP, and
`localhost`. A configured `localhost` keeps its IPv4 and IPv6 aliases.

Explicit non-loopback binds, including `0.0.0.0` and `::`, skip the Host check
and require authentication and network restrictions outside the viewer.
The loopback Host check does not make external exposure safe. Embedders calling
`createApp` can supply `viewerAuthority.getListenerAddress` with the trusted
configured `host`, actual bound `port`, and optional actual bound IP `address`.
When supplied, `address` determines loopback classification and must be a valid
IP address. Callbacks without it retain classification by configured host.

### A viewer on a network address

A viewer bound to anything other than loopback, such as `0.0.0.0` in a container,
answers any program that can reach its port. It keeps serving reads, capture from
hooks and memory tools. It answers `403` with `viewer_network_admin_disabled` for:

- every request under `/api/coordinator/admin`, reads included, because those use
  the coordinator admin secret and list other people's devices;
- the other reads that use the admin secret or return an invitation link: one share
  operation, a Project invitation, bootstrap grants, removed devices, the device
  inventory, and the people and devices of a Team or Space;
- every request that changes something under `/api/sync` or `/api/config`, which
  covers Teams, Spaces, invitations, pairing, Identities and settings;
- changes to a memory's visibility, Project or ownership, which decide who receives it;
- forgetting a memory, through its route or the `memory_forget` tool. Saving a memory
  still works, so a session on another machine can save through this viewer but
  cannot forget;
- the observer model check, which calls the model provider with the stored key.

The sync status is still answered there, without the coordinator's join requests, which
are read with the admin secret. Beyond these refusals, no request to such a viewer can
make it send the admin secret: the one helper that sends it refuses for the whole
request.

The viewer shows one notice above its tabs while this applies, and `/api/runtime`
reports it as `network_admin_disabled`. Make those changes from a viewer on the same
machine as its browser, or with the CLI, which works inside a container:

```fish
docker exec -it codemem-viewer codemem coordinator invitation accept '<invite>'
```

To allow them on a network listener, start the viewer with
`CODEMEM_VIEWER_ALLOW_NETWORK_ADMIN=1` in its environment. Do that only when
everything that can reach the port is trusted. It is an environment variable and
not a config key, so nothing that writes config can turn it on. A published port
on `127.0.0.1` of a Docker host still reaches a listener bound to `0.0.0.0`
inside the container, so the rule applies there too.
The app otherwise uses
`accountLink.getListenerAddress` when present. A configured callback that is
unavailable, throws, or returns an invalid listener causes requests to receive
`403`. Without either callback, the embedder owns authority validation at its
HTTP boundary.

## Check local operational status

`codemem status` is the local operational roll-up. It reports database readiness,
viewer state, sync, maintenance, semantic indexing, raw-event ingestion, and the
observer without changing configuration or stored data.

```fish
codemem status
codemem status --json
codemem status --db-path ./codemem.sqlite --config ./codemem.json
```

- `status` answers whether codemem can do useful local work; `memory stats` reports database inventory and usage.
- Collection is offline and local-only. It does not contact peers, coordinators, registries, update services, or non-loopback viewer hosts.
- A missing database is reported without creating it. Existing databases are opened read-only.
- With no viewer PID record, status probes the configured loopback viewer address; a malformed or non-loopback record reports `unknown` and is not fetched.
- Warnings and errors appear in the bounded `attention` list. A collected report exits `0` even when `ok` is false; collection failures exit `1`, and usage errors exit `2`.
- With `CODEMEM_EMBEDDING_DISABLED=1`, the semantic index reports `disabled` and adds no attention item: semantic search is off by choice and keyword search still works.
- The semantic index reports `pending` while active memories have no vectors yet. Each new or changed memory briefly queues its vectors (`codemem maintenance status` shows "Queued vectors for new or changed memories"), and an upgrade that keeps the same embedding model queues nothing. Every 10 minutes the maintenance worker also looks for active memories that still have no vectors, for example synced memories whose vector work was lost, and indexes up to 500 of them.
- Terminal raw-event and observer failures affect `ok` for 24 hours; use `codemem diagnostics capture check` for the detailed reliability window.
- Capture failure messages identify the known processing stage. `no_processable_input` means input preparation stopped before observer inference. Structural repair failures mean incomplete output could not be repaired, while output validation and filtering failures mean returned output produced no storable content. Technical details in Health diagnostics distinguish these stages and empty responses without including captured content. Unknown stages remain unspecified. These descriptions do not change retry or completion rules.
- Observer batches in `failed` or `error` with a provider error code updated in the last 24 hours produce `observer.state: degraded` and an `observer_recent_failures` warning that gives their number and the age of the most recent one. Older rows remain in capture history without adding this warning. A batch that later succeeds on retry no longer counts. This count does not predict whether a batch will retry.
- While sync is on, `own_device_unconfirmed` and `device_key_changed` warnings count the paired devices that wait for your answer. See [Confirm your devices and changed keys](#confirm-your-devices-and-changed-keys). They don't change the sync state.
- A `group_refuses_device` warning names each coordinator group that disabled, removed or blocked this device. It appears also while sync is off. A `group_access_restored` warning names a group that accepts this device again, until this device has synced. See [When a group refuses this device](#when-a-group-refuses-this-device).
- Under `Raw events`, status counts the sessions that wait before extraction because a memory was used in them that this device can't read now, by Space, with the reason.
- Sync reports `error` while the sync daemon's last pass failed and no peer has synced since, or when sync needs attention. When peers have synced after the daemon's error, for example after a failed coordinator maintenance step, sync reports `degraded` with a `sync_daemon_warning` that gives both ages. Peers whose last sync attempt failed, such as offline devices, add a `sync_degraded` warning with their count.
- Status no longer labels database failures as observer `backoff`. It only probes viewer health, so it cannot confirm an active retry pause. The viewer's `/api/observer-status` reports the running worker's authentication-backoff timer. An `idle` CLI observer state means there are no recent recorded failures to report. An active runtime pause may still exist.
- `codemem service status` replaces `codemem sync status` for operational health.
- Use `codemem sync peers` for peer health and per-scope received/pending work, `codemem sync attempts` for recent passes, and `codemem sync doctor` for detailed sync diagnostics.
- Use `codemem maintenance status` for background jobs and `codemem diagnostics capture status` for the ingestion backlog.

## Seeing UI changes
- The viewer UI is built from `packages/ui/` and served by `packages/viewer-server/`.
- Rebuild UI assets after frontend changes: `pnpm --filter @codemem/ui build`.
- Restart the viewer after updates: `codemem service restart`.

## Getting started in the viewer
- New browser profiles show a non-blocking checklist in Feed until its five jobs are completed or skipped: capture a memory, inspect its details, find it again, choose project scope, and check Settings or Health.
- **Search memories** focuses the normal Feed search. **Find it again** completes after a successful search returns a visible result matching the query.
- Steps complete from real data and actions rather than manual checkboxes. Completion and dismissal stay in versioned browser-local storage for that viewer profile.
- **Skip getting started** hides the checklist without completing pending steps. Reopen it with **Show getting started** in Settings; completed steps remain completed.
- Empty Feed messages distinguish no data, queued processing, paused capture, unavailable processing status, search with no matches, and filters with no matches. Use the action in the message to clear the active constraint or open the existing recovery surface.

## Settings modal
- Open via the Settings button in the header.
- Shows effective values (configured or default) to avoid blank/ambiguous fields.
- Persists only changed settings on save (unchanged effective defaults are not rewritten to config).
- Each editable field states which stage and scope it affects, when the change takes effect, and whether existing data is reprocessed. Fields show the viewer's current effective values; environment-managed values remain identified as overrides.
- Uses task-oriented sections: `Connection`, `Processing`, and `Device Sync`.
- Includes a `Show advanced controls` toggle for technical tuning fields (JSON headers, cache/timeout, tier-routing tuning, network overrides, and pack limits).
- Connection/auth settings map to `claude_command`, `observer_runtime`, `observer_provider`, `observer_model`, `observer_base_url`, `observer_auth_source`, `observer_auth_file`, `observer_auth_command`, `observer_auth_timeout_ms`, `observer_auth_cache_ttl_s`, and `observer_headers`.
- Processing settings include `raw_events_sweeper_interval_s` plus tiered observer routing controls for `observer_tier_routing_enabled`, `observer_simple_model`, `observer_simple_temperature`, `observer_reasoning_effort`, `observer_reasoning_summary`, `observer_rich_model`, `observer_rich_temperature`, `observer_rich_reasoning_effort`, `observer_rich_reasoning_summary`, and `observer_rich_max_output_tokens`.
- Settings keeps connection choice and model choice together on the Connection tab. With tiered routing on, Simple and Rich are the main model fields; `observer_model` appears only as an optional advanced or already-configured fallback. With tiered routing off, `observer_model` is the main model field.
- When you change the connection, provider, base model, or authentication method, Settings saves the displayed routing switch with the change so your Simple and Rich choices stay in effect. Unrelated saves leave automatic routing unchanged.
- Settings outcomes honor `CODEMEM_OBSERVER_SIMPLE_PROVIDER` and `CODEMEM_OBSERVER_RICH_PROVIDER` over saved tier providers. Empty overrides clear the saved tier provider; temperature and base-model outcomes follow the resulting tier-provider fallback.
- Observer environment overrides follow the runtime's parsing rules in Settings and save results: empty strings clear string fields, clear authentication commands/headers, set temperatures and output-token limits to zero, and disable boolean options. Empty or invalid integer and output-mode overrides, and empty sidecar-command overrides, retain saved values and do not mark those settings as environment-controlled.
- When you have not made an explicit routing choice, codemem may enable tiered routing automatically for capability-safe paths such as OpenAI/Anthropic over `api_http` and Claude subscription usage over `claude_sidecar`.
- The base-model outcome describes only requests that actually use that model: omitted routing/provider fields can resolve automatically, even when the form shows an unchecked routing switch. Explicit `false` disables routing; custom API endpoints and Codex sessions do not auto-enable it. Claude tiers use built-in model defaults. Codex tiers preserve explicit tier or base models; without either, they use `gpt-6-luna` for simple batches and `gpt-6.1-terra` for rich batches.
- Explicit routing, model, and reasoning settings take precedence over built-in defaults where the selected transport supports them. OpenAI transport behavior has the simple-tier exception described below.
- OpenAI tier routing defaults to `gpt-6-luna` for simple batches and `gpt-6.1-terra` for rich batches.
- Rich routing defaults to 12,000 output tokens, while an explicit global `observer_max_output_tokens` setting or benchmark `--max-output-tokens` override applies to both tiers; `observer_rich_max_output_tokens` remains the highest-priority rich-only override.
- Official OpenAI direct API tiers always use Responses and explicitly send reasoning effort `medium` unless you configure a different effort. OAuth `codex_consumer` requests also remain on Responses. `observer_openai_use_responses: false` is only a custom-gateway compatibility setting: it selects chat completions when `observer_base_url` explicitly points to an OpenAI-compatible gateway, and official OpenAI cannot opt out of Responses. Chat-completions requests do not report reasoning effort or summary because those controls are not transmitted.
- When explicit tier routing keeps the same custom provider, both tiers preserve its `observer_openai_use_responses` setting. Set it to `true` for a Responses-only gateway; changing the tier provider does not carry the base provider's protocol choice to a different custom provider.
- When tier routing uses a custom provider whose gateway rejects `temperature`, set `observer_temperature`, `observer_simple_temperature`, and `observer_rich_temperature` to JSON `null` in your config file to use model defaults without changing models, authentication, or protocol. Null tier temperatures inherit the global temperature; omitting the global setting still defaults to `0.2`, and numeric temperature environment overrides take precedence.
- Observer output defaults to `legacy_xml` during the compatibility rollout. Set `observer_output_mode` or `CODEMEM_OBSERVER_OUTPUT_MODE` to `auto` to use a validated JSON envelope on official OpenAI Responses and direct Anthropic API-key paths while keeping sidecars, OAuth consumers, and unknown gateways on XML; use `json_schema` only when explicitly enabling a compatible custom gateway.
- `json_schema` is an operator assertion that a custom OpenAI gateway configured through `observer_base_url`, or an Anthropic gateway configured through `CODEMEM_ANTHROPIC_ENDPOINT`, implements its provider's required JSON Schema contract. Codemem does not probe or infer this support from the gateway name. A refusal, truncation, missing response, invalid JSON, or locally invalid envelope fails closed and leaves existing raw-event retry behavior in control; Codemem does not reinterpret malformed constrained output as XML.
- Codemem defines a provider-neutral forced `record_memories` tool using the same envelope and rejects anything other than one valid call. This transport is not enabled for any provider/runtime cell yet; sidecars, OAuth consumers, and other unproven paths stay on XML until executable contract tests exist.
- XML will remain available until measured fallback use is negligible over a bounded rollout window and every supported access path has a tested contract. Removing the XML prompt, parser, and repair call requires a later compatibility-breaking release with release notes.
- `observer_max_chars` (default 24,000, minimum 2,000; lower values are raised to 2,000 with a warning) is the observer prompt budget. A value you set is kept. Codemem always sends the extraction instructions in full, and clips only the observed content, to the budget minus the instruction length or a quarter of the budget, whichever is larger. The summary XML instructions are about 10,900 characters, so at the default the content keeps about 13,100 characters. At 12,000 it keeps 3,000 and the prompt slightly exceeds the budget. Instructions longer than the whole budget are logged as a configuration error, flagged in observer status, and still sent in full. The same budget sets how much transcript and tool output codemem prepares for each batch.
- Content within its budget is sent unchanged. Over budget, codemem cuts it by section, in the usual section order, and marks every cut with `[...]`. The request is kept whole; if the request alone is over budget, only the request is sent, cut at the start, middle and end. The summary context keeps at most a quarter of the content budget, and the diff summary and recent-files list at most 400 characters each. The transcript and tool events share the rest in proportion to their size: the transcript keeps its start, middle and end, and each tool event keeps its tags whole while its parameters, output and error text are shortened, short values first kept whole. When that would leave a tool event fewer than 300 characters, events are left out one at a time by priority, with a `[...]` marker where they were: errors first, then edits and writes, shell commands, reads and other tools, with earlier events first within a rank. Earlier delegated instructions get whatever is left. Text inside `<private>` blocks is removed from every section before the content is assembled.
- Observer status (`promptBudget`), replay and benchmark output report the budget, the instruction length, the content length before and after clipping, and the same lengths for each section.
- Legacy XML responses larger than 1,048,576 UTF-16 code units fail with `observer_output_too_large` before parsing, including repair responses. Codemem never truncates the output to keep only some memories; existing raw-event retry rules handle the failed call. This ceiling matches the SSE buffer limit and is separate from the observer transcript input budget.
- OpenAI Responses requests omit temperature whenever active reasoning is configured because GPT-5.1+ accepts sampling controls only with reasoning effort `none`; replay and benchmark metadata report that temperature as not transmitted.
- Configure reasoning shared by both OpenAI Responses tiers with the Processing tab's advanced `Shared reasoning defaults`, the global `observer_reasoning_effort` / `observer_reasoning_summary` file settings, or their `CODEMEM_OBSERVER_REASONING_*` environment variables. The `observer_rich_reasoning_*` settings remain optional rich-specific overrides.
- On the **OpenCode account** connection (`opencode_v2`), codemem sends the configured reasoning effort as the request's model variant, for OpenAI and Anthropic models alike. The rich tier uses `observer_rich_reasoning_effort` and falls back to `observer_reasoning_effort`; the simple tier and untiered requests use `observer_reasoning_effort`. The replay and benchmark `--reasoning-effort` option replaces the shared setting. Codemem sends no effort when none is configured, so the built-in `medium` tier default does not apply on this connection. When the selected model does not list the requested effort among its variants, or the service does not report variants, codemem fetches the model list once more and then uses the service default. If the service rejects an effort it listed earlier, codemem retries that request once at the service default; no other failure is retried. Observer status, replay and benchmark output then show the requested effort, that none was applied, and the reason. Codemem then skips that effort for the model for ten minutes. An effort counts as applied only when the request succeeds. With tier routing, observer status reports each tier's last request, and Settings shows the requested effort next to the one applied, or that the last request failed. Reasoning summary, temperature and output-token limits are not sent on this connection, and replay and benchmark metadata report them as not transmitted.
- Claude subscriptions that an OpenCode login plugin provides do not currently work on the **OpenCode account** connection. Codemem's requests use OpenCode's stateless generation, which does not run the plugin's request hook, so Anthropic refuses them. Until OpenCode supports this, use an Anthropic API key with the **API key** connection, or an OpenAI model on the OpenCode account. When the OpenCode service reports why a provider refused a request, observer status and replay output show the reason, upstream status and provider, such as `rate_limit` with status 429 from `anthropic`.
- Benchmark cost estimates use list rates per million tokens recorded on 2026-11-26: `gpt-6-luna` $0.10 input and $0.50 output, `gpt-6.1-terra` $1.00 and $5.00, `gpt-5.6-luna` $0.20 and $1.20, and `gpt-5.6-terra` $2.00 and $12.00. Claude Haiku 4.5 is $1 and $5 and Claude Sonnet 4.6 is $3 and $15. Measured extraction cost can rise by more than the list-rate difference when a model produces more output tokens. Estimates ignore cache discounts.
- If a selected tier path cannot honor the requested settings, codemem records the requested versus actual provider/model/runtime details and surfaces a visible fallback reason.
- Sync settings can also be updated here (`sync_enabled`, `sync_host`, `sync_port`, `sync_interval_s`, `sync_mdns`).
- Environment variables still override file values.
- Connection mode and its outcome labels use the backend's resolved observer runtime, including automatic Claude/Codex session detection and normalized environment values. An explicit mode edit previews the saved choice unless an environment override controls it; reading Settings does not start a model request or authenticate a client.
- Connection mode appears before Model provider in Settings. Local Claude and Codex sessions choose their own provider, so Settings hides the provider picker in those modes; the saved provider choice remains available when switching back to automatic mode.
- The provider picker includes OpenAI, Anthropic, OpenCode, and configured custom providers. The running connection status hides the separate API-key and saved-sign-in inventory for local CLI sessions and OpenCode accounts; that inventory does not describe those connections.
- Explicit choices are **OpenCode account**, **API key**, **Local Claude session**, and **Local Codex session**. API-key mode never uses a cached subscription sign-in or falls back to OpenCode. OpenCode-account mode uses only the running OpenCode service, regardless of which client captured the activity. Existing automatic connections keep their current rules until changed. An unavailable selected connection produces an observer error, not a switch to another account.
- Blank model fields show backend defaults as placeholder text, including the selected connection's Simple and Rich models. Placeholders are not saved as explicit overrides. Settings highlights **Restart required** before saving only when edits affect settings the server cannot apply live; reverting those edits removes the warning. Observer changes apply live when supported, and save results remain authoritative if applying fails.
- With automatic Connection mode, changing Authentication source previews the mode that will apply after saving, including switching from Codex to API for command/file authentication and back when restored. The config API returns `observer_runtime_by_auth_source` alongside `resolved_observer_runtime`; these safe previews use the same resolver and server-side dependencies as runtime selection. Unrelated edits preserve an omitted runtime setting rather than saving the displayed automatic mode.
- Saving observer settings pauses new extraction, waits for already-dispatched work, and applies the new runtime and tier models without restarting the viewer when live apply is available. The save result reports whether changes are applying or a restart is required instead of showing restart guesses under each observer field. Settings shows the running observer separately from saved values while the change applies. If it cannot apply, captured events stay queued; reopen Settings and choose **Retry applying observer settings**. A listed model is not proof that the active provider account can use it; check observer diagnostics after a request. The connection choice is still global to this viewer database, not per Project.
- Config resolution supports JSON and JSONC with this precedence:
  1. explicit `CODEMEM_CONFIG`
  2. workspace-scoped config derived from `CODEMEM_RUNTIME_ROOT` or `CODEMEM_WORKSPACE_ID`
  3. legacy global config (`~/.config/codemem/config.json` or `~/.config/codemem/config.jsonc`)

### Recommended observer models and effort

| Tier | Model | Reasoning effort |
|---|---|---|
| Rich | `gpt-6.1-terra` | `medium` |
| Simple | `gpt-6-luna` | `low` or `medium` |
| Rich, lower cost | `gpt-6-luna` | `high`, with about 0.1 lower recall |

`xhigh` is not recommended for either model, and Claude 5.5 models have not been tested. These recommendations come from a benchmark run on 2026-11-26: the balanced profile, a 24,000-character budget, four repetitions, through an OpenCode account. Only 11 of its batches carry required-fact labels, so small differences are within run-to-run spread.
- In that benchmark, `gpt-6.1-terra` recalled 0.82 to 0.88 of the required facts on rich batches at every effort. `gpt-6-luna` recalled 0.68 at `medium` and 0.75 at `high`. `xhigh` added about 20 seconds per rich batch with no gain. Luna costs about $0.001 per batch and Terra about $0.011.
- Set the simple tier's effort with `observer_reasoning_effort` (`CODEMEM_OBSERVER_REASONING_EFFORT`). Set the rich tier's effort with `observer_rich_reasoning_effort` (`CODEMEM_OBSERVER_RICH_REASONING_EFFORT`), which falls back to the shared setting. In Settings, the Processing tab has **Reasoning effort** under **Shared reasoning defaults** and the rich tier's **Reasoning effort override**.
- Built-in tier defaults already send `medium` for both tiers on the direct OpenAI API. The **OpenCode account** connection sends no effort unless you set one, so the service default applies. Local Codex sessions do not send an effort.

## Extraction replay and benchmarks

Proven delegated brief-only batches produce a context-only outcome instead of an
observer evaluation. `diagnostics extraction replay --json` returns
`status: "context_only"`, `code: "delegated_brief_context_only"`, `evaluated: false`,
the batch/scenario IDs and an explanatory message, with exit status zero.

`diagnostics extraction benchmark` continues past context-only batches and records each
skipped iteration in `summary.contextOnlySkips`. `summary.contextOnlySkipped` counts
those skips, while `summary.scheduledTotal` counts every scheduled batch/iteration.
`summary.total`, `runs`, failure counts and quality, stability, output, cost and
latency metrics cover actual observer attempts only; an all-context-only benchmark
has no evaluated runs and null rates, rather than a quality pass.

When an observer call fails outright, for example with a timeout or a provider
error, the benchmark records that batch in `summary.callFailures`, counts it in
`summary.callFailed`, runs the remaining batches and exits with status 1. The
finished batches are still reported.

## Observer auth configuration

- Explicit runtime choices are `api_key`, `opencode_v2` (OpenCode account), `claude_sidecar`, and `codex_sidecar`. `api_http` remains supported for existing automatic setups.
- Pi observer auto-derivation is API-key-only. `codemem setup` can derive unset `observer_provider` / `observer_model` from pi API-key providers (cheap-model-first) without copying secrets. `unconfigured (oauth-only)` is an auto-derivation status, not the state of every observer connection. Configure observer credentials or the connection separately, with provider or model overrides as needed.
- `claude_sidecar` runs observer calls through the local Claude runtime (subscription/session auth) and does not require `ANTHROPIC_API_KEY`.
- `claude_command` controls how `claude_sidecar` invokes Claude CLI (default `["claude"]`).
- Each `claude_sidecar` call runs `claude -p` with the prompt on stdin, from an empty folder under `~/.codemem/claude-observer`, without saving a session (`--no-session-persistence`), without your CLAUDE.md files, plugins, hooks or MCP servers (`--safe-mode`), and without tools. A configured reasoning effort is passed as `--effort` (`low`, `medium`, `high`, `xhigh` or `max`; `minimal` becomes `low`), and none is passed when unset. If the CLI refuses the effort, codemem retries once without it, and observer status reports the fallback. A CLI too old for these flags is retried once without them. Token usage from the CLI's reply is kept for cost reporting. When the CLI's login has expired, observer status says "Claude CLI is not signed in; run `claude auth login`."
  - Wrapper example: `"claude_command": ["wrapper", "claude", "--"]`
- `codex_sidecar` runs observer calls through the local Codex CLI login and does not require `OPENAI_API_KEY`.
- OpenCode keeps refreshed provider credentials in its service database, not the legacy `auth.json` file. Select **OpenCode account** (`opencode_v2`) to use that connection, **API key** (`api_key`) for a separate API credential, or `codex_sidecar` for a local Codex CLI login. Codemem does not copy credentials out of OpenCode's database.
- When observer authentication is missing or rejected, new raw-event batches stay visibly failed and retryable without spending flush attempts or advancing their stream cursor. The sweeper backs off until credentials become available.
- An exhausted batch containing only trivial acknowledgement prompts can complete as a no-op even when it has more than two events. This requires the pipeline to have diagnosed no processable input, with no observer error. Finalization makes no model call, retains the raw events, and creates no memories. Larger ranges containing tools, assistant messages, substantive prompts, or unknown event shapes still require review.
- Observer usage records include parsed observation counts, summary presence, counts after validation and capture routing, and the reason a summary was removed. These fields are retained when output disposition fails and on successful or skipped calls. They contain only counts, flags, and fixed reason codes. Older failures retain their original metadata.
- Once authentication works again, the viewer automatically reviews retained raw events from older auth-missing failures whose cursors already advanced. It reconciles overlapping failed ranges, excludes completed ranges, and limits non-no-op recovery attempts to four per hour. Windows containing only assistant usage records complete without an observer call, a budget charge, or a new memory; the raw records remain intact. Recovered observations keep their original event time, remain private on this device, and do not replace later session summaries. Missing or invalid raw events stay failed for review instead of receiving invented facts. Set `CODEMEM_RAW_EVENTS_RECOVERY_ENABLED=0` on the viewer process to disable automatic historical recovery.
- `codex_command` controls how `codex_sidecar` invokes Codex CLI (default `["codex"]`).
- Default model selection:
- `api_http`: `gpt-6-luna` for OpenAI unless `observer_model` is set.
- `claude_sidecar`: `claude-4.5-haiku` unless `observer_model` is set.
- `codex_sidecar`: `gpt-6-luna` unless `observer_model` is set; with tier routing enabled, the rich default is `gpt-6.1-terra` unless an explicit base or rich model is set.
- Tier routing may pick different simple/rich models automatically when the current runtime/provider path is marked capability-safe.
- Anthropic direct API calls use Anthropic's direct model IDs. codemem translates the common shorthand `claude-4.5-haiku` to `claude-haiku-4-5`; if you want a fixed snapshot, set a versioned model like `claude-haiku-4-5-20251001` directly.
- If a configured `observer_model` is unsupported by a sidecar CLI, codemem retries once with that CLI's default model.
- Supported auth sources: `auto`, `env`, `file`, `command`, `none`.
- Endpoint and credential always come from the same source: vendor-scoped env/OAuth credentials (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENCODE_API_KEY`, `CODEX_API_KEY`, Anthropic OAuth) are only sent to the official provider endpoint. A custom `observer_base_url` or pi-derived gateway authenticates via `CODEMEM_OBSERVER_API_KEY`, `observer_api_key`, an OpenCode provider block's own key, or the endpoint-matched pi credential — never a vendor key.
- `observer_auth_command` is argv and must be a JSON string array, not a space-separated string.
  - Config file form: `"observer_auth_command": ["iap-auth", "--audience", "example"]`
  - Env var form (`CODEMEM_OBSERVER_AUTH_COMMAND`): `'["iap-auth","--audience","example"]'`
- Header templates can use `${auth.token}`, `${auth.type}`, and `${auth.source}`.
- Settings are grouped into `Connection`, `Processing`, and `Device Sync` sections with shell-agnostic labels.
- Queue settings include `raw_events_sweeper_interval_s` (seconds), which controls background pending-event drain cadence.
- Tiered routing and simple/rich model choices live in the Connection tab. Processing retains background cadence and advanced request tuning; the optional base fallback is shown only when already configured or when advanced controls are visible.
- Rich-tier OpenAI transport tuning remains visible in Processing. Official OpenAI tiers and OAuth `codex_consumer` always use Responses with reasoning effort `medium` by default. An explicit custom `observer_base_url` may use `observer_openai_use_responses: false` for chat-completions compatibility.

Example command-token gateway config:

```json
{
  "observer_provider": "your-gateway-provider",
  "observer_base_url": "https://gateway.example/v1",
  "observer_runtime": "api_http",
  "observer_auth_source": "command",
  "observer_auth_command": ["iap-auth", "--audience", "example"],
  "observer_auth_timeout_ms": 1500,
  "observer_auth_cache_ttl_s": 300,
  "observer_headers": {
    "Authorization": "Bearer ${auth.token}",
    "X-Auth-Source": "${auth.source}"
  }
}
```

Header template variables:

- `${auth.token}`
- `${auth.type}`
- `${auth.source}`

Command/file token caching notes:

- Successful `file`/`command` token resolutions are cached for `observer_auth_cache_ttl_s`.
- Failed `file`/`command` resolutions are not cached (codemem clears stale cache and retries on the next call).

## Keep text out of memory with `<private>`

Wrap text in `<private>` and `</private>` to keep it out of what codemem stores and sends to the observer model. The tags work in any letter case and may carry attributes, such as `<private reason="key">`, and blocks can be nested.

- A block must open and close in the same message. It never reaches into the next message, a reply, or another event.
- If a block is left open, codemem removes everything after the opening tag to the end of that message.
- A closing tag without an opening tag is removed, and the text around it stays.
- Inside a block, every `<` starts a tag, including one followed by a space or a digit. Other tags, comments and CDATA sections are removed with the block, so a closing tag inside their quotes or bodies does not end it. If such a tag is never finished, everything after it to the end of the message is removed.
- Tool output is protected only where the tags appear inside that output. A block in a tool's input does not hide its output, and the reverse.
- To mention the tag without triggering it, write the escaped form `&lt;private&gt;`. A self-closing `<private/>` and other tag names, such as `<private-notes>`, are ordinary text. Inside a block, they are removed with the rest of the block.
- Text with no tags is stored as written, except that codemem still replaces the values of secret-named fields, such as `token`, `password` or `api_key`, in event data and tool input and output with `[REDACTED]`. That redaction happens when the Viewer receives an event. The OpenCode plugin's retry file, which holds events while the Viewer is unreachable, has private blocks removed but keeps secret-named fields as captured until the Viewer receives them.

The tags do not cover:

- text stored before you upgraded to a version with these rules;
- anything you save explicitly with the remember tool;
- imported prompts or artifacts;
- numbers and true/false values inside a tool's structured input or output, which are not text;
- identifiers that route an event, such as session, event, turn and tool-call IDs and the event type, and transcript file paths, which are stored as sent.

## Secrets in captured activity

codemem looks for secrets in captured prompts, replies, commands and tool output. It replaces each one it finds with a marker such as `[REDACTED:github_pat_classic]` before it stores the event, and before the text goes to the observer model. The rest of the event is kept. codemem keeps no copy of the original text, so a wrong replacement can't be undone.

It recognizes:

- keys with a known format from AWS, GitHub, Google, Slack, Stripe, OpenAI and Anthropic, JSON Web Tokens, and private key blocks;
- values of 20 or more characters after a name that ends in a word such as `token`, `secret`, `password` or `api_key`, as in `MY_API_TOKEN=...` or `"password": "..."`;
- values of 20 or more characters in `Authorization: Bearer ...` and `Authorization: Basic ...` headers;
- passwords of 8 to 256 characters in URLs, as in `postgres://app:...@host`.

These still get through, so rotate a secret that appeared in a session:

- shorter values, unless their format is known;
- values that repeat only a few characters, because they look like placeholders;
- passwords given as a separate argument, as in `--password ...`;
- values made only of letters, with dots or hyphens between them, because they look like names in code. They are still replaced after a plain name such as `token=`;
- a private key block that was cut off before its last line, and JSON Web Tokens with a header longer than about 2,000 or a payload longer than about 16,000 characters;
- folder and Project names, the IDs and times of an event, and the names of fields in its data;
- events stored before you upgraded to a version with this check. They stay unchanged in the database. The check runs on the text that goes to the observer model.

When the Viewer can't be reached, hooks and plugins keep an event in a file on this device until they can deliver it. The check runs on delivery, so that file can contain the original text.

To keep text that is replaced by mistake, or to add your own patterns, use `secret_scanner` in the codemem config file. It applies to captured activity and to memories. Restart the Viewer after changing it.

```json
{
  "secret_scanner": {
    "allowlist": ["example-token-for-the-docs", "/^test-fixture-/"],
    "rules": [{ "kind": "internal_token", "pattern": "ACME-[A-Z0-9]{10}" }]
  }
}
```

An `allowlist` entry is the exact text to keep, or a regular expression between slashes. `kind` is the name shown in the marker.

## Memory persistence
- A session is created per ingest payload.
- Observations and summaries persist when the observer emits meaningful content.
- Low-signal observations are filtered before writing.
- A batch with only routine activity gets no summary, however much of it the observer sees. Examples are reading notes or a handoff and acknowledging it, a request that could not be carried out, and conversation unrelated to the project's work.

## Retrieve context for a task

Use `memory context` when you want prompt-ready memory text for a task:

```fish
codemem memory context 'Investigate the retry regression'
codemem memory context 'Investigate the retry regression' --compact
codemem memory context 'Investigate the retry regression' --json
```

The default output is plain text for a prompt. `--json` returns the structured pack
response, including selection and size metrics. The command supports the full pack
flag set, including project scope, working-set hints, limits, token budget,
`--compact`, and `--compression-mode off|compact|ids`. Use `ids` only when the
caller can retrieve the referenced observations.

To inspect selection, run:

```fish
codemem memory context trace 'Investigate the retry regression'
codemem memory context trace 'Investigate the retry regression' --json
```

The trace uses the existing human and JSON trace output contracts. `memory pack` and
root `pack` remain hidden compatibility commands for installed integrations and Pi
callers. Report-style terminal output and the existing JSON response schema remain
available there.

## Maintain project labels

These commands show which stored Project names would change:

```fish
codemem maintenance project rename 'old-project' 'new-project'
codemem maintenance project normalize
```

They don't change the names. Other devices receive memories by Project name, and codemem
has no record of who was approved to receive each memory, so it can't confirm that another
name would reach the same devices. This also applies to a device with no paired devices or
coordinator, because it may have had them before. `--apply` refuses the whole request when
any name would change, and leaves every memory and session as it was. Names that already
disagree, such as `/work/app` on a session and `app` on its memory, also stay as they are.

Codemem names each Project after its Git remote, so every checkout and worktree of a
repository files memories under one name. Older memories may still carry a folder,
worktree, or branch name. `relabel` lists the memories that would take their remote's name:

```fish
codemem maintenance project relabel
```

It leaves out memories that name another device as their writer, and sessions with any memory
that can leave this device. Without a coordinator, shared memories in the **Paired devices** Space
can still go to devices paired with `codemem sync pair`, so their sessions are left out too.

The preview lists each name with its memory count, and the names that relabel would keep. It
keeps a name that someone appears to have chosen, such as a Project named after a
different repository, and names that a Space move depends on. It skips memories from
sessions that did not record a Git remote.

## Automatic context injection
- The OpenCode 1 plugin injects a memory pack next to the latest user message by default, keeping older prompt prefixes stable for provider prompt caches.
- The OpenCode 2 entrypoint (beta integration, validated on OpenCode 2.6.4) captures activity, manages lifecycle cleanup, and exposes manual `mem-status`, `mem-recent`, and `mem-stats` tools through `tool.transform` with `codemode: false`. Automatic recall runs through `session.context` when the latest user message has a non-empty ID. Each identified turn performs one fresh retrieval. Retries and tool continuations reuse ordinary context and recheck correction permission. Auxiliary hooks remain isolated. See the [pinned contract](opencode-v2-contract.md). To stop the OpenCode 2 path or return to OpenCode 1.18.29+, follow [troubleshooting and rollback](plugin-reference.md#opencode-host-support-troubleshooting-and-rollback). No database migration is needed.
- OpenCode 1 controls:
  - `CODEMEM_INJECT_CONTEXT=0` disables injection.
  - `CODEMEM_INJECT_SURFACE=system` uses the legacy OpenCode system-prompt injection surface.
  - `CODEMEM_INJECT_LIMIT` caps memory items (default 8).
  - `CODEMEM_INJECT_TOKEN_BUDGET` sets a positive approximate cap for OpenCode's complete wrapped injection (default 1,200). Unset, zero, negative, and invalid values use the default. OpenCode reserves its context prefix before requesting the pack; an override too small to leave a positive pack budget injects nothing because `0` means unlimited to generic pack calls. Accounting uses `ceil(characters / 4)`, not the provider tokenizer.
- Scope revocation affects newly built packs immediately, but already-injected context in the current OpenCode session is not retroactively scrubbed; start a new session after revoking access if you need a clean prompt history.
- Automatic message recall has an optional retained ceiling (`CODEMEM_INJECT_RETAINED_TOKEN_BUDGET`), off by default; set a positive integer such as `8000` to opt in. Existing blocks are never truncated or rewritten, even after restart or when the ceiling is lowered. Actual removal from ordinary transform history releases allowance; compaction notification alone does not. The system surface remains per-pack only. See [lifecycle details](opencode-retained-recall.md).
- Expand **Automatic recall (advanced)** in Health for local duplicate hit rates, estimated injection tokens avoided, and metadata gaps. The panel covers at most the newest 1,000 eligible retrieval attempts in the last 30 days across all projects, with current memory visibility enforced. Older clients or failed capture leave savings unknown, not zero; the estimates are not provider costs.
- Retrieval, skipped injection after attempt creation, current-request cache reuse, and handoff status are recorded in the local evidence ledger. A positive token budget too small for the context prefix is rejected before an evidence-ledger attempt is recorded and reported once through the plugin's warning logs. Records contain bounded memory identity, diagnostic codes, and safe repository-relative working-set paths, never prompt text, pack text, memory content, or absolute paths. Reattaching historical cached context does not create attempts, and ledger failures do not block injection. If post-restart identity repair fails, usable fallback context is still injected without assigning its delivery to a stale or failed ledger attempt.
- Reuse savings estimate discovery work versus pack read size.
- Automatic message recall deduplicates unchanged retained item fingerprints. Narrow continuation prompts skip injection only after retrieval confirms no changed facts and file/tool context is unchanged. When local plugin logging is enabled, `inject.recall` JSON separates new and retained estimated tokens, duplicate counts, and bounded reasons without content or identifiers. See [lifecycle and evaluation details](opencode-retained-recall.md); these estimates do not measure answer usefulness or provider token usage.

### Pi

Pi captures session, message, and tool activity through `@codemem/pi-extension`. Automatic recall appends a block to the latest user message of the request copy. Older messages replay that process's in-memory decision only; `session_start` and a restart clear it, and the next turn fetches again. The system prompt and saved transcript are not changed. A successful built-in `read` can also attach file context to that tool result.

- Pi 1.1.0 or newer, below 2.0, is required; upgrade an older host with `pi update`.
- `CODEMEM_PI_INJECT_PROMPTS=0` disables prompt recall. If that variable is unset, `CODEMEM_INJECT_CONTEXT=0` does the same for Pi prompts.
- `CODEMEM_PI_FILE_CONTEXT=0` disables read-file context. It is independent of prompt recall.
- `pi.tools_mode` / `CODEMEM_PI_TOOLS_MODE`: `native` (default) registers 15 native tools; `mcp-adapter` skips native registration so an independently configured MCP surface can supply them; the codemem MCP server's 15 tools include `memory_session_search`, so that surface keeps Pi session search. Use one surface.
- Pre-install history is not imported automatically. Run `codemem session import` to backfill it. `--extract` also runs the observer over pending Pi sessions, so model cost scales with the backlog; without it, this command does not run extraction. Import `--json` also reports whether extraction was requested, flushed-event and failed/pending-session counts, and the first extraction error. Incomplete extraction exits with code 1 while keeping imported events.
- Search stored user/assistant text with `codemem session search <query>`. `--json` returns the shared core response, including `query_truncated` when matching uses a bounded prefix of the query. Human output warns about partial matching even with zero results; shorten the query and retry. See [session search and history import](plugin-reference.md#session-search-and-history-import) for flags and import safety limits.

Settings: [Pi extension](plugin-reference.md#pi-extension) and the [package configuration table](../packages/pi-extension/README.md#configuration).

### Usage metric semantics

`codemem memory stats --json` and the viewer usage API identify token units and provenance. Pack rows are estimates of tokens injected into context. Observer rows use provider-reported input tokens (`tokens_read`) and output tokens (`tokens_written`) across every attempted observer call; transports without usage telemetry record those values as unavailable instead of estimating them.

Observer rows written before this provenance marker used UTF-16 text lengths, not tokens. Codemem keeps those rows for audit but excludes their values from token aggregates and reports them through `legacy_text_length_count`; the original token counts cannot be recovered. Health’s Injected, Savings, and Reduction cards use pack estimates only, so observer model usage is not mixed into pack-size metrics.

The viewer may cache global usage totals, but it checks recent memory packs against current permissions on every request. If a pack references hidden, missing, deleted, or invalid memories, it keeps permitted memory IDs and omits other metadata, including summaries and snippets. Fully visible packs retain their metadata.

## Retrieval attribution diagnostics

Use `codemem memory stats --attribution` to inspect local, bounded, observational retrieval diagnostics:

```fish
codemem memory stats --attribution
codemem memory stats --attribution --json
```

- The report covers the 50 most recent retrieval attempts and at most 100 linked assessments; counts are a recent bounded window, not lifetime totals.
- It includes lifecycle completeness: requested, selected, and handed-off attempts and exposures.
- Evidence completeness distinguishes validated assessed attempts with known or unknown results (insufficient evidence) from unassessed attempts (no valid assessment row was inspected).
- Invalid rows failed current fail-closed validation. Omitted-by-limit rows exceeded the assessment cap; affected attempts are reported with indeterminate status or incomplete assessment details instead of inferred from unvalidated raw rows.
- Findings include counts of stale and harmful assessments.
- It contains no raw transcript, per-memory ROI, or composite productivity score. It makes no causal claim absent a preregistered randomized contrast.

### Retrieval history retention

Each time codemem builds memory context, it records the attempt and every candidate memory it considered. The attempt, the candidates it selected, and the outcome evidence linked to them are kept for 90 days by default. Candidates it considered but did not select (trimmed, dropped or deduplicated) are kept for 14 days. While the Viewer runs, its maintenance worker deletes rows past their retention in short batches: at most 5 seconds of work per pass, and another pass 30 seconds later while expired rows remain. Study rows pinned for an evaluation and rows without a retention date are never deleted, including the candidates they did not select. `codemem memory stats` shows how many attempts, candidates and evidence rows are stored, how many are past retention, and how many candidates were not selected and how many of those are older than 14 days. A cached memory context reused more than 14 days after it was built is not recorded again as a new attempt, because its unselected candidates are gone.

To delete expired rows at once, run `codemem maintenance database prune-retrieval-ledger`. It applies both windows. Add `--dry-run` to see the counts for each first, and `--json` for machine-readable output. Deleted space is reused for new data; the database file only shrinks after `codemem maintenance database vacuum`.

## Semantic recall

Codemem combines FTS5 keyword retrieval with sqlite-vec semantic retrieval.
Embeddings are written for new memories, and semantic ranking for a file-backed
database runs in one local worker. `memory_search` and `memory_pack` keep their
existing result formats; packs can combine keyword and semantic evidence.

### Upgrade an existing database

The first opening of an existing file-backed database with embeddings enabled
upgrades the vector layout automatically, before it serves requests. The upgrade
copies vectors in one transaction and preserves existing memories and vector
identities. It may take time and requires temporary disk space roughly comparable
to the vector tables.

1. Stop or close every other Codemem writer using that database.
2. Start the updated Codemem runtime and open the database normally.
3. Wait for the initial open to finish before sending requests.

If the database is busy, Codemem fails without changing the older layout. Close
the other writers and reopen it. A failed upgrade rolls back, so the legacy
layout remains usable. Do not remove vector tables or try to downgrade the
database manually.

After the upgrade, update every process that writes the database before using
semantic retrieval. Older runtimes can still use keyword access only when
embeddings are disabled; they cannot use semantic features with the upgraded
layout. There is no automatic downgrade.

### Use keyword-only retrieval

Set `CODEMEM_EMBEDDING_DISABLED=1` before starting Codemem to skip the upgrade
and semantic retrieval. Keyword search continues to work. This is useful when
you need to keep an older runtime on the database temporarily.

Semantic results use only validated vectors. A model change or rebuild can
temporarily return keyword-only results while Codemem finishes validation.
After that audit, valid rows remain searchable even when other stored vectors
need repair.

Cleanup removes vectors with invalid numeric values or unusable metadata,
without changing source memories. Rows from undeclared models remain available
for a later model transition. Use `codemem maintenance embeddings --dry-run`, then `codemem maintenance embeddings`,
to backfill missing vectors.

For applications that create a `MemoryStore`, close an asynchronous semantic
store before closing its database:

```ts
const store = new MemoryStore("./codemem.sqlite");

try {
  // Use the store.
} finally {
  await store.closeAsync();
}
```

`closeAsync()` waits for queued semantic work and background vector work before
SQLite closes. `close()` remains synchronous when no semantic or audit work needs
draining; it cancels unfinished best-effort vector writes. Use `closeAsync()` to
flush those writes. A store that owns a semantic worker requires `closeAsync()`.

## Distill recurring lessons

Use `codemem memory distill` to find lessons that keep showing up in memory history.

```fish
codemem memory distill --explain
codemem memory distill --all-projects --json
codemem memory distill --no-judge       # skip the observer-model worthiness judgment
codemem memory distill --draft          # draft an AGENTS.md rule for the top candidate + diff
codemem memory distill --draft --apply  # write it after confirmation
```

Candidate mining is deterministic and review-first:

- `project` candidates target that repo's `AGENTS.md`; `user` candidates target global/user context.
- Without `--draft`, the command only emits ranked candidates and evidence (`draft_text` is null).
- Candidates are judged by default: one short observer-model call per candidate drops clusters that are recurring *activity* (release/CI status, review passes with no findings, context lookups) rather than recurring *lessons* — recurrence alone cannot tell these apart. Unjudgeable candidates are kept and marked `unjudged`. When no observer model is configured, the command falls back to unjudged output with a warning; `--no-judge` skips the judgment (and its model calls) entirely.
- `--draft` uses your configured observer model to write one concise rule for the top candidate and prints a unified diff; it does not write anything.
- `--apply` (implies `--draft`) writes the rule into a codemem-managed `## Distilled lessons` block, delimited by `<!-- codemem:distilled:begin/end -->` markers so every distilled edit stays in one place. It prompts before writing (except with `--json`, which is non-interactive — there `--apply` itself is the explicit consent and the write happens immediately) and appends only (never deletes your existing notes).

## Projects, Sharing, Devices, and Health

For the short Project-first walkthrough, see [Share Projects and add devices](sharing-guide.md).

When the **Projects** page refreshes itself on an admin device, the Viewer uses the coordinator's group list and Project records from the last 30 seconds, so that several admins can keep the page open without reaching the coordinator's request limit. A change made in the same Viewer shows at once. A change made on another device or on the command line can take up to 30 seconds to appear. Choosing a Project's Space reads the records again first.

### Link a Google account

The **My Account** card at the top of **Sharing** is separate from sharing controls. When the coordinator confirms that the Google account is linked to the current Codemem Identity, the verified Google name and email identify that same Identity in **Sharing → Identities** and in Team member lists. The local Identity ID remains under **Technical details**. This changes only how the Identity is presented; it does not rename or replace the stored Identity or change its devices, Teams, or Project access.

Identity, device, and coordinator information is collapsed under **Technical details**; **Link Google account** is hidden when the coordinator reports a linked account, while **Check status** remains available.

This card is available from the current source checkout or a release that includes My Account. It is not available in every installed version. Account status is per coordinator. If more than one coordinator group is configured, the Viewer checks status with the first group whose enrollment the coordinator accepts. To use a specific group instead, choose it under **Technical details**. The card does not accept an arbitrary profile, URL, or identifier.

To link an account:

1. Open the Viewer on the device whose existing Identity you want to link, then choose **Link Google account**.
2. Complete Google sign-in in the browser window that opens. If the browser blocks the window, choose **Open Google sign-in** to open it on the same computer.
3. Return to the Viewer. Status updates automatically while linking; after the attempt finishes, **Check status** is available to verify the result. The coordinator's signed account status is the completion record.

The card starts Google sign-in only when you choose **Link Google account**. Do not paste a private sign-in link into another browser or computer.

The Viewer and browser must run on the same computer, or, for signing in on a device, be joined by two SSH port forwards as in [Sign in with Google through SSH](#sign-in-with-google-through-ssh). Account linking requires the Viewer to bind to `localhost`, `127.0.0.1`, or `::1`; wildcard bindings do not expose the account API. One SSH tunnel to the Viewer isn't enough, because Google's answer returns to a second port. Do not copy private sign-in links. To make an Identity's first link on a device that has no browser, such as a server reached over SSH or a NAS container, use [headless linking](#link-a-device-without-a-browser).

The coordinator must support the signed account-status endpoint and have Google browser authentication enabled. A self-hosted operator performs any required coordinator upgrade and deployment separately; this client flow does not change coordinator schema. An older coordinator that returns unsupported is not asking for Google; the card cannot start linking against it. An unavailable or unknown status does not mean the Identity is unlinked—check status again.

For an active enrolled device with a current Identity that matches coordinator eligibility, choose **Link Google account**, complete Google sign-in, and return to the Viewer. This normal flow needs no administrator credential, review command, enrollment, claim checkbox, or new Identity.

Linking applies only to the current Identity. It does not change device keys, enrollment, grants, or history, and it cannot authorize another device. If the coordinator cannot link the eligible context, ask its operator; do not reset a profile, create an Identity, or use an administrator credential in the Viewer.

Account linking is optional. It does not grant Team or Project access, move an Identity, merge accounts, reassign devices, transfer history, or change existing device keys or enrollments. At one coordinator, one Google account links to one existing Identity, and each Identity links to one account. Choose an account that follows your work policy.

When the coordinator advertises account-management capability, a linked account can show **Refresh profile** and **Unlink Google account**. **Check status** only reads the signed coordinator result; it does not refresh a profile. Refresh requires fresh Google proof and has no extra confirmation.

Unlink asks once in the Viewer and uses this device’s existing authorization; it does not open Google sign-in or another tab. Cancel leaves the account unchanged. Confirming ends the current link, its browser sessions and display profile, while preserving your Identity, device keys, history, memberships and access grants. To link again—whether to the same or another Google account—choose **Link Google account** and complete Google verification. Unlinking never switches this device to another Identity.

If this device runs as a different Identity than the account owner the coordinator confirmed, the card names both and does not show the owner's Google profile. Refresh and Unlink work only on a device that runs as the account owner; **Sign in with Google** can switch this device to the owner (see below).

Google account details (name, email, and picture) appear only on a device that holds its own proof for the Identity: the device that linked the account, one with its own controller attestation, or one that signed in with Google. Another device of the same Identity shows **Linked on another device** without those details, and offers **Sign in with Google** so it can refresh or unlink the account too.

If these controls are absent, management is not currently available for this device and coordinator. Check status before retrying; do not use an external Google workaround or an operator credential.

If the coordinator reports an Identity mismatch, conflict, or revoked link, ask the coordinator operator to resolve it; the card does not merge or repair identities. A device under review, for example one that Team setup already recorded, offers **Sign in with Google**. The coordinator decides after you sign in with Google. If it refuses, the card names the next step.

Use **Cancel linking** to ask to stop an in-progress request. Status updates continue if the cancellation request fails. An unknown outcome can still finish later; use **Check status** when it becomes available.

If the Viewer configuration changes during an attempt, **Cancel previous link** requests cancellation for the original Identity; it does not attach that attempt to the newly displayed Identity. Transient status failures retry until the attempt's deadline without reopening sign-in. After that deadline, use the available cancellation and status controls to check the outcome.

Returning to the tab or refreshing resumes an in-progress operation. Restarting the Viewer loses its in-memory operation, but **Check status** still reads the signed coordinator result. The linking request has a ten-minute deadline. Local capture, reading, and direct sync continue without Google, and this optional link does not add a required-auth policy.

### Link a device without a browser

A device with no browser, such as a NAS, a Docker container, or a server you reach over SSH, can link its existing Identity with a short code that you enter on any other computer. The coordinator must have migration 0043 applied; otherwise the command reports that the coordinator does not support headless linking and that its operator needs to apply migration 0043 and deploy.

Run the command in an interactive terminal on that device. In a container, use `docker exec -it` so the command can prompt you:

```fish
docker exec -it <container> codemem coordinator account link <group> --headless
```

On a host you reach over SSH, run `codemem coordinator account link <group> --headless` in the SSH session. The command refuses to run without a terminal on both stdin and stderr, and it does not support `--json`. `--headless` cannot be combined with `--loopback-host`, and the command never switches to headless mode by itself.

The terminal shows:

```text
On any computer, open https://coordinator.example.com/auth/link/device and enter code:  BCDF-GHJK
This device: <device-id>  ·  key SHA256:1a2b3c4d...5e6f7a8b
The code expires at 3:42 PM PST.
```

In the browser, enter the code and sign in with Google. The browser then shows the Google account, the Identity and group the link applies to, and the device key fingerprint. Continue only if you started the command yourself within the last ten minutes and the fingerprint matches the terminal. The browser gets no Codemem session from this flow. It tells you to return to the terminal.

Back on the device, the terminal names the account that approved the link, for example `Approved in the browser by ada@example.com (verified by Google)`, and asks `Link Identity <id> to this Google account? (y/N)`. If Google shared no email, the terminal shows the account's display name, or "an account with no email", and you must type `link` to continue. Any other answer, Ctrl-C, or reaching the code's expiry cancels the request. The command prints `Linked.` when the coordinator confirms the link.

While it waits, the command polls the coordinator no more often than the coordinator asks, slows down when the coordinator rate-limits it, and backs off when the network fails. The same Identity checks as the desktop command apply: an Identity that is already linked is left alone, and conflicts, revoked links, and required reviews stop the command with the usual messages.

A Google account linked this way cannot be used to move another device into its Identity with **Sign in with Google**, or to enroll a new device as its owner. The browser says "Link this account from a browser first." This limits the damage if someone tricks a person into approving their device's code.

If you linked your own device this way and later want to move or enroll devices into that Identity, link the account once from a browser. On a device that already runs as that Identity and has a browser, disconnect the account (**Unlink Google account** in the Viewer), then choose **Link Google account** on that same desktop. Refreshing the profile keeps the headless link and does not clear the block.

If you approved a code that you did not start yourself, your Google account is now linked to someone else's Identity. Do not use that account to sign in or move devices, and contact your coordinator operator. You cannot unlink it yourself, because only a device in that other Identity can disconnect it, and the coordinator does not let the same Google account link to a different Identity later. Moving the account to another Identity has no self-service path.

### Sign in with Google on a device

A Viewer whose coordinator supports it can also sign in with Google to set this
device's Identity from your Google account. When no account is linked to this
device's Identity, **My Account** shows **Link Google account** first and
**Switch this device with Google** next to it. In other cases the button reads
**Sign in with Google**. Signing in does one of these:

- **The account is linked to another Identity.** The browser shows both Identities
  and the Teams this device would stop syncing with, and asks you to confirm. This
  device then switches to your account's Identity. It gets only the Teams and
  Projects that Identity already has; memberships and Project grants never move, and
  memories keep their original author.
- **The account is linked to this device's Identity on another device.** Confirming
  gives this device its own proof, so it can refresh or unlink the account too. Its
  Identity stays the same.
- **The account isn't linked yet.** Choose **Link Google account** to link it to this
  device's current Identity, as in [Link a Google account](#link-a-google-account).

Each device can switch or bind this way only once. If the result is unclear, for
example after a network failure, restart the Viewer and check status before trying
again; the Viewer resolves an unfinished switch by reading coordinator status.
Devices that hand out Project access learn about the switch from the coordinator
once they run 0.47.0, and keep sharing whatever the new Identity is allowed to see.

### Sign in with Google through SSH

A device with no browser can sign in with Google from another computer
through two SSH port forwards. Use this when your Google account is already linked
through another device, and the device you are connecting is enrolled and still
runs as its default Identity. For an Identity's first link, use
[headless linking](#link-a-device-without-a-browser).

Signing in doesn't include the device in any Team. Afterwards an admin still has
to include it in each Team the confirmation page lists under **Teams without
access yet**, and in each of your Teams that takes reviewed devices only. The
device does get the Projects shared with you directly, and those of your Teams
that take all of your devices.

If Team setup already recorded the device, **My Account** says **Sign in with
Google to connect this device to your account**, and you can use these steps.
codemem 0.55.0 and newer offer this. A device that Team setup excluded stays
excluded from that Team after you sign in. In a group whose sharing the
coordinator doesn't manage yet, a Project shared with that Team and also with you
directly can still reach the device from other members.

#### Check the device first

On the device, run this command. It only reads. In a container, put
`docker exec <container>` in front of `codemem`.

```fish
codemem memory stats --json | head -6
```

The device runs as its default Identity when `actor_id` is `local:` followed by
`device_id`. With any other value, including your account's Identity, this
sign-in doesn't work. See
[Add a device for an existing Identity](#add-a-device-for-an-existing-identity).
If the Viewer runs as a service with its own environment, also check that it sets
neither `CODEMEM_ACTOR_ID` nor `CODEMEM_DEVICE_ID`. Either one turns sign-in off.

Then note the device's ID and key fingerprint, which you compare in the browser:

```fish
codemem sync pair --payload-only
```

#### Sign in

The commands use port `38890` for the Viewer, because a computer that runs
codemem already uses `38888`. The port must be the same on both ends of a forward.
Replace `user@device` with your SSH login for the device.

1. On the device, move the Viewer to that port:

   ```fish
   codemem service stop
   codemem service start --port 38890
   ```

2. On your computer, forward the Viewer and leave this running:

   ```fish
   ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:38890:127.0.0.1:38890 user@device
   ```

3. On your computer, open `http://127.0.0.1:38890`, go to **Sharing**, and choose
   **Switch this device with Google** or **Sign in with Google** on the
   **My Account** card. You have ten minutes from here to finish.
4. In the browser window that opens, sign in to Google. Check that the page shows
   your device's ID and key fingerprint, then choose **Switch this device**.
5. The browser now says that the site can't be reached and `127.0.0.1` refused to
   connect. This is expected. The address starts with `http://127.0.0.1:` and a
   port number.
6. In a second terminal on your computer, forward that port. Replace `PORT` with
   the number in the address:

   ```fish
   ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:PORT:127.0.0.1:PORT user@device
   ```

7. Reload the browser page. It says **Your computer received the result. Return
   to Codemem.**
8. The **My Account** card says **Sign-in worked** and shows the Identity the
   device has now. The first command above, run again on the device, shows the
   same Identity as `actor_id`.
9. Stop both `ssh` commands, and move the device's Viewer back:

   ```fish
   codemem service stop --port 38890
   codemem service start
   ```

What to check, because the sign-in happens on a different computer from the
device:

- Start the sign-in yourself, in your device's Viewer through your own forward.
  Don't open a sign-in link that someone else sent you.
- Don't send or paste the address of the page from step 5 anywhere. It belongs to
  this sign-in.
- If step 5 shows any other page, or `ssh` (or the relay below) says the port is
  in use, another program on your computer holds that port. Choose **Cancel
  sign-in** and start again.

If more than ten minutes pass, start again from step 3.

#### A device that runs in a container

A plain SSH forward reaches the host's `127.0.0.1`, which isn't the container's,
and a Viewer that listens on any other address doesn't offer accounts. A small
relay on your computer reaches the container through `ssh` and `docker exec`
instead. It listens only on your computer's `127.0.0.1`, and nothing new listens
on the host or the network.

You need Node.js on your computer and an SSH key login to a Linux or macOS host
that runs the container. This must work without any prompt:

```fish
ssh user@host docker version
```

Save this on your computer as `codemem-relay.mjs`:

```js
import { spawn } from "node:child_process";
import { createServer } from "node:net";

const [host, container, port] = process.argv.slice(2);
const inside = `const s=require("net").connect(${Number(port)},"127.0.0.1");process.stdin.pipe(s).pipe(process.stdout);s.on("close",()=>process.stdin.destroy());s.on("error",()=>process.exit(1))`;

createServer((socket) => {
  const ssh = spawn("ssh", [host, `docker exec -i ${container} node -e '${inside}'`], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  socket.pipe(ssh.stdin);
  ssh.stdout.pipe(socket);
  ssh.stdin.on("error", () => {});
  socket.on("error", () => {});
  socket.on("close", () => ssh.kill());
}).listen(Number(port), "127.0.0.1", () => console.log(`Forwarding 127.0.0.1:${port} into ${container}`));
```

1. On the host, stop the usual container and start a temporary one from the same
   image, with the same volumes and environment, so it uses the same database,
   keys, and config. Publish no ports, and leave out the coordinator admin secret.

   ```fish
   docker stop <container>
   docker run -d --name codemem-signin <volumes and environment> <image> codemem serve start --foreground --host 127.0.0.1 --port 38890
   ```

2. On your computer, start the relay in place of the first forward:

   ```fish
   node codemem-relay.mjs user@host codemem-signin 38890
   ```

3. Follow steps 3 to 8 under [Sign in](#sign-in). In step 6, start a second relay
   in place of the second forward:

   ```fish
   node codemem-relay.mjs user@host codemem-signin PORT
   ```

   For the checks, use `docker exec codemem-signin codemem ...` on the host.
4. Stop both relays. On the host, remove the temporary container and start the
   usual one:

   ```fish
   docker stop codemem-signin
   docker rm codemem-signin
   docker start <container>
   ```

### Repair a reviewed account owner

This recovery workflow first shipped in **0.47.0-beta.4**. It works only against a
coordinator that its operator has upgraded for owner resolution, and that coordinator
upgrade and live rollout are separate operator steps.

When available, **Review account ownership** appears in **My Account** only for a
review-required, conflicting, or mismatched account state. It does not use the
computer username or create a new Identity. If the card also offers **Sign in with
Google**, try that first. It needs no operator access.

This state often follows an upgrade from the older model, where each install created
its own Identity. Each machine then claimed your other devices under its own ID, so
different Teams can record different owners for the same device. With operator access,
the owner list suggests every Identity that a Team records for this device and names
the groups that record it. Pick the Identity that is linked to your Google account. If
no owner is recorded, the dialog opens **Advanced: enter an existing owner ID** so you
can enter that Identity ID directly.

1. Choose **Review account ownership**, select the already-linked existing owner and
   each group to review, then choose **Preview account ownership**.
2. Inspect every retained assignment and each group result. The preview keeps the
   full retained history. Reviewed weak labels, including Project actor labels, are
   display-only account-owner evidence, not device assignments or sharing access.
3. An operator-configured Viewer shows an unchecked acknowledgement by default. Check
   it only after reviewing the current preview, then choose **Confirm account ownership**.
   While any selected group is blocked, the acknowledgement stays disabled and the
   dialog names the blocked groups. Clear those groups or fix them, then preview again.
   The coordinator requires a fresh scoped review and confirmation; an ordinary
   controller-only approval is not enough.
4. Read each group result separately. **Check review status** is read-only and never
   applies a review again. For a missing, unknown, stale, wrong-profile, wrong-group,
   or wrong-target result, request a fresh preview and acknowledgement instead of retrying
   an old confirmation.

A new preview replaces the previous results. A preview expires after 5 minutes, and the
Viewer runs one ownership request at a time, so another tab waits while one confirms.
When **Confirm account ownership** is disabled, the dialog says why below the button.
Owner reviews wait at least 10 seconds for the coordinator, or longer when
`sync_coordinator_timeout_s` is higher.

Confirming saves the owner under `~/.codemem/account-owner-associations`. Codemem
refuses to save it while `~/.codemem` is writable by your group or other users, and the
dialog shows the command that fixes it, usually `chmod go-w ~/.codemem`. Some managed
workspaces create that folder group-writable.

The confirmed account owner is displayed separately from the unchanged Memory author
and sharing Identity. The workflow retains old records, memories, keys, configuration,
services, sharing grants, and their full history. It is not an actor merge, reset,
Google-account move, new Identity, Team/Project permission change, or future-policy
setup. Existing Team and Project delivery or reconciliation warnings still need their
own sharing review.

When the recovered owner differs from the current Identity, **My Account** says
which Identity this device runs as and who owns the account. It does not show the
owner's Google name, email, or picture, because this
device never signed in as the owner. The owner projection does not enable linking,
profile refresh, unlink, disconnect, or permission changes.

If the recovered owner has a Google link, choose **Sign in with Google** to run this
device as that Identity. This starts a separate sign-in, not another owner review.
The coordinator checks the device, and Google sign-in and your confirmation are still
required before the device switches. Existing memories keep their original author.

When the recovered owner is already the current Identity, **My Account** uses the
device's normal signed account status. If the coordinator offers **Connect this
device**, complete Google sign-in and browser confirmation to attach the existing
device key to that same Identity. This keeps the current Identity and sharing
permissions. The saved owner review alone does not enable account management.

Without an operator-configured Viewer, use the dialog's **Copy support request** and
send the noncredential request only to a trusted coordinator operator, never a public
issue. It includes private coordinator, device, and group identifiers but no admin
secret or private key. If the operator sends back a noncredential JSON reply, open
**Enter an operator reply**, enter the owner Identity ID and groups it names, paste it,
and choose **Verify operator reply**. The local backend checks fresh device-signed receipt and
owner proof before retaining an association; a verified import can restore that local
association while immutable history remains unchanged. Use the local Viewer with
your browser for the supported requester flow; do not bypass its loopback,
Host/Origin, or CSRF protections with ad hoc console or SSH instructions.

### Choose a sharing flow

The normal flow is **Projects → Sharing → Devices → Health**, not manual pairing. Inside **Sharing**, open **Teams** when you want to manage ongoing Team membership and inherited Project access:

- **Team onboarding** — create or join a Team when people will collaborate over time.
  - Accepting the Team invitation links the recipient's Identity and device. Team members get every current and future Project assigned to that Team, unless an admin manages access (see [When an admin manages access](#when-an-admin-manages-access)).
  - The invitation does not create Project-to-Team assignments. Manage those separately, and review the Team's Projects before sending or accepting the invitation.
  - Team invitation previews group matching Project display names into one row, combine their memory counts, and show how many distinct Project identities the row covers. This summary does not merge Project identities or change access; matching names alone do not prove that repositories are the same.
- **Direct Project sharing** — **Share exact Projects** invites one Identity to exact Projects without adding the recipient to the Team. These invitations are [paused](#share-exact-projects).
- **Add a device** — invite another device for an existing Identity and review the Projects it will inherit from that Identity's direct and Team access.

Team membership organizes people and devices, but it is not permission to every Project—only Projects explicitly assigned to that Team. Project access remains explicit and uses canonical Project identity.

#### When an admin manages access

When the coordinator manages access, accepting an invitation gives no
access by itself. To bring a new person into a Team:

1. The admin creates a Team invitation and sends it.
2. The new person accepts it on their device.
3. The new person [signs in with Google](#sign-in-with-google-on-a-device) on that
   device.
4. The admin opens **People and devices** on the Team and chooses **Add people**.
   They pick the person, review the changes, and save.
   In a Team that takes reviewed devices only, the admin also includes the device.

Their device gets the Team's Spaces after step 4. It can then also send
[memories it already has](#memories-already-on-this-device) of the Projects in those Spaces.

Before the admin creates the invitation, its review lists the Projects shared
with the Team directly and, by Space, the Projects in the Spaces shared with
the Team. codemem reads the Spaces from the coordinator. If it can't read the
whole list, the review says so instead of showing part of it, and the admin can
still create the invitation. The invited person's review lists only the Projects
shared with the Team directly. On the command line, use
`codemem coordinator invitation create --team <team> --review`.

For someone who has already signed in, start at **Add people**. If you can't
find them, **Invite a teammate** opens the invitation dialog. Team removal is
permanent. A removed person can rejoin as a new person through a new invitation.
To share one Space directly, open
**Change access → Add people** on the Space and review the changes before
saving. Invitations are for Teams, so invite the person to a Team first if
they're new, then add them to the Space after they join.

Local Identity suggestions are optional: no action is needed to preserve your current setup. They collect under one line above the Projects table, such as **2 optional sharing suggestions**, which opens to list them. The **Sharing review** card above **Projects** lists only the items that need a decision, and it's hidden when there are none. **Review this suggestion** shows the recorded evidence. **Apply** records the selected review decision only; it does not grant or revoke access, assign an Identity, or change project mappings. Recording a local preference does not remove existing recipients. Use **Update sharing** in the project list to change recipients explicitly, or **Devices** for Identity and device setup; these actions are not review responses. If the suggested action requires input elsewhere, choose a review response before applying anything. Select items with their checkboxes, or every ready item with **Select all ready decisions**, then choose **Apply selected**.

For an unfamiliar Project, select the arrow at the end of its row, **Show details**, to check its **Project match source**, recorded workspace path and latest recorded session. The row itself shows its session and memory counts. Project match source describes how Codemem matches the Project (for example, by remote or workspace path), not a person's Identity or ownership. A Project can come from sessions or a saved mapping even with no active memories. The Projects list leaves those empty Projects out by default and its summary counts them, for example `84 projects · 11 empty not shown`. Choose the **No memories** filter to list every empty Project. An empty Project stays listed so its saved settings can be inspected when it has a saved Space assignment, including an explicit assignment to **Paired devices** or **This device only**, or saved recipients. An empty Project that needs attention also stays listed. An empty entry in a group that still has listed entries stays in that group. Hiding an empty Project deletes nothing. A Project's name alone does not explain who created it or why; missing activity is shown as unknown.

Entries with the same Project name in the same Space form one row when they belong to the same repository, or when only one repository has recorded that name; a folder with no git remote joins that row. The row shows how many entries it holds and their latest activity, and **Worktrees** lists each folder. Entries with the same name in different Spaces, or from different repositories, stay on separate rows, and only those show a **Name collision** review. Sharing stays unavailable for any entry whose name another entry on this device also uses, as before. Entries whose recorded name is not a Project name, such as an exception message, a bare `/` or an internal sync placeholder, are left out of the default list and counted in the summary, for example `· 4 without a usable name not shown`. Choose the **No usable name** filter to list them. An entry without a usable name and without memories is listed by either filter. Grouping and hiding change only the list: no mapping, memory or session changes.

**Advanced → Coordinator Administration** keeps the last successfully loaded coordinator groups, Spaces, devices, and status visible if a refresh fails. A bounded notice names stale or unavailable sections and provides **Retry**. Mutations that require current coordinator state remain disabled until refresh succeeds; retained rows and counts do not imply deletion, and a section that has never loaded is shown as unavailable rather than empty.

To start a new Team, open **Sharing → Teams** and choose **Create Team**. Enter a name that no other active Team uses. You become the Team's admin, with all of your devices included. The new Team shares nothing until you add Projects to it, and you can then invite people from **Invitations**. Create Team is available only on a device that holds the coordinator admin secret and has a coordinator URL and group set in **Settings**. On other devices the button is disabled and says which of those is missing. The Team uses the coordinator group this device is already configured with.

To rename an active Team, open **Sharing → Teams**, choose **Team settings**, and save a human-readable Team name. For Teams created by finishing Team setup and still linked to the configured coordinator group, this one action updates both names; local Teams update only their policy metadata. If that exact Team and coordinator group has repeated completed setup records, all of those historical summaries receive the new name while remaining completed. Renaming never changes Team membership, device decisions, or Project access. If the connected service cannot be updated, the local name remains unchanged; retry the same name after the connection recovers.

To remove a person from one Team, open **Sharing → Teams** and choose **Remove member** on the Team's card. On the command line, use `codemem coordinator team remove-person <team> <person>`. Only a device that holds the coordinator admin secret shows it, and you can't remove yourself. If the coordinator still has somebody else as the owner of your device, use another admin device to remove that person. Choose the person and select **Review removal**. When the coordinator manages access, the list also has people whom this device has no record of, such as somebody who joined by email. They appear with the name of their device and a short ID. If the coordinator's member list can't be read, the dialog says that members may be missing. The review lists the devices that stop receiving the Team's Projects and the Team's pending invitation links. The coordinator doesn't know who a link is for, so all of them start selected for revoking. Clear any you want to keep, then confirm with the button that names the person. The removal is recorded on the coordinator first, so every admin device honors it, and it can't be undone: the person can rejoin only through a new Team invitation, as a new person. Access they have through a direct share or another Team stays. When the coordinator manages access, the removal also cancels the person's pending email invitations, including those to Spaces and to other Teams in the same coordinator group. The review says how many it will cancel, and the result says how many it cancelled. When there are none, neither mentions them. The coordinator recognizes an email invitation by the account that signed in with it, or by the verified address of the person's account. An invitation to another address stays open. If the coordinator couldn't check email invitations, the result says so, and pending ones may stay open. To check them again, run `codemem coordinator team remove-person <team> <person>` on a device that holds the coordinator admin secret. If an invitation link couldn't be revoked, the dialog says so and offers **Retry revoking**. If someone accepted an invitation before it could be revoked, the dialog names it and asks you to check the Team's members, because that person joined under a new identity that the removal doesn't cover. The coordinator limits admin requests each minute, counted across all admin devices. When a removal reaches that limit, the dialog says so, shows how many Spaces are done, and goes on after about a minute. To stop, close the dialog while it waits. The Spaces that are done stay changed. If a removal can't finish, choose **Review remaining access** to read the person's direct access again and confirm what to remove. You can also close the dialog. codemem checks every 15 minutes and lists the access that their devices still have under **Devices**. Direct access that you chose to keep isn't listed there, until the person is removed from another Team. If the coordinator couldn't save your choice, the dialog says that the access is still listed. The dialogs for access to a Space and for a Team's people and devices wait in the same way. If you close the dialog for a Space or for sharing a new Project during a save, a message names what codemem couldn't confirm and where to check it. If codemem can't confirm whether the removal was recorded, it says so; close the dialog to refresh Sharing and check the Team before trying again.

When the coordinator manages access, open **Sharing**, find the Space and choose **Change access** to pick the Teams, people and devices that get it. The review names who gains and who loses access before you save. A device that lost access is marked **Lost access**. Select it to give it access again, or choose **Give access again** when it is still selected. The review then shows when and how it lost access, whether it was removed from the group or its person from a Team, and its key, next to the earlier one when that is on record. It gets the whole Space again, including earlier memories. A new Team or person also gives access again to the devices that they cover and that lost it. This needs a coordinator that can add devices back, and an older one saves no access changes from this dialog. Devices that a new Team or person covers lose their direct access, so their access ends when their owner is removed from the Team. To prevent that for a device, select **Keep direct access** next to it in the review. A device without an ownership record keeps its own access until its owner signs in with Google on it. For a Team, the review says whether a member's new device gets access by itself or once an admin includes it in the Team. A new device of a person you shared with directly usually gets access when its owner signs in on it. That needs the person to be on a Team that takes all devices, and no Team may have excluded the device. If the Space also names a Team that takes reviewed devices only, include the device in that Team first. When a new device is missing, review and save the Space again. Nothing is saved while a device would lose access only because nobody has reviewed it in its Team: choose **Include in Team** next to it in the review, or go back and take it out of the Space. Including it changes the Team, which has its own review and is saved first. You then review the change to the Space again and save it. The same choices appear when you share a new Project.

To share several Spaces with one Team, choose **Share Spaces with a Team** on the **Sharing** tab. Pick the Team and the Spaces, then choose **Review changes**. The review has a section for each Space with the devices that get access and the Projects in it. You confirm once, and the Spaces are saved one after another, each only as you reviewed it. A Space in which a device would lose access starts unselected. Select it if you want to share it anyway. A Space whose review allows no save can't be selected, and the review says why. A device whose direct access the Team replaces keeps access through the Team. If you stop sharing the Space with the Team later, that device loses access, unless another Team or person covers it. To keep its direct access as well, use **Change access** on that Space. When a Space can't be saved, for example because somebody changed it after your review, the others after it aren't started. The dialog lists what was shared and what wasn't. **Review remaining Spaces** reviews the rest again. On the command line, use `codemem coordinator team share <team> <scope-id...>`.

When the coordinator manages access, a Team's device list shows which devices the Team includes. **Include** adds a device back to every Space of the Team that it lost and that no other rule keeps it out of. For a device that is already included, choose **Review lost access** to do the same. **Exclude** ends the access that a device has through the Team, and offers to remove its direct access to Spaces too. If some direct access can't be read before the change is saved, or can't be removed, the dialog reads it again after saving. It then shows what is left, and why, for you to review. Nothing more is removed until you confirm. To review a device's direct access later, choose **Review direct access**. Adding a person also gives their devices back the Spaces of the Team that they lost. The review shows each Space, and when and how the device lost it, before you save.

A Team card warns when the Team's coordinator group is unclear: the group the Team was set up or created for disagrees with the group the coordinator bound it to, or several groups invited people to it. Until an admin binds the Team to one group on the coordinator, its members don't receive its Projects, its invitations grant nothing and removals are paused. Removals already applied stay applied.

### Set up an existing Team

If a Team needs device setup, **Sharing** lists it under **Teams to finish setting up** with **Finish setting up**. The Teams list shows **Needs setup**, **In progress**, or **Ready**.

The Viewer checks Team setup with the coordinator in the background: when it starts, every 5 minutes, after coordinator settings change, and when the list is more than 30 seconds old. Each check reads the coordinator's roster, completions and removals before it changes anything, and showing the list never changes setup or access. Changes you make in setup show in the list right away. A Team that setup was changing during a check is checked again a few seconds later. Showing the list never waits for the coordinator. Until the first check finishes, unfinished setups show "Not checked with the coordinator yet". When the last check is more than 5 minutes old, or the latest check failed for any Team, the list says when the coordinator was last checked and keeps showing that check's results. **Finish setting up** stays available either way, because finishing checks with the coordinator before it changes anything. A setup that another admin device finished differently on the coordinator is switched off by the next check, whether or not anyone opens Team setup. Removals don't depend on this check: the sync daemon applies each Team's member removals on every sync pass.

1. In **Review devices**, confirm a suggested person or choose an existing person. If the person who uses a device isn't listed, choose **Someone new…**, enter their name, and save the assignment. Saving adds them and assigns the device in one step. Each confirmed assignment saves immediately and resumes if you leave or reload the page. A suggestion is never selected for you. Only this device's own assignment is suggested. For other devices, setup shows how this computer lists them, and you choose the person. The coordinator treats that choice as a label, so it does not count as proof that the person owns the device. Finishing setup needs a coordinator that understands these labels. If setup says the coordinator needs an update, ask the person who runs it to update it, then retry. No changes are applied until then.
2. Still in **Review devices**, include each device with its confirmed person, choose **Exclude**, or clear an earlier choice to review it again. An exclusion applies only to this Team; a confirmed person assignment can be reused by another Team.
3. In **Review Projects**, check every Project. Codemem can recognize some Projects automatically; choose an explicit Project mapping for any it cannot. Unresolved Projects prevent finishing.
4. In the final review, check the server-provided list of people, included and excluded devices, Project mappings, and every access change. Nothing changes while you are reviewing or saving choices.
5. Choose **Finish Team setup** only when the review is correct. The first valid finish becomes the shared result for that Team. Codemem applies the confirmed Team, device decisions, Project mappings, and access changes together. If it cannot complete every change, it applies none.

Only a device that holds the coordinator admin secret can save setup choices or finish setup, because those choices decide who receives each Project. On other devices, opening a saved setup shows that it has to be finished on the device with the admin secret, and nothing can be changed there.

Setup can become stale when devices, Project mappings, or access change while you are reviewing. Refresh the Team, review the updates, and finish again; new or changed devices need a fresh decision. Your unchanged saved choices remain available for review.

When you first open a saved stale review, Codemem revalidates it once so you can continue without an initial Retry click. If revalidation fails, the dialog shows the error and keeps Retry available. Reads used only to check a completed setup do not refresh the review automatically.

When another upgraded device opens **Sharing**, it automatically applies a completed Team's reviewed policy locally before removing the setup task. The Team then appears normally under **Sharing → Teams**, so you do not need to repeat setup on each device.

A new device can recover a Team even if it has not seen the other people before. It restores missing person records under their saved Identity IDs with the display name **Team member**, because the completed setup does not include person names. Existing names and identities are not merged or changed. Restoring a person record does not verify account or device ownership.

If the page closes or the finish response is lost, refresh **Sharing** and open the Team again. Retrying the same finish safely returns the completed result instead of applying access changes again. If setup cannot reach the shared completion service or cannot apply the completed result locally, the task stays visible and offers retry; it never hides an incomplete setup.

When a Team's completed setup cannot be recovered, **Sharing** shows **Needs recovery** with the reason and **View recovery details**, rather than asking you to migrate it again. Other Teams can still be reviewed. If this device verifies that its existing policy matches the coordinator's and only a local Project scan limit prevents recovery, its existing sharing stays active. Conflicting or unverifiable policy still requires containment before recovery can continue.

#### Recovering a Team that was turned off after devices were removed

A Team's setup is saved on the coordinator and cannot be changed there. When a device that setup includes is later removed from the coordinator group, the saved setup no longer matches the group, and Codemem can turn the Team off: the Team stops sharing its Projects and shows **Needs recovery**. Setting the Team up again does not help, because the coordinator keeps the original setup.

On a device that holds the coordinator admin secret and is configured for the Team's coordinator group, **View recovery details** shows **Recover this Team**:

1. Select **Review recovery**. Codemem reads the group's devices, its device removal records, the Team's saved setup, its member removals and its group from the coordinator, and changes nothing.
2. Check the review. It lists the people who become members again, the devices that receive the Team's Projects again and the Projects shared with the Team again. It also lists what it excludes and why: devices removed from the coordinator group, people removed from the Team or no longer active, and Projects whose sharing or mapping was changed after the Team was turned off.
3. Select **Recover Team**.

Recovery never brings back a removed device or person, and it does not add anyone the original setup excluded. A device it excludes stays excluded from this Team, even if it is enrolled in the group again later.

Recovery stops and changes nothing when it cannot be sure. That includes a coordinator read that fails or takes longer than 30 seconds, a device that is missing from the group with no removal on record, a device whose key changed since the setup, a device the coordinator blocks or has disabled, and a Team bound to another group. The dialog says which one applies. A read that failed can be tried again as it is.

After it saves a recovery, Codemem reads the coordinator once more before the Team shares anything. If that read fails or shows that something changed, the Team is turned off again, and what the recovery excluded stays excluded. If that read takes too long to act on, the Team stays on hold and shares nothing. In either case the Team shows **Needs recovery**, and **View recovery details** offers **Review recovery** again.

Every device that finishes or recovers setup must use a coordinator that supports cross-device Team completion. The device must also list the Team's coordinator group in `sync_coordinator_groups`; scope-backed discovery can show a Team for review but cannot complete its setup. With an older coordinator, Codemem keeps the setup unfinished rather than creating a local-only result; update the coordinator, then retry. A device upgraded after a prior local completion makes that result available when it reconnects, after which other upgraded devices recover it automatically.

A device that is not a member of every Space in a completed Team still applies the setup. It shares only the Projects in Spaces it belongs to, and adds the others if it later joins those Spaces. Leaving one of the Team's Spaces later does not reopen setup on that device.

If a completed Team keeps asking for setup or the setup dialog will not load, run a dry run on the affected device. It needs the coordinator admin settings saved in your configuration:

```bash
codemem coordinator schema diagnose-team
codemem coordinator schema diagnose-team '<group>' --json
```

For each configured group, the report shows whether the coordinator has a completed setup, which mapped Spaces are not active on this device, and what applying the completion would do. You can run it before opening **Sharing**. It creates any missing review draft inside the temporary copy, following the viewer's recovery sequence. When the apply fails, the report names the failing check. The command opens the existing database read-only and diagnoses a private temporary SQLite backup, including committed changes from a running viewer. It needs temporary disk space for a full database copy and removes the copy afterward. Database initialization and compatibility upgrades run only on the copy. The viewer logs the original failing check as a `[team-setup]` warning when a setup request fails.

### Share exact Projects

**These invitations are paused.** codemem can't confirm yet that they share a Project's memories only with the devices you reviewed, so nobody can create, accept, resume or retry one.

- **Project invitations paused…** in **Projects** and **Sharing** explains the pause. It sends nothing.
- An invitation that is still open, or that was accepted but didn't finish setup, shows **Paused**. codemem doesn't retry it in the background. If its setup already gave someone access, that access stays until you remove them in **Projects → Update sharing**.
- The pause doesn't cancel an open invitation. You can't cancel an outstanding exact-Project invitation at the coordinator in this version.
- Devices that already have access keep syncing. You can still add devices, invite Team members and remove access. Check the Team's Projects first. Joining a Team can give someone more access than you intended.
- Upgrade the coordinator and every device. A coordinator on 0.52 also refuses these invitations from devices on earlier versions. An owner's device on an earlier version can still finish a share if it already recorded the acceptance. A coordinator on an earlier version still accepts these invitations from devices on earlier versions.

**If a new device is missing a Project:** A person can have both a finished invitation and an unfinished one. Older invitations sometimes recorded a folder that later pointed to a different repository. If codemem can't verify which Project the finished invitation covered, it won't use that invitation to give the new device access. Check the person's direct and Team access in **Projects**. Pairing the device again can't recover the original choice.

An older owner device may show **Needs attention** after the coordinator upgrades. Upgrade that device too. Retrying setup won't finish the invitation during the pause.

The rest of this section describes how the invitations work when they aren't paused.

For direct sharing, including after Team onboarding:

1. Choose **Sharing → Invitations → Share specific projects**.
2. Choose an existing **Identity** or enter the teammate's Identity display name.
3. Select the exact projects and review their existing-memory counts.
4. Confirm that the invite shares those existing memories and future activity, then send the one expiring invite.
5. The recipient reviews the invitation, accepts once, and confirms their Identity and device display names. Codemem links the Identity and device, establishes trust and Project access, and starts initial sync.

```text
Brian will receive:
• 436 existing memories and future activity from codemem

No other projects will be shared.
```

Project access uses canonical project identity, not a display name. Selecting `codemem` does not share a similarly named or sibling project in the same Space. **Only me** excludes this device's copy from Project sharing. [Earlier copies may still be shared](#retrieval-scope).

A Project with no Git remote can't be shared this way, because the recipient's devices can't match a folder to their copy. The review says so and creates no invitation. Add a Git remote to the repository, then try again.

The existing-memory count includes only memories the recipient can receive. A memory stays on this device when its Project name came from its folder rather than the Git remote, or when it was written by an older version whose session recorded no Git remote.

Memories brought in with `codemem memory import` that don't name the device that wrote them aren't shared. An export of memories written before sync was set up looks the same whichever device wrote it, so codemem can't tell whether you or someone else wrote them, and it won't present them as yours. They stay on this device, and the review says how many it leaves out:

```text
3 imported memories with no known author won't be shared. They stay on this device.
```

Imported memories that name their author keep that author: ones written on this device are shared like any other memory, and ones written elsewhere are not shared from this device.

Shares created by earlier versions could include such imported memories, and memories written before sync was set up without recording this device as their author. Recipients may already hold copies of those memories, and those copies may remain on their devices after you remove access or stop the share. This device no longer sends recipients the cleanup they would refuse for those memories, which previously stopped their sync with this device. Withholding that cleanup never deletes a recipient's copy.

The invite is single-use, expires, and is limited to the reviewed Projects. It names one Identity, not a Team, and the recipient cannot add Projects during acceptance. Existing and future selected-Project memories arrive after setup; unrelated Projects remain absent.

Changing who receives a Project works only on a device that holds the coordinator admin secret, because that device applies the change to the coordinator. That covers **Projects → Update sharing**, choosing a Project's Space in **Projects**, the Projects of a person or Team in **Sharing**, and moving a Project out of **This device only** in **Projects**. On other devices, these controls are turned off and say which device makes changes, and the Viewer refuses such a save. You can still keep a Project in **This device only** on any device.

When you remove someone from a Project, their devices receive nothing more from it, and each one removes its copies of that Project's memories when it next syncs with this device. Their other Projects keep syncing. If one of their devices then shares nothing with this device any more and only the [relay](relay.md) connects the two, they no longer sync, and the copies stay on that device.

### Accept any invitation in Sharing

Open **Sharing → Invitations → Review an invite** and paste any code you received. Sharing reviews it and shows what accepting it does:

- **Team and add-device invitations** show the Projects the invitation concerns before you accept. Accepting may not give you access right away. See [When an admin manages access](#when-an-admin-manages-access).
  Once you have access, your device can also send memories that it already has. See [Memories already on this device](#memories-already-on-this-device).
  A device that already has memories of its own keeps its person, so it refuses an invitation that would give it another one. That includes forgotten memories and memories from before sharing was set up. Its settings and sync stay as they are.
- **An invitation to specific Projects** can't be accepted while they're paused. Sharing says so and changes nothing. See [Share exact Projects](#share-exact-projects).
- **A device pairing code** belongs in **Devices**. Choose **Review in Devices**. Devices opens its pairing form with the code already filled in, so you can check the other device before trusting it.
- **An older connection-only code** connects this device to a coordinator. It shares no Projects and adds you to no Team. If an admin has to approve the device, Sharing says the join request was sent. codemem 0.50 no longer creates these codes, and 0.51 stops accepting them. If someone sends you one after you upgrade to 0.51, ask them for a Team invitation instead.

### Memories already on this device

This device can also share memories that it saved before it joined. When a Project is in a Space that this device has access to, the device sends its own shared memories of that Project to the other devices in the Space. That includes memories in **This device only**. codemem doesn't ask you first. It can happen as soon as the device gets access, for Projects that are already in the Space, and again when an admin adds another Project.

Which memories are sent depends on how their Project got its name:

- **You set the name yourself,** for example with `CODEMEM_PROJECT`. The same name is enough, even if your Project has nothing to do with the one in the Space.
- **The name came from a Git remote.** The admin must have approved that remote for the Project. This also applies to older memories for which codemem didn't record how the name was set.
- **The name came from a folder.** The memories stay on this device.

To keep memories on this device, do one of these before you join, or before an admin adds the Project:

- **One memory:** choose **Only me** on it in the Feed. It stays on this device even when its Project is shared.
- **A whole Project:** add its name to `sync_projects_exclude` in this device's codemem config file:

  ```json
  { "sync_projects_exclude": ["garden"] }
  ```

  The device then sends that Project's memories to no other device, including your own, until you remove the name. A pairing with its own Project filters ignores this list, so [exclude the Project there](#manual-pairing) too.

Neither choice takes back memories that were already sent.

### Stop receiving a Project on this device

Any device can stop receiving a Project that someone shared with it. You don't need the coordinator admin secret, and other devices aren't affected.

1. Open **Sharing → From other devices**. The **On this device** column shows **Receiving** or **Stopped** for each Project.
2. Choose **Stop receiving…** and confirm.

This device then stops getting new memories for that Project and stops sending its own memories for it. It keeps every memory it already has, and you can still search and read them. Choose **Resume** to start again. The device catches up on its next sync with whatever it's still allowed to receive at that point, including its own memories that changed in the meantime.

The change applies only on this device. The coordinator still lists the device as receiving the Project, so the person who shared it sees no change. Projects shared the older way, as part of a group of Projects, show **Receiving** with no **Stop receiving…** button, because this device can't stop receiving them one at a time. A note above the table says how many Projects that applies to.

### Add a device for an existing Identity

Choose **Sharing → Invitations → Add a device** and pick the existing Identity. Before sending it, review the exact Projects the new device will receive:

- Direct Projects come from access granted to that Identity.
- Team Projects come from the Identity's Team membership.
- Existing Project exclusions remain excluded.
- The invitation cannot silently add unrelated Projects during acceptance.

The recipient accepts on the new device. Codemem links it to the same Identity, establishes the required trust, and starts initial sync for the reviewed Projects.

### Rename, merge, or remove a person

Open **Sharing → Identities** and choose **Person settings** on the person's card. The person this device belongs to has no Person settings.

- **Name** changes the name shown for that person in codemem.
- **Merge duplicates** combines two entries for the same person. The entry you opened moves its devices, Team memberships, and shared Projects to the person you choose, then leaves Sharing. Merging stops if the two entries have different roles or invitation states in the same Team, or if a Project is shared with one and stopped for the other.
- **Remove person** stops that person's devices from receiving every Project shared with them, directly or through a Team. Memories already on those devices stay there. Neither merge nor removal can be undone.

Renaming, merging and removal work only on a device that holds the coordinator admin secret, because people belong to coordinator setups and merging or removal changes who receives Projects. On other devices the controls are disabled and say so. People are created by invitations and shares; Sharing has no separate step to create one.

### Devices, status, and recovery

**Devices** shows every known device and whether its Identity ownership is configured. It does not infer ownership from pairing, coordinator membership, device names, or historical associations. It also does not infer per-device Team access from Identity membership; use Team policy administration when you need to review authoritative device decisions. Both direct and Team access remain limited to exact canonical Projects selected in Sharing.

These screenshots use fictional devices. **Laptop** is the local device. **Studio** has recent exchanges in both directions, **Workshop** has received operations but has no observed send, and **Notebook** has a failed send.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/docs-devices-sync-dark.png">
  <img alt="Devices with an overall sync summary and separate sending and receiving activity" src="images/docs-devices-sync-light.png">
</picture>

Use **Rename device** on a configured row in **Devices** to change its friendly name. A coordinator-enrolled device is renamed in every configured group where it is enrolled; if one group fails, retry the same name after the coordinator recovers. A device without coordinator enrollment gets a name local to this installation. **Change Identity** is a separate, reviewed ownership reassignment; the target picker lists only other active Identities. It cannot rename a device.

Devices is the only place to rename a device. **Advanced → Sync** has no **Save name** field and **Coordinator administration** has no **Rename**. A device that has no Identity yet keeps the name it had when it was paired or enrolled. Set up its Identity in **Devices**, then rename it.

Each device name carries its overall sync state. The **Sync** column shows **Send** and **Receive** activity for the **Last 24h**, with relative freshness. **Send** counts **acknowledged operations**, and **Receive** counts **applied operations**, starting when this installation began recording activity. Retried operations count once. An acknowledgment means the remote endpoint accepted the batch without reporting apply errors. It can include operations the peer already had or intentionally skipped.

Open **Sync details** for exact timestamps, count definitions, snapshot counts, tracking coverage, queued work, and recovery guidance. Failures remain visible when details are closed. An unknown activity count appears as **—** rather than zero. See the [expanded example](images/docs-devices-sync-details-dark.png).

An idle check can succeed with zero operations. Codemem retains operation and snapshot revision IDs beyond the display window to avoid counting retries again. This tracking uses additional database space as activity accumulates.

**Sync: OK** means both directions have recent successful checks. It does not prove that every page of eligible data has transferred. In **Sync details**, **Queued for sync: Unknown** means Codemem has not measured the remaining work. It does not mean zero pending operations.

A receive error for one Space stays visible until a later sync pass checks every Space shared with that peer. A pass that stops early, such as after a failed send or a sync reset, does not clear it. A relay pass checks one Space at a time, so codemem records which Space an apply or scope error came from and clears it once a relay pass pulls that Space successfully. An error with no recorded Space, including one stored before an upgrade, clears once every Space that relay serves for that peer has been pulled. An error in a shared Space that relay doesn't serve stays until a direct sync completes, and an error in a Space you no longer share with that peer is dropped. A relay pass with nothing left to send also counts as a successful send check.

Failed connection probes do not replace the last completed result while sync tries other addresses or relay. If those attempts also fail, the completed pass reports the failure in **Advanced → Sync**. Connection failures before a valid peer status response do not create send or receive errors or add the peer to the needs-attention count. Previously successful checks age into **Stale**, and directions without a successful check stay **Not verified**. Trust, scope, and version negotiation problems still need attention, as do failures after an exchange starts. **Sync all devices** in **Devices** uses the Viewer's existing relay connection when one is available, just like background sync.

An upgrade does not clear stored receive errors from earlier connection failures. An affected device keeps showing **Receive failed** until a successful receive clears the error under the existing rules.

A sleeping or powered-off device is **Offline**. Its old sync timestamps and failed connection probes do not lower overall Health or trigger repair advice, even when other devices are online. Health shows **Waiting for devices** when offline devices account for stale sync checks. Sync resumes when they become reachable. Recorded transfer errors, trust or sharing problems, and errors in the local sync service still need attention.

Trust, scope, and version negotiation warnings persist across unreachable retries until a successful exchange resolves them.

Sync starts as **Not verified** after an upgrade until Codemem observes the direction. Older history can also be unknown, so Devices leaves its time and counters unavailable instead of treating them as zero. A successful exchange with one peer does not hide another peer that is unknown, stale, or needs attention. An unpaired device does not show zeroes as though it had synced. If the status refresh fails, Devices hides stale counts and disables manual sync until a successful refresh. Choose **Sync this device** from the paired device's action menu to run one pass for that device only; it does not sync every peer. The result reports partial or failed delivery, and **Advanced → Sync** still has detailed peer diagnostics.

| Sync check | Meaning | What to do |
| --- | --- | --- |
| OK | Codemem observed successful send and receive checks for the peer. | Open **Sync details** to review exact timestamps and queued work. |
| Not verified | Codemem has not observed that direction yet. | Wait for the next sync or run **Sync this device**. |
| Stale | The last observed check is older than the current freshness window. | Check that the device can connect, then retry sync. |
| Needs attention | A send or receive check reported a problem. | Open **Advanced → Sync** for the reason and retry after resolving it. |

When changes from a device wait for you to
[choose between copies of a memory](#choose-between-copies-of-a-memory), Devices shows **Sync: Waiting for
your choice** for that device and counts it under **Need attention**. Newer updates from it in the same
Space can wait too until you choose. When sync tries the waiting changes again by itself, or none of the
copies can be chosen, the device shows **Sync: Incomplete** and isn't counted there. If you forgot every
copy, there is nothing to choose: sync then lists the change as not applied, and newer updates arrive.

Devices and `codemem sync doctor` also say when a device's codemem version may be the reason. A device that answered with an earlier encrypted protocol needs an update. A device that has never connected directly over an encrypted connection only may need one, because it can also be off or unreachable. That second line appears only while sync with the device is failing or stale, including after its last sync through the relay has grown old.

Two devices can also reach each other and still exchange nothing, because they are set up differently:

- **Settings differ**: one of the two has `sync_exchange` turned off and the other one has it on. The message says which. Set `sync_exchange` to the same value in the configuration of both.
- **Coordinator differs**: one of the two knows the other from a coordinator group, but not the other way round. Check that both use the same coordinator URL and group.

`codemem status`, `codemem sync doctor`, `codemem sync peers` and `codemem sync once` say so too. Each device finds this out when it calls the other one, so one of them can show it before the other. The message goes away with its next sync that works. A device that can't reach the other one at all shows only that.

| Identity setup state | Meaning | What to do |
| --- | --- | --- |
| Configured | One active Identity binding is authoritative. | Nothing, unless you deliberately need to change the Identity. |
| Setup required | The local or paired device has no authoritative Identity. | Choose an existing active Identity, explicitly confirm the device, and review the change. |
| Pairing required | The device is visible through the coordinator but is not paired locally. | Pair it first, then return to Devices. Pairing does not choose an Identity. |
| Review required | Device or ownership evidence conflicts. | Open the device's menu in **Devices** and choose **Unpair device…** or **Remove device…**, then pair it again. Identity setup waits until the conflict is gone. |

For several setup-ready devices, select each device, choose an Identity for each one, and confirm each choice. Codemem does not assign an Identity from a suggestion in this flow. The review step lists every device and target Identity before the atomic commit. A prefilled local or suggested Identity is still unconfirmed until you select the confirmation checkbox.

Setting up or changing a device's Identity needs a device with a coordinator and its admin secret, like other access changes. On any other device, Devices shows these controls disabled and says why. Pairing, removing a device and sync work without a coordinator.

#### Confirm your devices and changed keys

codemem asks you two things about paired devices, in **Devices → Confirm devices**, in `codemem status`, and on the command line. It uses the answers to check who wrote the memories that this device receives. See [Who wrote a received memory](#who-wrote-a-received-memory).

- **Is this device yours?** codemem asks once for each device that is assigned to you, on each of your devices. An assignment can come from the coordinator or from an older version, so it doesn't count as your answer. If the device isn't yours, don't confirm it, and change its Identity.
- **Does the new key belong to the same device?** codemem asks when a paired device has another key than before. That happens after codemem was set up again on it, but also when another device took its place. Ask the person who uses it before you approve. Pairing it again doesn't approve the key.

You can also confirm a paired device that has no assignment here, such as your second computer when you don't have the coordinator's admin secret. Devices lists these closed under **Other paired devices**, `codemem sync peers confirm` lists them apart, and `codemem status` doesn't count them. A teammate's device can be in that list too, because nothing on your device shows whose it is. Confirm only a device that you use yourself, after you compare its fingerprint, and answer on each of your devices. The answer assigns nothing and changes nobody's Project access. To take back a wrong answer, unpair the device. That doesn't undo what it already changed. A device whose pairing names somebody else isn't listed.

When you assign a device to somebody else in **Devices**, memories from it that named another person, or nobody, no longer count as yours on this device.

```fish
codemem sync peers confirm
codemem sync peers confirm <device>
codemem sync peers approve-key
codemem sync peers approve-key <device>
```

Without a device, each command lists what is open. With one, it shows the fingerprints and asks. To compare a fingerprint, run `codemem sync pair --payload-only` on the other device, which prints its own. To answer from a script, list the questions with `--json`, then pass the fingerprint you checked with `--key` and the question's `revision` with `--revision`. If the key, the name, the pairing or the assignment changed after you saw the question, nothing is stored.

In the Viewer, you can only answer on the machine it runs on. A Viewer that listens on the network refuses answers, also with `CODEMEM_VIEWER_ALLOW_NETWORK_ADMIN=1`.

A confirmation ends when the device is unpaired, gets another key, or is assigned again. codemem then asks again, unless the device now belongs to somebody else.

#### Who wrote a received memory

When a change with a memory's text arrives, codemem checks that the sending device may bring it:

- The device that created a memory can send it.
- A device that you confirmed as yours can also send memories that you wrote on this device or on your other confirmed devices.
- A memory from a codemem version before 0.46 doesn't name the device that created it. Once it is stored here, a change to its text is accepted only from the device recorded for it, and not at all if none is recorded.
- No text is accepted from a device whose changed key you haven't approved.

A change that fails the check isn't applied. `codemem sync unapplied` lists it. When you confirm a device or approve its key, the next sync reads refused changes from it again and applies the ones that now pass.

For a memory from another device, the Feed shows what this device knows about its author:

| Feed | `author_check` | Meaning |
| --- | --- | --- |
| The person's name, or **You** | `confirmed` | The check passed, and you confirmed whose device it is. |
| **From device Laptop, not verified** | `unconfirmed` | The check passed, but nobody here confirmed whose device it is. |
| **Author not checked** | `unchecked` | The memory arrived before this check, or changed on this device since. |

MCP answers that return a memory's fields and `codemem memory show <id> --json` add the same `author_check` value. They give a person's name and ID only when it is `confirmed`. Compact and index answers carry neither. A teammate's memories show their name once you assign their device to them in **Devices**. That needs the coordinator's admin secret.

Changing a configured device's Identity is a separate rebind flow. It shows both the previous and target Identities and requires another reviewed confirmation. If device evidence changes after preview, refresh Devices and review the current information before retrying.

The **Sharing** tab shows an attention notice while device setup, pairing, repair, or coordinator enrollment reconciliation remains. **Review Devices** focuses the authoritative ownership workflow. Devices and Sharing show only a safe affected-enrollment count. Identity setup records ownership only: it does not grant Projects, add Team membership, change recipient policy, or enable sync access. When no policy Teams exist, Sharing opens the Identities view rather than implying that coordinator groups are Teams.

Devices shows **Complete coordinator setup** when the coordinator URL or the group is missing. Set both in **Settings**, then refresh Devices. A device without the admin secret needs no further setup. Only a device that has the secret can set up or change device Identities. Finishing Team setup from Sharing also needs coordinator admin access. Without it, Sharing won't find new Teams to set up, but setups you already started stay visible. Current Teams and memberships remain available and unchanged. An actual coordinator outage in Devices shows **Coordinator unreachable** with **Retry**.

Already-paired devices that still need approval on this device remain visible when coordinator presence is stale. Wait for a fresh presence update before reviewing approval; stale rows do not offer an approval action.

**Availability** tells you whether the device can currently receive work. It does not change ownership or Project access:

| Status | Meaning | What to do |
| --- | --- | --- |
| Waiting for acceptance | The invite has not been accepted. | Copy the invite or cancel it. |
| Setting up project access / Starting first sync | Codemem is establishing trust, access, and initial replication. | Wait. |
| Waiting for device | The recipient device is offline. | Wait; sync continues when it reconnects. |
| Up to date | The selected projects are syncing. | Nothing. |
| Needs attention | A setup step reached a terminal failure. | Use **Retry setup**. |
| Paused | An invitation to specific Projects is open or didn't finish setup. In 0.52 this replaces every unfinished status above. | Nothing. See [Share exact Projects](#share-exact-projects). |

An offline device is a passive waiting state, not a failure or revocation. It keeps its current access and catches up after reconnecting. Retry only when codemem shows **Needs attention**; retry preserves completed setup work and resumes from the failed step.

Disabling a device enrollment for one coordinator group revokes future delivery only for Projects in that group. The global identity device remains active, stays in **Devices**, and can retain access granted through other groups. Use **Advanced → Coordinator Administration** only to review or re-enable that technical group enrollment. Re-enabling clears the disabled state; the next owner reconciliation pass then restores only the Projects currently authorized through the Identity's direct shares and Team policies for that group. Delivery resumes without a broader re-invite, and unrelated Projects remain absent. A separate global identity-device revocation removes the device from the active list; it is not restored through the group enrollment action. Neither revocation nor disabling can delete memories already copied to a recipient device.

Configured coordinator runtimes can expose operator-only global device revocation
through a JSON HTTP preview and digest-confirmed commit. This blocks the device ID
with any key and its canonical signing key with any device ID across the selected
database; it does not rewrite account links, browser sessions, grants, or stored data.
Peers that refresh from the coordinator then remove their pairings with the revoked
device, as described below. The coordinator-wide admin secret and a trusted configured
coordinator/database pair are required, not a browser owner or Team role. Default
`coordinator serve` does not activate this capability. The maintained
[`coordinator device revoke` CLI](#operator-device-revocation) uses saved operator
configuration to preview and explicitly confirm revocation. See the [activation contract](contracts/coordinator-device-revocations.md#optional-configured-operator-http-routes)
for runtime composition and request limits.

### What stops syncing when you remove a device

Each removal action reaches a different set of devices. Coordinator changes reach other devices when they next refresh coordinator permissions. A direct pairing exists on each device that made it, and only that device can remove it.

| Action | Where it applies | What stops | What keeps syncing |
| --- | --- | --- | --- |
| Remove a Team member or exclude a device from a Team | Every device that refreshes that Team's permissions | That Team's Projects, for the removed Identity or device | Access granted directly or through another Team |
| Disable or remove a coordinator group enrollment | The coordinator and every peer that refreshes that group | Projects shared through that group. Peers discovered only through the coordinator also drop the device after the refresh. | Other groups' Projects. Direct pairings stay connected, but they carry only memories of Sharing domains both devices still belong to. |
| Revoke a device globally (operator) | The whole coordinator database and every peer that refreshes from it | Coordinator discovery, enrollment, Project delivery, and every pairing with that device ID or key, including direct ones | Peers that don't use this coordinator, or haven't refreshed yet |
| Unpair from this device | Only the device you use | Every exchange between this device and that peer | Other devices' pairings with that peer. If both devices still share a coordinator-managed Project, the next refresh pairs them again. |

`codemem sync peers remove` and **Unpair device…** in the Devices menu only unpair the two devices, on every device, whether or not it holds the admin secret. They delete this device's pairing and sync progress. They do not end the peer's Identity binding or change which Projects it receives. With a coordinator, unpairing does not stop sync for good: if both devices share a Team Project, codemem can pair them again automatically, and a valid bootstrap grant pairs them again too. Use **Remove device…** to stop syncing with the device on all your devices. Without a coordinator, nothing pairs them again. Unpairing keeps the last verified key of the device, only so that **Remove device…** still works afterward, including without a coordinator. That key never authorizes sync.

Open a device's menu in **Devices** and choose **Remove device** to stop sharing with it. For a device enrolled with the coordinator, an administrator's Viewer removes the enrollment, and other devices stop syncing with it when they next check the coordinator. Each of those devices also stops accepting it for every shared Project until a later coordinator permission refresh shows that the coordinator grants it access again. A fresh invitation can bring back an eligible device. The confirmation tells you whether the device can rejoin. If no coordinator is configured or the coordinator confirms that a directly paired device has no enrollment, the Viewer can remove it from this device only. Other devices keep syncing with that peer until you remove it on each of them. If a configured coordinator cannot answer the Viewer, Remove leaves the pairing in place.

Remove reads a preview before opening confirmation. If that read fails, the Viewer shows a warning and sends no removal request. Installing a newer codemem client does not upgrade a self-hosted coordinator. The administrator must update the coordinator and apply its pending migrations separately.

When the coordinator lists a team device that this device has not paired with, or that needs this device's approval, **Devices** shows it under **Devices waiting for review**. Choose **Pair with this device** (or **Approve on this device** when the other device already approved this one), then name it. An approval you already sent shows **Approval sent** and needs no second approval. A saved pairing whose fingerprint differs from the one the team lists shows **Unpair device…**. Unpairing stops this device from syncing with that device and changes nothing on the coordinator or on your other devices, so pair it again afterward. **Advanced → Sync** no longer lists these devices.

When a device asks to join one of this coordinator's groups, **Devices** shows it under **Join requests** with **Approve** and **Deny**. **Device details** lists its device ID and fingerprint, so you can check that it is the device you expect. Only a Viewer that holds the coordinator admin secret lists or reviews join requests, so other Viewers show no **Join requests** section. Devices reads the requests when you open it and after each approval or denial. Choose **Refresh join requests** to check for new ones. Approval enrolls the device for discovery and pairing. It does not share Projects. **Coordinator administration** under **Advanced** no longer lists join requests.

Relay health probes are coordinator services and need neither manual pairing nor an Identity. The Viewer recognizes them from the coordinator's service metadata, on devices with and without the admin secret, including when automatic discovery has already added a peer record. They aren't counted in the device total or the availability counts. To see them, open **Coordinator services** at the bottom of **Devices**. It lists each probe by name and shows that the coordinator runs it. Explicit manual pairing, Identity assignments, and conflicting keys still require review. If an unpaired probe instead appears as **Pairing required**, ask the coordinator administrator to check its version and service metadata rather than pairing the probe.

Choose **Block device permanently** for a lost or compromised device. The Viewer checks that the coordinator supports the full Block flow before it removes anything. A permanent block covers the device ID and key, and a fresh invitation cannot bring that device back. If Remove succeeded but Block was refused, use **Block device permanently** on its entry under **Removed devices**. If the Viewer could not confirm the outcome, refresh Devices before retrying. Coordinator-wide Remove and Block require the coordinator admin secret on this Viewer. Neither action erases memories already copied to a device.

A device that came back through Google sign-in shows **Rejoined by Google sign-in** with the time, next to its name or setup card in **Devices**. The notice is information only. It changes no access, and Remove and Block stay as they are. Choose **Dismiss** to hide it on this device. The Viewer remembers the dismissal for that exact device and rejoin time, so a later rejoin of the same device shows the notice again.

Devices gets this notice from the coordinator's device list or from signed peer discovery when it can verify that the current enrollment matches the locally pinned key. The notice applies to the current enrollment.

Devices linked to the same coordinator Identity can also see rejoin events they missed while offline. Devices remembers the last event it showed and resumes from there on the next refresh.

### When a group refuses this device

`codemem status` and `codemem sync doctor` can say that the coordinator disabled this device in a group, removed it from the group or blocked it there. While they do:

- Memories that this device received from other devices in the group's Spaces are hidden. They are still stored, and nothing is deleted. `codemem sync doctor` counts them for each Space.
- Memories that you saved on this device stay readable, unless another device changed them later. You can't edit them, but you can still forget them if codemem recorded that they were created here. It didn't for some memories from older versions and for imported ones. The deletion reaches the other devices when this device can sync that Space with them.
- `codemem memory forget <id>` also forgets a memory that you saved here and that another device changed later, although this device doesn't show it any more.
- New memories that would go to one of the group's Spaces are saved in Local only. If another group records the same Project, they don't go to that group's Space either. They don't move by themselves when the group accepts this device again. A later change of the Project's Space can move them there.
- A session in which a hidden memory was used waits before extraction, so its text isn't sent to the observer model. `codemem status` counts those sessions for each Space.

To get access back, ask the person who manages the group. When the group accepts this device again, the device notices it the next time it refreshes its access, and shows the memories once the coordinator has confirmed all of them in one answer. That refresh runs with each pass of the sync daemon. `codemem status` then says so until this device has synced with a paired device, because changes and deletions that others made meanwhile can be missing until then.

The memories stay hidden, and `codemem status` says that the group answers again, while the coordinator can't give that one answer. This happens when the coordinator runs an older version, or when this device shares more than 500 devices or Spaces in the group.

A device can only notice a refusal while it reaches the coordinator, at an address that starts with `https://`. Until then it keeps showing the group's memories. `codemem sync doctor` reports an address without `https://`.

A refusal only covers memories that this device recorded under the coordinator address in its settings. If you change that address and the group refuses this device before a refresh has worked with the new one, memories received under the old address stay visible until a refresh works. `codemem status` and `codemem sync doctor` list their Spaces as still shown.

If you take the group out of this device's settings instead, its memories stay hidden, and new memories can go to the Space that another group records for the same Project.

## Advanced operator and compatibility guidance

**Sharing is the primary supported Team experience.** Use **Sharing → Teams** for Team membership, Team names, Identity relationships, and inherited Project access. Use **Projects** to choose exact Project recipients.

**Advanced** is technical administration for compatibility, recovery, diagnostics, and self-hosted coordination. Its coordinator groups and Spaces are discovery and transport boundaries, not policy Teams. Creating, renaming, archiving, or restoring a coordinator group does not safely create, rename, archive, or change access for a Team in Sharing. Archiving a coordinator group stops its coordinator presence, peer discovery, Space grants, legacy invites, and joins, and removes that group from this device's local coordinator configuration. Restoring the remote group does not re-add that local configuration; configure this device separately before expecting presence or discovery here. Policy Team membership and Project access in Sharing remain separate and unchanged.

Use this section for same-person devices, existing integrations, diagnostics, or self-hosted coordination. These controls preserve internal compatibility and recovery capability; they are not required for the normal Projects → Sharing → Devices → Health workflow.

Legacy `#sync` and `#sync/diagnostics` viewer links remain valid Advanced routes. Saved Sync views and coordinator administration remain available through **Advanced**.

### Operator device revocation

Use `codemem coordinator device revoke <group> <device>` only as a coordinator-wide
operator. Group/Team authority, an actor hint, or a planted enrollment is not
permission to revoke globally. The group selects current enrollment evidence,
including disabled enrollment; it does not limit the effect to that group.

Save `sync_coordinator_url` and `sync_coordinator_admin_secret` in your private
operator configuration and select it with `--config`. This command reads saved
values only, not environment credential overrides, and accepts no credential
argument. Use an HTTPS origin without credentials, path, query or fragment;
HTTP is allowed only for literal `127.0.0.1` or `[::1]` origins.

```fish
codemem coordinator device revoke '<evidence-group>' '<device-id>' --config '<operator-config>' --json
codemem coordinator device revoke '<evidence-group>' '<device-id>' --config '<operator-config>'
```

The first call sends a read-only network preview and prints validated public
references. Noninteractive calls also preview only. A terminal call displays the
coordinator ID, evidence group, global device ID and canonical key ID, then asks
for confirmation with **No** selected. There is no `--yes`. Confirmation rereads
operator configuration and sends the exact preview digest once; changed, missing
or malformed configuration prevents the commit request. Requests never redirect
or retry automatically.

Confirmation revokes the device ID with **any key**, and the canonical key under
**any device ID**, throughout the selected coordinator database and all groups.
Another device continues only when **both** its device ID and canonical key differ.
Confirmed success writes one JSON line to stdout containing the validated committed
result: state, version, coordinator, scope, group/device/key IDs, and both retained
subject references (`subject_kind`, `subject_value`, `revocation_id`, `created_at`).
Prompts, warnings and progress remain on stderr. Retained text uses terminal-safe
JSON escapes; parsing restores the original values without timestamp normalization.
Overlapping revocations can retain different IDs and dates. Cancellation, rejection
and unknown outcomes emit no committed receipt.

This does not promise immediate offline enforcement, revoke independent manual or
direct-peer trust, erase remote copies, or rewrite account links, sessions, grants,
memberships or stored memories. Managed peers learn omissions after a successful
current authorization refresh.

Configured operator-context runtimes mount these endpoints with a server-trusted
coordinator ID and configured coordinator-wide admin credential. Legacy/unconfigured
Workers and default `coordinator serve` leave them unavailable; running this CLI
does not activate server routes. A stale/unavailable-target HTTP 409 rejects the
request and requires a new preview. After dispatch, malformed responses, missing
receipts, transport failures and unexpected statuses mean **outcome unknown**:
the write may have committed. Ask the operator to inspect both retained subjects;
do not assume rollback or retry automatically.

### Sync runtime

Wait until your coordinator supports the full sign-in rejoin flow before
running `codemem sync rejoin`. The command needs the status endpoint to verify
your browser confirmation before it can finish.

On a removed device with a coordinator account link, run `codemem sync rejoin`
in a terminal. Open the private link in a browser on that device, sign in with
the Google account linked to its Identity, and review the groups that still
qualify. Keep the link private.

After the coordinator confirms rejoin, the next signed coordinator check
refreshes this device’s sync status. The command leaves your memories and
sync settings in place. If Codemem cannot confirm the result, check sync
status before you start again.

- `codemem sync enable` generates keys and writes config.
- `codemem service start|stop|restart` manages the local service runtime.
- `codemem service status` and `codemem status` show the same local operational report.
- `codemem sync peers` shows peer health, including per-scope received and pending work.

Two devices that share through a coordinator sync each shared Space in both directions in one exchange, directly or through a [relay](relay.md). Devices that you paired without a coordinator sync directly, in the way described under [Manual pairing](#manual-pairing).

If the devices in your groups have to go back to the way they synced before 0.56, set `sync_exchange` to `false` in the codemem config file on each of them. The running service reads the setting before each sync, so you don't need to restart it. Use the same value on both devices of a pair: while they differ, nothing moves between them, and changes wait until they match. The setting is removed in a later release.

### Pruning sync history

Codemem keeps the history of changes that other devices read when they sync. Scheduled pruning is off by default. Setting `sync_retention_enabled` turns it on, with a default age limit of 30 days and a size limit of 512 MB per Space.

`codemem maintenance database prune-history` applies the same default limits once. **Pruning can remove deletions that devices which haven't synced recently still need.** Such a device can keep showing a memory you deleted or moved. Sync all your devices and check them before you prune.

Add `--dry-run` to see the plan without deleting anything. It counts the deletions, access cleanups and moves to another Space written by this device that are past the age limit. The size limit can remove newer ones too, and the plan doesn't count those.

### Manual pairing

Use manual pairing for same-person devices, existing integrations, or compatibility—not normal teammate sharing.

A pairing authenticates the two devices to each other. With a coordinator, it moves only memories of a Sharing domain both devices belong to, and those memberships come from the coordinator. Without a coordinator, a pairing completes and the devices can reach each other, but no memories move between them yet. Sync without a coordinator, described below, is not running yet: no sync pass starts it until a later release.

#### Sync without a coordinator

Once a release starts it, two of your devices that never used a coordinator will sync with each other after you pair them with `codemem sync pair`:

- You have to accept the pairing on each of the two devices with `codemem sync pair --accept` or `--accept-file`. Saving a pairing in **Devices** does not count, and neither does a pairing made by an earlier version, so accept those again. `codemem sync doctor` lists the pairings that wait. Until both devices have accepted, nothing moves in either direction.
- Each device sends only shared memories it wrote itself. It also syncs **Forget** for those memories. An earlier copy can stay readable if codemem can't verify which copy to remove. Private memories never leave their device.
- A memory you imported, or a copy made by ownership recovery, is not sent. If the other device already got that memory from this one, forgetting it here still syncs. codemem recognizes these from what the import or recovery saved with each memory, including imports by earlier versions. A memory added to the database some other way counts as one written on that device.
- They move only over the encrypted direct connection. Plain HTTP carries none of them.
- Both devices must have no coordinator configured. Joining a coordinator on either device ends this for that device's key permanently, which is why the join asks you to confirm.
- Project filters on the pairing still apply.
- The first exchange copies each device's current shared memories to the other, including ones written before this version. After that only changes move. A device that pruned sync history the other never received sends a fresh copy of its current state instead, and a copy that stops partway resumes where it stopped.
- A copy only adds and updates. It never deletes a memory the other device no longer has, and it never brings back a memory you forgot.

Restoring an older copy of a database can bring back a pairing, or Project filters, that you changed since then. codemem can't detect this. After a restore, check your pairings and their filters before you sync.

Teams, people and sharing a Project with someone else still need a coordinator.

1. In **Devices**, choose **Pair a device** and copy the displayed `codemem sync pair --payload-only` command.
2. On the device you want to connect, run `codemem sync enable` and `codemem service restart` before running the copied command. Both devices need sync enabled to exchange memories of the Sharing domains they share.
3. Copy the generated payload and paste it under **Accept a pairing payload** in **Devices**. Choose **Review pairing** to check the device ID, fingerprint, and addresses against the other device, then choose **Save pairing**. A Team invitation pasted here is not a pairing code. Accept it in **Sharing → Invitations**. Accept only a payload from a device you trust; acceptance trusts that device.
4. Repeat in the other direction: enable sync and restart this device, generate its payload, then accept that payload on the other device. Each device must accept the other's payload; one-way acceptance does not complete pairing.

For a CLI-only compatibility flow, generate a payload with `codemem sync pair` on one device and accept it with `codemem sync pair --accept '<payload>'` on the other. Repeat with the devices reversed.

Optional legacy filters can narrow an already-authorized peer's data; they cannot grant project access:

- `codemem sync pair --accept '<payload>' --include shared-repo-1,shared-repo-2`
- `codemem sync pair --accept '<payload>' --exclude private-repo`

Any device can change these filters so that a pairing receives less. A store that has never used a coordinator can also widen them. Once the store is managed, widening requires a configured coordinator and its admin secret, including with `--all` or `--default`. Clearing the coordinator URL stops coordinator sync and keeps this requirement. Use `codemem sync connect '' --db-path <path>` when disconnecting a store at a nondefault database path.

A peer that you stop sending a Project to keeps the memories it already has, and it doesn't get your later deletions of them.

Filter permissions use the runtime configuration that supplies the inherited filters. Choosing another `--config` file cannot grant permission to widen them. If that runtime configuration is damaged or unreadable, repair it before saving filters.

Removing a pairing retains its filter lists. Pairing that device again without supplying replacement filters restores those lists.
Replacement filters are checked against the retained lists, so pairing the device again cannot bypass the administrator requirement.

### Product terms and internal access boundaries

Normal sharing uses product terms:

- A **Team** organizes collaborating people and their devices. Team membership can supply inherited access only to Projects explicitly shared with that Team.
- A **Project** is the canonical repository selected for sharing. Linked worktrees are member paths of that Project, while unrelated repositories with similar names remain separate.
- A **Space** is a set of devices that receive the same Projects. A Project is in one Space, and moving it to another Space changes which devices receive it. See [When do I need a Space?](sharing-guide.md#when-do-i-need-a-space).
- Each device has its own Space for Projects not assigned to another Space. Its name says who receives it. Without a coordinator, it is **Paired devices**: devices paired with `codemem sync pair` receive its shared memories. Once a coordinator is configured, it is **This device only**, and its memories stay on this device.

With a coordinator, a new memory goes to a Space only when the coordinator has a Project record for it and the Project's name passes that record's check. `codemem sync doctor`, **Health** and the Project's row in **Projects** name a Project whose new memories stay on this device although a mapping here names a Space for it, or this device's earlier shared memories of it are in one. `codemem sync doctor` counts those memories for the last 30 days, and each place says what to do: an admin chooses the Project's Space, approves its Git remote or gives this device access, or you confirm a name taken from a folder with `CODEMEM_PROJECT`. A Project that was never shared, one whose record an admin removed, or one you keep in **This device only** isn't listed. The report only reads. It doesn't move or share anything.

Advanced screens and diagnostics may call a Space a **Sharing domain**, a coordinator group an administrative container, and the stored boundary a `scope_id`. Those internal terms explain enforcement; users do not need them to share a Project or add a device. Coordinator-group membership alone never grants Project access.

Project filters narrow an already-authorized peer; they never grant Project access.

Use separate Sharing domains for personal, work, client, and OSS data on the
same machine:

| Example project | Recommended Sharing domain | Why |
|---|---|---|
| `personal/finance` | Personal | Its shared memories should only sync to your own devices. |
| `work/acme-api` | Acme Work | Employer or team data should only sync to devices granted to that domain. |
| `oss/codemem` | OSS codemem | Public/open-source work can be shared with OSS peers without widening work access. |

Safe defaults:

- Unknown projects stay in the device's own Space (**Paired devices** or **This device only**).
- `Only me` excludes this copy from Project sharing. It does not recall earlier copies.
- Private memories stay on the device where you wrote them. No Sharing domain sends
  them to another device, including your own.
- A peer's project include/exclude list can remove memories from sync, but it
  cannot add memories from a Sharing domain the peer is not authorized for.
- Review broad mappings and basename collisions before you rely on them. **Project match
  source** in a Project's details shows what codemem matched, such as its remote or path.
- Codemem refuses to change the Space assigned to a Project's folders, because it can't
  confirm that the same devices would keep receiving the memories. This includes a first
  Space, keeping the Project local-only and removing the assignment. Confirming the request
  doesn't allow it. Existing assignments keep working.
- **Choose Space** is a separate control for coordinator admins. It changes the
  coordinator's record of a Project for the whole group, which can change who receives the
  Project's memories. It doesn't edit the Space assigned to a folder.
- Sharing a Project stops before granting access if its repository is already
  assigned to a different Space.

For a mixed personal/work laptop, check the existing assignments and access:

1. In **Projects**, check which Space each personal and work Project is in.
2. Under **Spaces** in **Sharing**, open each of those Spaces and check which devices
   receive it.
3. Confirm each peer card shows the expected authorized Sharing domains.
4. Use project include/exclude filters only to narrow what an already-authorized
   peer receives.

Do not treat coordinator-group membership as data access. A coordinator group can help discover and administer devices, but a device still needs Project access through a direct recipient or Team policy before it can receive those memories.

A Project in an older Space follows that Space's access rules until it moves into its own Project.
See [Move Spaces into Projects](#move-spaces-into-projects).

### Upgrade maintenance / Sharing-domain backfill

Schema version 21 adds a recipient-policy wake counter on startup. Policy edits made
while reconciliation is running remain due for a follow-up pass; existing databases
gain the column automatically.

When upgrading an existing database to 0.30, codemem may run a one-time
Sharing-domain backfill. This stamps historical memories and sync bookkeeping
rows with `scope_id` so future sync and retrieval can enforce the new hard
boundary.

The progress total can be larger than the visible memory count because it
includes both `memory_items` and historical `replication_ops`. Large databases
can be CPU-bound while this runs. That is expected upgrade work; successful
completion should make later startups quieter.

Inspect current and completed maintenance jobs with:

```fish
codemem maintenance status
```

### Review older shared memories after an upgrade

If the Viewer shows **Memories shared before Spaces**, choose **View memories** to search the listed projects and inspect samples. The review is read-only in 0.52. Even if you saved the original on this device, you can’t move these memories into a Space. Older records don’t reliably show which copies are originals or who should receive them.

**Close** leaves sharing and copies on other devices unchanged. Choose **Don’t show this again** to hide the notice when you open the Viewer. You can still find the review under **Advanced → Sync**. **Manage all projects** opens Projects.

### Same-person device recovery

- In **Advanced → Sync**, ownership summaries come from active `identity_devices` bindings. Use the device card's **Set up Identity in Devices** or **Review or rebind in Devices** action to confirm or change ownership.
- Older versions let you assign a person to a paired device, or mark it as your own, outside Devices. The first time codemem 0.50 runs its sync maintenance, it converts each of those assignments into an Identity binding when nothing contradicts it: the device has a pinned key, has no binding yet, names one active person, and the coordinator does not name someone else for it. This happens once per database, and only on a device that holds the coordinator admin secret and is set up for at least one coordinator group, because only that device can read what the coordinator records for each device in every group. On other devices, and on an install with no coordinator, nothing is converted. The older assignment still counts there, but only a device with the coordinator admin secret can change it. If the coordinator settings change while the conversion reads the coordinator, it writes nothing and tries again on a later run.
- An assignment that was not converted stays as the suggested Identity on that device in Devices. It is only a hint, and it does not become ownership until you review and confirm the binding there. After the conversion has run on a device, an unconverted assignment no longer makes a device one of your own there, and the older assignment can no longer be changed outside Devices.
- Identity setup preserves the distinction between ownership, provenance, pairing, and access. An Identity binding is not an access grant: sharing with a device still requires its membership in a Sharing domain. Private memories never sync, not even between your own devices.
- If a machine is replaced or re-paired, use `Claim old device as mine` to reconnect older synced history to your local actor.

### Advanced actor management

- The Sync panel now has an `Actors` section for creating and renaming non-local actors.
- The same section can merge a duplicate actor into another actor. This immediately moves assigned peers, device bindings, Team memberships, and direct or received Project access to the target Identity, while already-stamped historical memories keep their current provenance until a later follow-on flow changes them. Merging and removing people change who receives Projects, so they work only on a device that holds the coordinator admin secret, here as in Sharing. That includes merging duplicate people on a device with no coordinator configured.
- Historical actor records and `sync_peers.actor_id` remain available to explain provenance and supply setup suggestions. After the one-time conversion described under Same-person device recovery, they do not establish device ownership.
- Create or rename an actor label here when maintaining legacy provenance, then complete any device ownership choice in Devices. Creating and renaming work only on a device that holds the coordinator admin secret. On other devices, including an install with no coordinator, the section lists people without these controls and says why.
- Non-local peers receive memories only after Sharing-domain authorization succeeds. Their include/exclude filters can narrow that set, but cannot grant access.
- Choose `Only me` to stop sharing this copy with other people.
- The Sync panel also shows a teammate review card with per-peer counts for memories that will share by default versus memories marked `Only me`, plus a one-click jump into `My memories` in the Feed for review.

### Compatibility, Spaces, grants, and reassignment

Legacy pairing and coordinator invitations remain supported, but do not grant selected-project access by themselves. Manual Space grants are Advanced administration.

When selected history may already have replicated, all participating owner devices must support `reassign_scope` before codemem moves it into a project-specific boundary. If any required device lacks support, setup fails closed before partial migration; update that device, then use **Retry setup**. Technical capability details and IDs are available only in diagnostics.

### One-off sync

- `codemem sync once` syncs all peers once.
- `codemem sync once --peer <name-or-device-id>` syncs one peer.

If a pass with one peer fails, `codemem sync once` and background sync go on to the next peer. `codemem sync once` names each peer that failed and exits with status 1. If this device's store can't be used, it stops and says why.

After a coordinator removes this device from sharing, sync no longer contacts the peers that coordinator provided. `codemem sync once` and **Sync now** in the Viewer report `this device was removed from sharing` for them. Devices you paired yourself still sync. If the coordinator lets this device back in, the next manual or background sync picks that up.

### Changes waiting in a Space

This device sends no new memories or changes in a Space while one of these applies:

| Reason | What to do |
|---|---|
| A coordinator manages the Space, and this device's settings name none | Add the coordinator URL and group to the codemem config file. |
| The coordinator URL or group is missing, or the URL can't be used | Correct them in the config file. |
| codemem can't read its config file | Check that it is valid JSON and that your user can read it. |
| This version of codemem doesn't know how the Space is managed | Update codemem on this device. |
| A move that started in codemem 0.51 isn't finished | Run `codemem sync once`, or wait for the next background sync. |

`codemem sync once`, `codemem sync doctor` and **Devices** in the Viewer give the reason and how many Spaces wait. Nothing is lost: once the reason is gone, the next sync sends what waited.

Deletions still go out while content waits, with four exceptions. They arrive after the reason is gone:

- A device that is far behind gets a complete copy of the Space instead of single changes. That copy waits as a whole, with the deletions that only it carries.
- A device that can't read its config file applies no complete copy of a Space. A device that doesn't know how a Space is managed applies nothing that arrives for it.
- During a move from 0.51, deletions in the Space wait too.
- A deletion with many waiting changes in front of it can take more than one sync. The next sync goes on where the last one stopped, also after the service restarts.

If `codemem sync once` says that a peer's sync is "not finished, some changes are still being held back", that peer or this device still has changes waiting. It is not an error. The message goes away with the first complete sync.

The coordinator settings can also come from the environment. A command in your shell doesn't see variables that only the background service has. If `codemem sync once` says that no coordinator is configured while background sync works, set `CODEMEM_SYNC_COORDINATOR_URL` and `CODEMEM_SYNC_COORDINATOR_GROUP` for the command too.

Sync between devices that you paired without a coordinator is not affected.

### Reading a Space from its start again

Sometimes a device has to read a Space from its start again, for example because a Project moved away and came back. The first time happens right away. If it has to happen again within two days, the device waits until an hour after the last time, then 2, 4, 8 or 16 hours, and at most a day. Changes in that Space from the other device arrive after the wait.

What you ask for yourself doesn't wait, such as resuming a Project, answering a question about a device, or running `codemem sync bootstrap <peer-device-id>`. A device still lets another device start a Space over at most four times a day.

### Autostart

- codemem does not ship a `sync install` helper in the TS CLI.
- Use an OS service manager to run `codemem service start --foreground` at login/boot.
- Follow the [autostart template guide](autostart/README.md) to customize executable paths, runtime environment, and logs before installing an OS service.

### Diagnostics

- `codemem sync peers` shows peer health, including per-scope received and pending work.
- `codemem sync attempts` shows recent sync attempt history per peer.
- `codemem sync doctor` shows detailed sync configuration and reachability diagnostics.
  It names each coordinator group that refuses this device.
  It also names each configured group whose member list couldn't be refreshed, with the time it last worked and what to do. Until a refresh works, this device keeps the old list and doesn't learn of new members.
  It also counts the stored memories that this device doesn't show, by Space, with the reason.
  The lines that start with `Not extracted` count the sessions that wait for access to a Space.
  It also says which changes from paired devices weren't applied on this device.
  It also says when new memories wait to be sent, and why. See
  [Changes waiting in a Space](#changes-waiting-in-a-space).
- `codemem sync unapplied` lists those changes. A change isn't applied when this device can't tell
  which stored copy it's for, for example because it has two copies of the same memory, or
  because its copy is in a Space that a move doesn't name. Such a move goes through once the same
  device sends a newer version of the memory. If this device has two copies, you can
  [choose the one to use](#choose-between-copies-of-a-memory), and sync then tries the change again.
  Other changes don't arrive by themselves. If a change stays on the list, you can mark it as seen.
  - A deletion that wasn't applied is counted apart from other changes. The memory can still be on
    this device.
  - A change also isn't applied when this device can't check
    [who wrote the memory](#who-wrote-a-received-memory). The device that wrote it can usually still
    send it.
  - `codemem status`, `sync doctor`, `sync peers` and the Viewer's device list say how many there
    are for each device and Space, and since when. Such a device is shown as incomplete.
  - `codemem sync unapplied --dismiss <id>` marks a change as seen. `--dismiss-unlisted <device>`
    does the same for a device's changes that aren't listed. This ends the warning. It doesn't
    apply the change, and the device still says that changes were never applied.
  - Changes in Spaces that you can't see now are one number, without devices, names or times.
    No device is shown as incomplete because of them, but `codemem status` and `sync doctor`
    still report sync as incomplete.
  - The list starts when you upgrade. A version of a memory that wasn't applied leaves the list
    once the same device brings the memory into that Space, at that version or a later one. It also
    leaves the list once a deletion by the memory's author was applied, unless the version couldn't
    be read or failed the check. Other entries, such as a move out of a Space, stay listed even if a
    later change succeeds.
  - A memory that failed the check has one open entry in a Space for each device that sent it and
    each device that wrote a version of it, at the latest version. An entry also ends when another
    device brings that version, or a later one by the same writer, into that Space. There can be more
    than one entry when a version came with different times, when an earlier release listed it, or
    when you marked an older entry as seen.
  - A version that only repeats what is stored here isn't listed. That includes one that comes
    without a Project, and a deletion of a memory that is already deleted here, when this device has
    that version or a deletion at least as new. The sync daemon also ends such entries that are
    listed already.
- `codemem sync duplicates` lists the memories this device stores more than once in one scope,
  with the row ID of each copy. Sync sends and serves none of their copies. A version
  from another device that is newer than all of them can replace them with one copy. Otherwise remove
  all but one copy, and sync uses the one that is left again.
- `codemem sync duplicates --all-spaces` lists the memories you can read here that are stored more
  than once in any Spaces. For each copy it shows the row ID, the title, the Space, whether the copy
  is in use, forgotten, Only me, left behind by a move or not shown on this device, and whether this
  device wrote it. To use only one of them, see
  [Choose between copies of a memory](#choose-between-copies-of-a-memory).
- `codemem sync bootstrap <peer-device-id>` copies that device's memories again and merges them with
  yours. For a device in one of your coordinator groups, this device reads every shared Space from its
  start. A newer version or deletion from that device applies. Nothing is removed only because the
  device doesn't have it, and a memory you hid stays hidden. A memory with the same version on both
  devices is not overwritten, so the command doesn't repair a damaged copy. It says when some changes
  are still being held back. If it says that not everything arrived, background sync continues the
  copy from where it stopped, and `codemem sync once --peer <peer-device-id>` does so right away.
  Running `bootstrap` again starts over. A large copy takes several minutes, because the other
  device limits how many requests one device can make in a minute and `bootstrap` waits for it.
- `codemem sync relay-keys` lists the relay service key pinned for each coordinator group. When a
  coordinator advertises a different key, relay pauses for that group and sync stays direct until
  you check the new key with the coordinator operator and run
  `codemem sync approve-relay-key <group> --key <candidate>`. Set `sync_relay_enabled` to `false`
   to turn relay off on a device, then run `codemem service restart`. The service reads the setting only at
  startup. [Relay](relay.md) explains relay status lines and failure codes.
- A restored peer requires its SQLite database and original signing key together.
  If no matching key exists in `device.key` or the configured platform keychain,
  sync fails closed with a `device_identity_*` diagnostic instead of silently
  replacing the enrolled key.
- The daemon records an `identity_error` state and retries without blocking local
  memory capture. Restore the original key, then restart the service if mDNS
  advertisement also needs to be re-established.
- See [Anchor-peer deployment](anchor-peer-deployment.md#storage-and-backups) for
  the complete backup and restore contract.

### Choose between copies of a memory

A device can end up with more than one copy of the same memory, for example in two Spaces. When the
person who wrote it changes or deletes it, codemem may not be able to tell which copy is meant. You can
choose the copy that this device uses, in the Viewer or with a command.

In the Viewer, select **Choose a copy…** in one of these places:

- In the Feed, in the menu of a memory. It is there only when this device has another copy that you
  can use.
- In Devices, below the device whose changes wait for your choice or weren't applied because of the
  copies. If more than ten memories need a choice, the next ones appear after you choose.

Sometimes a change first has to wait until this device knows its access to a Space again, for example
because the coordinator couldn't be reached. Until then, neither place offers the choice, and Devices
only counts the change.

The dialog shows every copy you can read here, with its Space. If the copies differ, it shows them in
full before you can confirm. If a copy changes in the meantime, nothing is stored and the dialog loads
the copies again. After you choose, you can take the choice back in the same dialog. Later, use
**Show again** under **Copies not used on this device** in Devices.

This works only in a Viewer that other computers can't reach. In any other Viewer, Devices names the
command instead, and the Feed doesn't offer the choice.

With the command:

1. Run `codemem sync duplicates --all-spaces` to see the copies and their IDs.
2. Run `codemem sync duplicates use <id>` with the copy you want to use. The command shows every copy
   and asks you to confirm. If the copies differ, it shows them in full and asks again. It needs a
   terminal, so a script can't choose for you.

After either way, this device shows only that copy. The others don't appear in lists, search or the
context that your agent gets. They stay stored and keep syncing, and other devices aren't affected. When
the author changes the memory, the new text goes to the copy in the same Space. If several are there, it
goes to the one you use. When the author deletes the memory, every shared copy in that Space is removed,
also one you don't use. The next sync tries the changes again that `codemem sync unapplied` listed
because of the two copies. If one of them is a deletion, it can remove the memory from this device. Some
changes can stay on that list, for example one that names a Space without a copy, one for a memory that
you forgot in every Space, or a deletion for a memory whose Project moved.

You can't stop using a copy that was written on this device.

- `codemem sync duplicates --set-aside` lists the copies you don't use, also when no other copy of the
  memory is left. `codemem sync doctor` says how many there are, and whether one has a newer text than
  the copy in use.
- `codemem sync duplicates show <id>` shows such a copy again, as it is stored now. If the author
  deleted it in the meantime, it stays deleted.

### Service commands

- `codemem service start|stop|restart` manages the local service runtime.
- `codemem service status` returns the same local operational report as `codemem status`.
- Existing `codemem serve` invocations remain supported for compatibility. Bare `codemem serve` runs the local service in the foreground.

### Coordinator-backed discovery

- Use coordinator-backed discovery when peers are reachable but their addresses change frequently or mDNS does not work across network boundaries such as VPNs.
- Set `sync_coordinator_url` and `sync_coordinator_group` to enable it.
- The Settings UI exposes coordinator URL, group, timeout, and presence TTL fields under Device Sync.
- Use **Share** in Projects for normal teammate sharing, and a Project's Space to choose which of your devices receive it. Grants, addresses, fingerprints, filters, epochs, and cursors are operator and compatibility details. Device Sync is for runtime configuration.
- The coordinator is self-hosted/operator-run and only helps peers discover fresh addresses; direct peer-to-peer sync remains the data path.
- See [docs/coordinator-discovery.md](coordinator-discovery.md) for setup, config, and current limitations.
- See [docs/anchor-peer-deployment.md](anchor-peer-deployment.md) if you want an always-on peer as a sync backstop for personal or team Sharing domains.
- Do **not** expose the viewer itself just because the coordinator or sync protocol needs cross-network reachability; those are separate surfaces.

### First-owner bootstrap before Teams

Link an existing device's account, then enroll a second device with its own key under the same Identity. This operator-assisted bootstrap works before any Team exists. It creates no Team or Project access and does not change memory sharing.

Choose the coordinator deployment before starting:

- `group-create` and `enroll-device` write only the built-in coordinator's **local SQLite** database selected by `--db-path`. They do not create groups or devices in a remote Worker.
- A Cloudflare Worker needs its first group and enrolled device created in its D1 database by its operator. Follow the [Worker first-device prerequisite](cloudflare-coordinator-deployment.md#7-enroll-the-first-device); there is no maintained remote CLI command or zero-seed Worker flow.

Part A reviews and links the already-enrolled profile. Part B enrolls a separate profile with a fresh key. Ordinary `device_claim` supports Google account linking for an active eligible device, but that link cannot enroll another profile until a reviewed authority upgrade is available.

#### Optional coordinator account linking

##### Reviewed account qualification

`codemem coordinator owner qualify <attestation-id>` previews a separate permission:
“Allow this linked account to enroll new devices under this Identity.” Its server
API is mounted only on the configured Worker with browser authentication and
owner enrollment enabled, the selected D1 binding, and complete current schemas
(including explicit migrations 0035 and 0036). Default/unconfigured Workers and
local coordinator serving cannot issue qualifications. The command never installs
schemas, configures Google, or deploys the Worker.

The command uses the saved coordinator URL and existing private admin credential
(`--config` can select the saved configuration). It accepts only the exact
`controller-v1:` reference from a real operator device-owner review, not an
Identity, email, link or key nomination. Independently verify that review.

The command first requests a network preview. `--json` and noninteractive runs stop after this read-only preview;
interactive confirmation defaults to **No** and submits the exact server digest.
Changed or revoked evidence denies confirmation without automatic retry; an unknown
write outcome does not mean rollback. A transport-group grant remains a separate
operator decision. Qualification does not create a Team, change Project access,
or rewrite the original device claim. Bare, unqualified device claims remain
denied for account-mode device enrollment.

The owner consumer accepts issued, nonrevoked qualified links with complete
schemas and an independently eligible transport-group grant. Bare claims remain
denied, and other privileged consumers do not gain this exception. This source
stack does not configure or deploy a live service or verify the live two-device
journey.

##### A. Review, grant, and link the existing enrolled profile

Run these commands on the existing device. The review reads its actual current Identity and device binding; it has no Identity argument and cannot nominate another user. It does not adopt old keys or create a new Identity.

For a separate operator review, preview the existing device owner. The group name is the coordinator administrative group, not a Team permission or an access grant:

```fish
codemem coordinator owner review team-alpha --coordinator "https://coord.example.com" --config '<A-config>' --db-path '<A.sqlite>' --json
```

The preview reads the existing local device database and current Identity, then asks the coordinator to preview the review. It does not run database maintenance, change configuration or credentials, rotate keys, adopt an Identity, move memories, or change ownership or grants. It uses the configured coordinator-admin credential; do not put that credential in the command or output.

Without `--json`, the interactive prompt defaults to **No**. Only an operator confirmation writes a coordinator controller review; it does not write an actor, grant, or Identity/device ownership record. Noninteractive and JSON calls remain preview-only.

Before confirmation, the command displays the relevant retained Team history, including historical Identity assignments. JSON previews preserve that history in `legacy_history`. These records are evidence to inspect, not permission to change Team or Project access; confirmation does not rewrite them.

If the coordinator omits history or returns invalid history, update it before reviewing. If the terminal output cannot show all history, the command refuses confirmation; use `--json` to inspect the complete preview. Changed evidence requires a fresh review and explicit confirmation, never an automatic retry.

To confirm the review, run the same command in a terminal without `--json`:

```fish
codemem coordinator owner review team-alpha --coordinator "https://coord.example.com" --config '<A-config>' --db-path '<A.sqlite>'
```

After confirmation, the command displays the coordinator's stored **Controller attestation reference** (`controller-v1:` followed by 64 lowercase hexadecimal characters). Keep that noncredential reference with the reviewed coordinator and group for a separate, explicit operator-issued transport group grant. It is not an admin credential, invitation, review receipt ID, or proof of Team/Project access. A successful retry returns the same stored reference; previews do not return one.

The review command does not issue a transport group grant. To preview that separate operator action, use the stored reference with the maintained command (replace the example reference with the one returned by your review):

```fish
codemem coordinator group grant-identity 'controller-v1:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef' --config '<operator-config>' --json
```

Run the same command in a terminal without `--json` to confirm; the prompt defaults to **No**. JSON and noninteractive invocations only show a local request preview, make no network request, and do not check server eligibility. There is no `--yes` shortcut. Cancellation sends no request.

The command reads the existing coordinator URL and admin credential from the selected configuration and shared runtime overrides. Use `--config` to select the existing operator configuration; there is no URL, credential, Identity, or group argument. The URL must be an HTTPS origin without embedded credentials, path, query, or fragment (literal loopback HTTP is allowed for local testing). Only the validated origin is displayed, never the admin credential. `--db-path` and its legacy `--db` alias are accepted for consistency but do not open a database.

After confirmation, the command sends exactly `{ "attestation_id": "..." }` to `POST /v1/admin/identity-group-grants`, using the existing admin header and refusing redirects. The coordinator derives the Identity and transport group from the actual stored review and rechecks current authority. Success requires a validated active controller-attestation grant with a coordinator ID, Identity ID, group ID, receipt reference, revision, and timestamp. Both newly created and already-existing grants are reported.

This is an explicit **transport enrollment grant**, not Team/Project access. It does not run Google sign-in, alter the local profile, move memories, enroll a device, or complete first-owner bootstrap by itself. Do not put credentials in commands, edit the database, or derive a reference yourself to bypass missing operator setup. If current review authority is unavailable, ask the operator to check enrollment, revocation, and group status. Network or invalid-response failures may leave the outcome unknown; check coordinator state before retrying.

Ambiguous ownership stops the review. If ownership records disappear or change during the prompt, the command stops and requires a fresh preview; it never migrates legacy records automatically.

After the grant succeeds, use the maintained link command on that same device. It resolves the current configuration or environment Identity and readiness automatically; it does not accept an Identity to nominate. Choose the intended Google account in its browser:

```fish
codemem coordinator account link team-alpha --coordinator "https://coord.example.com" --config '<A-config>' --db-path '<A.sqlite>'
```

Add `--config` or `--db-path` only to select the intended existing configuration or database. Keep `CODEMEM_KEYS_DIR` unchanged when selecting existing device keys. The command also honors `CODEMEM_SYNC_COORDINATOR_URL`.

If linking returns `auth_link_review_required`, check the current Identity and coordinator status again. If it still cannot link, ask the coordinator operator; do not run an administrator command or use administrator credentials as a client workaround.

If review conflicts, is revoked, or stops, contact the coordinator operator. A
rejected link does not replace an existing link; do not create another Identity,
key, or credential to work around it.

An account-link conflict can involve either the Google account or the coordinator
Identity, including a revoked binding. If this account already belongs to the
intended Identity, sign in at the configured coordinator's `/auth/sign-in`;
otherwise ask the operator. These commands cannot replace or remove account links.

See [Coordinator-backed discovery](coordinator-discovery.md#optional-account-linking) for the link-session limits and privacy rules.

#### Optional coordinator owner enrollment

##### B. Enroll a separate fresh-key profile

Part B is not the Part A profile: do not run `owner enroll` against Part A's already-enrolled key, and do not copy that key. Prepare a separate profile with its own new key, configuration, database, and state directory. Use the same Google account linked in Part A. `codemem coordinator owner enroll` does not manually adopt an Identity or an old key, create Team or Project grants, merge Identities, populate existing Identity devices or access authorities, or transfer legacy ownership. It does not configure Google or deploy a coordinator; follow [Cloudflare coordinator deployment](cloudflare-coordinator-deployment.md) for operator setup.

This enrollment flow currently requires POSIX private-file checks. Windows enrollment stops before changing the profile because Windows ACL verification is not implemented; do not copy signing keys to work around this limitation.

Before preparing, stop this profile's capture plugin, viewer, and sync daemon. Keep them stopped until the command reports `Verified coordinator Identity`:

```fish
codemem coordinator owner enroll team-alpha --prepare --coordinator "https://coord.example.com" --config '<B-config>' --db-path '<B.sqlite>' --keys-dir '<B-keys-dir>' --state-dir '<B-state-dir>'
```

The review reports the current Identity, device, key, and memory-author counts. Existing keys, history, and authorship remain unchanged. It does not create Team or Project grants, merge Identities, populate existing Identity devices or access authorities, or transfer legacy ownership. Bootstrap state is populated only after immutable creation proof. Conflicts, legacy enrollment, and already-enrolled keys stop the review; ask the coordinator operator to resolve them.

Preparation writes a private `capability-request.json`. Reuse the same coordinator, configuration, database, key, and state-directory selections on resume. If multiple databases share a directory, give each profile a distinct `--state-dir`; the default state directory is shared by colocated databases.

Operator admission submits that unchanged file through the operator's private process. Never paste the file contents or a capability into chat or a URL. All resume operations require an interactive terminal, including retained-final and config-only retries; `--json` is supported for preparation, not resume.

```fish
codemem coordinator owner enroll team-alpha --resume --review-digest '<review-digest>' --capability '<operator-provided-capability>' --coordinator "https://coord.example.com" --config '<B-config>' --db-path '<B.sqlite>' --keys-dir '<B-keys-dir>' --state-dir '<B-state-dir>'
```

If an ambiguous failure occurs after a final request is retained, retry that exact request unchanged. If a start succeeded but no final request was saved, keep the old state and prepare a new attempt in a new `--state-dir`; do not delete or replace the prior state.

#### Explicit account admission

Operator admission remains the default. Account admission requires a Worker that serves authenticated `/auth/owner/admit`, an active review-backed account link, an eligible existing Identity group grant, and a verified management session from `/auth/sign-in`. Resume the same prepared review with account admission instead:

```fish
codemem coordinator owner enroll team-alpha --resume --account-admission --review-digest '<review-digest>' --coordinator "https://coord.example.com" --config '<B-config>' --db-path '<B.sqlite>' --keys-dir '<B-keys-dir>' --state-dir '<B-state-dir>'
```

`--account-admission` is resume-only and cannot be combined with `--capability`. It skips the initial operator start request. The client first binds its retained literal-loopback receiver and saves the start marker, then displays a fixed HTTPS link with no private handoff or secrets in its query. Open the link while signed in to the management account, upload the unchanged private `capability-request.json` from the displayed path, and compare its device and fingerprint with the local output. The fixed admission URL does not carry private handoff material; the OIDC callback follows its configured protocol. Keep the command running and capture stopped until `Verified coordinator Identity` appears; browser confirmation alone is incomplete.

If the management account is unknown, denied, expired, or no longer linked, stop. Do not substitute another account, create an Identity, change keys, or try to turn an ordinary `device_claim` into authority. This mode creates neither grants nor device-claim authority, and the flag does not deploy or enable the server page.

Preparation and `--json` behavior are unchanged; all resume operations remain interactive. Retained-final retries reuse the exact signed request without a current capability or browser. A retained receipt can reopen for configuration adoption while offline; retain its files unchanged. Local review, capture pauses, cancellation, private-file checks, and refusal of conflicting keys or locks still apply. If the browser was opened but no final request was retained, keep the old state unchanged and prepare a new attempt in a new state directory only after conflicts are reviewed.

This source workflow has not yet been validated end-to-end against a live coordinator. It makes no claim about a 24-hour admission or session policy.

### Keychain (optional)

- `CODEMEM_SYNC_KEY_STORE=keychain` stores the private key in Secret Service (Linux) or Keychain (macOS).
- Falls back to file-based storage if the platform tooling is unavailable.
- On macOS, the Keychain storage uses the `security` CLI and may expose the key in process arguments; use `CODEMEM_SYNC_KEY_STORE=file` if that is a concern.
- Keep the protected `device.key` file as the portable restore artifact even in
  keychain mode; codemem can repopulate the keychain from a matching restored
  file. A matching private key that remains in the platform keychain can also
  authenticate a local installation if `device.key` is missing, corrupt, or
  belongs to another identity. That is not a portable migration: moving a
  keychain-only credential requires platform-supported secure tooling. The
  database and public-key file alone cannot authenticate the original identity.

## Troubleshooting
- If sessions are missing, confirm the viewer and plugin share the same DB path.
- Check `~/.codemem/plugin.log` for plugin errors.
- Sync errors: `codemem sync peers` shows the last error per peer.

### A new device in the group isn't accepted

If an admin turned a device off and on again while the coordinator ran codemem 0.52.1 or earlier, your other devices can stop accepting changes to the group's member list. A device that checked the list while the other one was off refuses every later list for that group. It keeps syncing with the devices it already knew, and it doesn't accept the returned device or anyone who joins afterwards.

To check, run this on the device that doesn't accept the others. It works whether codemem is running or stopped, and it changes none of your data.

```fish
sqlite3 "file:$HOME/.codemem/mem.sqlite?mode=rw" "SELECT group_id, last_success_at, last_error FROM scope_membership_cache_state"
```

The group has this problem when `last_error` is `Current scope snapshot cannot revive cached revoked membership at the same epoch.`

To repair the group:

1. Update the coordinator to 0.53 or later.
2. Disable the device that was off earlier, then enable it again. Use **Advanced → Coordinator Administration**, or `codemem coordinator device disable` and `codemem coordinator device enable` on the machine that runs the coordinator. If you aren't sure which device it was, do this for each device that was ever off.
3. Give the other devices a few minutes to sync, then run the check again. `last_error` is empty once a device has accepted the list.

You don't need to update the devices. With a 0.53 coordinator, turning a device off and on no longer causes this.

### Repair a lost database trigger

codemem keeps triggers in the database that remove a device confirmation, a record about who wrote a received memory, or a writer's statement about one, when what it was based on changes. If one of these triggers is gone, `codemem status` and `codemem sync doctor` say so, the affected records stop counting, and a later upgrade fails with `memory_author_triggers_missing`.

Check what the repair would remove, then run it. Add `--db-path` if the database isn't in the default location.

```fish
codemem maintenance database repair-triggers --dry-run
codemem maintenance database repair-triggers
```

The repair removes the records that stopped counting, puts the triggers back, and runs any pending upgrade. An upgrade that needs every other codemem process closed waits for the next command that opens the database. Your memories and pairings are kept. If it removes device confirmations, those devices ask to be confirmed again. Removed records can't be restored.

The repair refuses when the database has lost the record of accepted device keys, or the record of who received memories named. In either case, export your memories with `codemem memory export --all-projects <file>` and import them into a new database with `codemem memory import <file>`. The new database starts without pairings or sync state. Keep the old database.

An import is all or nothing. It stops with `unauthorized_scope` and adds nothing when a memory in the file that the database doesn't already have is in a Space that this device isn't in. A new database isn't in any Space, so importing into it right away works only if none of your memories are in one. `memory export` can't leave Spaces out.

- The error names the Spaces. For a Space that your team uses, set up sync on the new database first, have the new device added to that Space, let it sync, and then import.
- If the error names `legacy-shared-review`, the file has shared copies from before Spaces. A new database can't be added to that Space, so the file can't be imported into it. The memories are still in the old database.

### Inspect retained rejected events

Use `codemem diagnostics capture list-rejected --json` to list retained OpenCode rejection metadata without reading private event text. Copy a receipt into `codemem diagnostics capture show-rejected '<receipt>' --json` to validate that file and inspect its metadata. The commands work without a running Viewer or database connection and do not modify retained files.

Without `--json`, inspection prints a short metadata summary. Add `--raw` only when you intend to reveal private event text. That option always returns JSON with the original serialized text as an escaped string. Entries larger than 16 MiB remain listed but report `read_limit_exceeded` when inspected. Malformed entries report `invalid`. If a file changes during inspection, the result is `changed_during_read`. Rerun the command for a stable snapshot. Inspection never removes the file.

After inspecting a valid entry, retry that selected receipt only when you intend to deliver it to the current database and runtime identity:

```fish
codemem diagnostics capture recover-rejected '<receipt>' --db-path '~/.codemem/mem.sqlite' -y
```

The original delivery target is unknown. `--db-path` selects the current database, and `-y` confirms that choice. Before sending, the command verifies the loopback Viewer's protocol, database, runtime identity, and advertised ingest size. It sends the exact retained event bytes in one wrapped HTTP request, rejects redirects, and does not use a SQLite fallback. Add `--json` for machine-readable output.

The receipt is removed only after the Viewer returns a recognized queued or ingested acknowledgement and the retained file is unchanged. Timeouts, unrecognized responses, and ambiguous outcomes leave it retained because the Viewer may already have accepted the event. If the command reports that delivery was acknowledged but cleanup needs inspection, inspect the receipt and recovery status. Do not retry blindly.

OpenCode creates retained receipts automatically only for known payload-validation rejections and verified oversized requests. Those entries leave active retry selection, allowing later healthy events to proceed within the existing 20-entry drain limit. A healthy event behind 20 rejected entries waits for the next drain. Timeouts, throttling, server failures, authentication and target errors, and unknown responses keep their existing retry behavior. Retention does not free spool capacity or retry the rejected event automatically. If retention fails, inspect saved events before attempting recovery.

The Viewer treats an existing event ID as a duplicate without comparing content. If you suspect that different content reused an ID, add `--keep-receipt` to retain the original file after acknowledged delivery. The command reports success and `cleanup: "kept"` rather than removing the receipt. This option still requires `--db-path` and `-y`, and kept receipts count toward the spool capacity limit. Without it, a duplicate acknowledgement can remove the retained receipt even when its content differs from the stored event.

Native Claude, Codex, and Pi hook receipts have their own format. Select it and the provider explicitly:

```fish
codemem diagnostics capture list-rejected --format native-hook-v1 --provider claude --json
codemem diagnostics capture show-rejected '<receipt>' --format native-hook-v1 --provider claude --raw
```

Replace `claude` with `codex` or `pi` as needed. Listing reads metadata only. Showing a receipt validates its saved JSON within the 16 MiB inspection limit, and only `--raw` includes the saved text as an escaped JSON string. Inspection uses the provider's existing spool directory and overrides, makes no HTTP or SQLite calls, and refuses unsafe or symlinked paths without changing permissions. Native retained files end in `.retained`, so older CLIs do not replay them as active `.json` entries.

To recover a supported native receipt, select its format and provider and confirm the current database:

```fish
codemem diagnostics capture recover-rejected '<receipt>' --format native-hook-v1 --provider claude --db-path '~/.codemem/mem.sqlite' -y
```

Recovery uses the provider's HTTP route after checking the Viewer profile, current database, runtime identity, and complete request size. It rejects redirects and has no SQLite fallback. Add `--keep-receipt` to preserve the file after a recognized acknowledgement. Duplicate or no-op skip responses leave the receipt intact because they do not confirm native capture.

Pi receipts with a saved extraction cutoff cannot be recovered through the current HTTP API. Recovery reports `pi_boundary_snapshot_unsupported`, sends no POST, and leaves the file untouched. Other Pi boundary receipts require a durable queued acknowledgement. A synchronous response cannot confirm completion of that boundary work. Existing native boundary retries are unchanged.

Native hook delivery automatically retains receipts after the exact HTTP 400 `invalid session id` response, or HTTP 413 `payload too large` with a positive safe-integer `max_bytes` smaller than the complete outgoing UTF-8 body. Unknown responses, redirects, authentication and target errors, throttling, and transport or server failures remain retryable. Confirmed retention preserves the original bytes and allows later healthy queue entries to proceed. Retained entries do not count as accepted ingestion and require explicit recovery. A changed target or increased body limit may make an oversized receipt recoverable.

Claude preserves the local fallback for the boundary event being ingested now. Older queued Claude boundaries can be retained after a terminal rejection. Explicit recovery sends their boundary-flush header, so recover these receipts to resume that work. Pi keeps receipts with any saved extraction cutoff or pending boundary work in the active retry queue. A native skip response does not authorize cleanup. Inspection shows retained receipts, not the active native hook backlog. Native hook storage has no entry limit equivalent to OpenCode's spool limit.

Native inspection refuses group- or other-writable spool directories and files. Spools created with umask `002` may therefore require a permission review before inspection works. Review ownership and remove group or other write access where appropriate before retrying. The commands never change permissions. Symlinks in the spool directory or its immediate parent are also refused, so use a physical directory path.

Native retention and recovery have not been validated on Windows. Filesystems that cannot synchronize directories cause these operations to fail rather than use a copy-or-delete fallback. Automatic retention preserves ordinary retry behavior and reports a warning when directory permissions or filesystem support prevent safe retention. A failure after publishing a retained copy can leave saved bytes outside active selection. Inspect the retained receipts before attempting recovery, especially when a warning reports uncertain lock release.

### Semantic runtime unavailable

Codemem installs its matching optional embedding runtime by default and falls
back to FTS5 keyword retrieval when that runtime is absent. On Linux, set the
CPU-only policy so the installer skips the unused GPU provider:

```fish
env ONNXRUNTIME_NODE_INSTALL=skip npm install -g codemem
```

On Apple silicon macOS and Windows, install normally (no
environment variable, which `env`/`cmd.exe`/PowerShell do not share):

```text
npm install -g codemem
```

For an existing setup-managed installation, upgrade `codemem` with the package
manager that originally installed it, then rerun its setup command. The scoped
`--opencode-only` and `--codex-only` forms work too. Setup replaces the old
managed `npx -y codemem mcp` launcher and codemem MCP entries detected as
UV/UVX-based so both packages resolve in one runtime. Other custom MCP commands
remain unchanged. Claude marketplace installs bundle MCP configuration and need
no separate setup command.

`codemem setup --opencode-only` writes an MCP entry that starts one
`codemem mcp` process per project directory (`--opencode-mcp stdio`, the
default). On OpenCode 2.2.6 and later, `--opencode-mcp pooled` writes one
shared entry instead, so every project uses the same process. It replaces an
entry setup wrote earlier and leaves a customized one alone unless you pass
`--force`. Every project must load the codemem plugin. Rerun setup with
`--opencode-mcp stdio` to go back. See
[Shared MCP server](plugin-reference.md#shared-mcp-server-on-opencode-2-opt-in).

For a smaller keyword-only install, use `npm install -g codemem --omit=optional`
and set `CODEMEM_EMBEDDING_DISABLED=1` in every Codemem process. The flag is
required because npm also omits sqlite-vec's optional platform package.

Generated MCP configurations use the durable global `codemem` binary when it is
available, allowing it to resolve the globally installed sibling package.
Setup-managed `npx` launchers instead request `codemem` and
`@codemem/embeddings` together in one temporary environment. After installation,
restart the host you configured — OpenCode, Claude Code, Codex, or Pi — plus any
running local service. Each MCP process checks runtime availability
once per lifetime, so a running Claude or Codex MCP host stays lexical-only until
it restarts; restarting the local service alone does not restart that MCP child.

Codemem runs semantic inference on the CPU. `ONNXRUNTIME_NODE_INSTALL=skip`
prevents ONNX Runtime's Linux installer from downloading unused GPU provider
libraries; the CPU binaries remain available. Apple silicon macOS and Windows
users can omit the environment variable. Intel (x64) Macs have no ONNX Runtime
1.30.0 artifact, so Codemem reports the unavailable semantic runtime and stays on
FTS5 keyword retrieval; installing the runtime there does not enable semantic
search.

The default `Xenova/bge-small-en-v1.5` model is pinned to a tested revision. If
you set `CODEMEM_EMBEDDING_MODEL` to another repository, it must be a
feature-extraction model that emits 384-dimensional embeddings — the
`memory_vectors` table is a fixed `float[384]` column, and the runtime rejects a
client whose dimensions differ. Also set `CODEMEM_EMBEDDING_REVISION` to a
branch, tag, or full 40-character commit SHA. The runtime resolves mutable refs
to their canonical Hugging Face commit before labeling vectors, preventing old
and new embedding spaces from sharing an identity. A custom model without a
revision is rejected; offline or local-model use requires the full commit-style
identity because Codemem cannot resolve a mutable ref without the Hub. Set
`CODEMEM_EMBEDDING_OFFLINE=1` to disable remote model requests and load that
commit only from the Transformers.js cache. Clear the variable before using a
mutable branch or tag so Codemem can resolve it to a canonical commit.
Viewer and OpenCode profile checks include this setting, so clients do not send
prompt content to an already-running viewer configured for online model access.
`CODEMEM_EMBEDDING_REVISION` can also override the default model revision when
an intentional rebuild is required.

Downloaded model files are stored in `~/.codemem/models`, about 130 MB for the
default model. Once a pinned model is fully downloaded, it loads from there
without a connection. Set `CODEMEM_EMBEDDING_CACHE_DIR` to use another directory. The
directory must be writable by the user that runs Codemem. In a container, mount
it as a volume so a rebuilt image does not download the model again. Earlier
releases stored models inside the installed `@huggingface/transformers` package,
so the first start after upgrading downloads the model once more. With
`CODEMEM_EMBEDDING_OFFLINE=1` that download cannot happen. Before upgrading,
copy the contents of the package's `.cache` directory into `~/.codemem/models`;
both locations use the same file layout.

The first v4 start rebuilds legacy default-model vectors once in the background.
Measured-compatible legacy vectors continue serving semantic search until the
new corpus is complete; other model or revision changes use FTS5 during the
rebuild. Cutover and stale-vector cleanup happen only after full coverage.
A CPU-only migration of 31,779 memories on an Apple M4 Max took about 30 minutes
and peaked at 3.24 GiB RSS. Runtime varies with text length, corpus size, and
hardware; the rebuild runs outside the viewer process in bounded batches.

ONNX Runtime 1.30.0 has no macOS x64 artifact, so Intel Macs continue using
FTS5 keyword retrieval instead of semantic inference.

### Required SQLite native binding

`better-sqlite3` is required for every codemem storage mode. Viewer startup now
checks its native binding before preparing a database or detaching a background
process; restart checks before stopping a healthy viewer. If the check fails,
copy the exact-version `npm install -g codemem@<version>` repair command from the
diagnostic. Use Node 24.15+ on a supported 64-bit target listed in the [native
install matrix](plans/2026-03-15-install-matrix.md).

`better-sqlite3` 13.0.3 bundles its N-API prebuilds and has no package install
script, so a failed binding check does not by itself mean npm blocked lifecycle
scripts. Semantic installs still carry upstream runtime requirements including
Sharp, ONNX Runtime, protobufjs, and global-agent; ONNX Runtime's postinstall and
roughly 220 MB unpacked weight remain upstream requirements. `sqlite-vec` stays
optional: viewer startup catches its load failure, disables semantic search, and
preserves FTS5 lexical search. Other commands require
`CODEMEM_EMBEDDING_DISABLED=1` when sqlite-vec is unavailable.

### sqlite-vec / `no such module: vec0`

**Symptom:** API errors with `SqliteError: no such module: vec0`, or the viewer logs `sqlite-vec failed to load; retrying viewer startup with embeddings disabled` at startup.

`memory_vectors` is a sqlite-vec virtual table backed by the `vec0` extension module. The module is shipped as a per-platform npm sub-package (`sqlite-vec-darwin-arm64`, `sqlite-vec-linux-arm64`, `sqlite-vec-linux-x64`, `sqlite-vec-windows-x64`, `sqlite-vec-darwin-x64`) and selected automatically by npm's `optionalDependencies` resolution. It usually just works, but a few install layouts can leave the right binary missing.

Diagnose first:

```fish
# Confirm the architecture and the codemem install path
uname -m
which codemem
ls (npm root -g)/codemem/node_modules/ | grep -i sqlite-vec
```

You should see both `sqlite-vec/` (the wrapper) and `sqlite-vec-<platform>/` (the prebuilt binary). If the platform-specific package is missing, that's the bug.

Fixes, in order of preference:

1. **Reinstall codemem with optional deps explicitly included.** npm sometimes drops `optionalDependencies` for global installs:
   ```fish
   npm install -g --include=optional codemem@latest
   ```

2. **Force-install the platform package alongside.** If reinstalling didn't help (sometimes happens with global installs across major Node upgrades), install the matching platform sub-package separately and link it into codemem's tree:
   ```fish
   # 64-bit Pi OS / generic Linux ARM64
   npm install -g sqlite-vec-linux-arm64
   ln -sfn (npm root -g)/sqlite-vec-linux-arm64 \
           (npm root -g)/codemem/node_modules/sqlite-vec-linux-arm64
   # then restart the viewer
   ```
   Substitute `sqlite-vec-linux-x64` for x86_64 Linux. A 32-bit Pi OS
   installation (`uname -m` reports `armv7l`) is not supported because
   better-sqlite3 13 does not ship a Linux armv7 binary; use a 64-bit OS on
   arm64 hardware instead.

3. **Run with embeddings disabled.** Codemem degrades gracefully: keyword search via FTS5 keeps working, the viewer keeps loading, and the only feature you lose is semantic recall via vector similarity:
   ```fish
   set -Ux CODEMEM_EMBEDDING_DISABLED 1
   # then restart the viewer
   ```
   Reverse with `set -e CODEMEM_EMBEDDING_DISABLED`.

The viewer's startup retries automatically with embeddings disabled if the initial load fails (`sqlite-vec failed to load; retrying viewer startup with embeddings disabled` in the banner). If you see API errors with `no such module: vec0` AFTER that retry message, please file an issue — `getSemanticIndexDiagnostics` and other vec-touching code paths should be self-healing on a connection without `vec0`.

### Bootstrap grant failures

**Symptom:** worker bootstrap fails with HTTP 401 / `bootstrap_grant_invalid`.

The wire error is intentionally generic. Check the peer serving the bootstrap snapshot for the specific reason, then work through these:

1. **Is the coordinator reachable from the peer serving bootstrap?** That peer, not the worker, calls the coordinator's admin API to verify the grant. If the coordinator is down or unreachable from that peer, the grant cannot be verified and bootstrap will fail. Check network connectivity and `sync_coordinator_url` config on the serving peer.
2. **Is the grant expired or revoked?** List active grants with `codemem coordinator grant list <group>` and confirm the grant is still valid.
3. **Does the grant's worker device match the bootstrapping device?** The `worker_device_id` on the grant must match the device ID of the worker attempting bootstrap. A mismatch (e.g., using a grant issued for a different worker) will be rejected.

## Retrieval scope
- **Forget** removes the memory from normal search results on this device and keeps an inactive record, with its text. It doesn't erase anything: codemem has no command that does, and a device that receives the deletion keeps its copy of the text too. If you shared it before Spaces, codemem may not be able to tell which other devices received it. Earlier copies may still be readable there.
- New memories are stamped with the Sharing domain resolved from their project mapping; unmapped projects stay in the device's own Space (**Paired devices** or **This device only**).
- In the Feed, choose **Only me** to stop sharing this copy through its Project. Other devices may still have and share earlier copies. An earlier version that they send back isn't added beside a copy that you made private or moved to another Space on this device.
- You can switch back to **Synced peers** only on a device that can verify it created this copy. You can't turn sharing back on for an imported or received copy, even if it appears under **Mine**. If you still have the original, try sharing it where you saved it.
- For older copies, codemem checks that this device made any moves between Spaces. Older versions sometimes discarded part of that history. A copy saved with a record of a move can also fail this check even if it never moved. If codemem can't verify the history, you can't turn sharing back on. Existing sharing continues, and you can still read the copy, choose **Only me** or use **Forget**.
- If sync adds a separate copy in the same Space, you can't switch back while both copies are there. Once they're in different Spaces or the other copy is gone, you can share the verified original again.
- If another device or an import changed the original itself, you can't turn sharing back on for that copy, even if you restore the old text. Older versions may not have recorded which copy changed. A missing or changed signing key can also prevent verification. You can still choose **Only me**.
- **Synced peers** makes the memory eligible for sync. The Project and Space still determine who can receive it.
- The feed supports `All`, `Mine`, and `Theirs` scopes without splitting memories into separate databases.
- For non-local peers, Sharing-domain membership is the access boundary. Project and per-peer sync filters narrow the eligible set, and `Only me` acts as a per-memory override.

## Advanced Sync panel
- The `Actors` section keeps legacy provenance-label creation and rename controls in one place.
- Peer cards show authoritative Identity ownership from Devices. Legacy actor values remain suggestions or provenance and cannot be saved as ownership from Advanced.
- Feed cards you own include a visibility control so shared/private intent can be changed without editing raw metadata.
- `Redact sensitive details` lives above Recent sync attempts so it is easier to find before you inspect peer addresses and attempt history.
- Recent sync attempts intentionally show only the latest few rows in the viewer; use CLI diagnostics for deeper history if needed.
- If a change from a peer can't be stored on this device, sync keeps its place before that change, so nothing is skipped. That peer's sync shows as failing until the change is stored. Background sync tries the same changes again on its next run, then waits longer between tries, up to 10 minutes. Newer changes in the same Space can arrive that much later. Other Spaces and changes you send aren't delayed. **Sync now** and `codemem sync once` always try right away.
- Sync attempt history keeps 7 days. While the Viewer runs, its maintenance worker deletes older attempts in short batches, except each peer's 10 newest attempts, its latest success and latest failure of each kind, and the 500 newest attempts overall. These are the rows peer health, sync status and the sync pass's backoff still read. A removed peer's history follows the same rule.

## Review and accept recipient invitations

For Team/add-device invitations, review the access details before accepting. Use
an existing initialized device profile with its matching keys; review never creates
or repairs a database or keys, changes config, or consumes the invitation.

For a new profile without signing keys, first run `codemem sync pair --payload-only`
with the intended `--db-path`, `--config`, and `CODEMEM_KEYS_DIR`. This initializes
the local device and prints its public pairing metadata; it does not accept a peer
or start sync. Do not accept or send that pairing payload for this invitation flow.

```fish
codemem coordinator invitation accept '<invite>' --review --json
```

The review shows the coordinator, group, invitation kind, target Identity, device
ID and key fingerprint, Team membership, included/excluded Projects, and whether
future memories or Team Projects are shared. It returns
`reviewed_onboarding_digest` without the invitation token or signing key.

The Project list in a Team review holds only the Projects shared with the Team
directly. Where an admin manages access, Team members also get Projects in Spaces
shared with the Team. The review says the list may be incomplete, and
`projects_may_be_incomplete` is `true` in the output.

After checking those details, accept explicitly:

```fish
codemem coordinator invitation accept '<invite>' --reviewed-onboarding-digest '<digest>' --json
```

Pass the same `--db-path`, `--config`, `--keys-dir`, and `--device-name` overrides
to both commands when using a separate profile. Acceptance checks that the reviewed
profile and keys still exist before the import can initialize anything. The
existing digest binds the reviewed access to the target Identity, invitation,
device ID, key fingerprint, and device name. A Team recipient display name is
cosmetic and may be changed with `--recipient-name` before acceptance; it is not
part of this digest and does not change the assigned Identity or access.

Joining a coordinator permanently turns off syncing without a coordinator for
this device's key, including other codemem profiles that use the same key. This
happens as soon as the join is sent, even if the coordinator refuses it. The
Viewer asks you to confirm first. In a terminal, `invitation accept` asks as well;
with `--json` or without a terminal, add `--confirm-coordinator-join` to join. A
device that already uses a coordinator is not asked again.

Once this device joins, the memories it would sync through a pairing stay on it
and don't sync to devices paired with `codemem sync pair`. Before you confirm, the Viewer and
`invitation accept` list each of those paired devices with the Projects and memory
counts this affects, after its Project filters. With `--json`, the refusal includes the list as `paired_devices`, one entry per
device with `device_id`, `name`, `memories`, and `projects`. Each Project entry has
`project` and `memories`, and `project` is `null` for memories written without a
Project, or if this device can't read one of their session's memories. After joining, those memories stay on this device.
Changed access or device bindings require a fresh review and explicit
acceptance. There is no automatic acceptance or `--yes` bypass; omitting the digest
on a recipient import changes nothing. Do not combine `--review` and
`--reviewed-onboarding-digest`.

The Viewer remains another way to review and accept. Legacy coordinator invitations
still use `import-invite` without a review digest. Invitation inspection and joining
reject HTTP redirects: use the original coordinator endpoint instead of forwarding
an invitation token to another endpoint. Treat the invitation itself as a secret;
CLI arguments may remain in shell history.
