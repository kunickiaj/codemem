# codemem

- Public repo: never add secrets, internal hostnames, private identifiers, or local artifact paths. Keep `.tmp/`, `.venv/`, `*.sqlite`, `packages/*/dist/`, `packages/viewer-server/static/`, and `.opencode/package-lock.json` out of git.
- Default to the TypeScript toolchain: this repo is a pnpm workspace developed on Node 24 (pinned in `mise.toml`); use the pnpm version pinned by the root `packageManager` field. Published packages also support Node 26: a CI job that is not required builds and runs the packed CLI on it for pull requests, without running the unit tests.

## What runs where

- CLI entrypoint: `packages/cli/src/index.ts` (`pnpm run codemem ...`).
- Shared store/search/sync logic and exported version: `packages/core/src/index.ts`.
- Viewer HTTP API + SPA host: `packages/viewer-server/src/index.ts`.
- Viewer UI source: `packages/ui/src/`.
- OpenCode plugin source of truth: `packages/opencode-plugin/.opencode/plugins/codemem.js`.
- `packages/cli/.opencode/plugins/codemem.js` is a wrapper/re-export. The repo-root `.opencode/plugins/codemem.js` wraps only the V1 implementation and is an explicit V2 no-op to avoid colliding with a configured npm plugin.
- `packages/cloudflare-coordinator-worker/` is its own worker package with separate tests.

## Commands worth using

- Install: `pnpm install`
- Full local gate: `pnpm run tsc && pnpm run lint && pnpm run test` (`pnpm run check`)
- CI test scheduling: `pnpm run test:ci` runs `test:ci:parallel` followed by `test:ci:isolated`. The parallel phase excludes `coordinator-legacy-completion-owner-proof.test.ts` and the Worker package's own source tests. The isolated phase runs that entire proof file with one worker. Every CI run splits only the parallel phase across four Vitest shards on separate runners, balanced by the recorded file times in `scripts/test-durations.json` (refresh them with `scripts/update-test-durations.mjs`), each using all 4 vCPUs (`maxWorkers: 4` under CI), while the common job runs auxiliary checks and the isolated proof once. On normal PRs, `scripts/ci-changed-tests.mjs` selects the affected files on each shard runner and `CI_TEST_SHARD` makes each run its quarter of that selection, so every selected file runs once; the common job runs the isolated proof only when selected. Full runs (main, release, `ci:full`) shard the whole parallel phase. The Cloudflare Worker job runs Worker source tests through `test:node`, so each runs once in CI. Only `test:ci:parallel` raises the Vitest default to 10 seconds. The median file took 36–39% longer on some runners with the same workload, and tests missed the 5-second cutoff by less than 300 ms. Regular local runs and the isolated proof keep the 5-second default. Explicit per-test timeouts take precedence.
- Build everything: `pnpm run build`
- Run CLI from source: `pnpm run codemem --help`
- Run one vitest file: `pnpm exec vitest run packages/cli/src/commands/serve.test.ts`
- Drive real devices through generated sync sequences, after a sync, access or deletion change: `pnpm --filter @codemem/server test:model` (a few minutes, needs `bun`; CI runs part of it, not as a required check; see `docs/device-model-test.md`).
- Run one package script: `pnpm --filter codemem test`, `pnpm --filter @codemem/ui build`, `pnpm --filter @codemem/cloudflare-coordinator-worker test:worker`
- E2E smoke: `CODEMEM_E2E_BUILD=1 CODEMEM_E2E_JSON=1 pnpm run e2e:smoke -- --json` (artifacts land in `.tmp/e2e-artifacts`)

## Gotchas agents usually miss

- `pnpm run lint` only checks files included by `biome.json` (mostly `packages/**` TS/TSX/JS/JSON and root TS config). Docs like `AGENTS.md` are outside Biome.
- `pnpm run test` is workspace vitest; root `vitest.config.ts` points at `packages/*/vite.config.ts`.
- The viewer server throws if `packages/viewer-server/static/index.html` is missing. If you change UI or viewer assets, run `pnpm build` or at least `pnpm --filter @codemem/ui build`.
- `packages/viewer-server/static/` is generated and ignored. Do not hand-edit it. UI build stages `packages/ui/static/` there alongside the built `app.js` bundle.
- Plugin smoke tests rely on nested `.opencode` runtime deps. CI installs `@opencode-ai/plugin` inside `packages/cli/.opencode` and `packages/opencode-plugin/.opencode` before running smoke tests.
- CLI work should follow `docs/cli-design-conventions.md`: noun-based groups, normally 2 action levels with a third for specialist resources, shared `--db-path` / `--config` / `--json` helpers, and no uncaught throws from command handlers.
- The repo is TS-first; trust `package.json`, package scripts, and CI over older migration-era docs/checklists.
- Never print or paste the output of a command that prints a secret or a signed URL, such as `wrangler d1 export` (a presigned download URL for the whole database). Write its output to a mode-600 file and report only the exit status; see `docs/cloudflare-coordinator-deployment.md#back-up-the-database`.
- `.github/PULL_REQUEST_TEMPLATE.md` is TS-first now; use `pnpm run tsc`, `pnpm run lint`, and `pnpm run test` for normal changes.

## Workflow rules specific to this repo

- Use GitHub-native stacks (`gh stack`) for new first-party PR stacks in this repository. Existing Graphite metadata does not change that default. Keep independent changes separate and base each dependent PR on its immediate parent.
- Inspect `gh stack view` before submission. Use `gh stack submit --auto --open` for ready changes. Before an authorized `gh stack merge`, verify checks, review on each current head, and unresolved threads for every included PR. Recheck any head that changes.
- Use `bd` for issue tracking, not markdown TODOs: `bd ready --json`, `bd create ... --json`, `bd close ... --json`.
- Aim for PRs around 1,000 changed lines or fewer (additions plus deletions, including tests and docs). Check the diff against its immediate stack parent before submission; split substantially larger work along natural, independently validated boundaries. A small overage is preferable to added complexity or awkward partial commits just to meet the guideline.
- After each stable edit, run `pnpm run fix -- <changed paths>` before manually fixing formatting, imports, or other safe Biome diagnostics. Keep paths scoped to the active task; pre-commit runs the same safe fixes on staged files.
- If you change plugin behavior, update `README.md` and any affected docs under `docs/`.
- If you change memory kinds or their presentation, update all three surfaces together: `packages/core/src/store.ts`, `packages/mcp-server/src/index.ts`, and `packages/ui/src/tabs/feed.ts`.
- Add a change to the device store's schema as a numbered step at the end of `SCHEMA_MIGRATIONS` in `packages/core/src/schema-migrations.ts`. Do not add schema changes to `bootstrapSchema`, `ensureAdditiveSchemaCompatibility`, or anything they call. Those build the baseline that the steps start from. A released step keeps its number, name and effect, and the comment on `SchemaMigration.up` lists what a step cannot do.
- Add a change to the coordinator's D1 schema as a numbered migration only. `schema.sql` and the baseline statement are frozen at `0066`; see [Add a D1 migration](docs/cloudflare-coordinator-deployment.md#add-a-d1-migration).

## Code shape

- Replace nested ternaries with branches or a lookup.
- Use guard clauses instead of nesting preconditions.
- Pass named options instead of opaque boolean literals; predicate return values are fine.
- Extract named stages when a function needs comments to label its sections.
- Use JSX ternaries only for single-expression leaves; move branching outside nested markup.
- Treat `[lint-feedback]` new or worsened diagnostics returned after an edit as blocking for that edit and fix them locally. Legacy warnings outside the edit should not trigger broad cleanup.
- Use `packages/viewer-server/src/request-rate-limit.ts`, `packages/cli/src/shared-options.ts`, and `packages/cli/src/help-style.ts` as reference exemplars only.

## Release traps

- Release tags trigger publishing. Tag a merged `main` commit for stable releases, or the merged `release/X.Y` commit for maintenance releases. The branch must match the tag's major/minor series.
- Version alignment is scripted in `scripts/release-version.mjs`; tag safety is enforced by `pnpm run release:preflight-tag` / `scripts/release-tag-preflight.sh`.
- Releases publish to the public npm registry; keep `.opencode/.npmrc` pointed at `https://registry.npmjs.org/`.
