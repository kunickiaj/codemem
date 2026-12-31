import { describe } from "vitest";
import { registerPersonInvitationAdminCancelTests } from "./coordinator-person-invitation-admin-cancel-test-harness.js";
import { withSqliteCoordinator } from "./coordinator-person-invitation-sqlite-test-harness.js";
import { registerPersonTeamApprovalTests } from "./coordinator-person-invitation-team-approval-test-harness.js";

describe("SQLite person invitation Team approval", () => {
	registerPersonTeamApprovalTests(withSqliteCoordinator);
	registerPersonInvitationAdminCancelTests(withSqliteCoordinator);
});
