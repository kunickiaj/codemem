# Share Projects and add devices

Start in **Projects**. A Project is the canonical repository whose memories you want to share; linked worktrees belong to that Project, while unrelated repositories with the same short name remain separate. Select the Projects, choose **Add Teams or Identities**, which appears once something is selected, and review the recipients and resulting access before confirming. A Team groups Identities. An Identity is a recipient security context, and one person can have separate personal and work Identities. Sharing with a Team includes its eligible current and future members. Sharing with an Identity adds direct access independently of Team membership. Joining a Team does not automatically share every Project on your machine.

**Add Teams or Identities** only adds sharing. Each choice shows its saved direct coverage across the selected Project entries separately from its checkbox. An unchecked box means no addition requested. Partially covered choices start unchecked, and fully covered choices cannot request another addition. Access through a Team appears separately from direct Identity access. **Update sharing** on one Project shows saved direct relationships as checked boxes. Removing one relationship can leave access through another Team or direct relationship.

The first time you give a Project you have never shared to a Team or Identity, the device that holds the coordinator admin secret sets the Project up for sharing. It moves your shared memories of the Project into that setup and adds your own Identity as a recipient, so your other devices keep the Project. A Team with no members yet still gets the Project, and each member receives it on joining. Projects refuses the change, and saves nothing, when:

- the Project has no Git remote, because other devices can't match a folder path or workspace name to their copy
- the Project's details already keep its memories somewhere else
- the Project's sharing setup is already used by a different Project
- the device manages more than one coordinator group

Each recipient on a group row shows how many of the group's known Project entries include it, such as **7 of 24 entries**. Different recipients on different entries do not mean that every recipient has access to the whole group. These counts describe the loaded entries. **None added** in the **Shared with** column describes saved sharing settings, not every possible source of access.

Review lists **Devices included after this update** from the access preview. Expand a device to see its Project entries. A device included for one entry is not included for every affected entry. **Sharing settings saved** confirms the settings were saved. It does not confirm delivery, which happens through background sync.

For a new teammate, open **Sharing → Create an invitation**. Choose Team onboarding for ongoing collaboration, or **Share exact Projects** to invite one Identity without giving them Team membership. Review the Projects and existing-memory counts before sending the invitation. An invitation is single-use; accepting it sets up the recipient's device and starts delivery. Check **Devices** for ownership and availability, then **Health** for sync problems. A device being offline does not remove its access.

To add another device for someone who already has an Identity, create an **Add device** invitation for that Identity in Sharing. Review the direct and Team Projects that the new device will receive. On **Devices**, choose **Rename device**, enter a friendly name, and choose **Save name**. This updates each active coordinator group where the device is enrolled; a partial failure leaves the local name unchanged so you can retry. Names for devices without coordinator enrollment stay local to this installation. **Change Identity** reassigns a configured device to a *different* Identity; it does not rename it or change Project access. If there is no different active Identity, use the invitation flow to add a new person or device instead.

## When do I need a Space?

A Space is a set of devices that receive the same Projects, such as all of your own devices, only your personal devices, or a Team's devices. A Project is in one Space, and its memories go to that Space's devices. Spaces stay supported ([ADR 0008](adr/0008-spaces-are-the-visible-sharing-unit.md)).

**Spaces** at the top of **Sharing** lists the Spaces this device belongs to. Open a Space to see the devices that receive it and how many shared memories of each Project it holds. The last card lists the Projects in this device's own Space. Without a coordinator, it is **Paired devices**, because devices paired with `codemem sync pair` receive those Projects' shared memories, and it lists only Projects with shared memories. With a coordinator configured, it is **This device only**, and those memories stay on this device.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/docs-sharing-spaces-dark.png">
  <img alt="Spaces in Sharing with fictional data: Personal, Workshop team and This device only, each listing its devices and Projects with memory counts" src="images/docs-sharing-spaces.png">
</picture>

For a Project without a coordinator record, when it should reach a different set of devices, move it to a Space with those devices. In **Projects**, open the Project's details, choose the Space, and select **Save Space**. For a grouped row, use **Advanced Space assignment**. Before saving, the preview lists the memories that move and the devices that start or stop receiving them. A device can move only the memories it wrote, so repeat the change on each device that wrote memories for the Project. The [changelog](../CHANGELOG.md) upgrade notes give the full steps, including how to create a Space and remove a device from one.

With a coordinator, the **Space** column in **Projects** shows the Space the coordinator files each Project in for the whole group. A device without the admin secret shows the records it holds for its own Spaces, and **This device only** for the rest. On a device that holds the admin secret, select the Space name to choose the Space and the approved remotes. **Preview change** lists the devices, people and Teams that start or stop receiving the Project's memories, with counts, and the memories that move. Confirm to apply it. Each device then moves the memories it wrote for that Project on its next sync. A change waits while a device in either Space runs an older codemem. Devices without the admin secret show the Space names as plain text, with a note beside the **Space** column header. When the coordinator can't be reached, the admin device shows the Spaces it last read as plain text, with a note to reload. The `codemem coordinator project` commands make the same change from the CLI, see [Choose a Project's Space](cli-reference.md#choose-a-projects-space). **Split Projects**, above the table, lists each Project whose memories on this device sit in more than one Space, with each Space and its memory count and a suggested Space. **Remote details** lists its remotes and counts the memories without a Git remote. **Choose Space** there opens on the suggested Space. A Project leaves the list once its memories are in one Space.

A coordinator group is for discovery and administration. Being in one does not grant access to a Project. **Only me** memories stay local even when their Project is shared.

Grouped rows count **Project entries**. Entries can include a repository, recorded workspace paths, and Projects received from other devices. The count does not tell you how many worktrees currently exist on disk. The **N entries** button under the group's name expands them directly below the Project header. The arrow at the end of the row opens **Advanced Space assignment**. If you see **Project match needs review**, choose **Review entries**, check the remote or recorded path, and use the individual entry's Space controls. **Project matches needing review** lists the checks for each entry. This review concerns Project attribution and is separate from Identity enrollment. Received entries remain read-only on this device.

Approving a coordinator join request enrolls the device for discovery and pairing. Until the group moves to per-Project sharing, newly approved devices receive no memories from the group's default sharing setup unless separately granted access. Existing devices keep their access.

For setup recovery and advanced compatibility details, see the [user guide](user-guide.md#projects-sharing-devices-and-health).
