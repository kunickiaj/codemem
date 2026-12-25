# Documentation

## Using codemem

- [User guide](user-guide.md): viewer workflows, configuration, and troubleshooting.
- [Upgrading from 0.49.1 to 0.50.0](user-guide.md#upgrading-from-0491-to-0500): coordinator migrations, the invitation token key, and what changes for users.
- [Command reference](cli-reference.md): CLI groups, diagnostics, and compatibility commands.
- [Plugin reference](plugin-reference.md): adapter behavior and environment controls.
- [Sharing guide](sharing-guide.md): sharing Projects and adding devices.
- [Relay](relay.md): syncing through the coordinator when devices can't reach each other, its privacy limits, and its status messages.
- [Migration guide](rename-migration.md): this repository's former installation name.

## Architecture and contracts

- [Architecture](architecture.md): components and data flow.
- [Pack ranking](pack-ranking.md): keyword and semantic candidate ordering.
- [Architecture decisions](adr/): durable decisions and their consequences.
- [Authenticated Identity and live-relay boundaries](adr/0004-authenticated-identity-and-live-relay-boundaries.md): accepted boundaries and open implementation gates.
- [Contracts](contracts/): interface contracts, including the adapter event schema and fixtures.
- [Local account-owner associations](contracts/account-owner-associations.md): exact generation storage, filesystem identity, and historical lookup limits.
- [UI patterns](design/): reusable interaction and presentation patterns.
- [Viewer component styling](ui-components.md): shared controls, variants, and gallery visual checks.
- [Design history](plans/): active designs and explicitly historical decisions, not current setup instructions.

## Operating and contributing

- [Coordinator deployment](coordinator-deployment.md) and [Cloudflare deployment](cloudflare-coordinator-deployment.md).
- [Remote MCP OAuth](remote-mcp-oauth.md) and [two-instance partner setup](remote-mcp-partner-v1.md).
- [Device model test](device-model-test.md): real devices syncing through generated sequences, and how to replay a failure.
- [Versioning](versioning.md) and [contributing](../CONTRIBUTING.md).

Keep one maintained home for each behavior. Link to that home from overview pages rather than copying detailed contracts. See [documentation expectations](../CONTRIBUTING.md#docs-expectations) for where new material belongs.
