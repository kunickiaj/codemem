# Changelog

## [Unreleased]

## [0.56.1] - 2027-01-02

This release fixes high CPU use after a sync on devices with many memories, and raises the relay limits that could stop several devices from syncing at once.

### Upgrading

- **From 0.56.0:** update the CLI and integrations, run `codemem service restart` if you use the service, and reopen your apps. The database doesn't change, so you can go back to 0.56.0. From an older version, also follow the upgrade steps of 0.56.0 below.
- **If you run a coordinator, update it too.** The check of device names and IDs, see **Fixed**, only works once the coordinator is updated. On your own server, update codemem there and restart the coordinator.
- **Cloudflare deployments:** deploy the Worker. There is no new D1 migration. If your coordinator already runs relay, raise its stored limits afterwards, see **Changed**.
- If codemem was still checking the search vectors of all memories when you updated, it goes on from there and finishes sooner.

### Fixed

- **High CPU use after a sync:** after reading a Space from its start, codemem updates the search vectors of only the memories that were added or changed. Before, it checked every memory again, which could keep a CPU core busy for hours on a large store.
- Updating search vectors no longer locks the database for seconds on a large store, so sync fails less often with "database is locked".
- **A busy relay** no longer stops sync with a device for up to 30 minutes. When the relay refuses a device that answered over it in the last 30 minutes, codemem tries again after at most two and a half minutes. A device that can't set up an encrypted relay connection, usually because it runs an older release, is tried less and less often, with waits of 2 to 30 minutes. The wait ends when that device connects.
- **Sync reported as incomplete:** `codemem sync doctor` no longer reports a refused version of a memory that this device already has, or a deletion it already has. Such entries from before the update end by themselves. Only some old deletions can stay listed, and you can mark those as seen with `codemem sync unapplied --dismiss <id>`.
- **Deleted memories from an import:** a memory that was imported with a deletion time but still marked as active no longer appears in packs, search, the timeline or lists of recent memories. If you save the same memory again, codemem stores a new one.
- **Approving an invited person:** if you close the dialog of a Team or Space before the coordinator answers, the Viewer now tells you whether the invitation was approved, refused or couldn't be confirmed.
- **Device names and IDs** are checked when a device joins, and one unreadable name or ID no longer makes a list fail. The list shows **Unnamed device** for an unreadable name, and skips an entry with an unreadable ID. A name with hidden or control characters or more than 120 characters is refused, and the invitation stays valid for another try.

### Changed

- **Higher relay limits:** the relay allows more control messages, route opens and route checks, so several devices can sync at once without running out. New installs get the higher limits. A Cloudflare coordinator that already runs relay keeps its stored limits until the operator raises them with `"raise_limits":true`, as the [deployment guide](docs/cloudflare-coordinator-deployment.md#raise-stored-limits) describes. Deploying alone changes nothing.

## [0.56.0] - 2027-01-01

Devices sync in a new way from this release, so update all devices that sync with each other together. Admins can share several Spaces with a Team in one step, and you can choose which copy of a memory a device uses when it has more than one.

### Upgrading

- **Update all devices that sync with each other.** A device on 0.56 and a device on 0.55 or earlier don't sync with each other, also when you paired them without a coordinator. Each keeps its memories and its pairings. Changes, deletions and removals of access that were made in the meantime arrive after the update.
  - After the update, **Devices** and `codemem sync doctor` name a device that still needs it, if the two connect directly. The older device doesn't say that it needs an update.
  - If you turned on pruning of the sync history (`sync_retention_enabled`), or prune it by hand, sync all devices before you update. A device that stays on an older version for longer than your limit can keep a memory that was deleted in the meantime.
  - The first sync after the update can read a Space again from its start. That takes longer for a large Space.
- **Coordinator first:** update the coordinator, then your devices. A self-hosted coordinator adds its new tables when it starts.
- **Cloudflare deployments:** back up the database, apply D1 migrations `0068` to `0074`, and deploy the Worker in the same maintenance window. Pause access changes until the new Worker serves all traffic.
  - Once `0070` is applied, a 0.55 Worker refuses to remove people from a Team. In groups whose access the coordinator manages, it also refuses to show or change a Team's people and devices, and to change who has access to a Space that is shared with a Team. Without `0069`, the new Worker refuses these changes, and turning a device on again. The [deployment guide](docs/cloudflare-coordinator-deployment.md#team-membership-history-0069) has the details.
  - The Worker now has a daily cleanup, see **Changed**. If you deploy with your own configuration file, add its `[triggers]` lines.
- **From 0.55.3:** update the CLI and integrations, run `codemem service restart` if you use the service, and reopen your apps. The memory database gets new tables, and 0.55 can still open it. From an older version, also follow the upgrade steps of 0.55.0 below.
- **Known limits:**
  - In rare cases, a memory that you deleted comes back after the update. It can also come back on your other devices, and on the device of someone who had it before. This needs a Project that was taken out of the Space earlier and a device that never received the deletion. Delete the memory again, and it stays deleted everywhere.
  - A new device that can only be reached through a relay can take hours to get its first copy of a large Space, because devices wait about 6 seconds between requests over a relay. Other syncs are hardly affected, because after the update devices usually go on where they stopped.
- **Going back:** if devices that share through a coordinator have trouble with sync, set `sync_exchange` to `false` in the config file on all of them. They then sync in the earlier way, and you don't need to install 0.55 again. They still don't sync with a device on 0.55. You don't need to restart the service. Use the same value on all of them: two devices with different values don't sync with each other, and their changes wait. The setting is removed in a later release. To go back to 0.55.3, install it on all devices together.

### Added

- **Sharing several Spaces with a Team:** an admin can select several Spaces, review each one and confirm once. Use **Share Spaces with a Team** under **Sharing**, or `codemem coordinator team share <team> <space...>`. The coordinator has to manage access. A Space in which a device would lose access isn't included unless you select it, and the command names the one that shares it alone.
- **Choosing between copies of a memory:** when a device has more than one copy of a memory, for example in two Spaces, you can choose the one it uses. Choose **Choose a copy…** in the memory's menu in the Feed or under **Devices**, or run `codemem sync duplicates use <id>`.
  - The other copies stay stored and keep syncing, but this device no longer shows them in lists, search or packs. Other devices aren't affected. You can show a copy again in **Devices** or with `codemem sync duplicates show <id>`.
  - Sync then tries the changes again that it couldn't place because of the copies.
  - In a Viewer that other computers can reach, use the command.
- **Projects whose new memories stay on this device:** `codemem sync doctor`, **Health** and the Project's row in **Projects** now name a Project that looks shared although its new memories stay here, with the reason and what to do. Where memories are stored doesn't change.
- **Inviting someone to a Team:** when the coordinator manages access, the review before you create the invitation also lists the Projects in the Spaces shared with the Team, in the Viewer and with `--review`. If codemem can't read that list, the review says so.
- **A person's new device** now also gets the Spaces that are shared with the person directly when they sign in on it. This applies if the person is on a Team that takes all devices and no Team excludes the device. Update the coordinator for this to work.
- **One exchange for each Space:** devices in a coordinator group now sync each shared Space in both directions in one exchange, directly or through a relay.
  - Over a relay, a new memory, an edit or a deletion now arrives with the next sync between two devices that are up to date with each other. Before, it took about five with three shared Spaces.
  - Removals of access now also reach a device that is connected only through a relay, as long as the two devices still share a Space.
  - A change that was skipped because of a second copy of the memory arrives once the copies no longer block it. Before, its author had to edit the memory again.
  - When a Project leaves a Space and comes back, the members get its memories back.
  - `codemem sync doctor` names removals that couldn't be delivered to a device, and memories that are too large to send.
  - **Devices**, `codemem status`, `codemem sync doctor`, `codemem sync peers` and `codemem sync once` say when two devices can reach each other but sync nothing because their settings differ. Both devices say so, and the message names the one that has `sync_exchange` turned off.
  - A device sometimes has to read a Space again from its start. The first time happens right away. If it is needed again within two days, the device waits between an hour and a day. What you ask for yourself, such as resuming a Project, doesn't wait. One device lets another start a Space over at most four times a day.
  - A device whose changes wait for you to choose a copy shows **Waiting for your choice** and counts under **Need attention**.
- **Email invitations** to a Team or a Space are in this release, but turned off. Nobody can be invited this way yet.

### Changed

- **`codemem update check` tells you when a stable release is newer than your prerelease,** and shows the command to switch to it. Before, it called an old beta up to date as long as no newer beta existed. The Viewer's **Health** page shows it too. `codemem update install` and automatic updates still stay on the installed channel.
- **`codemem sync bootstrap` merges the other device's memories with yours.** It removes nothing just because the other device doesn't have it, and no longer needs `--force`. For a device in one of your coordinator groups, it reads every shared Space again from its start, and waits when the other device limits its requests. If it says that not everything arrived, background sync continues the copy. `codemem sync once --peer <id>` continues it right away, and running `bootstrap` again starts over.
- **Access that an admin keeps:** when you remove a person from a Team and keep a device's direct access to a Space, the coordinator remembers it. `codemem sync doctor` and **Devices** no longer list this access as left over, on any admin device. They list it again if the person is later removed from another Team. For access you kept before the update, run `codemem coordinator team remove-person` once more with `--keep-space`.
- **Daily cleanup on Cloudflare:** the coordinator Worker now deletes old sign-ins, sessions and account changes once a day, at 04:23 UTC. Before, this ran only if you had added a schedule. To turn it off, set `crons = []` and deploy. See the [deployment guide](docs/cloudflare-coordinator-deployment.md#scheduled-cleanup).
- **New memories wait while this device can't tell what it may send** in a Space: when its coordinator settings are missing or can't be read, or when its version doesn't know how the Space is managed. `codemem sync once`, `codemem sync doctor` and **Devices** say why and what to do. The memories go out after you fix it. Most deletions still go out in the meantime.
- **Changes that weren't applied:** `codemem status`, `codemem sync doctor` and **Devices** now count deletions separately, and say that the memory is still on this device. A change leaves the list once its author deletes the memory and that deletion is applied.
- The line that says what changed since a Project's last memory pack now looks back through the newest 20,000 packs of all Projects. The memories in a pack don't depend on this.
- The Viewer shows the main action of a dialog or form as a filled button, and actions that remove access or delete something in the warning color.

### Fixed

- **Private memories stay on the device where you wrote them.** This also applies to your own devices and to personal Spaces, where shared memories still sync. Copies that were already sent stay on those devices, even if you change a memory to **Only me**. If you **Forget** such a memory, it is also removed from devices that can still use its Space.
- **A device that already has memories keeps its person** when you open a Team or add-device invitation for someone else. codemem already refused most of these invitations. Now it also counts memories that were saved before sharing was set up, memories without a person, and imported ones that don't say which device they came from. The device's settings and sync don't change.
- **Unreachable devices:** a device that can't be reached no longer delays sync with your other devices by a minute for each of its addresses. Codemem now gives up on an address after at most 23 seconds.
- **Sync with several devices:** when sync with one device stops with an error, background sync, `codemem sync once` and **Sync now** go on to the next device. The error is shown for the device that it happened with.
- **Saving while a new Space is copied:** saving or forgetting a shared memory no longer fails when memories arrive during the first copy of a Space.
- **Deleted memories:**
  - In a Project that moved to another Space, a device that received the author's deletion of a memory no longer takes an older version of it from another device. The rare case under **Known limits** above is a different one and remains.
  - When a device has copies of a memory in two Spaces, a deletion by the memory's author now removes the copy in the Space where it was deleted.
  - A device that gets a deletion as part of a complete copy of a Space now also removes a private copy, or one in another Space.
- **Moved Projects:** an older deletion no longer puts a newer copy of a memory into the Space that the Project moved to.
- **Complete copies of a Space:** one memory that this device can't place, or whose content can't be read, no longer stops the copy. Only that memory is skipped, and `codemem sync unapplied` lists it. The list now also shows a memory or deletion that is held back because this device has a copy of the memory in another Space. Between devices that share through a coordinator, it arrives after that copy no longer blocks it, which can take a day. An update that arrives this way now keeps the memory's creation date, session and file references.
- **Waiting changes:**
  - Sync now finds a deletion that is behind many waiting changes on the other device. This can take more than one sync, and the next one goes on where the last one stopped. `codemem sync once` says when changes are being held back.
  - A change is no longer skipped for good when it stops waiting while the other device reads further ahead.
  - Changes and deletions made while a finished move from 0.51 still held a Space now reach other devices.
- **Removal notices:** a notice that is sent to one device and tells it to remove its copy of a memory now takes effect.
- **Just before sending:** codemem checks a memory again right before it goes out. One that you made private, forgot or excluded in the meantime is held back.
- **Project filters:** the sharing review and the device's settings now show the filter that sync uses.
- **Devices:**
  - It says when a device needs, or may need, a newer codemem, also when only that device can connect to yours.
  - It no longer keeps an old receive error for a device that is connected only through a relay, or shows **Send** as stale when there is nothing to send.
- **Busy database:** a sync that gives up because another process uses the database no longer waits a second time to record the failure. The Viewer pauses for a shorter time.
- **Speed:**
  - Memory packs are built faster in a large database, most of all for a Project with few memories. In a test with 50,000 memories and 600,000 recorded packs, a pack for a Project without memories took about 0.1 seconds instead of 1 second.
  - The Feed refreshes faster when nothing was written since the last refresh.
  - The Viewer waits about a fifth less while sync applies changes.
  - Reading new changes from a long sync history takes less time.
- **Removing a person from a Team:** when the coordinator manages access, an admin can now also remove somebody whom this device has no record of, in the Viewer and with `codemem coordinator team remove-person`. "No longer a member" appears only when the coordinator confirms it. Admins can no longer remove themselves by mistake when this device has them under another ID. The review no longer lists a device that the coordinator has as somebody else's.
- **People with the same name:** the short ID next to a person's name now tells them apart. Before, the dialog for access to a Space showed `identity` for nearly everybody.
- **Adding a person to a Team:** when the coordinator refuses because a device has no matching ownership record, the message now names the device whose owner has to sign in.
- **Adopting a group:** when the coordinator's request limit stops `codemem coordinator group adopt` or `preview-adoption`, the command now says to wait about a minute. When `group adopt` can't check afterwards whether somebody was removed from a Team in the meantime, it says why and when to run `codemem sync doctor`.
- **Unfinished removals:** when removing a person stops halfway, the Viewer and `codemem coordinator team remove-person` now say how many devices may still have access, and how to finish.
- **Viewer on Linux:** a start no longer fails now and then with a message that the port is in use when nothing uses it.
- `codemem coordinator project` and `codemem coordinator device list --removed` now use `CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET` and `CODEMEM_SYNC_COORDINATOR_URL`, like other admin commands.
- Admin commands no longer print the coordinator admin secret when a coordinator's answer repeats it.
- The coordinator reads far fewer records to review a Team change in a group with many Projects. Update the coordinator for this to work.

## [0.55.3] - 2026-12-30

A security update for one dependency. Nothing else changes since 0.55.2.

### Security

- Updated the `ws` WebSocket library from 8.23.1 to 8.23.4, which fixes denial-of-service flaws in it. codemem uses the library for sync through a relay.

## [0.55.2] - 2026-12-30

With this release an admin can give a device a Space again after it lost access, and can add people they already know to a Team or Space without an invitation. Most of it applies to groups whose coordinator manages access.

### Upgrading

- **Order:** update the coordinator first, then the devices that have its admin secret. For Cloudflare deployments, deploy the Worker. There is no new D1 migration. An updated command or Viewer saves no change to who has access to a Space, and includes nobody in a Team, while the coordinator is older. It asks you to update it.
- A change that you previewed before the coordinator was updated has to be previewed again.
- **From 0.55.1 or 0.55.0:** update the CLI and integrations, run `codemem service restart` if you use the service, and reopen your apps. The database doesn't change, so you can go back. From an older version, also follow the upgrade steps of 0.55.0 below.

### Added

- **An admin can give a device a Space again after it lost access,** for example because it was taken out of the Space, left out of a Team, or removed from the group and then rejoined. It works for devices in a group whose coordinator manages access. A device that is blocked, removed, turned off, refused for good or excluded by a Team of the Space still stays out.
  - Use `codemem coordinator domain access <group> <space> --add-device <device>`, or **Change access** in the Viewer.
  - Including a device in a Team, or adding a person to one, gives their devices back the Spaces of that Team that they lost. A device that the Team already includes has **Review lost access** in the Viewer.
  - The preview shows when and how each device lost the Space, whether its person was removed from a Team, and whether its key changed. You confirm once. The device gets the whole Space, including earlier memories. A person who was removed from a Team stays out of it.
  - Rejoining a group alone still gives no Space.
- **Add people:** in **Sharing**, find someone you already know, review what they get, and add them to a Team or Space. If they aren't listed, you can open the Team invitation from the same place.
- **Including a device from a Space's review:** when a change to a Space is held back because a Team hasn't reviewed a device, you can include the device in the Team without leaving the review. The Team and the Space are still saved separately, each after its own review.
- **Keeping direct access:** when you share a Space with a new Team or person, the review lets you choose which of their devices keep direct access, in the same save.
- **Share Project** now has buttons that open the screen where you check who has access or edit the approved remotes, when one of them stops the share.
- The Cloudflare deployment guide now has steps for [restoring a coordinator backup](docs/cloudflare-coordinator-deployment.md#restore-a-backup). A restore undoes blocks, removals and other decisions made after the backup, so they have to be entered again before other devices connect.

### Fixed

- **Changes to several Spaces** now wait when the coordinator limits requests, and then go on. The CLI and the Viewer show how many Spaces are done. Closing the dialog or stopping the command during the wait stops the change, and Spaces that are done stay done. Adding a new Project's record names the limit but doesn't wait.
- **Remaining direct access:** when some direct access couldn't be read or removed, the Viewer reads it again and shows what is left and why. You can finish there, without repeating the change or running a command.
- Team invitation reviews no longer say that no other Projects will be shared when the Team also gets Projects through Spaces. They now say that the list may be incomplete.
- Sharing a Project no longer tells you to change Project settings that codemem can't change.
- The adoption preview now says why `coordinator team connect` would refuse a Team, because of earlier invitations or a connection to another group.

### Changed

- **My Account** now puts **Link Google account** first when the Identity has no Google account, and names the other button **Switch this device with Google**. After a refused switch, the browser says that the device didn't switch.
- The reviews of **Change access** and of a Team's people and devices show short device keys, with the full key under **Full key**. They still say when a key is new.
- `codemem coordinator domain give-back <group> <space>` now lists every enrolled device that lost the Space, and when and how. With device IDs it does the same as `domain access --add-device`. The command of 0.55.0 saves nothing on an updated coordinator and asks you to update.
- `codemem coordinator domain access --json` no longer has `becomes_permanent`, because an admin can undo such a loss.
- The coordinator now records every direct removal of a device's access by an admin, also when the access had already ended.

## [0.55.1] - 2026-12-30

This release sends a coordinator admin secret only to the coordinator it belongs to, and checks this device's sharing records before an admin action gives a device access. The Viewer is also faster on small computers.

### Upgrading

- **Order:** update the coordinator first, then every device that has its admin secret, then the other devices. For Cloudflare deployments, deploy the Worker. There is no new D1 migration after `0067`. For a self-hosted coordinator, update codemem and restart it.
- **From 0.55.0:** update the CLI and integrations, run `codemem service restart` if you use the service, and reopen your apps. The database doesn't change, so you can go back to 0.55.0. From an older version, also follow the upgrade steps of 0.55.0 below.
- **Coordinator admin secret:** if `CODEMEM_SYNC_COORDINATOR_URL` names another address than the one saved with your secret, or you saved a secret without an address, see the first entry under **Changed**.

### Fixed

- **Coordinator sign-in:** a device no longer finishes connecting its account if its enrollment was turned off, or its Team archived, while the last step was being saved. Deploy the Worker for this.
- An admin device with its coordinator admin secret only in `CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET` now notices when its group is adopted, and checks for devices that still have access after a removal. Before, the service did both only with a secret in the config. `codemem sync doctor` now also says when it didn't send the secret, and why.
- **Devices** shows the version of a device that runs an alpha, beta, or release candidate, instead of a dash.
- **Coordinator services in Devices:** a device without the admin secret now lists the relay health probe under **Coordinator services**, instead of **Devices waiting for review**. Update the coordinator for this to work.
- **Coordinator setup in Devices:** a device that has a coordinator URL and group no longer shows **Complete coordinator setup** because it doesn't have the admin secret.
- **Spaces in Sharing:** the list now updates about every 30 seconds while the page is open. After a failed read it keeps the last list and tries again with the next refresh. Before, it showed **Could not load Spaces.** until you clicked **Retry** or reloaded the page.
- **Viewer on a small computer:** reading the Project list and the sharing review uses less CPU, because the Viewer keeps the thread that reads them for 30 seconds instead of starting a new one each time. The rest of the Viewer no longer waits while it counts the memories in each Space.
- **Devices that still have access after a removal or exclusion:** `codemem sync doctor` and **Devices** now name the Team or person that gives the access, and show the command that ends it. Before, the command could leave the access in place. The preview of `codemem coordinator domain access` now names the coordinator, and says why when removing a device ends no access.
- A device that loses a Space and later gets it back now reads that Space again from all of its peers. Before, it could miss memories whose author had left the Space in the meantime.
- **Adopting a group** now notices a removal that was recorded after the preview by a Team that isn't connected to the group. It saves nothing and asks you to run the command again. Update the coordinator for this to work.
- `codemem service start` now names the version of a Viewer that is already running. When it differs from the command's own version, for example after an app with an older codemem started its service during an upgrade, it recommends `codemem service restart`. It doesn't stop or replace the running Viewer.

### Changed

- Codemem now sends a coordinator admin secret only to the address it belongs to, for the secret in the config and the one in `CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET`, also with `--remote-url`. An existing setup keeps working: the secret is recorded for the saved address. A secret typed with `--admin-secret` isn't checked. See the [deployment guide](docs/coordinator-deployment.md).
  - A saved secret goes only to the saved `sync_coordinator_url`. A secret from the environment goes to `CODEMEM_SYNC_COORDINATOR_URL` when that is set, and otherwise to the saved address. If `CODEMEM_SYNC_COORDINATOR_URL` names another address than the one saved with your secret, set `sync_coordinator_url` to it.
  - A saved secret with no saved address isn't sent. Set `sync_coordinator_url` in the config.
  - After accepting an invitation to a new address, run `codemem sync connect <address>` before using an admin secret with it. An address accepted by invitation before this version can't be told apart.
  - If your coordinator moves and keeps its secret, remove `sync_coordinator_admin_secret_bindings` from the config.
- **A direct grant of a Space to a device checks this device's sharing records too,** in the CLI and Viewer. If they keep the device out of that Space, nothing is saved and the message says why.
- **Turning a device on, approving a join request, enrolling a device, making a Space active and unarchiving a group now check this device's sharing records first.** If they exclude a device that would get access back, nothing is saved. The message names the device and the Space and says what to do next. A device without sharing records says that it couldn't check. Before you unarchive a group from a device that has sharing records, update the coordinator (for Cloudflare deployments, deploy the Worker).
- **You can remove a device's access to a Space while its group is archived.** `codemem coordinator domain revoke` now works there on an updated coordinator (for Cloudflare deployments, deploy the Worker). Use it to clear a refusal before you unarchive the group. The removal is permanent.
- `codemem config workspace --json` now reports only the settings that it updated in `config`, instead of the whole saved config. A script that needs other settings can read the file at `config_path`.
- **Review account ownership** on a device without the coordinator admin secret now shows only the details to send your coordinator operator, with a **Copy support request** button. The operator reply box is under **Enter an operator reply**.

## [0.55.0] - 2026-12-29

With codemem 0.55 an admin can let the coordinator manage who has access to a group's Spaces. Today, admin devices decide this from their own sharing records. Moving a group to the coordinator is called adopting it. Once it's adopted, you can share a Space with a whole Team or person, add people to a Team, and choose which of their devices the Team includes. Nothing changes for a group until an admin runs `codemem coordinator group adopt`.

**Adopting a group can't be undone.** Restoring an older copy of the coordinator's database doesn't undo it either, because devices that have seen the adoption keep treating the group as adopted.

### Upgrading

- **Order:** update the coordinator first, then every device that has its admin secret, then the other devices.
- **Coordinator:** for Cloudflare deployments, deploy the Worker. There is no new D1 migration after `0067`. For a self-hosted coordinator, update codemem and restart it. A 0.54.0 coordinator can't preview or adopt a group, and the commands say to update it. After adopting a group, don't go back to an older coordinator.
- **From 0.54.0 or 0.53.0:** update the CLI and integrations, run `codemem service restart` if you use the service, and reopen your apps. The upgrade adds one table to the database (step 49). 0.54.0 still opens the upgraded database, so you can go back to it. 0.55 syncs with 0.54.0, 0.53.0 and 0.52.1.
- **From 0.52.1:** 0.55 upgrades the database directly. **Copy your database first**, and follow [Upgrading from 0.52.1](#upgrading-from-0521) under 0.53.0, including the coordinator upgrade and confirming your devices.
- **From 0.51 or a 0.52 release candidate:** follow [Upgrading from 0.51 or a 0.52 release candidate](#upgrading-from-051-or-a-052-release-candidate) under 0.53.0 as well.

**If you ran a 0.55.0 release candidate:**

- Update every admin device. One on 0.55.0-rc.2 or older still decides about removed people from its own records.
- If you adopted a group with rc.2 and removed anybody from a Team, run `codemem sync doctor` on each admin device before you update it, and end the access that it lists, unless the person should keep it. Run it again after the update, because it can then list more.
- If you adopted a group with rc.2 or rc.3, the update doesn't restore exclusions that the adoption left out. Signing in alone gives such a device nothing, but the next sharing change that names the Team can. Before you make one, check each Team with `codemem coordinator team devices <team>` and exclude any device that shouldn't be in it. Check again after more people have signed in.

### Adopting a group

1. Update the coordinator and every device that has its admin secret. On an admin device with 0.54.0, `coordinator domain revoke` still ends access in an adopted group, and that access can't be given back.
2. On each of the other admin devices, run `codemem coordinator group export-refusals <group> <file>`, and copy the files to the device where you adopt the group.
3. Run `codemem coordinator group preview-adoption <group>`, with `--export <file>` for each file. Settle what it lists as a stop. Check who keeps access and who loses it for good.
4. Run `codemem coordinator group adopt <group>` with the same files. It shows the preview again and asks before it saves. Don't remove anybody from a Team on another admin device while you do this.

Devices on 0.54.0 keep syncing after their group is adopted.

### Added

- `codemem coordinator group preview-adoption` shows who keeps access to each Space, who would lose it for good and why, and what has to be settled first. It changes nothing.
- `codemem coordinator group adopt` adopts exactly what its preview showed, and nobody gets access that they didn't have. It keeps every exclusion of a device from a Team. It names the devices of people who were removed from a Team and would have access after the adoption, and asks about them separately. See the [CLI reference](docs/cli-reference.md).
- **Share a Space with a Team or a person** with **Change access** under **Sharing**, or with `codemem coordinator domain access`. The preview shows who gains and loses access and which devices still need a review.
- **Add a person to a Team** and **choose its devices** in the Team's **People and devices** dialog, or with `codemem coordinator team add-person`, `team devices`, `team include` and `team exclude`. Other admin devices pick up the change while the sync service runs.
- **Share a new Project** with **Share** in the Project's details when the coordinator manages access. This creates a Space for the Project.
- `codemem coordinator team remove-person <team> <person>` removes a person from a Team, as **Remove member** does. When the coordinator manages access, both show what the removal ends before you confirm, and `codemem sync doctor`, `codemem status` and **Devices** list access that is left.
- `codemem coordinator team connect <team> <group>` connects a Team that never sent an invitation to its group. `preview-adoption` says when you need it.
- `codemem coordinator domain fill-coordinator-id` adds the missing coordinator ID to an older Space, which can't be adopted without one. A self-hosted coordinator gets its ID with `codemem coordinator serve --coordinator-id <id>`. See [Fill in a missing coordinator ID](docs/coordinator-discovery.md#fill-in-a-missing-coordinator-id).
- `codemem coordinator domain give-back <group> <space>` gives a Space back to a device that lost it only because a Team left it out or hadn't reviewed it.
- The user guide explains how to use **Sign in with Google** on a device with no browser, through SSH.

### Changed

- When the coordinator manages access, accepting a Team invitation doesn't make the person a member. They sign in on their device, and an admin adds them to the Team.
- When the coordinator manages access, its member list decides whether a removed person's device still has access to a Space. Devices that you excluded or haven't reviewed are still refused.
- When the saved coordinator address changes to another coordinator, codemem removes the saved admin secret and tells you. Set the address first, then add the secret of that coordinator.
- While `CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET` is set and no usable coordinator address is saved, codemem refuses to review or accept an invitation. Unset the variable first.
- The coordinator refuses a save when something in the preview has changed since you reviewed it. When an older codemem tries to change who has access to a Space, or which Space a Project is filed in, the coordinator saves nothing and answers `codemem_update_required`.
- A Viewer that listens on the network shows a Team's people and devices only when `CODEMEM_VIEWER_ALLOW_NETWORK_ADMIN` is set, as it already does for Spaces.
- The sharing screens use plainer words. A Team's button for its devices is now **People and devices**.

### Fixed

- **My Account** offers **Sign in with Google** on a device under review, for example one that Team setup already recorded. Before, it offered only **Review account ownership**, which needs operator access. The coordinator still decides after you sign in.
- After **Sign in with Google** switches a device to your account's Identity, My Account says that sign-in worked.
- A sign-in that the coordinator declines twice with "retry" now says that the device's Identity didn't change. When other users can write codemem's state directory, the message now shows the `chmod` command that fixes it.

### Known limits

- A command that changes many Spaces at once can reach the coordinator's request limit. Before anything is saved, it says that the coordinator couldn't be reached or couldn't answer. During a removal, it names the devices that may still have access. Wait a minute and run it again. A removal of a person who has direct access in more than about 30 Spaces can't finish yet.
- Before the coordinator manages access, a Project that is shared with a Team that excludes a device, and also directly with the person, can reach that device after they sign in.
- In one rare case, an admin device still refuses a removed person's device while your other admin devices sync with it: it had started to end the access and hadn't finished when it learned that the coordinator manages access. `codemem sync doctor` shows direct access that the person's device still has and how to end it.
- The list of access after a removal also shows access that you kept on purpose. A device is missing from it when neither the coordinator nor this admin device knows whose it is.
- An admin device whose config no longer has the admin secret doesn't learn that its group was adopted. If it recorded removals, it keeps refusing those people's devices. Put the secret back until its next sync.
- A Space that was archived when its group was adopted can't be turned active again.
- The adoption preview stops at a Team with more than 500 device choices.

## [0.54.0] - 2026-12-28

Codemem 0.54 replaces secrets in captured activity and says more clearly what happened when sync or Forget can't do something.

### Upgrading

- **From 0.53.0:** update the CLI and integrations on every device, run `codemem service restart` if you use the service, and reopen your apps. The database and the coordinator don't change. 0.54 syncs with 0.53.0 and 0.52.1.
- **From 0.52.1:** 0.54 upgrades the database directly. **Copy your database first**, and follow [Upgrading from 0.52.1](#upgrading-from-0521) under 0.53.0, including the coordinator upgrade and confirming your devices.
- **From 0.51 or a 0.52 release candidate:** follow [Upgrading from 0.51 or a 0.52 release candidate](#upgrading-from-051-or-a-052-release-candidate) under 0.53.0 as well.

### BREAKING changes

- `ingestRawEvents` and `validateRawEvents` in `@codemem/core` now require a scanner. `captureScannerFromConfig()` returns one.

### Added

- codemem looks for secrets in captured prompts, replies, commands and tool output. It replaces each one it finds with a marker such as `[REDACTED:github_pat_classic]`, before it stores the event and before the text goes to the observer model. `secret_scanner` in the config file applies too, for your own patterns or for text replaced by mistake. See [Secrets in captured activity](docs/user-guide.md#secrets-in-captured-activity).
- When a paired device is too old to sync and answers directly, `codemem status`, `codemem sync doctor` and **Devices** in the Viewer name it and say to update codemem on it. A device that can only be reached through the relay still shows the relay error.

### Changed

- Pi memory tools answer like the MCP tools: a memory from another device has `author_check`, and a person's name and ID only when it is `confirmed`.
- Text added to a conversation says `from another device, author not verified` where the Viewer says so. Memories from before author checks keep the label they had.
- When Forget is refused because codemem can't confirm that the memory's device is yours, the message says to forget the memory on that device.
- Forget's confirmation, CLI output and tool description say that the memory's text stays in the database.
- Custom `secret_scanner` rules with `redactGroup` replace the matched position. Before, they could replace the same text earlier in the match.

### Fixed

- Resuming a stopped Project now brings the changes it skipped, also when a sync was running at the time.
- `codemem sync unapplied` lists a memory that failed the author check once for each device that sent it, and the entry ends when the memory arrives from its writer. Entries that 0.53.0 listed twice stay until they end or you mark them as seen.
- Restarting the Viewer no longer gives a received memory a new update time although nobody edited it.
- OpenCode no longer drops a usage record when the database is busy.
- `codemem status` and `codemem sync doctor` report one more kind of missing database trigger, and `codemem maintenance database repair-triggers` restores it.
- The user guide's repair steps say when `codemem memory import` refuses the file.

### Known limits

- **The secrets check doesn't find every secret.** Short values of unknown formats, passwords given as a separate argument, values that look like names in code, cut-off private key blocks, folder and Project names, and the IDs, times and field names of an event get through. So can the file that a hook or plugin keeps while the Viewer is unreachable. Events stored before the upgrade stay unchanged in the database. Rotate a secret that appeared in a session.
- **Forget doesn't erase.** The memory's text stays in the database, on this device and on devices that receive the deletion, and codemem has no command that erases it. Earlier copies may still be readable on other devices.
- **A teammate's memory still arrives only from the teammate's own device.** Letting other members pass it on needs the writer's signature on it, and that change is moved to a later release.

## [0.53.0] - 2026-12-27

Codemem 0.53 checks who wrote a memory that arrives from another device.

### BREAKING changes

- **Copy your database before you upgrade.** Codemem makes no backup by itself, and once 0.53 has upgraded a database, 0.52.1 and earlier versions can't open it.
- **Confirm your devices once.** Until you confirm your other device, its memories don't count as yours here, so you can't forget them or make them **Only me**.
- **Fewer devices can deliver a memory.** A memory arrives from the device that wrote it, or from one you confirmed as yours if you wrote the memory.
- **Without a coordinator, accept each pairing made before 0.53 again** on each of the two devices with `codemem sync pair --accept`. `codemem sync doctor` lists the ones waiting. No memories move between devices paired this way yet.
- `@codemem/core` no longer exports `reassignProjectScopeInventoryProject` or `ReassignProjectScopeInventoryProjectResult`.

### Upgrading from 0.51 or a 0.52 release candidate

With a coordinator, devices on 0.51, or on a 0.52 release candidate up to rc.5, don't sync with updated devices until they are updated too. Their pairings stay and nothing needs repair. Changes made in the meantime arrive after the update.

### Upgrading from 0.52.1

1. Quit apps running a codemem MCP server. Run `codemem service stop` if you use the service, and close other Viewers and sync processes that use the same database. The upgrade needs the database to itself.
2. Copy the database. These commands work in fish, bash and zsh. Change the paths if you use `--db-path` or `CODEMEM_DB`.

   ```fish
   sqlite3 "file:$HOME/.codemem/mem.sqlite?mode=rw" ".backup '$HOME/.codemem/mem.sqlite.before-0.53'"
   sqlite3 "file:$HOME/.codemem/mem.sqlite.before-0.53?mode=rw" "PRAGMA quick_check" "SELECT count(*) FROM memory_items"
   ```

   Upgrade only if the second command prints `ok` and then the number of stored memories. Don't add `-readonly`: it can leave an empty copy that passes the check.
3. **Upgrade the coordinator first** if you run one. For Cloudflare deployments, apply D1 migration `0067` and update the Worker. A self-hosted coordinator adds its new tables when it starts.
4. Update the CLI and integrations on every device, start the service again and reopen your apps. Reload any Viewer page that was open.
5. Confirm your devices, on each of them, in **Devices → Confirm devices** or with `codemem sync peers confirm`. Compare the fingerprint first. A confirmed device can change your shared memories, and other members get those changes as yours. Unpairing it stops further changes and doesn't undo the ones it made.

**Going back to 0.52.1:** stop codemem, move the upgraded database aside together with its `-wal` and `-shm` files, and put your copy in its place. What was captured or changed since the copy is lost, pairings and filters included. To take memories captured since then with you, first run `codemem memory export --all-projects` on 0.53 and import the file on 0.52.1. That works only if none of your memories came from another device that nobody confirmed. Otherwise 0.52.1 imports nothing and shows `Unsupported export version: 1.1`.

### What the author check changes

- The Feed shows a person's name only when it's confirmed. Memories you already have say **Author not checked** until their next version arrives. New ones from a device nobody confirmed say **From device …, not verified**.
- MCP answers that return a memory's fields, and `codemem memory show --json`, add `author_check` for a memory from another device, and give a person's name and ID only when it is `confirmed`.
- A teammate's memories show their name once you assign their device to them in **Devices**, which needs the coordinator's admin secret. Searching by person misses memories without a confirmed name.
- A change that fails the check isn't applied. `codemem sync unapplied` lists it, and the device that sent it shows as **Incomplete**. Confirming a device or approving its new key makes the next sync read refused changes again. A memory arrives only if the sending device still has it.
- You can also confirm a paired device that has no assignment here, under **Other paired devices**.
- You can forget, move or make **Only me** a memory that your own device wrote when its device field is missing or wrong. Forgetting can't be undone.
- If you assign one of your devices to somebody else in **Devices**, memories from it that named another person no longer count as yours. An assignment made by the coordinator, an invitation or a Team setup doesn't end that until you assign it in **Devices**.

### Added

- When a group's coordinator disables, removes or blocks a device, that device hides the memories it received in the group's Spaces once it notices at a refresh. Nothing is deleted, and they come back after the group accepts the device again. This needs a 0.53 coordinator with an `https://` address.
- `codemem sync unapplied` lists changes that couldn't be applied. The list starts at the upgrade and isn't complete, and marking an entry as seen doesn't apply it.
- `codemem status` and `codemem sync doctor` report a database that is missing one of codemem's triggers, and `codemem maintenance database repair-triggers` repairs it. The affected devices ask to be confirmed again.
- The OpenCode and Pi plugins check the memories they added to a conversation again before every model request, and take out a block when one of them was edited, forgotten or can't be read any more. The model provider then reads the conversation after that point again at full price. A turn takes longer without a running Viewer.
- `codemem pack`, the MCP tools and the Viewer's pack request give out nothing when a memory changes while the answer is built. Ask again.

### Changed

- Only an admin can turn a disabled device back on. Accepting an invitation, approving a join request or enrolling the device again no longer does it.
- On a device that was removed from sharing, **Sync now** and `codemem sync once` no longer contact peers that the coordinator provided. Devices you paired directly still sync.
- A snapshot update whose version can't be read is left out, and the rest applies.
- `codemem memory import` refuses a whole file, before writing anything, when a memory has a time that isn't a date and time.
- After an import, a memory from a device nobody confirmed stays on the importing device until its author changes it.
- Semantic search runs on Transformers.js 4.3.2 and ONNX Runtime 1.30.0, with the patched `sharp` library. Existing embeddings are reused with the default model. With a custom model, some non-English text can be tokenized differently. An install that locks `sharp` 0.35.4 needs its lockfile updated.

### Fixed

- A memory you forgot, removed from this device or made private no longer comes back from an older version on another device.
- Sync no longer stops at a memory whose concepts or file list has an entry that isn't text.
- After a memory moves between Spaces twice, a device keeps receiving later changes.
- `codemem sync peers remove <device> --db-path <file>` now uses the named database. Earlier versions ignored the path and used the default one.
- A group no longer gets stuck after an admin turns a device off and on. On a group that is already stuck, do it once more with a 0.53 coordinator.

### Known limits

- Applying a full copy of a Space is slower with the check on. One test with 2,001 items took 2.3 seconds instead of 1.4.
- `codemem sync unapplied` can keep an entry for a memory that is already here, when another device offers a copy that only adds a name, or an older version. The sending device shows **Incomplete** until you dismiss the entry.
- A teammate's memory can't arrive through a third device. The teammate's own device has to be reachable.
- Shared memories from before 0.46 don't reach a new device. Devices that have them keep them.
- An older edit from somebody else is dropped if it arrives after you made the memory private or moved it. Ask them to change it again.
- When a memory moves between Spaces twice, it can stay missing on a device until its author edits it, or sync can pause for that Space until the old copy is gone.
- If you change the coordinator's address and a group then refuses this device, memories received under the old address stay visible until a refresh with the new address works. In a group with more than 500 shared devices or Spaces, they stay hidden after the device is accepted again.
- Codemem doesn't say how quickly a removed device stops exchanging with other devices.

## [0.52.1] - 2026-12-25

Upgrade for two fixes: a sync reset no longer removes memories that no other device has received, and duplicate cleanup no longer hides a readable memory behind a copy marked deleted.

### Upgrading from 0.52.0

Update the CLI and integrations on each device and restart them. There are no database or coordinator migrations. If you run a coordinator, update it too so that it refuses the two reserved Space IDs.

### Fixed

#### Sync

- A sync reset no longer removes memories that no other device has received.
- A snapshot with an unreadable memory is now refused, and sync asks for it again, instead of leaving the memory out.
- Pulls that contain a malformed change, and sync runs in which every device fails, no longer look successful.
- A snapshot no longer leaves a memory out because this device's Project records are older than the sender's.
- Applying another device's changes now waits its turn instead of failing with `database is locked`.
- After a change fails to apply more than once, background sync waits longer between tries.
- Excluded Projects now also apply to memories whose session names no Project.
- When a memory's author deletes it, your copy is now removed even if you have since excluded its Project.
- A device whose memories are held back by a pairing's Project filter is no longer told the Project's name.
- The two Space IDs that every device keeps for itself are reserved, and Project records that name them are ignored.
- Error text from the coordinator and relay is kept out of the service log.

#### Duplicate cleanup

- `maintenance memory deduplicate` no longer hides a readable memory behind a copy marked deleted.
- It also leaves a pair alone when either memory is forgotten or changes while the command runs.

#### CLI, Viewer and integrations

- A local database that won't open is now reported as that, and a database upgraded by a newer codemem asks you to upgrade.
- `serve start` no longer says a Viewer is running when another program holds the port.
- Forget gives the same advice and error codes in the CLI, Pi and MCP.
- `redact-secrets` now says when it couldn't finish because a memory changed.
- Deleting a Project record no longer needs the local database after you confirm.
- The Pi help now uses the registered tool names.
- The Sharing review, and the list shown before you join a coordinator, no longer count memories that sync holds back from a device.

### Removed

- Three Viewer API routes that nothing in codemem called: creating an invite (`/api/sync/invites/create`) and the two `recipient-policy` projection and migration routes. Some unused exports of `@codemem/core` are also gone, including `migrateRecipientPolicyIntent` and the sync capability helpers.

## [0.52.0] - 2026-12-24

Codemem 0.52 introduces **Learning**, lets you correct individual passages in memories and shows you who receives each Project’s memories. It also speeds up the first lookup on large stores and improves search in Chinese, Japanese and Korean.

### BREAKING changes

- **Back up each device database before upgrading.** First startup upgrades the database to step 37. Older clients can’t safely use it. A memory export leaves out pairings and pending changes.
- **With a coordinator, choose a Space for each Project after upgrading.** A Project without one doesn’t sync, and new memories stay on the device that wrote them, until an admin chooses its Space in **Projects**.
- **Upgrade both ends of every sync connection.** Codemem no longer supports unencrypted sync or legacy HTTPS peer connections, even with `sync_allow_legacy_plaintext`. Keep your pairings. If a peer has only an `https://` address, use its direct `http://` listener address or a relay. Codemem authenticates and encrypts the connection before exchanging memories. Keep HTTPS for the coordinator.
- **Check the device and Space before revoking access.** Once the coordinator records the revocation, you can’t re-add that device to that Space in 0.52.
- The `codemem sync migration` commands are gone. Update scripts that use them. With a coordinator, each Project’s record now determines its Space.

### Updating from 0.51.0

1. Quit apps running codemem MCP servers. Run `codemem service stop` if you use the service. Close other Viewers and sync processes using the same database. Make a private SQLite backup of the file each installation uses.
2. **Upgrade the coordinator first** if you run one. Back it up before updating. For Cloudflare deployments, apply D1 migrations `0061` through `0066` and update the Worker. Older coordinators can’t verify the recipients you reviewed.
3. Update the CLI and integrations on every device. Restart the service with `codemem service start` if applicable, then reopen your apps. If the database is busy, close the remaining clients and retry. If codemem asks for a new file, keep the original and [restore a separate copy with write-ahead logging](https://github.com/kunickiaj/codemem/blob/v0.52.0/docs/user-guide.md#if-codemem-asks-for-a-new-database-file).
4. In **Projects → Choose Space**, have a coordinator admin review the devices and Git remotes for each Project. Check the Project filters on both ends of each pairing. Sync again and verify recent memories and redactions on the intended devices before pruning history.

### Temporary sharing restrictions

- **Share exact Projects** is paused for new invitations, acceptance, unfinished setup and retries. Existing active shares continue. Older owner devices can still finish an acceptance they recorded. A Team invitation shares every Project in that Team.
- Project renames, moving memories between Projects and changes to folder assignments are paused. Existing assignments still work. **Choose Space** changes the coordinator’s Project record separately.
- **Memories shared before Spaces** is read-only. For eligible copies, **Feed → Remove from this device** hides the copy locally and keeps an inactive record. Other devices keep their copies.
- With a coordinator, **Feed** won’t save a shared correction until the device has a matching Project record. Confirm the Space and approved Git remotes, sync and reopen the memory. Older shared memories with no recorded Git remote can’t qualify.
- If a memory and its session name different Projects, codemem stops sending its text, even to your other devices. Recipients keep existing copies. You can still read the memory, correct a private copy or use **Forget**. You can’t correct a shared copy or resolve the conflicting names in 0.52.

### Known issues

- A successful sync can leave captures and redactions waiting for the first Project record. Other devices may still show the original text. Pruning history early can prevent delivery. Approving a remote later won’t automatically resend changes that sync already skipped.
- If a Project moved out of a Space and back before upgrading, an older removal notice arriving last can remove an authorized copy. A retry may not restore it. Keep your backup and check each receiving device.
- If completed and unfinished invitations overlap, a new device may miss a Project whose approval can’t be verified. Check the Project on that device. Existing devices keep their access.
- Access changes take effect as devices refresh. A device may retain access while codemem verifies its owner. Removing direct access doesn’t remove independent Team access. Check both before assuming sharing has stopped.

### Rollback

Stop the clients and keep the upgraded database separately. Restore the pre-upgrade backup for use with 0.51.0. The restored copy won’t include changes made after the backup.

### What’s new

#### Learning (experimental, opt-in)

Adaptive learning is off by default. Turn it on in **Learning** in the local Viewer to review proposed lessons alongside the memories they came from. You can correct a lesson or narrow where it applies before approving it. For example, you can keep a convention specific to one repository instead of treating it as a personal preference everywhere.

- **Background comparisons** can send pairs of new observations from the same repository to your configured provider with your permission. Only observations created after you opt in qualify.
- **Automatic corrections** require separate approval. If a repository’s `.nvmrc` now pins a different Node.js version, OpenCode 2 can use the verified version in recalled guidance without editing the stored memory.
- **Interactive training** is optional. In OpenCode Desktop or the OpenCode 2 terminal, review recalled memories on demand or choose **Active** for selected turns and **Intensive** for every eligible turn. Ratings stay on your device, even for shared memories.

#### Correct a passage in Feed

When one sentence in a memory is wrong, select it and compare the replacement with the original before saving. For shared memories, **Feed** shows who could receive the edit and checks again when you save. Forgetting or redacting the memory clears its correction history on this device.

#### See who receives each Project’s memories

Open **Sharing → Spaces** to see the devices in each Space and how many shared memories it holds for each Project. **Split Projects** flags Projects whose memories are spread across Spaces.

With a coordinator, an admin can choose one Space and approve Git remotes for each Project. **Choose Space** previews who gains or loses access. If one device replaces another before you confirm, codemem asks for a fresh preview even though the count is unchanged. The CLI offers the same review through `codemem coordinator project`.

The Space previously labeled **Local only** now appears as **Paired devices** without a coordinator or **This device only** with one. The label describes who can receive shared memories. It doesn’t change access.

#### Faster lookups and better multilingual search

On a 13 GB store, the first lookup after an idle period took 3–4 seconds, down from 17–19 seconds. Viewer database setup on that store dropped from 11.6 seconds to under 2. Downloaded embedding models now load offline.

Search can match parts of Chinese, Japanese and Korean words when an exact token doesn’t match. It also finds Katakana words that contain a long-vowel mark.

#### OpenCode across multiple checkouts

On macOS and Linux, one local Viewer can serve OpenCode 2 sessions in different Git checkouts. Each session uses its own checkout for reviews and corrections. Desktop and the terminal show **Looking up memories…** when recall takes more than a second.

OpenCode’s default memory budget increases from 800 to about 1,200 tokens per automatic injection. Set `CODEMEM_INJECT_TOKEN_BUDGET=800` to keep the previous limit.

### Fixed

- **Forget** saves the deletion and its sync record together. Retrying a confirmed deletion preserves its original timestamp. Codemem no longer reuses removed memory numbers, so delayed requests can’t delete newer memories with those numbers.
- Sync leaves private text out of Team snapshots and stops sending prepared responses when it detects that a device has lost access to the Space.

### Thank you

Thanks to **@rockszq** for their first contributions! They improved [search for Chinese, Japanese and Korean text (#3254)](https://github.com/kunickiaj/codemem/pull/3254) and [folder mapping tests (#3453)](https://github.com/kunickiaj/codemem/pull/3453).

**[Full changelog: 0.51.0 → 0.52.0](https://github.com/kunickiaj/codemem/compare/v0.51.0...v0.52.0)**

<details>
<summary>0.52 prerelease archive (rc.1–rc.5)</summary>

These notes describe individual test releases. For current upgrade instructions and known issues, use the 0.52.0 section above.

**0.52.0-rc.5 · 2026-12-22**

The first start updates the database to step 33. After that, rc.4 and earlier cannot open it, so upgrade every codemem install that uses the same database.

### Added

- With training on in **Active** or **Intensive** mode, OpenCode Desktop and the OpenCode 2 terminal can show a feedback card after a turn. The card offers **Helpful**, **Not helpful**, **Correct** and **Skip**. It never takes focus from the prompt and adds no model request. **On demand** stays manual. ([#3678](https://github.com/kunickiaj/codemem/pull/3678), [#3681](https://github.com/kunickiaj/codemem/pull/3681), [#3697](https://github.com/kunickiaj/codemem/pull/3697))
- OpenCode Desktop and the terminal show "Looking up memories…" when a memory lookup takes longer than one second. ([#3716](https://github.com/kunickiaj/codemem/pull/3716))
- **Feed** shows who could receive a correction to a shared memory before you save it, and checks again when you save. ([#3686](https://github.com/kunickiaj/codemem/pull/3686))

### Changed

- Training covers every memory you can read, including historical, shared and synced memories and older stored formats. Your setting does not change, and ratings stay on this device. ([#3675](https://github.com/kunickiaj/codemem/pull/3675), [#3682](https://github.com/kunickiaj/codemem/pull/3682), [#3712](https://github.com/kunickiaj/codemem/pull/3712))
- Rated turns stay in your history until you delete or undo the ratings, and history names each rated memory. Turns without a rating still expire after 90 days. ([#3702](https://github.com/kunickiaj/codemem/pull/3702))
- **Learning** shows whether a lesson is a personal preference, a project convention, someone else's preference or a fact. A personal preference and a project convention can no longer replace each other. ([#3676](https://github.com/kunickiaj/codemem/pull/3676), [#3698](https://github.com/kunickiaj/codemem/pull/3698))
- Recalled memories carry a label when codemem cannot confirm that you wrote them. ([#3700](https://github.com/kunickiaj/codemem/pull/3700))
- Editing or forgetting one memory no longer removes your ratings of other memories from the same turn. ([#3679](https://github.com/kunickiaj/codemem/pull/3679))

### Fixed

- On a 13 GB store, the first memory lookup after an idle period took 17 to 19 seconds. It now takes 3 to 4 seconds. Slow first lookups could also leave out semantic matches. ([#3715](https://github.com/kunickiaj/codemem/pull/3715))
- Building a pack on a large store does less work when many memories match common words, or when recent packs contain memories you can no longer see. ([#3717](https://github.com/kunickiaj/codemem/pull/3717), [#3718](https://github.com/kunickiaj/codemem/pull/3718))
- Starting the Viewer on a large store takes less time. Database setup on the same store went from 11.6 seconds to under 2. ([#3708](https://github.com/kunickiaj/codemem/pull/3708))
- OpenCode waits up to 20 seconds for a slow lookup instead of repeating it through the CLI, so those turns can be rated. ([#3709](https://github.com/kunickiaj/codemem/pull/3709))
- Clearing out old lookup records no longer blocks other writes for several seconds. ([#3710](https://github.com/kunickiaj/codemem/pull/3710))
- Many turns with recalled memories could not be rated. This affected turns whose context ended with an empty section, turns that left out repeated memories, and turns soon after a Viewer restart. ([#3703](https://github.com/kunickiaj/codemem/pull/3703), [#3704](https://github.com/kunickiaj/codemem/pull/3704), [#3720](https://github.com/kunickiaj/codemem/pull/3720))
- You can rate a shared memory again after losing and regaining access to it. ([#3701](https://github.com/kunickiaj/codemem/pull/3701))
- In OpenCode Desktop, the review menu entry is no longer cut off, **Correct** moves focus to the correction field, an open review survives switching windows, and the plugin prompt shows the installed version. ([#3699](https://github.com/kunickiaj/codemem/pull/3699), [#3711](https://github.com/kunickiaj/codemem/pull/3711), [#3713](https://github.com/kunickiaj/codemem/pull/3713))
- Review panels say when there is nothing to rate, and explain why turns from before training was turned off cannot be rated. ([#3685](https://github.com/kunickiaj/codemem/pull/3685), [#3706](https://github.com/kunickiaj/codemem/pull/3706), [#3714](https://github.com/kunickiaj/codemem/pull/3714))
- An embedding model that is already downloaded loads without a network connection. ([#3707](https://github.com/kunickiaj/codemem/pull/3707))
- Private memories captured before identity setup sync to your other devices. ([#3688](https://github.com/kunickiaj/codemem/pull/3688))
- Search finds Katakana words that contain a long-vowel mark. ([#3689](https://github.com/kunickiaj/codemem/pull/3689))

**0.52.0-rc.4 · 2026-12-21**

### Changed

- **Projects** shows long lists of blocked repairs and split Projects as a count that you can expand, so search and the Project list stay near the top. ([#3664](https://github.com/kunickiaj/codemem/pull/3664))
- **Projects** adds a row's detail controls only when you expand it, and keeps your draft selection when you collapse it. ([#3666](https://github.com/kunickiaj/codemem/pull/3666))
- **Sharing** keeps unsaved edits when you switch between the account, Team and Identity panels. ([#3665](https://github.com/kunickiaj/codemem/pull/3665))
- **Learning** puts lessons and training before settings. Comparison limits and delivery preferences open on demand. ([#3670](https://github.com/kunickiaj/codemem/pull/3670))
- **Devices** and **Advanced** show sync status and the next action without repeating setup instructions. ([#3671](https://github.com/kunickiaj/codemem/pull/3671))
- **Health** says why pack data is missing, shows measured totals including zero, and hides metrics that have no data. ([#3667](https://github.com/kunickiaj/codemem/pull/3667))
- **Settings** uses headings and dividers instead of nested cards, and Viewer cards appear without an entrance animation. ([#3668](https://github.com/kunickiaj/codemem/pull/3668))

### Fixed

- Opening **Projects** could block the Viewer while it worked out which Projects are split. That work now runs in the background. ([#3660](https://github.com/kunickiaj/codemem/pull/3660))
- **Projects** shows generated folder names in full when the same name is already visible in a matching local path. **Split Projects** keeps its rows during a refresh and offers **Retry** if it fails. Cached offline rows no longer offer **Choose Space**. ([#3661](https://github.com/kunickiaj/codemem/pull/3661))
- **Back** in the **Feed** correction editor restores the passage you selected. Feed cards lift on hover only with a mouse or trackpad and motion turned on. ([#3662](https://github.com/kunickiaj/codemem/pull/3662))

**0.52.0-rc.3 · 2026-12-21**

### Added

- OpenCode registers each session's checkout with the local Viewer, so one Viewer serves OpenCode sessions from different checkouts. Learning reviews, training and delivery stay with the session that started them. With an older Viewer, OpenCode keeps ordinary recall. ([#3657](https://github.com/kunickiaj/codemem/pull/3657), [#3658](https://github.com/kunickiaj/codemem/pull/3658))

### Changed

- **Learning** keeps the review mode options and feedback history on screen while a mode change saves. If the save can't be confirmed, it shows the last saved mode and asks you to refresh. **Save limit**, **Refresh feedback** and **Refresh Learning** use the same button style. ([#3654](https://github.com/kunickiaj/codemem/pull/3654))
- **Learning** lists standing instructions and refreshes its review queue faster on large stores. ([#3652](https://github.com/kunickiaj/codemem/pull/3652), [#3655](https://github.com/kunickiaj/codemem/pull/3655))

### Fixed

- **Learning** finds the branch and Project of a linked Git worktree. It used to look for `.git/config` inside the worktree. ([#3653](https://github.com/kunickiaj/codemem/pull/3653))
- The Viewer's health check no longer waits while another program writes to the database. Under that load, the Viewer can skip recording that a pack was used, and the pack ledger reports that its storage is unavailable. ([#3656](https://github.com/kunickiaj/codemem/pull/3656))
- A device refused a peer's whole sync batch for a Space when it held another copy of one of that peer's memories in a Space the peer can't write, so the Space stopped syncing between them. The device now applies the rest of the batch. If the memory's ID shows that peer wrote it, the device saves the update in the peer's Space and leaves the other copy as it is. Otherwise it skips only that update and logs it as refused. ([#3649](https://github.com/kunickiaj/codemem/pull/3649))
- A device that still held a memory's older copy after the memory moved to another Space served that copy in the old Space's first sync. A device that only belonged to the old Space could receive a memory that had moved out of it. The device now leaves the older copy out. ([#3650](https://github.com/kunickiaj/codemem/pull/3650))

**0.52.0-rc.2 · 2026-12-20**

### Added

- **Feed** lets you correct a passage in a memory. Select the text, compare the replacement with the original, and confirm. The preview explains who receives a shared edit. This device keeps the text before and after each correction and clears it when you forget or redact the memory. ([#3641](https://github.com/kunickiaj/codemem/pull/3641), [#3642](https://github.com/kunickiaj/codemem/pull/3642))

### Changed

- **Learning** groups the settings that apply to the whole device and shows which delivery options are available. Project search filters as you type, tells apart Projects with the same name, and starts with Projects that have visible lessons. **Show all projects** lists the rest. ([#3639](https://github.com/kunickiaj/codemem/pull/3639))
- **Learning** shows placeholders while slow requests load, and you can retry settings and lessons separately. A message confirms each saved preference. ([#3640](https://github.com/kunickiaj/codemem/pull/3640))
- **Learning** reviews show the original passage beside the proposed change and explain what a rating does. You can correct a lesson or narrow where it applies before you approve it. ([#3644](https://github.com/kunickiaj/codemem/pull/3644))

### Fixed

- The **Projects** screen shows local folder paths in full instead of hiding parts of temp-folder and worktree names as `[redacted]`. ([#3638](https://github.com/kunickiaj/codemem/pull/3638))
- OpenCode applies `CODEMEM_PROJECT` only to sessions in the folder it started in and the folders below it. One OpenCode process serves every folder you open, so a value that direnv set for one checkout used to name every other checkout's memories and file them into that Project's Space. ([#3645](https://github.com/kunickiaj/codemem/pull/3645))

**0.52.0-rc.1 · 2026-12-20**

### Added

- **Sharing** lists the Spaces this device belongs to, with the devices in each Space and its shared memories by Project. It also lists Projects kept on this device only. ([#3537](https://github.com/kunickiaj/codemem/pull/3537))
- `codemem maintenance project relabel` renames older memories that carry a folder, worktree, or branch name to their Git remote's name, the name capture now uses. It renames only memories this device wrote in sessions that stay on this device, previews by default, and keeps names someone appears to have chosen.
- With a coordinator, each Project has one record that names its Space and the Git remotes approved for it. Every device files the Project's new memories into that Space, sends and accepts them only there, and moves the memories it wrote when the record changes. In **Projects**, the **Space** column shows each Project's Space, and on a device that holds the coordinator admin secret, selecting the Space name opens **Choose Space**, which previews and applies a change. `codemem coordinator project list`, `set`, `delete` and `review` do the same from the CLI. See [Choose a Project's Space](docs/cli-reference.md#choose-a-projects-space). ([#3569](https://github.com/kunickiaj/codemem/pull/3569)–[#3611](https://github.com/kunickiaj/codemem/pull/3611))
- **Split Projects**, above the Projects table, lists each Project whose memories on this device sit in more than one Space, with a suggested Space. ([#3616](https://github.com/kunickiaj/codemem/pull/3616), [#3618](https://github.com/kunickiaj/codemem/pull/3618))

### Changed

- Memories marked **Only me** file with their Project's Space like its other memories. Sync still never sends them to another device. ([#3636](https://github.com/kunickiaj/codemem/pull/3636))
- In **Projects**, optional sharing suggestions collect under one line above the table, and the **Sharing review** card lists only items that need a decision. On a device with the coordinator admin secret, the Space name opens **Choose Space**. Each row has one **Show details** button, and the details no longer repeat the row. ([#3632](https://github.com/kunickiaj/codemem/pull/3632)–[#3634](https://github.com/kunickiaj/codemem/pull/3634))
- **Save Space** is hidden for a Project that has a coordinator record. ([#3623](https://github.com/kunickiaj/codemem/pull/3623))
- **Share exact Projects** refuses a Project with no Git remote. ([#3627](https://github.com/kunickiaj/codemem/pull/3627))
- `codemem coordinator project set --source-space <space>` notifies a Space the admin device can't see. `review` prints it for each Space where this device's own memories sit. ([#3631](https://github.com/kunickiaj/codemem/pull/3631))
- OpenCode now allows about 1,200 tokens per automatic memory injection, up from 800. Set `CODEMEM_INJECT_TOKEN_BUDGET=800` to keep the previous limit.
- Codemem now tests its OpenCode 2 integration with the 2.6.4 CLI, client and plugin SDK. OpenCode 1 support continues.
- The device's own Space, shown as **Local only** until now, is named for who receives it. Without a coordinator it is **Paired devices**, because devices paired with `codemem sync pair` receive its shared memories. With a coordinator configured it is **This device only**. Stored data does not change.
- `codemem sync migration plan`, `move`, `cancel` and `refile` are removed, and devices ignore `"sync_space_migration": "on"`. A Project's record decides its Space. A device that upgrades during a Space move drops the move and resumes syncing that Space. ([#3617](https://github.com/kunickiaj/codemem/pull/3617))

### Fixed

- A device refuses a memory marked **Only me** that another device sends through any Space other than its author's personal Space. Bootstrap refuses a snapshot that holds one. ([#3637](https://github.com/kunickiaj/codemem/pull/3637))
- A device moves its memory out of a coordinator Space it's still in only after that Space has been notified, so other members drop their copies. ([#3631](https://github.com/kunickiaj/codemem/pull/3631))
- The record preview counts copies with no recorded author, and rewriting a Project's current record finishes a split. ([#3631](https://github.com/kunickiaj/codemem/pull/3631))
- Sharing a Project whose existing memories can't be sent still records the Project, so its new memories go to the shared Space. ([#3627](https://github.com/kunickiaj/codemem/pull/3627))
- Before a Project changes Space, the preview applies the sending device's own Project filters, under the Project name that sync uses, and names the devices those filters keep out. When another device might still pass on a copy, the preview asks you to review the change instead of reporting no change. ([#3441](https://github.com/kunickiaj/codemem/pull/3441))

### Documentation

- ADR 0008 Phase 4: Spaces decide who receives ordinary shared memories. A Project belongs to one Space, and its memories follow it. Existing Team device modes don't change. Per-Project extra devices, invitations across groups, and automatic moves from Teams to Spaces are deferred. ([#3441](https://github.com/kunickiaj/codemem/pull/3441))

### Upgrade notes: coordinator

- Apply coordinator migrations 0061–0066 and redeploy the Worker before upgrading devices.

### Upgrade notes: giving each Project the right devices

These steps use commands that already exist. An agent can follow them for its user, and it should show the user the result of each preview before changing anything.

1. **Decide which devices should receive each Project.** Codemem names a Project after its Git remote, so every checkout and worktree of a repository is one Project. A repository called `dotfiles` is the Project `dotfiles`, even if your checkout folder has another name.
2. **Create a Space for each set of devices you need.** For example, a repository you use on personal and work machines needs a Space that holds all of those devices: `codemem coordinator domain create <group> <space-id> --label <name>`, then `codemem coordinator domain grant <group> <space-id> <device-id> --effect-id <unique-id>` for each device, with a new unique ID for each grant. Check the result with `codemem coordinator domain members <group> <space-id>`.
3. **Set the Project's Space.** On the device that holds the coordinator admin secret, open **Projects** and select the Project's Space name. Pick the new Space and the repository's remotes. Read the preview: it lists the devices, people and Teams that start or stop receiving the Project's memories, and the memories that move. After you confirm, each device moves the memories it wrote on its next sync, and new memories from that repository go to the new Space. The coordinator holds the change while a device in either Space runs an older codemem. **Split Projects** on each device, or `codemem coordinator project review`, lists the Projects still in more than one Space.
4. **Check per-device Project filters.** A pairing's `--include` list can still block the Project, so add the Project name the preview shows on both devices of each pairing. Filters that only allow older names, such as a checkout folder name, block it.
5. **Before you remove a device from a Space, let it sync after the last change to its Projects' Spaces,** so it moves the memories it wrote. A device that leaves a Space can no longer edit or move the memories it wrote there. Its copies of other devices' memories in that Space are removed.
6. **Remove the device:** `codemem coordinator domain revoke <group> <space-id> <device-id> --effect-id <unique-id>`. On its next coordinator refresh, the device marks the Space archived and stops syncing it. Its own membership row can still read `active`. Access checks ignore that row once the Space is archived.

### Known issues

- When a device holds an extra copy of a memory in a Space that the sender doesn't belong to, it refuses the sender's whole batch for the Space that memory moved to, and that Space stops syncing. `codemem sync attempts` shows `inbound scope rejected:sender_not_member`. Until a fix ships, remove the extra copy on the receiving device, or ask for help in an issue.
- The first sync between two devices that have never synced can bring back older copies of memories that have since moved, as second copies in the old Space. Before you pair two devices for the first time, make sure neither one still holds copies in a Space the memories have left.
- When a device removes its copy of a memory locally, it doesn't send that delete to the other devices in the Space, so they keep their copies.

</details>

## [0.51.0] - 2026-12-13

0.51.0 fixes a Space migration that left a second live copy of moved memories on other devices, and removes the 0.50.0 beta's automatic Project moves. `codemem sync migration move` is now the only way to move a Project out of a Space. Devices that already hold such a duplicate retire it once after upgrading. The coordinator is already deployed at this version.

### Fixed

- After `codemem sync migration move`, a device that received the moved Project as a snapshot before the author's move message kept the old Space copy live, so recall showed the memory twice. The old copy is now retired, and later edits, deletes and moves reach the moved copy. ([#3213](https://github.com/kunickiaj/codemem/pull/3213))
- Devices that already hold such a duplicate retire the old Space copy at the first sync sweep after the service starts, when the moved copy proves that its author moved and delivered it. The service logs `removed N duplicate Space copies of moved Project memories`, and `codemem sync migration move` reports a `repaired` count. ([#3215](https://github.com/kunickiaj/codemem/pull/3215))
- `codemem sync migration move` waits when the coordinator rate-limits it while it waits for devices to confirm, for as long as the coordinator asks, instead of stopping with `rate_limited`. A limit that outlasts the wait ends the move as waiting, with the attempt still prepared, and running the command again resumes it. ([#3225](https://github.com/kunickiaj/codemem/pull/3225))

### Removed

- Devices no longer ask the coordinator to move a Project, and the coordinator no longer accepts those requests. No stable release sent them. A 0.50.0 beta admin device that still sends one gets 404 and keeps its request until it is upgraded. ([#3217](https://github.com/kunickiaj/codemem/pull/3217), [#3218](https://github.com/kunickiaj/codemem/pull/3218))
- Devices no longer finish or adopt the automatic Project moves of the 0.50.0 beta (`sync_boundary_migration`), and no longer check the coordinator for them before syncing. If any device still has a beta Project move that hasn't finished, let it finish on 0.50.7 before you upgrade that device or the coordinator, because finishing needs the move list the coordinator no longer serves. Upgrade any 0.50.0 beta admin device to 0.50.7 and let it sync before you upgrade the coordinator or that device past this release: 0.50.7 drops a move request the coordinator never logged, and after this release nothing does, so that Project's recipient sync on that device stops with `project_move_recipients_pending`. To move a Space's Projects, use `codemem sync migration` (see [Move Spaces into Projects](docs/user-guide.md#move-spaces-into-projects)).
- `codemem sync migration status`, the Project move notices in **Projects**, and the `sync_boundary_migration` setting are gone. Devices no longer send their Project lists to the coordinator.
- The coordinator answers the automatic Project moves' routes with 404: the group's move list (`GET /v1/project-moves` without `source_scope_id`) and the Project inventory routes. Devices from 0.50.4 to 0.50.7 read the 404 as no moves and keep syncing. The Space migration's routes under `/v1/project-moves/` don't change. ([#3219](https://github.com/kunickiaj/codemem/pull/3219) to [#3224](https://github.com/kunickiaj/codemem/pull/3224))

### Internal

- The packaged plugin smoke test no longer stalls for about 16 minutes while OpenCode 1 waits on an npm install. ([#3216](https://github.com/kunickiaj/codemem/pull/3216))
- An end-to-end scenario covers the Space migration through the CLI and the sync service. ([#3214](https://github.com/kunickiaj/codemem/pull/3214))
- The Space migration's code no longer uses test names for production paths, and its coordinator route and device restamp live in files of their own. ([#3209](https://github.com/kunickiaj/codemem/pull/3209), [#3210](https://github.com/kunickiaj/codemem/pull/3210), [#3211](https://github.com/kunickiaj/codemem/pull/3211))

## [0.50.7] - 2026-12-11

0.50.7 tightens what a viewer and a device accept from the network, and corrects the count of memories other devices receive when a Project changes Space. A device now uses a coordinator only over https, the viewer takes browser changes only from its own page, and a viewer that listens on a network address no longer changes sharing or settings. Two of these can stop a setup that worked before: a plain-http coordinator on another host, and a viewer in a container, which listens on a network address. The entries below say what to change. Nothing in this release changes the coordinator, so no coordinator deploy is needed.

### Fixed

- The check before a Project changes Space says how many of the memories are private and that the devices in the new Space receive the shared ones. Before, it counted private memories among those every device would receive. When every memory is private, it says no other device receives them. ([#3200](https://github.com/kunickiaj/codemem/pull/3200))

### Security

- A device uses a coordinator URL only when it is `https://`, or `http://` for a coordinator on the same machine. `codemem sync connect` and invitation creation refuse any other URL, an invitation that points to one is refused before anything is sent, and the coordinator admin secret is never sent to one. Requests to the coordinator no longer follow redirects. A device that already has a plain-http coordinator on another host configured, or a URL with no scheme, stops using the coordinator until `sync_coordinator_url` is changed, and `codemem sync doctor` says why. To keep using plain http on a network you trust, set `CODEMEM_ALLOW_INSECURE_COORDINATOR_HTTP=1` for each device. See [Exposing the coordinator](docs/coordinator-deployment.md#exposing-the-coordinator). ([#3199](https://github.com/kunickiaj/codemem/pull/3199))
- A viewer that listens on a network address, such as `0.0.0.0` in a container, no longer changes sharing, sync settings or config for a caller on that network, no longer shows invitation links, and no longer runs coordinator admin actions for one. It also refuses changes to a memory's visibility or Project there, and refuses to forget a memory, so the forget tool of a session on another machine stops working against such a viewer. Other reads, capture, saving and the other memory tools still work, and the viewer says above its tabs that it is read-only for those. Make those changes from a viewer on the same machine or with the CLI, or set `CODEMEM_VIEWER_ALLOW_NETWORK_ADMIN=1` for a viewer whose network you trust. The Docker example leaves it off. See [A viewer on a network address](docs/user-guide.md#a-viewer-on-a-network-address). ([#3206](https://github.com/kunickiaj/codemem/pull/3206)) ([#3207](https://github.com/kunickiaj/codemem/pull/3207))
- The viewer accepts browser requests that change something only from its own page. A page that another program serves on a different localhost port can no longer use the viewer's API or read its answers. ([#3198](https://github.com/kunickiaj/codemem/pull/3198))

### Internal

- Groundwork for ordered changes to the device store's schema: later changes run as numbered steps that a store records, in one transaction, and a step can mark a store as one an earlier release must not open. No step exists yet, so no store changes. ([#3205](https://github.com/kunickiaj/codemem/pull/3205))
- Coordinator tests: the SQLite stand-in for D1 refuses statements D1 would refuse for size, the base store contract runs on local D1, one test compares a migrated coordinator with one created from `schema.sql`, and new migration numbers must be unique and in sequence. ([#3201](https://github.com/kunickiaj/codemem/pull/3201), [#3202](https://github.com/kunickiaj/codemem/pull/3202), [#3203](https://github.com/kunickiaj/codemem/pull/3203), [#3204](https://github.com/kunickiaj/codemem/pull/3204))

## [0.50.6] - 2026-12-10

0.50.6 closes three gaps in who can join a coordinator group and under whose name, keeps Team exclusions through a merge, and says which devices gain or lose memories before a Project changes Space. Two of the fixes run on the coordinator, so deploy the coordinator as well as upgrading devices.

### Added

- Before a Project's Space changes, the check in Projects says how many memories move and which devices start or stop receiving them. ([#3192](https://github.com/kunickiaj/codemem/pull/3192))

### Security

- The coordinator refuses a Project invitation whose acceptance names an Identity that another device already uses. A new device joins an existing Identity through an add-device invitation or sign-in, and the Viewer and the CLI say so when an acceptance is refused. This takes effect once the coordinator runs 0.50.6. ([#3193](https://github.com/kunickiaj/codemem/pull/3193))
- A device that an admin turned off in a coordinator group stays off when it accepts a legacy invitation again, and such an acceptance can no longer replace an enrolled device's key. `codemem coordinator device enable` is still how a device is turned back on. This takes effect once the coordinator runs 0.50.6. ([#3195](https://github.com/kunickiaj/codemem/pull/3195))
- The coordinator compares the admin secret in constant time on every admin route. ([#3194](https://github.com/kunickiaj/codemem/pull/3194))

### Fixed

- Merging two people keeps the Team exclusions of the devices that move. Before, a Team that takes all of a member's devices started sending to a device its owner had excluded. ([#3196](https://github.com/kunickiaj/codemem/pull/3196))

## [0.50.5] - 2026-12-09

0.50.5 lets a Team admin choose which member devices receive a Team, and fixes sync and Sharing problems found while bringing several devices in two Teams onto 0.50.

### Added

- Each Team card in Sharing has a **Devices** button for Teams that review member devices. Its dialog lists the members' devices with whether each receives the Team, and the admin can include or exclude one device after confirming. Later Team setup can still change these choices. A device that a Team recovery left out, or that the Team's setup reviewed and left out, can't be included here. ([#3186](https://github.com/kunickiaj/codemem/pull/3186), [#3187](https://github.com/kunickiaj/codemem/pull/3187))

### Changed

- Sync checks each sender's access to a scope once per inbound batch, and each peer's access once per outbound page, instead of once per op. Devices in large Teams sync much faster, and the Viewer stays responsive during sync. ([#3183](https://github.com/kunickiaj/codemem/pull/3183), [#3185](https://github.com/kunickiaj/codemem/pull/3185))
- Memories received from one session on another device are filed under one local session for that device's session, instead of one shared session for everything received. Each device builds a new index on its first open after upgrading. ([#3184](https://github.com/kunickiaj/codemem/pull/3184))
- A repository's Project is named by the name most of its sessions recorded, and **Change project** accepts any name in its list. ([#3182](https://github.com/kunickiaj/codemem/pull/3182))

### Fixed

- Team setup admission ignores workspace placeholders and filesystem roots, so they no longer make a device look like it holds a Team Project it doesn't. ([#3178](https://github.com/kunickiaj/codemem/pull/3178))
- A Project inside an older shared Space can gain recipients when it is mapped to a shared Project by name. ([#3179](https://github.com/kunickiaj/codemem/pull/3179))
- Sharing no longer offers workspace placeholders as Projects to share, and it tells same-name Projects apart by their repository or folder. ([#3180](https://github.com/kunickiaj/codemem/pull/3180), [#3181](https://github.com/kunickiaj/codemem/pull/3181))

## [0.50.4] - 2026-12-08

0.50.4 adds the opt-in move from older Spaces to Projects and fixes several sync problems found while moving a real Space. The move stays off unless the coordinator and every device in a Space turn it on. See [Move Spaces into Projects](docs/user-guide.md#move-spaces-into-projects).

### Added

- `codemem sync migration plan`, `move`, `cancel` and `refile` move each Project inside an older Space into its own Project with the same devices. Nobody gains access. A device that your sync filters already keep from a Project stays out of it. Memories without a Project become the Space's Unassigned Project. Private and deleted memories stay where they are. ([#3160](https://github.com/kunickiaj/codemem/pull/3160))
- Devices take part in Space moves with `"sync_space_migration": "on"` in their config. A device confirms each move on its next sync, directly or through relay, and then files its own copies under the new Project. ([#3158](https://github.com/kunickiaj/codemem/pull/3158), [#3159](https://github.com/kunickiaj/codemem/pull/3159), [#3165](https://github.com/kunickiaj/codemem/pull/3165), [#3168](https://github.com/kunickiaj/codemem/pull/3168))
- The coordinator serves Space moves only when `CODEMEM_PROJECT_MOVES_ENABLED` is `true`. It defaults to `false`. ([#3156](https://github.com/kunickiaj/codemem/pull/3156))
- When a peer refuses part of a push, the sync attempt records how many ops it refused and why. ([#3172](https://github.com/kunickiaj/codemem/pull/3172))

### Changed

- Once a Project has moved, a device still running an older version can keep syncing under the Space. The receiving devices file those memories under the Project, and copies left in the Space reach only the Project's devices. ([#3157](https://github.com/kunickiaj/codemem/pull/3157))
- A device stays available to the coordinator while a long sync tick runs, such as its first Space move on a large store. ([#3169](https://github.com/kunickiaj/codemem/pull/3169))

### Fixed

- The session summary cleanup no longer deletes other devices' summaries. Sync puts many unrelated summaries into one shared local session, and the cleanup deleted all but the newest and synced those deletes to every device. It now cleans up only summaries a device wrote in its own sessions. Summaries it already deleted stay soft-deleted and can be restored. ([#3171](https://github.com/kunickiaj/codemem/pull/3171))
- One refused op no longer blocks sync between two devices. A device that holds a memory both in a local-only scope and in a shared Space applies a peer's change to the shared copy and leaves the local copy alone. ([#3172](https://github.com/kunickiaj/codemem/pull/3172))
- A device that holds part of a large Space finishes merging a peer's snapshot of it. It applies each page as it arrives and continues from the saved page on the next pass, and it asks for vector indexing once at the end. ([#3167](https://github.com/kunickiaj/codemem/pull/3167), [#3174](https://github.com/kunickiaj/codemem/pull/3174))
- Devices with large Spaces serve snapshot pages and their own ops quickly, so peers' sync no longer times out against them. Each device builds the indexes on its first open after upgrading. ([#3165](https://github.com/kunickiaj/codemem/pull/3165), [#3172](https://github.com/kunickiaj/codemem/pull/3172))
- Opting a device into Space migration no longer moves its sync with every peer onto relay. ([#3163](https://github.com/kunickiaj/codemem/pull/3163))
- Direct sync gives a slow peer a full exchange once it has chosen the peer's address. It used to allow three seconds per request, so a peer that took longer to serve a page of changes, such as a Raspberry Pi, failed every pass. ([#3177](https://github.com/kunickiaj/codemem/pull/3177))

## [0.50.4-rc.6] - 2026-12-08

### Fixed

- A large snapshot merged across several sync passes asks for vector indexing once, at the end. Each page used to restart the vector scan from the first memory, so a device re-indexing its store, especially one with a slow CPU, could fall days behind. ([#3174](https://github.com/kunickiaj/codemem/pull/3174))

## [0.50.4-rc.5] - 2026-12-07

### Fixed

- The session summary cleanup no longer deletes other devices' summaries. It kept only the newest summary in each local session, but sync puts many unrelated summaries into one shared session, so it deleted real summaries and synced those deletes to every device. It now cleans up only summaries this device wrote in its own sessions. Summaries it already deleted stay soft-deleted and can be restored. ([#3171](https://github.com/kunickiaj/codemem/pull/3171))
- One refused op no longer blocks sync between two devices. A device that holds a memory both in a local-only scope and in a shared Space applies a peer's op to the shared copy and leaves the local-only copy alone, instead of refusing the whole batch. When a peer still refuses a push, the sync attempt records how many ops it refused and why. ([#3172](https://github.com/kunickiaj/codemem/pull/3172))
- A device's first ops pull in a large Space is faster. The index it reads now includes each op's author, so the pull no longer reads every op in the Space. Stores rebuild the index once on open. ([#3172](https://github.com/kunickiaj/codemem/pull/3172))

## [0.50.4-rc.4] - 2026-12-06

### Fixed

- A device that holds part of a large Space and has no sync position with a peer for it now finishes merging that peer's snapshot. It applies each page as it arrives and continues from the saved page on the next pass. Before, the download restarted every pass, never finished, and kept the peer busy. ([#3167](https://github.com/kunickiaj/codemem/pull/3167))
- Devices that reach the admin device only through relay can confirm a Space move. They fetch the new Project's name over the encrypted relay connection. ([#3168](https://github.com/kunickiaj/codemem/pull/3168))
- A device stays available to the coordinator while a long sync tick runs, such as its first Space move on a large store. Before, its presence expired and `move` stopped at the next Project. ([#3169](https://github.com/kunickiaj/codemem/pull/3169))

## [0.50.4-rc.3] - 2026-12-06

### Fixed

- Devices can confirm a Space move again. In 0.50.4-rc.2 the admin device stopped serving the new Project's name, so every move waited until its attempt expired. ([#3165](https://github.com/kunickiaj/codemem/pull/3165))
- `codemem sync migration move` stops at the first Project that doesn't move and reports why. It used to go on to the next Project and show an unrelated error. ([#3165](https://github.com/kunickiaj/codemem/pull/3165))
- Devices with large Spaces serve sync snapshots quickly. Each snapshot page used to sort the whole Space, so a device with a large Space could stay busy and peers' sync timed out. The first open after upgrading builds an index for this. ([#3165](https://github.com/kunickiaj/codemem/pull/3165))

## [0.50.4-rc.2] - 2026-12-06

### Fixed

- Turning on `sync_space_migration` no longer stops sync with peers outside the Space being moved. In 0.50.4-rc.1 it limited every peer that shared an older Space to relay, so sync stopped whenever relay wasn't working. Direct sync now keeps running, and sync continues while `move` waits for devices to confirm. ([#3163](https://github.com/kunickiaj/codemem/pull/3163))
- A device that ran 0.50.4-rc.1 with Space migration on clears the Space holds it left behind when it starts. Those holds made it refuse full copies of those Spaces after the setting was turned off. ([#3163](https://github.com/kunickiaj/codemem/pull/3163))
- When a Project move leaves some of the Space's devices out, other devices' copies stay in the Space, where only the Project's devices receive them. Each device moves its own memories. A device outside the Project can no longer get its copies filed into the Project. ([#3163](https://github.com/kunickiaj/codemem/pull/3163))

## [0.50.4-rc.1] - 2026-12-06

This release candidate adds the opt-in move from older Spaces to Projects. It stays off unless the coordinator and every device in a Space turn it on. See [Move Spaces into Projects](docs/user-guide.md#move-spaces-into-projects).

### Added

- `codemem sync migration plan`, `move`, `cancel` and `refile` move each Project inside an older Space into its own Project with the same devices. Nobody gains access. A device that your sync filters already keep from a Project stays out of it. Memories without a Project become the Space's Unassigned Project. Private and deleted memories stay where they are. ([#3160](https://github.com/kunickiaj/codemem/pull/3160))
- Devices take part in Space moves with `"sync_space_migration": "on"` in their config. A device confirms each move on its next sync and then files its own copies under the new Project. ([#3158](https://github.com/kunickiaj/codemem/pull/3158), [#3159](https://github.com/kunickiaj/codemem/pull/3159))
- The coordinator serves Space moves only when `CODEMEM_PROJECT_MOVES_ENABLED` is `true`. It defaults to `false`. ([#3156](https://github.com/kunickiaj/codemem/pull/3156))

### Changed

- Once a Project has moved, a device still running an older version can keep syncing under the Space. The receiving devices file those memories under the Project, and copies left in the Space reach only the Project's devices. ([#3157](https://github.com/kunickiaj/codemem/pull/3157))

### Known issues

- A device that reaches the admin device only through relay can't confirm a move yet, so the move waits until you cancel it. Access doesn't change in that case.

## [0.50.3] - 2026-12-03

### Fixed

- Capture and recall now use the repository name from Git `origin` as the default Project label, so renamed checkouts and linked worktrees use the same label. `CODEMEM_PROJECT` still overrides the default, and Codemem falls back to the folder name when it cannot resolve a repository name. ([#3154](https://github.com/kunickiaj/codemem/pull/3154))

## [0.50.2] - 2026-12-02

### Fixed

- Projects shows the visible list before sharing choices, Sharing Review, and migration notices finish loading. The Viewer reads the inventory and review on a worker so it can answer other requests while they load.
- Devices skips the Projects inventory when there are no direct shares to label and no longer calculates semantic index coverage it doesn't display.
- Projects reads received history in one pass and uses an index for the fields it needs. The first writable open can take longer while SQLite builds the index. The database schema version stays the same.
- Sharing Review skips memory counts and repository details for resolved items. Open items keep the same counts and choices.
- Hook spools use UUIDs in filenames so queued events no longer overwrite each other when their short random suffixes collide.

## [0.50.1] - 2026-12-02

### Fixed

- The Viewer no longer calculates the sharing review during routine sync status refreshes. Advanced still loads the review when you open it. API clients that need the review can request it with `GET /api/sync/status?includeSharingReview=1`.

## [0.50.0] - 2026-12-02

0.50.0 is the upgrade release. Existing Spaces stay in place. This release starts no new Project moves, even if you enabled migration during the beta. The cutover is planned for a 0.50.x update. See [Upgrading from 0.49.1 to 0.50.0](docs/user-guide.md#upgrading-from-0491-to-0500).

### Changed

- Direct sync uses encryption. Upgrade devices that sync directly with each other. Devices that both use the relay can keep using it during the upgrade.
- The OpenCode V2 integration is tested with OpenCode 2.4.3. OpenCode V1 support continues.

### Security

- Updated `ws` to 8.23.1 and resolved `proxy-addr` to 2.0.8 in the workspace lockfile. The OpenCode SDKs still pin `cross-spawn` 7.0.6. The [Windows advisory](https://github.com/advisories/GHSA-ghv9-86vm-4v8m) remains open.

## [0.50.0-rc.3] - 2026-12-02

### Internal

- Limit the native Cloudflare Worker test suite to two workers in CI after two release runs hit test deadlines. Test coverage and deadlines are unchanged.

## [0.50.0-rc.2] - 2026-12-01

### Changed

- The OpenCode V2 plugin, client and test host now use 2.4.3. Codemem recognizes the host's model-not-found response when it names the exact requested model and provider. ([#3136])

### Security

- Updated `ws` to 8.23.1 and refreshed the lockfile to use `proxy-addr` 2.0.8 and `cross-spawn` 7.1.2 where dependency ranges allow it. OpenCode SDKs still pin `cross-spawn` 7.0.6, so the [Windows advisory](https://github.com/advisories/GHSA-ghv9-86vm-4v8m) remains open. ([#3137])

## [0.50.0-rc.1] - 2026-12-01

- Keep Project migration off while upgrading. The move from legacy Spaces to Projects is planned for a 0.50.x update. `codemem sync migration status` reads this device's history without changing sharing.
- Direct sync requires compatible clients by default. Upgrade devices that sync directly with each other, or keep using the relay if both devices already use it. See [Upgrading from 0.49.1 to 0.50.0](docs/user-guide.md#upgrading-from-0491-to-0500).

## [0.50.0-beta.6] - 2026-11-29

### Added

- Each shared Project can move off the older shared setup to its own sharing. It's off by default in this beta. Set `sync_boundary_migration` to `on` (or `CODEMEM_SYNC_BOUNDARY_MIGRATION=on`) on every device and restart the service. The device that holds the coordinator admin secret starts each move once every eligible device that receives the Project has the setting on. The admin device can also move a Project it has never opened: each device with the setting on sends the coordinator a list of the Projects it shares through the older shared setup. The coordinator receives each eligible Project's Git remote address as Git records it, without credentials in the user part. codemem withholds addresses that look like they contain a secret or a local path. `codemem sync migration status` previews who would receive each Project. On the admin device, the **Sharing warnings** filter in **Projects** shows why Projects haven't moved. Before a device moves its memories for the first time, it writes a backup of its store next to it, `<store>.before-project-moves.sqlite`, readable only by your user. A move can't be undone. See [Move shared Projects to per-Project sharing](docs/user-guide.md#move-shared-projects-to-per-project-sharing). ([#3075], [#3076], [#3084], [#3086], [#3089], [#3090])
- `codemem sync duplicates` lists the memories this device stores more than once in the same sharing setup, with the row ID of each copy. `--json` gives the same list. Sync sends, serves and applies none of those copies until all but one are removed. ([#3048])

### Changed

- When this device refuses to sync with another device directly, the Viewer now says why. In **Devices**, the device's sync status reads **Needs update**, **Needs re-pairing**, **Fix address** or **Encrypted sync failed** instead of a failed attempt, with the same next step as `codemem sync doctor`. **Advanced → Sync** shows the same badge instead of **Offline**. A device shows **Offline** only when none of its addresses could be reached. `/api/sync/status` and `/api/sync/peers` report the reason as `direct_sync_refusal`, even with diagnostics hidden. ([#3067])
- Direct sync between devices is now encrypted and authenticated. It runs over the same Noise channel the relay uses, on the sync listener's port, and each side proves the key the other pinned, so a device on the network path can no longer read or change what two devices exchange. **By default, devices that haven't updated can't sync directly with updated ones in either direction.** They keep syncing through the relay when both devices use one. To sync directly with a device that can't update yet, set `sync_allow_legacy_plaintext` to `true` (or `CODEMEM_SYNC_ALLOW_LEGACY_PLAINTEXT=1`) and run `codemem service restart`. Peers already recorded as using encrypted direct sync stay encrypted even with this setting on. Turn it off again once the device updates. Sending plaintext stops at the next sync pass, and the listener stops serving plaintext after you restart the service. A saved `https://` peer address needs the fallback setting and works only for peers that don't already require encrypted direct sync. Direct sync no longer follows redirects. Pairing payloads now list the `noise1` transport, and devices publish a signed statement of it to their coordinator. A peer saved with an older version that has no public key, only a fingerprint, can't be reached until you accept its pairing payload again with `codemem sync pair --accept-file`. codemem now refuses to save or use a peer address with a path, such as `http://host:7337/codemem`, because the sync listener serves sync only at the root of its address. With encryption on, the sync listener caps sockets at 256 in total and 16 per address, and each address may start 600 requests a minute. `codemem sync doctor` lists peers that need a change. See [Encrypted direct sync](docs/direct-sync-encryption.md). ([#3063])

### Fixed

- A memory change no longer goes missing because a device recorded it out of order. A change recorded in the same millisecond as the device's previous one, by a process that read the clock while another process was writing, or after the clock stepped back could sort before the point a peer had already read to. Each change a device records now sorts after every one it recorded before. Changes that went missing before this version reach a peer only after the memory is edited again. Update every sending device, because a device that hasn't updated can still record changes out of order. ([#3077])
- Approving a coordinator join request enrolls the device for discovery and pairing without sharing Projects. Existing devices keep their access, and newly approved devices need a separate grant for the group's default access until the group moves to per-Project sharing. ([#3070])
- Giving a Project you have never shared to a Team or a person in **Projects → Update sharing** now sets the Project up for sharing, as **Share exact Projects** does, on the device that holds the coordinator admin secret. Before, the recipient was saved but nothing ever synced. Projects refuses the change, and saves nothing, when the Project has no Git remote from a session started on this device, when its details already keep its memories somewhere else, when its sharing setup is already used by a different Project, or when the device manages more than one coordinator group. ([#3085])
- A deleted memory no longer comes back when its author's older version arrives as an incremental update after the deletion. A device that never stored the memory used to keep only the delete operation, which it could later prune. It now keeps a record of the author's deletion for that memory and sharing setup. It does the same when you forget a memory this device created. A later version from the same author applies only when it's newer than the recorded deletion. Each device keeps up to 50,000 records per sender for memories it never stored, dropping the oldest first. For Projects that have moved, sync also checks proven deletions when merging snapshots. ([#3068], [#3075])

**Upgrade notes and limitations:**

- This is an opt-in beta on npm's `beta` channel. Restart the Viewer and agent hosts after upgrading.
- Upgrade the coordinator before any device turns on per-Project sharing. Cloudflare operators apply D1 migrations `0058_add_project_moves.sql` and `0059_add_project_inventory.sql` and deploy this release's Worker. A SQLite coordinator adds the same storage when it opens its file. Against a coordinator that hasn't been upgraded, nothing moves and sync carries on as before. With the setting on, a device waits up to 15 seconds at startup to check for moves before syncing. If the check fails, it syncs with the information it already has. `codemem sync once` and **Sync now** move this device's memories for Projects it knows have moved before contacting other devices. `codemem sync once` does that even while the service is stopped. Other memories in the older shared setup keep syncing while those copies wait.
- Run `codemem sync migration status` on each device before you turn the setting on, and check who would receive each Project. It reads this device's records without contacting the coordinator.
- Downgrading a device or a coordinator below 0.50 after upgrading it isn't supported. An older release opens the store but can leave memories duplicated or unsynced. Upgrade again to fix it.
- Approving a join request no longer shares anything. To give the person memories, share a Project with them or add them to a Team.
- Known limits of per-Project sharing in this beta:
  - A Project moves only after the admin device, or another device with the setting on, has worked in it with a Git remote that codemem can send. Devices send their lists of Projects, and the admin device reads them, only over HTTPS. Until then the Project's memories keep syncing through the older shared setup.
  - A new memory with no Project stays on the device that wrote it. Only memories that older releases already shared without a Project move, as a Project named **Unassigned**.
  - A person removed from a Team can still receive Projects that haven't moved through the older shared setup, including a new Project's memories written before it moves. After a Project moves, they receive nothing new in it unless another share still gives them access.
  - Copies already duplicated in the same sharing setup stay duplicated, and sync sends none of them until all but one are removed. `codemem sync duplicates` lists them.
- Sync between two devices without a coordinator isn't switched on in 0.50. Two devices paired without a coordinator can reach each other but exchange no memories. ([#3060], [#3061], [#3062])

## [0.50.0-beta.5] - 2026-11-28

### Added

- A Team that was turned off after devices were removed from its coordinator group can be recovered. On a device that holds the coordinator admin secret, **View recovery details** now offers **Recover this Team**: **Review recovery** lists the people, devices and Projects that come back and what stays out, and **Recover Team** turns the Team back on. Removed devices and people stay out, including a removed device that is enrolled again later. Recovery reads the coordinator again after it saves, and the Team shares nothing until that read confirms it. A Team whose recovery could not be confirmed keeps showing **Needs recovery** and can be reviewed again. Before, such a Team stayed off, and setting it up again failed. The Viewer routes are `POST /api/sync/recipient-policy/v1/teams/:teamId/recovery/preview` and `.../recovery/commit`. ([#3002], [#3003], [#3004], [#3005], [#3008], [#3009], [#3010], [#3011])
- `codemem sync migration status` reports how many local Projects are candidates for Project migration, how many span more than one sharing setup, and whether this device has Project filters. It opens the database read-only, sends no requests and changes no access. A missing inventory is reported as unknown. ([#3021])

### Changed

- **Devices** has **Unpair device…** on every paired device, in its menu or, for a device that has no Identity in the policy graph, as a button on its card. It asks "Unpair {name}?" and stops only this device from syncing with that device. It needs no coordinator admin secret, because it changes nothing on the coordinator or on other devices. **Advanced → Sync** peer cards no longer have **Unpair device**. A device whose evidence conflicts shows its next step in place, to unpair or remove it and pair it again, instead of **Open Advanced review**. **Unpair device…** stays available when the ownership inventory fails to load, because it needs only the saved pairing. **Remove device…** still waits for the inventory. ([#3028])
- **Sync all devices** and **Older device history** are in **Devices**. **Sync all devices** is the button that was **Sync now** in **Advanced → Sync**, with the same header status and the same request. **Older device history** lists memories that older versions synced from a device this install no longer knows, each with **Attach history**, which asks for confirmation and sends the same request as **Attach device history** did. **Advanced → Sync** no longer has the **Sync now** button or the **Legacy device history** section. **Sync now** on each device's card in **Advanced → Sync** is unchanged. ([#3029])
- **Advanced → Sync** no longer has a **Join a team** form for pasting an invitation or a pairing code, and its card is now titled **Team setup**. Accept every invitation in **Sharing → Invitations**, and review a pairing code in **Devices → Pair a device**. A device that is not enrolled with the coordinator now gets "Accept a Team invitation in Sharing" as its next step instead of "Paste a Team invite below". The empty **Join requests to review** rows in Advanced, which never held a request, are gone. Join requests are in **Devices**. ([#3027])
- Unpairing a device only deletes this device's pairing and its sync progress for that peer. `DELETE /api/sync/peers/:peer_device_id` and `codemem sync peers remove` no longer end the peer's Identity binding, end its cached scope authorization or change Project recipients, on an administrator's device or any other. Before, an administrator's device, or a device with no coordinator configured, also ended the binding. **Remove device** in **Devices** still does that. The route no longer asks the coordinator about the peer, so the `lookupCoordinatorDeviceAnswer` Viewer option is gone. Its reply always has `binding: "kept"` and `remove_from_projects: "needs_admin_device"`. With a coordinator, unpairing does not stop sync for good. If both devices share a Team Project, or a valid bootstrap grant exists, codemem can pair them again, and the confirmation, the route's notice and `codemem sync peers remove` say so. Without a coordinator they say that the other device keeps syncing with your other devices. Unpairing keeps the last verified key of the device in a record that only **Remove device** and the coordinator's removal and revocation checks read, so Remove still works after Unpair, with or without a coordinator, and finds a key revoked under another device ID. That record never authorizes sync, and a different verified key saved for the same device ID replaces it, so an old key cannot end the binding of the device that took its place. Each pairing now has an instance ID, and a sync pass saves progress, and resets it, only in the pairing it started under, so a late acknowledgement or a late reset cannot change progress after a quick unpair and pair again. `codemem sync peers remove` no longer prints "Identity bindings ended". ([#3026])
- **Devices** lists the team devices that wait for you under **Devices waiting for review**, with **Pair with this device** or **Approve on this device**, and offers **Unpair device…** for a saved pairing whose fingerprint differs from the team's device. **Advanced → Sync** no longer shows the **Team devices to pair** list or its **Remove broken device record** button, and its **Open device** and **Name device** next steps now open Devices. Pairing and approval send the same requests as before. ([#3026])
- **Start review** in the older shared memories dialog now opens the review inside the dialog, so nobody has to open **Advanced → Sync** to assign each project a destination. Before, it switched to Advanced and scrolled to the review. The review is the same list with the same previews and confirmations. The dialog's **Manage all projects** button still opens Projects. ([#3022])
- **Devices** lists the devices that ask to join a coordinator group under **Join requests**, with **Approve** and **Deny**, on a Viewer that holds the coordinator admin secret. **Advanced → Coordinator administration** no longer has a **Join requests** tab, and its summary no longer counts join requests. Approval works as before. It calls the same coordinator routes, needs the same admin secret, and still grants the group's default access when the group has one, and the result says so when that grant fails. Devices reads join requests when you open it, after each approval or denial, and from **Refresh join requests**. The five-second Devices refresh does not read them, because reading every group can take longer than that. ([#3019], [#3020])
- **Devices** has its own pairing form. **Pair a device** now reviews a pasted pairing code and saves the pairing itself. The form shows the device ID, fingerprint and addresses to check, and sends a Team or Project invitation to **Sharing → Invitations**. **Review in Devices** in Sharing opens the form with the code already filled in. ([#3024])
- **Rename device** in **Devices** is the only way to rename a device in the Viewer. **Advanced → Sync** no longer has a **Save name** field on each device, and **Advanced → Coordinator administration → Devices** no longer has a **Rename** button. Both wrote only part of what the Devices rename writes. A device that has no Identity yet keeps the name it was paired or enrolled with until you set up its Identity in **Devices**. Naming a device while accepting a discovered device in Advanced is unchanged. ([#3020])
- **Retire device** is gone from **Devices**, and the Viewer no longer serves `POST /api/sync/devices/:device_id/retire/preview` or `POST /api/sync/devices/:device_id/retire`. Only the Devices page in the Viewer called them. Open a device's menu and choose **Remove device** to stop sharing with it and allow it to rejoin, or **Block device permanently** for a lost or compromised device. A Viewer whose host does not offer Remove now shows no removal action at all. Before, it fell back to Retire. The Devices and Advanced copy for a device the coordinator revoked now says "blocked" instead of "retired". ([#3018])
- Coordinators can encrypt invitation tokens at rest. Once an operator records that no earlier Worker or codemem release serves the database, each new token is kept as its SHA-256 digest, which acceptance looks up, and as AES-GCM ciphertext under `CODEMEM_INVITE_TOKEN_KEY`, which **Copy invite** and create retries decrypt to rebuild the same link. The stored token becomes a random placeholder, and accepting an invitation drops its ciphertext in the same write. Until the floor is recorded, the coordinator stores tokens as before. Once it is, creating an invitation or copying its link without the key answers `503 invite_token_key_unavailable`, and accepting an invitation keeps working. Links are unchanged, so 0.50.0-beta.3 clients keep working. Cloudflare deployments apply migration `0055`, set the `CODEMEM_INVITE_TOKEN_KEY` secret, deploy, and run `POST /v1/admin/invite-tokens/seal` until it reports no plaintext and no spent ciphertext left. `CODEMEM_INVITE_TOKEN_KEY_PREVIOUS` keeps links of the previous key readable during a rotation. A self-hosted coordinator starts encrypting after `codemem coordinator invitation record-floor 1`, run while no process has its database open, which also encrypts the tokens it stored before. Without a configured key, the coordinator creates one in a mode-600 file next to its database. The command checks the key, or creates that file, before it records the floor, and records nothing when it cannot, such as on a filesystem without hard links, where it asks for a configured key. The Viewer's settings never return either key. ([#3007])
- Joining a coordinator asks for confirmation first. A join permanently turns off syncing without a coordinator for this device's key, including other codemem profiles that use the same key, as soon as it is sent, even if the coordinator refuses it. The Viewer shows the warning and asks before it retries. `codemem coordinator invitation accept` asks in a terminal, and with `--json` or without a terminal it joins only with `--confirm-coordinator-join`. A device that already uses a coordinator is not asked again. When this device cannot record the join, the Viewer answers 503 and the CLI says to unlock or repair the keychain, or make the keys folder writable, and try again. The store now keeps a random store ID and a record of every coordinator write, which nothing deletes, and marks the store and its key as coordinator-managed before it trusts a coordinator. ([#3034], [#3035], [#3036])

### Fixed

- A device no longer sends a peer a memory's earlier content after the memory moved, turned private, changed Project or was edited. Each sync operation keeps the scope and content it was written with, and sync judged it by those. A device authorized in a scope a memory had left could still receive its earlier titles and bodies, for example when it caught up after being offline, and the same happened to a memory made private in place. Sync no longer sends the content an operation recorded. Only the operation for the current revision of the stored copy it was recorded from carries content, built from the memory as stored at the moment it is sent, and only when the peer may read it by its current scope, visibility and Project. Older operations send nothing. Pushes decide this right before each request, split retries included. Relayed pushes decide, build and sign each request only once its channel is open, so a change made while an earlier request or the channel setup is in flight also counts. Snapshot pages carry only a forgotten memory's identity, scope, origin and deletion time, where they carried its whole content. Deletions and cleanup notices follow the same rules as before, so devices in the old scope still drop their copies. Each operation names the stored copy it was built from, so another copy that shares the memory's key, scope and revision never carries it, and an operation recorded before copies had names carries no content. Such a memory still reaches new peers through snapshot pages, and existing peers through its next revision. While this device stores more than one copy of a memory in one scope, sync sends, serves and applies none of them. A deletion that replication backfill recorded with the memory's content now goes out as a tombstone without it. Before this change it carried the deleted memory's content, and earlier in this change it was dropped. Before, applying a peer's update compared it with one copy and then changed every copy under the memory's key. Memories that still carry the owner this store used before it adopted its identity are not sent until adoption has moved them, even if sharing has already named this device as their origin. ([#3047])
- Maintenance that changes a memory now reaches peers that already hold it. Narrative and tag backfill, secret redaction, structured backfill and duplicate and low-signal cleanup changed memories in place without a new revision, so peers that had synced a memory kept the old version, including secrets that redaction had removed here. On a memory this device created, these changes now take a new revision and record its sync operation in the same transaction, as edits made in the Viewer do. The same applies to moving this device's memories to its canonical actor when it adopts its identity, to a prompt link restored by import, and to stamping a scope on a memory from before scopes. Adoption now moves memories 500 at a time, each batch in its own write transaction, after the identity itself is saved, and the next identity check finishes a move that stopped partway. Before, one transaction moved every memory at once, which held the write lock for about 8 seconds on a store of 120,000 memories. Whether this device created a memory comes from a record it keeps for each stored copy it created, written when it creates the memory. A blank or `local` origin no longer counts, and neither does a copy imported again under a key this device once created, so imported, received and legacy memories are changed on this device only, without a revision and with their clock left as they were. `codemem maintenance memory redact-secrets` lists the memories it could redact only here although they sit in a scope sync serves, so peers may hold them by operation or snapshot, and they can be redacted where they were written. Narrative and tag backfill skip a memory that was edited or redacted after they read it. Older sync operations from before scopes get a scope only when they belong to the current revision of the one stored copy of their memory. A test now fails on any new code that changes a replicated field without assigning a revision. ([#3046])
- `codemem service stop` and `codemem service restart` no longer stop another database's service. They picked the process to signal from the service answering at the port, or from the PID record that databases in one folder share, and checked only that its command line looked like a codemem service. A stop for one database could therefore end another database's service, and a restart then started the wrong database on its port. They now signal a service only when it is the process listening on its port and either the database's lock record names it with its current start time and the lock is held, or, for a service from 0.50.0-beta.3 or earlier, which records no lock, its prompt-pack profile reports this database and `lsof` shows it has the database file or its write-ahead log open. On macOS and Linux they refuse when `lsof` cannot run and say why. Otherwise they report the service as unconfirmed with the reason, stop nothing and exit with an error. Right before SIGTERM and before SIGKILL they run the same check again and require the process's start time and command line to match what was confirmed, so a reused PID is never signalled. ([#3023])
- A device that refuses a sync request for a scope the sender may not use no longer tells the sender about its default sync stream. Refused pushes, and refused reads of status, operations or a snapshot for such a scope, carried that stream's generation, snapshot id and cursors, on direct and relayed requests alike. The refusal now has only the error, the reason, the sync capability and the scope the sender named. A reset after the scope is authorized still carries that scope's boundary. Senders read only the error and reason from a refusal, so syncing between versions is unchanged. ([#3030])
- Assigning a device to a person, and adding or renaming a person, now need the coordinator admin secret, like the other changes to who receives a Project. Any device could bind a device to a person in Devices or through the older peer assignment route, which changed the Projects that device received, and any device could add or rename people. These routes now refuse a device without a coordinator and its admin secret, and check again just before they write. The one-time conversion of older device assignments also writes nothing if the coordinator settings change while it reads the coordinator, and the recipient-policy migration checks the admin secret again before it writes. Devices shows Identity setup and **Change Identity** disabled on those devices, and Sharing and the Advanced people list hide or disable renaming and adding people, each saying why. Pairing, removing a device and sync work as before without a coordinator. ([#3031])
- Changes to who receives a Project check the coordinator admin secret again just before they write. Recipient edge commits, review decisions, moving held-back memories into a shared scope, and Project mapping saves and removals checked it only when the request arrived, then waited for the request body or another change before writing. A device that lost the secret in that time could still apply the change. These now answer like the access check instead. A mapping save that only narrows access is still accepted on any device. Project mapping saves, removals and the bulk preview now act only for the one device identity the Viewer already uses: if this device has none yet they ask you to open Devices first, and if the database holds more than one they refuse, so they no longer create a device identity or analyze one device and write for another. ([#3039])
- Semantic search reads only the store file the store opened. Its worker identified the file when the first semantic search ran, so a file put at the store's path after the store opened would have been searched as the store. The worker now uses the identity the store took when it opened its connection, write-ahead log included, and checks it before and after it opens the file. A search that finds the path replaced is refused. ([#3015])
- The Viewer no longer stops answering for about half a second after each observer batch on stores with Project mappings and many sessions. Storing a memory, `/api/sync/status` and the sharing settings each mapped checkout folders to repositories by reading every session and parsing its metadata, 70-95 ms per read on a store with 27,000 sessions, several times per request. The maintenance worker now stores each session's recorded repository identity in an indexed column, so these reads take 1.5-3 ms; until its first pass, about 10 seconds after start, they parse metadata as before. The identity is computed by the same parser as before, and a session whose metadata changes is parsed again until the worker updates it. ([#3016])
- The Viewer no longer stops answering while it asks git for the origin remote of each workspace. Coordinator maintenance, the recipient-policy checks, several Sharing pages and every raw-event flush with Project mappings worked out which repository each session workspace belongs to, and ran `git config` as a child process for every workspace with a live repository and no recorded identity, again every 5 seconds. On a store with 195 workspaces that was 19 child processes and about 150 ms with every request blocked, each time. The answer is now kept per repository config file and reused while the file reads the same, so a changed remote is still seen at once. A config file that includes another is asked about every time, as before. ([#3014])
- The Viewer keeps answering while it builds a prompt pack. It assembled each pack on its event loop, which stopped every other request for about 200 ms per pack on a 12 GB store. The Viewer now assembles packs in a worker thread that opens the store read-only and reads as the Identity the request names. Before a pack is delivered, the Viewer checks that its Identity has not changed and that every memory in the pack is visible to it. If the worker fails, the pack is assembled as before. ([#3012])
- A memory or change too large for a relay or direct Noise channel now gets a sync error that names it. A pull page always carries at least one entry, so one entry larger than a channel response could never arrive: the exchange failed, the reader retried, and its cursor never moved. The peer now refuses it with `409 sync_entry_too_large`, naming its kind, key, size and limit, and other scopes keep syncing. The error says to trim or delete the memory on the peer, or exclude its Project from the pairing, then sync again. The client builds that advice only from checked fields of the refusal, so a peer cannot put its own text into local sync errors. The plain HTTP listener has no response limit and still sends entries of any size. ([#3040], [#3058])
- The sync listener closes slow connections sooner. Headers must arrive within 10 seconds and a request within 30 seconds, where Node's defaults allowed 60 and 300 seconds, and a socket that has not sent complete headers 10 seconds after it connects is closed. A client can no longer hold sockets open by sending partial headers. ([#3043])

### Internal

- Direct sync over Noise, switched off: a per-peer record of the transport each peer must use, signed transport statements in presence, the upgrade gate on the sync listener, one transport policy for direct sync and bootstrap, listener caps measured with `pnpm run load:sync-listener` that apply only while direct Noise runs, and retries for a busy Noise listener that never fall back to plain HTTP. Nothing changes until `DIRECT_NOISE_ACTIVE` is on. ([#3037], [#3038], [#3044], [#3050], [#3055], [#3056], [#3057])
- Groundwork for Project migration: devices can sign a per-group inventory with their filter evidence, coordinators clear a group's readiness when its devices or recipients change and verify generation-bound readiness reports (D1 migrations `0056` and `0057`), and an offline step prepares a device store for per-Project serving and moves memory content out of the tables released clients read. A release gate checks that step against v0.49.1 and 0.50.0-beta.2 through beta.4. No production path starts a preparation. ([#3025], [#3041], [#3045], [#3049], [#3051], [#3052])
- Tests keep every test, and the processes it starts, out of the developer's codemem data, refuse the real keychain tools and share one fake keychain, pin that pack deltas never name forgotten or hidden memories, and compare the store file with `Buffer.equals`. ([#3017], [#3042], [#3053], [#3054])
- Docs: the user guide says that memories move between peers only through Sharing domains a coordinator manages, and describes the upgrade from 0.49.1 to 0.50.0. ([#3032], [#3033])

**Upgrade notes and limitations:**

- This is an opt-in beta on npm's `beta` channel. Restart the Viewer and agent hosts after upgrading.
- Cloudflare coordinator operators upgrading from `0.50.0-beta.4` apply D1 migrations `0055_seal_invite_tokens.sql`, `0056_add_readiness_preparations.sql` and `0057_bind_boundary_readiness.sql`, then deploy the Worker as a full cutover with `wrangler deploy`. This is the first beta that encrypts invitation tokens: set `CODEMEM_INVITE_TOKEN_KEY` before the deploy and run the seal backfill after it, as [Invitation token key (0055)](docs/cloudflare-coordinator-deployment.md#invitation-token-key-0055) describes. 0056 adds a nullable readiness generation to each group, and 0057 a nullable coordinator ID and tables for verified readiness records. Neither starts a preparation or changes access. A SQLite coordinator adds all three when it opens its file. The [upgrade from 0.49.1](docs/user-guide.md#upgrading-from-0491-to-0500) lists every step from the last stable release.
- Scripts that run `codemem coordinator invitation accept` with `--json` or without a terminal must add `--confirm-coordinator-join` to join.
- **Unpair device…** and `codemem sync peers remove` change only this device. To stop a device syncing with all your devices, use **Remove device**, which needs the coordinator admin secret.
- `codemem maintenance memory redact-secrets` lists as "Redacted here only" the memories in a synced scope that this device cannot show it created. Peers that received them keep the unredacted copy. Redact them on the device that wrote them, or remove them from the peers.
- Two devices paired without a coordinator still exchange no memories.

## [0.50.0-beta.4] - 2026-11-27

### Added

- **Sharing → Teams** can remove a person from one Team. On a device that holds the coordinator admin secret, **Remove member** reviews the devices that stop receiving the Team's Projects and the Team's pending invitations, revokes the invitations you keep selected, and offers **Retry revoking** for any that failed. A Team whose coordinator group is unclear shows a warning on its card. ([#2980], [#2981], [#2985])
- Coordinators record each Team's group, so a Team member removal applies only in the group the Team belongs to. The first Team invitation for a Team binds it to the inviting group, and a Team invitation for the same Team from another group is refused with `409 team_bound_to_other_group`. Admin devices read bindings with `GET /v1/admin/team-group-bindings`. Cloudflare deployments need migration `0053` before the new Worker mints any Team invitation. It binds existing Teams whose invitations all came from one group. A Team that more than one group invited to stays unbound, and its Team invitations are refused with `409 team_binding_conflict` until an admin binds it with `POST /v1/admin/team-group-bindings`. A SQLite coordinator adds the storage when it starts. ([#2982])

### Changed

- Coordinators match a presented invitation token by its SHA-256 digest only, no longer also by the stored token, and a lookup that matches nothing writes nothing. Join requests keep only the digest of their invitation token. Approving a join request refuses it with `404 invite_invalid` when its invitation cannot be resolved, so an approval never skips the check that the inviter was not removed. **Copy invite** and create retries answer `409 invite_link_unavailable` instead of handing out a stored value that is not a bearer token. Migration `0054` adds a `coordinator_metadata` table, where the Worker records its invitation token lookup version during the admin's digest backfill and floor requests, never during an anonymous lookup, and an operator records, with `POST /v1/admin/invite-tokens/lookup-floor`, that no earlier Worker serves the database. Earlier Workers approve the join requests this one stores without checking whether the inviter was removed, so Cloudflare deployments pause join approvals and deploy this Worker as a full cutover, never a gradual rollout, then run `POST /v1/admin/invite-tokens/digests` until it reports no rows left, to give invitations from before token digests their digest. This Worker is the rollback floor for later changes to invitation token storage. A SQLite coordinator fills the digests and records its lookup version when it starts. ([#3006])
- The Team setup list on the Devices, Sharing and Projects pages no longer waits for the coordinator. The Viewer checks Team setup completions with the coordinator in the background: at start, every 5 minutes, after coordinator settings change, and when the list is more than 30 seconds old. The list shows that check's results and says when it is out of date or has not run yet. Before, every read waited for the coordinator, which took 3 to 7 seconds on one store. A setup that another admin device finished differently on the coordinator is now switched off within 5 minutes even when nobody opens Team setup. Before, that happened only when someone opened it. Finishing setup still checks with the coordinator first. Showing the list never changes setup or access: drafts and setup recipient repairs happen in the check, only after it has read the coordinator's roster, completions and removals. Before it restores a completed Team's setup recipient, the check records the Team member removals it read, so a removed person's devices stay refused. It waits while this machine still pairs with or binds a device the coordinator removed from the group, and a failed removal read stops the repair and shows the Team as needing attention. ([#2996])
- `codemem service start` refuses to start a second local service on a database that another one is already using, even on a different port or through a symlinked path, and exits with an error. Before, two services could run on one database, and Team setup could interleave one service's draft change with the other's Finish. A background start also reported success before the service had started, and a start that lost could overwrite the running service's PID record. The running service holds a lock file next to the database until it exits. `codemem service restart` waits for the old service to release the database before it starts the new one. A refused start names the process recorded as holding the database, as an unverified hint, and `codemem service stop` reports a database that is still locked instead of "No background viewer found". Start and stop also find a running service from an earlier release that recorded itself beside a symlinked database path. ([#2998])
- A Team member removal applies only in the Team's own coordinator group: the group its setup came from, the group an admin device created it for, or the group the coordinator bound it to. Each enrollment check reads the bindings of the Teams it handles, and an accepted invitation is never taken as evidence of a Team's group. An accepted invitation grants its Team only when the Team's group is the invitation's group. A Team the coordinator has not bound yet, with nothing else naming a group, keeps its current access, but no removal applies to it and its invitations grant nothing. When the sources disagree, or the coordinator reports Team invitations for a Team from more than one group and nothing else names its group, no new removal applies to that Team, its invitations grant nothing, the removal step refuses it, and the devices of its current and former members are refused the scopes that hold its Projects until the Team's group is resolved. Removals already enforced keep applying, and devices of the admin device's own person keep their access. A Team invitation goes only through the Team's known group, and the Viewer refuses one through another group with `409 team_group_mismatch`. If the removal list or the bindings cannot be read, the check grants no Team access from invitations until it can. A removal list that was read still applies to Teams whose group is already known. ([#2983])

### Fixed

- Viewer reads of People and recipient-policy review, and the device inventory, no longer take the database write lock on every request. They checked this device's actor row by running its repair in a write transaction even when nothing needed repair, so another writer, such as the maintenance worker, could hold each read for up to the 5-second busy timeout and block other Viewer requests meanwhile. The reads now check the row first and write only when it needs repair or local capture awaits adoption. ([#2989])
- Memories that ended up without vectors now get them. The maintenance worker checks every 10 minutes for active memories that have no vectors under the current embedding model and indexes them, up to 500 at a time. Before, a memory whose queued vector work was lost, for example when a sync pass committed memories but failed to record their vector work, stayed out of semantic search, and status reported the semantic index as `pending` indefinitely. Status now says how many memories have no vectors yet. The job a new or changed memory starts is titled "Indexing memories" and says "Queued vectors for new or changed memories", instead of "Re-indexing memories", which read as a full re-index after every upgrade. ([#2987])
- `codemem status` reports the current state of sync and the observer. Sync no longer reports `error` when the sync daemon's last error came from other daemon work, such as coordinator maintenance, and peers have synced since. It reports a warning that says when the error happened and when a peer last synced. Peers whose last sync attempt failed, such as offline devices, are counted in a warning. The observer warning says how many batches failed in the last 24 hours and how long ago the most recent one failed, instead of only "failed recently". ([#2988])
- The sync daemon no longer ends a paired device's access when the coordinator removed an older key of that device but still has the key this device pinned enabled under the same device ID. It uses the coordinator's per-key removal evidence for that. Without that evidence, as from an older coordinator, it removes the device as before. ([#2984])
- Team setup reconciliation in the Viewer no longer creates or repairs this device's signing keys when it asks the coordinator which paired devices were removed. Without an existing usable identity, it reports the check as unavailable and keeps every pairing. ([#2984])
- Before an admin device applies a Team setup that another admin device completed, the Viewer reads the group's Team member removals, so a removal recorded on another admin device is honored first. When it cannot read them, it applies nothing in that pass and leaves the Team as it is. ([#2979])
- Building a prompt pack stops the Viewer from answering for about a third less time. One pack asked SQLite about 8,000 times whether a table or column exists, which took about 85 ms. The answers are now kept per connection until the schema changes. On a 12 GB store a pack build blocked the Viewer for 270 to 300 ms and now blocks it for about 190 to 200 ms. ([#3000])
- The sync daemon no longer stops the Viewer from answering while it checks which memories still need a sync record. Every sync pass read every memory for that check, on the Viewer's event loop. On a 12 GB store it blocked every request for about a second every two minutes, and for up to 17 seconds when the pages were not in memory. The check now reads only memories that are new or changed since the last pass. The first full check of an existing store starts with the first sync pass, continues in the maintenance worker and shows on the Health tab as **Preparing memories for sync** until it finishes. The first start after upgrading builds one index, which takes a few seconds on a large store. ([#2990], [#2995], [#2997])
- Two more periodic jobs no longer stop the Viewer from answering. The sync daemon's cleanup of rows received from each peer read every memory twice per peer, and the raw-event sweeper read every stored event and every flush batch on each tick to find sessions to flush. On a 12 GB store these blocked every request for 0.1 to 0.5 seconds each time and for several seconds when the pages were not in memory. Both now read only the rows with work, through indexes. The first start after upgrading builds three more indexes. ([#2991])
- `GET /api/health` answers without reading the database, so a busy or locked database can no longer delay it or make `codemem status` report that the Viewer did not answer. `database.reachable` now means the Viewer holds an open database connection. ([#2991])
- Legacy import keys that cannot be rewritten, because another memory already has the device-scoped key, are tried once and reported once in a warning. Before, every sync pass read them again. ([#2990])
- The Devices, Sharing and Projects pages load faster. `GET /api/sync/status` no longer waits for the coordinator. It answers from the last coordinator status it fetched, gives that status's age, and fetches a new one in the background. Before, every read could wait on several coordinator requests and a database write, which took up to tens of seconds on a large store and held up other Viewer requests, including its health check. Semantic-index counts are read from the vector index's own row counts instead of scanning stored vectors. The read also no longer writes to the database. On a store with 66,000 memories, the work that stays on the request went from about 0.8–1.0 s to about 0.15 s. ([#2986])

### Internal

- Core can plan which devices and Projects a recovery of a disabled Team restores, and preview that recovery. Nothing in the Viewer uses it yet. ([#2992], [#2993], [#2994])
- The reads that decide memory visibility moved into shared functions, with no change in behavior. ([#3001])
- CI: the Node 26 job only builds and runs the smoke tests when most of the suite is affected, and the Legacy Team Migration scenario waits for peer-b's background Team setup check before it checks the completion. ([#2978], [#2999])

**Upgrade notes and limitations:**

- This is an opt-in beta on npm's `beta` channel. Restart the Viewer and agent hosts after upgrading.
- Self-hosted Cloudflare coordinator operators must apply D1 migrations `0053_add_team_group_bindings.sql` and `0054_add_coordinator_metadata.sql` before deploying the Worker. Both add new objects, and a Worker from `0.50.0-beta.3` keeps working with them applied. 0053 also binds each existing Team whose Team invitations all came from one group, and it fails without being recorded if it cannot, so a later `migrations apply` runs it again. A SQLite coordinator applies both when it opens its file. See [Team group bindings (0053)](docs/cloudflare-coordinator-deployment.md#team-group-bindings-0053).
- The Worker in this release stores only the digest of invitation tokens, and earlier Workers would approve the join requests it stores without checking whether the inviter was removed. Roll it out exactly as [Invitation token digests (rollback floor)](docs/cloudflare-coordinator-deployment.md#invitation-token-digests-rollback-floor) describes:
  1. Back up the database and apply the migrations.
  2. Pause join approvals.
  3. Deploy as a full cutover with `wrangler deploy`, never a gradual percentage, and wait until only this version serves every Worker bound to the database.
  4. Run `POST /v1/admin/invite-tokens/digests` until both remaining counts are `0`, then resume join approvals. Until then, invitations from before token digests cannot be accepted or approved.
  5. Once no earlier Worker serves the database, record the floor with `POST /v1/admin/invite-tokens/lookup-floor`.

  This Worker is the rollback floor for invitation tokens: after recording the floor, roll back only to this Worker or a later one. If you ever roll back below it, pause join approvals until this Worker serves the database again.
- Only one local service runs per database. Its lock file, `mem.sqlite.viewer-lock`, sits next to the database and must be on a local filesystem, so mounting only the database file into a container is unsupported. A second `codemem serve` on the same database is refused, even on another port or through a symlinked path.
- Upgrade every admin device of a group before removing a person from a Team. Admin devices on `0.50.0-beta.2` or earlier do not read Team member removals, and admin devices on `0.50.0-beta.3` do not know which coordinator group a Team belongs to.
- The Team setup list shows the Viewer's last background check with the coordinator. After another device finishes a Team setup, this device's list can be up to 30 seconds behind while you are reading it, and up to 5 minutes when nobody reads it. Finish always checks with the coordinator first.

## [0.50.0-beta.3] - 2026-11-26

### Added

- Admin devices can revoke a Team invitation that nobody has accepted with `POST /v1/admin/invites/revoke`. A revoked invitation can no longer be accepted. An accepted one is refused and left as it is, and other kinds of invitation are refused with `409 invite_kind_unsupported`. ([#2973])
- Coordinators can store that a person was removed from one Team, so every admin device of the group can honor it. Admin devices record and list removals with `/v1/admin/team-member-removals`. A removal is permanent for that identity, and the person comes back only through a new Team invitation, under a new identity. Cloudflare deployments need migration `0052` before the new Worker records any. A SQLite coordinator adds the storage when it starts. ([#2966], [#2976])
- Admin devices keep a person removed from a Team removed. On each enrollment check, the Viewer reads the group's removals from the coordinator and revokes each removed membership in the same step. From then on, the device refuses that person's devices every scope that holds one of the Team's Projects, while scopes they reach through a direct share or another Team stay open. Applying a Team setup again, accepting an older Team invitation or reconciling accepted invitations no longer makes that person a member. A removal applies only to a Team that its own coordinator group set up. If the removal list cannot be read, including from a coordinator without removal support, the check grants no Team access from invitations until it can. Admin devices on 0.50.0-beta.2 or earlier do not read removals, so upgrade every admin device before relying on them. ([#2974], [#2975], [#2976])
- The pinned-peer check reply also reports, for the key each device was sent with, whether that key is removed or still enabled under the same device ID. It covers only devices that share a group with the asking device, now or through a removal there, and says nothing about blocked devices. Older clients ignore it. ([#2958])

### Changed

- Retrieval history keeps the candidates an attempt did not select (trimmed, dropped or deduplicated) for 14 days instead of 90. The attempt and the candidates it selected are still kept for 90 days by default, and pinned evaluation attempts keep every candidate. Every candidate is still recorded. While the Viewer runs, the maintenance worker removes the older unselected candidates in the same short batches as the rest of retrieval history; `codemem maintenance database prune-retrieval-ledger` removes them at once, and its dry run and `codemem memory stats` show how many are past the 14 days. A cached memory context reused after its unselected candidates are gone is no longer recorded as a copy of the original attempt. ([#2961])
- The Devices tab no longer shows a **Service devices** section. Relay health probes and other devices the coordinator runs are listed in a collapsed **Coordinator services** list at the bottom of the tab. On the Advanced tab, they no longer appear under **Devices waiting for review** or trigger **Pairing needed**. ([#2945])
- The Advanced tab titles the Project access row **Project access needs review** and counts every Project that needs review. The **Needs attention** label appears only above a list of attention items. ([#2945])
- The observer sends its configured reasoning effort on the **OpenCode account** connection, as the model variant. Before, these requests always ran at the service's default effort. If you configured an effort, extraction now runs at it, which can change cost and latency. A model that does not offer the effort keeps the service default, and a request whose effort the service rejects is retried once at the default. Observer status, replay and benchmark output report the fallback, per tier when tier routing is on, and Settings shows the requested effort next to the one applied. Replay and benchmark output also report temperature and output-token limits as not transmitted on this connection. ([#2949])
- The OpenAI rich-tier default is now `gpt-6.1-terra`, replacing `gpt-5.6-terra`, for tier routing, API-key and Codex session tiers, and Settings placeholders. A model you chose keeps precedence. In a small benchmark of 11 labelled batches with three repetitions, it recalled more required facts on rich batches than `gpt-5.6-terra` and costs half as much per input token at list prices. Benchmark cost estimates use list rates recorded on 2026-11-26, which correct the GPT-5.6 rates and add GPT-6 and Claude models. `diagnostics extraction benchmark` now records a batch whose observer call fails, finishes the other batches and exits with status 1, where before one failed call stopped the run and lost the finished batches. ([#2952])
- The default `observer_max_chars` is now 24,000 characters, up from 12,000, so the observer sees about 13,100 characters of each batch instead of 3,000. A value you set is kept. Input per batch rises by about 80 percent on rich batches and 50 percent on simple ones. Estimated from measured prompt sizes on 18 benchmark batches at about 4 characters per token, input costs about $0.0060 per rich batch on `gpt-6.1-terra`, up from $0.0034, and about $0.0005 per simple batch on `gpt-6-luna`, up from $0.0003, at list prices. These figures cover input only, because the connection used for the measurement reports no token usage. The observer instructions now say that a batch with only routine activity gets no summary at any budget. With more of a batch visible, the old wording led the observer to summarize batches it should skip. ([#2953])
- The user guide recommends observer models and reasoning effort per tier: `gpt-6.1-terra` at `medium` for rich batches and `gpt-6-luna` at `low` or `medium` for simple ones, based on a small benchmark run on 2026-11-26. It also explains how to set effort per tier. ([#2957])

### Fixed

- When a reviewed Team setup is disabled because it no longer matches the coordinator, the Team's devices stop being served the scopes that hold its Projects, from that moment and whatever a later membership refresh caches. Before, the Team was disabled but a device that was still paired and still cached as a member, such as one removed from the coordinator, could keep receiving the Team's scopes until codemem revoked its membership later. A Team device is one bound to a Team member, or reviewed in the Team's setup. A scope holds a Team Project when setup put the Project there, when a current mapping routes it there, including a mapping edited in the Viewer, or when it still stores the Project's memories. Devices with no tie to the Team, and Team devices in scopes without the Team's Projects, keep their access. Once the Team is set up again, the devices its setup includes are served again. For an active reviewed Team, a Team device outside its reviewed device list is now refused the Team's Project scopes at once, which is the access codemem's background reconciliation would give it after a delay. Such a device that also has a direct share of one of those Projects is refused that Project's scope too, until it is added to the Team. Stored memories are matched to a Project by their session's git remote or folder, so memories whose Project is known only another way count only through setup and mappings. ([#2969])
- The Devices inventory no longer counts a pairing made by accepting an invitation as one a person made, until that pairing finishes its first sync. Such a device shows as **Pairing needed** instead of ready for Identity setup, unless someone paired the same key with Pair or claimed it as their own. ([#2971])
- The **Local Claude session** observer connection sends the prompt on stdin instead of as one command-line argument, which at the 24,000-character default came close to the Windows command-line limit. Each call now runs from an empty folder codemem owns, without saving a Claude Code session and without loading your CLAUDE.md files, plugins, hooks, MCP servers or tools. Before, every observer call added a session to your Claude Code history and read your project instructions. A configured reasoning effort is now passed to the CLI, falling back once if the CLI refuses it, and observer status reports the fallback. Token usage from the CLI is kept for cost reporting. An expired CLI login now shows "Claude CLI is not signed in; run `claude auth login`" instead of a generic authentication error. ([#2972])
- When a Project's memories move to another Space, the cleanup notice for the Space they left goes only to devices with a membership record in that Space, which every device that could have received them there has. Before, every paired device received the notice, including one paired later that never had the memories, and learned the memory and Space ids. A notice for memories that were not in a Space still goes to every device, because nothing records which devices received them. When a memory that was not in a Space moves into one, a device outside the new Space now receives a cleanup notice that removes its copy, instead of the move, which named the new Space. Devices in the new Space still receive the move. ([#2968])
- When a provider refuses an **OpenCode account** request, observer status and replay output now show the reason the OpenCode service reported, the upstream status and the provider, for example `rate_limit` with status 429 from `anthropic`. Before, they showed only `request_failed`. The provider's own message text is not kept. The user guide also notes that Claude subscriptions provided through an OpenCode login plugin do not currently work on this connection, and suggests the API-key connection or an OpenAI model instead. ([#2970])
- A synced update can no longer change which device a stored memory names as its creator. It can still fill in a missing or `local` origin, as when a device claims a memory it wrote before sync was set up. Before, a member with write access could relabel another device's memory as its own and later remove everyone's copies of it with a cleanup notice. A cleanup notice now removes a copy only when it comes from the device that created the memory: the device named in the memory's id or in its verified source record, and, for older memories whose id names no device, the stored origin. ([#2967])
- A sync push that is already under way stops sending a Project's changes to a peer when this device loses access to the Project: its membership is revoked or denied, or its stored coordinator proof no longer matches this device's signing key. This includes a move that would remove the peer's copy from the Project. Before each request, the push checked only the peer's access, so this device kept sending until the pass ended and only the peer's own check could refuse them. ([#2965])
- An inbound sync operation of a type this version cannot apply is no longer recorded as applied. Before, a peer that knew the id of a future operation could send it early under an unknown type and stop the real operation from ever applying here. ([#2960])
- A peer that is refused a scope now gets the same answer whether this device does not know the scope, holds it inactive or at an older membership epoch, or has a local scope with that id. A refused push also no longer names the scope where this device stores a copy of the memory, unless the peer named that scope itself. The precise reason stays in this device's log and scope-rejection history. ([#2960])
- On the **OpenCode account** connection, a requested reasoning effort was sometimes dropped to the service default for about a minute, reported as `variant_not_listed`, although the model offers it. While the service loads its providers it can answer the model list with an empty or partial list, and codemem cached that answer. Codemem no longer caches an empty list, and fetches the list once more when a cached or partial list misses the effort. An effort the model really does not offer still falls back once, and observer status reports the reason. ([#2959])
- Sync attempt history no longer grows without limit. Each sync pass records one row per peer, and nothing removed them: one store held about 400,000 rows. While the Viewer runs, its maintenance worker now deletes attempts older than 7 days in short batches, with the same time limit and retries as retrieval history retention. Older attempts are kept when the Viewer, sync status or the sync pass still use them: each peer's 10 newest attempts, its latest success and its latest failure of each kind, and the 500 newest attempts overall. A removed peer's history follows the same rule. `codemem sync attempts` and the technical history in diagnostics now reach back 7 days plus those kept rows. The database file keeps its size until it is vacuumed. ([#2955])
- Retrieval history and outcome evidence are now deleted 90 days after they are recorded, as their retention dates always said. Nothing removed them before, so stores grew without limit. After upgrading, the Viewer's maintenance worker removes an existing backlog gradually, a few seconds of work at a time, so capture and search stay responsive; `codemem maintenance database prune-retrieval-ledger` removes it at once. The database file keeps its size until it is vacuumed. ([#2946])
- Projects shared through an older scope that holds several Projects no longer show as **Project access needs review** on the Advanced tab. They are listed as **Shared scope controls access**, nothing is required, and they no longer raise **Needs attention** or count in it. Codemem also stops checking them every few minutes and checks again only when their scope mapping or the scope's Projects change. ([#2947])
- The Projects list shows one row for entries with the same name, Space and repository, so years of old folders for one repository no longer fill the list. Folders with the same name in different Spaces or repositories stay separate and are the only ones that ask for a name review. Staying on this device is no longer reported as a warning, and entries named after an error message or an internal placeholder move to a **No usable name** filter. Nothing about how memories are assigned or shared changes. ([#2948])
- The observer no longer cuts its extraction instructions to fit `observer_max_chars`. At the default budget, the last 1,419 characters of the summary instructions were dropped, including one of the rules for skipping a low-signal summary. Only the observed content is clipped now, and observer status, replay and benchmark output report the budget and the lengths before and after clipping, per section. Instructions longer than the whole budget are reported as a configuration error and still sent in full. ([#2951])
- `observer_max_chars` has a minimum of 2,000. A lower value is raised to 2,000 with a warning. ([#2951])
- Over-budget observer content is cut by section instead of keeping only its beginning, so the end of the transcript, the tool events and the summary context are no longer the first to be lost. Each cut is marked with `[...]`. Content within its budget is sent unchanged. A custom `observer_max_chars` now also sets how much transcript and tool output is prepared for each batch, which before always used the default of 12,000. ([#2951])
- Text inside `<private>` blocks in a user prompt, the last assistant message, a delegated brief or a tool event no longer reaches the observer when events are passed directly to `ingest()`. Raw events received by the viewer were already stripped when stored. ([#2950])
- Text inside `<private>` blocks could still be stored and sent to the observer in four cases: nested blocks, where the text between the inner and outer closing tags survived; opening tags with attributes or extra spaces, which were not recognized; working directories, tool names, timestamps, object keys and session metadata, which were copied without being cleaned; and the repair request, which resent the previous response with any private text it quoted. All four are now removed before anything is stored or sent, and the OpenCode, Claude Code, Codex and Pi integrations remove them before writing to their retry spools or session hints. A block now protects text only within the message or tool field where it is written. See the user guide for the rules. Text stored before this release is not changed. ([#2950])
- The Claude Code and Codex plugins on the default branch pin the latest stable release again. Preparing a prerelease had moved them onto the beta, and plugin installs failed where only stable versions are available. ([#2940], [#2942])
- A move pushed by a peer needs the same scope access as a move it pulls: the old side needs the scope the memory leaves, and the new side the scope it enters. ([#2956])

**Upgrade notes and limitations:**

- This is an opt-in beta on npm's `beta` channel. Restart the Viewer and agent hosts after upgrading.
- Cloudflare operators must apply D1 migration `0052_add_team_member_removals.sql` before deploying the Worker. It only adds new objects, and a Worker from `0.50.0-beta.2` keeps working with it applied. Back up the database first, as described in the deployment guide.
- Admin devices on `0.50.0-beta.2` or earlier do not read Team member removals. Upgrade every admin device of a group before relying on them.
- The observer defaults change unless you set your own values: the OpenAI rich tier moves to `gpt-6.1-terra`, and `observer_max_chars` doubles to 24,000, which raises input per batch.
- A Team device outside an active Team's reviewed device list is refused the Team's Project scopes right away. Such a device that also has a direct share of one of those Projects is refused that scope until it is added to the Team.

## [0.50.0-beta.2] - 2026-11-25

### Added

- Memory search returns a compact, ranked index across MCP, the Viewer and Pi, with full details available by exact ID. MCP and native OpenCode callers can opt in to compact batch hydration. ([#2933])
- OpenCode Code Mode on supported 2.x hosts shows the codemem search and batch fetch signatures up front. The full tool catalog stays discoverable. ([#2934])
- The Projects list leaves out Projects that have no memories. A **No memories** filter shows them, and nothing is deleted. ([#2926])

### Changed

- Scopes with `manual` or `invite` authority no longer sync with other devices. Their memories stay visible and searchable on the device that holds them. Coordinator, personal and local scopes are unchanged. ([#2936])
- The People action is named **Remove from all sharing** and explains that it ends direct shares and access through every Team. Device removal confirmations say that Team membership stays the same. ([#2917])
- The Projects table shows one row per Project and readable names for path-only and unnamed Projects. Search finds unnamed Projects by "No project". ([#2919], [#2920], [#2925])

### Fixed

- Removing a device now ends its cached scope access on this device, and a scope permission refresh that began before the removal cannot restore it. ([#2929])
- A push to a peer rechecks the peer's pairing and scope access before every batch. ([#2930])
- A completed Team stays active when a device missing from its roster has a verified coordinator removal, and the removed device's access on this device ends first. The Team also stays unchanged when removal records cannot be read. ([#2918], [#2928], [#2931])
- Operations and snapshots pulled from a peer need the sender's coordinator proof for every scope they change, whatever sync capability the peer reports. A memory created on this device in a local scope is never changed by a peer. ([#2937], [#2938])
- A snapshot checks the pairing again before it writes, so a device removed during a download leaves sync state unchanged. ([#2938])
- OpenCode and Pi keep nested tool calls in captured sessions. ([#2932])
- The Viewer explains why a device removal preview was refused, lays out removed devices in rows, notes Projects shared through a group, and shows a **Team needs recovery** card for a disabled Team. ([#2914], [#2916], [#2927])
- Relay health probes stay under Service devices after coordinator discovery adds a peer record, instead of asking for pairing. ([#2915])

**Upgrade notes and limitations:**

- This is an opt-in beta on npm's `beta` channel. Restart the Viewer and agent hosts after upgrading.
- No coordinator database migration is needed since `0.50.0-beta.1`. Cloudflare operators should redeploy the Worker to pick up the current code.
- A device that still holds a `manual` or `invite` scope cached from before 0.46 stops syncing that scope.
- A removed device can still retract replicas of memories it created.

## [0.50.0-beta.1] - 2026-11-24

### Added

- Share Projects with Teams or individual people from the Viewer. Create a Team, review the Projects an invitation grants, and add another device without manually pairing it.
- Devices offers **Remove device** and **Block device permanently**. An eligible removed device can return with a fresh invitation or, when linked to a Google account, `codemem sync rejoin`. Permanent Block prevents that device ID and key from returning.
- Stop and resume a received Project on this device without changing access on your other devices.
- OpenCode 2.2.6 and later can share one `codemem mcp` process across all projects instead of starting one per project directory. Run `codemem setup --opencode-only --opencode-mcp pooled` to opt in, and the same command with `--opencode-mcp stdio` to go back. Searches, writes, and sharing scopes still follow the project each call came from. Every project must load the codemem plugin, and the default is unchanged. See [Shared MCP server](docs/plugin-reference.md#shared-mcp-server-on-opencode-2-opt-in). ([#2765], [#2766], [#2768])
- MCP clients can use `memory_session_search` to search stored Pi user/assistant transcripts with the same bounded results and project/session filters as Pi's existing native tool. Pi tool-mode defaults and OpenCode's native tool catalog are unchanged.

### Changed

- `codemem coordinator invitation create` now creates Team or add-device invitations from a Team admin's own device and no longer creates connection-only codes. Run it with `--team <name>` or `--add-device` and `--review` to see the Projects the invitation shares, then again with `--reviewed-onboarding-digest <digest>` to create it. The old `invitation create <group>` form fails with that guidance. To connect a device without sharing Projects, use `codemem coordinator device enroll`. Older connection-only codes can still be imported in 0.50, and 0.51 stops accepting them. See [Invite-driven enrollment](docs/coordinator-deployment.md#invite-driven-enrollment-recommended).

**Upgrade notes and limitations:**

- This is an opt-in beta on npm's `beta` channel. Restart the Viewer and agent hosts after upgrading.
- Upgrade the coordinator before using Google sign-in rejoin. Cloudflare operators must apply pending D1 migrations through `0051_add_device_rejoin.sql` before deploying the Worker. Back up the database and follow [Apply the D1 migrations](docs/cloudflare-coordinator-deployment.md#5-apply-the-d1-migrations).
- Older peers may retain direct pairings after coordinator-wide Remove. Update those peers or unpair the removed device manually.
- Remove and Block do not erase memories already copied to a device. Previously shared imports without a known author may remain on recipients after Project access is revoked.

## [0.49.1] - 2026-11-15

### Fixed

- The OpenCode plugin no longer opens a visible console window on Windows for each child process it starts during plugin load and use. ([#2745])
- OpenCode capture pauses after the Viewer rejects events with `viewer_identity_mismatch` instead of retrying forever. Saved events are kept, and OpenCode shows one warning explaining how to align the Viewer and OpenCode environments. Restart both after fixing the environment. ([#2744])
- Health shows offline or sleeping devices as "Waiting for devices" instead of reporting failed receives. Transfer errors and trust, scope, or version rejections still need attention. Receive errors stored before the upgrade clear after the next successful receive. ([#2746])
- Long runs of quote characters in distill rules or judge verdicts, and long plugin source strings, no longer cause slow regular-expression matching. Plugin event IDs always use `crypto.randomUUID()`. ([#2748])

## [0.49.0] - 2026-11-14

### Added

- `codemem memory context <task>` retrieves task-relevant memories, and `codemem memory context trace <task>` explains which memories were selected. ([#2630])
- MCP supports the 2026-07-28 discovery protocol alongside legacy `initialize` clients over stdio and HTTP. ([#2599])
- My Account offers **Connect this device** when a linked device needs its ownership recorded and a fresh Google sign-in can complete it for the same Identity. ([#2667], [#2677])

### Changed

- **Breaking: grouped CLI commands.** Commands now use `memory`, `session`, `service`, `maintenance`, and `diagnostics` groups. Use `codemem memory search` instead of `codemem search`, `codemem diagnostics capture status` instead of `codemem db raw-events-status`, and `codemem service status` instead of `codemem sync status`. See [Command migration](docs/cli-reference.md#command-migration). Hidden compatibility entrypoints remain for installed integrations. ([#2630], [#2632])
- The Viewer Feed loads pages without discarding older results on refresh. Project assignment previews stream their rows, and status and Project lists use indexed queries. ([#2608], [#2609], [#2619], [#2624], [#2661], [#2662])

### Fixed

- Linked devices can finish ownership setup from existing verified account claims and controller reviews. Devices under the same coordinator Identity can then sync without an invitation. ([#2664], [#2666], [#2669], [#2675], [#2676], [#2727], [#2728])
- Account status, device setup, account changes, and ownership recovery work on coordinators running SQLite 3.54.0 or 3.54.1. ([#2680], [#2682], [#2716])
- OpenCode 2 captures conversations in the correct project when one host serves multiple projects. Moving a session preserves the project and sharing scope of its earlier activity. ([#2731])
- Capture retains rejected payloads for inspection and explicit recovery so later queued activity can proceed. Failed extraction retries keep their original event range, and capture reports the stage where a failure occurred. ([#2581], [#2612], [#2613], [#2647], [#2655])
- Local memory writes and redaction durably schedule vector repair. Obsolete source snapshots and stale pending vectors no longer affect semantic ranking. ([#2587], [#2592], [#2593], [#2596], [#2605])
- Relayed sync accepts valid requests that arrive before the receiving device finishes preparing to read them, avoiding a timing-dependent disconnect. ([#2739])
- Relay health readiness refreshes after successful coordinator requests, preventing an expired published stamp from rejecting an otherwise healthy exchange. ([#2740])
- Background sync revalidates expired Space permissions before selecting a peer's relay route, including after slow earlier exchanges. ([#2741])

**Upgrade notes and limitations:**

- Restart the Viewer and agent hosts after upgrading. Update scripts to use the [grouped CLI commands](docs/cli-reference.md#command-migration).
- Self-hosted Cloudflare coordinators must apply migration `0044_add_rebind_start_authority.sql` before deploying the new Worker. See [Cloudflare coordinator deployment](docs/cloudflare-coordinator-deployment.md).
- Devices without a coordinator admin secret do not run automatic enrollment maintenance.
- Relay sync can still fail intermittently with `relay_aborted`. The cause remains under investigation.
- Native Pi saved-cutoff HTTP recovery is unsupported. Native Windows retained-capture recovery has not completed validation. Existing failed capture batches require explicit recovery.

## [0.49.0-beta.7] - 2026-11-13

### Fixed

- Saving a memory waits for an active database writer before reading its source identity, avoiding immediate database-lock failures during concurrent background work. ([#2737])

## [0.49.0-beta.6] - 2026-11-13

### Fixed

- The Viewer's **Sync now** action refreshes stale Space permissions before choosing relay, so manual retries do not have to wait for the next background refresh. A failed refresh is attempted only once per all-peers request. ([#2735])

## [0.49.0-beta.5] - 2026-11-13

### Fixed

- OpenCode 2 captures each conversation once in the correct project when one host serves multiple projects. Sessions can move between projects and worktrees while earlier activity keeps its original project and sharing scope. ([#2731])
- Exhausted capture batches containing only brief acknowledgements complete without false failure warnings. ([#2730])
- Capture failures include more detail about why generated memories were rejected. Existing failed batches remain available for review and explicit recovery. ([#2730])

## [0.49.0-beta.2] - 2026-11-10

### Added

- My Account offers **Connect this device** when a linked device still needs its ownership recorded and the coordinator can complete it with a fresh Google sign-in for the same Identity. ([#2667], [#2677])

### Changed

- Space-assignment previews stream their rows, and the Projects list finds visible Projects through indexed checks. ([#2661], [#2662])
- Enrollment issue details show the coordinator and group, so two issues for the same device can be told apart. ([#2654])
- Grouped Project entries open directly below their group, before Advanced Space assignment. ([#2657])
- Sharing review shows saved coverage separately from requested additions, and a fully covered recipient cannot be added again. ([#2658])

### Fixed

- **Linked devices finish setup without manual repair.** A device that was enrolled before account linking, or linked before ownership was recorded, could stay out of sync with a repeating enrollment error. Background maintenance now records its ownership with the coordinator when the device's own committed account claim proves it, and first account linking records ownership in the same step. Two devices that the coordinator lists under the same Identity can then publish to each other and sync without an invitation. Sharing settings, exclusions, keys, other devices, and memory history are unchanged. ([#2664], [#2666], [#2669], [#2675], [#2676])
- Enrollment maintenance keeps running against a coordinator that is older, has account sign-in turned off, or uses a URL the signed setup request cannot use, such as plain HTTP. ([#2678], [#2679])
- Signed device setup works on a Cloudflare D1 coordinator that runs SQLite 3.54.0 or 3.54.1. ([#2680])
- `codemem status --json` and `codemem service status --json` now report recent observer batch failures as `observer.state: degraded` with attention code `observer_recent_failures`, replacing `backoff` and `observer_backoff`. Historical failures no longer trigger that warning. The CLI health probe cannot confirm the worker's active backoff timer. ([#2656])
- Saving a Project Space assignment no longer fails with `Invalid string length` when unrelated session metadata makes the confirmation fingerprint too large to serialize at once. ([#2660])
- Capture failures are reported at the stage where they happened, and input with nothing to process no longer reads as an observer failure. ([#2655])
- OpenCode V2 `shell` command results are kept during capture instead of failing as unprocessable input. ([#2659])

**Upgrade notes and limitations:**

- This is an opt-in beta on npm's `beta` channel. Restart the Viewer and agent hosts after upgrading.
- Automatic setup completion needs a coordinator with these changes. Self-hosted Cloudflare coordinators must apply migration `0044_add_rebind_start_authority.sql` before deploying the new Worker. See [Cloudflare coordinator deployment](docs/cloudflare-coordinator-deployment.md).
- A device without a coordinator admin secret does not run enrollment maintenance, so it does not complete setup automatically.
- On a Cloudflare D1 that runs SQLite 3.54.0 or 3.54.1, account status in My Account, **Connect this device**, account connection changes, and legacy owner resolution answer 503 until D1 runs a fixed SQLite. Device setup completion and sync are not affected.

## [0.49.0-beta.1] - 2026-11-09

### Added

- `memory context <task>` and `memory context trace <task>` provide the public manual-retrieval and selection-explanation commands. ([#2630])
- MCP supports both the 2026-07-28 discovery protocol and legacy `initialize` clients over its existing stdio and HTTP entrypoints. ([#2599])
- The Viewer Feed loads scoped projections and cursor-paged results, retains older pages when it refreshes, and loads hidden event context on disclosure. ([#2619], [#2624])

### Changed

- **Breaking: grouped CLI commands.** Commands now use `memory`, `session`, `service`, `maintenance`, and `diagnostics` groups. Use `codemem memory search` instead of `codemem search`, and `codemem diagnostics capture status` instead of `codemem db raw-events-status`. Replace `sync status` with `service status` for overall health or `sync peers` for peer details. Coordinator actions also move into resource groups, including `coordinator account link`, `coordinator device list`, and `coordinator schema diagnose-team`. See [Command migration](docs/cli-reference.md#command-migration). Hidden compatibility entrypoints remain for installed integrations, including `codemem serve` and selected older coordinator instructions. ([#2630], [#2632])
- Viewer status uses indexed counts and shares simultaneous reads. Refreshes avoid nonessential capture-backlog scans. ([#2608], [#2609])
- An MCP request for an unknown tool now returns JSON-RPC error `-32602`. Registered-tool validation and execution errors keep their existing result behavior. ([#2599])

### Fixed

- Failed extraction retries keep their event range stable when new events arrive. Rejected capture receipts can be inspected and explicitly recovered through the Viewer HTTP route. `--keep-receipt` preserves the receipt after an acknowledgement when content under an event ID is uncertain. ([#2581], [#2612])
- OpenCode and native Claude, Codex, and Pi capture retain verified payload rejections so later queued events can proceed. Retention preserves saved bytes and stops draining on failure. Claude keeps its current boundary fallback, and Pi keeps saved cutoffs and unfinished boundary work retryable. Older queued Claude boundaries can require explicit recovery. ([#2613], [#2647])
- Duplicate-only capture replay can fill missing session context without replacing populated fields. Mixed batches derive updates from newly inserted events. Runtime-context retries reuse the first valid saved envelope, and size rejections apply only to the posted copy. ([#2644], [#2646])
- Local writes and redaction durably enqueue vector repair. Maintenance rejects obsolete source snapshots and stale job generations, and stale pending vectors no longer affect semantic ranking. ([#2587], [#2592], [#2593], [#2596], [#2605])

**Upgrade notes and limitations:**

- This is an opt-in beta. Install it from npm's `beta` channel. The `latest` stable channel remains unchanged.
- Restart the Viewer and agent hosts after upgrading so they load the new backend and UI.
- Update scripts and user-facing instructions to the grouped CLI commands in the [CLI reference](docs/cli-reference.md#command-migration). Existing hidden compatibility entrypoints are for installed integrations, not new automation.
- MCP protocol compatibility does not enable cross-project pooling. Callers still need their directory for search scope, write-session paths, and project context.
- Historical completed-vector coverage reconciliation remains deferred. The new coverage helpers preserve forgotten vectors. ([#2607])
- Native Pi saved-cutoff HTTP recovery is unsupported. Native Windows retention has not completed validation. Unsafe permissions or unsupported filesystem synchronization stop retention or draining and produce an inspection warning. The commands do not change permissions.
- Concurrent scoped reset and late-response behavior has not completed beta qualification.

## [0.48.0] - 2026-11-06

### Added

- **Relay sync.** When two devices cannot reach each other directly, sync goes through an encrypted relay hosted by the coordinator. Each pass tries a direct connection first and uses the relay only when that fails. Sync returns to direct on its own once the direct path works again. The relay sees only ciphertext and frame sizes, and it stores nothing: a peer that is offline is unreachable until it comes back. Relay is on for every device whose coordinator offers it. To turn it off on one device, set `sync_relay_enabled: false` (or `CODEMEM_SYNC_RELAY_ENABLED=0`) and restart `codemem serve`. Self-hosted Cloudflare coordinators enable it per group; see [Relay](docs/relay.md). ([#2480], [#2482], [#2483], [#2484], [#2485], [#2487], [#2492], [#2494], [#2498], [#2500], [#2502], [#2505], [#2506], [#2507], [#2508], [#2510], [#2512], [#2513], [#2515], [#2520], [#2523], [#2529], [#2532], [#2535], [#2536], [#2543], [#2544], [#2545], [#2546], [#2547], [#2557])
- `codemem sync relay-keys` lists and approves the relay service key that each coordinator advertises. ([#2514])
- **Headless account linking.** `codemem coordinator link-account <group> --headless` links a device with no browser, such as a container or a server reached over SSH, to a Google account. The terminal shows a URL and code, waits while someone approves in a browser, then asks for confirmation before linking. Devices cannot be moved or enrolled into a headless-linked account. See [Link a device without a browser](docs/user-guide.md#link-a-device-without-a-browser). ([#2572], [#2574], [#2575])
- **OpenCode memory tools in the plugin.** The OpenCode plugin can register `codemem_memory_*` tools itself, behind a flag, so a thin host no longer needs the per-project MCP entry. Once the tools are on, setup stops installing that entry. ([#2503], [#2504], [#2517], [#2521], [#2524], [#2527], [#2533])
- The Viewer's sync activity shows send health and receive health separately, with the evidence behind each. ([#2475], [#2476], [#2477], [#2481])

### Changed

- **Breaking:** `@codemem/pi-extension` now declares Pi `>=1.1.0 <2`; upgrade an older host with `pi update` before installing. Native tools remain the setup default (15 `memory_*` tools), and the explicit `native` / `mcp-adapter` modes are unchanged. See [Pi host compatibility](docs/versioning.md#pi-host-compatibility). ([#2438])
- Sync pull and snapshot pages are capped at 1 MiB so they fit through the relay route. ([#2520])
- The shared Viewer keeps running, and every OpenCode project that uses it checks its health. ([#2518])
- Downloaded embedding models are stored in `~/.codemem/models`. A model load that fails is retried. ([#2561], [#2562])

### Fixed

- Hosted Gemini OAuth callbacks are accepted, including web user-bound ones. ([#2519], [#2548])
- Raw-event capture serializes flush claims per stream and persists their generations, so concurrent flushes no longer lose or duplicate work. ([#2555], [#2556], [#2565], [#2567])
- Sync keeps a receive failure visible until every scope has been checked. ([#2573])
- Vector catch-up maintenance keeps moving and reports worker errors. ([#2576])
- Maintenance releases can be cut from an isolated release line. ([#2530])

**Upgrade notes and limitations:**

- Restart the Viewer and agent host after upgrading packages so the new backend loads.
- Self-hosted Cloudflare coordinators must apply migration `0043` before deploying this Worker; headless linking needs it. Coordinators that want relay must also apply `0041` and `0042`, set the relay secrets, deploy, and then run the relay admission setup for each group. A coordinator that skips the relay steps keeps working and its devices stay on direct sync. See [the deployment guide](docs/cloudflare-coordinator-deployment.md).
- Relay works between two devices on 0.48. A 0.48 device syncs directly with 0.47 peers and does not try to relay to them.
- Coordinator-assisted NAT traversal (hole punching) is not in this release.

## [0.47.3] - 2026-10-28

### Added

- `codemem coordinator diagnose-team-setup` checks a coordinator's completed legacy Team setup against a private temporary database copy and names the check that fails. It works before opening the Team in the Viewer and leaves the original database unchanged. The Viewer also logs the original failing check when a setup request fails. ([#2422], [#2426])

### Changed

- Packaged-artifact tests now exercise Team recovery through installed CLI, core, and Viewer packages, including a new device that has only its signed-in person's record. They also cover repeated recovery, Space membership controls, and rejection of disabled or rekeyed devices. ([#2428])

### Fixed

- A new device can now recover a completed Team without already having person records for every teammate. Recovery creates missing non-local records from the validated completion and preserves existing identities and ownership evidence. ([#2427])
- Opening a saved stale Team review now revalidates it once instead of requiring an initial Retry click. A failed automatic refresh remains visible for review. ([#2425])
- Team setup lists now report recovery blockers instead of offering a migration that cannot load. Recovery also preserves verified matching sharing policy when a local Project scan limit prevents applying a coordinator completion after a publication conflict. Failed completion reads no longer trigger publication of an older local setup. ([#2424])
- Leaving one of a completed Team's Spaces, or losing access to all of them, no longer makes that device treat the Team as needing setup again. Space refreshes also stop re-archiving Spaces that were already archived. ([#2423])
- A legacy Team completed on another device now applies on a device that is not a member of every Space the Team maps Projects into. Previously, opening Team setup on that device failed on every load, and a failed apply could turn off the Team's sharing on that device. The device shares only the Projects in Spaces it belongs to and adds the others if it joins those Spaces later. ([#2421])

**Upgrade notes:**

- Restart the Viewer and agent host after upgrading so the new backend and UI load. No coordinator schema migration is required.
- Newly recovered people may appear as **Team member** because the completed setup does not include person names. Recovery does not merge existing people or verify account ownership.
- The diagnosis command needs temporary disk space for a full database copy. It removes the copy afterward.

## [0.47.2] - 2026-10-28

### Changed

- Peer discovery and project-invite checks use more targeted coordinator database queries. ([#2412])
- Adding a device to an existing Google-linked Identity uses fewer coordinator database calls during confirmation. ([#2416])
- Observer instructions require unsupported claims to be omitted rather than qualified with comments about missing context or unmeasured results. ([#2415])
- Recovery snapshot assertions and mocked retry tests run faster, and TypeScript-source scanning avoids repeated full-prefix searches. ([#2418], [#2419])

### Fixed

- **Sign in with Google** is available after recovering a linked account owner even when this device's old Identity still needs review. Sign-in uses the existing coordinator checks and Google verification before asking you to confirm an Identity switch. ([#2413])
- Account ownership reviews collect the twelve evidence categories in one database snapshot instead of twelve separate reads. This removes 11 database calls per preview and 22 per confirmation while retaining schema validation and atomic freshness checks. ([#2414])

**Upgrade notes and limitations:**

- Restart the Viewer and agent host after upgrading so the new backend loads.
- Redeploy a self-hosted Cloudflare coordinator to use the coordinator query optimizations. Installations already upgraded to the 0.47.0 schema need no new migration.
- Headless sign-in still needs a supported callback route. Forwarding only the Viewer port is insufficient.

## [0.47.1] - 2026-10-27

### Fixed

- **Review account ownership** waits at least 10 seconds for the coordinator, or longer when `sync_coordinator_timeout_s` is higher. Owner reviews read the full Team history and confirming sends two requests, so the 3-second default made previews fail intermittently and made Confirm report every group as `unknown` without saving anything on the coordinator. ([#2410])
- When `~/.codemem` is writable by your group or other users, as some managed workspaces create it, account ownership review names the folder and the `chmod` command that fixes it instead of reporting that the coordinator didn't answer. ([#2410])
- The account ownership dialog wraps long fingerprints and IDs, shows the coordinator once, clears earlier results when you preview again, says why **Confirm account ownership** is disabled (including a preview that expired after 5 minutes), and explains that only one ownership request runs at a time. ([#2410])

**Upgrade notes:**

- Restart the Viewer after upgrading so the new backend loads. No coordinator migration is needed.

## [0.47.0] - 2026-10-27

First stable 0.47 release. It includes everything in the 0.47.0 betas below.

### Added

- **Sign in with Google** in **My Account** sets this device's Identity from your Google account. If the account belongs to another Identity, the browser shows both Identities and the Teams this device would lose, and the device switches after you confirm. If the account is already linked to this device's Identity from another device, signing in gives this device its own proof so it can refresh or unlink the account. Memberships and Project grants never move, and memories keep their original author. See [Sign in with Google on a device](docs/user-guide.md#sign-in-with-google-on-a-device). ([#2390], [#2395], [#2396], [#2398], [#2399], [#2400], [#2401], [#2402], [#2403], [#2405], [#2406])
- A device bound to an Identity through an ownership binding can refresh and unlink that Identity's Google account. ([#2397])

### Changed

- Google account details appear only on a device with its own proof for the Identity; other devices show **Linked on another device**. ([#2394])
- Guessed labels from older migrations no longer count as device ownership, and Team setup suggests only this device's own Identity. ([#2392], [#2393])
- Account ownership review suggests recorded owners, explains blocked and empty states, and keeps admin review capacity for owner suggestions. ([#2387], [#2388], [#2389])
- The Viewer lets you choose which coordinator group My Account checks, and names the owner-only account state. ([#2391])

### Fixed

- Devices that hand out Project access move a device that switched Identities to its new Identity, instead of revoking it from every shared Project. They do this only when the coordinator's ownership binding names the new Identity, the pinned key still matches, and the new Identity is already known. ([#2407])
- Device ownership bindings can no longer be replaced through SQLite rowid updates. ([#2404])

**Upgrade notes and limitations:**

- Restart the Viewer and agent host after upgrading packages so the new backend loads.
- Self-hosted Cloudflare coordinators must apply migrations `0038`, `0039`, and `0040` before deploying this Worker. See [the deployment guide](docs/cloudflare-coordinator-deployment.md). SQLite coordinators upgrade when they open.
- A device can switch or bind its Identity only once. Teams the old Identity belonged to are not requested automatically for the new Identity yet, and switching shows no follow-up notice yet.

## [0.47.0-beta.4] - 2026-10-25

### Added

- Reviewed account-owner recovery: **My Account** offers **Review account ownership** for review-required, conflicting, or mismatched account states. It previews the full retained history, requires a fresh scoped confirmation, and displays the confirmed owner separately from the Memory author and sharing Identity. See [Repair a reviewed account owner](docs/user-guide.md#repair-a-reviewed-account-owner).
- Explicit coordinator owner-resolution schema upgrade and retained, immutable owner-resolution receipts, verified with existing device keys.
- Packaged worker-based semantic retrieval for installed CLI and plugin runtimes.
- Native Pi session search (`memory_session_search`) with a CLI fallback.

### Changed

- Semantic retrieval uses a bounded queue: cancellation removes queued work, and shutdown drains started work before SQLite closes.
- Validated vector generations and catalogs during audit, maintenance, and rebuilds; semantic search uses validated vectors while keyword retrieval remains available during repair.
- Upgraded vector layouts transactionally before requests, preserving existing memories and vector identities.
- Projects review treats local Identity suggestions as optional, records only applicable review responses, and keeps Sharing and Devices actions separate from review decisions.
- Manual **Sync now** keeps a visible pending status and result in the Viewer header across tabs.

### Fixed

- New Team setup records reject conflicting Identity assignments for the same device or signing key; existing records/replays and exclusions unchanged.
- Kept retained owner consistency through controller creation, claims, enrollment, and future Team completion.
- Skipped cancelled jobs before semantic preparation, and started semantic workers correctly when a store uses a relative database path.

**Upgrade notes and limitations:**

- Restart the Viewer and agent host after upgrading packages so the new backend loads.
- Applications that own an asynchronous semantic store should await `closeAsync()` during shutdown so workers stop before SQLite closes.
- Account-owner recovery needs a coordinator with the owner-resolution schema upgrade. Coordinator upgrades and live recovery rollout remain separate operator steps; this release does not change any coordinator.

## [0.47.0-beta.3] - 2026-10-22

### Changed

- Materialized authorized semantic-search candidates and reused indexed vector metadata snapshots instead of repeating metadata reads.
- Paged vector coverage in rowid order and used indexed, visibility-preserving Viewer aggregates.
- Reduced polling in unfocused Viewer tabs and throttled detailed health refreshes.
- Deferred Claude file-context work to an HTTP-first pre-read hook, with CLI fallback, and reused verified CLI invocations instead of repeating availability probes.

### Fixed

- Applied file-context visibility rules before result limits and shared Claude file selection and injection tracking across transports.
- Validated vector rebuild cutovers against exact vector catalogs and corpus epochs, with exact-identity batch cleanup and race-safe completion.
- Accepted queued Claude ingest acknowledgements and reported transport fallback diagnostics without exposing event contents.
- Rejected empty file-context transport input before parsing it.

**Upgrade notes and limitations:**

- Restart the Viewer and agent host after upgrading packages so the new hooks and backend load together.
- Ownership reconciliation remains under beta investigation and is not fixed by this release.

## [0.47.0-beta.2] - 2026-10-21

Supersedes the beta.1 candidate, which was tagged but not published to npm.

### Changed

- Consolidated release history in this changelog and removed standalone release-note documents. GitHub release announcements remain separate.
- Managed-peer refresh now rejects a revoked device ID or signing key. If a refresh fails or the coordinator is offline, the peer keeps its last applied policy.

### Added

- Added reviewed Team and add-device onboarding that shows the Projects a recipient device will inherit before acceptance. Adding a device keeps the existing Identity and signing keys; it does not create extra Project grants.
- Added optional Google account linking in the Viewer for an eligible enrolled Identity. Linking an account does not add Team membership, Project access, or a new coordinator grant.
- Added account-backed owner enrollment for a fresh profile when the coordinator has a configured identity provider, operator bootstrap or qualification, and trusted Identity-group grants. A normal account sign-in is not enough to enroll an owner or grant Project access.
- Added operator-only coordinator-wide device revocation by device ID and canonical signing key. A refreshed managed peer denies a device that reuses either value; revocation stops future delivery but cannot delete memories already copied to that device.

### Fixed

- Added the missing CLI handoff for recipient invitation review and acceptance: use `coordinator import-invite --review`, then pass the returned digest with `--reviewed-onboarding-digest`.
- Rejected invitation inspection and join redirects so invitation tokens are not forwarded to another endpoint.
- Pinned the bundled Claude and Codex MCP launchers to the plugin's exact release, so prerelease plugins do not start the previous stable backend.
- Raised the MCP SDK minimum to 1.32.0 to exclude versions affected by CVE-2026-111767 and CVE-2026-111769; the lockfile resolves 1.32.1.
- Updated the release-only sharing-domain test fixture to supply valid keys and enrollment evidence without changing production access rules or expected visibility.

**Upgrade notes and limitations:**

- Restart the Viewer and agent host after upgrading packages. Use a separate fresh profile for an owner's new device; do not replace the existing device's keys or profile.
- Google account linking requires a browser and the Viewer on the same host. It does not provide an SSH callback workaround.
- Live headless checks covered operator-reviewed add-device enrollment, local Viewer API capture, non-interactive process restart, and signed coordinator requests. Automatic cross-device sync, OS-reboot persistence, and agent-hook capture were not verified in that live test.
- Relay is not included. Exceptional account recovery is not included.

## [0.46.2] - 2026-10-01

### Changed

- Organized observer Settings around separate OpenCode account, API key, local Claude, and local Codex connection modes, with actual defaults and clearer save/apply feedback. Existing legacy routing remains unchanged until the connection is explicitly selected. ([#1875], [#1877], [#1879], [#1880])
- Grouped Simple and Rich model settings. OpenAI/Codex defaults use `gpt-6-luna` for Simple and untiered requests and `gpt-5.6-terra` for Rich; saved model choices remain intact. ([#1878], [#1880])

### Fixed

- Prevented API-key mode from using cached subscription credentials and OpenCode-account mode from falling back to a direct API key. ([#1880])
- Preserved Automatic connection choices on save and reconciled active tier routing after a connection draft is reverted without overwriting explicit routing choices or other drafts. ([#1880], [#1882])
- Matched custom provider prefixes case-insensitively while preserving configured provider IDs, model-ID case, and direct-provider model mappings. ([#1882])
- Retried OpenCode 2's exact pre-generation cold-start model-selection rejection without changing the selected provider or model; other errors and uncertain outcomes are not retried by this path. ([#1881])

### Removed

- Removed the misleading observer model check; model suggestions do not guarantee account access. ([#1876])

## [0.46.1] - 2026-09-29

### Added

- Added live application of observer Settings, model suggestions, and an on-demand synthetic model check (removed in 0.46.2).
- Added per-device sync health, selected-peer sync actions, and past-24-hour inbound/outbound operation counts.

### Fixed

- Routed newly captured OpenCode 2 events with implicit credentials through the signed-in service without requiring legacy `auth.json`; older events and explicit connections retain their previous routes.
- Retained queued raw events when observer authentication is missing and recovered eligible historical gaps without rewinding session cursors.
- Finished usage-only windows without observer calls or new memories; missing or invalid events remain failed for diagnosis.
- Reused durable spool entries when repeated event IDs differ only in delivery timestamps, and reported safe failure stages without logging event contents.

**Upgrade notes and limitations:**

- OpenCode 2 stateless generation and local Claude/Codex sessions do not enforce provider-side output-token caps. Wait and response-size limits do not cap upstream generation or charges.
- Restart the viewer and agent host after upgrading packages; a running viewer does not switch builds automatically.

## [0.46.0] - 2026-09-27

### Added

- Added Pi coding-agent support through setup, lifecycle capture, native memory tools, and memory-pack injection on the request copy without changing the system prompt. ([#1788], [#1778], [#1831])
- Added exact-Project sharing actions, first-run guidance, source-device information, and device renaming from the Devices view. ([#1770], [#1786], [#1773], [#1846])

### Changed

- Grouped related repository worktrees in Projects and devices by Identity, and made Feed cards show more useful content. ([#1835], [#1780], [#1843])
- Reduced repeated reads in Projects, sharing summaries, and sync status on large stores. ([#1857], [#1746], [#1860])
- Added safe sync failure categories and clearer explanations in Health and diagnostics. ([#1851], [#1848])

### Fixed

- Avoided taking a write lock when opening an unchanged database. ([#1849])
- Stopped completed backfill workers, included rows arriving during backfills, and retried temporary database-busy failures. ([#1850], [#1853])
- Reported disabled embeddings and compatible legacy semantic vectors accurately; keyword search remains available when semantic search is off. ([#1852])

**Upgrade notes and limitations:**

- Restart the agent host after upgrading and run `codemem setup` to add Pi. Existing databases update automatically; background maintenance may continue after upgrade.
- Pi does not persist recalled memory pastes in its session file, so restarting Pi does not restore earlier injection decisions. First loads of Health and coordinator administration can still be slow on large stores.
- Revoking a shared Space stops new delivery but cannot erase copies already received by another device.

[Unreleased]: https://github.com/kunickiaj/codemem/compare/v0.55.0...HEAD
[0.55.0]: https://github.com/kunickiaj/codemem/compare/v0.54.0...v0.55.0
[0.54.0]: https://github.com/kunickiaj/codemem/compare/v0.53.0...v0.54.0
[0.53.0]: https://github.com/kunickiaj/codemem/compare/v0.52.1...v0.53.0
[0.52.1]: https://github.com/kunickiaj/codemem/compare/v0.52.0...v0.52.1
[0.52.0]: https://github.com/kunickiaj/codemem/compare/v0.51.0...v0.52.0
[0.51.0]: https://github.com/kunickiaj/codemem/compare/v0.50.7...v0.51.0
[0.50.7]: https://github.com/kunickiaj/codemem/compare/v0.50.6...v0.50.7
[0.50.6]: https://github.com/kunickiaj/codemem/compare/v0.50.5...v0.50.6
[0.50.5]: https://github.com/kunickiaj/codemem/compare/v0.50.4...v0.50.5
[0.50.4]: https://github.com/kunickiaj/codemem/compare/v0.50.3...v0.50.4
[0.50.4-rc.6]: https://github.com/kunickiaj/codemem/compare/v0.50.4-rc.5...v0.50.4-rc.6
[0.50.4-rc.5]: https://github.com/kunickiaj/codemem/compare/v0.50.4-rc.4...v0.50.4-rc.5
[0.50.4-rc.4]: https://github.com/kunickiaj/codemem/compare/v0.50.4-rc.3...v0.50.4-rc.4
[0.50.4-rc.3]: https://github.com/kunickiaj/codemem/compare/v0.50.4-rc.2...v0.50.4-rc.3
[0.50.4-rc.2]: https://github.com/kunickiaj/codemem/compare/v0.50.4-rc.1...v0.50.4-rc.2
[0.50.4-rc.1]: https://github.com/kunickiaj/codemem/compare/v0.50.3...v0.50.4-rc.1
[0.50.3]: https://github.com/kunickiaj/codemem/compare/v0.50.2...v0.50.3
[0.50.2]: https://github.com/kunickiaj/codemem/compare/v0.50.1...v0.50.2
[0.50.1]: https://github.com/kunickiaj/codemem/compare/v0.50.0...v0.50.1
[0.50.0]: https://github.com/kunickiaj/codemem/compare/v0.49.1...v0.50.0
[0.50.0-rc.3]: https://github.com/kunickiaj/codemem/compare/v0.50.0-rc.2...v0.50.0-rc.3
[0.50.0-rc.2]: https://github.com/kunickiaj/codemem/compare/v0.50.0-rc.1...v0.50.0-rc.2
[0.50.0-rc.1]: https://github.com/kunickiaj/codemem/compare/v0.50.0-beta.6...v0.50.0-rc.1
[0.50.0-beta.6]: https://github.com/kunickiaj/codemem/compare/v0.50.0-beta.5...v0.50.0-beta.6
[0.50.0-beta.5]: https://github.com/kunickiaj/codemem/compare/v0.50.0-beta.4...v0.50.0-beta.5
[0.50.0-beta.4]: https://github.com/kunickiaj/codemem/compare/v0.50.0-beta.3...v0.50.0-beta.4
[0.50.0-beta.3]: https://github.com/kunickiaj/codemem/compare/v0.50.0-beta.2...v0.50.0-beta.3
[0.50.0-beta.2]: https://github.com/kunickiaj/codemem/compare/v0.50.0-beta.1...v0.50.0-beta.2
[0.50.0-beta.1]: https://github.com/kunickiaj/codemem/compare/v0.49.1...v0.50.0-beta.1
[0.49.1]: https://github.com/kunickiaj/codemem/compare/v0.49.0...v0.49.1
[0.49.0]: https://github.com/kunickiaj/codemem/compare/v0.48.1...v0.49.0
[0.49.0-beta.7]: https://github.com/kunickiaj/codemem/compare/v0.49.0-beta.6...v0.49.0-beta.7
[0.49.0-beta.6]: https://github.com/kunickiaj/codemem/compare/v0.49.0-beta.5...v0.49.0-beta.6
[0.49.0-beta.5]: https://github.com/kunickiaj/codemem/compare/v0.49.0-beta.4...v0.49.0-beta.5
[0.49.0-beta.2]: https://github.com/kunickiaj/codemem/compare/v0.49.0-beta.1...v0.49.0-beta.2
[0.49.0-beta.1]: https://github.com/kunickiaj/codemem/compare/v0.48.1...v0.49.0-beta.1
[0.48.0]: https://github.com/kunickiaj/codemem/compare/v0.47.3...v0.48.0
[0.47.3]: https://github.com/kunickiaj/codemem/compare/v0.47.2...v0.47.3
[0.47.2]: https://github.com/kunickiaj/codemem/compare/v0.47.1...v0.47.2
[0.47.1]: https://github.com/kunickiaj/codemem/compare/v0.47.0...v0.47.1
[0.47.0]: https://github.com/kunickiaj/codemem/compare/v0.47.0-beta.4...v0.47.0
[0.47.0-beta.4]: https://github.com/kunickiaj/codemem/compare/v0.47.0-beta.3...v0.47.0-beta.4
[0.47.0-beta.3]: https://github.com/kunickiaj/codemem/compare/v0.47.0-beta.2...v0.47.0-beta.3
[0.47.0-beta.2]: https://github.com/kunickiaj/codemem/compare/v0.46.2...v0.47.0-beta.2
[0.46.2]: https://github.com/kunickiaj/codemem/compare/v0.46.1...v0.46.2
[0.46.1]: https://github.com/kunickiaj/codemem/compare/v0.46.0...v0.46.1
[0.46.0]: https://github.com/kunickiaj/codemem/compare/v0.45.0...v0.46.0
[#2438]: https://github.com/kunickiaj/codemem/pull/2438
[#2475]: https://github.com/kunickiaj/codemem/pull/2475
[#2476]: https://github.com/kunickiaj/codemem/pull/2476
[#2477]: https://github.com/kunickiaj/codemem/pull/2477
[#2480]: https://github.com/kunickiaj/codemem/pull/2480
[#2481]: https://github.com/kunickiaj/codemem/pull/2481
[#2482]: https://github.com/kunickiaj/codemem/pull/2482
[#2483]: https://github.com/kunickiaj/codemem/pull/2483
[#2484]: https://github.com/kunickiaj/codemem/pull/2484
[#2485]: https://github.com/kunickiaj/codemem/pull/2485
[#2487]: https://github.com/kunickiaj/codemem/pull/2487
[#2492]: https://github.com/kunickiaj/codemem/pull/2492
[#2494]: https://github.com/kunickiaj/codemem/pull/2494
[#2498]: https://github.com/kunickiaj/codemem/pull/2498
[#2500]: https://github.com/kunickiaj/codemem/pull/2500
[#2502]: https://github.com/kunickiaj/codemem/pull/2502
[#2503]: https://github.com/kunickiaj/codemem/pull/2503
[#2504]: https://github.com/kunickiaj/codemem/pull/2504
[#2505]: https://github.com/kunickiaj/codemem/pull/2505
[#2506]: https://github.com/kunickiaj/codemem/pull/2506
[#2507]: https://github.com/kunickiaj/codemem/pull/2507
[#2508]: https://github.com/kunickiaj/codemem/pull/2508
[#2510]: https://github.com/kunickiaj/codemem/pull/2510
[#2512]: https://github.com/kunickiaj/codemem/pull/2512
[#2513]: https://github.com/kunickiaj/codemem/pull/2513
[#2514]: https://github.com/kunickiaj/codemem/pull/2514
[#2515]: https://github.com/kunickiaj/codemem/pull/2515
[#2517]: https://github.com/kunickiaj/codemem/pull/2517
[#2518]: https://github.com/kunickiaj/codemem/pull/2518
[#2519]: https://github.com/kunickiaj/codemem/pull/2519
[#2520]: https://github.com/kunickiaj/codemem/pull/2520
[#2521]: https://github.com/kunickiaj/codemem/pull/2521
[#2523]: https://github.com/kunickiaj/codemem/pull/2523
[#2524]: https://github.com/kunickiaj/codemem/pull/2524
[#2527]: https://github.com/kunickiaj/codemem/pull/2527
[#2529]: https://github.com/kunickiaj/codemem/pull/2529
[#2530]: https://github.com/kunickiaj/codemem/pull/2530
[#2532]: https://github.com/kunickiaj/codemem/pull/2532
[#2533]: https://github.com/kunickiaj/codemem/pull/2533
[#2535]: https://github.com/kunickiaj/codemem/pull/2535
[#2536]: https://github.com/kunickiaj/codemem/pull/2536
[#2543]: https://github.com/kunickiaj/codemem/pull/2543
[#2544]: https://github.com/kunickiaj/codemem/pull/2544
[#2545]: https://github.com/kunickiaj/codemem/pull/2545
[#2546]: https://github.com/kunickiaj/codemem/pull/2546
[#2547]: https://github.com/kunickiaj/codemem/pull/2547
[#2548]: https://github.com/kunickiaj/codemem/pull/2548
[#2555]: https://github.com/kunickiaj/codemem/pull/2555
[#2556]: https://github.com/kunickiaj/codemem/pull/2556
[#2557]: https://github.com/kunickiaj/codemem/pull/2557
[#2561]: https://github.com/kunickiaj/codemem/pull/2561
[#2562]: https://github.com/kunickiaj/codemem/pull/2562
[#2565]: https://github.com/kunickiaj/codemem/pull/2565
[#2567]: https://github.com/kunickiaj/codemem/pull/2567
[#2572]: https://github.com/kunickiaj/codemem/pull/2572
[#2573]: https://github.com/kunickiaj/codemem/pull/2573
[#2574]: https://github.com/kunickiaj/codemem/pull/2574
[#2575]: https://github.com/kunickiaj/codemem/pull/2575
[#2576]: https://github.com/kunickiaj/codemem/pull/2576
[#1746]: https://github.com/kunickiaj/codemem/pull/1746
[#1770]: https://github.com/kunickiaj/codemem/pull/1770
[#1773]: https://github.com/kunickiaj/codemem/pull/1773
[#1778]: https://github.com/kunickiaj/codemem/pull/1778
[#1780]: https://github.com/kunickiaj/codemem/pull/1780
[#1786]: https://github.com/kunickiaj/codemem/pull/1786
[#1788]: https://github.com/kunickiaj/codemem/pull/1788
[#1831]: https://github.com/kunickiaj/codemem/pull/1831
[#1835]: https://github.com/kunickiaj/codemem/pull/1835
[#1843]: https://github.com/kunickiaj/codemem/pull/1843
[#1846]: https://github.com/kunickiaj/codemem/pull/1846
[#1848]: https://github.com/kunickiaj/codemem/pull/1848
[#1849]: https://github.com/kunickiaj/codemem/pull/1849
[#1850]: https://github.com/kunickiaj/codemem/pull/1850
[#1851]: https://github.com/kunickiaj/codemem/pull/1851
[#1852]: https://github.com/kunickiaj/codemem/pull/1852
[#1853]: https://github.com/kunickiaj/codemem/pull/1853
[#1857]: https://github.com/kunickiaj/codemem/pull/1857
[#1860]: https://github.com/kunickiaj/codemem/pull/1860
[#1875]: https://github.com/kunickiaj/codemem/pull/1875
[#1876]: https://github.com/kunickiaj/codemem/pull/1876
[#1877]: https://github.com/kunickiaj/codemem/pull/1877
[#1878]: https://github.com/kunickiaj/codemem/pull/1878
[#1879]: https://github.com/kunickiaj/codemem/pull/1879
[#1880]: https://github.com/kunickiaj/codemem/pull/1880
[#1881]: https://github.com/kunickiaj/codemem/pull/1881
[#1882]: https://github.com/kunickiaj/codemem/pull/1882
[#2387]: https://github.com/kunickiaj/codemem/pull/2387
[#2388]: https://github.com/kunickiaj/codemem/pull/2388
[#2389]: https://github.com/kunickiaj/codemem/pull/2389
[#2390]: https://github.com/kunickiaj/codemem/pull/2390
[#2391]: https://github.com/kunickiaj/codemem/pull/2391
[#2392]: https://github.com/kunickiaj/codemem/pull/2392
[#2393]: https://github.com/kunickiaj/codemem/pull/2393
[#2394]: https://github.com/kunickiaj/codemem/pull/2394
[#2395]: https://github.com/kunickiaj/codemem/pull/2395
[#2396]: https://github.com/kunickiaj/codemem/pull/2396
[#2397]: https://github.com/kunickiaj/codemem/pull/2397
[#2398]: https://github.com/kunickiaj/codemem/pull/2398
[#2399]: https://github.com/kunickiaj/codemem/pull/2399
[#2400]: https://github.com/kunickiaj/codemem/pull/2400
[#2401]: https://github.com/kunickiaj/codemem/pull/2401
[#2402]: https://github.com/kunickiaj/codemem/pull/2402
[#2403]: https://github.com/kunickiaj/codemem/pull/2403
[#2404]: https://github.com/kunickiaj/codemem/pull/2404
[#2405]: https://github.com/kunickiaj/codemem/pull/2405
[#2406]: https://github.com/kunickiaj/codemem/pull/2406
[#2407]: https://github.com/kunickiaj/codemem/pull/2407
[#2410]: https://github.com/kunickiaj/codemem/pull/2410
[#2412]: https://github.com/kunickiaj/codemem/pull/2412
[#2413]: https://github.com/kunickiaj/codemem/pull/2413
[#2414]: https://github.com/kunickiaj/codemem/pull/2414
[#2415]: https://github.com/kunickiaj/codemem/pull/2415
[#2416]: https://github.com/kunickiaj/codemem/pull/2416
[#2418]: https://github.com/kunickiaj/codemem/pull/2418
[#2419]: https://github.com/kunickiaj/codemem/pull/2419
[#2421]: https://github.com/kunickiaj/codemem/pull/2421
[#2422]: https://github.com/kunickiaj/codemem/pull/2422
[#2423]: https://github.com/kunickiaj/codemem/pull/2423
[#2424]: https://github.com/kunickiaj/codemem/pull/2424
[#2425]: https://github.com/kunickiaj/codemem/pull/2425
[#2426]: https://github.com/kunickiaj/codemem/pull/2426
[#2427]: https://github.com/kunickiaj/codemem/pull/2427
[#2428]: https://github.com/kunickiaj/codemem/pull/2428
[#2581]: https://github.com/kunickiaj/codemem/pull/2581
[#2587]: https://github.com/kunickiaj/codemem/pull/2587
[#2592]: https://github.com/kunickiaj/codemem/pull/2592
[#2593]: https://github.com/kunickiaj/codemem/pull/2593
[#2596]: https://github.com/kunickiaj/codemem/pull/2596
[#2599]: https://github.com/kunickiaj/codemem/pull/2599
[#2605]: https://github.com/kunickiaj/codemem/pull/2605
[#2607]: https://github.com/kunickiaj/codemem/pull/2607
[#2608]: https://github.com/kunickiaj/codemem/pull/2608
[#2609]: https://github.com/kunickiaj/codemem/pull/2609
[#2612]: https://github.com/kunickiaj/codemem/pull/2612
[#2613]: https://github.com/kunickiaj/codemem/pull/2613
[#2619]: https://github.com/kunickiaj/codemem/pull/2619
[#2624]: https://github.com/kunickiaj/codemem/pull/2624
[#2630]: https://github.com/kunickiaj/codemem/pull/2630
[#2632]: https://github.com/kunickiaj/codemem/pull/2632
[#2644]: https://github.com/kunickiaj/codemem/pull/2644
[#2646]: https://github.com/kunickiaj/codemem/pull/2646
[#2647]: https://github.com/kunickiaj/codemem/pull/2647
[#2654]: https://github.com/kunickiaj/codemem/pull/2654
[#2655]: https://github.com/kunickiaj/codemem/pull/2655
[#2656]: https://github.com/kunickiaj/codemem/pull/2656
[#2657]: https://github.com/kunickiaj/codemem/pull/2657
[#2658]: https://github.com/kunickiaj/codemem/pull/2658
[#2659]: https://github.com/kunickiaj/codemem/pull/2659
[#2660]: https://github.com/kunickiaj/codemem/pull/2660
[#2661]: https://github.com/kunickiaj/codemem/pull/2661
[#2662]: https://github.com/kunickiaj/codemem/pull/2662
[#2664]: https://github.com/kunickiaj/codemem/pull/2664
[#2666]: https://github.com/kunickiaj/codemem/pull/2666
[#2667]: https://github.com/kunickiaj/codemem/pull/2667
[#2669]: https://github.com/kunickiaj/codemem/pull/2669
[#2675]: https://github.com/kunickiaj/codemem/pull/2675
[#2676]: https://github.com/kunickiaj/codemem/pull/2676
[#2677]: https://github.com/kunickiaj/codemem/pull/2677
[#2678]: https://github.com/kunickiaj/codemem/pull/2678
[#2679]: https://github.com/kunickiaj/codemem/pull/2679
[#2680]: https://github.com/kunickiaj/codemem/pull/2680
[#2682]: https://github.com/kunickiaj/codemem/pull/2682
[#2716]: https://github.com/kunickiaj/codemem/pull/2716
[#2727]: https://github.com/kunickiaj/codemem/pull/2727
[#2728]: https://github.com/kunickiaj/codemem/pull/2728
[#2730]: https://github.com/kunickiaj/codemem/pull/2730
[#2731]: https://github.com/kunickiaj/codemem/pull/2731
[#2735]: https://github.com/kunickiaj/codemem/pull/2735
[#2737]: https://github.com/kunickiaj/codemem/pull/2737
[#2739]: https://github.com/kunickiaj/codemem/pull/2739
[#2740]: https://github.com/kunickiaj/codemem/pull/2740
[#2741]: https://github.com/kunickiaj/codemem/pull/2741
[#2744]: https://github.com/kunickiaj/codemem/pull/2744
[#2745]: https://github.com/kunickiaj/codemem/pull/2745
[#2746]: https://github.com/kunickiaj/codemem/pull/2746
[#2748]: https://github.com/kunickiaj/codemem/pull/2748
[#2765]: https://github.com/kunickiaj/codemem/pull/2765
[#2766]: https://github.com/kunickiaj/codemem/pull/2766
[#2768]: https://github.com/kunickiaj/codemem/pull/2768
[#2914]: https://github.com/kunickiaj/codemem/pull/2914
[#2915]: https://github.com/kunickiaj/codemem/pull/2915
[#2916]: https://github.com/kunickiaj/codemem/pull/2916
[#2917]: https://github.com/kunickiaj/codemem/pull/2917
[#2918]: https://github.com/kunickiaj/codemem/pull/2918
[#2919]: https://github.com/kunickiaj/codemem/pull/2919
[#2920]: https://github.com/kunickiaj/codemem/pull/2920
[#2925]: https://github.com/kunickiaj/codemem/pull/2925
[#2926]: https://github.com/kunickiaj/codemem/pull/2926
[#2927]: https://github.com/kunickiaj/codemem/pull/2927
[#2928]: https://github.com/kunickiaj/codemem/pull/2928
[#2929]: https://github.com/kunickiaj/codemem/pull/2929
[#2930]: https://github.com/kunickiaj/codemem/pull/2930
[#2931]: https://github.com/kunickiaj/codemem/pull/2931
[#2932]: https://github.com/kunickiaj/codemem/pull/2932
[#2933]: https://github.com/kunickiaj/codemem/pull/2933
[#2934]: https://github.com/kunickiaj/codemem/pull/2934
[#2936]: https://github.com/kunickiaj/codemem/pull/2936
[#2937]: https://github.com/kunickiaj/codemem/pull/2937
[#2938]: https://github.com/kunickiaj/codemem/pull/2938
[#2940]: https://github.com/kunickiaj/codemem/pull/2940
[#2942]: https://github.com/kunickiaj/codemem/pull/2942
[#2945]: https://github.com/kunickiaj/codemem/pull/2945
[#2946]: https://github.com/kunickiaj/codemem/pull/2946
[#2947]: https://github.com/kunickiaj/codemem/pull/2947
[#2948]: https://github.com/kunickiaj/codemem/pull/2948
[#2949]: https://github.com/kunickiaj/codemem/pull/2949
[#2950]: https://github.com/kunickiaj/codemem/pull/2950
[#2951]: https://github.com/kunickiaj/codemem/pull/2951
[#2952]: https://github.com/kunickiaj/codemem/pull/2952
[#2953]: https://github.com/kunickiaj/codemem/pull/2953
[#2955]: https://github.com/kunickiaj/codemem/pull/2955
[#2956]: https://github.com/kunickiaj/codemem/pull/2956
[#2957]: https://github.com/kunickiaj/codemem/pull/2957
[#2958]: https://github.com/kunickiaj/codemem/pull/2958
[#2959]: https://github.com/kunickiaj/codemem/pull/2959
[#2960]: https://github.com/kunickiaj/codemem/pull/2960
[#2961]: https://github.com/kunickiaj/codemem/pull/2961
[#2965]: https://github.com/kunickiaj/codemem/pull/2965
[#2966]: https://github.com/kunickiaj/codemem/pull/2966
[#2967]: https://github.com/kunickiaj/codemem/pull/2967
[#2968]: https://github.com/kunickiaj/codemem/pull/2968
[#2969]: https://github.com/kunickiaj/codemem/pull/2969
[#2970]: https://github.com/kunickiaj/codemem/pull/2970
[#2971]: https://github.com/kunickiaj/codemem/pull/2971
[#2972]: https://github.com/kunickiaj/codemem/pull/2972
[#2973]: https://github.com/kunickiaj/codemem/pull/2973
[#2974]: https://github.com/kunickiaj/codemem/pull/2974
[#2975]: https://github.com/kunickiaj/codemem/pull/2975
[#2976]: https://github.com/kunickiaj/codemem/pull/2976
[#2978]: https://github.com/kunickiaj/codemem/pull/2978
[#2979]: https://github.com/kunickiaj/codemem/pull/2979
[#2980]: https://github.com/kunickiaj/codemem/pull/2980
[#2981]: https://github.com/kunickiaj/codemem/pull/2981
[#2982]: https://github.com/kunickiaj/codemem/pull/2982
[#2983]: https://github.com/kunickiaj/codemem/pull/2983
[#2984]: https://github.com/kunickiaj/codemem/pull/2984
[#2985]: https://github.com/kunickiaj/codemem/pull/2985
[#2986]: https://github.com/kunickiaj/codemem/pull/2986
[#2987]: https://github.com/kunickiaj/codemem/pull/2987
[#2988]: https://github.com/kunickiaj/codemem/pull/2988
[#2989]: https://github.com/kunickiaj/codemem/pull/2989
[#2990]: https://github.com/kunickiaj/codemem/pull/2990
[#2991]: https://github.com/kunickiaj/codemem/pull/2991
[#2992]: https://github.com/kunickiaj/codemem/pull/2992
[#2993]: https://github.com/kunickiaj/codemem/pull/2993
[#2994]: https://github.com/kunickiaj/codemem/pull/2994
[#2995]: https://github.com/kunickiaj/codemem/pull/2995
[#2996]: https://github.com/kunickiaj/codemem/pull/2996
[#2997]: https://github.com/kunickiaj/codemem/pull/2997
[#2998]: https://github.com/kunickiaj/codemem/pull/2998
[#2999]: https://github.com/kunickiaj/codemem/pull/2999
[#3048]: https://github.com/kunickiaj/codemem/pull/3048
[#3060]: https://github.com/kunickiaj/codemem/pull/3060
[#3061]: https://github.com/kunickiaj/codemem/pull/3061
[#3062]: https://github.com/kunickiaj/codemem/pull/3062
[#3063]: https://github.com/kunickiaj/codemem/pull/3063
[#3067]: https://github.com/kunickiaj/codemem/pull/3067
[#3068]: https://github.com/kunickiaj/codemem/pull/3068
[#3070]: https://github.com/kunickiaj/codemem/pull/3070
[#3075]: https://github.com/kunickiaj/codemem/pull/3075
[#3076]: https://github.com/kunickiaj/codemem/pull/3076
[#3077]: https://github.com/kunickiaj/codemem/pull/3077
[#3084]: https://github.com/kunickiaj/codemem/pull/3084
[#3085]: https://github.com/kunickiaj/codemem/pull/3085
[#3086]: https://github.com/kunickiaj/codemem/pull/3086
[#3089]: https://github.com/kunickiaj/codemem/pull/3089
[#3090]: https://github.com/kunickiaj/codemem/pull/3090
[#3000]: https://github.com/kunickiaj/codemem/pull/3000
[#3001]: https://github.com/kunickiaj/codemem/pull/3001
[#3006]: https://github.com/kunickiaj/codemem/pull/3006
[#3002]: https://github.com/kunickiaj/codemem/pull/3002
[#3003]: https://github.com/kunickiaj/codemem/pull/3003
[#3004]: https://github.com/kunickiaj/codemem/pull/3004
[#3005]: https://github.com/kunickiaj/codemem/pull/3005
[#3007]: https://github.com/kunickiaj/codemem/pull/3007
[#3008]: https://github.com/kunickiaj/codemem/pull/3008
[#3009]: https://github.com/kunickiaj/codemem/pull/3009
[#3010]: https://github.com/kunickiaj/codemem/pull/3010
[#3011]: https://github.com/kunickiaj/codemem/pull/3011
[#3012]: https://github.com/kunickiaj/codemem/pull/3012
[#3014]: https://github.com/kunickiaj/codemem/pull/3014
[#3015]: https://github.com/kunickiaj/codemem/pull/3015
[#3016]: https://github.com/kunickiaj/codemem/pull/3016
[#3017]: https://github.com/kunickiaj/codemem/pull/3017
[#3018]: https://github.com/kunickiaj/codemem/pull/3018
[#3019]: https://github.com/kunickiaj/codemem/pull/3019
[#3020]: https://github.com/kunickiaj/codemem/pull/3020
[#3021]: https://github.com/kunickiaj/codemem/pull/3021
[#3022]: https://github.com/kunickiaj/codemem/pull/3022
[#3023]: https://github.com/kunickiaj/codemem/pull/3023
[#3024]: https://github.com/kunickiaj/codemem/pull/3024
[#3025]: https://github.com/kunickiaj/codemem/pull/3025
[#3026]: https://github.com/kunickiaj/codemem/pull/3026
[#3027]: https://github.com/kunickiaj/codemem/pull/3027
[#3028]: https://github.com/kunickiaj/codemem/pull/3028
[#3029]: https://github.com/kunickiaj/codemem/pull/3029
[#3030]: https://github.com/kunickiaj/codemem/pull/3030
[#3031]: https://github.com/kunickiaj/codemem/pull/3031
[#3032]: https://github.com/kunickiaj/codemem/pull/3032
[#3033]: https://github.com/kunickiaj/codemem/pull/3033
[#3034]: https://github.com/kunickiaj/codemem/pull/3034
[#3035]: https://github.com/kunickiaj/codemem/pull/3035
[#3036]: https://github.com/kunickiaj/codemem/pull/3036
[#3037]: https://github.com/kunickiaj/codemem/pull/3037
[#3038]: https://github.com/kunickiaj/codemem/pull/3038
[#3039]: https://github.com/kunickiaj/codemem/pull/3039
[#3040]: https://github.com/kunickiaj/codemem/pull/3040
[#3041]: https://github.com/kunickiaj/codemem/pull/3041
[#3042]: https://github.com/kunickiaj/codemem/pull/3042
[#3043]: https://github.com/kunickiaj/codemem/pull/3043
[#3044]: https://github.com/kunickiaj/codemem/pull/3044
[#3045]: https://github.com/kunickiaj/codemem/pull/3045
[#3046]: https://github.com/kunickiaj/codemem/pull/3046
[#3047]: https://github.com/kunickiaj/codemem/pull/3047
[#3049]: https://github.com/kunickiaj/codemem/pull/3049
[#3050]: https://github.com/kunickiaj/codemem/pull/3050
[#3051]: https://github.com/kunickiaj/codemem/pull/3051
[#3052]: https://github.com/kunickiaj/codemem/pull/3052
[#3053]: https://github.com/kunickiaj/codemem/pull/3053
[#3054]: https://github.com/kunickiaj/codemem/pull/3054
[#3055]: https://github.com/kunickiaj/codemem/pull/3055
[#3056]: https://github.com/kunickiaj/codemem/pull/3056
[#3057]: https://github.com/kunickiaj/codemem/pull/3057
[#3058]: https://github.com/kunickiaj/codemem/pull/3058
