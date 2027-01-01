import { describe } from "vitest";
import { registerFirstTimeInvitationCompletionTests } from "./coordinator-first-time-invitation-completion-test-harness.js";
import { withSqliteCoordinator } from "./coordinator-person-invitation-sqlite-test-harness.js";

describe("SQLite first-time Team invitation completion", () => {
	registerFirstTimeInvitationCompletionTests(withSqliteCoordinator);
});
