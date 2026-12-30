import { it } from "vitest";
import { checkPersonApprovalEvidence } from "./coordinator-person-invitation-approval-test-harness.js";
import { withSqliteCoordinator } from "./coordinator-person-invitation-sqlite-test-harness.js";

it("takes approval evidence only from invitations it can prove on SQLite", () =>
	withSqliteCoordinator(checkPersonApprovalEvidence));
