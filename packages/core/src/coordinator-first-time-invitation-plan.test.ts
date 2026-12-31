import { describe } from "vitest";
import { registerFirstTimeInvitationPlanTests } from "./coordinator-first-time-invitation-plan-test-harness.js";
import { withSqliteCoordinator } from "./coordinator-person-invitation-sqlite-test-harness.js";

describe("SQLite first-time Team invitation plan", () => {
	registerFirstTimeInvitationPlanTests(withSqliteCoordinator);
});
