import { describe } from "vitest";
import { registerFirstTimeSpaceReviewTests } from "./coordinator-first-time-invitation-space-review-test-harness.js";
import { withSqliteCoordinator } from "./coordinator-person-invitation-sqlite-test-harness.js";

describe("SQLite first-time Space invitation staged review", () => {
	registerFirstTimeSpaceReviewTests(withSqliteCoordinator);
});
