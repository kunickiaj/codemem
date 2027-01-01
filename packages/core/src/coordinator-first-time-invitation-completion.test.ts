import { describe } from "vitest";
import { registerFirstTimeInvitationCompletionTests } from "./coordinator-first-time-invitation-completion-test-harness.js";
import { registerFirstTimeInvitationRetryTests } from "./coordinator-first-time-invitation-retry-test-harness.js";
import { registerFirstTimeSpaceCompletionTests } from "./coordinator-first-time-invitation-space-completion-test-harness.js";
import { withSqliteCoordinator } from "./coordinator-person-invitation-sqlite-test-harness.js";

describe("SQLite first-time Team invitation completion", () => {
	registerFirstTimeInvitationCompletionTests(withSqliteCoordinator);
	registerFirstTimeInvitationRetryTests(withSqliteCoordinator);
});

describe("SQLite first-time Space invitation completion", () => {
	registerFirstTimeSpaceCompletionTests(withSqliteCoordinator);
});
