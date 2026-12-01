import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe } from "vitest";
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

function withSqliteRoute(
	flags: { sourceAttachmentAck?: boolean; testSourceAttachmentRecovery?: boolean } = {},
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
		const app = createBetterSqliteCoordinatorApp({
			dbPath,
			...flags,
			runtime: {
				now: () => new Date().toISOString(),
				adminSecret: () => (flags.testSourceAttachmentRecovery ? recoveryFixtureAdmin : null),
			},
		});
		try {
			await test({ backend, request: (req) => app.request(req) });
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
