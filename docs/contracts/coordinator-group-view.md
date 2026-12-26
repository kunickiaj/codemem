# Group view

`GET /v1/group-view?group_id=<group>` returns everything the coordinator says about
the requesting device's access in one group, from one read. The request is signed
like `GET /v1/scopes`. No released client calls it yet.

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

A member has `device_id`, `role`, `membership_epoch` and `updated_at`, and
`signed_manifest_json` when one is stored. Its enrollment is in `devices`. Its status
is always `active`. Its group, coordinator and manifest are those of the Space,
because a membership with other values isn't current. The member route returns the
stored values, which can also be `null` with the same meaning.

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
| `422 group_view_too_large` | The group is over one of the limits |
| `429 rate_limited` | As for `GET /v1/scopes` |
| `503 group_view_unavailable` | The read failed, a row is malformed, a listed Space isn't managed by a coordinator, or the device changed after its signature was checked |

A `422` or `503` says nothing about access, and a client must not treat it as a loss
of access. An older coordinator answers `404`.

## Limits

| Limit | Value |
|---|---|
| Enabled devices in the group | 500 |
| Spaces of the requesting device | 500 |
| Memberships in those Spaces | 50,000 |
| Blocked keys on the coordinator | 10,000 |
| Size of the answer | 10 MB |

The first four count rows before unusable devices are left out. A group over a limit
is refused and never split into pages, because pages could mix two states.
