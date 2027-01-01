import { describe } from "vitest";
import { registerFirstTimeSpacePlanTests } from "./coordinator-first-time-invitation-space-plan-test-harness.js";
import { withSqliteCoordinator } from "./coordinator-person-invitation-sqlite-test-harness.js";

describe("SQLite first-time Space invitation plan", () => {
	registerFirstTimeSpacePlanTests(withSqliteCoordinator);
});
