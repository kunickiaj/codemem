# @codemem/opencode-plugin

Persistent memory plugin for [OpenCode](https://opencode.ai).

Requires OpenCode 1.18.29 or newer. The same package also runs on OpenCode 2,
validated against the exact stable `@opencode/cli@2.6.4` and
`@opencode/plugin@2.6.4` releases. Codemem's OpenCode 2 integration is beta.

## Install

Recommended:

```text
npx -y codemem setup --opencode-only
```

Manual config also works. Add the package name to your OpenCode config:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": ["@codemem/opencode-plugin"]
}
```

OpenCode installs npm plugins automatically with Bun at startup.

Setup keeps the singular `plugin` key because OpenCode 1 requires it and
OpenCode 2 translates it into its native `plugins` configuration. Keep one Codemem
entry: if OpenCode loads Codemem twice for one project (for example a configured
npm plugin plus a checkout-local `.opencode/plugins/` copy), the first
registration wins and later copies skip their hooks with a warning in
`~/.codemem/plugin.log`.

OpenCode 2 automatically loads the package's `./tui` companion. It displays
best-effort injection, compatibility, persistence, and update notices from the
server plugin without making notification delivery part of capture or recall.

Native review clients use the separate `codemem.feedback` RPC service.
The server checks the session location and the local Viewer checkout before
submitting a rating. Feedback never goes through notification replay or model tools.

The experimental Desktop panel targets OpenCode 2.6.4. In a local session,
choose **Review Codemem context** on your own message. Interactive training starts
off. Turning it on enables review of future turns across projects on this
device. **Skip** moves on without a rating. **Undo** removes the current rating.

On demand keeps review manual. In Active or Intensive mode, Desktop can show
one item above the composer after a new turn without interrupting typing.
Choose **Helpful**, **Not helpful**, **Add correction** to enter a private correction,
or **Skip**. When you switch windows, Desktop hides the card. It checks access
again before restoring a draft or showing the latest background turn.
Starting another turn or changing sessions clears the card and draft.
If a save is uncertain, use **Check feedback** before trying again.

When training is on, the first retrieval in a session waits up to 250 ms for
checkout registration, so the first turn can offer feedback in any checkout.
If registration takes longer, recall continues without it. That turn can then
offer feedback only in the Viewer's launch checkout.

In the OpenCode 2.6.4 TUI, run `/codemem-review` or choose **Review Codemem
context** in the command palette. Use ← and → for turns, `j` and `k` for items,
and `Esc` to close. Press `c` to add a local correction before you rate an
item. Press `z` to undo a rating. Press `s` to skip without grading or close
the panel on the last item. On demand keeps review manual. Active suggests
one item above the prompt on selected new turns. Intensive offers one on
each eligible new turn. Click **Helpful**, **Not
helpful**, **Add correction** (enter a private correction) or **Skip**. You can
keep typing without responding. If the excerpt won't fit, open
`/codemem-review` to read it before rating. This includes shared and synced memories
you can read. Your ratings stay on this device.

Both clients report that Codemem found no memories only when retrieval
confirmed an empty result for that attempt. If review data is unavailable,
refresh or choose another message. You can still report missing context on
a whole attempt without rating an individual memory.

Use the Desktop mode button or press `v` in the TUI to cycle through
On demand, Active and Intensive. Switching between these modes keeps earlier
turns available for review. Active prioritizes
replacements and recent fallback items without a query match. It also
samples one in sixteen ordinary turns. Intensive suggests
an item on each eligible turn. Only the first client to request a
suggestion receives it, even if you skip the item.

## Troubleshooting and rollback

- No automatic recall on OpenCode 2: recall requires a non-empty latest
  user-message ID in `session.context`. When the ID is missing or blank, the
  turn skips recall instead of guessing. Capture and the manual tools still work.
- Duplicate registration warning: remove either the configured npm entry or the
  project-local copy so only one Codemem plugin loads.
- No notifications on OpenCode 2: restart the TUI after installing or upgrading
  the plugin so it loads the matching `./tui` companion.
- Stop the OpenCode 2 path: set `CODEMEM_PLUGIN_IGNORE=1` in the environment that
  launches OpenCode 2, or remove the plugin entry from that host's config.
  OpenCode 1 keeps working from the same package.
- Return to OpenCode 1: both hosts share one raw-event stream and SQLite
  database, so switching hosts needs no storage migration.

## Exports

The package default export is one dual-host object. OpenCode 1 calls its
`server()` function, while OpenCode 2 calls its `setup()` function. The OpenCode 2
setup captures conversation, tool, usage, and lifecycle activity and disposes its
host registrations on unload. It exposes the manual `mem-status`, `mem-recent`,
and `mem-stats` tools through `tool.transform` with `codemode: false`, keeping
the hyphenated IDs. OpenCode 2 automatic recall runs through
`session.context` when the latest user message has a non-empty ID. Each identified turn performs one fresh retrieval, while
retries and tool continuations reuse the ordinary pack and recheck correction permission. Missing or blank identity
skips recall safely, and auxiliary hooks remain isolated.

The `./rpc` export defines the location-scoped notification contract. The
`./tui` export subscribes before draining the bounded startup backlog, suppresses
duplicate notice IDs, and renders matching-location notices as Codemem toasts.

`CodememPlugin` remains the canonical named OpenCode 1 function export.
`OpencodeMemPlugin` remains available as a deprecated, reference-identical alias
for integrations created before the Codemem rename. No removal version is
currently scheduled.

## Documentation

- Repository: https://github.com/kunickiaj/codemem
- Full README: https://github.com/kunickiaj/codemem#readme
- User guide: https://github.com/kunickiaj/codemem/blob/main/docs/user-guide.md
- Architecture: https://github.com/kunickiaj/codemem/blob/main/docs/architecture.md
