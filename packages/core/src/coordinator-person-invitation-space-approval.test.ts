import { describe } from "vitest";
import { registerPersonSpaceApprovalTests } from "./coordinator-person-invitation-space-approval-test-harness.js";
import { withSqliteCoordinator } from "./coordinator-person-invitation-sqlite-test-harness.js";

describe("SQLite person invitation Space approval", () => {
	registerPersonSpaceApprovalTests(withSqliteCoordinator);
});
