# Local E2E harness

This directory holds the first local Docker/Compose-based E2E harness for sync scenarios.

## Current scope

- Docker Compose topology for `coordinator`, `peer-a`, and `peer-b`
- host-run TypeScript runner
- smoke scenario for stack bring-up and coordinator reachability
- fleet spec and Compose fleet-smoke proving scenario
- coordinator invite/join/approval/discovery scenario
- coordinator-free scenario: two peers paired with `codemem sync pair` and no coordinator exchange shared memories and forgets over direct Noise, which the scenario's own listener turns on (`pnpm run e2e:coordinator-free`)
- direct peer sync scenario with data-plane assertions
- project-sharing scenario covering exact-project replication and recipient-policy promotion gates
- project-withdrawal scenario covering stopping and resuming a received Project on one device, and the owner stopping sharing a Project with that device in the Viewer (`pnpm run e2e:project-withdrawal`)
- pre-sync-share scenario covering sharing memories written before sync was set up (`pnpm run e2e:pre-sync-share`)
- project-moves scenario covering an older Team scope with three Projects and memories without a Project on four devices, one with a store upgraded from 0.49.1: nothing syncs until the admin device records each Project with its remote, then the Projects' memories reach every device while the pre-upgrade memories stay on their device, and after a restart sync continues and no Project moves (`pnpm run e2e:project-moves`)
- sharing-domain scenario covering Personal/Work/OSS boundaries and hostile/legacy peers
- team-invitation scenario covering an email invitation to a Team, for someone who has never used codemem: opening the link, signing in, waiting over a restart, the admin's approval, joining, and memories syncing in both directions. It then covers a second Team for the same person, people who already share with the admin and open an invitation on a new device, invitations that end with another account, a cancellation or their expiry, and removing the person from one Team (`pnpm run e2e:team-invitation`). Its coordinator signs in with a made-up Google (`e2e/scripts/team-invitation-coordinator.ts`), and it turns invitation links on in its own containers only. `pnpm run e2e:team-invitation-worker` runs the same steps on the Cloudflare Worker with D1, with its request limits (`e2e/scripts/team-invitation-worker.ts`)
- team-invitation-repeats scenario covering Team invitations when answers of the coordinator get lost, when an approval meets a cancellation, arrives after the invitation's end or is sent twice, when a join arrives after the cancellation, and when the admin removes somebody who joined while the admin's codemem was off (`pnpm run e2e:team-invitation-repeats`, and `pnpm run e2e:team-invitation-repeats-worker` on the Worker)
- viewer-onboarding scenario covering ADR 0007 flows 1, 2 and 5 through the Viewer: sharing a Project with a teammate, adding a second device, and a teammate joining a Team on a new machine, plus a device approved from an older code receiving nothing (`pnpm run e2e:viewer-onboarding`)
- bootstrap scenario plus dirty-local refusal validation
- seed modes: `empty`, `fixture-small`, `fixture-large`, `local-import`
- automatic artifact capture under `.tmp/e2e-artifacts/`
- disposable three-peer sharing dogfood sandbox

## Isolated owner pilot

[`owner-pilot.md`](owner-pilot.md) is an unpublished, opt-in runbook for a
two-device owner-enrollment handoff using fresh disposable profiles. It currently stops
after enrollment, because codemem refuses the Project assignment that delivery needs. The
data flow remains unverified until an approved real Google/HTTPS/private-network run
observes it.

## Disposable sharing dogfood sandbox

Use the test-only runner to exercise the real sharing UI. It uses only synthetic, isolated state under `.tmp/dogfood/`; it never reads or changes a normal user database, config, keys, coordinator, or Projects. Invitations remain operator-driven: the fixture never creates, inspects, accepts, or commits them.

Prerequisites: Docker Engine with the Compose plugin, available loopback ports `38881`–`38883`, and built images when using `--build`. Check Docker and a conflicting port with:

```fish
docker compose version
lsof -nP -iTCP:38881 -sTCP:LISTEN
```

Set up the fixed `codemem-dogfood` sandbox:

```fish
pnpm run dogfood -- setup --build
```

Setup refuses existing dogfood state. Reset only that fixed sandbox when you intend to discard it:

```fish
pnpm run dogfood -- setup --reset
```

View the isolated peers at fixed loopback URLs:

- Owner A: `http://127.0.0.1:38881`
- Teammate B: `http://127.0.0.1:38882`
- Second device C: `http://127.0.0.1:38883`

Follow this order in the UI:

1. Assign the selected Project to the test Team in the Owner A UI (`38881`).
2. In the Owner A UI (`38881`), choose **Create an invitation → Invite Team member**. Accept it in the Teammate B UI (`38882`).
3. If the teammate UI reports that restart is required, run `pnpm run dogfood -- restart teammate` before continuing.
4. In the Owner A UI (`38881`), choose **Create an invitation → Project invitations paused…** and confirm that it explains the pause and creates nothing.
5. In the Teammate B UI (`38882`), choose **Create an invitation → Add a device** for that Identity, then accept it in the Second device C UI (`38883`).
6. Run `pnpm run dogfood -- restart second-device` after add-device acceptance.
7. Add selected and unrelated future memories, then verify delivery, isolation, offline revocation, recovery, and restart persistence.

| Command | Use |
| --- | --- |
| `pnpm run dogfood -- status` | Show sandbox status and viewer URLs. |
| `pnpm run dogfood -- add-future selected` | Add a synthetic future memory to the selected Project. |
| `pnpm run dogfood -- add-future unrelated` | Add one to the unrelated Project. |
| `pnpm run dogfood -- offline teammate` | Stop the teammate. |
| `pnpm run dogfood -- online teammate` | Start the teammate. |
| `pnpm run dogfood -- restart teammate` | Restart the teammate. |
| `pnpm run dogfood -- offline second-device` | Stop the second device. |
| `pnpm run dogfood -- online second-device` | Start the second device. |
| `pnpm run dogfood -- restart second-device` | Restart the second device. |
| `pnpm run dogfood -- snapshot` | Save redacted summaries and database copies. |
| `pnpm run dogfood -- logs` | Capture Compose logs. |
| `pnpm run dogfood -- cleanup` | Remove only `codemem-dogfood` containers, volumes, and `.tmp/dogfood/`. |

Snapshots, copied databases, state, and logs stay under ignored `.tmp/dogfood/`. `cleanup` is idempotent and fixed-target only; it does not discover or delete normal local state.

## Paused Project invitations

Invitations to specific Projects are [paused in 0.52](../docs/user-guide.md#share-exact-projects), and every container runs that source unchanged. No scenario can create, accept or finish one.

The direct-sync, project-withdrawal, pre-sync-share, bootstrap and project-sharing scenarios cover Projects that were shared before the pause. The teammate's device joins through a Team invitation that has no Projects. `e2e/scripts/earlier-project-share.ts` then writes the database rows that an earlier version left on both devices, and the owner adds themselves to each Project through Update sharing. The owner's own maintenance gives each Project its boundary and lets the teammate's device in.

The project-sharing scenario also checks what is paused. The owner can't review or create a new invitation. An invitation that nobody accepted, and a share that was accepted but not finished, can't be continued by the Viewer, the coordinator or the owner's maintenance, and nothing about them changes.

## Run the smoke scenario

```fish
pnpm run e2e:smoke
```

Or:

```fish
pnpm run e2e -- smoke
```

## Run the coordinator scenario

```fish
pnpm run e2e:coordinator
```

## Run the direct sync scenario

```fish
pnpm run e2e:direct-sync
```

## Run the project-sharing scenario

```fish
set -lx CODEMEM_E2E_BUILD 1
set -lx CODEMEM_E2E_JSON 1
pnpm run e2e:project-sharing -- --json
```

This scenario reuses one three-peer setup to prove:

- direct Identity access without Team membership
- Team access inherited by existing and future members
- add-device inheritance for an Identity's existing Projects
- group-scoped add-device enrollment revocation and future-data isolation
- Personal/Work and unrelated-Project isolation
- existing and future memory replication for the selected Project
- stale preview rejection without intent mutation
- revocation plus offline waiting and resume
- unsupported old-peer rejection before coordinator mutations
- durable `Keep current` review decisions
- rollback visibility through the safe reconciliation API

The disposable peer containers use Docker's init process to forward termination
signals to their idle process. This avoids spending the full stop grace period
on every container restart; the harness still uses the same 30-second grace
period and exercises real offline, restart, replication, and revocation paths.
Detached viewer processes are not promised a graceful application shutdown by
this setting; these cases test recovery from container restarts. Discovery checks
wait for the pinned recipient's sync address instead of relying on time spent
stopping a container to make cached discovery data fresh.

Each Project Sharing viewer launch writes stdout and stderr to a distinct `/tmp/`
file inside its synthetic peer container. The runner saves these streams in
`99-<peer>-<launch>-viewer-log.json` artifacts (`stdout` field) before failure
teardown, even when detached startup returned success but the viewer exited.
It also snapshots logs before stopping/restarting a peer and after a successful
scenario. Logs from successive restarts have separate names. A missing log or
unreachable container produces a diagnostic command failure without replacing
the original scenario failure; earlier snapshots remain available.

These diagnostics stay in the ignored E2E artifact directory and the existing
CI failure-artifact upload. They read no environment, credentials, or user
profiles. Known credential forms (Bearer values, secret/token/password/API-key
fields, private-key blocks, the synthetic admin secret) and home paths are
redacted before log text leaves the container. This is a synthetic-only harness,
not a general-purpose secret scrubber; do not run it against real profiles or
publish its artifacts without inspection. Logging does not change readiness
deadlines or sharing assertions and does not identify a startup failure's cause
unless the captured output supplies that evidence.

## Run the Team setup scenario

```fish
pnpm run e2e:legacy-team-migration -- --json
```

This scenario proves that reviewed Team setup:

- keeps existing access unchanged until **Finish Team setup**;
- persists device choices, supports shared assignments across Teams, and keeps a Team-specific exclusion scoped to that Team;
- blocks incomplete, stale, conflicting, or unmapped Project reviews without changing access;
- applies confirmed device decisions, Project mappings, and access changes together at finish;
- keeps a later unreviewed device ineligible;
- returns the same completed result when a finish response is lost and retried; and
- makes the first valid completion authoritative across upgraded devices: another device applies the same policy locally and no longer shows the setup task.

## Run the sharing-domain scenario

```fish
set -lx CODEMEM_E2E_BUILD 1
set -lx CODEMEM_E2E_JSON 1
pnpm run e2e:sharing-domains -- --json
```

This scenario verifies hard sharing-domain boundaries, Project filters that only narrow access, coordinator group membership that grants no data access, legacy-peer default deny, revocation, and hostile-row rejection.

## CI execution

Normal CI runs `smoke` on pull requests, pushes to `main`, and release `workflow_call` runs. On `main` and release runs it also runs the specialized matrix: `coordinator-free`, `legacy-team-migration`, `pre-sync-share`, `project-sharing`, `project-withdrawal`, `sharing-domains`, `team-invitation`, `team-invitation-worker`, `team-invitation-repeats`, `team-invitation-repeats-worker`, and `viewer-onboarding`.

The dedicated `Full E2E` workflow runs smoke and the same specialized scenarios on its daily `03:17 UTC` schedule and on manual dispatch. On pull requests it skips its duplicate smoke job and runs the specialized scenarios only while the existing `ci:full` label is present. Opening, reopening, updating, labeling, or unlabeling a pull request reevaluates that policy; the newest run cancels older `Full E2E` runs for the same pull request so label removal cannot leave stale work running.

The specialized `Full E2E` checks, such as `Full E2E Project Sharing`, are advisory pull request checks and must not be configured as required checks. Normal CI keeps its regular `E2E Smoke` check and does not rerun required jobs when contributors request specialized coverage. Each E2E lane uploads its `.tmp/e2e-artifacts/` directory on failure, and the Cloudflare Worker integration job remains separate.

## Run the fleet smoke scenario

```fish
pnpm run e2e:fleet-smoke
```

Set `CODEMEM_E2E_FLEET_SPEC` to point at a different fleet spec file.

## Run the fleet ready scenario

```fish
pnpm run e2e:fleet-ready
```

This scenario materializes swarm groups from the fleet spec, joins workers, bootstraps them from the shared seed peer, and records a readiness snapshot.

## Run the fleet cleanup scenario

```fish
pnpm run e2e:fleet-cleanup
```

This scenario proves ephemeral worker peers can be removed from coordinator and local peer state while protecting the shared seed peer.

## Run the bootstrap scenario

```fish
pnpm run e2e:bootstrap
```

## Local import seed mode

When you want to use a local export payload instead of synthetic fixtures for a run:

```fish
set -lx CODEMEM_E2E_LOCAL_IMPORT /absolute/path/to/export.json
```

## Keep the stack around after the run

```fish
set -lx CODEMEM_E2E_KEEP_STACK 1
pnpm run e2e:smoke
```

Set `CODEMEM_E2E_BUILD=1` when you want to force an image rebuild for a run.

Artifacts are written to `.tmp/e2e-artifacts/`, which is intentionally ignored by git.

Set `CODEMEM_E2E_ARTIFACTS_DIR` to override the artifact root for CI or scripted runs.

For machine-readable runner status, pass `--json` or set `CODEMEM_E2E_JSON=1`.

Completion and failure output includes a command-timing summary: invocation count,
summed command milliseconds, and up to ten slowest artifact labels with durations
and exit statuses. JSON completion events expose these values under `timings`.
Repeated labels count as separate invocations, and command arguments and output
are not included in the summary. Summed command time excludes polling sleeps and
other scenario work; it is not the scenario's wall-clock duration. Unexpected
runner exceptions without command metadata do not contribute invented timings.
