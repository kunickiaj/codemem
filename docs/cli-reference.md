# Command reference

Run `codemem --help` for the human-facing command list and append `--help` to a group or command for its options. See the [User guide](user-guide.md#check-local-operational-status) for local diagnosis and [CLI conventions](cli-design-conventions.md) when adding commands.

## Command tree

The visible roots are `memory`, `session`, `service`, `status`, `sync`,
`coordinator`, `maintenance`, `diagnostics`, `config`, `setup`, `update`, and
`mcp`. `status` is an alias for `service status`.

| Group | Commands | Purpose |
|---|---|---|
| `memory` | `list`, `search <query>`, `context <task>`, `context trace <task>`, `stats`, `distill`, `show <id>`, `forget <id>`, `remember`, `export <output>`, `import <file>` | Browse, retrieve, create, and transfer memories. |
| `session` | `import`, `search <query>` | Import and search Pi session history. |
| `service` | `start`, `stop`, `restart`, `status` | Run and inspect the local viewer, sync, ingestion, and maintenance service. |
| `status` | — | Alias for `service status`. |
| `sync` | `enable`, `disable`, `peers`, `peers remove`, `peers confirm`, `peers approve-key`, `pair`, `once`, `attempts`, `doctor`, `relay-keys`, `approve-relay-key`, `bootstrap`, `connect`, `rejoin` | Configure and diagnose peer-to-peer sync. |
| `coordinator` | `account link`; `owner enroll`, `review`, `qualify`; `group grant-identity`, `create`, `list`; `device revoke`, `enroll`, `list`, `rename`, `disable`, `enable`, `remove`; `domain list`, `create`, `update`, `members`, `grant`, `revoke`, `access`; `team remove-person`, `connect`, `add-person`, `devices`, `include`, `exclude`; `grant list`, `revoke`; `invitation create`, `accept`; `request list`, `approve`, `deny`; `schema diagnose-team`, `upgrade-auth`, `upgrade-account`, `baseline-d1`; `serve` | Administer a self-hosted coordinator. |
| `maintenance` | `database init`, `vacuum`, `stats`, `prune-events`, `prune-history`, `prune-retrieval-ledger`; `memory prune`, `deduplicate`, `redact-secrets`; `project rename <old> <new>`, `normalize`, `relabel`; `embeddings`; `backfill tags`, `dedup-keys`, `narrative`, `structured`; `status` | Run storage, memory, embedding, project, and backfill maintenance. |
| `diagnostics` | `memory roles`, `compare`, `artifacts`, `relink`, `relink-plan`; `extraction report`, `replay`, `benchmark`; `capture status`, `retry`, `check`, `list-rejected`, `show-rejected`, `recover-rejected` | Inspect retrieval, extraction, and capture state. |
| `config` | `workspace`, `where` | Update workspace configuration or show the configuration file path. |
| `setup` | — | Run first-time integration setup. |
| `update` | `check`, `install` | Check for or install an eligible release. |
| `mcp` | `http` | Start the stdio server or local Streamable HTTP MCP server. |

`memory forget <id>` marks the selected memory inactive on this device. Earlier
copies may still be readable on other devices. Both `memory forget` and
`maintenance memory prune` keep the inactive records in the database. Commands
that delete records say so in their help text.

If codemem can verify that you already forgot this copy, repeating `memory forget`
succeeds without sending a newer deletion. When Forget refuses or fails, the
command exits with status 1. With `--json`, the `error` field tells you why:

- `forget_memory_moved`: Try Forget on a device where you can still see the
  memory. Use the ID shown on that device.
- `forget_history_uncertain`: This copy is inactive, but codemem can't verify
  that you forgot it. No new deletion was sent.
- `forget_device_not_yours`: The memory came from a device that codemem can't
  confirm is yours. Confirming the device isn't enough for this. Nothing changed.
  If the device is yours, forget the memory on it.
- `forget_not_saved`: Nothing changed. Try again.
- `sync_rebootstrap_in_progress`: Sync on this device needs attention, so
  shared memories can't be forgotten yet. Run `codemem sync attempts` to see why, then try
  again after sync recovers.
- `forget_failed`: An unexpected error occurred. Check the memory before trying
  again.

The MCP `memory_forget` tool and the Pi extension report the same codes. Pi
reports `forget_unconfirmed` when it can't tell whether the Forget was saved.

For a memory from another device, `memory show --json` adds `author_check` and
gives a person's name and ID only when the value is `confirmed`. See
[Who wrote a received memory](user-guide.md#who-wrote-a-received-memory).

`memory distill`, `maintenance embeddings`, extraction benchmarks,
and other observer-backed operations can consume configured model usage or incur
model costs.

### Rejoin a removed device

Run `codemem sync rejoin` in a terminal on the removed device once its
coordinator supports the full sign-in rejoin flow. Use `--config` and
`--db-path` to select the existing profile and database. The command uses the
existing device key and prints a private browser link. It does not support
`--json`. See the [user guide](user-guide.md#sync-runtime) for the sign-in steps.

### Choose a Project's Space

A coordinator admin decides which Space each Project files into. Each device then files its new memories of that Project there and moves the ones it already wrote.

```bash
codemem coordinator project list
codemem coordinator project review
codemem coordinator project set garden space-team --remote git@example.com:team/garden.git
codemem coordinator project delete garden
```

| Command | What it does |
|---|---|
| `coordinator project list` | Lists the group's Projects with their Space, approved remotes and revision. |
| `coordinator project review` | Lists the Projects whose memories on this device sit in more than one Space, or in a Space no record names. It counts only memories that this device can read, and says how many others there are. |
| `coordinator project set <project> <space>` | Files the Project into the Space. Each `--remote` approves a repository remote: memories from another remote stay where they are. Each `--source-space` also notifies that Space that the Project left it. |
| `coordinator project delete <project>` | Deletes the Project's record. Each device moves the memories it wrote for that Project back to **This device only**. |

If the local database can't be opened, `review`, `set` and `delete` say so instead of
reporting an unreachable coordinator. With `--json`, the error code is `database_unavailable`.

`set` and `delete` first show which devices, people and Teams start or stop receiving the Project's memories, with counts from this device's database (`--db-path`). The preview also lists authors that are offline, whose memories move when they come back, and retired authors, whose memories never move. It names members of either Space that run an older codemem, because the coordinator holds the change until they update or leave the Space. When this device is not in the Project's current Space, it cannot count those memories, so the preview says so instead of guessing.

The confirmation defaults to **No**. `--yes` skips it, except when the evidence is incomplete: then only an interactive confirmation applies the change. Without `--yes`, `--json` and noninteractive calls print the preview and write nothing. The change is written only if the record is still at the revision the preview read. If someone changed it in between, the command writes nothing and asks you to run it again.

`set` also writes only if the same devices and people would still receive the Project's memories. codemem reads them again after you confirm, and the coordinator checks the members of each affected Space as it writes. If one device replaced another since the preview, nothing is written, even when the counts match. The same goes for a Project whose record someone wrote and then deleted in between. Run the command again and confirm the new preview. `set` refuses, even in a terminal, when a Space's members can't be read or the coordinator doesn't list a member as an enrolled device. The preview names it. To remove a member that is no longer enrolled, run `codemem coordinator domain revoke`. `set` needs a coordinator that can make this check, so upgrade the coordinator first. `delete` only takes access away, so none of this holds it back. Once you confirm it, it writes without reading the members or devices again, and refuses only if the record changed or a member runs an older codemem.

`--json` prints `{ "preview": ..., "result": ... }`. `result` is `recorded`, `unchanged` or `not_confirmed`, or one of these, which write nothing and exit with status 1:

| Result | What happened |
|---|---|
| `conflict` | The record changed after the preview. |
| `older_clients` | A member of an affected Space runs an older codemem. |
| `needs_review` | The evidence is incomplete, so only an interactive confirmation applies the change. |
| `recipients_changed` | Other devices or people would now receive the Project, or someone wrote and deleted its record after the preview. |
| `recipients_unverified` | The coordinator's evidence doesn't say who would receive the Project. |
| `coordinator_outdated` | The coordinator can't check the recipients as it writes. Upgrade it. |

`review` reads this device's database. Each item lists the Project's Spaces and remotes with memory counts, and a suggested Space: the record's Space, the destination of a committed Space move, or the Space this device's mapping rows used. A remote shown as `unknown` counts memories whose session recorded no Git remote. A memory written before this version moves into a record's Space only when its session's recorded repository is an approved remote. Each item shows a `set` command that resolves it: it files the Project into the suggested Space, or `<space>` when there is none, and approves the record's current remotes and each remote the item lists. It leaves out `unknown`, because those memories have no remote to approve. The command repeats the `--db-path` and `--config` you gave `review`. `set` shows the same preview before it writes. A device moves its memories only when a change to the record reaches it. That change also tells the members of each Space the memories leave to drop their copies there. When the record already matches but some of this device's memories outside its Space pass the check, in Local only or in another Space, the item still shows `set`. Writing the same record again records a new revision that names the Spaces those memories leave, and its preview lists them. Each device in those Spaces then files its own memories and drops the other copies. A device moves a memory out of another Space it is still a member of only after some change to the record has named that Space. A memory in a Space the device has left moves on any change. `set` names the Spaces where the admin device's own database holds the Project's memories. To name a Space the admin device can't see, pass `--source-space <space>`, once for each Space. Values that are the old or new Space are ignored, and an unknown Space fails as for `set`. The preview can't count memories in a Space the admin device isn't in, so it marks the evidence incomplete and only an interactive confirmation applies it. Until a change names the Space, a memory there stays where it is and keeps its review item. When this device's own memories sit in other active coordinator Spaces it's still a member of, the review's `set` command adds `--source-space` for each one. On a device without the admin secret, the review prints that command to run on a device with the secret, without this device's `--db-path` and `--config`. When nothing would move, because every remaining memory fails the check or has an `unknown` remote, the item shows no command. The item goes away once the Project is in one Space. `--json` prints the items, with the remotes that command approves in `resolve_remotes`, the Spaces it names in `resolve_source_spaces`, and `record_matches` set when no command is shown.

The commands use `sync_coordinator_url`, `sync_coordinator_admin_secret` and `sync_coordinator_group` from the saved config (`--config <path>`), and `--group` overrides the group.

### Remove, disable or revoke a device

To take a device away, use **Remove device** or **Block device permanently** in the Viewer's **Devices**. The `coordinator device` commands do narrower things:

| Command | What it does | Compared with the Viewer |
|---|---|---|
| `coordinator device remove <group> <device-id>` | Removes the device's enrollment in one group and records the removal. It acts on the coordinator saved in `sync_coordinator_url`, with the admin secret, or, without one, on the local coordinator database. | **Remove device** removes the device from every group, including enrollments under another device ID that uses the same key. |
| `coordinator device disable <group> <device-id>` | Stops that group's Projects from reaching the device. The enrollment stays, and `coordinator device enable` turns it back on. Accepting a legacy invitation again does not. | **Remove device** ends the enrollment. |
| `coordinator device revoke <group> <device>` | For a coordinator operator: revokes the device ID with any key, and its key under any device ID, in every group, after a preview and a confirmation. See [Operator device revocation](user-guide.md#operator-device-revocation). | **Block device permanently** removes the device and then applies this revocation, tied to that removal. |

Block has no CLI command. Use **Block device permanently** in **Devices**.

### Prune memories

`maintenance memory prune` deactivates low-signal memories. Without `--dry-run`,
it changes stored memory state. Its default kinds preserve the previous
`db prune-memories` selection: `observation`, `discovery`, `change`, `feature`,
`bugfix`, `refactor`, `decision`, `note`, `entities`, and `session_summary`.

Use repeatable `--kind <kind>` or comma-separated `--kinds <csv>` to replace that
default selection. If both flags are supplied, their kinds are combined.

```text
codemem maintenance memory prune --kind discovery --dry-run
codemem maintenance memory prune --kinds discovery,decision --dry-run
```

### Deduplicate memories

`maintenance memory deduplicate` compares active memories from different sessions.
Two are duplicates when they were created within an hour of each other and their
titles match, ignoring case and surrounding spaces. The command hides the one with
lower confidence, or the older one if their confidence is equal. Hidden memories
stay in the database. Use `--window <ms>` to change the time limit, and `--dry-run`
to preview the result without hiding any memories.

An imported memory can be active and still be marked as deleted. The command never
hides another memory because of such a memory, even when it has the higher confidence,
and it does not look for another reason to hide that memory. It can still hide the
marked memory when a better duplicate is not marked as deleted. Pairs left alone for
this reason count toward `checked` and `--limit`, but not toward `skipped`.

If this device can read a duplicate but not the better memory, because its access to
that Space ended, the command leaves the duplicate alone and counts it under
`unreadable`. A title that this device can't read is `null` in the JSON output.

If either memory in a pair is forgotten or changed while the command runs, the
command does not hide the duplicate. Run it again to check for remaining duplicates.
With `--json`, `skipped` counts the memories that the command planned to hide but
did not. A memory can be in several pairs and is counted once, so `skipped` can be
smaller than `checked` minus `deactivated`. It is always `0` in a dry run.

```text
codemem maintenance memory deduplicate --dry-run
codemem maintenance memory deduplicate --json
```

### Reports on stored memories

The totals of `diagnostics memory roles`, `compare` and `artifacts` count every
memory, and `totals.unreadable` says how many of them this device can't read. All other
counts and examples come from readable memories. With a Project filter, unreadable
memories aren't counted at all. `diagnostics extraction report` and `replay` stop with an
error if this device can't read one of the session's memories.

`diagnostics capture status` and `diagnostics memory relink` list such a session without
its folder and Project name. `maintenance memory redact-secrets` also redacts memories
that this device can't read, and lists them without their title.

### Projects with memories this device can't read

Project lists, the policy review and **Split Projects** leave out what this device can't read. If it
can't read one of a session's memories, the session's folder, Project name and Git remote aren't
shown. Its readable memories still count in **Split Projects** if they have a Project label of
their own.

Previews of sharing changes and invitations follow the same rule. You can't add a recipient to a
Project that isn't shown, but you can still remove one. `coordinator project` previews still list
everyone who gains or loses access. They show the number of memories as unknown where this device
can't read some of them.

### Command migration

| Previous command | Use now |
|---|---|
| `sync status` | `service status` for overall health, `sync peers` for peer details |
| `recent` | `memory list` |
| `search <query>` | `memory search <query>` |
| `pack <context>` | `memory context <task>` |
| `pack trace <context>` | `memory context trace <task>` |
| `stats` | `memory stats` |
| `distill` | `memory distill` |
| `memory inject <context>` | `memory context <task>` |
| `embed` | `maintenance embeddings` |
| `pi-import-sessions` | `session import` |
| `pi-session-search <query>` | `session search <query>` |
| `db init\|vacuum` | `maintenance database init\|vacuum` |
| `db size-report` | `maintenance database stats` |
| `db prune-raw-events\|prune-replication-ops` | `maintenance database prune-events\|prune-history` |
| `db raw-events-status\|retry\|gate` | `diagnostics capture status\|retry\|check` |
| `capture list-rejected\|show-rejected\|recover-rejected` | `diagnostics capture list-rejected\|show-rejected\|recover-rejected` |
| `db prune-memories` | `maintenance memory prune` |
| `db prune-observations` | `maintenance memory prune --kinds observation,bugfix,feature,refactor,change,discovery,decision,exploration` |
| `memory pack <context>` | `memory context <task>` |
| `memory pack trace <context>` | `memory context trace <task>` |
| `db dedup-memories\|scan-secrets` | `maintenance memory deduplicate\|redact-secrets` |
| `db rename-project <old> <new>` | `maintenance project rename <old> <new>` |
| `db normalize-projects` | `maintenance project normalize` |
| `db backfill-tags\|dedup-keys\|narrative\|ai-backfill-structured` | `maintenance backfill tags\|dedup-keys\|narrative\|structured` |
| `export-memories\|import-memories` | `memory export\|import` |

When replacing `sync status --json`, use `service status --json` for overall
health and `sync peers --json` for peer progress. These reports have different
JSON shapes from the removed sync-status report.

`memory pack`, root `pack`, and root `pack trace` remain executable compatibility
entrypoints for installed integrations and Pi callers. They are hidden from help and
shell completion. They keep report-style terminal output and the existing JSON
response schema.
Use `memory context` in user-facing instructions. Other root-level compatibility
aliases, adapter plumbing commands, and integration-only commands follow the same
hidden-registration rule. `--version` reports the installed CLI version.

### Inspect and recover rejected capture events

Use `diagnostics capture` to inspect retained rejected OpenCode events. Listing reads
metadata without loading private event text. `--raw` includes the saved text as an
escaped JSON string.

```text
codemem diagnostics capture list-rejected --json
codemem diagnostics capture show-rejected '<receipt>' --json
codemem diagnostics capture recover-rejected '<receipt>' --db-path '~/.codemem/mem.sqlite' -y
```

The original target is unknown. `--db-path` selects the current database and runtime
identity, and `-y` confirms that target. Recovery sends the retained bytes to the
loopback Viewer and removes the receipt only after a recognized acknowledgement and
an unchanged-file check. A duplicate acknowledgement does not compare stored event
content. Add `--keep-receipt` when an event ID might refer to different content.

Native Claude, Codex, and Pi receipts use the `native-hook-v1` format:

```text
codemem diagnostics capture list-rejected --format native-hook-v1 --provider claude --json
codemem diagnostics capture show-rejected '<receipt>' --format native-hook-v1 --provider claude --raw
codemem diagnostics capture recover-rejected '<receipt>' --format native-hook-v1 --provider claude --db-path '~/.codemem/mem.sqlite' -y
```

Replace `claude` with `codex` or `pi`. Native inspection reads retained receipts,
not the active hook backlog. Recovery verifies the current Viewer target and uses
the provider's HTTP route without redirects or a SQLite fallback. It requires
`--db-path` and `-y` and supports `--keep-receipt`. Native skip responses leave the
receipt intact. Pi receipts with saved extraction cutoffs are rejected before POST,
and other Pi boundary receipts require a durable queued acknowledgement.
Native delivery creates retained receipts for exact invalid-session rejections and
verified oversized requests. Claude preserves the local fallback for the current
boundary event. Older queued Claude boundaries can be retained, and explicit
recovery requests their boundary flush. Pi keeps saved cutoffs and pending boundary
work in the active retry queue.
Successful retention permits later queue entries to proceed. Retention failures
stop draining and require inspection. Retained receipts require explicit recovery.

### Get context for a task

`memory context <task>` is the public manual-retrieval command. It writes the
selected memory text to standard output, ready to add to a prompt. `--json` writes
the structured pack response instead, including its selection and size metrics.

```text
codemem memory context "Investigate the retry regression"
codemem memory context "Investigate the retry regression" --compact
codemem memory context "Investigate the retry regression" --compression-mode compact
codemem memory context "Investigate the retry regression" --json
```

`context` accepts the pack retrieval and rendering flags, including project scope,
working-set hints, limits, token budget, `--compact`, and
`--compression-mode off|compact|ids`. Use `ids` only when the caller can retrieve
the referenced observations.

`memory context trace <task>` explains why context was selected. Its human and
`--json` output follow the existing trace contracts.

```text
codemem memory context trace "Investigate the retry regression"
codemem memory context trace "Investigate the retry regression" --json
```

### Maintain project labels

Project-label maintenance shows which stored names would change. It doesn't change them.

```text
codemem maintenance project rename old-project new-project
codemem maintenance project normalize
codemem maintenance project relabel
```

With `--apply`, a command that would change any stored name exits with code 1 and changes nothing, because codemem can't confirm that the same devices would keep receiving the memories. A request that changes no name succeeds.

| `relabel --json` | Output | Exit code |
|---|---|---|
| Preview | `applied: false`, `changes`, `skipped`, and `refusal` with the `error` and `message` that `--apply` would return, or `null` when no name would change | 0 |
| `--apply`, names would change | `error: "project_change_unavailable"` and `message` | 1 |
| `--apply`, no name would change | `applied: true`, empty `changes`, `skipped`, and `refusal: null` | 0 |

`relabel` lists memories that stay on this device and would take their Git remote's name. Pass `--config <path>` when the service uses a config file other than the default, because whether a coordinator is configured decides which memories stay on this device. See [Maintain project labels](user-guide.md#maintain-project-labels).

The coordinator also accepts hidden account-linking and schema-upgrade aliases
used in messages from older deployed coordinators. New instructions use the
grouped `coordinator account` and `coordinator schema` commands.

Use `codemem coordinator group export-refusals <group> <file>` on an admin device
to save which devices it keeps out of the group's Spaces, and why. Each admin
device keeps its own records, and the coordinator doesn't have them. The command
asks the coordinator in the saved config (`--config <path>`) for the group's
Spaces with the admin secret, reads this device's database, and changes neither.
The file holds IDs of Spaces, devices, people and Teams, and only your user can
read it. The command doesn't replace an existing file. It also counts the
device's sharing records for every group, and says so when there are none and a
preview doesn't need the file. `--json` prints `file`, `spaces`,
`spaces_with_refusals`, `refused_devices`, `teams` and `sharing_records`.

Use `codemem coordinator domain access <group> <scope-id>` to see who has access
to a Space when the coordinator manages access. Otherwise it answers that the
coordinator doesn't manage access yet.
Run it on an enrolled device that has the admin secret.

- `--add-device <device>` gives a device access and `--remove-device <device>`
  takes it out. Repeat either one for several devices.
- `--add-device` also adds back a device that lost the Space: one that you took out, one
  that was removed from the group and has rejoined, or one that lost access when the
  coordinator started to manage it. Rejoining alone gives no Space back. The preview
  shows when and how the device lost the Space, and whether its key is new. The device
  gets the whole Space again, including earlier memories. A device that is blocked,
  turned off, refused for good, or excluded by a Team of the Space stays out.
- When the Space's list already admits the device through a Team, a person or its own
  entry, adding it back leaves the list as it is.
- Adding a Team or person also adds back the lost devices that they cover. The preview
  lists them. Every other change leaves lost devices out.
- These changes need a coordinator that can add devices back. An older one saves
  nothing, and the command asks you to update it.
- `--add-team <team>` and `--add-person <person>` share the Space with a Team or a
  person. The devices that they cover then lose their direct access, so removing
  the person from the Team ends their access. To keep a device's direct access as
  well, name it with `--add-device`. A device without an ownership record isn't
  covered, and keeps its direct access. Adding a Team needs a coordinator on 0.55 that
  checks the Team again while it saves. With an older one, the command saves nothing
  and asks you to update the coordinator.
- `--remove-team <team>` and `--remove-person <person>` stop sharing. Devices that had
  access only through the Team or person lose it. Name those that should stay with
  `--add-device` in the same command.
- A new device of a Team member gets access when its owner signs in on it, if the Team
  takes all devices of its people. If it takes reviewed devices only, an admin has to
  include the device in the Team. A new device of a person who was added with
  `--add-person` also gets access on sign-in, if the person is on a Team that takes all
  devices and no Team has excluded the device. The first device that a group ever adds
  waits for an admin. Add the Team or person again to give waiting devices access.
- It saves nothing while a device would lose access only because nobody has reviewed it
  in its Team. That happens when a device that is listed on its own gets its ownership
  record later. Include the device in the Team, or remove it with `--remove-device`.
- A change that takes somebody out cancels the pending email invitations to the
  Space that are recorded for them. The command says how many and lists their
  addresses, before it asks and after it saves. An older coordinator gives only the
  number. If the answer to the save is lost, the command lists what it showed before
  the save, as invitations that may have been cancelled, and says that newer ones may
  have been cancelled too. When the person has no device with access, some of the
  cancelled ones may be for other people, so send those again. When the coordinator can't
  check invitations, it saves no change that takes out a person without a device.
  `--json` has `invitations` (`null` when there is nothing to say).
- The command shows who gets and who loses access, and the Projects in the
  Space, then asks before it saves. It saves only while the same Projects are
  filed there.
- It saves nothing while this device's own sharing records refuse a device that
  would get access. No option skips that.
- With `--json`, or without a terminal, it only shows the preview.

Use `codemem coordinator team share <team> <scope-id...>` to share several Spaces with
a Team in one step. It works when the coordinator manages access, on an enrolled device
that has the admin secret.

- The command shows for each Space who gets access and which Projects are in it, asks
  once, and then saves one Space after another. Each Space is saved only as you reviewed
  it.
- A device that has direct access and that the Team covers keeps the Space through the
  Team. If you stop sharing the Space with the Team later, it loses access, unless
  another Team or person of the Space covers it. To keep its direct access as well,
  share that Space alone, with `domain access`, `--add-team` and `--add-device`.
- A Space in which a device would lose access is not included. The command names the
  `domain access` command that shares it alone. A Space is also not included while a device
  needs a review in its Team, this device refuses a device that would get access, or the
  coordinator's records don't allow the change. The other Spaces can still be saved.
- When a Space can't be saved, for example because somebody changed it after the
  preview, the command stops. It lists which Spaces are saved, not saved and not started,
  and those for which the coordinator didn't answer. Run the same command again to
  review and share the rest. It skips Spaces that are already shared with the Team.
- It exits with 1 when a Space is not included or couldn't be saved.
- With `--json`, or without a terminal, it only shows the preview.

Use `codemem coordinator domain give-back <group> <scope-id>` to see which enrolled
devices lost a Space, and when and how. It saves nothing. With device IDs after the
Space, it does the same as `domain access` with `--add-device` for each of them.

Use `codemem coordinator group preview-adoption <group>` to see what would change
if the coordinator managed who is in the group's Spaces: who keeps access, who
loses it permanently, and everything that has to be settled first. It changes
nothing. Run it on an enrolled device that has
the admin secret. It reads that device's records itself. For every other device
with the admin secret, run `export-refusals` there and add its file with
`--export <file>`, once for each file. `--json` prints the coordinator's whole
answer, described in
[Preview an adoption](contracts/coordinator-group-access.md#preview-an-adoption).
Without `--json`, it also names each device of a person who was removed from a Team
and that would have access after the adoption, with the Space and the person.

Use `codemem coordinator group adopt <group>` to let the coordinator manage who is
in the group's Spaces. **This can't be undone.** It takes the same options as
`preview-adoption` and shows the same preview. While something still has to be
settled, it stops there. Otherwise it asks whether to adopt the group. If the
coordinator can't stop an older admin device from ending access later, it first asks
whether every device with the admin secret runs 0.55 or newer. It then asks whether
you added the file of every other device with the admin secret, or this is the only
one, and stops if not. When an admin device
has a person as removed from a Team and the coordinator doesn't, it asks to record
the removal first, and then shows the preview again. Without that record, nothing is
adopted, because the Team could later let in a device of that person that nobody
reviewed. If devices of removed people would have access, it asks about them in a
question of their own, because the removal alone no longer makes an admin device
refuse them after the adoption. People who aren't on a Team's roster afterwards stay
out until they have signed in and an admin adds them with `team add-person`. If the
preview has changed since, nothing is saved. Nobody gets access that they didn't
have. The check and the save are two steps, so it checks removed people's devices
once more after the save. It names each device of a removed person that you weren't
asked about, with the Space and the command that ends the access. If it can't check,
it says why, and `codemem sync doctor` can check later. In both cases it exits with
status 1. Outside a terminal and with `--json` it only shows the preview.

Use `codemem coordinator team remove-person <team> <person>` on an admin device to
remove a person from a Team permanently. It shows their devices and the Team's unused
invitation links, then asks before it changes anything. The removal is the same as
**Remove member** in the Viewer.

When the coordinator manages access, this also works for somebody whom this device has no
record of, such as a person who joined by email. The preview then shows the name of their
device and a short ID. If nobody in the Team has the ID, the command lists the
people whom the coordinator has in the Team with their IDs. If the coordinator can't be
reached, it says so.

When the coordinator manages access, the removal also cancels the person's pending email
invitations, including those to Spaces and to other Teams in the same coordinator group.
The preview says how many it will cancel, and the result says how many it cancelled. When
there are none, neither mentions them. An invitation to an address that isn't connected
to the person's account stays open. The preview says so if the coordinator offers email
invitations. If the coordinator couldn't check them, the command says so. With `--json`,
`email_invitations` holds the numbers, or `null` when the coordinator says nothing about
them.

When the coordinator manages access, it also ends the direct access that
the person's devices have. Spaces with the Team's Projects are included,
and it asks about each other Space, and about each device that is also recorded as
somebody else's. Use `--keep-space <scope-id>` to keep their devices' direct access to
a Space. The coordinator remembers that, so `codemem sync doctor` doesn't list this access
as left over. It lists the access again if the person is later removed from another Team. An
older coordinator can't remember it, and the command then says that the access is still listed.
To keep access that is listed, run the command again for the person with `--keep-space`.

When a Space is shared with the Team, the coordinator ends the access that the Team
gave as part of the removal. The preview names those devices, and those that lose
access even if you keep their direct access, with the reason. Fix the reason before you remove the
person. The preview also names Spaces that are shared
with the person directly. The removal doesn't change that. End it with
`coordinator domain access <group> <scope-id> --remove-person <person>`.

**Remove member** in the Viewer works in
these groups too, and asks you about each device in each Space. The preview lists the Projects in
each Space, and a Space is saved only while the same Projects are filed there. An
older coordinator doesn't list them, and the command says that they weren't
checked. If a Space can't be saved or checked, the
command names the devices that may still have access and exits with 1. Run it again
to finish. With `--json`, or without a terminal, it only shows the preview.

The coordinator limits how many requests a device can send in a minute. When a change
to a Space or a Team reaches that limit, the command says so, waits for about a minute
and goes on. Removing a person whose devices have direct access to 20 Spaces takes two
to three minutes. While it waits, it shows how many Spaces are done. Press Ctrl+C to
stop. Nothing is sent after that, and the Spaces that are done stay changed. If the
coordinator still refuses after the wait, the command exits with 1. Wait about a
minute, then run it again.

Use `codemem coordinator team devices <team>` to see which devices a Team includes
and whose each one is. `team include <team> <device...>` and
`team exclude <team> <device>` change that. Both show for each Space of the Team who
gets and who loses access, and ask before they save.

- Excluding a device ends the access it had through the Team. Including it again adds
  it back to every Space of the Team that it lost and that no other rule keeps it out
  of. The preview shows each one, and when and how the device lost it. This also works
  for a device that is already included. To add a device back to one Space only, use
  `coordinator domain access` with `--add-device`.
- These changes need a coordinator that can add devices back, as `domain access` does.
- A device can also have direct access to a Space, as after an adoption.
  `exclude` removes that too: from Spaces with the Team's Projects
  without asking, from others after a question. `--keep-space <scope-id>` keeps one.
- Each admin device also records the choice in its own review of the Team, which
  decides what that device refuses. See `add-person` below for when.
- A change that would end a device's access only because the Team hasn't reviewed
  it isn't saved. Include that device in the same `include`.
- When a device's key or owner changed since it was included, `exclude` can't
  preview its direct access. It saves the exclusion, exits with 1, and names the
  command to run again to remove it.
- A device without an ownership record can't be included. Its owner has to sign in
  on it first.
- With `--json`, or without a terminal, the commands only show the preview.

Use `codemem coordinator team add-person <team> <person>` to add a person to a Team
after an adoption. It shows who gains and loses access, and asks before it saves.
The person's devices that lost one of the Team's Spaces earlier are added back to it.
After an adoption, accepting a Team invitation doesn't add the person: an admin does.
Every other admin device records the person and the device choices by itself, usually within
a few minutes, while its Viewer or sync service runs.
The person can leave the Team only through a recorded removal, and a removed person
can't be added again. In a Team that takes reviewed devices only, name their devices
with `--include <device>`. Other devices of theirs wait. A change that would end a
device's access only because the Team hasn't reviewed it isn't saved.
While an admin device refuses one of the person's devices, it doesn't add the person
until it and the coordinator agree on who owns that device.

The Viewer does the same from the Team's **People and devices** button on the Sharing tab, on
a device that holds the coordinator admin secret. **Add people** lets you search
for people this device knows. The preview shows their devices and what each Space
changes, and a box beside each waiting device includes it in the same save. A
person with no signed-in device in the Team's group is listed without a button.
You can add them once they sign in on one of their devices.

Use `codemem coordinator team connect <team> <group>` on an admin device to tell the
coordinator which group a Team belongs to. The coordinator learns this from a Team's
first invitation, so only a Team that never sent one needs the command.
`preview-adoption` names the command when a Team stops an adoption for this reason,
or would get no roster. When the command would refuse the Team because of earlier
invitations or a connection to another group, the preview says why.

- It shows the Team, the group and the coordinator, then asks. **The connection can't
  be undone or changed.** Use the same `--config` and `--db-path` as for the preview.
- Connecting a Team gives nobody access. An adoption that comes later stores the
  Team's roster and the devices that the Team refuses permanently.
- It refuses a Team that is connected to another group, or that this device has in
  another group. It also refuses an unconnected Team with invitations from this group
  or from several groups, because connecting it could give those people access.
- With `--json`, or without a terminal, it only shows the preview.

Use `codemem coordinator device list --removed` to list active removals in the
local coordinator database. Add a group ID to filter the list. To read from a
remote coordinator, pass `--config <path>` with its saved URL and admin secret.
The listing omits permanently blocked devices.

Use `codemem coordinator device enable <group> <device>` to enable a disabled
enrollment in the local coordinator database named by `--db-path`. The command
never contacts a remote coordinator, even when the saved configuration names
one. It refuses a removed device, which needs a new invitation, and a
permanently blocked device, and it leaves their records unchanged. On a remote
coordinator, use **Advanced → Coordinator Administration** in the viewer. If other
devices don't accept a device that was turned on again, see
[A new device in the group isn't accepted](user-guide.md#a-new-device-in-the-group-isnt-accepted).

Use `codemem coordinator device enroll <group> <device-id> --fingerprint <fingerprint>
--public-key <key> --remote-url <url>` to enroll a device on a hosted coordinator. Without
`--remote-url` the command writes to the local coordinator database. The admin secret comes
from `CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET` or `sync_coordinator_admin_secret` in the config
(`--config <path>` picks another config file),
and codemem sends it only to the coordinator address it belongs to. The group must exist. A
device that the group already has is reported and left unchanged. Enrolling alone shares
nothing.

Only that admin action turns a device on. While a device is off, `device enroll`,
`request approve` and `invitation accept` refuse it, and refuse its key under
another device ID in the same group. They change nothing.

`codemem serve` remains a compatibility entrypoint. Existing `serve` invocations
continue to work, and bare `codemem serve` runs the local service in the foreground.

### MCP protocol compatibility

Starting in 0.49, both `codemem mcp` and `codemem mcp http` support MCP
2026-07-28 discovery and legacy `initialize` clients. Clients choose the
protocol. Existing stdio commands and HTTP endpoint URLs stay the same.
Calling an unknown tool returns a JSON-RPC error with code `-32602` rather
than a tool execution result. See the [MCP result contract](plugin-reference.md#mcp-result-and-annotation-contract).

Protocol support alone does not make cross-project pooling safe. Codemem
still needs each caller's directory to scope searches, assign write-session
paths, and read project context. Pool codemem in OpenCode only with the
shared-server configuration described below.

### Shared stdio server

`codemem mcp --caller-context required` runs a stdio server that several
project directories can share. Every tool then declares one extra argument,
`_codemem_caller`, carrying the caller's absolute directory, its
`CODEMEM_PROJECT` value or `null`, the host session ID, and the host's ID for
the call. The server uses those values where a private server uses its own
working directory and environment, and records retrievals under the host
session. A call without the argument fails with `caller_context_required`; the
server never substitutes its own directory. `CODEMEM_MCP_CALLER_CONTEXT=required`
has the same effect, and any other value except `process` stops startup.

The database, config file, actor identity, and embedding settings still come
from the server process, so projects that need different ones need separate
servers. The default, `--caller-context process`, is the existing behavior.
The host must supply the argument. On OpenCode 2 the codemem plugin does; see
[Shared MCP server](plugin-reference.md#shared-mcp-server-on-opencode-2-opt-in).

### Memory import times

`codemem memory import` refuses the whole file, and writes nothing, when a memory's `created_at`, `updated_at` or `deleted_at` isn't a date and a time, such as `2026-03-01T10:00:00Z`. A space may replace the `T`, and an offset needs a colon (`+02:00`). A time that the file leaves out is filled in, and a blank `deleted_at` means that the memory wasn't deleted. Times are stored in UTC, and one without an offset counts as UTC. If an import is refused, correct the field that the message names and run it again.

### Memory export visibility

Exports include only memories readable under the device's current Sharing domain authority and exclude sessions with no exportable memories. If any memory in a session is inaccessible, including inactive or deleted history, exports omit that session's prompts, summaries, and metadata and retain only a numeric ID, an opaque stable session key, and a redaction marker so readable memories can still be imported. A prompt that an inaccessible memory names is omitted too, even if that memory belongs to another session. Project, date, and activity filters do not reduce authority for otherwise readable session records.

An export marks a memory with `person_unknown: true` when this device can't say whom the memory named when it arrived. It never contains the name or the ID. After an import, such a memory isn't sent on to other devices until its author sends a newer version. A file with at least one mark has version `1.1`, which 0.52.1 and older versions refuse. Every other file has version `1.0`, and this version imports both.

The export also names nobody, with the same mark, when you have assigned the device that a memory came from to somebody else, or when that device came back with another key. Unpairing the device or removing its assignment keeps the person. That includes a device that came back with another key: if you unpair it without having approved that key, its earlier memories name the person again. If you assign the device back to the first person, a memory names that person again only when its sender had named them and you haven't changed the memory on this device, for example by choosing **Only me**.

codemem doesn't record every assignment that a Team setup makes. If a Team setup gave the device to somebody else and another one gave it back, a memory you changed on this device still names the first person.

New-format full and redacted session exports share the same deterministic `export_session_key`; repeated imports and restored authority do not create another session. Native sessions receive an immutable UUID when started. Older keyless sessions use an existing memory import key from their history, without writing during export or inferring ownership from the current device. Enrollment and project moves do not change these keys. Export fails with `session_identity_unavailable` if a keyless session has no immutable memory key; it does not invent or backfill one.

Redacted imports leave source time blank and source user and working directory unset rather than copying the receiving machine's values. For these placeholders, and for sessions that the export redacts, `--since` selects sessions with a readable memory created on or after the requested date that also matches the project and activity filters. Full sessions continue to use their session start time; export and import timestamps never substitute for source dates.

A later full payload with the same canonical key fills only a recognized redacted placeholder, inside the import transaction. Already-full sessions remain unchanged, and subsequent redacted payloads never erase source context. Re-exported placeholders remain redacted. Session keys are duplicate-tracking identifiers, not authorization proofs.

A later full canonical import also restores a missing prompt link on an already-imported memory only when the memory and prompt belong to the same mapped session. Existing links, memory content, and revisions remain unchanged. Project-filtered exports, file/concept recall, and vector/tag backfills use the session project first and fall back to the memory project only when the session project is unset. If any memory in the session is inaccessible, project filters use only the memory's own project, and a readable memory without one matches no project.

Import skips prompts and summaries attached to an incoming redacted session, even if its stored session is already full. Placeholder project attribution uses all currently readable memories accumulated for that session: a single project labels the placeholder, while mixed projects leave it unset. Imports recompute that label only while it still matches the last computed attribution. A user project move, including clearing the project, survives redacted reimports and full restoration. Explicit project remaps apply to computed attribution and imported records, not later user moves; redacted imports never relabel full sessions.

Older payloads without the key retain the legacy import-key behavior. Importing a current full export upgrades an existing legacy session key for later redacted imports. An older full import followed directly by a new redacted export can create a separate session if that upgrade has not happened.

Redacted imports preserve projects carried by readable memory rows; an explicit project remap wins. A session gets a project only when all its readable memories agree on one; otherwise each memory keeps its own project for retrieval and feed filtering, without copying the hidden session's project.

### Pi setup

`codemem setup --opencode-only` configures only OpenCode: it adds `@codemem/opencode-plugin` to the plugin list and writes the `codemem` stdio MCP entry. `--opencode-mcp stdio`, the default, writes the per-project MCP entry. `--opencode-mcp pooled` writes one shared entry for OpenCode 2.2.6 and later instead, replacing an entry setup wrote earlier; see [Shared MCP server](plugin-reference.md#shared-mcp-server-on-opencode-2-opt-in). Running setup with `--opencode-mcp stdio` again restores the per-project entry.

`codemem setup --pi-only` configures only Pi. A fresh setup adds the `@codemem/pi-extension` npm pin to Pi's `packages` list (honors `PI_CODING_AGENT_DIR`); an existing configured dev path may be retained. It defaults to native tools on a fresh setup. It preserves an existing `tools_mode`. `--pi-mcp` opts into the legacy third-party `pi-mcp-adapter` surface when that adapter is detected. It keeps an existing codemem MCP entry unless `--force` is supplied, and does not configure Pi's native MCP. `--pi-extension-path <path>` writes a local-path `packages` entry instead of the npm pin (dev). Requires Pi 1.1.0 or newer, below 2.0; upgrade an older host with `pi update`. See [Pi extension](plugin-reference.md#pi-extension).
