# Group view

`GET /v1/group-view?group_id=<group>` returns everything the coordinator says about
the requesting device's access in one group, from one read. The request is signed
like `GET /v1/scopes`. Devices from release 0.53 on ask for it while they hide memories
because the group refused them. See "When a group refuses this device" in the
[user guide](../user-guide.md#when-a-group-refuses-this-device).

A device can also read its access with `GET /v1/scopes` and one
`GET /v1/scopes/:scope_id/members` for each Space. Those answers come from separate
reads, so together they can mix two states of the group. They are unchanged.

## Answer

| Field | Value |
|---|---|
| `version` | `1` |
| `request_nonce` | The nonce that the request signed |
| `group_id`, `device_id` | The group and the requesting device |
| `key_id` | The canonical Ed25519 key ID of the stored key that the signature was checked against |
| `devices` | Each device that is a member of a listed Space, once: `enrollment` and `key_id` |
| `items` | Every Space that the device is a current member of: `scope` and `members` |

A member has `device_id`, `role`, `membership_epoch` and `updated_at`. Its enrollment
is in `devices`, and its status is always `active`. Four fields are left out because a
current membership takes them from its Space: `group_id`, `coordinator_id`,
`manifest_issuer_device_id` and `manifest_hash`. The member route returns what is
stored there, which is either the Space's value or `null`. Both mean the same.

`signed_manifest_json` is the text stored with that membership, and is present only
when there is one. The coordinator doesn't check it against `manifest_hash`.

- `items` and their members follow the same rules as the two routes. Disabled and
  blocked devices, ended memberships and keys without a key ID are left out.
- A device without Spaces gets the same fields with empty `devices` and `items`.
- `devices` never names a device that shares no Space with the requester.
- The answer carries `Cache-Control: no-store`.

The Spaces, memberships, enrollments, keys and blocks come from one SQLite
transaction or one D1 batch. The coordinator stores no generation number.

## Refusals

| Answer | When |
|---|---|
| `400 group_id_required` | The request names no group |
| `401`, `403`, `409` | As for `GET /v1/scopes`. "Refusals that name their request" in [device revocations](coordinator-device-revocations.md) applies |
| `422 group_view_too_large` | The answer would be over one of the limits |
| `429 rate_limited` | As for `GET /v1/scopes`, or over one of the two limits on views below. `Retry-After` suggests when to ask again. The new request needs its own nonce and signature |
| `503 group_view_unavailable` | The read failed, a row that decides the answer is damaged, a listed Space isn't managed by a coordinator, or the device's enrollment changed after its signature was checked |

A `422`, `429` or `503` says nothing about access, and a client must not treat it as a
loss of access. An older coordinator answers `404`.

A damaged row is one that the member route would also refuse to read, such as an epoch
that isn't a whole number or an empty status. It stops the answer, because leaving it out would look like
access that ended.

## Limits

| Part | Rows | Stored values, as JSON |
|---|---|---|
| Devices with a current membership in a listed Space, including disabled ones | 500 | 1 MB |
| Active Spaces of the group with an active membership of the requesting device, also when that membership no longer matches the Space | 500 | 1 MB |
| Current memberships in the listed Spaces, including those of disabled devices, and damaged ones | 50,000 | 10 MB |
| Blocked keys on the coordinator | 10,000 | |

Devices with a blocked device ID don't count as devices. The answer itself can have 10 MB.

The database measures each part in the same transaction and returns nothing of a part
that is over its limit. A group over a limit is refused and never split into pages,
because pages could mix two states. The coordinator checks that the device's enrollment
hasn't changed before it reports a size. A group that is both too large and damaged can
answer either `422` or `503`.

The limit on blocked keys counts the whole coordinator, because an older enrollment can
lack a stored key ID and must be compared in code. Any enrolled device can therefore
learn that the coordinator has more than 10,000 blocked keys. The other limits count
only what the device shares.

A device gets 12 views per minute in each group, on top of the limit for signed reads.
One coordinator process builds two views at once, and only one for the same device in
the same group. A device that is enrolled in two groups can have one in each. Any other
request gets `429` with `Retry-After: 1`, which doesn't count towards the 12. A view that
takes over a minute to read isn't sent and also answers `429`.
