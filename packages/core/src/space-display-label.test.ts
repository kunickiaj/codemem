import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readCoordinatorSyncConfig } from "./coordinator-sync-config.js";
import { localSpaceDisplayLabel, spaceDisplayLabel } from "./space-display-label.js";

const local = { scopeId: "local-default", label: "Local only" };
const NO_COORDINATOR = { coordinatorConfigured: false };
const WITH_COORDINATOR = { coordinatorConfigured: true };

describe("spaceDisplayLabel", () => {
	it("names the device-local Space for paired devices without a coordinator", () => {
		expect(spaceDisplayLabel(local, NO_COORDINATOR)).toBe("Paired devices");
	});

	it("names the device-local Space for this device when a coordinator is configured", () => {
		expect(spaceDisplayLabel(local, WITH_COORDINATOR)).toBe("This device only");
	});

	it("ignores a stored label on the device-local Space", () => {
		expect(spaceDisplayLabel({ ...local, label: "Renamed" }, NO_COORDINATOR)).toBe(
			"Paired devices",
		);
	});

	it("keeps every other Space's stored label in both states", () => {
		const space = { scopeId: "fixture-team", label: "Local only" };
		expect(spaceDisplayLabel(space, NO_COORDINATOR)).toBe("Local only");
		expect(spaceDisplayLabel(space, WITH_COORDINATOR)).toBe("Local only");
	});
});

describe("localSpaceDisplayLabel", () => {
	beforeEach(() => {
		for (const name of ["URL", "GROUP", "GROUPS"])
			vi.stubEnv(`CODEMEM_SYNC_COORDINATOR_${name}`, undefined);
	});
	afterEach(() => vi.unstubAllEnvs());

	it.each([
		[{}, "Paired devices"],
		[{ sync_coordinator_url: "https://coordinator.example.test" }, "This device only"],
		[{ sync_coordinator_group: "fixture-group" }, "This device only"],
		[{ sync_coordinator_groups: ["fixture-group"] }, "This device only"],
	])("reads %j as %s", (config, expected) => {
		expect(localSpaceDisplayLabel(readCoordinatorSyncConfig(config))).toBe(expected);
	});
});
