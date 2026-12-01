import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { coordinatorPresenceSyncFeatures } from "./coordinator-runtime.js";
import { readBoundaryMigrationMode, readCoordinatorSyncConfig } from "./coordinator-sync-config.js";
import { getCodememEnvOverrides } from "./observer-config.js";
import { LOCAL_SYNC_FEATURES, supportsSyncFeature } from "./sync-capability.js";

beforeEach(() => vi.stubEnv("CODEMEM_SYNC_BOUNDARY_MIGRATION", undefined));
afterEach(() => vi.unstubAllEnvs());

describe("the boundary migration rollout mode", () => {
	it.each(["off", "report", "on"] as const)("reads the saved mode %s", (mode) => {
		expect(readBoundaryMigrationMode({ sync_boundary_migration: mode })).toBe(mode);
	});

	it.each([undefined, null, "", "unknown", true, false, 1, [], {}].map((value) => [value]))(
		"defaults to off for %j",
		(value) => {
			expect(readBoundaryMigrationMode({ sync_boundary_migration: value })).toBe("off");
		},
	);

	it("normalizes case and surrounding spaces", () => {
		expect(readBoundaryMigrationMode({ sync_boundary_migration: " Report " })).toBe("report");
	});

	it.each(["off", "report", "on"] as const)("lets the environment select %s", (mode) => {
		vi.stubEnv("CODEMEM_SYNC_BOUNDARY_MIGRATION", mode);

		expect(readBoundaryMigrationMode({ sync_boundary_migration: "on" })).toBe(mode);
		expect(getCodememEnvOverrides().sync_boundary_migration).toBe(
			"CODEMEM_SYNC_BOUNDARY_MIGRATION",
		);
	});

	it("disables migration for an invalid nonempty environment value", () => {
		vi.stubEnv("CODEMEM_SYNC_BOUNDARY_MIGRATION", "not-a-mode");

		expect(readBoundaryMigrationMode({ sync_boundary_migration: "on" })).toBe("off");
	});

	it("retains the saved mode when the environment value is empty", () => {
		vi.stubEnv("CODEMEM_SYNC_BOUNDARY_MIGRATION", "");

		expect(readBoundaryMigrationMode({ sync_boundary_migration: "report" })).toBe("report");
		expect(getCodememEnvOverrides().sync_boundary_migration).toBeUndefined();
	});

	it("recognizes Project move capability advertised by a peer", () => {
		expect(
			supportsSyncFeature(["project_boundary_migration_v1"], "project_boundary_migration_v1"),
		).toBe(true);
	});

	it("does not advertise support for starting new Project moves in the upgrade release", () => {
		const feature = "project_boundary_migration_v1";
		const enabled = readCoordinatorSyncConfig({ sync_boundary_migration: "on" });
		expect(coordinatorPresenceSyncFeatures(readCoordinatorSyncConfig({}), [feature])).toEqual([]);
		expect(coordinatorPresenceSyncFeatures(enabled, [])).toEqual([]);
		expect(coordinatorPresenceSyncFeatures(enabled, LOCAL_SYNC_FEATURES)).not.toContain(feature);
	});
});
