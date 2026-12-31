# Device model test

The device model test runs three real devices and a built-in coordinator, performs a sequence of actions on them, and checks after each action that no memory was lost, returned or shared with a device outside its Space. Run it when you change sync, access or deletion.

Each device is a process with its own store, keys and config file. It runs the sync listener that `codemem serve` runs and the sync daemon's pass. The devices reach each other over the encrypted direct transport. A sequence can switch them to the coordinator's relay, which then carries everything. The test moves the clock, can end a device's connections after a number of bytes, and can cut all devices off from the coordinator.

The relay runs on the coordinator's own server with real sockets, proofs and admission. Its traffic limits are off, its health is always reported as good, and a device doesn't wait the real seconds between two relay connections.

## Run it

```fish
pnpm --filter @codemem/server test:model
```

This runs the fixed sequences in `sequences.tear.ts` once each, then a batch of 20 generated sequences from `devices.tear.ts`. The whole run takes a few minutes. `pnpm run test` doesn't run it. Relay, pruning of the sync log, Project filters and coordinator outages are only in the fixed sequences.

Run one part, or choose the batch:

```fish
pnpm --filter @codemem/server test:model:sequences
pnpm --filter @codemem/server test:model:generated --runs 50 --seed 7
```

The test needs `bun`, because [tear](https://github.com/anomalyco/tear) runs the driver in it. The devices run in Node.

## Count the passes of a delivery

`deliveries.ts` counts how many daemon passes run until a change from one device is on another, and compares each count with the recorded one:

```fish
pnpm --filter @codemem/server test:model:deliveries
pnpm --filter @codemem/server test:model:deliveries "an edit"
```

The two devices take turns, starting with the one that made the change, and share three Spaces. The run takes about three minutes and fails when a count differs. After a change to sync that is meant to alter a count, update it in `deliveries.ts`. No CI job runs it.

Counts on 30 December 2026:

| Delivery | Direct | Only the reader can be reached | Only the writer can be reached | Relay |
| --- | --- | --- | --- | --- |
| A new memory, an edit or a deletion | 1 | 1 | 2 | 5 |
| 1,200 new memories | 5 | 5 | 6 | 6 |
| A new memory in each of three Spaces | 1 | 1 | 2 | 5 |
| A Project that moves to another shared Space | 2 | 3 | 2 | 3 |
| A Project that moves to a Space without the reader | 1 | 1 | 2 | 2 |
| A memory in a Space that the reader joins | 2 | never | 2 | 5 |
| The end of the reader's access | 2 | never | 2 | 6 |
| A memory whose Project gets its record later | 2 | 3 | 2 | 5 |
| A memory pruned before the reader read it | 1 | 1 | 2 | 5 |
| A memory written during a coordinator outage, counted from its end | 2 | 3 | 2 | 5 |

"Never" means that 12 passes weren't enough. Relay takes longer because each pass carries one Space per peer and the next pass takes the next one.

## In CI

The Full E2E workflow has a job for it, "Device Model Test (not required)". Every night, and when someone starts the workflow, it runs the fixed sequences and 25 generated ones with a new seed. On a pull request that changes sync code or the harness, it runs only the fixed sequences. Each run uploads its logs as `device-model-logs`, with the seed and the replay token of a failure.

## Read a failure

A failure names the property that broke, what broke it, and a token that repeats the sequence:

```fish
set -lx HARNESS_TRACE 1
pnpm --filter @codemem/server test:model:generated --replay tpbt1_... --host-stderr
```

`HARNESS_TRACE` with `--host-stderr` prints what every device holds after each action, and why its last sync with a peer failed.

After a failure, tear looks for a shorter sequence that breaks the same property. That can take ten minutes or more. Add `--no-shrink` to skip it.

## Properties

Checked after every action:

- A device keeps every memory it wrote and did not forget.
- A forgotten memory does not return to a device that holds its deletion.
- A device outside a Space doesn't receive a version written after every device learned that it is outside.
- A memory that a device wrote for a Project whose Space it is not in stays on that device.
- A device lists no member that the coordinator never granted.
- The coordinator lists the members that its admin calls set.
- A device stores one copy of a memory, unless the test planted a second one.
- While a device holds a planted second copy in another Space, a change that could mean either copy alters neither.
- A peer that the author stopped sending a Project to doesn't receive a later version. While it's a member, it keeps the copy it had, also when the author deletes the memory.

Checked after `settle`, which starts every device and runs passes until nothing changes:

- Only a Space's members, and the author, can read a memory.
- A device outside the Space holds no copy of a memory whose author is still in the Team.
- Every member holds the author's latest version. A device with a planted second copy is left out until that copy is removed. So is a peer that the author stopped sending the Project to.

Checked instead after `settle` while no device reaches the coordinator:

- No other device receives a version written during the outage. The Project's record can't be confirmed, so the text waits.
- A deletion arrives over the direct transport.

`ledger.ts` works out what each device should hold from the actions the test sent. It never calls the product's own access functions, so a mistake in those can't hide itself.

## Known failures

- `codemem-b0snw.77`: an edit that a device receives while it holds two copies of the memory doesn't arrive after one copy is removed. The next edit does. "An edit to a memory stored twice" ends in it.
- `codemem-5od6i.4.102`: a device that dropped its copies when a Project left a Space doesn't get them back when the Project returns, if the author's device reads both changes in one pass. "A Project that comes back while its author is away" ends in it. The devices in this test still use the sync of 0.55. The 0.56 exchange reads the Space again.

When a sequence reaches a filed bug, add the bug to `KNOWN_BUGS` in `ledger.ts` with the differences it explains. The report marks a run that ends in one as masked. A run fails when it shows any difference that the bug doesn't explain. Give a fixed sequence the Bead's ID as `reaches`, so that it fails once the bug is fixed.

## Not covered

The Cloudflare coordinator and its relay, relay limits, invitations, and corrections to a memory that another device wrote. Generated sequences don't plant a second copy, prune, filter, use relay or lose the coordinator.
