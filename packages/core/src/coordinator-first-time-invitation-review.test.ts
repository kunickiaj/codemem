import { describe } from "vitest";
import { registerFirstTimeInvitationReviewTests } from "./coordinator-first-time-invitation-review-test-harness.js";
import { withSqliteCoordinator } from "./coordinator-person-invitation-sqlite-test-harness.js";

describe("SQLite first-time Team invitation staged review", () => {
	registerFirstTimeInvitationReviewTests(withSqliteCoordinator);
});
