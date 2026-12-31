import { describe } from "vitest";
import { registerFirstTimeInvitationStartTests } from "./coordinator-first-time-invitation-start-test-harness.js";
import { withSqliteCoordinator } from "./coordinator-person-invitation-sqlite-test-harness.js";

describe("SQLite first-time Team invitation signed start", () => {
	registerFirstTimeInvitationStartTests(withSqliteCoordinator);
});
