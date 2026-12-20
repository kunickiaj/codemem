# Coordinator Project move routes

**Scope:** What remains on the coordinator of the automatic Project moves of the
0.50.0 beta (`sync_boundary_migration`), and the signed read under the same path
that 0.51 devices use for Space moves. Devices on this version no longer run Space
moves. Each Project's coordinator record files it instead (see
[Move Spaces into Projects](../user-guide.md#move-spaces-into-projects)).

The automatic moves are gone. The coordinator no longer takes move requests,
lists moves, or keeps Project lists from devices, and devices no longer finish,
adopt or report them. A Project that moved stays moved.

## Retired routes

Each of these answers `404`, as for any unknown route, without opening the
store. Devices from 0.50.4 to 0.50.7 handle each answer without an error:

| Route | Released caller | What it does with 404 |
| --- | --- | --- |
| `POST /v1/admin/groups/:group_id/project-moves` | Only a 0.50.0 beta admin device. Released devices never send it. | Reads it as unavailable and keeps its request record, so it asks again on each pass until it is upgraded. |
| `GET /v1/project-moves?group_id=<group>` | Every membership refresh of a device in a group that has a Project, or with migration on. An admin device's recovery reads it only while it holds a move record. | The refresh reads it as no move log and adopts nothing. Recovery stops for that pass and tries again on the next one. Neither logs anything. |
| `PUT /v1/project-inventory` | A device with migration on, only after a move log read succeeds, which no longer happens. | Ignores the failure. |
| `GET /v1/admin/groups/:group_id/project-inventory` | The admin device's move requests, which released devices don't send. | Reads it as an empty list. |

## Storage (migrations 0058 and 0059)

`coordinator_project_moves` and `coordinator_project_inventory` stay in the
schema so that new and migrated coordinators match. Nothing writes or reads
them. Triggers still refuse every update and delete of a logged move.

## Signed attachment history for one legacy source

`GET /v1/project-moves?group_id=<group>&source_scope_id=<scope>`, signed by an
enrolled device of the group, reads the attachment history for that source. A
0.51 device's Space migration uses it. Devices on this version still read it for each Space they hold
history for, so a move a 0.51 admin cancels or commits reaches them. The signature covers both query parameters. The enrolled
caller must have current access to the legacy source. A managed Project scope
cannot serve as the source.

A successful response has `version: 2`, `complete: true`, ordered `entries`,
and `request_nonce` equal to the request's `X-Opencode-Nonce`. An empty history
has `sourceGeneration: 0`. Responses use `Cache-Control: no-store`. If the
coordinator cannot read the complete history, it returns `503` instead of a
partial result.
