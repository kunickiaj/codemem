# Encrypted direct sync

Update codemem on both devices before syncing. Direct sync and relay sync both require an encrypted Noise connection. Each device proves that it holds the key the other device saved when you paired them.

For direct sync, use the other device's `http://` address, such as `http://host:7337`. codemem uses HTTP to start the encrypted connection. It sends memories only after both devices have verified each other.

## What changes when you update

- Devices running 0.51 or 0.52 through rc.5 use an earlier connection protocol. Update and restart codemem on both devices before retrying sync. You can keep your existing pairing.
- The `sync_allow_legacy_plaintext` setting and `CODEMEM_SYNC_ALLOW_LEGACY_PLAINTEXT` environment variable no longer enable plaintext transfers or direct sync over HTTPS. You can remove them.
- If you saved only an `https://` address for a peer, use its direct sync address instead or use a [relay](relay.md) if both devices can reach one. Keep using HTTPS for your coordinator.
- You can still capture, search and edit memories locally while a peer is offline or needs an update. Updating codemem preserves your pairing and pending changes.
- The sync listener caps sockets at 256 in total and 16 per address, and each address may start 600 requests a minute. See `SYNC_LISTENER_CAPS` in the viewer server for how these were measured.

## Check your connections

Run `codemem sync doctor` after updating. Its **Direct sync** lines name each peer that needs attention:

| Doctor line | What to do |
|---|---|
| `peer … has no saved public key` | On that device, run `codemem sync pair --payload-only` and save the output. Then run `codemem sync pair --accept-file <file>` here. The payload's public key must match the pinned fingerprint. Older versions could pin a peer by fingerprint alone, and the encrypted connection needs the key. |
| `peer …: Peer address … has a path` | Pair the device again with an address that has no path, such as `http://host:7337`. |
| `peer …: Peer address https://… uses https://` | Save the other device's `http://` sync address or use a relay available to both devices. |
| `peer … hasn't connected directly over an encrypted connection yet` | Check that both devices run the latest codemem, then try `codemem sync once`. |

In the Viewer, **Devices** and **Advanced → Sync** show the next step for each affected device. The Viewer hides the address when diagnostics are off.

| Badge | Cause | What to do |
|---|---|---|
| **Needs re-pairing** | No public key is saved for the device. | Pair again using a pairing code from the other device. |
| **Encrypted sync failed** | The devices couldn't open an encrypted connection. | Check that both devices run the latest codemem. If they do, check the saved address and whether the network allows the connection. |
| **Fix address** | A saved address has a path or uses `https://`. | Pair again using the device's `http://` address without a path. |

Direct sync never follows redirects. When you use `codemem sync pair` or **Devices → Pair a device**, enter the sync listener's address without a path.
