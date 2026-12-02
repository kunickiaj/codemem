import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { createBetterSqliteCoordinatorApp } from "./better-sqlite-coordinator-runtime.js";
import { setupStore } from "./coordinator-auth-store-test-fixtures.js";
import type { DeviceRemovalBackend } from "./coordinator-device-removal.js";
import {
	PROJECT_MOVE_CLOCK_MS,
	projectMoveHarness,
	registerProjectMoveContract,
} from "./coordinator-project-move-test-harness.js";
import { PROJECT_MOVE_SYNC_FEATURE } from "./coordinator-project-moves.js";
import { registerCoordinatorPresence } from "./coordinator-runtime.js";
import { readCoordinatorSyncConfig } from "./coordinator-sync-config.js";
import { connect } from "./db.js";
import { projectMoveAdminEffects } from "./project-move-admin.js";
import { ensureDeviceIdentity, loadPublicKey } from "./sync-identity.js";

/** The atomic batch the stores use, over the fixture's database. */
function sqliteBackend(db: Database.Database): DeviceRemovalBackend {
	return {
		all: async (statement) => ({ results: db.prepare(statement.sql).all(...statement.values) }),
		batch: async (statements) =>
			db.transaction(() =>
				statements.map((statement) => {
					const prepared = db.prepare(statement.sql);
					if (statement.read) return { results: prepared.all(...statement.values) };
					return { meta: { changes: prepared.run(...statement.values).changes } };
				}),
			)(),
	};
}

describe.each(["SQLite", "D1"] as const)("%s Project move contract", (backend) => {
	let sequence = 0;
	const test = projectMoveHarness(async (use) => {
		const f = setupStore(backend, { authClock: () => PROJECT_MOVE_CLOCK_MS });
		try {
			await use({
				store: f.store,
				backend: sqliteBackend(f.db),
				prefix: `move-${++sequence}`,
				exec: async (sql, ...params) => {
					f.db.prepare(sql).run(...params);
				},
				query: async (sql, ...params) =>
					f.db.prepare(sql).all(...params) as Record<string, unknown>[],
			});
		} finally {
			await f.store.close();
			if (f.db.open) f.db.close();
		}
	});
	registerProjectMoveContract(test);
});

describe.each(["SQLite", "D1"] as const)("%s coordinator without move storage", (backend) => {
	it("answers unavailable and lists nothing", async () => {
		const f = setupStore(backend, { authClock: () => PROJECT_MOVE_CLOCK_MS });
		try {
			f.db.exec(`DROP TRIGGER coordinator_project_move_no_update;
				DROP TRIGGER coordinator_project_move_no_delete; DROP TABLE coordinator_project_moves;`);
			const input = {
				groupId: "g",
				sourceScopeId: "s",
				boundaryScopeId: `managed-project:${"a".repeat(64)}`,
				deviceId: "d",
				excludedDeviceIds: [],
				teamRemovalSeq: 0,
			};
			expect(await f.store.commitProjectMove(input)).toEqual({ kind: "unavailable" });
			expect(await f.store.listProjectMoves("g")).toBeNull();
		} finally {
			await f.store.close();
			if (f.db.open) f.db.close();
		}
	});
});

it.each(["off", "on"] as const)(
	"refuses new moves but keeps logged beta moves with migration %s",
	async (mode) => {
		const directory = mkdtempSync(join(tmpdir(), "project-move-gate-"));
		const db = connect(":memory:");
		const coordinatorPath = join(directory, "coordinator.sqlite");
		const { store } = setupStore("SQLite", { databasePath: coordinatorPath });
		const keysDir = join(directory, "keys");
		vi.stubEnv("CODEMEM_SYNC_BOUNDARY_MIGRATION", undefined);
		vi.stubEnv("CODEMEM_KEYS_DIR", keysDir);
		const config = readCoordinatorSyncConfig({
			sync_coordinator_url: "https://coordinator.example",
			sync_coordinator_group: "g",
			sync_coordinator_admin_secret: "test-admin",
			sync_boundary_migration: mode,
		});
		const app = createBetterSqliteCoordinatorApp({
			dbPath: coordinatorPath,
			runtime: {
				adminSecret: () => config.syncCoordinatorAdminSecret,
				now: () => new Date().toISOString(),
			},
		});
		const fetch = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async (url, init) => app.request(new Request(url, init)));
		try {
			const [deviceId, fingerprint] = ensureDeviceIdentity(db, { keysDir });
			await store.createGroup("g");
			await store.enrollDevice("g", {
				deviceId,
				publicKey: loadPublicKey(keysDir) ?? "",
				fingerprint,
			});
			await store.createScope({
				scopeId: "older",
				groupId: "g",
				label: "Older setup",
				kind: "team",
				authorityType: "coordinator",
				membershipEpoch: 1,
			});
			await store.grantScopeMembership({
				scopeId: "older",
				deviceId,
				membershipEpoch: 1,
				effectId: "fixture-grant",
			});

			const effects = projectMoveAdminEffects(config);
			const input = {
				groupId: "g",
				sourceScopeId: "older",
				boundaryScopeId: `managed-project:${"a".repeat(64)}`,
				deviceId,
				excludedDeviceIds: [],
				teamRemovalSeq: 0,
			};
			const refreshPresence = () =>
				registerCoordinatorPresence({ db, dbPath: ":memory:" }, config, { keysDir });
			await refreshPresence();
			expect(await effects.move(input)).toEqual({
				kind: "devices_not_updated",
				deviceIds: [deviceId],
			});
			expect((await effects.readMoveLog(db, "g"))?.moves).toEqual([]);

			await store.upsertPresence({
				groupId: "g",
				deviceId,
				addresses: [],
				ttlS: 180,
				capabilities: { sync_features: [PROJECT_MOVE_SYNC_FEATURE] },
			});
			expect(await store.commitProjectMove(input)).toMatchObject({
				kind: "moved",
				repeated: false,
			});
			await refreshPresence();
			expect(await store.commitProjectMove(input)).toMatchObject({ kind: "moved", repeated: true });
			expect((await effects.readMoveLog(db, "g"))?.moves).toHaveLength(1);
		} finally {
			fetch.mockRestore();
			vi.unstubAllEnvs();
			db.close();
			await store.close();
			rmSync(directory, { recursive: true, force: true });
		}
	},
);
