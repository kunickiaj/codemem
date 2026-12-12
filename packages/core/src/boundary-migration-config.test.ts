import { afterEach, describe, expect, it, vi } from "vitest";
import { coordinatorPresenceSyncFeatures } from "./coordinator-runtime.js";
import { readCoordinatorSyncConfig } from "./coordinator-sync-config.js";
import { getCodememEnvOverrides } from "./observer-config.js";
import { LOCAL_SYNC_FEATURES, supportsSyncFeature } from "./sync-capability.js";

afterEach(() => vi.unstubAllEnvs());

describe("the retired Project move setting", () => {
	it("ignores sync_boundary_migration in the config and the environment", () => {
		vi.stubEnv("CODEMEM_SYNC_BOUNDARY_MIGRATION", "on");
		expect(readCoordinatorSyncConfig({ sync_boundary_migration: "on" })).not.toHaveProperty(
			"syncBoundaryMigrationEnabled",
		);
		expect(getCodememEnvOverrides()).not.toHaveProperty("sync_boundary_migration");
	});

	it("recognizes Project move capability advertised by a peer", () => {
		expect(
			supportsSyncFeature(["project_boundary_migration_v1"], "project_boundary_migration_v1"),
		).toBe(true);
	});

	it("advertises the feature to peers but never to the coordinator", () => {
		const feature = "project_boundary_migration_v1";
		expect(coordinatorPresenceSyncFeatures([feature])).toEqual([]);
		expect(LOCAL_SYNC_FEATURES).toContain(feature);
		expect(coordinatorPresenceSyncFeatures(LOCAL_SYNC_FEATURES)).not.toContain(feature);
	});
});
