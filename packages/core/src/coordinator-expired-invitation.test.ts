import { describe } from "vitest";
import { registerExpiredInvitationTests } from "./coordinator-expired-invitation-test-harness.js";
import { withSqliteCoordinator } from "./coordinator-person-invitation-sqlite-test-harness.js";

describe("SQLite expired invitations", () => {
	registerExpiredInvitationTests(withSqliteCoordinator);
});
