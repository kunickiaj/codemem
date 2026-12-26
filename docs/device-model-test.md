# Device model test

The device model test runs three real devices and a built-in coordinator, performs a sequence of actions on them, and checks after each action that no memory was lost, returned or shared with a device outside its Space. Run it when you change sync, access or deletion.

Each device is a process with its own store, keys and config file. It runs the sync listener that `codemem serve` runs and the sync daemon's pass, and the devices reach each other over the encrypted direct transport. The test moves the clock and can end a device's connections after a number of bytes.

## Run it

```fish
pnpm --filter @codemem/server test:model
```

This runs the fixed sequences in `sequences.tear.ts` once each, then a batch of 20 generated sequences from `devices.tear.ts`. The whole run takes a few minutes. `pnpm run test` doesn't run it.

Run one part, or choose the batch:

```fish
pnpm --filter @codemem/server test:model:sequences
pnpm --filter @codemem/server test:model:generated --runs 50 --seed 7
```

The test needs `bun`, because [tear](https://github.com/anomalyco/tear) runs the driver in it. The devices run in Node.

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

Checked after `settle`, which starts every device and runs passes until nothing changes:

- Only a Space's members, and the author, can read a memory.
- A device outside the Space holds no copy of a memory whose author is still in the Team.
- Every member holds the author's latest version. A device with a planted second copy is left out until that copy is removed.

`ledger.ts` works out what each device should hold from the actions the test sent. It never calls the product's own access functions, so a mistake in those can't hide itself.

## Known failures

- `codemem-6tyd2`: a device reads that a Project moved before it reads that it was removed from the old Space, and leaves its own memory there. "A move read before a revocation" ends in it. "A move and a revocation read together" can end in it too, when a request to the coordinator fails or takes longer than 3 seconds.
- `codemem-b0snw.77`: an edit that a device receives while it holds two copies of the memory doesn't arrive after one copy is removed. The next edit does. "An edit to a memory stored twice" ends in it.

When a sequence reaches a filed bug, add the bug to `KNOWN_BUGS` in `ledger.ts` with the differences it explains. The report marks a run that ends in one as masked. A run fails when it shows any difference that the bug doesn't explain. Give a fixed sequence the Bead's ID as `reaches`, so that it fails once the bug is fixed.

## Not covered

Relay transport, the Cloudflare coordinator, invitations, and corrections to a memory that another device wrote. Generated sequences don't plant a second copy.
