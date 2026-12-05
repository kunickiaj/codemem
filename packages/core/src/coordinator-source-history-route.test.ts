import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createBetterSqliteCoordinatorApp } from "./better-sqlite-coordinator-runtime.js";
import { BetterSqliteCoordinatorStore } from "./better-sqlite-coordinator-store.js";
import type { DeviceRemovalBackend } from "./coordinator-device-removal.js";
import {
	recoveryFixtureAdmin,
	registerSourceAckRouteContract,
	registerSourceHistoryRouteContract,
	registerSourceRecoveryRouteContract,
	registerTestSourceCommitRouteContract,
	registerTestSourcePrepareRouteContract,
	type WithHistoryRoute,
} from "./coordinator-source-history-route-test-harness.js";
import { SOURCE_ATTACHMENT_ADMIN_PATH } from "./source-attachment-admin-wire.js";
import { SOURCE_ATTACHMENT_RECOVERY_PATH } from "./source-attachment-recovery-wire.js";

type RouteFlags = {
	sourceAttachmentAck?: boolean;
	sourceAttachmentAdmin?: boolean;
	testSourceAttachmentRecovery?: boolean;
};

function withSqliteRoute(
	flags: RouteFlags = {},
	{ adminPath }: { adminPath?: string } = {},
): WithHistoryRoute {
	return async (test) => {
		const directory = mkdtempSync(join(tmpdir(), "source-history-route-"));
		const dbPath = join(directory, "coordinator.sqlite");
		const store = new BetterSqliteCoordinatorStore(dbPath);
		const run = ({ sql, values, read }: Parameters<DeviceRemovalBackend["all"]>[0]) => {
			const statement = store.db.prepare(sql);
			if (read) return { results: statement.all(...values) };
			return { meta: statement.run(...values) };
		};
		const backend: DeviceRemovalBackend = {
			all: async (statement) => run(statement),
			batch: async (statements) => store.db.transaction(() => statements.map(run)).immediate(),
		};
		const admin = flags.testSourceAttachmentRecovery || flags.sourceAttachmentAdmin;
		const app = createBetterSqliteCoordinatorApp({
			dbPath,
			...flags,
			runtime: {
				now: () => new Date().toISOString(),
				adminSecret: () => (admin ? recoveryFixtureAdmin : null),
			},
		});
		try {
			await test({ backend, request: (req) => app.request(req), adminPath });
		} finally {
			await store.close();
			rmSync(directory, { recursive: true, force: true });
		}
	};
}

describe("SQLite signed source history", () => {
	registerSourceHistoryRouteContract(withSqliteRoute());
});

describe("SQLite signed source acknowledgment", () => {
	registerSourceAckRouteContract(withSqliteRoute({ sourceAttachmentAck: true }));
});

describe("SQLite signed source recovery", () => {
	registerSourceRecoveryRouteContract(withSqliteRoute({ testSourceAttachmentRecovery: true }));
});

describe("SQLite signed test-only source approval", () => {
	registerTestSourcePrepareRouteContract(withSqliteRoute({ testSourceAttachmentRecovery: true }));
});

describe("SQLite signed test-only source commit", () => {
	registerTestSourceCommitRouteContract(withSqliteRoute({ testSourceAttachmentRecovery: true }));
});

describe("SQLite admin Space-to-Project attachment", () => {
	const production = withSqliteRoute(
		{ sourceAttachmentAdmin: true },
		{ adminPath: SOURCE_ATTACHMENT_ADMIN_PATH },
	);
	registerTestSourcePrepareRouteContract(production);
	registerTestSourceCommitRouteContract(production);
	registerSourceRecoveryRouteContract(production);

	it.each([SOURCE_ATTACHMENT_ADMIN_PATH, SOURCE_ATTACHMENT_RECOVERY_PATH])(
		"serves no %s route unless the coordinator turns it on",
		(path) =>
			withSqliteRoute()(async ({ request }) => {
				const response = await request(
					new Request(`https://coordinator.example.test${path}`, {
						method: "POST",
						headers: { "X-Codemem-Coordinator-Admin": recoveryFixtureAdmin },
						body: "{}",
					}),
				);
				expect(response.status).toBe(404);
			}),
	);
});
