import { describe } from "vitest";
import { registerPersonInvitationReviewTests } from "./coordinator-person-invitation-review-test-harness.js";
import { registerSpaceInvitationReviewTests } from "./coordinator-person-invitation-space-review-route-test-harness.js";
import { withSqliteCoordinator } from "./coordinator-person-invitation-sqlite-test-harness.js";

describe("SQLite review and approval of invited people", () => {
	registerPersonInvitationReviewTests(withSqliteCoordinator);
	registerSpaceInvitationReviewTests(withSqliteCoordinator);
});
