import { describe } from "vitest";
import { withSqliteCoordinator } from "./coordinator-person-invitation-sqlite-test-harness.js";
import { registerRemovalInvitationTests } from "./coordinator-team-member-removal-invitations-test-harness.js";

describe("SQLite person invitations that a Team member removal cancels", () => {
	registerRemovalInvitationTests(withSqliteCoordinator);
});
