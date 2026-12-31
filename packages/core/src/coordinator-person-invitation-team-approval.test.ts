import { describe } from "vitest";
import { withSqliteCoordinator } from "./coordinator-person-invitation-sqlite-test-harness.js";
import { registerPersonTeamApprovalTests } from "./coordinator-person-invitation-team-approval-test-harness.js";

describe("SQLite person invitation Team approval", () => {
	registerPersonTeamApprovalTests(withSqliteCoordinator);
});
